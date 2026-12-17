import { describe, expect, mock } from 'bun:test'
import {
  type AccountStorage,
  createNativeAccountRuntime,
  hashRefreshToken,
  tokenFingerprint,
} from '@cortexkit/anthropic-auth-core'
import { drainSidebarWrites, getSidebarState } from '../sidebar-state'
import { createMockClient } from './support/opencode1-client.ts'
import { installLoaderSetup } from './support/opencode1-loader-setup.ts'
import {
  bindPoolAccounts,
  createFallbackStorage,
  getPlugin as getPluginWithCtx,
  poolMainIdentity as poolMainIdentityWithCtx,
  replacePoolMainLogin as replacePoolMainLoginWithCtx,
  syntheticMainHostAuth,
  updatePoolSettings as updatePoolSettingsWithCtx,
  useTempAccountFile as useTempAccountFileWithCtx,
  withNativeAdmission as withNativeAdmissionWithCtx,
  withNativeBootstrap as withNativeBootstrapWithCtx,
} from './support/opencode1-pool-fixture.ts'
import { expectUnknownQuotaAdmissionBlocked as expectUnknownQuotaAdmissionBlockedWithCtx } from './support/opencode1-quota.ts'
import {
  readAccountStorage as readAccountStorageWithCtx,
  waitForSidebarState as waitForSidebarStateWithCtx,
} from './support/opencode1-state-observers.ts'
import type { PluginRuntimeOverrides } from './support/opencode1-test-context.ts'
import {
  createOpencode1Test,
  createOpencode1TestContext,
  EMPTY_POST,
  getBodyLifetime,
  installOpencode1TestHooks,
  withDeadlockGuard,
} from './support/opencode1-test-context.ts'
import { extractUrl, MESSAGES_URL } from './test-fetch'

const testContext = createOpencode1TestContext()
installOpencode1TestHooks(testContext)
const test = createOpencode1Test(testContext)

function useTempAccountFile(
  storage: AccountStorage,
  mainHostAuth: {
    access: string
    refresh: string
    expires: number
  } = syntheticMainHostAuth(),
) {
  return useTempAccountFileWithCtx(testContext, storage, mainHostAuth)
}
function poolMainIdentity(): string {
  return poolMainIdentityWithCtx(testContext)
}
function withNativeAdmission<Input, Init>(
  handler: (input: Input, init: Init) => unknown,
) {
  return withNativeAdmissionWithCtx(testContext, handler)
}
function withNativeBootstrap<Input, Init>(
  handler: (input: Input, init: Init) => unknown,
) {
  return withNativeBootstrapWithCtx(testContext, handler)
}
function replacePoolMainLogin(
  credential: { access: string; refresh: string; expires: number },
  options?: { sameAccount: boolean; accountIdentity?: string },
) {
  return replacePoolMainLoginWithCtx(
    testContext,
    credential,
    options as { sameAccount: boolean; accountIdentity?: string },
  )
}
function updatePoolSettings(
  mutator: (settings: Record<string, unknown>) => Record<string, unknown>,
) {
  return updatePoolSettingsWithCtx(testContext, mutator)
}
function getPlugin(
  client?: ReturnType<typeof createMockClient>,
  directory?: string,
  runtimeOverrides: PluginRuntimeOverrides = {},
): any {
  return getPluginWithCtx(testContext, client, directory, runtimeOverrides)
}
function waitForSidebarState(
  predicate: (state: Awaited<ReturnType<typeof getSidebarState>>) => boolean,
) {
  return waitForSidebarStateWithCtx(testContext, predicate)
}
function readAccountStorage(): Promise<AccountStorage | null> {
  return readAccountStorageWithCtx(testContext)
}
function expectUnknownQuotaAdmissionBlocked(storage: AccountStorage) {
  return expectUnknownQuotaAdmissionBlockedWithCtx(testContext, storage)
}

