import { expect, test as registerTest, setSystemTime, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import * as filesystem from 'node:fs/promises'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type {
  AccountStorage,
  NativeCustodyClient,
  OAuthQuotaSnapshot,
} from '@cortexkit/anthropic-auth-core'
import * as core from '@cortexkit/anthropic-auth-core'
import {
  __setLogTestSink,
  getAccountStoragePath,
  getLogLevel,
  isOAuthAccount,
  type LogTestRecord,
  QuotaManager,
  resolveNativePoolPaths,
  sessionCacheActivity,
  setLogLevel,
} from '@cortexkit/anthropic-auth-core'
import type { ScopedInventoryRow } from '@cortexkit/claustrum-client'
import { mutateVaultRoster } from '@cortexkit/common-auth/claustrum'
import { acquireRefreshFileLock } from '@cortexkit/common-auth/fs'
import type { Api, Context, Model } from '@earendil-works/pi-ai'
import { isRetryableAssistantError } from '@earendil-works/pi-ai/compat'
import { nativeVaultPaths } from '../../../core/src/native-vault-paths.ts'
import { httpsCertificateFixture } from '../../../core/src/tests/https-certificate-fixture.ts'
import type { TestGate } from '../../../core/src/tests/test-lifetime.ts'
import { createTestLifetimeSuite } from '../../../core/src/tests/test-lifetime.ts'
import { forgetPiLaneStarts, queuePiLaneStart } from '../lane-start.ts'
import { closePiNativeRuntime, getPiNativeRuntime } from '../native.ts'
import {
  __executePiWithFallbackForTest,
  __getPiRoutingServicesForTest,
  __prewarmPiCacheKeepForTest,
  __sendPiAnthropicRequestForTest,
  __setPiQuotaCallPauseForTest,
  streamCortexKitAnthropic,
} from '../stream.ts'
import {
  fixtureAccountIdentity,
  saveNativePiFixture,
} from './native-fixture.ts'
import { trackPiTestBody } from './setup.ts'

// Provider errors can repeat the credential a send used. These tests drive the
// real Pi stream with synthetic accounts and check that the error Pi reports
// has that send's own credential removed, while successful content and
// routing decisions stay unchanged.

const lifetimes = createTestLifetimeSuite()
const { deferCleanup, gate } = lifetimes
const test = (name: string, body: () => unknown, timeout?: number) =>
  registerTest(
    name,
    lifetimes.wrapBody(() =>
      trackPiTestBody(Promise.resolve().then(() => body())),
    ),
    timeout,
  )

const originalFetch = globalThis.fetch
const model: Model<Api> = {
  id: 'claude-sonnet-4-6',
  name: 'Sonnet',
  provider: 'anthropic',
  api: 'cortexkit-anthropic-messages',
  baseUrl: 'https://api.anthropic.com',
  reasoning: true,
  input: ['text'],
  cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
  contextWindow: 200_000,
  maxTokens: 64_000,
}
const context: Context = {
  messages: [
    { role: 'user', content: 'Synthetic provider error probe', timestamp: 0 },
  ],
  tools: [],
}

const RELAY_URL = 'https://synthetic-relay.invalid'
// Credentials without a recognizable token prefix: only exact, per-send
// redaction can remove them.
const vaultAccess = (version: number) =>
  `synthetic-vault-access-v${version}-6d0a`
const RELAY_TOKEN = 'synthetic-private-relay-token-41c7'
const MAIN_ACCESS = 'sk-ant-oat01-synthetic-pi-provider-error-main'
const PAID_KEY = 'synthetic-pi-paid-api-key-2e93'
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c3ludGhldGlj'
const UNRELATED_BEARER_VALUE = 'synthetic-unrelated-bearer-echo'

const echoOf = (secret: string) =>
  `exact=${secret}; jwt=${JWT}; other=Bearer ${UNRELATED_BEARER_VALUE}`

function expectScrubbed(text: string, secrets: readonly string[]) {
  for (const secret of secrets) expect(text).not.toContain(secret)
  expect(text).not.toContain(JWT)
  expect(text).not.toContain(UNRELATED_BEARER_VALUE)
}

const sse = <T extends { type: string }>(value: T) =>
  `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`
const errorEnvelope = (type: string, secret: string) => ({
  type: 'error',
  error: { type, message: echoOf(secret) },
})
const healthy = (text: string) =>
  sse({
    type: 'message_start',
    message: { usage: { input_tokens: 1, output_tokens: 0 } },
  }) +
  sse({
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  }) +
  sse({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text },
  }) +
  sse({ type: 'content_block_stop', index: 0 }) +
  sse({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: { output_tokens: 1 },
  }) +
  sse({ type: 'message_stop' })

/** A body that reaches Pi one UTF-8 byte per read. */
function byteStream(text: string) {
  const bytes = new TextEncoder().encode(text)
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) controller.close()
      else controller.enqueue(bytes.slice(offset, ++offset))
    },
  })
}
const eventStream = (text: string) =>
  new Response(byteStream(text), {
    headers: {
      'content-type': 'text/event-stream',
      'request-id': 'req_synthetic_pi',
    },
  })
const jsonError = (status: number, type: string, secret: string) =>
  Response.json(errorEnvelope(type, secret), {
    status,
    headers: { 'request-id': 'req_synthetic_pi' },
  })

type FetchArgs = Parameters<typeof fetch>
type Provider = (url: string, init: FetchArgs[1]) => Promise<Response>

function useFetch(provider: Provider) {
  globalThis.fetch = Object.assign(
    async (input: FetchArgs[0], init?: FetchArgs[1]) =>
      provider(input instanceof Request ? input.url : String(input), init),
    { preconnect: originalFetch.preconnect },
  )
}

const authorizationOf = (init: FetchArgs[1]) =>
  new Headers(init?.headers).get('authorization') ?? ''

function relayAuthorization(init: FetchArgs[1]) {
  const payload: unknown = JSON.parse(String(init?.body))
  if (typeof payload !== 'object' || payload === null)
    throw new Error('relay payload is not an object')
  const upstream: unknown = Reflect.get(payload, 'upstream')
  if (typeof upstream !== 'object' || upstream === null)
    throw new Error('relay payload has no upstream')
  const headers: unknown = Reflect.get(upstream, 'headers')
  if (typeof headers !== 'object' || headers === null)
    throw new Error('relay payload has no upstream headers')
  const authorization: unknown = Reflect.get(headers, 'authorization')
  if (typeof authorization !== 'string')
    throw new Error('relay payload omitted the bearer')
  return authorization
}

/** Close this fixture's Pi native runtime before restoring fetch and environment. */
async function ownDirectory(prefix: string) {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  const storagePath = join(directory, 'accounts.json')
  const envKeys = [
    'ANTHROPIC_AUTH_SETTINGS_FILE',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_MODEL',
    'PI_CODING_AGENT_DIR',
    'PI_AGENT_DIR',
    'PI_ANTHROPIC_AUTH_FILE',
    'PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE',
    'PI_ANTHROPIC_AUTH_ROUTING_STATE_FILE',
    'OPENCODE_ANTHROPIC_AUTH_STATE_FILE',
  ]
  const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]))
  deferCleanup(async () => {
    await closePiNativeRuntime(storagePath)
    globalThis.fetch = originalFetch
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  })
  process.env.PI_CODING_AGENT_DIR = directory
  process.env.PI_AGENT_DIR = directory
  process.env.PI_ANTHROPIC_AUTH_FILE = storagePath
  process.env.PI_ANTHROPIC_AUTH_ROUTING_STATE_FILE = join(
    directory,
    'routing.json',
  )
  return { directory, storagePath }
}

const row = (id: string, accountId: string): ScopedInventoryRow => ({
  id,
  accountId,
  credentialType: 'oauth',
  categories: ['anthropic-native'],
  serves: ['anthropic'],
  providerIds: [],
  chargeBasis: 'unknown',
  chargeBasisSource: 'unknown',
  refreshAdapter: 'anthropic',
  operations: ['read', 'invalidate'],
  state: 'active',
  recordVersion: 1,
  createdAtMs: null,
})

/** Create a vault primary-account fixture with a changeable credential version. */
async function vaultFixture(
  relay?: { fallbackToDirect: boolean },
  extraUsage = false,
) {
  const { directory, storagePath } = await ownDirectory('pi-provider-error-')
  if (extraUsage) {
    const settings = join(directory, 'settings.jsonc')
    await writeFile(
      settings,
      JSON.stringify({
        schema_version: 1,
        use_extra_usage: true,
        quota_enabled: 'on',
        refresh_enabled: false,
      }),
    )
    process.env.ANTHROPIC_AUTH_SETTINGS_FILE = settings
  }
  const tokenPath = join(directory, 'pi-enrollment.json')
  process.env.PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE = tokenPath
  await saveNativePiFixture(
    {
      version: 1,
      accounts: [],
      quota: { enabled: false },
      refresh: { enabled: false },
      routing: { mode: 'main-first' },
    },
    storagePath,
    { primary: false },
  )
  await writeFile(
    tokenPath,
    JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
    { mode: 0o600 },
  )
  const rows = [row('oauth:anthropic', fixtureAccountIdentity('main'))]
  const state = {
    version: 1,
    reports: [] as { recordVersion: number; providerStatus: number }[],
  }
  const client: NativeCustodyClient = {
    listScoped: async () => ({
      rows,
      view: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
      grants: undefined,
      grantTuples: undefined,
    }),
    getScoped: async (input) => ({
      credentialId: input.credentialId,
      accountId: fixtureAccountIdentity('main'),
      material: vaultAccess(state.version),
      recordVersion: state.version,
      expiresAtMs: Date.now() + 600_000,
    }),
    reportAuthFailureScoped: async (input) => {
      state.reports.push({
        recordVersion: input.recordVersion,
        providerStatus: input.providerStatus,
      })
    },
    close: () => {},
  }
  const native = getPiNativeRuntime(storagePath, {
    connect: async () => client,
  })
  const service = await native.service()
  await service.vault.refresh()
  if (relay)
    await service.updateRelay({
      enabled: true,
      url: RELAY_URL,
      token: RELAY_TOKEN,
      transport: 'http',
      fallbackToDirect: relay.fallbackToDirect,
    })
  return { state, tokenPath, native, service, storagePath, client }
}

async function run(sessionId: string) {
  const stream = streamCortexKitAnthropic(model, context, { sessionId })
  const deltas: string[] = []
  const errors: string[] = []
  for await (const event of stream) {
    if (event.type === 'text_delta') deltas.push(event.delta)
    if (event.type === 'error') errors.push(event.error.errorMessage ?? '')
  }
  const result = await stream.result()
  return { result, deltas, errors }
}

for (const runtime of ['Bun HTTPS', 'Node error shape'] as const) {
  test(`Pi sends once for an untrusted certificate (${runtime}) and keeps the login`, async () => {
    const { directory, storagePath } = await ownDirectory('pi-certificate-')
    await saveNativePiFixture({ version: 1, accounts: [] }, storagePath, {
      mainAccess: MAIN_ACCESS,
    })
    const requests: string[] = []
    const { server, ca } = await httpsCertificateFixture(
      directory,
      (request) => {
        requests.push(request.headers.get('authorization') ?? '')
        return eventStream(healthy('trusted again'))
      },
    )
    deferCleanup(() => server.stop(true))
    let trusted = false
    const attempts: string[] = []
    useFetch(async (url, init) => {
      if (!new URL(url).pathname.endsWith('/v1/messages'))
        throw new Error('Unexpected non-model fetch in this test')
      attempts.push(authorizationOf(init))
      // Bun runs this test. Simulate Node's nested cause over the same Pi path.
      if (!trusted && runtime === 'Node error shape')
        throw new TypeError('fetch failed', {
          cause: Object.assign(
            new Error('private proxy address in runtime error'),
            {
              code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
            },
          ),
        })
      return originalFetch(server.url, {
        ...init,
        tls: { rejectUnauthorized: true, ...(trusted && { ca }) },
      })
    })
    const sessionId = 'pi-certificate'
    const failed = await run(sessionId)
    const message =
      "This computer's network checks HTTPS with a certificate that Pi doesn't trust. Set NODE_EXTRA_CA_CERTS to your company's root certificate file and restart Pi. (UNABLE_TO_VERIFY_LEAF_SIGNATURE)"
    expect(failed.result.errorMessage).toBe(message)
    expect(failed.result.stopReason).toBe('error')
    expect(failed.errors).toEqual([message])
    expect(isRetryableAssistantError(failed.result)).toBe(false)
    expect(attempts).toEqual([`Bearer ${MAIN_ACCESS}`])
    expect(requests).toEqual([])

    trusted = true
    const recovered = await run(sessionId)
    expect(recovered.deltas.join('')).toBe('trusted again')
    expect(recovered.errors).toEqual([])
    expect(attempts).toEqual([`Bearer ${MAIN_ACCESS}`, `Bearer ${MAIN_ACCESS}`])
    expect(requests).toEqual([`Bearer ${MAIN_ACCESS}`])
  })
}

async function expectError(
  sessionId: string,
  secrets: readonly string[],
  keeps: readonly string[],
) {
  const { result, errors } = await run(sessionId)
  expect(result.stopReason).toBe('error')
  const message = result.errorMessage ?? ''
  expectScrubbed(message, secrets)
  for (const kept of keeps) expect(message).toContain(kept)
  for (const error of errors) expectScrubbed(error, secrets)
  return message
}

test('Pi direct HTTP error omits the vault credential and keeps status and type', async () => {
  await vaultFixture()
  useFetch(async () => jsonError(400, 'invalid_request_error', vaultAccess(1)))
  await expectError(
    'pi-http-error',
    [vaultAccess(1)],
    ['HTTP 400', 'invalid_request_error'],
  )
})

test('Pi streamed retryable error omits the vault credential', async () => {
  await vaultFixture()
  useFetch(async () =>
    eventStream(sse(errorEnvelope('overloaded_error', vaultAccess(1)))),
  )
  await expectError('pi-sse-error', [vaultAccess(1)], ['overloaded_error'])
})

for (const ending of ['LF', 'CRLF'] as const) {
  test(`Pi joins a multiline ${ending} error frame and scrubs it`, async () => {
    await vaultFixture()
    const frame = `event: error\ndata: {"type":"error",\ndata: "error":{"type":"overloaded_error",\ndata: "message":${JSON.stringify(echoOf(vaultAccess(1)))}}}\n\n`
    useFetch(async () =>
      eventStream(ending === 'CRLF' ? frame.replaceAll('\n', '\r\n') : frame),
    )
    await expectError(
      `pi-multiline-${ending}`,
      [vaultAccess(1)],
      ['overloaded_error'],
    )
  })
}

test('Pi treats an escaped-key error envelope as an error and scrubs it', async () => {
  await vaultFixture()
  const frame = `data: {"\\u0074ype":"\\u0065rror","\\u0065rror":{"\\u0074ype":"overloaded_\\u0065rror","\\u006dessage":${JSON.stringify(echoOf(vaultAccess(1)))}}}\n\n`
  expect(frame.includes('error')).toBe(false)
  useFetch(async () => eventStream(frame))
  await expectError('pi-escaped-error', [vaultAccess(1)], ['overloaded_error'])
})

for (const ending of ['LF', 'CRLF'] as const) {
  test(`Pi keeps successful ${ending} text that quotes a credential, split inside UTF-8`, async () => {
    await vaultFixture()
    const text = `début 🧪 漢字 error handling ${echoOf(vaultAccess(1))} fin`
    const body = healthy(text)
    useFetch(async () =>
      eventStream(ending === 'CRLF' ? body.replaceAll('\n', '\r\n') : body),
    )
    const { result, deltas } = await run(`pi-success-${ending}`)
    expect(result.stopReason).toBe('stop')
    expect(result.errorMessage).toBeUndefined()
    expect(result.content).toEqual([{ type: 'text', text }])
    expect(deltas.join('')).toBe(text)
  })
}

test('Pi thrown transport error omits the credential it was sent with', async () => {
  await vaultFixture()
  useFetch(async (_url, init) => {
    throw new Error(
      `synthetic socket failure for ${authorizationOf(init)} ${echoOf(vaultAccess(1))}`,
    )
  })
  await expectError(
    'pi-transport-error',
    [vaultAccess(1)],
    ['synthetic socket failure'],
  )
})

test('Pi scrubs the final rotated vault credential after a 401 retry', async () => {
  const { state } = await vaultFixture()
  const sent: string[] = []
  useFetch(async (_url, init) => {
    const authorization = authorizationOf(init)
    sent.push(authorization)
    if (authorization === `Bearer ${vaultAccess(1)}`) {
      state.version = 2
      return jsonError(401, 'authentication_error', vaultAccess(1))
    }
    return jsonError(400, 'invalid_request_error', vaultAccess(2))
  })
  await expectError(
    'pi-rotation',
    [vaultAccess(1), vaultAccess(2)],
    ['HTTP 400', 'invalid_request_error'],
  )
  expect(sent).toEqual([`Bearer ${vaultAccess(1)}`, `Bearer ${vaultAccess(2)}`])
})

test('Pi HTTP relay error omits the upstream credential and the private relay token', async () => {
  await vaultFixture({ fallbackToDirect: false })
  const relayed: string[] = []
  useFetch(async (url, init) => {
    if (!url.startsWith(RELAY_URL)) throw new Error(`unexpected ${url}`)
    relayed.push(relayAuthorization(init))
    return Response.json(
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: `${echoOf(vaultAccess(1))}; relay=${new Headers(init?.headers).get('x-relay-token')}`,
        },
      },
      { status: 400, headers: { 'request-id': 'req_synthetic_relay' } },
    )
  })
  await expectError(
    'pi-relay-error',
    [vaultAccess(1), RELAY_TOKEN],
    ['HTTP 400', 'invalid_request_error'],
  )
  expect(relayed).toEqual([`Bearer ${vaultAccess(1)}`])
})

