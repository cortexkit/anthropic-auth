import {
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  __setLogTestSink,
  createNativeAccountRuntime,
  createNativePoolStore,
  getClaudeCodeIdentityForVerifiedAccount,
  getLogLevel,
  getStickyRoutingStatePath,
  type LogTestRecord,
  NativeTransientAccountError,
  resolveLocalRoutingDestination,
  resolveNativePoolPaths,
  runNativeMigration,
  setLogLevel,
  startCatalogTrust,
  TOKEN_URL,
} from '@cortexkit/anthropic-auth-core'
import type { Api, Context, Model } from '@earendil-works/pi-ai'
import { isRetryableAssistantError } from '@earendil-works/pi-ai/compat'
import { nativeQuotaCodec } from '../../../core/src/native-quota-codec.ts'
import {
  catalogTrustFixture,
  UNCHECKED,
  WITHDRAWN,
} from '../../../core/src/tests/catalog-trust-fixture.ts'
import {
  localAuthFixtureQuota,
  localAuthRefusalScenarios,
  seedLocalAuthRefusal,
} from '../../../core/src/tests/local-auth-refusal-fixture.ts'
import { TestLifetime } from '../../../core/src/tests/test-lifetime.ts'
import {
  closePiNativeRuntime,
  getPiNativeRuntime,
  PiNativeQuotaPolicyRefusal,
  PiNativeRuntime,
} from '../native.ts'
import { createPiNativeCommands } from '../native-commands.ts'
import {
  __executePiWithFallbackForTest,
  __getPiRoutingServicesForTest,
  __prewarmPiCacheKeepForTest,
  streamCortexKitAnthropic,
} from '../stream.ts'
import {
  fixtureAccountIdentity,
  saveNativePiFixture,
} from './native-fixture.ts'
import { trackPiTestBody } from './setup.ts'

const model: Model<Api> = {
  id: 'claude-fable-5-1',
  name: 'Fable',
  provider: 'anthropic',
  api: 'cortexkit-anthropic-messages',
  baseUrl: 'https://api.anthropic.com',
  reasoning: true,
  input: ['text'],
  cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
}
const context: Context = {
  messages: [{ role: 'user', content: 'hello', timestamp: 0 }],
  tools: [],
}
const success = () =>
  new Response(
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
  )
const originalFetch = globalThis.fetch
let directory: string
let storagePath: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pi-native-serving-'))
  storagePath = join(directory, 'anthropic-auth.json')
  process.env.PI_CODING_AGENT_DIR = directory
  process.env.PI_ANTHROPIC_AUTH_FILE = storagePath
  await saveNativePiFixture(
    {
      version: 1,
      accounts: [
        {
          type: 'api',
          id: 'paid',
          apiKey: 'synthetic-native-paid-key',
          baseURL: 'https://paid.invalid',
        },
      ],
    },
    storagePath,
    { mainAccess: 'sk-ant-oat01-synthetic-native-main-access' },
  )
})
afterEach(async () => {
  await closePiNativeRuntime(storagePath)
  globalThis.fetch = originalFetch
  delete process.env.PI_CODING_AGENT_DIR
  delete process.env.PI_ANTHROPIC_AUTH_FILE
  await rm(directory, { recursive: true, force: true })
})

for (const mode of ['main-first', 'sticky-balanced'] as const) {
  test.each(localAuthRefusalScenarios)(
    `#916 Pi ${mode}: %s`,
    async (scenario) => {
      const alternateAccess = 'sk-ant-oat01-pi-refusal-alternate'
      const alternate =
        scenario === 'live alternate' || scenario === 'quota-blocked alternate'
      await saveNativePiFixture(
        {
          version: 1,
          routing: { mode },
          quota: {
            enabled: alternate,
            minimumRemaining: { five_hour: 10, seven_day: 10 },
          },
          accounts: alternate
            ? [
                {
                  type: 'oauth',
                  id: 'alternate',
                  access: alternateAccess,
                  refresh: 'pi-alternate-refresh',
                  expires: Date.now() + 3_600_000,
                  quota: localAuthFixtureQuota(
                    scenario === 'live alternate' ? 70 : 5,
                  ),
                },
                {
                  type: 'api',
                  id: 'paid',
                  apiKey: 'unused',
                  baseURL: 'https://paid.invalid',
                  enabled: false,
                },
              ]
            : [
                {
                  type: 'api',
                  id: 'paid',
                  apiKey: 'unused',
                  baseURL: 'https://paid.invalid',
                  enabled: false,
                },
              ],
        },
        storagePath,
      )
      const waiting =
        scenario === 'validation wait' || scenario === 'stale record'
      await seedLocalAuthRefusal(
        await resolveNativePoolPaths(storagePath),
        waiting
          ? scenario === 'stale record'
            ? 'stale'
            : 'validation'
          : 'dead',
      )
      const outbound: [string, string | null][] = []
      globalThis.fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const path = new URL(String(input)).pathname
          outbound.push([path, new Headers(init?.headers).get('authorization')])
          if (path === '/v1/messages') return success()
          throw new Error(`Unexpected provider request: ${path}`)
        },
        { preconnect: originalFetch.preconnect },
      )
      const result = await streamCortexKitAnthropic(model, context, {
        sessionId: 'pi-refusal',
      }).result()
      if (scenario === 'live alternate') {
        expect(result.stopReason).toBe('stop')
        expect(outbound).toEqual([
          ['/v1/messages', `Bearer ${alternateAccess}`],
        ])
      } else {
        expect(result.stopReason).toBe('error')
        if (waiting) {
          expect(result.errorMessage).toStartWith(
            mode === 'sticky-balanced'
              ? 'Sticky-balanced routing is waiting for current OAuth quota snapshots'
              : "Claude couldn't confirm which account this login belongs to",
          )
        } else {
          expect(result.errorMessage).toContain('HTTP 401')
          expect(result.errorMessage).toContain(
            '"type":"authentication_error","message":"Main Claude OAuth account requires re-login',
          )
          if (alternate) expect(result.errorMessage).toContain('quota floor')
        }
        expect(outbound).toEqual([])
      }
    },
  )
}

for (const mode of ['main-first', 'sticky-balanced'] as const) {
  for (const shared of [false, true]) {
    for (const alternate of [false, true]) {
      test(`Pi routes the first invalid grant (${mode}, shared=${shared}, alternate=${alternate})`, async () => {
        const now = Date.now()
        const messageTime = now + 3_660_000
        const quota = (remaining: number) => {
          const reading = localAuthFixtureQuota(remaining)
          return {
            ...reading,
            checkedAt: messageTime,
            five_hour: { ...reading.five_hour, checkedAt: messageTime },
            seven_day: { ...reading.seven_day, checkedAt: messageTime },
          }
        }
        const main = 'sk-ant-oat01-pi-expiring-main'
        const work = 'sk-ant-oat01-pi-live-alternate'
        await saveNativePiFixture(
          {
            version: 1,
            routing: { mode },
            quota: { enabled: false, mainQuota: quota(95) },
            accounts: [
              ...(alternate
                ? [
                    {
                      type: 'oauth' as const,
                      id: 'alternate',
                      access: work,
                      refresh: 'fixture-live-refresh',
                      expires: now + 4 * 3_600_000,
                      quota: quota(75),
                    },
                  ]
                : []),
              {
                type: 'api',
                id: 'paid',
                apiKey: 'fixture-paid-key',
                baseURL: 'https://paid.invalid',
              },
            ],
          },
          storagePath,
          { mainAccess: main },
        )
        const paths = await resolveNativePoolPaths(storagePath)
        await seedLocalAuthRefusal(paths, 'proven')
        if (alternate) await seedLocalAuthRefusal(paths, 'proven', 'alternate')
        const routingKey = Symbol.for('cortexkit.routing')
        const globals = globalThis as Record<symbol, unknown>
        const saved = globals[routingKey]
        if (!shared) delete globals[routingKey]
        else
          globals[routingKey] = () => ({
            async accountFor({
              candidates,
            }: {
              candidates: { accounts: { account_id: string }[] }
            }) {
              return (
                candidates.accounts.find(
                  ({ account_id }) =>
                    account_id === fixtureAccountIdentity('main'),
                ) ?? candidates.accounts[0]
              )
            },
          })
        const sent: (string | null)[] = []
        let refreshes = 0
        globalThis.fetch = Object.assign(
          async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const url = input instanceof Request ? input.url : String(input)
            if (url === TOKEN_URL) {
              refreshes++
              return Response.json({ error: 'invalid_grant' }, { status: 400 })
            }
            if (!url.startsWith('https://api.anthropic.com/v1/messages'))
              throw new Error('Unexpected non-Claude or non-message request')
            sent.push(new Headers(init?.headers).get('authorization'))
            return success()
          },
          { preconnect: originalFetch.preconnect },
        )
        try {
          setSystemTime(new Date(messageTime))
          const reply = await streamCortexKitAnthropic(model, context, {
            sessionId: 'local-sign-in-refusal',
          }).result()
          expect(refreshes).toBe(1)
          if (alternate) {
            expect(reply.errorMessage).toBeUndefined()
            expect(sent).toEqual([`Bearer ${work}`])
          } else {
            expect(reply.errorMessage).toContain('requires re-login')
            expect(sent).toEqual([])
          }
        } finally {
          setSystemTime()
          if (saved === undefined) delete globals[routingKey]
          else globals[routingKey] = saved
        }
      })
    }
  }
}

