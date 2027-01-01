import { afterEach, beforeEach, describe, expect, mock, spyOn } from 'bun:test'
import * as timers from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import {
  custodyTombstoneOAuth,
  NativeCustodyError,
  SELECTION_WAIT_ENDED_MESSAGE,
  sessionCacheActivity,
  tokenFingerprint,
} from '@cortexkit/anthropic-auth-core'
import { ClaustrumCredentialError } from '@cortexkit/claustrum-client'
import { LANE_START_REQUEST_HEADER } from '../lane-start'
import {
  BILLING_REQUEST_KIND_HEADER,
  REQUEST_CLASS_REQUEST_HEADER,
} from '../request-class'
import { ROUTING_HOLD_LIMIT_MS } from '../routing-relay'
import {
  refusalThinkingReply,
  SOURCE_MODEL,
  TARGET_MODEL,
  TARGET_SIGNATURE,
} from './fixtures/refusal-thinking'
import { getPluginTestHandles } from './plugin-test-handles'
import {
  installLoaderSetup,
  useSettingsFile,
} from './support/opencode1-loader-setup'
import {
  bindPoolAccounts,
  createFallbackStorage,
  getPlugin,
  mainOnlyVault,
  syntheticFallbackAccountUuid,
  syntheticMainAccountUuid,
  syntheticMainIdentity,
  useTempAccountFile,
  useVaultAccountFile,
  withNativeAdmission,
} from './support/opencode1-pool-fixture'
import {
  createOpencode1Test,
  createOpencode1TestContext,
  getBodyLifetime,
  installOpencode1TestHooks,
} from './support/opencode1-test-context'
import { extractUrl, MESSAGES_URL } from './test-fetch'

// Hooks have their own deadlines. Allow time for fixture I/O and for teardown
// to join a timed-out body before the next case replaces its mocks.
const FIXTURE_HOOK_TIMEOUT_MS = 30_000
const ctx = createOpencode1TestContext()
installOpencode1TestHooks(ctx, { teardownTimeoutMs: FIXTURE_HOOK_TIMEOUT_MS })
const relayTest = createOpencode1Test(ctx)
const globals = globalThis as Record<symbol, unknown>
const key = Symbol.for('cortexkit.routing')
const SLOW_TEST_MS = 2_000

function createTiming() {
  const start = performance.now()
  let name = 'before the test body'
  let failed = false
  let reported = false
  let asks = 0
  const marks: string[] = []
  const elapsed = () => Math.round(performance.now() - start)
  const report = (reason: string) => {
    reported = true
    console.warn(
      `[OC1 relay timing] ${name} (${reason}, ${elapsed()} ms): ${marks.join(', ')}`,
    )
  }
  // Report the outstanding phase even if the body or teardown never settles.
  const alarm = setTimeout(() => report('still running'), SLOW_TEST_MS)
  alarm.unref()
  return {
    mark(phase: string) {
      marks.push(`${elapsed()} ms ${phase}`)
    },
    nextAsk() {
      return ++asks
    },
    async run(nameOfTest: string, body: () => unknown) {
      name = nameOfTest
      this.mark('body start')
      try {
        await body()
      } catch (error) {
        failed = true
        this.mark('body failed')
        throw error
      } finally {
        this.mark('body end; teardown starts')
      }
    },
    finish() {
      clearTimeout(alarm)
      this.mark('teardown end')
      if (failed || reported || elapsed() >= SLOW_TEST_MS)
        report(failed ? 'failed' : 'slow')
    },
  }
}

let timing: ReturnType<typeof createTiming> | undefined

function test(name: string, body: () => unknown) {
  relayTest(name, () => timing!.run(name, body))
}
test.each =
  <T>(rows: readonly T[]) =>
  (name: string, body: (row: T) => unknown) =>
    relayTest.each(rows)(name, (row) =>
      timing!.run(name.replace('%s', String(row)), () => body(row)),
    )

function setRouting<Handle extends object>(
  accessor: (sessionId: string) => Handle,
) {
  const trace = timing!
  globals[key] = (sessionId: string) => {
    const handle = accessor(sessionId)
    if (!('accountFor' in handle) || typeof handle.accountFor !== 'function')
      return handle
    const accountFor = handle.accountFor
    return {
      ...handle,
      async accountFor(...args: unknown[]) {
        const ask = trace.nextAsk()
        trace.mark(`routing ask ${ask} start`)
        try {
          return await Reflect.apply(accountFor, handle, args)
        } finally {
          trace.mark(`routing ask ${ask} end`)
        }
      },
    }
  }
}
afterEach(() => {
  delete globals[key]
  sessionCacheActivity.forget('ses_relay_oc1_warm_retry')
  timing?.finish()
  timing = undefined
})