test('Pi relay failure rescued by direct dispatch scrubs the direct credential', async () => {
  const { state } = await vaultFixture({ fallbackToDirect: true })
  const sent: string[] = []
  useFetch(async (url, init) => {
    if (url.startsWith(RELAY_URL)) {
      sent.push(`relay:${relayAuthorization(init)}`)
      state.version = 2
      return new Response('relay unavailable', { status: 503 })
    }
    sent.push(`direct:${authorizationOf(init)}`)
    return jsonError(400, 'invalid_request_error', vaultAccess(2))
  })
  await expectError(
    'pi-relay-rescue',
    [vaultAccess(1), vaultAccess(2), RELAY_TOKEN],
    ['HTTP 400', 'invalid_request_error'],
  )
  expect(sent).toEqual([
    `relay:Bearer ${vaultAccess(1)}`,
    `direct:Bearer ${vaultAccess(2)}`,
  ])
})

test('Pi thrown relay error omits the private relay token and the credential', async () => {
  await vaultFixture({ fallbackToDirect: false })
  useFetch(async (url, init) => {
    if (!url.startsWith(RELAY_URL)) throw new Error(`unexpected ${url}`)
    throw new Error(
      `synthetic relay socket failure token=${new Headers(init?.headers).get('x-relay-token')} upstream=${relayAuthorization(init)}`,
    )
  })
  await expectError(
    'pi-relay-throw',
    [vaultAccess(1), RELAY_TOKEN],
    ['synthetic relay socket failure'],
  )
})

/**
 * Stands in for Pi's wait between quota usage polls in this test. A route that
 * hits a rate limit polls usage again soon after the first poll, and Pi spaces
 * those polls one second apart. This records each requested wait and returns
 * at once, so the test spends no real time on that spacing. Set it before the
 * first request: Pi reads it when it creates the storage's quota manager.
 */
function recordQuotaPauses() {
  const requested: number[] = []
  __setPiQuotaCallPauseForTest(async (ms) => {
    requested.push(ms)
  })
  deferCleanup(() => __setPiQuotaCallPauseForTest(undefined))
  return requested
}

/**
 * Each requested wait is what remains of the one-second gap since the previous
 * poll, so it is positive and never longer than that gap. Whether a wait is
 * requested at all depends on how long setup took, so none may be requested.
 */
function expectQuotaPollGaps(requested: readonly number[]) {
  for (const ms of requested) {
    expect(ms).toBeGreaterThan(0)
    expect(ms).toBeLessThanOrEqual(1_000)
  }
}

/** Create a local OAuth account with a paid API fallback for general quota exhaustion. */
async function paidFixture(
  apiKey = PAID_KEY,
  baseURL = 'https://paid.invalid',
  routing?: AccountStorage['routing'],
) {
  const quotaPauses = recordQuotaPauses()
  const { directory, storagePath } = await ownDirectory(
    'pi-provider-error-paid-',
  )
  await saveNativePiFixture(
    {
      version: 1,
      routing,
      accounts: [
        {
          type: 'api',
          id: 'paid',
          apiKey,
          baseURL,
        },
      ],
    },
    storagePath,
    { mainAccess: MAIN_ACCESS },
  )
  return { directory, storagePath, quotaPauses }
}

function exhaustedPaidQuota(reset = Date.now() + 3600_000, weekly = 100) {
  return Response.json({
    five_hour: {
      utilization: 100,
      resets_at: new Date(reset).toISOString(),
    },
    seven_day: { utilization: weekly },
  })
}

const extraUsageWithRoom = {
  is_enabled: true,
  used_credits: 1,
  monthly_limit: 10,
}

async function orderedExtraFixture(
  options: {
    mode?: 'main-first' | 'fallback-first' | 'sticky-balanced'
    remaining?: number
    floor?: number
    paid?: boolean
    fallbacks?: string[]
    background?: boolean
    extraUsage?: boolean
    budgetAgeMs?: number
  } = {},
) {
  recordQuotaPauses()
  const { directory, storagePath } = await ownDirectory('pi-ordered-extra-')
  const sessionId = 'pi-ordered-extra'
  deferCleanup(() => sessionCacheActivity.forget(sessionId))
  const now = Date.now()
  const reset = Math.floor(now / 1000) * 1000 + 3_600_000
  const money = { currency: 'USD', exponent: 2 }
  const quota = (remaining: number): OAuthQuotaSnapshot => ({
    ...roomInFiveHourWindow(remaining, now, reset),
    source: 'poll',
    extraUsage: {
      used: { ...money, amountMinor: 100 },
      limit: { ...money, amountMinor: 1000 },
      exhausted: false,
    },
  })
  const accounts: AccountStorage['accounts'] = (options.fallbacks ?? []).map(
    (id) => ({
      id,
      type: 'oauth',
      access: `sk-ant-oat01-extra-${id}`,
      refresh: `${id}-refresh`,
      expires: now + 3_600_000,
      quota: quota(100),
    }),
  )
  if (options.paid)
    accounts.push({
      id: 'paid',
      type: 'api',
      apiKey: PAID_KEY,
      baseURL: 'https://paid.invalid',
    })
  await saveNativePiFixture(
    {
      version: 1,
      quota: {
        mainQuota: (() => {
          const row = quota(options.remaining ?? 0)
          const checkedAt = now - (options.budgetAgeMs ?? 0)
          return {
            ...row,
            checkedAt,
            five_hour: row.five_hour && { ...row.five_hour, checkedAt },
            seven_day: row.seven_day && { ...row.seven_day, checkedAt },
          }
        })(),
      },
      accounts,
    },
    storagePath,
    { mainAccess: MAIN_ACCESS },
  )
  const settings = join(directory, 'settings.jsonc')
  await writeFile(
    settings,
    JSON.stringify({
      schema_version: 1,
      use_extra_usage: options.extraUsage ?? true,
      routing_mode: options.mode ?? 'main-first',
      max_same_account_wait: 'off',
      quota_enabled: 'on',
      quota_minimum_remaining_five_hour: options.floor ?? 0,
      refresh_enabled: false,
      ...(options.background && { prime_enabled: true }),
    }),
  )
  process.env.ANTHROPIC_AUTH_SETTINGS_FILE = settings
  const native = getPiNativeRuntime(storagePath)
  const run = () =>
    __executePiWithFallbackForTest({
      model,
      context,
      storagePath,
      streamOptions: { sessionId },
    })
  const poll = (remaining: number) =>
    Response.json({
      five_hour: {
        utilization: 100 - remaining,
        resets_at: new Date(reset).toISOString(),
      },
      seven_day: { utilization: 0 },
      extra_usage: extraUsageWithRoom,
    })
  const refusal = () => {
    const response = stickyPaidRefusal(reset)
    response.headers.set(
      'anthropic-ratelimit-unified-overage-status',
      'rejected',
    )
    return response
  }
  return { native, run, poll, refusal, sessionId, reset, storagePath }
}

test('Pi main-first sends main when the extra-usage budget is stale', async () => {
  const { run } = await orderedExtraFixture({ budgetAgeMs: 3_600_000 })
  const sends: string[] = []
  useFetch(async (url, init) => {
    if (!url.includes('/messages')) throw new Error(`Unexpected URL: ${url}`)
    sends.push(authorizationOf(init))
    return eventStream(healthy('main answered'))
  })
  const response = await run()
  await response.body?.cancel()
  expect(response.status).toBe(200)
  expect(sends).toEqual([`Bearer ${MAIN_ACCESS}`])
})

test('Pi ordered chooser keeps a login that can use extra usage after a confirmed included refusal', async () => {
  const { native, run, reset } = await orderedExtraFixture({ remaining: 100 })
  const admitted = await native.authorize(
    'main',
    undefined,
    model.id,
    'foreground',
  )
  native.observeConfirmedResponse(
    admitted,
    model.id,
    429,
    stickyPaidRefusal(reset).headers,
  )
  const reopened = await native.authorize(
    'main',
    undefined,
    model.id,
    'foreground',
  )
  expect(reopened.extraUsage?.reason).toBe('five-hour')

  const sends: string[] = []
  useFetch(async (url, init) => {
    if (!url.includes('/messages')) throw new Error(`Unexpected URL: ${url}`)
    sends.push(authorizationOf(init))
    return eventStream(healthy('main answered'))
  })
  const response = await run()
  await response.body?.cancel()
  expect(response.status).toBe(200)
  expect(sends).toEqual([`Bearer ${MAIN_ACCESS}`])
})

/** Extra usage is off, and the first send gets a 200 with `headers`. */
async function acceptedFirstSend(
  mode: 'main-first' | 'fallback-first' | 'sticky-balanced',
  headers: (reset: number) => Record<string, string>,
) {
  const { run, reset, poll } = await orderedExtraFixture({
    mode,
    remaining: 100,
    fallbacks: ['fallback'],
    extraUsage: false,
  })
  const sent: string[] = []
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) return poll(100)
    if (!url.includes('/messages')) throw new Error(`Unexpected URL: ${url}`)
    sent.push(authorizationOf(init))
    const response = eventStream(healthy('accepted reply'))
    if (sent.length === 1)
      for (const [name, value] of Object.entries(headers(reset)))
        response.headers.set(name, value)
    return response
  })
  const send = async () => {
    const response = await run()
    return { status: response.status, text: await response.text() }
  }
  return { sent, send }
}

for (const mode of [
  'sticky-balanced',
  'main-first',
  'fallback-first',
] as const) {
  for (const window of ['5h', '7d'] as const) {
    test(`Pi moves the next request after an accepted reply used up the included limit (${mode}, ${window})`, async () => {
      const { sent, send } = await acceptedFirstSend(mode, (reset) => ({
        [`anthropic-ratelimit-unified-${window}-utilization`]: '1.0',
        [`anthropic-ratelimit-unified-${window}-reset`]: String(reset / 1000),
      }))
      const first = await send()
      expect(first.status).toBe(200)
      expect(first.text).toContain('accepted reply')
      expect((await send()).status).toBe(200)
      expect(sent).toHaveLength(2)
      expect(sent[1]).not.toBe(sent[0])
    })
  }
}

for (const mode of ['main-first', 'fallback-first'] as const) {
  test(`Pi keeps the login after an accepted reply just below the included limit (${mode})`, async () => {
    const { sent, send } = await acceptedFirstSend(mode, (reset) => ({
      'anthropic-ratelimit-unified-5h-status': 'allowed',
      'anthropic-ratelimit-unified-5h-utilization': '0.2',
      'anthropic-ratelimit-unified-5h-reset': String(reset / 1000),
      'anthropic-ratelimit-unified-7d-utilization': '0.996',
      'anthropic-ratelimit-unified-7d-reset': String(reset / 1000),
      'anthropic-ratelimit-unified-overage-status': 'rejected',
      'anthropic-ratelimit-unified-overage-utilization': '1.0',
    }))
    expect((await send()).status).toBe(200)
    expect((await send()).status).toBe(200)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toBe(sent[0])
  })
}

for (const mode of ['main-first', 'fallback-first'] as const) {
  test(`Pi returns to the login when a newer poll shows room after an accepted reply used up its limit (${mode})`, async () => {
    const { sent, send } = await acceptedFirstSend(mode, (reset) => ({
      'anthropic-ratelimit-unified-5h-utilization': '1.0',
      'anthropic-ratelimit-unified-5h-reset': String(reset / 1000),
    }))
    expect((await send()).status).toBe(200)
    expect((await send()).status).toBe(200)
    expect(sent[1]).not.toBe(sent[0])
    deferCleanup(() => {
      setSystemTime()
    })
    // The saved reading is stale now, and the window has not reset yet. The
    // other login serves meanwhile, so the check runs beside a request.
    setSystemTime(new Date(Date.now() + 15 * 60_000))
    expect((await send()).status).toBe(200)
    await Bun.sleep(50)
    expect((await send()).status).toBe(200)
    expect(sent).toHaveLength(4)
    expect(sent[3]).toBe(sent[0])
  })
}

for (const extraUsage of [false, true]) {
  test(`Pi admits a login after an accepted reply at its limit only for routing or extra usage (extra usage: ${extraUsage})`, async () => {
    const { native, reset } = await orderedExtraFixture({
      remaining: 100,
      extraUsage,
    })
    const attempt = await native.authorize('main', undefined, model.id)
    native.observeConfirmedResponse(
      attempt,
      model.id,
      200,
      new Headers({
        'anthropic-ratelimit-unified-5h-utilization': '1.0',
        'anthropic-ratelimit-unified-5h-reset': String(reset / 1000),
      }),
    )
    const again = native.authorize('main', undefined, model.id)
    if (extraUsage) expect((await again).source).toBe('local')
    else await expect(again).rejects.toThrow('refused')
    const routed = await native.authorize(
      'main',
      undefined,
      model.id,
      'serve',
      {
        account_id: attempt.accountIdentity,
        credential_id: 'local',
        question: { requestId: 'synthetic-question', modelId: model.id },
      },
    )
    expect(routed.accountIdentity).toBe(attempt.accountIdentity)
  })
}

test('Pi records an overage-only 429 from a lane start', async () => {
  const { native } = await orderedExtraFixture({ remaining: 100 })
  const lane = await native.authorize('main', undefined, model.id, 'background')
  native.observeConfirmedResponse(
    lane,
    model.id,
    429,
    new Headers({
      'anthropic-ratelimit-unified-overage-status': 'rejected',
    }),
  )
  await expect(
    native.authorize('main', undefined, model.id, 'foreground'),
  ).rejects.toThrow('quota policy')
})

test('Pi lane start with extra usage on stops if an included refusal arrives during gzip preparation', async () => {
  const { native, storagePath, reset } = await orderedExtraFixture({
    remaining: 100,
  })
  const first = await native.authorize(
    'main',
    undefined,
    model.id,
    'foreground',
  )
  let sent = 0
  useFetch(async () => {
    sent++
    return eventStream(healthy('unexpected lane send'))
  })
  const gzip = spyOn(core, 'sendWithRequestGzip').mockImplementationOnce(
    async ({ body, headers, send }) => {
      native.observeConfirmedResponse(
        first,
        model.id,
        429,
        stickyPaidRefusal(reset).headers,
      )
      return send(body, headers)
    },
  )
  try {
    await expect(
      __sendPiAnthropicRequestForTest({
        model,
        context,
        storagePath,
        laneStart: true,
      }),
    ).rejects.toThrow()
    expect(sent).toBe(0)
    expect(gzip).toHaveBeenCalled()
  } finally {
    gzip.mockRestore()
  }
})

test('Pi fallback-first tries a replacement login in a refused slot before a paid key with extra usage on', async () => {
  const { run, storagePath, poll } = await orderedExtraFixture({
    mode: 'fallback-first',
    fallbacks: ['backup'],
    paid: true,
  })
  const replacement = 'sk-ant-oat01-extra-new-backup'
  const sent: string[] = []
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) return poll(0)
    const bearer = authorizationOf(init)
    sent.push(bearer)
    if (bearer === 'Bearer sk-ant-oat01-extra-backup')
      return jsonError(429, 'rate_limit_error', 'backup refused')
    if (bearer === `Bearer ${MAIN_ACCESS}`) {
      await addSubscription(storagePath, 'backup', replacement, true)
      return jsonError(429, 'rate_limit_error', 'main refused')
    }
    return eventStream(healthy('replacement answered'))
  })
  const response = await run()
  await response.body?.cancel()
  expect(response.status).toBe(200)
  expect(sent).toEqual([
    'Bearer sk-ant-oat01-extra-backup',
    `Bearer ${MAIN_ACCESS}`,
    `Bearer ${replacement}`,
  ])
})

for (const kind of ['Prime', 'keep-warm', 'lane start'] as const) {
  test(`Pi ${kind} does not send on known exhausted included quota with extra usage on`, async () => {
    const { native, poll, run, sessionId, storagePath } =
      await orderedExtraFixture({ background: kind === 'Prime' })
    const sends: string[] = []
    useFetch(async (url, init) => {
      if (url.includes('/api/oauth/usage')) return poll(0)
      if (!url.includes('/v1/messages'))
        throw new Error(`Unexpected URL: ${url}`)
      const body = JSON.parse(String(init?.body))
      sends.push(body.model)
      return body.stream
        ? eventStream(healthy('synthetic reply'))
        : Response.json({
            type: 'message',
            content: [{ type: 'text', text: '1' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          })
    })
    if (kind === 'Prime') {
      await native.service()
      const manager = native.prime?.manager
      const evidence = await manager?.options.getAccountEvidence('main')
      if (!manager || !evidence)
        throw new Error('Missing Prime fixture evidence')
      await manager.options.sendPrime('main', evidence)
    } else if (kind === 'keep-warm') {
      await __prewarmPiCacheKeepForTest({
        sessionId,
        url: 'https://api.anthropic.com/v1/messages?beta=true',
        headers: new Headers({ 'content-type': 'application/json' }),
        bodyText: JSON.stringify({
          model: model.id,
          max_tokens: 128,
          system: [
            {
              type: 'text',
              text: 'stable prefix',
              cache_control: { type: 'ephemeral' },
            },
          ],
          messages: [{ role: 'user', content: 'warm' }],
        }),
        oauthAccountId: 'main',
        oauthAccountIdentity: fixtureAccountIdentity('main'),
        accountStoragePath: storagePath,
      })
    } else {
      const lane = queuePiLaneStart(sessionId)
      deferCleanup(() => forgetPiLaneStarts(sessionId))
      await streamCortexKitAnthropic(
        model,
        { messages: [{ role: 'user', content: lane, timestamp: 1 }] },
        { sessionId },
        undefined,
        undefined,
        'agent-loop',
      ).result()
    }
    expect(sends).toEqual([])
    const foreground = await run()
    expect(foreground.status).toBe(200)
    await foreground.body?.cancel()
    expect(sends).toEqual([model.id])
  })
}

for (const mode of ['main-first', 'fallback-first'] as const) {
  test(`Pi ${mode} with extra usage off sends no request to a used-up main before the paid key`, async () => {
    const { run, poll } = await orderedExtraFixture({
      mode,
      paid: true,
      floor: 1,
      extraUsage: false,
    })
    const trace: string[] = []
    useFetch(async (url, init) => {
      if (url.includes('/api/oauth/usage')) {
        trace.push('poll')
        return poll(0)
      }
      const bearer = authorizationOf(init)
      trace.push(bearer)
      return bearer === `Bearer ${MAIN_ACCESS}`
        ? jsonError(429, 'rate_limit_error', MAIN_ACCESS)
        : eventStream(healthy('paid reply'))
    })
    const response = await run()
    expect(response.status).toBe(200)
    await response.body?.cancel()
    // The key opens on its own fresh check. Main stays unsent.
    expect(trace).toEqual(['poll', `Bearer ${PAID_KEY}`])
  })
  for (const blockedBy of ['overage refusal', 'positive floor'] as const) {
    test(`Pi ${mode} uses the paid key with fresh proof when main is blocked by ${blockedBy}`, async () => {
      const { native, run, poll, refusal } = await orderedExtraFixture({
        mode,
        paid: true,
        floor: blockedBy === 'positive floor' ? 1 : 0,
      })
      if (blockedBy === 'overage refusal') {
        const attempt = await native.authorize(
          'main',
          undefined,
          model.id,
          'foreground',
        )
        expect(attempt.extraUsage).toBeDefined()
        native.observeConfirmedResponse(
          attempt,
          model.id,
          429,
          refusal().headers,
        )
      }
      const trace: string[] = []
      let exhausted = true
      useFetch(async (url, init) => {
        if (url.includes('/api/oauth/usage')) {
          trace.push('poll')
          return poll(exhausted ? 0 : 100)
        }
        trace.push(authorizationOf(init))
        return eventStream(healthy('paid reply'))
      })
      const paid = await run()
      expect(paid.status).toBe(200)
      await paid.body?.cancel()
      expect(trace).toEqual(['poll', `Bearer ${PAID_KEY}`])
      if (blockedBy === 'overage refusal') {
        exhausted = false
        trace.length = 0
        const denied = await run()
        expect(denied.ok).toBe(false)
        expect(await denied.text()).toContain(`${mode} quota policy`)
        expect(trace).toEqual(['poll'])
      }
    })
  }
}

test('Pi does not resend a refused OAuth fallback while main extra usage is blocked', async () => {
  const { run, poll } = await orderedExtraFixture({
    floor: 1,
    fallbacks: ['fallback'],
  })
  const sent: string[] = []
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) return poll(100)
    sent.push(authorizationOf(init))
    return jsonError(429, 'rate_limit_error', 'synthetic fallback refusal')
  })
  const response = await run()
  await response.body?.cancel()
  expect(sent).toEqual(['Bearer sk-ant-oat01-extra-fallback'])
})