test('Pi serves, refreshes and resends a qualified local row with identical wire metadata', async () => {
  const person = fixtureAccountIdentity('main')
  const qualified = `${person}:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`
  const access = 'sk-ant-oat01-pi-qualified'
  const successor = 'sk-ant-oat01-pi-qualified-successor'
  const sent: { authorization: string | null; userId: string }[] = []
  const lookups: (string | null)[] = []
  let exchanges = 0
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input))
      const authorization = new Headers(init?.headers).get('authorization')
      if (url.href === TOKEN_URL) {
        exchanges++
        return Response.json({
          access_token: successor,
          refresh_token: 'pi-qualified-successor-refresh',
          expires_in: 3600,
        })
      }
      if (url.pathname === '/api/claude_cli/bootstrap') {
        lookups.push(authorization)
        return Response.json({ oauth_account: { account_uuid: person } })
      }
      if (url.pathname === '/v1/messages') {
        sent.push({
          authorization,
          userId: JSON.parse(String(init?.body)).metadata.user_id,
        })
        return authorization === `Bearer ${access}`
          ? Response.json(
              { error: { type: 'authentication_error' } },
              { status: 401 },
            )
          : success()
      }
      throw new Error(`Unexpected provider request: ${url.pathname}`)
    },
    { preconnect: originalFetch.preconnect },
  )
  const paths = await resolveNativePoolPaths(storagePath)
  const store = createNativePoolStore({ paths, quota: nativeQuotaCodec })
  try {
    await store.updateSettings((settings) => ({
      ...settings,
      quota: { enabled: false },
    }))
    const turn = () =>
      streamCortexKitAnthropic(model, context, {
        sessionId: 'qualified-wire',
      }).result()
    expect(await turn()).toMatchObject({ stopReason: 'stop' })
    await store.add({
      id: 'qualified-row',
      identity: qualified,
      credential: {
        type: 'oauth',
        access,
        refresh: 'pi-qualified-refresh',
        expires: Date.now() + 3600_000,
      },
    })
    await store.updateSettings((settings) => ({
      ...settings,
      mainAccountId: 'qualified-row',
    }))
    expect(await turn()).toMatchObject({ stopReason: 'stop' })
    expect(sent.slice(1).map(({ authorization }) => authorization)).toEqual([
      `Bearer ${access}`,
      `Bearer ${successor}`,
    ])
    expect(lookups).toContain(`Bearer ${access}`)
    expect(lookups).toContain(`Bearer ${successor}`)
    expect(exchanges).toBe(1)
    const userId = sent[0]?.userId
    if (!userId) throw new Error('Missing wire metadata for the bare account')
    expect(JSON.parse(userId).account_uuid).toBe(person)
    expect(sent.map((record) => record.userId)).toEqual([
      userId,
      userId,
      userId,
    ])
    const read = await store.read()
    expect(
      read.status === 'ready' &&
        read.rows.find((row) => row.id === 'qualified-row')?.identity,
    ).toBe(qualified)
    const native = getPiNativeRuntime(storagePath)
    const authorize = native.authorize.bind(native)
    const otherOrg = `${person}:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`
    const changed = spyOn(native, 'authorize').mockImplementation(
      async (...args) => ({
        ...(await authorize(...args)),
        accountIdentity: otherOrg,
      }),
    )
    try {
      const before = sent.length
      expect(await turn()).toMatchObject({ stopReason: 'error' })
      expect(changed).toHaveBeenCalled()
      expect(sent).toHaveLength(before)
    } finally {
      changed.mockRestore()
    }
  } finally {
    await store.close()
  }
})

test('a failed post-refresh Claude lookup in Pi recovers on the scheduled check', async () => {
  await saveNativePiFixture(
    { version: 1, accounts: [], quota: { enabled: false } },
    storagePath,
  )
  const successor = 'sk-ant-oat01-pi-validation-successor'
  let status = 403
  const requests: string[] = []
  const sent: (string | null)[] = []
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input))
      requests.push(url.pathname)
      if (url.href === TOKEN_URL)
        return Response.json({
          access_token: successor,
          refresh_token: 'pi-validation-successor-refresh',
          expires_in: 3600,
        })
      if (url.pathname === '/api/claude_cli/bootstrap')
        return Response.json(
          { oauth_account: { account_uuid: fixtureAccountIdentity('main') } },
          { status },
        )
      if (url.pathname === '/v1/messages') {
        sent.push(new Headers(init?.headers).get('authorization'))
        return success()
      }
      throw new Error(`Unexpected provider request: ${url.pathname}`)
    },
    { preconnect: originalFetch.preconnect },
  )
  const runtime = await getPiNativeRuntime(storagePath, {
    local: { now: () => Date.now() },
  }).service()
  const now = Date.now()
  const clock = spyOn(Date, 'now').mockReturnValue(now)
  try {
    expect(
      await runtime.authorizeLocal('main', { intent: 'refresh' }),
    ).toMatchObject({
      status: 'refused',
      persisted: true,
      reason: 'validation-backoff',
    })
    status = 200
    const retryAt = now + 5 * 60_000
    const time = new Date(retryAt).toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'UTC',
    })
    const turn = () => streamCortexKitAnthropic(model, context).result()
    clock.mockReturnValue(retryAt - 1)
    expect(await turn()).toMatchObject({
      stopReason: 'error',
      errorMessage: `Claude couldn't confirm which account this login belongs to. It will check again at ${time} UTC. To check now, use Reset account backoff in /claude.`,
    })
    expect(sent).toEqual([])
    expect(requests).toEqual([
      new URL(TOKEN_URL).pathname,
      '/api/claude_cli/bootstrap',
    ])

    clock.mockReturnValue(retryAt)
    expect((await turn()).stopReason).toBe('stop')
    expect(sent).toEqual([`Bearer ${successor}`])
    expect(requests.slice(2)).toEqual([
      '/api/claude_cli/bootstrap',
      '/v1/messages',
    ])
  } finally {
    clock.mockRestore()
  }
})

