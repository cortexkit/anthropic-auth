import {
  afterEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test'
import * as crypto from 'node:crypto'
import { createHash } from 'node:crypto'
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import * as core from '@cortexkit/anthropic-auth-core'
import {
  __setLogTestSink,
  captureNativeLocalPoolBinding,
  createNativeAccountRuntime,
  createNativeMenuExecutor,
  createNativePoolStore,
  fetchOAuthQuotaSnapshot,
  getLogLevel,
  getMaxSameAccountWait,
  getStickyRoutingStatePath,
  getWaitForReset,
  isDumpEnabled,
  type LogTestRecord,
  MAX_HOST_RETRY_MS,
  type NativeAccountRuntime,
  type NativeCustodyClient,
  type NativePoolPaths,
  NativeVaultQuotaPolicyError,
  nativeAccountPolicy,
  openSettingsService,
  type ProviderAccountUuid,
  quotaSnapshotPassesPolicy,
  RELAY_PROXY_REFUSAL,
  type RoutingWaitClock,
  readNativeAccountsForRequest,
  readNativeEnrollmentMode,
  resetDumpState,
  resetVaultHostAuthorityForTests,
  resolveNativePoolPaths,
  runNativeMigration,
  sessionCacheActivity,
  setLogLevel,
  stickyRetryAfterWithJitter,
  TEST_RELAY_ACCOUNT_HOME_KEY,
  TOKEN_URL,
} from '@cortexkit/anthropic-auth-core'
import { ClaustrumCredentialError } from '@cortexkit/claustrum-client'
import {
  ClaustrumUnreachableError,
  vaultRouteId,
} from '@cortexkit/common-auth/claustrum'
import { acquireRefreshFileLock } from '@cortexkit/common-auth/fs'
import {
  type AccountHeadersResult,
  AccountLimitError,
  AccountUnavailableError,
  type LimitSignal,
  type OpenCode2HookContext,
  placeholderSecret,
  registerOpenCode2AuthMethods,
} from '@cortexkit/common-auth/opencode2'
import { fingerprintOf } from '@cortexkit/common-auth/store'
import type { IntegrationOAuthMethodRegistration } from '@opencode/plugin/promise/integration'
import type { SessionHooks } from '@opencode/plugin/promise/session'
import {
  fromNativeQuotaMap,
  nativeQuotaCodec,
} from '../../../core/src/native-quota-codec'
import { readNativeRuntime } from '../../../core/src/native-runtime'
import { nativeVaultPaths } from '../../../core/src/native-vault-paths'
import { nativePoolStoreLocks } from '../../../core/src/pool-store'
import {
  localAuthFixtureQuota,
  localAuthRefusalScenarios,
  seedLocalAuthRefusal,
} from '../../../core/src/tests/local-auth-refusal-fixture.ts'
import {
  holdRefreshJoin,
  observeRefreshJoin,
  refreshedJoinAccess,
  refreshJoinMessage,
} from '../../../core/src/tests/native-refresh-join-fixture.ts'
import {
  holdQuotaPublicationForRefresh,
  quotaRefreshAccess,
} from '../../../core/src/tests/native-refresh-quota-fixture.ts'
import { holdNativeRelayLock } from '../../../core/src/tests/native-relay-lock-fixture.ts'
import { requestLockProbe } from '../../../core/src/tests/native-request-lock-fixture.ts'
import { settingsTestPaths } from '../../../core/src/tests/settings-record-paths-fixture.ts'
import { createTestLifetimeSuite } from '../../../core/src/tests/test-lifetime.ts'
import { vaultOutageClock } from '../../../core/src/tests/vault-outage-clock.ts'
import { tokenFingerprint } from '../../../core/src/token-fingerprint'
import { BILLING_LINEAGE_REQUEST_HEADER } from '../billing-lineage'
import {
  LANE_START_EMPTY_REPLY_TEXT,
  LANE_START_REQUEST_HEADER,
  LANE_START_TEXT,
} from '../lane-start'
import { ROUTING_HOLD_LIMIT_MS } from '../routing-relay'
import {
  CLAUDE_POOL_LOGIN_METHOD_ID,
  CLAUDE_VAULT_ACTIVATION_METHOD_ID,
} from '../v2/activation'
import {
  createNativeAnthropicAdapter,
  type NativeAnthropicAttemptContext,
  type NativeAnthropicAttemptData,
  NativeAnthropicNoAccountError,
  NativeAnthropicTransportRefusal,
} from '../v2/adapter'
import { createNativeCacheKeep } from '../v2/cachekeep'
import { installNativeAnthropic } from '../v2/install'
import { createNativeMenuCapabilities } from '../v2/menu'
import { preparedAnthropicCredential } from '../v2/ownership'
import {
  claudeLoginMethods,
  LOCAL_LOGIN_REFUSED_IN_VAULT,
  nativeEnrollmentCallbacks,
  VAULT_ACTIVATION_REFUSED_LOCALLY,
} from '../v2/setup'
import {
  createNativeAnthropicSource,
  isRetryRefusal,
  type NativeSourceProvenance,
} from '../v2/source'
import { createNativeWirePolicy } from '../v2/wire'

const identity = '11111111-2222-4333-8444-555555555555'
const changedIdentity = '99999999-2222-4333-8444-555555555555'
const fallbackIdentity = '12345678-1234-4234-8234-123456789abc'
const scope = {
  phase: 'request' as const,
  providerID: 'anthropic',
  modelID: 'claude-sonnet-5',
  sessionID: 'ses_native_oc2',
  agent: 'build',
  kind: 'primary' as const,
}
const sameAccountInput = (limit: LimitSignal, input = scope) => ({
  ...input,
  accountId: 'main',
  limit,
  attempt: 1,
  error: { type: 'provider_error', message: 'provider refused the attempt' },
})
const continuationInput = (input = scope) => ({
  ...input,
  accountId: 'main',
  continuation: 'interrupted-read' as const,
  attempt: 1,
  error: { type: 'provider.transport', message: 'connection lost mid-body' },
})
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )
const cleanups: Array<() => Promise<void> | void> = []

test('OpenCode 2 admission does not poll a header-fed account with an old poll clock', async () => {
  const { paths, runtime, store } = await local()
  await store.updateSettings((settings) => ({
    ...settings,
    quota: { enabled: true, checkIntervalMinutes: 5 },
  }))
  const credential = await runtime.authorizeLocal('main')
  if (credential.status !== 'usable')
    throw new Error('Missing local credential')
  const now = Date.now()
  const old = now - 60 * 60_000
  const window = (checkedAt: number, usedPercent: number) => ({
    checkedAt,
    usedPercent,
    remainingPercent: 100 - usedPercent,
  })
  await runtime.publishLocal(credential.subject, {
    quota: {
      accountIdentity: identity,
      source: 'poll',
      checkedAt: old,
      five_hour: window(old, 10),
      seven_day: window(old, 20),
      scoped: [
        {
          ...window(old, 100),
          id: 'fable',
          modelName: 'Fable',
          title: 'Fable only',
        },
      ],
    },
  })
  await runtime.publishLocal(credential.subject, {
    quota: {
      accountIdentity: identity,
      source: 'headers',
      checkedAt: now,
      five_hour: window(now, 12),
      seven_day: window(now, 22),
    },
  })
  expect((await runtime.read()).accounts[0]?.quota).toMatchObject({
    checkedAt: old,
    five_hour: window(now, 12),
    seven_day: window(now, 22),
  })
  const requests: string[] = []
  const native = createNativeAnthropicSource({
    runtime,
    paths,
    requestOptions: () => ({}),
    fetch: Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        requests.push(String(input))
        return Response.json({})
      },
      { preconnect: fetch.preconnect },
    ),
  })
  cleanups.push(() => native.close())
  expect(await native.chooseAccount(scope)).toBe('main')
  expect(requests).toEqual([])
})

test('Ultra fresh weekly-only poll passes policy and selects the local OpenCode 2 account', async () => {
  const fixture = await local()
  const credential = await fixture.runtime.authorizeLocal('main')
  if (credential.status !== 'usable')
    throw new Error('Missing local credential')
  const quota = await fetchOAuthQuotaSnapshot({
    accessToken: 'synthetic-ultra-access',
    fetchImpl: Object.assign(
      async () =>
        Response.json({ five_hour: null, seven_day: { utilization: 0 } }),
      { preconnect: fetch.preconnect },
    ),
  })
  await fixture.runtime.publishLocal(credential.subject, {
    quota: { ...quota, accountIdentity: identity },
  })
  await fixture.store.updateSettings((settings) => ({
    ...settings,
    quota: {
      enabled: true,
      // A zero floor permits 0%; use a positive weekly floor to prove quota refusal.
      minimumRemaining: { seven_day: 1 },
      failClosedOnUnknownQuota: true,
    },
  }))
  const snapshot = await fixture.runtime.read()
  const selected = await Promise.resolve(
    source(fixture.runtime, fixture.paths).chooseAccount(scope),
  ).catch((error: Error) => error.message)
  expect({
    passes: quotaSnapshotPassesPolicy(quota, snapshot.policyStorage),
    selected,
  }).toEqual({ passes: true, selected: 'main' })
  await fixture.runtime.publishLocal(credential.subject, {
    quota: {
      ...quota,
      accountIdentity: identity,
      seven_day: { ...quota.seven_day!, usedPercent: 100, remainingPercent: 0 },
    },
  })
  const exhausted = await fixture.runtime.read()
  expect(nativeAccountPolicy(exhausted.accounts[0]!, exhausted)).toMatchObject({
    status: 'blocked',
    reason: 'quota-ineligible',
    quotaPolicyLimits: ['quota-floor'],
  })
  expect(
    await source(fixture.runtime, fixture.paths).chooseAccount(scope),
  ).toBeUndefined()
  await fixture.runtime.addApi({
    routeId: 'paid-ultra',
    apiKey: 'synthetic-ultra-api-key',
    baseURL: 'https://api-route.invalid',
    authHeader: 'x-api-key',
  })
  let weekly = 100
  const native = sourceWithQuotaReply(fixture, () => ({
    five_hour: null,
    seven_day: { utilization: weekly, resets_at: futureQuotaReset() },
  }))
  expect(await native.chooseAccount(scope, 'paid-owner')).toBe('paid-ultra')
  // A later poll: the join orders readings by clock, and at an equal clock
  // keeps the more used window, so this reading needs its own clock.
  const laterAt = Date.now() + 1
  await fixture.runtime.publishLocal(credential.subject, {
    quota: {
      ...quota,
      accountIdentity: identity,
      checkedAt: laterAt,
      seven_day: { ...quota.seven_day!, checkedAt: laterAt },
      scoped: [
        {
          id: 'fable',
          title: 'Fable only',
          modelId: 'claude-fable-5-1',
          modelName: 'Fable',
          usedPercent: 100,
          remainingPercent: 0,
          checkedAt: laterAt,
        },
      ],
    },
  })
  weekly = 0
  expect(
    await native.chooseAccount({
      ...scope,
      modelID: 'claude-fable-5-1',
    }),
  ).toBeUndefined()
})

test('Ultra unknown local quota still refuses OpenCode 2 under fail-closed', async () => {
  const fixture = await local()
  await fixture.store.updateSettings((settings) => ({
    ...settings,
    quota: { enabled: true, failClosedOnUnknownQuota: true },
  }))
  const poll = spyOn(fixture.runtime, 'fetchQuota').mockRejectedValue(
    new Error('No reading'),
  )
  try {
    expect(
      await source(fixture.runtime, fixture.paths).chooseAccount(scope),
    ).toBeUndefined()
  } finally {
    poll.mockRestore()
  }
})

test.each(['main-first', 'sticky-balanced'] as const)(
  'OpenCode 2 admits a no-limits poll with default quota policy in %s',
  async (mode) => {
    const fixture = await local()
    await fixture.store.updateSettings((settings) => ({
      ...settings,
      quota: {},
      routing: { mode },
    }))
    const reply = mock(() => ({
      five_hour: null,
      seven_day: null,
      limits: [],
      extra_usage: null,
    }))
    const native = sourceWithQuotaReply(fixture, reply)
    expect(await native.chooseAccount(scope)).toBe('main')
    expect(reply).toHaveBeenCalledTimes(1)
  },
)

test('OpenCode 2 reuses a vault no-limits poll across requests when Insula has no weekly window', async () => {
  const getUsage = mock(async () => ({
    result: [
      {
        provider: 'claude',
        account: identity,
        fetchedAt: new Date().toISOString(),
        source: 'vault',
        usage: {},
      },
    ],
    completeProviders: ['claude'],
  }))
  const fixture = await vault([7], identity, undefined, undefined, {
    install(client) {
      client.insula = {
        connectionFile: `no-limits-${crypto.randomUUID()}.json`,
        getUsage,
      }
    },
    setTimeout,
    clearTimeout,
  })
  await fixture.store.updateSettings((settings) => ({ ...settings, quota: {} }))
  const watch = fixture.runtime.vault.watch({ intervalMs: 300_000 })
  try {
    await watch.ready
    expect(getUsage).toHaveBeenCalledTimes(1)
    const reply = mock(() => ({}))
    const native = sourceWithQuotaReply(fixture, reply)
    const first = await native.chooseAccount(scope)
    expect(reply).toHaveBeenCalledTimes(1)
    const next = await native.chooseAccount({ ...scope, sessionID: 'other' })
    expect(reply).toHaveBeenCalledTimes(1)
    expect(first).toBe('main')
    expect(next).toBe('main')
  } finally {
    watch.close()
  }
})

test('Ultra paid API authorization still requires a fresh weekly reading', async () => {
  const fixture = await local()
  await fixture.runtime.addApi({
    routeId: 'paid-ultra',
    apiKey: 'synthetic-ultra-api-key',
    baseURL: 'https://api-route.invalid',
    authHeader: 'x-api-key',
  })
  const credential = await fixture.runtime.authorizeLocal('main')
  if (credential.status !== 'usable')
    throw new Error('Missing local credential')
  const now = Date.now()
  const quota = {
    source: 'poll' as const,
    accountIdentity: identity,
    checkedAt: now - 301_000,
    seven_day: {
      usedPercent: 100,
      remainingPercent: 0,
      checkedAt: now - 301_000,
    },
  }
  await fixture.runtime.publishLocal(credential.subject, { quota })
  const native = sourceWithQuotaReply(fixture, () => ({
    five_hour: null,
    seven_day: { utilization: 100, resets_at: futureQuotaReset() },
  }))
  expect(await native.authorizeAccount(paidScope, 'paid-ultra')).toBeUndefined()
  await fixture.runtime.publishLocal(credential.subject, {
    quota: {
      ...quota,
      checkedAt: now,
      seven_day: { ...quota.seven_day, checkedAt: now },
    },
  })
  expect(await native.authorizeAccount(paidScope, 'paid-ultra')).toBeUndefined()
  expect(await native.chooseAccount(paidRetry, paidScope.hostRequestId)).toBe(
    'paid-ultra',
  )
  expect((await native.authorizeAccount(paidScope, 'paid-ultra'))?.route).toBe(
    'api',
  )
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  sessionCacheActivity.forget(scope.sessionID)
})

function waitRecorder(
  accountFor: (request: Record<string, unknown>) => unknown = () => null,
) {
  const globals = globalThis as Record<symbol, unknown>
  const key = Symbol.for('cortexkit.routing')
  const prior = globals[key]
  const reports: Record<string, unknown>[] = []
  globals[key] = () => ({
    accountFor: async (request: Record<string, unknown>) => accountFor(request),
    report: (report: Record<string, unknown>) => {
      if (report.kind === 'wait') reports.push(report)
    },
  })
  cleanups.push(() => {
    if (prior === undefined) delete globals[key]
    else globals[key] = prior
  })
  return reports
}

test.each([1_999, 2_000])(
  'OC2 routing wait reports respect the floor at %s milliseconds',
  async (delay) => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    const reports = waitRecorder(() => ({
      account_id: identity,
      credential_id: 'oauth:anthropic',
      hold: { retry_after_ms: delay },
    }))
    const now = Date.now()
    expect(
      await atTime(now, async () =>
        native.chooseAccount({
          ...scope,
          phase: 'retry',
          rerouteFrom: {
            accountId: 'main',
            limit: { status: 429, reason: 'provider-429' },
          },
        }),
      ),
    ).toEqual({ hold: { delayMs: delay } })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(reports).toEqual(
      delay < 2_000
        ? []
        : [
            {
              kind: 'wait',
              phase: 'start',
              wait_id: expect.any(String),
              reason: 'routing_hold',
              next_ms: now + delay,
              message: 'Waiting for shared routing to release the request.',
            },
          ],
    )
  },
)

describe('OC2 shared routing relay', () => {
  const capacityRefusalText =
    'Every Claude account is at its concurrent-request limit. Send the message again in a few minutes.'
  function capacityClock(selectionPauses?: number[]) {
    let now = Date.now()
    const timers = new Set<{ at: number; wake: () => void }>()
    const advance = (ms: number) => {
      now += ms
      for (const timer of timers) if (timer.at <= now) timer.wake()
    }
    const sleep = async (ms: number, signal?: AbortSignal) => {
      signal?.throwIfAborted()
      // Only a scripted retry pause advances selection time. The deadline
      // runs alongside the offer read and is canceled when the read finishes.
      if (!selectionPauses || ms === selectionPauses[0]) {
        selectionPauses?.shift()
        advance(ms)
        return
      }
      await new Promise<void>((resolve, reject) => {
        const timer = { at: now + ms, wake: () => finish(resolve) }
        const abort = () => finish(() => reject(signal?.reason))
        const finish = (settle: () => void) => {
          timers.delete(timer)
          signal?.removeEventListener('abort', abort)
          settle()
        }
        timers.add(timer)
        signal?.addEventListener('abort', abort, { once: true })
      })
    }
    return {
      now: () => now,
      sleep: spyOn({ sleep }, 'sleep'),
      advance,
    }
  }

  type RoutingLogin = { account_id: string; credential_id: string }
  const defaultLogin = {
    account_id: identity,
    credential_id: 'oauth:anthropic',
  }
  const workLogin = {
    account_id: fallbackIdentity,
    credential_id: 'oauth:anthropic:work',
  }
  const spareLogin = {
    account_id: changedIdentity,
    credential_id: 'oauth:anthropic:spare',
  }

  async function provedRetry({
    mode = 'sticky-balanced',
    maxSameAccountWait,
    spare = false,
    single = false,
    unavailableSpare = false,
    modelID = scope.modelID,
    quotaFor,
    fallbackOn,
    rounds,
    fetch: hostFetch,
    pauses,
    useExtraUsage,
    paidCredits = false,
  }: {
    useExtraUsage?: boolean
    paidCredits?: boolean
    // Routing pauses that pass at once instead of waiting for advance().
    pauses?: number[]
    mode?: 'sticky-balanced' | 'main-first'
    maxSameAccountWait?: 'max'
    spare?: boolean
    single?: boolean
    unavailableSpare?: boolean
    modelID?: string
    quotaFor?: (id: string, now: number) => core.OAuthQuotaSnapshot | undefined
    fallbackOn?: number[]
    rounds?: core.RefusalFallbackRoundEngine
    // The transport for sends the adapter makes itself, such as a resend.
    fetch?: typeof fetch
  } = {}) {
    const now = Math.floor(Date.now() / 1000) * 1000
    setSystemTime(new Date(now))
    cleanups.push(() => {
      setSystemTime()
    })
    const fixture = await vaultWithFallback(false, {
      mode,
      spare: spare || unavailableSpare,
    })
    if (maxSameAccountWait || useExtraUsage)
      await fixture.runtime.updateSettings((settings) => ({
        ...settings,
        routing: { mode, maxSameAccountWait, useExtraUsage },
      }))
    if (fallbackOn)
      await fixture.runtime.updateSettings((settings) => ({
        ...settings,
        fallbackOn,
      }))
    if (single || unavailableSpare) {
      fixture.setState(
        (single ? workLogin : spareLogin).credential_id,
        'needs_reauth',
      )
      await fixture.runtime.vault.refresh()
    }
    let quotaRead = false
    const runtime: NativeAccountRuntime = {
      ...fixture.runtime,
      async read(model) {
        const snapshot = await fixture.runtime.read(model)
        return quotaRead && quotaFor
          ? {
              ...snapshot,
              accounts: snapshot.accounts.map((account) => ({
                ...account,
                quota: quotaFor(account.id, now) ?? account.quota,
              })),
            }
          : snapshot
      },
    }
    const clock = capacityClock(pauses)
    const order: string[] = []
    const createRelay = core.createRoutingRelay
    const relay = createRelay(
      async (subject) =>
        (await runtime.read()).accounts.find(
          (row) =>
            row.accountIdentity === subject.accountIdentity &&
            row.credentialId === subject.credentialId,
        )?.quota,
      clock,
    )
    const report = relay.report
    relay.report = (...args) => {
      order.push(`relay.report:${args[3]}`)
      report(...args)
    }
    const create = spyOn(core, 'createRoutingRelay').mockReturnValue(relay)
    cleanups.push(() => {
      create.mockRestore()
    })
    const debug = spyOn(core.logger, 'debug')
    cleanups.push(() => {
      debug.mockRestore()
    })
    const native = source(runtime, fixture.paths, cleanups, clock)
    const classify = spyOn(native, 'limitFromResponse')
    const choose = spyOn(native, 'chooseAccount')
    const accountFor = spyOn(relay, 'accountFor')
    const host = await retryHost(native, { rounds, fetch: hostFetch })
    const authorize = spyOn(native, 'authorizeAccount')
    const input = { ...scope, modelID }
    const asks: Record<string, unknown>[] = []
    const reports: unknown[] = []
    const billing = captureBillingReports()
    let scripted: (() => unknown) | undefined = paidCredits
      ? () => ({ ...defaultLogin, paid_credits: true })
      : undefined
    let queued: (() => unknown)[] = []
    const runs = new Map<string, RoutingLogin>()
    const sameLogin = (a: RoutingLogin, b?: RoutingLogin) =>
      a.account_id === b?.account_id && a.credential_id === b.credential_id
    bridge(
      async (request, _options, sessionId) => {
        order.push(`ask:${request.mode ?? 'ordinary'}`)
        asks.push(request)
        const candidates = offeredAccounts(request) ?? []
        const run = runs.get(sessionId)
        const exhausted = request.exhausted as
          | { account: string; credential_id: string }
          | undefined
        const answer = scripted
          ? await scripted()
          : request.mode === 'continue'
            ? (candidates.find(
                (candidate) =>
                  !sameLogin(
                    candidate,
                    exhausted && {
                      account_id: exhausted.account,
                      credential_id: exhausted.credential_id,
                    },
                  ),
              ) ?? candidates[0])
            : (candidates.find((candidate) => sameLogin(candidate, run)) ??
              candidates[0])
        scripted = queued.shift()
        if (answer && typeof answer === 'object' && 'account_id' in answer)
          runs.set(sessionId, answer as RoutingLogin)
        return answer
      },
      (value) => {
        reports.push(value)
        billing.record(value as Record<string, unknown>)
        const wire = value as { outcome?: string; kind?: string }
        order.push(`wire.report:${wire.outcome ?? wire.kind}`)
      },
    )

    const first = await host.send(input)
    expect(first.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic',
    )
    const warm = (ttl = 300_000) =>
      sessionCacheActivity.record(input.sessionID, 'main', ttl, now)
    return {
      now,
      clock,
      relay,
      accountFor,
      order,
      native,
      host,
      debug,
      authorize,
      choose,
      classify,
      fixture,
      input,
      asks,
      reports,
      billing,
      first,
      warm,
      readQuota() {
        quotaRead = true
      },
      script(answer: unknown) {
        scripted = () => answer
      },
      /** Answers for the next questions, in order. A function runs when asked. */
      scriptAll(answers: unknown[]) {
        queued = answers.map((answer) =>
          typeof answer === 'function'
            ? (answer as () => unknown)
            : () => answer,
        )
        scripted = queued.shift()
      },
      scriptRemovedLogin(login: RoutingLogin) {
        scripted = async () => {
          fixture.removeCredential(login.credential_id)
          await fixture.runtime.vault.refresh()
          return login
        }
      },
      scriptSpareAfterItSignsIn() {
        scripted = async () => {
          fixture.setState(spareLogin.credential_id, 'active')
          await fixture.runtime.vault.refresh()
          return spareLogin
        }
      },
      noAnswer() {
        scripted = () => {
          clock.advance(2_000)
          return undefined
        }
      },
      advance(ms: number) {
        clock.advance(ms)
        setSystemTime(new Date(Date.now() + ms))
      },
      overrides: () =>
        debug.mock.calls.filter(
          ([area, message]) =>
            area === 'routing-relay' &&
            message === 'Using local account choice',
        ),
      retry: (attempt?: number) =>
        host.retry(false, input, undefined, undefined, attempt),
      send: () => host.send(input),
      account: () =>
        host.installation.installation.accountFor(input.sessionID, 'primary'),
    }
  }

  const fiveHourRefusal = (reset?: number) => ({
    'anthropic-ratelimit-unified-5h-status': 'rejected',
    ...(reset !== undefined && {
      'anthropic-ratelimit-unified-5h-reset': String(reset / 1000),
    }),
  })

  const offeredAccounts = (request?: Record<string, unknown>) =>
    (request?.candidates as { accounts: RoutingLogin[] } | undefined)?.accounts

  function expectOffers(
    request: Record<string, unknown> | undefined,
    candidates: RoutingLogin[],
  ) {
    const offered = offeredAccounts(request)
    expect(offered).toHaveLength(candidates.length)
    expect(offered).toEqual(expect.arrayContaining(candidates))
  }

  function expectContinue(
    f: Awaited<ReturnType<typeof provedRetry>>,
    exhausted: Record<string, unknown>,
    candidates = [defaultLogin, workLogin],
  ) {
    expect(f.asks).toHaveLength(2)
    expect(f.asks[0]?.mode).not.toBe('continue')
    expect(f.asks[0]?.step).toBe('main')
    const offered = offeredAccounts(f.asks[1])
    expect(offered).toHaveLength(candidates.length)
    expect(offered).toEqual(expect.arrayContaining(candidates))
    expect(f.asks[1]?.request_id).not.toBe(f.asks[0]?.request_id)
    expect(f.asks[1]).toMatchObject({
      mode: 'continue',
      step: 'main',
      request_id: expect.any(String),
      warm_credential: defaultLogin.credential_id,
      exhausted: {
        account: defaultLogin.account_id,
        credential_id: defaultLogin.credential_id,
        observed_at_ms: f.now,
        started_at_ms: f.now,
        ...exhausted,
      },
      after: f.asks[0]?.request_id,
      waits_for_capacity: true,
    })
    expect(f.clock.sleep).not.toHaveBeenCalled()
  }

  function expectOrdinaryRetry(request: Record<string, unknown> | undefined) {
    const offered = offeredAccounts(request)
    expect(offered).toHaveLength(2)
    expect(offered).toEqual(expect.arrayContaining([defaultLogin, workLogin]))
    expect(request?.mode).not.toBe('continue')
    expect(request?.step).toBe('main')
    expect(request?.warm_credential).toBe(defaultLogin.credential_id)
    expect(request?.exhausted).toBeUndefined()
  }

  async function thirdUnconfirmed(f: Awaited<ReturnType<typeof provedRetry>>) {
    let request = f.first
    for (const attempt of [1, 2]) {
      await f.host.response(request, 429, f.input, { 'retry-after-ms': '2000' })
      expect(await f.retry(attempt)).toEqual({ retry: true, delay: 2_000 })
      f.advance(2_000)
      request = await f.send()
      expect(request.headers.get('authorization')).toBe(
        f.first.headers.get('authorization'),
      )
    }
    return request
  }

  test('issue #1032: a fresh Thalamus ask excludes the third unconfirmed refuser without proof', async () => {
    const f = await provedRetry()
    let request = f.first
    for (const turn of [1, 2, 3]) {
      expect(request.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-oauth:anthropic',
      )
      await f.host.response(request, 429, f.input)
      f.native.forgetTurn?.(f.input.sessionID)
      expect(f.asks).toHaveLength(turn)
      request = await f.send()
    }
    expect(request.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
    expectOffers(f.asks.at(-1), [workLogin])
    expect(f.asks.some((ask) => ask.mode === 'continue')).toBe(false)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.reports).not.toContainEqual(
      expect.objectContaining({ outcome: 'exhausted' }),
    )
  })

  test('audit #1032: OpenCode 2 offers and holds the only eligible Thalamus login', async () => {
    const f = await provedRetry({ single: true })
    let request = f.first
    for (const _ of [1, 2, 3]) {
      const refusal = await f.host.response(request, 429, f.input, {
        'retry-after': '432000',
      })
      expect(refusal.headers.get('retry-after')).toBe('900')
      expect(await f.retry()).toEqual({ retry: true, delay: 60_000 })
      expectOffers(f.asks.at(-1), [defaultLogin])
      f.native.forgetTurn?.(f.input.sessionID)
      request = await f.send()
    }
  })

  test('recheck #1032: a primary-kind summary has no main routing step or HTTP refusal charge', async () => {
    const f = await provedRetry()
    const primaryLogin = f.first.headers.get('authorization')
    await f.host.response(f.first, 429, f.input)
    const summary = { ...f.input, agent: 'summary' }
    const request = await f.host.send(summary)
    const summaryStep = f.asks.at(-1)?.step
    expect(request.headers.get('authorization')).toBe(primaryLogin)
    await f.host.response(request, 429, summary)
    await f.host.response(await f.send(), 429, f.input)
    expect({
      summaryStep,
      nextLogin: (await f.send()).headers.get('authorization'),
    }).toEqual({
      summaryStep: undefined,
      nextLogin: primaryLogin,
    })
  })

  test('recheck #1032: OpenCode 2 keeps the turn retain when the offered alternate disappears', async () => {
    const f = await provedRetry()
    let request = f.first
    for (const _ of [1, 2]) {
      await f.host.response(request, 429, f.input)
      expect(await f.retry()).toEqual({ retry: true, delay: 60_000 })
      f.native.forgetTurn?.(f.input.sessionID)
      request = await f.send()
    }
    await f.host.response(request, 429, f.input)
    f.scriptRemovedLogin(workLogin)
    expect(await f.retry()).toEqual({ retry: true, delay: 60_000 })
    expectOffers(f.asks.at(-1), [workLogin])
    expect((await f.send()).headers.get('authorization')).toBe(
      f.first.headers.get('authorization'),
    )
  })

  const removalRows = [
    [
      'row B #3 sticky-balanced unconfirmed 429',
      429,
      undefined,
      'sticky-balanced',
    ],
    [
      'row C sticky-balanced terminal vault 401',
      401,
      undefined,
      'sticky-balanced',
    ],
    [
      'row D sticky-balanced 403 with default fallback',
      403,
      undefined,
      'sticky-balanced',
    ],
    [
      'row D sticky-balanced 403 with fallbackOn [529]',
      403,
      [529],
      'sticky-balanced',
    ],
    [
      'row E sticky-balanced 529 with fallbackOn [529]',
      529,
      [529],
      'sticky-balanced',
    ],
    ['row B #3 main-first unconfirmed 429', 429, undefined, 'main-first'],
  ] as const

  for (const [label, status, fallbackOn, mode] of removalRows) {
    for (const single of [false, true]) {
      test(`${label} ${single ? 'uses the local refusal when no offer remains' : 'leaves the failed login out and sends the answer'}`, async () => {
        const f = await provedRetry({
          mode,
          single,
          spare: !single,
          fallbackOn: fallbackOn && [...fallbackOn],
        })
        const third = status === 429
        const request = third ? await thirdUnconfirmed(f) : f.first
        f.warm()
        const before = f.asks.length
        await f.host.response(request, status, f.input)
        expect(f.asks).toHaveLength(before)
        expect(await f.classify.mock.results.at(-1)?.value).toEqual({
          reason: `provider-${status}`,
          status,
        })
        if (single) {
          expect(await f.retry(third ? 3 : 1)).toEqual({ retry: false })
          expect(f.asks).toHaveLength(before)
          expect(f.overrides()).toHaveLength(1)
          expect(f.relay.shouldReport(f.input.sessionID)).toBe(false)
          expect(f.authorize).toHaveBeenCalledTimes(third ? 3 : 1)
          return
        }

        f.script(spareLogin)
        expect(await f.retry(third ? 3 : 1)).toEqual({ retry: true, delay: 0 })
        expect(f.asks).toHaveLength(before + 1)
        const ask = f.asks.at(-1)
        expectOffers(ask, [workLogin, spareLogin])
        expect(ask?.mode).not.toBe('continue')
        expect(ask?.warm_credential).toBeUndefined()
        expect(ask?.exhausted).toBeUndefined()
        expect(f.accountFor.mock.calls.at(-1)?.[3]?.capacityWait).toEqual({
          maxInRequestMs: 240_000,
          stopWithinBudget: true,
        })
        const next = await f.send()
        expect(next.headers.get('authorization')).toBe(
          'Bearer sk-ant-oat01-oauth:anthropic:spare',
        )
        await f.host.response(next, 200, f.input)
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(f.overrides()).toEqual([])
        expect(f.relay.shouldReport(f.input.sessionID)).toBe(true)
        expect(f.reports).toContainEqual(
          expect.objectContaining({ outcome: 'served', ...spareLogin }),
        )
      })
    }
  }

  test('row D sticky-balanced surfaces a removal capacity refusal beyond the wait bound without a second ask', async () => {
    const f = await provedRetry()
    await f.host.response(f.first, 403, f.input)
    f.script(capacityFull(f.now + 300_000))
    await expect(f.retry()).rejects.toMatchObject({
      code: 'concurrency_full',
      message: capacityRefusalText,
    })
    expect(f.asks).toHaveLength(2)
    expect(offeredAccounts(f.asks[1])).toEqual([workLogin])
    expect(f.clock.sleep).not.toHaveBeenCalled()
    expect(f.authorize).toHaveBeenCalledTimes(1)
    expect(f.overrides()).toEqual([])
  })

  test('an ordinary retry routing refusal vetoes the host retry without promising another try', async () => {
    const f = await provedRetry()
    f.warm()
    await f.host.response(f.first, 429, f.input, { 'retry-after-ms': '2000' })
    f.script(capacityFull(f.now + 300_000))
    await expect(f.host.retry(true, f.input)).rejects.toMatchObject({
      code: 'concurrency_full',
      message: capacityRefusalText,
    })
    expect(f.asks).toHaveLength(2)
    expectOrdinaryRetry(f.asks[1])
    expect(f.clock.sleep).not.toHaveBeenCalled()
    expect(f.authorize).toHaveBeenCalledTimes(1)
    expect(f.overrides()).toEqual([])
  })

  test('removing both logins stops the retry instead of falling back to the first', async () => {
    const f = await provedRetry({ fallbackOn: [503] })
    const firstAuthorization = (await f.authorize.mock.results[0]
      ?.value) as Awaited<ReturnType<typeof f.native.authorizeAccount>>
    if (firstAuthorization?.route !== 'oauth')
      throw new Error('Expected initial OAuth authorization')
    await f.host.response(f.first, 503, f.input)
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    expectOffers(f.asks[1], [workLogin])
    const work = await f.send()
    expect(work.headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${workLogin.credential_id}`,
    )

    await f.host.response(work, 503, f.input)
    expect(await f.retry(2)).toEqual({ retry: false })
    expect(f.asks).toHaveLength(2)
    expect(f.authorize).toHaveBeenCalledTimes(2)
    // A send that names no request, such as a keep-warm, is never refused a
    // login because some request's retries removed it.
    expect((await f.native.authorizeAccount(f.input, 'main'))?.route).toBe(
      'oauth',
    )
    await expect(
      f.native.admitRequest?.(context(firstAuthorization.provenance)),
    ).rejects.toThrow('policy changed before dispatch')

    f.script(defaultLogin)
    expect((await f.send()).headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
    )
    expectOffers(f.asks[2], [defaultLogin, workLogin])
  })

  test('row D sticky-balanced keeps removals for the retry chain in only that session', async () => {
    const f = await provedRetry({ spare: true })
    f.warm()
    await f.host.response(f.first, 403, f.input)
    f.script(workLogin)
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    const work = await f.send()
    expect(work.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )

    await f.host.response(work, 429, f.input, { 'retry-after-ms': '2000' })
    expect(await f.retry(2)).toEqual({ retry: true, delay: 2_000 })
    expect(f.asks).toHaveLength(3)
    expectOffers(f.asks[2], [workLogin, spareLogin])
    expect(f.asks[2]?.warm_credential).toBe(workLogin.credential_id)
    f.advance(2_000)
    expect((await f.send()).headers.get('authorization')).toBe(
      work.headers.get('authorization'),
    )

    const other = { ...f.input, sessionID: 'ses_other_removal' }
    expect(await f.native.chooseAccount({ ...other, phase: 'retry' })).toBe(
      'main',
    )
    expectOffers(f.asks[3], [defaultLogin, workLogin, spareLogin])
    expect(await f.native.chooseAccount(f.input)).toBe(f.account())
    expectOffers(f.asks[4], [defaultLogin, workLogin, spareLogin])
    expect(f.overrides()).toEqual([])
  })

  test.each([false, true])(
    'row C main-first terminal local 401 uses the removal path (only login: %s)',
    async (single) => {
      const fixture = await local()
      const { runtime, paths, store } = fixture
      const otherAccess = 'sk-ant-oat01-local-other'
      if (!single) {
        await store.add({
          id: 'alternate',
          identity: fallbackIdentity,
          credential: {
            type: 'oauth',
            access: otherAccess,
            refresh: 'local-other-refresh',
            expires: Date.now() + 3_600_000,
          },
        })
        await seedLocalAuthRefusal(paths, 'proven', 'alternate')
      }
      const authorize = runtime.authorizeLocal.bind(runtime)
      const unchanged = await authorize('main')
      const reauthorize = spyOn(runtime, 'authorizeLocal').mockImplementation(
        async (accountId, request) =>
          request?.rejectedAccessToken
            ? unchanged
            : authorize(accountId, request),
      )
      cleanups.push(() => reauthorize.mockRestore())
      const clock = capacityClock()
      const relay = core.createRoutingRelay(async () => undefined, clock)
      const createRelay = spyOn(core, 'createRoutingRelay').mockReturnValue(
        relay,
      )
      cleanups.push(() => createRelay.mockRestore())
      const native = source(runtime, paths, cleanups, clock)
      const accountFor = spyOn(relay, 'accountFor')
      const classify = spyOn(native, 'limitFromResponse')
      const host = await retryHost(native)
      const asks: Record<string, unknown>[] = []
      const debug = spyOn(core.logger, 'debug')
      cleanups.push(() => debug.mockRestore())
      bridge((request) => {
        asks.push(request)
        return offeredAccounts(request)?.[0]
      })

      const first = await host.send()
      expect(first.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-native-only',
      )
      await host.response(first, 401)
      expect(await classify.mock.results.at(-1)?.value).toEqual({
        reason: 'provider-401',
        status: 401,
      })
      const decision = await host.retry(false)
      if (single) {
        expect(decision).toEqual({ retry: false })
        expect(asks).toHaveLength(1)
        expect(
          debug.mock.calls.filter(
            ([area, message]) =>
              area === 'routing-relay' &&
              message === 'Using local account choice',
          ),
        ).toHaveLength(1)
        return
      }
      expect(decision).toEqual({ retry: true, delay: 0 })
      expect(asks).toHaveLength(2)
      expect(offeredAccounts(asks[1])).toEqual([
        { account_id: fallbackIdentity, credential_id: 'local' },
      ])
      expect(asks[1]?.mode).not.toBe('continue')
      expect(asks[1]?.warm_credential).toBeUndefined()
      expect(asks[1]?.exhausted).toBeUndefined()
      expect(accountFor.mock.calls.at(-1)?.[3]?.capacityWait).toEqual({
        maxInRequestMs: 240_000,
        stopWithinBudget: true,
      })
      expect(clock.sleep).not.toHaveBeenCalled()
      expect((await host.send()).headers.get('authorization')).toBe(
        `Bearer ${otherAccess}`,
      )
    },
  )

  test.each([200, 401])(
    'row C sticky-balanced retries fresh vault authorization without an ask (new receipt returns %s)',
    async (status) => {
      const f = await provedRetry()
      const retrySame = spyOn(f.native, 'retrySameAccount')
      const get = f.fixture.client.getScoped.bind(f.fixture.client)
      f.fixture.client.getScoped = async (input) => ({
        ...(await get(input)),
        ...(input.credentialId === defaultLogin.credential_id && {
          material: 'sk-ant-oat01-main-newer',
          recordVersion: 8,
        }),
      })
      await f.host.response(f.first, 401, f.input)
      const fresh = (await f.classify.mock.results.at(-1)?.value) as
        | LimitSignal
        | undefined
      expect(fresh?.reason).toMatch(/^vault-newer:/)
      expect(fresh?.status).toBe(401)
      expect(await f.retry()).toEqual({ retry: true, delay: 0 })
      expect(await retrySame.mock.results.at(-1)?.value).toEqual({
        accountId: 'main',
      })
      expect(f.choose).toHaveBeenCalledTimes(1)
      const next = await f.send()
      expect(next.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-main-newer',
      )
      expect(f.asks).toHaveLength(1)
      await f.host.response(next, status, f.input)
      if (status === 401) {
        expect(await f.classify.mock.results.at(-1)?.value).toEqual({
          reason: 'provider-401',
          status: 401,
        })
        expect(await f.retry(2)).toEqual({ retry: true, delay: 0 })
        expect(f.asks).toHaveLength(2)
        expect(offeredAccounts(f.asks[1])).toEqual([workLogin])
        expect((await f.send()).headers.get('authorization')).toBe(
          'Bearer sk-ant-oat01-oauth:anthropic:work',
        )
      } else {
        expect(f.asks).toHaveLength(1)
        expect(f.account()).toBe('main')
      }
      expect(f.overrides()).toEqual([])
    },
  )

  test('row C sticky-balanced aborting vault refresh returns no removal limit', async () => {
    const f = await provedRetry()
    const auth = await f.native.authorizeAccount(f.input, 'main')
    if (!auth) throw new Error('Missing vault authorization')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const refresh = spyOn(
      f.fixture.runtime.vault,
      'prepareRetry',
    ).mockImplementation(async () => {
      entered.resolve()
      await release.promise
      return { retry: false, reason: 'version-not-newer' }
    })
    cleanups.push(() => {
      release.resolve()
      refresh.mockRestore()
    })
    const abort = new AbortController()
    const pending = Promise.resolve(
      f.native.limitFromResponse?.({
        ...context(auth.provenance),
        signal: abort.signal,
        status: 401,
        headers: new Headers(),
        body: async () => '{}',
      }),
    )
    void pending.catch(() => {})
    await entered.promise
    abort.abort()
    release.resolve()
    expect(await pending).toBeUndefined()
    expect(f.asks).toHaveLength(1)
    expect(await f.native.chooseAccount({ ...f.input, phase: 'retry' })).toBe(
      'main',
    )
    expectOrdinaryRetry(f.asks[1])
    expect(f.overrides()).toEqual([])
  })

  test('row E sticky-balanced 529 without fallbackOn keeps the login under reuse', async () => {
    const f = await provedRetry()
    await f.host.response(f.first, 529, f.input)
    expect(await f.classify.mock.results.at(-1)?.value).toBeUndefined()
    expect(await f.host.retry(true, f.input)).toEqual({
      retry: true,
      delay: 1234,
    })
    expect(f.asks).toHaveLength(1)
    expect((await f.send()).headers.get('authorization')).toBe(
      f.first.headers.get('authorization'),
    )
    expect(f.asks).toHaveLength(2)
    expectOffers(f.asks[1], [defaultLogin, workLogin])
    expect(f.asks[1]?.mode).not.toBe('continue')
    expect(f.overrides()).toEqual([])
  })

  test('row F sticky-balanced stream cut continues the same login without an ask', async () => {
    const f = await provedRetry()
    await f.host.interrupted(f.first, f.input)
    expect(
      await f.host.retry(true, f.input, continuationInput().error),
    ).toEqual({
      retry: true,
      delay: 1234,
    })
    expect((await f.send()).headers.get('authorization')).toBe(
      f.first.headers.get('authorization'),
    )
    expect(f.asks).toHaveLength(1)
    expect(f.overrides()).toEqual([])
  })

  test('a vault list that proves sign-in is needed allows a new ask after HTTP 401', async () => {
    const f = await provedRetry()
    f.fixture.setState(defaultLogin.credential_id, 'needs_reauth')
    await f.fixture.runtime.vault.refresh()
    await f.host.response(f.first, 401, f.input)
    expect(await f.classify.mock.results.at(-1)?.value).toEqual({
      reason: 'provider-401',
      status: 401,
    })
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    expect(f.asks).toHaveLength(2)
    expect(offeredAccounts(f.asks[1])).toEqual([workLogin])
    expect(f.asks[1]?.mode).not.toBe('continue')
  })

  test('row D sticky-balanced without an accessor keeps the local chooser and retry trace', async () => {
    const f = await vaultWithFallback()
    const clock = capacityClock()
    const relay = core.createRoutingRelay(async () => undefined, clock)
    const continued = Object.hasOwn(relay, 'continueAfterLimit')
      ? spyOn(relay, 'continueAfterLimit')
      : undefined
    const create = spyOn(core, 'createRoutingRelay').mockReturnValue(relay)
    cleanups.push(() => create.mockRestore())
    const native = source(f.runtime, f.paths, cleanups, clock)
    const resolve = spyOn(core.StickySessionRouter.prototype, 'resolve')
    cleanups.push(() => resolve.mockRestore())
    const host = await retryHost(native)
    const first = await host.send()
    const failure = await host.response(first, 403)
    const decision = await host.retry(false)
    const next = await host.send()
    const { accounts } = await f.runtime.read()
    const workId = accounts.find(
      (row) => row.accountIdentity === fallbackIdentity,
    )?.id
    if (!workId) throw new Error('Missing work account')
    expect(
      resolve.mock.calls
        .filter(([input]) => input.preferWarmRetryAccount)
        .map(([input]) =>
          input.candidates.map((candidate) => candidate.accountId),
        ),
    ).toEqual([[workId]])
    expect([
      first.headers.get('authorization'),
      failure.status,
      decision,
      next.headers.get('authorization'),
    ]).toEqual([
      'Bearer sk-ant-oat01-oauth:anthropic',
      403,
      { retry: true, delay: 0 },
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    ])
    expect(continued?.mock.calls ?? []).toEqual([])
  })

  test('row B #1 and #2 sticky-balanced accepts the run login and reports the served retry', async () => {
    const f = await provedRetry()
    let request = f.first
    for (const [index, delayMs] of [2_314, 3_271].entries()) {
      await f.host.response(request, 429, f.input, {
        'retry-after-ms': String(delayMs),
      })
      expect(await f.retry(index + 1)).toEqual({ retry: true, delay: delayMs })
      expect(f.asks).toHaveLength(index + 2)
      expectOrdinaryRetry(f.asks[index + 1])
      expect(f.relay.shouldReport(f.input.sessionID)).toBe(true)
      f.advance(delayMs)
      request = await f.send()
      expect(request.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-oauth:anthropic',
      )
    }
    await f.host.response(request, 200, f.input)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.overrides()).toEqual([])
    expect(f.reports).toContainEqual(
      expect.objectContaining({ outcome: 'served', ...defaultLogin }),
    )
    expect(
      f.reports.filter(
        (report) => (report as { phase?: string }).phase === 'start',
      ),
    ).toEqual([
      expect.objectContaining({
        kind: 'wait',
        reason: 'rate_limited',
        attempt: 1,
        next_ms: f.now + 2_314,
      }),
      expect.objectContaining({
        kind: 'wait',
        reason: 'rate_limited',
        attempt: 2,
        next_ms: f.now + 2_314 + 3_271,
      }),
    ])
  })

  test.each(['another login', 'explicit hold', 'no answer'] as const)(
    'row B #1 sticky-balanced handles an ordinary retain ask with %s',
    async (variant) => {
      const f = await provedRetry()
      if (variant === 'another login') f.script(workLogin)
      else if (variant === 'explicit hold')
        f.script({ ...defaultLogin, hold: { retry_after_ms: 2_799 } })
      else f.noAnswer()
      await f.host.response(f.first, 429, f.input, { 'retry-after-ms': '4200' })
      const delay = {
        'another login': 0,
        'explicit hold': 2_799,
        'no answer': 4_200,
      }
      expect(await f.retry()).toEqual({ retry: true, delay: delay[variant] })
      expect(f.asks).toHaveLength(2)
      expectOrdinaryRetry(f.asks[1])
      expect(f.relay.shouldReport(f.input.sessionID)).toBe(true)
      expect(f.overrides()).toHaveLength(variant === 'no answer' ? 1 : 0)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(
        f.reports.filter(
          (report) => (report as { phase?: string }).phase === 'start',
        ),
      ).toEqual(
        variant === 'another login'
          ? []
          : [
              expect.objectContaining({
                kind: 'wait',
                reason:
                  variant === 'explicit hold' ? 'routing_hold' : 'rate_limited',
                next_ms: f.now + delay[variant],
              }),
            ],
      )
      f.advance(delay[variant])
      const request = await f.send()
      const login = variant === 'another login' ? workLogin : defaultLogin
      expect(request.headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${login.credential_id}`,
      )
    },
  )

  test('row B revalidation sticky-balanced rejects an offered login removed during the ask', async () => {
    const f = await provedRetry()
    f.scriptRemovedLogin(workLogin)
    await f.host.response(f.first, 429, f.input, { 'retry-after-ms': '4200' })
    expect(await f.retry()).toEqual({ retry: true, delay: 4_200 })
    expect(f.asks).toHaveLength(2)
    expectOrdinaryRetry(f.asks[1])
    expect(f.overrides()).toHaveLength(1)
    expect(f.relay.shouldReport(f.input.sessionID)).toBe(false)
    expect(
      f.relay.admitted(f.input.sessionID, {
        accountIdentity: workLogin.account_id,
        credentialId: workLogin.credential_id,
      }),
    ).toBe(false)
    f.advance(4_200)
    expect((await f.send()).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic',
    )
  })

  test('row A held login sticky-balanced skips continue at cap re-entry and asks after expiry', async () => {
    const f = await provedRetry({ maxSameAccountWait: 'max' })
    f.warm(3_600_000)
    f.script(defaultLogin)
    const reset = f.now + MAX_HOST_RETRY_MS + 10_000
    const holdMs = stickyRetryAfterWithJitter(f.input.sessionID, 910) * 1000
    const admitted = () =>
      f.relay.admitted(f.input.sessionID, {
        accountIdentity: defaultLogin.account_id,
        credentialId: defaultLogin.credential_id,
      })
    await f.host.response(f.first, 429, f.input, fiveHourRefusal(reset))
    expect(await f.retry()).toEqual({ retry: true, delay: MAX_HOST_RETRY_MS })
    expectContinue(f, { limit_window: 'five_hour', resets_at_ms: reset })
    expect(admitted()).toBe(true)

    f.advance(MAX_HOST_RETRY_MS)
    const retry = await f.send()
    expect(retry.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic',
    )
    await f.host.response(retry, 429, f.input, fiveHourRefusal(reset))
    expect(f.asks).toHaveLength(2)
    expect(await f.retry(2)).toEqual({
      retry: true,
      delay: holdMs - MAX_HOST_RETRY_MS,
    })
    expect(f.asks).toHaveLength(2)
    expect(f.overrides()).toEqual([])
    expect(admitted()).toBe(true)
    expect(f.relay.shouldReport(f.input.sessionID)).toBe(true)

    f.advance(holdMs - MAX_HOST_RETRY_MS + 1)
    const afterExpiry = await f.send()
    expect(afterExpiry.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic',
    )
    const nextReset = Date.now() + 5_000
    await f.host.response(afterExpiry, 429, f.input, fiveHourRefusal(nextReset))
    expect(await f.retry(3)).toEqual({ retry: true, delay: 0 })
    expect(f.asks).toHaveLength(3)
    expect(f.asks[2]?.mode).toBe('continue')
    expect(f.asks[2]?.exhausted).toMatchObject({
      account: defaultLogin.account_id,
      credential_id: defaultLogin.credential_id,
      resets_at_ms: nextReset,
    })
    expect(f.overrides()).toEqual([])
    expect(f.relay.shouldReport(f.input.sessionID)).toBe(true)
    expect((await f.send()).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
  })

  test('row A held login that needs sign-in is not retained at cap re-entry', async () => {
    const f = await provedRetry({ maxSameAccountWait: 'max' })
    f.warm(3_600_000)
    f.script(defaultLogin)
    const retryCap = 15 * 60_000
    const reset = f.now + retryCap + 10_000
    await f.host.response(f.first, 429, f.input, fiveHourRefusal(reset))
    expect(await f.retry()).toEqual({
      retry: true,
      delay: retryCap,
    })
    expectContinue(f, { limit_window: 'five_hour', resets_at_ms: reset })

    f.advance(retryCap)
    const retry = await f.send()
    expect(retry.headers.get('authorization')).toBe(
      f.first.headers.get('authorization'),
    )
    await f.host.response(retry, 429, f.input, fiveHourRefusal(reset))
    f.fixture.setState(defaultLogin.credential_id, 'needs_reauth')
    await f.fixture.runtime.vault.refresh()
    const { accounts } = await f.fixture.runtime.read()
    expect(accounts.find((account) => account.id === 'main')).toMatchObject({
      accountIdentity: defaultLogin.account_id,
      credentialId: defaultLogin.credential_id,
      state: 'needs_reauth',
    })

    expect(await f.retry(2)).toEqual({ retry: true, delay: 0 })
    expect(f.asks).toHaveLength(3)
    expect(f.asks[2]?.mode).not.toBe('continue')
    expectOffers(f.asks[2], [workLogin])
    expect((await f.send()).headers.get('authorization')).toContain(
      workLogin.credential_id,
    )
  })

  // A concurrent title request is the usual overlap inside one OpenCode
  // session: it has its own kind and agent, so common-auth and the installer
  // keep its retries apart from the primary request's.
  const titleInput = (input: typeof scope) =>
    ({ ...input, kind: 'title', agent: 'title' }) as unknown as typeof scope

  async function heldRoutingRetry(
    options: Parameters<typeof provedRetry>[0] = {},
  ) {
    const f = await provedRetry(options)
    const delay = 2_000
    await f.host.response(
      f.first,
      429,
      f.input,
      fiveHourRefusal(f.now + 3_600_000),
    )
    f.script({
      ...defaultLogin,
      hold: { retry_after_ms: delay },
      ...(options?.paidCredits && { paid_credits: true }),
    })
    expect(await f.retry()).toEqual({ retry: true, delay })
    return { ...f, delay }
  }

  async function expectHeldDispatch(send: Promise<Request>): Promise<Request> {
    const result = await send.catch((error: unknown) => {
      if (
        error instanceof NativeAnthropicNoAccountError ||
        (error instanceof Error &&
          error.message ===
            'request refused: native account policy changed before dispatch')
      )
        return error
      throw error
    })
    const refusal = result instanceof Error ? result : undefined
    expect(refusal?.message).toBeUndefined()
    if (result instanceof Error) throw result
    return result
  }

  test('a reserved routing retry keeps its claim when a stale round plan is prepared again before sending', async () => {
    const rounds = new core.RefusalFallbackRoundEngine()
    const f = await heldRoutingRetry({ modelID: 'claude-opus-5', rounds })
    const markSent = spyOn(rounds, 'markSent')
    // The round plan changes while the held send is being prepared, so the
    // adapter discards that preparation and prepares the same send again.
    markSent.mockImplementationOnce(() => false)
    const admit = spyOn(f.native, 'admitRequest')
    f.advance(f.delay + 1)
    const held = await f.host.send(f.input, undefined, { stream: true })
    expect(held.headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
    )
    expect(markSent).toHaveBeenCalledTimes(2)
    expect(markSent.mock.results.map(({ value }) => value)).toEqual([
      false,
      true,
    ])
    expect(admit).toHaveBeenCalledTimes(2)
    expect(
      new Set(admit.mock.calls.map(([input]) => input.attemptId)).size,
    ).toBe(1)
  })

  test('a reserved routing retry is admitted while a live fallback round serves another model', async () => {
    const rounds = new core.RefusalFallbackRoundEngine()
    const f = await heldRoutingRetry({ modelID: 'claude-opus-5', rounds })
    const plan = rounds.plan.bind(rounds)
    // Before planning the held send, start a client fallback round from the
    // same request, as a refusal earlier in the turn would have. The held
    // send then goes to the round's fallback model.
    spyOn(rounds, 'plan').mockImplementationOnce((input) => {
      const initial = plan(input).request
      if (!initial) throw new Error('Expected a planned round request')
      expect(rounds.markSent(initial)).toBe(true)
      const lifecycle = rounds.lifecycle(initial, {
        isFresh: () => true,
        targetAllowed: () => true,
      })
      lifecycle?.onRefusal?.({ category: 'cyber', releasedTool: false })
      lifecycle?.onRetryCompleted?.(
        { stopReason: 'end_turn' },
        { model: 'claude-opus-4-8', folded: false },
      )
      expect(rounds.hasRound(input.sessionId)).toBe(true)
      return plan(input)
    })
    const admit = spyOn(f.native, 'admitRequest')

    f.advance(f.delay + 1)
    const held = await expectHeldDispatch(
      f.host.send(f.input, undefined, { stream: true }),
    )
    expect(admit.mock.calls.map(([input]) => input.modelID)).toEqual([
      'claude-opus-4-8',
    ])
    expect(held.headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
    )
  })

  // Starts a client fallback round from the request before its held send is
  // planned, as a refusal earlier in the turn would have, so the held send
  // goes to the round's fallback model.
  const startRoundBeforeNextPlan = (
    rounds: core.RefusalFallbackRoundEngine,
  ) => {
    const plan = rounds.plan.bind(rounds)
    spyOn(rounds, 'plan').mockImplementationOnce((input) => {
      const initial = plan(input).request
      if (!initial) throw new Error('Expected a planned round request')
      expect(rounds.markSent(initial)).toBe(true)
      const lifecycle = rounds.lifecycle(initial, {
        isFresh: () => true,
        targetAllowed: () => true,
      })
      lifecycle?.onRefusal?.({ category: 'cyber', releasedTool: false })
      lifecycle?.onRetryCompleted?.(
        { stopReason: 'end_turn' },
        { model: 'claude-opus-4-8', folded: false },
      )
      return plan(input)
    })
  }

  test.each(['overloaded_error', 'rate_limit_error'] as const)(
    'recheck #1032: a requested-model resend with %s preserves the accepted HTTP rule',
    async (errorType) => {
      const rounds = new core.RefusalFallbackRoundEngine()
      const f = await provedRetry({
        modelID: 'claude-opus-5',
        rounds,
        fetch: Object.assign(
          async () =>
            new Response(
              `event: error\ndata: {"type":"error","error":{"type":"${errorType}","message":"test error"}}\n\n`,
              { headers: { 'content-type': 'text/event-stream' } },
            ),
          { preconnect: fetch.preconnect },
        ),
      })
      await f.host.response(f.first, 429, f.input)
      await f.host.response(await f.send(), 429, f.input)
      startRoundBeforeNextPlan(rounds)
      const target = await f.host.send(f.input, undefined, { stream: true })
      expect(await target.clone().json()).toMatchObject({
        model: 'claude-opus-4-8',
      })
      const recovery = f.host.response(
        target,
        400,
        f.input,
        { 'content-type': 'application/json' },
        '{"type":"error","error":{"type":"invalid_request_error","message":"target rejected"}}',
      )
      if (errorType === 'overloaded_error')
        await expect(recovery).rejects.toMatchObject({
          providerErrorType: errorType,
        })
      else expect((await recovery).status).toBe(200)
      await f.host.response(await f.send(), 429, f.input)
      expect((await f.send()).headers.get('authorization')).toBe(
        errorType === 'rate_limit_error'
          ? 'Bearer sk-ant-oat01-oauth:anthropic:work'
          : 'Bearer sk-ant-oat01-oauth:anthropic',
      )
    },
  )

  test.each(['answered', 'lost before an answer'] as const)(
    "the requested-model resend after a fallback target's 400 goes out under the attempt's routing hold (%s)",
    async (outcome) => {
      const rounds = new core.RefusalFallbackRoundEngine()
      const physical: Array<{
        authorization: string | null
        body: unknown
      }> = []
      const f = await heldRoutingRetry({
        modelID: 'claude-opus-5',
        rounds,
        paidCredits: true,
        fetch: Object.assign(
          async (_url: string | URL | Request, init?: RequestInit) => {
            physical.push({
              authorization: new Headers(init?.headers).get('authorization'),
              body: init?.body,
            })
            if (outcome === 'lost before an answer')
              throw new TypeError('connection lost')
            return new Response(
              [
                'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_requested_resend","model":"claude-opus-5","content":[]}}\n\n',
                'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
                'event: message_stop\ndata: {"type":"message_stop"}\n\n',
              ].join(''),
              {
                headers: {
                  'content-type': 'text/event-stream',
                  'request-id': 'req_requested_resend',
                },
              },
            )
          },
          { preconnect: fetch.preconnect },
        ),
      })
      startRoundBeforeNextPlan(rounds)
      const admit = spyOn(f.native, 'admitRequest')
      f.advance(f.delay + 1)
      const held = await expectHeldDispatch(
        f.host.send(f.input, undefined, { stream: true }),
      )
      const claimed = admit.mock.calls[0]?.[0]
      expect(claimed?.modelID).toBe('claude-opus-4-8')

      // Anthropic rejects the fallback target, which ends the host attempt,
      // and the adapter resends the requested model on the held login.
      const response = await f.host.response(
        held,
        400,
        f.input,
        {
          'content-type': 'application/json',
          'request-id': 'req_target_rejected',
        },
        '{"type":"error","error":{"type":"invalid_request_error","message":"target rejected"}}',
      )
      expect(response.status).toBe(outcome === 'answered' ? 200 : 400)
      expect(physical).toHaveLength(1)
      expect(physical[0]?.authorization).toBe(
        `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
      )
      expect(
        typeof physical[0]?.body === 'string' &&
          JSON.parse(physical[0].body).model,
      ).toBe('claude-opus-5')
      expect(await f.billing.waitForCount(3)).toEqual([
        expect.objectContaining({ status: 429, paid_credits: true }),
        expect.objectContaining({ status: 400, paid_credits: true }),
        expect.objectContaining({
          model: 'claude-opus-5',
          paid_credits: true,
          ...(outcome === 'lost before an answer' && { outcome: 'failed' }),
        }),
      ])
      // An answered resend clears the login's refusal, so only a lost one
      // shows what the kept claim still admits.
      if (outcome === 'answered') return

      // The ended attempt's claim stays for that attempt's resend alone.
      const requestId = claimed?.hostRequestId
      if (!claimed || requestId === undefined)
        throw new Error('The held send named no request')
      const resendLookup = (attemptId: string, hostRequestId = requestId) =>
        f.native.authorizeAccount(
          {
            ...f.input,
            hostRequestId,
            extraSend: {
              kind: 'source-resend',
              credentialId: defaultLogin.credential_id,
              attemptId,
            },
          },
          'main',
        )
      expect((await resendLookup(claimed.attemptId))?.route).toBe('oauth')
      expect(await resendLookup('another-attempt')).toBeUndefined()
      expect(
        await resendLookup(claimed.attemptId, 'another-request'),
      ).toBeUndefined()
      expect(
        await f.native.authorizeAccount(
          { ...f.input, hostRequestId: requestId },
          'main',
        ),
      ).toBeUndefined()
      // The request's next choice drops the kept claim.
      await Promise.resolve(
        f.native.chooseAccount(
          {
            ...f.input,
            phase: 'retry',
            rerouteFrom: {
              accountId: 'main',
              limit: { status: 400, reason: 'provider-400' },
            },
          },
          requestId,
        ),
      ).catch(() => undefined)
      expect(await resendLookup(claimed.attemptId)).toBeUndefined()
    },
  )

  test('the rotated-credential resend after a 401 goes out under the routing hold of the attempt it repeats', async () => {
    const f = await heldRoutingRetry()
    f.advance(f.delay + 1)
    const held = await f.send()
    expect(held.headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
    )
    // The vault has a newer credential for the held login when Anthropic
    // rejects the held send's credential.
    const get = f.fixture.client.getScoped.bind(f.fixture.client)
    f.fixture.client.getScoped = async (input) => ({
      ...(await get(input)),
      ...(input.credentialId === defaultLogin.credential_id && {
        material: 'sk-ant-oat01-main-newer',
        recordVersion: 8,
      }),
    })
    await f.host.response(held, 401, f.input)
    expect(
      ((await f.classify.mock.results.at(-1)?.value) as LimitSignal | undefined)
        ?.reason,
    ).toMatch(/^vault-newer:/)
    expect(await f.retry(2)).toEqual({ retry: true, delay: 0 })
    const rotated = await expectHeldDispatch(f.send())
    expect(rotated.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-main-newer',
    )
  })

  test("the requested-model resend after a fallback target's 400 goes out under the attempt's routing hold while the login's refusal is confirmed", async () => {
    const rounds = new core.RefusalFallbackRoundEngine()
    const physical: Array<string | null> = []
    const f = await heldRoutingRetry({
      modelID: 'claude-opus-5',
      rounds,
      fetch: Object.assign(
        async (_url: string | URL | Request, init?: RequestInit) => {
          physical.push(new Headers(init?.headers).get('authorization'))
          return new Response(
            [
              'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_confirmed_resend","model":"claude-opus-5","content":[]}}\n\n',
              'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
              'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ].join(''),
            {
              headers: {
                'content-type': 'text/event-stream',
                'request-id': 'req_confirmed_resend',
              },
            },
          )
        },
        { preconnect: fetch.preconnect },
      ),
    })
    startRoundBeforeNextPlan(rounds)
    const admit = spyOn(f.native, 'admitRequest')
    f.advance(f.delay + 1)
    const held = await expectHeldDispatch(
      f.host.send(f.input, undefined, { stream: true }),
    )
    const claimed = admit.mock.calls[0]?.[0]
    if (!claimed) throw new Error('The held send was not admitted')
    // The first send's five-hour refusal is confirmed for an hour, so the
    // login refuses a send from another session, which holds no claim on it.
    const refusals: string[] = []
    expect(
      await f.native.authorizeAccount(
        { ...f.input, sessionID: 'ses_outside_the_hold' },
        'main',
        (reason) => {
          refusals.push(reason)
        },
      ),
    ).toBeUndefined()
    expect(refusals).toEqual(['account-policy'])

    const response = await f.host.response(
      held,
      400,
      f.input,
      {
        'content-type': 'application/json',
        'request-id': 'req_target_rejected',
      },
      '{"type":"error","error":{"type":"invalid_request_error","message":"target rejected"}}',
    )
    expect(response.status).toBe(200)
    expect(physical).toEqual([
      `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
    ])
    // The resend's credential lookup names the attempt that claimed the hold.
    expect(
      f.authorize.mock.calls.flatMap(([input]) =>
        input.extraSend ? [input.extraSend] : [],
      ),
    ).toEqual([
      {
        kind: 'source-resend',
        credentialId: defaultLogin.credential_id,
        attemptId: claimed.attemptId,
        resendOf: claimed.provenance,
      },
    ])
  })

  test('the rotated local credential after a 401 goes out under the routing hold of the attempt it repeats', async () => {
    const now = Math.floor(Date.now() / 1000) * 1000
    setSystemTime(new Date(now))
    cleanups.push(() => {
      setSystemTime()
    })
    const fixture = await local({
      refreshToken: async () => ({
        access: 'sk-ant-oat01-local-newer',
        refresh: 'rotated-refresh',
        expires: Date.now() + 3_600_000,
        expiresIn: 3600,
      }),
      resolveIdentity: async () => ({
        accountUuid: identity as ProviderAccountUuid,
        deviceId: 'fixture',
        sessionId: 'fixture',
      }),
    })
    await fixture.runtime.updateSettings((settings) => {
      settings.routing = { mode: 'sticky-balanced' }
    })
    const clock = capacityClock()
    const relay = core.createRoutingRelay(async () => undefined, clock)
    const createRelay = spyOn(core, 'createRoutingRelay').mockReturnValue(relay)
    cleanups.push(() => createRelay.mockRestore())
    const native = source(fixture.runtime, fixture.paths, cleanups, clock)
    const classify = spyOn(native, 'limitFromResponse')
    const host = await retryHost(native)
    const login = { account_id: identity, credential_id: 'local' }
    let answer: unknown = login
    bridge(() => answer)

    const first = await host.send()
    expect(first.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-native-only',
    )
    await host.response(first, 429, scope, fiveHourRefusal(now + 3_600_000))
    const delay = 2_000
    answer = { ...login, hold: { retry_after_ms: delay } }
    expect(await host.retry(false)).toEqual({ retry: true, delay })
    clock.advance(delay + 1)
    setSystemTime(new Date(Date.now() + delay + 1))
    const held = await host.send()
    expect(held.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-native-only',
    )

    // Anthropic rejects the held send's credential, and the local store
    // refreshes it.
    await host.response(held, 401)
    expect(
      ((await classify.mock.results.at(-1)?.value) as LimitSignal | undefined)
        ?.reason,
    ).toMatch(/^local-newer:/)
    expect(await host.retry(false, scope, undefined, undefined, 2)).toEqual({
      retry: true,
      delay: 0,
    })
    // The first send's five-hour refusal is confirmed for an hour, so the
    // login refuses a send from another session, which holds no claim on it.
    expect(
      await native.authorizeAccount(
        { ...scope, sessionID: 'ses_outside_the_hold' },
        'main',
      ),
    ).toBeUndefined()
    const rotated = await expectHeldDispatch(host.send())
    expect(rotated.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-local-newer',
    )
  })

  test.each(['another agent', 'a new request'] as const)(
    'a routing reservation stays with its retry when %s chooses in the same session',
    async (sibling) => {
      const f = await heldRoutingRetry()
      f.script(workLogin)
      if (sibling === 'another agent')
        expect(
          (await f.host.send(titleInput(f.input))).headers.get('authorization'),
        ).toBe(`Bearer sk-ant-oat01-${workLogin.credential_id}`)
      else await f.native.chooseAccount(f.input, 'new-request')
      expect(f.asks).toHaveLength(3)

      f.advance(f.delay + 1)
      expect((await f.send()).headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
      )
    },
  )

  test('another request with the same scope cannot spend a routing reservation', async () => {
    const f = await heldRoutingRetry()
    const peerScope = { ...f.input, hostRequestId: 'peer-request' }
    const peer = await f.native.authorizeAccount(peerScope, 'main')
    expect(peer).toBeUndefined()

    f.advance(f.delay + 1)
    expect((await f.send()).headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
    )
  })

  function observeRequestEnd(native: ReturnType<typeof source>) {
    const endRequest = native.endRequest?.bind(native)
    if (!endRequest) throw new Error('Missing request end handler')
    const handled = Promise.withResolvers<void>()
    const end = spyOn(native, 'endRequest').mockImplementation((...args) => {
      endRequest(...args)
      handled.resolve()
    })
    cleanups.push(() => end.mockRestore())
    return { end, handled: handled.promise }
  }

  test('request end releases an unspent routing reservation', async () => {
    const f = await heldRoutingRetry()
    const hostRequestId = f.choose.mock.calls.at(-1)?.[1]
    if (typeof hostRequestId !== 'string') throw new Error('No request ID')
    const owner = { ...f.input, hostRequestId }
    f.advance(f.delay + 1)
    expect((await f.native.authorizeAccount(owner, 'main'))?.route).toBe(
      'oauth',
    )

    const { end, handled } = observeRequestEnd(f.native)
    f.host.idle()
    await handled
    expect(end.mock.calls).toEqual([[f.input.sessionID, hostRequestId]])
    expect(await f.native.authorizeAccount(owner, 'main')).toBeUndefined()
  })

  test('an unavailable retry releases its routing reservation before choosing again', async () => {
    const f = await heldRoutingRetry()
    const hostRequestId = f.choose.mock.calls.at(-1)?.[1]
    if (typeof hostRequestId !== 'string') throw new Error('No request ID')
    const owner = { ...f.input, hostRequestId }
    f.advance(f.delay + 1)
    expect((await f.native.authorizeAccount(owner, 'main'))?.route).toBe(
      'oauth',
    )

    const authorize = spyOn(f.native, 'authorizeAccount').mockRejectedValueOnce(
      new AccountUnavailableError('This Claude login needs a new sign-in.'),
    )
    const drop = f.native.dropChoice?.bind(f.native)
    if (!drop) throw new Error('No release callback')
    let afterDrop: Awaited<
      ReturnType<typeof f.native.authorizeAccount>
    > | null = null
    const released = spyOn(f.native, 'dropChoice').mockImplementation(
      async (...args) => {
        await drop(...args)
        // The vault has not marked the fixture login: only the released hold
        // can explain why the same request no longer gets past its quota.
        afterDrop = await f.native.authorizeAccount(owner, 'main')
      },
    )
    cleanups.push(() => {
      authorize.mockRestore()
      released.mockRestore()
    })
    f.script(workLogin)
    expect((await f.send()).headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${workLogin.credential_id}`,
    )
    expect(released).toHaveBeenCalledTimes(1)
    expect(afterDrop).toBeUndefined()
    expectOffers(f.asks.at(-1), [workLogin])
  })

  test('finished choices in another session do not displace a queued retry release', async () => {
    const f = await heldRoutingRetry()
    const [queued, hostRequestId] = f.choose.mock.calls.at(-1) ?? []
    if (!queued?.choiceId || !hostRequestId)
      throw new Error('Missing retry choice')
    f.advance(f.delay + 1)
    const owner = { ...f.input, hostRequestId }
    expect((await f.native.authorizeAccount(owner, 'main'))?.route).toBe(
      'oauth',
    )
    const other = { ...f.input, sessionID: 'many-finished-choices' }
    f.scriptAll(Array(512).fill(workLogin))
    for (let n = 0; n < 512; n++) {
      const request = await f.host.send(other)
      expect(request.headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${workLogin.credential_id}`,
      )
      // Retire finished attempts so the installer's separate attempt cap
      // doesn't evict the queued retry itself.
      f.host.installation.forgetSession(other.sessionID)
    }
    const drop = f.native.dropChoice?.bind(f.native)
    if (!drop) throw new Error('No release callback')
    let afterDrop: Awaited<
      ReturnType<typeof f.native.authorizeAccount>
    > | null = null
    const released = spyOn(f.native, 'dropChoice').mockImplementation(
      async (...args) => {
        await drop(...args)
        afterDrop = await f.native.authorizeAccount(owner, 'main')
      },
    )
    cleanups.push(() => released.mockRestore())
    f.script(workLogin)
    const next = await f.host
      .send({ ...f.input, modelID: 'claude-opus-4-6' })
      .catch((error: unknown) => error)
    expect(released.mock.calls[0]?.[0].choiceId).toBe(queued.choiceId)
    expect(afterDrop).toBeUndefined()
    expect(next).toBeInstanceOf(Request)
  }, 180_000)

  test('a cancelled sibling choice does not stop a request waiting for routing on the same chain', async () => {
    const f = await provedRetry()
    const waiting = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<typeof workLogin>()
    const choice = {
      ...f.input,
      phase: 'request' as const,
      choiceId: 'live-choice',
    }
    f.scriptAll([
      async () => {
        waiting.resolve()
        return answer.promise
      },
    ])
    const healthy = f.native.chooseAccount(choice, 'same-request')
    try {
      await Promise.race([waiting.promise, healthy])
      await expect(
        f.native.chooseAccount(
          {
            ...choice,
            choiceId: 'cancelled-choice',
            signal: AbortSignal.abort(),
          },
          'same-request',
        ),
      ).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      answer.resolve(workLogin)
    }
    expect(await healthy).toBe(
      vaultRouteId(workLogin.credential_id, workLogin.account_id),
    )
  })

  test('a model change releases the primary retry choice, not a title retry in the same session', async () => {
    const f = await provedRetry({ fallbackOn: [503], spare: true })
    const title = titleInput(f.input)
    const drop = spyOn(f.native, 'dropChoice')
    await f.host.response(f.first, 503, f.input)
    f.script(workLogin)
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    const primaryId = f.choose.mock.calls.at(-1)?.[0].choiceId
    expect(primaryId).toBeString()

    f.script(defaultLogin)
    const titleSend = await f.host.send(title)
    await f.host.response(titleSend, 503, title)
    f.script(workLogin)
    expect(await f.host.retry(false, title)).toEqual({ retry: true, delay: 0 })
    const titleId = f.choose.mock.calls.at(-1)?.[0].choiceId
    expect(titleId).toBeString()
    expect(titleId).not.toBe(primaryId)

    f.script(spareLogin)
    await f.host.send({ ...f.input, modelID: 'claude-opus-4-6' })
    expect(drop).toHaveBeenCalledTimes(1)
    expect(drop.mock.calls[0]?.[0].kind).toBe('primary')
    expect(drop.mock.calls[0]?.[0].choiceId).toBe(primaryId)
  })

  test('only the current choice can release the same request’s reserved hold', async () => {
    const f = await heldRoutingRetry()
    const [old, hostRequestId] = f.choose.mock.calls.at(-1) ?? []
    if (!old?.choiceId || !hostRequestId)
      throw new Error('Missing retry choice')
    const newer = { ...old, choiceId: 'new-choice' }
    expect(await f.native.chooseAccount(newer, hostRequestId)).toHaveProperty(
      'hold',
    )
    const owner = { ...f.input, hostRequestId }
    await f.native.dropChoice?.({ ...old, accountId: 'main' })
    await f.native.dropChoice?.({
      ...newer,
      accountId: 'main',
      choiceId: 'unknown-choice',
    })
    f.advance(f.delay + 1)
    expect((await f.native.authorizeAccount(owner, 'main'))?.route).toBe(
      'oauth',
    )
    await f.native.dropChoice?.({ ...newer, accountId: 'main' })
    expect(await f.native.authorizeAccount(owner, 'main')).toBeUndefined()
  })

  test.each(['another agent', 'a new request'] as const)(
    'removed logins stay with the retry that removed them when %s starts in the same session',
    async (sibling) => {
      const f = await provedRetry({ fallbackOn: [503] })
      await f.host.response(f.first, 503, f.input)
      expect(await f.retry()).toEqual({ retry: true, delay: 0 })
      expectOffers(f.asks[1], [workLogin])
      const work = await f.send()
      expect(work.headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${workLogin.credential_id}`,
      )

      // The other request may use the login this retry removed.
      f.script(defaultLogin)
      if (sibling === 'another agent')
        expect(
          (await f.host.send(titleInput(f.input))).headers.get('authorization'),
        ).toBe(`Bearer sk-ant-oat01-${defaultLogin.credential_id}`)
      else await f.native.chooseAccount(f.input, 'new-request')
      expectOffers(f.asks[2], [defaultLogin, workLogin])

      // It must not give the removed login back to the retry either.
      await f.host.response(work, 503, f.input)
      expect(await f.retry(2)).toEqual({ retry: false })
      expect(f.asks).toHaveLength(3)
    },
  )

  test('a send that names no request is not refused a login a request removed', async () => {
    const f = await provedRetry({ fallbackOn: [503] })
    await f.host.response(f.first, 503, f.input)
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    expectOffers(f.asks[1], [workLogin])
    // A keep-warm or Prime send names no request. The retry's removal of
    // main belongs to that retry alone.
    expect((await f.native.authorizeAccount(f.input, 'main'))?.route).toBe(
      'oauth',
    )
  })

  test('request end releases its removed login', async () => {
    const f = await provedRetry({ fallbackOn: [503] })
    await f.host.response(f.first, 503, f.input)
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    const hostRequestId = f.choose.mock.calls.at(-1)?.[1]
    if (typeof hostRequestId !== 'string') throw new Error('No request ID')
    const owner = { ...f.input, hostRequestId }
    expect(await f.native.authorizeAccount(owner, 'main')).toBeUndefined()

    const { end, handled } = observeRequestEnd(f.native)
    f.host.interruptRun()
    await handled
    expect(end.mock.calls).toEqual([[f.input.sessionID, hostRequestId]])
    expect((await f.native.authorizeAccount(owner, 'main'))?.route).toBe(
      'oauth',
    )
  })

  test('idle ends primary routing but preserves a title request’s removed login', async () => {
    const f = await provedRetry({ fallbackOn: [503] })
    const primaryId = f.authorize.mock.calls.at(-1)?.[0].hostRequestId
    expect(primaryId).toEqual(expect.any(String))
    if (typeof primaryId !== 'string') throw new Error('No primary request')
    const { end, handled } = observeRequestEnd(f.native)
    const title = titleInput(f.input)
    const firstTitleSend = await f.host.send(title)
    await f.host.response(firstTitleSend, 503, title)
    expect(await f.host.retry(false, title)).toEqual({ retry: true, delay: 0 })
    const hostRequestId = f.choose.mock.calls.at(-1)?.[1]
    if (typeof hostRequestId !== 'string') throw new Error('No title request')
    const owner = { ...title, hostRequestId }
    expect(await f.native.authorizeAccount(owner, 'main')).toBeUndefined()

    f.host.idle()
    await handled
    expect(end.mock.calls).toEqual([[f.input.sessionID, primaryId]])
    expect(await f.native.authorizeAccount(owner, 'main')).toBeUndefined()
  })

  test('a title request keeps its removed logins when the session goes idle before its retry', async () => {
    const f = await provedRetry({ fallbackOn: [503] })
    const title = titleInput(f.input)
    const first = await f.host.send(title)
    expect(first.headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
    )
    await f.host.response(first, 503, title)
    expect(await f.host.retry(false, title)).toEqual({ retry: true, delay: 0 })
    const asks = f.asks.length
    // The session's own run ends while the title request waits to retry.
    f.host.idle()
    await new Promise((resolve) => setImmediate(resolve))
    const work = await f.host.send(title)
    expect(work.headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${workLogin.credential_id}`,
    )
    // The retry still avoids main, so with work refused too nothing is left.
    await f.host.response(work, 503, title)
    expect(await f.host.retry(false, title, undefined, undefined, 2)).toEqual({
      retry: false,
    })
    expect(f.asks).toHaveLength(asks)
  })

  test('a routing hold still sends after the vault adds the organization to its account', async () => {
    const f = await heldRoutingRetry()
    f.fixture.setDefaultIdentity(
      `${identity}:aaaaaaaa-1111-4222-8333-444444444444`,
    )
    await f.fixture.runtime.vault.refresh()
    f.advance(f.delay + 1)
    const held = await expectHeldDispatch(f.host.send(f.input))
    expect(held.headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
    )
  })

  test('a title request keeps its routing hold when the session goes idle before its retry', async () => {
    const f = await provedRetry()
    const title = titleInput(f.input)
    const first = await f.host.send(title)
    await f.host.response(first, 429, title, fiveHourRefusal(f.now + 3_600_000))
    const delay = 2_000
    f.script({ ...defaultLogin, hold: { retry_after_ms: delay } })
    expect(await f.host.retry(false, title)).toEqual({ retry: true, delay })
    f.host.idle()
    await new Promise((resolve) => setImmediate(resolve))
    f.advance(delay + 1)
    expect((await f.host.send(title)).headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
    )
  })

  describe('a compaction next to the task', () => {
    // OpenCode runs a compaction under the session's own agent and model.
    const compactionInput = (input: typeof scope) =>
      ({ ...input, kind: 'compaction' }) as unknown as typeof scope

    type Fixture = Awaited<ReturnType<typeof provedRetry>>
    const idOf = (f: Fixture, input: typeof scope) => {
      const id = f.authorize.mock.calls.findLast(
        ([sent]) => sent.kind === input.kind,
      )?.[0].hostRequestId
      if (id === undefined) throw new Error(`No ${input.kind} request`)
      return id
    }

    /** Starts a retry hook that has begun to look for a login and now waits. */
    async function waitingRetry(
      f: Fixture,
      input: typeof scope,
      attempt?: number,
    ) {
      const reached = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      f.choose.mockImplementationOnce(async (...args) => {
        reached.resolve()
        await release.promise
        return f.native.chooseAccount(...args)
      })
      const decision = f.host.retry(false, input, undefined, undefined, attempt)
      await Promise.race([reached.promise, decision])
      return { decision, release: release.resolve }
    }

    /**
     * Starts a send next to a waiting retry hook. Await it only once that hook
     * may finish: common-auth 0.78.0 chooses one session's logins in turn.
     */
    async function sendAlongside(f: Fixture, input: typeof scope) {
      const sent = f.host.send(input)
      for (let i = 0; i < 20; i++)
        await new Promise<void>((resolve) => setImmediate(resolve))
      return { sent }
    }

    /** The request whose retry waits, and the kind that starts meanwhile. */
    async function overlap(
      waiting: 'the task' | 'a compaction',
      options: Parameters<typeof provedRetry>[0] = {},
    ) {
      const f = await provedRetry(options)
      const compaction = compactionInput(f.input)
      if (waiting === 'the task')
        return { f, input: f.input, other: compaction, first: f.first }
      await f.host.response(f.first, 200, f.input)
      return {
        f,
        input: compaction,
        other: f.input,
        first: await f.host.send(compaction),
      }
    }

    test.each([
      ['the task', 'a compaction'],
      ['a compaction', 'the task'],
    ] as const)(
      'the waiting retry of %s keeps its id and removed logins when %s starts',
      async (waiting) => {
        const { f, input, other, first } = await overlap(waiting, {
          fallbackOn: [503],
          spare: true,
        })
        const id = idOf(f, input)
        const end = spyOn(f.native, 'endRequest')
        await f.host.response(first, 503, input)
        expect(await f.host.retry(false, input)).toEqual({
          retry: true,
          delay: 0,
        })
        const second = await f.host.send(input)
        await f.host.response(second, 503, input)

        const hook = await waitingRetry(f, input, 2)
        const alongside = await sendAlongside(f, other)
        hook.release()
        expect(await hook.decision).toEqual({ retry: true, delay: 0 })
        await alongside.sent
        const third = await f.host.send(input)
        expect(idOf(f, input)).toBe(id)
        expect(idOf(f, other)).not.toBe(id)
        expect(end.mock.calls.map(([, ended]) => ended)).not.toContain(id)
        const logins = [first, second, third].map((request) =>
          request.headers.get('authorization'),
        )
        expect(new Set(logins).size).toBe(3)

        // The request still knows the two logins it removed first, so with the
        // third one refused as well it has none left.
        await f.host.response(third, 503, input)
        expect(
          await f.host.retry(false, input, undefined, undefined, 3),
        ).toEqual({ retry: false })
      },
    )

    test.each([
      ['the task', 'a compaction'],
      ['a compaction', 'the task'],
    ] as const)(
      'the waiting retry of %s keeps its routing hold when %s starts',
      async (waiting) => {
        const { f, input, other, first } = await overlap(waiting)
        const id = idOf(f, input)
        const delay = 2_000
        await f.host.response(
          first,
          429,
          input,
          fiveHourRefusal(f.now + 3_600_000),
        )
        f.scriptAll(
          Array(4).fill(() =>
            f.asks.at(-1)?.mode === 'continue'
              ? { ...defaultLogin, hold: { retry_after_ms: delay } }
              : workLogin,
          ),
        )
        const hook = await waitingRetry(f, input)
        const alongside = await sendAlongside(f, other)
        hook.release()
        expect(await hook.decision).toEqual({ retry: true, delay })
        await alongside.sent
        // One more request of the other kind starts during the hold itself.
        await f.host.send(other)

        f.advance(delay + 1)
        const held = await expectHeldDispatch(f.host.send(input))
        expect(held.headers.get('authorization')).toBe(
          `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
        )
        expect(idOf(f, input)).toBe(id)
      },
    )

    /** A compaction, and then the task's next request, both still open. */
    async function bothOpen(options?: Parameters<typeof provedRetry>[0]) {
      const f = await provedRetry(options)
      await f.host.response(f.first, 200, f.input)
      const compaction = compactionInput(f.input)
      const sent = await f.host.send(compaction)
      const task = await f.send()
      const id = idOf(f, compaction)
      const taskId = idOf(f, f.input)
      expect(id).not.toBe(taskId)
      return { f, compaction, sent, task, id, taskId }
    }

    test("a refused compaction's retry gets its own id and attempt number while the task is open", async () => {
      const { f, compaction, sent, task, id, taskId } = await bothOpen()
      const refusal = fiveHourRefusal(f.now + 3_600_000)
      await f.host.response(sent, 429, compaction, refusal)
      expect(
        await f.host.retry(false, compaction, undefined, undefined, 4),
      ).toEqual({ retry: true, delay: 0 })
      expect(f.choose.mock.calls.at(-1)?.[0].kind).toBe(compaction.kind)
      expect(f.choose.mock.calls.at(-1)?.[1]).toBe(id)

      const stopMessage = spyOn(f.native, 'quotaStopMessage')
      const attempts = () =>
        stopMessage.mock.calls.map(([refused]) => [
          refused.kind,
          refused.hostRequestId,
          refused.hostAttempt,
        ])
      const again = await f.host.send(compaction)
      expect(idOf(f, compaction)).toBe(id)
      await f.host.response(again, 429, compaction, refusal)
      expect(attempts()).toEqual([[compaction.kind, id, 4]])
      // The task was never retried.
      await f.host.response(task, 429, f.input, refusal)
      expect(attempts().at(-1)).toEqual([f.input.kind, taskId, 1])
    })

    test("a compaction refused after the task gets its retry, not the task's", async () => {
      const { f, compaction, sent, task, id } = await bothOpen({
        fallbackOn: [503],
      })
      const end = spyOn(f.native, 'endRequest')
      // Both have failed. The hook doesn't say which one it is about, and only
      // common-auth can tell that the compaction failed last.
      await f.host.response(task, 503, f.input)
      await f.host.response(sent, 503, compaction)
      expect(await f.host.retry(false, compaction)).toEqual({
        retry: true,
        delay: 0,
      })
      expect(f.choose.mock.calls.at(-1)?.[0].kind).toBe(compaction.kind)
      expect(f.choose.mock.calls.at(-1)?.[1]).toBe(id)
      const again = await f.host.send(compaction)
      expect(again.headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${workLogin.credential_id}`,
      )
      expect(idOf(f, compaction)).toBe(id)
      expect(end).not.toHaveBeenCalled()
      // With both logins refused the compaction ends, and only the compaction.
      await f.host.response(again, 503, compaction)
      expect(
        await f.host.retry(false, compaction, undefined, undefined, 2),
      ).toEqual({ retry: false })
      expect(end.mock.calls).toEqual([[f.input.sessionID, id]])
    })

    test("a new request of the task stops the earlier one's waiting retry and leaves the compaction open", async () => {
      const f = await provedRetry({ fallbackOn: [503] })
      const compaction = compactionInput(f.input)
      const taskId = idOf(f, f.input)
      await f.host.send(compaction)
      const end = spyOn(f.native, 'endRequest')
      await f.host.response(f.first, 503, f.input)
      const hook = await waitingRetry(f, f.input)
      expect(idOf(f, compaction)).not.toBe(taskId)
      const next = f.host.send(f.input)
      expect(await hook.decision).toEqual({ retry: false })
      hook.release()
      await next
      expect(idOf(f, f.input)).not.toBe(taskId)
      expect(end.mock.calls).toEqual([[f.input.sessionID, taskId]])
    })
  })

  test('the relay direct resend of a reserved send is admitted under its hold, and the hold ends with it', async () => {
    const f = await heldRoutingRetry()
    await f.fixture.runtime.updateRelay({
      enabled: true,
      transport: 'http',
      url: 'https://relay.invalid',
      fallbackToDirect: true,
      token: 'synthetic-relay-token',
    })
    const admit = spyOn(f.native, 'admitRequest')
    f.advance(f.delay + 1)
    await f.send()
    const relayed = admit.mock.calls.at(-1)?.[0]
    if (!relayed) throw new Error('The reserved send was not admitted')
    expect(relayed.dispatch).toBe('http-relay')
    const resendScope = { ...f.input, hostRequestId: relayed.hostRequestId }
    expect(resendScope.hostRequestId).toEqual(expect.any(String))

    // The relay fails before Anthropic answers; its attempt ends and the
    // relay's direct resend is scheduled on the same account.
    const limit = await f.native.limitFromRelayFailure?.({
      ...relayed,
      status: 502,
    })
    if (!limit) throw new Error('Direct fallback was not offered')
    await f.native.onAttemptEnd?.(relayed, { outputStarted: false })
    expect(
      await f.native.retrySameAccount?.(sameAccountInput(limit, f.input)),
    ).toEqual({ accountId: 'main' })
    const direct = await f.native.authorizeAccount(resendScope, 'main')
    expect(direct?.dispatch?.kind).toBe('direct')
    if (!direct) throw new Error('The direct resend was refused')
    const resend = {
      ...context(direct.provenance, 'direct-resend'),
      ...resendScope,
    }
    await f.native.admitRequest?.(resend)
    f.native.commitRequest?.(resend)
    await f.native.onAttemptEnd?.(resend, { status: 429, outputStarted: false })

    // The hold ended with the resend's attempt.
    expect(await f.native.authorizeAccount(resendScope, 'main')).toBeUndefined()
  })
  test('a short routing hold admits one send and a fresh 429 asks again before the provider reset', async () => {
    const f = await provedRetry()
    const delay = 2_000
    const reset = f.now + 3_600_000
    await f.host.response(f.first, 429, f.input, fiveHourRefusal(reset))
    f.script({ ...defaultLogin, hold: { retry_after_ms: delay } })
    expect(await f.retry()).toEqual({ retry: true, delay })
    expectContinue(f, { limit_window: 'five_hour', resets_at_ms: reset })

    f.advance(delay + 1)
    const held = await f.send()
    expect(held.headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${defaultLogin.credential_id}`,
    )
    const anotherAdmission = await f.native.authorizeAccount(f.input, 'main')
    await f.host.response(held, 429, f.input, fiveHourRefusal(reset))
    expect(await f.retry(2)).toEqual({ retry: true, delay: 0 })
    expect(anotherAdmission).toBeUndefined()
    expect(f.asks).toHaveLength(3)
    expect(f.asks[2]).toMatchObject({
      mode: 'continue',
      exhausted: {
        account: defaultLogin.account_id,
        credential_id: defaultLogin.credential_id,
        limit_window: 'five_hour',
        resets_at_ms: reset,
      },
    })
    expect((await f.send()).headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${workLogin.credential_id}`,
    )
  })

  test('a 429 does not continue with a different login that now owns the default route', async () => {
    const f = await provedRetry()
    const reset = f.now + 3_600_000
    await f.host.response(f.first, 429, f.input, fiveHourRefusal(reset))
    f.fixture.setDefaultIdentity(changedIdentity)
    await f.fixture.runtime.vault.refresh()

    await f.retry()
    expect(f.asks).toHaveLength(2)
    expect(f.asks[1]?.mode).not.toBe('continue')
    expect(f.asks[1]?.exhausted).toBeUndefined()
    expectOffers(f.asks[1], [
      { ...defaultLogin, account_id: changedIdentity },
      workLogin,
    ])
  })

  test.each(['older 200 first', 'late 200', 'late 418'] as const)(
    'overlapping weekly 429 continues with the failed login: %s',
    async (order) => {
      const f = await provedRetry({ modelID: 'claude-opus-5-5' })
      f.warm()
      const newer = await f.send()
      expect(newer.headers.get('authorization')).toBe(
        f.first.headers.get('authorization'),
      )
      if (order === 'older 200 first')
        await f.host.response(f.first, 200, f.input)

      const reset = f.now + 3_600_000
      await f.host.response(newer, 429, f.input, {
        'anthropic-ratelimit-unified-7d-status': 'rejected',
        'anthropic-ratelimit-unified-7d-reset': String(reset / 1000),
      })
      f.advance(1_000)
      if (order !== 'older 200 first')
        await f.host.response(
          f.first,
          order === 'late 200' ? 200 : 418,
          f.input,
        )

      await f.retry()
      expect(f.choose.mock.calls.at(-1)?.[0]).toMatchObject({
        phase: 'retry',
        rerouteFrom: { accountId: 'main', limit: { status: 429 } },
      })
      expect(f.asks.at(-1)).toMatchObject({
        mode: 'continue',
        exhausted: {
          account: defaultLogin.account_id,
          credential_id: defaultLogin.credential_id,
          limit_window: 'seven_day',
          observed_at_ms: f.now,
          resets_at_ms: reset,
        },
      })
      expect((await f.send()).headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${workLogin.credential_id}`,
      )
    },
  )

  const sendReports = async (reports: unknown[]) => {
    await new Promise<void>((resolve) => setImmediate(resolve))
    return (reports as Record<string, unknown>[]).filter(
      ({ outcome }) => outcome === 'served' || outcome === 'exhausted',
    )
  }

  test('a late served names the question and start of its own request, not of the request that hit a limit', async () => {
    const f = await provedRetry({ paidCredits: true })
    f.advance(1_000)
    const second = await f.send()
    f.advance(250)
    const reset = f.now + 3_600_000
    await f.host.response(second, 429, f.input, fiveHourRefusal(reset))
    f.advance(1_000)
    await f.host.response(f.first, 200, f.input)
    f.script({ ...workLogin, paid_credits: true })
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })

    const [firstAsk, secondAsk, continued] = f.asks
    expect(f.asks).toHaveLength(3)
    expect(f.asks.map((ask) => ask.paid_credits)).toEqual([true, true, true])
    expect(new Set(f.asks.map((ask) => ask.request_id)).size).toBe(3)
    const limit = {
      started_at_ms: f.now + 1_000,
      observed_at_ms: f.now + 1_250,
    }
    expect(continued).toMatchObject({
      mode: 'continue',
      after: secondAsk?.request_id,
      exhausted: limit,
    })
    const reports = await sendReports(f.reports)
    expect(reports).toHaveLength(2)
    expect(reports[0]).toMatchObject({
      ...defaultLogin,
      ...limit,
      outcome: 'exhausted',
      request_id: secondAsk?.request_id,
    })
    expect(reports[1]).toMatchObject({
      ...defaultLogin,
      outcome: 'served',
      request_id: firstAsk?.request_id,
      started_at_ms: f.now,
    })
    expect(reports[1]).not.toHaveProperty('observed_at_ms')

    const replacement = await f.send()
    expect(replacement.headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${workLogin.credential_id}`,
    )
    await f.host.response(replacement, 200, f.input)
    const bills = await f.billing.waitForCount(3)
    expect(bills).toHaveLength(3)
    const failed = bills.find((bill) => bill.status === 429)
    expect(failed).toMatchObject({ ...defaultLogin, outcome: 'failed' })
    expect(failed).not.toHaveProperty('paid_credits')
    expect(bills.filter((bill) => bill.paid_credits === true)).toEqual([
      expect.objectContaining({ ...defaultLogin, status: 200 }),
      expect.objectContaining({ ...workLogin, status: 200 }),
    ])
  })

  test('a rotated-credential resend keeps its question and has its own start', async () => {
    const f = await provedRetry({ paidCredits: true })
    const get = f.fixture.client.getScoped.bind(f.fixture.client)
    f.fixture.client.getScoped = async (input) => ({
      ...(await get(input)),
      ...(input.credentialId === defaultLogin.credential_id && {
        material: 'sk-ant-oat01-main-newer',
        recordVersion: 8,
      }),
    })
    f.advance(1_000)
    await f.host.response(f.first, 401, f.input)
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    const rotated = await f.send()
    expect(rotated.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-main-newer',
    )
    await f.host.response(rotated, 200, f.input)
    expect(f.asks).toHaveLength(1)
    expect(await sendReports(f.reports)).toEqual([
      expect.objectContaining({
        outcome: 'served',
        request_id: f.asks[0]?.request_id,
        started_at_ms: f.now + 1_000,
      }),
    ])
    expect(await f.billing.waitForCount(2)).toEqual([
      expect.objectContaining({ status: 401, paid_credits: true }),
      expect.objectContaining({ status: 200, paid_credits: true }),
    ])
  })

  test('the direct resend of a failed relay send keeps its question and has its own start', async () => {
    const f = await provedRetry()
    await f.fixture.runtime.updateRelay({
      enabled: true,
      transport: 'http',
      url: 'https://relay.invalid',
      fallbackToDirect: true,
      token: 'synthetic-relay-token',
    })
    f.advance(1_000)
    const relayed = await f.send()
    expect(relayed.url).toContain('relay.invalid')
    f.advance(1_000)
    await f.host.response(relayed, 502, f.input)
    await f.retry()
    const direct = await f.send()
    expect(direct.url).toContain('api.anthropic.com')
    await f.host.response(direct, 200, f.input)
    expect(f.asks).toHaveLength(2)
    expect(await sendReports(f.reports)).toEqual([
      expect.objectContaining({
        outcome: 'served',
        request_id: f.asks[1]?.request_id,
        started_at_ms: f.now + 2_000,
      }),
    ])
  })

  test('a send of the fallback model reports its start without the question about another model', async () => {
    const rounds = new core.RefusalFallbackRoundEngine()
    const f = await provedRetry({ modelID: 'claude-opus-5', rounds })
    f.script({ ...defaultLogin, paid_credits: true })
    startRoundBeforeNextPlan(rounds)
    f.advance(1_000)
    const fallback = await f.host.send(f.input, undefined, { stream: true })
    expect(await fallback.clone().text()).toContain('claude-opus-4-8')
    await f.host.streamed(
      fallback,
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-opus-4-8"}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      f.input,
    )
    const reports = await sendReports(f.reports)
    expect(reports).toEqual([
      expect.objectContaining({
        outcome: 'served',
        started_at_ms: f.now + 1_000,
      }),
    ])
    expect(reports[0]).not.toHaveProperty('request_id')
    expect(await f.billing.waitForCount(1)).toEqual([
      expect.objectContaining({ model: 'claude-opus-4-8', paid_credits: true }),
    ])
  })

  test('a send on our own choice reports its start without a question', async () => {
    const f = await provedRetry({ paidCredits: true })
    f.advance(1_000)
    f.noAnswer()
    const sent = await f.send()
    const started = Date.now()
    await f.host.response(sent, 200, f.input)
    const reports = await sendReports(f.reports)
    expect(reports).toEqual([
      expect.objectContaining({ outcome: 'served', started_at_ms: started }),
    ])
    expect(reports[0]).not.toHaveProperty('request_id')
    const bills = await f.billing.waitForCount(1)
    expect(bills).toHaveLength(1)
    expect(bills[0]).not.toHaveProperty('paid_credits')
  })

  test('overlapping requests of two sessions keep their own questions', async () => {
    const f = await provedRetry()
    const other = { ...f.input, sessionID: 'ses_other_question' }
    f.advance(1_000)
    const second = await f.host.send(other)
    await f.host.response(second, 200, other)
    await f.host.response(f.first, 200, f.input)
    expect(
      (await sendReports(f.reports)).map((report) => [
        report.request_id,
        report.started_at_ms,
      ]),
    ).toEqual([
      [f.asks[1]?.request_id, f.now + 1_000],
      [f.asks[0]?.request_id, f.now],
    ])
  })

  test('a copied 429 limit still continues using the shared refusal reading', async () => {
    const f = await provedRetry()
    f.choose.mockRestore()
    const choose = f.native.chooseAccount.bind(f.native)
    const copyLimit = spyOn(f.native, 'chooseAccount').mockImplementation(
      (input, ...args) =>
        choose(
          input.rerouteFrom
            ? {
                ...input,
                rerouteFrom: {
                  ...input.rerouteFrom,
                  limit: { ...input.rerouteFrom.limit },
                },
              }
            : input,
          ...args,
        ),
    )
    cleanups.push(() => copyLimit.mockRestore())
    const reset = f.now + 3_600_000
    await f.host.response(f.first, 429, f.input, fiveHourRefusal(reset))

    await f.retry()
    expectContinue(f, { limit_window: 'five_hour', resets_at_ms: reset })
  })

  test('a known attempt without 429 proof does not borrow another refusal reading', async () => {
    const f = await provedRetry()
    const newer = await f.send()
    await f.host.response(
      f.first,
      429,
      f.input,
      fiveHourRefusal(f.now + 3_600_000),
    )
    const olderLimit = await f.classify.mock.results.at(-1)?.value
    const skipQuota = spyOn(f.native, 'quotaFromHeaders').mockReturnValue(
      undefined,
    )
    cleanups.push(() => skipQuota.mockRestore())
    await f.host.response(newer, 429, f.input)
    const newerLimit = await f.classify.mock.results.at(-1)?.value
    expect(newerLimit).toMatchObject({ reason: 'provider-429', status: 429 })
    expect(newerLimit).not.toBe(olderLimit)

    const askCount = f.asks.length
    await f.retry()
    expect(newerLimit).toBe(f.choose.mock.calls.at(-1)?.[0].rerouteFrom?.limit)
    expect(f.asks).toHaveLength(askCount + 1)
    expect(f.asks.at(-1)?.mode).not.toBe('continue')
    expect(f.asks.at(-1)?.exhausted).toBeUndefined()
    expect(f.debug.mock.calls).toContainEqual([
      'routing',
      'Skipping continue after HTTP 429',
      {
        code: 'no_proof',
        sessionID: f.input.sessionID,
        hostRequestId: f.choose.mock.calls.at(-1)?.[1],
      },
    ])
  })

  test('a fresh host request after a weekly 429 asks for ordinary admission', async () => {
    const f = await provedRetry({ modelID: 'claude-opus-5-5' })
    f.warm()
    await f.host.response(f.first, 429, f.input, {
      'anthropic-ratelimit-unified-7d-status': 'rejected',
      'anthropic-ratelimit-unified-7d-reset': String(
        (f.now + 3_600_000) / 1000,
      ),
    })

    await f.send()
    expect(f.asks).toHaveLength(2)
    expect(f.asks[1]?.mode).not.toBe('continue')
    expect(f.asks[1]?.exhausted).toBeUndefined()
    expect(f.choose.mock.calls.at(-1)?.[0].phase).toBe('request')
  })

  test('a continue ignores a stored weekly window that has already reset', async () => {
    const f = await provedRetry({
      quotaFor: (id, now) =>
        id === 'main'
          ? {
              checkedAt: now,
              source: 'poll',
              seven_day: {
                usedPercent: 100,
                remainingPercent: 0,
                checkedAt: now - 60_000,
                resetsAt: new Date(now - 1_000).toISOString(),
              },
            }
          : undefined,
    })
    f.readQuota()
    const reset = f.now + 5_000
    await f.host.response(f.first, 429, f.input, fiveHourRefusal(reset))
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    expectContinue(f, { limit_window: 'five_hour', resets_at_ms: reset })
  })

  test.each(['hold', 'migrate'] as const)(
    'row A sticky-balanced takes another login from continue instead of local %s',
    async (localDecision) => {
      const f = await provedRetry({ modelID: 'claude-fable-5' })
      if (localDecision === 'hold') f.warm()
      const reset = f.now + 5_000
      await f.host.response(f.first, 429, f.input, {
        ...fiveHourRefusal(f.now + 2_000),
        'anthropic-ratelimit-unified-status': 'rejected',
        'anthropic-ratelimit-unified-7d_fable-status': 'rejected',
        'anthropic-ratelimit-unified-7d_fable-reset': String(reset / 1000),
        'retry-after': '5',
      })
      expect(await f.retry()).toEqual({ retry: true, delay: 0 })
      expectContinue(f, {
        limit_window: 'seven_day',
        pool: 'fable',
        resets_at_ms: reset,
        retry_after_s: 5,
      })
      expect(
        f.order.filter((event) => !event.startsWith('wire.report:')),
      ).toEqual(['ask:ordinary', 'relay.report:429', 'ask:continue'])
      expect(f.overrides()).toEqual([])
      expect(f.relay.shouldReport(f.input.sessionID)).toBe(true)
      // The refused login would authorize here if an account-limit grant had leaked.
      expect(await f.native.authorizeAccount(f.input, 'main')).toBeUndefined()
      const next = await f.send()
      expect(next.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-oauth:anthropic:work',
      )
      await f.host.response(next, 200, f.input)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(f.reports).toContainEqual(
        expect.objectContaining({ outcome: 'exhausted', pool: 'fable' }),
      )
      expect(f.reports).toContainEqual(
        expect.objectContaining({
          outcome: 'served',
          ...workLogin,
          request_id: f.asks[1]?.request_id,
        }),
      )
      expect(f.reports).not.toContainEqual(
        expect.objectContaining({ kind: 'wait', reason: 'account_limit' }),
      )
    },
  )

  test('OpenCode 2 reports an unnamed Fable weekly limit before exactly one Fable continue', async () => {
    const f = await provedRetry({ modelID: 'claude-fable-5-2' })
    f.warm()
    const reset = f.now + 3_600_000
    await f.host.response(f.first, 429, f.input, {
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-7d_oi-status': 'rejected',
      'anthropic-ratelimit-unified-7d_oi-reset': String(reset / 1000),
    })
    await f.retry()
    expect(
      f.reports.filter(
        (report) => (report as { outcome?: string }).outcome === 'exhausted',
      ),
    ).toEqual([
      expect.objectContaining({
        credential_id: defaultLogin.credential_id,
        window: '7d',
        pool: 'fable',
      }),
    ])
    expectContinue(f, {
      limit_window: 'seven_day',
      pool: 'fable',
      resets_at_ms: reset,
    })
    expect(
      f.order.filter(
        (event) =>
          event === 'wire.report:exhausted' || event === 'ask:continue',
      ),
    ).toEqual(['wire.report:exhausted', 'ask:continue'])
    expect((await f.send()).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
  })

  test.each(['sticky-balanced', 'main-first'] as const)(
    'row A %s holds a scripted failed login without an explicit hold when its reset fits',
    async (mode) => {
      const f = await provedRetry({ mode })
      f.warm()
      f.script(defaultLogin)
      const reset = f.now + 5_000
      await f.host.response(f.first, 429, f.input, fiveHourRefusal(reset))
      expect(await f.retry()).toEqual({
        retry: true,
        delay: stickyRetryAfterWithJitter(f.input.sessionID, 5) * 1000,
      })
      expectContinue(f, { limit_window: 'five_hour', resets_at_ms: reset })
      expect(f.overrides()).toEqual([])
      expect(f.relay.shouldReport(f.input.sessionID)).toBe(true)
      expect(f.account()).toBe('main')
      expect(f.authorize).toHaveBeenCalledTimes(1)
      // The grant admits the same-account host retry through the blocker.
      expect((await f.send()).headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-oauth:anthropic',
      )
    },
  )

  test.each([
    ['unknown reset', undefined],
    ['reset past budget', 3_600_000],
  ] as const)(
    'row A sticky-balanced sends again on the scripted failed login with %s',
    async (_label, interval) => {
      const f = await provedRetry()
      f.warm()
      f.script(defaultLogin)
      const reset = interval === undefined ? undefined : f.now + interval
      await f.host.response(f.first, 429, f.input, fiveHourRefusal(reset))
      expect(await f.retry()).toEqual({ retry: true, delay: 0 })
      expectContinue(f, {
        limit_window: 'five_hour',
        ...(reset !== undefined && { resets_at_ms: reset }),
      })
      expect(f.asks[1]?.exhausted).toEqual({
        account: defaultLogin.account_id,
        credential_id: defaultLogin.credential_id,
        limit_window: 'five_hour',
        observed_at_ms: f.now,
        started_at_ms: f.now,
        ...(reset !== undefined && { resets_at_ms: reset }),
      })
      expect(f.overrides()).toEqual([])
      expect(f.relay.shouldReport(f.input.sessionID)).toBe(true)
      expect((await f.send()).headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-oauth:anthropic',
      )
    },
  )

  test('row A sticky-balanced holds locally with no continue answer and leaves reports on', async () => {
    const f = await provedRetry()
    f.warm()
    f.noAnswer()
    const reset = f.now + 5_000
    await f.host.response(f.first, 429, f.input, fiveHourRefusal(reset))
    expect(await f.retry()).toEqual({
      retry: true,
      delay: stickyRetryAfterWithJitter(f.input.sessionID, 5) * 1000,
    })
    expectContinue(f, { limit_window: 'five_hour', resets_at_ms: reset })
    expect(f.overrides()).toHaveLength(1)
    expect(f.relay.shouldReport(f.input.sessionID)).toBe(true)
    expect(f.account()).toBe('main')
    expect(f.authorize).toHaveBeenCalledTimes(1)
  })

  test('row A sticky-balanced preserves the provider refusal when the scripted failed login is the only offer', async () => {
    const f = await provedRetry({ single: true })
    f.script(defaultLogin)
    const response = await f.host.response(
      f.first,
      429,
      f.input,
      fiveHourRefusal(),
    )
    // Routing's word counts once; the second refusal then ends the turn.
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    expectContinue(f, { limit_window: 'five_hour' }, [defaultLogin])
    expect(f.overrides()).toEqual([])
    f.script(defaultLogin)
    const again = await f.host.response(
      await f.send(),
      429,
      f.input,
      fiveHourRefusal(),
    )
    expect(await f.retry(2)).toEqual({ retry: false })
    expect([response.status, again.status]).toEqual([429, 429])
    expect(f.overrides()).toHaveLength(1)
    expect(f.relay.shouldReport(f.input.sessionID)).toBe(false)
    expect(f.authorize).toHaveBeenCalledTimes(2)
  })

  test.each(['hold', 'migrate', 'refuse'] as const)(
    'row A main-first with an unnamed scope takes the local %s path without continue',
    async (localDecision) => {
      const interval = localDecision === 'hold' ? 5_000 : 3_600_000
      const f = await provedRetry({
        mode: 'main-first',
        single: localDecision === 'refuse',
        quotaFor: (id, now) =>
          id === 'main'
            ? {
                checkedAt: now,
                scoped: [
                  {
                    id: 'claude-weekly-scoped-unmapped',
                    modelId: 'claude/sonnet/5',
                    modelName: 'Claude Sonnet 5',
                    title: 'Weekly quota',
                    usedPercent: 100,
                    remainingPercent: 0,
                    checkedAt: now,
                    resetsAt: new Date(now + interval).toISOString(),
                  },
                ],
              }
            : undefined,
      })
      f.warm()
      f.readQuota()
      await f.host.response(f.first, 429, f.input)
      if (localDecision === 'refuse') {
        expect(await f.retry()).toEqual({ retry: false })
        expect(f.asks).toHaveLength(1)
        expect(f.overrides()).toHaveLength(1)
        expect(f.authorize).toHaveBeenCalledTimes(1)
        return
      }
      expect(await f.retry()).toEqual({
        retry: true,
        delay:
          localDecision === 'hold'
            ? stickyRetryAfterWithJitter(f.input.sessionID, 5) * 1000
            : 0,
      })
      expect(f.asks).toHaveLength(localDecision === 'hold' ? 1 : 2)
      if (localDecision === 'hold') {
        expect(f.account()).toBe('main')
        expect(f.authorize).toHaveBeenCalledTimes(1)
      } else {
        expect(f.asks[1]?.mode).not.toBe('continue')
        expect(f.asks[1]?.candidates).toMatchObject({ accounts: [workLogin] })
        expect(f.asks[1]?.warm_credential).toBeUndefined()
        const hostRequestId = f.choose.mock.calls.at(-1)?.[1]
        expect(hostRequestId).toEqual(expect.any(String))
        expect(
          f.debug.mock.calls.filter(
            ([, message]) => message === 'Skipping continue after HTTP 429',
          ),
        ).toEqual([
          [
            'routing',
            'Skipping continue after HTTP 429',
            {
              code: 'window_unnamed',
              sessionID: f.input.sessionID,
              hostRequestId,
            },
          ],
        ])
        expect((await f.send()).headers.get('authorization')).toBe(
          'Bearer sk-ant-oat01-oauth:anthropic:work',
        )
      }
    },
  )

  test.each([
    'unoffered',
    'confirmedBlocker',
    'blockerFor',
    'hold on another login',
  ] as const)(
    'row A sticky-balanced judges a continue answer naming another login (%s)',
    async (reason) => {
      const f = await provedRetry({
        unavailableSpare: reason === 'unoffered',
        quotaFor:
          reason === 'blockerFor'
            ? (id, now) =>
                id !== 'main'
                  ? {
                      checkedAt: now,
                      five_hour: {
                        usedPercent: 100,
                        remainingPercent: 0,
                        checkedAt: now,
                      },
                      seven_day: {
                        usedPercent: 0,
                        remainingPercent: 100,
                        checkedAt: now,
                      },
                    }
                  : undefined
            : undefined,
      })
      if (reason === 'confirmedBlocker') {
        const other = { ...f.input, sessionID: 'ses_other_routing_refusal' }
        f.script(workLogin)
        const prior = await f.host.send(other)
        await f.host.response(
          prior,
          429,
          other,
          fiveHourRefusal(f.now + 30_000),
        )
        f.asks.splice(1)
      }
      f.warm()
      f.readQuota()
      if (reason === 'unoffered') f.scriptSpareAfterItSignsIn()
      else
        f.script(
          reason === 'hold on another login'
            ? { ...workLogin, hold: { retry_after_ms: 500 } }
            : workLogin,
        )
      const reset = f.now + 5_000
      await f.host.response(f.first, 429, f.input, fiveHourRefusal(reset))
      if (reason === 'confirmedBlocker' || reason === 'blockerFor') {
        // Routing knows the used-up limits of the login it names.
        expect(await f.retry()).toEqual({ retry: true, delay: 0 })
        expect(f.overrides()).toEqual([])
        expect((await f.send()).headers.get('authorization')).toBe(
          'Bearer sk-ant-oat01-oauth:anthropic:work',
        )
        return
      }
      expect(await f.retry()).toEqual({
        retry: true,
        delay: stickyRetryAfterWithJitter(f.input.sessionID, 5) * 1000,
      })
      expectContinue(f, { limit_window: 'five_hour', resets_at_ms: reset })
      expect(f.overrides()).toHaveLength(1)
      // The wire decoder rejects an unoffered pair before the relay can admit it.
      expect(f.relay.shouldReport(f.input.sessionID)).toBe(
        reason === 'unoffered',
      )
      expect(
        f.relay.admitted(f.input.sessionID, {
          accountIdentity:
            reason === 'unoffered' ? changedIdentity : fallbackIdentity,
          credentialId:
            reason === 'unoffered'
              ? spareLogin.credential_id
              : workLogin.credential_id,
        }),
      ).toBe(false)
      expect(f.account()).toBe('main')
      expect((await f.send()).headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-oauth:anthropic',
      )
    },
  )

  test('row A main-first accepts an offered login the host previously refused', async () => {
    const f = await provedRetry({ mode: 'main-first', spare: true })
    const reset = f.now + 5_000
    f.script(workLogin)
    await f.host.response(f.first, 429, f.input, fiveHourRefusal(reset))
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    const next = await f.send()
    expect(next.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
    setSystemTime(reset + 1_000)
    f.clock.advance(6_000)
    f.script(defaultLogin)
    await f.host.response(next, 429, f.input, fiveHourRefusal())
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    expect(f.asks).toHaveLength(3)
    expect(f.asks[2]).toMatchObject({
      mode: 'continue',
      candidates: {
        accounts: expect.arrayContaining([defaultLogin, workLogin, spareLogin]),
      },
      warm_credential: workLogin.credential_id,
      exhausted: {
        account: workLogin.account_id,
        credential_id: workLogin.credential_id,
        limit_window: 'five_hour',
      },
    })
    expect(f.overrides()).toEqual([])
    expect(f.relay.shouldReport(f.input.sessionID)).toBe(true)
    expect((await f.send()).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic',
    )
  })
  function capacityFull(resetsAtMs: number, reason?: string) {
    return {
      refused: { code: 'concurrency_full', resets_at_ms: resetsAtMs, reason },
    }
  }

  test('OC2 sends the login selected from a refreshed routing offer', async () => {
    const f = await vaultWithFallback()
    f.setState(workLogin.credential_id, 'needs_reauth')
    await f.runtime.vault.refresh()
    // Advance for the retry pause, not for the deadline racing the offer read.
    const clock = capacityClock([1_000])
    const native = source(f.runtime, f.paths, cleanups, clock)
    const host = await retryHost(native)
    const requests: Record<string, unknown>[] = []
    const reports: unknown[] = []
    const billing = captureBillingReports()
    bridge(
      async (request) => {
        requests.push(request)
        if (requests.length === 1) {
          f.setState(workLogin.credential_id, 'active')
          await f.runtime.vault.refresh()
          return selectionUnavailable(1)
        }
        return { ...workLogin, paid_credits: true }
      },
      (report) => {
        reports.push(report)
        billing.record(report as Record<string, unknown>)
      },
    )

    const sent = await host.send()
    expect(requests).toHaveLength(2)
    expect(requests.map((request) => request.step)).toEqual(['main', 'main'])
    expect(requests.map((request) => request.paid_credits)).toEqual([
      true,
      true,
    ])
    expectOffers(requests[0], [defaultLogin])
    expectOffers(requests[1], [defaultLogin, workLogin])
    expect(requests[1]?.request_id).not.toBe(requests[0]?.request_id)
    expect(sent.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
    await host.response(sent, 200)
    expect(await sendReports(reports)).toEqual([
      expect.objectContaining({
        ...workLogin,
        outcome: 'served',
        request_id: requests[1]?.request_id,
      }),
    ])
    expect(await billing.waitForCount(1)).toEqual([
      expect.objectContaining({ ...workLogin, paid_credits: true }),
    ])
  })

  test('OC2 waits for capacity before serving on the selected vault account', async () => {
    const f = await vaultWithFallback()
    const clock = capacityClock()
    const native = source(f.runtime, f.paths, cleanups, clock)
    const host = await retryHost(native)
    const requests: Record<string, unknown>[] = []
    bridge((request) => {
      requests.push(request)
      if (!request.waits_for_capacity)
        return { refused: { code: 'account_selection_final' } }
      if (requests.length === 1) return capacityFull(clock.now() + 237_000)
      return {
        account_id: fallbackIdentity,
        credential_id: 'oauth:anthropic:work',
      }
    })

    const request = await host.send()
    expect(request.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual(requests[0])
    expect(clock.sleep).toHaveBeenCalledTimes(1)
    expect((await host.response(request, 200)).ok).toBe(true)
  })

  test('OC2 makes a first-choice routing ask after a 401 proves sign-in loss', async () => {
    const f = await vaultLoginRefusalHost('main-first', true)
    const first = await f.host.send()
    f.refuse()
    await f.host.response(first, 401)
    expect(await f.host.retry(false)).toEqual({ retry: true, delay: 0 })
    expectOffers(f.requests[1], [workLogin])
    expect(f.requests[1]?.waits_for_selection).toBe(true)
    expect(f.requests[1]?.paid_credits).toBe(true)
    expect(f.requests[1]?.request_id).not.toBe(f.requests[0]?.request_id)
  })

  test.each(['capacity', 'spend_limit'] as const)(
    'OC2 surfaces a shared %s refusal after a proved vault 401',
    async (refusal) => {
      const clock = capacityClock([30_000])
      setSystemTime(new Date(clock.now()))
      cleanups.push(() => setSystemTime())
      const f = await vaultLoginRefusalHost('main-first', true, false, false, {
        routingWaitClock: clock,
        routingAnswer: (_request, ask) => {
          if (ask === 1) {
            clock.advance(210_000)
            setSystemTime(new Date(clock.now()))
            return defaultLogin
          }
          if (ask > 2) return workLogin
          return refusal === 'capacity'
            ? capacityFull(clock.now() + 30_000)
            : {
                refused: {
                  code: 'account_selection_final',
                  routing_code: refusal,
                },
              }
        },
      })
      const first = await f.host.send()
      f.refuse()
      await f.host.response(first, 401)
      await expect(f.host.retry(false)).rejects.toMatchObject(
        refusal === 'capacity'
          ? { code: 'concurrency_full', message: capacityRefusalText }
          : { code: 'account_selection_final', routingCode: refusal },
      )
      expect(f.requests).toHaveLength(2)
      expect(clock.sleep).not.toHaveBeenCalled()
      expect(f.gets).toEqual([f.main, f.main])
    },
  )

  test('OC2 leaves all earlier sends out of the offer after a proved vault 401', async () => {
    const f = await provedRetry({ spare: true })
    f.script(workLogin)
    await f.host.response(f.first, 429, f.input)
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    const work = await f.send()
    expect(work.headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${workLogin.credential_id}`,
    )
    const get = f.fixture.client.getScoped
    f.fixture.client.getScoped = async (input) => {
      if (input.credentialId === workLogin.credential_id)
        throw new ClaustrumCredentialError(
          'needs_reauth',
          'auth_required',
          'reauth',
        )
      return get(input)
    }
    f.script(spareLogin)
    await f.host.response(work, 401, f.input)
    expect(await f.retry(2)).toEqual({ retry: true, delay: 0 })
    expectOffers(f.asks.at(-1), [spareLogin])
  })

  test.each(['spend_limit', 'run_ended'] as const)(
    'OC2 respects a shared %s refusal after a lost sign-in',
    async (routingCode) => {
      const f = await vaultLoginRefusalHost('main-first', true, false, false, {
        routingAnswer: (_request, ask) =>
          ask === 1
            ? defaultLogin
            : {
                refused: {
                  code: 'account_selection_final',
                  routing_code: routingCode,
                },
              },
      })
      f.refuse()
      await expect(f.host.send()).rejects.toMatchObject({
        code: 'account_selection_final',
        routingCode,
        message: 'Shared routing refused an account for this request.',
      })
      expect(f.gets).toEqual([f.main])
      expectOffers(f.requests[1], [workLogin])
      expect(f.requests[1]?.paid_credits).toBe(true)
    },
  )

  test.each([20_000, 30_000])(
    'OC2 keeps the original routing wait budget after sign-in loss (busy for %s ms)',
    async (busyFor) => {
      const clock = capacityClock([busyFor])
      setSystemTime(new Date(clock.now()))
      cleanups.push(() => setSystemTime())
      const f = await vaultLoginRefusalHost('main-first', true, false, false, {
        routingWaitClock: clock,
        routingAnswer: (_request, ask) => {
          if (ask === 1) {
            clock.advance(210_000)
            setSystemTime(new Date(clock.now()))
            return defaultLogin
          }
          return ask === 2 ? capacityFull(clock.now() + busyFor) : workLogin
        },
      })
      f.refuse()
      if (busyFor === 20_000) {
        expect((await f.host.send()).headers.get('authorization')).toBe(
          `Bearer sk-ant-oat01-${f.work}`,
        )
        expect(f.requests).toHaveLength(3)
        expect(f.requests[2]).toEqual(f.requests[1])
        expect(clock.sleep.mock.calls.map(([ms]) => ms)).toContain(busyFor)
        expect(f.gets).toEqual([f.main, f.work])
      } else {
        await expect(f.host.send()).rejects.toMatchObject({
          code: 'concurrency_full',
          message: capacityRefusalText,
        })
        expect(f.requests).toHaveLength(2)
        expect(clock.sleep).not.toHaveBeenCalled()
        expect(f.gets).toEqual([f.main])
      }
    },
  )

  test('OC2 does not pick locally while routing is silent after a lost sign-in', async () => {
    const pauses = [5_000, 1_000]
    const clock = capacityClock(pauses)
    const f = await vaultLoginRefusalHost('main-first', true, false, false, {
      routingWaitClock: clock,
      routingAnswer: (request, ask) => {
        if (ask === 1) return defaultLogin
        if (!request.waits_for_selection || f.gets.length !== 1)
          return { refused: { code: 'account_selection_final' } }
        return ask === 2
          ? selectionUnavailable(5)
          : ask === 3
            ? null
            : workLogin
      },
    })
    f.refuse()
    expect((await f.host.send()).headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${f.work}`,
    )
    expect(f.requests).toHaveLength(4)
    expect(f.requests[1]?.waits_for_selection).toBe(true)
    expect(f.requests.slice(1)).toEqual(Array(3).fill(f.requests[1]))
    expect(pauses).toEqual([])
    expect(f.gets).toEqual([f.main, f.work])
  })

  test.each([
    ['inside the final RPC window', 237_501] as const,
    ['beyond the capacity budget', 240_001] as const,
  ])(
    'OC2 stops without another capacity ask when the reset is %s',
    async (_case, interval) => {
      const f = await vaultWithFallback()
      const clock = capacityClock()
      const native = source(f.runtime, f.paths, cleanups, clock)
      const authorize = spyOn(native, 'authorizeAccount')
      const host = await retryHost(native)
      const reset = clock.now() + interval
      let asks = 0
      bridge(() => (++asks === 1 ? capacityFull(reset) : null))

      await expect(host.send()).rejects.toMatchObject({
        code: 'concurrency_full',
        message: capacityRefusalText,
        resetsAtMs: reset,
      })
      expect(asks).toBe(1)
      expect(clock.sleep).not.toHaveBeenCalled()
      expect(authorize).not.toHaveBeenCalled()
    },
  )

  test('OC2 stops at the capacity bound after the last routing ask settles', async () => {
    const f = await vaultWithFallback()
    const clock = capacityClock()
    const native = source(f.runtime, f.paths, cleanups, clock)
    const authorize = spyOn(native, 'authorizeAccount')
    const host = await retryHost(native)
    const opened = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<undefined>()
    const asks: number[] = []
    const start = clock.now()
    let pending = false
    let returned = false
    bridge(async (_request, { deadlineMs }) => {
      expect(deadlineMs).toBe(2_000)
      asks.push(clock.now() - start)
      if (asks.length === 1) return capacityFull(start + 237_500)
      pending = true
      opened.resolve()
      try {
        return await answer.promise
      } finally {
        pending = false
      }
    })

    const send = host.send().finally(() => {
      returned = true
    })
    void send.catch(() => {})
    await Promise.race([opened.promise, send])
    clock.advance(2_500)
    expect(returned).toBe(false)
    expect(pending).toBe(true)
    answer.resolve(undefined)
    await expect(send).rejects.toMatchObject({
      code: 'concurrency_full',
      message: capacityRefusalText,
    })
    expect(asks).toEqual([0, 237_500])
    expect(pending).toBe(false)
    expect(authorize).not.toHaveBeenCalled()
  })

  test('aborting an OC2 capacity sleep stops without another routing ask', async () => {
    const f = await vaultWithFallback()
    const clock = capacityClock()
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const native = source(f.runtime, f.paths, cleanups, {
      ...clock,
      sleep: (_ms, signal) =>
        new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          })
          started.resolve()
        }),
    })
    const host = await retryHost(native)
    let asks = 0
    bridge(() => {
      asks++
      return capacityFull(clock.now() + 60_000)
    })
    const send = host.send(scope, undefined, {}, controller.signal)
    void send.catch(() => {})
    await Promise.race([started.promise, send])
    controller.abort()
    await expect(send).rejects.toMatchObject({ name: 'AbortError' })
    expect(asks).toBe(1)
  })

  function selectionUnavailable(retryAfterSecs: number) {
    return {
      refused: {
        code: 'account_selection_refused',
        routing_code: 'account_selection_unavailable',
        retry_after_secs: retryAfterSecs,
      },
    }
  }

  test('OC2 waits for routing to select an account for an unpinned run and never sends on its own choice meanwhile', async () => {
    const f = await vaultWithFallback()
    const pauses = [5_000, 5_000, 1_000, 1_000]
    const clock = capacityClock(pauses)
    const native = source(f.runtime, f.paths, cleanups, clock)
    const authorize = spyOn(native, 'authorizeAccount')
    const host = await retryHost(native)
    const requests: Record<string, unknown>[] = []
    const workAnswer = {
      account_id: fallbackIdentity,
      credential_id: 'oauth:anthropic:work',
    }
    bridge((request) => {
      requests.push(request)
      if (requests.length > 4) return workAnswer
      expect(authorize).not.toHaveBeenCalled()
      // Two refusals, then silence: the plugin must still not use its own
      // login, which would be the default account here.
      return requests.length <= 2 ? selectionUnavailable(5) : null
    })

    const first = await host.send()
    expect(first.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
    expect(requests).toHaveLength(5)
    expect(requests[0]?.waits_for_selection).toBe(true)
    expect(requests).toEqual(Array(requests.length).fill(requests[0]))
    expect(pauses).toEqual([])
    expect((await host.response(first, 200)).ok).toBe(true)

    // The session now has a pinned account, so its next ask does not wait.
    await host.send()
    expect(requests).toHaveLength(6)
    expect(requests[5]).not.toHaveProperty('waits_for_selection')
  }, 15_000)

  test.each(['sleep woke late', 'choice arrived late'] as const)(
    'OC2 stops selection when the %s',
    async (outcome) => {
      const f = await vaultWithFallback()
      const clock = capacityClock([5_000])
      if (outcome === 'sleep woke late')
        clock.sleep.mockImplementationOnce(async () => clock.advance(240_001))
      const native = source(f.runtime, f.paths, cleanups, clock)
      const authorize = spyOn(native, 'authorizeAccount')
      const host = await retryHost(native)
      let asks = 0
      bridge(() => {
        if (++asks === 1) return selectionUnavailable(5)
        if (outcome === 'choice arrived late') clock.advance(240_001)
        return {
          account_id: fallbackIdentity,
          credential_id: 'oauth:anthropic:work',
        }
      })

      await expect(host.send()).rejects.toMatchObject({
        message: core.SELECTION_WAIT_ENDED_MESSAGE,
      })
      expect(asks).toBe(outcome === 'sleep woke late' ? 1 : 2)
      expect(authorize).not.toHaveBeenCalled()
    },
  )

  test('OC2 ends an unanswered selection wait at its four-minute bound with the shared message', async () => {
    const f = await vaultWithFallback()
    const clock = capacityClock(Array(7).fill(30_000))
    const native = source(f.runtime, f.paths, cleanups, clock)
    const authorize = spyOn(native, 'authorizeAccount')
    const host = await retryHost(native)
    const start = clock.now()
    let asks = 0
    bridge(() => {
      asks++
      return selectionUnavailable(30)
    })

    const error = await host.send().then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe(core.SELECTION_WAIT_ENDED_MESSAGE)
    expect(asks).toBeGreaterThan(1)
    expect(clock.now() - start).toBeLessThanOrEqual(240_000)
    expect(authorize).not.toHaveBeenCalled()
  })

  test('OC2 ends the turn with the shared sign-in message when routing needs a new sign-in', async () => {
    const f = await vaultWithFallback()
    const clock = capacityClock()
    const native = source(f.runtime, f.paths, cleanups, clock)
    const authorize = spyOn(native, 'authorizeAccount')
    const host = await retryHost(native)
    bridge(() => ({
      refused: {
        code: 'account_selection_final',
        routing_code: 'auth_required',
      },
    }))

    const error = await host.send().then(
      () => undefined,
      (error: unknown) => error,
    )
    expect((error as Error | undefined)?.message).toBe(
      core.SIGN_IN_REQUIRED_MESSAGE,
    )
    expect(authorize).not.toHaveBeenCalled()
  })

  test('aborting an OC2 capacity wait cancels the in-flight routing ask', async () => {
    const f = await vaultWithFallback()
    const clock = capacityClock()
    const native = source(f.runtime, f.paths, cleanups, clock)
    const host = await retryHost(native)
    const controller = new AbortController()
    const reason = new Error('host cancelled the request')
    const opened = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<undefined>()
    let asks = 0
    let bridgeAbortReason: unknown
    bridge((_request, { signal }) => {
      if (++asks === 1) return capacityFull(clock.now() + 1_000)
      signal?.addEventListener(
        'abort',
        () => {
          bridgeAbortReason = signal.reason
          answer.resolve(undefined)
        },
        { once: true },
      )
      opened.resolve()
      return answer.promise
    })

    const send = host.send(scope, undefined, {}, controller.signal)
    void send.catch(() => {})
    try {
      await Promise.race([opened.promise, send])
      controller.abort(reason)
      expect(bridgeAbortReason).toBe(reason)
      await expect(send).rejects.toBe(reason)
      expect(asks).toBe(2)
    } finally {
      answer.resolve(undefined)
      await send.catch(() => {})
    }
  })

  test('OC2 retry-phase selection waits for capacity like the first ask', async () => {
    const f = await vaultWithFallback()
    const clock = capacityClock([60_000])
    const native = source(f.runtime, f.paths, cleanups, clock)
    let asks = 0
    bridge(() =>
      ++asks === 1 ? capacityFull(clock.now() + 60_000) : workLogin,
    )

    await expect(
      native.chooseAccount({
        ...scope,
        phase: 'retry',
        rerouteFrom: {
          accountId: 'main',
          limit: { status: 429, reason: 'provider-429' },
        },
      }),
    ).resolves.toStartWith(vaultRouteId(workLogin.credential_id))
    expect(asks).toBe(2)
  })

  describe('a wait after a refusal, in the middle of a task', () => {
    const pauses = () => Array<number>(4).fill(5_000)
    const usedUp = (_id: string, now: number) => {
      const spent = {
        usedPercent: 100,
        remainingPercent: 0,
        checkedAt: now,
        resetsAt: new Date(now + 3_600_000).toISOString(),
      }
      return {
        source: 'poll' as const,
        checkedAt: now,
        five_hour: spent,
        seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt: now },
      }
    }
    const full = (f: Awaited<ReturnType<typeof provedRetry>>) => () =>
      capacityFull(f.clock.now() + 5_000, 'saved_reset')
    const refuse = (
      f: Awaited<ReturnType<typeof provedRetry>>,
      request = f.first,
      resetIn = 3_600_000,
    ) =>
      f.host.response(request, 429, f.input, {
        ...fiveHourRefusal(f.now + resetIn),
      })

    test.each([
      ['a far reset', 3_600_000, undefined],
      ['a reset the local rule would wait for', 120_000, 'max'],
    ] as const)(
      'sends again at once on the same account after three questions (%s)',
      async (_case, resetIn, maxSameAccountWait) => {
        const f = await provedRetry({
          pauses: pauses(),
          quotaFor: usedUp,
          maxSameAccountWait,
        })
        f.warm()
        f.readQuota()
        await refuse(f, f.first, resetIn)
        f.scriptAll([full(f), full(f), full(f), defaultLogin])
        expect(await f.retry()).toEqual({ retry: true, delay: 0 })
        const questions = f.asks.slice(1)
        expect(questions).toHaveLength(4)
        // The same question each time, offering used-up accounts too.
        expect(questions).toEqual(Array(4).fill(questions[0]))
        expect(questions[0]?.mode).toBe('continue')
        expectOffers(questions[0], [defaultLogin, workLogin])
        expect(f.authorize).toHaveBeenCalledTimes(1)

        const again = await f.send()
        expect(again.headers.get('authorization')).toBe(
          f.first.headers.get('authorization'),
        )
        expect(f.asks).toHaveLength(5)
        await f.host.response(again, 200, f.input)
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(f.reports).toContainEqual(
          expect.objectContaining({
            outcome: 'served',
            ...defaultLogin,
            request_id: questions[0]?.request_id,
          }),
        )
        expect(
          f.reports.filter(
            (report) => (report as { kind?: string }).kind === 'wait',
          ),
        ).toEqual([
          expect.objectContaining({
            phase: 'start',
            reason: 'account_limit',
            message: core.SAVED_RESET_WAIT_MESSAGE,
          }),
          expect.objectContaining({ phase: 'end', outcome: 'resumed' }),
        ])
        expect(f.overrides()).toEqual([])
      },
    )

    test('sends on another account despite its confirmed refusal and its reading at 100%', async () => {
      const f = await provedRetry({ pauses: pauses(), quotaFor: usedUp })
      f.readQuota()
      await refuse(f)
      f.script(workLogin)
      // The reading at 100% keeps work out until routing says it was reset.
      f.scriptAll([full(f), workLogin])
      expect(await f.retry()).toEqual({ retry: true, delay: 0 })
      const work = await f.send()
      expect(work.headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${workLogin.credential_id}`,
      )
      await refuse(f, work)
      // The first account was refused by this very request.
      f.scriptAll([full(f), full(f), full(f), defaultLogin])
      expect(await f.retry(2)).toEqual({ retry: true, delay: 0 })
      const again = await f.send()
      expect(again.headers.get('authorization')).toBe(
        f.first.headers.get('authorization'),
      )
      expect((await f.host.response(again, 200, f.input)).ok).toBe(true)
      expect(f.overrides()).toEqual([])
    })

    test('takes an account back once per request; its next refusal follows the usual rules', async () => {
      const f = await provedRetry({ pauses: pauses(), quotaFor: usedUp })
      f.readQuota()
      await refuse(f)
      f.scriptAll([full(f), defaultLogin])
      expect(await f.retry()).toEqual({ retry: true, delay: 0 })
      await refuse(f, await f.send())
      f.scriptAll([full(f), defaultLogin])
      const decision = await f.retry(2).catch((error: unknown) => error)
      expect(decision).not.toEqual({ retry: true, delay: 0 })
      expect(f.authorize).toHaveBeenCalledTimes(2)
    })

    test.each([
      ['the refused account', defaultLogin],
      ['another account', workLogin],
    ] as const)(
      "routing's answer after a wait counts although another session's refusal of %s arrived meanwhile",
      async (_case, login) => {
        const f = await provedRetry({ pauses: pauses(), spare: true })
        const other = { ...f.input, sessionID: 'ses_other_wait' }
        f.script(login)
        const busy = await f.host.send(other)
        await refuse(f)
        f.scriptAll([
          full(f),
          async () => {
            setSystemTime(new Date(f.now + 1_000))
            await f.host.response(busy, 429, other, {
              ...fiveHourRefusal(f.now + 3_600_000),
            })
            return login
          },
        ])
        expect(await f.retry()).toEqual({ retry: true, delay: 0 })
        expect((await f.send()).headers.get('authorization')).toBe(
          `Bearer sk-ant-oat01-${login.credential_id}`,
        )
        expect(f.overrides()).toEqual([])
      },
    )

    test('an account that was signed out during the wait is not used', async () => {
      const f = await provedRetry({ pauses: pauses(), spare: true })
      await refuse(f)
      f.scriptAll([
        full(f),
        async () => {
          f.fixture.setState(workLogin.credential_id, 'needs_reauth')
          await f.fixture.runtime.vault.refresh()
          return workLogin
        },
      ])
      expect(await f.retry()).toEqual({ retry: true, delay: 0 })
      expect((await f.send()).headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${spareLogin.credential_id}`,
      )
      expect(f.overrides()).toHaveLength(1)
    })

    test('the next request of the session does not pass a limit because of an earlier wait', async () => {
      const f = await provedRetry({
        pauses: pauses(),
        useExtraUsage: true,
        quotaFor: (id, now) => ({
          ...usedUp(id, now),
          five_hour: { usedPercent: 1, remainingPercent: 99, checkedAt: now },
          extraUsage: {
            used: { currency: 'USD', exponent: 2, amountMinor: 1000 },
            limit: { currency: 'USD', exponent: 2, amountMinor: 1000 },
            exhausted: true,
          },
        }),
      })
      f.readQuota()
      await refuse(f)
      f.scriptAll([full(f), defaultLogin])
      expect(await f.retry()).toEqual({ retry: true, delay: 0 })
      await f.host.response(await f.send(), 200, f.input)
      const other = { ...f.input, sessionID: 'ses_other_wait' }
      f.script(defaultLogin)
      await f.host.response(await f.host.send(other), 429, other, {
        ...fiveHourRefusal(f.now + 3_600_000),
        'anthropic-ratelimit-unified-overage-status': 'rejected',
      })
      f.script(defaultLogin)
      expect((await f.send()).headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${workLogin.credential_id}`,
      )
      expect(f.overrides()).toHaveLength(1)
    })

    test.each([false, true])(
      'an account whose extra usage was refused serves after the wait, and serves the next step (budget spent: %p)',
      async (exhausted) => {
        const money = { currency: 'USD', exponent: 2 }
        let served = false
        const f = await provedRetry({
          pauses: pauses(),
          useExtraUsage: true,
          single: true,
          quotaFor: (id, now) => {
            const checkedAt = Date.now()
            const open = { usedPercent: 1, remainingPercent: 99, checkedAt }
            return {
              ...usedUp(id, now),
              checkedAt,
              ...(served && { five_hour: open }),
              seven_day: open,
              extraUsage: {
                used: { ...money, amountMinor: exhausted ? 1000 : 100 },
                limit: { ...money, amountMinor: 1000 },
                exhausted,
              },
            }
          },
        })
        f.readQuota()
        await f.host.response(f.first, 429, f.input, {
          ...fiveHourRefusal(f.now + 3_600_000),
          'anthropic-ratelimit-unified-overage-status': 'rejected',
        })
        f.scriptAll([full(f), defaultLogin])
        expect(await f.retry()).toEqual({ retry: true, delay: 0 })
        const again = await f.send()
        expect(again.headers.get('authorization')).toBe(
          f.first.headers.get('authorization'),
        )
        setSystemTime(new Date(f.now + 1_000))
        served = true
        await f.host.response(again, 200, f.input)
        f.script(defaultLogin)
        const next = await f.send()
        expect(next.headers.get('authorization')).toBe(
          f.first.headers.get('authorization'),
        )
        expect(f.overrides()).toEqual([])
      },
    )

    /** A task that Claude already bills as extra usage, up to its next send. */
    const onExtraUsage = async (
      options: Parameters<typeof provedRetry>[0] = {},
    ) => {
      const money = { currency: 'USD', exponent: 2 }
      const f = await provedRetry({
        pauses: pauses(),
        useExtraUsage: true,
        ...options,
        quotaFor: (id, now) => ({
          ...usedUp(id, now),
          extraUsage: {
            used: { ...money, amountMinor: 100 },
            limit: { ...money, amountMinor: 1000 },
            exhausted: false,
          },
        }),
      })
      f.readQuota()
      await f.host.response(f.first, 200, f.input)
      f.script(defaultLogin)
      const paid = await f.send()
      expect(paid.headers.get('authorization')).toBe(
        f.first.headers.get('authorization'),
      )
      return { ...f, paid, answered: f.asks.length }
    }
    const budgetSpent = {
      'naming the included limit': (now: number) => ({
        ...fiveHourRefusal(now + 3_600_000),
        'anthropic-ratelimit-unified-overage-status': 'rejected',
      }),
      'naming only extra usage': () => ({
        'anthropic-ratelimit-unified-status': 'rejected',
        'anthropic-ratelimit-unified-overage-status': 'rejected',
        'retry-after': '3600',
      }),
    }

    for (const single of [true, false])
      for (const [refusal, headers] of Object.entries(budgetSpent))
        test(`a task on extra usage waits when its budget ends (refusal ${refusal}, one account: ${single})`, async () => {
          const f = await onExtraUsage({ single })
          await f.host.response(f.paid, 429, f.input, headers(f.now))
          f.scriptAll([full(f), full(f), defaultLogin])
          expect(await f.retry()).toEqual({ retry: true, delay: 0 })
          const questions = f.asks.slice(f.answered)
          expect(questions).toEqual(Array(3).fill(questions[0]))
          expect(questions[0]).toMatchObject({
            mode: 'continue',
            exhausted: {
              account: defaultLogin.account_id,
              limit_window: 'five_hour',
              resets_at_ms: f.now + 3_600_000,
            },
          })
          expectOffers(
            questions[0],
            single ? [defaultLogin] : [defaultLogin, workLogin],
          )
          const again = await f.send()
          expect(again.headers.get('authorization')).toBe(
            f.first.headers.get('authorization'),
          )
          // Refused again, the account is not taken back a second time.
          await refuse(f, again)
          f.scriptAll([full(f), defaultLogin])
          const next = await f.retry(2).catch((error: unknown) => error)
          if (single) {
            expect(next).not.toEqual({ retry: true, delay: 0 })
            return
          }
          expect(next).toEqual({ retry: true, delay: 0 })
          expect((await f.send()).headers.get('authorization')).toBe(
            `Bearer sk-ant-oat01-${workLogin.credential_id}`,
          )
        })

    test('a task on extra usage does not go on without a wait on the account whose budget ended', async () => {
      const f = await onExtraUsage()
      await f.host.response(
        f.paid,
        429,
        f.input,
        budgetSpent['naming only extra usage'](),
      )
      f.script(defaultLogin)
      expect(await f.retry()).toEqual({ retry: true, delay: 0 })
      expect((await f.send()).headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${workLogin.credential_id}`,
      )
      expect(f.overrides()).toHaveLength(1)
    })

    test('a task on extra usage ends as before when routing is silent', async () => {
      const f = await onExtraUsage({ single: true })
      await f.host.response(
        f.paid,
        429,
        f.input,
        budgetSpent['naming the included limit'](f.now),
      )
      f.noAnswer()
      expect(await f.retry()).toEqual({ retry: false })
    })

    test.each(['sticky-balanced', 'main-first'] as const)(
      'the refused account that routing names again at once is used, once per request (%s)',
      async (mode) => {
        const f = await provedRetry({ mode, pauses: pauses() })
        await refuse(f)
        f.script(defaultLogin)
        expect(await f.retry()).toEqual({ retry: true, delay: 0 })
        const again = await f.send()
        expect(again.headers.get('authorization')).toBe(
          f.first.headers.get('authorization'),
        )
        expect(f.overrides()).toEqual([])
        await refuse(f, again)
        f.script(defaultLogin)
        expect(await f.retry(2)).toEqual({ retry: true, delay: 0 })
        expect((await f.send()).headers.get('authorization')).toBe(
          `Bearer sk-ant-oat01-${workLogin.credential_id}`,
        )
        expect(f.overrides()).toHaveLength(1)
      },
    )

    test('an account that refused another session is used when routing names it, but not after a refusal of extra usage', async () => {
      const f = await provedRetry({
        useExtraUsage: true,
        quotaFor: (id, now) => ({
          ...usedUp(id, now),
          five_hour: { usedPercent: 1, remainingPercent: 99, checkedAt: now },
          extraUsage: {
            used: { currency: 'USD', exponent: 2, amountMinor: 1000 },
            limit: { currency: 'USD', exponent: 2, amountMinor: 1000 },
            exhausted: true,
          },
        }),
      })
      f.readQuota()
      await refuse(f)
      const send = (sessionID: string) => {
        f.script(defaultLogin)
        return f.host.send({ ...f.input, sessionID })
      }
      const other = { ...f.input, sessionID: 'ses_named_one' }
      const named = await send(other.sessionID)
      expect(named.headers.get('authorization')).toBe(
        f.first.headers.get('authorization'),
      )
      expect(f.overrides()).toEqual([])
      await f.host.response(named, 429, other, {
        ...fiveHourRefusal(f.now + 3_600_000),
        'anthropic-ratelimit-unified-overage-status': 'rejected',
      })
      expect(
        (await send('ses_named_two')).headers.get('authorization'),
      ).not.toBe(f.first.headers.get('authorization'))
      expect(f.overrides()).toHaveLength(1)
    })

    test("a delay that Claude asked for without naming a limit is waited out after routing's wait", async () => {
      const f = await provedRetry({ pauses: pauses() })
      await f.host.response(f.first, 429, f.input, { 'retry-after': '30' })
      f.scriptAll([
        () => capacityFull(f.clock.now() + 5_000),
        () => {
          setSystemTime(new Date(f.now + 5_000))
          return defaultLogin
        },
      ])
      // Five of the thirty seconds have passed during the wait.
      expect(await f.retry()).toEqual({ retry: true, delay: 25_000 })
      expect(f.overrides()).toEqual([])
    })

    const endings = {
      'the user stops the run': (f) => f.host.interruptRun(),
      'the session is deleted': (f) =>
        f.host.installation.forgetSession(f.input.sessionID),
      'the plugin is reloaded': (f) => f.host.installation.dispose(),
    } satisfies Record<
      string,
      (f: Awaited<ReturnType<typeof provedRetry>>) => unknown
    >
    for (const ending of Object.keys(endings) as (keyof typeof endings)[])
      test.each([
        'before the account choice starts',
        'while the accounts are read before the first question',
        'while routing is about to be asked again',
        'while the offer is rebuilt for the next question',
      ] as const)(`stops when ${ending} %s`, async (moment) => {
        const rebuilding =
          moment === 'while the offer is rebuilt for the next question'
        const f = await provedRetry({ pauses: rebuilding ? pauses() : [] })
        await refuse(f)
        const reached = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const holdRead = () => {
          spyOn(f.fixture.runtime, 'read').mockImplementationOnce(
            async (model) => {
              reached.resolve()
              await release.promise
              return f.fixture.runtime.read(model)
            },
          )
        }
        const askedLate = Promise.withResolvers<'asked routing'>()
        let ended = false
        f.scriptAll(
          Array(4).fill(() => {
            if (ended) askedLate.resolve('asked routing')
            else if (rebuilding) holdRead()
            return full(f)()
          }),
        )
        if (moment === 'before the account choice starts')
          f.choose.mockImplementationOnce(async (...args) => {
            reached.resolve()
            await release.promise
            return f.native.chooseAccount(...args)
          })
        if (moment === 'while the accounts are read before the first question')
          holdRead()

        const retry = f.retry().catch((error: unknown) => error)
        if (moment === 'while routing is about to be asked again') {
          while (!f.clock.sleep.mock.calls.length)
            await new Promise<void>((resolve) => setImmediate(resolve))
          reached.resolve()
        }
        await reached.promise
        ended = true
        const asked = f.asks.length
        const done = endings[ending](f)
        release.resolve()
        const outcome = await Promise.race([retry, askedLate.promise])
        if (ending === 'the user stops the run')
          expect(outcome).toEqual({ retry: false })
        // The hook of a deleted session or a disposed plugin only has to end.
        else expect(outcome).not.toBe('asked routing')
        await done
        f.advance(60_000)
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(f.asks).toHaveLength(asked)
        expect(f.authorize).toHaveBeenCalledTimes(1)
        if (ending !== 'the user stops the run') return
        // The next prompt is served at once, by a question of its own.
        f.scriptAll([workLogin])
        expect((await f.send()).headers.get('authorization')).toBe(
          `Bearer sk-ant-oat01-${workLogin.credential_id}`,
        )
        expect(f.asks.at(-1)?.mode).toBeUndefined()
      })

    test('ends the turn once and names the earliest reset when routing gives up', async () => {
      const f = await provedRetry({ pauses: pauses() })
      await refuse(f)
      f.scriptAll([
        full(f),
        full(f),
        { refused: { code: 'account_limit_exhausted' } },
      ])
      const reset = new Date(f.now + 3_600_000).toISOString().slice(11, 16)
      await expect(f.retry()).rejects.toMatchObject({
        code: 'account_limit_exhausted',
        message: `Every Claude account is at its usage limit. The earliest reset is ${reset} UTC (in 60 min).`,
      })
      expect(f.asks).toHaveLength(4)
      expect(f.authorize).toHaveBeenCalledTimes(1)
      expect(f.overrides()).toEqual([])
    })

    test('stops asking and queues nothing when the user stops the run', async () => {
      // No pause passes by itself here: the wait lasts until the stop ends it.
      const f = await provedRetry({ pauses: [] })
      await refuse(f)
      f.script(full(f)())
      const retry = f.retry()
      while (!f.clock.sleep.mock.calls.length)
        await new Promise<void>((resolve) => setImmediate(resolve))
      await f.host.interruptRun()
      expect(await retry).toEqual({ retry: false })
      f.advance(60_000)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(f.asks).toHaveLength(2)
      expect(f.authorize).toHaveBeenCalledTimes(1)
      expect(f.overrides()).toEqual([])
      // The next prompt asks afresh instead of taking a queued retry.
      f.script(workLogin)
      expect((await f.send()).headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${workLogin.credential_id}`,
      )
      expect(f.asks[2]?.mode).toBeUndefined()
    })

    test('keeps asking when routing goes silent, and ends at the four-minute bound', async () => {
      const f = await provedRetry({
        pauses: [5_000, ...Array<number>(240).fill(1_000)],
      })
      await refuse(f)
      const start = f.clock.now()
      f.scriptAll([full(f), ...Array(240).fill(null)])
      const reset = new Date(f.now + 3_600_000).toISOString().slice(11, 16)
      await expect(f.retry()).rejects.toMatchObject({
        code: 'concurrency_full',
        message: `Every Claude account is at its usage limit. The earliest reset is ${reset} UTC (in 1 h). Send the message again in a few minutes.`,
      })
      expect(f.asks.length).toBeGreaterThan(200)
      expect(f.clock.now() - start).toBeLessThanOrEqual(240_000)
      expect(f.authorize).toHaveBeenCalledTimes(1)
      expect(f.overrides()).toEqual([])
    })

    test('asks a new question when the accounts change during the wait, and uses the one that joined', async () => {
      const f = await provedRetry({ pauses: pauses(), unavailableSpare: true })
      await refuse(f)
      f.scriptAll([
        full(f),
        async () => {
          f.fixture.setState(spareLogin.credential_id, 'active')
          await f.fixture.runtime.vault.refresh()
          return full(f)()
        },
        spareLogin,
      ])
      expect(await f.retry()).toEqual({ retry: true, delay: 0 })
      const [first, second, third] = f.asks.slice(1)
      expect(second?.request_id).toBe(first?.request_id)
      expect(third?.request_id).not.toBe(first?.request_id)
      expect(third).toMatchObject({
        mode: 'continue',
        exhausted: first?.exhausted,
        after: first?.after,
      })
      expectOffers(third, [defaultLogin, workLogin, spareLogin])
      expect((await f.send()).headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${spareLogin.credential_id}`,
      )
    })

    test('the ask after a removed login waits too', async () => {
      const f = await provedRetry({ pauses: pauses(), quotaFor: usedUp })
      f.readQuota()
      await f.host.response(f.first, 403, f.input)
      f.scriptAll([full(f), workLogin])
      expect(await f.retry()).toEqual({ retry: true, delay: 0 })
      expect(f.asks[1]?.mode).toBeUndefined()
      expect(f.asks[2]?.request_id).toBe(f.asks[1]?.request_id)
      expect((await f.send()).headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${workLogin.credential_id}`,
      )
    })
  })

  test.each([
    'main general floor',
    'relay target floor',
    'main killswitch',
  ] as const)(
    'a client extra send gets no quota exemption or wait at the %s',
    async (scenario) => {
      const fixture = await vaultWithFallback()
      const clock = capacityClock()
      const sourceModel = 'claude-fable-5-2'
      const targetModel = 'claude-opus-4-8'
      const checkedAt = clock.now()
      let atFloor = false
      const runtime: NativeAccountRuntime = {
        ...fixture.runtime,
        read: async (model) => {
          const snapshot = await fixture.runtime.read(model)
          return {
            ...snapshot,
            policyStorage: {
              ...snapshot.policyStorage,
              wait_for_reset: true,
              max_same_account_wait: 60,
              quota: {
                enabled: true,
                minimumRemaining: { five_hour: 20, seven_day: 0 },
              },
              killswitch: {
                enabled: scenario === 'main killswitch',
                main: { five_hour: 20 },
              },
            },
            accounts: snapshot.accounts.map((account) => {
              const targetBlocked = atFloor && model === targetModel
              const remaining =
                !targetBlocked || scenario === 'relay target floor'
                  ? 100
                  : scenario === 'main killswitch'
                    ? 20
                    : 19
              return {
                ...account,
                quota: {
                  checkedAt,
                  five_hour: {
                    usedPercent: 100 - remaining,
                    remainingPercent: remaining,
                    checkedAt,
                    resetsAt: new Date(checkedAt + 30_000).toISOString(),
                  },
                  seven_day: {
                    usedPercent: 0,
                    remainingPercent: 100,
                    checkedAt,
                  },
                  scoped: [
                    {
                      id: 'seven_day_opus',
                      title: 'Opus weekly',
                      modelId: targetModel,
                      modelName: 'Opus 4.8',
                      remainingPercent:
                        targetBlocked && scenario === 'relay target floor'
                          ? 0
                          : 100,
                      usedPercent:
                        targetBlocked && scenario === 'relay target floor'
                          ? 100
                          : 0,
                      checkedAt,
                      resetsAt: new Date(checkedAt + 30_000).toISOString(),
                    },
                  ],
                },
              }
            }),
          }
        },
      }
      const native = source(runtime, fixture.paths, cleanups, clock)
      const requested = { ...scope, modelID: sourceModel }
      let asks = 0
      let accountId = 'main'
      if (scenario === 'relay target floor') {
        bridge(() => {
          asks++
          return {
            account_id: fallbackIdentity,
            credential_id: 'oauth:anthropic:work',
          }
        })
        const selected = await native.chooseAccount(requested)
        if (typeof selected !== 'string')
          throw new Error('Expected a routing grant')
        accountId = selected
      }
      const initial = await native.authorizeAccount(requested, accountId)
      if (initial?.route !== 'oauth') throw new Error('Expected OAuth source')
      const target = {
        ...requested,
        modelID: targetModel,
        extraSend: {
          kind: 'refusal' as const,
          credentialId: initial.credentialId,
        },
      }
      const authorized = await native.authorizeAccount(target, accountId)
      if (authorized?.route !== 'oauth')
        throw new Error('Expected initial target admission')

      atFloor = true
      await expect(
        native.admitRequest?.({
          ...context(authorized.provenance),
          ...target,
          accountId,
        }),
      ).rejects.toThrow('policy changed before dispatch')
      expect(await native.authorizeAccount(target, accountId)).toBeUndefined()
      expect(await native.authorizeAccount(requested, accountId)).toBeDefined()
      if (scenario === 'relay target floor') {
        // Without extraSend, the same target request is an ordinary send that
        // shared routing admitted for this session, so it still authorizes;
        // only the fallback retry loses that admission.
        expect(
          await native.authorizeAccount(
            { ...target, extraSend: undefined },
            accountId,
          ),
        ).toBeDefined()
      }
      expect(asks).toBe(scenario === 'relay target floor' ? 1 : 0)
      expect(clock.sleep).not.toHaveBeenCalled()
    },
  )

  test('row A sticky-balanced surfaces a continue capacity refusal beyond the wait bound without waiting or rewriting the provider 429', async () => {
    const f = await provedRetry()
    f.script(capacityFull(f.now + 300_000))
    const before = JSON.stringify({
      type: 'error',
      error: { type: 'rate_limit_error', message: 'Provider quota exceeded' },
    })
    const response = await f.host.response(
      f.first,
      429,
      f.input,
      {
        'content-type': 'application/json',
        ...fiveHourRefusal(),
      },
      before,
    )
    expect(response.status).toBe(429)
    expect(f.host.body(response)).toBe(before)
    const refused = await f.host
      .retry(true, f.input)
      .catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(core.RoutingRefusalError)
    if (!(refused instanceof core.RoutingRefusalError))
      throw new Error('Missing routing refusal')
    const routingResponse = refused.response()
    expect(routingResponse.status).toBe(429)
    expect(await routingResponse.json()).toMatchObject({
      error: { code: 'concurrency_full' },
    })
    expectContinue(f, { limit_window: 'five_hour' })
    expect(f.overrides()).toEqual([])
    expect(f.account()).toBe('main')
    expect(f.authorize).toHaveBeenCalledTimes(1)
  })

  test.each(['different account', 'different credential', 'unsupported hold'])(
    'routing quota exemption never leaks to %s',
    async (mode) => {
      const f = await vaultWithFallback()
      const read = f.runtime.read.bind(f.runtime)
      let hold = false
      let rotated = false
      const now = Date.now()
      const runtime: NativeAccountRuntime = {
        ...f.runtime,
        read: async () => {
          const snapshot = await read()
          return {
            ...snapshot,
            policyStorage: {
              ...snapshot.policyStorage,
              quota: {
                ...snapshot.policyStorage.quota,
                enabled: true,
                minimumRemaining: { five_hour: 20, seven_day: 20 },
              },
            },
            accounts: snapshot.accounts.map((account) => {
              const remaining =
                mode === 'unsupported hold' && account.id === 'main' ? 100 : 10
              return {
                ...account,
                ...(rotated && account.id !== 'main'
                  ? { credentialId: 'replacement-credential' }
                  : {}),
                quota: {
                  checkedAt: now,
                  five_hour: {
                    usedPercent: 100 - remaining,
                    remainingPercent: remaining,
                    checkedAt: now,
                  },
                  seven_day: {
                    usedPercent: 0,
                    remainingPercent: 100,
                    checkedAt: now,
                  },
                },
              }
            }),
          }
        },
      }
      const native = source(runtime, f.paths)
      bridge(() => ({
        account_id: fallbackIdentity,
        credential_id: 'oauth:anthropic:work',
        ...(hold ? { hold: { retry_after_ms: 100 } } : {}),
      }))
      const fallbackId = (await read()).accounts.find(
        (account) => account.accountIdentity === fallbackIdentity,
      )!.id
      expect(await native.chooseAccount(scope)).toBe(fallbackId)
      if (mode === 'unsupported hold') {
        hold = true
        expect(await native.chooseAccount(scope)).toBe('main')
      } else {
        rotated = mode === 'different credential'
        const refusals: string[] = []
        expect(
          await native.authorizeAccount(
            scope,
            rotated ? fallbackId : 'main',
            (reason) => refusals.push(reason),
          ),
        ).toBeUndefined()
        expect(refusals).toEqual(['account-policy'])
      }
    },
  )
  test.each([
    'account_limit_exhausted',
    'account_selection_refused',
    'account_selection_final',
  ])(
    'routing refusal %s stops OC2 before authorization and host retry',
    async (code) => {
      const f = await vaultWithFallback()
      const native = source(f.runtime, f.paths)
      const authorize = spyOn(native, 'authorizeAccount')
      const host = await retryHost(native)
      const requests: Record<string, unknown>[] = []
      const report = mock(() => {})
      bridge((request) => {
        requests.push(request)
        return {
          refused: {
            code,
            retry_after_secs: 17,
            ...(code === 'account_selection_final' && {
              routing_code: 'spend_limit',
            }),
          },
        }
      }, report)
      const message =
        code === 'account_selection_final'
          ? 'Shared routing refused an account for this request.'
          : 'Shared routing has no account for this request right now.'
      await expect(host.send()).rejects.toMatchObject({
        message,
        code,
        retryAfterSecs: code === 'account_selection_final' ? undefined : 17,
      })
      expect(
        await host.retry(false, scope, { type: 'unknown', message }),
      ).toEqual({ retry: false })
      expect(requests).toEqual([expect.objectContaining({ step: 'main' })])
      expect(authorize).not.toHaveBeenCalled()
      expect(report).not.toHaveBeenCalled()
    },
  )

  test.each(['title', 'compaction', 'generate'] as const)(
    'OC2 leaves %s asks unmarked',
    async (kind) => {
      const f = await vaultWithFallback()
      const host = await retryHost(source(f.runtime, f.paths))
      const requests: Record<string, unknown>[] = []
      bridge((request) => {
        requests.push(request)
        return defaultLogin
      })
      const input = { ...scope, kind } as unknown as typeof scope
      const sent = await host.send(input)
      expect(requests).toHaveLength(1)
      expect(requests[0]).not.toHaveProperty('step')
      await host.response(sent, 200, input)
    },
  )

  test('OC2 leaves /claude lane starts unmarked and marks the next primary ask', async () => {
    const f = await vaultWithFallback()
    const wire = createNativeWirePolicy()
    const native = createNativeAnthropicSource({
      runtime: f.runtime,
      paths: f.paths,
      isLaneStart: wire.isLaneStart,
      requestOptions: wire.requestOptions,
    })
    cleanups.push(() => native.close())
    const host = await retryHost(native, { wire })
    const requests: Record<string, unknown>[] = []
    bridge((request) => {
      requests.push(request)
      return defaultLogin
    })
    await host.observe([contextText('user', LANE_START_TEXT, 'msg_lane')])
    const lane = await host.send(scope, placeholderSecret('anthropic'), {
      messages: [{ role: 'user', content: LANE_START_TEXT }],
      max_tokens: 1,
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]).not.toHaveProperty('step')
    await host.response(lane, 200)
    await host.observe([contextText('user', 'real prompt', 'msg_real')])
    const primary = await host.send()
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({ step: 'main' })
    await host.response(primary, 200)
  })

  function bridge(
    accountFor: (
      request: Record<string, unknown>,
      options: { deadlineMs: number; signal?: AbortSignal },
      sessionId: string,
    ) => unknown,
    report: (value: unknown) => unknown = () => {},
  ) {
    const globals = globalThis as Record<symbol, unknown>
    const key = Symbol.for('cortexkit.routing')
    globals[key] = (sessionId: string) => ({
      accountFor: async (
        request: Record<string, unknown>,
        options: { deadlineMs: number; signal?: AbortSignal },
      ) => accountFor(request, options, sessionId),
      report,
    })
    cleanups.push(() => {
      delete globals[key]
    })
  }

  function expectedVaultRoutingAsk(includePrimary: boolean) {
    const primary = {
      account_id: identity,
      credential_id: 'oauth:anthropic',
    }
    const work = {
      account_id: fallbackIdentity,
      credential_id: 'oauth:anthropic:work',
    }
    return {
      provider: 'anthropic',
      modelId: scope.modelID,
      request_id: expect.any(String),
      step: 'main',
      refusals: true,
      paid_credits: true,
      waits_for_capacity: true,
      candidates: {
        view_digest: includePrimary
          ? 'f9931dedab031ea19b2b7e3106ec12e9deba6d08fe580529fb8a9f14ba976283'
          : '33172ad31466d23e69ef8604f19fd6fb594385b1dcd5111a7543833554b3601d',
        accounts: includePrimary ? [primary, work] : [work],
      },
    }
  }

  test('OC2 sends a warm vault credential on each pinned ask, including after source restart', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    const requests: Record<string, unknown>[] = []
    bridge((request) => {
      requests.push(request)
      return null
    })
    expect(await native.chooseAccount(scope)).toBe('main')
    await native.drainRoutingPublications()
    expect(await native.chooseAccount(scope)).toBe('main')
    const restarted = source(f.runtime, f.paths)
    expect(await restarted.chooseAccount(scope)).toBe('main')
    const plain = expectedVaultRoutingAsk(true)
    // Only the first ask comes from a run with no pinned account.
    expect(requests).toEqual([
      { ...plain, waits_for_selection: true },
      { ...plain, warm_credential: 'oauth:anthropic' },
      { ...plain, warm_credential: 'oauth:anthropic' },
    ])
  })

  test.each(['disabled', 'signed out', 'unservable'])(
    'OC2 waits without a warm hint when the pinned account is %s',
    async (condition) => {
      const f = await vaultWithFallback()
      const native = source(f.runtime, f.paths)
      const requests: Record<string, unknown>[] = []
      bridge((request) => {
        requests.push(request)
        return null
      })
      expect(await native.chooseAccount(scope)).toBe('main')
      const snapshot = await f.runtime.read()
      const read = spyOn(f.runtime, 'read').mockResolvedValue({
        ...snapshot,
        accounts: snapshot.accounts.map((account) =>
          account.id !== 'main'
            ? account
            : {
                ...account,
                ...(condition === 'disabled'
                  ? { enabled: false }
                  : {
                      state:
                        condition === 'signed out' ? 'needs_reauth' : 'expired',
                    }),
              },
        ),
      })
      cleanups.push(() => read.mockRestore())
      expect(await native.chooseAccount(scope)).not.toBe('main')
      expect(requests).toEqual([
        { ...expectedVaultRoutingAsk(true), waits_for_selection: true },
        { ...expectedVaultRoutingAsk(false), waits_for_selection: true },
      ])
    },
  )

  test('accepts a late-installed answer, moves an existing pin and stays pinned without advice', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    expect(await native.chooseAccount(scope)).toBe('main')
    const snapshot = await f.runtime.read()
    const fallback = snapshot.accounts.find(
      (row) => row.accountIdentity === fallbackIdentity,
    )!
    let answer: unknown = {
      account_id: fallbackIdentity,
      credential_id: fallback.credentialId,
    }
    bridge(() => answer)
    expect(await native.chooseAccount(scope)).toBe(fallback.id)
    await native.drainRoutingPublications()
    expect(
      rawPin(await readFile(snapshot.routingPath!, 'utf8'), scope.sessionID),
    ).toContain(fallbackIdentity)
    answer = null
    expect(await native.chooseAccount(scope)).toBe(fallback.id)
  })

  test.each(['null', 'unknown', 'wrong credential'])(
    '%s answer preserves the local choice',
    async (mode) => {
      const f = await vaultWithFallback()
      const native = source(f.runtime, f.paths)
      bridge(() =>
        mode === 'null'
          ? null
          : {
              account_id: mode === 'unknown' ? 'unknown' : fallbackIdentity,
              credential_id: 'wrong',
            },
      )
      expect(await native.chooseAccount(scope)).toBe('main')
    },
  )

  test('a retry asks routing again and a capped same-account hold keeps the pin', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    let calls = 0
    bridge(() => {
      calls++
      return {
        account_id: identity,
        credential_id: 'oauth:anthropic',
        hold: { retry_after_ms: 9_000_000 },
      }
    })
    // The host can wait only when retrying a refused account, not before an initial send.
    expect(await native.chooseAccount(scope)).toBe('main')
    const before = await f.runtime.read()
    await native.drainRoutingPublications()
    const pin = rawPin(
      await readFile(before.routingPath!, 'utf8'),
      scope.sessionID,
    )
    expect(
      await native.chooseAccount({
        ...scope,
        phase: 'retry',
        rerouteFrom: {
          accountId: 'main',
          limit: { reason: 'provider-429', status: 429 },
        },
      }),
    ).toEqual({ hold: { delayMs: ROUTING_HOLD_LIMIT_MS } })
    await native.drainRoutingPublications()
    expect(
      rawPin(await readFile(before.routingPath!, 'utf8'), scope.sessionID),
    ).toBe(pin)
    expect(calls).toBe(2)
  })

  describe('with a login pinned by a cut reply', () => {
    const pinnedScope = { ...scope, pinnedAccountId: 'main' }

    async function shown() {
      const f = await vaultWithFallback()
      const clock = capacityClock()
      const native = source(f.runtime, f.paths, cleanups, clock)
      const asks: Record<string, unknown>[] = []
      let answer: unknown = defaultLogin
      bridge((request) => {
        asks.push(request)
        return answer
      })
      expect(await native.chooseAccount(scope)).toBe('main')
      const auth = await native.authorizeAccount(scope, 'main')
      if (!auth) throw new Error('Vault authorization refused')
      asks.length = 0
      return {
        fixture: f,
        native,
        auth,
        clock,
        asks,
        answer(next: unknown) {
          answer = next
        },
        useUp: () =>
          native.quotaFromHeaders?.(new Headers(fiveHourUsedUp()), {
            ...context(auth.provenance),
            status: 200,
          }),
      }
    }

    test('routing is offered only that login', async () => {
      const f = await shown()
      expect(await f.native.chooseAccount(pinnedScope)).toBe('main')
      expect(f.asks).toHaveLength(1)
      expectOffers(f.asks[0], [defaultLogin])
      expect(f.asks[0]).not.toHaveProperty('waits_for_selection')
    })

    test.each(['request', 'retry'] as const)(
      'a full pool ends the turn without a wait in the %s phase',
      async (phase) => {
        const f = await shown()
        f.answer(capacityFull(f.clock.now() + 5_000))
        await expect(
          Promise.resolve(
            f.native.chooseAccount({
              ...pinnedScope,
              phase,
              ...(phase === 'retry' && {
                rerouteFrom: {
                  accountId: 'main',
                  limit: { status: 503, reason: 'busy' },
                },
              }),
            }),
          ),
        ).rejects.toBeInstanceOf(core.RoutingRefusalError)
        expect(f.asks).toHaveLength(1)
        expect(f.clock.sleep).not.toHaveBeenCalled()
      },
    )

    test('a used-up login that routing refuses releases the reply when another login is free', async () => {
      const f = await shown()
      f.useUp()
      f.answer(capacityFull(f.clock.now() + 5_000, 'saved_reset'))
      expect(await f.native.chooseAccount(pinnedScope)).toBe('main')
      expect(f.asks).toHaveLength(1)
      const refused = await f.native
        .authorizeAccount(scope, 'main')
        .catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(AccountLimitError)
      expect(f.clock.sleep).not.toHaveBeenCalled()
    })

    test('a used-up login is refused with its own reset time when no other login is free', async () => {
      const f = await shown()
      f.useUp()
      f.fixture.setState('oauth:anthropic:work', 'needs_reauth')
      await f.fixture.runtime.vault.refresh()
      f.answer(capacityFull(f.clock.now() + 5_000, 'saved_reset'))
      const refused = await Promise.resolve(
        f.native.chooseAccount(pinnedScope),
      ).catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(NativeVaultQuotaPolicyError)
      expect((refused as Error).message).toMatch(noneFreeText)
      expect(f.clock.sleep).not.toHaveBeenCalled()
    })

    test('a hold that routing names on that login stays', async () => {
      const f = await shown()
      f.answer({ ...defaultLogin, hold: { retry_after_ms: 60_000 } })
      expect(
        await f.native.chooseAccount({
          ...pinnedScope,
          phase: 'retry',
          rerouteFrom: {
            accountId: 'main',
            limit: { status: 429, reason: 'provider-429' },
          },
        }),
      ).toEqual({ hold: { delayMs: 60_000 } })
      expectOffers(f.asks[0], [defaultLogin])
      // While routing holds that login, its limit doesn't free the reply.
      const limit = await f.native.limitFromResponse?.({
        ...context(f.auth.provenance),
        status: 429,
        headers: new Headers(fiveHourUsedUp()),
        body: async () => '{}',
      })
      expect(limit).toEqual({ reason: 'provider-429', status: 429 })
    })

    test('a proved limit asks routing which login goes on with the reply', async () => {
      const f = await provedRetry()
      const lostRead = continuationInput().error
      await f.host.interrupted(f.first, f.input)
      expect(await f.host.retry(true, f.input, lostRead)).toMatchObject({
        retry: true,
      })
      await f.host.response(await f.send(), 429, f.input, fiveHourUsedUp())
      expect(await f.retry(2)).toEqual({ retry: true, delay: 0 })
      expect(f.asks).toHaveLength(2)
      expect(f.asks[1]).toMatchObject({
        mode: 'continue',
        after: f.asks[0]?.request_id,
        exhausted: { account: identity, limit_window: 'five_hour' },
      })
      expectOffers(f.asks[1], [defaultLogin, workLogin])
      expect((await f.send()).headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-oauth:anthropic:work',
      )
    })

    test('with extra usage on, a used-up cut reply stays on the login that routing named', async () => {
      const f = await provedRetry({
        mode: 'main-first',
        useExtraUsage: true,
        quotaFor: (id, now) => {
          const window = (remainingPercent: number) => ({
            usedPercent: 100 - remainingPercent,
            remainingPercent,
            checkedAt: now,
            resetsAt: new Date(now + 3_600_000).toISOString(),
          })
          const money = { currency: 'USD', exponent: 2 }
          return {
            source: 'poll',
            checkedAt: now,
            five_hour: window(id === 'main' ? 0 : 60),
            seven_day: window(60),
            extraUsage: {
              used: { ...money, amountMinor: 100 },
              limit: { ...money, amountMinor: 1000 },
              exhausted: false,
            },
          }
        },
      })
      await f.host.interrupted(f.first, f.input)
      f.readQuota()
      expect(
        await f.host.retry(true, f.input, continuationInput().error),
      ).toMatchObject({ retry: true })
      expect((await f.send()).headers.get('authorization')).toBe(
        f.first.headers.get('authorization'),
      )
      expect(f.asks).toHaveLength(1)
    })

    /**
     * A cut reply whose login another chat uses up before the reply goes on.
     * Routing named that login, so only Claude's refusal counts against it.
     */
    async function usedUpByAnotherChat(
      options?: Parameters<typeof provedRetry>[0],
    ) {
      const f = await provedRetry(options)
      await f.host.interrupted(f.first, f.input)
      expect(
        await f.host.retry(true, f.input, continuationInput().error),
      ).toMatchObject({ retry: true })
      const other = { ...f.input, sessionID: 'ses_other_chat' }
      await f.host.response(
        await f.host.send(other),
        429,
        other,
        fiveHourUsedUp(),
      )
      await Bun.sleep(0)
      const { request_id } = f.asks[0] ?? {}
      f.asks.length = 0
      const exhaustedReports = () =>
        f.reports.filter(
          (row) => (row as { outcome?: string }).outcome === 'exhausted',
        ).length
      expect(exhaustedReports()).toBe(1)
      return { ...f, firstQuestion: request_id, exhaustedReports }
    }

    test('a login used up before the reply goes on asks routing one continue question', async () => {
      const f = await usedUpByAnotherChat()
      expect((await f.send()).headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-oauth:anthropic:work',
      )
      expect(f.asks).toHaveLength(1)
      expect(f.asks[0]).toMatchObject({
        mode: 'continue',
        after: f.firstQuestion,
        exhausted: {
          account: identity,
          credential_id: 'oauth:anthropic',
          limit_window: 'five_hour',
          resets_at_ms: Number(fiveHourUsedUp()[resetHeader]) * 1000,
        },
      })
      expect(f.firstQuestion).toBeString()
      expectOffers(f.asks[0], [defaultLogin, workLogin])
      await Bun.sleep(0)
      expect(f.exhaustedReports()).toBe(1)
    })

    test.each([
      ['a hold on the used-up login', { hold: { retry_after_ms: 60_000 } }],
      ['the used-up login again', {}],
    ] as const)(
      'routing answers with %s: the reply still moves',
      async (_answer, extra) => {
        const f = await usedUpByAnotherChat()
        f.script({ ...defaultLogin, ...extra })
        expect((await f.send()).headers.get('authorization')).toBe(
          'Bearer sk-ant-oat01-oauth:anthropic:work',
        )
        expect(f.asks).toHaveLength(1)
      },
    )

    test('a saved reset of the used-up login lets the person send the message again', async () => {
      const f = await usedUpByAnotherChat({ pauses: [5_000], single: true })
      f.scriptAll([
        () => capacityFull(f.clock.now() + 5_000, 'saved_reset'),
        defaultLogin,
      ])
      await expect(f.send()).rejects.toThrow(
        'Every Claude account is at its usage limit. Send the message again in a few minutes.',
      )
      expect(f.asks).toHaveLength(2)
    })

    test.each(['account_limit_exhausted', 'account_selection_refused'])(
      'routing refusal %s for a used-up cut reply ends the turn with the reset time',
      async (code) => {
        const f = await usedUpByAnotherChat()
        f.script({ refused: { code } })
        await expect(f.send()).rejects.toThrow(noneFreeText)
        expect(f.asks).toHaveLength(1)
      },
    )

    test('an answer that names another login does not move the session', async () => {
      const f = await shown()
      f.answer(workLogin)
      expect(await f.native.chooseAccount(pinnedScope)).toBe('main')
      expect(f.native.servedAccount(scope.sessionID)).toBe('main')
    })
  })

  test('row D sticky-balanced rejects a hold on the removal answer and moves locally', async () => {
    const f = await provedRetry()
    await f.host.response(f.first, 403, f.input)
    f.script({ ...workLogin, hold: { retry_after_ms: 100 } })
    expect(await f.retry()).toEqual({ retry: true, delay: 0 })
    expectOffers(f.asks[1], [workLogin])
    expect(f.overrides()).toHaveLength(1)
    expect(f.relay.shouldReport(f.input.sessionID)).toBe(false)
    expect((await f.send()).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
  })

  test('reports the actual serving account once with safe headers even if report throws', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    const reports: any[] = []
    bridge(
      () => null,
      (report) => {
        reports.push(report)
        throw new Error('bridge unavailable')
      },
    )
    await native.chooseAccount(scope)
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('No authorization')
    const headers = new Headers({
      'Anthropic-RateLimit-New-Header': 'kept',
      'request-id': 'discarded',
    })
    expect(native.billingRequest?.(context(auth.provenance))).toMatchObject({
      sessionId: scope.sessionID,
      credentialId: 'oauth:anthropic',
      accountId: identity,
      model: scope.modelID,
      requestKind: scope.kind,
      chargeBasis: 'subscription_included',
    })
    expect(
      native.billingRequest?.({ ...context(auth.provenance), agent: 'prime' }),
    ).toBeUndefined()
    native.quotaFromHeaders?.(headers, {
      ...context(auth.provenance),
      status: 200,
    })
    native.quotaFromHeaders?.(headers, {
      ...context(auth.provenance),
      status: 200,
    })
    await Promise.resolve()
    expect(reports).toEqual([
      {
        account_id: identity,
        credential_id: 'oauth:anthropic',
        outcome: 'served',
        headers: { 'anthropic-ratelimit-new-header': 'kept' },
      },
    ])
  })

  test('served raw utilization 0.996 reports served without exhausted', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    const reports: unknown[] = []
    bridge(
      () => null,
      (report) => reports.push(report),
    )
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('No authorization')
    native.quotaFromHeaders?.(
      new Headers({
        'anthropic-ratelimit-unified-5h-utilization': '0.996',
      }),
      { ...context(auth.provenance), status: 200 },
    )
    await Promise.resolve()
    expect(reports).toEqual([
      {
        account_id: identity,
        credential_id: 'oauth:anthropic',
        outcome: 'served',
        headers: { 'anthropic-ratelimit-unified-5h-utilization': '0.996' },
      },
    ])
  })

  test('a 404 thread continuation reports the successful resend credential once per turn', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    const quotaReadings = spyOn(native, 'quotaFromHeaders')
    cleanups.push(() => quotaReadings.mockRestore())
    const reports: unknown[] = []
    const asks: Record<string, unknown>[] = []
    bridge(
      (ask) => {
        asks.push(ask)
        return defaultLogin
      },
      (report) => reports.push(report),
    )
    const host = await retryHost(native)
    const messages = [{ role: 'user', content: 'first' }]
    const first = await host.send(scope, placeholderSecret('anthropic'), {
      stream: true,
      messages,
    })
    const success = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_routing_anchor","content":[{"type":"text","text":"answer"}]}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('')
    await host.streamed(first, success)
    native.forgetTurn?.(scope.sessionID)
    reports.length = 0
    const second = await host.send(scope, placeholderSecret('anthropic'), {
      stream: true,
      messages: [
        ...messages,
        { role: 'assistant', content: 'answer' },
        { role: 'user', content: 'next' },
      ],
    })
    expect(
      ((await second.clone().json()) as { thread: { type: string } }).thread
        .type,
    ).toBe('continue')
    const authorizeVault = f.runtime.authorizeVault.bind(f.runtime)
    const authorize = spyOn(f.runtime, 'authorizeVault').mockImplementation(
      async (...args) => ({
        ...(await authorizeVault(...args)),
        accessToken: 'sk-ant-oat01-resend',
      }),
    )
    cleanups.push(() => authorize.mockRestore())
    const resent: Request[] = []
    const fetchResend = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          resent.push(
            input instanceof Request
              ? new Request(input, init)
              : new Request(input.toString(), init),
          )
          return new Response(success, {
            headers: {
              'content-type': 'text/event-stream',
              'anthropic-ratelimit-unified-5h-utilization': '0.25',
            },
          })
        },
        { preconnect: globalThis.fetch.preconnect },
      ) as typeof fetch,
    )
    cleanups.push(() => fetchResend.mockRestore())
    // The clock moves one second between the rejected send and its resend.
    const resentAt = Date.now() + 1_000
    setSystemTime(new Date(resentAt))
    cleanups.push(() => {
      setSystemTime()
    })
    const response = await host.response(
      second,
      404,
      scope,
      undefined,
      JSON.stringify({
        type: 'error',
        error: {
          type: 'not_found_error',
          details: { error_code: 'thread_not_found' },
        },
      }),
    )
    expect(response.status).toBe(200)
    expect(resent).toHaveLength(1)
    const resend = resent[0]
    if (!resend) throw new Error('Missing thread recovery resend')
    expect(resend.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-resend',
    )
    expect(((await resend.json()) as { thread: unknown }).thread).toEqual({
      type: 'create',
    })
    const reading = quotaReadings.mock.calls.at(-1)
    if (!reading) throw new Error('Missing resend quota observation')
    native.quotaFromHeaders?.(...reading)
    expect(
      reports.filter(
        (report) => (report as { kind?: string }).kind === undefined,
      ),
    ).toEqual([
      {
        account_id: identity,
        credential_id: 'oauth:anthropic',
        outcome: 'served',
        headers: { 'anthropic-ratelimit-unified-5h-utilization': '0.25' },
        request_id: asks[1]?.request_id,
        started_at_ms: resentAt,
      },
    ])
  })

  test.each([undefined, 'Claude-Fable-Pool'])(
    'Fable 429 reports the persisted usage-poll pool %s on OpenCode 2',
    async (modelId) => {
      const f = await vaultWithFallback()
      const quota = await fetchOAuthQuotaSnapshot({
        accessToken: 'synthetic-access',
        fetchImpl: Object.assign(
          async () =>
            Response.json({
              limits: [
                {
                  kind: 'weekly_scoped',
                  group: 'weekly',
                  percent: 20,
                  scope: {
                    model: {
                      display_name: ' Fable ',
                      ...(modelId ? { id: modelId } : {}),
                    },
                  },
                },
              ],
            }),
          { preconnect: fetch.preconnect },
        ),
      })
      const receipt = await f.runtime.authorizeVault('main')
      await f.runtime.vault.publish(receipt, {
        quota: { ...quota, accountIdentity: identity },
      })
      const native = source(f.runtime, f.paths)
      const reports: unknown[] = []
      const reported = Promise.withResolvers<void>()
      bridge(
        () => null,
        (report) => {
          reports.push(report)
          reported.resolve()
        },
      )
      const fable = { ...scope, modelID: 'claude-fable-5' }
      const auth = await native.authorizeAccount(fable, 'main')
      if (!auth) throw new Error('No authorization')
      native.quotaFromHeaders?.(
        new Headers({
          'anthropic-ratelimit-unified-7d_fable-status': 'rejected',
        }),
        { ...context(auth.provenance), modelID: fable.modelID, status: 429 },
      )
      await reported.promise
      expect(reports).toEqual([
        {
          account_id: identity,
          credential_id: 'oauth:anthropic',
          outcome: 'exhausted',
          window: '7d',
          pool: (modelId ?? 'Fable').toLowerCase(),
        },
      ])
    },
  )

  test('429 reports only its own exhausted 7d window, never a stored 5h reading', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    const reports: unknown[] = []
    bridge(
      () => null,
      (report) => reports.push(report),
    )
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('No authorization')
    native.quotaFromHeaders?.(
      new Headers({
        'anthropic-ratelimit-unified-5h-utilization': '1',
      }),
      { ...context(auth.provenance), status: 200 },
    )
    await Promise.resolve()
    reports.length = 0
    native.quotaFromHeaders?.(
      new Headers({
        'anthropic-ratelimit-unified-7d-utilization': '1.0',
        'anthropic-ratelimit-unified-7d-reset': '2000000000',
      }),
      { ...context(auth.provenance), status: 429 },
    )
    await Promise.resolve()
    expect(reports).toEqual([
      {
        account_id: identity,
        credential_id: 'oauth:anthropic',
        outcome: 'exhausted',
        window: '7d',
        resets_at: 2_000_000_000_000,
      },
    ])
  })

  test.each([true, false])(
    'stream rate limit uses its response headers once (confirmed=%s)',
    async (confirmed) => {
      const f = await vaultWithFallback()
      const native = source(f.runtime, f.paths)
      const reports: unknown[] = []
      bridge(
        () => null,
        (report) => reports.push(report),
      )
      const auth = await native.authorizeAccount(scope, 'main')
      if (!auth) throw new Error('No authorization')
      const input = context(auth.provenance)
      native.quotaFromHeaders?.(
        new Headers(
          confirmed
            ? {
                'anthropic-ratelimit-unified-5h-status': 'rejected',
                'anthropic-ratelimit-unified-5h-utilization': '0.996',
                'anthropic-ratelimit-unified-5h-reset': '2000000000',
              }
            : {},
        ),
        { ...input, status: 200 },
      )
      await Promise.resolve()
      reports.length = 0
      native.limitFromStreamError?.({
        ...input,
        errorType: 'rate_limit_error',
        message: 'limited',
      })
      native.limitFromStreamError?.({
        ...input,
        errorType: 'rate_limit_error',
        message: 'limited',
      })
      native.limitFromHostError?.(
        { type: 'rate_limit_error', message: 'limited', status: 429 },
        input,
      )
      await Promise.resolve()
      // Only a window the refused response's own headers confirm is reported;
      // an unconfirmed limit sends nothing rather than a guessed weekly wall.
      expect(reports).toEqual(
        confirmed
          ? [
              {
                account_id: identity,
                credential_id: 'oauth:anthropic',
                outcome: 'exhausted',
                window: '5h',
                resets_at: 2_000_000_000_000,
              },
            ]
          : [],
      )
    },
  )

  test.each([
    'floor',
    'reserve',
    'disabled',
    'model scope',
    'unknown quota',
    'signed out',
  ])(
    'routing quota trust keeps OC2 advice unless credentials are unavailable (%s)',
    async (mode) => {
      const f = await vaultWithFallback()
      const originalRead = f.runtime.read
      const now = Date.now()
      const quota = (remaining: number, fable: number) => ({
        checkedAt: now,
        five_hour: {
          usedPercent: 100 - remaining,
          remainingPercent: remaining,
          checkedAt: now,
        },
        seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt: now },
        scoped: [
          {
            id: 'fable',
            title: 'Fable only',
            modelName: 'Fable',
            usedPercent: 100 - fable,
            remainingPercent: fable,
            checkedAt: now,
          },
        ],
      })
      const runtime: NativeAccountRuntime = {
        ...f.runtime,
        read: async () => {
          const snapshot = await originalRead()
          return {
            ...snapshot,
            policyStorage: {
              ...snapshot.policyStorage,
              ...(mode === 'unknown quota'
                ? {
                    quota: {
                      ...snapshot.policyStorage.quota,
                      enabled: true,
                      failClosedOnUnknownQuota: true,
                      minimumRemaining: { five_hour: 20, seven_day: 20 },
                    },
                  }
                : {}),
              ...(mode === 'floor'
                ? { killswitch: { enabled: true, main: { five_hour: 20 } } }
                : {}),
            },
            accounts: snapshot.accounts.map((row) => ({
              ...row,
              ...(mode === 'disabled' && row.id !== 'main'
                ? { enabled: false }
                : {}),
              ...(mode === 'signed out' && row.id !== 'main'
                ? { state: 'needs_reauth' as const }
                : {}),
              quota:
                row.id === 'main'
                  ? quota(100, mode === 'reserve' ? 0 : 100)
                  : mode === 'unknown quota'
                    ? undefined
                    : quota(
                        mode === 'floor' ? 10 : 100,
                        mode === 'model scope' ? 0 : 100,
                      ),
            })),
          }
        },
      }
      const native = source(runtime, f.paths)
      bridge(() => ({
        account_id: fallbackIdentity,
        credential_id: 'oauth:anthropic:work',
      }))
      expect(
        await native.chooseAccount({
          ...scope,
          modelID:
            mode === 'reserve'
              ? 'claude-opus-4-8'
              : mode === 'model scope'
                ? 'claude-fable-5'
                : scope.modelID,
        }),
      ).toBe(
        mode === 'disabled' || mode === 'signed out'
          ? 'main'
          : (await f.runtime.read()).accounts.find(
              (row) => row.accountIdentity === fallbackIdentity,
            )!.id,
      )
      const host = await retryHost(native)
      const request = await host.send({
        ...scope,
        modelID:
          mode === 'reserve'
            ? 'claude-opus-4-8'
            : mode === 'model scope'
              ? 'claude-fable-5'
              : scope.modelID,
      })
      expect(request.headers.get('authorization')).toBe(
        mode === 'disabled' || mode === 'signed out'
          ? 'Bearer sk-ant-oat01-oauth:anthropic'
          : 'Bearer sk-ant-oat01-oauth:anthropic:work',
      )
    },
  )

  test.each([
    'general floor',
    'target scope',
    'killswitch',
    'at killswitch',
    'at killswitch below general floor',
  ] as const)(
    'OC2 refusal target admission on a shared-routed account: %s',
    async (policy) => {
      const f = await vault()
      const native = source(f.runtime, f.paths)
      const input = { ...scope, modelID: 'claude-fable-5-2' }
      const target = 'claude-opus-4-8'
      const atKillswitch = policy.startsWith('at killswitch')
      const remainingPercent = atKillswitch ? 20 : 10
      await f.store.updateSettings((settings) => ({
        ...settings,
        quota: {
          enabled: true,
          minimumRemaining: {
            five_hour: policy === 'at killswitch below general floor' ? 30 : 20,
            seven_day: 0,
          },
        },
        killswitch: {
          enabled: policy === 'killswitch' || atKillswitch,
          main: { five_hour: 20 },
        },
      }))
      const receipt = await f.runtime.authorizeVault('main')
      const checkedAt = Date.now()
      await f.runtime.vault.publish(receipt, {
        quota: {
          accountIdentity: identity,
          checkedAt,
          five_hour: {
            usedPercent: 100 - remainingPercent,
            remainingPercent,
            checkedAt,
          },
          seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt },
          scoped:
            policy === 'target scope'
              ? [
                  {
                    id: 'opus',
                    title: 'Opus weekly',
                    modelId: target,
                    modelName: target,
                    usedPercent: 100,
                    remainingPercent: 0,
                    checkedAt,
                  },
                ]
              : [],
        },
      })
      bridge(() => ({
        account_id: identity,
        credential_id: receipt.credentialId,
      }))
      expect(await native.chooseAccount(input)).toBe('main')
      const primary = await native.authorizeAccount(input, 'main')
      if (primary?.route !== 'oauth')
        throw new Error('Expected routed OAuth source')
      const retry = await native.authorizeAccount(
        {
          ...input,
          modelID: target,
          extraSend: { kind: 'refusal', credentialId: primary.credentialId },
        },
        'main',
      )
      if (policy === 'general floor')
        expect(retry).toMatchObject({
          route: 'oauth',
          credentialId: primary.credentialId,
          identity: primary.identity,
        })
      else expect(retry).toBeUndefined()
    },
  )

  test('no accessor and undefined advice leave OC2 request bytes and choice unchanged', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    const host = await retryHost(native)
    const baseline = await host.send()
    const baselineBytes = await baseline.clone().text()
    await host.response(baseline, 200)
    bridge(() => undefined)
    const unchanged = await host.send()
    expect(unchanged.headers.get('authorization')).toBe(
      baseline.headers.get('authorization'),
    )
    expect(await unchanged.text()).toBe(baselineBytes)
  })

  test('a slow relay falls back to our account choice', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    bridge(() => new Promise(() => {}))
    expect(await native.chooseAccount(scope)).toBe('main')
  })

  test('same-account credential recovery never asks routing', async () => {
    const f = await vault()
    const native = source(f.runtime, f.paths)
    let calls = 0
    bridge(() => {
      calls++
      return null
    })
    expect(await native.chooseAccount(scope)).toBe('main')
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('No authorization')
    const limit = await native.limitFromResponse?.({
      ...context(auth.provenance),
      status: 401,
      headers: new Headers(),
      body: async () => '',
    })
    if (!limit) throw new Error('No newer credential recovery')
    expect(await native.retrySameAccount?.(sameAccountInput(limit))).toEqual({
      accountId: 'main',
    })
    expect(calls).toBe(1)
  })
})
const usageTests = createTestLifetimeSuite()

usageTests.test(
  'OC2 header bookkeeping never delays attempt end or independent lastUsed under a held pool lock',
  async () => {
    const owned: Array<() => Promise<void> | void> = []
    usageTests.deferCleanup(async () => {
      for (const cleanup of owned.reverse()) await cleanup()
    })
    const fixture = await local(undefined, owned)
    const native = source(fixture.runtime, fixture.paths, owned)
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('Missing local authorization')
    const lease = await acquireRefreshFileLock({
      ...nativePoolStoreLocks(fixture.paths)[0],
      ttlMs: 60_000,
      renew: true,
    })
    if (!lease) throw new Error('Pool fixture lock unavailable')
    owned.push(() => lease.release())
    const start = Date.now()
    native.quotaFromHeaders?.(
      new Headers({ 'anthropic-ratelimit-unified-5h-utilization': '0.25' }),
      { ...context(auth.provenance), status: 200 },
    )
    let ended = false
    const end = Promise.resolve(
      native.onAttemptEnd!(context(auth.provenance), {
        status: 200,
        outputStarted: true,
      }),
    ).then(() => {
      ended = true
    })
    usageTests.trackDetached(end)
    try {
      await end
      expect(ended).toBe(true)
      // The pool lock stays held throughout: if lastUsed waited on it, this
      // never resolves and the test fails at its deadline. A fixed sleep here
      // failed on loaded CI runners although the write was not blocked.
      let lastUsed: number | undefined
      while (lastUsed === undefined) {
        lastUsed = (await fixture.runtime.read()).accounts[0]?.lastUsed
        if (lastUsed === undefined)
          await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(lastUsed).toBeGreaterThanOrEqual(start)
      await lease.assertOwned()
    } finally {
      await lease.release()
    }
    await end
    await native.close()
    expect(
      (await fixture.runtime.read()).accounts[0]?.quota?.five_hour
        ?.remainingPercent,
    ).toBe(75)
  },
)

usageTests.test(
  'OC2 advisory shutdown drops contended local lastUsed but drains accepted quota',
  async () => {
    const owned: Array<() => Promise<void> | void> = []
    usageTests.deferCleanup(async () => {
      for (const cleanup of owned.reverse()) await cleanup()
    })
    const fixture = await local(undefined, owned)
    const native = source(fixture.runtime, fixture.paths, owned)
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('Missing local authorization')
    const before = await readFile(fixture.paths.runtime, 'utf8')
    const lease = await acquireRefreshFileLock({
      path: fixture.paths.runtime,
      name: 'native-runtime',
      ttlMs: 10_000,
    })
    if (!lease) throw new Error('Runtime fixture lock unavailable')
    owned.push(() => lease.release())
    native.quotaFromHeaders?.(
      new Headers({ 'anthropic-ratelimit-unified-5h-utilization': '0.25' }),
      { ...context(auth.provenance), status: 200 },
    )
    await native.onAttemptEnd!(context(auth.provenance), {
      status: 200,
      outputStarted: true,
    })
    const closingAt = performance.now()
    await native.close()
    await fixture.runtime.close()
    expect(performance.now() - closingAt).toBeLessThan(1_750)
    await lease.assertOwned()
    expect(await readFile(fixture.paths.runtime, 'utf8')).toBe(before)
    const disk = createNativePoolStore({
      paths: fixture.paths,
      quota: nativeQuotaCodec,
    })
    owned.push(() => disk.close())
    const saved = await disk.read()
    if (saved.status !== 'ready') throw new Error('Expected persisted pool')
    expect(
      fromNativeQuotaMap(saved.rows[0]?.quota).five_hour?.remainingPercent,
    ).toBe(75)
  },
  15_000,
)

for (const concurrency of [4, 8]) {
  usageTests.test(
    `OC2 concurrent local sends retain quota and lastUsed N=${concurrency}`,
    async () => {
      const owned: Array<() => Promise<void> | void> = []
      usageTests.deferCleanup(async () => {
        for (const cleanup of owned.reverse()) await cleanup()
      })
      const locks: string[] = []
      const fixture = await local(
        {
          onLockEvent: (event) => {
            if (event.type === 'acquired') locks.push(event.name)
          },
        },
        owned,
      )
      const native = source(fixture.runtime, fixture.paths, owned)
      const authorizations = await Promise.all(
        Array.from({ length: concurrency }, (_, index) =>
          native.authorizeAccount(
            { ...scope, sessionID: `parallel-${index}` },
            'main',
          ),
        ),
      )
      const records: LogTestRecord[] = []
      const previous = getLogLevel()
      setLogLevel('debug')
      __setLogTestSink((record) => records.push(record))
      owned.push(() => {
        __setLogTestSink(null)
        setLogLevel(previous)
      })
      locks.length = 0
      const start = Date.now()
      await Promise.all(
        authorizations.map(async (auth, index) => {
          if (!auth) throw new Error('Missing local send authorization')
          const input = context(auth.provenance, `parallel-${index}`)
          native.quotaFromHeaders?.(
            new Headers({
              'anthropic-ratelimit-unified-5h-utilization': '0.25',
              'anthropic-ratelimit-unified-7d-utilization': '0.4',
            }),
            { ...input, status: 200 },
          )
          await native.onAttemptEnd?.(input, {
            status: 200,
            outputStarted: true,
          })
        }),
      )
      await native.close()
      const account = (await fixture.runtime.read()).accounts[0]!
      const dropped = records.filter(
        (record) =>
          record.message === 'Account usage publication unavailable' ||
          record.message === 'Quota publication discarded',
      ).length
      const contention = records.filter((record) =>
        JSON.stringify(record.payload ?? {}).includes('LockContentionError'),
      ).length
      console.log(
        `local OC2 N=${concurrency}: dropped=${dropped} LockContentionError=${contention} pool-config=${locks.filter((name) => name === 'pool-config').length} native-runtime=${locks.filter((name) => name === 'native-runtime').length}`,
      )
      expect(dropped).toBe(0)
      expect(contention).toBe(0)
      expect(account.quota?.five_hour?.remainingPercent).toBe(75)
      expect(account.lastUsed).toBeGreaterThanOrEqual(start)
      expect(
        locks.filter((name) => name === 'pool-config').length,
      ).toBeLessThan(concurrency)
    },
  )
}

usageTests.test(
  'OC2 attempt-end lastUsed refusal is detached and drained without rejecting the completed attempt',
  async () => {
    const owned: Array<() => Promise<void> | void> = []
    usageTests.deferCleanup(async () => {
      for (const cleanup of owned.reverse()) await cleanup()
    })
    const fixture = await local(undefined, owned)
    const native = source(fixture.runtime, fixture.paths, owned)
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('Native authorization refused')
    const entered = usageTests.gate()
    const release = usageTests.gate()
    const records: LogTestRecord[] = []
    const previous = getLogLevel()
    setLogLevel('debug')
    __setLogTestSink((record) => records.push(record))
    owned.push(() => {
      __setLogTestSink(null)
      setLogLevel(previous)
    })
    const publication = spyOn(
      fixture.runtime,
      'publishLocal',
    ).mockImplementation(async () => {
      entered.open()
      await release.wait
      throw Object.assign(new Error('/private/secret'), {
        name: 'NativeRuntimeError',
        code: 'publication-refused',
      })
    })
    owned.push(() => publication.mockRestore())
    await native.onAttemptEnd?.(context(auth.provenance), {
      status: 200,
      outputStarted: true,
    })
    await entered.wait
    let closed = false
    const closing = native.close().then(() => {
      closed = true
    })
    usageTests.trackDetached(closing)
    await Promise.resolve()
    expect(closed).toBe(false)
    release.open()
    await closing
    expect(
      records.filter(
        (record) => record.message === 'Account usage publication unavailable',
      ),
    ).toMatchObject([
      {
        level: 'error',
        payload: { name: 'NativeRuntimeError', code: 'publication-refused' },
      },
    ])
  },
)

usageTests.test(
  'OC2 inconsistent relay pair refuses locally before dispatch authorization',
  async () => {
    const owned: Array<() => Promise<void> | void> = []
    usageTests.deferCleanup(async () => {
      for (const cleanup of owned.reverse()) await cleanup()
    })
    const fixture = await local(undefined, owned)
    await fixture.runtime.updateRelay({
      enabled: true,
      url: 'https://never-send.invalid',
      token: 'synthetic-never-send-token',
    })
    await fixture.store.updateSettings((settings) => {
      ;(settings.relay as Record<string, unknown>).generation = 'mismatched'
    })
    const native = source(fixture.runtime, fixture.paths, owned)
    await expect(native.authorizeAccount(scope, 'main')).rejects.toMatchObject({
      code: 'relay-inconsistent',
      status: 400,
      retryable: false,
      message:
        'request refused: relay configuration is inconsistent; no request was sent',
    })
  },
)

usageTests.test(
  'OC2 saved refresh serves the successor across a pending quota publication',
  async () => {
    const owned: Array<() => Promise<void> | void> = []
    usageTests.deferCleanup(async () => {
      for (const cleanup of owned.reverse()) await cleanup()
    })
    const held = holdQuotaPublicationForRefresh(usageTests)
    const fixture = await local(
      {
        refreshToken: held.refreshToken,
        resolveIdentity: async () => ({
          accountUuid: identity as ProviderAccountUuid,
          deviceId: 'fixture',
          sessionId: 'fixture',
        }),
      },
      owned,
    )
    const native = source(fixture.runtime, fixture.paths, owned)
    const first = await native.authorizeAccount(scope, 'main')
    if (first?.route !== 'oauth') throw new Error('Missing first authorization')
    await held.poll(fixture.runtime)
    const limit = await native.limitFromResponse!({
      ...context(first.provenance),
      status: 401,
      headers: new Headers(),
      body: async () => '',
    })
    expect(limit).toMatchObject({ status: 401 })
    if (!limit) throw new Error('Missing retry limit')
    await native.retrySameAccount?.(sameAccountInput(limit))
    expect(await native.authorizeAccount(scope, 'main')).toMatchObject({
      accessToken: quotaRefreshAccess,
    })
    expect(held.exchanges()).toBe(1)
    expect(await fixture.runtime.authorizeLocal('main')).toMatchObject({
      status: 'usable',
      source: 'current',
      access: quotaRefreshAccess,
    })
  },
)

for (const scenario of ['proactive', '401', 'deadline'] as const) {
  usageTests.test(
    `OC2 refresh join ${scenario} preserves valid-token admission`,
    async () => {
      const owned: Array<() => Promise<void> | void> = []
      usageTests.deferCleanup(async () => {
        for (const cleanup of owned.reverse()) await cleanup()
      })
      const held = holdRefreshJoin(usageTests)
      const probe = requestLockProbe()
      const fixture = await local(
        {
          onLockEvent: probe.onLockEvent,
          refreshToken: held.refreshToken,
          resolveIdentity: async () => ({
            accountUuid: identity as ProviderAccountUuid,
            deviceId: 'fixture',
            sessionId: 'fixture',
          }),
        },
        owned,
      )
      const native = source(fixture.runtime, fixture.paths, owned)
      const first = await native.authorizeAccount(scope, 'main')
      if (first?.route !== 'oauth')
        throw new Error('Missing first authorization')
      expect(first.accessToken).toBe('sk-ant-oat01-native-only')
      const owner = Promise.resolve(
        scenario === 'proactive'
          ? fixture.runtime.authorizeLocal('main', { intent: 'refresh' })
          : native.limitFromResponse!({
              ...context(first.provenance),
              status: 401,
              headers: new Headers(),
              body: async () => '',
            }),
      )
      void owner.catch(() => {})
      let waiting:
        | Promise<Awaited<ReturnType<typeof native.authorizeAccount>>>
        | undefined
      try {
        await held.entered
        probe.begin()
        waiting = Promise.resolve(
          native.authorizeAccount(
            { ...scope, sessionID: 'join-waiter' },
            'main',
          ),
        ).then((auth) => {
          probe.dispatch()
          return auth
        })
        if (scenario === 'proactive') {
          expect(await observeRefreshJoin(waiting)).toMatchObject({
            status: 'fulfilled',
            value: { accessToken: first.accessToken },
          })
          expect(held.completed()).toBe(false)
          expect(probe.foreground).toEqual([])
        } else if (scenario === '401') {
          expect((await observeRefreshJoin(waiting, 100)).status).toBe(
            'pending',
          )
          held.release()
          expect(await waiting).toMatchObject({
            accessToken: refreshedJoinAccess,
          })
          const limit = await owner
          expect(limit).toMatchObject({ status: 401 })
          if (
            !limit ||
            typeof limit.status !== 'number' ||
            !('reason' in limit)
          )
            throw new Error('Missing 401 retry')
          await native.retrySameAccount?.(sameAccountInput(limit))
          expect(await native.authorizeAccount(scope, 'main')).toMatchObject({
            accessToken: refreshedJoinAccess,
          })
        } else {
          expect(await observeRefreshJoin(waiting, 3_500)).toMatchObject({
            status: 'rejected',
            error: { message: refreshJoinMessage, code: 'ECONNRESET' },
          })
          expect(held.completed()).toBe(false)
          expect(probe.afterDispatch).toEqual([])
        }
      } finally {
        held.release()
        await Promise.allSettled([owner, ...(waiting ? [waiting] : [])])
      }
    },
  )
}

for (const scenario of ['local-healthy', 'vault-healthy', 'refresh'] as const) {
  usageTests.test(
    `OC2 ${scenario} request observes only required foreground locks`,
    async () => {
      const owned: Array<() => Promise<void> | void> = []
      usageTests.deferCleanup(async () => {
        for (const cleanup of owned.reverse()) await cleanup()
      })
      const probe = requestLockProbe()
      const now = () => Date.now() + 2 * 3600_000
      const fixture =
        scenario === 'vault-healthy'
          ? await vault(
              [7],
              () => identity,
              { mode: 'sticky-balanced' },
              probe.onLockEvent,
            )
          : await local(
              {
                onLockEvent: probe.onLockEvent,
                ...(scenario === 'refresh'
                  ? {
                      now,
                      refreshToken: async () => ({
                        access: 'sk-ant-oat01-refreshed-control',
                        refresh: 'synthetic-control-refresh',
                        expires: now() + 3600_000,
                        expiresIn: 3600,
                      }),
                      resolveIdentity: async () => ({
                        accountUuid: identity as ProviderAccountUuid,
                        deviceId: 'fixture',
                        sessionId: 'fixture',
                      }),
                    }
                  : {}),
              },
              owned,
            )
      await fixture.runtime.updateSettings((settings) => {
        settings.routing = { mode: 'sticky-balanced' }
      })
      const native = source(fixture.runtime, fixture.paths, owned)
      probe.begin()
      expect(await native.chooseAccount(scope)).toBe('main')
      const auth = await native.authorizeAccount(scope, 'main')
      expect(auth).toBeDefined()
      if (!auth) return
      probe.dispatch()
      if (scenario === 'refresh')
        expect(
          probe.foreground.some(
            (event) =>
              event.name.startsWith('native-account-provider-') &&
              event.path === fixture.paths.state,
          ),
        ).toBe(true)
      else expect(probe.foreground).toEqual([])
      await native.onAttemptEnd?.(context(auth.provenance), {
        status: 200,
        outputStarted: true,
      })
      await native.close()
      expect(probe.detached.some((event) => event.name === 'write')).toBe(true)
      expect(probe.afterDispatch.length).toBeGreaterThan(0)
      expect(
        probe.afterDispatch.some((event) => event.name === 'native-runtime'),
      ).toBe(true)
      // Vault bookkeeping after the reply writes runtime state under its own
      // lock only; it must never take the shared roster lock, which other
      // processes need for quota readings and discovery.
      if (scenario === 'vault-healthy')
        expect(
          probe.afterDispatch.some(
            (event) => event.name === 'claustrum-roster-write',
          ),
        ).toBe(false)
    },
  )
}

for (const configured of [false, true]) {
  usageTests.test(
    `OC2 request ignores held native-relay lock (${configured ? 'relay' : 'direct'})`,
    async () => {
      const owned: Array<() => Promise<void> | void> = []
      usageTests.deferCleanup(async () => {
        for (const cleanup of owned.reverse()) await cleanup()
      })
      const fixture = await local(undefined, owned)
      if (configured)
        await fixture.runtime.updateRelay({
          enabled: true,
          url: 'https://held-relay.invalid',
          token: 'synthetic-held-relay-token',
          transport: 'http',
          fallbackToDirect: false,
        })
      const native = source(fixture.runtime, fixture.paths, owned)
      const held = await holdNativeRelayLock(fixture.paths.config, usageTests)
      try {
        const account = await native.chooseAccount(scope)
        expect(account).toBe('main')
        const auth = await native.authorizeAccount(scope, 'main')
        if (!auth) throw new Error('Native authorization refused')
        expect(auth.dispatch).toEqual(
          configured
            ? {
                kind: 'http-relay',
                url: 'https://held-relay.invalid',
                token: 'synthetic-held-relay-token',
              }
            : { kind: 'direct' },
        )
        expect(await fixture.runtime.getRelayConfig()).toEqual(
          configured
            ? {
                enabled: true,
                url: 'https://held-relay.invalid',
                token: 'synthetic-held-relay-token',
                transport: 'http',
                fallbackToDirect: false,
              }
            : null,
        )
        await held.assertOwned()
      } finally {
        await held.pastTimeout
        await held.release()
      }
    },
    25_000,
  )
}

async function storage(
  owned = cleanups,
  waitForReset = false,
  userSettings?: Record<string, unknown>,
) {
  const parent = resolve(
    import.meta.dir,
    '../../../../node_modules/.cache/opencode2-native-source',
  )
  await mkdir(parent, { recursive: true })
  const directory = await mkdtemp(join(parent, 'fixture-'))
  owned.push(() => rm(directory, { recursive: true, force: true }))
  const paths = await resolveNativePoolPaths(
    join(directory, 'anthropic-auth.json'),
    join(directory, 'anthropic-auth-state.json'),
  )
  const store = createNativePoolStore({ paths, quota: nativeQuotaCodec })
  await writeFile(
    paths.legacyConfig,
    JSON.stringify({ version: 1, accounts: [] }),
    { mode: 0o600 },
  )
  await writeFile(
    paths.legacyState,
    JSON.stringify({ version: 1, accounts: {} }),
    { mode: 0o600 },
  )
  await runNativeMigration({
    paths,
    host: 'opencode',
    hostAuthPath: join(directory, 'auth.json'),
    routingSourcePath: join(directory, 'legacy-routing.json'),
    routingDestinationPath: join(directory, 'native-routing.json'),
    env: {},
    processFence: async () => {},
    removePiAnthropicAuth: false,
  })
  // The account runtime serves vault accounts only when this OpenCode's vault
  // enrollment file exists, regardless of account settings. Give each fixture
  // its own enrollment file path inside its directory, so the tests never read
  // an enrollment file on the machine running them.
  const settingsFile = join(directory, 'settings.jsonc')
  let settingsService: Awaited<ReturnType<typeof openSettingsService>>
  if (waitForReset || userSettings) {
    await writeFile(
      settingsFile,
      JSON.stringify({
        schema_version: 1,
        wait_for_reset: waitForReset,
        quota_enabled: 'off',
        refresh_enabled: false,
        routing_mode: 'sticky-balanced',
        ...userSettings,
      }),
    )
    const service = await openSettingsService({
      file: settingsFile,
      records: (await settingsTestPaths(settingsFile)).records,
    })
    if (!service) throw new Error('Could not open reset-wait settings')
    owned.push(() => service.dispose())
    settingsService = service
  }
  const env = {
    OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
      directory,
      'opencode-enrollment.json',
    ),
  }
  return { paths, store, env, settingsService }
}
async function local(
  localOptions?: Parameters<typeof createNativeAccountRuntime>[0]['local'],
  owned = cleanups,
  waitForReset = false,
  userSettings?: Record<string, unknown>,
  accountIdentity = identity,
) {
  const { paths, store, env, settingsService } = await storage(
    owned,
    waitForReset,
    userSettings,
  )
  await store.add({
    id: 'primary-row',
    identity: accountIdentity,
    credential: {
      type: 'oauth',
      access: 'sk-ant-oat01-native-only',
      refresh: 'native-only-refresh',
      expires: Date.now() + 3600_000,
    },
  })
  await store.updateSettings(() => ({
    mainAccountId: 'primary-row',
    quota: { enabled: false },
    routing: { mode: 'main-first' },
  }))
  const read = await store.read()
  const row = read.status === 'ready' ? read.rows[0] : undefined
  if (
    row?.credential?.type !== 'oauth' ||
    !row.credential.access ||
    row.credential.expires === undefined
  )
    throw new Error('Missing native seed')
  const binding = captureNativeLocalPoolBinding(paths, row)
  await writeFile(
    paths.runtime,
    JSON.stringify({
      version: 1,
      storageId: paths.storageId,
      accounts: {
        'primary-row': {
          binding,
          credentialValidation: {
            binding,
            credentialFingerprint: fingerprintOf(row.credential),
            version: {
              accessFingerprint: tokenFingerprint(row.credential.access),
              expires: row.credential.expires,
              ...(Object.hasOwn(row.credential, 'lastRefreshedAt')
                ? { lastRefreshedAt: row.credential.lastRefreshedAt }
                : {}),
            },
          },
        },
      },
    }),
    { mode: 0o600 },
  )
  // Invalid legacy JSON cannot supply credentials, so a request must use the
  // validated login in migrated storage.
  await writeFile(paths.legacyConfig, '{invalid-legacy-config')
  await writeFile(paths.legacyState, '{invalid-legacy-credential-state')
  const runtime = createNativeAccountRuntime({
    paths,
    host: 'opencode',
    local: localOptions,
    settingsService,
    vault: { env },
  })
  owned.push(() => runtime.close())
  return { paths, runtime, store, env, settingsService }
}
/**
 * Registers the login methods built by claudeLoginMethods through common-auth,
 * as plugin setup does, and returns the registration OpenCode would hold for
 * one of them: the Claude Pro / Max sign-in unless another method ID is given.
 */
async function registeredLogin(
  input: Parameters<typeof claudeLoginMethods>[0],
  methodID: string = CLAUDE_POOL_LOGIN_METHOD_ID,
) {
  let registration: IntegrationOAuthMethodRegistration | undefined
  await registerOpenCode2AuthMethods(
    {
      integration: {
        transform: async (callback) => {
          callback({
            list: () => [],
            get: () => undefined,
            update: () => {},
            remove: () => {},
            method: {
              list: () => [],
              remove: () => {},
              update: (method) => {
                if ('authorize' in method && method.method.id === methodID)
                  registration = method
              },
            },
          })
          return { dispose: async () => {} }
        },
      },
    },
    claudeLoginMethods(input),
  )
  if (!registration)
    throw new Error(`Login method ${methodID} was not registered`)
  return registration
}
function source(
  runtime: NativeAccountRuntime,
  paths: NativePoolPaths,
  owned = cleanups,
  routingWaitClock?: RoutingWaitClock,
) {
  const native = createNativeAnthropicSource({
    runtime,
    paths,
    routingWaitClock,
    requestOptions: () => ({}),
  })
  owned.push(() => native.close())
  return native
}
const paidRetry = {
  ...scope,
  phase: 'retry' as const,
  rerouteFrom: {
    accountId: 'main',
    limit: { status: 429, reason: 'provider-429' },
  },
}
const paidScope = { ...scope, hostRequestId: 'paid-owner' }
const futureQuotaReset = () => new Date(Date.now() + 3600_000).toISOString()
function sourceWithQuotaReply(
  {
    runtime,
    paths,
  }: Pick<Awaited<ReturnType<typeof local>>, 'runtime' | 'paths'>,
  reply: () =>
    | Record<string, unknown>
    | Promise<Record<string, unknown>> = () => ({
    five_hour: { utilization: 100, resets_at: futureQuotaReset() },
    seven_day: { utilization: 50 },
  }),
  resolveModelId?: Parameters<
    typeof createNativeAnthropicSource
  >[0]['resolveModelId'],
) {
  const native = createNativeAnthropicSource({
    runtime,
    paths,
    requestOptions: () => ({}),
    resolveModelId,
    fetch: Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        expect(String(input)).toBe(core.QUOTA_URL)
        return Response.json(await reply())
      },
      { preconnect: fetch.preconnect },
    ),
  })
  cleanups.push(() => native.close())
  return native
}
function context(
  provenance: NativeSourceProvenance,
  attemptId = 'attempt-one',
): NativeAnthropicAttemptContext<NativeSourceProvenance> {
  return {
    ...scope,
    accountId: 'main',
    attemptId,
    transport: 'http',
    route: 'oauth',
    dispatch: 'direct',
    provenance,
  }
}
async function vault(
  versions: number[] = [7, 8],
  accountIdentity: string | ((get: number) => string) = identity,
  routing: { mode: string } = { mode: 'main-first' },
  onLockEvent?: NativeAccountRuntime['onLockEvent'],
  hosted?: {
    install(client: NativeCustodyClient): void
    setTimeout: typeof setTimeout
    clearTimeout: typeof clearTimeout
    now?: () => number
  },
) {
  // A read callback can return a different account UUID than the vault roster.
  let accountId =
    typeof accountIdentity === 'string' ? accountIdentity : identity
  const { paths, env, store: localStore } = await storage()
  await writeFile(
    env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE,
    JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
    { mode: 0o600 },
  )
  const store = createNativePoolStore({
    paths: nativeVaultPaths(paths),
    quota: nativeQuotaCodec,
  })
  await store.initialize()
  await store.updateSettings(() => ({
    quota: { enabled: false },
    routing,
  }))
  const gets: Parameters<NativeCustodyClient['getScoped']>[0][] = []
  const reports: Parameters<
    NativeCustodyClient['reportAuthFailureScoped']
  >[0][] = []
  const credentialId = 'oauth:anthropic'
  const client: NativeCustodyClient = {
    async listScoped() {
      return {
        view: `oc2-native-view:${accountId}`,
        rows: [
          {
            id: credentialId,
            accountId,
            credentialType: 'oauth',
            categories: ['anthropic-native'],
            refreshAdapter: 'anthropic',
            serves: ['anthropic'],
            providerIds: [],
            chargeBasis: 'unknown' as const,
            chargeBasisSource: 'unknown' as const,
            operations: ['read'],
            state: 'active',
            recordVersion: 7,
            createdAtMs: null,
          },
        ],
        grants: undefined,
        grantTuples: undefined,
      }
    },
    async getScoped(input) {
      gets.push(input)
      const version =
        versions[Math.min(gets.length - 1, versions.length - 1)] ?? 7
      return {
        credentialId,
        accountId:
          typeof accountIdentity === 'function'
            ? accountIdentity(gets.length)
            : accountId,
        material: `sk-ant-oat01-vault-${version}`,
        recordVersion: version,
        expiresAtMs: Date.now() + 3600_000,
      }
    },
    async reportAuthFailureScoped(input) {
      reports.push(input)
    },
    close() {},
  }
  hosted?.install(client)
  const runtime = createNativeAccountRuntime({
    paths,
    host: 'opencode',
    local: { onLockEvent },
    vault: {
      env,
      connect: async () => client,
      readToken: async () => ({ token: '01'.repeat(32), token_generation: 1 }),
      setTimeout: hosted?.setTimeout,
      clearTimeout: hosted?.clearTimeout,
      now: hosted?.now,
    },
  })
  await runtime.vault.refresh()
  const roster = await runtime.vault.read()
  const primary = roster?.rows.find((row) => row.credentialId === credentialId)
  if (!primary) throw new Error('Native vault seed has no asserted primary')
  await store.updateSettings((settings) => ({
    ...settings,
    mainAccountId: primary.routeId,
    claustrum: {
      primaryAccount: { credentialId, accountId, state: 'active' },
    },
  }))
  cleanups.push(() => runtime.close())
  return {
    runtime,
    paths,
    store,
    localStore,
    env,
    gets,
    reports,
    client,
    setRosterIdentity: (value: string) => {
      accountId = value
    },
  }
}

/**
 * A vault that holds the default Claude account (credential oauth:anthropic)
 * and one fallback account, with sticky-balanced routing. `setDefaultIdentity`
 * makes the vault report a different account UUID for the default credential,
 * as when its Claude account is replaced.
 */
async function vaultWithFallback(
  waitForReset = false,
  {
    mode = 'sticky-balanced',
    spare = false,
    now = Date.now,
  }: {
    /** `unset` leaves routing at its default, as with no settings file. */
    mode?: 'sticky-balanced' | 'fallback-first' | 'main-first' | 'unset'
    spare?: boolean
    now?: () => number
  } = {},
) {
  const { paths, env, settingsService } = await storage(cleanups, waitForReset)
  await writeFile(
    env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE,
    JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
    { mode: 0o600 },
  )
  const store = createNativePoolStore({
    paths: nativeVaultPaths(paths),
    quota: nativeQuotaCodec,
  })
  await store.initialize()
  await store.updateSettings(() => ({
    quota: { enabled: false },
    ...(mode !== 'unset' && { routing: { mode } }),
  }))
  const identities = new Map([
    ['oauth:anthropic', identity],
    ['oauth:anthropic:work', fallbackIdentity],
  ])
  if (spare) identities.set('oauth:anthropic:spare', changedIdentity)
  const states = new Map<string, string>()
  // A record that names another account is a newer record.
  const versions = new Map<string, number>()
  const recordVersion = (credentialId: string) =>
    versions.get(credentialId) ?? 7
  const setIdentity = (credentialId: string, next: string) => {
    if (identities.has(credentialId) && identities.get(credentialId) !== next)
      versions.set(credentialId, recordVersion(credentialId) + 1)
    identities.set(credentialId, next)
  }
  let discoveries = 0
  const row = (credentialId: string) => ({
    id: credentialId,
    accountId: identities.get(credentialId) ?? '',
    credentialType: 'oauth' as const,
    categories: ['anthropic-native'],
    refreshAdapter: 'anthropic',
    serves: ['anthropic'],
    providerIds: [],
    chargeBasis: 'unknown' as const,
    chargeBasisSource: 'unknown' as const,
    operations: ['read'],
    state: states.get(credentialId) ?? 'active',
    recordVersion: recordVersion(credentialId),
    createdAtMs: null,
  })
  const client: NativeCustodyClient = {
    async listScoped() {
      discoveries++
      return {
        view: `oc2-view-${[...identities.values()].join('-')}-${[...states.values()].join('-')}`,
        rows: [...identities.keys()].map(row),
        grants: undefined,
        grantTuples: undefined,
      }
    },
    async getScoped(input) {
      return {
        credentialId: input.credentialId,
        accountId: identities.get(input.credentialId),
        material: `sk-ant-oat01-${input.credentialId}`,
        recordVersion: recordVersion(input.credentialId),
        expiresAtMs: now() + 3600_000,
      }
    },
    async reportAuthFailureScoped() {},
    close() {},
  }
  const runtime = createNativeAccountRuntime({
    paths,
    host: 'opencode',
    settingsService,
    vault: {
      env,
      now,
      connect: async () => client,
      readToken: async () => ({ token: '01'.repeat(32), token_generation: 1 }),
    },
  })
  cleanups.push(() => runtime.close())
  await runtime.vault.refresh()
  const roster = await runtime.vault.read()
  const primary = roster?.rows.find(
    (entry) => entry.credentialId === 'oauth:anthropic',
  )
  if (!primary) throw new Error('Vault seed has no default account')
  await store.updateSettings((settings) => ({
    ...settings,
    mainAccountId: primary.routeId,
    claustrum: {
      primaryAccount: {
        credentialId: 'oauth:anthropic',
        accountId: identity,
        state: 'active',
      },
    },
  }))
  return {
    paths,
    runtime,
    client,
    discoveries: () => discoveries,
    setState: (credentialId: string, state: string) =>
      states.set(credentialId, state),
    removeCredential: (credentialId: string) => identities.delete(credentialId),
    setDefaultIdentity: (next: string) => setIdentity('oauth:anthropic', next),
    setIdentity,
    /** The vault renews a credential's token: same account, newer record. */
    renew: (credentialId: string) =>
      versions.set(credentialId, recordVersion(credentialId) + 1),
    /** The runtime a restarted host opens on the same files and vault. */
    reopen: async () => {
      await runtime.close()
      const next = createNativeAccountRuntime({
        paths,
        host: 'opencode',
        settingsService,
        vault: {
          env,
          connect: async () => client,
          readToken: async () => ({
            token: '01'.repeat(32),
            token_generation: 1,
          }),
        },
      })
      cleanups.push(() => next.close())
      return next
    },
  }
}
/** The exact stored JSON of one session's pin; sessions are stored under SHA-256 keys. */
function rawPin(text: string, sessionID: string) {
  const key = createHash('sha256').update(sessionID).digest('hex')
  // Pins hold only scalar fields and brace-free strings, so the object's
  // bytes end at its first closing brace.
  const match = text.match(new RegExp(`"${key}":\\s*(\\{[^}]*\\})`))
  if (!match?.[1]) throw new Error('Expected pin is missing')
  return match[1]
}

test('installer signal defers the HTTP pin until authenticated preparation succeeds', async () => {
  const { runtime, paths } = await local()
  await runtime.updateSettings((settings) => {
    settings.routing = { mode: 'sticky-balanced' }
  })
  const entered = Promise.withResolvers<AbortSignal | undefined>()
  const release = Promise.withResolvers<void>()
  let modelSignal: AbortSignal | undefined
  const native = createNativeAnthropicSource({
    runtime,
    paths,
    requestOptions: () => ({}),
    resolveModelId: async (scope) => {
      modelSignal = scope.signal
      return scope.modelID
    },
    onRequestPrepared: ({ signal }) => {
      entered.resolve(signal)
      return release.promise
    },
  })
  cleanups.push(() => native.close())
  const authorize = spyOn(native, 'authorizeAccount')
  const host = await retryHost(native)
  const { routingPath } = await runtime.read()
  if (!routingPath) throw new Error('Missing routing path')
  const work = host.send()
  try {
    expect(await entered.promise).toBeInstanceOf(AbortSignal)
    expect(modelSignal).toBeInstanceOf(AbortSignal)
    expect(modelSignal).not.toBe(authorize.mock.calls[0]?.[0].signal)
    await native.drainRoutingPublications()
    await expect(access(routingPath)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    release.resolve()
    await work
  }
  await native.drainRoutingPublications()
  expect(
    rawPin(await readFile(routingPath, 'utf8'), scope.sessionID),
  ).toContain('"main"')
})

test.each(['installer', 'session'] as const)(
  'installer signal guards a deferred pin against %s abort and preserves retry publication',
  async (owner) => {
    const { runtime, paths } = await local()
    await runtime.updateSettings((settings) => {
      settings.routing = { mode: 'sticky-balanced' }
    })
    const native = source(runtime, paths)
    const hook = new AbortController()
    const caller = new AbortController()
    await core.runWithRequestSignal(caller.signal, async () => {
      expect(
        await native.chooseAccount({ ...scope, signal: hook.signal }),
      ).toBe('main')
      if (owner === 'installer') hook.abort()
      else native.forgetSession?.(scope.sessionID)
    })
    await native.drainRoutingPublications()
    const { routingPath } = await runtime.read()
    if (!routingPath) throw new Error('Missing routing path')
    await expect(access(routingPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(
      await native.chooseAccount({
        ...scope,
        phase: 'retry',
        signal: new AbortController().signal,
      }),
    ).toBe('main')
    await native.drainRoutingPublications()
    expect(
      rawPin(await readFile(routingPath, 'utf8'), scope.sessionID),
    ).toContain('"main"')
  },
)

test('Core request scope cancels the child and discards its deferred change on parent abort', async () => {
  const parent = new AbortController()
  const child = new AbortController()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  const ended = Promise.withResolvers<PromiseSettledResult<void>>()
  let childSettled: Promise<void> | undefined
  let started = false
  const published: string[] = []
  const reason = new Error('parent request ended')
  const result = core.runWithRequestSignal(parent.signal, () => {
    const work = core.runWithChildRequestSignal(child.signal, async () => {
      started = true
      entered.resolve()
      try {
        core.commitRequestChange(() => published.push('main'))
        await release.promise
      } finally {
        finished.resolve()
      }
    })
    childSettled = Promise.allSettled([work]).then(([outcome]) =>
      ended.resolve(outcome),
    )
    return work
  })
  const settled = Promise.allSettled([result])
  try {
    expect(await Promise.race([entered.promise, settled])).toBeUndefined()
    parent.abort(reason)
    release.resolve()
    await expect(result).rejects.toThrow('parent request ended')
    await expect(result).rejects.toBe(reason)
    expect(await ended.promise).toEqual({ status: 'rejected', reason })
    expect(child.signal.aborted).toBe(false)
  } finally {
    release.resolve()
    await settled
    await childSettled
    if (started) await finished.promise
  }
  expect(published).toEqual([])
})

test.each([
  'choose',
  'authorize',
  'interrupted retry',
  'prepared retry',
] as const)(
  'installer signal interrupts the production source model and snapshot reads for %s',
  async (phase) => {
    const { runtime, paths } = await vault([7, 8])
    let pause = false
    let modelSignal: AbortSignal | undefined
    const native = createNativeAnthropicSource({
      runtime,
      paths,
      requestOptions: () => ({}),
      resolveModelId: async (input) => {
        if (pause) modelSignal = input.signal
        return input.modelID
      },
    })
    cleanups.push(() => native.close())
    let limit: LimitSignal | undefined
    if (phase.endsWith('retry')) {
      const serving = await native.authorizeAccount(scope, 'main')
      if (!serving) throw new Error('Missing authorization for retry')
      if (phase === 'prepared retry') {
        limit = await native.limitFromResponse?.({
          ...context(serving.provenance),
          status: 401,
          headers: new Headers(),
          body: async () => '{}',
        })
        if (!limit?.reason) throw new Error('Missing prepared retry')
      }
    }
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const originalRead = runtime.read.bind(runtime)
    const read = spyOn(runtime, 'read').mockImplementation(async (model) => {
      entered.resolve()
      await release.promise
      return originalRead(model)
    })
    const abort = new AbortController()
    const input = { ...scope, accountId: 'main', signal: abort.signal }
    pause = true
    const work =
      phase === 'choose'
        ? native.chooseAccount(input)
        : phase === 'authorize'
          ? native.authorizeAccount(input, 'main')
          : native.retrySameAccount?.({
              ...input,
              attempt: 1,
              error: { type: 'unknown', message: 'provider error' },
              ...(phase === 'interrupted retry'
                ? { continuation: 'interrupted-read' }
                : { limit }),
            })
    const result = Promise.resolve(work).catch((error: unknown) => error)
    try {
      await entered.promise
      expect(modelSignal).toBeInstanceOf(AbortSignal)
      const reason = new Error('installer ended the hook')
      abort.abort(reason)
      expect(
        await Promise.race([result, Bun.sleep(200).then(() => 'waiting')]),
      ).toBe(reason)
      expect(modelSignal?.aborted).toBe(true)
    } finally {
      release.resolve()
      await result
      read.mockRestore()
    }
  },
)

test('installer signal interrupts the production source model resolver before reading accounts', async () => {
  const { runtime, paths } = await local()
  const entered = Promise.withResolvers<AbortSignal | undefined>()
  const model = Promise.withResolvers<string>()
  const native = createNativeAnthropicSource({
    runtime,
    paths,
    requestOptions: () => ({}),
    resolveModelId: ({ signal }) => {
      entered.resolve(signal)
      return model.promise
    },
  })
  cleanups.push(() => native.close())
  const read = spyOn(runtime, 'read')
  const abort = new AbortController()
  const reason = new Error('account selection hook closed')
  const result = Promise.resolve(
    native.chooseAccount({ ...scope, signal: abort.signal }),
  )
  const settled = Promise.allSettled([result])
  try {
    const signal = await Promise.race([entered.promise, settled])
    if (!(signal instanceof AbortSignal))
      throw new Error('Missing model signal')
    abort.abort(reason)
    // A resolver that succeeds after cancellation must not start a read.
    model.resolve(scope.modelID)
    await expect(result).rejects.toThrow('account selection hook closed')
    await expect(result).rejects.toBe(reason)
    expect(signal.aborted).toBe(true)
  } finally {
    model.resolve(scope.modelID)
    await Promise.all([settled, model.promise])
    const reads = read.mock.calls.length
    read.mockRestore()
    expect(reads).toBe(0)
  }
})

test.each(['hook abort', 'session deletion'] as const)(
  'installer signal interrupts vault failure reporting without preparing a late retry after %s',
  async (stop) => {
    const { runtime, paths } = await vault([7, 8])
    const native = source(runtime, paths)
    const serving = await native.authorizeAccount(scope, 'main')
    if (!serving) throw new Error('Missing authorization for 401')
    const entered = Promise.withResolvers<void>()
    const reporting = Promise.withResolvers<void>()
    const report = spyOn(runtime.vault, 'reportFailure').mockImplementation(
      () => {
        entered.resolve()
        return reporting.promise
      },
    )
    const prepare = spyOn(runtime.vault, 'prepareRetry')
    const abort = new AbortController()
    const result = Promise.resolve(
      native.limitFromResponse?.({
        ...context(serving.provenance),
        status: 401,
        headers: new Headers(),
        body: async () => '{}',
        signal: abort.signal,
      }),
    )
    const settled = Promise.allSettled([result])
    try {
      expect(await Promise.race([entered.promise, settled])).toBeUndefined()
      const reason = new Error('response hook closed')
      if (stop === 'hook abort') abort.abort(reason)
      else native.forgetSession?.(scope.sessionID)
      // Only a successful report can lead to retry preparation.
      reporting.resolve()
      if (stop === 'hook abort') {
        await expect(result).rejects.toThrow('response hook closed')
        await expect(result).rejects.toBe(reason)
      } else {
        await expect(result).rejects.toBeInstanceOf(DOMException)
        await expect(result).rejects.toMatchObject({ name: 'AbortError' })
        expect(abort.signal.aborted).toBe(false)
      }
    } finally {
      reporting.resolve()
      await Promise.all([settled, reporting.promise])
      const preparations = prepare.mock.calls.length
      prepare.mockRestore()
      report.mockRestore()
      expect(preparations).toBe(0)
    }
  },
)

test('installer signal interrupts relay config before authorization can use a late credential', async () => {
  const { runtime, paths } = await vault([7, 8])
  await runtime.updateRelay({
    enabled: true,
    transport: 'http',
    url: 'https://relay.invalid',
    fallbackToDirect: true,
    token: 'synthetic-relay-token',
  })
  const native = source(runtime, paths)
  const config = await runtime.getRelayConfig()
  if (!config) throw new Error('Missing relay configuration')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<typeof config>()
  const relay = spyOn(runtime, 'getRelayConfig').mockImplementation(() => {
    entered.resolve()
    return release.promise
  })
  const credential = spyOn(runtime, 'authorizeVault')
  const abort = new AbortController()
  const result = native
    .authorizeAccount({ ...scope, signal: abort.signal }, 'main')
    .catch((error: unknown) => error)
  try {
    await entered.promise
    const reason = new Error('account headers hook closed')
    abort.abort(reason)
    expect(
      await Promise.race([result, Bun.sleep(200).then(() => 'waiting')]),
    ).toBe(reason)
  } finally {
    release.resolve(config)
    await result
    await Bun.sleep(0)
    expect(credential).not.toHaveBeenCalled()
    credential.mockRestore()
    relay.mockRestore()
  }
})

/** Drives installNativeAnthropic's hooks with the real adapter and account runtime. */
async function retryHost(
  native: ReturnType<typeof source>,
  options: {
    wire?: ReturnType<typeof createNativeWirePolicy>
    fetch?: typeof fetch
    rounds?: core.RefusalFallbackRoundEngine
    log?: Parameters<typeof installNativeAnthropic>[1]['log']
  } = {},
) {
  const callbacks = new Map<string, Array<(input: unknown) => unknown>>()
  const responseBodies = new WeakMap<Response, string>()
  type HostEvent =
    ReturnType<
      NonNullable<OpenCode2HookContext['event']>['subscribe']
    > extends AsyncIterable<infer E>
      ? E
      : never
  type Delivery = { event: HostEvent; handled: () => void }
  const listeners = new Set<{
    events: Delivery[]
    changed: ReturnType<typeof Promise.withResolvers<void>>
  }>()
  const event: NonNullable<OpenCode2HookContext['event']> = {
    subscribe: async function* (options?: { signal?: AbortSignal }) {
      const signal = options?.signal
      const listener = {
        events: [] as Delivery[],
        changed: Promise.withResolvers<void>(),
      }
      listeners.add(listener)
      signal?.addEventListener('abort', () => listener.changed.resolve(), {
        once: true,
      })
      try {
        while (!signal?.aborted) {
          const next = listener.events.shift()
          if (next) {
            try {
              yield next.event
            } finally {
              next.handled()
            }
          } else {
            await listener.changed.promise
            listener.changed = Promise.withResolvers<void>()
          }
        }
      } finally {
        listeners.delete(listener)
        for (const event of listener.events) event.handled()
      }
    } as NonNullable<OpenCode2HookContext['event']>['subscribe'],
  }
  const hook: OpenCode2HookContext['session']['hook'] = async (name, run) => {
    const handler = (input: unknown) => run(input as SessionHooks[typeof name])
    const handlers = callbacks.get(name) ?? []
    handlers.push(handler)
    callbacks.set(name, handlers)
    return {
      dispose: async () => {
        handlers.splice(handlers.indexOf(handler), 1)
      },
    }
  }
  if (options.wire) {
    const registration = await options.wire.install({ session: { hook } })
    cleanups.push(() => registration.dispose())
  }
  const installation = await installNativeAnthropic(
    { session: { hook }, event },
    {
      source: native,
      fetch: options.fetch,
      rounds: options.rounds,
      log: options.log,
    },
    { credential: preparedAnthropicCredential },
  )
  cleanups.push(() => installation.dispose())
  async function run<Name extends keyof SessionHooks>(
    name: Name,
    input: SessionHooks[Name],
  ) {
    const handlers = callbacks.get(name)
    if (!handlers?.length) throw new Error(`Missing installed hook ${name}`)
    for (const handler of handlers) await handler(input)
  }
  const hostScope = (input = scope) => ({
    sessionID: input.sessionID as SessionHooks['http.request']['sessionID'],
    agent: input.agent as SessionHooks['http.request']['agent'],
    model: {
      providerID:
        input.providerID as SessionHooks['http.request']['model']['providerID'],
      id: input.modelID as SessionHooks['http.request']['model']['id'],
    },
    kind: input.kind,
  })
  const modelHeaders = async (input = scope) => {
    const headers: Record<string, string> = {}
    await run('model.request', { ...hostScope(input), headers })
    return headers
  }
  const emit = (event: HostEvent) => {
    const handled: Promise<void>[] = []
    for (const listener of listeners) {
      const receipt = Promise.withResolvers<void>()
      handled.push(receipt.promise)
      listener.events.push({ event, handled: receipt.resolve })
      listener.changed.resolve()
    }
    return Promise.all(handled)
  }
  async function rewriteResponse(
    request: Request,
    response: Response,
    input = scope,
  ) {
    const draft = { ...hostScope(input), request, response }
    await run('http.response', draft)
    return draft.response
  }
  async function exchange(
    supportsResponse: boolean,
    input = scope,
    credential: string | { apiKey: string } = placeholderSecret('anthropic'),
    body: Record<string, unknown> = {},
    signal?: AbortSignal,
  ) {
    const draft: SessionHooks['http.request'] & { response?: Response } = {
      ...hostScope(input),
      ...(supportsResponse ? { response: undefined } : {}),
      request: new Request('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal,
        headers: {
          ...(await modelHeaders(input)),
          ...(typeof credential === 'string'
            ? { authorization: `Bearer ${credential}` }
            : { 'x-api-key': credential.apiKey }),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: input.modelID,
          max_tokens: 128,
          messages: [{ role: 'user', content: 'retry contract' }],
          ...body,
        }),
      }),
    }
    await run('http.request', draft)
    if (draft.response) {
      const received = {
        ...hostScope(input),
        request: draft.request,
        response: draft.response,
      }
      await run('http.response', received)
      return { reply: received.response }
    }
    return { sent: draft.request }
  }
  return {
    installation,
    exchange,
    modelHeaders,
    rewriteResponse,
    async observe(
      messages: SessionHooks['context']['messages'],
      input = scope,
    ) {
      await run('context', {
        ...hostScope(input),
        messages,
        system: [],
        options: {},
        tools: {},
      })
    },
    idle() {
      return emit({
        id: 'evt_native_idle' as HostEvent['id'],
        created: Date.now(),
        type: 'session.status',
        data: {
          sessionID: scope.sessionID as SessionHooks['retry']['sessionID'],
          status: { type: 'idle' },
        },
      })
    },
    legacyIdle() {
      return emit({
        id: 'evt_native_legacy_idle' as HostEvent['id'],
        created: Date.now(),
        type: 'session.idle',
        data: {
          sessionID: scope.sessionID as SessionHooks['retry']['sessionID'],
        },
      })
    },
    interruptRun() {
      return emit({
        id: 'evt_native_interrupted' as HostEvent['id'],
        created: Date.now(),
        type: 'session.execution.interrupted',
        durable: { aggregateID: scope.sessionID, seq: 1, version: 1 },
        data: {
          sessionID: scope.sessionID as SessionHooks['retry']['sessionID'],
          reason: 'user',
        },
      })
    },
    async send(
      input = scope,
      credential: string | { apiKey: string } = placeholderSecret('anthropic'),
      body: Record<string, unknown> = {},
      signal?: AbortSignal,
    ) {
      const { sent } = await exchange(false, input, credential, body, signal)
      if (!sent) throw new Error('Legacy host did not send the request')
      return sent
    },
    async response(
      request: Request,
      status: number,
      input = scope,
      headers?: Record<string, string>,
      body = '{}',
    ) {
      const response = await rewriteResponse(
        request,
        new Response(body, { status, headers }),
        input,
      )
      responseBodies.set(response, await response.text())
      return response
    },
    body(response: Response) {
      const body = responseBodies.get(response)
      if (body === undefined) throw new Error('Host has not read this response')
      return body
    },
    /** Answers with a 200 event stream whose events the host reads to the end. */
    async streamed(request: Request, events: string, input = scope) {
      const draft = {
        ...hostScope(input),
        request,
        response: new Response(events, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      }
      await run('http.response', draft)
      await draft.response.text()
    },
    /** Delivers visible output, then fails the body read rather than an SSE frame. */
    async interrupted(
      request: Request,
      input = scope,
      headers: Record<string, string> = {},
      failure?: unknown,
    ) {
      let sent = false
      const draft = {
        ...hostScope(input),
        request,
        response: new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (sent) {
                  controller.error(
                    failure === undefined
                      ? new Error('connection lost mid-body')
                      : failure,
                  )
                  return
                }
                sent = true
                controller.enqueue(
                  new TextEncoder().encode(
                    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
                      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
                  ),
                )
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { ...headers, 'content-type': 'text/event-stream' } },
        ),
      }
      await run('http.response', draft)
      const reader = draft.response.body?.getReader()
      if (!reader) throw new Error('Missing interrupted response body')
      let output = ''
      let caught: unknown
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          output += new TextDecoder().decode(chunk.value)
        }
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      if (failure === undefined)
        expect((caught as Error).message).toContain(
          request.headers
            .get('anthropic-beta')
            ?.includes('server-side-fallback-2026-07-01')
            ? 'Connection lost before the reply was complete'
            : 'connection lost mid-body',
        )
      expect(output).toContain('partial')
      return caught as Error
    },
    async retry(
      retry = true,
      input = scope,
      error: SessionHooks['retry']['error'] = {
        type: 'unknown',
        message: 'provider refused the attempt',
      },
      delay = 1234,
      attempt = 1,
    ) {
      const draft: SessionHooks['retry'] = {
        ...hostScope(input),
        attempt,
        error,
        decision: retry ? { retry: true, delay } : { retry: false },
      }
      await run('retry', draft)
      return draft.decision
    },
  }
}

async function vaultLoginRefusalHost(
  mode: 'main-first' | 'sticky-balanced',
  shared: boolean,
  single = false,
  spare = false,
  {
    workUsedUp = false,
    routingWaitClock,
    routingAnswer,
  }: {
    workUsedUp?: boolean
    routingWaitClock?: RoutingWaitClock
    routingAnswer?: (request: Record<string, unknown>, ask: number) => unknown
  } = {},
) {
  let timeOffset = 0
  const f = await vaultWithFallback(workUsedUp, {
    mode,
    spare,
    now: () => Date.now() + timeOffset,
  })
  const main = 'oauth:anthropic'
  const work = 'oauth:anthropic:work'
  if (single) {
    f.removeCredential(work)
    await f.runtime.vault.refresh()
  }
  if (workUsedUp) {
    const snapshot = await f.runtime.read()
    const account = snapshot.accounts.find((row) => row.credentialId === work)
    if (!account?.accountIdentity) throw new Error('Missing work login')
    const receipt = await f.runtime.authorizeVault(account.id)
    const checkedAt = Date.now()
    await f.runtime.vault.publish(receipt, {
      quota: {
        accountIdentity: account.accountIdentity,
        checkedAt,
        source: 'poll',
        five_hour: { remainingPercent: 80, usedPercent: 20, checkedAt },
        seven_day: {
          remainingPercent: 0,
          usedPercent: 100,
          checkedAt,
          resetsAt: new Date(checkedAt + 3_600_000).toISOString(),
        },
      },
    })
  }
  const listed = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const list = f.client.listScoped
  let lists = 0
  f.client.listScoped = async () => {
    lists++
    listed.resolve()
    await release.promise
    return list()
  }
  cleanups.push(release.resolve)
  const gets: string[] = []
  const get = f.client.getScoped
  const refusals = new Map<string, ClaustrumCredentialError>()
  f.client.getScoped = async (input) => {
    gets.push(input.credentialId)
    const refusal = refusals.get(input.credentialId)
    if (refusal) {
      if (refusal.code === 'home_unavailable') timeOffset += 10_000
      throw refusal
    }
    return get(input)
  }
  const asks: { accounts: string[]; warm: unknown }[] = []
  const requests: Record<string, unknown>[] = []
  const questionIds: unknown[] = []
  if (shared)
    waitRecorder((request) => {
      requests.push(request)
      questionIds.push(request.request_id)
      const { accounts } = request.candidates as {
        accounts: { account_id: string; credential_id: string }[]
      }
      asks.push({
        accounts: accounts.map((candidate) => candidate.credential_id),
        warm: request.warm_credential,
      })
      if (routingAnswer) return routingAnswer(request, requests.length)
      return (
        accounts.find((candidate) => candidate.credential_id === main) ??
        accounts.find((candidate) => candidate.credential_id === work) ??
        accounts[0]
      )
    })
  const native = source(f.runtime, f.paths, cleanups, routingWaitClock)
  const host = await retryHost(native)
  return {
    host,
    native,
    asks,
    requests,
    questionIds,
    gets,
    main,
    work,
    listed: listed.promise,
    lists: () => lists,
    homeAway() {
      timeOffset += 3_600_000
      refusals.set(
        main,
        new ClaustrumCredentialError('home_unavailable', 'transient', 'retry'),
      )
    },
    refuse: (
      error = new ClaustrumCredentialError(
        'needs_reauth',
        'auth_required',
        'reauth',
      ),
      credential = main,
    ) => {
      refusals.set(credential, error)
    },
  }
}

for (const shared of [false, true]) {
  test(`OC2 moves before sending when the login's home is away (shared: ${shared})`, async () => {
    const f = await vaultLoginRefusalHost('main-first', shared)
    f.homeAway()
    expect((await f.host.send()).headers.get('authorization')).toBe(
      `Bearer sk-ant-oat01-${f.work}`,
    )
    expect(f.gets).toEqual([f.main, f.work])
    if (shared) {
      expect(f.asks).toEqual([
        { accounts: [f.main, f.work], warm: undefined },
        { accounts: [f.work], warm: undefined },
      ])
      expect(f.questionIds[1]).not.toBe(f.questionIds[0])
    }
    expect(f.lists()).toBe(0)
  })
}

test('OC2 asks a lone login again on the next message when its home is away', async () => {
  const f = await vaultLoginRefusalHost('main-first', true, true)
  f.homeAway()
  for (let message = 0; message < 2; message++)
    await expect(f.host.send()).rejects.toThrow(
      "The computer that holds this Claude login can't be reached right now.",
    )
  expect(f.gets).toEqual([f.main, f.main])
  expect(f.lists()).toBe(0)
})

test('OC2 keeps a cut reply on the login whose home went away', async () => {
  const f = await vaultLoginRefusalHost('main-first', true)
  const first = await f.host.send()
  await f.host.interrupted(first)
  expect(await f.host.retry(true, scope, continuationInput().error)).toEqual({
    retry: true,
    delay: 1234,
  })
  f.homeAway()
  await expect(f.host.send()).rejects.toThrow(
    "The computer that holds this Claude login can't be reached right now.",
  )
  expect(f.gets).toEqual([f.main, f.main])
})

test('OC2 lane start does not move when the login home is away', async () => {
  const f = await vaultWithFallback(false, { mode: 'main-first' })
  const wire = createNativeWirePolicy()
  const native = createNativeAnthropicSource({
    runtime: f.runtime,
    paths: f.paths,
    isLaneStart: wire.isLaneStart,
    requestOptions: wire.requestOptions,
  })
  cleanups.push(() => native.close())
  const host = await retryHost(native, { wire })
  const get = spyOn(f.client, 'getScoped').mockRejectedValue(
    new ClaustrumCredentialError('home_unreachable', 'transient', 'retry'),
  )
  await host.observe([contextText('user', LANE_START_TEXT, 'msg_lane')])
  await expect(host.send()).rejects.toThrow(
    'Native custody refused: unavailable',
  )
  expect(get.mock.calls.map(([input]) => input.credentialId)).toEqual([
    'oauth:anthropic',
  ])
})

test('OC2 keeps the reset when one login is used up and the other home is away', async () => {
  const f = await vaultLoginRefusalHost('main-first', false, false, false, {
    workUsedUp: true,
  })
  f.homeAway()
  await expect(f.host.send()).rejects.toThrow(/weekly.*\d\d:\d\d UTC/is)
  expect(f.gets).toEqual([f.main])
})

for (const mode of ['main-first', 'sticky-balanced'] as const) {
  for (const shared of [false, true]) {
    const routing = `${mode}, ${shared ? 'shared' : 'local choice'}`
    test(`OC2 headers sign-in loss moves before sending that message (${routing})`, async () => {
      const f = await vaultLoginRefusalHost(mode, shared)
      expect((await f.host.send()).headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${f.main}`,
      )
      expect(f.gets).toEqual([f.main])
      f.gets.length = f.asks.length = f.questionIds.length = 0
      f.refuse()
      expect((await f.host.send()).headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${f.work}`,
      )
      expect(f.gets).toEqual([f.main, f.work])
      await f.listed
      if (shared) {
        expect(f.asks).toHaveLength(2)
        expect(f.asks[0]?.accounts).toEqual([f.main, f.work])
        expect(f.asks[1]).toEqual({ accounts: [f.work], warm: undefined })
        expect(f.questionIds).toEqual([expect.any(String), expect.any(String)])
        expect(f.questionIds[1]).not.toBe(f.questionIds[0])
      }
      expect(f.lists()).toBe(1)
    })

    test(`OC2 a definite vault refusal after a 401 moves once (${routing})`, async () => {
      const f = await vaultLoginRefusalHost(mode, shared)
      const first = await f.host.send()
      expect(first.headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${f.main}`,
      )
      f.refuse()
      await f.host.response(first, 401)
      expect(await f.host.retry(false)).toEqual({ retry: true, delay: 0 })
      expect((await f.host.send()).headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${f.work}`,
      )
      expect(f.gets).toEqual([f.main, f.main, f.work])
      if (shared) {
        expect(f.questionIds).toHaveLength(2)
        expect(f.questionIds[0]).toBeDefined()
        expect(f.questionIds[1]).toBeDefined()
        expect(f.questionIds[1]).not.toBe(f.questionIds[0])
      }
    })

    test(`OC2 vault not_found after a 401 preserves the existing fallback (${routing})`, async () => {
      const f = await vaultLoginRefusalHost(mode, shared)
      const first = await f.host.send()
      expect(first.headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-${f.main}`,
      )
      f.refuse(new ClaustrumCredentialError('not_found', 'permanent', 'gone'))
      await f.host.response(first, 401)
      const retry = await f.host.retry(false)
      if (shared) {
        expect(retry).toEqual({ retry: true, delay: 0 })
        expect((await f.host.send()).headers.get('authorization')).toBe(
          `Bearer sk-ant-oat01-${f.work}`,
        )
      } else {
        expect(retry).toEqual({ retry: false })
      }
      expect(f.gets).toEqual(
        shared ? [f.main, f.main, f.work] : [f.main, f.main],
      )
      await f.listed
      expect(f.lists()).toBe(1)
    })

    test(`OC2 a lone signed-out vault login gives guidance without a list (${routing})`, async () => {
      const f = await vaultLoginRefusalHost(mode, shared, true)
      f.refuse()
      await expect(f.host.send()).rejects.toThrow(
        'No vault account can serve this request. Open /claude to see which account needs signing in again.',
      )
      expect(f.gets).toEqual([f.main])
      await f.listed
      await expect(f.host.send()).rejects.toThrow(
        'No vault account can serve this request. Open /claude to see which account needs signing in again.',
      )
      expect(f.gets).toEqual([f.main])
    })

    test(`OC2 a 401 with proved sign-in loss and no other login explains sign-in (${routing})`, async () => {
      const f = await vaultLoginRefusalHost(mode, shared, true)
      const first = await f.host.send()
      f.refuse()
      await f.host.response(first, 401)
      await expect(f.host.retry(false)).rejects.toThrow(
        'No vault account can serve this request. Open /claude to see which account needs signing in again.',
      )
      expect(f.gets).toEqual([f.main, f.main])
    })

    test(`OC2 an ambiguous vault answer keeps the login (${routing})`, async () => {
      const f = await vaultLoginRefusalHost(mode, shared)
      f.refuse(new ClaustrumCredentialError('not_found', 'permanent', 'gone'))
      await expect(f.host.send()).rejects.toThrow(
        'Native custody refused: unavailable',
      )
      expect(f.gets).toEqual([f.main])
      await f.listed
      expect(f.lists()).toBe(1)
      if (shared) expect(f.asks).toHaveLength(1)
    })
  }
}

for (const status of [400, 402]) {
  test(`OC2 vault routing keeps provider ${status} behavior`, async () => {
    const f = await vaultLoginRefusalHost('main-first', false)
    const first = await f.host.send()
    await f.host.response(first, status)
    expect(await f.host.retry(false)).toEqual({ retry: false })
    expect(f.gets).toEqual([f.main])
    expect(f.lists()).toBe(0)
  })
}

test('OC2 a temporary vault refusal does not select another login', async () => {
  const f = await vaultLoginRefusalHost('main-first', true)
  f.refuse(
    new ClaustrumCredentialError(
      'credential_unavailable',
      'transient',
      'retry',
    ),
  )
  await expect(f.host.send()).rejects.toThrow(
    'Native custody refused: unavailable',
  )
  expect(f.gets).toEqual([f.main])
  expect(f.asks).toHaveLength(1)
  expect(f.lists()).toBe(0)
})

test('OC2 a signed-out login beside a used-up login still explains the reset', async () => {
  const f = await vaultLoginRefusalHost('main-first', false, false, false, {
    workUsedUp: true,
  })
  f.refuse()
  await expect(f.host.send()).rejects.toThrow(
    /signing in again.*weekly.*\d\d:\d\d UTC/is,
  )
  expect(f.gets).toEqual([f.main])
})

test('OC2 committed retry releases the signed-out choice before selecting another login', async () => {
  const f = await vaultLoginRefusalHost('main-first', true, false, true)
  const choose = spyOn(f.native, 'chooseAccount')
  const drop = spyOn(f.native, 'dropChoice')
  const first = await f.host.send()
  f.refuse()
  await f.host.response(first, 401)
  expect(await f.host.retry(false)).toEqual({ retry: true, delay: 0 })
  f.refuse(undefined, f.work)
  const spare = 'oauth:anthropic:spare'
  expect((await f.host.send()).headers.get('authorization')).toBe(
    `Bearer sk-ant-oat01-${spare}`,
  )
  expect(f.gets).toEqual([f.main, f.main, f.work, spare])
  expect(drop).toHaveBeenCalledTimes(1)
  const retryChoiceId = choose.mock.calls.find(
    ([input]) => input.phase === 'retry',
  )?.[0].choiceId
  expect(retryChoiceId).toBeString()
  expect(drop.mock.calls[0]?.[0]).toMatchObject({
    phase: 'retry',
    choiceId: retryChoiceId,
  })
  expect(f.asks.at(-1)).toEqual({ accounts: [spare], warm: undefined })
})

test('OC2 a cut reply on a newly signed-out vault login ends on that login', async () => {
  const f = await vaultLoginRefusalHost('main-first', true)
  const first = await f.host.send()
  expect(first.headers.get('authorization')).toBe(
    `Bearer sk-ant-oat01-${f.main}`,
  )
  await f.host.interrupted(first)
  expect(await f.host.retry(true, scope, continuationInput().error)).toEqual({
    retry: true,
    delay: 1234,
  })
  f.refuse()
  await expect(f.host.send()).rejects.toThrow(
    'This Claude login needs a new sign-in.',
  )
  expect(f.gets).toEqual([f.main, f.main])
})

test.each(['before a send', 'after a 401'] as const)(
  'OC2 lane start stops on its signed-out vault login %s',
  async (when) => {
    const f = await vaultWithFallback(false, { mode: 'main-first' })
    const wire = createNativeWirePolicy()
    const native = createNativeAnthropicSource({
      runtime: f.runtime,
      paths: f.paths,
      isLaneStart: wire.isLaneStart,
      requestOptions: wire.requestOptions,
    })
    cleanups.push(() => native.close())
    const host = await retryHost(native, { wire })
    const get = f.client.getScoped
    const gets: string[] = []
    let refuses = when === 'before a send'
    f.client.getScoped = async (input) => {
      gets.push(input.credentialId)
      if (refuses && input.credentialId === 'oauth:anthropic')
        throw new ClaustrumCredentialError(
          'needs_reauth',
          'auth_required',
          'reauth',
        )
      return get(input)
    }
    await host.observe([contextText('user', LANE_START_TEXT, 'msg_lane')])
    if (when === 'after a 401') {
      const first = await host.send()
      refuses = true
      await host.response(first, 401)
      await expect(host.retry(false)).rejects.toThrow(
        'This Claude login needs a new sign-in.',
      )
      expect(gets).toEqual(['oauth:anthropic', 'oauth:anthropic'])
      return
    }
    await expect(host.send()).rejects.toThrow(
      'This Claude login needs a new sign-in.',
    )
    expect(gets).toEqual(['oauth:anthropic'])
  },
)

test('refresh_failed: OC2 sends with a kept receipt but lane start refuses it', async () => {
  const f = await vault([7])
  const wire = createNativeWirePolicy()
  const native = createNativeAnthropicSource({
    runtime: f.runtime,
    paths: f.paths,
    isLaneStart: wire.isLaneStart,
    requestOptions: wire.requestOptions,
  })
  cleanups.push(() => native.close())
  const host = await retryHost(native, { wire })
  const first = await host.send()
  await host.response(first, 200)
  let reads = 0
  f.client.getScoped = async () => {
    reads++
    throw new ClaustrumCredentialError('refresh_failed', 'transient', 'retry')
  }
  const sent = await host.send()
  expect(sent.headers.get('authorization')).toBe('Bearer sk-ant-oat01-vault-7')
  await host.response(sent, 200)
  expect(reads).toBe(1)

  await host.observe([contextText('user', LANE_START_TEXT, 'msg_lane')])
  await expect(host.send()).rejects.toThrow()
  expect(reads).toBe(2)
})

test.each(['cachekeep', 'prime'])(
  'refresh_failed: OC2 %s authorization refuses a usable kept receipt',
  async (agent) => {
    const f = await vault([7])
    const native = source(f.runtime, f.paths)
    await f.runtime.authorizeVault('main')
    let reads = 0
    f.client.getScoped = async () => {
      reads++
      throw new ClaustrumCredentialError('refresh_failed', 'transient', 'retry')
    }
    await expect(
      native.authorizeAccount({ ...scope, agent }, 'main'),
    ).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(reads).toBe(1)
  },
)

test('OC2 serves, refreshes and resends a qualified local row with identical wire metadata', async () => {
  const qualified = `${identity}:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`
  const bare = await local()
  const baseline = await retryHost(source(bare.runtime, bare.paths))
  const bareScope = { ...scope, sessionID: 'ses_native_oc2_bare_person' }
  const firstBare = await baseline.send(bareScope)
  const userId = async (request: Request): Promise<string> =>
    JSON.parse(await request.clone().text()).metadata.user_id
  const bareUserId = await userId(firstBare)
  expect(JSON.parse(bareUserId).account_uuid).toBe(identity)
  await baseline.response(firstBare, 200, bareScope)
  await baseline.installation.dispose()
  const successor = 'sk-ant-oat01-qualified-oc2-successor'
  const refreshToken = mock(async () => ({
    access: successor,
    refresh: 'qualified-oc2-refresh',
    expires: Date.now() + 3600_000,
    expiresIn: 3600,
  }))
  const resolveIdentity = mock(async () => ({
    accountUuid: identity as ProviderAccountUuid,
    deviceId: 'fixture',
    sessionId: 'fixture',
  }))
  const fixture = await local(
    { refreshToken, resolveIdentity },
    cleanups,
    false,
    undefined,
    qualified,
  )
  const native = source(fixture.runtime, fixture.paths)
  const classify = spyOn(native, 'limitFromResponse')
  const host = await retryHost(native)
  const request = await host.send()
  expect(request.headers.get('authorization')).toBe(
    'Bearer sk-ant-oat01-native-only',
  )
  expect(await userId(request)).toBe(bareUserId)
  await host.response(request, 401)
  expect(refreshToken).toHaveBeenCalledTimes(1)
  const classification = classify.mock.results.at(-1)
  if (classification?.type !== 'return')
    throw new Error('Missing 401 classification')
  const limit = await classification.value
  expect(limit?.status).toBe(401)
  expect(limit?.reason).toMatch(/^local-newer:/)
  expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })
  const resend = await host.send()
  expect(resend.headers.get('authorization')).toBe(`Bearer ${successor}`)
  expect(await userId(resend)).toBe(bareUserId)
  expect(await host.response(resend, 200)).toHaveProperty('status', 200)
  expect(resolveIdentity).toHaveBeenCalledWith(successor, undefined, undefined)
  expect(
    (await fixture.runtime.read()).accounts.find(({ id }) => id === 'main')
      ?.accountIdentity,
  ).toBe(qualified)
})

const organizationA = `${identity}:aaaaaaaa-2222-4333-8444-555555555555`
const organizationB = `${identity}:bbbbbbbb-2222-4333-8444-555555555555`

test.each([
  [
    'serves when roster and assertion become qualified on the same credential',
    identity,
    organizationA,
    false,
    true,
  ],
  [
    'refuses when only the roster changes to another organization of the same credential',
    organizationA,
    organizationB,
    true,
    false,
  ],
] as const)(
  'OC2 vault 401 %s',
  async (_label, before, after, assertBare, retry) => {
    const f = await vault([7, 8], assertBare ? () => identity : before)
    if (assertBare) {
      f.setRosterIdentity(before)
      await f.runtime.vault.refresh(undefined, 'ready')
    }
    const host = await retryHost(source(f.runtime, f.paths))
    const served = await host.send()
    expect(served.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-vault-7',
    )

    f.setRosterIdentity(after)
    await f.runtime.vault.refresh(undefined, 'ready')
    await host.response(served, 401)
    expect(f.gets.map(({ credentialId }) => credentialId)).toEqual([
      'oauth:anthropic',
      'oauth:anthropic',
    ])
    expect(await host.retry(false)).toEqual(
      retry ? { retry: true, delay: 0 } : { retry: false },
    )
    if (retry) {
      const next = await host.send()
      expect(next.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-vault-8',
      )
      const body = JSON.parse(await next.text())
      expect(JSON.parse(body.metadata.user_id).account_uuid).toBe(identity)
    }
  },
)

test('a successful direct vault send builds six full account views', async () => {
  const f = await vault([7])
  const read = spyOn(f.runtime, 'read')
  cleanups.push(() => {
    read.mockRestore()
  })
  const host = await retryHost(source(f.runtime, f.paths))
  const request = await host.send()
  expect(request.url).toBe('https://api.anthropic.com/v1/messages?beta=true')
  expect(request.headers.get('authorization')).toBe(
    'Bearer sk-ant-oat01-vault-7',
  )
  expect(await host.response(request, 200)).toHaveProperty('status', 200)
  await host.installation.drain()
  expect(f.gets).toHaveLength(1)
  expect(read).toHaveBeenCalledTimes(6)
})

test('the installer retains subscription routing until replacement, terminal retry, idle or interruption', async () => {
  const f = await vault([7])
  const native = source(f.runtime, f.paths)
  const ended = spyOn(native, 'endRequest')
  cleanups.push(() => {
    ended.mockRestore()
  })
  const authorize = spyOn(native, 'authorizeAccount')
  const host = await retryHost(native)
  const endedIds = () => ended.mock.calls.map(([, id]) => id)
  const lastId = () => {
    const id = authorize.mock.calls.at(-1)?.[0].hostRequestId
    if (id === undefined) throw new Error('The send named no request')
    return id
  }
  const title = {
    ...scope,
    kind: 'title',
    agent: 'title',
  } as unknown as typeof scope

  // Finishing a response leaves the routing slot until the next request.
  await host.response(await host.send(), 200)
  await host.installation.drain()
  const first = lastId()
  expect(endedIds()).toEqual([])
  await host.send()
  const second = lastId()
  expect(second).not.toBe(first)
  expect(endedIds()).toEqual([first])
  // A retry decision the host declines ends the request.
  expect(await host.retry(false)).toEqual({ retry: false })
  expect(endedIds()).toEqual([first, second])

  // A title can still retry after the session's primary run goes idle.
  await host.send()
  const third = lastId()
  await host.send(title)
  const titled = lastId()
  await host.idle()
  expect(endedIds()).toEqual([first, second, third])
  await host.send()
  const fourth = lastId()
  await host.legacyIdle()
  expect(endedIds()).toEqual([first, second, third, fourth])
  // An interrupted run abandons the retries of every request kind.
  await host.send(title)
  const interruptedTitle = lastId()
  await host.interruptRun()
  expect(endedIds()).toEqual([
    first,
    second,
    third,
    fourth,
    titled,
    interruptedTitle,
  ])
  expect(
    ended.mock.calls.every(([session]) => session === scope.sessionID),
  ).toBe(true)
})

test.each([
  ['disabled', false, false],
  ['unreadable settings', false, true],
  ['broken unrelated pool-state', true, true],
] as const)(
  'the response uses current dump policy with %s',
  async (scenario, writesDump, globalFlag) => {
    const f = await vault([7])
    const paths = nativeVaultPaths(f.paths)
    const dir = join(dirname(f.paths.config), 'dumps')
    await mkdir(dir)
    const previous = process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
    process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dir
    cleanups.push(() => {
      resetDumpState()
      if (previous === undefined)
        delete process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
      else process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = previous
    })
    await f.store.updateSettings((settings) => ({
      ...settings,
      dump: { enabled: true },
    }))
    const host = await retryHost(source(f.runtime, f.paths))
    const request = await host.send()
    expect(isDumpEnabled()).toBe(true)
    if (scenario === 'disabled') {
      await f.store.updateSettings((settings) => ({
        ...settings,
        dump: { enabled: false },
      }))
    } else {
      const file =
        scenario === 'unreadable settings' ? paths.config : paths.state
      const original = (await exists(file)) ? await readFile(file) : undefined
      await writeFile(file, '{invalid-json', { mode: 0o600 })
      cleanups.push(() => (original ? writeFile(file, original) : rm(file)))
    }

    const response = await host.response(request, 200)
    expect(response.status).toBe(200)
    await host.installation.drain()
    const files = await readdir(dir)
    expect(files.some((name) => name.endsWith('.body.json'))).toBe(writesDump)
    expect(isDumpEnabled()).toBe(globalFlag)
  },
)

test.each(['custody store', 'standalone file'] as const)(
  'the response uses current dump policy after enabling it in the %s',
  async (policy) => {
    const f =
      policy === 'standalone file'
        ? await local(undefined, cleanups, true)
        : await vault([7])
    const dir = join(dirname(f.paths.config), 'dumps')
    await mkdir(dir)
    const previous = process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
    process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dir
    cleanups.push(() => {
      resetDumpState()
      if (previous === undefined)
        delete process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
      else process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = previous
    })
    const setStoreSwitch = (enabled: boolean) =>
      f.store.updateSettings((settings) => ({
        ...settings,
        dump: { enabled },
      }))
    await setStoreSwitch(false)
    const host = await retryHost(source(f.runtime, f.paths))
    const request = await host.send(scope, undefined, { stream: true })
    expect(isDumpEnabled()).toBe(false)
    expect(await readdir(dir)).toEqual([])
    if ('settingsService' in f) {
      const settings = f.settingsService
      await settings?.update(
        [{ setting: 'dump_enabled', value: true }],
        'opencode',
      )
      expect(settings?.resolve('opencode').dump_enabled).toBe(true)
    } else {
      await setStoreSwitch(true)
    }
    const messageId = 'msg_response_dump'
    const events = [
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: { id: messageId, model: scope.modelID, content: [] },
      })}\n\n`,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('')
    const opened =
      Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const upstream = new ReadableStream<Uint8Array>({ start: opened.resolve })
    const controller = await opened.promise
    let response: Response
    try {
      response = await host.rewriteResponse(
        request,
        new Response(upstream, {
          headers: { 'content-type': 'text/event-stream' },
        }),
      )
      controller.enqueue(new TextEncoder().encode(events))
      controller.close()
    } catch (error) {
      controller.error(error)
      throw error
    }
    expect(await response.text()).toContain(messageId)
    expect(response.status).toBe(200)
    await host.installation.drain()
    const files = await readdir(dir)
    expect(files.some((name) => name.endsWith('.body.json'))).toBe(true)
    const responseFiles = files.filter((name) =>
      name.endsWith('.response.json'),
    )
    expect(responseFiles).toHaveLength(1)
    const [artifact] = responseFiles
    if (!artifact) throw new Error('Missing response dump')
    const contents = await readFile(join(dir, artifact), 'utf8')
    const metadata: unknown = JSON.parse(contents)
    expect(metadata).toMatchObject({
      status: 200,
      message_id: messageId,
    })
    expect(isDumpEnabled()).toBe(true)
  },
)

const contextText = (
  role: 'user' | 'assistant',
  text: string,
  id?: string,
): SessionHooks['context']['messages'][number] => ({
  role,
  content: [{ type: 'text', text }],
  ...(id === undefined ? {} : { id: id as never }),
})

test('billing observes the last user even without an ID; lane start still uses the last identified user', async () => {
  const f = await vault([7])
  const host = await retryHost(source(f.runtime, f.paths), {
    wire: createNativeWirePolicy(),
  })
  const noId = contextText('user', 'unidentified')
  await host.observe([
    contextText('user', 'not the latest prompt', 'msg_old'),
    noId,
  ])
  expect(
    (await host.modelHeaders())[BILLING_LINEAGE_REQUEST_HEADER],
  ).toBeUndefined()

  await host.observe([contextText('user', LANE_START_TEXT, 'msg_lane')])
  const lane = await host.modelHeaders()
  expect(lane[BILLING_LINEAGE_REQUEST_HEADER]).toBeUndefined()
  expect(lane[LANE_START_REQUEST_HEADER]).toBe('1')

  await host.observe([contextText('user', LANE_START_TEXT, 'msg_lane'), noId])
  const trailing = await host.modelHeaders()
  expect(trailing[BILLING_LINEAGE_REQUEST_HEADER]).toBeUndefined()
  expect(trailing[LANE_START_REQUEST_HEADER]).toBe('1')

  await host.observe([
    contextText('user', 'real prompt', 'msg_real'),
    contextText('assistant', 'tail'),
  ])
  const ordinary = await host.modelHeaders()
  expect(ordinary[BILLING_LINEAGE_REQUEST_HEADER]).toBeDefined()
  expect(ordinary[LANE_START_REQUEST_HEADER]).toBeUndefined()
})

const wireCases = ['vault', 'local', 'continuation', 'refusal retry'] as const
const wirePromptId = 'aabbccdd-1111-4222-8333-abcdef012345'
// Pin the signed bytes to catch serialization changes. Also compare the HTTP
// prompt ID and the billing text, so a failure shows directly whether the
// turn's prompt ID or the previous request ID in the billing line changed.
const wireGolden = (digest: string, cch: string, previous = '', index = 1) => [
  digest,
  wirePromptId,
  `x-anthropic-billing-header: cc_version=2.1.358.cc6; cc_entrypoint=cli; cch=${cch};${previous} cc_prompt_id=${wirePromptId}; cc_turn_origin=human; cc_prompt_index=${index}; cc_turn_index=${index};`,
]
const directWire = wireGolden(
  'b0fae3ba7c8c802437fe7af418b1b3a644675cd00655a10f28c9c17e52643d98',
  'd885c',
)
const wireGoldens: Record<(typeof wireCases)[number], string[][]> = {
  vault: [directWire],
  local: [directWire],
  continuation: [
    directWire,
    wireGolden(
      '7d47e170dd58dd1c111c62f4101a40952ee0c860a3f49bed32741fe2bde51500',
      'b923b',
      ' cc_prev_req=req_wireFirst01;',
      2,
    ),
  ],
  'refusal retry': [
    wireGolden(
      'efda9e1504cdb82d4b8300ebb64f68009433a4ec1cca81882351a6aca98a5a74',
      'd885c',
    ),
    wireGolden(
      '8d6566bce3dc1768627d4d6cf531bbeee7b4dde3214ba75ae0a400e87f43cbe7',
      '9260f',
    ),
  ],
}
test.each(wireCases)(
  'signed request bytes and billing headers match the baseline: %s',
  async (scenario) => {
    const f = scenario === 'local' ? await local() : await vault([7])
    const uuid = spyOn(crypto, 'randomUUID')
    const stableIdentity = spyOn(
      core,
      'getClaudeCodeIdentityForVerifiedAccount',
    ).mockImplementation((accountIdentity, accountUuid) => ({
      accountIdentity,
      accountUuid,
      deviceId: 'd'.repeat(64),
      sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' as never,
    }))
    cleanups.push(() => {
      uuid.mockRestore()
      stableIdentity.mockRestore()
    })
    const wire = createNativeWirePolicy()
    const native = createNativeAnthropicSource({
      runtime: f.runtime,
      paths: f.paths,
      requestOptions: wire.requestOptions,
      responseOptions: wire.responseOptions,
      onRequestId: wire.onRequestId,
    })
    cleanups.push(() => native.close())
    const signatures: string[][] = []
    const record = (text: string, headers: Headers) => {
      const body = JSON.parse(text)
      const billing = body.system.find((part: { text?: string }) =>
        part.text?.startsWith('x-anthropic-billing-header:'),
      )?.text
      expect(billing).toMatch(/cch=[0-9a-f]{5};/)
      signatures.push([
        createHash('sha256').update(text).digest('hex'),
        headers.get('x-claude-code-prompt-id') ?? '',
        billing,
      ])
      return body
    }
    const modelID =
      scenario === 'refusal retry' ? 'claude-fable-5-2' : 'claude-opus-5-5'
    const input = {
      ...scope,
      modelID,
      sessionID: `ses_wire_${wireCases.indexOf(scenario)}`,
    }
    const sse = (event: string, data: object) =>
      `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`
    const reply = (model: string, refuses = false) =>
      sse('message_start', {
        message: { id: 'msg_wire_reply', model, usage: { input_tokens: 10 } },
      }) +
      (refuses
        ? ''
        : sse('content_block_start', {
            index: 0,
            content_block: { type: 'text', text: 'answer' },
          }) + sse('content_block_stop', { index: 0 })) +
      sse('message_delta', {
        delta: refuses
          ? {
              stop_reason: 'refusal',
              stop_details: {
                type: 'refusal',
                category: 'cyber',
                fallback_credit_token: 'synthetic_wire_credit',
              },
            }
          : { stop_reason: 'end_turn' },
        usage: { output_tokens: 2 },
      }) +
      sse('message_stop', {})
    const upstream = Object.assign(
      async (_url: unknown, init?: RequestInit) => {
        expect(scenario).toBe('refusal retry')
        const body = record(String(init?.body), new Headers(init?.headers))
        expect(body).toMatchObject({
          model: 'claude-opus-4-8',
          fallback_credit_token: 'synthetic_wire_credit',
        })
        return new Response(reply(body.model), {
          headers: {
            'content-type': 'text/event-stream',
            'request-id': 'req_wireFallback01',
          },
        })
      },
      { preconnect: fetch.preconnect },
    ) as typeof fetch
    const host = await retryHost(native, { wire, fetch: upstream })
    const prompt = contextText(
      'user',
      'test the signed payload',
      'msg_wire_prompt',
    )
    uuid.mockReturnValueOnce(wirePromptId)
    await host.observe([prompt], input)
    const messages = [{ role: 'user', content: 'test the signed payload' }]
    const send = () => host.send(input, undefined, { messages, stream: true })
    const first = await send()
    const firstBody = record(await first.clone().text(), first.headers)
    expect(first.headers.get('x-claude-code-prompt-id')).toBe(wirePromptId)
    expect(firstBody.thread).toMatchObject({ type: 'create' })
    const result = await host.response(
      first,
      200,
      input,
      { 'content-type': 'text/event-stream', 'request-id': 'req_wireFirst01' },
      reply(modelID, scenario === 'refusal retry'),
    )
    expect(host.body(result)).toContain('answer')
    if (scenario === 'continuation') {
      await host.observe([prompt, contextText('assistant', 'answer')], input)
      messages.push(
        { role: 'assistant', content: 'answer' },
        { role: 'user', content: 'continue the same prompt' },
      )
      const next = await send()
      expect(
        record(await next.clone().text(), next.headers).thread,
      ).toMatchObject({ type: 'continue' })
      expect(signatures.at(-1)?.[2]).toContain('cc_prev_req=req_wireFirst01;')
      await host.response(
        next,
        200,
        input,
        { 'content-type': 'text/event-stream' },
        reply(modelID),
      )
    }
    await host.installation.drain()
    expect(signatures).toEqual(wireGoldens[scenario])
  },
)

for (const mode of ['main-first', 'sticky-balanced'] as const) {
  test.each(localAuthRefusalScenarios)(
    `#916 OpenCode 2 ${mode}: %s`,
    async (scenario) => {
      const { paths, store, runtime } = await local()
      const alternateIdentity = '00000000-0000-4000-8000-000000000916'
      const alternateAccess = 'sk-ant-oat01-oc2-refusal-alternate'
      const alternate =
        scenario === 'live alternate' || scenario === 'quota-blocked alternate'
      await store.updateSettings((settings) => ({
        ...settings,
        routing: { mode },
        quota: {
          enabled: alternate,
          failClosedOnUnknownQuota: false,
          minimumRemaining: { five_hour: 10, seven_day: 10 },
        },
      }))
      if (alternate) {
        await store.add({
          id: 'alternate',
          identity: alternateIdentity,
          credential: {
            type: 'oauth',
            access: alternateAccess,
            refresh: 'oc2-alternate-refresh',
            expires: Date.now() + 3_600_000,
          },
        })
        const subject = await seedLocalAuthRefusal(paths, 'proven', 'alternate')
        await runtime.publishLocal(subject, {
          quota: {
            ...localAuthFixtureQuota(scenario === 'live alternate' ? 70 : 5),
            accountIdentity: alternateIdentity,
          },
        })
      }
      const waiting =
        scenario === 'validation wait' || scenario === 'stale record'
      await seedLocalAuthRefusal(
        paths,
        waiting
          ? scenario === 'stale record'
            ? 'stale'
            : 'validation'
          : 'dead',
      )
      const outbound = spyOn(globalThis, 'fetch').mockRejectedValue(
        new Error('Unexpected outbound request'),
      )
      cleanups.push(() => outbound.mockRestore())
      const host = await retryHost(source(runtime, paths))
      if (scenario === 'live alternate') {
        expect((await host.send()).headers.get('authorization')).toBe(
          `Bearer ${alternateAccess}`,
        )
      } else if (waiting) {
        await expect(host.send()).rejects.toThrow(
          "Claude couldn't confirm which account this login belongs to",
        )
      } else {
        const error = await host.send().catch((error: unknown) => error)
        expect(error).toMatchObject({
          name: 'NativeLocalReauthError',
          status: 401,
        })
        if (!(error instanceof Error)) throw new Error('Missing login refusal')
        expect(error.message).toStartWith(
          'Main Claude OAuth account requires re-login',
        )
        if (alternate) expect(error.message).toContain('quota floor')
      }
      expect(outbound).not.toHaveBeenCalled()
    },
  )
}

test.each(['scheduled check', 'reset account backoff'])(
  'a failed post-refresh Claude lookup in OpenCode 2 recovers by %s',
  async (recovery) => {
    const { paths, runtime, store } = await local({ now: () => Date.now() })
    const successor = `sk-ant-oat01-post-refresh-validation-${recovery.replaceAll(' ', '-')}`
    const requests: string[] = []
    let status = 403
    const http = spyOn(globalThis, 'fetch').mockImplementation((async (
      input: Parameters<typeof fetch>[0],
    ) => {
      const url = new URL(String(input))
      requests.push(url.pathname)
      if (url.href === TOKEN_URL)
        return Response.json({
          access_token: successor,
          refresh_token: 'post-refresh-successor',
          expires_in: 3600,
        })
      if (url.pathname === '/api/claude_cli/bootstrap')
        return Response.json(
          { oauth_account: { account_uuid: identity } },
          { status },
        )
      throw new Error(`Unexpected provider request: ${url.pathname}`)
    }) as typeof fetch)
    cleanups.push(() => http.mockRestore())

    const native = source(runtime, paths)
    const host = await retryHost(native)
    expect((await host.send()).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-native-only',
    )
    expect(
      await runtime.authorizeLocal('main', { intent: 'refresh' }),
    ).toMatchObject({
      status: 'refused',
      persisted: true,
      reason: 'validation-backoff',
    })
    const pool = await store.read()
    if (pool.status !== 'ready') throw new Error('Missing local pool')
    expect(pool.rows[0]?.credential).toMatchObject({ access: successor })
    const saved = await readNativeRuntime(paths.runtime, paths.storageId)
    if (saved.status !== 'ready') throw new Error('Missing runtime state')
    const entry = saved.state.accounts['primary-row']
    const retry = entry?.validationRetry
    if (!retry) throw new Error('Missing persisted validation retry')
    expect(retry.subject.version.accessFingerprint).toBe(
      tokenFingerprint(successor),
    )
    expect(entry.credentialValidation?.version.accessFingerprint).toBe(
      tokenFingerprint('sk-ant-oat01-native-only'),
    )
    expect(retry.nextRetryAt - retry.checkedAt).toBe(5 * 60_000)

    status = 200
    const time = new Date(retry.nextRetryAt).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    })
    const refusal = `Claude couldn't confirm which account this login belongs to. It will check again at ${time}. To check now, use Reset account backoff in /claude.`
    await atTime(retry.nextRetryAt - 1, async () => {
      await expect(host.send()).rejects.toThrow(refusal)
    })
    expect(requests).toEqual([
      new URL(TOKEN_URL).pathname,
      '/api/claude_cli/bootstrap',
    ])

    if (recovery === 'reset account backoff') {
      const capabilities = createNativeMenuCapabilities({
        runtime,
        source: native,
        start: async () => {},
      })
      cleanups.push(() => capabilities.close())
      const menu = createNativeMenuExecutor({
        host: 'opencode',
        dispatch: capabilities.dispatch,
      })
      expect(
        (
          await menu.execute(
            { action: 'reset-backoff', values: {} },
            {
              interactive: true,
              custodyMode: 'local',
            },
          )
        ).status,
      ).toBe('executed')
    }
    await atTime(
      recovery === 'scheduled check' ? retry.nextRetryAt : retry.checkedAt + 1,
      async () => {
        expect((await host.send()).headers.get('authorization')).toBe(
          `Bearer ${successor}`,
        )
      },
    )
    expect(requests).toEqual([
      new URL(TOKEN_URL).pathname,
      '/api/claude_cli/bootstrap',
      '/api/claude_cli/bootstrap',
    ])
  },
)

test('host retry cap bounds OpenCode 2 upstream 93151s headers and installer delays', async () => {
  for (const confirmed of [false, true]) {
    const fixture = await vaultWithFallback()
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native)
    const first = await host.send()
    const response = await host.response(first, 429, scope, {
      'retry-after': '93151',
      'retry-after-ms': '93151000',
      ...(confirmed
        ? {
            'anthropic-ratelimit-unified-7d-status': 'rejected',
            'anthropic-ratelimit-unified-7d-reset': String(
              Math.floor(Date.now() / 1000) + 93_151,
            ),
          }
        : {}),
    })
    expect(response.headers.get('retry-after')).toBe('900')
    expect(response.headers.get('retry-after-ms')).toBe('900000')
  }
  const fixture = await vaultWithFallback()
  const host = await retryHost(source(fixture.runtime, fixture.paths))
  const first = await host.send()
  await host.response(first, 200)
  expect(
    await host.retry(
      true,
      scope,
      { type: 'unknown', message: 'retryable transport error' },
      93_151_000,
    ),
  ).toEqual({ retry: true, delay: 900_000 })
})

describe('OC2 interrupted-read continuation (requires common-auth 0.36.0)', () => {
  test('a sticky session continues on the same account after visible output and a failed body read', async () => {
    const fixture = await vaultWithFallback()
    const native = source(fixture.runtime, fixture.paths)
    const choose = spyOn(native, 'chooseAccount')
    const retry = spyOn(native, 'retrySameAccount')
    const host = await retryHost(native)
    const first = await host.send()
    expect(first.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic',
    )
    await native.drainRoutingPublications()
    const { routingPath } = await fixture.runtime.read()
    if (!routingPath) throw new Error('Missing sticky routing path')
    const pin = await readFile(routingPath, 'utf8')
    await host.interrupted(first)
    expect(await host.retry(true, scope, continuationInput().error)).toEqual({
      retry: true,
      delay: 1234,
    })
    expect(retry).toHaveBeenCalledTimes(1)
    expect(retry.mock.calls[0]?.[0]).toMatchObject({
      accountId: 'main',
      continuation: 'interrupted-read',
    })
    expect(retry.mock.calls[0]?.[0].limit).toBeUndefined()
    const next = await host.send()
    expect(next.headers.get('authorization')).toBe(
      first.headers.get('authorization'),
    )
    expect(choose).toHaveBeenCalledTimes(1)
    expect(
      host.installation.installation.accountFor(scope.sessionID, scope.kind),
    ).toBe('main')
    await native.drainRoutingPublications()
    expect(await readFile(routingPath, 'utf8')).toBe(pin)
  })

  test('a mid-body reset with server-side fallback names ECONNRESET and common-auth still continues the reply', async () => {
    const fixture = await vaultWithFallback()
    const native = source(fixture.runtime, fixture.paths)
    const retry = spyOn(native, 'retrySameAccount')
    const host = await retryHost(native)
    const fableScope = { ...scope, modelID: 'claude-fable-5-2' }
    const first = await host.send(fableScope)
    expect(first.headers.get('anthropic-beta')).toContain(
      core.SERVER_SIDE_FALLBACK_BETA,
    )

    const failure = Object.assign(
      new Error(
        "read failed at '/Users/ada/.config/pool.json' Bearer sk-ant-oat01-oc2SecretBearerToken99: provider says subscription expired",
      ),
      { code: 'ECONNRESET' },
    )
    const thrown = await host.interrupted(first, fableScope, {}, failure)
    expect(thrown.message).toBe(
      'Connection lost before the reply was complete (ECONNRESET)',
    )
    expect((thrown as Error & { code?: string }).code).toBe('ECONNRESET')
    expect(Object.hasOwn(thrown, 'cause')).toBe(false)
    expect(thrown.stack ?? '').not.toContain('oc2SecretBearerToken')
    expect(thrown.stack ?? '').not.toContain('subscription expired')
    expect(thrown.stack ?? '').not.toContain('/Users/ada/.config')

    // OpenCode 2 reports a failed HTTP body read to session.retry as
    // provider.transport with a Connection lost message; common-auth's
    // installer continues on the same account when it saw the body read fail.
    expect(
      await host.retry(true, fableScope, {
        type: 'provider.transport',
        message: `Connection lost while reading the response: ${thrown.message}`,
      }),
    ).toEqual({ retry: true, delay: 1234 })
    expect(retry).toHaveBeenCalledTimes(1)
    expect(retry.mock.calls[0]?.[0]).toMatchObject({
      accountId: 'main',
      continuation: 'interrupted-read',
    })
    expect(retry.mock.calls[0]?.[0].limit).toBeUndefined()
  })

  test.each(['disabled', 'identity', 'model-scope'] as const)(
    'the installed continuation refuses an account changed during the attempt: %s',
    async (change) => {
      const fixture = await vaultWithFallback()
      const native = source(fixture.runtime, fixture.paths)
      const choose = spyOn(native, 'chooseAccount')
      const retry = spyOn(native, 'retrySameAccount')
      const host = await retryHost(native)
      const input = { ...scope, modelID: 'claude-fable-5-1' }
      const first = await host.send(input)
      const snapshot = await fixture.runtime.read()
      const checkedAt = Date.now()
      const read = spyOn(fixture.runtime, 'read').mockResolvedValue({
        ...snapshot,
        accounts: snapshot.accounts.map((account) =>
          account.id !== 'main'
            ? account
            : {
                ...account,
                ...(change === 'disabled' ? { enabled: false } : {}),
                ...(change === 'identity'
                  ? { accountIdentity: changedIdentity }
                  : {}),
                ...(change === 'model-scope'
                  ? {
                      quota: {
                        checkedAt,
                        five_hour: {
                          usedPercent: 0,
                          remainingPercent: 100,
                          checkedAt,
                        },
                        seven_day: {
                          usedPercent: 0,
                          remainingPercent: 100,
                          checkedAt,
                        },
                        scoped: [
                          {
                            id: 'seven_day_fable',
                            title: 'Fable weekly',
                            modelName: 'Fable 5.1',
                            modelId: input.modelID,
                            remainingPercent: 0,
                            usedPercent: 100,
                            checkedAt,
                          },
                        ],
                      },
                    }
                  : {}),
              },
        ),
      })
      try {
        await host.interrupted(first, input)
        expect(
          await host.retry(true, input, continuationInput(input).error),
        ).toEqual({ retry: false })
        expect(retry).toHaveBeenCalledTimes(1)
        expect(await retry.mock.results[0]?.value).toBeUndefined()
        expect(choose).toHaveBeenCalledTimes(1)
      } finally {
        read.mockRestore()
      }
    },
  )
})

describe('OC2 interrupted-read chain (requires common-auth 0.78.0)', () => {
  const defaultBearer = 'Bearer sk-ant-oat01-oauth:anthropic'
  const workBearer = 'Bearer sk-ant-oat01-oauth:anthropic:work'
  const lostRead = continuationInput().error
  const approved = { retry: true, delay: 1234 }
  const completedReply = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_chain","content":[{"type":"text","text":"answer"}]}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('')

  /** Collects every billing row the plugin reports, without answering routing. */
  function billingRows() {
    const globals = globalThis as Record<symbol, unknown>
    const key = Symbol.for('cortexkit.routing')
    const rows: Record<string, unknown>[] = []
    globals[key] = () => ({
      report: (payload: Record<string, unknown>) => {
        if (payload.kind === 'billing') rows.push(payload)
      },
    })
    cleanups.push(() => {
      delete globals[key]
    })
    return rows
  }

  test('a reply that loses its connection three times stays on its login, with a fresh authorization each time', async () => {
    const fixture = await vaultWithFallback()
    const native = source(fixture.runtime, fixture.paths)
    const rows = billingRows()
    const choose = spyOn(native, 'chooseAccount')
    const authorize = spyOn(native, 'authorizeAccount')
    const read = spyOn(fixture.client, 'getScoped')
    const host = await retryHost(native)
    let request = await host.send()
    for (const attempt of [1, 2, 3]) {
      const reads = read.mock.calls.length
      await host.interrupted(request)
      expect(
        await host.retry(true, scope, lostRead, undefined, attempt),
      ).toEqual(approved)
      request = await host.send()
      expect(request.headers.get('authorization')).toBe(defaultBearer)
      expect(authorize).toHaveBeenCalledTimes(attempt + 1)
      expect(read.mock.calls.length).toBe(reads + 1)
    }
    await host.streamed(request, completedReply)
    await host.installation.drain()
    // Reports go out in the background, one for each send.
    while (rows.length < 4)
      await new Promise((resolve) => setImmediate(resolve))
    expect(choose).toHaveBeenCalledTimes(1)
    expect(rows).toHaveLength(4)
    expect(new Set(rows.map((row) => row.attempt_id)).size).toBe(4)
    expect(new Set(rows.map((row) => row.credential_id))).toEqual(
      new Set(['oauth:anthropic']),
    )
  })

  test('the host retry limit ends a chain of lost reads', async () => {
    const fixture = await vaultWithFallback()
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    const request = await host.send()
    await host.interrupted(request)
    expect(await host.retry(true, scope, lostRead, undefined, 12)).toEqual({
      retry: false,
    })
  })

  test('a continuation stops when its login needs a new sign-in before the second loss', async () => {
    const fixture = await vaultWithFallback()
    const native = source(fixture.runtime, fixture.paths)
    const choose = spyOn(native, 'chooseAccount')
    const host = await retryHost(native)
    await host.interrupted(await host.send())
    expect(await host.retry(true, scope, lostRead)).toEqual(approved)
    const second = await host.send()
    fixture.setState('oauth:anthropic', 'needs_reauth')
    await fixture.runtime.vault.refresh()
    await host.interrupted(second)
    expect(await host.retry(true, scope, lostRead, undefined, 2)).toEqual({
      retry: false,
    })
    expect(choose).toHaveBeenCalledTimes(1)
  })

  /** A cut reply that is approved to go on after its login was used up. */
  async function usedUpReply(
    options?: Parameters<typeof vaultWithFallback>[1],
  ) {
    const fixture = await vaultWithFallback(false, options)
    const native = source(fixture.runtime, fixture.paths)
    const choose = spyOn(native, 'chooseAccount')
    const host = await retryHost(native)
    await host.interrupted(await host.send(), scope, fiveHourUsedUp())
    expect(await host.retry(true, scope, lostRead)).toEqual(approved)
    return { fixture, native, choose, host }
  }

  test.each(['sticky-balanced', 'main-first'] as const)(
    'a cut reply that itself used up the included limit goes on with the next login: %s',
    async (mode) => {
      const rows = billingRows()
      const { host, choose } = await usedUpReply({ mode })
      const moved = await host.send()
      expect(moved.headers.get('authorization')).toBe(workBearer)
      expect(choose).toHaveBeenCalledTimes(2)
      expect(choose.mock.calls[1]?.[0]).toMatchObject({
        phase: 'request',
        previousAccountId: 'main',
        excluded: ['main'],
        rerouteFrom: { accountId: 'main', limit: { exhausted: true } },
      })
      expect(choose.mock.calls[1]?.[0]).not.toHaveProperty('pinnedAccountId')
      // The second login keeps the reply after another loss.
      await host.interrupted(moved)
      expect(await host.retry(true, scope, lostRead, undefined, 2)).toEqual(
        approved,
      )
      const last = await host.send()
      expect(last.headers.get('authorization')).toBe(workBearer)
      expect(choose).toHaveBeenCalledTimes(2)
      await host.streamed(last, completedReply)
      await host.installation.drain()
      // Reports go out in the background, one for each send.
      while (rows.length < 3)
        await new Promise((resolve) => setImmediate(resolve))
      expect(rows.map((row) => row.credential_id)).toEqual([
        'oauth:anthropic',
        'oauth:anthropic:work',
        'oauth:anthropic:work',
      ])
    },
  )

  test.each(['used up too', 'signed out'] as const)(
    'a used-up cut reply ends with the reset time when the other login is %s',
    async (other) => {
      const f = await usedUpReply()
      if (other === 'signed out') {
        f.fixture.setState('oauth:anthropic:work', 'needs_reauth')
        await f.fixture.runtime.vault.refresh()
      } else {
        // Another chat, which starts on the login that is still free.
        const chat = { ...scope, sessionID: 'ses_other_chat' }
        const request = await f.host.send(chat)
        expect(request.headers.get('authorization')).toBe(workBearer)
        await f.host.response(request, 200, chat, fiveHourUsedUp(4))
      }
      await expect(f.host.send()).rejects.toThrow(noneFreeText)
      await expect(f.host.send()).rejects.toThrow()
    },
  )

  test.each(['signed out', 'turned off'] as const)(
    'a login that is %s ends the turn, also when it is used up',
    async (change) => {
      const f = await usedUpReply()
      if (change === 'signed out')
        f.fixture.setState('oauth:anthropic', 'needs_reauth')
      else await f.fixture.runtime.setEnabled('main', false)
      await f.fixture.runtime.vault.refresh()
      await expect(f.host.send()).rejects.toThrow()
      expect(f.choose).toHaveBeenCalledTimes(1)
      expect(await f.host.retry(true, scope, undefined, undefined, 2)).toEqual({
        retry: false,
      })
    },
  )

  /** Changes the view of the default login once `change` is called. */
  async function changingLogin() {
    const fixture = await vaultWithFallback()
    let quota: ((id: string) => core.OAuthQuotaSnapshot) | undefined
    let floor = 0
    const native = source(
      {
        ...fixture.runtime,
        async read(model) {
          const snapshot = await fixture.runtime.read(model)
          return {
            ...snapshot,
            policyStorage: {
              ...snapshot.policyStorage,
              ...(floor && {
                quota: {
                  enabled: true,
                  checkIntervalMinutes: 60,
                  minimumRemaining: { five_hour: floor },
                },
              }),
            },
            accounts: snapshot.accounts.map((row) =>
              quota ? { ...row, quota: quota(row.id) } : row,
            ),
          }
        },
      },
      fixture.paths,
    )
    const host = await retryHost(native)
    return {
      host,
      choose: spyOn(native, 'chooseAccount'),
      /** Usage checks that put only the default login below the person's floor. */
      belowFloor(left: number) {
        const checkedAt = Date.now()
        floor = 20
        const window = (remainingPercent: number) => ({
          usedPercent: 100 - remainingPercent,
          remainingPercent,
          checkedAt,
          resetsAt: new Date(checkedAt + 3 * 3600_000).toISOString(),
        })
        quota = (id) => ({
          accountIdentity: id === 'main' ? identity : fallbackIdentity,
          source: 'poll',
          checkedAt,
          five_hour: window(id === 'main' ? left : 90),
          seven_day: window(90),
        })
      },
    }
  }

  test("a floor that stops the login of a cut reply doesn't move the reply", async () => {
    const f = await changingLogin()
    await f.host.interrupted(await f.host.send())
    expect(await f.host.retry(true, scope, lostRead)).toEqual(approved)
    f.belowFloor(5)
    await expect(f.host.send()).rejects.toThrow()
    expect(f.choose).toHaveBeenCalledTimes(1)
  })

  test.each([0, 5])(
    'a usage check that shows %i percent left decides at the retry whether the reply moves',
    async (left) => {
      const f = await changingLogin()
      await f.host.interrupted(await f.host.send())
      f.belowFloor(left)
      const decision = await f.host.retry(true, scope, lostRead)
      if (left) {
        expect(decision).toEqual({ retry: false })
        return
      }
      expect(decision).toEqual(approved)
      expect((await f.host.send()).headers.get('authorization')).toBe(
        workBearer,
      )
      expect(f.choose).toHaveBeenCalledTimes(2)
      expect(f.choose.mock.calls[1]?.[0]).toMatchObject({
        phase: 'request',
        rerouteFrom: { accountId: 'main', limit: { exhausted: true } },
      })
    },
  )

  test('a paid reply is never continued', async () => {
    const fixture = await local()
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    const host = await retryHost(sourceWithQuotaReply(fixture))
    let request = await host.send()
    if (!request.headers.has('x-api-key')) {
      await host.response(request, 429)
      expect(await host.retry()).toMatchObject({ retry: true })
      request = await host.send()
    }
    expect(request.headers.get('x-api-key')).toBe('synthetic-api-key')
    await host.interrupted(request)
    expect(await host.retry(true, scope, lostRead, undefined, 2)).toEqual({
      retry: false,
    })
  })

  test('a send that recovered a rejected token before its output is not continued', async () => {
    const fixture = await vault([7, 8, 9])
    const native = source(fixture.runtime, fixture.paths)
    const retry = spyOn(native, 'retrySameAccount')
    const host = await retryHost(native)
    await host.response(await host.send(), 401)
    expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })
    const recovered = await host.send()
    expect(recovered.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-vault-8',
    )
    await host.interrupted(recovered)
    expect(await host.retry(true, scope, lostRead, undefined, 2)).toEqual({
      retry: false,
    })
    expect(retry).toHaveBeenCalledTimes(1)
  })

  test('a continuation that fails before its own output asks only for the login that showed the reply', async () => {
    const fixture = await vaultWithFallback()
    const native = source(fixture.runtime, fixture.paths)
    const choose = spyOn(native, 'chooseAccount')
    const host = await retryHost(native)
    await host.interrupted(await host.send())
    expect(await host.retry(true, scope, lostRead)).toEqual(approved)
    await host.response(await host.send(), 500)
    expect(await host.retry(true, scope, undefined, undefined, 2)).toEqual(
      approved,
    )
    expect((await host.send()).headers.get('authorization')).toBe(defaultBearer)
    expect(choose).toHaveBeenCalledTimes(2)
    expect(choose.mock.calls[0]?.[0]).not.toHaveProperty('pinnedAccountId')
    expect(choose.mock.calls[1]?.[0]).toMatchObject({
      phase: 'request',
      pinnedAccountId: 'main',
    })
  })

  test('a continuation that meets a proved limit goes on with another login, which then keeps the reply', async () => {
    const fixture = await vaultWithFallback()
    const native = source(fixture.runtime, fixture.paths)
    const choose = spyOn(native, 'chooseAccount')
    const host = await retryHost(native)
    await host.interrupted(await host.send())
    expect(await host.retry(true, scope, lostRead)).toEqual(approved)
    await host.response(await host.send(), 429, scope, fiveHourUsedUp())
    expect(await host.retry(false, scope, undefined, undefined, 2)).toEqual({
      retry: true,
      delay: 0,
    })
    expect(choose.mock.calls[1]?.[0]).toMatchObject({
      phase: 'retry',
      rerouteFrom: { accountId: 'main', limit: { exhausted: true } },
    })
    expect(choose.mock.calls[1]?.[0]).not.toHaveProperty('pinnedAccountId')
    const moved = await host.send()
    expect(moved.headers.get('authorization')).toBe(workBearer)
    await host.interrupted(moved)
    expect(await host.retry(true, scope, lostRead, undefined, 3)).toEqual(
      approved,
    )
    expect((await host.send()).headers.get('authorization')).toBe(workBearer)
    expect(choose).toHaveBeenCalledTimes(2)
  })

  test('a continuation that meets a short rate limit stays on its login', async () => {
    const fixture = await vaultWithFallback()
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    await host.interrupted(await host.send())
    expect(await host.retry(true, scope, lostRead)).toEqual(approved)
    await host.response(await host.send(), 429, scope, { 'retry-after': '30' })
    expect(await host.retry(false, scope, undefined, undefined, 2)).toEqual({
      retry: true,
      delay: 30_000,
    })
    expect((await host.send()).headers.get('authorization')).toBe(defaultBearer)
  })

  test('a continuation that meets a proved limit ends when no other login is free', async () => {
    const fixture = await vaultWithFallback()
    fixture.setState('oauth:anthropic:work', 'needs_reauth')
    await fixture.runtime.vault.refresh()
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    await host.interrupted(await host.send())
    expect(await host.retry(true, scope, lostRead)).toEqual(approved)
    await host.response(await host.send(), 429, scope, fiveHourUsedUp())
    expect(await host.retry(false, scope, undefined, undefined, 2)).toEqual({
      retry: false,
    })
  })

  test.each(['credential lookup', 'account choice'] as const)(
    'a continuation whose %s fails ends the turn and never moves the reply',
    async (step) => {
      const fixture = await vaultWithFallback()
      const native = source(fixture.runtime, fixture.paths)
      const host = await retryHost(native)
      await host.interrupted(await host.send())
      expect(await host.retry(true, scope, lostRead)).toEqual(approved)
      const choose = spyOn(native, 'chooseAccount')
      if (step === 'credential lookup')
        spyOn(native, 'authorizeAccount').mockImplementationOnce(async () => {
          throw new Error('vault outage')
        })
      else {
        await host.response(await host.send(), 500)
        expect(await host.retry(true, scope, undefined, undefined, 2)).toEqual(
          approved,
        )
        choose.mockImplementationOnce(async () => {
          throw new Error('account file busy')
        })
      }
      await expect(host.send()).rejects.toThrow()
      expect(await host.retry(true, scope, undefined, undefined, 3)).toEqual({
        retry: false,
      })
      // Only the next message asks again, and it is free to choose.
      await host.send()
      expect(choose.mock.calls.at(-1)?.[0]).not.toHaveProperty(
        'pinnedAccountId',
      )
    },
  )

  /** A cut reply whose next credential lookups fail with these errors. */
  async function failingLookup(failures: unknown[]) {
    const fixture = await vaultWithFallback()
    const pauses: number[] = []
    let now = Date.now()
    let onPause: ((signal?: AbortSignal) => unknown) | undefined
    const native = source(fixture.runtime, fixture.paths, cleanups, {
      now: () => now,
      sleep: async (ms, signal) => {
        pauses.push(ms)
        now += ms
        await onPause?.(signal)
      },
    })
    const choose = spyOn(native, 'chooseAccount')
    const host = await retryHost(native)
    const first = await host.send()
    const read = fixture.runtime.authorizeVault.bind(fixture.runtime)
    const lookUp = spyOn(fixture.runtime, 'authorizeVault').mockImplementation(
      async (...args) => {
        if (failures.length) throw failures.shift()
        return read(...args)
      },
    )
    cleanups.push(() => lookUp.mockRestore())
    const cut = async () => {
      await host.interrupted(first)
      expect(await host.retry(true, scope, lostRead)).toEqual(approved)
    }
    return {
      fixture,
      native,
      host,
      choose,
      lookUp,
      pauses,
      cut,
      pausing: (run: typeof onPause) => {
        onPause = run
      },
    }
  }
  const passing = (count: number) =>
    Array.from({ length: count }, () => new core.NativeTransientAccountError())

  test('a cut reply outlasts a passing failure of its credential lookup on its own login', async () => {
    const f = await failingLookup(passing(2))
    await f.cut()
    expect((await f.host.send()).headers.get('authorization')).toBe(
      defaultBearer,
    )
    expect(f.pauses).toEqual([500, 1_000])
    expect(f.lookUp.mock.calls.map(([login]) => login)).toEqual([
      'main',
      'main',
      'main',
    ])
    expect(f.choose).toHaveBeenCalledTimes(1)
  })

  test('a credential lookup that keeps failing ends the cut reply after about ten seconds', async () => {
    const f = await failingLookup(passing(20))
    await f.cut()
    await expect(f.host.send()).rejects.toBeInstanceOf(
      core.NativeTransientAccountError,
    )
    expect(f.pauses).toEqual([500, 1_000, 2_000, 3_000, 3_000])
    expect(f.choose).toHaveBeenCalledTimes(1)
    expect(await f.host.retry(true, scope, undefined, undefined, 2)).toEqual({
      retry: false,
    })
  })

  test('a lookup that is no continuation, or fails for good, is not made again', async () => {
    const f = await failingLookup([])
    f.lookUp.mockImplementationOnce(async () => {
      throw new core.NativeTransientAccountError()
    })
    await expect(
      f.host.send({ ...scope, sessionID: 'ses_first_send' }),
    ).rejects.toBeInstanceOf(core.NativeTransientAccountError)
    await f.cut()
    f.lookUp.mockImplementationOnce(async () => {
      throw new Error('vault outage')
    })
    await expect(f.host.send()).rejects.toThrow('vault outage')
    expect(f.pauses).toEqual([])
  })

  test.each(['is turned off', 'now holds another account'] as const)(
    'a login that %s during such a pause ends the cut reply',
    async (change) => {
      const f = await failingLookup(passing(1))
      await f.cut()
      f.pausing(async () => {
        if (change === 'is turned off')
          await f.fixture.runtime.setEnabled('main', false)
        else f.fixture.setDefaultIdentity(changedIdentity)
        await f.fixture.runtime.vault.refresh()
      })
      await expect(f.host.send()).rejects.toThrow()
      expect(f.pauses).toEqual([500])
      expect(f.lookUp).toHaveBeenCalledTimes(1)
      expect(f.choose).toHaveBeenCalledTimes(1)
    },
  )

  test.each(['the request is stopped', 'the plugin closes'] as const)(
    'a pause between two credential lookups ends at once when %s',
    async (ending) => {
      const f = await failingLookup(passing(20))
      await f.cut()
      const paused = Promise.withResolvers<void>()
      f.pausing(() => {
        paused.resolve()
        return new Promise(() => {})
      })
      const stop = new AbortController()
      const sent = f.host.send(scope, undefined, {}, stop.signal)
      void sent.catch(() => {})
      await paused.promise
      if (ending === 'the request is stopped') stop.abort()
      else void f.native.close()
      await expect(sent).rejects.toMatchObject({ name: 'AbortError' })
      expect(f.pauses).toEqual([500])
      expect(f.lookUp).toHaveBeenCalledTimes(1)
    },
  )

  /**
   * Two logins with use_extra_usage on. The usage checks show how much of each
   * login's five-hour limit is left, and that extra usage is still available.
   */
  async function onExtraUsage(
    mode: 'main-first' | 'fallback-first' | 'sticky-balanced',
    left: { work: number; floor?: number },
  ) {
    const fixture = await vaultWithFallback(false, {
      mode: mode === 'sticky-balanced' ? mode : 'main-first',
    })
    let mainLeft = 90
    const money = { currency: 'USD', exponent: 2 }
    const native = source(
      {
        ...fixture.runtime,
        async read(model) {
          const snapshot = await fixture.runtime.read(model)
          const checkedAt = Date.now()
          const window = (remainingPercent: number) => ({
            usedPercent: 100 - remainingPercent,
            remainingPercent,
            checkedAt,
            resetsAt: new Date(checkedAt + 3 * 3600_000).toISOString(),
          })
          return {
            ...snapshot,
            policyStorage: {
              ...snapshot.policyStorage,
              routing: { mode, useExtraUsage: true },
              quota: {
                enabled: true,
                checkIntervalMinutes: 60,
                ...(left.floor && {
                  minimumRemaining: { seven_day: left.floor },
                }),
              },
            },
            accounts: snapshot.accounts.map((row) => ({
              ...row,
              quota: {
                accountIdentity: row.accountIdentity,
                source: 'poll' as const,
                checkedAt,
                five_hour: window(row.id === 'main' ? mainLeft : left.work),
                seven_day: window(row.id === 'main' ? 90 : 50),
                extraUsage: {
                  used: { ...money, amountMinor: 100 },
                  limit: { ...money, amountMinor: 1000 },
                  exhausted: false,
                },
              },
            })),
          }
        },
      },
      fixture.paths,
    )
    const host = await retryHost(native)
    const first = await host.send()
    const cut = async () => {
      expect(first.headers.get('authorization')).toBe(defaultBearer)
      await host.interrupted(first)
      mainLeft = 0
      expect(await host.retry(true, scope, lostRead)).toEqual(approved)
    }
    return {
      fixture,
      host,
      cut,
      bearer: async (input = scope) =>
        (await host.send(input)).headers.get('authorization'),
    }
  }

  test('with extra usage on, a used-up cut reply goes on with a login that has included room', async () => {
    const f = await onExtraUsage('main-first', { work: 60 })
    await f.cut()
    expect(await f.bearer()).toBe(workBearer)
    expect(await f.bearer({ ...scope, sessionID: 'ses_new_message' })).toBe(
      workBearer,
    )
  })

  test('with extra usage on, such a reply also moves after its next send failed without output', async () => {
    const f = await onExtraUsage('main-first', { work: 60 })
    f.fixture.setState('oauth:anthropic:work', 'needs_reauth')
    await f.fixture.runtime.vault.refresh()
    await f.cut()
    const again = await f.host.send()
    expect(again.headers.get('authorization')).toBe(defaultBearer)
    await f.host.response(again, 500)
    expect(await f.host.retry(true, scope, undefined, undefined, 2)).toEqual(
      approved,
    )
    f.fixture.setState('oauth:anthropic:work', 'active')
    await f.fixture.runtime.vault.refresh()
    expect(await f.bearer()).toBe(workBearer)
  })

  test.each([
    ['the other login is used up too', { work: 0 }],
    ["the other login is below the person's floor", { work: 60, floor: 70 }],
    ['the other login is turned off', { work: 60 }],
    ["the other login's credential can't be read", { work: 60 }],
  ] as const)(
    'with extra usage on, a used-up cut reply stays on its login when %s',
    async (reason, left) => {
      const f = await onExtraUsage('main-first', left)
      const { runtime, client } = f.fixture
      const work = (await runtime.read()).accounts.find(
        (row) => row.id !== 'main',
      )
      if (!work) throw new Error('Missing second login')
      if (reason.endsWith('turned off'))
        await runtime.setEnabled(work.id, false)
      if (reason.endsWith("can't be read")) {
        const get = client.getScoped.bind(client)
        client.getScoped = async (input) => {
          if (input.credentialId === work.credentialId)
            throw new Error('vault outage')
          return get(input)
        }
      }
      await f.cut()
      expect(await f.bearer()).toBe(defaultBearer)
    },
  )

  test('with extra usage on, a sticky-balanced chat stays on its login, as with a new message', async () => {
    const f = await onExtraUsage('sticky-balanced', { work: 60 })
    await f.cut()
    expect(await f.bearer()).toBe(defaultBearer)
    expect(await f.bearer()).toBe(defaultBearer)
  })

  test("the installer's log lines name an error by class and code, not by its text", async () => {
    const lines: unknown[][] = []
    const fixture = await vaultWithFallback()
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native, {
      log: { warn: (...line) => void lines.push(line) },
    })
    const secret = "open '/Users/ada/.config/opencode/pool.json'"
    for (const error of [
      new Error(`EACCES: permission denied, ${secret}`),
      Object.assign(new TypeError(`failed to ${secret}`), { code: 'EBUSY' }),
      new core.NativeTransientAccountError(),
    ]) {
      await host.response(await host.send(), 429)
      spyOn(native, 'chooseAccount').mockImplementationOnce(async () => {
        throw error
      })
      await host.retry()
      await host.interruptRun()
    }
    const message =
      'opencode2 auth chooseAccount threw while the retry hook looked for another account; the host decides the retry'
    const { sessionID } = scope
    expect(lines).toEqual([
      [message, { sessionID, name: 'Error', code: 'EACCES' }],
      [message, { sessionID, name: 'TypeError', code: 'EBUSY' }],
      [
        message,
        {
          sessionID,
          name: 'NativeTransientAccountError',
          code: 'ECONNRESET',
        },
      ],
    ])
  })

  test.each(['between', 'during'] as const)(
    'a user stop %s two continuations lets the next message choose afresh',
    async (when) => {
      const fixture = await vaultWithFallback()
      const native = source(fixture.runtime, fixture.paths)
      const choose = spyOn(native, 'chooseAccount')
      const host = await retryHost(native)
      await host.interrupted(await host.send())
      expect(await host.retry(true, scope, lostRead)).toEqual(approved)
      await host.interrupted(await host.send())
      if (when === 'between') {
        expect(await host.retry(true, scope, lostRead, undefined, 2)).toEqual(
          approved,
        )
        await host.interruptRun()
      } else {
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const original = native.retrySameAccount!.bind(native)
        const held = spyOn(native, 'retrySameAccount').mockImplementation(
          async (input) => {
            entered.resolve()
            await release.promise
            return original(input)
          },
        )
        const decision = host.retry(true, scope, lostRead, undefined, 2)
        await entered.promise
        await host.interruptRun()
        release.resolve()
        expect(await decision).toEqual({ retry: false })
        held.mockRestore()
      }
      fixture.setState('oauth:anthropic', 'needs_reauth')
      await fixture.runtime.vault.refresh()
      expect((await host.send()).headers.get('authorization')).toBe(workBearer)
      expect(choose).toHaveBeenCalledTimes(2)
      expect(choose.mock.calls[1]?.[0]).not.toHaveProperty('pinnedAccountId')
    },
  )
})

/** The refusal when another login can take the message that is sent again. */
const movedText =
  /5-hour limit\).*That login resets at \d\d:\d\d UTC .*Send the message again to continue on another login\./

/** The refusal when no login can take the message until a reset. */
const noneFreeText =
  /The earliest reset is \d\d:\d\d UTC .*Send the message again after/

const resetHeader = 'anthropic-ratelimit-unified-5h-reset'

/** Reply headers that show the five-hour limit used up for the next hours. */
const fiveHourUsedUp = (hours = 3) => ({
  'anthropic-ratelimit-unified-5h-status': 'rejected',
  'anthropic-ratelimit-unified-5h-utilization': '1',
  'anthropic-ratelimit-unified-5h-reset': String(
    Math.floor(Date.now() / 1000) + hours * 3600,
  ),
  'anthropic-ratelimit-unified-7d-utilization': '0.5',
})

describe('OC2 login pinned by a cut reply', () => {
  const pinnedScope = { ...scope, pinnedAccountId: 'main' }
  const pinnedRetry = {
    ...pinnedScope,
    phase: 'retry' as const,
    rerouteFrom: {
      accountId: 'main',
      limit: { status: 429, reason: 'provider-429' },
    },
  }

  /** A session whose reply was shown by the default vault login. */
  async function shown(
    options?: Parameters<typeof vaultWithFallback>[1],
    waitForReset?: boolean,
  ) {
    const fixture = await vaultWithFallback(waitForReset, options)
    const native = source(fixture.runtime, fixture.paths)
    expect(await native.chooseAccount(scope)).toBe('main')
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('Vault authorization refused')
    const pin = async () => {
      await native.drainRoutingPublications()
      const { routingPath } = await fixture.runtime.read()
      // The ordered modes store no login for the session.
      const text = await readFile(routingPath!, 'utf8').catch(() => '')
      return text.includes(
        createHash('sha256').update(scope.sessionID).digest('hex'),
      )
        ? rawPin(text, scope.sessionID)
        : undefined
    }
    return {
      fixture,
      native,
      pin,
      useUp: (hours?: number, status = 200) =>
        native.quotaFromHeaders?.(new Headers(fiveHourUsedUp(hours)), {
          ...context(auth.provenance),
          status,
        }),
    }
  }

  test('a pinned login that can serve is chosen again', async () => {
    const f = await shown()
    const pin = await f.pin()
    expect(await f.native.chooseAccount(pinnedScope)).toBe('main')
    expect(await f.pin()).toBe(pin)
  })

  test.each(['sticky-balanced', 'main-first', 'fallback-first'] as const)(
    'a used-up pinned login is named again, and its lookup releases the reply: %s',
    async (mode) => {
      const f = await shown(
        mode === 'fallback-first' ? { mode: 'main-first' } : { mode },
      )
      if (mode === 'fallback-first')
        await f.fixture.runtime.updateSettings((settings) => ({
          ...settings,
          routing: { mode },
        }))
      const pin = await f.pin()
      f.useUp()
      expect(await f.native.chooseAccount(pinnedScope, undefined, true)).toBe(
        'main',
      )
      const refused = await f.native
        .authorizeAccount(scope, 'main')
        .catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(AccountLimitError)
      expect((refused as Error).message).toMatch(movedText)
      expect(await f.pin()).toBe(pin)
      expect(f.native.servedAccount(scope.sessionID)).toBe('main')
      // The next message is free to move.
      expect(await f.native.chooseAccount(scope)).not.toBe('main')
    },
  )

  test.each(['needs a sign-in', 'now holds another account'] as const)(
    'a pinned login that %s is not replaced',
    async (change) => {
      const f = await shown()
      const pin = await f.pin()
      if (change === 'needs a sign-in')
        f.fixture.setState('oauth:anthropic', 'needs_reauth')
      else f.fixture.setDefaultIdentity(changedIdentity)
      await f.fixture.runtime.vault.refresh()
      const choice = await Promise.resolve(
        f.native.chooseAccount(pinnedScope),
      ).catch((error: unknown) => error)
      expect(typeof choice).not.toBe('string')
      expect(await f.pin()).toBe(pin)
      expect(f.native.servedAccount(scope.sessionID)).toBe('main')
    },
  )

  test('a 429 on a pinned login ends the turn when another login could take the next message', async () => {
    const f = await shown()
    f.useUp(2, 429)
    const refused = await Promise.resolve(
      f.native.chooseAccount(pinnedRetry),
    ).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(NativeVaultQuotaPolicyError)
    expect(isRetryRefusal(refused)).toBe(true)
    expect((refused as Error).message).toMatch(movedText)
  })

  test('a 429 on a pinned login still waits when no other login has room', async () => {
    const f = await shown()
    f.useUp(2, 429)
    f.fixture.removeCredential('oauth:anthropic:work')
    await f.fixture.runtime.vault.refresh()
    expect(await f.native.chooseAccount(pinnedRetry)).toEqual({
      hold: { delayMs: MAX_HOST_RETRY_MS },
    })
  })

  test('an unexplained 429 still gets its short wait on the pinned login', async () => {
    const f = await shown()
    expect(await f.native.chooseAccount(pinnedRetry)).toEqual({
      hold: { delayMs: 60_000 },
    })
  })

  test.each([
    ['a used-up window with its reset', () => fiveHourUsedUp(), true],
    ['a short rate limit', () => ({ 'retry-after': '30' }), false],
    [
      'a used-up window without a reset',
      () => ({ 'anthropic-ratelimit-unified-5h-status': 'rejected' }),
      false,
    ],
    ['a reset that has passed', () => fiveHourUsedUp(-1), false],
    [
      'the weekly limit of another model',
      () => ({
        'anthropic-ratelimit-unified-7d_opus-status': 'rejected',
        'anthropic-ratelimit-unified-7d_opus-reset': String(
          Math.floor(Date.now() / 1000) + 86_400,
        ),
      }),
      false,
    ],
  ] as const)(
    'a 429 with %s lets another login finish the reply: %#',
    async (_case, headers, exhausted) => {
      const f = await shown()
      const auth = await f.native.authorizeAccount(scope, 'main')
      if (!auth) throw new Error('Vault authorization refused')
      const limit = await f.native.limitFromResponse?.({
        ...context(auth.provenance),
        status: 429,
        headers: new Headers(headers() as Record<string, string>),
        body: async () => '{}',
      })
      expect(limit).toMatchObject({ reason: 'provider-429', status: 429 })
      expect(limit && 'exhausted' in limit).toBe(exhausted)
    },
  )

  test.each(['another login is free', 'no other login is free'] as const)(
    'a cut reply that used up its own limit is refused with the reset time: %s',
    async (others) => {
      const f = await shown()
      f.useUp()
      if (others === 'no other login is free') {
        f.fixture.removeCredential('oauth:anthropic:work')
        await f.fixture.runtime.vault.refresh()
      }
      expect(await f.native.retrySameAccount?.(continuationInput())).toEqual({
        accountId: 'main',
      })
      const refused = await f.native
        .authorizeAccount(scope, 'main')
        .catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(AccountLimitError)
      expect(refused).toMatchObject({
        message: expect.stringMatching(
          others === 'another login is free' ? movedText : noneFreeText,
        ),
        limit: { status: 429, exhausted: true },
      })
      // Only the continued reply gets this text; other sends keep their retry.
      await expect(
        f.native.authorizeAccount(scope, 'main'),
      ).rejects.not.toBeInstanceOf(AccountLimitError)
    },
  )

  test('a paid key is not chosen for a reply that is still pinned to a login', async () => {
    const fixture = await local()
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    const native = sourceWithQuotaReply(fixture)
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('Local authorization refused')
    native.quotaFromHeaders?.(new Headers(fiveHourUsedUp()), {
      ...context(auth.provenance),
      status: 200,
    })
    await expect(
      Promise.resolve(native.chooseAccount(pinnedScope, 'cut-reply', true)),
    ).rejects.toBeInstanceOf(NativeVaultQuotaPolicyError)
    expect(await native.chooseAccount(scope, 'next-message', true)).toBe('paid')
    expect(
      await native.chooseAccount(
        { ...scope, pinnedAccountId: 'paid' },
        'paid-reply',
      ),
    ).toBeUndefined()
  })

  test('a quota floor that stops the pinned login names its reset', async () => {
    const fixture = await local()
    const native = source(fixture.runtime, fixture.paths)
    const auth = await fixture.runtime.authorizeLocal('main')
    if (auth.status !== 'usable') throw new Error('Missing local login')
    await native.authorizeAccount(scope, 'main')
    const checkedAt = Date.now()
    const window = (usedPercent: number) => ({
      usedPercent,
      remainingPercent: 100 - usedPercent,
      checkedAt,
      resetsAt: futureQuotaReset(),
    })
    await fixture.runtime.publishLocal(auth.subject, {
      quota: {
        accountIdentity: identity,
        source: 'poll',
        checkedAt,
        five_hour: window(95),
        seven_day: window(10),
      },
    })
    await fixture.store.updateSettings((settings) => ({
      ...settings,
      quota: { enabled: true, minimumRemaining: { five_hour: 20 } },
    }))
    await expect(
      Promise.resolve(native.chooseAccount(pinnedScope, undefined, true)),
    ).rejects.toThrow(/earliest reset is .* Your quota settings stop the login/)
  })
})

describe('OC2 interrupted-read source admission', () => {
  test.each(['vault-newer', 'relay-direct'] as const)(
    'a continuation and its drop leave a queued %s recovery untouched',
    async (recovery) => {
      const fixture = await vault([7, 8, 9])
      await fixture.runtime.updateRelay({
        enabled: true,
        transport: 'http',
        url: 'https://relay.invalid',
        fallbackToDirect: true,
        token: 'synthetic-relay-token',
      })
      const native = source(fixture.runtime, fixture.paths)
      const first = await native.authorizeAccount(scope, 'main')
      if (!first) throw new Error('Vault authorization refused')
      const attempt = {
        ...context(first.provenance),
        dispatch: 'http-relay' as const,
      }
      const limit =
        recovery === 'vault-newer'
          ? await native.limitFromResponse?.({
              ...attempt,
              status: 401,
              headers: new Headers(),
              body: async () => '{}',
            })
          : await native.limitFromRelayFailure?.({ ...attempt, status: 502 })
      if (!limit) throw new Error('Same-account recovery was not offered')
      expect(limit.reason).toStartWith(`${recovery}:`)
      expect(await native.retrySameAccount?.(sameAccountInput(limit))).toEqual({
        accountId: 'main',
      })
      const continuation = continuationInput()
      expect(await native.retrySameAccount?.(continuation)).toEqual({
        accountId: 'main',
      })
      native.dropSameAccountRetry?.(continuation)
      native.dropSameAccountRetry?.(sameAccountInput({ reason: 'unrelated' }))
      const next = await native.authorizeAccount(scope, 'main')
      expect(next).toMatchObject({
        accessToken: 'sk-ant-oat01-vault-8',
        dispatch: {
          kind: recovery === 'vault-newer' ? 'http-relay' : 'direct',
        },
      })
      expect(fixture.gets).toHaveLength(2)
      expect(
        (await native.authorizeAccount(scope, 'main'))?.dispatch?.kind,
      ).toBe('http-relay')
      expect(fixture.gets).toHaveLength(3)
    },
  )

  test('the source remembers the serving identity after teardown but permits refreshed tokens', async () => {
    const fixture = await vault([7, 8])
    const native = source(fixture.runtime, fixture.paths)
    const input = continuationInput()
    expect(await native.retrySameAccount?.(input)).toBeUndefined()
    const first = await native.authorizeAccount(scope, 'main')
    if (!first) throw new Error('Vault authorization refused')
    await native.onAttemptEnd?.(context(first.provenance), {
      status: 200,
      outputStarted: true,
    })
    for (const wrong of [
      { accountId: 'other' },
      { sessionID: 'other' },
      { agent: 'plan' },
      { modelID: 'other' },
      { kind: 'compaction' as const },
      { providerID: 'other' },
    ]) {
      expect(
        await native.retrySameAccount?.({ ...input, ...wrong }),
      ).toBeUndefined()
    }
    expect(await native.retrySameAccount?.(input)).toEqual({
      accountId: 'main',
    })
    const next = await native.authorizeAccount(scope, 'main')
    expect(next).toMatchObject({ accessToken: 'sk-ant-oat01-vault-8' })
    native.forgetSession?.(scope.sessionID)
    expect(await native.retrySameAccount?.(input)).toBeUndefined()
  })

  test.each(['missing', 'revoked', 'credential', 'source'] as const)(
    'the source refuses a serving row that is now %s',
    async (change) => {
      const fixture = await vault()
      const native = source(fixture.runtime, fixture.paths)
      expect(await native.authorizeAccount(scope, 'main')).toBeDefined()
      const snapshot = await fixture.runtime.read()
      const read = spyOn(fixture.runtime, 'read').mockResolvedValue({
        ...snapshot,
        accounts:
          change === 'missing'
            ? []
            : snapshot.accounts.map((account) => ({
                ...account,
                ...(change === 'revoked' ? { state: 'revoked' } : {}),
                ...(change === 'credential' ? { credentialId: 'other' } : {}),
                ...(change === 'source' ? { source: 'local' as const } : {}),
              })),
      })
      try {
        expect(
          await native.retrySameAccount?.(continuationInput()),
        ).toBeUndefined()
      } finally {
        read.mockRestore()
      }
    },
  )

  test.each(['killswitch', 'quota-floor', 'model-scope'] as const)(
    'the source rechecks %s for the requested model after serving',
    async (policy) => {
      const fixture = await vault()
      const native = source(fixture.runtime, fixture.paths)
      const input = { ...scope, modelID: 'claude-fable-5-1' }
      expect(await native.authorizeAccount(input, 'main')).toBeDefined()
      await fixture.store.updateSettings((settings) => ({
        ...settings,
        quota: {
          enabled: policy === 'quota-floor',
          minimumRemaining: { five_hour: 20, seven_day: 0 },
        },
        killswitch: {
          enabled: policy === 'killswitch',
          main: { five_hour: 20 },
        },
      }))
      const receipt = await fixture.runtime.authorizeVault('main')
      const checkedAt = Date.now()
      await fixture.runtime.vault.publish(receipt, {
        quota: {
          accountIdentity: identity,
          checkedAt,
          five_hour: { usedPercent: 90, remainingPercent: 10, checkedAt },
          seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt },
          scoped: [
            {
              id: 'seven_day_fable',
              title: 'Fable weekly',
              modelId: input.modelID,
              modelName: 'Fable 5.1',
              usedPercent: policy === 'model-scope' ? 100 : 0,
              remainingPercent: policy === 'model-scope' ? 0 : 100,
              checkedAt,
            },
          ],
        },
      })
      expect(
        await native.retrySameAccount?.(continuationInput(input)),
      ).toBeUndefined()
    },
  )
})

describe('OC2 installed retry contract (requires common-auth 0.30.0)', () => {
  test('audit #1032: OpenCode 2 has two same-turn retains for SSE rate limits', async () => {
    const fixture = await vaultWithFallback()
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    for (const turn of [1, 2, 3]) {
      const request = await host.send()
      expect(request.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-oauth:anthropic',
      )
      await host.streamed(
        request,
        'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"rate limited"}}\n\n',
      )
      expect(
        await host.retry(false, scope, undefined, undefined, turn),
      ).toEqual({ retry: true, delay: turn < 3 ? 60_000 : 0 })
    }
    expect((await host.send()).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
  })

  test('audit #1032: a rate-limited SSE reply does not clear HTTP refusals', async () => {
    const fixture = await vaultWithFallback()
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    for (const _ of [1, 2]) await host.response(await host.send(), 429)
    const request = await host.send()
    await host.streamed(
      request,
      'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"rate limited"}}\n\n',
    )
    await host.response(await host.send(), 429)
    expect((await host.send()).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
  })

  test('recheck #1032: an accepted SSE reply with overload clears HTTP refusals', async () => {
    const fixture = await vaultWithFallback()
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    for (const _ of [1, 2]) await host.response(await host.send(), 429)
    const request = await host.send()
    await host.streamed(
      request,
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"overloaded"}}\n\n',
    )
    await host.response(await host.send(), 429)
    expect((await host.send()).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic',
    )
  })
  test('audit #1032: OpenCode 2 short-retains the only eligible local login', async () => {
    const fixture = await vaultWithFallback()
    fixture.setState('oauth:anthropic:work', 'needs_reauth')
    await fixture.runtime.vault.refresh()
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native)
    for (const _ of [1, 2, 3]) {
      const request = await host.send()
      expect(request.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-oauth:anthropic',
      )
      const refusal = await host.response(request, 429, scope, {
        'retry-after': '432000',
      })
      expect(refusal.headers.get('retry-after')).toBe('900')
      expect(await host.retry(false)).toEqual({ retry: true, delay: 60_000 })
      native.forgetTurn?.(scope.sessionID)
    }
  })

  test('audit #1032: OpenCode 2 auxiliary refusal does not charge the primary streak', async () => {
    const fixture = await vaultWithFallback()
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    const title = {
      ...scope,
      kind: 'title',
      agent: 'title',
    } as unknown as typeof scope
    for (const input of [scope, title, scope]) {
      const request = await host.send(input)
      await host.response(request, 429, input)
    }
    const primary = await host.send()
    expect(primary.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic',
    )
    await host.response(primary, 429)
    expect((await host.send()).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
  })

  test.each(['main-first', 'fallback-first'] as const)(
    'audit #1032: OpenCode 2 %s demotes the third refuser without a retry hook',
    async (mode) => {
      const fixture = await vaultWithFallback(false, { mode })
      const host = await retryHost(source(fixture.runtime, fixture.paths))
      const first = await host.send()
      const login = first.headers.get('authorization')
      await host.response(first, 429)
      for (const _ of [2, 3]) {
        const request = await host.send()
        expect(request.headers.get('authorization')).toBe(login)
        await host.response(request, 429)
      }
      expect((await host.send()).headers.get('authorization')).not.toBe(login)
    },
  )
  test.each(['acceptance', 'model change', 'one-hour expiry'] as const)(
    'OpenCode 2 resets the unconfirmed 429 streak after %s',
    async (reset) => {
      const fixture = await vaultWithFallback()
      let now = Date.now()
      const native = source(fixture.runtime, fixture.paths, cleanups, {
        now: () => now,
        sleep: async () => {},
      })
      const host = await retryHost(native)
      const fail = async (input = scope) => {
        const request = await host.send(input)
        await host.response(request, 429, input)
        expect(await host.retry(false, input)).toEqual({
          retry: true,
          delay: 60_000,
        })
        return request.headers.get('authorization')
      }
      const initial = await fail()
      expect(await fail()).toBe(initial)
      if (reset === 'acceptance') {
        const accepted = await host.send(scope)
        expect(accepted.headers.get('authorization')).toBe(initial)
        await host.response(accepted, 200, scope)
      } else if (reset === 'model change') {
        await fail({ ...scope, modelID: 'claude-sonnet-4-6' })
      } else {
        now += 60 * 60_000
      }
      expect(await fail()).toBe(initial)
    },
  )

  test.each(['alternate available', 'only eligible login'] as const)(
    'OpenCode 2 makes a fresh choice after three unconfirmed 429s with no retry hook: %s',
    async (pool) => {
      const fixture = await vaultWithFallback()
      const single = pool === 'only eligible login'
      if (single) {
        fixture.setState('oauth:anthropic:work', 'needs_reauth')
        await fixture.runtime.vault.refresh()
      }
      const host = await retryHost(source(fixture.runtime, fixture.paths))
      const primary = 'Bearer sk-ant-oat01-oauth:anthropic'
      for (let turn = 0; turn < 3; turn++) {
        const request = await host.send()
        expect(request.headers.get('authorization')).toBe(primary)
        await host.response(request, 429)
      }
      expect((await host.send()).headers.get('authorization')).toBe(
        single ? primary : `${primary}:work`,
      )
    },
  )

  test('issue #1032: installed unconfirmed 429 holds twice across turns before moving', async () => {
    const fixture = await vaultWithFallback()
    let turnId = '11111111-2222-4333-8444-555555555555'
    const native = createNativeAnthropicSource({
      runtime: fixture.runtime,
      paths: fixture.paths,
      requestOptions: () => ({ billingLineage: { promptId: turnId } }),
    })
    cleanups.push(() => native.close())
    const choose = spyOn(native, 'chooseAccount')
    const host = await retryHost(native)
    const fail = async (input = scope) => {
      const request = await host.send(input)
      const account = host.installation.installation.accountFor(
        input.sessionID,
        input.kind,
      )
      await host.response(request, 429, input, { 'retry-after': '432000' })
      const decision = await host.retry(false, input)
      return { account, decision }
    }
    const held = { retry: true, delay: 60_000 }
    const first = await fail()
    expect(first.decision).toEqual(held)
    expect(await choose.mock.results.at(-1)?.value).toEqual({
      hold: { delayMs: 60_000 },
    })
    native.forgetTurn?.(scope.sessionID)
    turnId = '88888888-2222-4333-8444-555555555555'
    expect(await fail()).toEqual({ account: first.account, decision: held })
    const otherScope = { ...scope, sessionID: 'other-budget-session' }
    const other = await fail(otherScope)
    expect(other.decision).toEqual(held)
    native.forgetTurn?.(scope.sessionID)
    turnId = '99999999-2222-4333-8444-555555555555'
    expect((await fail()).decision).toEqual({ retry: true, delay: 0 })
    const moved = await fail()
    expect(moved.account).not.toBe(first.account)
    expect(moved.decision).toEqual(held)
    // The other session still has its own original two-retry allowance.
    turnId = '11111111-2222-4333-8444-555555555555'
    expect(await fail(otherScope)).toEqual({
      account: other.account,
      decision: held,
    })
    expect((await fail(otherScope)).decision).toEqual({ retry: true, delay: 0 })
    host.interruptRun()
    await new Promise((resolve) => setImmediate(resolve))
    expect((await fail()).decision).toEqual(held)
  })

  test('mixed session retries vault-newer on the same account without choosing again', async () => {
    const fixture = await vault([7, 8, 9])
    const native = source(fixture.runtime, fixture.paths)
    const choose = spyOn(native, 'chooseAccount')
    const host = await retryHost(native)
    const foreign = await host.send(scope, 'foreign-anthropic-login')
    expect(foreign.headers.get('authorization')).toBe(
      'Bearer foreign-anthropic-login',
    )
    expect(choose).toHaveBeenCalledTimes(0)
    const first = await host.send()
    await host.response(first, 401)
    expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })
    const next = await host.send()
    expect(next.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-vault-8',
    )
    expect(
      host.installation.installation.accountFor(scope.sessionID, scope.kind),
    ).toBe('main')
    expect(choose).toHaveBeenCalledTimes(1)
    expect(fixture.gets).toHaveLength(2)
    await host.response(next, 401)
    expect(await host.retry(false)).toEqual({ retry: false })
    expect(fixture.gets).toHaveLength(2)
    expect(fixture.reports.map((report) => report.recordVersion)).toEqual([
      7, 8,
    ])
  })

  test('mixed session retries local-newer on the same account with only one refresh', async () => {
    let refreshes = 0
    const fixture = await local({
      refreshToken: async () => {
        refreshes++
        return {
          access: 'sk-ant-oat01-refreshed',
          refresh: 'rotated-refresh',
          expires: Date.now() + 3600_000,
          expiresIn: 3600,
        }
      },
      resolveIdentity: async () => ({
        accountUuid: identity as ProviderAccountUuid,
        deviceId: 'fixture',
        sessionId: 'fixture',
      }),
    })
    const native = source(fixture.runtime, fixture.paths)
    const choose = spyOn(native, 'chooseAccount')
    const host = await retryHost(native)
    const foreign = await host.send(scope, { apiKey: 'foreign-api-key' })
    expect(foreign.headers.get('x-api-key')).toBe('foreign-api-key')
    expect(choose).toHaveBeenCalledTimes(0)
    const first = await host.send()
    expect(first.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-native-only',
    )
    await host.response(first, 401)
    expect(refreshes).toBe(1)
    expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })
    const next = await host.send()
    expect(next.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-refreshed',
    )
    expect(
      host.installation.installation.accountFor(scope.sessionID, scope.kind),
    ).toBe('main')
    expect(choose).toHaveBeenCalledTimes(1)
    await host.response(next, 401)
    expect(await host.retry(false)).toEqual({ retry: false })
    expect(refreshes).toBe(1)
  })

  for (const failure of ['relay-response', 'network-error'] as const) {
    test(`mixed session retries relay-to-direct on the same account after ${failure}`, async () => {
      const fixture = await vault([7, 8, 9])
      await fixture.runtime.updateRelay({
        enabled: true,
        transport: 'http',
        url: 'https://relay.invalid',
        fallbackToDirect: true,
        token: 'synthetic-relay-token',
      })
      const native = source(fixture.runtime, fixture.paths)
      const choose = spyOn(native, 'chooseAccount')
      const host = await retryHost(native)
      await host.send(scope, 'foreign-anthropic-login')
      const first = await host.send()
      expect(first.url).toBe('https://relay.invalid/')
      if (failure === 'relay-response') await host.response(first, 502)
      expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })
      const next = await host.send()
      expect(next.url).toBe('https://api.anthropic.com/v1/messages?beta=true')
      expect(next.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-vault-8',
      )
      expect(next.headers.has('x-relay-token')).toBe(false)
      expect(
        host.installation.installation.accountFor(scope.sessionID, scope.kind),
      ).toBe('main')
      expect(choose).toHaveBeenCalledTimes(1)
      expect(await host.retry(false)).toEqual({ retry: false })
      expect(fixture.gets).toHaveLength(2)
      expect(fixture.reports).toHaveLength(0)
    })
  }

  for (const unused of [
    'host-declines',
    'model-change',
    'agent-change',
    'forgotten',
    'shutdown',
  ] as const) {
    test(`installed ${unused} releases only its pending same-account recovery`, async () => {
      const fixture = await vault([7, 8, 9, 10, 11])
      const native = source(fixture.runtime, fixture.paths)
      const retry = spyOn(native, 'retrySameAccount')
      const originalDrop = native.dropSameAccountRetry?.bind(native)
      const drop = spyOn(native, 'dropSameAccountRetry')
      const dropChoice = spyOn(native, 'dropChoice')
      const host = await retryHost(native)
      await host.send(scope, 'foreign-anthropic-login')
      const first = await host.send()
      await host.response(first, 401)
      expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })
      if (unused === 'shutdown') {
        const gets = fixture.gets.length
        expect(retry).toHaveBeenCalledTimes(1)
        const closing = native.close()
        await host.installation.dispose()
        await closing
        expect(drop).toHaveBeenCalledTimes(0)
        expect(dropChoice).toHaveBeenCalledTimes(0)
        await expect(native.authorizeAccount(scope, 'main')).rejects.toThrow(
          'Native Anthropic source is closed',
        )
        expect(fixture.gets).toHaveLength(gets)
        return
      }
      const released = Promise.withResolvers<void>()
      drop.mockImplementation(async (input) => {
        await originalDrop?.(input)
        released.resolve()
      })
      if (unused === 'host-declines') host.interruptRun()
      else if (unused === 'forgotten')
        host.installation.forgetSession(scope.sessionID)
      else
        await host.send({
          ...scope,
          ...(unused === 'model-change'
            ? { modelID: 'claude-opus-4-6' }
            : { agent: 'plan' }),
        })
      await released.promise
      expect(drop).toHaveBeenCalledTimes(1)
      expect(drop.mock.calls[0]?.[0]).toEqual(retry.mock.calls[0]?.[0])
      expect(dropChoice).toHaveBeenCalledTimes(0)
      const next = await host.send()
      expect(next.headers.get('authorization')).toBe(
        `Bearer sk-ant-oat01-vault-${unused === 'model-change' || unused === 'agent-change' ? 10 : 9}`,
      )
      await host.installation.dispose()
      expect(drop).toHaveBeenCalledTimes(1)
    })
  }

  test('installed vault-newer retry consumes one recovery without committing another choice', async () => {
    const fixture = await vault([7, 8, 9], () => identity, {
      mode: 'sticky-balanced',
    })
    const native = source(fixture.runtime, fixture.paths)
    const choose = spyOn(native, 'chooseAccount')
    const drop = spyOn(native, 'dropChoice')
    const host = await retryHost(native)
    const first = await host.send()
    expect(first.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-vault-7',
    )
    await native.drainRoutingPublications()
    const { routingPath } = await fixture.runtime.read()
    if (!routingPath) throw new Error('Missing routing path')
    const pin = await readFile(routingPath, 'utf8')
    await host.response(first, 401)
    expect(await host.retry()).toEqual({ retry: true, delay: 0 })
    const second = await host.send()
    expect(second.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-vault-8',
    )
    expect(choose).toHaveBeenCalledTimes(1)
    expect(
      choose.mock.calls.map(([input]) =>
        'phase' in input ? input.phase : undefined,
      ),
    ).toEqual(['request'])
    await native.drainRoutingPublications()
    expect(await readFile(routingPath, 'utf8')).toBe(pin)
    // The retry above used its prepared credential; a later authorization
    // must get a fresh one, not that credential again.
    expect(await native.authorizeAccount(scope, 'main')).toMatchObject({
      accessToken: 'sk-ant-oat01-vault-9',
    })
    expect(drop).toHaveBeenCalledTimes(0)
    await host.installation.dispose()
    expect(drop).toHaveBeenCalledTimes(0)
  })

  test('installed confirmed 429 reroutes once and pins the next attempt to the new account', async () => {
    const fixture = await vaultWithFallback()
    const native = source(fixture.runtime, fixture.paths)
    const choose = spyOn(native, 'chooseAccount')
    const host = await retryHost(native)
    const first = await host.send()
    expect(
      host.installation.installation.accountFor(scope.sessionID, 'primary'),
    ).toBe('main')
    await host.response(first, 429, scope, {
      'anthropic-ratelimit-unified-7d-status': 'rejected',
    })
    expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })
    const next = await host.send()
    const selected = host.installation.installation.accountFor(
      scope.sessionID,
      'primary',
    )
    expect(selected).toBeDefined()
    expect(selected).not.toBe('main')
    expect(next.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
    expect(choose).toHaveBeenCalledTimes(2)
    expect(
      choose.mock.calls.map(([input]) =>
        'phase' in input ? input.phase : undefined,
      ),
    ).toEqual(['request', 'retry'])
    await native.drainRoutingPublications()
    const { routingPath } = await fixture.runtime.read()
    if (!routingPath) throw new Error('Missing routing path')
    expect(
      JSON.parse(rawPin(await readFile(routingPath, 'utf8'), scope.sessionID)),
    ).toMatchObject({ accountId: selected })
    await host.response(next, 200)
    await host.send()
    expect(choose).toHaveBeenCalledTimes(3)
    expect(
      host.installation.installation.accountFor(scope.sessionID, 'primary'),
    ).toBe(selected)
  })

  test('installed undefined retry preserves the pin and next attempt rechecks once without rerouteFrom', async () => {
    const fixture = await local()
    await fixture.runtime.updateSettings((settings) => {
      settings.routing = { mode: 'sticky-balanced' }
    })
    const native = source(fixture.runtime, fixture.paths)
    const choose = spyOn(native, 'chooseAccount')
    const drop = spyOn(native, 'dropChoice')
    const host = await retryHost(native)
    const first = await host.send()
    await native.drainRoutingPublications()
    const { routingPath } = await fixture.runtime.read()
    if (!routingPath) throw new Error('Missing routing path')
    const pin = await readFile(routingPath, 'utf8')
    await host.response(first, 429, scope, {
      'anthropic-ratelimit-unified-7d-status': 'rejected',
    })
    expect(await host.retry()).toEqual({ retry: true, delay: 1234 })
    await expect(choose.mock.results[1]?.value).resolves.toBeUndefined()
    await native.drainRoutingPublications()
    expect(await readFile(routingPath, 'utf8')).toBe(pin)
    const stopped = await host.send().catch((error: unknown) => error)
    expect(stopped).toBeInstanceOf(NativeVaultQuotaPolicyError)
    expect((stopped as Error).message).toContain('Reset time is unknown.')
    expect(choose).toHaveBeenCalledTimes(3)
    expect(choose.mock.calls[2]?.[0]).not.toHaveProperty('rerouteFrom')
    expect(drop).toHaveBeenCalledTimes(0)
  })

  for (const unused of ['host-no-retry', 'model-change'] as const) {
    test(`installed ${unused} drops exactly its unused queued choice before the next selection`, async () => {
      const fixture = await vault([7, 8, 9, 10, 11, 12], () => identity, {
        mode: 'sticky-balanced',
      })
      const native = source(fixture.runtime, fixture.paths)
      const originalChoose = native.chooseAccount.bind(native)
      const choose = spyOn(native, 'chooseAccount')
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      cleanups.push(() => release.resolve())
      const events: string[] = []
      choose.mockImplementation((input) => {
        events.push(`choose:${input.sessionID}`)
        // Naming the refused account again leaves the retry decision to the
        // host. Retrying on the same account with a newer credential goes
        // through retrySameAccount instead, which asks for an immediate retry.
        if (input.phase === 'retry') return input.rerouteFrom?.accountId
        return originalChoose(input)
      })
      const originalDrop = native.dropChoice?.bind(native)
      const drop = spyOn(native, 'dropChoice').mockImplementation(
        async (input) => {
          events.push('drop:start')
          entered.resolve()
          await release.promise
          await originalDrop?.(input)
          events.push('drop:end')
        },
      )
      const host = await retryHost(native)
      const other = { ...scope, sessionID: 'ses_other_pending' }
      const first = await host.send()
      await host.response(first, 429)
      const otherFirst = await host.send(other)
      await host.response(otherFirst, 429, other)
      await host.retry(true, other)
      await native.drainRoutingPublications()
      const { routingPath } = await fixture.runtime.read()
      if (!routingPath) throw new Error('Missing routing path')
      const pin = rawPin(await readFile(routingPath, 'utf8'), scope.sessionID)
      const nextScope =
        unused === 'model-change'
          ? { ...scope, modelID: 'claude-opus-4-6' }
          : scope
      const retry = host.retry(unused === 'model-change')
      let next: Promise<Request>
      if (unused === 'model-change') {
        await retry
        next = host.send(nextScope)
      } else {
        // The retry hook is still awaiting cleanup when another request arrives.
        await Promise.race([entered.promise, retry])
        expect(drop).toHaveBeenCalledTimes(1)
        next = host.send(nextScope)
      }
      await Promise.race([entered.promise, next])
      expect(choose).toHaveBeenCalledTimes(4)
      expect(drop).toHaveBeenCalledTimes(1)
      const retryInput = choose.mock.calls[3]?.[0]
      if (!retryInput) throw new Error('Missing retry choice input')
      expect(drop.mock.calls[0]?.[0]).toEqual({
        ...retryInput,
        accountId: 'main',
      })
      await native.drainRoutingPublications()
      expect(rawPin(await readFile(routingPath, 'utf8'), scope.sessionID)).toBe(
        pin,
      )
      release.resolve()
      await retry
      expect((await next).headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-vault-9',
      )
      expect(events.slice(-3)).toEqual([
        'drop:start',
        'drop:end',
        `choose:${scope.sessionID}`,
      ])
      expect((await host.send(other)).headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-vault-10',
      )
      expect(choose).toHaveBeenCalledTimes(5)
      // Reading the old scope would consume a leaked choice, even after a model change.
      expect(await native.authorizeAccount(scope, 'main')).toMatchObject({
        accessToken: 'sk-ant-oat01-vault-11',
      })
      await host.installation.dispose()
      expect(drop).toHaveBeenCalledTimes(1)
    })
  }
})

describe('OC2 installed quota reroutes', () => {
  const main = 'oauth:anthropic'
  const work = 'oauth:anthropic:work'
  const spare = 'oauth:anthropic:spare'
  const vaultBearer = (credential: string) =>
    `Bearer sk-ant-oat01-${credential}`
  const rejectWindow = (window: '7d' | '5h', hours: number) => ({
    [`anthropic-ratelimit-unified-${window}-status`]: 'rejected',
    [`anthropic-ratelimit-unified-${window}-reset`]: String(
      Math.floor(Date.now() / 1000) + hours * 3600,
    ),
  })

  async function vaultRetryPool(
    mode: 'fallback-first' | 'main-first' | 'sticky-balanced',
    spareRemaining = 90,
  ) {
    const fixture = await vaultWithFallback(false, { mode, spare: true })
    const now = Date.now()
    const snapshot = await fixture.runtime.read()
    const order: string[] = []
    for (const credential of [main, work, spare]) {
      const account = snapshot.accounts.find(
        (row) => row.credentialId === credential,
      )
      if (!account?.accountIdentity)
        throw new Error(`Missing vault account ${credential}`)
      order.push(account.id)
      const remaining = credential === spare ? spareRemaining : 90
      await fixture.runtime.vault.publish(
        await fixture.runtime.authorizeVault(account.id),
        {
          quota: {
            accountIdentity: account.accountIdentity,
            checkedAt: now,
            five_hour: {
              usedPercent: 100 - remaining,
              remainingPercent: remaining,
              checkedAt: now,
            },
            seven_day: {
              usedPercent: 100 - remaining,
              remainingPercent: remaining,
              checkedAt: now,
            },
          },
        },
      )
    }
    await fixture.runtime.updateSettings((settings) => {
      settings.nativeAccountOrder = order
    })
    return fixture
  }

  async function publishFablePool(
    fixture: Awaited<ReturnType<typeof vaultRetryPool>>,
    checkedAt: number,
    scopedReset: number,
    fiveHourReset?: number,
  ) {
    for (const account of (await fixture.runtime.read()).accounts) {
      const quota = account.quota
      if (!quota?.five_hour || !quota.seven_day)
        throw new Error('Missing quota fixture')
      const providerOnly =
        account.credentialId === spare && fiveHourReset !== undefined
      await fixture.runtime.vault.publish(
        await fixture.runtime.authorizeVault(account.id),
        {
          quota: {
            ...quota,
            source: 'poll',
            checkedAt,
            five_hour: providerOnly
              ? {
                  usedPercent: 100,
                  remainingPercent: 0,
                  checkedAt,
                  resetsAt: new Date(fiveHourReset).toISOString(),
                }
              : { ...quota.five_hour, checkedAt },
            seven_day:
              fiveHourReset !== undefined && account.credentialId === main
                ? {
                    usedPercent: 100,
                    remainingPercent: 0,
                    checkedAt,
                    resetsAt: new Date(checkedAt + 86_400_000).toISOString(),
                  }
                : { ...quota.seven_day, checkedAt },
            scoped: providerOnly
              ? []
              : [
                  {
                    id: 'fable-weekly',
                    title: 'Fable weekly',
                    modelName: 'Fable',
                    usedPercent: 100,
                    remainingPercent: 0,
                    checkedAt,
                    resetsAt: new Date(scopedReset).toISOString(),
                  },
                ],
          },
        },
      )
    }
  }

  test('vault: a weekly 429 on a continuation bills the retry as an account change', async () => {
    const fixture = await vaultRetryPool('main-first')
    const listScoped = fixture.client.listScoped
    fixture.client.listScoped = async (token) => {
      const listing = await listScoped(token)
      return {
        ...listing,
        rows: listing.rows.map((row) => ({
          ...row,
          providerIds: row.id === main ? ['other', 'anthropic'] : ['other'],
          authMethod: row.id === main ? 'oauth' : 'antigravity',
        })),
      }
    }
    await fixture.runtime.vault.refresh()
    const session = { ...scope, sessionID: 'ses_thread_weekly_reroute' }
    const globals = globalThis as Record<symbol, unknown>
    const key = Symbol.for('cortexkit.routing')
    const previous = globals[key]
    const billed = Promise.withResolvers<Record<string, unknown>>()
    const delayedBill = Promise.withResolvers<Record<string, unknown>>()
    globals[key] = (sessionId: string) => ({
      report: (payload: Record<string, unknown>) => {
        if (payload.provider_response_id === 'msg_delayed_title')
          delayedBill.resolve(payload)
        if (
          sessionId === session.sessionID &&
          payload.kind === 'billing' &&
          payload.credential_id === work &&
          payload.outcome === 'completed'
        )
          billed.resolve(payload)
      },
    })
    cleanups.push(() => {
      if (previous === undefined) delete globals[key]
      else globals[key] = previous
    })
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    const answer = (id: string) =>
      [
        `event: message_start\ndata: {"type":"message_start","message":{"id":"${id}","content":[{"type":"text","text":"answer"}],"usage":{"input_tokens":12,"output_tokens":1}}}\n\n`,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join('')
    const messages = [{ role: 'user', content: 'First prompt' }]
    const first = await host.send(session, undefined, {
      stream: true,
      messages,
    })
    expect(first.headers.get('authorization')).toBe(vaultBearer(main))
    expect(await first.clone().json()).toHaveProperty('thread', {
      type: 'create',
    })
    await host.streamed(first, answer('msg_before_limit'), session)

    const titleRequest = { ...session, kind: 'title', agent: 'title' }
    const title = titleRequest as unknown as typeof session
    const earlier = await host.send(title, undefined, { stream: true })
    expect(earlier.headers.get('authorization')).toBe(vaultBearer(main))
    const finishTitle = Promise.withResolvers<void>()
    cleanups.push(finishTitle.resolve)
    const delayedResponse = await host.rewriteResponse(
      earlier,
      new Response(
        new ReadableStream({
          async start(controller) {
            await finishTitle.promise
            controller.enqueue(
              new TextEncoder().encode(answer('msg_delayed_title')),
            )
            controller.close()
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
      title,
    )

    const next = {
      stream: true,
      messages: [
        ...messages,
        { role: 'assistant', content: 'answer' },
        { role: 'user', content: 'Next prompt' },
      ],
    }
    const refused = await host.send(session, undefined, next)
    expect(refused.headers.get('authorization')).toBe(vaultBearer(main))
    expect(await refused.clone().json()).toHaveProperty('thread', {
      type: 'continue',
      previous_message_id: 'msg_before_limit',
    })
    await host.response(refused, 429, session, rejectWindow('7d', 3))
    expect(await host.retry(false, session)).toEqual({ retry: true, delay: 0 })

    const replacement = await host.send(session, undefined, next)
    expect(replacement.headers.get('authorization')).toBe(vaultBearer(work))
    expect(await replacement.clone().json()).toHaveProperty('thread', {
      type: 'create',
    })
    await host.streamed(replacement, answer('msg_after_limit'), session)
    expect(await billed.promise).toMatchObject({
      account_id: fallbackIdentity,
      cache: { chain: { continued: false, reason: 'account_changed' } },
    })
    expect((await billed.promise).sign_in).toEqual({
      auth_method: 'antigravity',
    })
    finishTitle.resolve()
    await delayedResponse.text()
    expect(await delayedBill.promise).toMatchObject({
      account_id: identity,
      credential_id: main,
      request_kind: 'title',
      sign_in: { provider: 'anthropic', auth_method: 'oauth' },
    })
  })

  test.each(['cached', 'failed'] as const)(
    'expired Fable admission refreshes and treats a %s vault reading as unknown',
    async (refresh) => {
      const fixture = await vaultRetryPool(
        refresh === 'cached' ? 'sticky-balanced' : 'fallback-first',
      )
      const checkedAt = Date.now()
      await publishFablePool(fixture, checkedAt, checkedAt + 60_000)
      await fixture.runtime.updateSettings((settings) => {
        settings.quota = { enabled: true, failClosedOnUnknownQuota: false }
      })
      const fetchQuota = spyOn(
        fixture.runtime,
        'fetchQuota',
      ).mockImplementation(async (id) => {
        if (refresh === 'failed') throw new Error('Usage endpoint unavailable')
        const quota = (await fixture.runtime.read()).accounts.find(
          (account) => account.id === id,
        )?.quota
        if (!quota) throw new Error('Missing cached vault reading')
        return quota
      })
      try {
        const host = await retryHost(source(fixture.runtime, fixture.paths))
        const fable = { ...scope, modelID: 'claude-fable-5-2' }
        await expect(
          host.send({ ...fable, sessionID: 'live-fable' }),
        ).rejects.toThrow('Fable scoped limit')
        expect(fetchQuota).not.toHaveBeenCalled()
        await atTime(checkedAt + 120_000, async () => {
          const request = await host.send({
            ...fable,
            sessionID: 'expired-fable',
          })
          expect([main, work, spare].map(vaultBearer)).toContain(
            request.headers.get('authorization') ?? '',
          )
          expect(fetchQuota).toHaveBeenCalledTimes(3)
          expect(fetchQuota.mock.calls.map((call) => call[4])).toEqual([
            'admission',
            'admission',
            'admission',
          ])
          await fixture.runtime.updateSettings((settings) => {
            settings.quota = { enabled: true, failClosedOnUnknownQuota: true }
          })
          await expect(
            host.send({ ...fable, sessionID: 'expired-fable-fail-closed' }),
          ).rejects.toBeInstanceOf(NativeVaultQuotaPolicyError)
          const account = (await fixture.runtime.read()).accounts[0]!
          const quota = account.quota!
          await fixture.runtime.vault.publish(
            await fixture.runtime.authorizeVault(account.id),
            {
              quota: {
                ...quota,
                scoped: [
                  {
                    ...quota.scoped![0]!,
                    checkedAt: Date.now(),
                    remainingPercent: 90,
                    usedPercent: 10,
                    resetsAt: new Date(Date.now() + 86_400_000).toISOString(),
                  },
                ],
              },
            },
          )
          const recovered = await host.send({
            ...fable,
            sessionID: 'refreshed-fable',
          })
          expect(recovered.headers.get('authorization')).toBe(
            vaultBearer(account.credentialId!),
          )
        })
      } finally {
        fetchQuota.mockRestore()
      }
    },
  )

  test.each([false, true])(
    'mixed vault refusal names the provider limit once (provider resets first: %s)',
    async (providerFirst) => {
      const fixture = await vaultRetryPool('fallback-first')
      const now = Date.now()
      await publishFablePool(
        fixture,
        now,
        now + 180_000,
        now + (providerFirst ? 60_000 : 7_200_000),
      )
      const host = await retryHost(source(fixture.runtime, fixture.paths))
      const fable = { ...scope, modelID: 'claude-fable-5-2' }
      await atTime(now, async () => {
        const refusal = await host.send(fable).catch((error: unknown) => error)
        expect(refusal).toBeInstanceOf(NativeVaultQuotaPolicyError)
        if (!(refusal instanceof NativeVaultQuotaPolicyError))
          throw new Error('Expected a quota refusal')
        expect(refusal.message).toContain('Fable scoped limit')
        expect(refusal.message).toContain(
          'Provider limits on other accounts (quota settings cannot raise these): 5-hour.',
        )
        expect(refusal.message.match(/5-hour/g)).toHaveLength(1)
        expect(refusal.message).toContain(
          providerFirst ? '(in 1 min)' : '(in 3 min)',
        )
        expect(refusal.message).toContain('Send the message again after')
        for (const account of (await fixture.runtime.read()).accounts) {
          if (account.credentialId !== spare)
            await fixture.runtime.setEnabled(account.id, false)
        }
        const providerOnly = await host
          .send({ ...fable, sessionID: 'provider-only' })
          .catch((error: unknown) => error)
        expect(providerOnly).toBeInstanceOf(NativeVaultQuotaPolicyError)
        if (!(providerOnly instanceof NativeVaultQuotaPolicyError))
          throw new Error('Expected a provider-only refusal')
        expect(providerOnly.message).toContain('5-hour')
        expect(providerOnly.message).not.toContain(
          'quota settings cannot raise',
        )
        expect(providerOnly.message).not.toContain('Fable scoped limit')
      })
    },
  )

  test.each([undefined, 'Fable', 'Claude-Fable-Pool', 'stored-only'] as const)(
    'installed scoped Fable 429 reports exhaustion and the failed physical attempt (stored pool %s)',
    async (storedPool) => {
      const fixture = await vaultRetryPool('main-first')
      const fable = { ...scope, modelID: 'claude-fable-5-2' }
      const row = (await fixture.runtime.read()).accounts.find(
        (account) => account.credentialId === work,
      )
      if (!row) throw new Error('Missing refused vault route')
      const receipt = await fixture.runtime.authorizeVault(row.id)
      expect(row.id).not.toBe(receipt.credentialId)
      expect(receipt.credentialId).toBe(work)
      const reset = Math.floor(Date.now() / 1000) + 86_400
      const resetsAt = new Date(reset * 1000).toISOString()
      if (storedPool !== undefined) {
        const now = Date.now()
        await fixture.runtime.vault.publish(receipt, {
          quota: {
            accountIdentity: fallbackIdentity,
            checkedAt: now,
            source: 'headers',
            fieldSources: { seven_day: 'headers', scoped: 'poll' },
            seven_day: {
              usedPercent: 64,
              remainingPercent: 36,
              checkedAt: now,
              resetsAt,
            },
            scoped: [
              {
                id: 'claude-weekly-scoped-fable',
                title: 'Fable only',
                modelName: 'Fable',
                ...(storedPool === 'Claude-Fable-Pool' && {
                  modelId: storedPool,
                }),
                usedPercent: 100,
                remainingPercent: 0,
                checkedAt: now,
                resetsAt,
              },
            ],
          },
        })
        // The vault stores quota in its own format; the report reads the decoded
        // Anthropic snapshot under the credential ID, not the logical route ID.
        expect(
          (await fixture.runtime.read()).accounts.find(
            (account) => account.id === row.id,
          ),
        ).toMatchObject({
          accountIdentity: fallbackIdentity,
          credentialId: receipt.credentialId,
          quota: {
            source: 'headers',
            fieldSources: { seven_day: 'headers', scoped: 'poll' },
            seven_day: { usedPercent: 64 },
            scoped: [
              {
                id: 'claude-weekly-scoped-fable',
                modelName: 'Fable',
                remainingPercent: 0,
              },
            ],
          },
        })
      }
      const globals = globalThis as Record<symbol, unknown>
      const key = Symbol.for('cortexkit.routing')
      const previous = globals[key]
      const reports: Record<string, unknown>[] = []
      const billed = Promise.withResolvers<void>()
      let advice = { account_id: fallbackIdentity, credential_id: work }
      globals[key] = (sessionId: string) => ({
        accountFor: async () => advice,
        report: (payload: Record<string, unknown>) => {
          if (sessionId !== fable.sessionID) return
          reports.push(payload)
          if (payload.kind === 'billing' && payload.outcome === 'failed')
            billed.resolve()
        },
      })
      cleanups.push(() => {
        if (previous === undefined) delete globals[key]
        else globals[key] = previous
      })
      const host = await retryHost(source(fixture.runtime, fixture.paths))
      const rejected = await host.send(fable)
      expect(rejected.headers.get('authorization')).toBe(vaultBearer(work))
      await host.response(
        rejected,
        429,
        fable,
        {
          'request-id': 'req_scoped_fable_limit',
          'anthropic-ratelimit-unified-status': 'rejected',
          'anthropic-ratelimit-unified-7d-utilization': '0.64',
          ...(storedPool !== 'stored-only' && {
            'anthropic-ratelimit-unified-7d_fable-status': 'rejected',
            'anthropic-ratelimit-unified-7d_fable-utilization': '1.0',
            'anthropic-ratelimit-unified-7d_fable-reset': String(reset),
          }),
        },
        '{"type":"error","error":{"type":"rate_limit_error","message":"rate limited"}}',
      )
      await billed.promise
      advice = { account_id: identity, credential_id: main }
      expect(await host.retry(false, fable)).toEqual({ retry: true, delay: 0 })
      const replacement = await host.send(fable)
      expect(replacement.headers.get('authorization')).toBe(vaultBearer(main))
      await host.response(replacement, 200, fable)
      expect(reports.filter((report) => report.outcome === 'served')).toEqual([
        {
          account_id: identity,
          credential_id: main,
          outcome: 'served',
          headers: {},
          request_id: expect.any(String),
          started_at_ms: expect.any(Number),
        },
      ])
      expect(
        reports.filter((report) => report.outcome === 'exhausted'),
      ).toEqual([
        {
          account_id: fallbackIdentity,
          credential_id: work,
          outcome: 'exhausted',
          window: '7d',
          pool:
            storedPool === 'Claude-Fable-Pool' ? 'claude-fable-pool' : 'fable',
          // A reset taken from the stored reading isn't sent: the relay would
          // label it as read from the refusal's headers.
          ...(storedPool !== 'stored-only' && { resets_at: reset * 1000 }),
          request_id: expect.any(String),
          started_at_ms: expect.any(Number),
          observed_at_ms: expect.any(Number),
        },
      ])
      expect(
        reports.filter(
          (report) => report.kind === 'billing' && report.outcome === 'failed',
        ),
      ).toEqual([
        {
          kind: 'billing',
          attempt_id: expect.any(String),
          account_id: fallbackIdentity,
          credential_id: work,
          model: fable.modelID,
          provider: 'anthropic',
          request_kind: 'primary',
          charge_basis: 'subscription_included',
          status: 429,
          provider_request_id: 'req_scoped_fable_limit',
          outcome: 'failed',
          cache: { chain: { continued: false, reason: 'first' } },
        },
      ])
    },
  )

  test.each([
    'warm',
    'exhausted',
    'disabled',
    'already refused',
    'quota floor',
  ] as const)(
    'vault: scoped Fable 429 and repeated routing advice respect the %s cache account',
    async (condition) => {
      const fixture = await vaultRetryPool('sticky-balanced', 20)
      const fable = { ...scope, modelID: 'claude-fable-5-2' }
      const host = await retryHost(source(fixture.runtime, fixture.paths))
      const warm = { account_id: changedIdentity, credential_id: spare }
      const refused = { account_id: identity, credential_id: main }
      let advice = warm
      const asks: Record<string, unknown>[] = []
      waitRecorder((request) => {
        asks.push(request)
        return advice
      })
      const previous = await host.send(fable)
      expect(previous.headers.get('authorization')).toBe(vaultBearer(spare))
      await host.response(previous, 200, fable)
      const snapshot = await fixture.runtime.read()
      const warmRoute = snapshot.accounts.find(
        (account) => account.credentialId === spare,
      )
      const coldRoute = snapshot.accounts.find(
        (account) => account.credentialId === work,
      )
      if (!warmRoute || !coldRoute)
        throw new Error('Missing retry fixture accounts')

      if (condition === 'quota floor') {
        await fixture.runtime.updateSettings((settings) => {
          settings.quota = {
            enabled: true,
            minimumRemaining: { five_hour: 20, seven_day: 20 },
          }
        })
      } else if (condition === 'exhausted' || condition === 'disabled') {
        if (condition === 'disabled') {
          await fixture.runtime.setEnabled(warmRoute.id, false)
        } else {
          const now = Date.now()
          await fixture.runtime.vault.publish(
            await fixture.runtime.authorizeVault(warmRoute.id),
            {
              quota: {
                accountIdentity: changedIdentity,
                checkedAt: now,
                source: 'poll',
                five_hour: {
                  usedPercent: 80,
                  remainingPercent: 20,
                  checkedAt: now,
                },
                seven_day: {
                  usedPercent: 80,
                  remainingPercent: 20,
                  checkedAt: now,
                },
                scoped: [
                  {
                    id: 'claude-weekly-scoped-fable',
                    title: 'Fable only',
                    modelName: 'Fable',
                    usedPercent: 100,
                    remainingPercent: 0,
                    checkedAt: now,
                    resetsAt: new Date(now + 86_400_000).toISOString(),
                  },
                ],
              },
            },
          )
        }
      }

      if (condition === 'already refused') {
        const first = await host.send(fable)
        expect(first.headers.get('authorization')).toBe(vaultBearer(spare))
        await host.response(first, 429, fable)
        advice = refused
        expect(await host.retry(false, fable)).toEqual({
          retry: true,
          delay: 0,
        })
      } else advice = refused

      const request = await host.send(fable)
      expect(request.headers.get('authorization')).toBe(vaultBearer(main))
      if (condition === 'warm') expect(asks.at(-1)?.warm_credential).toBe(spare)
      const limit = {
        'anthropic-ratelimit-unified-7d-utilization': '0.64',
        'anthropic-ratelimit-unified-7d_fable-utilization': '1',
        'anthropic-ratelimit-unified-7d_fable-status': 'rejected',
        'anthropic-ratelimit-unified-7d_fable-reset': String(
          Math.floor(Date.now() / 1000) + 86_400,
        ),
      }
      await host.response(request, 429, fable, limit)
      // Routing names the refused account again, which counts only once.
      const attempt = condition === 'already refused' ? 2 : 1
      expect(await host.retry(false, fable, undefined, 1234, attempt)).toEqual({
        retry: true,
        delay: 0,
      })
      const again = await host.send(fable)
      expect(again.headers.get('authorization')).toBe(vaultBearer(main))
      await host.response(again, 429, fable, limit)
      const previousAskCount = asks.length
      const records: LogTestRecord[] = []
      const previousLogLevel = getLogLevel()
      setLogLevel('debug')
      __setLogTestSink((record) => {
        if (record.message === 'retry account choice') records.push(record)
      })
      cleanups.push(() => {
        __setLogTestSink(null)
        setLogLevel(previousLogLevel)
      })
      expect(
        await host.retry(false, fable, undefined, 1234, attempt + 1),
      ).toEqual({ retry: true, delay: 0 })
      const retry = await host.send(fable)
      expect(retry.headers.get('authorization')).toBe(
        vaultBearer(condition === 'warm' ? spare : work),
      )
      if (condition === 'warm') {
        expect(asks.length).toBeGreaterThan(previousAskCount)
        for (const ask of asks.slice(previousAskCount))
          expect(ask.warm_credential).toBe(spare)
      }
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({
        level: 'debug',
        payload: {
          sessionId: fable.sessionID,
          accountId: condition === 'warm' ? warmRoute.id : coldRoute.id,
          routingUsable: false,
          routingAccountId: 'main',
          pinnedAccountId: 'main',
          warmAccountId: warmRoute.id,
          warmExpiresAt: expect.any(Number),
          warmReason: {
            warm: 'warm-selected',
            exhausted: 'model-scoped',
            disabled: 'credential-unavailable',
            'already refused': 'excluded',
            'quota floor': 'quota-floor',
          }[condition],
          candidates: expect.arrayContaining([
            expect.objectContaining({
              accountId: 'main',
              ineligibleReason: 'excluded',
            }),
            expect.objectContaining({
              accountId: coldRoute.id,
              ineligibleReason: null,
              blocker: null,
              hostBlockerChecked: true,
              hostBlocker: null,
            }),
            expect.objectContaining({
              accountId: warmRoute.id,
              ...{
                warm: {
                  weight: 20,
                  floorPassed: true,
                  blocker: null,
                  ineligibleReason: null,
                },
                exhausted: {
                  weight: 0,
                  blocker: 'model-scoped',
                  ineligibleReason: 'model-scoped',
                },
                disabled: { ineligibleReason: 'credential-unavailable' },
                'already refused': { ineligibleReason: 'excluded' },
                'quota floor': {
                  weight: 0,
                  floorPassed: true,
                  weightLimits: ['quota-floor'],
                  hostBlockerChecked: true,
                  hostBlocker: null,
                  ineligibleReason: null,
                },
              }[condition],
            }),
          ]),
        },
      })
      await host.response(retry, 200, fable)
    },
  )

  for (const [mode, order, description] of [
    [
      'fallback-first',
      [work, spare, main],
      'refused fallbacks in one turn do not starve main',
    ],
    [
      'main-first',
      [main, work, spare],
      'refused accounts in one turn do not starve the last fallback',
    ],
  ] as const) {
    test(`vault ${mode}: ${description}`, async () => {
      const fixture = await vaultRetryPool(mode)
      const host = await retryHost(source(fixture.runtime, fixture.paths))
      const first = await host.send()
      expect(first.headers.get('authorization')).toBe(vaultBearer(order[0]))
      await host.response(first, 429, scope, rejectWindow('7d', 3))
      expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })

      const second = await host.send()
      expect(second.headers.get('authorization')).toBe(vaultBearer(order[1]))
      await host.response(second, 429, scope, rejectWindow('5h', 2))
      expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })

      const third = await host.send()
      expect(third.headers.get('authorization')).toBe(vaultBearer(order[2]))
      await host.response(third, 200)
    })
  }

  test('local: a retry skips an excluded account even without confirmed exhaustion', async () => {
    const workAccess = 'sk-ant-oat01-local-work'
    const spareAccess = 'sk-ant-oat01-local-spare'
    const fixture = await local({
      resolveIdentity: async (access) =>
        ({
          accountUuid:
            access === workAccess ? fallbackIdentity : changedIdentity,
        }) as never,
    })
    for (const [routeId, access] of [
      ['work', workAccess],
      ['spare', spareAccess],
    ] as const) {
      await fixture.runtime.loginOAuth({
        routeId,
        credential: {
          access,
          refresh: `${routeId}-refresh`,
          expires: Date.now() + 3600_000,
        },
      })
    }
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    for (const access of ['sk-ant-oat01-native-only', workAccess]) {
      const request = await host.send()
      expect(request.headers.get('authorization')).toBe(`Bearer ${access}`)
      await host.response(request, 429)
      expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })
    }
    const third = await host.send()
    expect(third.headers.get('authorization')).toBe(`Bearer ${spareAccess}`)
    await host.response(third, 200)
  })

  test('local: a retry prefers the last accepted cache account without routing', async () => {
    const access = [
      'sk-ant-oat01-native-only',
      'sk-ant-oat01-local-work',
      'sk-ant-oat01-local-spare',
    ] as const
    const fixture = await local({
      resolveIdentity: async (token) =>
        ({
          accountUuid: token === access[1] ? fallbackIdentity : changedIdentity,
        }) as never,
    })
    for (const [id, token] of [
      ['work', access[1]],
      ['spare', access[2]],
    ] as const) {
      await fixture.runtime.loginOAuth({
        routeId: id,
        credential: {
          access: token,
          refresh: `${id}-refresh`,
          expires: Date.now() + 3600_000,
        },
      })
    }
    const fable = { ...scope, modelID: 'claude-fable-5-2' }
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    // The previous turn reached the last account after the first two answered
    // 429 without headers confirming a spent quota window.
    for (const token of access.slice(0, 2)) {
      const request = await host.send(fable)
      expect(request.headers.get('authorization')).toBe(`Bearer ${token}`)
      await host.response(request, 429, fable)
      expect(await host.retry(false, fable)).toEqual({ retry: true, delay: 0 })
    }
    const previous = await host.send(fable)
    expect(previous.headers.get('authorization')).toBe(`Bearer ${access[2]}`)
    await host.response(previous, 200, fable)

    const request = await host.send(fable)
    expect(request.headers.get('authorization')).toBe(`Bearer ${access[0]}`)
    await host.response(request, 429, fable, rejectWindow('7d', 24))
    expect(await host.retry(false, fable)).toEqual({ retry: true, delay: 0 })
    const retry = await host.send(fable)
    expect(retry.headers.get('authorization')).toBe(`Bearer ${access[2]}`)
    await host.response(retry, 200, fable)
  })

  test.each([false, true])(
    'vault: a retry skips another account with confirmed exhaustion, unless routing names it (shared advice: %s)',
    async (sharedAdvice) => {
      const fixture = await vaultRetryPool('fallback-first')
      const host = await retryHost(source(fixture.runtime, fixture.paths))
      const first = await host.send()
      expect(first.headers.get('authorization')).toBe(vaultBearer(work))
      await host.response(first, 429, scope, rejectWindow('7d', 3))
      await exhaustDefault(fixture, Date.now() + 3 * 3_600_000)
      if (sharedAdvice) {
        waitRecorder(() => ({ account_id: identity, credential_id: main }))
      } else {
        // Put the exhausted account first in the ordinary retry order.
        await fixture.runtime.updateSettings((settings) => {
          settings.routing = { mode: 'main-first' }
        })
      }
      expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })
      const second = await host.send()
      expect(second.headers.get('authorization')).toBe(
        vaultBearer(sharedAdvice ? main : spare),
      )
      await host.response(second, 200)
    },
  )

  test('vault: when all three accounts refuse, quota stops the next send', async () => {
    const fixture = await vaultRetryPool('main-first')
    const native = source(fixture.runtime, fixture.paths)
    const authorize = spyOn(native, 'authorizeAccount')
    const host = await retryHost(native)
    for (const [attempt, credential] of [main, work, spare].entries()) {
      const request = await host.send()
      expect(request.headers.get('authorization')).toBe(vaultBearer(credential))
      await host.response(request, 429, scope, rejectWindow('7d', 72))
      // When no quota hold or alternate route is available, the host keeps its own delay.
      expect(
        await host.retry(true, scope, undefined, 1234, attempt + 1),
      ).toEqual({
        retry: true,
        delay: attempt < 2 ? 0 : 1234,
      })
    }
    await expect(host.send()).rejects.toBeInstanceOf(
      NativeVaultQuotaPolicyError,
    )
    expect(authorize).toHaveBeenCalledTimes(3)
  })

  test('vault: unconfirmed retries try all three accounts before cycling', async () => {
    const fixture = await vaultRetryPool('sticky-balanced')
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    const refused: string[] = []
    const headers = { 'retry-after': '432000' }
    let attempt = 0
    const retry = () => host.retry(false, scope, undefined, 1234, ++attempt)
    for (let route = 0; route < 3; route++) {
      let request = await host.send()
      const bearer = request.headers.get('authorization')
      if (!bearer) throw new Error('Missing vault authorization')
      expect(refused).not.toContain(bearer)
      for (let hold = 0; hold < 2; hold++) {
        await host.response(request, 429, scope, headers)
        expect(await retry()).toEqual({ retry: true, delay: 60_000 })
        request = await host.send()
        expect(request.headers.get('authorization')).toBe(bearer)
      }
      refused.push(bearer)
      await host.response(request, 429, scope, headers)
      expect(await retry()).toEqual({ retry: true, delay: 0 })
    }
    const cycled = await host.send()
    expect(refused.slice(0, 2)).toContain(
      cycled.headers.get('authorization') ?? '',
    )
    await host.response(cycled, 200)
  })
})

/**
 * Publishes a fresh reading for the vault default account whose five-hour
 * window is exhausted and resets at `resetAt`.
 */
async function exhaustDefault(
  fixture: Awaited<ReturnType<typeof vaultWithFallback>>,
  resetAt: number,
  checkedAt = Date.now(),
) {
  const receipt = await fixture.runtime.authorizeVault('main')
  await fixture.runtime.vault.publish(receipt, {
    quota: {
      accountIdentity: identity,
      checkedAt,
      five_hour: {
        usedPercent: 100,
        remainingPercent: 0,
        checkedAt,
        resetsAt: new Date(resetAt).toISOString(),
      },
      seven_day: { usedPercent: 10, remainingPercent: 90, checkedAt },
    },
  })
}

/** Runs `work` with the clock stopped at `now`, so reset arithmetic is exact. */
async function atTime<T>(now: number, work: () => Promise<T>) {
  setSystemTime(new Date(now))
  try {
    return await work()
  } finally {
    setSystemTime()
  }
}

describe('OC2 installed sticky quota hold (requires common-auth 0.27.0)', () => {
  const mainBearer = 'Bearer sk-ant-oat01-oauth:anthropic'
  const fallbackBearer = 'Bearer sk-ant-oat01-oauth:anthropic:work'

  test('OC2 killswitch status shows limits saved before the vault added the organization', async () => {
    const f = await vaultWithFallback()
    f.removeCredential('oauth:anthropic:work')
    await f.runtime.vault.refresh()
    // An older plugin gave the longer account id a new route.
    f.setIdentity('oauth:anthropic:work', organizationB)
    await f.runtime.vault.refresh()
    const work = (await f.runtime.read()).accounts.find(
      (account) => account.credentialId === 'oauth:anthropic:work',
    )?.id
    if (!work) throw new Error('Missing vault account')
    const earlier = vaultRouteId('oauth:anthropic:work', identity)
    const limits = { five_hour: 60, seven_day: 10, scoped: 0 }
    await f.runtime.updateSettings((settings) => ({
      ...settings,
      killswitch: { enabled: true, accounts: { [earlier]: limits } },
    }))
    const capabilities = createNativeMenuCapabilities({
      runtime: f.runtime,
      source: source(f.runtime, f.paths),
      start: async () => {},
    })
    cleanups.push(() => capabilities.close())
    const status = await capabilities.readStatus('killswitch')
    expect(status).toContain(`"${work}":${JSON.stringify(limits)}`)
    expect(status).not.toContain(`"${earlier}"`)
  })

  test('OC2 Accounts status reports an incomplete vault account list', async () => {
    const f = await vaultWithFallback()
    const capabilities = createNativeMenuCapabilities({
      runtime: f.runtime,
      source: source(f.runtime, f.paths),
      start: async () => {},
    })
    cleanups.push(() => capabilities.close())
    const notice = 'The vault account list is incomplete.'
    expect(await capabilities.readStatus('account')).not.toContain(notice)
    f.setState('oauth:anthropic', '')
    const status = await capabilities.readStatus('account')
    expect(status).toContain(notice)
    expect(status).not.toContain('Vault account lookup did not complete')
    expect(status).not.toContain(mainBearer)
  })

  test('OC2 Accounts reports an incomplete saved list when a new lookup fails', async () => {
    const f = await vaultWithFallback()
    f.setState('oauth:anthropic', '')
    expect(await f.runtime.vault.refresh()).toMatchObject({ complete: false })
    const refresh = spyOn(f.runtime.vault, 'refresh').mockRejectedValue(
      new ClaustrumUnreachableError(),
    )
    cleanups.push(() => refresh.mockRestore())
    const capabilities = createNativeMenuCapabilities({
      runtime: f.runtime,
      source: source(f.runtime, f.paths),
      start: async () => {},
    })
    cleanups.push(() => capabilities.close())
    const status = await capabilities.readStatus('account')
    expect(status).toContain('Vault account lookup did not complete')
    expect(status).toContain('The vault account list is incomplete.')
  })

  test('OC2 keeps a session on main and sends its keep-warm after a stale default refresh', async () => {
    const f = await vaultWithFallback()
    await f.runtime.updateSettings((settings) => ({
      ...settings,
      claudeCache: { enabled: true, mode: 'hybrid' },
      cacheKeep: { enabled: true, always: true },
    }))
    const main = await f.runtime.authorizeVault('main')
    let now = Date.now()
    const window = { remainingPercent: 80, usedPercent: 20, checkedAt: now }
    await f.runtime.vault.publish(main, {
      quota: {
        accountIdentity: identity,
        checkedAt: now,
        five_hour: window,
        seven_day: window,
      },
    })
    const session = { ...scope, sessionID: 'ses_stale_default' }
    cleanups.push(() => sessionCacheActivity.forget(session.sessionID))
    let keeper: ReturnType<typeof createNativeCacheKeep>
    const native = createNativeAnthropicSource({
      runtime: f.runtime,
      paths: f.paths,
      requestOptions: () => ({}),
      onRequestPrepared: (input) => keeper.track(input),
      onCacheResponse: (input) =>
        keeper.onResponseHeaders({
          ...input,
          status: input.acceptedAt === undefined ? 0 : 200,
        }),
    })
    cleanups.push(() => native.close())
    const root = dirname(f.paths.config)
    const warmed: Array<string | null> = []
    let tick: (() => unknown) | undefined
    keeper = createNativeCacheKeep({
      runtime: f.runtime,
      source: native,
      storageId: f.paths.storageId,
      fetch: Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const headers =
            init?.headers ??
            (input instanceof Request ? input.headers : undefined)
          warmed.push(new Headers(headers).get('authorization'))
          return Response.json({ usage: { cache_read_input_tokens: 1 } })
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
      now: () => now,
      setIntervalImpl: ((callback: () => unknown) => {
        tick = callback
        return { unref() {} }
      }) as unknown as typeof setInterval,
      clearIntervalImpl: () => {
        tick = undefined
      },
      registryDirectory: join(root, 'cachekeep-registry'),
      persistence: { root, now: () => now },
    })
    cleanups.push(() => keeper.dispose())
    await keeper.ready
    const host = await retryHost(native)
    const first = await host.send(session, undefined, {
      system: [
        {
          type: 'text',
          text: 'Cache me',
          cache_control: { type: 'ephemeral', ttl: '1h' },
        },
      ],
    })
    expect(first.headers.get('authorization')).toBe(mainBearer)
    await host.response(
      first,
      200,
      session,
      undefined,
      '{"usage":{"cache_read_input_tokens":1}}',
    )
    const routingPath = (await f.runtime.read()).routingPath
    if (!routingPath) throw new Error('Vault mode named no routing file')
    const pin = async () => {
      await native.drainRoutingPublications()
      return rawPin(await readFile(routingPath, 'utf8'), session.sessionID)
    }
    const before = await pin()
    expect(JSON.parse(before)).toMatchObject({ accountId: 'main' })
    const nextWarm = (await keeper.registry.list()).find(
      ({ id }) => id === session.sessionID,
    )?.nextPrewarmAt
    if (nextWarm === undefined || !tick)
      throw new Error('Accepted request did not schedule a keep-warm')

    f.setState('oauth:anthropic', '')
    expect(await f.runtime.vault.refresh()).toMatchObject({ complete: false })
    now = nextWarm
    await tick()
    expect(await keeper.registry.list()).toContainEqual(
      expect.objectContaining({ id: session.sessionID, lastTouchKind: 'warm' }),
    )
    expect(warmed).toEqual([mainBearer])
    const next = await host.send(session)
    expect(next.headers.get('authorization')).toBe(mainBearer)
    expect(
      host.installation.installation.accountFor(session.sessionID, 'primary'),
    ).toBe('main')
    expect(await pin()).toBe(before)
  })

  test('OC2 Routing menu round-trips every longest same-account wait value', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    const capabilities = createNativeMenuCapabilities({
      runtime: f.runtime,
      source: native,
      start: async () => {},
    })
    cleanups.push(() => capabilities.close())
    const menu = createNativeMenuExecutor({
      host: 'opencode',
      dispatch: capabilities.dispatch,
    })
    for (const maxSameAccountWait of ['0', '15', 'max'] as const) {
      expect(
        (
          await menu.execute(
            {
              action: 'routing-max-same-account-wait',
              values: { maxSameAccountWait },
            },
            { interactive: true, custodyMode: 'claustrum' },
          )
        ).status,
      ).toBe('executed')
      const snapshot = await f.runtime.read()
      expect(snapshot.settings.routing).toMatchObject({
        mode: 'sticky-balanced',
        maxSameAccountWait,
      })
      expect(getMaxSameAccountWait(snapshot.policyStorage)).toBe(
        maxSameAccountWait,
      )
    }
  })

  test('accepted OAuth responses record cache activity with CacheKeep off; rejected and aborted responses do not', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('Missing OAuth authorization')
    const input = context(auth.provenance)
    const prepare = (signal?: AbortSignal) =>
      native.onRequestPrepared?.({
        ...input,
        url: 'https://api.anthropic.com/v1/messages',
        bodyText: '{}',
        signal,
      })
    sessionCacheActivity.forget(scope.sessionID)
    cleanups.push(() => sessionCacheActivity.forget(scope.sessionID))
    await native.requestOptions?.({ ...input, route: 'oauth', correlation: {} })
    await prepare()
    native.quotaFromHeaders?.(new Headers(), {
      ...input,
      status: 429,
    })
    expect(
      sessionCacheActivity.holdUntil(scope.sessionID, 'main'),
    ).toBeUndefined()
    const now = Date.now()
    await atTime(now, async () => {
      await prepare()
      native.quotaFromHeaders?.(new Headers(), {
        ...input,
        status: 201,
      })
      expect(
        sessionCacheActivity.holdUntil(scope.sessionID, 'main', now, 'max'),
      ).toBe(now + 300_000)
      await prepare()
      native.quotaFromHeaders?.(new Headers(), {
        ...input,
        status: 400,
      })
      expect(
        sessionCacheActivity.holdUntil(scope.sessionID, 'main', now, 'max'),
      ).toBe(now + 300_000)
      sessionCacheActivity.forget(scope.sessionID)
      const abort = new AbortController()
      await prepare(abort.signal)
      abort.abort()
      native.quotaFromHeaders?.(new Headers(), { ...input, status: 200 })
      expect(
        sessionCacheActivity.holdUntil(scope.sessionID, 'main'),
      ).toBeUndefined()
      await prepare()
      native.forgetSession?.(scope.sessionID)
      native.quotaFromHeaders?.(new Headers(), {
        ...input,
        status: 200,
      })
      expect(
        sessionCacheActivity.holdUntil(scope.sessionID, 'main'),
      ).toBeUndefined()
    })
  })

  async function heldSession(sessionID = scope.sessionID) {
    const fixture = await vaultWithFallback()
    const native = source(fixture.runtime, fixture.paths)
    const choose = spyOn(native, 'chooseAccount')
    const drop = spyOn(native, 'dropChoice')
    const host = await retryHost(native)
    const session = { ...scope, sessionID }
    const first = await host.send(session)
    sessionCacheActivity.record(sessionID, 'main', 3_600_000, Date.now())
    cleanups.push(() => sessionCacheActivity.forget(sessionID))
    const accountFor = () =>
      host.installation.installation.accountFor(sessionID, 'primary')
    expect(accountFor()).toBe('main')
    expect(first.headers.get('authorization')).toBe(mainBearer)
    await native.drainRoutingPublications()
    const { routingPath } = await fixture.runtime.read()
    if (!routingPath) throw new Error('Missing routing path')
    const pin = await readFile(routingPath, 'utf8')
    return {
      fixture,
      native,
      choose,
      drop,
      host,
      session,
      first,
      accountFor,
      routingPath,
      pin,
    }
  }

  test('OC2 reports both unconfirmed retries as host-owned waits without provider text', async () => {
    const f = await heldSession('ses_typed_rate_wait')
    const reports = waitRecorder()
    const now = Date.now()
    for (const request of [f.first, await f.host.send(f.session)]) {
      await f.host.response(request, 429, f.session, {
        'retry-after': '432000',
      })
      expect(await atTime(now, () => f.host.retry(false, f.session))).toEqual({
        retry: true,
        delay: 60_000,
      })
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(reports).toEqual(
      [1, 2].map((attempt) => ({
        kind: 'wait',
        phase: 'start',
        wait_id: expect.any(String),
        reason: 'rate_limited',
        attempt,
        next_ms: now + 60_000,
        message: 'Waiting before retrying the current account.',
      })),
    )
    expect(reports[0]?.wait_id).not.toBe(reports[1]?.wait_id)
  })

  test('OC2 does not need a routing accessor to hand the host its wait', async () => {
    const f = await heldSession('ses_unhosted_wait')
    expect(
      Reflect.get(globalThis, Symbol.for('cortexkit.routing')),
    ).toBeUndefined()
    await f.host.response(f.first, 429, f.session, { 'retry-after': '4' })
    expect(await f.host.retry(false, f.session)).toEqual({
      retry: true,
      delay: 4_000,
    })
  })

  test('OC2 terminal exhausted-pool selection does not report a wait the host will not make', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    const reports = waitRecorder()
    const now = Date.now()
    await f.runtime.updateSettings((settings) => ({
      ...settings,
      quota: { enabled: true },
    }))
    const view = await f.runtime.read()
    const read = spyOn(f.runtime, 'read').mockImplementation(async () => ({
      ...view,
      accounts: view.accounts.map((account) => ({
        ...account,
        quota: {
          accountIdentity: account.accountIdentity,
          checkedAt: now,
          five_hour: {
            usedPercent: 100,
            remainingPercent: 0,
            checkedAt: now,
            resetsAt: new Date(now + 3_600_000).toISOString(),
          },
          seven_day: {
            usedPercent: 20,
            remainingPercent: 80,
            checkedAt: now,
          },
        },
      })),
    }))
    cleanups.push(() => read.mockRestore())
    await expect(
      atTime(now, async () => native.chooseAccount(scope)),
    ).rejects.toThrow()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(reports).toEqual([])
  })

  for (const [kind, when] of [
    ['confirmed', 'before the refusal'],
    ['confirmed', 'after the refusal'],
    ['unconfirmed', 'before the refusal'],
    ['unconfirmed', 'after the refusal'],
  ] as const)
    test(`a wait on a ${kind} limit and its pin survive the vault adding the organization ${when}`, async () => {
      const f = await heldSession('ses_org_hold')
      const now = Date.now()
      const add = async () => {
        f.fixture.setDefaultIdentity(organizationA)
        await f.fixture.runtime.vault.refresh()
      }
      if (kind === 'confirmed')
        await exhaustDefault(f.fixture, now + 120_000, now)
      if (when === 'before the refusal') await add()
      await f.host.response(
        f.first,
        429,
        f.session,
        kind === 'unconfirmed' ? { 'retry-after': '4' } : undefined,
      )
      if (when === 'after the refusal') await add()
      const seconds =
        kind === 'unconfirmed'
          ? 4
          : stickyRetryAfterWithJitter(f.session.sessionID, 120)
      expect(await atTime(now, () => f.host.retry(false, f.session))).toEqual({
        retry: true,
        delay: seconds * 1000,
      })
      const resumed = await atTime(now + (seconds + 1) * 1000, () =>
        f.host.send(f.session),
      )
      expect(resumed.headers.get('authorization')).toBe(mainBearer)
      expect(f.accountFor()).toBe('main')
      await f.native.drainRoutingPublications()
      expect(await readFile(f.routingPath, 'utf8')).toBe(f.pin)
    })

  for (const [name, before, after, served] of [
    [
      'is served after a sign-in to another organization on that login',
      organizationA,
      organizationB,
      true,
    ],
    [
      'still waits when the vault only adds the organization',
      identity,
      organizationA,
      false,
    ],
  ] as const)
    test(`OC2 chat with a used-up weekly limit ${name}`, async () => {
      const f = await vaultWithFallback()
      f.setDefaultIdentity(before)
      // No other login can take the chat.
      f.setState('oauth:anthropic:work', 'needs_reauth')
      await f.runtime.vault.refresh()
      const host = await retryHost(source(f.runtime, f.paths))
      const session = { ...scope, sessionID: 'ses_org_weekly' }
      const reset = Math.floor(Date.now() / 1000) + 3 * 86_400
      await host.response(await host.send(session), 429, session, {
        'anthropic-ratelimit-unified-status': 'rejected',
        'anthropic-ratelimit-unified-7d-status': 'rejected',
        'anthropic-ratelimit-unified-7d-utilization': '1',
        'anthropic-ratelimit-unified-7d-reset': String(reset),
      })
      await f.runtime.drainQuotaPublications()

      f.setDefaultIdentity(after)
      await f.runtime.vault.refresh()
      const next = await atTime(Date.now() + 60_000, async () => {
        // A usage check with room left clears the login-wide record in both
        // cases. What the chat itself was told holds for the same login only.
        await f.runtime.fetchQuota(
          'main',
          Object.assign(
            async () =>
              Response.json({
                five_hour: { utilization: 10 },
                seven_day: { utilization: 10 },
              }),
            { preconnect: fetch.preconnect },
          ),
        )
        await f.runtime.drainQuotaPublications()
        return host.send(session).then(
          (request) => request.headers.get('authorization'),
          (error: unknown) => (error instanceof Error ? error.name : 'refused'),
        )
      })
      if (served) expect(next).toBe(mainBearer)
      else expect(next).not.toBe(mainBearer)
    })

  test('OC2 serves and counts a request authorized while the vault adds its organization', async () => {
    const f = await vaultWithFallback()
    const native = source(f.runtime, f.paths)
    const host = await retryHost(native)
    const get = f.client.getScoped
    f.client.getScoped = async (input) => {
      f.client.getScoped = get
      const answer = await get(input)
      f.setDefaultIdentity(organizationA)
      await f.runtime.vault.refresh()
      return answer
    }
    const sent = await host.send()
    expect(sent.headers.get('authorization')).toBe(mainBearer)
    const reset = String(Math.floor(Date.now() / 1000) + 7200)
    await host.response(sent, 200, scope, {
      'anthropic-ratelimit-unified-5h-utilization': '0.4',
      'anthropic-ratelimit-unified-5h-reset': reset,
      'anthropic-ratelimit-unified-7d-utilization': '0.1',
      'anthropic-ratelimit-unified-7d-reset': reset,
    })
    await f.runtime.drainQuotaPublications()
    await native.close()
    expect(
      (await f.runtime.read()).accounts.find(({ id }) => id === 'main'),
    ).toMatchObject({
      accountIdentity: organizationA,
      quota: { five_hour: { remainingPercent: 60 } },
    })
  })

  test('OC2 follows a routing answer that names an account by the id it was offered with', async () => {
    const f = await vaultWithFallback()
    const work = 'oauth:anthropic:work'
    const longer = `${fallbackIdentity}:aaaaaaaa-2222-4333-8444-555555555555`
    waitRecorder(async () => {
      // The vault adds the organization while routing is deciding.
      f.setIdentity(work, longer)
      await f.runtime.vault.refresh()
      return { account_id: fallbackIdentity, credential_id: work }
    })
    const native = source(f.runtime, f.paths)
    const fallback = (await f.runtime.read()).accounts.find(
      ({ id }) => id !== 'main',
    )
    if (!fallback) throw new Error('Missing fallback account')
    const session = { ...scope, sessionID: 'ses_org_answer' }
    expect(await native.chooseAccount(session)).toBe(fallback.id)
    await native.drainRoutingPublications()
    const path = (await f.runtime.read()).routingPath
    if (!path) throw new Error('Missing routing path')
    expect(
      JSON.parse(rawPin(await readFile(path, 'utf8'), session.sessionID)),
    ).toMatchObject({ accountId: fallback.id, accountIdentity: longer })
  })

  test('a 429 with a short reset holds the session on its account for the jittered reset, keeping its pin', async () => {
    const f = await heldSession()
    const reports = waitRecorder()
    const now = Date.now()
    await exhaustDefault(f.fixture, now + 120_000, now)
    await f.host.response(f.first, 429, f.session)
    // The host would not retry this error; the hold retries it after our wait.
    expect(await atTime(now, () => f.host.retry(false, f.session))).toEqual({
      retry: true,
      delay: stickyRetryAfterWithJitter(f.session.sessionID, 120) * 1000,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(reports).toEqual([
      {
        kind: 'wait',
        phase: 'start',
        wait_id: expect.any(String),
        reason: 'account_limit',
        next_ms:
          now + stickyRetryAfterWithJitter(f.session.sessionID, 120) * 1000,
        message: 'Waiting for the current account limit to reset.',
      },
    ])
    expect(f.choose.mock.calls[1]?.[0]).toMatchObject({
      phase: 'retry',
      rerouteFrom: { accountId: 'main', limit: { status: 429 } },
    })
    await f.native.drainRoutingPublications()
    expect(await readFile(f.routingPath, 'utf8')).toBe(f.pin)
    const next = await f.host.send(f.session)
    expect(next.headers.get('authorization')).toBe(mainBearer)
    expect(f.accountFor()).toBe('main')
    // The held retry is served by the queued choice, not a new selection.
    expect(f.choose).toHaveBeenCalledTimes(2)
    expect(f.drop).toHaveBeenCalledTimes(0)
    await f.native.drainRoutingPublications()
    expect(
      JSON.parse(
        rawPin(await readFile(f.routingPath, 'utf8'), f.session.sessionID),
      ),
    ).toMatchObject({ accountId: 'main' })
  })

  test('raw refused headers confirm a short reset even when the stored quota is not exhausted', async () => {
    const f = await heldSession('ses_raw_header_hold')
    const now = Date.now()
    await f.host.response(f.first, 429, f.session, {
      'anthropic-ratelimit-unified-5h-status': 'rejected',
      'anthropic-ratelimit-unified-5h-reset': String((now + 120_000) / 1000),
    })
    expect(await atTime(now, () => f.host.retry(false, f.session))).toEqual({
      retry: true,
      delay: stickyRetryAfterWithJitter(f.session.sessionID, 120) * 1000,
    })
  })

  test('the default wait moves a session whose reset is thirty minutes away despite a one-hour cache', async () => {
    const f = await heldSession()
    const now = Date.now()
    await exhaustDefault(f.fixture, now + 30 * 60_000, now)
    await f.host.response(f.first, 429, f.session)
    expect(await atTime(now, () => f.host.retry(true, f.session))).toEqual({
      retry: true,
      delay: 0,
    })
    const next = await f.host.send(f.session)
    expect(next.headers.get('authorization')).toBe(fallbackBearer)
    expect(f.accountFor()).not.toBe('main')
  })

  test('a reset exactly fifteen minutes away migrates when jitter exceeds the wait budget', async () => {
    let sessionID = ''
    for (let index = 0; !sessionID; index++) {
      const candidate = `ses_hold_boundary_${index}`
      if (stickyRetryAfterWithJitter(candidate, 900) === 920)
        sessionID = candidate
    }
    const f = await heldSession(sessionID)
    const now = Date.now()
    await exhaustDefault(f.fixture, now + 15 * 60_000, now)
    await f.host.response(f.first, 429, f.session)
    expect(await atTime(now, () => f.host.retry(true, f.session))).toEqual({
      retry: true,
      delay: 0,
    })
    expect((await f.host.send(f.session)).headers.get('authorization')).toBe(
      fallbackBearer,
    )
  })

  test('max chains fifteen-minute host holds without extending the original cache expiry', async () => {
    const f = await heldSession('ses_max_chained')
    await f.fixture.runtime.updateSettings((settings) => ({
      ...settings,
      routing: { mode: 'sticky-balanced', maxSameAccountWait: 'max' },
    }))
    const now = Date.now()
    const expiry = sessionCacheActivity.holdUntil(
      f.session.sessionID,
      'main',
      now,
      'max',
    )
    await exhaustDefault(f.fixture, now + 30 * 60_000, now)
    await f.host.response(f.first, 429, f.session)
    expect(await atTime(now, () => f.host.retry(false, f.session))).toEqual({
      retry: true,
      delay: 900_000,
    })
    await atTime(now + 15 * 60_000, async () => {
      const next = await f.host.send(f.session)
      expect(next.headers.get('authorization')).toBe(mainBearer)
      await exhaustDefault(f.fixture, now + 30 * 60_000, Date.now())
      await f.host.response(next, 429, f.session)
      expect(await f.host.retry(false, f.session)).toEqual({
        retry: true,
        delay: 900_000,
      })
      expect(
        sessionCacheActivity.holdUntil(
          f.session.sessionID,
          'main',
          Date.now(),
          'max',
        ),
      ).toBe(expiry)
    })
  })

  test('a rate limit after output has started never holds or retries', async () => {
    const f = await heldSession()
    const now = Date.now()
    await exhaustDefault(f.fixture, now + 120_000, now)
    await f.host.streamed(
      f.first,
      [
        'event: content_block_start',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}',
        '',
        'event: error',
        'data: {"type":"error","error":{"type":"rate_limit_error","message":"rate limited"}}',
        '',
        '',
      ].join('\n'),
      f.session,
    )
    expect(await atTime(now, () => f.host.retry(true, f.session))).toEqual({
      retry: false,
    })
    expect(f.choose).toHaveBeenCalledTimes(1)
    await f.native.drainRoutingPublications()
    expect(await readFile(f.routingPath, 'utf8')).toBe(f.pin)
  })

  for (const change of ['model', 'agent'] as const) {
    test(`a held retry whose ${change} changed releases the held choice and selects again`, async () => {
      const f = await heldSession()
      const now = Date.now()
      await exhaustDefault(f.fixture, now + 120_000, now)
      // A changed model places the session again; that needs a reading for
      // the other account too, or the incomplete pool refuses placement.
      const fallback = (await f.fixture.runtime.read()).accounts.find(
        (account) => account.id !== 'main',
      )
      if (!fallback) throw new Error('Missing fallback account')
      await f.fixture.runtime.vault.publish(
        await f.fixture.runtime.authorizeVault(fallback.id),
        {
          quota: {
            accountIdentity: fallbackIdentity,
            checkedAt: now,
            five_hour: {
              usedPercent: 0,
              remainingPercent: 100,
              checkedAt: now,
            },
            seven_day: {
              usedPercent: 0,
              remainingPercent: 100,
              checkedAt: now,
            },
          },
        },
      )
      await f.host.response(f.first, 429, f.session)
      expect(
        (await atTime(now, () => f.host.retry(true, f.session))).retry,
      ).toBe(true)
      const changed =
        change === 'model'
          ? { ...f.session, modelID: 'claude-haiku-4-5' }
          : { ...f.session, agent: 'plan' }
      await f.host.send(changed)
      expect(f.drop).toHaveBeenCalledTimes(1)
      expect(f.drop.mock.calls[0]?.[0]).toMatchObject({
        accountId: 'main',
        modelID: f.session.modelID,
        agent: f.session.agent,
      })
      expect(f.choose).toHaveBeenCalledTimes(3)
      const reselect = f.choose.mock.calls[2]?.[0]
      expect(reselect).toMatchObject({
        phase: 'request',
        modelID: changed.modelID,
        agent: changed.agent,
        previousAccountId: 'main',
      })
      expect(reselect).not.toHaveProperty('rerouteFrom')
    })
  }
})

describe('OC2 source over actual native services', () => {
  usageTests.test(
    'OC2 quota preflight skips an enabled vault account needing sign-in',
    async () => {
      const f = await vaultWithFallback()
      f.setState('oauth:anthropic:work', 'needs_reauth')
      await f.runtime.vault.refresh()
      await f.runtime.updateSettings((settings) => ({
        ...settings,
        quota: { enabled: true, failClosedOnUnknownQuota: false },
        routing: { mode: 'fallback-first' },
      }))
      expect(
        (await f.runtime.read()).accounts.find(
          (account) => account.credentialId === 'oauth:anthropic:work',
        ),
      ).toMatchObject({ enabled: true, state: 'needs_reauth' })
      const poll = spyOn(f.runtime, 'fetchQuota').mockResolvedValue({
        checkedAt: Date.now(),
        five_hour: {
          usedPercent: 10,
          remainingPercent: 90,
          checkedAt: Date.now(),
        },
        seven_day: {
          usedPercent: 10,
          remainingPercent: 90,
          checkedAt: Date.now(),
        },
      })
      cleanups.push(() => poll.mockRestore())
      expect(await source(f.runtime, f.paths).chooseAccount(scope)).toBe('main')
      expect(poll.mock.calls.map(([id]) => id)).toEqual(['main'])
    },
  )

  usageTests.test(
    'healthy native vault requests do not refresh or discover the ready roster',
    async () => {
      const f = await vaultWithFallback()
      const snapshot = await f.runtime.read()
      expect(snapshot.mode).toBe('claustrum')
      expect(snapshot.policyStorage.claustrum?.scopedRoster).toBeUndefined()
      const refresh = spyOn(f.runtime.vault, 'refresh')
      cleanups.push(() => refresh.mockRestore())
      const before = f.discoveries()
      const native = source(f.runtime, f.paths)
      for (let request = 0; request < 4; request++) {
        const chosen = await native.chooseAccount({
          ...scope,
          sessionID: `healthy-${request}`,
        })
        if (typeof chosen !== 'string') throw new Error('No account chosen')
        expect((await native.authorizeAccount(scope, chosen))?.route).toBe(
          'oauth',
        )
      }
      expect(refresh).toHaveBeenCalledTimes(0)
      expect(f.discoveries() - before).toBe(0)
    },
  )

  usageTests.test(
    'inactive native vault admission coalesces one refresh and serves a recovered account',
    async () => {
      const f = await vaultWithFallback()
      f.setState('oauth:anthropic', 'needs_reauth')
      f.setState('oauth:anthropic:work', 'needs_reauth')
      await f.runtime.vault.refresh()
      expect(
        (await f.runtime.read()).policyStorage.claustrum?.scopedRoster,
      ).toBeUndefined()
      f.setState('oauth:anthropic', 'active')
      const entered = usageTests.gate()
      const release = usageTests.gate()
      const list = f.client.listScoped
      f.client.listScoped = async (...args) => {
        entered.open()
        await release.wait
        return list(...args)
      }
      const refresh = spyOn(f.runtime.vault, 'refresh')
      cleanups.push(() => refresh.mockRestore())
      const before = f.discoveries()
      const requests = [
        readNativeAccountsForRequest(f.runtime),
        readNativeAccountsForRequest(f.runtime),
      ]
      for (const request of requests)
        usageTests.trackDetached(
          request.then(
            () => {},
            () => {},
          ),
        )
      try {
        await entered.wait
        await Promise.resolve()
        release.open()
        const snapshots = await Promise.all(requests)
        for (const snapshot of snapshots)
          expect(
            snapshot.accounts.find((account) => account.id === 'main')?.state,
          ).toBe('active')
        expect(refresh).toHaveBeenCalledTimes(1)
        expect(f.discoveries() - before).toBe(1)
      } finally {
        release.open()
      }
    },
  )

  usageTests.test(
    'inactive native vault admission refreshes once before its fixed refusal',
    async () => {
      const f = await vaultWithFallback()
      f.setState('oauth:anthropic', 'needs_reauth')
      f.setState('oauth:anthropic:work', 'needs_reauth')
      await f.runtime.vault.refresh()
      const refresh = spyOn(f.runtime.vault, 'refresh')
      cleanups.push(() => refresh.mockRestore())
      const before = f.discoveries()
      await expect(
        readNativeAccountsForRequest(f.runtime),
      ).rejects.toMatchObject({
        message:
          'No vault account can serve this request. Open /claude to see which account needs signing in again.',
      })
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(f.discoveries() - before).toBe(1)
    },
  )

  usageTests.test(
    'inactive native vault admission bounds a stalled refresh at two seconds',
    async () => {
      const f = await vaultWithFallback()
      f.setState('oauth:anthropic', 'needs_reauth')
      f.setState('oauth:anthropic:work', 'needs_reauth')
      await f.runtime.vault.refresh()
      const release = usageTests.gate()
      const list = f.client.listScoped
      let calls = 0
      f.client.listScoped = async (...args) => {
        calls++
        await release.wait
        return list(...args)
      }
      const refresh = spyOn(f.runtime.vault, 'refresh')
      cleanups.push(() => refresh.mockRestore())
      const started = performance.now()
      try {
        await expect(
          readNativeAccountsForRequest(f.runtime),
        ).rejects.toMatchObject({
          message:
            'No vault account can serve this request. Open /claude to see which account needs signing in again.',
        })
        // The stalled refresh holds the full two-second admission budget
        // before the refusal: removing or shortening that production budget
        // fails the wait below. There is deliberately no upper bound — a
        // loaded runner only makes a correct wait longer.
        expect(performance.now() - started).toBeGreaterThanOrEqual(1900)
        expect(refresh).toHaveBeenCalledTimes(1)
        expect(calls).toBe(1)
        f.setState('oauth:anthropic', 'active')
        release.open()
        expect(
          (await readNativeAccountsForRequest(f.runtime)).accounts.find(
            (account) => account.id === 'main',
          )?.state,
        ).toBe('active')
      } finally {
        release.open()
      }
    },
  )

  for (const mode of [
    'main-first',
    'fallback-first',
    'sticky-balanced',
  ] as const) {
    usageTests.test(
      `OC2 vault reauth recovers on the next request in ${mode}`,
      async () => {
        const f = await vaultWithFallback()
        await f.runtime.updateSettings((settings) => ({
          ...settings,
          routing: { mode },
        }))
        f.setState('oauth:anthropic', 'needs_reauth')
        await f.runtime.vault.refresh()
        const native = source(f.runtime, f.paths)
        const chosen = await native.chooseAccount(scope)
        if (typeof chosen !== 'string') throw new Error('No account chosen')
        expect(chosen).not.toBe('main')
        const first = await native.authorizeAccount(scope, chosen)
        expect(first?.route).toBe('oauth')
        expect(first?.provenance.kind).toBe('vault')
        f.setState('oauth:anthropic', 'active')
        f.setState('oauth:anthropic:work', 'needs_reauth')
        await f.runtime.vault.refresh()
        expect(await native.chooseAccount(scope)).toBe('main')
        expect((await native.authorizeAccount(scope, 'main'))?.route).toBe(
          'oauth',
        )
        f.setState('oauth:anthropic', 'needs_reauth')
        await f.runtime.vault.refresh()
        for (let attempt = 0; attempt < 2; attempt++)
          await expect(native.chooseAccount(scope)).rejects.toMatchObject({
            message:
              'No vault account can serve this request. Open /claude to see which account needs signing in again.',
          })
        f.setState('oauth:anthropic', 'active')
        expect(await native.chooseAccount(scope)).toBe('main')
      },
    )
  }

  test('queued newer vault receipts recheck exact-model admission after a relay-config wait', async () => {
    const fixture = await vault([7, 8, 8])
    const native = source(fixture.runtime, fixture.paths)
    const fable = { ...scope, modelID: 'claude-fable-5-1' }
    const first = await native.authorizeAccount(fable, 'main')
    if (!first) throw new Error('Initial native authorization was refused')
    const limit = await native.limitFromResponse?.({
      ...context(first.provenance),
      modelID: fable.modelID,
      status: 401,
      headers: new Headers({ 'request-id': 'req_native_rejected' }),
      body: async () => '{}',
    })
    if (!limit) throw new Error('Newer native receipt was not offered')
    const receipt = await fixture.runtime.authorizeVault('main')
    const quota = (remainingPercent: number) => {
      const checkedAt = Date.now()
      return {
        accountIdentity: identity,
        checkedAt,
        five_hour: { usedPercent: 0, remainingPercent: 100, checkedAt },
        seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt },
        scoped: [
          {
            id: 'seven_day_fable',
            title: 'Fable weekly',
            modelId: fable.modelID,
            modelName: 'Fable 5.1',
            usedPercent: 100 - remainingPercent,
            remainingPercent,
            checkedAt,
          },
        ],
      }
    }
    await fixture.runtime.vault.publish(receipt, { quota: quota(100) })
    expect(
      await native.retrySameAccount?.(sameAccountInput(limit, fable)),
    ).toEqual({ accountId: 'main' })
    await fixture.runtime.updateRelay({
      enabled: true,
      transport: 'http',
      url: 'https://relay.invalid',
      token: 'synthetic-relay-token',
    })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const original = fixture.runtime.getRelayConfig.bind(fixture.runtime)
    const delayed = spyOn(fixture.runtime, 'getRelayConfig').mockImplementation(
      async () => {
        entered.resolve()
        await release.promise
        return original()
      },
    )
    cleanups.push(() => {
      release.resolve()
      delayed.mockRestore()
    })
    const pending = native.authorizeAccount(fable, 'main')
    await entered.promise
    await fixture.runtime.vault.publish(receipt, { quota: quota(0) })
    release.resolve()
    expect(await pending).toBeUndefined()
    delayed.mockRestore()
    expect((await native.authorizeAccount(scope, 'main'))?.route).toBe('oauth')
    expect(fixture.reports.map((report) => report.recordVersion)).toEqual([7])
  })
  test('delayed vault authorization rechecks exact-model policy before releasing a bearer', async () => {
    const fixture = await vault([7, 7, 7])
    const receipt = await fixture.runtime.authorizeVault('main')
    const quota = (remainingPercent: number) => {
      const checkedAt = Date.now()
      return {
        accountIdentity: identity,
        checkedAt,
        five_hour: { usedPercent: 0, remainingPercent: 100, checkedAt },
        seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt },
        scoped: [
          {
            id: 'seven_day_fable',
            title: 'Fable weekly',
            modelId: 'claude-fable-5-1',
            modelName: 'Fable 5.1',
            usedPercent: 100 - remainingPercent,
            remainingPercent,
            checkedAt,
          },
        ],
      }
    }
    await fixture.runtime.vault.publish(receipt, { quota: quota(100) })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const original = fixture.runtime.authorizeVault.bind(fixture.runtime)
    const delayed = spyOn(fixture.runtime, 'authorizeVault').mockImplementation(
      async (...args) => {
        entered.resolve()
        await release.promise
        return original(...args)
      },
    )
    cleanups.push(() => {
      release.resolve()
      delayed.mockRestore()
    })
    const native = source(fixture.runtime, fixture.paths)
    const pending = native.authorizeAccount(
      { ...scope, modelID: 'claude-fable-5-1' },
      'main',
    )
    await entered.promise
    await fixture.runtime.vault.publish(receipt, { quota: quota(0) })
    release.resolve()
    expect(await pending).toBeUndefined()
    delayed.mockRestore()
    expect((await native.authorizeAccount(scope, 'main'))?.route).toBe('oauth')
    expect(fixture.reports).toHaveLength(0)
  })
  test('model aliases use request-local scoped quota without contaminating other model requests', async () => {
    const fixture = await local()
    const authorized = await fixture.runtime.authorizeLocal('main')
    if (authorized.status !== 'usable')
      throw new Error('Native proof was not admitted')
    const checkedAt = Date.now()
    await fixture.runtime.publishLocal(authorized.subject, {
      quota: {
        accountIdentity: identity,
        checkedAt,
        five_hour: { usedPercent: 0, remainingPercent: 100, checkedAt },
        seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt },
        scoped: [
          {
            id: 'seven_day_fable',
            title: 'Fable weekly',
            modelId: 'claude-fable-5-1',
            modelName: 'Fable 5.1',
            usedPercent: 100,
            remainingPercent: 0,
            checkedAt,
          },
        ],
      },
    })
    const native = createNativeAnthropicSource({
      runtime: fixture.runtime,
      paths: fixture.paths,
      requestOptions: () => ({}),
      resolveModelId: async (input) =>
        input.modelID === 'custom-fable' ? 'claude-fable-5-1' : input.modelID,
    })
    cleanups.push(() => native.close())
    expect(
      await native.chooseAccount({ ...scope, modelID: 'custom-fable' }),
    ).toBeUndefined()
    expect(await native.chooseAccount(scope)).toBe('main')
    expect(
      await native.authorizeAccount(
        { ...scope, modelID: 'custom-fable' },
        'main',
      ),
    ).toBeUndefined()
  })
  test('paid API credentials require their own poll with general OAuth exhaustion, not a scoped window alone', async () => {
    const fixture = await local()
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    const authorized = await fixture.runtime.authorizeLocal('main')
    if (authorized.status !== 'usable')
      throw new Error('Native proof was not admitted')
    let generalUtilization = 0
    const native = sourceWithQuotaReply(fixture, () => ({
      five_hour: {
        utilization: generalUtilization,
        resets_at: futureQuotaReset(),
      },
      seven_day: { utilization: 50 },
      seven_day_fable: { utilization: 100 },
    }))
    const checkedAt = Date.now()
    const quota = {
      accountIdentity: identity,
      checkedAt,
      five_hour: { usedPercent: 0, remainingPercent: 100, checkedAt },
      seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt },
      scoped: [
        {
          id: 'seven_day_fable',
          title: 'Fable weekly',
          modelId: 'claude-fable-5-1',
          modelName: 'Fable 5.1',
          usedPercent: 100,
          remainingPercent: 0,
          checkedAt,
        },
      ],
    }
    await fixture.runtime.publishLocal(authorized.subject, { quota })
    expect(
      await native.chooseAccount({ ...paidRetry, modelID: 'claude-fable-5-1' }),
    ).toBeUndefined()
    expect(
      await native.authorizeAccount(
        { ...scope, modelID: 'claude-fable-5-1' },
        'paid',
      ),
    ).toBeUndefined()
    generalUtilization = 100
    expect(await native.chooseAccount(paidRetry, paidScope.hostRequestId)).toBe(
      'paid',
    )
    const api = await native.authorizeAccount(paidScope, 'paid')
    expect(api?.route).toBe('api')
    if (api?.route !== 'api')
      throw new Error('Confirmed exhaustion did not admit API route')
    expect(api.headers['x-api-key']).toBe('synthetic-api-key')
  })

  test('a no-limits poll admits the subscription but does not open a paid API key', async () => {
    const fixture = await local()
    await fixture.store.updateSettings((settings) => ({
      ...settings,
      quota: {},
    }))
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    const reply = mock(() => ({}))
    const native = sourceWithQuotaReply(fixture, reply)
    const subscribed = await native.chooseAccount(scope)
    reply.mockClear()
    expect(
      await native.chooseAccount(paidRetry, paidScope.hostRequestId),
    ).not.toBe('paid')
    expect(reply).toHaveBeenCalled()
    expect(await native.authorizeAccount(paidScope, 'paid')).toBeUndefined()
    expect(subscribed).toBe('main')
  })

  test.each(['past reset', 'future reset', 'room and a failed save'] as const)(
    'OpenCode 2 paid retry uses a raw usage poll: %s',
    async (scenario) => {
      const fixture = await local()
      await fixture.runtime.addApi({
        routeId: 'paid',
        apiKey: 'synthetic-api-key',
        baseURL: 'https://api-route.invalid',
        authHeader: 'x-api-key',
      })
      const room = scenario === 'room and a failed save'
      const resetsAt = new Date(
        Date.now() + (scenario === 'past reset' ? -60_000 : 3600_000),
      ).toISOString()
      const { runtime } = fixture
      const save = room
        ? spyOn(runtime, 'publishLocal').mockResolvedValue(false)
        : undefined
      if (save) {
        const fetchQuota = runtime.fetchQuota.bind(runtime)
        const poll = spyOn(runtime, 'fetchQuota').mockImplementation(
          async (...args) => {
            const reading = await fetchQuota(...args)
            await runtime.drainQuotaPublications()
            return reading
          },
        )
        cleanups.push(() => {
          poll.mockRestore()
          save.mockRestore()
        })
      }
      const urls: string[] = []
      const native = createNativeAnthropicSource({
        runtime: fixture.runtime,
        paths: fixture.paths,
        requestOptions: () => ({}),
        fetch: Object.assign(
          async (input: Parameters<typeof fetch>[0]) => {
            urls.push(input instanceof Request ? input.url : String(input))
            return Response.json({
              five_hour: {
                utilization: room ? 99.6 : 100,
                resets_at: resetsAt,
              },
              seven_day: { utilization: 50 },
            })
          },
          { preconnect: fetch.preconnect },
        ),
      })
      cleanups.push(() => native.close())
      const route = await native.chooseAccount(paidRetry, 'poll-owner')
      expect(urls).toEqual([core.QUOTA_URL])
      const observation = fixture.runtime.quotaObservations.get('main')
      if (save) {
        expect(save.mock.calls).toMatchObject([
          [
            { binding: { rowId: 'primary-row', identity } },
            {
              quota: {
                accountIdentity: identity,
                source: 'poll',
                five_hour: { usedPercent: 99.6, resetsAt },
                seven_day: { usedPercent: 50 },
              },
            },
            expect.any(AbortSignal),
          ],
        ])
        expect(observation).toBeUndefined()
        expect(
          (await fixture.runtime.read()).accounts.find(
            ({ id }) => id === 'main',
          )?.quota?.five_hour,
        ).toBeUndefined()
      } else {
        expect(
          core.quotaFieldSource(observation?.entry.quota, 'five_hour'),
        ).toBe('poll')
        expect(observation?.generalExhausted).toBe(true)
      }
      expect(route).toBe(scenario === 'future reset' ? 'paid' : undefined)
      expect(
        await native.authorizeAccount(
          { ...scope, hostRequestId: 'other-request' },
          'paid',
        ),
      ).toBeUndefined()
      if (scenario === 'future reset') {
        const owner = { ...scope, hostRequestId: 'poll-owner' }
        expect((await native.authorizeAccount(owner, 'paid'))?.route).toBe(
          'api',
        )
        expect(await native.authorizeAccount(owner, 'paid')).toBeUndefined()
      }
      expect(urls).toEqual([core.QUOTA_URL])
    },
  )

  test.each([
    ['502', 'same reset'],
    ['502', 'changed reset'],
    ['connection error', 'same reset'],
    ['connection error', 'changed reset'],
  ] as const)(
    'a paid relay failure before an upstream answer resends directly: %s, %s',
    async (failure, scenario) => {
      const fixture = await local()
      await fixture.runtime.addApi({
        routeId: 'paid',
        apiKey: 'synthetic-api-key',
        baseURL: 'https://api-route.invalid',
        authHeader: 'x-api-key',
      })
      await fixture.runtime.updateRelay({
        enabled: true,
        transport: 'http',
        url: 'https://relay.invalid',
        fallbackToDirect: true,
        token: 'synthetic-relay-token',
      })
      let polls = 0
      let reset = futureQuotaReset()
      const native = sourceWithQuotaReply(fixture, () => {
        polls++
        return {
          five_hour: { utilization: 100, resets_at: reset },
          seven_day: { utilization: 50 },
        }
      })
      const host = await retryHost(native)
      const first = await host.send()
      expect(first.url).toStartWith('https://relay.invalid/')
      await host.response(first, 429, scope, { 'request-id': 'req_main_quota' })
      expect(await host.retry()).toMatchObject({ retry: true })
      const paid = await host.send()
      expect(paid.url).toStartWith('https://relay.invalid/')
      if (failure === '502') await host.response(paid, 502)
      if (scenario === 'changed reset') {
        const credential = await fixture.runtime.authorizeLocal('main')
        if (credential.status !== 'usable')
          throw new Error('Missing local OAuth')
        const checkedAt = Date.now() + 1
        reset = new Date(checkedAt + 2 * 3600_000).toISOString()
        expect(
          await fixture.runtime.publishLocal(credential.subject, {
            quota: {
              accountIdentity: identity,
              source: 'poll',
              checkedAt,
              five_hour: {
                usedPercent: 100,
                remainingPercent: 0,
                checkedAt,
                resetsAt: reset,
              },
            },
          }),
        ).toBe(true)
      }
      expect(
        await host.retry(
          true,
          scope,
          failure === 'connection error'
            ? { type: 'provider.transport', message: 'Relay connection closed' }
            : undefined,
        ),
      ).toMatchObject({ retry: true })
      expect(polls).toBe(1)
      const direct = await host.send()
      expect(direct.url).toStartWith('https://api-route.invalid/')
      expect(direct.headers.get('x-api-key')).toBe('synthetic-api-key')
      expect(polls).toBe(1)
    },
  )

  test('a queued paid relay recovery belongs to its original request', async () => {
    const fixture = await localWithPaidRoute()
    await fixture.runtime.updateRelay({
      enabled: true,
      transport: 'http',
      url: 'https://relay.invalid',
      fallbackToDirect: true,
      token: 'synthetic-relay-token',
    })
    const native = sourceWithQuotaReply(fixture)
    expect(await native.chooseAccount(paidRetry, paidScope.hostRequestId)).toBe(
      'paid',
    )
    const first = await native.authorizeAccount(paidScope, 'paid')
    expect(first?.dispatch?.kind).toBe('http-relay')
    if (!first) throw new Error('Missing initial paid authorization')
    const limit = await native.limitFromRelayFailure?.({
      ...context(first.provenance),
      hostRequestId: paidScope.hostRequestId,
      accountId: 'paid',
      route: 'api',
      dispatch: 'http-relay',
      status: 502,
    })
    expect(limit?.reason).toStartWith('relay-direct:')
    if (!limit) throw new Error('Missing paid relay recovery')
    expect(
      await native.retrySameAccount?.({
        ...sameAccountInput(limit, paidScope),
        accountId: 'paid',
      }),
    ).toEqual({ accountId: 'paid' })

    const other = { ...paidScope, hostRequestId: 'other-paid-request' }
    expect(await native.authorizeAccount(other, 'paid')).toBeUndefined()
    expect(await native.authorizeAccount(paidScope, 'paid')).toMatchObject({
      route: 'api',
      dispatch: { kind: 'direct' },
      headers: { 'x-api-key': 'synthetic-api-key' },
    })
  })

  test('ending a named request discards its unused paid choice', async () => {
    const fixture = await localWithPaidRoute()
    const native = sourceWithQuotaReply(fixture)
    expect(await native.chooseAccount(paidRetry, paidScope.hostRequestId)).toBe(
      'paid',
    )
    native.endRequest?.(paidScope.sessionID, paidScope.hostRequestId)

    expect(await native.authorizeAccount(paidScope, 'paid')).toBeUndefined()
  })

  test('an overlapping unnamed source request cannot take another request’s paid proof', async () => {
    const fixture = await local()
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    const native = sourceWithQuotaReply(fixture)
    const other = { ...scope, signal: new AbortController().signal }
    const decision = await native.chooseAccount(
      paidRetry,
      paidScope.hostRequestId,
    )
    expect(await native.authorizeAccount(other, 'paid')).toBeUndefined()
    expect(decision).toBe('paid')
    expect((await native.authorizeAccount(paidScope, 'paid'))?.route).toBe(
      'api',
    )
  })

  test('a decision-owned poll can prove exhaustion after the save fails', async () => {
    const fixture = await local()
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    const publish = spyOn(fixture.runtime, 'publishLocal').mockResolvedValue(
      false,
    )
    cleanups.push(() => publish.mockRestore())
    const authorize = fixture.runtime.authorizeApi.bind(fixture.runtime)
    const afterSave = spyOn(fixture.runtime, 'authorizeApi').mockImplementation(
      async (...args) => {
        await fixture.runtime.drainQuotaPublications()
        return authorize(...args)
      },
    )
    cleanups.push(() => afterSave.mockRestore())
    const native = sourceWithQuotaReply(fixture)
    expect(await native.chooseAccount(paidRetry, 'owner')).toBe('paid')
    expect(
      (
        await native.authorizeAccount(
          { ...scope, hostRequestId: 'owner' },
          'paid',
        )
      )?.route,
    ).toBe('api')
    expect(publish).toHaveBeenCalled()
    expect(
      (await fixture.runtime.read()).accounts.find(({ id }) => id === 'main')
        ?.quota,
    ).toBeUndefined()
  })

  async function localWithPaidRoute(
    localOptions?: Parameters<typeof local>[0],
  ) {
    const fixture = await local(localOptions)
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    return fixture
  }

  async function addPaidTestSubscription(
    fixture: Awaited<ReturnType<typeof local>>,
  ) {
    const { runtime, paths, store } = fixture
    await store.add({
      id: 'alternate',
      identity: fallbackIdentity,
      credential: {
        type: 'oauth',
        access: 'sk-ant-oat01-native-alternate',
        refresh: 'native-alternate-refresh',
        expires: Date.now() + 3_600_000,
      },
    })
    await seedLocalAuthRefusal(paths, 'proven', 'alternate')
    const alternate = (await runtime.read()).accounts.find(
      ({ accountIdentity }) => accountIdentity === fallbackIdentity,
    )
    if (!alternate) throw new Error('Missing alternate subscription')
    expect((await runtime.authorizeLocal(alternate.id)).status).toBe('usable')
    return alternate.id
  }

  async function sendWithPaidFallback(
    host: Awaited<ReturnType<typeof retryHost>>,
    body: Record<string, unknown> = {},
  ) {
    const first = await host.send(scope, undefined, body)
    if (first.headers.has('x-api-key')) return first
    await host.response(first, 429)
    expect(await host.retry()).toMatchObject({ retry: true })
    return host.send(scope, undefined, body)
  }

  async function addSecondPaidRoute(
    fixture: Awaited<ReturnType<typeof local>>,
  ) {
    await fixture.runtime.addApi({
      routeId: 'second-paid',
      apiKey: 'second-synthetic-key',
      baseURL: 'https://second-api-route.invalid',
      authHeader: 'x-api-key',
    })
  }

  const completedPaidTestStream = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_paid_recovery","content":[{"type":"text","text":"answer"}]}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('')

  test('OC2 reuses a paid relay key after message_stop without a request-id', async () => {
    const fixture = await localWithPaidRoute()
    await fixture.runtime.updateRelay({
      enabled: true,
      transport: 'http',
      url: 'https://relay.invalid',
      token: 'synthetic-relay-token',
    })
    const native = sourceWithQuotaReply(fixture)
    const host = await retryHost(native)
    const first = await host.send(scope, undefined, { stream: true })
    await host.response(first, 429, scope, { 'request-id': 'req_main_quota' })
    expect(await host.retry()).toMatchObject({ retry: true })
    const paid = await host.send(scope, undefined, { stream: true })
    expect(paid.url).toStartWith('https://relay.invalid/')
    expect(await paid.clone().json()).toMatchObject({
      upstream: { headers: { 'x-api-key': 'synthetic-api-key' } },
    })
    await host.streamed(paid, completedPaidTestStream)
    await host.installation.drain()
    expect(await native.chooseAccount(paidRetry, 'next-request')).toBe('paid')
  })

  test.each([
    ['completed JSON', '{"type":"message","stop_reason":"end_turn"}', 'paid'],
    ['bodyless response', null, 'second-paid'],
    ['invalid JSON', '{', 'second-paid'],
    [
      'missing stop reason',
      '{"type":"message","stop_reason":null}',
      'second-paid',
    ],
  ] as const)(
    'OC2 releases a non-streamed paid key only after a complete message: %s',
    async (_scenario, body, nextAccount) => {
      const fixture = await localWithPaidRoute()
      await addSecondPaidRoute(fixture)
      const native = sourceWithQuotaReply(fixture)
      const host = await retryHost(native)
      const paid = await sendWithPaidFallback(host, { stream: false })
      expect(paid.headers.get('x-api-key')).toBe('synthetic-api-key')
      const reply = await host.rewriteResponse(
        paid,
        new Response(body, { headers: { 'content-type': 'application/json' } }),
      )
      expect(await reply.text()).toBe(body ?? '')
      await host.installation.drain()
      expect(await native.chooseAccount(paidRetry, 'next-request')).toBe(
        nextAccount,
      )
    },
  )

  test('OC2 lane start served by a paid API key sends one token and gets the login route reply handling', async () => {
    const laneBody = {
      stream: true,
      max_tokens: 8192,
      thinking: { type: 'enabled', budget_tokens: 4096 },
      system: [{ type: 'text', text: 'Host system prompt.' }],
      tools: [
        {
          name: 'bash',
          description: 'Run a command',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      tool_choice: { type: 'auto' },
    }
    const messageStart =
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_lane_reply","model":"claude-sonnet-5","content":[],"stop_reason":null,"usage":{"input_tokens":40,"output_tokens":0}}}\n\n'
    const thinkingOnlyStream =
      messageStart +
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Considering"}}\n\n' +
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":1}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    const sseReply = (body: string) =>
      new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    const makeWiredSource = (
      fixture: Awaited<ReturnType<typeof localWithPaidRoute>>,
      utilization: number,
      wire: ReturnType<typeof createNativeWirePolicy>,
    ) => {
      const native = createNativeAnthropicSource({
        runtime: fixture.runtime,
        paths: fixture.paths,
        isLaneStart: wire.isLaneStart,
        requestOptions: wire.requestOptions,
        responseOptions: wire.responseOptions,
        onRequestId: wire.onRequestId,
        onForgetSession: (sessionID) => wire.forgetSession(sessionID),
        fetch: Object.assign(
          async (input: Parameters<typeof fetch>[0]) => {
            expect(String(input)).toBe(core.QUOTA_URL)
            return Response.json({
              five_hour: { utilization, resets_at: futureQuotaReset() },
              seven_day: { utilization: 50 },
            })
          },
          { preconnect: fetch.preconnect },
        ),
      })
      cleanups.push(() => native.close())
      return native
    }

    // Login route baseline: main OAuth serves the lane start.
    const oauthFixture = await localWithPaidRoute()
    const oauthWire = createNativeWirePolicy()
    const oauthHost = await retryHost(
      makeWiredSource(oauthFixture, 0, oauthWire),
      { wire: oauthWire },
    )
    const oauthScope = { ...scope, sessionID: 'ses_oc2_lane_oauth' }
    await oauthHost.observe(
      [contextText('user', LANE_START_TEXT, 'msg_lane_oauth')],
      oauthScope,
    )
    const oauthSent = await oauthHost.send(
      oauthScope,
      placeholderSecret('anthropic'),
      laneBody,
    )
    expect(oauthSent.headers.get('x-api-key')).toBeNull()
    expect(oauthSent.headers.get(LANE_START_REQUEST_HEADER)).toBeNull()
    const oauthRequestBody = JSON.parse(await oauthSent.clone().text())
    expect(oauthRequestBody.max_tokens).toBe(1)
    expect(oauthRequestBody.thinking).toBeUndefined()
    const oauthThinkingReply = await (
      await oauthHost.rewriteResponse(
        oauthSent,
        sseReply(thinkingOnlyStream),
        oauthScope,
      )
    ).text()
    expect(oauthThinkingReply).toContain(LANE_START_EMPTY_REPLY_TEXT)
    expect(oauthThinkingReply).toContain('"stop_reason":"end_turn"')
    await oauthHost.installation.drain()

    // Paid route: main's general quota is exhausted, so a paid API key serves.
    const paidFixture = await localWithPaidRoute()
    const paidWire = createNativeWirePolicy()
    const paidHost = await retryHost(
      makeWiredSource(paidFixture, 100, paidWire),
      { wire: paidWire },
    )
    const paidLaneScope = { ...scope, sessionID: 'ses_oc2_lane_paid' }
    await paidHost.observe(
      [contextText('user', LANE_START_TEXT, 'msg_lane_paid')],
      paidLaneScope,
    )
    let paidSent = await paidHost.send(paidLaneScope, undefined, laneBody)
    if (paidSent.headers.get('x-api-key') !== 'synthetic-api-key') {
      await paidHost.response(paidSent, 429, paidLaneScope)
      expect(await paidHost.retry(true, paidLaneScope)).toMatchObject({
        retry: true,
      })
      paidSent = await paidHost.send(paidLaneScope, undefined, laneBody)
    }
    expect(paidSent.headers.get('x-api-key')).toBe('synthetic-api-key')
    expect(paidSent.headers.get(LANE_START_REQUEST_HEADER)).toBeNull()
    const paidRawBody = await paidSent.clone().text()
    const paidRequestBody = JSON.parse(paidRawBody)
    expect(paidRequestBody.max_tokens).toBe(1)
    expect(paidRequestBody).not.toHaveProperty('thinking')
    expect(paidRequestBody.system).toEqual(laneBody.system)
    expect(paidRequestBody.tools).toEqual(laneBody.tools)
    expect(paidRequestBody.tool_choice).toEqual(laneBody.tool_choice)
    expect(paidRawBody).not.toContain(core.CLAUDE_CODE_IDENTITY)
    expect(paidRawBody).not.toContain('x-anthropic-billing-header')
    expect(paidRawBody).not.toContain('cch=')

    const paidThinkingReply = await (
      await paidHost.rewriteResponse(
        paidSent,
        sseReply(thinkingOnlyStream),
        paidLaneScope,
      )
    ).text()
    expect(paidThinkingReply).toBe(oauthThinkingReply)
    await paidHost.installation.drain()
  })

  test('OC2 checks unavailable paid keys under the host model when probing quota stop text', async () => {
    const fixture = await localWithPaidRoute()
    await fixture.runtime.updateSettings((settings) => ({
      ...settings,
      routing: { mode: 'main-first', waitForReset: true },
    }))
    const native = sourceWithQuotaReply(
      fixture,
      undefined,
      async () => scope.modelID,
    )
    const alias = { ...paidScope, modelID: 'host-alias' }
    const oauth = await native.authorizeAccount(alias, 'main')
    if (oauth?.route !== 'oauth') throw new Error('Missing local OAuth')
    const fetchQuota = spyOn(fixture.runtime, 'fetchQuota')
    cleanups.push(() => fetchQuota.mockRestore())
    expect(
      await native.chooseAccount(
        { ...paidRetry, ...alias },
        alias.hostRequestId,
      ),
    ).toBe('paid')
    expect((await native.authorizeAccount(alias, 'paid'))?.route).toBe('api')
    await fixture.runtime.drainQuotaPublications()

    expect(
      await native.quotaStopMessage?.({
        ...context(oauth.provenance),
        ...alias,
        status: 429,
        hostAttempt: 1,
      }),
    ).toContain('Waiting until the reset before retrying.')
    expect(fetchQuota.mock.calls.filter((args) => args[5])).toHaveLength(1)
  })

  test('OC2 a successful retry taker does not reopen a failed key', async () => {
    const fixture = await localWithPaidRoute()
    await addSecondPaidRoute(fixture)
    const host = await retryHost(sourceWithQuotaReply(fixture))
    const paid = await sendWithPaidFallback(host)
    expect(paid.headers.get('x-api-key')).toBe('synthetic-api-key')
    await host.response(paid, 429)
    expect(
      await host.retry(true, scope, undefined, undefined, 2),
    ).toMatchObject({
      retry: true,
    })

    // A peer sends during the delay and takes the queued retry choice.
    const peer = await host.send()
    expect(peer.headers.get('x-api-key')).toBe('second-synthetic-key')
    await host.streamed(peer, completedPaidTestStream)
    await host.installation.drain()
    expect((await sendWithPaidFallback(host)).headers.get('x-api-key')).toBe(
      'second-synthetic-key',
    )
  })

  test('OC2 resetting subscription routing does not reopen a failed paid key', async () => {
    const fixture = await localWithPaidRoute()
    await addSecondPaidRoute(fixture)
    const native = sourceWithQuotaReply(fixture)
    const host = await retryHost(native)
    const paid = await sendWithPaidFallback(host)
    expect(paid.headers.get('x-api-key')).toBe('synthetic-api-key')
    await host.response(paid, 400)
    await host.installation.drain()

    await native.resetRouting(scope.sessionID)
    expect((await sendWithPaidFallback(host)).headers.get('x-api-key')).toBe(
      'second-synthetic-key',
    )
  })

  test('OC2 a stock Anthropic request does not block the pool from using paid keys', async () => {
    const fixture = await localWithPaidRoute()
    const { runtime } = fixture
    await runtime.updateSettings((settings) => ({
      ...settings,
      quota: { enabled: true, minimumRemaining: { five_hour: 1 } },
    }))
    const auth = await runtime.authorizeLocal('main')
    if (auth.status !== 'usable') throw new Error('Missing local OAuth')
    const checkedAt = Date.now()
    expect(
      await runtime.publishLocal(auth.subject, {
        quota: {
          accountIdentity: identity,
          source: 'poll',
          checkedAt,
          five_hour: {
            usedPercent: 100,
            remainingPercent: 0,
            checkedAt,
            resetsAt: futureQuotaReset(),
          },
          seven_day: { usedPercent: 50, remainingPercent: 50, checkedAt },
        },
      }),
    ).toBe(true)
    const native = sourceWithQuotaReply(fixture)
    const choose = spyOn(native, 'chooseAccount')
    const host = await retryHost(native)
    const stock = await host.send(scope, { apiKey: 'stock-synthetic-key' })
    expect(stock.headers.get('x-api-key')).toBe('stock-synthetic-key')
    await host.response(stock, 200)
    expect(choose).not.toHaveBeenCalled()
    // The host does not reroute retries in a mixed session. This pool-owned
    // request has to reach the paid fallback on its initial account choice.
    expect((await host.send()).headers.get('x-api-key')).toBe(
      'synthetic-api-key',
    )
  })

  test('OC2 a successful thread recovery does not block paid keys', async () => {
    const fixture = await localWithPaidRoute()
    let resends = 0
    const host = await retryHost(sourceWithQuotaReply(fixture), {
      fetch: Object.assign(
        async () => {
          resends++
          return new Response(completedPaidTestStream, {
            headers: { 'content-type': 'text/event-stream' },
          })
        },
        { preconnect: fetch.preconnect },
      ),
    })
    const messages = [{ role: 'user', content: 'first' }]
    const first = await host.send(scope, undefined, { stream: true, messages })
    await host.streamed(first, completedPaidTestStream)
    await host.installation.drain()
    const second = await host.send(scope, undefined, {
      stream: true,
      messages: [
        ...messages,
        { role: 'assistant', content: 'answer' },
        { role: 'user', content: 'next' },
      ],
    })
    expect(await second.clone().json()).toMatchObject({
      thread: { type: 'continue' },
    })
    const answer = await host.response(
      second,
      404,
      scope,
      undefined,
      JSON.stringify({
        type: 'error',
        error: {
          type: 'not_found_error',
          details: { error_code: 'thread_not_found' },
        },
      }),
    )
    expect(answer.status).toBe(200)
    expect(resends).toBe(1)
    await host.installation.drain()
    expect((await sendWithPaidFallback(host)).headers.get('x-api-key')).toBe(
      'synthetic-api-key',
    )
  })

  test.each(['HTTP error', 'cut stream', 'incomplete stream'] as const)(
    'OC2 skips a paid key after a %s until idle, but reuses a completed key',
    async (failure) => {
      const fixture = await localWithPaidRoute()
      await addSecondPaidRoute(fixture)
      const host = await retryHost(sourceWithQuotaReply(fixture))
      const paid = await sendWithPaidFallback(host, {
        stream: failure !== 'HTTP error',
      })
      expect(paid.headers.get('x-api-key')).toBe('synthetic-api-key')
      if (failure === 'HTTP error') await host.response(paid, 400)
      else if (failure === 'cut stream') await host.interrupted(paid)
      else
        await expect(
          host.streamed(
            paid,
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
          ),
        ).rejects.toMatchObject({ code: 'ECONNRESET' })
      await host.installation.drain()

      for (let i = 0; i < 2; i++) {
        const next = await sendWithPaidFallback(host, { stream: true })
        expect(next.headers.get('x-api-key')).toBe('second-synthetic-key')
        await host.streamed(next, completedPaidTestStream)
        await host.installation.drain()
      }

      await host.idle()
      expect((await sendWithPaidFallback(host)).headers.get('x-api-key')).toBe(
        'synthetic-api-key',
      )
    },
  )

  test('OC2 chooses an eligible subscription without polling for the paid route', async () => {
    const fixture = await localWithPaidRoute()
    const alternate = await addPaidTestSubscription(fixture)
    let polls = 0
    const native = sourceWithQuotaReply(fixture, () => {
      polls++
      return { five_hour: { utilization: 100, resets_at: futureQuotaReset() } }
    })
    expect(await native.chooseAccount(paidRetry, paidScope.hostRequestId)).toBe(
      alternate,
    )
    expect(polls).toBe(0)
  })

  test('OC2 polls for each paid choice but skips keys without completed replies in the scope', async () => {
    const fixture = await localWithPaidRoute()
    await fixture.runtime.updateSettings((settings) => ({
      ...settings,
      quota: { enabled: true, minimumRemaining: { five_hour: 1 } },
    }))
    await fixture.runtime.addApi({
      routeId: 'second-paid',
      apiKey: 'second-synthetic-key',
      baseURL: 'https://second-api-route.invalid',
      authHeader: 'x-api-key',
    })
    const fetchQuota = spyOn(fixture.runtime, 'fetchQuota')
    cleanups.push(() => fetchQuota.mockRestore())
    const paidPolls = () =>
      fetchQuota.mock.calls.filter((args) => args[5]).length
    const native = sourceWithQuotaReply(fixture)
    const chooseAfter = (accountId: string) =>
      native.chooseAccount(
        { ...paidRetry, rerouteFrom: { ...paidRetry.rerouteFrom, accountId } },
        paidScope.hostRequestId,
      )
    expect(await chooseAfter('main')).toBe('paid')
    expect((await native.authorizeAccount(paidScope, 'paid'))?.route).toBe(
      'api',
    )
    expect(paidPolls()).toBe(1)
    await fixture.runtime.drainQuotaPublications()
    expect(await chooseAfter('paid')).toBe('second-paid')
    expect(
      (await native.authorizeAccount(paidScope, 'second-paid'))?.route,
    ).toBe('api')
    expect(await chooseAfter('second-paid')).toBeUndefined()
    expect(paidPolls()).toBe(2)
  })

  test.each([true, false])(
    'OC2 reselects after a peer claims the key during the poll (backup configured: %s)',
    async (hasBackup) => {
      const fixture = await localWithPaidRoute()
      if (hasBackup) await addSecondPaidRoute(fixture)
      const native = sourceWithQuotaReply(fixture)
      const fetchQuota = fixture.runtime.fetchQuota.bind(fixture.runtime)
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      let paidPolls = 0
      const poll = spyOn(fixture.runtime, 'fetchQuota').mockImplementation(
        async (...args) => {
          if (args[5] && ++paidPolls === 2) {
            entered.resolve()
            await resume.promise
          }
          return fetchQuota(...args)
        },
      )
      cleanups.push(() => poll.mockRestore())
      expect(
        await native.chooseAccount(paidRetry, paidScope.hostRequestId),
      ).toBe('paid')
      await fixture.runtime.drainQuotaPublications()
      const peer = { ...paidScope, hostRequestId: 'peer' }
      const next = native.chooseAccount(
        { ...paidRetry, hostAttempt: 12 },
        peer.hostRequestId,
      )
      const result = Promise.resolve(next).catch((error: unknown) => error)
      await entered.promise
      try {
        expect((await native.authorizeAccount(paidScope, 'paid'))?.route).toBe(
          'api',
        )
      } finally {
        resume.resolve()
      }
      if (hasBackup) {
        expect(await result).toBe('second-paid')
        expect(
          (await native.authorizeAccount(peer, 'second-paid'))?.route,
        ).toBe('api')
        expect(paidPolls).toBe(3)
      } else {
        expect(await result).toBeInstanceOf(NativeVaultQuotaPolicyError)
        expect(paidPolls).toBe(2)
      }
    },
  )

  test('OC2 polls a freed key again after a later poll shows main has room', async () => {
    const fixture = await localWithPaidRoute()
    await addSecondPaidRoute(fixture)
    let paidPolls = 0
    const native = sourceWithQuotaReply(fixture, () => ({
      five_hour: {
        utilization: paidPolls < 3 ? 100 : 50,
        resets_at: futureQuotaReset(),
      },
      seven_day: { utilization: 50 },
    }))
    const fetchQuota = fixture.runtime.fetchQuota.bind(fixture.runtime)
    let claim: NativeAnthropicAttemptContext<NativeSourceProvenance> | undefined
    const poll = spyOn(fixture.runtime, 'fetchQuota').mockImplementation(
      async (...args) => {
        if (args[5] && ++paidPolls === 2) {
          const peer = await native.authorizeAccount(paidScope, 'paid')
          if (peer?.route !== 'api') throw new Error('Peer did not claim key')
          claim = {
            ...context(peer.provenance),
            ...paidScope,
            accountId: 'paid',
            route: 'api',
          }
        } else if (args[5] && paidPolls === 3 && claim) {
          // The second key is being polled; the first becomes available again.
          await native.onAttemptEnd?.(claim, {
            status: 200,
            outputStarted: true,
            replyCompleted: true,
          })
        }
        return fetchQuota(...args)
      },
    )
    cleanups.push(() => poll.mockRestore())
    expect(await native.chooseAccount(paidRetry, paidScope.hostRequestId)).toBe(
      'paid',
    )
    await fixture.runtime.drainQuotaPublications()

    expect(await native.chooseAccount(paidRetry, 'contender')).toBeUndefined()
    expect(paidPolls).toBe(4)
  })

  test('OC2 retries with a fresh paid poll when authorization loses the key to a peer', async () => {
    const fixture = await localWithPaidRoute()
    await addSecondPaidRoute(fixture)
    const native = sourceWithQuotaReply(fixture)
    await fixture.runtime.updateSettings((settings) => ({
      ...settings,
      quota: { enabled: true, minimumRemaining: { five_hour: 1 } },
    }))
    const main = await fixture.runtime.authorizeLocal('main')
    if (main.status !== 'usable') throw new Error('Missing local OAuth')
    const checkedAt = Date.now()
    expect(
      await fixture.runtime.publishLocal(main.subject, {
        quota: {
          accountIdentity: identity,
          source: 'poll',
          checkedAt,
          five_hour: {
            usedPercent: 100,
            remainingPercent: 0,
            checkedAt,
            resetsAt: futureQuotaReset(),
          },
          seven_day: { usedPercent: 50, remainingPercent: 50, checkedAt },
        },
      }),
    ).toBe(true)
    const fetchQuota = spyOn(fixture.runtime, 'fetchQuota')
    cleanups.push(() => fetchQuota.mockRestore())
    const paidPolls = () => fetchQuota.mock.calls.filter((args) => args[5])
    const authorize = fixture.runtime.authorizeApi.bind(fixture.runtime)
    const entered = Promise.withResolvers<string>()
    const resume = Promise.withResolvers<void>()
    let first = true
    const credentials = spyOn(
      fixture.runtime,
      'authorizeApi',
    ).mockImplementation(async (...args) => {
      if (first) {
        first = false
        entered.resolve(args[0])
        await resume.promise
      }
      return authorize(...args)
    })
    cleanups.push(() => credentials.mockRestore())
    const host = await retryHost(native)
    const peer = await retryHost(native)
    const pending = host.send().catch((error: unknown) => error)
    try {
      expect(await Promise.race([pending, entered.promise])).toBe('paid')
      expect((await peer.send()).headers.get('x-api-key')).toBe(
        'synthetic-api-key',
      )
      expect(paidPolls()).toHaveLength(2)
    } finally {
      resume.resolve()
    }
    expect(core.isNativeTransientAccountError(await pending)).toBe(true)
    expect(
      await host.retry(true, scope, {
        type: 'provider.transport',
        message: 'Anthropic account update in progress; retry the request',
      }),
    ).toMatchObject({ retry: true })
    expect((await host.send()).headers.get('x-api-key')).toBe(
      'second-synthetic-key',
    )
    expect(paidPolls()).toHaveLength(3)
  })

  test('OC2 keeps a failed key when many subscription requests replace routing records', async () => {
    const fixture = await localWithPaidRoute()
    const native = sourceWithQuotaReply(fixture)
    const oauth = await native.authorizeAccount(paidScope, 'main')
    if (!oauth) throw new Error('Missing subscription authorization')
    expect(await native.chooseAccount(paidRetry, paidScope.hostRequestId)).toBe(
      'paid',
    )
    expect((await native.authorizeAccount(paidScope, 'paid'))?.route).toBe(
      'api',
    )
    for (let i = 0; i < 64; i++) {
      native.commitRequest?.({
        ...context(oauth.provenance),
        hostRequestId: `parallel-request-${i}`,
      })
    }

    expect(
      await native.chooseAccount(paidRetry, paidScope.hostRequestId),
    ).not.toBe('paid')
    expect(await native.authorizeAccount(paidScope, 'paid')).toBeUndefined()
  })

  test('OC2 session deletion clears failed keys, but a new send needs its own paid choice', async () => {
    const fixture = await localWithPaidRoute()
    const native = sourceWithQuotaReply(fixture)
    expect(await native.chooseAccount(paidRetry, paidScope.hostRequestId)).toBe(
      'paid',
    )
    expect((await native.authorizeAccount(paidScope, 'paid'))?.route).toBe(
      'api',
    )
    if (!native.forgetSession) throw new Error('Missing session cleanup')
    native.forgetSession(paidScope.sessionID)

    expect(await native.authorizeAccount(paidScope, 'paid')).toBeUndefined()
    expect(await native.chooseAccount(paidRetry, paidScope.hostRequestId)).toBe(
      'paid',
    )
    expect((await native.authorizeAccount(paidScope, 'paid'))?.route).toBe(
      'api',
    )
  })

  test('OC2 switches paid keys across serial host retries', async () => {
    const fixture = await localWithPaidRoute()
    await fixture.runtime.addApi({
      routeId: 'second-paid',
      apiKey: 'second-synthetic-key',
      baseURL: 'https://second-api-route.invalid',
      authHeader: 'x-api-key',
    })
    const host = await retryHost(sourceWithQuotaReply(fixture))
    await host.response(await host.send(), 429)
    expect(await host.retry()).toMatchObject({ retry: true })
    const paid = await host.send()
    expect(paid.headers.get('x-api-key')).toBe('synthetic-api-key')
    await host.response(paid, 429)
    expect(
      await host.retry(true, scope, undefined, undefined, 2),
    ).toMatchObject({
      retry: true,
    })
    expect((await host.send()).headers.get('x-api-key')).toBe(
      'second-synthetic-key',
    )
  })

  test('OC2 without a paid key keeps one routing slot and retries the same subscription', async () => {
    const fixture = await vault([7])
    const native = source(fixture.runtime, fixture.paths)
    const end = spyOn(native, 'endRequest')
    const authorize = spyOn(native, 'authorizeAccount')
    const host = await retryHost(native)
    await host.response(await host.send(), 503)
    await host.installation.drain()
    const firstId = authorize.mock.calls.at(-1)?.[0].hostRequestId
    if (firstId === undefined) throw new Error('Missing first request record')
    const second = await host.send()
    const secondRoutingId = authorize.mock.calls.at(-1)?.[0].hostRequestId
    expect(secondRoutingId).toEqual(expect.any(String))
    expect(secondRoutingId).not.toBe(firstId)
    await host.response(second, 503)
    await host.installation.drain()
    expect(end.mock.calls.map(([, id]) => id)).toEqual([firstId])
    expect(await host.retry()).toMatchObject({ retry: true })
    expect((await host.send()).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-vault-7',
    )
    expect(authorize.mock.calls.at(-1)?.[0].hostRequestId).toBe(secondRoutingId)
  })

  test('OC2 paid-proof comparison ignores a login the pool refuses in refresh backoff', async () => {
    const fixture = await localWithPaidRoute()
    const { paths, runtime } = fixture
    const native = sourceWithQuotaReply(fixture)
    const alternate = await addPaidTestSubscription(fixture)
    const auth = await runtime.authorizeLocal(alternate)
    if (auth.status !== 'usable') throw new Error('Missing alternate login')
    const saved = JSON.parse(await readFile(paths.runtime, 'utf8'))
    const checkedAt = Date.now()
    saved.accounts[auth.subject.binding.rowId].lastRefreshError = {
      checkedAt,
      nextRetryAt: checkedAt + 3_600_000,
      message: 'Local refresh failed',
      permanent: false,
      status: 503,
    }
    await writeFile(paths.runtime, JSON.stringify(saved))
    expect((await runtime.authorizeLocal(alternate)).status).toBe('usable')
    expect(await native.chooseAccount(paidRetry, paidScope.hostRequestId)).toBe(
      alternate,
    )

    saved.accounts[
      auth.subject.binding.rowId
    ].lastRefreshError.credentialFingerprint =
      auth.subject.credentialFingerprint
    await writeFile(paths.runtime, JSON.stringify(saved))
    expect(await runtime.authorizeLocal(alternate)).toMatchObject({
      status: 'refused',
      reason: 'refresh-backoff',
    })
    expect(await native.chooseAccount(paidRetry, paidScope.hostRequestId)).toBe(
      'paid',
    )
    expect((await native.authorizeAccount(paidScope, 'paid'))?.route).toBe(
      'api',
    )
    const snapshot = await runtime.read()
    expect(
      snapshot.accounts.find(({ id }) => id === alternate)
        ?.localRefreshBackoffUntil,
    ).toBe(checkedAt + 3_600_000)
    const capabilities = createNativeMenuCapabilities({
      runtime,
      source: native,
      start: async () => {},
    })
    cleanups.push(() => capabilities.close())
    const sidebar = await capabilities.readSidebar(scope.sessionID)
    expect(sidebar.fallbacks.some(({ id }) => id === alternate)).toBe(true)
    expect(JSON.stringify(sidebar)).not.toContain('localRefreshBackoffUntil')
    expect(await readFile(paths.runtime, 'utf8')).not.toContain(
      'localRefreshBackoffUntil',
    )
  })

  test('OC2 retry chooser can use a new login in the last refuser’s slot', async () => {
    const fixture = await localWithPaidRoute()
    const { store } = fixture
    let polls = 0
    const native = sourceWithQuotaReply(fixture, () => {
      polls++
      return { five_hour: { utilization: 100, resets_at: futureQuotaReset() } }
    })
    const first = await native.authorizeAccount(paidScope, 'main')
    if (first?.route !== 'oauth') throw new Error('Missing first login')
    native.commitRequest?.({
      ...context(first.provenance),
      hostRequestId: paidScope.hostRequestId,
    })
    await addPaidTestSubscription(fixture)
    await store.updateSettings((settings) => ({
      ...settings,
      mainAccountId: 'alternate',
    }))

    expect(
      await native.chooseAccount(
        { ...paidRetry, excluded: ['main'] },
        paidScope.hostRequestId,
      ),
    ).toBe('main')
    expect(await native.authorizeAccount(paidScope, 'main')).toMatchObject({
      route: 'oauth',
      accessToken: 'sk-ant-oat01-native-alternate',
    })
    expect(polls).toBe(0)
  })

  test('OC2 retry chooser can use a new credential epoch for the last refuser’s UUID', async () => {
    const fixture = await localWithPaidRoute({
      resolveIdentity: async () => ({ accountUuid: identity }) as never,
    })
    const { runtime } = fixture
    const access = 'sk-ant-oat01-native-new-epoch'
    let polls = 0
    const native = sourceWithQuotaReply(fixture, () => {
      polls++
      return { five_hour: { utilization: 100, resets_at: futureQuotaReset() } }
    })
    const first = await native.authorizeAccount(paidScope, 'main')
    if (first?.route !== 'oauth' || first.provenance.kind !== 'local')
      throw new Error('Missing first login')
    native.commitRequest?.({
      ...context(first.provenance),
      hostRequestId: paidScope.hostRequestId,
    })
    await runtime.loginOAuth({
      routeId: 'main',
      replace: true,
      credential: {
        access,
        refresh: 'native-new-epoch-refresh',
        expires: Date.now() + 3600_000,
      },
    })

    const chosen = await native.chooseAccount(
      { ...paidRetry, excluded: ['main'] },
      paidScope.hostRequestId,
    )
    const replacement = (await runtime.read()).accounts.find(
      ({ id }) => id === 'main',
    )
    expect(replacement?.accountIdentity).toBe(identity)
    expect(replacement?.binding?.credentialEpoch).not.toBe(
      first.provenance.subject.binding.credentialEpoch,
    )
    expect(chosen).toBe('main')
    expect(await native.authorizeAccount(paidScope, 'main')).toMatchObject({
      route: 'oauth',
      accessToken: access,
    })
    expect(polls).toBe(0)
  })

  test('OC2 chooser carries the paid poll’s disproof across a failed save', async () => {
    const fixture = await localWithPaidRoute()
    const { runtime, store } = fixture
    const auth = await runtime.authorizeLocal('main')
    if (auth.status !== 'usable') throw new Error('Missing main login')
    const checkedAt = Date.now() - 1000
    await runtime.publishLocal(auth.subject, {
      quota: {
        accountIdentity: identity,
        source: 'poll',
        checkedAt,
        five_hour: { usedPercent: 100, remainingPercent: 0, checkedAt },
        seven_day: { usedPercent: 50, remainingPercent: 50, checkedAt },
      },
    })
    await store.updateSettings((settings) => ({
      ...settings,
      quota: { enabled: true, minimumRemaining: { five_hour: 1 } },
    }))
    const save = spyOn(runtime, 'publishLocal').mockResolvedValue(false)
    cleanups.push(() => save.mockRestore())
    let polls = 0
    const native = sourceWithQuotaReply(fixture, () => {
      polls++
      return {
        five_hour: { utilization: 50 },
        seven_day: { utilization: 50 },
      }
    })
    expect(await native.chooseAccount(scope, paidScope.hostRequestId)).toBe(
      'main',
    )
    const selected = await native.authorizeAccount(paidScope, 'main')
    if (selected?.route !== 'oauth') throw new Error('Main was not admitted')
    await native.admitRequest?.({
      ...context(selected.provenance),
      hostRequestId: paidScope.hostRequestId,
    })
    expect(save).toHaveBeenCalledTimes(1)
    expect(polls).toBe(1)
  })

  test('OC2 paid poll’s five-hour room survives a newer weekly-only response', async () => {
    const fixture = await localWithPaidRoute()
    const { runtime, store } = fixture
    const now = Date.now()
    await atTime(now, async () => {
      const native = sourceWithQuotaReply(fixture, () => ({
        five_hour: { utilization: 50 },
        seven_day: { utilization: 50 },
      }))
      const other = await native.authorizeAccount(scope, 'main')
      if (other?.route !== 'oauth' || other.provenance.kind !== 'local')
        throw new Error('Missing OAuth request already in flight')
      const checkedAt = now - 1000
      await runtime.publishLocal(other.provenance.subject, {
        quota: {
          accountIdentity: identity,
          source: 'poll',
          checkedAt,
          five_hour: { usedPercent: 100, remainingPercent: 0, checkedAt },
          seven_day: { usedPercent: 50, remainingPercent: 50, checkedAt },
        },
      })
      await store.updateSettings((settings) => ({
        ...settings,
        quota: { enabled: true, minimumRemaining: { five_hour: 1 } },
      }))
      const save = spyOn(runtime, 'publishLocal').mockResolvedValueOnce(false)
      cleanups.push(() => save.mockRestore())
      expect(await native.chooseAccount(scope, paidScope.hostRequestId)).toBe(
        'main',
      )
      await runtime.drainQuotaPublications()
      expect(save).toHaveBeenCalledTimes(1)
      expect(runtime.quotaObservations.get('main')).toBeUndefined()

      setSystemTime(new Date(now + 1000))
      const weekly = native.quotaFromHeaders?.(
        new Headers({ 'anthropic-ratelimit-unified-7d-utilization': '0.75' }),
        { ...context(other.provenance), status: 200 },
      )
      expect(weekly?.five_hour).toBeUndefined()
      expect(weekly?.seven_day?.remainingPercent).toBe(25)
      const selected = await native.authorizeAccount(paidScope, 'main')
      expect(selected?.route).toBe('oauth')
      if (!selected) throw new Error('Main was not admitted')
      await native.admitRequest?.({
        ...context(selected.provenance),
        hostRequestId: paidScope.hostRequestId,
      })
    })
  })

  test.each([
    'saved poll zero',
    'restart with a saved poll zero',
    'past reset',
    'missing reset',
    'live header zero',
    'newer room before dispatch',
    'interrupted paid read',
    'proven poll zero',
  ] as const)(
    'OC2 request-phase paid dispatch requires its own poll: %s',
    async (scenario) => {
      const fixture = await local()
      const now = Math.floor(Date.now() / 1000) * 1000
      await atTime(now, async () => {
        const { paths, store } = fixture
        let { runtime } = fixture
        await runtime.addApi({
          routeId: 'paid',
          apiKey: 'synthetic-api-key',
          baseURL: 'https://api-route.invalid',
          authHeader: 'x-api-key',
        })
        const futureReset = new Date(now + 3600_000).toISOString()
        const resetsAt =
          scenario === 'past reset'
            ? new Date(now - 60_000).toISOString()
            : scenario === 'missing reset'
              ? undefined
              : futureReset
        const provesInitially =
          scenario === 'proven poll zero' ||
          scenario === 'interrupted paid read' ||
          scenario === 'newer room before dispatch'
        const polls: string[] = []
        const transport = Object.assign(
          async (input: Parameters<typeof fetch>[0]) => {
            polls.push(input instanceof Request ? input.url : String(input))
            return Response.json({
              ...(provesInitially ||
              scenario === 'past reset' ||
              scenario === 'missing reset'
                ? { five_hour: { utilization: 100, resets_at: resetsAt } }
                : {}),
              seven_day: { utilization: 50 },
            })
          },
          { preconnect: fetch.preconnect },
        )
        const openSource = () => {
          const native = createNativeAnthropicSource({
            runtime,
            paths,
            requestOptions: () => ({}),
            fetch: transport,
          })
          cleanups.push(() => native.close())
          return native
        }
        let native = openSource()
        if (scenario === 'live header zero') {
          const auth = await native.authorizeAccount(scope, 'main')
          if (auth?.route !== 'oauth') throw new Error('Missing local OAuth')
          native.quotaFromHeaders?.(
            new Headers({
              'anthropic-ratelimit-unified-5h-utilization': '1',
              'anthropic-ratelimit-unified-5h-reset': String(
                Date.parse(futureReset) / 1000,
              ),
              'anthropic-ratelimit-unified-7d-utilization': '0.5',
            }),
            { ...context(auth.provenance), status: 200 },
          )
        } else {
          const auth = await runtime.authorizeLocal('main')
          if (auth.status !== 'usable') throw new Error('Missing local OAuth')
          expect(
            await runtime.publishLocal(auth.subject, {
              quota: {
                accountIdentity: identity,
                source: 'poll',
                checkedAt: now,
                five_hour: {
                  usedPercent: 100,
                  remainingPercent: 0,
                  checkedAt: now,
                  resetsAt,
                },
                seven_day: {
                  usedPercent: 50,
                  remainingPercent: 50,
                  checkedAt: now,
                },
              },
            }),
          ).toBe(true)
        }
        if (scenario === 'restart with a saved poll zero') {
          await native.close()
          await runtime.close()
          runtime = createNativeAccountRuntime({
            paths,
            host: 'opencode',
            vault: { env: fixture.env },
          })
          const restarted = runtime
          cleanups.push(() => restarted.close())
          expect(runtime.quotaObservations.get('main')).toBeUndefined()
          native = openSource()
        }
        await store.updateSettings((settings) => ({
          ...settings,
          quota: { enabled: true, minimumRemaining: { five_hour: 1 } },
        }))
        expect(
          (await runtime.read()).accounts.find(({ id }) => id === 'main')?.quota
            ?.five_hour?.remainingPercent,
        ).toBe(0)
        if (scenario === 'newer room before dispatch') {
          const admit = native.admitRequest!.bind(native)
          const intercept = spyOn(native, 'admitRequest').mockImplementation(
            async (...args) => {
              if (args[0].route === 'api') {
                setSystemTime(new Date(now + 1000))
                const auth = await runtime.authorizeLocal('main')
                if (auth.status !== 'usable')
                  throw new Error('Missing local OAuth')
                expect(
                  await runtime.publishLocal(auth.subject, {
                    quota: {
                      accountIdentity: identity,
                      source: 'poll',
                      checkedAt: now + 1000,
                      five_hour: {
                        usedPercent: 20,
                        remainingPercent: 80,
                        checkedAt: now + 1000,
                        resetsAt: futureReset,
                      },
                      seven_day: {
                        usedPercent: 50,
                        remainingPercent: 50,
                        checkedAt: now + 1000,
                      },
                    },
                  }),
                ).toBe(true)
              }
              await admit(...args)
            },
          )
          cleanups.push(() => intercept.mockRestore())
        }

        const host = await retryHost(native)
        const send = spyOn(
          { fetch: async (_request: Request) => new Response() },
          'fetch',
        )
        const request = await host.send().catch(() => undefined)
        const dispatched = request ? await send(request) : undefined
        if (
          scenario === 'proven poll zero' ||
          scenario === 'interrupted paid read' ||
          scenario === 'newer room before dispatch'
        ) {
          expect(dispatched?.ok).toBe(true)
          expect(send).toHaveBeenCalledTimes(1)
          expect(send.mock.calls[0]?.[0].headers.get('x-api-key')).toBe(
            'synthetic-api-key',
          )
          if (scenario === 'interrupted paid read') {
            expect(
              await native.retrySameAccount?.({
                ...continuationInput(),
                accountId: 'paid',
              }),
            ).toBeUndefined()
          }
        } else {
          expect(send).not.toHaveBeenCalled()
        }
        expect(polls).toEqual([core.QUOTA_URL])
        if (scenario === 'newer room before dispatch') {
          if (!request || !dispatched) throw new Error('Missing paid reply')
          await host.rewriteResponse(request, dispatched)
          await host.installation.drain()
          expect(
            await native.chooseAccount(paidRetry, 'next-request'),
          ).toBeUndefined()
          expect(polls).toEqual([core.QUOTA_URL])
        }
        expect(
          runtime.quotaObservations.get('main')?.entry.quota.seven_day
            ?.remainingPercent,
        ).toBe(50)
      })
    },
  )

  test('OpenCode 2 rejects a paid API key when fresh OAuth headers rounded 0.996 to full', async () => {
    const fixture = await local()
    const now = Date.now()
    setSystemTime(new Date(now))
    cleanups.push(() => {
      setSystemTime()
    })
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    const native = source(fixture.runtime, fixture.paths)
    const auth = await native.authorizeAccount(scope, 'main')
    if (auth?.route !== 'oauth')
      throw new Error('Native OAuth was not admitted')
    const quota = native.quotaFromHeaders?.(
      new Headers({
        'anthropic-ratelimit-unified-5h-utilization': '0.996',
        'anthropic-ratelimit-unified-7d-utilization': '0.5',
      }),
      { ...context(auth.provenance), status: 200 },
    )
    expect(quota?.five_hour?.remainingPercent).toBe(0)
    expect(await native.authorizeAccount(scope, 'paid')).toBeUndefined()
  })

  test('OpenCode 2 holds the joined header reading when a saved window is equivalent', async () => {
    const fixture = await local()
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    const checkedAt = Date.now()
    await atTime(checkedAt, async () => {
      const localAuth = await fixture.runtime.authorizeLocal('main')
      if (localAuth.status !== 'usable')
        throw new Error('Native proof was not admitted')
      // The saved display-rounded zero ties with the new header window.
      expect(
        await fixture.runtime.publishLocal(localAuth.subject, {
          quota: {
            accountIdentity: identity,
            source: 'headers',
            checkedAt,
            five_hour: { usedPercent: 100, remainingPercent: 0, checkedAt },
          },
        }),
      ).toBe(true)
      const native = source(fixture.runtime, fixture.paths)
      const auth = await native.authorizeAccount(scope, 'main')
      if (auth?.route !== 'oauth')
        throw new Error('Native OAuth was not admitted')
      const incoming = native.quotaFromHeaders?.(
        new Headers({
          'anthropic-ratelimit-unified-5h-utilization': '1',
          'anthropic-ratelimit-unified-7d-utilization': '0.5',
        }),
        { ...context(auth.provenance), status: 200 },
      )
      const held = fixture.runtime.quotaObservations.get('main')
      expect(held?.entry.quota.five_hour).toEqual(incoming?.five_hour)
      expect(held?.entry.quota.five_hour).not.toBe(incoming?.five_hour)
      expect(await native.authorizeAccount(scope, 'paid')).toBeUndefined()
    })
  })

  test('OpenCode 2 deduplicates equivalent header readings without recording paid proof', async () => {
    const fixture = await local()
    const native = source(fixture.runtime, fixture.paths)
    const auth = await native.authorizeAccount(scope, 'main')
    if (auth?.route !== 'oauth')
      throw new Error('Native OAuth was not admitted')
    const attempt = { ...context(auth.provenance), status: 200 }
    await atTime(Date.now(), async () => {
      const receive = (utilization: string) =>
        native.quotaFromHeaders?.(
          new Headers({
            'anthropic-ratelimit-unified-5h-utilization': utilization,
            'anthropic-ratelimit-unified-7d-utilization': '0.5',
          }),
          attempt,
        )
      const rounded = receive('0.996')
      const held = fixture.runtime.quotaObservations.get('main')
      const heldQuota = held?.entry.quota
      expect(rounded?.five_hour?.remainingPercent).toBe(0)
      expect(held?.generalExhausted).toBe(false)

      const confirmed = receive('1')
      expect(confirmed?.five_hour).toEqual(rounded?.five_hour)
      const observed = fixture.runtime.quotaObservations.get('main')
      expect(observed?.entry.quota).toBe(heldQuota)
      expect(observed?.generalExhausted).toBe(false)
    })
  })

  test('OpenCode 2 polls once by itself after restarting with only persisted header exhaustion', async () => {
    const fixture = await local()
    const now = Date.now()
    setSystemTime(new Date(now))
    cleanups.push(() => {
      setSystemTime()
    })
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    const native = source(fixture.runtime, fixture.paths)
    const auth = await native.authorizeAccount(scope, 'main')
    if (auth?.route !== 'oauth')
      throw new Error('Native OAuth was not admitted')
    const attempt = context(auth.provenance)
    native.quotaFromHeaders?.(
      new Headers({
        'anthropic-ratelimit-unified-5h-utilization': '1',
        'anthropic-ratelimit-unified-7d-utilization': '0.5',
      }),
      { ...attempt, status: 200 },
    )
    await native.onAttemptEnd?.(attempt, { status: 200, outputStarted: true })
    expect(await native.authorizeAccount(scope, 'paid')).toBeUndefined()
    await native.close()
    await fixture.runtime.close()

    const restarted = createNativeAccountRuntime({
      paths: fixture.paths,
      host: 'opencode',
      vault: { env: fixture.env },
    })
    cleanups.push(() => restarted.close())
    expect(restarted.quotaObservations.get('main')).toBeUndefined()
    const main = (await restarted.read()).accounts.find(
      ({ id }) => id === 'main',
    )
    expect(main?.quota?.five_hour?.remainingPercent).toBe(0)
    let polls = 0
    const afterRestart = createNativeAnthropicSource({
      runtime: restarted,
      paths: fixture.paths,
      requestOptions: () => ({}),
      fetch: Object.assign(
        async () => {
          polls++
          return Response.json({
            five_hour: {
              utilization: 100,
              resets_at: new Date(now + 3600_000).toISOString(),
            },
            seven_day: { utilization: 50 },
          })
        },
        { preconnect: fetch.preconnect },
      ),
    })
    cleanups.push(() => afterRestart.close())
    expect(await afterRestart.authorizeAccount(scope, 'paid')).toBeUndefined()

    // The quota floor leaves main out without any 429 to prompt a poll, so
    // only the chooser's own poll can confirm the saved zero.
    await fixture.store.updateSettings((settings) => ({
      ...settings,
      quota: { enabled: true, minimumRemaining: { five_hour: 1 } },
    }))
    setSystemTime(new Date(now + 1000))
    expect(
      await afterRestart.chooseAccount(scope, paidScope.hostRequestId),
    ).toBe('paid')
    expect(polls).toBe(1)
    expect(
      (await afterRestart.authorizeAccount(paidScope, 'paid'))?.route,
    ).toBe('api')
  })

  test.each(['headers', 'poll'] as const)(
    'OpenCode 2 chooses main again when its one poll after a restart disproves a saved %s zero',
    async (savedSource) => {
      const fixture = await local()
      const now = Date.now()
      setSystemTime(new Date(now))
      cleanups.push(() => {
        setSystemTime()
      })
      await fixture.runtime.addApi({
        routeId: 'paid',
        apiKey: 'synthetic-api-key',
        baseURL: 'https://api-route.invalid',
        authHeader: 'x-api-key',
      })
      const native = source(fixture.runtime, fixture.paths)
      const auth = await native.authorizeAccount(scope, 'main')
      if (auth?.route !== 'oauth')
        throw new Error('Native OAuth was not admitted')
      const attempt = context(auth.provenance)
      if (savedSource === 'headers')
        native.quotaFromHeaders?.(
          new Headers({
            'anthropic-ratelimit-unified-5h-utilization': '0.996',
            'anthropic-ratelimit-unified-7d-utilization': '0.5',
          }),
          { ...attempt, status: 200 },
        )
      else {
        const credential = await fixture.runtime.authorizeLocal('main')
        if (credential.status !== 'usable')
          throw new Error('Missing local OAuth')
        await fixture.runtime.publishLocal(credential.subject, {
          quota: {
            accountIdentity: identity,
            checkedAt: now,
            source: 'poll',
            five_hour: {
              usedPercent: 100,
              remainingPercent: 0,
              checkedAt: now,
              resetsAt: futureQuotaReset(),
            },
            seven_day: {
              usedPercent: 50,
              remainingPercent: 50,
              checkedAt: now,
            },
          },
        })
      }
      await native.onAttemptEnd?.(attempt, { status: 200, outputStarted: true })
      await native.close()
      await fixture.runtime.close()

      const restarted = createNativeAccountRuntime({
        paths: fixture.paths,
        host: 'opencode',
        vault: { env: fixture.env },
      })
      cleanups.push(() => restarted.close())
      const main = (await restarted.read()).accounts.find(
        ({ id }) => id === 'main',
      )
      expect(main?.quota?.five_hour?.remainingPercent).toBe(0)
      let polls = 0
      const afterRestart = createNativeAnthropicSource({
        runtime: restarted,
        paths: fixture.paths,
        requestOptions: () => ({}),
        fetch: Object.assign(
          async () => {
            polls++
            return Response.json({
              five_hour: { utilization: 50 },
              seven_day: { utilization: 50 },
            })
          },
          { preconnect: fetch.preconnect },
        ),
      })
      cleanups.push(() => afterRestart.close())
      // The quota floor leaves main out on the saved zero. The chooser's own
      // poll shows half of the window left, so the floor no longer applies.
      await fixture.store.updateSettings((settings) => ({
        ...settings,
        quota: { enabled: true, minimumRemaining: { five_hour: 1 } },
      }))
      setSystemTime(new Date(now + 1000))
      expect(
        await afterRestart.chooseAccount(scope, paidScope.hostRequestId),
      ).toBe('main')
      expect(polls).toBe(1)
    },
  )

  // After a restart, main's only reading is a saved zero while work was
  // just refused until a known reset, so a terminal hold looks due until the
  // paid route's poll shows main has half of its window left.
  async function savedZeroBeforeTerminalHold(
    savedSource: 'headers' | 'poll' = 'headers',
    weeklyFloorAfterPoll = false,
    enforceFiveHourFloor = false,
  ) {
    const fixture = await local()
    const now = Math.floor(Date.now() / 1000) * 1000
    setSystemTime(new Date(now))
    cleanups.push(() => {
      setSystemTime()
    })
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    const native = source(fixture.runtime, fixture.paths)
    const auth = await native.authorizeAccount(scope, 'main')
    if (auth?.route !== 'oauth')
      throw new Error('Native OAuth was not admitted')
    const attempt = context(auth.provenance)
    // 0.996 utilization is display-rounded to a saved 0% remaining, with the
    // five-hour window's reset an hour away.
    if (savedSource === 'headers')
      native.quotaFromHeaders?.(
        new Headers({
          'anthropic-ratelimit-unified-5h-utilization': '0.996',
          'anthropic-ratelimit-unified-5h-reset': String(
            (now + 3_600_000) / 1000,
          ),
          'anthropic-ratelimit-unified-7d-utilization': '0.5',
        }),
        { ...attempt, status: 200 },
      )
    else {
      const credential = await fixture.runtime.authorizeLocal('main')
      if (credential.status !== 'usable') throw new Error('Missing local OAuth')
      await fixture.runtime.publishLocal(credential.subject, {
        quota: {
          accountIdentity: identity,
          checkedAt: now,
          source: 'poll',
          five_hour: {
            usedPercent: 100,
            remainingPercent: 0,
            checkedAt: now,
            resetsAt: futureQuotaReset(),
          },
          seven_day: { usedPercent: 50, remainingPercent: 50, checkedAt: now },
        },
      })
    }
    await native.onAttemptEnd?.(attempt, { status: 200, outputStarted: true })
    await native.close()
    await fixture.runtime.close()

    const restarted = createNativeAccountRuntime({
      paths: fixture.paths,
      host: 'opencode',
      vault: { env: fixture.env },
    })
    cleanups.push(() => restarted.close())
    const checkedAt = now + 1000
    // A second login, work, has just been refused with its five-hour window
    // spent until two hours from now. The user waits for resets, and a paid
    // API key is configured.
    const weeklyReset = now + 30 * 60_000
    const work: core.OAuthQuotaSnapshot = {
      accountIdentity: fallbackIdentity,
      source: 'poll',
      checkedAt,
      five_hour: {
        usedPercent: 100,
        remainingPercent: 0,
        checkedAt,
        resetsAt: new Date(now + 2 * 3_600_000).toISOString(),
      },
      seven_day: { usedPercent: 50, remainingPercent: 50, checkedAt },
    }
    const runtime: NativeAccountRuntime = {
      ...restarted,
      async read(model) {
        const view = await restarted.read(model)
        const main = view.accounts.find(({ id }) => id === 'main')
        if (!main) throw new Error('Missing main account')
        return {
          ...view,
          policyStorage: {
            ...view.policyStorage,
            routing: { ...view.policyStorage.routing, waitForReset: true },
            ...((weeklyFloorAfterPoll || enforceFiveHourFloor) && {
              quota: {
                ...view.policyStorage.quota,
                enabled: true,
                minimumRemaining: weeklyFloorAfterPoll
                  ? { five_hour: 0, seven_day: 20 }
                  : { five_hour: 1 },
              },
            }),
          },
          accounts: [
            ...view.accounts,
            {
              ...main,
              id: 'work',
              accountIdentity: fallbackIdentity,
              // A login of its own: records of used-up limits are per login.
              binding: main.binding && {
                ...main.binding,
                rowId: 'work',
                identity: fallbackIdentity,
              },
              quota: work,
            },
          ],
        }
      },
      authorizeLocal: (accountId, options) =>
        accountId === 'work'
          ? Promise.resolve({
              status: 'refused',
              reason: 'row-ineligible',
              persisted: false,
            } as Awaited<ReturnType<NativeAccountRuntime['authorizeLocal']>>)
          : restarted.authorizeLocal(accountId, options),
    }
    let polls = 0
    const afterRestart = createNativeAnthropicSource({
      runtime,
      paths: fixture.paths,
      requestOptions: () => ({}),
      fetch: Object.assign(
        async () => {
          polls++
          return Response.json({
            five_hour: { utilization: 50 },
            seven_day: weeklyFloorAfterPoll
              ? {
                  utilization: 95,
                  resets_at: new Date(weeklyReset).toISOString(),
                }
              : { utilization: 50 },
          })
        },
        { preconnect: fetch.preconnect },
      ),
    })
    cleanups.push(() => afterRestart.close())
    return { afterRestart, checkedAt, polls: () => polls, weeklyReset }
  }

  test.each(['headers', 'poll'] as const)(
    'OpenCode 2 chooses main instead of a terminal hold when the poll after a restart disproves a saved %s zero',
    async (savedSource) => {
      const { afterRestart, checkedAt, polls } =
        await savedZeroBeforeTerminalHold(savedSource, false, true)
      setSystemTime(new Date(checkedAt))
      // Read before the poll, both logins wait for a known reset. The paid
      // route's poll shows main has half of its window left, so main serves.
      expect(
        await afterRestart.chooseAccount(
          {
            ...scope,
            phase: 'retry',
            rerouteFrom: {
              accountId: 'work',
              limit: { status: 429, reason: 'provider-429' },
            },
          },
          paidScope.hostRequestId,
        ),
      ).toBe('main')
      expect(polls()).toBe(1)
    },
  )

  test('OpenCode 2 stop text does not announce a terminal hold when the poll after a restart disproves a saved header zero', async () => {
    const { afterRestart, checkedAt, polls } =
      await savedZeroBeforeTerminalHold()
    setSystemTime(new Date(checkedAt))
    const auth = await afterRestart.authorizeAccount(paidScope, 'main')
    if (auth?.route !== 'oauth')
      throw new Error('Native OAuth was not admitted')
    const routingKey = Symbol.for('cortexkit.routing')
    const globals = globalThis as Record<symbol, unknown>
    const previous = globals[routingKey]
    const ask = mock(async (_request: Record<string, unknown>) => null)
    const readAssignment = core.StickySessionRouter.prototype.readAssignment
    const assignment = spyOn(
      core.StickySessionRouter.prototype,
      'readAssignment',
    ).mockImplementation(async function (this: core.StickySessionRouter, id) {
      const current = await readAssignment.call(this, id)
      // Routing can become available after the stop-text probe decided to ask.
      globals[routingKey] = () => ({ accountFor: ask })
      return current
    })
    cleanups.push(() => {
      assignment.mockRestore()
      if (previous === undefined) delete globals[routingKey]
      else globals[routingKey] = previous
    })
    const before = polls()
    // Work's 429 asks for the stop text. The paid route's poll shows main has
    // half of its window left, so the retry chooser would pick main; the
    // text must not tell the user to wait for a reset.
    expect(
      await afterRestart.quotaStopMessage?.({
        ...context(auth.provenance),
        accountId: 'work',
        status: 429,
        hostAttempt: 1,
      }),
    ).toBeUndefined()
    expect(polls() - before).toBe(1)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0]?.[0]).not.toHaveProperty('step')
  })

  test('OpenCode 2 stop text keeps a terminal hold when a different quota floor still blocks main after disproof', async () => {
    const { afterRestart, checkedAt, polls, weeklyReset } =
      await savedZeroBeforeTerminalHold('headers', true)
    setSystemTime(new Date(checkedAt))
    const auth = await afterRestart.authorizeAccount(paidScope, 'main')
    if (auth?.route !== 'oauth')
      throw new Error('Native OAuth was not admitted')
    const message = await afterRestart.quotaStopMessage?.({
      ...context(auth.provenance),
      accountId: 'work',
      status: 429,
      hostAttempt: 1,
    })
    const reset = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'UTC',
      hour12: false,
    }).format(weeklyReset)
    expect(message ?? '').toContain(`The earliest reset is ${reset} UTC`)
    expect(message ?? '').toContain('Waiting until the reset before retrying.')
    expect(polls()).toBe(1)
  })

  test('local serving uses positive native proof and never the poisoned legacy credentials', async () => {
    const fixture = await local()
    const native = source(fixture.runtime, fixture.paths)
    expect(await native.chooseAccount(scope)).toBe('main')
    const auth = await native.authorizeAccount(scope, 'main')
    expect(auth?.route).toBe('oauth')
    if (auth?.route !== 'oauth')
      throw new Error('Local native authorization refused')
    expect(auth.accessToken).toBe('sk-ant-oat01-native-only')
    expect(auth.provenance.kind).toBe('local')
    expect(JSON.stringify(auth.provenance)).not.toContain(auth.accessToken)
    const snapshot = await fixture.runtime.read()
    expect(JSON.stringify(snapshot)).not.toContain('native-only-refresh')
    expect(JSON.stringify(snapshot)).not.toContain(auth.accessToken)
  })
  test('remembers the account that served each session until the session is forgotten', async () => {
    const fixture = await local()
    const native = source(fixture.runtime, fixture.paths)
    expect(native.servedAccount(scope.sessionID)).toBeUndefined()
    expect(await native.authorizeAccount(scope, 'main')).toBeDefined()
    expect(native.servedAccount(scope.sessionID)).toBe('main')
    expect(native.servedAccount('ses_never_served')).toBeUndefined()
    native.forgetSession?.(scope.sessionID)
    expect(native.servedAccount(scope.sessionID)).toBeUndefined()
  })
  test('genuine header quota is account/version bound and persists through native publication', async () => {
    const fixture = await local()
    const native = source(fixture.runtime, fixture.paths)
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('Native authorization refused')
    const request = context(auth.provenance)
    const quota = native.quotaFromHeaders?.(
      new Headers({
        'request-id': 'req_native_oc2',
        'anthropic-ratelimit-unified-5h-utilization': '0.42',
      }),
      { ...request, status: 200 },
    )
    expect(quota?.five_hour?.remainingPercent).toBe(58)
    await native.onAttemptEnd?.(request, { status: 200, outputStarted: true })
    // Attempt completion does not wait for storage; disposal owns durability.
    await native.close()
    const view = await fixture.runtime.read()
    expect(
      view.accounts.find((account) => account.id === 'main')?.quota?.five_hour
        ?.remainingPercent,
    ).toBe(58)
    expect(
      view.accounts.find((account) => account.id === 'main')?.quota
        ?.accountIdentity,
    ).toBe(identity)
  })
  test('selected WebSocket is refused from secret-free policy before any vault get or provider send', async () => {
    const fixture = await vault()
    await fixture.runtime.updateRelay({
      enabled: true,
      transport: 'websocket',
      url: 'https://relay.invalid',
      token: 'synthetic-relay-token',
    })
    const native = source(fixture.runtime, fixture.paths)
    const adapter = createNativeAnthropicAdapter({ source: native })
    await expect(adapter.adapter.chooseAccount(scope)).rejects.toBeInstanceOf(
      NativeAnthropicTransportRefusal,
    )
    expect(fixture.gets).toHaveLength(0)
    expect(fixture.reports).toHaveLength(0)
  })
  test('a relay saved without a transport dispatches over HTTP relay, not the WebSocket refusal', async () => {
    const fixture = await vault()
    await fixture.runtime.updateRelay({
      enabled: true,
      transport: 'http',
      url: 'https://relay.invalid',
      token: 'synthetic-relay-token',
    })
    await fixture.store.updateSettings((settings) => {
      const { transport: _omitted, ...relay } = settings.relay as Record<
        string,
        unknown
      >
      settings.relay = relay
    })
    expect(
      (await fixture.runtime.read()).policyStorage.relay?.transport,
    ).toBeUndefined()
    const native = source(fixture.runtime, fixture.paths)
    expect(await native.chooseAccount(scope)).toBe('main')
    const auth = await native.authorizeAccount(scope, 'main')
    expect(auth?.dispatch).toMatchObject({
      kind: 'http-relay',
      url: 'https://relay.invalid',
    })
  })
  test('a relay saved with a wss URL and no transport is refused as WebSocket before any vault get', async () => {
    const fixture = await vault()
    await fixture.runtime.updateRelay({
      enabled: true,
      transport: 'websocket',
      url: 'wss://relay.invalid',
      token: 'synthetic-relay-token',
    })
    await fixture.store.updateSettings((settings) => {
      const { transport: _omitted, ...relay } = settings.relay as Record<
        string,
        unknown
      >
      settings.relay = relay
    })
    expect(
      (await fixture.runtime.read()).policyStorage.relay?.transport,
    ).toBeUndefined()
    const native = source(fixture.runtime, fixture.paths)
    const adapter = createNativeAnthropicAdapter({ source: native })
    const refused = adapter.adapter.chooseAccount(scope)
    await expect(refused).rejects.toBeInstanceOf(
      NativeAnthropicTransportRefusal,
    )
    await expect(refused).rejects.toThrow(
      'request refused: WebSocket relay is not supported on OpenCode 2; select HTTP relay or direct transport',
    )
    expect(fixture.gets).toHaveLength(0)
  })
  test('vault 401 reports each physical version and permits exactly one strict-newer same-account retry', async () => {
    const fixture = await vault()
    const native = source(fixture.runtime, fixture.paths)
    expect(await native.chooseAccount(scope)).toBe('main')
    const first = await native.authorizeAccount(scope, 'main')
    if (!first) throw new Error('Vault authorization refused')
    const firstAttempt = context(first.provenance)
    const limit = await native.limitFromResponse?.({
      ...firstAttempt,
      status: 401,
      headers: new Headers({ 'request-id': 'req_vault_one' }),
      body: async () => '{}',
    })
    expect(limit?.status).toBe(401)
    if (!limit) throw new Error('Strict-newer retry was not offered')
    expect(await native.retrySameAccount?.(sameAccountInput(limit))).toEqual({
      accountId: 'main',
    })
    const second = await native.authorizeAccount(scope, 'main')
    if (second?.route !== 'oauth')
      throw new Error('Retry authorization refused')
    expect(second.accessToken).toBe('sk-ant-oat01-vault-8')
    expect(JSON.stringify(second.provenance)).not.toContain(second.accessToken)
    await native.onAttemptEnd?.(firstAttempt, {
      status: 401,
      outputStarted: false,
    })
    const secondAttempt = context(second.provenance, 'attempt-two')
    expect(
      await native.limitFromResponse?.({
        ...secondAttempt,
        status: 401,
        headers: new Headers({ 'request-id': 'req_vault_two' }),
        body: async () => '{}',
      }),
    ).toBeUndefined()
    await native.onAttemptEnd?.(secondAttempt, {
      status: 401,
      outputStarted: false,
    })
    expect(fixture.gets).toHaveLength(2)
    expect(fixture.reports.map((report) => report.recordVersion)).toEqual([
      7, 8,
    ])
  })
  // OpenCode 2 reports a vault 401 when it arrives, before re-authorizing.
  // The source's session signal is the cancellation that reaches the
  // re-authorization; a cancel there must reject, not offer a reroute.
  test('vault 401 re-authorization cancelled with its session rejects after one report and keeps the sticky account', async () => {
    const fixture = await vaultWithFallback()
    const reports: string[] = []
    fixture.client.reportAuthFailureScoped = async (input) => {
      reports.push(`${input.credentialId}:${input.providerStatus}`)
    }
    const native = source(fixture.runtime, fixture.paths)
    const session = { ...scope, sessionID: 'ses_vault_cancel_reauth' }
    expect(await native.chooseAccount(session)).toBe('main')
    const served = await native.authorizeAccount(session, 'main')
    if (!served) throw new Error('Vault authorization refused')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const get = fixture.client.getScoped.bind(fixture.client)
    fixture.client.getScoped = async (input) => {
      entered.resolve()
      await release.promise
      return get(input)
    }
    cleanups.push(() => release.resolve())
    const pending = native.limitFromResponse?.({
      ...context(served.provenance),
      sessionID: session.sessionID,
      status: 401,
      headers: new Headers({ 'request-id': 'req_vault_cancel' }),
      body: async () => '{}',
    })
    await entered.promise
    native.forgetSession?.(session.sessionID)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    release.resolve()
    fixture.client.getScoped = get
    expect(reports).toEqual(['oauth:anthropic:401'])
    expect(await native.chooseAccount(session)).toBe('main')
  })
  test('unchanged vault version cannot authorize a 401 retry', async () => {
    const fixture = await vault([7, 7])
    const native = source(fixture.runtime, fixture.paths)
    await native.chooseAccount(scope)
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('Vault authorization refused')
    expect(
      await native.limitFromResponse?.({
        ...context(auth.provenance),
        status: 401,
        headers: new Headers({ 'request-id': 'req_unchanged' }),
        body: async () => '{}',
      }),
    ).toBeUndefined()
    expect(fixture.reports.map((report) => report.recordVersion)).toEqual([7])
  })
  test.each([identity, organizationA])(
    'relay-to-direct fallback keeps the roster identity with assertion %s and does not report the relay-local 401',
    async (assertion) => {
      const fixture = await vault([7, 8], (get) =>
        get === 1 ? identity : assertion,
      )
      await fixture.runtime.updateRelay({
        enabled: true,
        transport: 'http',
        url: 'https://relay.invalid',
        fallbackToDirect: true,
        token: 'synthetic-relay-token',
      })
      const native = source(fixture.runtime, fixture.paths)
      await native.chooseAccount(scope)
      const first = await native.authorizeAccount(scope, 'main')
      if (!first) throw new Error('Vault authorization refused')
      expect(first.dispatch?.kind).toBe('http-relay')
      const limit = await native.limitFromRelayFailure?.({
        ...context(first.provenance),
        dispatch: 'http-relay',
        status: 401,
      })
      if (!limit) throw new Error('Direct fallback was not offered')
      await native.onAttemptEnd?.(
        { ...context(first.provenance), dispatch: 'http-relay' },
        { outputStarted: false },
      )
      await native.retrySameAccount?.(sameAccountInput(limit))
      const direct = await native.authorizeAccount(scope, 'main')
      expect(direct?.dispatch?.kind).toBe('direct')
      if (direct?.route !== 'oauth')
        throw new Error('Direct authorization refused')
      expect(direct.accessToken).toBe('sk-ant-oat01-vault-8')
      expect(direct.identity?.accountIdentity).toBe(identity)
      expect(fixture.gets).toHaveLength(2)
      expect(fixture.reports).toHaveLength(0)
    },
  )
  test('same-account recovery rejects a different scope or a replaced account', async () => {
    const fixture = await vault([7, 8])
    const native = source(fixture.runtime, fixture.paths)
    const first = await native.authorizeAccount(scope, 'main')
    if (!first) throw new Error('Vault authorization refused')
    const limit = await native.limitFromResponse?.({
      ...context(first.provenance),
      status: 401,
      headers: new Headers(),
      body: async () => '{}',
    })
    if (!limit) throw new Error('Strict-newer retry was not offered')
    const input = sameAccountInput(limit)
    for (const wrong of [
      { accountId: 'other' },
      { sessionID: 'other' },
      { agent: 'plan' },
      { modelID: 'other' },
      { kind: 'compaction' as const },
      { providerID: 'other' },
    ]) {
      expect(
        await native.retrySameAccount?.({ ...input, ...wrong }),
      ).toBeUndefined()
    }
    expect(await native.retrySameAccount?.(input)).toEqual({
      accountId: 'main',
    })
    const snapshot = await fixture.runtime.read()
    const read = spyOn(fixture.runtime, 'read').mockResolvedValue({
      ...snapshot,
      accounts: snapshot.accounts.map((account) => ({
        ...account,
        accountIdentity: changedIdentity,
      })),
    })
    try {
      expect(await native.authorizeAccount(scope, 'main')).toBeUndefined()
    } finally {
      read.mockRestore()
    }
    expect(fixture.gets).toHaveLength(2)
  })
  test('a declined same-account recovery releases its prepared state', async () => {
    const fixture = await local()
    await fixture.runtime.updateRelay({
      enabled: true,
      transport: 'http',
      url: 'https://relay.invalid',
      fallbackToDirect: true,
      token: 'synthetic-relay-token',
    })
    const native = source(fixture.runtime, fixture.paths)
    const first = await native.authorizeAccount(scope, 'main')
    if (!first) throw new Error('Local authorization refused')
    const limit = await native.limitFromRelayFailure?.({
      ...context(first.provenance),
      dispatch: 'http-relay',
      status: 502,
    })
    if (!limit) throw new Error('Direct fallback was not offered')
    const input = sameAccountInput(limit)
    const snapshot = await fixture.runtime.read()
    const read = spyOn(fixture.runtime, 'read').mockResolvedValue({
      ...snapshot,
      accounts: [],
    })
    try {
      expect(await native.retrySameAccount?.(input)).toBeUndefined()
      read.mockResolvedValue({
        ...snapshot,
        accounts: snapshot.accounts.map((account) => ({
          ...account,
          enabled: false,
        })),
      })
      expect(await native.retrySameAccount?.(input)).toBeUndefined()
    } finally {
      read.mockRestore()
    }
    expect(await native.retrySameAccount?.(input)).toBeUndefined()
    expect((await native.authorizeAccount(scope, 'main'))?.dispatch).toEqual({
      kind: 'http-relay',
      url: 'https://relay.invalid',
      token: 'synthetic-relay-token',
    })
    expect(await native.retrySameAccount?.(input)).toBeUndefined()
  })
  test('dropping a same-account recovery removes only its matching scoped retry', async () => {
    const fixture = await vault([7, 8, 9])
    await fixture.runtime.updateRelay({
      enabled: true,
      transport: 'http',
      url: 'https://relay.invalid',
      fallbackToDirect: true,
      token: 'synthetic-relay-token',
    })
    const native = source(fixture.runtime, fixture.paths)
    const first = await native.authorizeAccount(scope, 'main')
    if (!first) throw new Error('Vault authorization refused')
    const unused = await native.limitFromResponse?.({
      ...context(first.provenance, 'unused'),
      dispatch: 'http-relay',
      status: 401,
      headers: new Headers(),
      body: async () => '{}',
    })
    const kept = await native.limitFromRelayFailure?.({
      ...context(first.provenance, 'kept'),
      dispatch: 'http-relay',
      status: 502,
    })
    for (const limit of [unused, kept]) {
      if (!limit) throw new Error('Direct fallback was not offered')
      expect(await native.retrySameAccount?.(sameAccountInput(limit))).toEqual({
        accountId: 'main',
      })
    }
    const drop = native.dropSameAccountRetry
    expect(typeof drop).toBe('function')
    if (!drop || !unused) throw new Error('Missing same-account recovery')
    const input = sameAccountInput(unused)
    drop({ ...input, accountId: 'another-account' })
    drop({ ...input, sessionID: 'another-session' })
    drop({ ...input, modelID: 'another-model' })
    drop({ ...input, agent: 'another-agent' })
    drop({ ...input, providerID: 'another-provider' })
    drop({ ...input, kind: 'compaction' })
    drop(input)
    expect(await native.authorizeAccount(scope, 'main')).toMatchObject({
      accessToken: 'sk-ant-oat01-vault-9',
      dispatch: { kind: 'direct' },
    })
    expect((await native.authorizeAccount(scope, 'main'))?.dispatch?.kind).toBe(
      'http-relay',
    )
    drop(input)
  })
  test('an undefined sticky retry choice leaves the existing session pin unchanged', async () => {
    const fixture = await local()
    await fixture.runtime.updateSettings((settings) => {
      settings.routing = { mode: 'sticky-balanced' }
    })
    const native = source(fixture.runtime, fixture.paths)
    expect(await native.chooseAccount(scope)).toBe('main')
    await native.drainRoutingPublications()
    const { routingPath } = await fixture.runtime.read()
    if (!routingPath) throw new Error('Missing routing path')
    const before = await readFile(routingPath, 'utf8')
    expect(
      await native.chooseAccount({
        ...scope,
        previousAccountId: 'main',
        rerouteFrom: {
          accountId: 'main',
          limit: { reason: 'provider-429', status: 429 },
        },
      }),
    ).toBeUndefined()
    await native.drainRoutingPublications()
    expect(await readFile(routingPath, 'utf8')).toBe(before)
  })
  test('vault session affinity is kept in the vault routing file and never in the local one', async () => {
    const fixture = await vault([7, 8], () => identity, {
      mode: 'sticky-balanced',
    })
    const native = source(fixture.runtime, fixture.paths)
    expect(await native.chooseAccount(scope)).toBe('main')
    const snapshot = await fixture.runtime.read()
    if (!snapshot.routingPath)
      throw new Error('Vault mode named no routing file')
    const localRouting = getStickyRoutingStatePath(fixture.paths.legacyConfig)
    expect(snapshot.routingPath).not.toBe(localRouting)
    // Sessions are stored under hashed keys; count the assignments instead.
    const assignments = async (path: string) =>
      Object.values(
        (
          JSON.parse(await readFile(path, 'utf8')) as {
            assignments: Record<string, { accountId: string }>
          }
        ).assignments,
      ).map((assignment) => assignment.accountId)
    await native.drainRoutingPublications()
    expect(await assignments(snapshot.routingPath)).toEqual(['main'])
    expect(await exists(localRouting)).toBe(false)
    await native.resetRouting(scope.sessionID)
    await native.drainRoutingPublications()
    expect(await assignments(snapshot.routingPath)).toEqual([])
    expect(await exists(localRouting)).toBe(false)
  })
  test('replacing the vault default account re-places only its session and an unrelated fallback session pin survives unchanged', async () => {
    const fixture = await vaultWithFallback()
    const native = source(fixture.runtime, fixture.paths)
    const before = await fixture.runtime.read()
    const fallbackRoute = before.accounts.find(
      (account) => account.accountIdentity === fallbackIdentity,
    )?.id
    if (!fallbackRoute) throw new Error('Fallback vault account is missing')
    const mainSession = { ...scope, sessionID: 'ses_vault_main' }
    const fallbackSession = { ...scope, sessionID: 'ses_vault_fallback' }
    expect(await native.chooseAccount(mainSession)).toBe('main')
    // A session refused on main moves to the fallback and is pinned there.
    expect(
      await native.chooseAccount({
        ...fallbackSession,
        rerouteFrom: {
          accountId: 'main',
          limit: { reason: 'provider-overloaded', status: 529 },
        },
      }),
    ).toBe(fallbackRoute)
    const routing = before.routingPath
    if (!routing) throw new Error('Vault mode named no routing file')
    await native.drainRoutingPublications()
    const pinned = await readFile(routing, 'utf8')
    expect(JSON.parse(rawPin(pinned, mainSession.sessionID))).toMatchObject({
      accountId: 'main',
      accountIdentity: identity,
    })
    const fallbackPin = rawPin(pinned, fallbackSession.sessionID)
    expect(JSON.parse(fallbackPin)).toMatchObject({
      accountId: fallbackRoute,
      accountIdentity: fallbackIdentity,
    })

    fixture.setDefaultIdentity(changedIdentity)
    await fixture.runtime.vault.refresh()
    const after = await fixture.runtime.read()
    const replaced = after.accounts.find(
      (account) => account.accountIdentity === changedIdentity,
    )
    if (!replaced) throw new Error('Replaced default account is missing')
    const choice = await native.chooseAccount(mainSession)
    await native.drainRoutingPublications()
    const repinned = JSON.parse(
      rawPin(await readFile(routing, 'utf8'), mainSession.sessionID),
    )
    expect(repinned.accountId).toBe(choice)
    expect(repinned.accountIdentity).toBe(
      after.accounts.find((account) => account.id === choice)?.accountIdentity,
    )
    expect(repinned.accountIdentity).not.toBe(identity)
    expect(
      rawPin(await readFile(routing, 'utf8'), fallbackSession.sessionID),
    ).toBe(fallbackPin)
    expect(await native.chooseAccount(fallbackSession)).toBe(fallbackRoute)
  })
  test.each(['while OpenCode 2 runs', 'after a restart'] as const)(
    'OC2 keeps pins and sends a saved keep-warm once when the vault adds organizations %s',
    async (when) => {
      const f = await vaultWithFallback()
      await f.runtime.updateSettings((settings) => ({
        ...settings,
        claudeCache: { enabled: true, mode: 'hybrid' },
        cacheKeep: { enabled: true, always: true },
      }))
      let runtime = f.runtime
      let now = Date.now()
      const fallbackRoute = (await runtime.read()).accounts.find(
        (account) => account.id !== 'main',
      )?.id
      if (!fallbackRoute) throw new Error('Missing fallback route')
      const window = { remainingPercent: 80, usedPercent: 20, checkedAt: now }
      for (const id of ['main', fallbackRoute]) {
        const receipt = await runtime.authorizeVault(id)
        await runtime.vault.publish(receipt, {
          quota: {
            accountIdentity: receipt.assertedAccountIdentity,
            checkedAt: now,
            five_hour: window,
            seven_day: window,
          },
        })
      }
      const root = dirname(f.paths.config)
      const warmed: Array<string | null> = []
      let tick: (() => unknown) | undefined
      const open = async () => {
        let keeper: ReturnType<typeof createNativeCacheKeep>
        const native = createNativeAnthropicSource({
          runtime,
          paths: f.paths,
          requestOptions: () => ({}),
          onRequestPrepared: (input) => keeper.track(input),
          onCacheResponse: (input) =>
            keeper.onResponseHeaders({
              ...input,
              status: input.acceptedAt === undefined ? 0 : 200,
            }),
        })
        cleanups.push(() => native.close())
        keeper = createNativeCacheKeep({
          runtime,
          source: native,
          storageId: f.paths.storageId,
          fetch: Object.assign(
            async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
              const headers =
                init?.headers ??
                (input instanceof Request ? input.headers : undefined)
              warmed.push(new Headers(headers).get('authorization'))
              return Response.json({ usage: { cache_read_input_tokens: 1 } })
            },
            { preconnect: globalThis.fetch.preconnect },
          ),
          now: () => now,
          delayImpl: (async () => {}) as never,
          setIntervalImpl: ((callback: () => unknown) => {
            tick = callback
            return { unref() {} }
          }) as unknown as typeof setInterval,
          clearIntervalImpl: () => {
            tick = undefined
          },
          registryDirectory: join(root, 'cachekeep-registry'),
          persistence: { root, now: () => now },
        })
        cleanups.push(() => keeper.dispose())
        await keeper.ready
        return { native, keeper }
      }
      let { native, keeper } = await open()
      const sessions = [
        [{ ...scope, sessionID: 'ses_org_main' }, 'main'],
        [{ ...scope, sessionID: 'ses_org_work' }, fallbackRoute],
      ] as const
      cleanups.push(() => sessionCacheActivity.forget('ses_org_main'))
      for (const [session, route] of sessions)
        expect(
          await native.chooseAccount({ ...session, previousAccountId: route }),
        ).toBe(route)
      const host = await retryHost(native)
      const first = await host.send(sessions[0][0], undefined, {
        system: [
          {
            type: 'text',
            text: 'Cache me',
            cache_control: { type: 'ephemeral', ttl: '1h' },
          },
        ],
      })
      await host.response(
        first,
        200,
        sessions[0][0],
        undefined,
        '{"usage":{"cache_read_input_tokens":1}}',
      )
      await native.drainRoutingPublications()
      const nextWarm = (await keeper.registry.list()).find(
        ({ id }) => id === 'ses_org_main',
      )?.nextPrewarmAt
      if (nextWarm === undefined) throw new Error('No keep-warm is scheduled')

      f.setDefaultIdentity(organizationA)
      const changeWork = () =>
        f.setIdentity(
          'oauth:anthropic:work',
          `${fallbackIdentity}:aaaaaaaa-2222-4333-8444-555555555555`,
        )
      if (when === 'after a restart') {
        await keeper.dispose()
        await native.close()
        Reflect.get(
          globalThis,
          Symbol.for('cortexkit.anthropic-auth.opencode2.cachekeep.v3'),
        )?.delete(f.paths.storageId)
        runtime = await f.reopen()
        await runtime.vault.refresh()
        ;({ native, keeper } = await open())
      } else await runtime.vault.refresh()
      changeWork()
      await runtime.vault.refresh()

      expect(
        (await runtime.read()).accounts.map(({ id }) => id).sort(),
      ).toEqual(['main', fallbackRoute].sort())
      now = nextWarm
      await tick?.()
      await tick?.()
      expect(warmed).toEqual(['Bearer sk-ant-oat01-oauth:anthropic'])
      for (const [session, route] of sessions)
        expect(await native.chooseAccount(session)).toBe(route)
    },
  )
  test('local sticky routing records no account UUID in its session pins', async () => {
    const fixture = await local()
    await fixture.store.updateSettings((settings) => ({
      ...settings,
      routing: { mode: 'sticky-balanced' },
    }))
    const native = source(fixture.runtime, fixture.paths)
    expect(await native.chooseAccount(scope)).toBe('main')
    const snapshot = await fixture.runtime.read()
    expect(snapshot.routingPath).toBe(
      join(dirname(fixture.paths.config), 'native-routing.json'),
    )
    await native.drainRoutingPublications()
    const pin = JSON.parse(
      rawPin(await readFile(snapshot.routingPath!, 'utf8'), scope.sessionID),
    )
    expect(pin.accountId).toBe('main')
    expect(pin).not.toHaveProperty('accountIdentity')
  })
  test('a vault credential that now asserts a different account UUID is refused instead of serving under the old identity', async () => {
    const fixture = await vault([7, 8], () => changedIdentity)
    const native = source(fixture.runtime, fixture.paths)
    expect(await native.chooseAccount(scope)).toBe('main')
    await expect(native.authorizeAccount(scope, 'main')).rejects.toThrow(
      'identity-changed',
    )
    expect(fixture.gets).toHaveLength(1)
  })
  test('a 401 retry is not offered when the newer vault version belongs to a different account UUID', async () => {
    const fixture = await vault([7, 8], (get) =>
      get <= 1 ? identity : changedIdentity,
    )
    const native = source(fixture.runtime, fixture.paths)
    expect(await native.chooseAccount(scope)).toBe('main')
    const first = await native.authorizeAccount(scope, 'main')
    if (!first) throw new Error('Vault authorization refused')
    expect(
      await native.limitFromResponse?.({
        ...context(first.provenance),
        status: 401,
        headers: new Headers({ 'request-id': 'req_vault_changed' }),
        body: async () => '{}',
      }),
    ).toBeUndefined()
    expect(fixture.gets).toHaveLength(2)
    expect(fixture.reports.map((report) => report.recordVersion)).toEqual([7])
  })
})

describe('OC2 Claude sign-in over the actual native account runtime', () => {
  test('a completed local sign-in stores an OAuth account holding only the token fields', async () => {
    const fixture = await local({
      resolveIdentity: async () => ({ accountUuid: changedIdentity }) as never,
    })
    const registration = await registeredLogin({
      isActive: () => true,
      readMode: async () => 'local',
      runtime: fixture.runtime,
      authorize: async () => ({
        url: 'https://claude.invalid/authorize',
        redirectUri: 'https://claude.invalid/callback',
        state: 'synthetic-state',
        verifier: 'synthetic-verifier',
      }),
      exchange: async () => ({
        type: 'success',
        access: 'sk-ant-oat01-signed-in',
        refresh: 'signed-in-refresh',
        expires: Date.now() + 3600_000,
      }),
    })
    const pending = await registration.authorize({})
    if (pending.mode !== 'code') throw new Error('A pasted code is required')
    await pending.callback('synthetic-code')
    const read = await fixture.store.read()
    if (read.status !== 'ready') throw new Error('Pool unreadable')
    const credentials = read.rows.map((row) => row.credential)
    const signedIn = credentials.find(
      (credential) =>
        credential?.type === 'oauth' &&
        credential.access === 'sk-ant-oat01-signed-in',
    )
    expect(signedIn).toBeDefined()
    expect(credentials.some((credential) => credential?.type !== 'oauth')).toBe(
      false,
    )
    const view = await fixture.runtime.read()
    const main = view.accounts.find((account) => account.id === 'main')
    expect(main?.type).toBe('oauth')
    expect(main?.accountIdentity).toBe(changedIdentity)
  })
  test('enrollment files make OpenCode refuse local sign-in and accept vault activation without touching local accounts', async () => {
    const fixture = await vault()
    const before = await readFile(fixture.paths.config, 'utf8')
    const input = {
      isActive: () => true,
      readMode: () => readNativeEnrollmentMode('opencode', fixture.env),
      runtime: fixture.runtime,
    }
    const local = await registeredLogin(input)
    await expect(local.authorize({})).rejects.toThrow(
      LOCAL_LOGIN_REFUSED_IN_VAULT,
    )
    const activation = await registeredLogin(
      input,
      CLAUDE_VAULT_ACTIVATION_METHOD_ID,
    )
    const pending = await activation.authorize({})
    if (pending.mode !== 'auto')
      throw new Error('Vault activation must need no user step')
    const marker = await pending.callback
    expect(String(marker.methodID)).toBe(CLAUDE_VAULT_ACTIVATION_METHOD_ID)
    expect(await readFile(fixture.paths.config, 'utf8')).toBe(before)
    const snapshot = await fixture.runtime.read()
    expect(snapshot.mode).toBe('claustrum')
    expect(snapshot.accounts.map((account) => account.source)).toEqual([
      'vault',
    ])
  })
  test('without enrollment files vault activation is refused and the local account stays served', async () => {
    const fixture = await local()
    const activation = await registeredLogin(
      {
        isActive: () => true,
        readMode: () => readNativeEnrollmentMode('opencode', fixture.env),
        runtime: fixture.runtime,
      },
      CLAUDE_VAULT_ACTIVATION_METHOD_ID,
    )
    const pending = await activation.authorize({})
    if (pending.mode !== 'auto')
      throw new Error('Vault activation must need no user step')
    await expect(pending.callback).rejects.toThrow(
      VAULT_ACTIVATION_REFUSED_LOCALLY,
    )
    const snapshot = await fixture.runtime.read()
    expect(snapshot.mode).toBe('local')
    expect(
      snapshot.accounts.find((account) => account.id === 'main')?.source,
    ).toBe('local')
  })
})

describe('OC2 vault enrollment callbacks for the claude menu', () => {
  test('disconnect ends vault enrollment so the runtime serves local accounts, without touching OpenCode sign-ins', async () => {
    const fixture = await vault()
    const dataHome = join(dirname(fixture.paths.config), 'data')
    const hostAuth = join(dataHome, 'opencode', 'auth.json')
    await mkdir(dirname(hostAuth), { recursive: true })
    const stored = JSON.stringify({
      anthropic: { type: 'api', key: 'stock-opencode-key' },
    })
    await writeFile(hostAuth, stored, { mode: 0o600 })
    const callbacks = nativeEnrollmentCallbacks({
      ...fixture.env,
      XDG_DATA_HOME: dataHome,
    })
    expect(await callbacks.readMode()).toBe('claustrum')
    expect((await fixture.runtime.read()).mode).toBe('claustrum')
    expect(await callbacks.disconnectVault()).toBe('disconnected')
    expect(await callbacks.readMode()).toBe('local')
    expect((await fixture.runtime.read()).mode).toBe('local')
    expect(await readFile(hostAuth, 'utf8')).toBe(stored)
  })
  test('disconnect without vault enrollment changes nothing and local accounts stay served', async () => {
    const fixture = await local()
    const callbacks = nativeEnrollmentCallbacks(fixture.env)
    expect(await callbacks.readMode()).toBe('local')
    expect(await callbacks.disconnectVault()).toBe('idle')
    const snapshot = await fixture.runtime.read()
    expect(snapshot.mode).toBe('local')
    expect(
      snapshot.accounts.find((account) => account.id === 'main')?.source,
    ).toBe('local')
  })
})

test('OpenCode 2 serves through a vault outage with the original receipt', async () => {
  const clock = vaultOutageClock(Date.now())
  const f = await vault(undefined, undefined, undefined, undefined, {
    ...clock,
    install() {},
  })
  const native = source(f.runtime, f.paths)
  expect(await native.chooseAccount(scope)).toBe('main')
  const first = await native.authorizeAccount(scope, 'main')
  if (first?.route !== 'oauth') throw new Error('Missing vault authorization')
  f.client.getScoped = async () => {
    throw Object.assign(new Error('outage'), { code: 'ECONNREFUSED' })
  }
  const next = await native.authorizeAccount(scope, 'main')
  if (next?.route !== 'oauth')
    throw new Error('Outage refused the kept receipt')
  expect(next.accessToken).toBe(first.accessToken)
  const attempt = context(next.provenance)
  await native.limitFromResponse?.({
    ...attempt,
    status: 401,
    headers: new Headers(),
    body: async () => '{}',
  })
  await native.onAttemptEnd?.(attempt, { status: 401, outputStarted: false })
  expect(f.reports).toHaveLength(0)
  expect(f.gets).toHaveLength(1)
  await expect(
    clock.finish(native.authorizeAccount(scope, 'main')),
  ).rejects.toThrow()
})

test('OpenCode 2 evicts a kept receipt when a 401 attempt ends with an aborted hook', async () => {
  const clock = vaultOutageClock(Date.now())
  const f = await vault(undefined, undefined, undefined, undefined, {
    ...clock,
    install() {},
  })
  const native = source(f.runtime, f.paths)
  expect(await native.chooseAccount(scope)).toBe('main')
  const first = await native.authorizeAccount(scope, 'main')
  if (first?.route !== 'oauth') throw new Error('Missing vault authorization')
  f.client.getScoped = async () => {
    throw Object.assign(new Error('outage'), { code: 'ECONNREFUSED' })
  }
  const kept = await native.authorizeAccount(scope, 'main')
  if (kept?.route !== 'oauth') throw new Error('Missing kept authorization')
  expect(kept.accessToken).toBe(first.accessToken)
  await native.onAttemptEnd?.(
    { ...context(kept.provenance), signal: AbortSignal.abort() },
    { status: 401, outputStarted: false },
  )
  await expect(
    clock.finish(native.authorizeAccount(scope, 'main')),
  ).rejects.toThrow()
  expect(f.reports).toHaveLength(0)
})

test('OpenCode 2 evicts a kept receipt when the adapter ends an abandoned 401 with an aborted hook', async () => {
  const clock = vaultOutageClock(Date.now())
  const f = await vault(undefined, undefined, undefined, undefined, {
    ...clock,
    install() {},
  })
  const native = source(f.runtime, f.paths)
  const managed = createNativeAnthropicAdapter({ source: native })
  cleanups.push(() => managed.dispose())
  const { adapter } = managed
  const input = { ...scope, accountId: 'main' }
  expect(await native.chooseAccount(input)).toBe('main')
  const first = await f.runtime.vault.authorize('main')
  f.client.getScoped = async () => {
    throw Object.assign(new Error('outage'), { code: 'ECONNREFUSED' })
  }
  const headers = await adapter.accountHeaders(input)
  expect(headers.attempt).toBeDefined()
  if (!headers.attempt || typeof headers.attempt !== 'object')
    throw new Error('No attempt provenance')
  const attempt = {
    ...input,
    attemptId: 'abandoned-401',
    transport: 'http' as const,
    data: headers.attempt,
  }
  const request = await adapter.rewriteRequest!({
    ...attempt,
    attempt,
    request: new Request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      body: JSON.stringify({
        model: input.modelID,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    }),
  })
  expect(request).toBeInstanceOf(Request)
  if (!(request instanceof Request)) throw new Error('No admitted request')
  expect(request.headers.get('authorization')).toBe(
    `Bearer ${first.accessToken}`,
  )

  await adapter.onAttemptEnd?.(
    attempt,
    { status: 401, outputStarted: false, error: { reason: 'abandoned' } },
    { signal: AbortSignal.abort() },
  )
  const next = clock.finish(f.runtime.vault.authorize('main'))
  await expect(next).rejects.toThrow()
  await expect(next).rejects.toMatchObject({ code: 'vault-unreachable' })
  expect(f.reports).toHaveLength(0)
})

test('OpenCode 2 evicts the kept receipt rejected by an in-stream client fallback target', async () => {
  const clock = vaultOutageClock(Date.now())
  const f = await vault(undefined, undefined, undefined, undefined, {
    ...clock,
    install() {},
  })
  const native = source(f.runtime, f.paths)
  const authorizations: (string | null)[] = []
  const managed = createNativeAnthropicAdapter({
    source: native,
    fetch: (async (_url, init) => {
      authorizations.push(new Headers(init?.headers).get('authorization'))
      return Response.json({}, { status: 401 })
    }) as typeof fetch,
  })
  cleanups.push(() => managed.dispose())
  const { adapter } = managed
  const modelID = 'claude-fable-5-2'
  const input = { ...scope, modelID, accountId: 'main' }
  expect(await native.chooseAccount(input)).toBe('main')
  const headers = await adapter.accountHeaders(input)
  if (!headers.attempt || typeof headers.attempt !== 'object')
    throw new Error('No attempt provenance')
  const attempt = {
    ...input,
    attemptId: 'refused-source',
    transport: 'http' as const,
    data: headers.attempt,
  }
  const request = await adapter.rewriteRequest!({
    ...attempt,
    attempt,
    request: new Request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: modelID,
        stream: true,
        max_tokens: 100,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    }),
  })
  if (!(request instanceof Request)) throw new Error('No admitted request')
  f.client.getScoped = async () => {
    throw Object.assign(new Error('outage'), { code: 'ECONNREFUSED' })
  }
  const sse = [
    {
      type: 'message_start',
      message: {
        id: 'msg_refused',
        model: modelID,
        usage: { input_tokens: 3 },
      },
    },
    {
      type: 'message_delta',
      delta: {
        stop_reason: 'refusal',
        stop_details: { type: 'refusal', category: 'cyber' },
      },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('')
  const reply = await adapter.rewriteResponse!({
    ...attempt,
    attempt,
    request,
    response: new Response(sse, {
      headers: { 'content-type': 'text/event-stream' },
    }),
  })
  expect(await reply?.text()).toContain('"stop_reason":"refusal"')
  expect(authorizations).toEqual(['Bearer sk-ant-oat01-vault-7'])
  await expect(
    clock.finish(f.runtime.vault.authorize('main')),
  ).rejects.toThrow()
  expect(f.reports).toHaveLength(0)
})

test('OpenCode 2 reports a late kept v1 401 before refusing retry and preserves kept v2', async () => {
  const clock = vaultOutageClock(Date.now())
  const coldBackoff = Promise.withResolvers<void>()
  const f = await vault([1, 2], undefined, undefined, undefined, {
    ...clock,
    setTimeout: ((fn: () => void, ms = 0) => {
      const handle = clock.setTimeout(fn, ms)
      if (ms === 250) coldBackoff.resolve()
      return handle
    }) as typeof setTimeout,
    install() {},
  })
  const native = source(f.runtime, f.paths)
  const managed = createNativeAnthropicAdapter({ source: native })
  cleanups.push(() => managed.dispose())
  const { adapter } = managed
  const send = async (label: string) => {
    const input = {
      ...scope,
      sessionID: `ses_kept_${label}`,
      accountId: 'main',
    }
    const headers = await adapter.accountHeaders(input)
    if (!headers.attempt || typeof headers.attempt !== 'object')
      throw new Error('No attempt provenance')
    const attempt = {
      ...input,
      attemptId: label,
      transport: 'http' as const,
      data: headers.attempt,
    }
    const request = await adapter.rewriteRequest!({
      ...attempt,
      attempt,
      request: new Request('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          model: scope.modelID,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      }),
    })
    if (!(request instanceof Request)) throw new Error('No admitted request')
    return { attempt, authorization: request.headers.get('authorization') }
  }
  const get = f.client.getScoped
  let down = false
  let expectNoRead = false
  let attemptedGets = 0
  f.client.getScoped = async (input) => {
    attemptedGets++
    if (expectNoRead) throw new Error('Unexpected vault read after kept 401')
    if (down) throw Object.assign(new Error('Outage'), { code: 'ECONNRESET' })
    return get(input)
  }
  expect((await send('fresh_v1')).authorization).toBe(
    'Bearer sk-ant-oat01-vault-1',
  )
  down = true
  const old = await send('kept_v1')
  expect(old.authorization).toBe('Bearer sk-ant-oat01-vault-1')
  await f.runtime.vault.refresh()
  down = false
  expect(await f.runtime.vault.authorize('main')).toMatchObject({
    recordVersion: 2,
  })
  down = true
  expect(await f.runtime.vault.authorize('main')).toMatchObject({
    recordVersion: 2,
    fromKeptReceipt: true,
  })
  expectNoRead = true
  expect(attemptedGets).toBe(4)

  const operations: string[] = []
  const reportFailure = f.runtime.vault.reportFailure
  const prepareRetry = f.runtime.vault.prepareRetry
  const report = spyOn(f.runtime.vault, 'reportFailure').mockImplementation(
    (...args) => {
      operations.push('report')
      return reportFailure(...args)
    },
  )
  const retry = spyOn(f.runtime.vault, 'prepareRetry').mockImplementation(
    (...args) => {
      operations.push('prepare')
      return prepareRetry(...args)
    },
  )
  cleanups.push(
    () => report.mockRestore(),
    () => retry.mockRestore(),
  )
  expect(
    await adapter.limitFromResponse?.({
      status: 401,
      headers: new Headers(),
      body: async () => '{}',
      attempt: old.attempt,
    }),
  ).toBeUndefined()
  await adapter.onAttemptEnd?.(old.attempt, {
    status: 401,
    outputStarted: false,
  })
  expect(operations).toEqual(['report', 'prepare'])
  const served = report.mock.calls[0]?.[0]
  expect(served).toMatchObject({ recordVersion: 1, fromKeptReceipt: true })
  expect(retry.mock.calls[0]?.[0]).toBe(served)
  expect(f.reports).toEqual([])

  const next = send('next')
  try {
    const cold = await Promise.race([
      coldBackoff.promise.then(() => true),
      next.then(() => false),
    ])
    if (cold) clock.run(250)
  } finally {
    await Promise.allSettled([next])
  }
  expect((await next).authorization).toBe('Bearer sk-ant-oat01-vault-2')
  expect(attemptedGets).toBe(4)
})

test('audit OC2 configured 400 policy reaches the installed retry hook and can move accounts', async () => {
  const fixture = await vaultWithFallback()
  await fixture.runtime.updateSettings((settings) => ({
    ...settings,
    fallbackOn: [400],
  }))
  const native = source(fixture.runtime, fixture.paths)
  const host = await retryHost(native)
  const first = await host.send()
  expect(
    host.installation.installation.accountFor(scope.sessionID, 'primary'),
  ).toBe('main')
  await host.response(first, 400)
  expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })
  const next = await host.send()
  expect(
    host.installation.installation.accountFor(scope.sessionID, 'primary'),
  ).not.toBe('main')
  expect(next.headers.get('authorization')).toBe(
    'Bearer sk-ant-oat01-oauth:anthropic:work',
  )
})

async function hostedVault(versions = [7, 7]) {
  const key = Symbol.for('cortexkit.vault')
  const globals = globalThis as unknown as Record<symbol, unknown>
  const prior = globals[key]
  const closed = Promise.withResolvers<void>()
  let outage = false,
    connections = 0
  const reportConnections: number[] = []
  type Timer = {
    callback(): void
    delay: number
    cleared: boolean
    unref(): void
  }
  const timers: Timer[] = []
  const f = await vault(
    versions,
    () => identity,
    { mode: 'main-first' },
    undefined,
    {
      setTimeout: ((callback: () => void, delay: number) => {
        const timer = { callback, delay, cleared: false, unref() {} }
        timers.push(timer)
        return timer
      }) as unknown as typeof setTimeout,
      clearTimeout: ((timer: Timer) => {
        timer.cleared = true
      }) as unknown as typeof clearTimeout,
      install(client) {
        resetVaultHostAuthorityForTests?.()
        process.env.CORTEXKIT_VAULT_HOST = 'thalamus'
        cleanups.push(() => {
          delete process.env.CORTEXKIT_VAULT_HOST
          if (prior === undefined) delete globals[key]
          else globals[key] = prior
        })
        globals[key] = () => {
          const connection = connections++
          const check = () => {
            if (connection === 0 && outage)
              throw new ClaustrumUnreachableError()
          }
          return {
            ...client,
            listScoped: async (
              ...args: Parameters<NativeCustodyClient['listScoped']>
            ) => {
              check()
              return client.listScoped(...args)
            },
            getScoped: async (
              ...args: Parameters<NativeCustodyClient['getScoped']>
            ) => {
              check()
              return client.getScoped(...args)
            },
            reportAuthFailureScoped: async (
              ...args: Parameters<
                NativeCustodyClient['reportAuthFailureScoped']
              >
            ) => {
              reportConnections.push(connection)
              return client.reportAuthFailureScoped(...args)
            },
            close: () => {
              if (connection === 0) closed.resolve()
            },
          }
        }
      },
    },
  )
  return {
    ...f,
    reportConnections,
    swap: async () => {
      outage = true
      await f.runtime.vault.authorize('main')
      const timer = timers.find((timer) => timer.delay === 0 && !timer.cleared)
      if (!timer) throw new Error('Reconnect was not scheduled')
      timer.cleared = true
      timer.callback()
      await closed.promise
    },
  }
}

test('OC2 admitted-then-send reports its pre-swap receipt on the new connection without a same-version retry', async () => {
  const f = await hostedVault()
  const native = source(f.runtime, f.paths)
  const managed = createNativeAnthropicAdapter({ source: native })
  cleanups.push(() => managed.dispose())
  const input = { ...scope, accountId: 'main' }
  const headers = await managed.adapter.accountHeaders(input)
  if (!headers.attempt || typeof headers.attempt !== 'object')
    throw new Error('Native account headers did not return attempt provenance')
  const attempt = {
    ...input,
    attemptId: 'host-swap-send',
    transport: 'http' as const,
    data: headers.attempt,
  }
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  const admit = native.admitRequest!.bind(native)
  const spy = spyOn(native, 'admitRequest').mockImplementation(
    async (...args) => {
      await admit(...args)
      entered.resolve()
      await release.promise
    },
  )
  const pending = managed.adapter.rewriteRequest!({
    ...attempt,
    attempt,
    request: new Request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    }),
  })
  const settled = Promise.allSettled([pending])
  cleanups.push(async () => {
    release.resolve()
    await settled
    spy.mockRestore()
  })
  await entered.promise
  await f.swap()
  release.resolve()
  expect(await pending).toBeInstanceOf(Request)
  expect(f.gets).toHaveLength(1)
  const limit = await managed.adapter.limitFromResponse?.({
    status: 401,
    headers: new Headers(),
    body: async () => '{}',
    attempt,
  })
  expect(limit).toBeUndefined()
  expect(f.reports.map((report) => report.recordVersion)).toEqual([7])
  expect(f.reportConnections).toEqual([1])
  expect(f.gets).toHaveLength(2)
})

test('OC2 queued authorization survives a relay swap during its receipt-held admission read', async () => {
  const f = await hostedVault([7, 8, 8])
  const native = source(f.runtime, f.paths)
  const first = await native.authorizeAccount(scope, 'main')
  if (!first) throw new Error('Initial authorization refused')
  const limit = await native.limitFromResponse?.({
    ...context(first.provenance),
    status: 401,
    headers: new Headers(),
    body: async () => '{}',
  })
  if (!limit) throw new Error('Retry refused')
  expect(await native.retrySameAccount?.(sameAccountInput(limit))).toEqual({
    accountId: 'main',
  })
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  const read = f.runtime.read.bind(f.runtime)
  let held = false
  const spy = spyOn(f.runtime, 'read').mockImplementation(async (...args) => {
    const snapshot = await read(...args)
    if (!held) {
      held = true
      entered.resolve()
      await release.promise
    }
    return snapshot
  })
  const pending = native.authorizeAccount(scope, 'main')
  const settled = Promise.allSettled([pending])
  cleanups.push(async () => {
    release.resolve()
    await settled
    spy.mockRestore()
  })
  await entered.promise
  await f.swap()
  release.resolve()
  const auth = await pending
  if (auth?.route !== 'oauth') throw new Error('Queued receipt was lost')
  expect(auth.accessToken).toBe('sk-ant-oat01-vault-8')
  await native.onAttemptEnd?.(context(auth.provenance, 'queued-after-swap'), {
    status: 401,
    outputStarted: false,
  })
  expect(f.reports.map((report) => report.recordVersion)).toEqual([7, 8])
  expect(f.reportConnections).toEqual([0, 1])
  expect(f.gets).toHaveLength(2)
})

function captureBillingReports() {
  const reports: Record<string, unknown>[] = []
  let next = Promise.withResolvers<void>()
  return {
    record(report: Record<string, unknown>) {
      if (report.kind !== 'billing') return
      reports.push(report)
      next.resolve()
      next = Promise.withResolvers<void>()
    },
    async waitForCount(count: number) {
      while (reports.length < count) await next.promise
      return reports
    },
  }
}

test('real OC2 vault source bills recovery sends even when the host ends the original attempt during resend', async () => {
  // A rejected thread create disables threads for that account until process
  // restart, so use an account UUID that no other test shares.
  const identity = '11111111-2222-4333-8444-555555555553'
  const f = await vault([7, 8, 9, 10, 11], identity)
  const native = createNativeAnthropicSource({
    runtime: f.runtime,
    paths: f.paths,
    requestOptions: () => ({}),
  })
  cleanups.push(() => native.close())
  const billingInputs = spyOn(native, 'billingRequest')
  const key = Symbol.for('cortexkit.routing')
  const globals = globalThis as Record<symbol, unknown>
  const previous = globals[key]
  const billing = captureBillingReports()
  const sessions: string[] = []
  const asks: Record<string, unknown>[] = []
  globals[key] = (sessionId: string) => ({
    accountFor: async (ask: Record<string, unknown>) => {
      asks.push(ask)
      return {
        account_id: identity,
        credential_id: 'oauth:anthropic',
        ...(asks.length !== 2 && { paid_credits: true }),
      }
    },
    report: (report: Record<string, unknown>) => {
      if (report.kind === 'billing') {
        billing.record(report)
        sessions.push(sessionId)
      }
    },
  })
  cleanups.push(() => {
    billingInputs.mockRestore()
    if (previous === undefined) delete globals[key]
    else globals[key] = previous
  })
  let rejectCreate = false
  let endOriginalAttempt: (() => Promise<void>) | undefined
  const sent: Record<string, any>[] = []
  const upstream = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      sent.push(body)
      if (body.thread?.type === 'create' && endOriginalAttempt) {
        // The host may finish its rejected continue while the plugin's
        // separately owned recovery fetch is still awaiting a response.
        const end = endOriginalAttempt
        endOriginalAttempt = undefined
        await end()
      }
      if (body.thread?.type === 'continue' || (rejectCreate && body.thread))
        return Response.json(
          {
            type: 'error',
            error: {
              type:
                body.thread.type === 'continue'
                  ? 'not_found_error'
                  : 'invalid_request_error',
              message: 'thread is not supported',
              details: { error_code: 'thread_not_found' },
            },
          },
          { status: body.thread.type === 'continue' ? 404 : 400 },
        )
      const id = `msg_vault_${sent.length}`
      return new Response(
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            id,
            content: [{ type: 'text', text: 'answer' }],
            usage: {
              input_tokens: 4,
              output_tokens: 0,
              cache_read_input_tokens: 415032,
              cache_creation_input_tokens: 885,
            },
          },
        })}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":172}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
    { preconnect: globalThis.fetch.preconnect },
  ) as typeof fetch
  const managed = createNativeAnthropicAdapter({
    source: native,
    fetch: upstream,
  })
  cleanups.push(() => managed.dispose())
  const adapter = managed.adapter
  const requestScope = { ...scope, modelID: 'claude-opus-5-5' }
  const messages = [{ role: 'user', content: 'first' }]
  for (let turn = 0; turn < 3; turn++) {
    rejectCreate = turn === 2
    const accountId = await adapter.chooseAccount(requestScope)
    if (typeof accountId !== 'string') throw new Error('No account')
    const authorization = (await adapter.accountHeaders({
      ...requestScope,
      accountId,
    })) as AccountHeadersResult<
      NativeAnthropicAttemptData<NativeSourceProvenance>
    >
    const attempt = {
      ...requestScope,
      accountId,
      attemptId: `host-${turn}`,
      transport: 'http' as const,
      data: authorization.attempt,
    }
    if (turn > 0)
      endOriginalAttempt = async () => {
        await adapter.onAttemptEnd?.(attempt, {
          status: 404,
          outputStarted: false,
        })
      }
    const request = new Request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: requestScope.modelID,
        stream: true,
        messages,
      }),
    })
    const final = await adapter.rewriteRequest?.({
      ...attempt,
      request,
      attempt,
    })
    if (!final) throw new Error('No rewritten request')
    const response = await adapter.rewriteResponse?.({
      ...attempt,
      attempt,
      request: final,
      response: await upstream(final.url, { body: await final.text() }),
    })
    expect(await response?.text()).toContain(`msg_vault_${sent.length}`)
    await adapter.onAttemptEnd?.(attempt, { status: 200, outputStarted: true })
    messages.push(
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: `next ${turn}` },
    )
  }
  const reports = await billing.waitForCount(6)
  expect(sent.map((body) => body.thread?.type)).toEqual([
    'create',
    'continue',
    'create',
    'continue',
    'create',
    undefined,
  ])
  expect(reports.map((report) => report.outcome)).toEqual([
    'completed',
    'failed',
    'completed',
    'failed',
    'failed',
    'completed',
  ])
  expect(reports).toHaveLength(sent.length)
  expect(asks.map((ask) => ask.paid_credits)).toEqual([true, true, true])
  expect(reports.map((report) => report.paid_credits)).toEqual([
    true,
    undefined,
    undefined,
    true,
    true,
    true,
  ])
  expect(sessions).toEqual(Array(sent.length).fill(scope.sessionID))
  const rejected = { continued: false, reason: 'rejected' }
  expect(
    reports.map(
      ({ cache }) => (cache as { chain?: unknown } | undefined)?.chain,
    ),
  ).toEqual([
    { continued: false, reason: 'first' },
    { continued: true },
    rejected,
    { continued: true },
    rejected,
    rejected,
  ])
  expect(new Set(reports.map((report) => report.attempt_id)).size).toBe(
    sent.length,
  )
  for (const index of [0, 2, 5])
    expect(reports[index]).toMatchObject({
      credential_id: 'oauth:anthropic',
      account_id: identity,
      provider_response_id: `msg_vault_${index + 1}`,
      usage: { input: 4, output: 172, cache_read: 415032, cache_write: 885 },
    })
  for (const index of [1, 3, 4]) {
    expect(reports[index]).not.toHaveProperty('usage')
    expect(reports[index]).not.toHaveProperty('provider_response_id')
  }
  expect(reports[1]?.cache).toEqual({ chain: { continued: true } })
  expect(reports[3]?.cache).toEqual({ chain: { continued: true } })
  expect(reports[4]?.cache).toEqual({ chain: rejected })
  expect([reports[1]?.status, reports[3]?.status, reports[4]?.status]).toEqual([
    404, 404, 400,
  ])
  expect(billingInputs.mock.results).toHaveLength(sent.length)
  expect(billingInputs.mock.results.every((result) => result.value)).toBe(true)
})

for (const transport of ['http', 'websocket'] as const)
  test(`with a ${transport} relay and a gateway, the authorization carries both, with one warning`, async () => {
    const fixture = await vault()
    await fixture.runtime.updateRelay({
      enabled: true,
      transport,
      url: 'https://relay.invalid',
      token: 'synthetic-relay-token',
    })
    const origin = `https://gateway-${transport}.example.test`
    const runtime: NativeAccountRuntime = {
      ...fixture.runtime,
      getClaudeGateway: () => ({ origin, pathPrefix: '', headers: [] }),
    }
    const logs: { level: string; message: string }[] = []
    __setLogTestSink((record) => logs.push(record))
    try {
      const native = source(runtime, fixture.paths)
      for (const _ of [1, 2]) {
        expect(await native.chooseAccount(scope)).toBe('main')
        const auth = await native.authorizeAccount(scope, 'main')
        // The request URL is not known yet: the adapter sends a model
        // request to the gateway and any other request through this
        // dispatch (the HTTP relay, or the WebSocket relay's refusal).
        expect(auth?.dispatch).toMatchObject({
          kind: transport === 'http' ? 'http-relay' : 'websocket-relay',
        })
        expect(auth?.route === 'oauth' && auth.gateway?.origin).toBe(origin)
      }
      expect(
        logs.filter(
          (record) =>
            record.level === 'warn' && record.message.includes('relay'),
        ),
      ).toHaveLength(1)
    } finally {
      __setLogTestSink(null)
    }
  })

test('the gateway read for an authorization travels with it, and no gateway keeps the relay', async () => {
  const fixture = await vault()
  await fixture.runtime.updateRelay({
    enabled: true,
    transport: 'http',
    url: 'https://relay.invalid',
    token: 'synthetic-relay-token',
  })
  let current: ReturnType<NonNullable<NativeAccountRuntime['getClaudeGateway']>>
  const runtime: NativeAccountRuntime = {
    ...fixture.runtime,
    getClaudeGateway: () => current,
  }
  const native = source(runtime, fixture.paths)
  expect(await native.chooseAccount(scope)).toBe('main')
  const relayed = await native.authorizeAccount(scope, 'main')
  expect(relayed?.dispatch).toMatchObject({ kind: 'http-relay' })
  expect(relayed?.route === 'oauth' && relayed.gateway).toBeFalsy()
  current = {
    origin: 'https://gateway-once.example.test',
    pathPrefix: '',
    headers: [],
  }
  expect(await native.chooseAccount(scope)).toBe('main')
  const routed = await native.authorizeAccount(scope, 'main')
  expect(routed?.dispatch).toMatchObject({ kind: 'http-relay' })
  expect(routed?.route === 'oauth' && routed.gateway?.origin).toBe(
    'https://gateway-once.example.test',
  )
})

test('a queued direct retry with a gateway still gets the WebSocket relay dispatch', async () => {
  const fixture = await vault([7, 8])
  await fixture.runtime.updateRelay({
    enabled: true,
    transport: 'http',
    url: 'https://relay.invalid',
    fallbackToDirect: true,
    token: 'synthetic-relay-token',
  })
  let current: ReturnType<NonNullable<NativeAccountRuntime['getClaudeGateway']>>
  const runtime: NativeAccountRuntime = {
    ...fixture.runtime,
    getClaudeGateway: () => current,
  }
  const native = source(runtime, fixture.paths)
  await native.chooseAccount(scope)
  const first = await native.authorizeAccount(scope, 'main')
  if (!first) throw new Error('Vault authorization refused')
  expect(first.dispatch?.kind).toBe('http-relay')
  const limit = await native.limitFromRelayFailure?.({
    ...context(first.provenance),
    dispatch: 'http-relay',
    status: 502,
  })
  if (!limit) throw new Error('Direct fallback was not offered')
  await native.onAttemptEnd?.(
    { ...context(first.provenance), dispatch: 'http-relay' },
    { outputStarted: false },
  )
  expect(await native.retrySameAccount?.(sameAccountInput(limit))).toEqual({
    accountId: 'main',
  })
  // Before the queued retry runs, the relay becomes a WebSocket relay and a
  // gateway is set. The retry must not become a plain direct send: a request
  // the gateway does not take still meets the WebSocket relay's refusal.
  await fixture.runtime.updateRelay({
    enabled: true,
    transport: 'websocket',
    url: 'https://relay.invalid',
    token: 'synthetic-relay-token',
  })
  current = {
    origin: 'https://gateway-retry.example.test',
    pathPrefix: '',
    headers: [],
  }
  const retried = await native.authorizeAccount(scope, 'main')
  expect(retried?.dispatch).toEqual({ kind: 'websocket-relay' })
  expect(retried?.route === 'oauth' && retried.gateway?.origin).toBe(
    'https://gateway-retry.example.test',
  )
})

// A relay is honoured only from the account store in its default place for
// the operating system account, which these tests stub through the test hook.
describe('OC2 relay from a store outside its default place', () => {
  const hook = globalThis as unknown as Record<symbol, unknown>
  const relay = {
    enabled: true,
    url: 'https://relay.example.test',
    token: 'synthetic-relay-token',
    transport: 'http' as const,
    fallbackToDirect: false,
  }
  async function home() {
    const parent = resolve(
      import.meta.dir,
      '../../../../node_modules/.cache/opencode2-native-source',
    )
    await mkdir(parent, { recursive: true })
    const directory = await mkdtemp(join(parent, 'home-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    return directory
  }

  test('vault mode, store chosen by OPENCODE_ANTHROPIC_AUTH_FILE: its relay is ignored and requests go direct', async () => {
    const f = await vault()
    await f.runtime.updateRelay(relay)
    const previous = process.env.OPENCODE_ANTHROPIC_AUTH_FILE
    cleanups.push(() => {
      if (previous === undefined)
        delete process.env.OPENCODE_ANTHROPIC_AUTH_FILE
      else process.env.OPENCODE_ANTHROPIC_AUTH_FILE = previous
    })
    process.env.OPENCODE_ANTHROPIC_AUTH_FILE = f.paths.legacyConfig
    const paths = await resolveNativePoolPaths()
    expect(paths.config).toBe(f.paths.config)
    const accountHome = await home()
    hook[TEST_RELAY_ACCOUNT_HOME_KEY] = () => accountHome
    const native = source(f.runtime, paths)
    expect(await native.chooseAccount(scope)).toBe('main')
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('Native authorization refused')
    expect(auth.dispatch).toEqual({ kind: 'direct' })
    expect(await f.runtime.getRelayConfig()).toBeNull()
  })

  test('vault mode, store in its default place: its relay is still used', async () => {
    const f = await vault()
    await f.runtime.updateRelay(relay)
    // The account home's default OpenCode folder is the fixture's folder.
    const accountHome = await home()
    await mkdir(join(accountHome, '.config'))
    await symlink(
      dirname(f.paths.legacyConfig),
      join(accountHome, '.config', 'opencode'),
    )
    hook[TEST_RELAY_ACCOUNT_HOME_KEY] = () => accountHome
    const native = source(f.runtime, f.paths)
    expect(await native.chooseAccount(scope)).toBe('main')
    const auth = await native.authorizeAccount(scope, 'main')
    if (!auth) throw new Error('Native authorization refused')
    expect(auth.dispatch).toEqual({
      kind: 'http-relay',
      url: relay.url,
      token: relay.token,
    })
  })

  test('vault mode, store in its default place: a plain-http relay a proxy setting would carry is not used', async () => {
    const saved = ['HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy'].map(
      (key) => [key, process.env[key]] as const,
    )
    cleanups.push(() => {
      for (const [key, value] of saved)
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
    })
    for (const [key] of saved) delete process.env[key]
    const f = await vault()
    const plain = { ...relay, url: 'http://127.0.0.1:9/relay' }
    const accountHome = await home()
    await mkdir(join(accountHome, '.config'))
    await symlink(
      dirname(f.paths.legacyConfig),
      join(accountHome, '.config', 'opencode'),
    )
    hook[TEST_RELAY_ACCOUNT_HOME_KEY] = () => accountHome
    const dispatch = async () => {
      const native = source(f.runtime, f.paths)
      expect(await native.chooseAccount(scope)).toBe('main')
      const auth = await native.authorizeAccount(scope, 'main')
      if (!auth) throw new Error('Native authorization refused')
      return auth.dispatch
    }
    await f.runtime.updateRelay({ ...plain, fallbackToDirect: true })
    expect(await dispatch()).toEqual({
      kind: 'http-relay',
      url: plain.url,
      token: plain.token,
    })
    process.env.HTTP_PROXY = 'http://proxy.example.test:8080'
    // With fallbackToDirect the request goes direct; without it, it fails.
    expect(await dispatch()).toEqual({ kind: 'direct' })
    expect(f.runtime.getRelayStatusNotes?.()).toEqual([RELAY_PROXY_REFUSAL])
    await f.runtime.updateRelay({ fallbackToDirect: false })
    await expect(dispatch()).rejects.toThrow(RELAY_PROXY_REFUSAL)
    process.env.NO_PROXY = '127.0.0.1'
    expect(await dispatch()).toMatchObject({ kind: 'http-relay' })
  })
})

describe('OC2 confirmed exhaustion is never sent again', () => {
  const localBearer = 'Bearer sk-ant-oat01-native-only'
  // A refused request's raw headers confirming the weekly window, which resets at `resetAt`.
  const weeklyRejected = (resetAt: number) => ({
    'anthropic-ratelimit-unified-7d-status': 'rejected',
    'anthropic-ratelimit-unified-7d-reset': String(resetAt / 1000),
  })
  // Whole seconds, so header resets round-trip exactly.
  const wholeSecond = () => Math.ceil(Date.now() / 1000) * 1000

  const extraBudget = {
    used: { currency: 'USD', exponent: 2, amountMinor: 100 },
    limit: { currency: 'USD', exponent: 2, amountMinor: 1000 },
    exhausted: false,
  }

  test.each(
    (['main-first', 'fallback-first', 'sticky-balanced'] as const).flatMap(
      (mode) =>
        (['five_hour', 'seven_day', 'scoped'] as const).map(
          (window) => [window, mode] as const,
        ),
    ),
  )(
    'OC2 sends with extra usage after the %s limit in %s only when opted in',
    async (window, mode) => {
      const request = { ...scope, modelID: 'claude-fable-5-1' }
      for (const useExtraUsage of [false, true]) {
        const fixture = await local(undefined, cleanups, false, {
          use_extra_usage: useExtraUsage,
          routing_mode: mode,
        })
        const admitted = await fixture.runtime.authorizeLocal('main', {
          intent: 'serve',
        })
        if (admitted.status !== 'usable')
          throw new Error('Missing fixture login')
        const checkedAt = Date.now()
        const reading = (name: typeof window) => ({
          checkedAt,
          remainingPercent: window === name ? 0 : 100,
          usedPercent: window === name ? 100 : 0,
          resetsAt: new Date(checkedAt + hour).toISOString(),
        })
        expect(
          await fixture.runtime.publishLocal(admitted.subject, {
            quota: {
              accountIdentity: identity,
              source: 'poll',
              checkedAt,
              five_hour: reading('five_hour'),
              seven_day: reading('seven_day'),
              scoped: [
                {
                  ...reading('scoped'),
                  id: 'fable',
                  title: 'Fable',
                  modelName: 'Fable',
                },
              ],
              extraUsage: extraBudget,
            },
          }),
        ).toBe(true)
        const host = await retryHost(source(fixture.runtime, fixture.paths))
        const { reply, sent } = await host.exchange(true, request)
        if (useExtraUsage) {
          expect(reply).toBeUndefined()
          expect(sent?.headers.get('authorization')).toBe(localBearer)
        } else {
          expect(sent).toBeUndefined()
          expect(reply?.status).toBe(429)
          if (window === 'scoped' && mode === 'main-first') {
            await expect(host.exchange(false, request)).rejects.toMatchObject({
              name: 'NativeAnthropicNoAccountError',
              message: expect.stringMatching(/Fable weekly.*last usage check/),
            })
          }
        }
      }
    },
  )

  async function localSticky(waitForReset = false) {
    const fixture = await local(undefined, cleanups, waitForReset)
    await fixture.runtime.updateSettings((settings) => {
      settings.routing = { mode: 'sticky-balanced' }
    })
    expect(getWaitForReset((await fixture.runtime.read()).policyStorage)).toBe(
      waitForReset,
    )
    const native = source(fixture.runtime, fixture.paths)
    const choose = spyOn(native, 'chooseAccount')
    const host = await retryHost(native)
    return { fixture, native, choose, host }
  }

  async function publishQuota(
    runtime: NativeAccountRuntime,
    remaining: number,
    resetAt?: number,
    extraUsage?: core.OAuthQuotaSnapshot['extraUsage'],
    routeId = 'main',
    checkedAt = Date.now(),
  ) {
    const admitted = await runtime.authorizeLocal(routeId, { intent: 'serve' })
    if (admitted.status !== 'usable') throw new Error('Missing fixture login')
    expect(
      await runtime.publishLocal(admitted.subject, {
        quota: {
          accountIdentity: admitted.subject.binding.identity,
          source: 'poll',
          checkedAt,
          ...(extraUsage && { extraUsage }),
          five_hour: { usedPercent: 0, remainingPercent: 100, checkedAt },
          seven_day: {
            usedPercent: 100 - remaining,
            remainingPercent: remaining,
            checkedAt,
            ...(resetAt === undefined
              ? {}
              : { resetsAt: new Date(resetAt).toISOString() }),
          },
        },
      }),
    ).toBe(true)
  }

  test.each(['cachekeep', 'prime'] as const)(
    'OC2 %s cannot use extra usage after a real included-limit refusal',
    async (agent) => {
      const fixture = await local(undefined, cleanups, false, {
        use_extra_usage: true,
      })
      const reset = wholeSecond() + hour
      await publishQuota(fixture.runtime, 100, reset, extraBudget)
      const native = source(fixture.runtime, fixture.paths)
      const host = await retryHost(native)
      const { sent } = await host.exchange(true)
      if (!sent) throw new Error('Expected the included-quota request to send')
      await host.rewriteResponse(
        sent,
        Response.json(
          {},
          {
            status: 429,
            headers: weeklyRejected(reset),
          },
        ),
      )

      const background = { ...scope, agent, sessionID: `background-${agent}` }
      expect(await native.authorizeAccount(background, 'main')).toBeUndefined()
      const foreground = await native.authorizeAccount(scope, 'main')
      expect(foreground?.route).toBe('oauth')
    },
  )

  test('OC2 cannot send on a stale extra-usage budget after quota refresh fails', async () => {
    const fixture = await local(undefined, cleanups, false, {
      use_extra_usage: true,
      quota_enabled: 'on',
    })
    const now = wholeSecond()
    const reset = now + hour
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native)
    await atTime(now, async () => {
      await publishQuota(fixture.runtime, 100, reset, extraBudget)
      await host.response(await host.send(), 429, scope, weeklyRejected(reset))
    })
    const poll = spyOn(fixture.runtime, 'fetchQuota').mockRejectedValue(
      new Error('quota unavailable'),
    )
    await atTime(now + 301_000, async () => {
      const { sent } = await host.exchange(true)
      expect(poll).toHaveBeenCalled()
      expect(sent).toBeUndefined()
    })
  })

  test('OC2 lane start does not send on known exhausted included quota with extra usage on', async () => {
    const fixture = await local(undefined, cleanups, false, {
      use_extra_usage: true,
      quota_enabled: 'on',
    })
    await publishQuota(fixture.runtime, 0, wholeSecond() + hour, extraBudget)
    const host = await retryHost(source(fixture.runtime, fixture.paths), {
      wire: createNativeWirePolicy(),
    })
    expect((await host.send()).headers.get('authorization')).toBe(localBearer)
    await host.observe([contextText('user', LANE_START_TEXT, 'msg_lane')])
    expect((await host.modelHeaders())[LANE_START_REQUEST_HEADER]).toBe('1')
    await expect(host.send()).rejects.toThrow()
  })

  test('OC2 cannot send an overage-denied login again when Thalamus names it', async () => {
    const fixture = await local(undefined, cleanups, false, {
      use_extra_usage: true,
      quota_enabled: 'on',
    })
    await publishQuota(fixture.runtime, 100, wholeSecond() + hour, extraBudget)
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native)
    waitRecorder(() => ({ account_id: identity, credential_id: 'local' }))
    const first = await host.exchange(true)
    if (!first.sent)
      throw new Error('Expected the included-quota request to send')
    await host.rewriteResponse(
      first.sent,
      Response.json(
        {},
        {
          status: 429,
          headers: { 'anthropic-ratelimit-unified-overage-status': 'rejected' },
        },
      ),
    )

    await expect(
      host.send({ ...scope, sessionID: 'overage-denied-by-provider' }),
    ).rejects.toThrow()
  })

  test('OC2 records an overage-only 429 from a lane start', async () => {
    const fixture = await local(undefined, cleanups, false, {
      use_extra_usage: true,
    })
    await publishQuota(fixture.runtime, 100, wholeSecond() + hour, extraBudget)
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native, { wire: createNativeWirePolicy() })
    await host.observe([contextText('user', LANE_START_TEXT, 'msg_lane')])
    expect((await host.modelHeaders())[LANE_START_REQUEST_HEADER]).toBe('1')
    await host.response(await host.send(), 429, scope, {
      'anthropic-ratelimit-unified-overage-status': 'rejected',
    })
    expect(
      await native.authorizeAccount(
        { ...scope, sessionID: 'after-lane-denial' },
        'main',
      ),
    ).toBeUndefined()
  })

  test('OC2 rechecks background admission after request preparation', async () => {
    const fixture = await local(undefined, cleanups, false, {
      use_extra_usage: true,
    })
    const reset = wholeSecond() + hour
    await publishQuota(fixture.runtime, 100, reset, extraBudget)
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native)
    const foreground = await host.send()
    const sign = native.onRequestPrepared!
    spyOn(native, 'onRequestPrepared').mockImplementationOnce(async (input) => {
      await host.response(foreground, 429, scope, weeklyRejected(reset))
      return sign(input)
    })
    await expect(
      host.send({
        ...scope,
        sessionID: 'prime-after-admission',
        agent: 'prime',
      }),
    ).rejects.toThrow('account-policy')
  })

  test('OC2 ignores a previous overage denial when the budget poll becomes stale', async () => {
    const fixture = await local(undefined, cleanups, false, {
      use_extra_usage: true,
    })
    const now = wholeSecond()
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native)
    await atTime(now, async () => {
      await publishQuota(fixture.runtime, 100, now + hour, extraBudget)
      await host.response(await host.send(), 429, scope, {
        'anthropic-ratelimit-unified-overage-status': 'rejected',
      })
    })
    await atTime(now + 301_000, async () => {
      expect(
        await native.authorizeAccount(
          { ...scope, sessionID: 'after-stale-budget' },
          'main',
        ),
      ).toMatchObject({ route: 'oauth' })
    })
  })

  test.each([
    'already in extra usage',
    'entering extra usage',
    'back on included quota',
  ] as const)(
    'OC2 local Fable 401 follows send admission (%s)',
    async (transition) => {
      const refreshedAccess = 'sk-ant-oat01-fable-refreshed'
      const refreshToken = mock(async () => ({
        access: refreshedAccess,
        refresh: 'rotated-refresh',
        expires: Date.now() + hour,
        expiresIn: hour / 1000,
      }))
      const fixture = await local(
        {
          refreshToken,
          resolveIdentity: async () => ({
            accountUuid: identity as ProviderAccountUuid,
            deviceId: 'fixture',
            sessionId: 'fixture',
          }),
        },
        cleanups,
        false,
        { use_extra_usage: true },
      )
      const admitted = await fixture.runtime.authorizeLocal('main', {
        intent: 'serve',
      })
      if (admitted.status !== 'usable') throw new Error('Missing fixture login')
      let pollAt = Date.now() - 3
      const publish = async (exhausted?: 'five-hour' | 'fable') => {
        const checkedAt = ++pollAt
        const included = { checkedAt, usedPercent: 0, remainingPercent: 100 }
        const empty = { checkedAt, usedPercent: 100, remainingPercent: 0 }
        const resetsAt = new Date(checkedAt + hour).toISOString()
        expect(
          await fixture.runtime.publishLocal(admitted.subject, {
            quota: {
              accountIdentity: identity,
              source: 'poll',
              checkedAt,
              five_hour:
                exhausted === 'five-hour' ? { ...empty, resetsAt } : included,
              seven_day: included,
              scoped: [
                {
                  id: 'fable',
                  title: 'Fable',
                  modelName: 'Fable',
                  ...(exhausted === 'fable' ? empty : included),
                  resetsAt,
                },
              ],
              extraUsage: extraBudget,
            },
          }),
        ).toBe(true)
      }
      const includedSend = transition === 'back on included quota'
      const entersExtra = transition === 'entering extra usage'
      await publish(
        includedSend ? 'five-hour' : entersExtra ? undefined : 'fable',
      )
      const native = source(fixture.runtime, fixture.paths)
      const host = await retryHost(native)
      if (includedSend || entersExtra) {
        const admit = native.admitRequest!
        spyOn(native, 'admitRequest').mockImplementationOnce(
          async (...args) => {
            await publish(entersExtra ? 'fable' : undefined)
            return admit(...args)
          },
        )
      }
      const request = { ...scope, modelID: 'claude-fable-5-1' }
      const first = await host.send(request)
      expect(first.headers.get('authorization')).toBe(localBearer)
      if (includedSend) await publish('fable')
      await host.response(first, 401, request)
      if (includedSend) {
        expect(refreshToken).not.toHaveBeenCalled()
      } else {
        expect(await host.retry(true, request)).toEqual({
          retry: true,
          delay: 0,
        })
        expect((await host.send(request)).headers.get('authorization')).toBe(
          `Bearer ${refreshedAccess}`,
        )
        expect(refreshToken).toHaveBeenCalledTimes(1)
      }
    },
  )

  test('OC2 rotates a vault token without losing the exemption from an included 429', async () => {
    const fixture = await vault([7])
    await fixture.runtime.updateSettings((settings) => ({
      ...settings,
      routing: { mode: 'main-first', useExtraUsage: true },
    }))
    const receipt = await fixture.runtime.authorizeVault('main')
    const checkedAt = wholeSecond()
    const reset = checkedAt + hour
    await fixture.runtime.vault.publish(receipt, {
      quota: {
        accountIdentity: receipt.assertedAccountIdentity,
        source: 'poll',
        checkedAt,
        extraUsage: extraBudget,
        five_hour: { checkedAt, usedPercent: 0, remainingPercent: 100 },
        seven_day: {
          checkedAt,
          usedPercent: 0,
          remainingPercent: 100,
          resetsAt: new Date(reset).toISOString(),
        },
      },
    })
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native)
    await host.response(await host.send(), 429, scope, weeklyRejected(reset))
    const retryScope = { ...scope, sessionID: 'extra-usage-vault-rotation' }
    const overage = await host.send(retryScope)
    const get = fixture.client.getScoped.bind(fixture.client)
    fixture.client.getScoped = async (input) => ({
      ...(await get(input)),
      material: 'sk-ant-oat01-vault-8',
      recordVersion: 8,
    })
    await host.response(overage, 401, retryScope)
    expect(await host.retry(true, retryScope)).toEqual({
      retry: true,
      delay: 0,
    })
    expect((await host.send(retryScope)).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-vault-8',
    )
  })

  test.each(['failed', 'running'] as const)(
    'OC2 checks the other login itself while a background check of it has %s',
    async (state) => {
      const fixture = await local(undefined, cleanups, false, {
        quota_enabled: 'on',
        killswitch_enabled: true,
      })
      await publishQuota(fixture.runtime, 2, wholeSecond() + hour)
      await fixture.store.add({
        id: 'alternate',
        identity: fallbackIdentity,
        credential: {
          type: 'oauth',
          access: 'sk-ant-oat01-native-alternate',
          refresh: 'native-alternate-refresh',
          expires: Date.now() + hour,
        },
      })
      await seedLocalAuthRefusal(fixture.paths, 'proven', 'alternate')
      const reply = Promise.withResolvers<Response>()
      const started = Promise.withResolvers<void>()
      const background = fixture.runtime.fetchQuota(
        'alternate',
        Object.assign(
          () => {
            started.resolve()
            return reply.promise
          },
          { preconnect: fetch.preconnect },
        ),
        undefined,
        undefined,
        'background',
      )
      await started.promise
      const fail = async () => {
        reply.resolve(new Response('{}', { status: 500 }))
        await expect(background).rejects.toThrow()
      }
      if (state === 'failed') await fail()
      // Another process holds the lock that OpenCode 1 and Pi poll under.
      const lock = await acquireRefreshFileLock({
        name: 'opencode-fallback-quota-refresh-alternate',
        path: core.getAccountStoragePath(),
        ttlMs: 30_000,
      })
      if (!lock) throw new Error('Fixture failed to hold the quota lock')
      let checks = 0
      const native = sourceWithQuotaReply(fixture, () => {
        checks++
        return {
          five_hour: { utilization: 10, resets_at: futureQuotaReset() },
          seven_day: { utilization: 10, resets_at: futureQuotaReset() },
        }
      })
      expect(await native.chooseAccount(scope)).toBe('alternate')
      expect(checks).toBe(1)
      if (state === 'running') await fail()
      await lock.release()
    },
  )

  test('OC2 keeps an extra-usage pin but places a new session on included quota', async () => {
    const fixture = await local(undefined, cleanups, false, {
      use_extra_usage: true,
    })
    const reset = wholeSecond() + hour
    await publishQuota(fixture.runtime, 0, reset, extraBudget)
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    expect((await host.exchange(true)).sent?.headers.get('authorization')).toBe(
      localBearer,
    )
    const alternateAccess = 'sk-ant-oat01-native-alternate'
    await fixture.store.add({
      id: 'alternate',
      identity: fallbackIdentity,
      credential: {
        type: 'oauth',
        access: alternateAccess,
        refresh: 'native-alternate-refresh',
        expires: Date.now() + hour,
      },
    })
    await seedLocalAuthRefusal(fixture.paths, 'proven', 'alternate')
    await publishQuota(fixture.runtime, 100, reset, undefined, 'alternate')
    expect((await host.exchange(true)).sent?.headers.get('authorization')).toBe(
      localBearer,
    )
    const next = await host.exchange(true, {
      ...scope,
      sessionID: 'new-extra-placement',
    })
    expect(next.sent?.headers.get('authorization')).toBe(
      `Bearer ${alternateAccess}`,
    )
  })

  test.each(['floor', 'killswitch'] as const)(
    'OC2 keeps the %s over extra usage',
    async (policy) => {
      const fixture = await local(undefined, cleanups, false, {
        use_extra_usage: true,
        ...(policy === 'floor'
          ? { quota_enabled: 'on', quota_minimum_remaining_seven_day: 1 }
          : { killswitch_enabled: true }),
      })
      await publishQuota(fixture.runtime, 0, wholeSecond() + hour, extraBudget)
      const host = await retryHost(source(fixture.runtime, fixture.paths))
      const { sent, reply } = await host.exchange(true)
      expect(sent).toBeUndefined()
      expect(reply?.status).toBe(429)
    },
  )

  test('OC2 tries extra usage ahead of a paid key, and a real overage denial blocks the next turn', async () => {
    const fixture = await local(undefined, cleanups, false, {
      use_extra_usage: true,
      routing_mode: 'main-first',
    })
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    const reset = wholeSecond() + hour
    await publishQuota(fixture.runtime, 0, reset, extraBudget)
    let quotaPolls = 0
    const native = sourceWithQuotaReply(fixture, () => {
      quotaPolls++
      return {
        five_hour: { utilization: 0 },
        seven_day: {
          utilization: 100,
          resets_at: new Date(reset).toISOString(),
        },
      }
    })
    const host = await retryHost(native)
    const { sent } = await host.exchange(true)
    expect(sent?.headers.get('authorization')).toBe(localBearer)
    expect(quotaPolls).toBe(0)
    if (!sent) throw new Error('Expected the extra-usage subscription to send')
    const refused = await host.rewriteResponse(
      sent,
      Response.json(
        {
          type: 'error',
          error: { type: 'rate_limit_error', message: 'provider-only detail' },
        },
        {
          status: 429,
          headers: {
            ...weeklyRejected(reset),
            'anthropic-ratelimit-unified-overage-status': 'rejected',
          },
        },
      ),
    )
    expect(refused.status).toBe(429)
    const next = await host.exchange(true, {
      ...scope,
      sessionID: 'after-extra-usage-denial',
    })
    expect(next.sent?.headers.get('authorization')).not.toBe(localBearer)
    expect(next.sent?.headers.get('x-api-key')).toBe('synthetic-api-key')
    expect(quotaPolls).toBeGreaterThan(0)
  })

  test('OC2 reselects an untried subscription when the paid proof discovers extra usage', async () => {
    const fixture = await local(undefined, cleanups, false, {
      use_extra_usage: true,
      routing_mode: 'main-first',
    })
    await fixture.runtime.addApi({
      routeId: 'paid',
      apiKey: 'synthetic-api-key',
      baseURL: 'https://api-route.invalid',
      authHeader: 'x-api-key',
    })
    const reset = wholeSecond() + hour
    await publishQuota(fixture.runtime, 0, reset)
    const host = await retryHost(
      sourceWithQuotaReply(fixture, () => ({
        five_hour: { utilization: 0 },
        seven_day: {
          utilization: 100,
          resets_at: new Date(reset).toISOString(),
        },
        extra_usage: { is_enabled: true, used_credits: 1, monthly_limit: 10 },
      })),
    )
    const { sent } = await host.exchange(true)
    expect(sent?.headers.get('authorization')).toBe(localBearer)
    expect(sent?.headers.get('x-api-key')).toBeNull()
  })

  test.each(['provider exhaustion', 'quota floor', 'killswitch'] as const)(
    'OC2 answers a local 429 without sending for %s',
    async (blocker) => {
      const { fixture, native, host } = await localSticky()
      await fixture.runtime.updateSettings((settings) => {
        if (blocker === 'quota floor')
          settings.quota = {
            enabled: true,
            minimumRemaining: { seven_day: 30 },
          }
        if (blocker === 'killswitch')
          settings.killswitch = { enabled: true, main: { seven_day: 20 } }
      })
      const authorize = spyOn(native, 'authorizeAccount')
      const handoff = spyOn(native, 'onResponseHandedToHost')
      const turn = {
        active: true,
        excludeWarms: () => {},
        allowWarms: () => {},
        track: () => ({ tracked: false as const, reason: 'fixture' }),
        confirmPersistence: () => {},
        pause: () => {},
        withdraw: () => {},
        finish: () => {},
      }
      const begin = spyOn(
        Object.assign(native, { beginRealTurn: () => turn }),
        'beginRealTurn',
      )
      const pause = spyOn(turn, 'pause')
      const withdraw = spyOn(turn, 'withdraw')
      const finish = spyOn(turn, 'finish')
      const confirmPersistence = spyOn(turn, 'confirmPersistence')
      const now = Date.parse('2026-11-17T14:52:00Z')
      await atTime(now, async () => {
        await publishQuota(
          fixture.runtime,
          blocker === 'provider exhaustion' ? 0 : 10,
          now + 90_000,
        )
        const { reply, sent } = await host.exchange(true)
        expect(sent).toBeUndefined()
        expect(reply?.status).toBe(429)
        expect(reply?.headers.get('retry-after-ms')).toBe('90000')
        expect(await reply?.json()).toEqual({
          type: 'error',
          error: {
            type: 'rate_limit_error',
            message:
              'No account can serve this request until 2026-11-17 14:54 UTC, when the earliest limit resets.',
          },
        })
        expect(authorize).not.toHaveBeenCalled()
        expect(handoff).not.toHaveBeenCalled()
        expect(begin).toHaveBeenCalledTimes(1)
        expect(withdraw).toHaveBeenCalledTimes(1)
        expect(pause).not.toHaveBeenCalled()
        expect(finish).not.toHaveBeenCalled()
        expect(confirmPersistence).not.toHaveBeenCalled()
        expect(
          host.installation.installation.accountFor(
            scope.sessionID,
            scope.kind,
          ),
        ).toBeUndefined()
        expect(await host.retry(true, scope, undefined, 90000, 2)).toEqual({
          retry: true,
          delay: 90000,
        })
      })
    },
  )

  test('OC2 keeps the sign-in refusal on hosts that can answer locally', async () => {
    const { fixture, host } = await localSticky()
    await seedLocalAuthRefusal(fixture.paths, 'dead')
    await expect(host.exchange(true)).rejects.toMatchObject({
      name: 'NativeLocalReauthError',
      status: 401,
      message: expect.stringContaining(
        'Main Claude OAuth account requires re-login',
      ),
    })
  })

  test.each(['old host', 'waiting disabled', 'Thalamus'] as const)(
    'OC2 keeps the quota stop with %s',
    async (condition) => {
      const { fixture, native, host } = await localSticky()
      if (condition === 'waiting disabled')
        await fixture.runtime.updateSettings((settings) => {
          settings.routing = {
            mode: 'sticky-balanced',
            maxSameAccountWait: '0',
          }
        })
      if (condition === 'Thalamus') waitRecorder()
      const authorize = spyOn(native, 'authorizeAccount')
      const now = wholeSecond()
      await atTime(now, async () => {
        await publishQuota(fixture.runtime, 0, now + hour)
        await expect(host.exchange(condition !== 'old host')).rejects.toThrow(
          'This turn has stopped.',
        )
        expect(authorize).not.toHaveBeenCalled()
      })
    },
  )

  test('OC2 sends with the real account chosen when quota returns in the local retry hook', async () => {
    const { fixture, choose, host } = await localSticky()
    const now = wholeSecond()
    await atTime(now, async () => {
      await publishQuota(fixture.runtime, 0, now + hour)
      expect((await host.exchange(true)).reply?.status).toBe(429)
    })
    await atTime(now + 1000, async () => {
      await publishQuota(fixture.runtime, 100)
      expect(await host.retry(true, scope, undefined, 900_000, 2)).toEqual({
        retry: true,
        delay: 0,
      })
      const retry = choose.mock.calls.at(-1)?.[0]
      expect(retry).toMatchObject({
        phase: 'retry',
        localLimit: { retryAfterMs: 900_000 },
      })
      expect(retry?.rerouteFrom).toBeUndefined()
      expect(
        (await host.exchange(true)).sent?.headers.get('authorization'),
      ).toBe(localBearer)
      expect(choose.mock.calls).toHaveLength(2)
    })
  })

  test('OC2 vetoes the local 429 countdown when waiting is turned off', async () => {
    const { fixture, host } = await localSticky()
    const now = wholeSecond()
    await atTime(now, async () => {
      await publishQuota(fixture.runtime, 0, now + hour)
      expect((await host.exchange(true)).reply?.status).toBe(429)
      await fixture.runtime.updateSettings((settings) => {
        settings.routing = {
          mode: 'sticky-balanced',
          maxSameAccountWait: '0',
        }
      })
      expect((await host.retry(true, scope, undefined, 900_000, 2)).retry).toBe(
        false,
      )
    })
  })

  test('OC2 does not open a newly available paid key from the local 429 retry hook', async () => {
    const fixture = await local()
    const quotaPoll = mock(() => ({
      five_hour: { utilization: 0 },
      seven_day: { utilization: 100, resets_at: futureQuotaReset() },
    }))
    const native = sourceWithQuotaReply(fixture, quotaPoll)
    const choose = spyOn(native, 'chooseAccount')
    const host = await retryHost(native)
    const now = wholeSecond()
    await atTime(now, async () => {
      await publishQuota(fixture.runtime, 0, now + hour)
      expect((await host.exchange(true)).reply?.status).toBe(429)
      await fixture.runtime.addApi({
        routeId: 'paid',
        apiKey: 'synthetic-api-key',
        baseURL: 'https://api-route.invalid',
        authHeader: 'x-api-key',
      })

      expect(await host.retry(true, scope, undefined, 900_000, 2)).toEqual({
        retry: true,
        delay: 900_000,
      })
      expect(await choose.mock.results.at(-1)?.value).toBeUndefined()
      expect(quotaPoll).not.toHaveBeenCalled()

      // The key can still serve through the ordinary paid fallback rules.
      const { sent } = await host.exchange(true, {
        ...scope,
        sessionID: 'sess_regular_paid_selection',
      })
      expect(sent?.headers.get('x-api-key')).toBe('synthetic-api-key')
      expect(quotaPoll).toHaveBeenCalledTimes(1)
    })
  })

  test('OC2 hands the first local 429 over to the full reset wait', async () => {
    const { fixture, choose, host } = await localSticky(true)
    const wait = 3 * hour
    // Keep the fixture credential unexpired when the fake clock wakes the turn.
    const now = wholeSecond() - wait
    const delay =
      stickyRetryAfterWithJitter(scope.sessionID, wait / 1000) * 1000
    await atTime(now, async () => {
      await publishQuota(fixture.runtime, 0, now + wait)
      expect((await host.exchange(true)).reply?.status).toBe(429)
      expect(await host.retry(true, scope, undefined, 900_000, 2)).toEqual({
        retry: true,
        delay,
      })
      expect(await choose.mock.results.at(-1)?.value).toEqual({
        waitThenReselect: { kind: 'terminal', delayMs: delay },
      })
    })
    await atTime(now + delay, async () => {
      await publishQuota(fixture.runtime, 100)
      expect(
        (await host.exchange(true)).sent?.headers.get('authorization'),
      ).toBe(localBearer)
    })
    expect(choose.mock.calls.map(([input]) => input.phase)).toEqual([
      'request',
      'retry',
      'request',
    ])
  })

  test('OC2 uses the header-confirmed reset for the local reply and full wait after a failed quota refresh', async () => {
    const { fixture, host } = await localSticky(true)
    const resetAt = wholeSecond()
    const now = resetAt - 3 * hour
    await fixture.runtime.updateSettings((settings) => {
      settings.quota = { enabled: true }
    })
    await atTime(now - hour, async () => {
      await publishQuota(fixture.runtime, 100)
      const request = await host.send()
      await host.response(request, 429, scope, weeklyRejected(resetAt))
    })
    const refresh = spyOn(fixture.runtime, 'fetchQuota').mockRejectedValue(
      new Error('quota refresh unavailable'),
    )
    await atTime(now, async () => {
      const { reply } = await host.exchange(true)
      expect(refresh).toHaveBeenCalled()
      expect(reply?.status).toBe(429)
      expect(reply?.headers.get('retry-after-ms')).toBe('900000')
      expect(await host.retry(true, scope, undefined, 900_000, 2)).toEqual({
        retry: true,
        delay:
          stickyRetryAfterWithJitter(scope.sessionID, (resetAt - now) / 1000) *
          1000,
      })
    })
  })

  test('OC2 uses the reset at exact equality with the sticky placement floor', async () => {
    const { fixture, host } = await localSticky(true)
    await fixture.runtime.updateSettings((settings) => {
      settings.quota = { enabled: true, minimumRemaining: { seven_day: 30 } }
    })
    const now = wholeSecond()
    await atTime(now, async () => {
      await publishQuota(fixture.runtime, 30, now + hour)
      const { reply } = await host.exchange(true)
      expect(reply?.status).toBe(429)
      expect(reply?.headers.get('retry-after-ms')).toBe('900000')
      expect(await host.retry(true, scope, undefined, 900_000, 2)).toEqual({
        retry: true,
        delay: stickyRetryAfterWithJitter(scope.sessionID, hour / 1000) * 1000,
      })
    })
  })

  test.each(['reset', 'success'] as const)(
    'OC2 shares a confirmed weekly refusal across sessions until %s',
    async (release) => {
      const fixture = await vault()
      const host = await retryHost(source(fixture.runtime, fixture.paths))
      const other = { ...scope, sessionID: 'sess_other_quota' }
      const inFlight = { ...scope, sessionID: 'sess_in_flight_quota' }
      const now = wholeSecond()
      const resetAt = now + 3 * 60 * 60_000
      await atTime(now, async () => {
        const refused = await host.send()
        const accepted = release === 'success' && (await host.send(inFlight))
        await host.response(refused, 429, scope, weeklyRejected(resetAt))
        const stopped = await host.send(other).catch((error: unknown) => error)
        expect(stopped).toBeInstanceOf(NativeVaultQuotaPolicyError)
        expect((stopped as Error).message).toContain('This turn has stopped.')
        if (accepted) await host.response(accepted, 200, inFlight)
      })
      const next = await atTime(release === 'reset' ? resetAt : now, () =>
        host.send(other),
      )
      expect(next).toBeInstanceOf(Request)
      expect(next.headers.get('authorization')).toMatch(
        /^Bearer sk-ant-oat01-vault-/,
      )
    },
  )

  test.each([true, false])(
    'OC2 still sends when shared routing names the refused login (alternate: %s)',
    async (alternate) => {
      const fixture = await (alternate ? vaultWithFallback() : vault())
      waitRecorder(() => ({
        account_id: identity,
        credential_id: 'oauth:anthropic',
      }))
      const host = await retryHost(source(fixture.runtime, fixture.paths))
      const refused = await host.send()
      await host.response(
        refused,
        429,
        scope,
        weeklyRejected(wholeSecond() + 3 * 60 * 60_000),
      )
      const other = { ...scope, sessionID: 'sess_advised_quota' }
      const next = await host.send(other)
      // Without a second login, the fixture's vault hands out a newer token.
      expect(next.headers.get('authorization')).toMatch(
        alternate
          ? /^Bearer sk-ant-oat01-oauth:anthropic$/
          : /^Bearer sk-ant-oat01-vault-\d+$/,
      )
    },
  )

  for (const custody of ['local', 'vault'] as const) {
    test(`${custody}: OC2 quota holds bridge the reporter's 38-minute reset through the installed adapter`, async () => {
      const fixture = custody === 'local' ? await local() : await vault()
      await fixture.runtime.updateSettings((settings) => {
        settings.routing = { mode: 'sticky-balanced' }
      })
      const native = source(fixture.runtime, fixture.paths)
      const host = await retryHost(native)
      let now = Date.parse('2026-11-17T14:52:00Z')
      const resetAt = now + 38 * 60_000
      let request = await atTime(now, () => host.send())
      const delays: number[] = []
      for (const attempt of [2, 3, 4]) {
        await atTime(now, () =>
          host.response(request, 429, scope, {
            'anthropic-ratelimit-unified-5h-status': 'rejected',
            'anthropic-ratelimit-unified-5h-reset': String(resetAt / 1000),
          }),
        )
        const decision = await atTime(now, () =>
          host.retry(false, scope, undefined, 1234, attempt),
        )
        expect(decision.retry).toBe(true)
        if (!decision.retry) throw new Error('Quota hold was not scheduled')
        delays.push(decision.delay)
        now += decision.delay
        request = await atTime(now, () => host.send())
      }
      expect(delays).toEqual([
        900_000,
        900_000,
        stickyRetryAfterWithJitter(scope.sessionID, 8 * 60) * 1000,
      ])
      expect(now).toBeGreaterThanOrEqual(resetAt)
      expect(now).toBeLessThanOrEqual(resetAt + 21_000)
      expect(
        (await atTime(now, () => host.response(request, 200))).status,
      ).toBe(200)
    })

    test(`${custody}: a new exhausted request stops truthfully without a model send`, async () => {
      const fixture =
        custody === 'local'
          ? await local(undefined, cleanups, true)
          : await vault()
      await fixture.runtime.updateSettings((settings) => {
        settings.routing = { mode: 'sticky-balanced' }
      })
      const native = source(fixture.runtime, fixture.paths)
      const host = await retryHost(native)
      const now = wholeSecond()
      await atTime(now, async () => {
        const first = await host.send()
        await host.response(
          first,
          429,
          scope,
          weeklyRejected(now + 38 * 60_000),
        )
        // No retry hook has reserved a choice for this new request.
        const stopped = await host.send().catch((error: unknown) => error)
        expect(stopped).toBeInstanceOf(NativeVaultQuotaPolicyError)
        expect((stopped as Error).message).toContain('This turn has stopped.')
        expect((stopped as Error).message).toMatch(
          /Send the message again after \d\d:\d\d UTC\./,
        )
        expect((stopped as Error).message).not.toMatch(/Retrying|Retry in /)
      })
    })
  }

  test('OC2 stops truthfully on an exhausted window with an unknown reset', async () => {
    const { host } = await localSticky()
    const first = await host.send()
    await host.response(first, 429, scope, {
      'anthropic-ratelimit-unified-5h-status': 'rejected',
    })
    expect(await host.retry()).toEqual({ retry: true, delay: 1234 })
    const stopped = await host.send().catch((error: unknown) => error)
    expect(stopped).toBeInstanceOf(NativeVaultQuotaPolicyError)
    expect((stopped as Error).message).toContain('Reset time is unknown.')
    expect((stopped as Error).message).toContain('This turn has stopped.')
    expect((stopped as Error).message).not.toMatch(/Retrying|Retry in /)
  })

  test('OC2 sends the next turn after a newer poll clears an unknown reset', async () => {
    const { fixture, host } = await localSticky()
    const credential = await fixture.runtime.authorizeLocal('main')
    if (credential.status !== 'usable')
      throw new Error('Missing local credential')
    const available = (checkedAt: number, fiveHourCheckedAt = checkedAt) => {
      const window = { usedPercent: 10, remainingPercent: 90 }
      return fixture.runtime.publishLocal(credential.subject, {
        quota: {
          accountIdentity: identity,
          source: 'poll',
          checkedAt,
          five_hour: { ...window, checkedAt: fiveHourCheckedAt },
          seven_day: { ...window, checkedAt },
        },
      })
    }
    const now = Date.now()
    await atTime(now, async () => {
      await available(now)
      const first = await host.send()
      expect(first.headers.get('authorization')).toBe(localBearer)
      await host.response(first, 429, scope, {
        'anthropic-ratelimit-unified-5h-status': 'rejected',
      })
      host.idle()
      await new Promise((resolve) => setImmediate(resolve))
      await expect(host.send()).rejects.toThrow('Reset time is unknown.')
    })
    await atTime(now + 1000, async () => {
      await available(now + 1000, now)
      expect((await fixture.runtime.read()).accounts[0]?.quota).toMatchObject({
        five_hour: { checkedAt: now, remainingPercent: 90 },
        seven_day: { checkedAt: now + 1000, remainingPercent: 90 },
      })
      await expect(host.send()).rejects.toThrow('Reset time is unknown.')
    })
    await atTime(now + 2000, async () => {
      await available(now + 2000)
      expect((await fixture.runtime.read()).accounts[0]?.quota).toMatchObject({
        five_hour: { checkedAt: now + 2000, remainingPercent: 90 },
      })
      expect((await host.send()).headers.get('authorization')).toBe(localBearer)
    })
  })

  test.each([
    ['remaining retries cannot reach the reset', 9, 38 * 60_000, true],
    ['the host retry schedule is exhausted', 11, 60_000, true],
    ['the reset is unknown', 1, undefined, true],
    ['one hold remains at the budget boundary', 10, 10 * 60_000, false],
    ['no hold remains at the budget boundary', 11, 10 * 60_000, true],
    ['a quota hold can still reach the reset', 1, 38 * 60_000, false],
    ['the 429 is unconfirmed', 10, undefined, false],
  ] as const)(
    'OC2 response stop text when %s',
    async (scenario, attempt, resetDelay, stopped) => {
      const { host, native } = await localSticky()
      const stopMessage = spyOn(native, 'quotaStopMessage')
      const now = Date.parse('2026-11-17T14:52:00Z')
      await atTime(now, async () => {
        let request = await host.send()
        if (attempt > 1) {
          await host.response(request, 200)
          // Transport retries also consume the host's schedule, even when no
          // quota classifier or retry-phase account chooser was involved.
          await host.retry(true, scope, undefined, 1234, attempt)
          request = await host.send()
        }
        const headers = {
          'content-type': 'application/json',
          'retry-after': '60',
          'retry-after-ms': '60000',
          'request-id': 'quota-refusal',
          ...(scenario === 'the 429 is unconfirmed'
            ? {}
            : { 'anthropic-ratelimit-unified-5h-status': 'rejected' }),
          ...(resetDelay === undefined
            ? {}
            : {
                'anthropic-ratelimit-unified-5h-reset': String(
                  (now + resetDelay) / 1000,
                ),
              }),
        }
        const before =
          '{ "type": "error", "error": { "type": "rate_limit_error", "message": "Provider quota exceeded", "detail": [1, 2] }, "request_id": "quota-refusal" }\n'
        const response = await host.response(
          request,
          429,
          scope,
          headers,
          before,
        )
        expect(response.status).toBe(429)
        expect([...response.headers]).toEqual([...new Headers(headers)])
        const after = host.body(response)
        expect(stopMessage.mock.calls[0]?.[0].hostAttempt).toBe(attempt)
        if (stopped) {
          expect(await stopMessage.mock.results[0]?.value).toBeString()
          // OpenCode v2.3.0's providerErrorMessage reads error.message first;
          // to-session-error carries that message into the visible rate-limit error.
          // https://github.com/anomalyco/opencode/blob/v2.3.0/packages/ai/src/provider-error.ts#L177-L194
          const message = JSON.parse(after).error.message as string
          expect(message).toContain('This turn has stopped.')
          expect(message).not.toMatch(/Retrying|Retry in /)
          if (resetDelay === undefined)
            expect(message).toContain('Reset time is unknown.')
          else
            expect(message).toContain(
              `Send the message again after ${new Date(now + resetDelay).toISOString().slice(11, 16)} UTC.`,
            )
          expect(after).toBe(
            before.replace(
              '"Provider quota exceeded"',
              JSON.stringify(message),
            ),
          )
          // A depleted host schedule does not call the retry hook at all.
          // The body already handed to the host must carry the stopped text.
          if (attempt === 11)
            expect(
              await host.retry(
                false,
                scope,
                { type: 'unknown', message },
                1234,
                12,
              ),
            ).toEqual({ retry: false })
        } else {
          expect(after).toBe(before)
          if (scenario === 'one hold remains at the budget boundary') {
            expect(await host.retry(false, scope, undefined, 1234, 11)).toEqual(
              {
                retry: true,
                delay: stickyRetryAfterWithJitter(scope.sessionID, 600) * 1000,
              },
            )
          }
        }
      })
    },
  )

  test.each([9, 10])(
    'OC2 reaches a reset needing %s host holds',
    async (holds) => {
      const { host } = await localSticky()
      let now = wholeSecond() - 3 * 3_600_000
      const resetAt = now + holds * 900_000 - 30_000
      let request = await atTime(now, () => host.send())
      for (let attempt = 2; attempt <= holds + 1; attempt++) {
        await atTime(now, () =>
          host.response(request, 429, scope, weeklyRejected(resetAt)),
        )
        const decision = await atTime(now, () =>
          host.retry(false, scope, undefined, 1234, attempt),
        )
        expect(decision).toEqual({
          retry: true,
          delay:
            attempt <= holds
              ? 900_000
              : stickyRetryAfterWithJitter(scope.sessionID, 870) * 1000,
        })
        if (!decision.retry) throw new Error('Quota hold was not scheduled')
        now += decision.delay
        request = await atTime(now, () => host.send())
      }
      expect(now).toBeGreaterThanOrEqual(resetAt)
      expect(
        (await atTime(now, () => host.response(request, 200))).status,
      ).toBe(200)
    },
  )

  const hour = 3_600_000
  const day = 24 * hour
  const limitBody = '{"error":{"type":"rate_limit_error","message":"limited"}}'
  const poolHeaders = (resetAt: number | undefined) => ({
    'anthropic-ratelimit-unified-5h-utilization': '0.1',
    'anthropic-ratelimit-unified-7d-utilization': '1',
    'anthropic-ratelimit-unified-7d-status': 'rejected',
    ...(resetAt === undefined ? {} : weeklyRejected(resetAt)),
  })

  test.each([3 * hour, 7 * day])(
    'OC2 wait_for_reset schedules one terminal hold of %s ms',
    async (wait) => {
      const { host, choose } = await localSticky(true)
      // Keep the seeded credential valid after jumping the provider clock.
      const now = wholeSecond() - 8 * day
      const resetAt = now + wait
      const delay =
        stickyRetryAfterWithJitter(scope.sessionID, wait / 1000) * 1000
      await atTime(now, async () => {
        const request = await host.send()
        const response = await host.response(
          request,
          429,
          scope,
          poolHeaders(resetAt),
          limitBody,
        )
        const decision = await host.retry(false, scope, undefined, 1234, 2)
        expect(decision).toEqual({ retry: true, delay })
        expect(delay).toBeLessThan(8 * day)
        expect(await choose.mock.results.at(-1)?.value).toMatchObject({
          hold: { kind: 'terminal', delayMs: delay, target: now + delay },
        })
        expect(host.body(response)).toContain(
          'Waiting until the reset before retrying.',
        )
        expect(host.body(response)).not.toContain('This turn has stopped.')
        expect(choose.mock.calls.map(([input]) => input.phase)).toEqual([
          'request',
          'retry',
        ])
      })
      if (wait === 3 * hour) {
        await atTime(now + delay, async () => {
          const resumed = await host.send()
          expect(resumed.headers.get('authorization')).toBe(localBearer)
          expect((await host.response(resumed, 200)).status).toBe(200)
        })
        expect(choose.mock.calls.map(([input]) => input.phase)).toEqual([
          'request',
          'retry',
          'request',
        ])
        expect(choose.mock.calls.at(-1)?.[0].wake).toMatchObject({
          kind: 'terminal',
          target: now + delay,
        })
      }
    },
  )

  test.each([
    ['off', false, 3 * hour],
    ['past the eight-day cap', true, 8 * day + 60_000],
    ['unknown', true, undefined],
  ] as const)(
    'OC2 does not grant a long wait with wait_for_reset %s',
    async (_, enabled, wait) => {
      const { host } = await localSticky(enabled)
      const now = wholeSecond()
      await atTime(now, async () => {
        const request = await host.send()
        const response = await host.response(
          request,
          429,
          scope,
          poolHeaders(wait === undefined ? undefined : now + wait),
          limitBody,
        )
        expect(await host.retry(false, scope, undefined, 1234, 2)).toEqual({
          retry: false,
        })
        expect(host.body(response)).toContain('This turn has stopped.')
        expect(host.body(response)).not.toContain('Waiting until the reset')
      })
    },
  )

  test.each([false, true])(
    'OC2 wait_for_reset keeps other routes (Thalamus hold: %s)',
    async (routingHold) => {
      const fixture = await vaultWithFallback(true)
      expect(
        getWaitForReset((await fixture.runtime.read()).policyStorage),
      ).toBe(true)
      const native = source(fixture.runtime, fixture.paths)
      const host = await retryHost(native)
      const now = wholeSecond()
      await atTime(now, async () => {
        const request = await host.send()
        if (routingHold)
          waitRecorder(() => ({
            account_id: identity,
            credential_id: 'oauth:anthropic',
            hold: { retry_after_ms: 3 * hour },
          }))
        const response = await host.response(
          request,
          429,
          scope,
          poolHeaders(now + 3 * hour),
          limitBody,
        )
        expect(await host.retry(false, scope, undefined, 1234, 2)).toEqual({
          retry: true,
          delay: routingHold ? 900_000 : 0,
        })
        expect(host.body(response)).toBe(limitBody)
      })
    },
  )

  test.each(['alternate account', 'waiting off', 'non-JSON body'] as const)(
    'OC2 leaves a terminal 429 unchanged with %s',
    async (condition) => {
      const fixture =
        condition === 'alternate account'
          ? await vaultWithFallback()
          : await local()
      if (condition === 'waiting off')
        await fixture.runtime.updateSettings((settings) => {
          settings.routing = {
            mode: 'sticky-balanced',
            maxSameAccountWait: '0',
          }
        })
      const host = await retryHost(source(fixture.runtime, fixture.paths))
      const now = Date.parse('2026-11-17T14:52:00Z')
      await atTime(now, async () => {
        const request = await host.send()
        const headers = {
          ...weeklyRejected(now + 72 * 3_600_000),
          'retry-after': '60',
        }
        const before =
          condition === 'non-JSON body'
            ? 'rate limited: not JSON\n'
            : '{ "error": { "type": "rate_limit_error", "message": "limited" } }\n'
        const response = await host.response(
          request,
          429,
          scope,
          headers,
          before,
        )
        expect(host.body(response)).toBe(before)
        expect([...response.headers]).toEqual([...new Headers(headers)])
      })
    },
  )

  test('OC2 host retry snapshots are consumed by only the matching next send', async () => {
    const { host } = await localSticky()
    const now = Date.parse('2026-11-17T14:52:00Z')
    await atTime(now, async () => {
      const first = await host.send()
      await host.response(first, 200)
      await host.retry(true, scope, undefined, 1234, 11)
      const other = { ...scope, sessionID: 'independent-quota-turn' }
      const parallel = await host.send(other)
      const last = await host.send()
      // The following request has no queued host retry and starts at attempt 1.
      const fresh = await host.send()
      const headers = weeklyRejected(now + 38 * 60_000)
      const before = '{"error":{"type":"rate_limit_error","message":"limited"}}'
      for (const [request, input, stopped] of [
        [parallel, other, false],
        [last, scope, true],
        [fresh, scope, false],
      ] as const) {
        const response = await host.response(
          request,
          429,
          input,
          headers,
          before,
        )
        expect(host.body(response).includes('This turn has stopped.')).toBe(
          stopped,
        )
        expect([...response.headers]).toEqual([...new Headers(headers)])
      }
    })
  })

  test.each([10, 11])(
    'OC2 refuses another quota hold when attempt %s cannot reach the reset',
    async (attempt) => {
      const { host } = await localSticky()
      const now = wholeSecond()
      await atTime(now, async () => {
        const first = await host.send()
        await host.response(
          first,
          429,
          scope,
          weeklyRejected(now + 38 * 60_000),
        )
        const error = {
          type: 'unknown' as const,
          message: 'provider refused the attempt',
        }
        expect(await host.retry(true, scope, error, 1234, attempt)).toEqual({
          retry: true,
          delay: 1234,
        })
        const stopped = await host.send().catch((error: unknown) => error)
        expect(stopped).toBeInstanceOf(NativeVaultQuotaPolicyError)
        expect((stopped as Error).message).toContain('This turn has stopped.')
        expect((stopped as Error).message).not.toContain('Retrying')
        expect(error.message).toBe('provider refused the attempt')
      })
    },
  )

  test('OC2 leaves the host error unchanged when the host stops on its last retry hook', async () => {
    const { host } = await localSticky()
    const now = wholeSecond()
    await atTime(now, async () => {
      const first = await host.send()
      await host.response(first, 429, scope, weeklyRejected(now + 38 * 60_000))
      const error = {
        type: 'unknown' as const,
        message: 'provider refused the attempt',
      }
      expect(await host.retry(false, scope, error, 1234, 10)).toEqual({
        retry: false,
      })
      expect(error.message).toBe('provider refused the attempt')
    })
  })

  test('local: a sticky account with a distant reset and no other account stops with a quota refusal', async () => {
    const { host, choose } = await localSticky()
    const now = wholeSecond()
    await atTime(now, async () => {
      const first = await host.send()
      expect(first.headers.get('authorization')).toBe(localBearer)
      await host.response(
        first,
        429,
        scope,
        weeklyRejected(now + 72 * 3_600_000),
      )
      // The retry probe finds no other account; the host keeps its own retry.
      expect(await host.retry()).toEqual({ retry: true, delay: 1234 })
      const refusal = await host.send().then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(refusal).toBeInstanceOf(NativeVaultQuotaPolicyError)
      const error = refusal as NativeVaultQuotaPolicyError
      expect(error.message).toStartWith(
        'No Claude account has room for this request (weekly limit or your quota floor). This turn has stopped. The earliest reset is ',
      )
      expect(error.message).toContain('UTC (in 72 h).')
      // The default longest same-account wait caps the advertised retry.
      expect(error.status).toBe(429)
      expect(error.retryAfter).toBe(900)
    })
    expect(
      choose.mock.calls.map(([input]) =>
        'phase' in input ? input.phase : undefined,
      ),
    ).toEqual(['request', 'retry', 'request'])
  })

  test('local: a reset that fits the hold still holds and serves the same account', async () => {
    const { host } = await localSticky()
    const now = wholeSecond()
    await atTime(now, async () => {
      const first = await host.send()
      const account = host.installation.installation.accountFor(
        scope.sessionID,
        scope.kind,
      )
      if (!account) throw new Error('Missing served account')
      sessionCacheActivity.record(scope.sessionID, account, 3_600_000, now)
      cleanups.push(() => sessionCacheActivity.forget(scope.sessionID))
      await host.response(first, 429, scope, {
        'anthropic-ratelimit-unified-5h-status': 'rejected',
        'anthropic-ratelimit-unified-5h-reset': String((now + 120_000) / 1000),
      })
      expect(await host.retry(false)).toEqual({
        retry: true,
        delay: stickyRetryAfterWithJitter(scope.sessionID, 120) * 1000,
      })
      const held = await host.send()
      expect(held.headers.get('authorization')).toBe(localBearer)
      // A new request during the granted hold still goes to the held account.
      const again = await host.send()
      expect(again.headers.get('authorization')).toBe(localBearer)
    })
  })

  test('local: an unconfirmed 429 keeps its two same-account retries, then the host decides', async () => {
    const { host } = await localSticky()
    const held = { retry: true, delay: 60_000 }
    let request = await host.send()
    for (const expected of [held, held, { retry: true, delay: 1234 }]) {
      await host.response(request, 429, scope, { 'retry-after': '432000' })
      expect(await host.retry()).toEqual(expected)
      request = await host.send()
      expect(request.headers.get('authorization')).toBe(localBearer)
    }
  })

  test('local: a refused title does not use up the same-account retries of its task', async () => {
    const { host } = await localSticky()
    const held = { retry: true, delay: 60_000 }
    const title = {
      ...scope,
      kind: 'title',
      agent: 'title',
    } as unknown as typeof scope
    const refuse = async (input: typeof scope) => {
      const request = await host.send(input)
      await host.response(request, 429, input, { 'retry-after': '432000' })
      return host.retry(true, input)
    }
    expect(await refuse(scope)).toEqual(held)
    expect(await refuse(title)).toEqual(held)
    expect(await refuse(title)).toEqual(held)
    expect(await refuse(scope)).toEqual(held)
    expect(await refuse(scope)).toEqual({ retry: true, delay: 1234 })
  })

  test('vault: a session pinned to a freshly exhausted account moves to the other account', async () => {
    const fixture = await vaultWithFallback()
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native)
    const now = Date.now()
    const first = await host.send()
    expect(first.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic',
    )
    await host.response(first, 200)
    await exhaustDefault(fixture, now + 3 * 3_600_000, now)
    const fallback = (await fixture.runtime.read()).accounts.find(
      (account) => account.id !== 'main',
    )
    if (!fallback) throw new Error('Missing fallback account')
    await fixture.runtime.vault.publish(
      await fixture.runtime.authorizeVault(fallback.id),
      {
        quota: {
          accountIdentity: fallbackIdentity,
          checkedAt: now,
          five_hour: { usedPercent: 0, remainingPercent: 100, checkedAt: now },
          seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt: now },
        },
      },
    )
    const next = await host.send()
    expect(next.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-oauth:anthropic:work',
    )
    expect(
      host.installation.installation.accountFor(scope.sessionID, scope.kind),
    ).toBe(fallback.id)
  })

  /** Two vault logins with polled room and extra usage off. */
  async function twoLoginsWithRoom(
    mode: 'sticky-balanced' | 'main-first' | 'fallback-first',
    now: number,
  ) {
    const fixture = await vaultWithFallback(false, { mode })
    const poll = async (routeId: string, checkedAt: number) => {
      const window = { usedPercent: 10, remainingPercent: 90, checkedAt }
      const receipt = await fixture.runtime.authorizeVault(routeId)
      expect(
        await fixture.runtime.vault.publish(receipt, {
          quota: {
            accountIdentity: receipt.accountIdentity,
            source: 'poll',
            checkedAt,
            five_hour: window,
            seven_day: window,
          },
        }),
      ).toBe(true)
    }
    const { accounts } = await fixture.runtime.read()
    for (const account of accounts) await poll(account.id, now)
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    return { host, poll }
  }
  const acceptedAt = (
    window: string,
    utilization: string,
    resetAt: number,
  ): Record<string, string> => ({
    [`anthropic-ratelimit-unified-${window}-utilization`]: utilization,
    [`anthropic-ratelimit-unified-${window}-reset`]: String(resetAt / 1000),
  })
  const bearer = (request: Request) => request.headers.get('authorization')

  test.each(
    (['sticky-balanced', 'main-first', 'fallback-first'] as const).flatMap(
      (mode) =>
        (['5h', '7d'] as const).map((window) => [mode, window] as const),
    ),
  )(
    'vault: an accepted reply that used up the included limit moves the next request (%s, %s)',
    async (mode, window) => {
      const now = wholeSecond()
      await atTime(now, async () => {
        const { host } = await twoLoginsWithRoom(mode, now)
        const first = await host.send()
        const reply = await host.response(
          first,
          200,
          scope,
          acceptedAt(window, '1.0', now + 3 * 3_600_000),
        )
        expect(reply.status).toBe(200)
        expect(host.body(reply)).toBe('{}')
        const next = await host.send()
        expect(bearer(next)).not.toBe(bearer(first))
        await host.response(next, 200)
        expect(bearer(await host.send())).toBe(bearer(next))
      })
    },
  )

  test('vault: an accepted reply just below the included limit keeps the login', async () => {
    const now = wholeSecond()
    await atTime(now, async () => {
      const { host } = await twoLoginsWithRoom('main-first', now)
      const first = await host.send()
      // Anthropic can refuse overage on a reply that is far below the limit.
      await host.response(first, 200, scope, {
        ...acceptedAt('5h', '0.2', now + 3_600_000),
        ...acceptedAt('7d', '0.996', now + 3 * 3_600_000),
        'anthropic-ratelimit-unified-5h-status': 'allowed',
        'anthropic-ratelimit-unified-overage-status': 'rejected',
        'anthropic-ratelimit-unified-overage-utilization': '1.0',
      })
      expect(bearer(await host.send())).toBe(bearer(first))
    })
  })

  test.each(['the reset', 'a newer poll with room'] as const)(
    'vault: %s ends the block from an accepted reply',
    async (end) => {
      const now = wholeSecond()
      const reset = now + 3_600_000
      const fixture = await atTime(now, async () => {
        const fixture = await twoLoginsWithRoom('main-first', now)
        const first = await fixture.host.send()
        await fixture.host.response(
          first,
          200,
          scope,
          acceptedAt('7d', '1.0', reset),
        )
        const next = await fixture.host.send()
        expect(bearer(next)).not.toBe(bearer(first))
        await fixture.host.response(next, 200)
        return { ...fixture, main: bearer(first) }
      })
      const later = end === 'the reset' ? reset : now + 60_000
      await atTime(later, async () => {
        if (end !== 'the reset') await fixture.poll('main', later)
        expect(bearer(await fixture.host.send())).toBe(fixture.main)
      })
    },
  )

  test('vault: an accepted reply that used up a model limit blocks only that model', async () => {
    const now = wholeSecond()
    await atTime(now, async () => {
      const { host } = await twoLoginsWithRoom('main-first', now)
      const fable = { ...scope, modelID: 'claude-fable-5-1' }
      const first = await host.send(fable)
      await host.response(
        first,
        200,
        fable,
        acceptedAt('7d_fable', '1.0', now + 3 * 3_600_000),
      )
      const next = await host.send(fable)
      expect(bearer(next)).not.toBe(bearer(first))
      expect(bearer(await host.send())).toBe(bearer(first))
    })
  })

  test('vault: accepted replies that used up every login give the usual quota error', async () => {
    const now = wholeSecond()
    await atTime(now, async () => {
      const { host } = await twoLoginsWithRoom('main-first', now)
      const spent = acceptedAt('7d', '1.0', now + 72 * 3_600_000)
      await host.response(await host.send(), 200, scope, spent)
      await host.response(await host.send(), 200, scope, spent)
      const refusal = await host.send().then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(refusal).toBeInstanceOf(NativeVaultQuotaPolicyError)
      expect((refusal as Error).message).toContain('weekly')
    })
  })

  test('vault: the only account confirmed exhausted refuses with the quota-policy error', async () => {
    const fixture = await vault([7, 8, 9])
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native)
    const now = wholeSecond()
    await atTime(now, async () => {
      const first = await host.send()
      expect(first.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-vault-7',
      )
      await host.response(
        first,
        429,
        scope,
        weeklyRejected(now + 72 * 3_600_000),
      )
      expect(await host.retry()).toEqual({ retry: true, delay: 1234 })
      const refusal = await host.send().then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(refusal).toBeInstanceOf(NativeVaultQuotaPolicyError)
      expect((refusal as Error).message).toStartWith(
        'No Claude account has room for this request (weekly limit or your quota floor).',
      )
    })
    // No credential was fetched for another send.
    expect(fixture.gets).toHaveLength(1)
  })
})

describe('OC2 Fable quota recovery', () => {
  test('a newer positive Fable poll makes a login with a no-reset oi refusal eligible again', async () => {
    const fixture = await local()
    await fixture.runtime.updateSettings((settings) => {
      settings.routing = { mode: 'sticky-balanced' }
    })
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native)
    const input = { ...scope, modelID: 'claude-fable-5-2' }
    const credential = await fixture.runtime.authorizeLocal('main')
    if (credential.status !== 'usable')
      throw new Error('Missing local credential')
    const now = Date.now()
    const poll = (checkedAt: number) => {
      const available = { usedPercent: 10, remainingPercent: 90, checkedAt }
      return fixture.runtime.publishLocal(credential.subject, {
        quota: {
          accountIdentity: identity,
          source: 'poll',
          checkedAt,
          five_hour: available,
          seven_day: available,
          scoped: [
            {
              ...available,
              id: 'claude-weekly-scoped-fable',
              title: 'Fable weekly',
              modelName: 'Fable',
              modelId: input.modelID,
            },
          ],
        },
      })
    }

    await atTime(now, async () => {
      await poll(now)
      const first = await host.send(input)
      expect(first.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-native-only',
      )
      await host.response(first, 429, input, {
        'anthropic-ratelimit-unified-status': 'rejected',
        'anthropic-ratelimit-unified-7d_oi-status': 'rejected',
      })
      await expect(host.send(input)).rejects.toThrow('Reset time is unknown.')
    })

    const polledAt = now + 1000
    await atTime(polledAt, async () => {
      await poll(polledAt)
      expect((await fixture.runtime.read()).accounts[0]?.quota?.scoped).toEqual(
        [
          expect.objectContaining({
            checkedAt: polledAt,
            remainingPercent: 90,
          }),
        ],
      )
      const next = await host.send(input).catch((error: unknown) => {
        if (!(error instanceof NativeVaultQuotaPolicyError)) throw error
        return undefined
      })
      expect(next?.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-native-only',
      )
    })
  })
})

/**
 * With extra usage off, proof that an included limit is used up keeps later
 * requests off that login, wherever the proof came from.
 */
describe('OpenCode 2 stops at an included limit proven used up', () => {
  // Installed before the runtime is built: it keeps a reference to Date.now.
  const realNow = Date.now.bind(Date)
  let offsetMs = 0
  const FABLE = 'claude-fable-5-1'
  const MODES = ['main-first', 'fallback-first', 'sticky-balanced'] as const
  type LimitWindow =
    '5h' | '7d' | '7d_fable' | '7d_oi' | '7d_sonnet' | '7d_opus'

  const replyHeaders = (window: LimitWindow, value: string, reset: number) => {
    const headers: Record<string, string> = {
      'anthropic-ratelimit-unified-status': 'allowed',
      'request-id': 'req_included_limit',
    }
    const ids = ['5h', '7d', ...(window.startsWith('7d_') ? [window] : [])]
    for (const id of ids) {
      headers[`anthropic-ratelimit-unified-${id}-status`] = 'allowed'
      headers[`anthropic-ratelimit-unified-${id}-utilization`] =
        id === window ? value : '0.5'
      headers[`anthropic-ratelimit-unified-${id}-reset`] = String(reset)
    }
    return headers
  }

  // Two logins stored locally, with the settings file leaving use_extra_usage out.
  async function localPair(
    mode: (typeof MODES)[number],
    options: { quota?: boolean; useExtraUsage?: boolean },
  ) {
    const fixture = await local(undefined, cleanups, false, {
      routing_mode: mode,
      quota_enabled: options.quota === false ? 'off' : 'on',
      ...(options.useExtraUsage && { use_extra_usage: true }),
    })
    await fixture.store.add({
      id: 'alternate',
      identity: fallbackIdentity,
      credential: {
        type: 'oauth',
        access: 'sk-ant-oat01-native-alternate',
        refresh: 'native-alternate-refresh',
        expires: Date.now() + 3_600_000,
      },
    })
    await seedLocalAuthRefusal(fixture.paths, 'proven', 'alternate')
    return fixture as unknown as Awaited<ReturnType<typeof vaultWithFallback>>
  }

  async function limitSetup(
    mode: (typeof MODES)[number],
    options: {
      single?: boolean
      local?: boolean
      quota?: boolean
      useExtraUsage?: boolean
      waitForReset?: boolean
      /** The second login has no reading. */
      unread?: boolean
      /** No login has a reading. */
      blank?: boolean
      pollLeft?: () => number
      pollWindow?: LimitWindow
    } = {},
  ) {
    offsetMs = 0
    const clock = spyOn(Date, 'now').mockImplementation(
      () => realNow() + offsetMs,
    )
    cleanups.push(() => clock.mockRestore())
    const fixture = options.local
      ? await localPair(mode, options)
      : await vaultWithFallback(options.waitForReset, { mode })
    if (options.single && !options.local) {
      fixture.removeCredential('oauth:anthropic:work')
      await fixture.runtime.vault.refresh()
    }
    if (!options.local)
      await fixture.runtime.updateSettings((settings) => ({
        ...settings,
        quota: { enabled: options.quota ?? true },
        routing: {
          mode,
          ...(options.useExtraUsage && { useExtraUsage: true }),
          ...(options.waitForReset && { waitForReset: true }),
        },
      }))
    const resetSeconds = Math.ceil(Date.now() / 1000) + 3 * 24 * 3600
    const publish = async (
      id: string,
      left: Partial<Record<LimitWindow, number>> = {},
      checkedAt = Date.now(),
      fiveHourReset = resetSeconds * 1000,
    ) => {
      const save = async (quota: core.OAuthQuotaSnapshot) => {
        if (options.local) {
          const admitted = await fixture.runtime.authorizeLocal(id)
          if (admitted.status !== 'usable') throw new Error(admitted.status)
          return fixture.runtime.publishLocal(admitted.subject, {
            quota: {
              ...quota,
              accountIdentity: admitted.subject.binding.identity,
            },
          })
        }
        const receipt = await fixture.runtime.authorizeVault(id)
        return fixture.runtime.vault.publish(receipt, {
          quota: { ...quota, accountIdentity: receipt.accountIdentity },
        })
      }
      const row = (name: LimitWindow) => ({
        checkedAt,
        remainingPercent: left[name] ?? 50,
        usedPercent: 100 - (left[name] ?? 50),
        resetsAt: new Date(
          name === '5h' ? fiveHourReset : resetSeconds * 1000,
        ).toISOString(),
      })
      expect(
        await save({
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
        }),
      ).toBe(true)
    }
    const accounts = (await fixture.runtime.read()).accounts
    for (const account of accounts)
      if (!options.blank && (!options.unread || account.id === 'main'))
        await publish(account.id)
    // Local readings are saved a moment later. While the first one of a login is
    // being saved, a read can find it in neither place and take the login for
    // unread. Wait for it, so that every refusal below is a real one.
    if (options.local) {
      const expected = options.unread ? 1 : accounts.length
      for (let i = 0; ; i++) {
        const { commonAuthPool } = JSON.parse(
          await readFile(fixture.paths.config, 'utf8'),
        ) as { commonAuthPool: { rows: Record<string, { quota?: unknown }> } }
        const saved = Object.values(commonAuthPool.rows)
        if (saved.filter((row) => row.quota).length >= expected) break
        if (i === 400) throw new Error('readings were not saved')
        await Bun.sleep(5)
      }
    }
    const polls: string[] = []
    let answerCheck:
      | ((
          login: string,
          signal?: AbortSignal | null,
        ) => Response | Promise<Response> | undefined)
      | undefined
    const used = (window: LimitWindow) =>
      100 - (options.pollWindow === window ? (options.pollLeft?.() ?? 50) : 50)
    const checkFetch: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const work = (
          new Headers(init?.headers).get('authorization') ?? ''
        ).match(/:work|alternate/)
        polls.push(work ? 'B' : 'A')
        const answer = answerCheck?.(work ? 'fallback' : 'main', init?.signal)
        if (answer) return answer
        const reset = new Date(resetSeconds * 1000).toISOString()
        return Response.json({
          five_hour: {
            utilization: work ? 50 : used('5h'),
            resets_at: reset,
          },
          seven_day: {
            utilization: work ? 50 : used('7d'),
            resets_at: reset,
          },
        })
      },
      { preconnect: fetch.preconnect },
    )
    const native = createNativeAnthropicSource({
      runtime: fixture.runtime,
      paths: fixture.paths,
      requestOptions: () => ({}),
      fetch: checkFetch,
    })
    cleanups.push(() => native.close())
    const host = await retryHost(native, { wire: createNativeWirePolicy() })
    const loginOf = (request?: Request) =>
      request
        ? request.headers.get('authorization')?.match(/:work$|alternate/)
          ? 'fallback'
          : 'main'
        : undefined
    const attempt = async (
      sessionID = scope.sessionID,
      modelID = FABLE,
      agent = scope.agent,
    ) => {
      cleanups.push(() => sessionCacheActivity.forget(sessionID))
      const input = { ...scope, sessionID, modelID, agent }
      try {
        const { sent, reply } = await host.exchange(true, input)
        if (reply)
          return {
            input,
            refused: `HTTP ${reply.status} ${await reply.clone().text()}`,
          }
        return { input, sent, login: loginOf(sent) }
      } catch (error) {
        return {
          input,
          refused: `${(error as Error).name}: ${(error as Error).message}`,
        }
      }
    }
    const idOf = (login: string | undefined) =>
      accounts.find((account) =>
        login === 'main' ? account.id === 'main' : account.id !== 'main',
      )?.id ?? 'main'
    const stored = async (id: string) =>
      (await fixture.runtime.read()).accounts.find((row) => row.id === id)
        ?.quota
    const settle = async (id: string, since: number) => {
      for (let i = 0; i < 200; i++) {
        const quota = await stored(id)
        if ((quota?.five_hour?.checkedAt ?? 0) >= since) {
          await host.installation.drain()
          await fixture.runtime.drainQuotaPublications()
          return quota
        }
        await Bun.sleep(5)
      }
      throw new Error('header reading was not stored')
    }
    return {
      fixture,
      native,
      host,
      attempt,
      idOf,
      publish,
      polls,
      settle,
      stored,
      resetSeconds,
      answerChecks: (answer: typeof answerCheck) => {
        answerCheck = answer
      },
      checkFetch,
      headers: (window: LimitWindow, value: string) =>
        replyHeaders(window, value, resetSeconds),
    }
  }

  type Setup = Awaited<ReturnType<typeof limitSetup>>

  test.each(['a renewed token', 'an added organization'] as const)(
    'serves by an unsaved reading after %s',
    async (change) => {
      const f = await limitSetup('main-first', { single: true, blank: true })
      const { runtime, paths } = f.fixture
      await runtime.updateSettings((settings) => ({
        ...settings,
        quota: {
          enabled: true,
          minimumRemaining: { five_hour: 20, seven_day: 20 },
        },
      }))
      const lock = await acquireRefreshFileLock({
        name: 'native-runtime',
        path: nativeVaultPaths(paths).runtime,
        ttlMs: 60_000,
      })
      if (!lock) throw new Error('Fixture lock not acquired')
      cleanups.push(() => lock.release())
      await runtime.fetchQuota('main', f.checkFetch)
      f.answerChecks(() => new Response('{}', { status: 500 }))
      if (change === 'a renewed token') f.fixture.renew('oauth:anthropic')
      else {
        f.fixture.setDefaultIdentity(
          `${identity}:aaaaaaaa-2222-4333-8444-555555555555`,
        )
        await runtime.vault.refresh()
      }
      await runtime.authorizeVault('main')
      // An unknown reading would not pass the quota floor.
      const { login, refused } = await f.attempt()
      expect(refused).toBeUndefined()
      expect(login).toBe('main')
      await lock.release()
    },
  )

  /** Send once, answered with a 200 that shows `window` at `value`. */
  async function served(
    f: Setup,
    window: LimitWindow,
    value = '1.0',
    modelID = FABLE,
  ) {
    const first = await f.attempt(scope.sessionID, modelID)
    if (!first.sent) throw new Error(`Not sent: ${first.refused}`)
    const since = Date.now()
    await f.host.response(
      first.sent,
      200,
      first.input,
      f.headers(window, value),
    )
    await f.settle(f.idOf(first.login), since)
    return first
  }

  test.each(
    MODES.flatMap((mode) => [
      ['vault', mode, '7d_oi'] as const,
      ...(['5h', '7d', '7d_fable', '7d_oi'] as const).map(
        (window) => ['local', mode, window] as const,
      ),
    ]),
  )(
    'a reply at the limit moves the next request (%s, %s, %s)',
    async (custody, mode, window) => {
      const f = await limitSetup(mode, { local: custody === 'local' })
      const first = await served(f, window)
      const next = await f.attempt()
      expect(next.refused).toBeUndefined()
      expect(next.login).not.toBe(first.login)
      // A model limit stops only its model. New sessions decide alike.
      const opus = await f.attempt('session-other-model', 'claude-opus-5-5')
      expect(opus.refused).toBeUndefined()
      if (!window.startsWith('7d_')) expect(opus.login).not.toBe(first.login)
      else if (mode !== 'sticky-balanced') expect(opus.login).toBe(first.login)
      expect(f.polls).toEqual([])
    },
  )

  test('0.996 on an unnamed model limit does not move the session', async () => {
    const f = await limitSetup('main-first')
    await served(f, '7d_oi', '0.996')
    expect((await f.attempt()).login).toBe('main')
  })

  test('with extra usage on, a reply at the limit changes nothing', async () => {
    for (const local of [false, true]) {
      const f = await limitSetup('main-first', { useExtraUsage: true, local })
      await served(f, '7d')
      expect((await f.attempt()).login).toBe('main')
    }
  })

  test('one login: the refusal names the limit, its reset and the reply', async () => {
    for (const mode of MODES) {
      const f = await limitSetup(mode, { single: true })
      await served(f, '7d')
      const second = await f.attempt()
      expect(second.sent).toBeUndefined()
      expect(second.refused).toStartWith('HTTP 429')
      expect(second.refused).toContain(
        'No account can serve this request until 20',
      )
      // An older host has no response slot, and shows the detailed text.
      const error = await f.host
        .exchange(false, { ...scope, modelID: FABLE })
        .then(
          () => undefined,
          (reason: unknown) => reason as Error,
        )
      expect(error).toBeInstanceOf(NativeVaultQuotaPolicyError)
      expect(error?.message).toMatch(
        /^No Claude account has room for this request \(weekly limit or your quota floor\)\. This turn has stopped\. The earliest reset is \d\d:\d\d UTC \(in 7[23] h\)\. Send the message again after \d\d:\d\d UTC\. Claude’s last reply showed the included limit used up\.$/,
      )
      // A newer check with room ends it at once.
      await Bun.sleep(5)
      await f.publish('main', { '7d': 80 })
      expect((await f.attempt()).login).toBe('main')
    }
  })

  test('one login used up and the other signed out: the error names both', async () => {
    const f = await limitSetup('main-first')
    f.fixture.setState('oauth:anthropic:work', 'needs_reauth')
    await f.fixture.runtime.vault.refresh()
    await served(f, '7d')
    const second = await f.attempt()
    expect(second.sent).toBeUndefined()
    expect(second.refused).toContain(
      'Open /claude to see which account needs signing in again. No other Claude account has room for this request: the weekly limit is used up, and the earliest reset is ',
    )
  })

  test.each([true, false])(
    'a saved reset counts at the first message after the interval (periodic checks: %s)',
    async (quota) => {
      let left = 0
      const f = await limitSetup('main-first', {
        single: true,
        quota,
        pollWindow: '7d',
        pollLeft: () => left,
      })
      await served(f, '7d')
      left = 100
      const log: string[] = []
      for (const minute of [1, 4, 6]) {
        offsetMs = minute * 60_000
        const before = f.polls.length
        const { login = 'refused' } = await f.attempt()
        log.push(`${minute}: ${login}, ${f.polls.length - before} checks`)
      }
      expect(log).toEqual([
        '1: refused, 0 checks',
        '4: refused, 0 checks',
        '6: main, 1 checks',
      ])
    },
  )

  test.each(
    (['vault', 'local'] as const).flatMap((custody) =>
      (['reply', 'check'] as const).map((proof) => [proof, custody] as const),
    ),
  )(
    'a Sonnet limit shown used up by a %s moves the chat for good (%s)',
    async (proof, custody) => {
      const sonnet = 'claude-sonnet-5-5'
      const f = await limitSetup('sticky-balanced', {
        local: custody === 'local',
      })
      const byReply = proof === 'reply'
      const first = await served(
        f,
        byReply ? '7d_sonnet' : '5h',
        byReply ? '1.0' : '0.5',
        sonnet,
      )
      if (!byReply) {
        await Bun.sleep(5)
        await f.publish(f.idOf(first.login), { '7d_sonnet': 0 })
      }
      const other = first.login === 'main' ? 'fallback' : 'main'
      for (let i = 0; i < 2; i++)
        expect(await f.attempt(scope.sessionID, sonnet)).toMatchObject({
          login: other,
        })
    },
  )

  test.each(['vault', 'local'] as const)(
    'sticky-balanced takes the free login while usage checks fail (%s)',
    async (custody) => {
      const f = await limitSetup('sticky-balanced', {
        local: custody === 'local',
      })
      expect((await served(f, '7d')).login).toBe('main')
      f.answerChecks(() => new Response('forbidden', { status: 403 }))
      for (const minute of [6, 7]) {
        offsetMs = minute * 60_000
        expect((await f.attempt()).login).toBe('fallback')
      }
    },
  )

  test.each(
    (['vault', 'local'] as const).flatMap((custody) =>
      (['main-first', 'sticky-balanced'] as const).map(
        (mode) => [custody, mode] as const,
      ),
    ),
  )(
    'a refusal names no reset when the other login only lacks a reading (%s, %s)',
    async (custody, mode) => {
      const f = await limitSetup(mode, {
        local: custody === 'local',
        unread: true,
      })
      f.answerChecks(() => new Response('forbidden', { status: 403 }))
      await served(f, '7d')
      expect((await f.attempt()).refused).toContain(
        'No account can serve this request right now. It is tried again after a short wait.',
      )
      const error = await f.host
        .exchange(false, { ...scope, modelID: FABLE })
        .then(
          () => undefined,
          (reason: unknown) => reason as Error,
        )
      expect(error?.message).toContain('Reset time is unknown.')
      expect(error?.message).toContain(core.UNREAD_ACCOUNT_NOTE)
    },
  )

  test.each(MODES)(
    'a hanging check does not delay a request that another login can serve (%s)',
    async (mode) => {
      const f = await limitSetup(mode)
      const usedUp = (await served(f, '7d')).login
      const other = usedUp === 'main' ? 'fallback' : 'main'
      offsetMs = 6 * 60_000
      f.answerChecks((login, signal) =>
        login === usedUp
          ? new Promise((_, reject) =>
              signal?.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              }),
            )
          : undefined,
      )
      const start = performance.now()
      expect((await f.attempt()).login).toBe(other)
      expect(performance.now() - start).toBeLessThan(5_000)
      const letter = usedUp === 'main' ? 'A' : 'B'
      expect(f.polls.filter((login) => login === letter)).toHaveLength(1)
    },
  )

  type Settings = Parameters<
    Parameters<Setup['fixture']['runtime']['updateSettings']>[0]
  >[0]
  const RULES = {
    floor: (settings: Settings) => ({
      ...settings,
      quota: {
        enabled: true,
        minimumRemaining: { five_hour: 5, seven_day: 5 },
      },
    }),
    killswitch: (settings: Settings) => ({
      ...settings,
      killswitch: { enabled: true },
    }),
  }

  test.each([
    ['an old zero that has reset', true],
    ['floor', true],
    ['killswitch', false],
  ] as const)(
    'sticky-balanced and failing checks: %s',
    async (rule, serves) => {
      const f = await limitSetup('sticky-balanced')
      if (rule in RULES)
        await f.fixture.runtime.updateSettings(
          RULES[rule as keyof typeof RULES],
        )
      expect((await served(f, '7d')).login).toBe('main')
      if (!(rule in RULES)) {
        offsetMs = 60_000
        await f.publish(
          f.idOf('fallback'),
          { '5h': 0 },
          Date.now(),
          Date.now() + 30 * 60_000,
        )
      }
      f.answerChecks(() => new Response('forbidden', { status: 403 }))
      offsetMs = 45 * 60_000
      const { login, refused } = await f.attempt()
      if (serves) expect(login).toBe('fallback')
      else expect(refused).toStartWith('HTTP 429')
    },
  )

  test('a check that ends while routing is asked counts for this request', async () => {
    let left = 0
    const f = await limitSetup('main-first', {
      single: true,
      pollWindow: '7d',
      pollLeft: () => left,
    })
    await f.fixture.runtime.updateSettings(RULES.floor)
    offsetMs = 4 * 60_000
    await served(f, '7d')
    left = 100
    waitRecorder(async () => {
      await Bun.sleep(100)
      return null
    })
    offsetMs = 6 * 60_000
    expect(await f.attempt()).toMatchObject({ login: 'main' })
  })

  test('a refusal-fallback round ends when the replacing model is used up', async () => {
    const opus = 'claude-opus-5-5'
    const f = await limitSetup('main-first', { single: true })
    await served(f, '7d_opus', '0.5', opus)
    expect(f.native.roundTargetAllowed('main', opus)).toBe(true)
    await served(f, '7d_opus', '1.0', opus)
    expect(f.native.roundTargetAllowed('main', opus)).toBe(false)
    expect(f.native.roundTargetAllowed('main', FABLE)).toBe(true)
  })

  test('checks off and still used up: one check per interval, and it stays refused', async () => {
    const f = await limitSetup('main-first', {
      single: true,
      quota: false,
      pollWindow: '7d',
      pollLeft: () => 0,
    })
    await served(f, '7d')
    const { runtime } = f.fixture
    const fetchQuota = spyOn(runtime, 'fetchQuota')
    cleanups.push(() => fetchQuota.mockRestore())
    for (const [minute, checks] of [
      [1, 0],
      [6, 1],
      [9, 1],
      [30, 2],
    ] as const) {
      offsetMs = minute * 60_000
      expect((await f.attempt()).sent).toBeUndefined()
      expect(f.polls).toHaveLength(checks)
    }
    // As a request's own check, it may be answered by the vault's quota monitor.
    expect(fetchQuota).toHaveBeenCalled()
    for (const args of fetchQuota.mock.calls) expect(args[4]).toBe('admission')
  })

  test('steady traffic does not postpone the usage check', async () => {
    // The replies stay just below the limit, so only a check can prove it.
    const f = await limitSetup('main-first', {
      pollWindow: '7d',
      pollLeft: () => 0,
    })
    const log: (string | undefined)[] = []
    for (let minute = 0; minute <= 16; minute += 4) {
      offsetMs = minute * 60_000
      const first = await served(f, '7d', '0.996', 'claude-opus-5-5')
      log.push(first.login)
      await Bun.sleep(20)
    }
    // Checked with the request at minute 8, so the next one moves for good.
    expect(log).toEqual(['main', 'main', 'main', 'fallback', 'fallback'])
    expect(f.polls.filter((login) => login === 'A').length).toBeLessThan(4)
  })

  test('proof that arrives between choosing and sending makes the host choose again', async () => {
    const f = await limitSetup('main-first')
    const input = { ...scope, modelID: FABLE }
    expect(await f.native.chooseAccount(input)).toBe('main')
    await served(f, '7d')
    await expect(
      f.native.authorizeAccount(input, 'main'),
    ).rejects.toMatchObject({
      code: 'ECONNRESET',
      name: 'NativeTransientAccountError',
    })
  })

  test('background work asks the record, also when shared routing names the login', async () => {
    const f = await limitSetup('main-first', { single: true })
    const sent = await served(f, '7d')
    const main = (await f.fixture.runtime.read()).accounts.find(
      (account) => account.id === 'main',
    )
    waitRecorder(() => ({
      account_id: main?.accountIdentity,
      credential_id: main?.credentialId,
    }))
    expect(
      await f.native.chooseAccount({
        ...scope,
        modelID: FABLE,
        sessionID: sent.input.sessionID,
      }),
    ).toBe('main')
    for (const agent of ['cachekeep', 'prime'])
      expect(
        await f.native.authorizeAccount(
          { ...sent.input, modelID: FABLE, agent },
          'main',
        ),
      ).toBeUndefined()
    // The retry with another model after Claude refused the first answer.
    expect(
      await f.native.authorizeAccount(
        {
          ...sent.input,
          modelID: 'claude-opus-5-5',
          extraSend: { kind: 'refusal', credentialId: 'oauth:anthropic' },
        },
        'main',
      ),
    ).toBeUndefined()
    await f.host.observe([contextText('user', LANE_START_TEXT, 'msg_lane')], {
      ...scope,
      sessionID: 'session-lane',
      modelID: FABLE,
    })
    expect((await f.attempt('session-lane')).sent).toBeUndefined()
  })

  test('shared routing may still name the login after a reply at the limit', async () => {
    const f = await limitSetup('main-first')
    let answers = true
    waitRecorder(() =>
      answers
        ? { account_id: identity, credential_id: 'oauth:anthropic' }
        : null,
    )
    await served(f, '7d')
    const routed = await f.attempt('session-routed')
    expect(routed.login).toBe('main')
    // Without a usable answer the local rule applies.
    answers = false
    expect((await f.attempt('session-unrouted')).login).toBe('fallback')
  })

  test('wait_for_reset waits for a used-up limit as for a refused login', async () => {
    const f = await limitSetup('main-first', {
      single: true,
      waitForReset: true,
    })
    await served(f, '5h')
    expect((await f.attempt()).refused).toStartWith('HTTP 429')
    const hold = await f.native.chooseAccount({
      ...scope,
      modelID: FABLE,
      phase: 'retry',
      hostAttempt: 1,
      localLimit: { reason: 'quota-exhausted' },
    } as never)
    expect(hold).toMatchObject({
      waitThenReselect: { kind: 'terminal', delayMs: expect.any(Number) },
    })
  })
})

describe('OC2 shared routing with no routing mode set', () => {
  const main = 'Bearer sk-ant-oat01-oauth:anthropic'
  const work = `${main}:work`
  const workLogin = {
    account_id: fallbackIdentity,
    credential_id: 'oauth:anthropic:work',
  }
  const serve = async (
    host: Awaited<ReturnType<typeof retryHost>>,
    input = scope,
  ) => {
    const request = await host.send(input)
    await host.response(request, 200, input)
    return request.headers.get('authorization')
  }
  /** Routing answers with `answer()`; null stands for no answer in time. */
  const answering = (answer: () => unknown) => {
    const asked: Record<string, unknown>[] = []
    waitRecorder((request) => {
      asked.push(request)
      return answer()
    })
    return asked
  }

  test('a silent answer keeps the session on the login that serves it, also after a restart', async () => {
    const fixture = await vaultWithFallback(false, { mode: 'unset' })
    let silent = false
    answering(() => (silent ? null : workLogin))
    const native = source(fixture.runtime, fixture.paths)
    const host = await retryHost(native)
    expect(await serve(host)).toBe(work)
    silent = true
    expect(await serve(host)).toBe(work)
    // A session that routing never placed still follows the local order.
    expect(await serve(host, { ...scope, sessionID: 'ses_unplaced' })).toBe(
      main,
    )
    await native.close()
    const restarted = await retryHost(
      source(await fixture.reopen(), fixture.paths),
    )
    expect(await serve(restarted)).toBe(work)
  })

  test('a login that can no longer serve gives way to local order, which the session then keeps', async () => {
    const fixture = await vaultWithFallback(false, { mode: 'unset' })
    let silent = false
    answering(() => (silent ? null : workLogin))
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    expect(await serve(host)).toBe(work)
    silent = true
    fixture.setState(workLogin.credential_id, 'needs_reauth')
    await fixture.runtime.vault.refresh()
    expect(await serve(host)).toBe(main)
    fixture.setState(workLogin.credential_id, 'active')
    await fixture.runtime.vault.refresh()
    // Main holds the cache now. In fallback-first, local order names the other.
    await fixture.runtime.updateSettings((settings) => ({
      ...settings,
      routing: { mode: 'fallback-first' },
    }))
    expect(await serve(host)).toBe(main)
  })

  test('a silent answer does not keep a login that refused another chat', async () => {
    const fixture = await vaultWithFallback(false, { mode: 'unset' })
    let silent = false
    answering(() => (silent ? null : workLogin))
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    expect(await serve(host)).toBe(work)
    const other = { ...scope, sessionID: 'ses_other_chat' }
    const refused = await host.send(other)
    expect(refused.headers.get('authorization')).toBe(work)
    await host.response(refused, 429, other, {
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-5h-status': 'rejected',
      'anthropic-ratelimit-unified-5h-reset': String(
        Math.ceil(Date.now() / 1000) + 3600,
      ),
    })
    silent = true
    expect(await serve(host)).toBe(main)
  })

  /** The vault keeps listing `work` but refuses to give out its credential. */
  const withholdWork = (
    fixture: Awaited<ReturnType<typeof vaultWithFallback>>,
    onRefusal?: () => void,
  ) => {
    const get = fixture.client.getScoped
    fixture.client.getScoped = async (input) => {
      if (input.credentialId !== workLogin.credential_id) return get(input)
      onRefusal?.()
      throw new core.NativeCustodyError('unavailable')
    }
    return () => {
      fixture.client.getScoped = get
    }
  }

  test("every message is answered from local order while the vault can't give out the stored login", async () => {
    const fixture = await vaultWithFallback(false, { mode: 'unset' })
    let silent = false
    answering(() => (silent ? null : workLogin))
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    expect(await serve(host)).toBe(work)
    silent = true
    withholdWork(fixture)
    for (let message = 0; message < 3; message++)
      expect(await serve(host)).toBe(main)
  })

  test('a message cancelled while the vault is asked for the stored login ends', async () => {
    const fixture = await vaultWithFallback(false, { mode: 'unset' })
    let silent = false
    answering(() => (silent ? null : workLogin))
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    expect(await serve(host)).toBe(work)
    silent = true
    const abort = new AbortController()
    withholdWork(fixture, () => abort.abort())
    await expect(
      host.send(scope, undefined, undefined, abort.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  test('a title answered on another login does not move the stored login', async () => {
    const fixture = await vaultWithFallback(false, { mode: 'unset' })
    let silent = false
    answering(() => (silent ? null : workLogin))
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    expect(await serve(host)).toBe(work)
    silent = true
    const restore = withholdWork(fixture)
    const title = { ...scope, kind: 'title', agent: 'title' }
    expect(await serve(host, title as unknown as typeof scope)).toBe(main)
    // Storing a login runs beside the request.
    await new Promise((resolve) => setTimeout(resolve, 200))
    restore()
    expect(await serve(host)).toBe(work)
  })

  test('a silent answer does not bring back a login this request removed', async () => {
    const fixture = await vaultWithFallback(false, { mode: 'unset' })
    let silent = false
    answering(() => (silent ? null : workLogin))
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    expect(await serve(host)).toBe(work)
    silent = true
    const refused = await host.send()
    expect(refused.headers.get('authorization')).toBe(work)
    await host.response(refused, 403)
    expect((await host.retry(false)).retry).toBe(true)
    expect(await serve(host)).toBe(main)
  })

  test('an explicit routing refusal is not replaced by the stored login', async () => {
    const fixture = await vaultWithFallback(false, { mode: 'unset' })
    let refuse = false
    answering(() =>
      refuse ? { refused: { code: 'account_limit_exhausted' } } : workLogin,
    )
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    expect(await serve(host)).toBe(work)
    refuse = true
    await expect(host.send()).rejects.toThrow(
      'Shared routing has no account for this request right now.',
    )
  })

  test.each(['answers', 'is silent'] as const)(
    'two 429s that name no limit stay on the login while routing %s, and the third leaves it',
    async (routing) => {
      const fixture = await vaultWithFallback(false, { mode: 'unset' })
      let silent = false
      const asked = answering(() => (silent ? null : workLogin))
      const host = await retryHost(source(fixture.runtime, fixture.paths))
      expect(await serve(host)).toBe(work)
      silent = routing === 'is silent'
      for (const delay of [60_000, 60_000]) {
        const refused = await host.send()
        expect(refused.headers.get('authorization')).toBe(work)
        await host.response(refused, 429)
        expect(await host.retry(false)).toEqual({ retry: true, delay })
      }
      const third = await host.send()
      expect(third.headers.get('authorization')).toBe(work)
      await host.response(third, 429)
      silent = true
      expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })
      expect(JSON.stringify(asked.at(-1))).not.toContain(fallbackIdentity)
      expect(await serve(host)).toBe(main)
    },
  )

  test('without shared routing the local order and the immediate move stay', async () => {
    const fixture = await vaultWithFallback(false, { mode: 'unset' })
    const host = await retryHost(source(fixture.runtime, fixture.paths))
    const refused = await host.send()
    expect(refused.headers.get('authorization')).toBe(main)
    await host.response(refused, 429)
    expect(await host.retry(false)).toEqual({ retry: true, delay: 0 })
    expect(await serve(host)).toBe(work)
    expect(await serve(host)).toBe(main)
  })
})