test('Pi retries on an included subscription ahead of a warm extra-usage subscription', async () => {
  const { native, run, poll, reset, sessionId } = await orderedExtraFixture({
    remaining: 100,
    fallbacks: ['included', 'warm'],
  })
  const warm = await native.authorize('warm', undefined, model.id, 'foreground')
  native.observeConfirmedResponse(
    warm,
    model.id,
    200,
    new Headers({
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': String(reset / 1000),
    }),
  )
  sessionCacheActivity.record(sessionId, 'warm', 300_000)
  const sent: string[] = []
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) return poll(100)
    const authorization = authorizationOf(init)
    sent.push(authorization)
    return authorization === `Bearer ${MAIN_ACCESS}`
      ? jsonError(403, 'permission_error', MAIN_ACCESS)
      : eventStream(healthy('fallback reply'))
  })
  const response = await run()
  expect(response.status).toBe(200)
  await response.body?.cancel()
  expect(sent).toEqual([
    `Bearer ${MAIN_ACCESS}`,
    'Bearer sk-ant-oat01-extra-included',
  ])
})

test('Pi records an extra-usage 429 after rotating a local OAuth credential', async () => {
  const { native, refusal, reset } = await orderedExtraFixture()
  const included = await native.authorize('main', undefined, model.id)
  native.observeConfirmedResponse(
    included,
    model.id,
    429,
    stickyPaidRefusal(reset).headers,
  )
  const attempt = await native.authorize(
    'main',
    undefined,
    model.id,
    'foreground',
  )
  expect(attempt.extraUsage).toBeDefined()
  useFetch(async (url) => {
    if (url.includes('/oauth/token'))
      return Response.json({
        access_token: 'sk-ant-oat01-extra-rotated',
        refresh_token: 'extra-rotated-refresh',
        expires_in: 3600,
      })
    if (url.includes('/api/claude_cli/bootstrap'))
      return Response.json({
        oauth_account: { account_uuid: fixtureAccountIdentity('main') },
      })
    throw new Error(`Unexpected URL: ${url}`)
  })
  const rotated = await native.retry('main', attempt, undefined, model.id)
  if (rotated?.source !== 'local') throw new Error('Expected a local rotation')
  expect(rotated.admission.access).toBe('sk-ant-oat01-extra-rotated')
  native.observeConfirmedResponse(rotated, model.id, 429, refusal().headers)
  const snapshot = await native.view(undefined, model.id)
  const main = snapshot.accounts.find(({ id }) => id === 'main')
  if (!main) throw new Error('Missing fixture login')
  expect(native.foregroundQuota(main, snapshot, model.id)?.blocked).toBe(true)
})

test('Pi vault rotation preserves the extra-usage exemption from a confirmed included 429', async () => {
  const { native, service, state } = await vaultFixture(undefined, true)
  const receipt = await service.authorizeVault('main')
  const now = Math.floor(Date.now() / 1000) * 1000
  const reset = now + 3_600_000
  const first = await native.authorize(
    'main',
    undefined,
    model.id,
    'foreground',
  )
  await service.vault.publish(receipt, {
    quota: {
      ...roomInFiveHourWindow(0, now, reset),
      source: 'poll',
      accountIdentity: receipt.assertedAccountIdentity,
      extraUsage: {
        used: { currency: 'USD', exponent: 2, amountMinor: 100 },
        limit: { currency: 'USD', exponent: 2, amountMinor: 1000 },
        exhausted: false,
      },
    },
  })
  native.observeConfirmedResponse(
    first,
    model.id,
    429,
    stickyPaidRefusal(reset).headers,
  )
  const overage = await native.authorize(
    'main',
    undefined,
    model.id,
    'foreground',
  )
  expect(overage.extraUsage?.reason).toBe('five-hour')
  await native.report(overage, 401, 'direct')
  state.version++
  const rotated = await native.retry('main', overage, undefined, model.id)
  expect(rotated).toMatchObject({
    source: 'vault',
    receipt: { recordVersion: 2 },
    extraUsage: overage.extraUsage,
  })
})

test('Pi rejects a Thalamus pick after an explicit overage-only 429', async () => {
  const { native } = await orderedExtraFixture({ remaining: 100 })
  const choice = {
    account_id: fixtureAccountIdentity('main'),
    credential_id: 'local',
    question: { requestId: 'fixture-question', modelId: model.id },
  }
  const attempt = await native.authorize(
    'main',
    undefined,
    model.id,
    'foreground',
    choice,
  )
  expect(attempt.extraUsage).toBeUndefined()
  native.observeConfirmedResponse(
    attempt,
    model.id,
    429,
    new Headers({
      'anthropic-ratelimit-unified-overage-status': 'rejected',
    }),
  )
  await expect(
    native.authorize('main', undefined, model.id, 'foreground', choice),
  ).rejects.toThrow('quota policy refused')
})

test('Pi returns the new main login’s extra-usage success instead of the original 429', async () => {
  const { native, run, poll } = await orderedExtraFixture({
    paid: true,
    remaining: 100,
  })
  const replacement = 'sk-ant-oat01-extra-replacement'
  const nextIdentity = fixtureAccountIdentity('extra-replacement')
  const runtime = await native.service()
  const sent: string[] = []
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) return poll(0)
    if (url.includes('/api/claude_cli/bootstrap'))
      return Response.json({
        oauth_account: { account_uuid: nextIdentity },
      })
    const bearer = authorizationOf(init)
    sent.push(bearer)
    if (bearer === `Bearer ${MAIN_ACCESS}`) {
      await runtime.loginOAuth({
        routeId: 'main',
        replace: true,
        accountIdentity: nextIdentity,
        credential: {
          access: replacement,
          refresh: 'replacement-refresh',
          expires: Date.now() + 3_600_000,
        },
      })
      return jsonError(429, 'rate_limit_error', MAIN_ACCESS)
    }
    return eventStream(healthy('replacement success'))
  })
  const response = await run()
  expect(sent).toEqual([`Bearer ${MAIN_ACCESS}`, `Bearer ${replacement}`])
  expect(response.status).toBe(200)
  expect(await response.text()).toContain('replacement success')
})

test('Pi sends on its paid poll despite a newer room reading and polls again for the next request', async () => {
  const { directory } = await paidFixture()
  let now = Date.now()
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  deferCleanup(() => clock.mockRestore())
  const native = getPiNativeRuntime(join(directory, 'accounts.json'))
  const runtime = await native.service()
  const authorize = runtime.authorizeApi.bind(runtime)
  let newerReading = false
  const apiAuthorization = spyOn(runtime, 'authorizeApi').mockImplementation(
    async (...args) => {
      const credential = await authorize(...args)
      newerReading = true
      now += 1_000
      await runtime.fetchQuota('main')
      return credential
    },
  )
  deferCleanup(() => apiAuthorization.mockRestore())
  const requests: string[] = []
  let polls = 0
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) {
      polls++
      if (!newerReading) return exhaustedPaidQuota()
      return Response.json({
        five_hour: { utilization: 10 },
        seven_day: { utilization: 10 },
      })
    }
    if (!url.includes('/messages')) return new Response('{}', { status: 503 })
    const authorization = authorizationOf(init)
    requests.push(authorization)
    return authorization === `Bearer ${PAID_KEY}`
      ? eventStream(healthy('paid reply'))
      : jsonError(429, 'rate_limit_error', MAIN_ACCESS)
  })

  const result = await streamCortexKitAnthropic(model, context).result()
  const main = (await native.view()).accounts.find(({ id }) => id === 'main')
  expect(apiAuthorization).toHaveBeenCalledTimes(1)
  expect(polls).toBe(2)
  expect(main?.quota?.five_hour?.remainingPercent).toBe(90)
  expect(requests).toEqual([`Bearer ${MAIN_ACCESS}`, `Bearer ${PAID_KEY}`])
  expect(result.content).toEqual([{ type: 'text', text: 'paid reply' }])

  const second = await streamCortexKitAnthropic(model, context).result()
  expect(second.errorMessage).toContain('HTTP 429')
  expect(polls).toBe(3)
  expect(apiAuthorization).toHaveBeenCalledTimes(1)
  expect(requests).toEqual([
    `Bearer ${MAIN_ACCESS}`,
    `Bearer ${PAID_KEY}`,
    `Bearer ${MAIN_ACCESS}`,
  ])
})

test('Pi fallback-first tries a newly eligible subscription before polling for the paid key', async () => {
  const { storagePath } = await paidFixture(PAID_KEY, undefined, {
    mode: 'fallback-first',
  })
  const runtime = await getPiNativeRuntime(storagePath).service()
  const refresh = spyOn(runtime, 'fetchQuota')
  deferCleanup(() => refresh.mockRestore())
  const requests: string[] = []
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) return usageReading(10, 10)
    if (!url.includes('/messages')) return new Response('{}', { status: 503 })
    const bearer = authorizationOf(init)
    requests.push(bearer)
    if (bearer === `Bearer ${MAIN_ACCESS}`) {
      await addSubscription(storagePath, 'backup', BACKUP_ACCESS, true)
      return jsonError(429, 'rate_limit_error', MAIN_ACCESS)
    }
    return eventStream(healthy('backup reply'))
  })

  const result = await runModel(model.id, 'pi-fallback-first-new-subscription')
  expect(result.content).toEqual([{ type: 'text', text: 'backup reply' }])
  expect(requests).toEqual([`Bearer ${MAIN_ACCESS}`, `Bearer ${BACKUP_ACCESS}`])
  expect(refresh.mock.calls.filter((args) => args[5])).toHaveLength(0)
})

for (const secondExhausted of [true, false]) {
  test(`Pi polls main again after the first paid key refuses (still exhausted: ${secondExhausted})`, async () => {
    const { storagePath } = await paidFixture()
    const runtime = await getPiNativeRuntime(storagePath).service()
    const secondKey = 'synthetic-second-paid-key'
    await runtime.addApi({
      routeId: 'second-paid',
      apiKey: secondKey,
      baseURL: 'https://second-paid.invalid',
    })
    const trace: string[] = []
    let firstRefused = false
    useFetch(async (url, init) => {
      if (url.includes('/api/oauth/usage')) {
        trace.push('poll')
        return !firstRefused || secondExhausted
          ? exhaustedPaidQuota()
          : usageReading(10, 10)
      }
      if (!url.includes('/messages')) return new Response('{}', { status: 503 })
      const bearer = authorizationOf(init)
      trace.push(bearer)
      if (bearer === `Bearer ${MAIN_ACCESS}`)
        return jsonError(429, 'rate_limit_error', MAIN_ACCESS)
      if (bearer === `Bearer ${PAID_KEY}`) {
        firstRefused = true
        return jsonError(429, 'rate_limit_error', PAID_KEY)
      }
      return eventStream(healthy('second key answered'))
    })

    const result = await runModel(model.id, 'pi-paid-second-poll')
    expect(trace).toEqual([
      `Bearer ${MAIN_ACCESS}`,
      'poll',
      `Bearer ${PAID_KEY}`,
      'poll',
      ...(secondExhausted ? [`Bearer ${secondKey}`] : []),
    ])
    if (secondExhausted) {
      expect(result.content).toEqual([
        { type: 'text', text: 'second key answered' },
      ])
    } else {
      expect(result.errorMessage).toContain('HTTP 429')
    }
  })
}

test('Pi fallback-first tries a re-signed backup on the same account before a paid key', async () => {
  const { storagePath } = await paidFixture(PAID_KEY, undefined, {
    mode: 'fallback-first',
  })
  await addSubscription(storagePath, 'backup', BACKUP_ACCESS, true)
  await saveNativePiFixture(
    { version: 1, fallbackOn: [429, 503], accounts: [] },
    storagePath,
    { primary: false },
  )
  const replacementAccess = 'sk-ant-oat01-synthetic-pi-replacement-access'
  const native = getPiNativeRuntime(storagePath)
  const backup = async () =>
    (await native.view()).accounts.find(({ id }) => id === 'backup')
  const before = await backup()
  const sends: string[] = []
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) return exhaustedPaidQuota()
    if (!url.includes('/messages')) return new Response('{}', { status: 503 })
    const bearer = authorizationOf(init)
    sends.push(bearer)
    if (bearer === `Bearer ${BACKUP_ACCESS}`)
      return jsonError(503, 'overloaded_error', BACKUP_ACCESS)
    if (bearer === `Bearer ${MAIN_ACCESS}`) {
      await addSubscription(storagePath, 'backup', replacementAccess, true)
      return jsonError(429, 'rate_limit_error', MAIN_ACCESS)
    }
    return eventStream(healthy('replacement answered'))
  })

  const result = await runModel(model.id, 'pi-re-signed-backup')
  const after = await backup()
  expect(before?.accountIdentity).toBe(fixtureAccountIdentity('backup'))
  expect(after?.accountIdentity).toBe(before?.accountIdentity)
  expect(after?.binding?.credentialEpoch).not.toBe(
    before?.binding?.credentialEpoch,
  )
  expect(sends).toEqual([
    `Bearer ${BACKUP_ACCESS}`,
    `Bearer ${MAIN_ACCESS}`,
    `Bearer ${replacementAccess}`,
  ])
  expect(result.content).toEqual([
    { type: 'text', text: 'replacement answered' },
  ])
})

for (const withKey of [false, true]) {
  test(`Pi fallback-first revisits a 503 backup on a model-only main limit (key configured: ${withKey})`, async () => {
    recordQuotaPauses()
    const { storagePath } = await ownDirectory('pi-model-limit-revisit-')
    await saveNativePiFixture(
      {
        version: 1,
        routing: { mode: 'fallback-first' },
        fallbackOn: [429, 503],
        accounts: withKey
          ? [
              {
                id: 'paid',
                type: 'api',
                apiKey: PAID_KEY,
                baseURL: 'https://paid.invalid',
              },
            ]
          : [],
      },
      storagePath,
      { mainAccess: MAIN_ACCESS },
    )
    await addSubscription(storagePath, 'backup', BACKUP_ACCESS, true)
    const sends: string[] = []
    let mainRefused = false
    useFetch(async (url, init) => {
      if (url.includes('/api/oauth/usage'))
        return usageReading(
          10,
          mainRefused && authorizationOf(init) === `Bearer ${MAIN_ACCESS}`
            ? 100
            : 10,
        )
      if (!url.includes('/messages')) return new Response('{}', { status: 503 })
      sends.push(authorizationOf(init))
      if (authorizationOf(init) === `Bearer ${MAIN_ACCESS}`) {
        mainRefused = true
        return jsonError(429, 'rate_limit_error', MAIN_ACCESS)
      }
      if (!mainRefused) return jsonError(503, 'overloaded_error', BACKUP_ACCESS)
      return eventStream(healthy('backup recovered'))
    })

    const result = await runModel(FABLE, 'pi-model-limit-revisit')
    expect(sends).toEqual([
      `Bearer ${BACKUP_ACCESS}`,
      `Bearer ${MAIN_ACCESS}`,
      `Bearer ${BACKUP_ACCESS}`,
    ])
    expect(result.content).toEqual([{ type: 'text', text: 'backup recovered' }])
  })
}

test('Pi fallback-first tries a newly enabled backup on general exhaustion without a paid key', async () => {
  recordQuotaPauses()
  const { storagePath } = await ownDirectory('pi-general-limit-revisit-')
  await saveNativePiFixture(
    { version: 1, routing: { mode: 'fallback-first' }, accounts: [] },
    storagePath,
    { mainAccess: MAIN_ACCESS },
  )
  await addSubscription(storagePath, 'backup', BACKUP_ACCESS, true)
  const runtime = await getPiNativeRuntime(storagePath).service()
  await runtime.setEnabled('backup', false)
  const sends: string[] = []
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage'))
      return authorizationOf(init) === `Bearer ${MAIN_ACCESS}`
        ? exhaustedPaidQuota(undefined, 10)
        : usageReading(10, 10)
    if (!url.includes('/messages')) return new Response('{}', { status: 503 })
    const bearer = authorizationOf(init)
    sends.push(bearer)
    if (bearer === `Bearer ${MAIN_ACCESS}`) {
      await runtime.setEnabled('backup', true)
      return jsonError(429, 'rate_limit_error', MAIN_ACCESS)
    }
    return eventStream(healthy('newly enabled backup answered'))
  })

  const result = await runModel(model.id, 'pi-general-limit-revisit')
  expect(sends).toEqual([`Bearer ${MAIN_ACCESS}`, `Bearer ${BACKUP_ACCESS}`])
  expect(result.content).toEqual([
    { type: 'text', text: 'newly enabled backup answered' },
  ])
})