test('Pi classifies an exhausted account read as retryable and keeps the last snapshot', async () => {
  const native = getPiNativeRuntime(storagePath)
  const runtime = await native.service()
  const commands = createPiNativeCommands(storagePath)
  const status = await commands.readStatus('account', {})
  expect(status).toContain('main:')
  const before = runtime.peek?.()
  expect(before).toBeDefined()
  const failure = spyOn(runtime, 'read').mockRejectedValue(
    new NativeTransientAccountError('pool-read'),
  )
  let sends = 0
  const records: LogTestRecord[] = []
  const level = getLogLevel()
  setLogLevel('warn')
  __setLogTestSink((record) => records.push(record))
  globalThis.fetch = Object.assign(
    async () => {
      sends++
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  try {
    expect(await commands.readStatus('account', {})).toBe(status)
    expect(await commands.readStatus('account', {})).toBe(status)
    expect(
      records.filter((record) =>
        record.message.includes('keeping status display'),
      ),
    ).toHaveLength(1)
    const result = await streamCortexKitAnthropic(model, context).result()
    expect(result.stopReason).toBe('error')
    expect(isRetryableAssistantError(result)).toBe(true)
    expect(failure).toHaveBeenCalled()
    expect(runtime.peek?.()).toBe(before)
    expect(sends).toBe(0)
  } finally {
    __setLogTestSink(null)
    setLogLevel(level)
    failure.mockRestore()
  }
})

test('Pi abort ends a stalled quota preflight without sending a model request', async () => {
  await saveNativePiFixture(
    {
      version: 1,
      routing: { mode: 'sticky-balanced' },
      accounts: [],
    },
    storagePath,
    { mainAccess: 'sk-ant-oat01-synthetic-native-main-access' },
  )
  getPiNativeRuntime(storagePath, {
    local: {
      resolveIdentity: async () =>
        getClaudeCodeIdentityForVerifiedAccount(
          'main',
          fixtureAccountIdentity('main'),
        ),
    },
  })
  let entered!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  let release!: (response: Response) => void
  const quota = new Promise<Response>((resolve) => {
    release = resolve
  })
  let sends = 0
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      if (String(input).includes('/api/oauth/usage')) {
        entered()
        return quota
      }
      sends++
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const controller = new AbortController()
  const pending = streamCortexKitAnthropic(model, context, {
    signal: controller.signal,
    sessionId: 'synthetic-quota-abort',
  }).result()
  try {
    await Promise.race([
      started,
      pending.then((result) => {
        throw new Error(
          `Quota preflight was not reached: ${result.errorMessage ?? result.stopReason}`,
        )
      }),
    ])
    controller.abort(new Error('synthetic caller timeout'))
    const result = await Promise.race([
      pending,
      Bun.sleep(500).then(() => undefined),
    ])
    expect(result?.stopReason).toBe('aborted')
    expect(result?.errorMessage).toBe('synthetic caller timeout')
  } finally {
    release(
      Response.json({
        seven_day: {
          utilization: 0,
          resets_at: new Date(Date.now() + 60_000).toISOString(),
        },
      }),
    )
    await pending
    await closePiNativeRuntime(storagePath)
  }
  expect(sends).toBe(0)
})

test('Pi ready replies do not wait for header quota to merge with the last poll', async () => {
  const checkedAt = Date.now() - 60_000
  const resetAt = Math.floor(Date.now() / 1_000) + 3_600
  const weekly = { usedPercent: 22, remainingPercent: 78, checkedAt }
  const scoped = [{ ...weekly, id: 'opus', title: 'Opus', modelName: 'Opus' }]
  const extraUsage = {
    used: { amountMinor: 100, currency: 'USD', exponent: 2 },
    limit: { amountMinor: 500, currency: 'USD', exponent: 2 },
    utilizationPercent: 20,
    exhausted: false,
  }
  await saveNativePiFixture(
    {
      version: 1,
      accounts: [],
      quota: {
        enabled: false,
        mainQuota: {
          source: 'poll',
          checkedAt,
          five_hour: { usedPercent: 5, remainingPercent: 95, checkedAt },
          seven_day: weekly,
          scoped,
          extraUsage,
        },
      },
    },
    storagePath,
  )
  const native = getPiNativeRuntime(storagePath)
  const runtime = await native.service()
  const publishLocal = runtime.publishLocal.bind(runtime)
  const started = Promise.withResolvers<void>()
  const unblock = Promise.withResolvers<void>()
  const publication = spyOn(runtime, 'publishLocal').mockImplementation(
    async (subject, patch, signal) => {
      if (patch.quota?.source === 'headers') {
        started.resolve()
        await unblock.promise
      }
      return publishLocal(subject, patch, signal)
    },
  )
  globalThis.fetch = Object.assign(
    async () => {
      const response = success()
      response.headers.set('anthropic-ratelimit-unified-5h-utilization', '.39')
      response.headers.set(
        'anthropic-ratelimit-unified-5h-reset',
        String(resetAt),
      )
      return response
    },
    { preconnect: originalFetch.preconnect },
  )

  const pending = streamCortexKitAnthropic(model, context).result()
  try {
    const result = await Promise.race([
      pending,
      started.promise.then(() => Bun.sleep(1_000)).then(() => undefined),
    ])
    expect(result?.stopReason).toBe('stop')
  } finally {
    unblock.resolve()
    await pending
    await native.usagePublications.drain()
    publication.mockRestore()
  }
  const snapshot = await runtime.read()
  expect(
    snapshot.accounts.find((account) => account.id === 'main')?.quota,
  ).toMatchObject({
    source: 'headers',
    checkedAt,
    five_hour: {
      usedPercent: 39,
      remainingPercent: 61,
      resetsAt: new Date(resetAt * 1_000).toISOString(),
    },
    seven_day: weekly,
    scoped,
    extraUsage,
  })
})

test('Pi empty-init routing uses the construction-time override or native derived path; missing authority refuses', () =>
  trackPiTestBody(
    (async () => {
      const lifetime = new TestLifetime()
      try {
        await lifetime.runBody(async () => {
          const root = await mkdtemp(join(tmpdir(), 'pi-empty-init-routing-'))
          const original = process.env.PI_ANTHROPIC_AUTH_ROUTING_STATE_FILE
          const originalState = process.env.OPENCODE_ANTHROPIC_AUTH_STATE_FILE
          const runtimes: PiNativeRuntime[] = []
          lifetime.deferCleanup(async () => {
            await Promise.allSettled(runtimes.map((runtime) => runtime.close()))
            if (original === undefined)
              delete process.env.PI_ANTHROPIC_AUTH_ROUTING_STATE_FILE
            else process.env.PI_ANTHROPIC_AUTH_ROUTING_STATE_FILE = original
            if (originalState === undefined)
              delete process.env.OPENCODE_ANTHROPIC_AUTH_STATE_FILE
            else process.env.OPENCODE_ANTHROPIC_AUTH_STATE_FILE = originalState
            await rm(root, { recursive: true, force: true })
          })
          for (const override of [
            undefined,
            join(root, 'override-routing.json'),
          ]) {
            if (override === undefined)
              delete process.env.PI_ANTHROPIC_AUTH_ROUTING_STATE_FILE
            else process.env.PI_ANTHROPIC_AUTH_ROUTING_STATE_FILE = override
            process.env.OPENCODE_ANTHROPIC_AUTH_STATE_FILE = join(
              root,
              override ? 'override-state.json' : 'derived-state.json',
            )
            const env = { ...process.env }
            const paths = await resolveNativePoolPaths(
              join(root, override ? 'override.json' : 'derived.json'),
            )
            await writeFile(
              paths.journal,
              JSON.stringify({
                version: 5,
                kind: 'empty-init',
                storageId: paths.storageId,
                host: 'opencode',
                phase: 'committed',
              }),
              { mode: 0o600 },
            )
            const runtime = new PiNativeRuntime(paths.legacyConfig, {
              vaultPoll: { intervalMs: 0 },
            })
            runtimes.push(runtime)
            process.env.PI_ANTHROPIC_AUTH_ROUTING_STATE_FILE = join(
              root,
              'changed-after-construction.json',
            )
            expect(await runtime.routingStorage()).toEqual({
              path: override ?? getStickyRoutingStatePath(paths.config),
            })
            expect(await runtime.routingPath()).toBe(
              resolveLocalRoutingDestination('pi', paths, env),
            )
            await rm(paths.journal)
            await expect(runtime.routingStorage()).rejects.toMatchObject({
              name: 'NativeAuthorityError',
              code: 'migration-required',
            })
          }
        })
      } finally {
        await lifetime.finish()
      }
    })(),
  ))

for (const concurrency of [4, 8]) {
  test(`Pi concurrent local sends retain lastUsed N=${concurrency}`, () =>
    trackPiTestBody(
      (async () => {
        const locks: string[] = []
        getPiNativeRuntime(storagePath, {
          local: {
            onLockEvent: (event) => {
              if (event.type === 'acquired') locks.push(event.name)
            },
          },
        })
        globalThis.fetch = Object.assign(async () => success(), {
          preconnect: originalFetch.preconnect,
        })
        const records: LogTestRecord[] = []
        const previous = getLogLevel()
        setLogLevel('debug')
        __setLogTestSink((record) => records.push(record))
        try {
          const start = Date.now()
          const replies = await Promise.all(
            Array.from({ length: concurrency }, () =>
              streamCortexKitAnthropic(model, context, {
                apiKey: 'synthetic-host-access',
              }).result(),
            ),
          )
          expect(replies.every((reply) => reply.stopReason === 'stop')).toBe(
            true,
          )
          await closePiNativeRuntime(storagePath)
          const runtime = createNativeAccountRuntime({
            paths: await resolveNativePoolPaths(storagePath),
            host: 'pi',
          })
          try {
            expect(
              (await runtime.read()).accounts.find(
                (account) => account.id === 'main',
              )?.lastUsed,
            ).toBeGreaterThanOrEqual(start)
          } finally {
            await runtime.close()
          }
          const dropped = records.filter(
            (record) =>
              record.message === 'Account usage publication unavailable',
          ).length
          const contention = records.filter((record) =>
            JSON.stringify(record.payload ?? {}).includes(
              'LockContentionError',
            ),
          ).length
          console.log(
            `local Pi N=${concurrency}: dropped=${dropped} LockContentionError=${contention} pool-config=${locks.filter((name) => name === 'pool-config').length} native-runtime=${locks.filter((name) => name === 'native-runtime').length}`,
          )
          expect(dropped).toBe(0)
          expect(contention).toBe(0)
        } finally {
          __setLogTestSink(null)
          setLogLevel(previous)
        }
      })(),
    ))
}

test('native Pi serving ignores host and legacy OAuth material after committed migration', () =>
  trackPiTestBody(
    (async () => {
      await writeFile(
        storagePath,
        JSON.stringify({
          version: 1,
          claustrum: { mode: 'claustrum' },
          accounts: [
            {
              type: 'oauth',
              id: 'legacy-rescue',
              access: 'synthetic-legacy-access',
              refresh: 'synthetic-legacy-refresh',
              expires: Date.now() + 3_600_000,
            },
          ],
        }),
        { mode: 0o600 },
      )
      const sent: string[] = []
      globalThis.fetch = Object.assign(
        async (
          _input: Parameters<typeof fetch>[0],
          init?: Parameters<typeof fetch>[1],
        ) => {
          sent.push(new Headers(init?.headers).get('authorization') ?? '')
          return success()
        },
        { preconnect: originalFetch.preconnect },
      )
      expect(
        (
          await streamCortexKitAnthropic(model, context, {
            apiKey: 'synthetic-host-access',
          }).result()
        ).stopReason,
      ).toBe('stop')
      expect(sent).toEqual(['Bearer sk-ant-oat01-synthetic-native-main-access'])
      expect(await readFile(storagePath, 'utf8')).toContain(
        'synthetic-legacy-access',
      )
    })(),
  ))

test.each(['missing', 'building', 'malformed'] as const)(
  'native Pi authority %s refuses before any physical dispatch and cannot use a paid key',
  (authority) =>
    trackPiTestBody(
      (async () => {
        const paths = await resolveNativePoolPaths(storagePath)
        if (authority === 'missing') await rm(paths.journal)
        else if (authority === 'malformed')
          await writeFile(paths.journal, '{broken', { mode: 0o600 })
        else {
          const journal = JSON.parse(
            await readFile(paths.journal, 'utf8'),
          ) as Record<string, unknown>
          await writeFile(
            paths.journal,
            JSON.stringify({
              ...journal,
              phase: 'building',
              expectedHostAuth: 'unprepared',
              expectedRouting: 'unprepared',
            }),
            { mode: 0o600 },
          )
        }
        let sends = 0
        globalThis.fetch = Object.assign(
          async () => {
            sends++
            return success()
          },
          { preconnect: originalFetch.preconnect },
        )
        expect(
          (
            await streamCortexKitAnthropic(model, context, {
              apiKey: 'synthetic-host-access',
            }).result()
          ).stopReason,
        ).toBe('error')
        expect(sends).toBe(0)
      })(),
    ),
)

test('native Pi serving refuses leftover host OAuth without deleting it or dispatching', () =>
  trackPiTestBody(
    (async () => {
      const authPath = join(directory, 'auth.json')
      const auth = JSON.stringify({
        anthropic: {
          type: 'oauth',
          access: 'synthetic-host-access',
          refresh: 'synthetic-host-refresh',
          expires: Date.now() + 3_600_000,
        },
      })
      await writeFile(authPath, auth, { mode: 0o600 })
      let sends = 0
      globalThis.fetch = Object.assign(
        async () => {
          sends++
          return success()
        },
        { preconnect: originalFetch.preconnect },
      )
      const result = await streamCortexKitAnthropic(model, context, {
        apiKey: 'synthetic-host-access',
      }).result()
      expect(result.stopReason).toBe('error')
      expect(result.errorMessage).toContain('offline setup')
      expect(sends).toBe(0)
      expect(await readFile(authPath, 'utf8')).toBe(auth)
    })(),
  ))

test.each([
  { name: 'general exhaustion', status: 429, utilization: 100, paid: true },
  {
    name: 'model-scope exhaustion only',
    status: 429,
    utilization: 10,
    paid: false,
  },
  {
    name: 'authentication failure',
    status: 401,
    utilization: 100,
    paid: false,
  },
  { name: 'server failure', status: 500, utilization: 100, paid: false },
])(
  'native Pi paid fallback requires confirmed general OAuth exhaustion: $name',
  (scenario) =>
    trackPiTestBody(
      (async () => {
        const modelRequests: string[] = []
        globalThis.fetch = Object.assign(
          async (
            input: Parameters<typeof fetch>[0],
            init?: Parameters<typeof fetch>[1],
          ) => {
            const url = String(input)
            if (url.includes('/api/oauth/usage'))
              return new Response(
                JSON.stringify({
                  five_hour: {
                    utilization: scenario.utilization,
                    resets_at: new Date(Date.now() + 3600_000).toISOString(),
                  },
                  seven_day: { utilization: scenario.utilization },
                  limits: [
                    {
                      kind: 'weekly_scoped',
                      group: 'weekly',
                      percent: 100,
                      scope: { model: { display_name: 'Fable' } },
                    },
                  ],
                }),
              )
            if (!url.includes('/v1/messages'))
              return new Response('{}', { status: 503 })
            const authorization =
              new Headers(init?.headers).get('authorization') ?? ''
            modelRequests.push(authorization)
            return url.startsWith('https://paid.invalid')
              ? success()
              : new Response('primary refused', { status: scenario.status })
          },
          { preconnect: originalFetch.preconnect },
        )
        const result = await streamCortexKitAnthropic(model, context, {
          apiKey: 'synthetic-host-access',
        }).result()
        expect(result.stopReason).toBe(scenario.paid ? 'stop' : 'error')
        expect(modelRequests).toEqual(
          scenario.paid
            ? [
                'Bearer sk-ant-oat01-synthetic-native-main-access',
                'Bearer synthetic-native-paid-key',
              ]
            : ['Bearer sk-ant-oat01-synthetic-native-main-access'],
        )
      })(),
    ),
)

test.each([
  'backoff with cached zero',
  'omitted window after reset',
  'zero with expired reset',
  'another caller’s poll is the only proof',
  'a decision’s own poll after joining proves exhaustion',
  'zero with future reset',
] as const)('native Pi paid poll proof: %s', (scenario) =>
  trackPiTestBody(
    (async () => {
      const snapshot = await getPiNativeRuntime(storagePath).view()
      const mainId = snapshot.accounts.find(
        (account) => account.id === 'main',
      )?.accountIdentity
      if (!mainId) throw new Error('Missing fixture primary identity')
      const { quotaManager } = __getPiRoutingServicesForTest(
        storagePath,
        snapshot,
      )
      const lifetime = new TestLifetime()
      const pollEntered = lifetime.gate()
      const releasePoll = lifetime.gate()
      const futureReset = new Date(Date.now() + 3600_000).toISOString()
      const pastReset = new Date(Date.now() - 60_000).toISOString()
      const sends: string[] = []
      const polls: string[] = []
      let reading = 'seed'
      let unrelatedPoll: Promise<unknown> | undefined
      let joinedRemaining: number | undefined
      globalThis.fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const url = String(input)
          if (url.includes('/api/oauth/usage')) {
            polls.push(reading)
            if (unrelatedPoll && polls.length === 2)
              joinedRemaining =
                quotaManager.getMain(mainId)?.quota.five_hour?.remainingPercent
            if (reading === 'backoff')
              return new Response('usage refused', { status: 429 })
            if (reading === 'unrelated') {
              pollEntered.open()
              await releasePoll.wait
              reading = 'decision'
              return Response.json({
                five_hour: { utilization: 100, resets_at: futureReset },
              })
            }
            if (scenario === 'omitted window after reset')
              return Response.json({
                five_hour: { utilization: 20, resets_at: futureReset },
                ...(reading === 'seed' && {
                  seven_day: { utilization: 100, resets_at: pastReset },
                }),
              })
            return Response.json({
              five_hour: {
                utilization:
                  scenario === 'another caller’s poll is the only proof'
                    ? 20
                    : 100,
                resets_at:
                  scenario === 'zero with expired reset'
                    ? pastReset
                    : futureReset,
              },
              seven_day: { utilization: 20, resets_at: futureReset },
            })
          }
          if (!url.includes('/v1/messages'))
            return new Response('{}', { status: 503 })
          sends.push(new Headers(init?.headers).get('authorization') ?? '')
          if (url.startsWith('https://paid.invalid')) return success()
          if (
            scenario === 'another caller’s poll is the only proof' ||
            scenario === 'a decision’s own poll after joining proves exhaustion'
          ) {
            reading = 'unrelated'
            unrelatedPoll = quotaManager.refreshMain(
              mainId,
              '',
              undefined,
              'admission',
            )
            lifetime.trackDetached(unrelatedPoll)
            await pollEntered.wait
          }
          return new Response('primary refused', { status: 429 })
        },
        { preconnect: originalFetch.preconnect },
      )
      if (
        scenario === 'backoff with cached zero' ||
        scenario === 'omitted window after reset'
      ) {
        await quotaManager.refreshMain(mainId, '')
        const key =
          scenario === 'omitted window after reset' ? 'seven_day' : 'five_hour'
        expect(quotaManager.getMain(mainId)?.quota[key]?.remainingPercent).toBe(
          0,
        )
      }
      if (scenario === 'backoff with cached zero') {
        reading = 'backoff'
        await expect(
          quotaManager.refreshMain(mainId, ''),
        ).rejects.toMatchObject({ status: 429 })
        expect(quotaManager.isBackedOff()).toBe(true)
      }
      reading = 'decision'
      const refresh = quotaManager.refreshMain.bind(quotaManager)
      const paidPollCounts: number[] = []
      const spy = spyOn(quotaManager, 'refreshMain').mockImplementation(
        (...args) => {
          const pending = refresh(...args)
          if (unrelatedPoll && args[4]) {
            const before = polls.length
            releasePoll.open()
            return pending.finally(() => {
              paidPollCounts.push(polls.length - before)
            })
          }
          return pending
        },
      )
      try {
        const result = await streamCortexKitAnthropic(model, context, {
          apiKey: 'synthetic-host-access',
        }).result()
        // The cached zero proves main used up, and backoff keeps the key's own
        // check from running, so neither is sent.
        const provedBefore = scenario === 'backoff with cached zero'
        const paid =
          scenario === 'zero with future reset' ||
          scenario === 'a decision’s own poll after joining proves exhaustion'
        if (unrelatedPoll) {
          // The paid decision joins the unrelated poll, then dispatches one
          // usage request of its own; only that reply can open the key.
          expect(paidPollCounts).toEqual([1])
          expect(joinedRemaining).toBe(0)
        } else {
          // Both checks share one refresh, so each decision sends one usage
          // request after any seeding.
          expect(polls).toEqual(
            scenario === 'backoff with cached zero'
              ? ['seed', 'backoff']
              : scenario === 'omitted window after reset'
                ? ['seed', 'decision']
                : ['decision'],
          )
        }
        expect(sends).toEqual([
          ...(provedBefore
            ? []
            : ['Bearer sk-ant-oat01-synthetic-native-main-access']),
          ...(paid ? ['Bearer synthetic-native-paid-key'] : []),
        ])
        expect(result.stopReason).toBe(paid ? 'stop' : 'error')
        if (provedBefore)
          expect(result.errorMessage).toMatch(
            /This turn has stopped\. The earliest reset is .*The plugin’s last usage check found the included limit used up\./,
          )
      } finally {
        spy.mockRestore()
        await lifetime.finish()
      }
    })(),
  ),
)