describe('OC1 shared routing relay', () => {
  beforeEach(() => {
    timing = createTiming()
    timing.mark('setup start')
  })
  // Each case installs its own pool before loading the plugin.
  installLoaderSetup(ctx, {
    migrateEmptyPool: false,
    teardownTimeoutMs: FIXTURE_HOOK_TIMEOUT_MS,
  })
  beforeEach(() => timing?.mark('setup complete (no empty pool migration)'))

  async function fixture(
    mode = 'normal',
    responseFor?: () => Response | Promise<Response>,
    modelId?: string,
    routingMode:
      | 'sticky-balanced'
      | 'main-first'
      | 'fallback-first' = 'sticky-balanced',
    relay = false,
    sessionId = 'ses_relay_oc1',
    orderedQuota?: {
      evidence: 'poll' | 'rounded headers' | 'past reset' | 'stale poll'
      second?: 'healthy' | 'blocked'
    },
  ) {
    const trace = timing!
    const now = Date.now()
    const paidBackup = mode.startsWith('paid backup')
    const mainExhausted = paidBackup && mode !== 'paid backup'
    const mainKilled =
      mode === 'blocked' || mode === 'three accounts with killswitch'
    const providerWait =
      mode === 'provider wait' ||
      mode === 'three accounts with provider wait' ||
      mode === 'paid backup after OAuth with provider wait'
    const paidAccount = {
      id: 'paid',
      type: 'api' as const,
      apiKey: 'paid-key',
      baseURL: 'https://paid.example.test',
      authHeader: 'authorization-bearer' as const,
    }
    const quota = (remaining: number, fable = 100) => ({
      checkedAt: now,
      five_hour: {
        usedPercent: 100 - remaining,
        remainingPercent: remaining,
        checkedAt: now,
      },
      seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt: now },
      scoped:
        mode === 'fable-without-poll'
          ? []
          : [
              {
                id: `claude-weekly-scoped-${modelId ?? 'fable'}`,
                title: 'Fable only',
                modelName: 'Fable',
                ...(modelId ? { modelId } : {}),
                usedPercent: 100 - fable,
                remainingPercent: fable,
                checkedAt: now,
              },
            ],
    })
    /** The included limit is used up, and the extra budget still has room. */
    const onExtraUsage = (reading: ReturnType<typeof quota>) => ({
      ...reading,
      source: 'poll' as const,
      five_hour: {
        ...reading.five_hour,
        resetsAt: new Date(now + 3600_000).toISOString(),
      },
      extraUsage: {
        used: { currency: 'USD', exponent: 2, amountMinor: 100 },
        limit: { currency: 'USD', exponent: 2, amountMinor: 1000 },
        exhausted: false,
      },
    })
    const orderedFallbackQuota = () => {
      const checkedAt =
        orderedQuota?.evidence === 'stale poll' ? now - 3600_000 : now
      return {
        ...quota(0),
        source:
          orderedQuota?.evidence === 'rounded headers'
            ? ('headers' as const)
            : ('poll' as const),
        checkedAt,
        five_hour: {
          ...quota(0).five_hour,
          checkedAt,
          resetsAt: new Date(
            now +
              (orderedQuota?.evidence === 'past reset' ? -60_000 : 3600_000),
          ).toISOString(),
        },
        seven_day: { ...quota(0).seven_day, checkedAt },
        scoped: [],
      }
    }
    trace.mark('pool install (migration) start')
    await useTempAccountFile(
      ctx,
      bindPoolAccounts(
        createFallbackStorage({
          routing: { mode: routingMode },
          ...((mode === 'overloaded' ||
            mode.startsWith('three accounts with') ||
            mode === 'paid backup after OAuth with provider wait') && {
            fallbackOn: [429, 503],
          }),
          ...(relay && {
            relay: {
              enabled: true,
              url: 'https://relay.example.test',
              token: 'relay-token',
              fallbackToDirect: false,
              transport: 'http',
            },
          }),
          quota: {
            enabled: true,
            checkIntervalMinutes: 5,
            minimumRemaining: {
              five_hour: orderedQuota ? 0 : mode === 'refusal floor' ? 20 : 1,
              seven_day: 1,
            },
            failClosedOnUnknownQuota: true,
            mainQuota: {
              ...quota(
                mainExhausted ? 0 : mainKilled ? 10 : 100,
                mode === 'reserve' ? 0 : 100,
              ),
              ...(mode === 'extra usage' && onExtraUsage(quota(0))),
              ...((mode === 'paid backup without provider wait' ||
                mode === 'paid backup before OAuth') && {
                source: 'headers' as const,
                fieldSources: { five_hour: 'poll' as const },
              }),
            },
            mainQuotaCheckedAt: now,
            mainQuotaToken: tokenFingerprint('sk-ant-oat01-main-access'),
            ...(providerWait && {
              mainLastQuotaApiError: {
                message: 'usage wait',
                checkedAt: now,
                nextRetryAt: now + 60_000,
                accountIdentity: syntheticMainAccountUuid,
              },
            }),
            ...(mode === 'refresh cadence' && { refreshEveryNRequests: 1 }),
          },
          ...(mode === 'floor' || mainKilled
            ? {
                killswitch: {
                  enabled: true,
                  main: { five_hour: 20 },
                  ...(orderedQuota && {
                    accounts: {
                      'fallback-1': { five_hour: 0 },
                      'fallback-2': { five_hour: 0 },
                    },
                  }),
                },
              }
            : {}),
          accounts:
            paidBackup && !mode.includes('OAuth')
              ? [paidAccount]
              : [
                  ...(mode === 'paid backup before OAuth' ? [paidAccount] : []),
                  {
                    id: 'fallback-1',
                    type: 'oauth',
                    access: 'sk-ant-oat01-fallback-access',
                    refresh: 'fallback-refresh',
                    expires: now + 3600_000,
                    quota: orderedQuota
                      ? orderedFallbackQuota()
                      : mode === 'unknown quota'
                        ? undefined
                        : quota(
                            ['floor', 'blocked', 'refusal floor'].includes(mode)
                              ? 10
                              : 80,
                          ),
                    ...(mode === 'signed out'
                      ? {
                          lastRefreshError: {
                            message: 'sign in required',
                            checkedAt: now,
                            permanent: true,
                          },
                        }
                      : {}),
                  },
                  ...(mode.startsWith('three accounts') || orderedQuota?.second
                    ? [
                        {
                          id: 'fallback-2',
                          type: 'oauth' as const,
                          access: 'sk-ant-oat01-third-access',
                          refresh: 'third-refresh',
                          expires: now + 3600_000,
                          quota:
                            orderedQuota?.second === 'blocked'
                              ? orderedFallbackQuota()
                              : quota(
                                  mode === 'three accounts for warm retry'
                                    ? 50
                                    : 80,
                                ),
                        },
                      ]
                    : []),
                  ...(mode === 'paid backup after OAuth with provider wait'
                    ? [paidAccount]
                    : []),
                ],
        }),
      ),
    )
    if (mode === 'extra usage')
      await useSettingsFile(ctx, {
        schema_version: 1,
        use_extra_usage: true,
        routing_mode: routingMode,
        quota_enabled: 'on',
      })
    trace.mark('pool install (migration) end')
    const sends: string[] = []
    const bodies: string[] = []
    function sendResponse() {
      const send = sends.length
      trace.mark(`messages send ${send} start`)
      try {
        return responseFor ? Promise.resolve(responseFor()) : undefined
      } finally {
        trace.mark(`messages send ${send} end`)
      }
    }
    globalThis.fetch = mock(
      withNativeAdmission(ctx, (input: any, init: any) => {
        if (extractUrl(input).startsWith('https://relay.example.test')) {
          const envelope = JSON.parse(String(init.body))
          bodies.push(envelope.body)
          sends.push(
            new Headers(envelope.upstream.headers).get('authorization') ?? '',
          )
          const response = sendResponse()
          if (response) return response
        }
        if (
          orderedQuota &&
          extractUrl(input).includes('/api/oauth/usage') &&
          !new Headers(init?.headers).get('authorization')?.includes('main')
        )
          return Promise.resolve(new Response('{}', { status: 503 }))
        if (extractUrl(input).includes('/api/oauth/usage')) {
          trace.mark('quota poll answered')
          return Promise.resolve(
            new Response(
              JSON.stringify(
                mode === 'unknown quota' &&
                  new Headers(init?.headers)
                    .get('authorization')
                    ?.includes('fallback')
                  ? {}
                  : {
                      five_hour: {
                        utilization:
                          paidBackup || mode === 'extra usage' ? 100 : 0,
                        ...((paidBackup || mode === 'extra usage') && {
                          resets_at: new Date(now + 3600_000).toISOString(),
                        }),
                      },
                      seven_day: { utilization: 0 },
                      ...(mode === 'extra usage' && {
                        extra_usage: {
                          is_enabled: true,
                          used_credits: 1,
                          monthly_limit: 10,
                        },
                      }),
                    },
              ),
            ),
          )
        }
        if (extractUrl(input).includes('/v1/messages')) {
          sends.push(new Headers(init?.headers).get('authorization') ?? '')
          bodies.push(
            new Headers(init?.headers).get('content-encoding') === 'gzip'
              ? gunzipSync(init.body).toString()
              : String(init.body),
          )
          const response = sendResponse()
          if (response) return response
        }
        return Promise.resolve(
          new Response('ok', {
            headers: {
              'Anthropic-RateLimit-Future': 'all',
              'request-id': 'private',
            },
          }),
        )
      }),
    ) as unknown as typeof fetch
    trace.mark('plugin creation start')
    const plugin = await getPlugin(ctx, undefined, undefined, {
      nativeLocal: {
        onLockEvent: ({ type, name, detached }) =>
          trace.mark(`lock ${name} ${type}${detached ? ' (background)' : ''}`),
      },
    })
    trace.mark('plugin creation end; loader start')
    const handles = getPluginTestHandles(plugin)
    // Disposing the plugin stops future refreshes but does not join the
    // startup refresh. Finish it before restoring this case's fetch and pool.
    getBodyLifetime(ctx).trackDetached(handles.fallbackRefreshReady)
    const loader = (await plugin.auth!.loader!(
      async () => ({
        type: 'oauth',
        access: 'sk-ant-oat01-main-access',
        refresh: 'main-refresh',
        expires: now + 100_000,
      }),
      { models: {} } as any,
    )) as any
    trace.mark('loader end')
    let requests = 0
    const send = async (
      payload?: Record<string, unknown> | ReadableStream<Uint8Array>,
      headers?: Record<string, string>,
      signal?: AbortSignal,
    ): Promise<Response> => {
      const request = ++requests
      trace.mark(`request ${request} start`)
      try {
        return await loader.fetch(MESSAGES_URL, {
          method: 'POST',
          signal,
          headers: { 'x-session-affinity': sessionId, ...headers },
          body:
            payload instanceof ReadableStream
              ? payload
              : JSON.stringify(
                  payload ?? {
                    model: mode.startsWith('fable')
                      ? 'claude-fable-5'
                      : mode === 'reserve'
                        ? 'claude-opus-4-8'
                        : 'claude-sonnet-5',
                    messages: [{ role: 'user', content: 'hello' }],
                    max_tokens: 10,
                  },
                ),
        })
      } finally {
        trace.mark(`request ${request} end`)
      }
    }
    return {
      sends,
      send,
      bodies,
      ...handles,
    }
  }

  const mainBearer = 'Bearer sk-ant-oat01-main-access'
  const fallbackBearer = 'Bearer sk-ant-oat01-fallback-access'
  const healthyFallbackBearer = 'Bearer sk-ant-oat01-third-access'

  test('OC1 stops a selection wait that wakes after the request deadline', async () => {
    const f = await fixture()
    let now = Date.now()
    let asks = 0
    const date = spyOn(Date, 'now').mockImplementation(() => now)
    const realSleep = timers.setTimeout
    const sleep = spyOn(timers, 'setTimeout').mockImplementation(
      <T>(
        ms?: number,
        value?: T,
        options?: Parameters<typeof realSleep>[2],
      ) => {
        if (ms !== 1_000 || asks !== 1) return realSleep<T>(ms, value, options)
        now += 240_001
        return realSleep<T>(0, value, options)
      },
    )
    setRouting(() => ({
      accountFor: async () => {
        if (++asks === 1)
          return {
            refused: {
              code: 'account_selection_refused',
              routing_code: 'account_selection_unavailable',
              retry_after_secs: 1,
            },
          }
        // If a second ask escapes the deadline, restore the credential clock
        // so the test fails on the extra ask, not on token expiry.
        date.mockRestore()
        return { account_id: syntheticMainAccountUuid, credential_id: 'local' }
      },
    }))
    try {
      const response = await f.send()
      expect(asks).toBe(1)
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({
        error: { message: SELECTION_WAIT_ENDED_MESSAGE },
      })
      expect(f.sends).toEqual([])
    } finally {
      sleep.mockRestore()
      date.mockRestore()
    }
  })

  test('OC1 marks both initial and held-account asks for a main step', async () => {
    const f = await fixture()
    const asks: Record<string, unknown>[] = []
    setRouting(() => ({
      accountFor: async (request: Record<string, unknown>) => {
        asks.push(request)
        return { account_id: syntheticMainAccountUuid, credential_id: 'local' }
      },
    }))

    expect(await (await f.send()).text()).toBe('ok')
    expect(await (await f.send()).text()).toBe('ok')
    expect(asks).toHaveLength(2)
    expect(asks[0]).toMatchObject({ waits_for_selection: true, step: 'main' })
    expect(asks[1]).toMatchObject({ step: 'main' })
    expect(asks[1]).not.toHaveProperty('waits_for_selection')
    expect(f.sends).toEqual([mainBearer, mainBearer])
  })

  test.each(['auxiliary', 'title', 'compaction', 'lane start'])(
    'OC1 leaves %s asks unmarked',
    async (kind) => {
      const f = await fixture()
      const asks: Record<string, unknown>[] = []
      setRouting(() => ({
        accountFor: async (request: Record<string, unknown>) => {
          asks.push(request)
          return {
            account_id: syntheticMainAccountUuid,
            credential_id: 'local',
          }
        },
      }))
      const headers: Record<string, string> =
        kind === 'auxiliary'
          ? { [REQUEST_CLASS_REQUEST_HEADER]: 'auxiliary' }
          : kind === 'lane start'
            ? { [LANE_START_REQUEST_HEADER]: '1' }
            : { [BILLING_REQUEST_KIND_HEADER]: kind }
      expect(await (await f.send(undefined, headers)).text()).toBe('ok')
      expect(asks).toHaveLength(1)
      expect(asks[0]).not.toHaveProperty('step')
    },
  )

  for (const mode of ['main-first', 'fallback-first'] as const) {
    test.each(['poll', 'rounded headers', 'past reset', 'stale poll'] as const)(
      `OC1 ${mode} ordered fallback uses confirmed provider quota only (%s)`,
      async (evidence) => {
        let sends = 0
        const f = await fixture(
          'normal',
          () =>
            mode === 'main-first' && sends++ === 0
              ? new Response('main refused', { status: 403 })
              : new Response('served'),
          undefined,
          mode,
          false,
          `ses_oc1_ordered_${mode}_${evidence.replaceAll(' ', '-')}`,
          { evidence, second: 'healthy' },
        )
        expect(await (await f.send()).text()).toBe('served')
        expect(f.sends).toEqual([
          ...(mode === 'main-first' ? [mainBearer] : []),
          // An old check still counts until its reset or a newer check.
          evidence === 'poll' || evidence === 'stale poll'
            ? healthyFallbackBearer
            : fallbackBearer,
        ])
      },
    )
  }

  test('OC1 ordered quota stop names the provider limit once without sending', async () => {
    const f = await fixture(
      'blocked',
      undefined,
      undefined,
      'main-first',
      false,
      undefined,
      { evidence: 'poll', second: 'blocked' },
    )
    const response = await f.send()
    expect(f.sends).toEqual([])
    const { error } = (await response.json()) as { error: { message: string } }
    expect(error.message).toContain('Killswitch')
    expect(error.message).toContain(
      'Provider limits on other accounts (quota settings cannot raise these): 5-hour.',
    )
  })

  test('OC1 ordered routing keeps the upstream main refusal when the fallbacks are provider-blocked', async () => {
    const f = await fixture(
      'normal',
      () =>
        new Response('upstream main refusal', {
          status: 429,
          headers: { 'retry-after': '17' },
        }),
      undefined,
      'main-first',
      false,
      undefined,
      { evidence: 'poll', second: 'blocked' },
    )
    const response = await f.send()
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('17')
    expect(await response.text()).toBe('upstream main refusal')
    expect(f.sends).toEqual([mainBearer])
  })

  test('OC1 ordered fallback uses raw quota refusal headers on a revisit', async () => {
    let sends = 0
    const f = await fixture(
      'normal',
      () =>
        sends++ === 0
          ? new Response('fallback refused', {
              status: 429,
              headers: {
                'anthropic-ratelimit-unified-5h-status': 'rejected',
                'anthropic-ratelimit-unified-5h-reset': String(
                  Math.ceil(Date.now() / 1000) + 3600,
                ),
              },
            })
          : new Response('upstream main refusal', { status: 403 }),
      undefined,
      'fallback-first',
      false,
      undefined,
      { evidence: 'rounded headers' },
    )
    expect(await (await f.send()).text()).toBe('upstream main refusal')
    expect(f.sends).toEqual([fallbackBearer, mainBearer])
  })

  test.each(['sticky-balanced', 'main-first'] as const)(
    'OC1 %s scoped Fable retry prefers the last accepted cache account',
    async (mode) => {
      let sends = 0
      const reply = {
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }
      const f = await fixture(
        'three accounts for warm retry',
        () =>
          ++sends === 2
            ? new Response('limited', {
                status: 429,
                headers: {
                  'anthropic-ratelimit-unified-7d-utilization': '0.64',
                  'anthropic-ratelimit-unified-7d_fable-utilization': '1',
                  'anthropic-ratelimit-unified-7d_fable-reset': String(
                    Math.floor(Date.now() / 1000) + 86_400,
                  ),
                },
              })
            : Response.json(reply),
        undefined,
        mode,
        false,
        'ses_relay_oc1_warm_retry',
      )
      let accountId = syntheticFallbackAccountUuid(1)
      let asks = 0
      setRouting(() => ({
        // Silent after the refusal, so the local order chooses the retry.
        accountFor: async () =>
          ++asks > 2 ? null : { account_id: accountId, credential_id: 'local' },
      }))
      const payload = {
        model: 'claude-fable-5-2',
        messages: [{ role: 'user', content: 'hello' }],
        max_tokens: 10,
      }
      expect(await (await f.send(payload)).json()).toEqual(reply)
      expect(f.sends).toEqual(['Bearer sk-ant-oat01-third-access'])
      accountId = syntheticMainAccountUuid
      if (mode === 'main-first') delete globals[key]
      expect(await (await f.send(payload)).json()).toEqual(reply)
      expect(f.sends).toEqual([
        'Bearer sk-ant-oat01-third-access',
        'Bearer sk-ant-oat01-main-access',
        'Bearer sk-ant-oat01-third-access',
      ])
    },
  )

  test('OC1 OAuth sends runner notes from its session handle in the final signed body', async () => {
    const f = await fixture()
    const reports: unknown[] = []
    setRouting((sessionId: string) => {
      expect(sessionId).toBe('ses_relay_oc1')
      return {
        turn_notes: () => [
          { after_tool_use_id: 'runner-call', text: 'Runner reminder' },
        ],
        report: (payload: unknown) => reports.push(payload),
      }
    })
    let sent: any
    let sentHeaders = new Headers()
    const fetchImpl = globalThis.fetch
    globalThis.fetch = mock(async (input: any, init: any) => {
      if (extractUrl(input).includes('/v1/messages')) {
        sentHeaders = new Headers(init.headers)
        const text =
          sentHeaders.get('content-encoding') === 'gzip'
            ? gunzipSync(init.body).toString()
            : typeof init.body === 'string'
              ? init.body
              : Buffer.from(init.body).toString()
        sent = JSON.parse(text)
      }
      return fetchImpl(input, init)
    }) as unknown as typeof fetch
    await (
      await f.send({
        model: 'claude-opus-5-5',
        max_tokens: 10,
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'runner-call', name: 'board', input: {} },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'runner-call',
                content: 'Done',
              },
            ],
          },
        ],
      })
    ).text()
    expect(sent.messages.at(-1)).toEqual({
      role: 'system',
      clear_at: 'next_user_message',
      content: 'Runner reminder',
    })
    expect(sentHeaders.get('anthropic-beta')?.split(',')).toContain(
      'mid-conversation-system-clear-at-2026-08-21',
    )
    expect(reports).toContainEqual({
      kind: 'turn_notes_supported',
      model: 'claude-opus-5-5',
      supported: true,
    })
  })

  test('accepts advice installed after load, pins it and reports only safe headers', async () => {
    const f = await fixture()
    // Establish a different sticky assignment before the runner asks to move it.
    await (await f.send()).text()
    expect(f.sends.at(-1)).toBe('Bearer sk-ant-oat01-main-access')
    const reports: Record<string, unknown>[] = []
    const bills: Record<string, unknown>[] = []
    const billed = Promise.withResolvers<void>()
    const asks: Record<string, unknown>[] = []
    let answer: unknown = {
      account_id: syntheticFallbackAccountUuid(0),
      credential_id: 'local',
      paid_credits: true,
    }
    setRouting(() => ({
      accountFor: async (ask: Record<string, unknown>) => {
        asks.push(ask)
        return answer
      },
      report: (value: Record<string, unknown>) => {
        if (value.kind === 'billing') {
          bills.push(value)
          if (bills.length === 2) billed.resolve()
        } else reports.push(value)
        throw new Error('report failure cannot fail the request')
      },
    }))
    await (await f.send()).text()
    expect(f.sends.at(-1)).toBe('Bearer sk-ant-oat01-fallback-access')
    const touch = expect.objectContaining({
      kind: 'cache_touch',
      source: 'response',
    })
    const served = {
      account_id: syntheticFallbackAccountUuid(0),
      outcome: 'served',
      headers: { 'anthropic-ratelimit-future': 'all' },
      started_at_ms: expect.any(Number),
    }
    const answered = { ...served, request_id: expect.any(String) }
    expect(reports).toEqual([touch, answered])
    answer = null
    await (await f.send()).text()
    expect(f.sends.at(-1)).toBe('Bearer sk-ant-oat01-fallback-access')
    expect(reports).toEqual([touch, answered, touch, served])
    expect(asks).toHaveLength(2)
    for (const ask of asks) expect(ask).not.toHaveProperty('paid_credits')
    await billed.promise
    expect(bills).toHaveLength(2)
    for (const bill of bills) expect(bill).not.toHaveProperty('paid_credits')
  })

  for (const [mode, accountId, token] of [
    ['main-first', syntheticFallbackAccountUuid(0), 'fallback'],
    ['fallback-first', syntheticMainAccountUuid, 'main'],
  ] as const) {
    test(`${mode} honors the shared login choice ahead of local order`, async () => {
      const f = await fixture('normal', undefined, undefined, mode)
      const accountFor = mock(async () => ({
        account_id: accountId,
        credential_id: 'local',
      }))
      setRouting(() => ({ accountFor }))
      await (await f.send()).text()
      expect(accountFor).toHaveBeenCalledTimes(1)
      expect(f.sends).toEqual([`Bearer sk-ant-oat01-${token}-access`])
    })
  }

  test('OC1 main-first stays on the serving login while routing is silent, and follows a login that takes over', async () => {
    let status = 200
    const f = await fixture(
      'normal',
      () => new Response('ok', { status }),
      undefined,
      'main-first',
    )
    const session = 'ses_relay_oc1'
    // Where a keep-warm expects the session to be.
    const warmsOn = () =>
      Reflect.get(f.cacheKeepManager, 'options').peekRoutingAccount(
        {},
        { sessionId: session, modelId: 'claude-sonnet-5' },
      )
    let answer: unknown = {
      account_id: syntheticFallbackAccountUuid(0),
      credential_id: 'local',
    }
    setRouting(() => ({ accountFor: async () => answer }))
    await (await f.send()).text()
    expect(f.sends).toEqual([fallbackBearer])
    expect(warmsOn()).toBe('fallback-1')
    answer = null
    await (await f.send()).text()
    expect(f.sends).toEqual([fallbackBearer, fallbackBearer])
    // A session that routing never placed still follows the local order.
    await (await f.send(undefined, { 'x-session-affinity': 'ses_new' })).text()
    expect(f.sends.at(-1)).toBe(mainBearer)
    // The login refuses this request, so the local order takes over.
    status = 403
    const pending = f.send()
    while (f.sends.length < 4) await timers.setTimeout(5)
    status = 200
    await (await pending).text()
    expect(f.sends.slice(3)).toEqual([fallbackBearer, mainBearer])
    while (warmsOn() !== 'main') await timers.setTimeout(5)
    await (await f.send()).text()
    expect(f.sends.at(-1)).toBe(mainBearer)
  })

  test('OC1 leaves a login that refused another chat when routing is silent', async () => {
    const fallback = {
      account_id: syntheticFallbackAccountUuid(0),
      credential_id: 'local',
    }
    let limited = false
    let answer: unknown = fallback
    const f = await fixture(
      'normal',
      () => {
        if (!limited) return new Response('ok')
        // One refusal, and routing is silent from here on. Until then it names
        // this login, and a login that it names again is used at once.
        limited = false
        answer = null
        return new Response('limited', {
          status: 429,
          headers: {
            'anthropic-ratelimit-unified-status': 'rejected',
            'anthropic-ratelimit-unified-5h-status': 'rejected',
            'anthropic-ratelimit-unified-5h-reset': String(
              Math.ceil(Date.now() / 1000) + 3600,
            ),
          },
        })
      },
      undefined,
      'main-first',
    )
    setRouting(() => ({ accountFor: async () => answer }))
    await (await f.send()).text()
    limited = true
    const other = f.send(undefined, { 'x-session-affinity': 'ses_other' })
    expect(await (await other).text()).toBe('ok')
    expect(f.sends).toEqual([fallbackBearer, fallbackBearer, mainBearer])
    const reply = await f.send()
    expect(reply.status).toBe(200)
    expect(await reply.text()).toBe('ok')
    expect(f.sends.slice(3)).toEqual([mainBearer])
  })

  test('ordered routing overrides main advice before acquiring its bearer during a provider wait', async () => {
    const f = await fixture(
      'provider wait',
      undefined,
      undefined,
      'fallback-first',
    )
    const authorizeLocal = spyOn(f.nativeAccounts, 'authorizeLocal')
    setRouting(() => ({
      accountFor: async () => ({
        account_id: syntheticMainAccountUuid,
        credential_id: 'local',
      }),
    }))
    try {
      expect(await (await f.send()).text()).toBe('ok')
      expect(f.sends).toEqual(['Bearer sk-ant-oat01-fallback-access'])
      expect(authorizeLocal.mock.calls.map(([id]) => id)).not.toContain('main')
    } finally {
      authorizeLocal.mockRestore()
    }
  })

  test('ordered routing tries a healthy login when the advised credential cannot refresh', async () => {
    const f = await fixture('normal', undefined, undefined, 'main-first')
    const authorize = f.nativeAccounts.authorizeLocal.bind(f.nativeAccounts)
    const authorizeLocal = spyOn(
      f.nativeAccounts,
      'authorizeLocal',
    ).mockImplementation(async (id, options) =>
      id === 'fallback-1'
        ? {
            status: 'failed',
            failure: {
              kind: 'provider',
              classification: 'invalid-grant',
              status: 400,
            },
            persisted: true,
            reconciliationFailed: false,
          }
        : authorize(id, options),
    )
    setRouting(() => ({
      accountFor: async () => ({
        account_id: syntheticFallbackAccountUuid(0),
        credential_id: 'local',
      }),
    }))
    try {
      expect(await (await f.send()).text()).toBe('ok')
      expect(authorizeLocal).toHaveBeenCalledWith(
        'fallback-1',
        expect.objectContaining({ intent: 'serve' }),
      )
      expect(f.sends).toEqual(['Bearer sk-ant-oat01-main-access'])
    } finally {
      authorizeLocal.mockRestore()
    }
  })

  for (const mode of ['sticky-balanced', 'main-first'] as const) {
    test(`${mode} tries another login when the advised account changes during authorization`, async () => {
      const f = await fixture('normal', undefined, undefined, mode)
      const read = f.nativeAccounts.read.bind(f.nativeAccounts)
      const authorize = f.nativeAccounts.authorizeLocal.bind(f.nativeAccounts)
      let advised = false
      let removeFromNextRead = false
      const readSpy = spyOn(f.nativeAccounts, 'read').mockImplementation(
        async (...args) => {
          const remove = removeFromNextRead
          removeFromNextRead = false
          const snapshot = await read(...args)
          return remove
            ? {
                ...snapshot,
                accounts: snapshot.accounts.filter(
                  (row) => row.id !== 'fallback-1',
                ),
              }
            : snapshot
        },
      )
      const authorizeSpy = spyOn(
        f.nativeAccounts,
        'authorizeLocal',
      ).mockImplementation(async (id, options) => {
        const authorization = await authorize(id, options)
        if (advised && id === 'fallback-1' && options?.intent === 'serve')
          removeFromNextRead = true
        return authorization
      })
      setRouting(() => ({
        accountFor: async () => {
          advised = true
          return {
            account_id: syntheticFallbackAccountUuid(0),
            credential_id: 'local',
          }
        },
      }))
      try {
        expect(await (await f.send()).text()).toBe('ok')
        expect(f.sends).toEqual(['Bearer sk-ant-oat01-main-access'])
      } finally {
        readSpy.mockRestore()
        authorizeSpy.mockRestore()
      }
    })
  }

  for (const [status, mode] of [
    [429, 'main-first'],
    [503, 'main-first'],
    [429, 'fallback-first'],
  ] as const) {
    test(`${mode} returns the fallback ${status} if the next advised credential fails`, async () => {
      const upstream = new Response('fallback refused', { status })
      const cancel = spyOn(upstream.body!, 'cancel')
      const f = await fixture('overloaded', () => upstream, undefined, mode)
      const authorize = f.nativeAccounts.authorizeLocal.bind(f.nativeAccounts)
      let asks = 0
      const authorizeSpy = spyOn(
        f.nativeAccounts,
        'authorizeLocal',
      ).mockImplementation(async (id, options) =>
        id === 'main' && asks >= 2
          ? { status: 'refused', reason: 'not-active', persisted: false }
          : authorize(id, options),
      )
      setRouting(() => ({
        accountFor: async () => {
          const first = ++asks === 1
          if (first && mode === 'fallback-first') return null
          return {
            account_id: first
              ? syntheticFallbackAccountUuid(0)
              : syntheticMainAccountUuid,
            credential_id: 'local',
          }
        },
      }))
      try {
        const response = await f.send()
        expect(response.status).toBe(status)
        expect(await response.text()).toBe('fallback refused')
        expect(cancel).not.toHaveBeenCalled()
        expect(asks).toBe(2)
        expect(f.sends).toEqual(['Bearer sk-ant-oat01-fallback-access'])
      } finally {
        authorizeSpy.mockRestore()
        cancel.mockRestore()
      }
    })
  }

  test.each(['provider wait', 'killswitch', 'fail closed', 'refresh throw'])(
    'ordered routing settles a kept fallback refusal on %s',
    async (terminal) => {
      const upstream = new Response('fallback refused', { status: 503 })
      const cancel = spyOn(upstream.body!, 'cancel')
      const f = await fixture(
        terminal === 'provider wait'
          ? 'three accounts with provider wait'
          : terminal === 'killswitch'
            ? 'three accounts with killswitch'
            : 'three accounts with overload',
        () => upstream,
        undefined,
        'main-first',
      )
      let asks = 0
      const authorize = f.nativeAccounts.authorizeLocal.bind(f.nativeAccounts)
      const authorizeSpy = spyOn(
        f.nativeAccounts,
        'authorizeLocal',
      ).mockImplementation(async (id, options) => {
        if (id === 'fallback-2')
          return { status: 'refused', reason: 'not-active', persisted: false }
        if (id === 'main' && asks >= 2 && terminal === 'refresh throw')
          throw new Error('primary refresh failed')
        return authorize(id, options)
      })
      setRouting(() => ({
        accountFor: async () => ({
          account_id: syntheticFallbackAccountUuid(++asks === 1 ? 0 : 1),
          credential_id: 'local',
        }),
      }))
      const getMain = f.quotaManager.getMain.bind(f.quotaManager)
      const mainQuota = spyOn(f.quotaManager, 'getMain').mockImplementation(
        (...args) =>
          terminal === 'fail closed' && asks >= 2 ? null : getMain(...args),
      )
      const backedOff = spyOn(f.quotaManager, 'isBackedOff').mockReturnValue(
        terminal === 'fail closed',
      )
      const quotaPoll = spyOn(f.quotaManager, 'refreshMain')
      if (terminal === 'fail closed') quotaPoll.mockResolvedValue({})
      try {
        if (terminal === 'refresh throw') {
          await expect(f.send()).rejects.toThrow('primary refresh failed')
          expect(cancel).toHaveBeenCalledTimes(1)
        } else {
          const response = await f.send()
          expect(response.status).toBe(503)
          expect(await response.text()).toBe('fallback refused')
          expect(cancel).not.toHaveBeenCalled()
        }
        expect(asks).toBe(2)
        expect(f.sends).toEqual(['Bearer sk-ant-oat01-fallback-access'])
      } finally {
        authorizeSpy.mockRestore()
        mainQuota.mockRestore()
        backedOff.mockRestore()
        quotaPoll.mockRestore()
        cancel.mockRestore()
      }
    },
  )

  test('ordered routing leaves the last refusal readable when later paid advice skips a key', async () => {
    const upstream = new Response('fallback refused', { status: 503 })
    const cancel = spyOn(upstream.body!, 'cancel')
    const f = await fixture(
      'paid backup after OAuth with provider wait',
      () => upstream,
      undefined,
      'main-first',
    )
    let asks = 0
    setRouting(() => ({
      accountFor: async () =>
        ++asks === 1
          ? null
          : { account_id: syntheticMainAccountUuid, credential_id: 'local' },
    }))
    try {
      const response = await f.send()
      expect(response.status).toBe(503)
      expect(await response.text()).toBe('fallback refused')
      expect(cancel).not.toHaveBeenCalled()
      expect(asks).toBe(2)
      expect(f.sends).toEqual(['Bearer sk-ant-oat01-fallback-access'])
    } finally {
      cancel.mockRestore()
    }
  })

  test('ordered routing can still return its primary refusal after the advised fallback refuses', async () => {
    const main = new Response('primary refused', { status: 403 })
    const fallback = new Response('fallback refused', { status: 403 })
    const cancelMain = spyOn(main.body!, 'cancel')
    const cancelFallback = spyOn(fallback.body!, 'cancel')
    const responses = [main, fallback]
    const f = await fixture(
      'normal',
      () => responses.shift()!,
      undefined,
      'main-first',
    )
    let asks = 0
    setRouting(() => ({
      accountFor: async () =>
        ++asks === 2
          ? {
              account_id: syntheticFallbackAccountUuid(0),
              credential_id: 'local',
            }
          : null,
    }))
    try {
      expect(await (await f.send()).text()).toBe('primary refused')
      expect(cancelMain).not.toHaveBeenCalled()
      expect(cancelFallback).toHaveBeenCalledTimes(1)
      expect(asks).toBe(3)
      expect(f.sends).toEqual([
        'Bearer sk-ant-oat01-main-access',
        'Bearer sk-ant-oat01-fallback-access',
      ])
    } finally {
      cancelMain.mockRestore()
      cancelFallback.mockRestore()
    }
  })

  test('sticky routing detaches refusal cancellation when the migrated send throws', async () => {
    const upstream = new Response('primary refused', { status: 403 })
    // If the request times out, teardown opens the gate so the test can drain.
    const pending = getBodyLifetime(ctx).gate()
    const cancel = spyOn(upstream.body!, 'cancel').mockReturnValue(pending.wait)
    let sends = 0
    const f = await fixture('normal', () => {
      if (++sends === 1) return upstream
      throw new Error('migration transport failed')
    })
    let asks = 0
    setRouting(() => ({
      accountFor: async () => ({
        account_id:
          ++asks === 1
            ? syntheticMainAccountUuid
            : syntheticFallbackAccountUuid(0),
        credential_id: 'local',
      }),
    }))
    const request = f.send()
    try {
      await expect(request).rejects.toThrow('migration transport failed')
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(f.sends).toEqual([
        'Bearer sk-ant-oat01-main-access',
        'Bearer sk-ant-oat01-fallback-access',
      ])
    } finally {
      pending.open()
      await Promise.allSettled([request])
      cancel.mockRestore()
    }
  })

  test('sticky advice does not try a credential already rejected by local authorization', async () => {
    const f = await fixture()
    const authorize = f.nativeAccounts.authorizeLocal.bind(f.nativeAccounts)
    let asked = false
    const attemptedAfterAdvice: string[] = []
    const authorizeSpy = spyOn(
      f.nativeAccounts,
      'authorizeLocal',
    ).mockImplementation(async (id, options) => {
      if (asked) attemptedAfterAdvice.push(id)
      return id === 'fallback-1'
        ? { status: 'refused', reason: 'not-active', persisted: false }
        : authorize(id, options)
    })
    setRouting(() => ({
      accountFor: async () => {
        asked = true
        return {
          account_id: syntheticFallbackAccountUuid(0),
          credential_id: 'local',
        }
      },
    }))
    try {
      expect(await (await f.send()).text()).toBe('ok')
      expect(f.sends).toEqual(['Bearer sk-ant-oat01-main-access'])
      expect(authorizeSpy.mock.calls.some(([id]) => id === 'fallback-1')).toBe(
        true,
      )
      expect(attemptedAfterAdvice).not.toContain('fallback-1')
    } finally {
      authorizeSpy.mockRestore()
    }
  })

  test('ordered routing does not replace a failed advised transport attempt with another login', async () => {
    const transportError = new Error('network fixture')
    const f = await fixture(
      'normal',
      () => {
        throw transportError
      },
      undefined,
      'main-first',
    )
    const accountFor = mock(async () => ({
      account_id: syntheticFallbackAccountUuid(0),
      credential_id: 'local',
    }))
    setRouting(() => ({ accountFor }))
    await expect(f.send()).rejects.toThrow('network fixture')
    expect(accountFor).toHaveBeenCalledTimes(1)
    expect(f.sends).toEqual(['Bearer sk-ant-oat01-fallback-access'])
  })

  test('fallback-first does not retry a transport failure from the refusal consult', async () => {
    let sends = 0
    const f = await fixture(
      'normal',
      () => {
        switch (++sends) {
          case 1:
            return new Response('fallback refused', { status: 403 })
          case 2:
            throw new Error('advised transport failed')
          default:
            return new Response('unexpected retry')
        }
      },
      undefined,
      'fallback-first',
    )
    let asks = 0
    setRouting(() => ({
      accountFor: async () =>
        ++asks === 1
          ? null
          : { account_id: syntheticMainAccountUuid, credential_id: 'local' },
    }))
    await expect(f.send()).rejects.toThrow('advised transport failed')
    expect(asks).toBe(2)
    expect(f.sends).toEqual([
      'Bearer sk-ant-oat01-fallback-access',
      'Bearer sk-ant-oat01-main-access',
    ])
  })

  test.each(['recovered', 'exhausted', 'alternative'])(
    'ordered routing revisits an earlier refuser only when appropriate (%s)',
    async (scenario) => {
      let sends = 0
      const f = await fixture(
        scenario === 'alternative' ? 'three accounts' : 'normal',
        () => {
          sends++
          return scenario !== 'exhausted' && sends === 3
            ? new Response('recovered')
            : new Response(`refusal ${sends}`, { status: 403 })
        },
        undefined,
        'main-first',
      )
      let asks = 0
      setRouting(() => ({
        accountFor: async () => ({
          account_id:
            asks++ % 2 === 0
              ? syntheticMainAccountUuid
              : syntheticFallbackAccountUuid(0),
          credential_id: 'local',
        }),
      }))
      const response = await f.send()
      const main = 'Bearer sk-ant-oat01-main-access'
      const fallback = 'Bearer sk-ant-oat01-fallback-access'
      if (scenario === 'exhausted') {
        expect(response.status).toBe(403)
        expect(await response.text()).toBe('refusal 4')
        expect(f.sends).toEqual([main, fallback, main, fallback])
        expect(asks).toBe(5)
      } else {
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('recovered')
        expect(f.sends).toEqual([
          main,
          fallback,
          scenario === 'alternative'
            ? 'Bearer sk-ant-oat01-third-access'
            : main,
        ])
      }
    },
  )

  test('ordered routing schedules the serving fallback quota refresh without waiting', async () => {
    const f = await fixture(
      'refresh cadence',
      undefined,
      undefined,
      'main-first',
    )
    const pending =
      Promise.withResolvers<
        Awaited<ReturnType<typeof f.quotaManager.refreshFallback>>
      >()
    const refreshFallback = spyOn(
      f.quotaManager,
      'refreshFallback',
    ).mockReturnValue(pending.promise)
    setRouting(() => ({
      accountFor: async () => ({
        account_id: syntheticFallbackAccountUuid(0),
        credential_id: 'local',
      }),
    }))
    try {
      expect(await (await f.send()).text()).toBe('ok')
      expect(f.sends).toEqual(['Bearer sk-ant-oat01-fallback-access'])
      expect(
        refreshFallback.mock.calls.map(([id, access]) => [id, access]),
      ).toEqual([['fallback-1', '']])
    } finally {
      pending.reject(new Error('fixture quota poll ended'))
      await pending.promise.catch(() => {})
      refreshFallback.mockRestore()
    }
  })

  for (const mode of ['sticky-balanced', 'main-first'] as const) {
    test(`${mode} returns routing refusal while abandoned body cancellation is pending`, async () => {
      const upstream = new Response('upstream refusal', { status: 403 })
      const cancel = getBodyLifetime(ctx).gate()
      const cancelBody = spyOn(upstream.body!, 'cancel').mockReturnValue(
        cancel.wait,
      )
      const f = await fixture('normal', () => upstream, undefined, mode)
      let asks = 0
      setRouting(() => ({
        accountFor: async () =>
          ++asks === 1
            ? {
                account_id:
                  mode === 'sticky-balanced'
                    ? syntheticMainAccountUuid
                    : syntheticFallbackAccountUuid(0),
                credential_id: 'local',
              }
            : { refused: { code: 'account_selection_final' } },
      }))
      const request = f.send()
      try {
        const response = await request
        expect(response.status).toBe(403)
        expect(await response.json()).toMatchObject({
          error: { code: 'account_selection_final' },
        })
        expect(cancelBody).toHaveBeenCalledTimes(1)
        expect(asks).toBe(2)
      } finally {
        cancel.open()
        await Promise.allSettled([request])
        cancelBody.mockRestore()
      }
    })
  }

  test('ordered routing asks before sending a non-replayable request', async () => {
    const f = await fixture('normal', undefined, undefined, 'main-first')
    const accountFor = mock(async () => ({
      refused: { code: 'account_selection_final' },
    }))
    setRouting(() => ({ accountFor }))
    const response = await f.send(
      new ReadableStream({ start: (controller) => controller.close() }),
    )
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      error: { code: 'account_selection_final' },
    })
    expect(accountFor).toHaveBeenCalledTimes(1)
    expect(f.sends).toEqual([])
  })

  test('fallback-first detaches main refusal cancellation when a later local fallback serves', async () => {
    const main = new Response('main refused', { status: 403 })
    const pending = getBodyLifetime(ctx).gate()
    const cancel = spyOn(main.body!, 'cancel').mockReturnValue(pending.wait)
    const responses = [
      new Response('first fallback refused', { status: 403 }),
      main,
      new Response('second fallback served'),
    ]
    const f = await fixture(
      'three accounts',
      () => responses.shift()!,
      undefined,
      'fallback-first',
    )
    let asks = 0
    setRouting(() => ({
      accountFor: async () =>
        ++asks === 2
          ? { account_id: syntheticMainAccountUuid, credential_id: 'local' }
          : null,
    }))
    const request = f.send()
    try {
      const response = await request
      expect(await response.text()).toBe('second fallback served')
      expect(asks).toBe(3)
      expect(f.sends).toEqual([
        'Bearer sk-ant-oat01-fallback-access',
        'Bearer sk-ant-oat01-main-access',
        'Bearer sk-ant-oat01-third-access',
      ])
      expect(cancel).toHaveBeenCalledTimes(1)
    } finally {
      pending.open()
      await Promise.allSettled([request])
      cancel.mockRestore()
    }
  })

  for (const streaming of [false, true]) {
    test(`sticky routing migrates while ${streaming ? 'stream inspection' : 'refused body'} cancellation is pending`, async () => {
      const pending = getBodyLifetime(ctx).gate()
      const cancel = mock(() => pending.wait)
      const refused = new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                streaming
                  ? 'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"limited"}}\n\n'
                  : 'refused',
              ),
            )
          },
          cancel,
        }),
        {
          status: streaming ? 200 : 403,
          headers: streaming
            ? {
                'content-type': 'text/event-stream',
                'anthropic-ratelimit-unified-7d-utilization': '1.0',
              }
            : {},
        },
      )
      const responses = [
        refused,
        new Response(
          streaming
            ? 'event: message_start\ndata: {"type":"message_start","message":{"id":"migrated"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
            : 'migrated',
        ),
      ]
      const f = await fixture('normal', () => responses.shift()!)
      let asks = 0
      setRouting(() => ({
        accountFor: async () => ({
          account_id:
            ++asks === 1
              ? syntheticMainAccountUuid
              : syntheticFallbackAccountUuid(0),
          credential_id: 'local',
        }),
      }))
      const request = f.send({
        model: 'claude-sonnet-5',
        stream: streaming,
        messages: [{ role: 'user', content: 'hello' }],
      })
      try {
        const response = await request
        expect(await response.text()).toContain('migrated')
        expect(cancel).toHaveBeenCalledTimes(1)
        expect(f.sends).toEqual([
          'Bearer sk-ant-oat01-main-access',
          'Bearer sk-ant-oat01-fallback-access',
        ])
      } finally {
        pending.open()
        await Promise.allSettled([request])
      }
    })
  }

  for (const mode of ['main-first', 'fallback-first'] as const) {
    describe(mode, () => {
      let f: Awaited<ReturnType<typeof fixture>>
      // Offline migration uses durable filesystem writes. Keep it out of the
      // request test's deadline, and give each case its own migrated pool.
      beforeEach(() => {
        timing!.mark(`${mode} paid fallback setup`)
        let sends = 0
        const setup = fixture(
          'paid backup',
          () =>
            ++sends === 1
              ? new Response('usage limit reached', { status: 429 })
              : new Response('paid'),
          undefined,
          mode,
        ).then((installed) => {
          f = installed
        })
        getBodyLifetime(ctx).trackDetached(setup)
        return setup
      }, FIXTURE_HOOK_TIMEOUT_MS)

      test.each([true, false])(
        `${mode} allows confirmed paid fallback only after a null retry probe (%s)`,
        async (advised) => {
          let asks = 0
          setRouting(() => ({
            accountFor: async () =>
              ++asks === 1 || advised
                ? {
                    account_id: syntheticMainAccountUuid,
                    credential_id: 'local',
                  }
                : null,
          }))
          const response = await f.send()
          expect(asks).toBe(2)
          expect(response.status).toBe(advised ? 429 : 200)
          expect(await response.text()).toBe(
            advised ? 'usage limit reached' : 'paid',
          )
          expect(f.sends).toEqual(
            advised
              ? ['Bearer sk-ant-oat01-main-access']
              : ['Bearer sk-ant-oat01-main-access', 'Bearer paid-key'],
          )
        },
      )
    })
  }

  for (const [mode, quotaMode] of [
    ['main-first', 'paid backup with provider wait'],
    ['main-first', 'paid backup without provider wait'],
    ['fallback-first', 'paid backup without provider wait'],
  ] as const) {
    test(`${mode} preselection skips paid fallback after routing named main (${quotaMode})`, async () => {
      const f = await fixture(quotaMode, undefined, undefined, mode)
      const accountFor = mock(async () => ({
        account_id: syntheticMainAccountUuid,
        credential_id: 'local',
        // Ordered routing only honors holds for an account that just refused.
        ...(quotaMode === 'paid backup without provider wait' && {
          hold: { retry_after_ms: 100 },
        }),
      }))
      setRouting(() => ({ accountFor }))
      const response = await f.send()
      await response.text()
      expect(accountFor).toHaveBeenCalledTimes(1)
      expect(f.sends).toEqual(['Bearer sk-ant-oat01-main-access'])
    })
  }

  test.each([true, false])(
    'sticky retry advice blocks paid fallback only when given (%s)',
    async (advised) => {
      let sends = 0
      const f = await fixture('paid backup', () =>
        ++sends === 1
          ? new Response('usage limit reached', { status: 429 })
          : new Response('paid'),
      )
      let asks = 0
      setRouting(() => ({
        accountFor: async () =>
          ++asks === 2 && advised
            ? { account_id: syntheticMainAccountUuid, credential_id: 'local' }
            : null,
      }))
      const response = await f.send()
      expect(asks).toBe(2)
      expect(response.status).toBe(200)
      await response.text()
      expect(f.sends).toEqual(
        advised
          ? [
              'Bearer sk-ant-oat01-main-access',
              'Bearer sk-ant-oat01-main-access',
            ]
          : ['Bearer sk-ant-oat01-main-access', 'Bearer paid-key'],
      )
    },
  )

  test('ordered OAuth-only retry does not poll main to admit a paid route', async () => {
    const responses = [
      new Response('usage limit reached', { status: 429 }),
      new Response('fallback served'),
    ]
    const f = await fixture(
      'normal',
      () => responses.shift()!,
      undefined,
      'main-first',
    )
    let asks = 0
    setRouting(() => ({
      accountFor: async () =>
        ++asks === 1
          ? { account_id: syntheticMainAccountUuid, credential_id: 'local' }
          : null,
    }))
    const quotaPoll = spyOn(f.quotaManager, 'refreshMain')
    try {
      expect(await (await f.send()).text()).toBe('fallback served')
      expect(asks).toBe(2)
      expect(f.sends).toEqual([
        'Bearer sk-ant-oat01-main-access',
        'Bearer sk-ant-oat01-fallback-access',
      ])
      expect(quotaPoll).not.toHaveBeenCalled()
    } finally {
      quotaPoll.mockRestore()
    }
  })

  test('ordered routing tries an eligible OAuth fallback before an earlier paid key', async () => {
    const f = await fixture(
      'paid backup before OAuth',
      undefined,
      undefined,
      'main-first',
    )
    expect(await (await f.send()).text()).toBe('ok')
    expect(f.sends).toEqual(['Bearer sk-ant-oat01-fallback-access'])
  })

  test('fallback-first skips a paid key already tried in its prepass', async () => {
    let sends = 0
    const f = await fixture(
      'paid backup without provider wait',
      () => new Response(`refusal ${++sends}`, { status: 429 }),
      undefined,
      'fallback-first',
    )
    setRouting(() => ({ accountFor: async () => null }))
    const response = await f.send()
    expect(response.status).toBe(429)
    // The key opened on a usage check that proved main used up, so main isn't
    // tried after it.
    expect(await response.text()).toBe('refusal 1')
    expect(f.sends).toEqual(['Bearer paid-key'])
  })

  for (const mode of ['main-first', 'fallback-first'] as const) {
    test(`${mode} keeps the subscription refusal when the routing hook disappears`, async () => {
      const f = await fixture(
        'paid backup',
        () => {
          delete globals[key]
          return f.sends.length === 1
            ? new Response('usage limit reached', { status: 429 })
            : new Response('paid')
        },
        undefined,
        mode,
      )
      const accountFor = mock(async () => ({
        account_id: syntheticMainAccountUuid,
        credential_id: 'local',
      }))
      setRouting(() => ({ accountFor }))
      const quotaPoll = spyOn(f.quotaManager, 'refreshMain')
      try {
        const response = await f.send()
        expect(response.status).toBe(429)
        expect(await response.text()).toBe('usage limit reached')
        expect(accountFor).toHaveBeenCalledTimes(1)
        expect(f.sends).toEqual(['Bearer sk-ant-oat01-main-access'])
        expect(quotaPoll).not.toHaveBeenCalled()
      } finally {
        quotaPoll.mockRestore()
      }
    })
  }

  test.each([true, false])(
    'sticky paid fallback needs an actual null retry after initial advice was overridden (%s)',
    async (retryProbeRuns) => {
      const responses = [
        new Response('usage limit reached', { status: 429 }),
        new Response('paid'),
      ]
      const f = await fixture('paid backup', () => {
        if (!retryProbeRuns) delete globals[key]
        return responses.shift()!
      })
      const read = f.nativeAccounts.read.bind(f.nativeAccounts)
      let hideMainOnce = false
      const readSpy = spyOn(f.nativeAccounts, 'read').mockImplementation(
        async (...args) => {
          const hideMain = hideMainOnce
          hideMainOnce = false
          const snapshot = await read(...args)
          return hideMain
            ? {
                ...snapshot,
                accounts: snapshot.accounts.filter((row) => row.id !== 'main'),
              }
            : snapshot
        },
      )
      let asks = 0
      setRouting(() => ({
        accountFor: async () => {
          if (++asks !== 1) return null
          // The advised account disappears from the recheck, then becomes available locally.
          hideMainOnce = true
          return {
            account_id: syntheticMainAccountUuid,
            credential_id: 'local',
          }
        },
      }))
      try {
        const response = await f.send()
        if (retryProbeRuns) {
          expect(await response.text()).toBe('paid')
        } else {
          expect(response.status).toBe(429)
          expect(await response.json()).toMatchObject({
            error: { type: 'rate_limit_error' },
          })
        }
        expect(asks).toBe(retryProbeRuns ? 2 : 1)
        expect(f.sends).toEqual([
          'Bearer sk-ant-oat01-main-access',
          ...(retryProbeRuns ? ['Bearer paid-key'] : []),
        ])
      } finally {
        readSpy.mockRestore()
      }
    },
  )

  test('sticky reroute asks shared routing again and honors a final refusal', async () => {
    const f = await fixture('normal', () => new Response(null, { status: 403 }))
    let choices = 0
    setRouting(() => ({
      accountFor: async () =>
        ++choices === 1
          ? { account_id: syntheticMainAccountUuid, credential_id: 'local' }
          : { refused: { code: 'account_selection_final' } },
    }))
    const response = await f.send()
    expect(choices).toBe(2)
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({
      error: { code: 'account_selection_final' },
    })
    expect(f.sends).toEqual(['Bearer sk-ant-oat01-main-access'])
  })

  describe('the stored vault login of a chat', () => {
    const work = {
      account_id: syntheticFallbackAccountUuid(0),
      credential_id: 'oauth:anthropic:work',
    }
    const bearer = (credentialId: string) =>
      `Bearer sk-ant-oat01-${credentialId}`

    /** One message already served by the work login; routing is silent after it. */
    async function servedByWork(
      settings: Parameters<typeof createFallbackStorage>[0] = {},
    ) {
      let withheld = false
      let failure: unknown = new NativeCustodyError('unavailable')
      let usageFails = false
      const usageChecks: Array<string | null> = []
      // Installed first, so that every part of the plugin reads this clock.
      const clock = Date.now.bind(Date)
      let idleMs = 0
      const now = spyOn(Date, 'now').mockImplementation(() => clock() + idleMs)
      getBodyLifetime(ctx).deferCleanup(() => now.mockRestore())
      let refused = 0
      let onRefusal: (() => void) | undefined
      const base = mainOnlyVault()
      const vault: typeof base = {
        ...base,
        async listScoped() {
          const listed = await base.listScoped()
          return {
            ...listed,
            rows: listed.rows.flatMap((row) => [
              row,
              { ...row, id: work.credential_id, accountId: work.account_id },
            ]),
          }
        },
        async getScoped({ credentialId }) {
          if (withheld && credentialId === work.credential_id) {
            refused++
            onRefusal?.()
            throw failure
          }
          return {
            credentialId,
            accountId:
              credentialId === work.credential_id
                ? work.account_id
                : syntheticMainIdentity,
            material: bearer(credentialId).slice(7),
            recordVersion: 1,
            expiresAtMs: Date.now() + 3600_000,
          }
        },
        async reportAuthFailureScoped() {},
      }
      await useVaultAccountFile(
        ctx,
        createFallbackStorage({
          routing: { mode: 'main-first' },
          ...settings,
          accounts: [],
        }),
        vault,
      )
      const sends: Array<string | null> = []
      globalThis.fetch = mock(
        withNativeAdmission(
          ctx,
          async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const url = extractUrl(input)
            if (url.includes('/api/oauth/usage')) {
              const login = new Headers(init?.headers).get('authorization')
              usageChecks.push(login)
              return usageFails && login === bearer(work.credential_id)
                ? new Response('usage check failed', { status: 500 })
                : Response.json({
                    five_hour: { utilization: 0 },
                    seven_day: { utilization: 0 },
                  })
            }
            if (!url.includes('/v1/messages'))
              throw new Error(`Unexpected request: ${url}`)
            sends.push(new Headers(init?.headers).get('authorization'))
            return new Response('served')
          },
        ),
      ) as unknown as typeof fetch
      const plugin = await getPlugin(ctx, undefined, undefined, {
        claustrumScopedConnect: async () => vault,
      })
      const handles = getPluginTestHandles(plugin)
      getBodyLifetime(ctx).trackDetached(handles.fallbackRefreshReady)
      const loader = (await plugin.auth!.loader!(
        async () => custodyTombstoneOAuth('anthropic'),
        { models: {} } as any,
      )) as any
      await handles.fallbackRefreshReady
      await handles.scopedRuntime.refresh()
      let answer: unknown = work
      setRouting(() => ({ accountFor: async () => answer }))
      const send = (
        signal?: AbortSignal,
        headers: Record<string, string> = {},
      ): Promise<Response> =>
        loader.fetch(MESSAGES_URL, {
          method: 'POST',
          signal,
          headers: {
            'x-session-affinity': 'ses_relay_oc1_vault_kept',
            ...headers,
          },
          body: JSON.stringify({
            model: 'claude-sonnet-5',
            messages: [{ role: 'user', content: 'hello' }],
            max_tokens: 10,
          }),
        })
      expect(await (await send()).text()).toBe('served')
      expect(sends).toEqual([bearer(work.credential_id)])
      answer = null
      return {
        sends,
        send,
        withhold: (next: boolean, refusal?: unknown) => {
          withheld = next
          if (refusal) failure = refusal
        },
        idle: (ms: number) => {
          idleMs = ms
        },
        failUsage: () => {
          usageFails = true
        },
        workChecks: () =>
          usageChecks.filter((login) => login === bearer(work.credential_id))
            .length,
        warmsOn: () =>
          Reflect.get(handles.cacheKeepManager, 'options').peekRoutingAccount(
            {},
            {
              sessionId: 'ses_relay_oc1_vault_kept',
              modelId: 'claude-sonnet-5',
            },
          ),
        refused: () => refused,
        onRefusal: (run: () => void) => {
          onRefusal = run
        },
      }
    }

    test("OC1 answers every message from local order while the vault can't give out the stored login", async () => {
      const f = await servedByWork()
      f.withhold(true)
      for (let message = 0; message < 3; message++)
        expect(await (await f.send()).text()).toBe('served')
      expect(f.refused()).toBeGreaterThan(0)
      expect(f.sends.slice(1)).toEqual(Array(3).fill(bearer('oauth:anthropic')))
    })

    test('OC1 stored-login escape still works on vault not_found', async () => {
      const f = await servedByWork()
      f.withhold(
        true,
        new ClaustrumCredentialError('not_found', 'permanent', 'gone'),
      )
      expect(await (await f.send()).text()).toBe('served')
      expect(f.refused()).toBeGreaterThan(0)
      expect(f.sends).toEqual([
        bearer(work.credential_id),
        bearer('oauth:anthropic'),
      ])
    })

    test('OC1 keeps the stored login when a title is answered on another one', async () => {
      const f = await servedByWork()
      const chatLogin = f.warmsOn()
      f.withhold(true)
      const title = await f.send(undefined, {
        [REQUEST_CLASS_REQUEST_HEADER]: 'auxiliary',
        [BILLING_REQUEST_KIND_HEADER]: 'title',
      })
      expect(await title.text()).toBe('served')
      expect(f.sends.at(-1)).toBe(bearer('oauth:anthropic'))
      // Storing a login runs beside the request.
      await timers.setTimeout(200)
      expect(f.warmsOn()).toBe(chatLogin)
      f.withhold(false)
      expect(await (await f.send()).text()).toBe('served')
      expect(f.sends.at(-1)).toBe(bearer(work.credential_id))
    })

    test.each(['works', 'fails'])(
      'OC1 reads the usage of the stored login once after an idle hour with the killswitch on, and the check %s',
      async (check) => {
        const f = await servedByWork({
          killswitch: { enabled: true, main: { five_hour: 5, seven_day: 5 } },
        })
        f.idle(3600_000)
        if (check === 'fails') f.failUsage()
        const before = f.workChecks()
        expect(await (await f.send()).text()).toBe('served')
        expect(f.sends.slice(1)).toEqual([
          bearer(check === 'works' ? work.credential_id : 'oauth:anthropic'),
        ])
        expect(f.workChecks()).toBe(before + 1)
      },
    )

    test('OC1 ends a message that is cancelled while the vault is asked for the stored login', async () => {
      const f = await servedByWork()
      f.withhold(true)
      const abort = new AbortController()
      f.onRefusal(() => abort.abort())
      await expect(f.send(abort.signal)).rejects.toMatchObject({
        name: 'AbortError',
      })
      expect(f.sends).toHaveLength(1)
    })
  })

  describe('sticky vault main retry', () => {
    const main = {
      account_id: syntheticMainIdentity,
      credential_id: 'oauth:anthropic',
    }
    const rebound = { ...main, account_id: syntheticFallbackAccountUuid(0) }
    const oldBearer = 'Bearer sk-ant-oat01-vault-main-old'
    const newBearer = 'Bearer sk-ant-oat01-vault-main-new'

    async function vaultFixture() {
      let login = main
      let rebindAfterFailure = false
      const base = mainOnlyVault()
      const vault: typeof base = {
        ...base,
        async listScoped() {
          const listed = await base.listScoped()
          return {
            ...listed,
            view: login.account_id,
            rows: listed.rows.map((row) => ({
              ...row,
              accountId: login.account_id,
              recordVersion: login === main ? 1 : 2,
            })),
          }
        },
        async getScoped({ credentialId }) {
          return {
            credentialId,
            accountId: login.account_id,
            material: (login === main ? oldBearer : newBearer).slice(7),
            recordVersion: login === main ? 1 : 2,
            expiresAtMs: Date.now() + 3600_000,
          }
        },
        async reportAuthFailureScoped() {},
      }
      await useVaultAccountFile(
        ctx,
        createFallbackStorage({
          routing: { mode: 'sticky-balanced' },
          accounts: [],
        }),
        vault,
      )
      const sends: Array<string | null> = []
      globalThis.fetch = mock(
        withNativeAdmission(
          ctx,
          async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const url = extractUrl(input)
            if (url.includes('/api/oauth/usage'))
              return Response.json({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
              })
            if (url.includes('/v1/messages')) {
              sends.push(new Headers(init?.headers).get('authorization'))
              if (sends.length === 1) {
                if (rebindAfterFailure) {
                  login = rebound
                  await getPluginTestHandles(plugin).scopedRuntime.refresh()
                }
                return new Response('main refused', { status: 403 })
              }
              return new Response('served')
            }
            throw new Error(`Unexpected request: ${url}`)
          },
        ),
      ) as unknown as typeof fetch
      const plugin = await getPlugin(ctx, undefined, undefined, {
        claustrumScopedConnect: async () => vault,
      })
      const handles = getPluginTestHandles(plugin)
      getBodyLifetime(ctx).trackDetached(handles.fallbackRefreshReady)
      const loader = (await plugin.auth!.loader!(
        async () => custodyTombstoneOAuth('anthropic'),
        { models: {} } as any,
      )) as any
      await handles.fallbackRefreshReady
      await handles.scopedRuntime.refresh()
      const offers: unknown[] = []
      setRouting(() => ({
        accountFor: async (request: { candidates?: { accounts: unknown } }) => {
          offers.push(request.candidates?.accounts)
          return offers.length === 1 ? main : null
        },
      }))
      return {
        offers,
        sends,
        send: (rebind: boolean): Promise<Response> => {
          rebindAfterFailure = rebind
          return loader.fetch(MESSAGES_URL, {
            method: 'POST',
            headers: { 'x-session-affinity': 'ses_relay_oc1_vault_main_retry' },
            body: JSON.stringify({
              model: 'claude-sonnet-5',
              messages: [{ role: 'user', content: 'hello' }],
              max_tokens: 10,
            }),
          })
        },
      }
    }

    let f: Awaited<ReturnType<typeof vaultFixture>>
    beforeEach(async () => {
      f = await vaultFixture()
    }, FIXTURE_HOOK_TIMEOUT_MS)

    test('retries the rebound vault main login when routing gives no answer', async () => {
      const response = await f.send(true)
      expect(f.offers).toEqual([[main], [rebound]])
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('served')
      expect(f.sends).toEqual([oldBearer, newBearer])
    })

    test('does not retry the same failed vault main login', async () => {
      const response = await f.send(false)
      expect(f.offers).toEqual([[main], [main]])
      expect(response.status).toBe(403)
      expect(await response.text()).toBe('main refused')
      expect(f.sends).toEqual([oldBearer])
    })

    for (const [name, scenario, status, body] of [
      [
        'honors advice for the rebound vault main login',
        'routed',
        200,
        'served',
      ],
      [
        'does not retry the rebound vault main login below the quota floor',
        'low',
        403,
        'main refused',
      ],
      [
        'does not send again when the rebound vault main login refuses',
        'refused',
        403,
        'rebound refused',
      ],
    ] as const) {
      test(name, async () => {
        if (scenario === 'routed')
          setRouting(() => ({
            accountFor: async (request: {
              candidates?: { accounts: unknown }
            }) => {
              f.offers.push(request.candidates?.accounts)
              return f.offers.length === 1 ? main : rebound
            },
          }))

        let reboundPolls = 0
        const transport = globalThis.fetch
        globalThis.fetch = Object.assign(
          async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const url = extractUrl(input)
            const reboundRequest =
              new Headers(init?.headers).get('authorization') === newBearer
            if (
              scenario !== 'refused' &&
              reboundRequest &&
              url.includes('/api/oauth/usage')
            ) {
              reboundPolls++
              return Response.json({
                five_hour: { utilization: 95 },
                seven_day: { utilization: 0 },
              })
            }
            const response = await transport(input, init)
            if (
              scenario === 'refused' &&
              reboundRequest &&
              url.includes('/v1/messages') &&
              f.sends.length === 2
            ) {
              await response.body?.cancel()
              return new Response('rebound refused', { status: 403 })
            }
            return response
          },
          { preconnect: transport.preconnect },
        )

        const response = await f.send(true)
        const responseBody = await response.text()

        expect(f.offers).toEqual([[main], [rebound]])
        if (scenario !== 'refused') expect(reboundPolls).toBeGreaterThan(0)
        expect(f.sends).toEqual(
          scenario === 'low' ? [oldBearer] : [oldBearer, newBearer],
        )
        expect(response.status).toBe(status)
        expect(responseBody).toBe(body)
      })
    }
  })

  for (const [mode, token] of [
    ['main-first', 'main'],
    ['fallback-first', 'fallback'],
  ] as const) {
    test(`${mode} asks again before changing an account and honors a final refusal`, async () => {
      const f = await fixture(
        'normal',
        () => new Response(null, { status: 403 }),
        undefined,
        mode,
      )
      let choices = 0
      setRouting(() => ({
        accountFor: async () =>
          ++choices === 1
            ? null
            : { refused: { code: 'account_selection_final' } },
      }))
      const response = await f.send()
      expect(choices).toBe(2)
      expect(await response.json()).toMatchObject({
        error: { code: 'account_selection_final' },
      })
      expect(f.sends).toEqual([`Bearer sk-ant-oat01-${token}-access`])
    })
  }

  test('bills each physical OpenCode 1 send with its own payer and usage', async () => {
    let sends = 0
    const f = await fixture('normal', () =>
      ++sends === 1
        ? new Response(null, { status: 403 })
        : Response.json({
            id: 'msg_oc1',
            type: 'message',
            usage: { input_tokens: 120, output_tokens: 18 },
          }),
    )
    const reports: Record<string, unknown>[] = []
    setRouting(() => ({
      report: (report: Record<string, unknown>) => {
        if (report.kind === 'billing') reports.push(report)
        return new Promise(() => {})
      },
    }))
    const response = await f.send()
    expect(response.status).toBe(200)
    await response.text()
    await Bun.sleep(10)
    expect(reports).toHaveLength(2)
    expect(reports).toContainEqual(
      expect.objectContaining({
        account_id: syntheticMainAccountUuid,
        outcome: 'failed',
        status: 403,
      }),
    )
    expect(reports).toContainEqual(
      expect.objectContaining({
        account_id: syntheticFallbackAccountUuid(0),
        outcome: 'completed',
        provider_response_id: 'msg_oc1',
        usage: { input: 120, output: 18 },
      }),
    )
    expect(reports[0]?.attempt_id).toEqual(expect.any(String))
    expect(reports[1]?.attempt_id).toEqual(expect.any(String))
    expect(reports[0]?.attempt_id).not.toBe(reports[1]?.attempt_id)
    for (const report of reports) expect(report).not.toHaveProperty('sign_in')
  })

  test('bills the upstream response from an OpenCode 1 HTTP relay', async () => {
    const f = await fixture(
      'normal',
      () =>
        Response.json(
          {
            id: 'msg_relay',
            type: 'message',
            usage: { input_tokens: 80, output_tokens: 9 },
          },
          { headers: { 'request-id': 'req_relay' } },
        ),
      undefined,
      'sticky-balanced',
      true,
    )
    const reports: Record<string, unknown>[] = []
    setRouting(() => ({
      report: (report: Record<string, unknown>) => {
        if (report.kind === 'billing') reports.push(report)
      },
    }))
    await (await f.send()).text()
    await Bun.sleep(10)
    expect(f.sends).toHaveLength(1)
    expect(reports).toEqual([
      expect.objectContaining({
        account_id: syntheticMainAccountUuid,
        request_kind: 'primary',
        provider_request_id: 'req_relay',
        provider_response_id: 'msg_relay',
        outcome: 'completed',
        usage: { input: 80, output: 9 },
      }),
    ])
  })

  for (const mode of ['null', 'unknown']) {
    test(`${mode} advice falls back to our own account choice`, async () => {
      const f = await fixture(mode)
      setRouting(() => ({
        accountFor: async () =>
          mode === 'null'
            ? null
            : {
                account_id:
                  mode === 'unknown'
                    ? 'unknown'
                    : syntheticFallbackAccountUuid(0),
                credential_id: 'local',
                ...(mode === 'floor' ? { hold: { retry_after_ms: 100 } } : {}),
              },
      }))
      await (await f.send()).text()
      expect(f.sends.at(-1)).toBe('Bearer sk-ant-oat01-main-access')
    })
  }

  test.each([
    'account_limit_exhausted',
    'account_selection_refused',
    'account_selection_final',
  ])('routing refusal %s stops OC1 before any Anthropic send', async (code) => {
    const f = await fixture()
    const asks: Record<string, unknown>[] = []
    const report = mock(() => {})
    setRouting(() => ({
      accountFor: async (request: Record<string, unknown>) => {
        asks.push(request)
        return {
          refused: {
            code,
            retry_after_secs: 17,
            routing_code:
              code === 'account_selection_final'
                ? 'spend_limit'
                : 'private-router-text',
          },
        }
      },
      report,
    }))
    const response = await f.send()
    expect(response.status).toBe(code === 'account_selection_final' ? 403 : 429)
    expect(response.headers.get('retry-after')).toBe(
      code === 'account_selection_final' ? null : '17',
    )
    expect(await response.json()).toEqual({
      type: 'error',
      error: {
        type:
          code === 'account_selection_final'
            ? 'permission_error'
            : 'rate_limit_error',
        code,
        message:
          code === 'account_selection_final'
            ? 'Shared routing refused an account for this request.'
            : 'Shared routing has no account for this request right now.',
      },
    })
    expect(asks).toEqual([expect.objectContaining({ step: 'main' })])
    expect(f.sends).toEqual([])
    expect(report).not.toHaveBeenCalled()
  })

  test('long capacity waits return a retryable 429 and use a fresh id on host retry', async () => {
    const f = await fixture()
    const ids: unknown[] = []
    const reset = Date.now() + 30 * 60_000
    setRouting(() => ({
      accountFor: async (request: Record<string, unknown>) => {
        ids.push(request.request_id)
        return request.waits_for_capacity
          ? { refused: { code: 'concurrency_full', resets_at_ms: reset } }
          : { refused: { code: 'account_selection_final' } }
      },
    }))
    for (let i = 0; i < 2; i++) {
      const response = await f.send()
      expect(response.status).toBe(429)
      expect(response.headers.get('retry-after')).toBe('900')
      expect(await response.json()).toMatchObject({
        error: {
          code: 'concurrency_full',
          message:
            'Every Claude account is at its concurrent-request limit. Retrying when a slot frees.',
        },
      })
    }
    expect(f.sends).toEqual([])
    expect(ids).toEqual([expect.any(String), expect.any(String)])
    expect(ids[1]).not.toBe(ids[0])
  })

  // OpenCode 1 gives a request five minutes to answer. An ask after a refusal
  // waits for what is left of four minutes; a full pool that stays full longer
  // becomes a host retry at once.
  for (const mode of ['sticky-balanced', 'main-first'] as const) {
    test(`${mode} retry ask hands a pool that stays full past its budget to the host without waiting`, async () => {
      const f = await fixture(
        'normal',
        () => new Response(null, { status: 403 }),
        undefined,
        mode === 'sticky-balanced' ? undefined : mode,
      )
      const reset = Date.now() + 5 * 60_000
      let choices = 0
      setRouting(() => ({
        accountFor: async () =>
          ++choices === 1
            ? mode === 'sticky-balanced'
              ? { account_id: syntheticMainAccountUuid, credential_id: 'local' }
              : null
            : { refused: { code: 'concurrency_full', resets_at_ms: reset } },
      }))
      const started = Date.now()
      const response = await f.send()
      expect(Date.now() - started).toBeLessThan(4_000)
      expect(choices).toBe(2)
      expect(response.status).toBe(429)
      expect(await response.json()).toMatchObject({
        error: { code: 'concurrency_full' },
      })
      expect(f.sends).toHaveLength(1)
    })
  }

  for (const mode of ['sticky-balanced', 'main-first'] as const) {
    const main = {
      account_id: syntheticMainAccountUuid,
      credential_id: 'local',
    }
    const fallback = {
      account_id: syntheticFallbackAccountUuid(0),
      credential_id: 'local',
    }
    const limit = () =>
      new Response(
        JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }),
        {
          status: 429,
          headers: {
            'anthropic-ratelimit-unified-status': 'rejected',
            'anthropic-ratelimit-unified-5h-status': 'rejected',
            'anthropic-ratelimit-unified-5h-reset': String(
              Math.floor(Date.now() / 1000) + 3600,
            ),
          },
        },
      )
    /** The first `refusals` sends hit the limit; `answers` follow in order. */
    const waiting = async (
      answers: unknown[],
      refusals = 1,
      orderedQuota?: Parameters<typeof fixture>[6],
    ) => {
      let sends = 0
      const f = await fixture(
        'normal',
        () =>
          ++sends > refusals
            ? new Response('ok', { headers: { 'request-id': 'req_ok' } })
            : limit(),
        undefined,
        mode,
        false,
        'ses_relay_oc1',
        orderedQuota,
      )
      const asks: Record<string, unknown>[] = []
      setRouting(() => ({
        accountFor: async (request: Record<string, unknown>) => {
          asks.push(request)
          const answer = answers.shift()
          return typeof answer === 'function' ? answer() : answer
        },
      }))
      return { ...f, asks }
    }
    const full =
      (waitMs = 20) =>
      () => ({
        refused: {
          code: 'concurrency_full',
          resets_at_ms: Date.now() + waitMs,
          reason: 'saved_reset',
        },
      })

    test(`${mode} waits after a refusal and sends again on the same account`, async () => {
      const f = await waiting([main, full(), full(), full(), main])
      expect((await f.send()).status).toBe(200)
      expect(f.sends).toEqual([mainBearer, mainBearer])
      expect(f.asks).toHaveLength(5)
      expect(f.asks.slice(2)).toEqual(Array(3).fill(f.asks[1]))
      expect(
        (f.asks[1]?.candidates as { accounts: unknown[] } | undefined)
          ?.accounts,
      ).toEqual(expect.arrayContaining([main, fallback]))
    })

    test(`${mode} waits after a refusal and sends on another account whose reading is at 100%`, async () => {
      const f = await waiting([main, full(), fallback], 1, { evidence: 'poll' })
      expect((await f.send()).status).toBe(200)
      expect(f.sends).toEqual([mainBearer, fallbackBearer])
    })

    test(`${mode} trusts routing's answer after a wait although another session's refusal and a usage check at 100% arrived meanwhile`, async () => {
      const late = Promise.withResolvers<Response>()
      let sends = 0
      const f = await fixture(
        'normal',
        () => {
          sends++
          return sends === 1
            ? late.promise
            : sends === 2
              ? limit()
              : new Response('ok', { headers: { 'request-id': 'req_ok' } })
        },
        undefined,
        mode,
      )
      const otherSession = 'ses_relay_oc1_other'
      let other: Promise<Response> | undefined
      const otherAnswers: unknown[] = [main]
      const answers: unknown[] = [
        main,
        full(),
        async () => {
          late.resolve(limit())
          await (await other)?.text()
          // A usage check that was read just before the reset ends now too.
          const { nativeAccounts } = f
          const admitted = await nativeAccounts.authorizeLocal('main')
          if (admitted.status !== 'usable') throw new Error(admitted.status)
          const checkedAt = Date.now()
          await nativeAccounts.publishLocal(admitted.subject, {
            quota: {
              source: 'poll',
              checkedAt,
              accountIdentity: admitted.subject.binding.identity,
              five_hour: {
                usedPercent: 100,
                remainingPercent: 0,
                checkedAt,
                resetsAt: new Date(checkedAt + 3_600_000).toISOString(),
              },
              seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt },
            },
          })
          return main
        },
      ]
      setRouting((sessionId) => ({
        accountFor: async () => {
          if (sessionId === otherSession)
            return (
              otherAnswers.shift() ?? {
                refused: { code: 'account_limit_exhausted' },
              }
            )
          const answer = answers.shift()
          return typeof answer === 'function' ? answer() : answer
        },
      }))
      other = f.send(undefined, { 'x-session-affinity': otherSession })
      while (!sends) await Bun.sleep(1)
      expect((await f.send()).status).toBe(200)
      expect(f.sends).toEqual([mainBearer, mainBearer, mainBearer])
    })

    for (const [refusal, response] of [
      ['a 403', () => new Response('{}', { status: 403 })],
      [
        'a 429 with only a delay',
        () =>
          new Response('{}', { status: 429, headers: { 'retry-after': '30' } }),
      ],
    ] as const)
      test(`${mode} does not take back after a wait a login that answered ${refusal}`, async () => {
        const f = await fixture('normal', response, undefined, mode)
        const answers: unknown[] = [main, full(), main]
        setRouting(() => ({
          accountFor: async () => {
            const answer = answers.shift() ?? null
            return typeof answer === 'function' ? answer() : answer
          },
        }))
        await (await f.send()).text()
        expect(f.sends.filter((login) => login === mainBearer)).toHaveLength(1)
      })

    for (const named of [true, false])
      test(`${mode} a task on extra usage waits when its budget ends (refusal names the included limit: ${named})`, async () => {
        const included = {
          'anthropic-ratelimit-unified-5h-utilization': '1.02',
          'anthropic-ratelimit-unified-5h-reset': String(
            Math.floor(Date.now() / 1000) + 3600,
          ),
        }
        let sends = 0
        const f = await fixture(
          'extra usage',
          () =>
            ++sends === 2
              ? new Response(
                  '{"type":"error","error":{"type":"rate_limit_error"}}',
                  {
                    status: 429,
                    headers: {
                      'anthropic-ratelimit-unified-status': 'rejected',
                      'anthropic-ratelimit-unified-overage-status': 'rejected',
                      'retry-after': '3600',
                      ...(named && {
                        ...included,
                        'anthropic-ratelimit-unified-5h-status': 'rejected',
                      }),
                    },
                  },
                )
              : new Response('ok', {
                  headers: { 'request-id': 'req_ok', ...included },
                }),
          undefined,
          mode,
        )
        const answers: unknown[] = [main, main, full(), full(), main]
        let asks = 0
        setRouting(() => ({
          accountFor: async () => {
            asks++
            const answer = answers.shift() ?? null
            return typeof answer === 'function' ? answer() : answer
          },
        }))
        const { policyStorage } = await f.nativeAccounts.read()
        expect(policyStorage.routing?.useExtraUsage).toBe(true)
        // The first step runs on extra usage and is served.
        expect(await (await f.send()).text()).toBe('ok')
        expect(f.sends).toEqual([mainBearer])
        expect((await f.send()).status).toBe(200)
        expect(f.sends).toEqual([mainBearer, mainBearer, mainBearer])
        expect(asks).toBe(5)
      })

    test(`${mode} a task on extra usage does not go on without a wait on the account whose budget ended`, async () => {
      const f = await fixture(
        'extra usage',
        () =>
          new Response('{"type":"error","error":{"type":"rate_limit_error"}}', {
            status: 429,
            headers: {
              'anthropic-ratelimit-unified-status': 'rejected',
              'anthropic-ratelimit-unified-overage-status': 'rejected',
            },
          }),
        undefined,
        mode,
      )
      setRouting(() => ({ accountFor: async () => main }))
      expect((await f.send()).status).toBe(429)
      expect(f.sends.filter((login) => login === mainBearer)).toHaveLength(1)
    })

    test(`${mode} names the earliest reset when a wait for a saved reset runs out`, async () => {
      const f = await waiting([main, full(5 * 60_000)])
      const response = await f.send()
      expect(response.status).toBe(429)
      const { error } = (await response.json()) as {
        error: { message: string }
      }
      expect(error.message).toMatch(
        /^Every Claude account is at its usage limit\. The earliest reset is \d\d:\d\d UTC \(in (60 min|1 h)\)\. Retrying when a saved reset is done\.$/,
      )
    })

    test(`${mode} ends a wait after a refusal with routing's refusal, without a send`, async () => {
      const f = await waiting([
        main,
        full(),
        { refused: { code: 'account_limit_exhausted' } },
      ])
      const response = await f.send()
      expect(response.status).toBe(429)
      expect(await response.json()).toMatchObject({
        error: {
          code: 'account_limit_exhausted',
          message: expect.stringMatching(
            /^Every Claude account is at its usage limit\. The earliest reset is \d\d:\d\d UTC \(in (60 min|1 h)\)\.$/,
          ),
        },
      })
      expect(f.sends).toEqual([mainBearer])
    })

    test(`${mode} ends a wait after a refusal when the request is aborted`, async () => {
      const controller = new AbortController()
      const f = await waiting([
        main,
        () => {
          setTimeout(() => controller.abort(), 10)
          return full(60_000)()
        },
      ])
      await expect(
        f.send(undefined, undefined, controller.signal),
      ).rejects.toMatchObject({ name: 'AbortError' })
      expect(f.asks).toHaveLength(2)
      expect(f.sends).toEqual([mainBearer])
    })
  }

  for (const mode of ['main-first', 'sticky-balanced'] as const)
    test(`${mode} uses the refused account that routing names again at once, once per request`, async () => {
      const f = await fixture(
        'normal',
        () =>
          new Response('{"type":"error","error":{"type":"rate_limit_error"}}', {
            status: 429,
            headers: {
              'anthropic-ratelimit-unified-status': 'rejected',
              'anthropic-ratelimit-unified-5h-status': 'rejected',
              'anthropic-ratelimit-unified-5h-reset': String(
                Math.floor(Date.now() / 1000) + 3600,
              ),
            },
          }),
        undefined,
        mode,
      )
      setRouting(() => ({
        accountFor: async () => ({
          account_id: syntheticMainAccountUuid,
          credential_id: 'local',
        }),
      }))
      expect((await f.send()).status).toBe(429)
      expect(f.sends.slice(0, 2)).toEqual([mainBearer, mainBearer])
      expect(f.sends.slice(2)).not.toContain(mainBearer)
    })

  test('main-first takes an account back only once per request', async () => {
    const main = {
      account_id: syntheticMainAccountUuid,
      credential_id: 'local',
    }
    let sends = 0
    const f = await fixture(
      'normal',
      () => {
        sends++
        return new Response('{}', {
          status: 429,
          headers: {
            'anthropic-ratelimit-unified-status': 'rejected',
            'anthropic-ratelimit-unified-5h-status': 'rejected',
            'anthropic-ratelimit-unified-5h-reset': String(
              Math.floor(Date.now() / 1000) + 3600,
            ),
          },
        })
      },
      undefined,
      'main-first',
    )
    let asks = 0
    setRouting(() => ({
      accountFor: async () =>
        ++asks % 2
          ? main
          : {
              refused: {
                code: 'concurrency_full',
                resets_at_ms: Date.now() + 10,
              },
            },
    }))
    expect((await f.send()).status).toBe(429)
    expect(f.sends.filter((bearer) => bearer === mainBearer)).toHaveLength(2)
    expect(sends).toBeLessThanOrEqual(3)
  })

  test.each(['floor', 'reserve', 'unknown quota'])(
    'routing quota trust serves OC1 advice despite %s',
    async (mode) => {
      const f = await fixture(mode)
      setRouting(() => ({
        accountFor: async () => ({
          account_id: syntheticFallbackAccountUuid(0),
          credential_id: 'local',
        }),
      }))
      expect((await f.send()).status).toBe(200)
      expect(f.sends).toEqual(['Bearer sk-ant-oat01-fallback-access'])
    },
  )

  test('OC1 refusal retry uses the same routed account below its general quota floor', async () => {
    let sends = 0
    const f = await fixture('refusal floor', () => {
      const response = refusalThinkingReply(
        ++sends === 1 ? SOURCE_MODEL : TARGET_MODEL,
      )
      response.headers.delete('anthropic-ratelimit-unified-5h-utilization')
      response.headers.delete('anthropic-ratelimit-unified-7d-utilization')
      return response
    })
    setRouting(() => ({
      accountFor: async () => ({
        account_id: syntheticFallbackAccountUuid(0),
        credential_id: 'local',
      }),
    }))
    const response = await f.send({
      model: SOURCE_MODEL,
      stream: true,
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hello' }],
    })
    expect(await response.text()).toContain(TARGET_SIGNATURE)
    expect(f.sends).toEqual(
      Array(2).fill('Bearer sk-ant-oat01-fallback-access'),
    )
    expect(f.bodies.map((body) => JSON.parse(body).model)).toEqual([
      SOURCE_MODEL,
      TARGET_MODEL,
    ])
  })

  test('OC1 refusal retry does not send once the refusal used up the included limit', async () => {
    const f = await fixture('refusal floor', () => {
      const response = refusalThinkingReply(SOURCE_MODEL)
      response.headers.set('anthropic-ratelimit-unified-7d-utilization', '1.0')
      response.headers.set(
        'anthropic-ratelimit-unified-7d-reset',
        String(Math.ceil(Date.now() / 1000) + 3600),
      )
      return response
    })
    setRouting(() => ({
      accountFor: async () => ({
        account_id: syntheticFallbackAccountUuid(0),
        credential_id: 'local',
      }),
    }))
    const response = await f.send({
      model: SOURCE_MODEL,
      stream: true,
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hello' }],
    })
    await response.text()
    expect(f.sends).toEqual(['Bearer sk-ant-oat01-fallback-access'])
  })

  test('a signed-out routing pick is replaced by our own OC1 subscription', async () => {
    const f = await fixture('signed out')
    const reports: any[] = []
    setRouting(() => ({
      accountFor: async () => ({
        account_id: syntheticFallbackAccountUuid(0),
        credential_id: 'local',
      }),
      report: (value: unknown) => reports.push(value),
    }))
    expect((await f.send()).status).toBe(200)
    expect(f.sends).toEqual(['Bearer sk-ant-oat01-main-access'])
    expect(
      reports.some((report) => report.outcome === 'credential_refused'),
    ).toBe(false)
  })

  test('no accessor and undefined advice leave OC1 request bytes and choice unchanged', async () => {
    const f = await fixture()
    expect((await f.send()).status).toBe(200)
    setRouting(() => ({ accountFor: async () => undefined }))
    expect((await f.send()).status).toBe(200)
    expect(f.sends).toEqual([
      'Bearer sk-ant-oat01-main-access',
      'Bearer sk-ant-oat01-main-access',
    ])
    expect(f.bodies[1]).toBe(f.bodies[0])
  })

  test('an eligible hold returns 429 and capped Retry-After without sending', async () => {
    const f = await fixture()
    const reports: Record<string, unknown>[] = []
    setRouting(() => ({
      accountFor: async () => ({
        account_id: syntheticFallbackAccountUuid(0),
        credential_id: 'local',
        hold: { retry_after_ms: 9_000_000 },
      }),
      report: (report: Record<string, unknown>) => reports.push(report),
    }))
    const response = await f.send()
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe(
      String(ROUTING_HOLD_LIMIT_MS / 1000),
    )
    expect(f.sends).toEqual([])
    expect(reports.filter((report) => report.kind === 'wait')).toEqual([
      {
        kind: 'wait',
        phase: 'start',
        wait_id: expect.any(String),
        reason: 'routing_hold',
        next_ms: expect.any(Number),
        message: 'Waiting for shared routing to release the request.',
      },
    ])
    delete globals[key]
    await (await f.send()).text()
    expect(f.sends.at(-1)).toBe('Bearer sk-ant-oat01-fallback-access')
  })

  test('an unknown held account cannot replace our no-route response', async () => {
    const f = await fixture('blocked')
    const baseline = await f.send()
    const baselineBody = await baseline.text()
    setRouting(() => ({
      accountFor: async () => ({
        account_id: 'unknown',
        credential_id: 'unknown',
        hold: { retry_after_ms: 123_000 },
      }),
    }))
    const response = await f.send()
    expect(response.status).toBe(baseline.status)
    expect(response.headers.get('retry-after')).toBe(
      baseline.headers.get('retry-after'),
    )
    expect(await response.text()).toBe(baselineBody)
    expect(f.sends).toEqual([])
  })

  test('a served 200 at 0.996 sends only served with the raw utilization', async () => {
    const f = await fixture(
      'normal',
      () =>
        new Response('ok', {
          headers: {
            'anthropic-ratelimit-unified-5h-utilization': '0.996',
          },
        }),
    )
    const reports: unknown[] = []
    setRouting(() => ({
      accountFor: async () => null,
      report: (report: { kind?: string }) => {
        if (report.kind !== 'billing') reports.push(report)
      },
    }))
    await (await f.send()).text()
    expect(reports).toEqual([
      {
        account_id: syntheticMainAccountUuid,
        outcome: 'served',
        headers: {
          'anthropic-ratelimit-unified-5h-utilization': '0.996',
        },
        started_at_ms: expect.any(Number),
      },
    ])
  })

  describe('questions and times of each send', () => {
    let now = 0
    let date: { mockRestore: () => void } | undefined
    beforeEach(() => {
      now = Date.now()
      date = spyOn(Date, 'now').mockImplementation(() => now)
    })
    afterEach(() => {
      date?.mockRestore()
      sessionCacheActivity.forget(sessionId)
    })
    // These tests move the clock, so their session is not shared with others.
    const sessionId = 'ses_relay_oc1_questions'
    const questionFixture = (
      responseFor: () => Response | Promise<Response>,
      routingMode?: 'sticky-balanced' | 'main-first',
    ) =>
      fixture('normal', responseFor, undefined, routingMode, false, sessionId)

    type Wire = Record<string, unknown>
    const main = {
      account_id: syntheticMainAccountUuid,
      credential_id: 'local',
    }
    const fallback = {
      account_id: syntheticFallbackAccountUuid(0),
      credential_id: 'local',
    }
    function observeRouting(answer: (ask: number) => unknown) {
      const asks: Wire[] = []
      const reports: Wire[] = []
      setRouting(() => ({
        accountFor: async (ask: Wire) => answer(asks.push(ask)),
        report: (report: Wire) => {
          if (report.outcome === 'served' || report.outcome === 'exhausted')
            if (report.kind === undefined) reports.push(report)
        },
      }))
      return { asks, reports }
    }
    const served = () => new Response('ok')
    const limited = () =>
      new Response('limited', {
        status: 429,
        headers: {
          'anthropic-ratelimit-unified-5h-status': 'rejected',
          'anthropic-ratelimit-unified-5h-reset': String(
            Math.floor(now / 1000) + 3600,
          ),
        },
      })

    test.each(['sticky-balanced', 'main-first'] as const)(
      'a late served names its own request, not the one that hit a limit (%s)',
      async (routingMode) => {
        const late = Promise.withResolvers<void>()
        const firstSent = Promise.withResolvers<void>()
        let sends = 0
        const f = await questionFixture(() => {
          sends++
          if (sends === 1) {
            firstSent.resolve()
            return late.promise.then(served)
          }
          if (sends > 2) return served()
          now += 250
          return limited()
        }, routingMode)
        const { asks, reports } = observeRouting((ask) =>
          ask < 3 ? main : fallback,
        )
        const start = now
        const first = f.send()
        await firstSent.promise
        now += 1_000
        expect((await f.send()).status).toBe(200)
        now += 1_000
        late.resolve()
        expect((await first).status).toBe(200)
        await Bun.sleep(10)

        expect(f.sends).toEqual([mainBearer, mainBearer, fallbackBearer])
        expect(asks).toHaveLength(3)
        expect(asks[0]?.request_id).not.toBe(asks[1]?.request_id)
        expect(reports).toHaveLength(3)
        expect(reports[0]).toMatchObject({
          account_id: main.account_id,
          outcome: 'exhausted',
          request_id: asks[1]?.request_id,
          started_at_ms: start + 1_000,
          observed_at_ms: start + 1_250,
        })
        expect(reports[1]).toMatchObject({
          account_id: fallback.account_id,
          outcome: 'served',
          request_id: asks[2]?.request_id,
          started_at_ms: start + 1_250,
        })
        expect(reports[2]).toMatchObject({
          account_id: main.account_id,
          outcome: 'served',
          request_id: asks[0]?.request_id,
          started_at_ms: start,
        })
        for (const report of reports.slice(1))
          expect(report).not.toHaveProperty('observed_at_ms')
      },
    )

    test('the uncompressed resend keeps the question and has its own start', async () => {
      let sends = 0
      const f = await questionFixture(() => {
        if (++sends > 1) return served()
        now += 1_000
        return new Response('Bad Request', { status: 400 })
      })
      const { asks, reports } = observeRouting(() => main)
      const start = now
      const response = await f.send({
        model: 'claude-sonnet-5',
        messages: [{ role: 'user', content: 'x'.repeat(9_000) }],
        max_tokens: 10,
      })
      expect(response.status).toBe(200)
      await Bun.sleep(10)
      expect(f.sends).toHaveLength(2)
      expect(asks).toHaveLength(1)
      expect(reports).toEqual([
        expect.objectContaining({
          outcome: 'served',
          request_id: asks[0]?.request_id,
          started_at_ms: start + 1_000,
        }),
      ])
    })

    test('a send of the fallback model reports its start without the question about another model', async () => {
      const f = await questionFixture(() => {
        now += 1_000
        const { model } = JSON.parse(f.bodies.at(-1) ?? '{}')
        return new Response(
          [
            {
              type: 'message_start',
              message: { id: 'msg_oc1', model, usage: { input_tokens: 12 } },
            },
            ...(model === SOURCE_MODEL
              ? []
              : [
                  {
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'text', text: 'answer' },
                  },
                  { type: 'content_block_stop', index: 0 },
                ]),
            {
              type: 'message_delta',
              delta:
                model === SOURCE_MODEL
                  ? {
                      stop_reason: 'refusal',
                      stop_details: {
                        type: 'refusal',
                        category: 'bio',
                        fallback_credit_token: 'synthetic-credit',
                      },
                    }
                  : { stop_reason: 'end_turn' },
              usage: { output_tokens: 2 },
            },
            { type: 'message_stop' },
          ]
            .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      })
      const { asks, reports } = observeRouting(() => main)
      const start = now
      const refused = [{ role: 'user', content: 'hello' }]
      const nextStep = [
        ...refused,
        { role: 'assistant', content: 'answer' },
        { role: 'user', content: 'continue' },
      ]
      for (const messages of [refused, nextStep])
        await (
          await f.send({
            model: SOURCE_MODEL,
            stream: true,
            max_tokens: 100,
            messages,
          })
        ).text()
      await Bun.sleep(10)
      expect(f.bodies.map((body) => JSON.parse(body).model)).toEqual([
        SOURCE_MODEL,
        TARGET_MODEL,
        TARGET_MODEL,
      ])
      expect(reports.map((report) => report.request_id)).toEqual([
        asks[0]?.request_id,
        undefined,
      ])
      expect(reports.map((report) => report.started_at_ms)).toEqual([
        start,
        start + 2_000,
      ])
    })

    test('a silent routing leaves out the question and still reports the start', async () => {
      const f = await questionFixture(served)
      const { reports } = observeRouting(() => null)
      const start = now
      expect((await f.send()).status).toBe(200)
      await Bun.sleep(10)
      expect(reports).toEqual([
        expect.objectContaining({ outcome: 'served', started_at_ms: start }),
      ])
      expect(reports[0]).not.toHaveProperty('request_id')
    })

    test('overlapping requests of two sessions keep their own questions', async () => {
      const f = await questionFixture(served)
      const { asks, reports } = observeRouting(() => main)
      await Promise.all([
        f.send(),
        f.send(undefined, { 'x-session-affinity': `${sessionId}_other` }),
      ])
      await Bun.sleep(10)
      const ids = asks.map((ask) => String(ask.request_id)).sort()
      expect(new Set(ids).size).toBe(2)
      expect(reports.map((report) => String(report.request_id)).sort()).toEqual(
        ids,
      )
    })

    test('an in-stream limit names its send and the moment the error was read', async () => {
      const f = await questionFixture(() => {
        now += 250
        return new Response(
          'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"limited"}}\n\n',
          {
            headers: {
              'content-type': 'text/event-stream',
              'anthropic-ratelimit-unified-5h-status': 'rejected',
            },
          },
        )
      })
      const { asks, reports } = observeRouting((ask) =>
        ask === 1 ? main : null,
      )
      const start = now
      await f.send()
      await Bun.sleep(10)
      expect(
        reports.find((report) => report.outcome === 'exhausted'),
      ).toMatchObject({
        account_id: main.account_id,
        request_id: asks[0]?.request_id,
        started_at_ms: start,
        observed_at_ms: start + 250,
      })
    })
  })

  for (const streaming of [false, true]) {
    test(`${streaming ? 'stream rate limit' : '429'} reports upstream 7d exhaustion before a sticky hold rewrites Retry-After`, async () => {
      const reset = Math.floor(Date.now() / 1000) + 120
      const f = await fixture(
        'normal',
        () =>
          new Response(
            streaming
              ? 'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"limited"}}\n\n'
              : 'limited',
            {
              status: streaming ? 200 : 429,
              headers: {
                'content-type': streaming ? 'text/event-stream' : 'text/plain',
                'retry-after': '999999',
                'anthropic-ratelimit-unified-7d-utilization': '1.0',
                'anthropic-ratelimit-unified-7d-reset': String(reset),
              },
            },
          ),
      )
      const reports: Array<{ outcome: string; [key: string]: unknown }> = []
      setRouting(() => ({
        accountFor: async () => null,
        report: (report: { outcome: string; [key: string]: unknown }) =>
          reports.push(report),
      }))
      const response = await f.send()
      expect(response.status).toBe(429)
      expect(Number(response.headers.get('retry-after'))).toBeLessThanOrEqual(
        140,
      )
      expect(f.sends).toHaveLength(1)
      expect(reports).toContainEqual(
        expect.objectContaining({
          kind: 'wait',
          phase: 'start',
          reason: 'account_limit',
          next_ms: expect.any(Number),
        }),
      )
      expect(
        reports.filter((report) => report.outcome === 'exhausted'),
      ).toEqual([
        {
          account_id: syntheticMainAccountUuid,
          outcome: 'exhausted',
          window: '7d',
          resets_at: reset * 1000,
          started_at_ms: expect.any(Number),
          observed_at_ms: expect.any(Number),
        },
      ])
      await response.body?.cancel()
    })
  }

  for (const { mode, modelId, pool } of [
    { mode: 'fable', modelId: undefined, pool: 'fable' },
    { mode: 'fable', modelId: 'Claude-Fable-Pool', pool: 'claude-fable-pool' },
    { mode: 'fable', modelId: 'Fable Pool', pool: 'fable' },
    { mode: 'fable-without-poll', modelId: undefined, pool: 'fable' },
  ]) {
    test(`Fable 429 (${mode}, model id ${modelId}) reports pool ${pool} on OpenCode 1`, async () => {
      let calls = 0
      const f = await fixture(
        mode,
        () =>
          ++calls === 1
            ? new Response('limited', {
                status: 429,
                headers: {
                  'anthropic-ratelimit-unified-7d_fable-status': 'rejected',
                },
              })
            : new Response('ok'),
        modelId,
      )
      const reports: Array<{ outcome: string; [key: string]: unknown }> = []
      setRouting(() => ({
        accountFor: async () => null,
        report: (report: (typeof reports)[number]) => reports.push(report),
      }))
      const response = await f.send()
      await response.body?.cancel()
      expect(
        reports.filter((report) => report.outcome === 'exhausted'),
      ).toEqual([
        {
          account_id: syntheticMainAccountUuid,
          outcome: 'exhausted',
          window: '7d',
          pool,
          started_at_ms: expect.any(Number),
          observed_at_ms: expect.any(Number),
        },
      ])
    })
  }

  test('Fable 5.2 429 with only a 7d_oi rejection reports its weekly pool on OpenCode 1', async () => {
    let calls = 0
    const f = await fixture('fable-without-poll', () =>
      ++calls === 1
        ? new Response('limited', {
            status: 429,
            headers: {
              'anthropic-ratelimit-unified-status': 'rejected',
              'anthropic-ratelimit-unified-7d-status': 'allowed',
              'anthropic-ratelimit-unified-7d-utilization': '0.55',
              'anthropic-ratelimit-unified-7d_oi-status': 'rejected',
              'anthropic-ratelimit-unified-7d_oi-utilization': '1.0',
              'anthropic-ratelimit-unified-7d_oi-reset': '1796184000',
            },
          })
        : new Response('ok'),
    )
    const reports: Array<{ outcome: string; [key: string]: unknown }> = []
    setRouting(() => ({
      accountFor: async () => null,
      report: (report: (typeof reports)[number]) => reports.push(report),
    }))
    const response = await f.send({
      model: 'claude-fable-5-2',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 10,
    })
    await response.body?.cancel()
    expect(reports.filter((report) => report.outcome === 'exhausted')).toEqual([
      {
        account_id: syntheticMainAccountUuid,
        outcome: 'exhausted',
        window: '7d',
        pool: 'fable',
        resets_at: 1_796_184_000_000,
        started_at_ms: expect.any(Number),
        observed_at_ms: expect.any(Number),
      },
    ])
  })
})