test('Pi fallback-first skips an already tried backup on general exhaustion without a paid key', async () => {
  recordQuotaPauses()
  const { storagePath } = await ownDirectory('pi-general-limit-tried-')
  await saveNativePiFixture(
    {
      version: 1,
      routing: { mode: 'fallback-first' },
      fallbackOn: [429, 503],
      accounts: [],
    },
    storagePath,
    { mainAccess: MAIN_ACCESS },
  )
  await addSubscription(storagePath, 'backup', BACKUP_ACCESS, true)
  const trace: string[] = []
  useFetch(async (url, init) => {
    const bearer = authorizationOf(init)
    if (url.includes('/api/oauth/usage')) {
      trace.push(`poll ${bearer}`)
      return exhaustedPaidQuota(undefined, 10)
    }
    if (!url.includes('/messages')) return new Response('{}', { status: 503 })
    trace.push(bearer)
    return bearer === `Bearer ${BACKUP_ACCESS}`
      ? jsonError(503, 'overloaded_error', BACKUP_ACCESS)
      : jsonError(429, 'rate_limit_error', MAIN_ACCESS)
  })

  const result = await runModel(model.id, 'pi-general-limit-tried')
  expect(trace).toEqual([
    `Bearer ${BACKUP_ACCESS}`,
    `Bearer ${MAIN_ACCESS}`,
    `poll Bearer ${MAIN_ACCESS}`,
  ])
  expect(result.errorMessage).toContain('HTTP 429')
})

test('Pi main-first refreshes main usage after a headerless 429 without a paid key', async () => {
  recordQuotaPauses()
  const { storagePath } = await ownDirectory('pi-main-usage-refresh-')
  await saveNativePiFixture(
    { version: 1, routing: { mode: 'main-first' }, accounts: [] },
    storagePath,
    { mainAccess: MAIN_ACCESS },
  )
  const trace: string[] = []
  useFetch(async (url) => {
    if (url.includes('/api/oauth/usage')) {
      trace.push('poll')
      return exhaustedPaidQuota()
    }
    if (!url.includes('/messages')) return new Response('{}', { status: 503 })
    trace.push('main')
    return jsonError(429, 'rate_limit_error', MAIN_ACCESS)
  })

  const result = await runModel(model.id, 'pi-main-usage-refresh')
  expect(trace).toEqual(['main', 'poll'])
  expect(result.errorMessage).toContain('HTTP 429')
})

function roomInFiveHourWindow(
  remainingPercent: number,
  checkedAt: number,
  reset: number,
): OAuthQuotaSnapshot {
  return {
    source: 'poll',
    checkedAt,
    five_hour: {
      checkedAt,
      remainingPercent,
      usedPercent: 100 - remainingPercent,
      resetsAt: new Date(reset).toISOString(),
    },
    seven_day: { checkedAt, remainingPercent: 100, usedPercent: 0 },
  }
}

test('Pi resumes on the same fallback login after a quota reset without a paid key', async () => {
  recordQuotaPauses()
  const { storagePath } = await ownDirectory('pi-ordered-wait-resume-')
  let now = Date.now()
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  deferCleanup(() => clock.mockRestore())
  const backupReset = Math.floor(now / 1_000) * 1_000 + 60_000
  const mainReset = backupReset + 3_600_000
  await saveNativePiFixture(
    {
      version: 1,
      routing: { mode: 'main-first', waitForReset: true },
      killswitch: {
        enabled: true,
        main: { five_hour: 20 },
        accounts: { backup: { five_hour: 10 } },
      },
      quota: {
        enabled: true,
        mainQuota: roomInFiveHourWindow(10, now, mainReset),
      },
      accounts: [
        {
          id: 'backup',
          type: 'oauth',
          access: BACKUP_ACCESS,
          refresh: 'synthetic-pi-backup-refresh',
          quota: roomInFiveHourWindow(90, now, backupReset),
        },
      ],
    },
    storagePath,
    { mainAccess: MAIN_ACCESS },
  )
  const sends: string[] = []
  useFetch(async (url, init) => {
    const bearer = authorizationOf(init)
    if (url.includes('/api/oauth/usage')) {
      const main = bearer === `Bearer ${MAIN_ACCESS}`
      return Response.json({
        five_hour: {
          utilization: main ? 90 : now >= backupReset ? 10 : 100,
          resets_at: new Date(
            main || now >= backupReset ? mainReset : backupReset,
          ).toISOString(),
        },
        seven_day: { utilization: 0 },
      })
    }
    if (!url.includes('/messages')) return new Response('{}', { status: 503 })
    sends.push(bearer)
    return now >= backupReset
      ? eventStream(healthy('backup resumed'))
      : stickyPaidRefusal(backupReset)
  })
  let waits = 0
  const result = await streamCortexKitAnthropic(
    model,
    context,
    { sessionId: 'pi-ordered-wait-resume' },
    undefined,
    {
      setTimeout: ((callback: () => void) => {
        waits++
        now = backupReset + 20_000
        queueMicrotask(callback)
        return 1
      }) as unknown as typeof setTimeout,
      clearTimeout: (() => {}) as unknown as typeof clearTimeout,
    },
  ).result()
  expect(waits).toBe(1)
  expect(sends).toEqual([`Bearer ${BACKUP_ACCESS}`, `Bearer ${BACKUP_ACCESS}`])
  expect(result.content).toEqual([{ type: 'text', text: 'backup resumed' }])
})

test('Pi sticky migration keeps the provider 429 when the no-key usage refresh fails', async () => {
  recordQuotaPauses()
  const { storagePath } = await ownDirectory('pi-sticky-no-key-')
  const now = Date.now()
  const reset = now + 3_600_000
  await saveNativePiFixture(
    {
      version: 1,
      routing: { ...stickyBalanced, maxSameAccountWait: '0' },
      quota: { enabled: true, mainQuota: roomInFiveHourWindow(90, now, reset) },
      accounts: [],
    },
    storagePath,
    { mainAccess: MAIN_ACCESS },
  )
  const trace: string[] = []
  useFetch(async (url) => {
    if (url.includes('/api/oauth/usage')) {
      trace.push('poll')
      return new Response('usage endpoint refused', { status: 429 })
    }
    if (!url.includes('/messages')) return new Response('{}', { status: 503 })
    trace.push('main')
    const refusal = stickyPaidRefusal(reset)
    refusal.headers.set('anthropic-ratelimit-unified-5h-utilization', '1')
    return refusal
  })

  const response = await __executePiWithFallbackForTest({
    model,
    context,
    storagePath,
    streamOptions: { sessionId: 'pi-sticky-no-key' },
  })
  expect(response.status).toBe(429)
  expect(await response.json()).toMatchObject({
    error: { type: 'rate_limit_error' },
  })
  expect(trace).toEqual(['main', 'poll'])
})

for (const customEndpoint of [false, true]) {
  test(`Pi paid route keeps its ${customEndpoint ? 'custom URL and uses the family alias' : 'stored default URL and uses the default alias'}`, async () => {
    await paidFixture(
      PAID_KEY,
      customEndpoint
        ? 'https://paid.invalid/anthropic/v2'
        : 'https://api.anthropic.com',
    )
    process.env.ANTHROPIC_BASE_URL = 'https://proxy.invalid'
    process.env.ANTHROPIC_MODEL = 'default-proxy-alias'
    if (customEndpoint)
      process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'sonnet-proxy-alias'
    else delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL

    const requests: Array<{ url: string; model: string }> = []
    useFetch(async (url, init) => {
      if (url.includes('/api/oauth/usage')) return exhaustedPaidQuota()
      if (!url.includes('/messages')) return new Response('{}', { status: 503 })
      const body = JSON.parse(String(init?.body)) as { model: string }
      requests.push({ url, model: body.model })
      return authorizationOf(init) === `Bearer ${PAID_KEY}`
        ? eventStream(healthy('paid reply'))
        : jsonError(429, 'rate_limit_error', MAIN_ACCESS)
    })

    expect(
      (await streamCortexKitAnthropic(model, context).result()).stopReason,
    ).toBe('stop')
    expect(requests).toEqual([
      {
        url: 'https://api.anthropic.com/v1/messages?beta=true',
        model: model.id,
      },
      {
        url: customEndpoint
          ? 'https://paid.invalid/anthropic/v2/messages?beta=true'
          : 'https://api.anthropic.com/v1/messages?beta=true',
        model: customEndpoint ? 'sonnet-proxy-alias' : 'default-proxy-alias',
      },
    ])
  })
}

test('Pi skips the lane start when general exhaustion selects a paid route', async () => {
  await paidFixture()
  const requests: Array<string | null> = []
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) return exhaustedPaidQuota()
    if (!url.includes('/messages')) return new Response('{}', { status: 503 })
    const authorization = authorizationOf(init)
    requests.push(authorization)
    return authorization === `Bearer ${PAID_KEY}`
      ? eventStream(healthy('paid reply'))
      : jsonError(429, 'rate_limit_error', MAIN_ACCESS)
  })

  const sessionId = 'pi-paid-lane-start'
  const lane = queuePiLaneStart(sessionId)
  deferCleanup(() => forgetPiLaneStarts(sessionId))
  const result = await streamCortexKitAnthropic(
    model,
    { messages: [{ role: 'user', content: lane, timestamp: 1 }] },
    { sessionId, maxTokens: 123 },
    undefined,
    undefined,
    'agent-loop',
  ).result()
  expect(requests).toEqual([`Bearer ${MAIN_ACCESS}`])
  expect(result.stopReason).toBe('stop')
  expect(result.content).toEqual([
    { type: 'text', text: 'Lane start skipped on a paid route.' },
  ])
})

for (const kind of ['lane start', 'ordinary request'] as const) {
  test(`Pi ${kind} tries an eligible OAuth fallback listed after a paid route`, async () => {
    recordQuotaPauses()
    const { storagePath } = await ownDirectory('pi-lane-oauth-after-paid-')
    const fallbackAccess = 'sk-ant-oat01-synthetic-pi-lane-fallback'
    await saveNativePiFixture(
      {
        version: 1,
        accounts: [
          {
            id: 'paid',
            type: 'api',
            apiKey: PAID_KEY,
            baseURL: 'https://paid.invalid',
          },
          {
            id: 'fallback',
            type: 'oauth',
            access: fallbackAccess,
            refresh: 'synthetic-pi-lane-fallback-refresh',
            expires: Date.now() + 3_600_000,
          },
        ],
      },
      storagePath,
      { mainAccess: MAIN_ACCESS },
    )
    const requests: Array<{ authorization: string; maxTokens: number }> = []
    useFetch(async (url, init) => {
      if (url.includes('/api/oauth/usage')) {
        if (authorizationOf(init) === `Bearer ${MAIN_ACCESS}`)
          return exhaustedPaidQuota()
        return Response.json({
          five_hour: { utilization: 0 },
          seven_day: { utilization: 0 },
        })
      }
      if (!url.includes('/messages')) return new Response('{}', { status: 503 })
      const authorization = authorizationOf(init)
      const body = JSON.parse(String(init?.body)) as { max_tokens: number }
      requests.push({ authorization, maxTokens: body.max_tokens })
      if (authorization === `Bearer ${MAIN_ACCESS}`)
        return jsonError(429, 'rate_limit_error', MAIN_ACCESS)
      return eventStream(
        healthy(
          authorization === `Bearer ${PAID_KEY}`
            ? 'paid reply'
            : 'OAuth fallback reply',
        ),
      )
    })

    const sessionId = 'pi-lane-oauth-after-paid'
    const lane = kind === 'lane start' ? queuePiLaneStart(sessionId) : undefined
    if (lane) deferCleanup(() => forgetPiLaneStarts(sessionId))
    const result = await streamCortexKitAnthropic(
      model,
      lane
        ? { messages: [{ role: 'user', content: lane, timestamp: 1 }] }
        : context,
      { sessionId, maxTokens: 123 },
      undefined,
      undefined,
      lane ? 'agent-loop' : 'direct',
    ).result()
    const maxTokens = lane ? 1 : 123
    expect(requests).toEqual([
      { authorization: `Bearer ${MAIN_ACCESS}`, maxTokens },
      { authorization: `Bearer ${fallbackAccess}`, maxTokens },
    ])
    expect(result.stopReason).toBe('stop')
    expect(result.content).toEqual([
      { type: 'text', text: 'OAuth fallback reply' },
    ])
  })
}

test('Pi usage-limit echo still reaches the paid route, whose error omits the paid key', async () => {
  const { quotaPauses } = await paidFixture()
  const modelRequests: string[] = []
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) return exhaustedPaidQuota()
    if (!url.includes('/v1/messages'))
      return new Response('{}', { status: 503 })
    modelRequests.push(authorizationOf(init))
    return url.startsWith('https://paid.invalid')
      ? jsonError(400, 'invalid_request_error', PAID_KEY)
      : jsonError(429, 'rate_limit_error', MAIN_ACCESS)
  })
  await expectError(
    'pi-paid-error',
    [PAID_KEY, MAIN_ACCESS],
    ['HTTP 400', 'invalid_request_error'],
  )
  expect(modelRequests).toEqual([`Bearer ${MAIN_ACCESS}`, `Bearer ${PAID_KEY}`])
  expectQuotaPollGaps(quotaPauses)
})

test('Pi usage-limit echo without exhaustion keeps the primary 429 and scrubs it', async () => {
  const { quotaPauses } = await paidFixture()
  const modelRequests: string[] = []
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage'))
      return Response.json({
        five_hour: { utilization: 10 },
        seven_day: { utilization: 10 },
      })
    if (!url.includes('/v1/messages'))
      return new Response('{}', { status: 503 })
    modelRequests.push(authorizationOf(init))
    return jsonError(429, 'rate_limit_error', MAIN_ACCESS)
  })
  await expectError(
    'pi-primary-limit',
    [MAIN_ACCESS],
    ['HTTP 429', 'rate_limit_error'],
  )
  expect(modelRequests).toEqual([`Bearer ${MAIN_ACCESS}`])
  expectQuotaPollGaps(quotaPauses)
})

test('Pi never opens the paid route from rounded header quota while polling is backed off', async () => {
  const { directory } = await paidFixture()
  const modelRequests: string[] = []
  let polls = 0
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) {
      polls++
      return new Response(null, { status: 429 })
    }
    if (!url.includes('/v1/messages'))
      return new Response('{}', { status: 503 })
    const authorization = authorizationOf(init)
    modelRequests.push(authorization)
    if (authorization === `Bearer ${PAID_KEY}`)
      return eventStream(healthy('paid reply'))
    const response = jsonError(429, 'rate_limit_error', MAIN_ACCESS)
    response.headers.set('anthropic-ratelimit-unified-5h-utilization', '.999')
    return response
  })
  await expectError('pi-first-poll-429', [MAIN_ACCESS], ['HTTP 429'])
  const native = getPiNativeRuntime(join(directory, 'accounts.json'))
  await native.usagePublications.drain()
  const snapshot = await native.view()
  const main = snapshot.accounts.find((account) => account.id === 'main')
  expect(main?.quota?.five_hour?.remainingPercent).toBe(0)

  await expectError('pi-poll-backed-off', [MAIN_ACCESS], ['HTTP 429'])
  expect(polls).toBe(1)
  expect(modelRequests).toEqual([
    `Bearer ${MAIN_ACCESS}`,
    `Bearer ${MAIN_ACCESS}`,
  ])
})

// A streamed rate limit arrives as an `error` event whose `error.type` is
// `rate_limit_error`. It must route like an HTTP 429: refresh the primary's
// quota, move to another OAuth account when one is eligible, and use a paid
// API route only after the primary is confirmed generally exhausted. Text in
// an ordinary reply that mentions rate limits must do neither.

const BACKUP_ACCESS = 'sk-ant-oat01-synthetic-pi-backup-access'
const FABLE = 'claude-fable-5-1'

async function routingFixture(backup: boolean) {
  const quotaPauses = recordQuotaPauses()
  const { storagePath } = await ownDirectory('pi-streamed-limit-')
  const paid: AccountStorage['accounts'][number] = {
    type: 'api',
    id: 'paid',
    apiKey: PAID_KEY,
    baseURL: 'https://paid.invalid',
  }
  const backupAccount: AccountStorage['accounts'][number] = {
    type: 'oauth',
    id: 'backup',
    access: BACKUP_ACCESS,
    refresh: 'synthetic-pi-backup-refresh',
  }
  await saveNativePiFixture(
    { version: 1, accounts: backup ? [backupAccount, paid] : [paid] },
    storagePath,
    { mainAccess: MAIN_ACCESS },
  )
  return { quotaPauses }
}

const usageReading = (general: number, fable: number) =>
  Response.json({
    five_hour: {
      utilization: general,
      resets_at: new Date(Date.now() + 3600_000).toISOString(),
    },
    seven_day: { utilization: general },
    limits: [
      {
        kind: 'weekly_scoped',
        group: 'weekly',
        percent: fable,
        scope: { model: { display_name: 'Fable' } },
      },
    ],
  })

/**
 * Serves the primary's model response and its quota reading; every other
 * account has spare quota and answers model requests successfully.
 */
function routingFetch(
  primary: () => Response,
  usage: () => Response | Promise<Response>,
) {
  const record = { models: [] as string[], usagePolls: 0 }
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) {
      record.usagePolls++
      return authorizationOf(init) === `Bearer ${MAIN_ACCESS}`
        ? usage()
        : usageReading(10, 10)
    }
    if (!url.includes('/v1/messages'))
      return new Response('{}', { status: 503 })
    const authorization = authorizationOf(init)
    record.models.push(authorization)
    return authorization === `Bearer ${MAIN_ACCESS}`
      ? primary()
      : eventStream(healthy('another route answered'))
  })
  return record
}

async function runModel(id: string, sessionId: string) {
  const stream = streamCortexKitAnthropic({ ...model, id }, context, {
    sessionId,
  })
  for await (const _event of stream) {
    // Drain the provider stream.
  }
  return stream.result()
}