async function orderedProviderFixture(input: {
  mode: 'main-first' | 'fallback-first'
  evidence: 'poll' | 'rounded headers' | 'past reset' | 'stale poll'
  blockSecond?: boolean
  killMain?: boolean
  mainRefusal?: boolean
  rawFirstRefusal?: boolean
}) {
  const now = Date.now()
  const quota = (remaining: number, blocked: boolean) => {
    const checkedAt =
      blocked && input.evidence === 'stale poll' ? now - 3600_000 : now
    return {
      source:
        blocked && input.evidence === 'rounded headers'
          ? ('headers' as const)
          : ('poll' as const),
      checkedAt,
      five_hour: {
        usedPercent: 100 - remaining,
        remainingPercent: remaining,
        checkedAt,
        resetsAt: new Date(
          now +
            (blocked && input.evidence === 'past reset' ? -60_000 : 3600_000),
        ).toISOString(),
      },
      seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt },
      scoped: [],
    }
  }
  await saveNativePiFixture(
    {
      version: 1,
      routing: { mode: input.mode },
      quota: {
        enabled: true,
        checkIntervalMinutes: 5,
        minimumRemaining: { five_hour: 0, seven_day: 0 },
        mainQuota: quota(input.killMain ? 10 : 100, false),
      },
      ...(input.killMain && {
        killswitch: {
          enabled: true,
          main: { five_hour: 20 },
          accounts: { first: { five_hour: 0 }, second: { five_hour: 0 } },
        },
      }),
      accounts: [
        ...['first', 'second'].map((id) => {
          const blocked = id === 'first' || Boolean(input.blockSecond)
          return {
            id,
            type: 'oauth' as const,
            access: `sk-ant-oat01-${id}-ordered-fallback`,
            refresh: `${id}-refresh`,
            expires: now + 3600_000,
            quota: quota(blocked ? 0 : 80, blocked),
          }
        }),
        ...(input.rawFirstRefusal
          ? [
              {
                id: 'paid',
                type: 'api' as const,
                apiKey: 'ordered-paid',
                baseURL: 'https://paid.invalid',
              },
            ]
          : []),
      ],
    },
    storagePath,
  )
  const sends: string[] = []
  globalThis.fetch = Object.assign(
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      if (!String(url).includes('/v1/messages')) {
        if (
          input.rawFirstRefusal &&
          String(url).includes('/api/oauth/usage') &&
          auth === 'Bearer sk-ant-oat01-main-access' &&
          sends.includes(auth)
        )
          return Response.json({
            five_hour: {
              utilization: 100,
              resets_at: new Date(now + 3600_000).toISOString(),
            },
            seven_day: { utilization: 0 },
          })
        return new Response('{}', { status: 503 })
      }
      sends.push(auth)
      if (input.rawFirstRefusal && auth.includes('-ordered-fallback'))
        return new Response('fallback refused', {
          status: 429,
          headers: {
            'anthropic-ratelimit-unified-5h-status': 'rejected',
            'anthropic-ratelimit-unified-5h-reset': String(
              Math.ceil(Date.now() / 1000) + 3600,
            ),
          },
        })
      return input.mainRefusal && auth === 'Bearer sk-ant-oat01-main-access'
        ? Response.json(
            {
              type: 'error',
              error: {
                type: 'rate_limit_error',
                message: 'upstream main refusal',
              },
            },
            { status: 429, headers: { 'retry-after': '17' } },
          )
        : success()
    },
    { preconnect: originalFetch.preconnect },
  )
  return {
    sends,
    send: () => __executePiWithFallbackForTest({ model, context, storagePath }),
  }
}