describe('auth.loader', () => {
  installLoaderSetup(testContext)

  async function setupUnconfirmed429s(
    singleEligible = false,
    beforeReply?: (sends: number) => Promise<void>,
  ) {
    const checkedAt = Date.now()
    let now = checkedAt
    let status = 429
    const quota = (remaining: number) => ({
      checkedAt,
      five_hour: {
        usedPercent: 100 - remaining,
        remainingPercent: remaining,
        checkedAt,
      },
      seven_day: {
        usedPercent: 100 - remaining,
        remainingPercent: remaining,
        checkedAt,
      },
    })
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          routing: { mode: 'sticky-balanced' },
          quota: {
            enabled: true,
            ...(singleEligible && { minimumRemaining: { five_hour: 20 } }),
            mainQuota: quota(0),
            mainQuotaCheckedAt: checkedAt,
            mainQuotaToken: tokenFingerprint('sk-ant-oat01-main-access'),
          },
          accounts: ['first', 'second'].map((id, index) => ({
            id,
            type: 'oauth' as const,
            access: `sk-ant-oat01-${id}-access`,
            refresh: `${id}-refresh`,
            expires: checkedAt + 8 * 60 * 60_000,
            quota: quota(index ? 10 : 100),
          })),
        }),
      ),
    )
    const sent: string[] = []
    globalThis.fetch = mock(
      withNativeAdmission(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = extractUrl(input)
          const authorization =
            new Headers(init?.headers).get('authorization') ?? ''
          if (url.includes('/api/oauth/usage'))
            return Promise.resolve(
              Response.json({
                five_hour: {
                  utilization: authorization.includes('main-access')
                    ? 100
                    : authorization.includes('second-access')
                      ? 90
                      : 0,
                },
                seven_day: { utilization: 0 },
              }),
            )
          if (!url.includes('/v1/messages'))
            return Promise.resolve(Response.json({}))
          sent.push(authorization)
          await beforeReply?.(sent.length)
          if (status === 200)
            return Promise.resolve(
              new Response(
                'event: message_stop\ndata: {"type":"message_stop"}\n\n',
                {
                  headers: { 'content-type': 'text/event-stream' },
                },
              ),
            )
          return Promise.resolve(
            Response.json(
              { error: { type: 'rate_limit_error' } },
              { status: 429, headers: { 'retry-after': '432000' } },
            ),
          )
        },
      ),
    ) as unknown as typeof fetch
    const plugin = await getPlugin(undefined, undefined, { now: () => now })
    const auth = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: checkedAt + 8 * 60 * 60_000,
        }),
      { models: {} },
    )
    const send = async (
      sessionId: string,
      messageId: string,
      model = 'claude-fable-5',
      auxiliary = false,
    ) => {
      now += 10_000
      await plugin['experimental.chat.messages.transform'](
        {},
        {
          messages: [
            {
              info: {
                id: messageId,
                role: 'user',
                sessionID: sessionId,
                model: { providerID: 'anthropic', modelID: model },
              },
              parts: [{ type: 'text', text: 'hello' }],
            },
          ],
        },
      )
      const headers: Record<string, string> = {
        'x-session-affinity': sessionId,
      }
      await plugin['chat.headers'](
        {
          sessionID: sessionId,
          message: { id: messageId },
          model: { providerID: 'anthropic' },
        },
        { headers },
      )
      expect(headers['x-cortexkit-billing-lineage']).toBeDefined()
      if (auxiliary) headers['x-cortexkit-request-class'] = 'auxiliary'
      const start = sent.length
      const response = await auth.fetch(MESSAGES_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          stream: true,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      })
      await response.text()
      return { accounts: sent.slice(start), response }
    }
    return {
      plugin,
      send,
      advance: (ms: number) => {
        now += ms
      },
      respondWith: (nextStatus: number) => {
        status = nextStatus
      },
    }
  }

  test('sticky-balanced OpenCode 1 retries unconfirmed 429s twice per turn and account', async () => {
    const { send } = await setupUnconfirmed429s()
    const initial = (await send('budget-session', 'turn-one')).accounts[0]
    if (!initial) throw new Error('Initial request did not reach an account')
    expect((await send('budget-session', 'turn-one')).accounts).toEqual([
      initial,
    ])
    const moved = (await send('budget-session', 'turn-one')).accounts
    expect(moved).toHaveLength(2)
    expect(moved[0]).toBe(initial)
    expect(moved[1]).not.toBe(initial)
    const replacement = moved[1]
    if (!replacement)
      throw new Error('Third refusal did not move to an account')
    expect((await send('budget-session', 'turn-one')).accounts).toEqual([
      replacement,
    ])
    const movedAgain = (await send('budget-session', 'turn-one')).accounts
    expect(movedAgain).toEqual([replacement, initial])
  })

  test('sticky-balanced OpenCode 1 keeps unconfirmed 429 retry budgets separate per session', async () => {
    const { send } = await setupUnconfirmed429s()
    const initial = (await send('budget-session', 'turn-one')).accounts[0]
    if (!initial) throw new Error('Initial request did not reach an account')
    expect((await send('budget-session', 'turn-one')).accounts).toEqual([
      initial,
    ])
    const other = (await send('other-budget-session', 'other-turn')).accounts[0]
    if (!other) throw new Error('Independent session did not reach an account')
    expect((await send('budget-session', 'turn-one')).accounts).toHaveLength(2)
    expect((await send('other-budget-session', 'other-turn')).accounts).toEqual(
      [other],
    )
    expect(
      (await send('other-budget-session', 'other-turn')).accounts,
    ).toHaveLength(2)
  })

  test('issue #1032: OpenCode 1 moves on the third unconfirmed 429 across turns and idle', async () => {
    const { plugin, send } = await setupUnconfirmed429s()
    const initial = (await send('budget-session', 'turn-one')).accounts[0]
    if (!initial) throw new Error('Initial request did not reach an account')
    const retained = await send('budget-session', 'turn-two')
    expect(retained.accounts).toEqual([initial])
    expect(Number(retained.response.headers.get('retry-after'))).toBe(60)
    await plugin.event({
      event: {
        type: 'session.idle',
        properties: { sessionID: 'budget-session' },
      },
    })
    const third = await send('budget-session', 'turn-three')
    expect(third.accounts).toHaveLength(2)
    expect(third.accounts[0]).toBe(initial)
    expect(third.accounts[1]).not.toBe(initial)
  })

  test.each(['acceptance', 'model change', 'one-hour expiry'] as const)(
    'OpenCode 1 resets the unconfirmed 429 streak after %s',
    async (reset) => {
      const { send, advance, respondWith } = await setupUnconfirmed429s()
      const session = 'budget-reset'
      const first = await send(session, 'one')
      expect(first.accounts).toHaveLength(1)
      expect((await send(session, 'two')).accounts).toEqual(first.accounts)
      if (reset === 'acceptance') {
        respondWith(200)
        const accepted = await send(session, 'accepted')
        expect(accepted.accounts).toEqual(first.accounts)
        expect(accepted.response.status).toBe(200)
        respondWith(429)
      } else if (reset === 'model change') {
        await send(session, 'another-model', 'claude-sonnet-4-6')
      } else {
        // The helper advances ten seconds before it observes the next reply.
        advance(60 * 60_000 - 10_000)
      }
      const next = await send(session, 'three')
      expect(next.accounts).toEqual(first.accounts)
      expect(Number(next.response.headers.get('retry-after'))).toBe(60)
    },
  )

  test('audit #1032: OpenCode 1 short-retains the only eligible login before an alternate can serve', async () => {
    const { send } = await setupUnconfirmed429s(true)
    for (const turn of ['one', 'two', 'three', 'four']) {
      const refusal = await send('budget-only-login', turn)
      expect(refusal.response.status).toBe(429)
      expect(refusal.response.headers.get('retry-after')).toBe('60')
      expect(refusal.response.headers.get('retry-after-ms')).toBe('60000')
      expect(refusal.accounts).toEqual(['Bearer sk-ant-oat01-first-access'])
    }
    await updatePoolSettings((settings) => ({
      ...settings,
      quota: {
        ...(settings.quota as object),
        minimumRemaining: { five_hour: 1 },
      },
    }))
    expect((await send('budget-only-login', 'five')).accounts).toEqual([
      'Bearer sk-ant-oat01-second-access',
    ])
  })

  test('2.22.0 single-login parity: OpenCode 1 preserves both same-turn retry headers', async () => {
    const { send } = await setupUnconfirmed429s(true)
    for (const [seconds, ms] of [
      ['60', '60000'],
      ['60', '60000'],
      ['900', null],
    ]) {
      const { accounts, response } = await send(
        'budget-only-login',
        'same-turn',
      )
      expect(accounts).toEqual(['Bearer sk-ant-oat01-first-access'])
      expect(response.status).toBe(429)
      expect(response.headers.get('retry-after')).toBe(seconds)
      expect(response.headers.get('retry-after-ms')).toBe(ms)
    }
  })

  test('recheck #1032: OpenCode 1 does not short-retain after the alternate is lost', async () => {
    const { send } = await setupUnconfirmed429s(false, async (sends) => {
      if (sends !== 3) return
      await updatePoolSettings((settings) => ({
        ...settings,
        quota: {
          ...(settings.quota as object),
          minimumRemaining: { five_hour: 20 },
        },
      }))
    })
    for (const [seconds, ms] of [
      ['60', '60000'],
      ['60', '60000'],
      ['900', null],
    ]) {
      const { accounts, response } = await send(
        'budget-changing-pool',
        'same-turn',
      )
      expect(accounts).toEqual(['Bearer sk-ant-oat01-first-access'])
      expect(response.headers.get('retry-after')).toBe(seconds)
      expect(response.headers.get('retry-after-ms')).toBe(ms)
    }
  })

  test('audit #1032: OpenCode 1 auxiliary refusals do not count for the main step', async () => {
    const { send } = await setupUnconfirmed429s()
    const session = 'auxiliary-budget'
    const primary = await send(session, 'one')
    await send(session, 'title', undefined, true)
    expect((await send(session, 'two')).accounts).toEqual(primary.accounts)
    expect((await send(session, 'three')).accounts).toHaveLength(2)
  })

  async function checkUnconfirmedThalamus(
    removedOnRetry?: 'new turn' | 'same turn',
  ) {
    const { send } = await setupUnconfirmed429s()
    const key = Symbol.for('cortexkit.routing')
    const before = Reflect.get(globalThis, key)
    const asks: Record<string, unknown>[] = []
    const reports: Record<string, unknown>[] = []
    const login = (name: string) =>
      testContext.poolLogins.find((row) =>
        row.access.includes(`${name}-access`),
      )?.identity
    type Offer = { account_id: string; credential_id: string }
    const offered = (ask: Record<string, unknown> | undefined) =>
      (ask?.candidates as { accounts: Offer[] } | undefined)?.accounts
    Reflect.set(globalThis, key, () => ({
      accountFor: async (ask: Record<string, unknown>) => {
        asks.push(ask)
        const answer =
          offered(ask)?.find((row) => row.account_id === login('first')) ??
          offered(ask)?.find((row) => row.account_id === login('second'))
        if (removedOnRetry && asks.length === 4) {
          const pool = testContext.migratedPool
          if (!pool) throw new Error('Missing native pool fixture')
          const runtime = createNativeAccountRuntime({
            paths: pool.paths,
            host: 'opencode',
          })
          try {
            await runtime.remove('second')
          } finally {
            runtime.close()
          }
        }
        return answer
      },
      report: (report: Record<string, unknown>) => reports.push(report),
    }))
    try {
      const session = 'thalamus-budget'
      for (const turn of ['one', 'two'])
        expect(
          (await send(session, removedOnRetry === 'same turn' ? 'one' : turn))
            .accounts,
        ).toEqual(['Bearer sk-ant-oat01-first-access'])
      const last = await send(
        session,
        removedOnRetry === 'same turn' ? 'one' : 'three',
      )
      expect(last.accounts).toEqual([
        'Bearer sk-ant-oat01-first-access',
        ...(removedOnRetry ? [] : ['Bearer sk-ant-oat01-second-access']),
      ])
      if (removedOnRetry) {
        expect(last.response.status).toBe(429)
        expect(last.response.headers.get('retry-after')).toBe(
          removedOnRetry === 'same turn' ? '900' : '60',
        )
        expect(last.response.headers.get('retry-after-ms')).toBe(
          removedOnRetry === 'same turn' ? null : '60000',
        )
        expect(offered(asks[3])?.map((row) => row.account_id)).toContain(
          login('second'),
        )
      }
      expect(asks).toHaveLength(4)
      expect(offered(asks.at(-1))?.map((row) => row.account_id)).not.toContain(
        login('first'),
      )
      expect(asks.some((ask) => ask.mode === 'continue')).toBe(false)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(reports.some((report) => report.outcome === 'exhausted')).toBe(
        false,
      )
    } finally {
      if (before === undefined) Reflect.deleteProperty(globalThis, key)
      else Reflect.set(globalThis, key, before)
    }
  }

  test('OpenCode 1 makes an ordinary Thalamus ask without the third unconfirmed refuser', async () => {
    await checkUnconfirmedThalamus()
  })

  test.each(['new turn', 'same turn'] as const)(
    'recheck2 #1032: OpenCode 1 keeps the %s retry decision when Thalamus returns a removed login',
    checkUnconfirmedThalamus,
  )

  test('fetch wrapper adds beta=true to /v1/messages URL', async () => {
    await useTempAccountFile(createFallbackStorage({ accounts: [] }), {
      access: 'sk-ant-oat01-token',
      refresh: 'refresh',
      expires: Date.now() + 100000,
    })
    let capturedUrl: string | undefined

    globalThis.fetch = mock(
      withNativeAdmission((input: any) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
              }),
              { status: 200 },
            ),
          )
        }
        capturedUrl = url
        return Promise.resolve(new Response(null, { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-token',
          refresh: 'refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    await result.fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      body: '{}',
    })

    expect(capturedUrl).toContain('beta=true')
  })

  test('fetch wrapper retries with a fallback account on configured status', async () => {
    await useTempAccountFile(createFallbackStorage())
    const authorizations: string[] = []

    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        if (extractUrl(input).includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
              }),
              { status: 200 },
            ),
          )
        }
        const authHeader = init?.headers?.get('authorization')
        authorizations.push(authHeader)
        if (authHeader === 'Bearer sk-ant-oat01-main-access') {
          return Promise.resolve(new Response('limited', { status: 429 }))
        }
        return Promise.resolve(new Response('ok', { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    const response = await result.fetch(MESSAGES_URL, EMPTY_POST)

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('ok')
    expect(authorizations).toEqual([
      'Bearer sk-ant-oat01-main-access',
      'Bearer sk-ant-oat01-fallback-access',
    ])
  })

  test('fetch wrapper uses fallback first when routing mode is fallback-first', async () => {
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({ routing: { mode: 'fallback-first' } }),
      ),
    )
    const authorizations: string[] = []

    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        if (extractUrl(input).includes('/api/oauth/usage')) {
          throw new Error('fallback-first should use cached quota in this test')
        }
        authorizations.push(init?.headers?.get('authorization'))
        return Promise.resolve(new Response('fallback ok', { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    const response = await result.fetch(MESSAGES_URL, EMPTY_POST)

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('fallback ok')
    expect(authorizations).toEqual(['Bearer sk-ant-oat01-fallback-access'])
  })

  test('main-first tries an OAuth fallback whose quota is unknown after main fails', async () => {
    const expires = Date.now() + 5 * 60 * 60_000
    await useTempAccountFile(
      createFallbackStorage({
        quota: {
          enabled: true,
          checkIntervalMinutes: 5,
          minimumRemaining: { five_hour: 10, seven_day: 20 },
          failClosedOnUnknownQuota: false,
        },
        accounts: [
          {
            id: 'unknown-fallback',
            type: 'oauth',
            access: 'sk-ant-oat01-unknown-fallback-access',
            refresh: 'unknown-fallback-refresh',
            expires,
          },
        ],
      }),
    )
    const authorizations: string[] = []
    globalThis.fetch = mock(
      withNativeAdmission((input: any, init?: RequestInit) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          return Promise.reject(new Error('quota source unavailable'))
        }
        const authorization =
          new Headers(init?.headers).get('authorization') ?? ''
        authorizations.push(authorization)
        return Promise.resolve(
          new Response(
            authorization === 'Bearer sk-ant-oat01-main-access'
              ? 'limited'
              : 'ok',
            {
              status:
                authorization === 'Bearer sk-ant-oat01-main-access' ? 429 : 200,
            },
          ),
        )
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth' as const,
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires,
        }),
      { models: {} },
    )

    const response = await result.fetch(MESSAGES_URL, EMPTY_POST)
    expect(response.status).toBe(200)
    expect(authorizations).toEqual([
      'Bearer sk-ant-oat01-main-access',
      'Bearer sk-ant-oat01-unknown-fallback-access',
    ])
  })

  test('fallback-first tries an OAuth fallback whose quota is unknown before main', async () => {
    const expires = Date.now() + 5 * 60 * 60_000
    // The account is known; only its quota is unknown.
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          routing: { mode: 'fallback-first' },
          quota: {
            ...createFallbackStorage().quota,
            failClosedOnUnknownQuota: false,
          },
          accounts: [
            {
              id: 'unknown-fallback',
              type: 'oauth',
              access: 'sk-ant-oat01-unknown-fallback-access',
              refresh: 'unknown-fallback-refresh',
              expires,
            },
          ],
        }),
      ),
    )
    const authorizations: string[] = []
    globalThis.fetch = mock(
      withNativeAdmission((input: any, init?: RequestInit) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          return Promise.reject(new Error('quota source unavailable'))
        }
        const authorization =
          new Headers(init?.headers).get('authorization') ?? ''
        authorizations.push(authorization)
        return Promise.resolve(new Response('fallback ok', { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth' as const,
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires,
        }),
      { models: {} },
    )

    const response = await result.fetch(MESSAGES_URL, EMPTY_POST)

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('fallback ok')
    expect(authorizations).toEqual([
      'Bearer sk-ant-oat01-unknown-fallback-access',
    ])
  })

  test('fallback-first rejects an OAuth fallback whose quota is unknown under fail-closed', async () => {
    await expectUnknownQuotaAdmissionBlocked(
      bindPoolAccounts(
        createFallbackStorage({
          routing: { mode: 'fallback-first' },
          accounts: [
            {
              id: 'unknown-fallback',
              type: 'oauth',
              access: 'sk-ant-oat01-unknown-fallback-access',
              refresh: 'unknown-fallback-refresh',
              expires: Date.now() + 5 * 60 * 60_000,
            },
          ],
        }),
      ),
    )
  })

  test('successful fallback-first request advances the every-N counter and refreshes the served fallback', async () => {
    // The request counter must increment before the fallback-first
    // early return, so a served fallback's active-route every-N refresh fires.
    await useTempAccountFile(
      createFallbackStorage({
        routing: { mode: 'fallback-first' },
        quota: {
          enabled: true,
          checkIntervalMinutes: 5,
          minimumRemaining: { five_hour: 10, seven_day: 20 },
          refreshEveryNRequests: 1,
          mainQuota: {
            five_hour: {
              usedPercent: 0,
              remainingPercent: 100,
              checkedAt: Date.now(),
            },
            seven_day: {
              usedPercent: 0,
              remainingPercent: 100,
              checkedAt: Date.now(),
            },
          },
          mainQuotaCheckedAt: Date.now(),
          mainQuotaToken: tokenFingerprint('sk-ant-oat01-main-access'),
        },
      }),
    )
    const usageTokens: string[] = []
    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          usageTokens.push(
            new Headers(init?.headers).get('authorization') ?? '',
          )
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 20 },
                seven_day: { utilization: 20 },
              }),
              { status: 200 },
            ),
          )
        }
        return Promise.resolve(new Response('fallback ok', { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    const response = await result.fetch(MESSAGES_URL, EMPTY_POST)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('fallback ok')

    // The active-route refresh is fire-and-forget; wait for it to land.
    for (
      let i = 0;
      i < 50 && !usageTokens.includes('Bearer sk-ant-oat01-fallback-access');
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(usageTokens).toContain('Bearer sk-ant-oat01-fallback-access')
  })

  test('fallback-first routing does not refresh expired main oauth when fallback succeeds', async () => {
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          routing: { mode: 'fallback-first' },
          refresh: { enabled: false },
        }),
      ),
      {
        access: 'sk-ant-oat01-expired-main-access',
        refresh: 'main-refresh',
        expires: Date.now() - 1000,
      },
    )
    let tokenRefreshCalls = 0
    const authorizations: string[] = []

    globalThis.fetch = mock(
      withNativeBootstrap((input: any, init: any) => {
        const url = extractUrl(input)
        if (url.includes('/v1/oauth/token')) {
          tokenRefreshCalls += 1
          return Promise.resolve(
            new Response('should not refresh', { status: 500 }),
          )
        }
        if (url.includes('/api/oauth/usage')) {
          throw new Error('fallback-first should use cached quota in this test')
        }
        authorizations.push(init?.headers?.get('authorization'))
        return Promise.resolve(new Response('fallback ok', { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-expired-main-access',
          refresh: 'main-refresh',
          expires: Date.now() - 1000,
        }),
      { models: {} },
    )

    const response = await result.fetch(MESSAGES_URL, EMPTY_POST)

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('fallback ok')
    expect(tokenRefreshCalls).toBe(0)
    expect(authorizations).toEqual(['Bearer sk-ant-oat01-fallback-access'])
  })

  test('fallback-first routing tries main when no fallback account is usable', async () => {
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          routing: { mode: 'fallback-first' },
          accounts: [
            {
              id: 'fallback-low',
              type: 'oauth',
              access: 'sk-ant-oat01-fallback-access',
              refresh: 'fallback-refresh',
              expires: Date.now() + 5 * 60 * 60 * 1000,
              quota: {
                five_hour: {
                  usedPercent: 95,
                  remainingPercent: 5,
                  checkedAt: Date.now(),
                },
                seven_day: {
                  usedPercent: 10,
                  remainingPercent: 90,
                  checkedAt: Date.now(),
                },
              },
            },
          ],
        }),
      ),
    )
    const authorizations: string[] = []

    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        if (extractUrl(input).includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
              }),
              { status: 200 },
            ),
          )
        }
        authorizations.push(init?.headers?.get('authorization'))
        return Promise.resolve(new Response('main ok', { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    const response = await result.fetch(MESSAGES_URL, EMPTY_POST)

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('main ok')
    expect(authorizations).toEqual(['Bearer sk-ant-oat01-main-access'])
  })

  test('fetch wrapper skips main account when quota policy is already exhausted', async () => {
    await useTempAccountFile(bindPoolAccounts(createFallbackStorage()))
    const messageAuthorizations: string[] = []

    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 100 },
              }),
              { status: 200 },
            ),
          )
        }

        messageAuthorizations.push(init?.headers?.get('authorization'))
        return Promise.resolve(new Response('fallback ok', { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    const response = await result.fetch(MESSAGES_URL, EMPTY_POST)

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('fallback ok')
    expect(messageAuthorizations).toEqual([
      'Bearer sk-ant-oat01-fallback-access',
    ])
  })

  test('quota refresh toasts are disabled by default', async () => {
    const storage = createFallbackStorage({ accounts: [] })
    await useTempAccountFile(storage)
    const showToast = mock(() => Promise.resolve())
    const mockClient = {
      ...createMockClient(),
      tui: { showToast },
    }

    globalThis.fetch = mock(
      withNativeAdmission((input: any) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0.25 },
                seven_day: { utilization: 0.3 },
              }),
              { status: 200 },
            ),
          )
        }
        return Promise.resolve(new Response('main ok', { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin(mockClient as any)
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    await result.fetch(MESSAGES_URL, EMPTY_POST)

    expect(showToast).not.toHaveBeenCalled()
  })

  test('quota refresh toasts can be enabled explicitly', async () => {
    const storage = createFallbackStorage({ accounts: [] })
    storage.quota = { ...storage.quota, showToasts: true }
    await useTempAccountFile(storage)
    const showToast = mock(() => Promise.resolve())
    const mockClient = {
      ...createMockClient(),
      tui: { showToast },
    }

    globalThis.fetch = mock(
      withNativeAdmission((input: any) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0.25 },
                seven_day: { utilization: 0.3 },
              }),
              { status: 200 },
            ),
          )
        }
        return Promise.resolve(new Response('main ok', { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin(mockClient as any)
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    await result.fetch(MESSAGES_URL, EMPTY_POST)

    expect(showToast).toHaveBeenCalledWith({
      body: {
        title: 'Claude Quota',
        message: expect.stringContaining('main · active'),
        variant: 'info',
        duration: 5000,
      },
    })
  })

  test('fetch wrapper caches exhausted main quota until reset time', async () => {
    await useTempAccountFile(bindPoolAccounts(createFallbackStorage()))
    let quotaCalls = 0
    const messageAuthorizations: string[] = []
    const resetAt = new Date(Date.now() + 18 * 60 * 60 * 1000).toISOString()

    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          quotaCalls += 1
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 100, resets_at: resetAt },
              }),
              { status: 200 },
            ),
          )
        }

        messageAuthorizations.push(init?.headers?.get('authorization'))
        return Promise.resolve(new Response('fallback ok', { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    await result.fetch(MESSAGES_URL, EMPTY_POST)
    await result.fetch(MESSAGES_URL, EMPTY_POST)

    expect(quotaCalls).toBe(1)
    expect(messageAuthorizations).toEqual([
      'Bearer sk-ant-oat01-fallback-access',
      'Bearer sk-ant-oat01-fallback-access',
    ])
  })

  test('fetch wrapper refreshes stale usable main quota in background', async () => {
    const originalDateNow = Date.now
    let now = originalDateNow()
    Date.now = mock(() => now) as unknown as typeof Date.now
    await useTempAccountFile(
      createFallbackStorage({
        accounts: [],
        quota: {
          enabled: true,
          checkIntervalMinutes: 1,
          minimumRemaining: { five_hour: 10, seven_day: 20 },
          failClosedOnUnknownQuota: true,
        },
      }),
    )

    let quotaCalls = 0
    let messageCalls = 0
    globalThis.fetch = mock(
      withNativeAdmission((input: any) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          quotaCalls += 1
          if (quotaCalls > 1) return new Promise<Response>(() => {})
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
              }),
              { status: 200 },
            ),
          )
        }
        messageCalls += 1
        return Promise.resolve(
          new Response(`message-${messageCalls}`, { status: 200 }),
        )
      }),
    ) as unknown as typeof fetch

    try {
      const plugin = await getPlugin()
      const result = await plugin.auth.loader(
        () =>
          Promise.resolve({
            type: 'oauth',
            access: 'sk-ant-oat01-main-access',
            refresh: 'main-refresh',
            expires: now + 1_000_000,
          }),
        { models: {} },
      )

      expect(await (await result.fetch(MESSAGES_URL, EMPTY_POST)).text()).toBe(
        'message-1',
      )
      now += 120000
      // The second quota fetch never resolves. A correct background refresh
      // still lets the model response settle; a blocking implementation hits
      // this deadlock backstop regardless of machine speed.
      let timeout: ReturnType<typeof setTimeout> | undefined
      const second = await Promise.race([
        result
          .fetch(MESSAGES_URL, EMPTY_POST)
          .then((response: Response) => response.text()),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error('model request blocked on quota refresh')),
            2_000,
          )
        }),
      ]).finally(() => {
        if (timeout) clearTimeout(timeout)
      })

      expect(second).toBe('message-2')
      // Background quota refresh involves file-lock I/O; poll until it fires
      // instead of sleeping a fixed interval (flaky under CI load). Date.now
      // is mocked here, so the deadline uses the real clock.
      const refreshDeadline = originalDateNow() + 5000
      while (quotaCalls < 2 && originalDateNow() < refreshDeadline) {
        await new Promise((r) => setTimeout(r, 10))
      }
      expect(quotaCalls).toBe(2)
      expect(messageCalls).toBe(2)
    } finally {
      Date.now = originalDateNow
    }
  })

  test('async main refresh does not clobber the active fallback in the sidebar', async () => {
    const staleCheckedAt = Date.now() - 100 * 60_000 // far past → main quota is stale
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          quota: {
            enabled: true,
            checkIntervalMinutes: 5,
            minimumRemaining: { five_hour: 10, seven_day: 20 },
            failClosedOnUnknownQuota: true,
            // The cached five-hour quota is stale, with 5% remaining below the 10% routing minimum.
            mainQuota: {
              five_hour: {
                usedPercent: 95,
                remainingPercent: 5,
                checkedAt: staleCheckedAt,
              },
              seven_day: {
                usedPercent: 10,
                remainingPercent: 90,
                checkedAt: staleCheckedAt,
              },
            },
            mainQuotaCheckedAt: staleCheckedAt,
            // Associate the cached main quota with the fingerprint of the loader's access token.
            mainQuotaToken: tokenFingerprint('sk-ant-oat01-main-access'),
          } as AccountStorage['quota'],
        }),
      ),
    )

    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0.95 },
                seven_day: { utilization: 0.1 },
              }),
              { status: 200 },
            ),
          )
        }
        // Anthropic messages call — fallback serves 200, main would not be reached.
        return Promise.resolve(new Response('ok', { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    await result.fetch(MESSAGES_URL, {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-opus-4-8',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    })
    // Fallback served → active id should be the fallback.
    const state = await waitForSidebarState(
      (candidate) =>
        candidate.activeId === 'fallback-1' && candidate.route === 'fallback',
    )
    expect(state.route).toBe('fallback')

    // The callback must preserve the active fallback instead of selecting main.
    await drainSidebarWrites()
    const after = await getSidebarState()
    expect(after.activeId).toBe('fallback-1')
  })

  test('fetch wrapper retries with fallback when main streaming body reports rate limit', async () => {
    await useTempAccountFile(bindPoolAccounts(createFallbackStorage()))
    const authorizations: string[] = []

    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        if (extractUrl(input).includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
              }),
              { status: 200 },
            ),
          )
        }
        const authHeader = init?.headers?.get('authorization')
        authorizations.push(authHeader)
        if (authHeader === 'Bearer sk-ant-oat01-main-access') {
          return Promise.resolve(
            new Response(
              'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account rate limit"}}\n\n',
              { status: 200 },
            ),
          )
        }
        return Promise.resolve(
          new Response('data: {"type":"message_stop"}\n\n', { status: 200 }),
        )
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    const response = await result.fetch(MESSAGES_URL, EMPTY_POST)

    expect(response.status).toBe(200)
    expect(await response.text()).toContain('message_stop')
    expect(authorizations).toEqual([
      'Bearer sk-ant-oat01-main-access',
      'Bearer sk-ant-oat01-fallback-access',
    ])
  })

  test('fetch wrapper returns inspected streaming rate limit response when fallbacks are unavailable', async () => {
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          accounts: [
            {
              id: 'fallback-low',
              type: 'oauth',
              access: 'sk-ant-oat01-fallback-access',
              refresh: 'fallback-refresh',
              expires: Date.now() + 5 * 60 * 60 * 1000,
              quota: {
                five_hour: {
                  usedPercent: 95,
                  remainingPercent: 5,
                  checkedAt: Date.now(),
                },
                seven_day: {
                  usedPercent: 10,
                  remainingPercent: 90,
                  checkedAt: Date.now(),
                },
              },
            },
          ],
        }),
      ),
    )
    const authorizations: string[] = []

    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        if (extractUrl(input).includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
              }),
              { status: 200 },
            ),
          )
        }
        authorizations.push(init?.headers?.get('authorization'))
        return Promise.resolve(
          new Response(
            'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account rate limit"}}\n\n',
            { status: 200 },
          ),
        )
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    const response = await result.fetch(MESSAGES_URL, EMPTY_POST)

    expect(response.status).toBe(200)
    expect(await response.text()).toContain('rate_limit_error')
    expect(authorizations).toEqual(['Bearer sk-ant-oat01-main-access'])
  })

  test('fetch wrapper does not use fallback accounts below quota thresholds', async () => {
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          accounts: [
            {
              id: 'fallback-low',
              type: 'oauth',
              access: 'sk-ant-oat01-fallback-access',
              refresh: 'fallback-refresh',
              expires: Date.now() + 5 * 60 * 60 * 1000,
              quota: {
                five_hour: {
                  usedPercent: 95,
                  remainingPercent: 5,
                  checkedAt: Date.now(),
                },
                seven_day: {
                  usedPercent: 10,
                  remainingPercent: 90,
                  checkedAt: Date.now(),
                },
              },
            },
          ],
        }),
      ),
    )
    let calls = 0

    globalThis.fetch = mock(
      withNativeAdmission((input: any) => {
        if (extractUrl(input).includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
              }),
              { status: 200 },
            ),
          )
        }
        calls += 1
        return Promise.resolve(new Response('limited', { status: 429 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    const response = await result.fetch(MESSAGES_URL, EMPTY_POST)

    expect(response.status).toBe(429)
    expect(await response.text()).toBe('limited')
    expect(calls).toBe(1)
  })

  test('fetch wrapper avoids fallback retries for non-replayable request bodies', async () => {
    await useTempAccountFile(bindPoolAccounts(createFallbackStorage()))
    let calls = 0
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('hello'))
        controller.close()
      },
    })

    globalThis.fetch = mock(
      withNativeAdmission(() => {
        calls += 1
        return Promise.resolve(new Response('limited', { status: 429 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )

    const response = await result.fetch(MESSAGES_URL, {
      method: 'POST',
      body: stream,
      duplex: 'half',
    })

    expect(response.status).toBe(429)
    expect(calls).toBe(1)
  })

  test('OC1 local sticky admission refreshes an expired Fable scope before using it as unknown', async () => {
    const checkedAt = Date.now()
    let now = checkedAt
    Date.now = mock(() => now)
    const quota = {
      checkedAt,
      five_hour: { usedPercent: 10, remainingPercent: 90, checkedAt },
      seven_day: { usedPercent: 10, remainingPercent: 90, checkedAt },
      scoped: [
        {
          id: 'fable-weekly',
          title: 'Fable weekly',
          modelName: 'Fable',
          usedPercent: 100,
          remainingPercent: 0,
          checkedAt,
          resetsAt: new Date(checkedAt + 60_000).toISOString(),
        },
      ],
    }
    const main = {
      type: 'oauth' as const,
      access: 'sk-ant-oat01-main-access',
      refresh: 'main-refresh',
      expires: checkedAt + 3600_000,
    }
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          routing: { mode: 'sticky-balanced' },
          quota: {
            enabled: true,
            failClosedOnUnknownQuota: false,
            mainQuota: quota,
            mainQuotaCheckedAt: checkedAt,
            mainQuotaToken: tokenFingerprint(main.access),
          },
          accounts: [
            {
              ...main,
              id: 'work',
              access: 'sk-ant-oat01-work-access',
              refresh: 'work-refresh',
              quota,
            },
          ],
        }),
      ),
      main,
    )
    let probes = 0
    let sent = 0
    globalThis.fetch = mock(
      withNativeAdmission((input: Parameters<typeof fetch>[0]) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          probes++
          return new Response('quota service unavailable', { status: 503 })
        }
        if (!url.includes('/v1/messages')) return Response.json({})
        sent++
        return new Response('ok\n\ndata: {"type":"message_stop"}\n\n')
      }),
    ) as unknown as typeof fetch
    const loader = await (await getPlugin()).auth.loader(async () => main, {
      models: {},
    })
    const send = (sessionId: string) =>
      loader.fetch(MESSAGES_URL, {
        method: 'POST',
        headers: { 'x-session-affinity': sessionId },
        body: JSON.stringify({
          model: 'claude-fable-5',
          stream: true,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      })
    const live = await send('local-live-fable')
    expect(live.ok).toBe(false)
    expect(sent).toBe(0)
    expect(probes).toBe(0)
    now += 120_000
    const recovered = await send('local-expired-fable')
    expect(recovered.status).toBe(200)
    expect(sent).toBe(1)
    expect(probes).toBeGreaterThan(0)
  })

  test('sticky-balanced assigns cold Fable to abundant quota and routes direct Opus independently', async () => {
    const checkedAt = Date.now()
    const quota = (fableRemaining: number) => ({
      checkedAt,
      five_hour: {
        usedPercent: 0,
        remainingPercent: 100,
        checkedAt,
      },
      seven_day: {
        usedPercent: 100 - fableRemaining,
        remainingPercent: Math.max(40, fableRemaining),
        resetsAt: new Date(checkedAt + 4 * 24 * 60 * 60_000).toISOString(),
        checkedAt,
      },
      scoped: [
        {
          id: 'claude-weekly-scoped-fable',
          title: 'Fable only',
          modelName: 'Fable',
          usedPercent: 100 - fableRemaining,
          remainingPercent: fableRemaining,
          resetsAt: new Date(checkedAt + 4 * 24 * 60 * 60_000).toISOString(),
          checkedAt,
        },
      ],
    })
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          routing: { mode: 'sticky-balanced' },
          quota: {
            enabled: true,
            checkIntervalMinutes: 5,
            minimumRemaining: { five_hour: 1, seven_day: 1 },
            failClosedOnUnknownQuota: true,
            mainQuota: quota(0),
            mainQuotaCheckedAt: checkedAt,
            mainQuotaToken: tokenFingerprint('sk-ant-oat01-main-access'),
          },
          accounts: [
            {
              id: 'yiyi',
              type: 'oauth',
              access: 'sk-ant-oat01-scarce-access',
              refresh: 'scarce-refresh',
              expires: checkedAt + 5 * 60 * 60_000,
              quota: quota(13),
            },
            {
              id: 'ufuk2',
              type: 'oauth',
              access: 'sk-ant-oat01-abundant-access',
              refresh: 'abundant-refresh',
              expires: checkedAt + 5 * 60 * 60_000,
              quota: quota(98),
            },
          ],
        }),
      ),
    )
    const models: string[] = []
    const authorizations: string[] = []
    let rejectMain = false
    const successSse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ok"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('')
    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
              }),
              { status: 200 },
            ),
          )
        }
        if (!url.includes('/v1/messages')) {
          return Promise.resolve(new Response('{}', { status: 200 }))
        }
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        if (body.max_tokens === 0) {
          return Promise.resolve(new Response('{}', { status: 200 }))
        }
        models.push(String(body.model))
        const authorization =
          new Headers(init?.headers).get('authorization') ?? ''
        authorizations.push(authorization)
        if (rejectMain && authorization === 'Bearer sk-ant-oat01-main-access') {
          return Promise.resolve(new Response('forbidden', { status: 403 }))
        }
        return Promise.resolve(new Response(successSse, { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin(createMockClient())
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: checkedAt + 100_000,
        }),
      { models: {} },
    )
    const request = {
      method: 'POST',
      headers: { 'x-session-affinity': 'ses_sticky_fable' },
      body: JSON.stringify({
        model: 'claude-fable-5',
        max_tokens: 128_000,
        stream: true,
        system: [{ type: 'text', text: 'stable system' }],
        messages: [{ role: 'user', content: 'hello' }],
      }),
    }

    const fable = await result.fetch(MESSAGES_URL, request)
    await fable.text()
    expect(models).toEqual(['claude-fable-5'])
    expect(authorizations).toEqual(['Bearer sk-ant-oat01-abundant-access'])

    const directOpus = await result.fetch(MESSAGES_URL, {
      ...request,
      headers: { 'x-session-affinity': 'ses_direct_opus' },
      body: JSON.stringify({
        model: 'claude-opus-4-8',
        max_tokens: 128_000,
        stream: true,
        messages: [{ role: 'user', content: 'direct Opus' }],
      }),
    })
    await directOpus.text()
    expect(authorizations.at(-1)).toBe('Bearer sk-ant-oat01-main-access')

    rejectMain = true
    const migratedOpus = await result.fetch(MESSAGES_URL, {
      ...request,
      headers: { 'x-session-affinity': 'ses_direct_opus_migration' },
      body: JSON.stringify({
        model: 'claude-opus-4-8',
        stream: true,
        messages: [{ role: 'user', content: 'migrate Opus' }],
      }),
    })
    await migratedOpus.text()
    expect(authorizations.slice(-2)).toEqual([
      'Bearer sk-ant-oat01-main-access',
      'Bearer sk-ant-oat01-scarce-access',
    ])
  })

  test('sticky-balanced reselects after a model change without waiting for the sidebar or publishing stale routing', async () => {
    const checkedAt = Date.now()
    const quota = (fableRemaining: number) => ({
      checkedAt,
      five_hour: {
        usedPercent: 0,
        remainingPercent: 100,
        checkedAt,
      },
      seven_day: {
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: new Date(checkedAt + 4 * 24 * 60 * 60_000).toISOString(),
        checkedAt,
      },
      scoped: [
        {
          id: 'claude-weekly-scoped-fable',
          title: 'Fable only',
          modelName: 'Fable',
          usedPercent: 100 - fableRemaining,
          remainingPercent: fableRemaining,
          resetsAt: new Date(checkedAt + 4 * 24 * 60 * 60_000).toISOString(),
          checkedAt,
        },
      ],
    })
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          routing: { mode: 'sticky-balanced' },
          quota: {
            enabled: true,
            checkIntervalMinutes: 5,
            minimumRemaining: { five_hour: 1, seven_day: 1 },
            failClosedOnUnknownQuota: true,
            mainQuota: quota(0),
            mainQuotaCheckedAt: checkedAt,
            mainQuotaToken: tokenFingerprint('sk-ant-oat01-main-access'),
          },
          accounts: [
            {
              id: 'fable-rich',
              type: 'oauth',
              access: 'sk-ant-oat01-fable-rich-access',
              refresh: 'fable-rich-refresh',
              expires: checkedAt + 5 * 60 * 60_000,
              quota: quota(100),
            },
          ],
        }),
      ),
    )
    const authorizations: string[] = []
    const successSse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ok"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('')
    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
              }),
              { status: 200 },
            ),
          )
        }
        if (!url.includes('/v1/messages')) {
          return Promise.resolve(new Response('{}', { status: 200 }))
        }
        authorizations.push(
          new Headers(init?.headers).get('authorization') ?? '',
        )
        return Promise.resolve(new Response(successSse, { status: 200 }))
      }),
    ) as unknown as typeof fetch

    const lifetime = getBodyLifetime(testContext)
    let onSidebarReload: (() => Promise<void>) | undefined
    const plugin = await getPlugin(createMockClient(), undefined, {
      beforeSidebarAccountReload: () => onSidebarReload?.(),
    })
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: checkedAt + 100_000,
        }),
      { models: {} },
    )
    const request = (model: string) => ({
      method: 'POST',
      headers: { 'x-session-affinity': 'ses_user_model_change' },
      body: JSON.stringify({
        model,
        max_tokens: 128_000,
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    })

    const holdNextSidebarReload = () => {
      const entered = lifetime.gate()
      const release = lifetime.gate()
      onSidebarReload = () => {
        onSidebarReload = undefined
        entered.open()
        return release.wait
      }
      return { entered: entered.wait, release: release.open }
    }
    const fetchFableWithSidebarHeld = async (
      gate: ReturnType<typeof holdNextSidebarReload>,
    ) => {
      const pending: Promise<Response> = result.fetch(
        MESSAGES_URL,
        request('claude-fable-5-1'),
      )
      lifetime.trackDetached(pending)
      const [, response] = await withDeadlockGuard(
        Promise.all([gate.entered, pending]),
        2_000,
        'Sticky response waited for the sidebar account reload',
      )
      expect(response.status).toBe(200)
      await response.text()
    }

    const first = holdNextSidebarReload()
    try {
      await fetchFableWithSidebarHeld(first)
      expect((await getSidebarState()).activeId).not.toBe('fable-rich')
      const published = waitForSidebarState(
        (state) =>
          state.activeId === 'fable-rich' && state.route === 'sticky-balanced',
      )
      first.release()
      await published
    } finally {
      first.release()
    }

    const older = holdNextSidebarReload()
    try {
      await fetchFableWithSidebarHeld(older)
      await (await result.fetch(MESSAGES_URL, request('claude-opus-5'))).text()
      await waitForSidebarState(
        (state) =>
          state.activeId === 'main' && state.route === 'sticky-balanced',
      )
    } finally {
      older.release()
    }
    await plugin.dispose()
    expect(await getSidebarState()).toMatchObject({
      activeId: 'main',
      route: 'sticky-balanced',
    })

    expect(authorizations).toEqual([
      'Bearer sk-ant-oat01-fable-rich-access',
      'Bearer sk-ant-oat01-fable-rich-access',
      'Bearer sk-ant-oat01-main-access',
    ])
  })

  test('sticky-balanced reports main re-login instead of falling through when no fallback can serve the requested model', async () => {
    const checkedAt = Date.now()
    const quota = (fableRemaining: number) => ({
      checkedAt,
      five_hour: {
        usedPercent: 0,
        remainingPercent: 100,
        checkedAt,
      },
      seven_day: {
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: new Date(checkedAt + 4 * 24 * 60 * 60_000).toISOString(),
        checkedAt,
      },
      scoped: [
        {
          id: 'claude-weekly-scoped-fable',
          title: 'Fable only',
          modelName: 'Fable',
          usedPercent: 100 - fableRemaining,
          remainingPercent: fableRemaining,
          resetsAt: new Date(checkedAt + 4 * 24 * 60 * 60_000).toISOString(),
          checkedAt,
        },
      ],
    })
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          routing: { mode: 'sticky-balanced' },
          refresh: {
            enabled: true,
            intervalMinutes: 10,
            refreshBeforeExpiryMinutes: 240,
            mainLastRefreshError: {
              message:
                'Claude OAuth refresh failed: 400 — {"error":"invalid_grant"}',
              checkedAt,
              nextRetryAt: checkedAt + 24 * 60 * 60_000,
              retryCount: 1,
              tokenHash: hashRefreshToken('main-refresh'),
              status: 400,
              permanent: true,
            },
          },
          quota: {
            enabled: true,
            checkIntervalMinutes: 5,
            minimumRemaining: { five_hour: 1, seven_day: 1 },
            failClosedOnUnknownQuota: true,
            mainQuota: quota(88),
            mainQuotaCheckedAt: checkedAt,
            mainQuotaToken: tokenFingerprint('sk-ant-oat01-main-access'),
          },
          accounts: [
            {
              id: 'fallback-a',
              type: 'oauth',
              access: 'sk-ant-oat01-fallback-a-access',
              refresh: 'fallback-a-refresh',
              expires: checkedAt + 5 * 60 * 60_000,
              quota: quota(0),
            },
            {
              id: 'fallback-b',
              type: 'oauth',
              access: 'sk-ant-oat01-fallback-b-access',
              refresh: 'fallback-b-refresh',
              expires: checkedAt + 5 * 60 * 60_000,
              quota: quota(0),
            },
          ],
        }),
      ),
      {
        access: 'sk-ant-oat01-main-access',
        refresh: 'main-refresh',
        expires: checkedAt - 1,
      },
    )
    let messageRequests = 0
    let reLoginQuotaPolls = 0
    const servedAuthorizations: Array<string | null> = []
    globalThis.fetch = mock(
      withNativeAdmission(
        (input: string | URL | Request, init?: RequestInit) => {
          const url = extractUrl(input)
          if (url.includes('/api/oauth/usage')) {
            reLoginQuotaPolls += 1
            return Promise.resolve(
              Response.json({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
                limits: [
                  {
                    kind: 'weekly_scoped',
                    group: 'weekly',
                    percent: 12,
                    scope: { model: { display_name: 'Fable' } },
                  },
                ],
              }),
            )
          }
          if (url.includes('/v1/messages')) {
            messageRequests += 1
            servedAuthorizations.push(
              new Headers(init?.headers).get('authorization'),
            )
          }
          return Promise.resolve(new Response('{}', { status: 200 }))
        },
      ),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const currentAuth = {
      type: 'oauth' as const,
      access: 'sk-ant-oat01-main-access',
      refresh: 'main-refresh',
      expires: checkedAt - 1,
    }
    const result = await plugin.auth.loader(
      () => Promise.resolve(currentAuth),
      { models: {} },
    )
    const response = await result.fetch(MESSAGES_URL, {
      method: 'POST',
      headers: { 'x-session-affinity': 'ses_sticky_no_fable_route' },
      body: JSON.stringify({
        model: 'claude-fable-5',
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    })

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({
      type: 'error',
      error: {
        type: 'authentication_error',
        message:
          'Main Claude OAuth account requires re-login, and no fallback OAuth account is currently routable for Fable. Other OAuth routes are blocked by quota policy: Fable scoped limit.',
      },
    })
    expect(messageRequests).toBe(0)

    await replacePoolMainLogin({
      access: 'sk-ant-oat01-main-access',
      refresh: 'relogged-main-refresh',
      expires: checkedAt + 5 * 60 * 60_000,
    })
    const recovered = await result.fetch(MESSAGES_URL, {
      method: 'POST',
      headers: { 'x-session-affinity': 'ses_sticky_no_fable_route' },
      body: JSON.stringify({
        model: 'claude-fable-5',
        stream: true,
        messages: [{ role: 'user', content: 'after re-login' }],
      }),
    })

    expect(recovered.status).toBe(200)
    expect(messageRequests).toBe(1)
    expect(servedAuthorizations).toEqual(['Bearer sk-ant-oat01-main-access'])
    expect(reLoginQuotaPolls).toBe(1)
    const saved = await readAccountStorage()
    expect(saved?.refresh?.mainLastRefreshError).toBeUndefined()
    expect(saved?.quota?.mainQuota?.scoped?.[0]?.remainingPercent).toBe(88)
    expect(saved?.quota?.mainQuota?.accountIdentity).toBe(poolMainIdentity())
  })

  test('sticky-balanced uses API routes only after confirmed OAuth exhaustion', async () => {
    const checkedAt = Date.now()
    const quota = (remainingPercent: number) => ({
      checkedAt,
      five_hour: {
        usedPercent: 100 - remainingPercent,
        remainingPercent,
        checkedAt,
      },
      seven_day: {
        usedPercent: 100 - remainingPercent,
        remainingPercent,
        checkedAt,
      },
      scoped: [
        {
          id: 'claude-weekly-scoped-fable',
          title: 'Fable only',
          modelName: 'Fable',
          usedPercent: 100 - remainingPercent,
          remainingPercent,
          checkedAt,
        },
      ],
    })
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          routing: { mode: 'sticky-balanced' },
          quota: {
            enabled: true,
            checkIntervalMinutes: 5,
            minimumRemaining: { five_hour: 1, seven_day: 1 },
            failClosedOnUnknownQuota: true,
            mainQuota: quota(0),
            mainQuotaCheckedAt: checkedAt,
            mainQuotaToken: tokenFingerprint('sk-ant-oat01-main-access'),
          },
          accounts: [
            {
              id: 'oauth-fallback',
              type: 'oauth',
              access: 'sk-ant-oat01-fallback-access',
              refresh: 'fallback-refresh',
              expires: checkedAt + 5 * 60 * 60_000,
              quota: quota(100),
            },
            {
              id: 'api-fallback',
              type: 'api',
              baseURL: 'https://provider.example/anthropic',
              authHeader: 'authorization-bearer',
              apiKey: 'api-key',
            },
          ],
        }),
      ),
    )

    const authorizations: string[] = []
    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        const url = extractUrl(input)
        if (url.includes('/api/oauth/usage')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                five_hour: {
                  utilization: 100,
                  resets_at: new Date(checkedAt + 3600_000).toISOString(),
                },
                seven_day: { utilization: 100 },
                limits: [
                  {
                    kind: 'weekly_scoped',
                    group: 'weekly',
                    percent: 100,
                    scope: { model: { display_name: 'Fable' } },
                  },
                ],
              }),
              { status: 200 },
            ),
          )
        }
        if (!url.includes('/v1/messages')) {
          return Promise.resolve(new Response('{}', { status: 200 }))
        }
        const authorization =
          new Headers(init?.headers).get('authorization') ?? ''
        authorizations.push(authorization)
        return Promise.resolve(
          authorization === 'Bearer sk-ant-oat01-fallback-access'
            ? new Response('exhausted', { status: 429 })
            : new Response('ok\n\ndata: {"type":"message_stop"}\n\n', {
                status: 200,
              }),
        )
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: checkedAt + 100_000,
        }),
      { models: {} },
    )
    const response = await result.fetch(MESSAGES_URL, {
      method: 'POST',
      headers: { 'x-session-affinity': 'ses_sticky_api' },
      body: JSON.stringify({
        model: 'claude-fable-5',
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe(
      'ok\n\ndata: {"type":"message_stop"}\n\n',
    )
    expect(authorizations).toEqual([
      'Bearer sk-ant-oat01-fallback-access',
      'Bearer api-key',
    ])
  })

  test('sticky-balanced seeds an already-warm CacheKeep session from its current account', async () => {
    const checkedAt = Date.now()
    const quota = (fableRemaining: number) => ({
      checkedAt,
      five_hour: {
        usedPercent: 0,
        remainingPercent: 100,
        checkedAt,
      },
      seven_day: {
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: new Date(checkedAt + 4 * 24 * 60 * 60_000).toISOString(),
        checkedAt,
      },
      scoped: [
        {
          id: 'claude-weekly-scoped-fable',
          title: 'Fable only',
          modelName: 'Fable',
          usedPercent: 100 - fableRemaining,
          remainingPercent: fableRemaining,
          resetsAt: new Date(checkedAt + 4 * 24 * 60 * 60_000).toISOString(),
          checkedAt,
        },
      ],
    })
    await useTempAccountFile(
      bindPoolAccounts(
        createFallbackStorage({
          routing: { mode: 'main-first' },
          claudeCache: { enabled: true, mode: 'hybrid' },
          cacheKeep: { enabled: true, always: true },
          quota: {
            enabled: true,
            checkIntervalMinutes: 5,
            minimumRemaining: { five_hour: 1, seven_day: 1 },
            failClosedOnUnknownQuota: true,
            mainQuota: quota(13),
            mainQuotaCheckedAt: checkedAt,
            mainQuotaToken: tokenFingerprint('sk-ant-oat01-main-access'),
          },
          accounts: [
            {
              id: 'ufuk2',
              type: 'oauth',
              access: 'sk-ant-oat01-abundant-access',
              refresh: 'abundant-refresh',
              expires: checkedAt + 5 * 60 * 60_000,
              quota: quota(98),
            },
          ],
        }),
      ),
    )
    const authorizations: string[] = []
    globalThis.fetch = mock(
      withNativeAdmission((input: any, init: any) => {
        const url = extractUrl(input)
        if (!url.includes('/v1/messages')) {
          return Promise.resolve(new Response('{}', { status: 200 }))
        }
        authorizations.push(
          new Headers(init?.headers).get('authorization') ?? '',
        )
        return Promise.resolve(
          new Response(
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_warm_cutover","usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
              'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n' +
              'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          ),
        )
      }),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: checkedAt + 100_000,
        }),
      { models: {} },
    )
    const request = {
      method: 'POST',
      headers: { 'x-session-affinity': 'ses_warm_cutover' },
      body: JSON.stringify({
        model: 'claude-fable-5',
        stream: true,
        system: [{ type: 'text', text: 'stable' }],
        messages: [{ role: 'user', content: 'hello' }],
      }),
    }

    await (await result.fetch(MESSAGES_URL, request)).text()
    await updatePoolSettings((settings) => ({
      ...settings,
      routing: { mode: 'sticky-balanced' },
    }))
    await (await result.fetch(MESSAGES_URL, request)).text()

    expect(authorizations).toEqual([
      'Bearer sk-ant-oat01-main-access',
      'Bearer sk-ant-oat01-main-access',
    ])
  })

  for (const maxSameAccountWait of ['15', 'max'] as const) {
    for (const window of ['5h', '7d', 'model-scoped'] as const) {
      test(`sticky-balanced retains the assigned account across transient errors and a cache-bound ${window} reset with ${maxSameAccountWait} wait`, async () => {
        const checkedAt = Date.now()
        const holdMinutes =
          maxSameAccountWait === 'max' ? 30 : window === '5h' ? 14 : 10
        const shortResetAt = new Date(
          checkedAt + holdMinutes * 60_000,
        ).toISOString()
        const longResetAt = new Date(checkedAt + 2 * 60 * 60_000).toISOString()
        let useLongReset = false
        let now = checkedAt
        const quota = (fableRemaining: number) => ({
          checkedAt,
          five_hour: {
            usedPercent: 0,
            remainingPercent: 100,
            resetsAt: new Date(checkedAt + 5 * 60 * 60_000).toISOString(),
            checkedAt,
          },
          seven_day: {
            usedPercent: 0,
            remainingPercent: 100,
            resetsAt: new Date(checkedAt + 4 * 24 * 60 * 60_000).toISOString(),
            checkedAt,
          },
          scoped: [
            {
              id: 'claude-weekly-scoped-fable',
              title: 'Fable only',
              modelName: 'Fable',
              usedPercent: 100 - fableRemaining,
              remainingPercent: fableRemaining,
              resetsAt: new Date(
                checkedAt + 4 * 24 * 60 * 60_000,
              ).toISOString(),
              checkedAt,
            },
          ],
        })
        await useTempAccountFile(
          bindPoolAccounts(
            createFallbackStorage({
              routing: { mode: 'sticky-balanced', maxSameAccountWait },
              claudeCache: { enabled: true, mode: 'explicit' },
              quota: {
                enabled: true,
                checkIntervalMinutes: 5,
                minimumRemaining: { five_hour: 1, seven_day: 1 },
                failClosedOnUnknownQuota: true,
                mainQuota: quota(0),
                mainQuotaCheckedAt: checkedAt,
                mainQuotaToken: tokenFingerprint('sk-ant-oat01-main-access'),
              },
              accounts: [
                {
                  id: 'yiyi',
                  type: 'oauth',
                  access: 'sk-ant-oat01-scarce-access',
                  refresh: 'scarce-refresh',
                  expires: checkedAt + 5 * 60 * 60_000,
                  quota: quota(13),
                },
                {
                  id: 'ufuk2',
                  type: 'oauth',
                  access: 'sk-ant-oat01-abundant-access',
                  refresh: 'abundant-refresh',
                  expires: checkedAt + 5 * 60 * 60_000,
                  quota: quota(98),
                },
              ],
            }),
          ),
        )
        const authorizations: string[] = []
        let modelRequest = 0
        globalThis.fetch = mock(
          withNativeAdmission((input: any, init: any) => {
            const url = extractUrl(input)
            if (url.includes('/api/oauth/usage')) {
              const authorization = new Headers(init?.headers).get(
                'authorization',
              )
              const abundant =
                authorization === 'Bearer sk-ant-oat01-abundant-access'
              const main = authorization === 'Bearer sk-ant-oat01-main-access'
              return Promise.resolve(
                new Response(
                  JSON.stringify({
                    five_hour: {
                      utilization: abundant && window === '5h' ? 100 : 0,
                      resets_at: useLongReset ? longResetAt : shortResetAt,
                    },
                    seven_day: {
                      utilization: abundant && window === '7d' ? 100 : 0,
                      resets_at: useLongReset ? longResetAt : shortResetAt,
                    },
                    limits: [
                      {
                        kind: 'weekly_scoped',
                        group: 'weekly',
                        percent:
                          main || (abundant && window === 'model-scoped')
                            ? 100
                            : abundant
                              ? 2
                              : 87,
                        resets_at:
                          abundant && window === 'model-scoped'
                            ? useLongReset
                              ? longResetAt
                              : shortResetAt
                            : new Date(
                                checkedAt + 4 * 24 * 60 * 60_000,
                              ).toISOString(),
                        scope: { model: { display_name: 'Fable' } },
                      },
                    ],
                  }),
                  { status: 200 },
                ),
              )
            }
            if (!url.includes('/v1/messages')) {
              return Promise.resolve(new Response('{}', { status: 200 }))
            }
            authorizations.push(
              new Headers(init?.headers).get('authorization') ?? '',
            )
            modelRequest += 1
            if (modelRequest === 1) {
              return Promise.resolve(new Response('temporary', { status: 500 }))
            }
            if (modelRequest === 2) {
              return Promise.resolve(
                new Response(
                  'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"quota"}}\n\n',
                  { status: 200 },
                ),
              )
            }
            return Promise.resolve(new Response('ok', { status: 200 }))
          }),
        ) as unknown as typeof fetch

        Date.now = mock(() => now) as unknown as typeof Date.now
        const plugin = await getPlugin()
        const result = await plugin.auth.loader(
          () =>
            Promise.resolve({
              type: 'oauth',
              access: 'sk-ant-oat01-main-access',
              refresh: 'main-refresh',
              expires: checkedAt + 10 * 60 * 60_000,
            }),
          { models: {} },
        )
        const request = {
          method: 'POST',
          headers: { 'x-session-affinity': 'ses_sticky_hold' },
          body: JSON.stringify({
            model: 'claude-fable-5',
            stream: true,
            messages: [{ role: 'user', content: 'hello' }],
          }),
        }

        expect((await result.fetch(MESSAGES_URL, request)).status).toBe(500)
        const held = await result.fetch(MESSAGES_URL, request)
        expect(held.status).toBe(429)
        // The session still holds for a reset 30 minutes out under `max`, but a
        // host is never told to wait longer than 15 minutes; it re-asks then.
        const hostRetrySeconds = Math.min(holdMinutes * 60, 15 * 60)
        expect(Number(held.headers.get('retry-after'))).toBeGreaterThanOrEqual(
          hostRetrySeconds,
        )
        expect(Number(held.headers.get('retry-after'))).toBeLessThanOrEqual(
          Math.min(holdMinutes * 60 + 20, 15 * 60),
        )
        expect(await held.text()).toContain(
          'Sticky OAuth account quota resets shortly; retaining session affinity.',
        )
        const proactive = await result.fetch(MESSAGES_URL, request)
        expect(proactive.status).toBe(429)
        expect(await proactive.text()).toContain(
          'Sticky OAuth account quota resets shortly; retaining session affinity.',
        )
        expect(authorizations).toEqual([
          'Bearer sk-ant-oat01-abundant-access',
          'Bearer sk-ant-oat01-abundant-access',
        ])

        useLongReset = true
        now += 6 * 60_000
        const migrated = await result.fetch(MESSAGES_URL, request)
        expect(migrated.status).toBe(200)
        expect(authorizations).toEqual([
          'Bearer sk-ant-oat01-abundant-access',
          'Bearer sk-ant-oat01-abundant-access',
          'Bearer sk-ant-oat01-scarce-access',
        ])
      })
    }
  }
})