const stickyBalanced = { mode: 'sticky-balanced' } as const

async function addSubscription(
  storagePath: string,
  id: string,
  access: string,
  withQuota = false,
) {
  const checkedAt = Date.now()
  const window = {
    checkedAt,
    remainingPercent: 90,
    usedPercent: 10,
    resetsAt: new Date(checkedAt + 3_600_000).toISOString(),
  }
  await saveNativePiFixture(
    {
      version: 1,
      accounts: [
        {
          id,
          type: 'oauth',
          access,
          refresh: `${id}-refresh`,
          ...(withQuota && {
            quota: { checkedAt, five_hour: window, seven_day: window },
          }),
        },
      ],
    },
    storagePath,
    { primary: false },
  )
}

function stickyPaidRefusal(reset: number, body?: ReadableStream<Uint8Array>) {
  return new Response(
    body ?? JSON.stringify(errorEnvelope('rate_limit_error', MAIN_ACCESS)),
    {
      status: 429,
      headers: {
        'content-type': 'application/json',
        'anthropic-ratelimit-unified-5h-status': 'rejected',
        'anthropic-ratelimit-unified-5h-reset': String(
          Math.floor(reset / 1000),
        ),
      },
    },
  )
}

test('Pi sticky migration handles a subscription that becomes ready during roster refresh', async () => {
  const { storagePath } = await paidFixture(PAID_KEY, undefined, stickyBalanced)
  const native = getPiNativeRuntime(storagePath)
  let refused = false
  let added = false
  const addBackup = async () => {
    added = true
    await addSubscription(storagePath, 'backup', BACKUP_ACCESS, true)
  }
  const readView = native.view.bind(native)
  const view = spyOn(native, 'view').mockImplementation(async (...args) => {
    if (refused && !added) await addBackup()
    return readView(...args)
  })
  deferCleanup(() => view.mockRestore())

  const reset = Date.now() + 3_600_000
  const record = routingFetch(
    () => {
      refused = true
      return stickyPaidRefusal(reset)
    },
    () => (refused ? exhaustedPaidQuota(reset) : usageReading(10, 10)),
  )
  const result = await runModel(model.id, 'pi-sticky-roster-refresh')
  expect(added).toBe(true)
  expect(result.stopReason).toBe('stop')
  expect(record.models).toEqual([
    `Bearer ${MAIN_ACCESS}`,
    `Bearer ${BACKUP_ACCESS}`,
  ])
})

for (const { withKey, sharedReading } of [
  { withKey: true, sharedReading: false },
  { withKey: false, sharedReading: false },
  { withKey: true, sharedReading: true },
]) {
  const name = sharedReading
    ? 'Pi sticky migration uses backup quota seeded by another request before spending'
    : `Pi sticky migration uses refreshed backup quota before spending (key configured: ${withKey})`
  test(name, async () => {
    recordQuotaPauses()
    const { storagePath } = await ownDirectory('pi-sticky-refreshed-backup-')
    await saveNativePiFixture(
      {
        version: 1,
        routing: stickyBalanced,
        quota: {
          checkIntervalMinutes: 1,
          minimumRemaining: { five_hour: 20 },
        },
        accounts: withKey
          ? [
              {
                id: 'paid',
                type: 'api',
                apiKey: PAID_KEY,
                baseURL: 'https://paid.invalid',
              },
            ]
          : [],
      },
      storagePath,
      { mainAccess: MAIN_ACCESS },
    )
    const trace: string[] = []
    let refused = false
    useFetch(async (url, init) => {
      const bearer = authorizationOf(init)
      if (url.includes('/api/oauth/usage')) {
        trace.push(`poll ${bearer}`)
        return bearer === `Bearer ${MAIN_ACCESS}` && refused
          ? exhaustedPaidQuota()
          : usageReading(10, 10)
      }
      if (!url.includes('/messages')) return new Response('{}', { status: 503 })
      trace.push(bearer)
      if (bearer === `Bearer ${MAIN_ACCESS}`) {
        refused = true
        const checkedAt = Date.now()
        const reset = checkedAt + 3_600_000
        const window = {
          checkedAt,
          remainingPercent: 90,
          usedPercent: 10,
          resetsAt: new Date(reset).toISOString(),
        }
        const lowWindow = {
          ...window,
          checkedAt: checkedAt - 60_000,
          remainingPercent: 5,
          usedPercent: 95,
        }
        // The latest timestamp keeps this reading in the cache, but the
        // low five-hour window is old enough for sticky admission to poll it.
        await saveNativePiFixture(
          {
            version: 1,
            accounts: [
              {
                id: 'backup',
                type: 'oauth',
                access: BACKUP_ACCESS,
                refresh: 'backup-refresh',
                quota: {
                  checkedAt,
                  five_hour: sharedReading ? window : lowWindow,
                  seven_day: window,
                },
              },
            ],
          },
          storagePath,
          { primary: false },
        )
        if (sharedReading) {
          const snapshot = await getPiNativeRuntime(storagePath).view()
          const backup = snapshot.policyStorage.accounts
            .filter(isOAuthAccount)
            .find(({ id }) => id === 'backup')
          if (!backup) throw new Error('Missing fixture backup')
          const { quotaManager } = __getPiRoutingServicesForTest(
            storagePath,
            snapshot,
          )
          // Native dispatch checks the persisted quota. Model the eligibility
          // scan still seeing the old five-hour window in its shared cache.
          quotaManager.seedFallbacksFromAccounts([
            {
              ...backup,
              quota: { checkedAt, five_hour: lowWindow, seven_day: window },
            },
          ])
          const isStale = quotaManager.isFallbackStale.bind(quotaManager)
          const stale = spyOn(quotaManager, 'isFallbackStale')
          stale.mockImplementationOnce((...args) => {
            // Let the eligibility scan reject the old reading, then seed
            // the shared cache before the migration reads it again.
            queueMicrotask(() => {
              const freshAt = Math.max(Date.now(), checkedAt + 1)
              const fresh = { ...window, checkedAt: freshAt }
              quotaManager.seedFallbacksFromAccounts([
                {
                  ...backup,
                  quota: {
                    checkedAt: freshAt,
                    five_hour: fresh,
                    seven_day: fresh,
                  },
                },
              ])
            })
            return isStale(...args)
          })
          deferCleanup(() => stale.mockRestore())
        }
        return stickyPaidRefusal(reset)
      }
      return eventStream(healthy('replacement answered'))
    })

    const result = await runModel(model.id, 'pi-sticky-refreshed-backup')
    expect(trace).toEqual([
      `poll Bearer ${MAIN_ACCESS}`,
      `Bearer ${MAIN_ACCESS}`,
      ...(sharedReading ? [] : [`poll Bearer ${BACKUP_ACCESS}`]),
      withKey ? `Bearer ${BACKUP_ACCESS}` : `poll Bearer ${MAIN_ACCESS}`,
    ])
    if (withKey) {
      expect(result.content).toEqual([
        { type: 'text', text: 'replacement answered' },
      ])
    } else {
      expect(result.errorMessage).toContain('HTTP 429')
    }
  })
}

test('Pi sticky migration tries a re-signed backup on the same account before a paid key', async () => {
  const { storagePath } = await paidFixture(PAID_KEY, undefined, stickyBalanced)
  await addSubscription(storagePath, 'backup', BACKUP_ACCESS, true)
  const replacementAccess = 'sk-ant-oat01-synthetic-pi-replacement-access'
  const reset = Date.now() + 3_600_000
  const sends: string[] = []
  useFetch(async (url, init) => {
    const bearer = authorizationOf(init)
    if (url.includes('/api/oauth/usage'))
      return bearer === `Bearer ${MAIN_ACCESS}`
        ? exhaustedPaidQuota(reset)
        : usageReading(10, 10)
    if (!url.includes('/messages')) return new Response('{}', { status: 503 })
    sends.push(bearer)
    if (bearer === `Bearer ${BACKUP_ACCESS}`) {
      await addSubscription(storagePath, 'backup', replacementAccess, true)
      return stickyPaidRefusal(reset)
    }
    return eventStream(healthy('replacement answered'))
  })

  const result = await runModel(model.id, 'pi-sticky-re-signed-backup')
  expect(sends).toEqual([
    `Bearer ${BACKUP_ACCESS}`,
    `Bearer ${replacementAccess}`,
  ])
  expect(result.content).toEqual([
    { type: 'text', text: 'replacement answered' },
  ])
})

test('Pi sticky migration sends to a ready subscription without waiting for the refused body to cancel', async () => {
  const { storagePath } = await paidFixture(PAID_KEY, undefined, stickyBalanced)
  const native = getPiNativeRuntime(storagePath)
  const readView = native.view.bind(native)
  const releaseCancel = gate()
  const cancelling = gate()
  const reset = Date.now() + 3_600_000
  let refused = false
  let added = false
  const view = spyOn(native, 'view').mockImplementation(async (...args) => {
    if (refused && !added) {
      added = true
      await addSubscription(storagePath, 'backup', BACKUP_ACCESS)
    }
    return readView(...args)
  })
  deferCleanup(() => view.mockRestore())
  const record = routingFetch(
    () => {
      refused = true
      return stickyPaidRefusal(
        reset,
        new ReadableStream<Uint8Array>({
          cancel() {
            cancelling.open()
            return releaseCancel.wait
          },
        }),
      )
    },
    () => (refused ? exhaustedPaidQuota(reset) : usageReading(10, 10)),
  )

  const running = runModel(model.id, 'pi-sticky-migration-pending-cancel')
  const started = await within(cancelling.wait)
  const finished = started && (await within(running))
  releaseCancel.open()
  const result = await running
  expect(record.models).toEqual([
    `Bearer ${MAIN_ACCESS}`,
    `Bearer ${BACKUP_ACCESS}`,
  ])
  expect(started).toBe(true)
  expect(finished).toBe(true)
  expect(result.stopReason).toBe('stop')
})

for (const mode of [
  'main-first',
  'fallback-first',
  'sticky-balanced',
] as const) {
  test(`Pi ${mode} keeps the original provider refusal when the paid poll finds room on main`, async () => {
    await paidFixture(PAID_KEY, undefined, { mode })
    const reset = Date.now() + 3_600_000
    let refused = false
    const record = routingFetch(
      () => {
        refused = true
        return stickyPaidRefusal(reset)
      },
      () => usageReading(10, 10),
    )
    const result = await runModel(model.id, `pi-paid-room-${mode}`)
    expect(refused).toBe(true)
    expect(record.models).toEqual([`Bearer ${MAIN_ACCESS}`])
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toContain('HTTP 429')
    expect(result.errorMessage).toContain('rate_limit_error')
  })
}

test('Pi sticky migration polls a ready main removed from model offers', async () => {
  await paidFixture(PAID_KEY, undefined, stickyBalanced)
  const routingKey = Symbol.for('cortexkit.routing')
  const globals = globalThis as Record<symbol, unknown>
  const previous = globals[routingKey]
  globals[routingKey] = () => ({})
  deferCleanup(() => {
    if (previous === undefined) delete globals[routingKey]
    else globals[routingKey] = previous
  })
  let mainSends = 0
  let pollsAfterThird = 0
  const reset = Date.now() + 3_600_000
  const record = routingFetch(
    () => {
      mainSends++
      return jsonError(429, 'rate_limit_error', MAIN_ACCESS)
    },
    () => {
      // The first poll after the third 429 still cannot explain the refusal,
      // so Pi removes main. The poll for the paid decision sees the limit.
      if (mainSends === 3 && ++pollsAfterThird > 1)
        return exhaustedPaidQuota(reset)
      return usageReading(10, 10)
    },
  )
  const sessionId = 'pi-sticky-paid-removed-main'
  for (let i = 0; i < 2; i++)
    expect((await runModel(model.id, sessionId)).stopReason).toBe('error')
  const result = await runModel(model.id, sessionId)
  expect(record.models).toEqual([
    `Bearer ${MAIN_ACCESS}`,
    `Bearer ${MAIN_ACCESS}`,
    `Bearer ${MAIN_ACCESS}`,
    `Bearer ${PAID_KEY}`,
  ])
  expect(pollsAfterThird).toBe(2)
  expect(result.stopReason).toBe('stop')
})

for (const mode of [
  'sticky-balanced',
  'main-first',
  'fallback-first',
] as const) {
  test(`Pi ${mode} delivers a paid reply without waiting for main's 429 cancellation`, async () => {
    await paidFixture(PAID_KEY, undefined, { mode })
    const releaseCancel = gate()
    const cancelling = gate()
    const reset = Date.now() + 3_600_000
    let refused = false
    const record = routingFetch(
      () => {
        refused = true
        return stickyPaidRefusal(
          reset,
          new ReadableStream<Uint8Array>({
            cancel() {
              cancelling.open()
              return releaseCancel.wait
            },
          }),
        )
      },
      () => (refused ? exhaustedPaidQuota(reset) : usageReading(10, 10)),
    )
    const running = runModel(model.id, `pi-paid-pending-cancel-${mode}`)
    const started = await within(cancelling.wait)
    const finished = started && (await within(running))
    releaseCancel.open()
    const result = await running
    expect(record.models).toEqual([
      `Bearer ${MAIN_ACCESS}`,
      `Bearer ${PAID_KEY}`,
    ])
    expect(started).toBe(true)
    expect(finished).toBe(true)
    expect(result.stopReason).toBe('stop')
  })
}

test('Pi ordered placement proceeds without waiting for a backup’s 429 cancellation', async () => {
  const { storagePath } = await paidFixture(PAID_KEY, undefined, {
    mode: 'fallback-first',
  })
  await addSubscription(storagePath, 'backup', BACKUP_ACCESS)
  const releaseCancel = gate()
  const cancelling = gate()
  const sends: string[] = []
  useFetch(async (url, init) => {
    if (url.includes('/api/oauth/usage')) return usageReading(10, 10)
    if (!url.includes('/v1/messages'))
      return new Response('{}', { status: 503 })
    const authorization = authorizationOf(init)
    sends.push(authorization)
    return authorization === `Bearer ${BACKUP_ACCESS}`
      ? new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancelling.open()
              return releaseCancel.wait
            },
          }),
          { status: 429 },
        )
      : eventStream(healthy('main replied'))
  })
  const running = runModel(model.id, 'pi-backup-pending-cancel')
  const started = await within(cancelling.wait)
  const finished = started && (await within(running))
  releaseCancel.open()
  const result = await running
  expect(sends).toEqual([`Bearer ${BACKUP_ACCESS}`, `Bearer ${MAIN_ACCESS}`])
  expect(started).toBe(true)
  expect(finished).toBe(true)
  expect(result.stopReason).toBe('stop')
})

test('Pi streamed rate_limit_error with the primary generally exhausted reaches the paid route', async () => {
  const { quotaPauses } = await routingFixture(false)
  const record = routingFetch(
    () => eventStream(sse(errorEnvelope('rate_limit_error', MAIN_ACCESS))),
    () => usageReading(100, 100),
  )
  const result = await runModel(model.id, 'pi-streamed-general')
  expect(record.models).toEqual([`Bearer ${MAIN_ACCESS}`, `Bearer ${PAID_KEY}`])
  expect(record.usagePolls).toBeGreaterThan(0)
  expect(result.stopReason).toBe('stop')
  expect(result.content).toEqual([
    { type: 'text', text: 'another route answered' },
  ])
  expectQuotaPollGaps(quotaPauses)
})

test('Pi streamed rate_limit_error with only a model-scoped limit moves to OAuth, never the paid route', async () => {
  const { quotaPauses } = await routingFixture(true)
  const record = routingFetch(
    () => eventStream(sse(errorEnvelope('rate_limit_error', MAIN_ACCESS))),
    () => usageReading(10, 100),
  )
  const result = await runModel(FABLE, 'pi-streamed-scoped')
  expect(record.models).toEqual([
    `Bearer ${MAIN_ACCESS}`,
    `Bearer ${BACKUP_ACCESS}`,
  ])
  expect(record.models).not.toContain(`Bearer ${PAID_KEY}`)
  expect(record.usagePolls).toBeGreaterThan(0)
  expect(result.stopReason).toBe('stop')
  expectQuotaPollGaps(quotaPauses)
})

test('Pi reply text that mentions rate limits neither refreshes quota nor reroutes', async () => {
  const { quotaPauses } = await routingFixture(true)
  const text =
    "Notes: a rate_limit_error means you exceed your account's rate limit."
  const record = routingFetch(
    () => eventStream(healthy(text)),
    () => usageReading(100, 100),
  )
  const result = await runModel(model.id, 'pi-streamed-mention')
  expect(record.models).toEqual([`Bearer ${MAIN_ACCESS}`])
  expect(record.usagePolls).toBe(0)
  expect(result.stopReason).toBe('stop')
  expect(result.content).toEqual([{ type: 'text', text }])
  expectQuotaPollGaps(quotaPauses)
})

for (const contentType of ['text/plain', undefined] as const) {
  const name = contentType ?? 'no content type'
  const untyped = (text: string) =>
    new Response(byteStream(text), {
      headers: {
        ...(contentType ? { 'content-type': contentType } : {}),
        'request-id': 'req_synthetic_pi',
      },
    })

  test(`Pi streamed error served as ${name} is scrubbed because the request streamed`, async () => {
    await vaultFixture()
    useFetch(async () =>
      untyped(sse(errorEnvelope('overloaded_error', vaultAccess(1)))),
    )
    await expectError(
      `pi-untyped-${name}`,
      [vaultAccess(1)],
      ['overloaded_error'],
    )
  })

  test(`Pi successful stream served as ${name} keeps its content`, async () => {
    await vaultFixture()
    const text = `début 🧪 error notes ${echoOf(vaultAccess(1))}`
    useFetch(async () => untyped(healthy(text)))
    const { result, deltas } = await run(`pi-untyped-ok-${name}`)
    expect(result.stopReason).toBe('stop')
    expect(result.content).toEqual([{ type: 'text', text }])
    expect(deltas.join('')).toBe(text)
  })
}

// The tests below send each request through Bun's own fetch to a real
// 127.0.0.1 server. The server therefore sees the header values Pi actually
// put on the wire, echoes that credential back, and its kept-open streams
// learn when the client really cancels them.