for (const mode of ['main-first', 'fallback-first'] as const) {
  test.each(['poll', 'rounded headers', 'past reset', 'stale poll'] as const)(
    `Pi ${mode} ordered fallback uses confirmed provider quota only (%s)`,
    async (evidence) => {
      const f = await orderedProviderFixture({
        mode,
        evidence,
        mainRefusal: mode === 'main-first',
      })
      const response = await f.send()
      expect(response.status).toBe(200)
      await response.text()
      expect(f.sends).toEqual([
        ...(mode === 'main-first' ? ['Bearer sk-ant-oat01-main-access'] : []),
        // An old check still counts until its reset or a newer check.
        `Bearer sk-ant-oat01-${evidence === 'poll' || evidence === 'stale poll' ? 'second' : 'first'}-ordered-fallback`,
      ])
    },
  )
}

test('Pi ordered quota stop names the provider limit once without sending', async () => {
  const f = await orderedProviderFixture({
    mode: 'fallback-first',
    evidence: 'poll',
    blockSecond: true,
    killMain: true,
  })
  const response = await f.send()
  expect(f.sends).toEqual([])
  const { error } = (await response.json()) as { error: { message: string } }
  expect(error.message).toContain('Killswitch')
  expect(error.message).toContain(
    'Provider limits on other accounts (quota settings cannot raise these): 5-hour.',
  )
})