const encoder = new TextEncoder()
/** How long a test waits for the provider to see a cancellation. */
const CANCEL_WAIT_MS = 2_000

type Wire = { host: string; path: string; bearer: string; apiKey: string }

/** Route every fetch to a loopback server; the original host leads the path. */
function loopbackProvider(serve: (wire: Wire) => Response | Promise<Response>) {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    // A kept-open stream must stay open until the client cancels it.
    idleTimeout: 0,
    fetch(request) {
      const [, host = '', ...rest] = new URL(request.url).pathname.split('/')
      const authorization = request.headers.get('authorization') ?? ''
      return serve({
        host,
        path: `/${rest.join('/')}`,
        bearer: authorization.replace(/^Bearer /, ''),
        apiKey: request.headers.get('x-api-key') ?? '',
      })
    },
  })
  deferCleanup(() => server.stop(true))
  useFetch(async (url, init) => {
    const target = new URL(url)
    return observeCancel(
      await originalFetch(
        `http://127.0.0.1:${server.port}/${target.host}${target.pathname}${target.search}`,
        init,
      ),
    )
  })
}

// The cancellation gate of each kept-open response, by the id its response
// header carries.
const keptOpenGates = new Map<string, TestGate>()
const KEPT_OPEN_HEADER = 'x-loopback-kept-open'

/**
 * Hand Pi the real fetch body behind a pass-through whose cancel opens the
 * stream's gate before forwarding. Bun 1.3 does not tell the server when a
 * client cancels a fetch body, so the cancellation is observed here, on the
 * client side of the physical body.
 */
function observeCancel(response: Response) {
  const cancelled = keptOpenGates.get(
    response.headers.get(KEPT_OPEN_HEADER) ?? '',
  )
  const source = response.body
  if (!cancelled || !source) return response
  const reader = source.getReader()
  // Teardown opens the lifetime gate created below before it waits for the test body, so a body
  // still reading the real HTTP response is released rather than joined.
  void gate().wait.then(() => reader.cancel().catch(() => {}))
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const { done, value } = await reader.read()
          if (done) controller.close()
          else controller.enqueue(value)
        },
        cancel(reason) {
          cancelled.open()
          return reader.cancel(reason)
        },
      },
      { highWaterMark: 0 },
    ),
    {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    },
  )
}

/**
 * A response that sends `text` and then stays open, unless `close` ends it.
 * `cancelled` opens when the client cancels the physical body (see
 * `observeCancel`).
 */
function keptOpen(
  text: string,
  cancelled: TestGate,
  { status = 200, close = false } = {},
) {
  const id = crypto.randomUUID()
  keptOpenGates.set(id, cancelled)
  deferCleanup(() => {
    keptOpenGates.delete(id)
  })
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(text))
        if (close) controller.close()
        // Teardown ends a still-open response before it waits for the body.
        else
          void gate().wait.then(() => {
            try {
              controller.close()
            } catch {
              // Already cancelled by the client.
            }
          })
      },
    }),
    {
      status,
      headers: {
        'content-type':
          status === 200 ? 'text/event-stream' : 'application/json',
        'request-id': 'req_synthetic_pi',
        [KEPT_OPEN_HEADER]: id,
      },
    },
  )
}