test('Pi ordered routing keeps the upstream main refusal when the fallbacks are provider-blocked', async () => {
  const f = await orderedProviderFixture({
    mode: 'main-first',
    evidence: 'poll',
    blockSecond: true,
    mainRefusal: true,
  })
  const response = await f.send()
  expect(response.status).toBe(429)
  expect(response.headers.get('retry-after')).toBe('17')
  expect(await response.json()).toEqual({
    type: 'error',
    error: { type: 'rate_limit_error', message: 'upstream main refusal' },
  })
  expect(f.sends).toEqual(['Bearer sk-ant-oat01-main-access'])
})

test('Pi ordered fallback uses raw quota refusal headers on a revisit', async () => {
  const f = await orderedProviderFixture({
    mode: 'fallback-first',
    evidence: 'rounded headers',
    blockSecond: true,
    mainRefusal: true,
    rawFirstRefusal: true,
  })
  const response = await f.send()
  expect(response.status).toBe(200)
  await response.text()
  expect(f.sends).toEqual([
    'Bearer sk-ant-oat01-first-ordered-fallback',
    'Bearer sk-ant-oat01-second-ordered-fallback',
    'Bearer sk-ant-oat01-main-access',
    'Bearer ordered-paid',
  ])
})

async function confirmedOrderedRefusalFixture(
  refusedRoute: 'main' | 'fallback',
  onlyLogin = false,
) {
  const fallbackAccess = 'sk-ant-oat01-ordered-fallback'
  const mainAccess = 'sk-ant-oat01-main-access'
  const now = Date.now()
  await saveNativePiFixture(
    {
      version: 1,
      routing: {
        mode: refusedRoute === 'main' ? 'main-first' : 'fallback-first',
      },
      quota: {
        enabled: true,
        mainQuota: localAuthFixtureQuota(77),
      },
      accounts: onlyLogin
        ? []
        : [
            {
              id: 'fallback',
              type: 'oauth',
              access: fallbackAccess,
              refresh: 'ordered-fallback-refresh',
              expires: now + 3600_000,
              quota: localAuthFixtureQuota(77),
            },
          ],
    },
    storagePath,
  )
  const headers = new Headers({
    'anthropic-ratelimit-unified-5h-status': 'rejected',
    'anthropic-ratelimit-unified-5h-reset': String(
      Math.ceil(now / 1000) + 3600,
    ),
  })
  const refusedAccess = refusedRoute === 'main' ? mainAccess : fallbackAccess
  const healthyAccess = refusedRoute === 'main' ? fallbackAccess : mainAccess
  const sends: string[] = []
  globalThis.fetch = Object.assign(
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (!String(url).includes('/v1/messages'))
        return new Response(null, { status: 503 })
      const auth = new Headers(init?.headers).get('authorization')
      sends.push(auth ?? '')
      return auth === `Bearer ${refusedAccess}`
        ? new Response('upstream limit', { status: 429, headers })
        : success()
    },
    { preconnect: originalFetch.preconnect },
  )
  return {
    headers,
    sends,
    refused: `Bearer ${refusedAccess}`,
    healthy: `Bearer ${healthyAccess}`,
    native: getPiNativeRuntime(storagePath),
    send: (timestamp: number) =>
      streamCortexKitAnthropic(
        model,
        {
          ...context,
          messages: [{ role: 'user', content: 'hello', timestamp }],
        },
        { sessionId: 'ordered-confirmed-refusal' },
        undefined,
        undefined,
        'agent-loop',
      ).result(),
  }
}

for (const refusedRoute of ['main', 'fallback'] as const) {
  test.each(['status and reset only', 'rounded header quota'] as const)(
    `Pi ordered chooser skips a confirmed ${refusedRoute} refusal on the next turn (%s)`,
    async (evidence) => {
      const f = await confirmedOrderedRefusalFixture(refusedRoute)
      const rounded = evidence === 'rounded header quota'
      if (rounded)
        f.headers.set('anthropic-ratelimit-unified-5h-utilization', '.999')
      expect((await f.send(1000)).stopReason).toBe('stop')
      expect(f.sends).toEqual([f.refused, f.healthy])
      await f.native.usagePublications.drain()
      const snapshot = await f.native.view()
      const quota = snapshot.accounts.find(
        ({ id }) => id === refusedRoute,
      )?.quota
      expect(quota?.five_hour?.usedPercent).toBe(rounded ? 100 : 23)
      expect(quota?.fieldSources?.five_hour ?? quota?.source).toBe(
        rounded ? 'headers' : 'poll',
      )
      await expect(
        f.native.authorize(refusedRoute, undefined, model.id, 'foreground'),
      ).rejects.toThrow('Pi native quota policy refused the OAuth route')

      f.sends.length = 0
      const authorize = spyOn(f.native, 'authorize')
      try {
        expect((await f.send(2000)).stopReason).toBe('stop')
        expect(f.sends).toEqual([f.healthy])
        expect(authorize.mock.calls.map(([id]) => id)).toEqual([
          refusedRoute === 'main' ? 'fallback' : 'main',
        ])
      } finally {
        authorize.mockRestore()
      }
    },
  )

  test(`Pi ordered walk skips a ${refusedRoute} quota refusal recorded during authorization`, async () => {
    const f = await confirmedOrderedRefusalFixture(refusedRoute)
    const attempt = await f.native.authorize(refusedRoute, undefined, model.id)
    const authorize = f.native.authorize.bind(f.native)
    const spy = spyOn(f.native, 'authorize').mockImplementation((...args) => {
      if (args[0] === refusedRoute)
        f.native.observeConfirmedResponse(attempt, model.id, 429, f.headers)
      return authorize(...args)
    })
    try {
      expect((await f.send(1000)).stopReason).toBe('stop')
      expect(f.sends).toEqual([f.healthy])
      expect(spy.mock.calls.map(([id]) => id)).toEqual([
        refusedRoute,
        refusedRoute === 'main' ? 'fallback' : 'main',
      ])
    } finally {
      spy.mockRestore()
    }
  })
}

test('Pi ordered walk names the reset when its only login was refused earlier', async () => {
  const f = await confirmedOrderedRefusalFixture('main', true)
  expect((await f.send(1000)).errorMessage).toContain('HTTP 429')
  expect(f.sends).toEqual([f.refused])
  f.sends.length = 0
  expect((await f.send(2000)).errorMessage).toMatch(
    /The earliest reset is \d\d:\d\d UTC .*Claude refused an earlier request because the included limit was used up\./,
  )
  expect(f.sends).toEqual([])
})

test('Pi ordered walk moves on when local admission rechecks quota after authorizing', async () => {
  const f = await confirmedOrderedRefusalFixture('fallback')
  const attempt = await f.native.authorize('fallback', undefined, model.id)
  const runtime = await f.native.service()
  const authorizeLocal = runtime.authorizeLocal.bind(runtime)
  const spy = spyOn(runtime, 'authorizeLocal').mockImplementation(
    (id, options) => {
      const policy = options?.policy
      if (id !== 'fallback' || !policy) return authorizeLocal(id, options)
      return authorizeLocal(id, {
        ...options,
        policy(account, snapshot) {
          const decision = policy(account, snapshot)
          if (decision.status === 'allowed')
            f.native.observeConfirmedResponse(attempt, model.id, 429, f.headers)
          return decision
        },
      })
    },
  )
  try {
    expect((await f.send(1000)).stopReason).toBe('stop')
    expect(f.sends).toEqual([f.healthy])
  } finally {
    spy.mockRestore()
  }
})

test('Pi ordered walk keeps a custody refusal that did not call quota policy', async () => {
  const f = await confirmedOrderedRefusalFixture('fallback')
  const runtime = await f.native.service()
  const authorizeLocal = runtime.authorizeLocal.bind(runtime)
  const spy = spyOn(runtime, 'authorizeLocal').mockImplementation(
    (id, options) => {
      // Local custody also uses this reason when a row was disabled.
      if (id === 'fallback')
        return Promise.resolve({
          status: 'refused',
          reason: 'quota-ineligible',
          persisted: false,
        })
      return authorizeLocal(id, options)
    },
  )
  try {
    expect((await f.send(1000)).errorMessage).toBe(
      'Pi native OAuth admission refused',
    )
    expect(f.sends).toEqual([])
    expect(spy.mock.calls.map(([id]) => id)).toEqual(['fallback'])
  } finally {
    spy.mockRestore()
  }
})

test('Pi ordered walk skips two quota refusals published to the pool after choosing routes', async () => {
  const fallbacks = ['first', 'second']
  await saveNativePiFixture(
    {
      version: 1,
      routing: { mode: 'fallback-first' },
      quota: {
        enabled: true,
        mainQuota: localAuthFixtureQuota(77),
      },
      killswitch: {
        enabled: true,
        accounts: { first: { five_hour: 20 }, second: { five_hour: 20 } },
      },
      accounts: fallbacks.map((id) => ({
        id,
        type: 'oauth',
        access: `sk-ant-oat01-${id}-pool-race`,
        refresh: `${id}-pool-race-refresh`,
        expires: Date.now() + 3600_000,
        quota: localAuthFixtureQuota(77),
      })),
    },
    storagePath,
  )
  const sends: Array<string | null> = []
  globalThis.fetch = Object.assign(
    async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (!String(url).includes('/v1/messages'))
        return new Response(null, { status: 503 })
      sends.push(new Headers(init?.headers).get('authorization'))
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const writer = createNativeAccountRuntime({
    paths: await resolveNativePoolPaths(storagePath),
    host: 'pi',
  })
  const native = getPiNativeRuntime(storagePath)
  const authorize = native.authorize.bind(native)
  const refused: string[] = []
  let published = false
  const spy = spyOn(native, 'authorize').mockImplementation(async (...args) => {
    if (args[0] === fallbacks[0] && !published) {
      // Another Pi process can publish quota after the chooser reads the pool.
      // Use a separate runtime so the serving process sees only the disk write.
      for (const id of fallbacks) {
        const admission = await writer.authorizeLocal(id)
        if (admission.status !== 'usable')
          throw new Error(`Could not read the quota writer's login: ${id}`)
        const quota = localAuthFixtureQuota(0)
        expect(
          await writer.publishLocal(admission.subject, {
            quota: {
              ...quota,
              five_hour: {
                ...quota.five_hour,
                resetsAt: new Date(Date.now() + 3600_000).toISOString(),
              },
              accountIdentity: fixtureAccountIdentity(id),
            },
          }),
        ).toBe(true)
      }
      // Closing the writer commits its coalesced quota updates to disk.
      await writer.close()
      const current = await native.view()
      for (const id of fallbacks)
        expect(
          current.accounts.find((account) => account.id === id)?.quota
            ?.five_hour?.remainingPercent,
        ).toBe(0)
      published = true
    }
    try {
      return await authorize(...args)
    } catch (error) {
      if (error instanceof PiNativeQuotaPolicyRefusal) refused.push(args[0])
      throw error
    }
  })
  try {
    const result = await streamCortexKitAnthropic(model, context).result()
    expect(result.stopReason, result.errorMessage).toBe('stop')
    expect(refused).toEqual(fallbacks)
    expect(spy.mock.calls.map(([id]) => id)).toEqual([...fallbacks, 'main'])
    expect(sends).toEqual(['Bearer sk-ant-oat01-main-access'])
  } finally {
    spy.mockRestore()
    await writer.close()
  }
})

test('offline controller imports synthetic Pi host OAuth with consent before native serving', () =>
  trackPiTestBody(
    (async () => {
      const root = join(directory, 'host-import')
      await mkdir(root, { recursive: true, mode: 0o700 })
      storagePath = join(root, 'anthropic-auth.json')
      process.env.PI_CODING_AGENT_DIR = root
      process.env.PI_ANTHROPIC_AUTH_FILE = storagePath
      process.env.OPENCODE_ANTHROPIC_AUTH_STATE_FILE = join(
        root,
        'anthropic-auth-state.json',
      )
      const paths = await resolveNativePoolPaths(storagePath)
      const hostAuthPath = join(root, 'auth.json')
      await writeFile(
        hostAuthPath,
        JSON.stringify({
          anthropic: {
            type: 'oauth',
            access: 'sk-ant-oat01-synthetic-imported-host-access',
            refresh: 'synthetic-imported-host-refresh',
            expires: Date.now() + 3_600_000,
          },
          other: { type: 'api_key', key: 'synthetic-other-provider-key' },
        }),
        { mode: 0o600 },
      )
      let fences = 0
      const journal = await runNativeMigration({
        paths,
        host: 'pi',
        hostAuthPath,
        env: {},
        removePiAnthropicAuth: true,
        routingSourcePath: join(root, 'legacy-routing.json'),
        routingDestinationPath: join(root, 'native-routing.json'),
        processFence: async () => {
          fences++
        },
      })
      expect(journal.version).toBe(4)
      expect(journal.phase).toBe('retired')
      expect(fences).toBeGreaterThan(0)
      expect(JSON.parse(await readFile(hostAuthPath, 'utf8'))).toEqual({
        other: { type: 'api_key', key: 'synthetic-other-provider-key' },
      })
      const validator = createNativeAccountRuntime({
        paths,
        host: 'pi',
        local: {
          refreshToken: async () => ({
            access: 'sk-ant-oat01-synthetic-imported-native-access',
            refresh: 'synthetic-imported-native-refresh',
            expires: Date.now() + 3_600_000,
            expiresIn: 3600,
          }),
          resolveIdentity: async () =>
            getClaudeCodeIdentityForVerifiedAccount(
              'main',
              fixtureAccountIdentity('imported-main'),
            ),
        },
      })
      try {
        expect((await validator.authorizeLocal('main')).status).toBe('usable')
      } finally {
        validator.close()
      }
      const sent: string[] = []
      globalThis.fetch = Object.assign(
        async (
          _input: Parameters<typeof fetch>[0],
          init?: Parameters<typeof fetch>[1],
        ) => {
          sent.push(new Headers(init?.headers).get('authorization') ?? '')
          return success()
        },
        { preconnect: originalFetch.preconnect },
      )
      expect(
        (
          await streamCortexKitAnthropic(model, context, {
            apiKey: 'sk-ant-oat01-synthetic-imported-host-access',
          }).result()
        ).stopReason,
      ).toBe('stop')
      expect(sent).toEqual([
        'Bearer sk-ant-oat01-synthetic-imported-native-access',
      ])
    })(),
  ))

test('a local 401 retry held at response cancellation refuses a newly hosted marker before physical resend', () =>
  trackPiTestBody(
    (async () => {
      let cancelling = () => {}
      let release = () => {}
      const cancelled = new Promise<void>((resolve) => {
        cancelling = resolve
      })
      const resume = new Promise<void>((resolve) => {
        release = resolve
      })
      const sent: string[] = []
      let exchanges = 0
      getPiNativeRuntime(storagePath, {
        local: {
          refreshToken: async () => {
            exchanges++
            return {
              access: 'sk-ant-oat01-synthetic-native-retry',
              refresh: 'synthetic-native-retry-refresh',
              expires: Date.now() + 3_600_000,
              expiresIn: 3600,
            }
          },
          resolveIdentity: async () =>
            getClaudeCodeIdentityForVerifiedAccount(
              'main',
              fixtureAccountIdentity('main'),
            ),
        },
      })
      globalThis.fetch = Object.assign(
        async (
          input: Parameters<typeof fetch>[0],
          init?: Parameters<typeof fetch>[1],
        ) => {
          const url = String(input)
          if (!url.includes('/v1/messages'))
            return Response.json({
              five_hour: { utilization: 0 },
              seven_day: { utilization: 0 },
            })
          sent.push(new Headers(init?.headers).get('authorization') ?? '')
          if (sent.length > 1) return success()
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    '{"error":{"type":"authentication_error","message":"synthetic rejection"}}',
                  ),
                )
              },
              cancel() {
                cancelling()
                return resume
              },
            }),
            { status: 401, headers: { 'content-type': 'application/json' } },
          )
        },
        { preconnect: originalFetch.preconnect },
      )
      const pending = streamCortexKitAnthropic(model, context, {
        apiKey: 'synthetic-host-access',
      }).result()
      const settled = Promise.allSettled([pending])
      try {
        await Promise.race([
          cancelled,
          pending.then(() => {
            throw new Error('request completed before cancellation barrier')
          }),
        ])
        expect(exchanges).toBe(1)
        process.env.CORTEXKIT_VAULT_HOST = 'thalamus'
        release()
        expect((await pending).stopReason).toBe('error')
        expect(sent).toEqual([
          'Bearer sk-ant-oat01-synthetic-native-main-access',
        ])
      } finally {
        release()
        await settled
        delete process.env.CORTEXKIT_VAULT_HOST
      }
    })(),
  ))