/** True when `wait` settles within the bound, false when it does not. */
async function within(wait: Promise<unknown>, ms = CANCEL_WAIT_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      wait.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Serve quota readings, the paid route and a backup OAuth route; the primary's model reply comes from `primary`. */
function loopbackRouting(
  primary: (wire: Wire) => Response,
  backup: (wire: Wire) => Response = () =>
    eventStream(healthy('another route answered')),
) {
  const started = performance.now()
  // Every provider request in arrival order, with milliseconds since the
  // routing began, so a failing routing test can show where it diverged.
  const trace: string[] = []
  const record = { models: [] as string[], usagePolls: 0, trace, started }
  const who = (wire: Wire) =>
    wire.bearer === MAIN_ACCESS
      ? 'main'
      : wire.bearer === BACKUP_ACCESS
        ? 'backup'
        : wire.bearer === PAID_KEY
          ? 'paid'
          : 'other'
  loopbackProvider((wire) => {
    trace.push(
      `${Math.round(performance.now() - started)}ms ${who(wire)} ${wire.host}${wire.path}`,
    )
    if (wire.path.startsWith('/api/oauth/usage')) {
      record.usagePolls++
      return wire.bearer === MAIN_ACCESS
        ? usageReading(100, 100)
        : usageReading(10, 10)
    }
    if (!wire.path.startsWith('/v1/messages'))
      return new Response('{}', { status: 503 })
    record.models.push(wire.bearer)
    if (wire.bearer === MAIN_ACCESS) return primary(wire)
    if (wire.bearer === BACKUP_ACCESS) return backup(wire)
    return eventStream(healthy('another route answered'))
  })
  return record
}

const rateLimitFrame = (wire: Wire) =>
  sse(errorEnvelope('rate_limit_error', wire.bearer))
/**
 * Comment frames totalling about 80 KiB: more than Pi reads (64 KiB) while
 * looking for a stream's first event.
 */
const manyComments = `: ${'k'.repeat(1_020)}\n\n`.repeat(80)

test('Pi streamed rate limit on a kept-open primary cancels its provider body before the paid route answers', async () => {
  const { quotaPauses } = await routingFixture(false)
  const cancelled = gate()
  const record = loopbackRouting((wire) =>
    keptOpen(`: keepalive\n\n${rateLimitFrame(wire)}`, cancelled),
  )
  const result = await runModel(model.id, 'pi-kept-open-primary')
  expect(record.models).toEqual([MAIN_ACCESS, PAID_KEY])
  expect(result.stopReason).toBe('stop')
  expect(result.content).toEqual([
    { type: 'text', text: 'another route answered' },
  ])
  expect(await within(cancelled.wait)).toBe(true)
  expectQuotaPollGaps(quotaPauses)
})

test('Pi streamed rate limit on a kept-open fallback route is cancelled and the next route answers', async () => {
  const { quotaPauses } = await routingFixture(true)
  const cancelled = gate()
  const record = loopbackRouting(
    (wire) => jsonError(429, 'rate_limit_error', wire.bearer),
    (wire) => keptOpen(rateLimitFrame(wire), cancelled),
  )
  const mark = (phase: string) =>
    record.trace.push(
      `${Math.round(performance.now() - record.started)}ms ${phase}`,
    )
  void cancelled.wait.then(() => mark('backup body cancelled'))
  mark('run started')
  const running = runModel(model.id, 'pi-kept-open-fallback')
  // The run is bounded here, not by the test deadline: a cancellation of
  // the inspected route that never settles would otherwise hang it.
  const finished = await within(running, 10_000)
  mark(finished ? 'run finished' : 'run still running at 10 s')
  if (!finished) void running.catch(() => {})
  // Each assertion names its phase and carries the whole request trace.
  const trace = () => record.trace.join('\n')
  expect(finished, `phase: run bounded\n${trace()}`).toBe(true)
  const result = await running
  expect(record.models, `phase: routes tried\n${trace()}`).toEqual([
    MAIN_ACCESS,
    BACKUP_ACCESS,
    PAID_KEY,
  ])
  expect(
    result.stopReason,
    `phase: result ${result.errorMessage ?? ''}\n${trace()}`,
  ).toBe('stop')
  expect(result.content, `phase: content\n${trace()}`).toEqual([
    { type: 'text', text: 'another route answered' },
  ])
  expect(
    await within(cancelled.wait),
    `phase: backup cancellation\n${trace()}`,
  ).toBe(true)
  expectQuotaPollGaps(quotaPauses)
})

test('Pi passes a stream through unclassified once comments exhaust the first-event budget', async () => {
  const { quotaPauses } = await routingFixture(false)
  const record = loopbackRouting(
    (wire) =>
      new Response(manyComments + rateLimitFrame(wire), {
        headers: { 'content-type': 'text/event-stream' },
      }),
  )
  const stream = streamCortexKitAnthropic(model, context, {
    sessionId: 'pi-comment-budget',
  })
  for await (const _event of stream) {
    // Drain the provider stream.
  }
  const result = await stream.result()
  // The late error is the primary's reply, not a first-event rate limit, so
  // neither the quota is polled nor the paid route tried.
  expect(record.models).toEqual([MAIN_ACCESS])
  expect(record.usagePolls).toBe(0)
  expect(result.stopReason).toBe('error')
  expect(result.errorMessage).toContain('rate_limit_error')
  expectScrubbed(result.errorMessage ?? '', [MAIN_ACCESS])
  expectQuotaPollGaps(quotaPauses)
})

test('Pi keeps a successful reply that follows comments past the first-event budget byte for byte', async () => {
  const { quotaPauses } = await routingFixture(false)
  const text = `début 🧪 ${echoOf(MAIN_ACCESS)}`
  const record = loopbackRouting(
    () =>
      new Response(manyComments + healthy(text), {
        headers: { 'content-type': 'text/event-stream' },
      }),
  )
  const result = await runModel(model.id, 'pi-comment-budget-ok')
  expect(record.models).toEqual([MAIN_ACCESS])
  expect(record.usagePolls).toBe(0)
  expect(result.stopReason).toBe('stop')
  expect(result.content).toEqual([{ type: 'text', text }])
  expectQuotaPollGaps(quotaPauses)
})

function captureUsageLogs() {
  const records: LogTestRecord[] = []
  const previous = getLogLevel()
  setLogLevel('debug')
  __setLogTestSink((record) => records.push(record))
  deferCleanup(() => {
    __setLogTestSink(null)
    setLogLevel(previous)
  })
  return records
}

test('Pi lastUsed custody refusal keeps the reply and logs ERROR; the next authorization refuses', async () => {
  const { tokenPath, native, service } = await vaultFixture()
  const logs = captureUsageLogs()
  const cancelled = gate()
  const sent: string[] = []
  loopbackProvider(async (wire) => {
    sent.push(wire.bearer)
    // The vault enrollment disappears while the model reply is in flight,
    // so the lastUsed publication that follows the reply meets a custody
    // guard instead of a stale or superseded receipt.
    await rm(tokenPath, { force: true })
    return keptOpen(healthy(echoOf(wire.bearer)), cancelled, { close: true })
  })
  const { result } = await run('pi-lastused-guard')
  expect(sent).toEqual([vaultAccess(1)])
  expect(result.stopReason).toBe('stop')
  expect(result.content).toEqual([
    { type: 'text', text: echoOf(vaultAccess(1)) },
  ])
  await native.usagePublications.drain()
  expect(
    logs.filter(
      (record) => record.message === 'Account usage publication unavailable',
    ),
  ).toMatchObject([
    {
      level: 'error',
      payload: { name: 'NativeCustodyError', code: 'route-unavailable' },
    },
  ])
  expect(await within(cancelled.wait, 100)).toBe(false)
  await expect(service.vault.authorize('main')).rejects.toThrow()
})

/**
 * Run `act` when the next native runtime write opens its staging file, which
 * is after the lastUsed change is staged and before the writer's final
 * guards and rename. Other files open normally.
 */
function onNextRuntimeStage(act: () => Promise<void>) {
  const original = filesystem.open
  let fired = false
  const spy = spyOn(filesystem, 'open').mockImplementation(
    async (path, flags, mode) => {
      if (
        !fired &&
        typeof path === 'string' &&
        basename(path).includes('.native-runtime.') &&
        path.endsWith('.partial')
      ) {
        fired = true
        await act()
      }
      return original(path, flags, mode)
    },
  )
  deferCleanup(() => spy.mockRestore())
  return { fired: () => fired }
}

test('Pi staged lastUsed custody refusal keeps the reply and logs ERROR; the next authorization refuses', async () => {
  const { tokenPath, native, service } = await vaultFixture()
  const logs = captureUsageLogs()
  const cancelled = gate()
  // The staged write's final guard finds the enrollment gone and refuses.
  const staged = onNextRuntimeStage(() => rm(tokenPath, { force: true }))
  loopbackProvider((wire) =>
    keptOpen(healthy(echoOf(wire.bearer)), cancelled, { close: true }),
  )
  const { result } = await run('pi-lastused-staged-guard')
  await native.usagePublications.drain()
  expect(staged.fired()).toBe(true)
  expect(result.stopReason).toBe('stop')
  expect(result.content).toEqual([
    { type: 'text', text: echoOf(vaultAccess(1)) },
  ])
  expect(
    logs.filter(
      (record) => record.message === 'Account usage publication unavailable',
    ),
  ).toMatchObject([
    {
      level: 'error',
      payload: { name: 'NativeRuntimeError', code: 'publication-refused' },
    },
  ])
  expect(await within(cancelled.wait, 100)).toBe(false)
  await expect(service.vault.authorize('main')).rejects.toThrow()
})

test('Pi lastUsed write that fails on ordinary storage I/O still returns the successful reply', async () => {
  const { native } = await vaultFixture()
  const cancelled = gate()
  const staged = onNextRuntimeStage(async () => {
    throw Object.assign(new Error('synthetic staging write failure'), {
      code: 'EIO',
    })
  })
  const text = `début 🧪 ${echoOf(vaultAccess(1))}`
  loopbackProvider(() => keptOpen(healthy(text), cancelled, { close: true }))
  const { result, deltas } = await run('pi-lastused-io')
  await native.close()
  expect(staged.fired()).toBe(true)
  expect(result.stopReason).toBe('stop')
  expect(result.content).toEqual([{ type: 'text', text }])
  expect(deltas.join('')).toBe(text)
  expect(await within(cancelled.wait, 100)).toBe(false)
})

test('Pi serves first delta and full reply while the roster lock is held, then drains lastUsed before close', async () => {
  const { native, storagePath, client } = await vaultFixture()
  const paths = nativeVaultPaths(await resolveNativePoolPaths(storagePath))
  const locked = gate()
  const release = gate()
  let released = false
  let holder: Promise<unknown> | undefined
  const text = 'début 🧪 served under contention'
  useFetch(async () => {
    holder = mutateVaultRoster(paths.roster, async () => {
      locked.open()
      await release.wait
      released = true
      return { result: undefined }
    })
    lifetimes.trackDetached(holder)
    await locked.wait
    return eventStream(healthy(text))
  })
  const stream = streamCortexKitAnthropic(model, context, {
    sessionId: 'pi-lastused-held-lock',
  })
  let first = false
  for await (const event of stream) {
    if (event.type === 'text_delta') {
      first = true
      expect(released).toBe(false)
    }
  }
  expect(first).toBe(true)
  const result = await stream.result()
  expect(result.stopReason).toBe('stop')
  expect(result.content).toEqual([{ type: 'text', text }])
  expect(released).toBe(false)
  let closed = false
  client.close = () => {
    closed = true
  }
  let disposed = false
  const disposing = Promise.resolve(closePiNativeRuntime(storagePath)).then(
    () => {
      disposed = true
    },
  )
  lifetimes.trackDetached(disposing)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(disposed).toBe(false)
  expect(closed).toBe(false)
  await expect(native.service()).rejects.toThrow('closed')
  release.open()
  await holder
  await disposing
  expect(closed).toBe(true)
  const runtime = JSON.parse(await readFile(paths.runtime, 'utf8'))
  expect(
    Object.values(runtime.accounts).some(
      (entry) => Number(Reflect.get(entry as object, 'lastUsed')) > 0,
    ),
  ).toBe(true)
})

for (const contended of [false, true]) {
  test(`Pi advisory shutdown ${contended ? 'drops contended bookkeeping without disturbing its holder' : 'persists uncontended lastUsed'}`, async () => {
    const { storagePath } = await vaultFixture()
    const paths = nativeVaultPaths(await resolveNativePoolPaths(storagePath))
    const logs = captureUsageLogs()
    const disk = () =>
      readFile(paths.runtime, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
    const before = await disk()
    const started = Date.now()
    let holder: Awaited<ReturnType<typeof acquireRefreshFileLock>>
    useFetch(async () => {
      if (contended) {
        holder = await acquireRefreshFileLock({
          path: paths.runtime,
          name: 'native-runtime',
          ttlMs: 10_000,
        })
        expect(holder).not.toBeNull()
        deferCleanup(async () => {
          await holder?.release()
        })
      }
      return eventStream(healthy('served before bookkeeping'))
    })
    expect((await run('pi-shutdown-grace')).result.stopReason).toBe('stop')
    const closingAt = performance.now()
    await closePiNativeRuntime(storagePath)
    expect(performance.now() - closingAt).toBeLessThan(1_750)
    const drops = logs.filter(
      (record) =>
        record.message === 'Account usage publications dropped at shutdown',
    )
    if (contended) {
      await holder!.assertOwned()
      expect(await disk()).toBe(before)
      expect(drops).toMatchObject([{ level: 'debug', payload: { count: 1 } }])
      expect(Object.keys(drops[0]!.payload!)).toEqual(['count'])
    } else {
      const runtime = JSON.parse(await readFile(paths.runtime, 'utf8'))
      expect(
        Object.values(runtime.accounts).some(
          (entry) =>
            Number(Reflect.get(entry as object, 'lastUsed')) >= started,
        ),
      ).toBe(true)
      expect(drops).toEqual([])
    }
  }, 15_000)
}

test('Pi API lastUsed storage failure is detached, drained and warns without changing reply content', async () => {
  const { quotaPauses } = await routingFixture(false)
  const native = getPiNativeRuntime()
  const service = await native.service()
  const logs = captureUsageLogs()
  const entered = gate()
  const release = gate()
  const publication = spyOn(service, 'publishApi').mockImplementation(
    async () => {
      entered.open()
      await release.wait
      throw Object.assign(new Error(`/private/roster/${PAID_KEY}`), {
        name: 'NativeRuntimeError',
        code: 'runtime-io',
      })
    },
  )
  deferCleanup(() => publication.mockRestore())
  const record = routingFetch(
    () => jsonError(429, 'rate_limit_error', MAIN_ACCESS),
    () => usageReading(100, 100),
  )
  const result = await runModel(model.id, 'pi-api-lastused-io')
  expect(record.models).toEqual([`Bearer ${MAIN_ACCESS}`, `Bearer ${PAID_KEY}`])
  expect(result.stopReason).toBe('stop')
  expect(result.content).toEqual([
    { type: 'text', text: 'another route answered' },
  ])
  await entered.wait
  let disposed = false
  const disposing = native.close().then(() => {
    disposed = true
  })
  lifetimes.trackDetached(disposing)
  await Promise.resolve()
  expect(disposed).toBe(false)
  release.open()
  await disposing
  expect(
    logs.filter(
      (record) => record.message === 'Account usage publication unavailable',
    ),
  ).toMatchObject([
    {
      level: 'warn',
      payload: { name: 'NativeRuntimeError', code: 'runtime-io' },
    },
  ])
  expectQuotaPollGaps(quotaPauses)
})

test('Pi runtime eviction drains the evicted instance before closing its native service', async () => {
  const { native, storagePath, service } = await vaultFixture()
  const entered = gate()
  const release = gate()
  let recorded = false
  let closedAfterRecord = false
  const originalClose = service.close.bind(service)
  const closing = spyOn(service, 'close').mockImplementation(() => {
    closedAfterRecord = recorded
    originalClose()
  })
  deferCleanup(() => closing.mockRestore())
  native.usagePublications.publish(async () => {
    entered.open()
    await release.wait
    recorded = true
  })
  await entered.wait
  for (let index = 0; index < 16; index++) {
    const otherPath = `${storagePath}.eviction-${index}`
    getPiNativeRuntime(otherPath)
    deferCleanup(() => closePiNativeRuntime(otherPath))
  }
  expect(closing).not.toHaveBeenCalled()
  release.open()
  await native.close()
  expect(closing).toHaveBeenCalledTimes(1)
  expect(closedAfterRecord).toBe(true)
})

const jsonText = (status: number, type: string, secret: string) =>
  JSON.stringify({
    ...errorEnvelope(type, secret),
    status,
  })

test('Pi retries a real first 401 with the advanced vault receipt after cancelling the rejected body', async () => {
  const { state } = await vaultFixture()
  const cancelled = gate()
  const sent: string[] = []
  loopbackProvider((wire) => {
    sent.push(wire.bearer)
    if (wire.bearer === vaultAccess(1)) {
      state.version = 2
      return keptOpen(
        jsonText(401, 'authentication_error', wire.bearer),
        cancelled,
        { status: 401 },
      )
    }
    return jsonError(400, 'invalid_request_error', wire.bearer)
  })
  await expectError(
    'pi-real-401',
    [vaultAccess(1), vaultAccess(2)],
    ['HTTP 400', 'invalid_request_error'],
  )
  expect(sent).toEqual([vaultAccess(1), vaultAccess(2)])
  expect(state.reports).toEqual([{ recordVersion: 1, providerStatus: 401 }])
  expect(await within(cancelled.wait)).toBe(true)
})

test('Pi reports a final rejected 401 against the retried receipt and keeps its scrubbed error', async () => {
  const { state } = await vaultFixture()
  const sent: string[] = []
  loopbackProvider((wire) => {
    sent.push(wire.bearer)
    if (wire.bearer === vaultAccess(1)) state.version = 2
    return jsonError(401, 'authentication_error', wire.bearer)
  })
  await expectError(
    'pi-real-final-401',
    [vaultAccess(1), vaultAccess(2)],
    ['HTTP 401', 'authentication_error'],
  )
  expect(sent).toEqual([vaultAccess(1), vaultAccess(2)])
  expect(state.reports).toEqual([
    { recordVersion: 1, providerStatus: 401 },
    { recordVersion: 2, providerStatus: 401 },
  ])
})

test('Pi successful reply after a real 401 retry keeps its bytes', async () => {
  const { state } = await vaultFixture()
  const text = `début 🧪 漢字 ${echoOf(vaultAccess(2))}`
  loopbackProvider((wire) => {
    if (wire.bearer === vaultAccess(1)) {
      state.version = 2
      return jsonError(401, 'authentication_error', wire.bearer)
    }
    return eventStream(healthy(text))
  })
  const { result, deltas } = await run('pi-real-401-success')
  expect(result.stopReason).toBe('stop')
  expect(result.content).toEqual([{ type: 'text', text }])
  expect(deltas.join('')).toBe(text)
})

// Headers trim surrounding whitespace, so an echo of a trimmed API key would
// not match its configured spelling. The store refuses such keys; a hand-edited
// padded key fails validation and is never sent. Verify this on the real wire.
const PADDED_KEY = ' opaque-secret-7c32 '

/**
 * Pad the paid key in every stored file. The store refuses to add a padded
 * key, so only a hand-edited file can carry one.
 */
async function padStoredKey(directory: string) {
  const entries = await filesystem.readdir(directory, {
    recursive: true,
    withFileTypes: true,
  })
  let padded = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    const text = await filesystem.readFile(path, 'utf8')
    if (!text.includes(PAID_KEY)) continue
    await writeFile(path, text.replaceAll(PAID_KEY, PADDED_KEY))
    padded++
  }
  return padded
}

test('Pi refuses to store a paid key with surrounding whitespace', async () => {
  await expect(paidFixture(PADDED_KEY)).rejects.toThrow(
    'api key must not carry surrounding whitespace',
  )
})

test('Pi never sends a hand-padded stored paid key', async () => {
  const { directory, quotaPauses } = await paidFixture()
  expect(await padStoredKey(directory)).toBeGreaterThan(0)
  const paidRequests: string[] = []
  const models: string[] = []
  loopbackProvider((wire) => {
    if (wire.path.startsWith('/api/oauth/usage')) return exhaustedPaidQuota()
    if (!wire.path.startsWith('/v1/messages'))
      return new Response('{}', { status: 503 })
    models.push(wire.host)
    if (wire.host !== 'paid.invalid')
      return jsonError(429, 'rate_limit_error', wire.bearer)
    paidRequests.push(wire.apiKey || wire.bearer)
    return jsonError(400, 'invalid_request_error', wire.apiKey || wire.bearer)
  })
  // The paid row no longer validates, so the primary's scrubbed 429 stands.
  await expectError(
    'pi-paid-padded',
    [MAIN_ACCESS],
    ['HTTP 429', 'rate_limit_error'],
  )
  expect(models).toEqual(['api.anthropic.com'])
  expect(paidRequests).toEqual([])
  expectQuotaPollGaps(quotaPauses)
})

/**
 * With extra usage off, proof that an included limit is used up keeps later
 * requests off that login, wherever the proof came from. The cases for the
 * plain local logins with the 5-hour and weekly limits stand further up.
 */
{
  const FABLE: Model<Api> = {
    ...model,
    id: 'claude-fable-5-1',
    name: 'Fable',
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  }
  const SONNET_MODEL: Model<Api> = {
    ...FABLE,
    id: 'claude-sonnet-5-5',
    name: 'Sonnet',
  }
  const OPUS: Model<Api> = { ...FABLE, id: 'claude-opus-5-5', name: 'Opus' }
  const MODES = ['main-first', 'fallback-first', 'sticky-balanced'] as const
  type LimitMode = (typeof MODES)[number]
  type LimitWindow = '5h' | '7d' | '7d_fable' | '7d_oi' | '7d_sonnet'
  const BACKUP = 'sk-ant-oat01-limit-backup'

  // The same two logins held by the credential vault.
  async function enrollVault(directory: string) {
    const tokenPath = join(directory, 'pi-enrollment.json')
    process.env.PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE = tokenPath
    await writeFile(
      tokenPath,
      JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
      { mode: 0o600 },
    )
  }
  function vaultClient(single?: boolean): NativeCustodyClient {
    const rows = [
      row('oauth:anthropic', fixtureAccountIdentity('main')),
      ...(single
        ? []
        : [row('oauth:anthropic:backup', fixtureAccountIdentity('backup'))]),
    ]
    return {
      listScoped: async () => ({
        rows,
        view: `view-limit-${rows.length}`,
        grants: undefined,
        grantTuples: undefined,
      }),
      getScoped: async ({ credentialId }) => ({
        credentialId,
        accountId: fixtureAccountIdentity(
          credentialId.endsWith('backup') ? 'backup' : 'main',
        ),
        material: credentialId.endsWith('backup') ? BACKUP : MAIN_ACCESS,
        recordVersion: 1,
        expiresAtMs: Date.now() + 3_600_000,
      }),
      reportAuthFailureScoped: async () => {},
      close: () => {},
    }
  }

  async function limitSetup(
    mode: LimitMode,
    options: {
      single?: boolean
      vault?: boolean
      window: LimitWindow
      value: string
      /** The second login has no reading. */
      unread?: boolean
      resetInMs?: number
      settings?: Record<string, unknown>
    },
  ) {
    recordQuotaPauses()
    const { directory, storagePath } = await ownDirectory('pi-included-limit-')
    const resetSeconds =
      Math.ceil(Date.now() / 1000) +
      (options.resetInMs ?? 3 * 24 * 3_600_000) / 1000
    const resetsAt = new Date(resetSeconds * 1000).toISOString()
    const quota = (
      left: Partial<Record<LimitWindow, number>> = {},
      fiveHourReset?: number,
    ): OAuthQuotaSnapshot => {
      const checkedAt = Date.now()
      const row = (name: LimitWindow) => ({
        checkedAt,
        remainingPercent: left[name] ?? 50,
        usedPercent: 100 - (left[name] ?? 50),
        resetsAt:
          name === '5h' && fiveHourReset
            ? new Date(fiveHourReset).toISOString()
            : resetsAt,
      })
      return {
        source: 'poll',
        checkedAt,
        five_hour: row('5h'),
        seven_day: row('7d'),
        scoped: [
          {
            ...row('7d_fable'),
            id: 'fable',
            title: 'Fable',
            modelName: 'Fable',
          },
          ...(left['7d_sonnet'] === undefined
            ? []
            : [
                {
                  ...row('7d_sonnet'),
                  id: 'claude-weekly-scoped-sonnet',
                  title: 'Sonnet only',
                  modelName: 'Sonnet',
                },
              ]),
        ],
      }
    }
    await saveNativePiFixture(
      {
        version: 1,
        quota: {
          mainQuota: quota(),
          // The settings file alone can't loosen a rule that this older store
          // still holds.
          ...(options.settings?.quota_fail_closed_on_unknown_quota ===
            'off' && { failClosedOnUnknownQuota: false }),
        },
        accounts: options.single
          ? []
          : [
              {
                id: 'backup',
                type: 'oauth',
                access: BACKUP,
                refresh: 'backup-refresh',
                expires: Date.now() + 3_600_000,
                ...(!options.unread && { quota: quota() }),
              },
            ],
      },
      storagePath,
      { mainAccess: MAIN_ACCESS },
    )
    const settings = join(directory, 'settings.jsonc')
    // use_extra_usage is left out, as in the report.
    await writeFile(
      settings,
      JSON.stringify({
        schema_version: 1,
        routing_mode: mode,
        quota_enabled: 'on',
        refresh_enabled: false,
        ...options.settings,
      }),
    )
    process.env.ANTHROPIC_AUTH_SETTINGS_FILE = settings
    if (options.vault) await enrollVault(directory)
    const native = getPiNativeRuntime(
      storagePath,
      options.vault ? { connect: async () => vaultClient(options.single) } : {},
    )
    if (options.vault) {
      const service = await native.service()
      await service.vault.refresh()
      for (const { id } of (await service.read()).accounts) {
        if (options.unread && id !== 'main') continue
        const receipt = await service.authorizeVault(id)
        expect(
          await service.vault.publish(receipt, {
            quota: { ...quota(), accountIdentity: receipt.accountIdentity },
          }),
        ).toBe(true)
      }
    }
    const served: string[] = []
    const polls: string[] = []
    let pollStatus: number | undefined
    let hangs: string | undefined
    let pollLeft: Partial<Record<LimitWindow, number>> = {}
    let otherLeft: Partial<Record<LimitWindow, number>> = {}
    let mainDelay = 0
    let fullLogin: string | undefined
    useFetch(async (url, init) => {
      const bearer = authorizationOf(init)
      const login = bearer.includes(BACKUP) ? 'fallback' : 'main'
      if (url.includes('/api/oauth/usage')) {
        polls.push(login)
        if (hangs === login)
          return new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason),
              { once: true },
            ),
          )
        if (pollStatus)
          return new Response('unavailable', { status: pollStatus })
        if (login === 'main' && mainDelay) await Bun.sleep(mainDelay)
        const left = login === 'main' ? pollLeft : otherLeft
        return Response.json({
          five_hour: {
            utilization: 100 - (left['5h'] ?? 50),
            resets_at: resetsAt,
          },
          seven_day: {
            utilization: 100 - (left['7d'] ?? 50),
            resets_at: resetsAt,
          },
        })
      }
      if (!url.includes('/v1/messages'))
        return new Response(null, { status: 503 })
      served.push(login)
      // Only the login that served first has used up its window.
      fullLogin ??= login
      const body = JSON.parse(String(init?.body))
      const response = body.stream
        ? eventStream(healthy('ok'))
        : Response.json({
            type: 'message',
            content: [{ type: 'text', text: '1' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          })
      response.headers.set('anthropic-ratelimit-unified-status', 'allowed')
      const ids = [
        '5h',
        '7d',
        ...(options.window.startsWith('7d_') ? [options.window] : []),
      ]
      for (const id of ids) {
        const prefix = `anthropic-ratelimit-unified-${id}`
        response.headers.set(`${prefix}-status`, 'allowed')
        response.headers.set(
          `${prefix}-utilization`,
          login === fullLogin && id === options.window ? options.value : '0.5',
        )
        response.headers.set(`${prefix}-reset`, String(resetSeconds))
      }
      return response
    })
    let turn = 0
    const attempt = async (sessionId: string, use = FABLE) => {
      deferCleanup(() => sessionCacheActivity.forget(sessionId))
      const before = served.length
      const waits: string[] = []
      const abort = new AbortController()
      const result = await streamCortexKitAnthropic(
        use,
        {
          ...context,
          messages: [{ role: 'user', content: 'hello', timestamp: ++turn }],
        },
        { sessionId, signal: abort.signal },
        undefined,
        {
          setWorkingMessage: (message) => {
            if (message) waits.push(message)
          },
          // Pi waits for a reset inside the turn. Record it, then press Esc.
          setTimeout: ((_run: () => void, ms: number) => {
            waits.push(`waits ${ms} ms`)
            queueMicrotask(() => abort.abort())
            return 0
          }) as unknown as typeof setTimeout,
          clearTimeout: (() => {}) as unknown as typeof clearTimeout,
        },
        'agent-loop',
      ).result()
      await native.usagePublications.drain()
      const logins = served.slice(before)
      return {
        logins,
        show: logins.length
          ? logins.join('>')
          : `refused: ${[...waits, result.errorMessage].join(' | ')}`,
      }
    }
    const idOf = (login?: string) => (login === 'main' ? 'main' : 'backup')
    const stored = async (login?: string) =>
      (await native.view()).accounts.find(
        ({ id }) => (id === 'main') === (login === 'main'),
      )?.quota
    const publishPoll = async (
      login: string | undefined,
      left: Partial<Record<LimitWindow, number>>,
      fiveHourReset?: number,
    ) => {
      const runtime = await native.service()
      if (options.vault) {
        const account = (await runtime.read()).accounts.find(
          ({ id }) => (id === 'main') === (login === 'main'),
        )
        if (!account) throw new Error('no fixture login')
        const receipt = await runtime.authorizeVault(account.id)
        expect(
          await runtime.vault.publish(receipt, {
            quota: {
              ...quota(left, fiveHourReset),
              accountIdentity: receipt.accountIdentity,
            },
          }),
        ).toBe(true)
        return
      }
      const admitted = await runtime.authorizeLocal(idOf(login))
      if (admitted.status !== 'usable') throw new Error('no fixture login')
      expect(
        await runtime.publishLocal(admitted.subject, {
          quota: {
            ...quota(left, fiveHourReset),
            accountIdentity: admitted.binding.identity,
          },
        }),
      ).toBe(true)
    }
    return {
      native,
      storagePath,
      attempt,
      stored,
      publishPoll,
      polls,
      served,
      resetSeconds,
      setPollLeft: (left: typeof pollLeft) => {
        pollLeft = left
      },
      failPolls: (status: number | undefined) => {
        pollStatus = status
      },
      fillOther: (delay: number) => {
        otherLeft = { '7d': 0 }
        mainDelay = delay
      },
      useUpMain: () => publishPoll('main', { '7d': 0 }),
      hangPolls: (login: string) => {
        hangs = login
      },
    }
  }

  const SESSION = 'session-included-limit'

  for (const vault of [false, true])
    for (const mode of MODES)
      for (const window of ['5h', '7d', '7d_fable', '7d_oi'] as const) {
        if (!vault && !window.startsWith('7d_')) continue
        test(`Pi a reply at the limit moves the next request (${vault ? 'vault' : 'local'}, ${mode}, ${window})`, async () => {
          const f = await limitSetup(mode, { window, value: '1.0', vault })
          const first = await f.attempt(SESSION)
          expect(first.logins).toHaveLength(1)
          const second = await f.attempt(SESSION)
          expect(second.logins).toHaveLength(1)
          expect(second.logins).not.toEqual(first.logins)
          // A model limit stops only its model.
          const opus = await f.attempt('session-other-model', OPUS)
          if (!window.startsWith('7d_'))
            expect(opus.logins).toEqual(second.logins)
          else if (mode !== 'sticky-balanced')
            expect(opus.logins).toEqual(first.logins)
          expect(f.polls).toEqual([])
        })
      }

  test('Pi 0.996 on an unnamed model limit does not move the session', async () => {
    const f = await limitSetup('main-first', {
      window: '7d_oi',
      value: '0.996',
    })
    await f.attempt(SESSION)
    expect((await f.attempt(SESSION)).logins).toEqual(['main'])
  })

  test('Pi with extra usage on, a reply at the limit changes nothing', async () => {
    const f = await limitSetup('main-first', {
      window: '7d',
      value: '1.0',
      settings: { use_extra_usage: true },
    })
    await f.attempt(SESSION)
    expect((await f.attempt(SESSION)).logins).toEqual(['main'])
  })

  for (const vault of [false, true])
    for (const mode of MODES)
      test(`Pi one login: the refusal names the limit, its reset and the reply (${vault ? 'vault' : 'local'}, ${mode})`, async () => {
        const f = await limitSetup(mode, {
          window: '7d',
          value: '1.0',
          single: true,
          vault,
        })
        await f.attempt(SESSION)
        const response = await __executePiWithFallbackForTest({
          model: FABLE,
          context,
          storagePath: f.storagePath,
          streamOptions: { sessionId: SESSION },
        })
        const { error } = (await response.json()) as {
          error: { message: string }
        }
        // The ordered modes stop at once, because no 15-minute wait can reach
        // this reset. Sticky-balanced still checks again after one.
        const waits = mode === 'sticky-balanced'
        expect(response.status).toBe(waits ? 429 : 412)
        expect(error.message).toMatch(
          waits
            ? /^No Claude account has room for this request( \(weekly limit or your quota floor\))?\. The earliest reset is \d\d:\d\d UTC \(in 7[23] h\)\. Retrying every 15 minutes\. Claude’s last reply showed the included limit used up\./
            : /^No Claude account has room for this request( \(weekly limit or your quota floor\))?\. This turn has stopped\. The earliest reset is \d\d:\d\d UTC \(in 7[23] h\)\. Send the message again after \d\d:\d\d UTC\. Claude’s last reply showed the included limit used up\./,
        )
        expect(error.message).toContain('weekly')
        expect(f.served).toEqual(['main'])
        // A newer check with room ends it at once.
        await Bun.sleep(5)
        await f.publishPoll('main', { '7d': 80 })
        expect((await f.attempt(SESSION)).logins).toEqual(['main'])
      })

  for (const mode of MODES)
    for (const minutes of [14, 60])
      test(`Pi waits in the turn only for a reset that the wait can reach (${mode}, ${minutes} minutes)`, async () => {
        const f = await limitSetup(mode, {
          window: '5h',
          value: '1.0',
          single: true,
          resetInMs: minutes * 60_000,
        })
        await f.attempt(SESSION)
        const { logins, show } = await f.attempt(SESSION)
        expect(logins).toEqual([])
        if (minutes === 14 || mode === 'sticky-balanced')
          expect(show).toMatch(/waits \d+ ms/)
        else {
          expect(show).not.toContain('waits')
          expect(show).toContain('This turn has stopped. The earliest reset is')
        }
      })

  for (const mode of MODES)
    test(`Pi wait_for_reset waits until the used-up limit resets (${mode})`, async () => {
      const f = await limitSetup(mode, {
        window: '7d',
        value: '1.0',
        single: true,
        settings: { wait_for_reset: true },
      })
      await f.attempt(SESSION)
      const second = await f.attempt(SESSION)
      expect(second.logins).toEqual([])
      const waited = Number(/waits (\d+) ms/.exec(second.show)?.[1])
      expect(waited).toBeGreaterThan(71 * 3_600_000)
    })

  const realNow = Date.now.bind(Date)
  // Installed before the runtime is built: it keeps a reference to Date.now.
  let offsetMs = 0
  const movableClock = () => {
    offsetMs = 0
    const clock = spyOn(Date, 'now').mockImplementation(
      () => realNow() + offsetMs,
    )
    deferCleanup(() => clock.mockRestore())
  }

  for (const checks of ['on', 'off'] as const)
    for (const mode of MODES)
      test(`Pi a saved reset counts at the first message after the interval (${mode}, periodic checks ${checks})`, async () => {
        movableClock()
        const f = await limitSetup(mode, {
          window: '7d',
          value: '1.0',
          single: true,
          settings: { quota_enabled: checks },
        })
        await f.attempt(SESSION)
        f.setPollLeft({ '7d': 100 })
        const log: string[] = []
        for (const minute of [1, 4, 6]) {
          offsetMs = minute * 60_000
          const { logins } = await f.attempt(SESSION)
          log.push(`${minute}: ${logins[0] ?? 'refused'}`)
        }
        expect(log).toEqual(['1: refused', '4: refused', '6: main'])
      })

  for (const proof of ['reply', 'check'] as const)
    for (const vault of [false, true])
      test(`Pi a Sonnet limit shown used up by a ${proof} moves the chat for good (${vault ? 'vault' : 'local'})`, async () => {
        const f = await limitSetup('sticky-balanced', {
          window: proof === 'reply' ? '7d_sonnet' : '5h',
          value: proof === 'reply' ? '1.0' : '0.5',
          vault,
        })
        const first = await f.attempt(SESSION, SONNET_MODEL)
        if (proof === 'check') {
          await Bun.sleep(5)
          await f.publishPoll(first.logins[0], { '7d_sonnet': 0 })
        }
        const other = first.logins[0] === 'main' ? 'fallback' : 'main'
        for (let i = 0; i < 2; i++)
          expect((await f.attempt(SESSION, SONNET_MODEL)).show).toBe(other)
      })

  for (const vault of [false, true])
    test(`Pi sticky-balanced takes the free login while usage checks fail (${vault ? 'vault' : 'local'})`, async () => {
      movableClock()
      const f = await limitSetup('sticky-balanced', {
        window: '7d',
        value: '1.0',
        vault,
      })
      await f.attempt(SESSION)
      f.failPolls(403)
      for (const minute of [6, 7]) {
        offsetMs = minute * 60_000
        expect((await f.attempt(SESSION)).show).toBe('fallback')
      }
    })

  for (const vault of [false, true])
    for (const [name, settings, serves] of [
      ['an old zero that has reset', {}, true],
      ['a floor', { quota_minimum_remaining_seven_day: 5 }, true],
      ['the killswitch', { killswitch_enabled: true }, false],
    ] as const)
      test(`Pi sticky-balanced and failing checks: ${name} (${vault ? 'vault' : 'local'})`, async () => {
        movableClock()
        const f = await limitSetup('sticky-balanced', {
          window: '7d',
          value: '1.0',
          vault,
          settings,
        })
        expect((await f.attempt(SESSION)).show).toBe('main')
        if (name === 'an old zero that has reset') {
          offsetMs = 60_000
          await f.publishPoll('fallback', { '5h': 0 }, Date.now() + 30 * 60_000)
        }
        f.failPolls(403)
        offsetMs = 45 * 60_000
        const { show } = await f.attempt(SESSION)
        if (serves) expect(show).toBe('fallback')
        else expect(show).toStartWith('refused: ')
      })

  for (const mode of ['main-first', 'sticky-balanced'] as const)
    for (const delay of [0, 60])
      test(`Pi waits for main's check when the other login turns out full (${mode}, ${delay} ms)`, async () => {
        movableClock()
        const f = await limitSetup(mode, { window: '7d', value: '1.0' })
        expect((await f.attempt(SESSION)).show).toBe('main')
        f.setPollLeft({ '7d': 95 })
        f.fillOther(delay)
        offsetMs = 6 * 60_000
        expect((await f.attempt(SESSION)).show).toBe('main')
        expect(f.polls.filter((login) => login === 'main')).toHaveLength(1)
      })

  for (const [minutes, wait, expected] of [
    [60, true, 60 * 60_000],
    [10, false, 10 * 60_000],
    [60, false, undefined],
  ] as const)
    test(`Pi an unread login does not end the wait for main's reset (${minutes} minutes, wait_for_reset ${wait})`, async () => {
      const f = await limitSetup('main-first', {
        window: '7d',
        value: '1.0',
        unread: true,
        resetInMs: minutes * 60_000,
        settings: { killswitch_enabled: true, wait_for_reset: wait },
      })
      f.failPolls(403)
      expect((await f.attempt(SESSION)).show).toBe('main')
      const { show } = await f.attempt(SESSION)
      const waited = Number(/waits (\d+) ms/.exec(show)?.[1] ?? 0)
      if (expected) {
        // The reset plus at most 21 s, so that sessions don't return at once.
        expect(waited).toBeGreaterThan(expected - 10_000)
        expect(waited).toBeLessThan(expected + 25_000)
      } else {
        expect(waited).toBe(0)
        expect(show).toContain('This turn has stopped. Reset time is unknown.')
      }
      // The text doesn't call main's reset the earliest one.
      expect(show).not.toContain('reset at')
      expect(show).not.toContain('earliest reset')
    })

  for (const mode of ['main-first', 'sticky-balanced'] as const)
    for (const setting of ['default', 'off'])
      test(`Pi a login without a reading takes over when unknown quota may serve (${mode}, ${setting})`, async () => {
        const f = await limitSetup(mode, {
          window: '7d',
          value: '1.0',
          unread: true,
          settings: { quota_fail_closed_on_unknown_quota: setting },
        })
        f.failPolls(403)
        // Until every login has a reading, sticky-balanced places no chat.
        if (mode === 'sticky-balanced') await f.useUpMain()
        else expect((await f.attempt(SESSION)).show).toBe('main')
        const { show } = await f.attempt(SESSION)
        if (mode === 'sticky-balanced' && setting === 'default')
          expect(show).toContain('waiting for current OAuth quota snapshots')
        else expect(show).toBe('fallback')
      })

  for (const vault of [false, true])
    test(`Pi a refusal names no reset when the other login only lacks a reading (${vault ? 'vault' : 'local'})`, async () => {
      const f = await limitSetup('main-first', {
        window: '7d',
        value: '1.0',
        unread: true,
        vault,
        settings: { killswitch_enabled: true },
      })
      f.failPolls(403)
      expect((await f.attempt(SESSION)).show).toBe('main')
      const { show } = await f.attempt(SESSION)
      expect(show).toStartWith('refused: ')
      expect(show).toContain(
        'The usage of another account could not be read, so it is not known when that one can serve.',
      )
      expect(show).toContain('Reset time is unknown.')
      expect(show).not.toContain('earliest reset')
    })

  for (const mode of MODES)
    test(`Pi a hanging check does not delay a request that another login can serve (${mode})`, async () => {
      movableClock()
      const f = await limitSetup(mode, { window: '7d', value: '1.0' })
      const [usedUp = ''] = (await f.attempt(SESSION)).logins
      const other = usedUp === 'main' ? 'fallback' : 'main'
      offsetMs = 6 * 60_000
      f.hangPolls(usedUp)
      const start = performance.now()
      expect((await f.attempt(SESSION)).show).toBe(other)
      expect(performance.now() - start).toBeLessThan(5_000)
      expect(f.polls.filter((login) => login === usedUp)).toHaveLength(1)
    })

  /** Main is below its floor and the other login has no reading. */
  const unreadSetup = async (mode: LimitMode, vault: boolean) => {
    const f = await limitSetup(mode, {
      window: '7d',
      value: '0.5',
      unread: true,
      vault,
      settings: { killswitch_enabled: true },
    })
    await f.publishPoll('main', { '5h': 2 })
    const service = await f.native.service()
    const id = (await service.read()).accounts.find(
      (account) => account.id !== 'main',
    )?.id
    if (!id) throw new Error('no fixture login')
    return { ...f, service, id }
  }

  for (const vault of [false, true])
    for (const mode of MODES) {
      test(`Pi checks a login itself when a background check failed (${vault ? 'vault' : 'local'}, ${mode})`, async () => {
        const f = await unreadSetup(mode, vault)
        f.failPolls(503)
        await expect(f.service.fetchQuota(f.id)).rejects.toThrow()
        f.failPolls(undefined)
        expect((await f.attempt(SESSION)).show).toBe('fallback')
        expect(f.polls).toEqual(['fallback', 'fallback'])
      })

      test(`Pi waits for the usage check of another process (${vault ? 'vault' : 'local'}, ${mode})`, async () => {
        const f = await unreadSetup(mode, vault)
        const shared = getAccountStoragePath()
        const opencode = await stat(dirname(shared)).catch(() => undefined)
        const lock = await acquireRefreshFileLock({
          name: `opencode-fallback-quota-refresh-${f.id.replace(/[^a-zA-Z0-9._-]+/g, '-')}`,
          path: opencode ? shared : await f.native.poolPath(),
          ttlMs: 30_000,
        })
        if (!lock) throw new Error('Fixture failed to hold the quota lock')
        const waits = Promise.withResolvers<void>()
        const check = QuotaManager.prototype.checkForRefusedMessage
        const spy = spyOn(
          QuotaManager.prototype,
          'checkForRefusedMessage',
        ).mockImplementation(function (this: QuotaManager, ...args) {
          waits.resolve()
          return check.apply(this, args)
        })
        deferCleanup(() => spy.mockRestore())
        const attempt = f.attempt(SESSION)
        await Promise.race([waits.promise, attempt])
        await f.publishPoll('fallback', {})
        await lock.release()
        expect((await attempt).show).toBe('fallback')
        expect(f.polls).toEqual([])
      })
    }

  test('Pi waits for the next usage check, not for the reset of main', async () => {
    const f = await unreadSetup('main-first', false)
    f.failPolls(429)
    await expect(f.service.fetchQuota(f.id)).rejects.toThrow()
    const { show } = await f.attempt(SESSION)
    const waited = Number(/waits (\d+) ms/.exec(show)?.[1])
    expect(waited).toBeGreaterThan(40_000)
    expect(waited).toBeLessThanOrEqual(60_000)
    expect(show).not.toContain('reset at')
    expect(f.polls).toEqual(['fallback'])
  })

  test('Pi a failed check leaves the login blocked', async () => {
    movableClock()
    const f = await limitSetup('main-first', {
      window: '7d',
      value: '1.0',
      single: true,
      settings: { quota_enabled: 'off' },
    })
    await f.attempt(SESSION)
    f.failPolls(403)
    const fetchQuota = spyOn(await f.native.service(), 'fetchQuota')
    deferCleanup(() => fetchQuota.mockRestore())
    for (const [minute, checks] of [
      [6, 1],
      [9, 1],
      [12, 2],
    ] as const) {
      offsetMs = minute * 60_000
      expect((await f.attempt(SESSION)).logins).toEqual([])
      expect(f.polls).toHaveLength(checks)
    }
    // As a request's own check, it may be answered by the vault's quota monitor.
    expect(fetchQuota).toHaveBeenCalled()
    for (const args of fetchQuota.mock.calls) expect(args[4]).toBe('admission')
  })

  for (const mode of ['main-first', 'sticky-balanced'] as const)
    test(`Pi steady traffic does not postpone the usage check (${mode})`, async () => {
      movableClock()
      // The replies stay just below the limit, so only a check can prove it.
      const f = await limitSetup(mode, { window: '7d_oi', value: '0.5' })
      f.setPollLeft({ '7d': 0 })
      const log: (string | undefined)[] = []
      for (let minute = 0; minute <= 20; minute += 4) {
        offsetMs = minute * 60_000
        log.push((await f.attempt(SESSION, OPUS)).logins[0])
        // Let a check that the reply started be recorded.
        await Bun.sleep(100)
      }
      expect(log[0]).toBe('main')
      expect(log.slice(3)).toEqual(['fallback', 'fallback', 'fallback'])
    }, 20_000)

  test('Pi shared routing may still name the login after a reply at the limit', async () => {
    const f = await limitSetup('main-first', { window: '7d', value: '1.0' })
    const globals = globalThis as Record<symbol, unknown>
    const key = Symbol.for('cortexkit.routing')
    const prior = globals[key]
    deferCleanup(() => {
      if (prior === undefined) delete globals[key]
      else globals[key] = prior
    })
    await f.attempt(SESSION)
    let answers = true
    globals[key] = () => ({
      accountFor: async () =>
        answers
          ? {
              account_id: fixtureAccountIdentity('main'),
              credential_id: 'local',
            }
          : null,
      report: () => {},
    })
    expect((await f.attempt('session-routed')).logins).toEqual(['main'])
    answers = false
    expect((await f.attempt('session-unrouted')).logins).toEqual(['fallback'])
  })

  for (const kind of [
    'Prime',
    'keep-warm',
    'lane start',
    'lane start under shared routing',
    'SDK warm under shared routing',
  ] as const)
    test(`Pi ${kind} sends nothing on a used-up login`, async () => {
      const f = await limitSetup('main-first', {
        window: '7d',
        value: '1.0',
        single: true,
        settings: kind === 'Prime' ? { prime_enabled: true } : {},
      })
      expect((await f.attempt(SESSION)).logins).toEqual(['main'])
      if (kind.endsWith('shared routing')) {
        const globals = globalThis as Record<symbol, unknown>
        const key = Symbol.for('cortexkit.routing')
        const prior = globals[key]
        deferCleanup(() => {
          if (prior === undefined) delete globals[key]
          else globals[key] = prior
        })
        globals[key] = () => ({
          accountFor: async () => ({
            account_id: fixtureAccountIdentity('main'),
            credential_id: 'local',
          }),
          report: () => {},
        })
      }
      if (kind === 'Prime') {
        const manager = f.native.prime?.manager
        const evidence = await manager?.options.getAccountEvidence('main')
        if (!manager || !evidence) throw new Error('Missing Prime evidence')
        await manager.options.sendPrime('main', evidence).catch(() => {})
      } else if (kind === 'keep-warm') {
        const warm = await __prewarmPiCacheKeepForTest({
          sessionId: SESSION,
          url: 'https://api.anthropic.com/v1/messages?beta=true',
          headers: new Headers({ 'content-type': 'application/json' }),
          bodyText: JSON.stringify({
            model: model.id,
            max_tokens: 128,
            system: [
              {
                type: 'text',
                text: 'stable prefix',
                cache_control: { type: 'ephemeral' },
              },
            ],
            messages: [{ role: 'user', content: 'warm' }],
          }),
          oauthAccountId: 'main',
          oauthAccountIdentity: fixtureAccountIdentity('main'),
          accountStoragePath: f.storagePath,
        })
        // The refusal that ends keep-warm until a real request starts it again.
        expect(warm).toMatchObject({ ok: false, refusal: 'account-policy' })
      } else {
        const session = 'session-background'
        deferCleanup(() => sessionCacheActivity.forget(session))
        const lane = kind.startsWith('lane start')
          ? queuePiLaneStart(session)
          : undefined
        deferCleanup(() => forgetPiLaneStarts(session))
        const result = await streamCortexKitAnthropic(
          FABLE,
          {
            messages: [{ role: 'user', content: lane ?? 'warm', timestamp: 1 }],
          },
          { sessionId: session, ...(!lane && { maxTokens: 1 }) },
          undefined,
          undefined,
          'agent-loop',
        ).result()
        expect(result.stopReason).toBe('error')
      }
      expect(f.served).toEqual(['main'])
    })
}