/** Answers Claude model requests with `reply` and token refreshes with a new token. */
function serveModels(reply: () => Response | Promise<Response>) {
  const sent: string[] = []
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.href === TOKEN_URL)
        return Response.json({
          access_token: 'sk-ant-oat01-catalog-successor',
          refresh_token: 'catalog-successor-refresh',
          expires_in: 3600,
        })
      if (url.pathname === '/api/claude_cli/bootstrap')
        return Response.json({
          oauth_account: { account_uuid: fixtureAccountIdentity('main') },
        })
      if (url.pathname !== '/v1/messages')
        throw new Error(`Unexpected provider request: ${url.pathname}`)
      sent.push(String(init?.body))
      return reply()
    },
    { preconnect: originalFetch.preconnect },
  )
  return sent
}

test('Pi refuses every kind of request finally once the model catalog is withdrawn', async () => {
  const trust = await catalogTrustFixture(startCatalogTrust)
  try {
    const sent = serveModels(success)
    const turn = (sessionId?: string) =>
      streamCortexKitAnthropic(model, context, { sessionId }).result()
    trust.launchWithout()
    expect(await turn('catalog-unset')).toMatchObject({ stopReason: 'stop' })
    await trust.publish('verified')
    expect(await turn('catalog-unset')).toMatchObject({ stopReason: 'stop' })
    expect(sent).toHaveLength(2)
    expect(sent[1]).toBe(sent[0]!)

    const refused = async (message: string, sessionId?: string) => {
      const result = await turn(sessionId)
      expect(result).toMatchObject({
        stopReason: 'error',
        errorMessage: message,
      })
      expect(isRetryableAssistantError(result)).toBe(false)
    }
    await trust.publish('withdrawn')
    await refused(WITHDRAWN, 'catalog-unset')
    // A side request, such as a summary, can come without a session.
    await refused(WITHDRAWN)
    await trust.publish('verified', 'b'.repeat(32))
    await refused(WITHDRAWN, 'catalog-unset')
    await trust.publish('missing')
    await refused(UNCHECKED, 'catalog-unset')
    expect(sent).toHaveLength(2)
  } finally {
    await trust.dispose()
  }
})

test('Pi does not resend after a 401 when the catalog was withdrawn meanwhile', async () => {
  const trust = await catalogTrustFixture(startCatalogTrust)
  try {
    const sent = serveModels(async () => {
      await trust.publish('withdrawn')
      return Response.json(
        { type: 'error', error: { type: 'authentication_error' } },
        { status: 401, headers: { 'request-id': 'req_catalog' } },
      )
    })
    await trust.publish('verified')
    expect(
      await streamCortexKitAnthropic(model, context, {
        sessionId: 'catalog-401',
      }).result(),
    ).toMatchObject({ stopReason: 'error', errorMessage: WITHDRAWN })
    expect(sent).toHaveLength(1)
  } finally {
    await trust.dispose()
  }
})

test('Pi keep-warm sends nothing while the catalog is withdrawn', async () => {
  const trust = await catalogTrustFixture(startCatalogTrust)
  try {
    const sent = serveModels(() => Response.json({}))
    const prewarm = () =>
      __prewarmPiCacheKeepForTest({
        sessionId: 'catalog-warm',
        url: 'https://api.anthropic.com/v1/messages',
        headers: new Headers(),
        bodyText: JSON.stringify({
          model: model.id,
          system: [
            {
              type: 'text',
              text: 'stable',
              cache_control: { type: 'ephemeral' },
            },
          ],
        }),
        oauthAccountId: 'main',
        oauthAccountIdentity: fixtureAccountIdentity('main'),
        accountStoragePath: storagePath,
      })
    await trust.publish('withdrawn')
    expect(await prewarm()).toEqual({
      ok: false,
      refused: true,
      reason: 'catalog-withdrawn',
    })
    expect(sent).toHaveLength(0)
    await trust.publish('verified')
    await prewarm()
    expect(sent).toHaveLength(1)
  } finally {
    await trust.dispose()
  }
})
