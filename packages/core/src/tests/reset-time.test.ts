import { afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AccountQuotaWindow,
  type AccountStorage,
  getQuotaNextRefreshAt,
  type OAuthQuotaSnapshot,
  quotaRefusalTiming,
  quotaWindowHasReset,
} from '../accounts.ts'
import { buildPrimeAccountStatuses, PrimeManager } from '../prime.ts'
import {
  latestRejectedScopedQuotaWindow,
  quotaExhaustionFromHeaders,
} from '../quota-headers.ts'
import { joinQuota } from '../quota-join.ts'
import { reportRoutingResponse } from '../routing-reports.ts'
import {
  createExhaustedNoRouteResponse,
  decideStickyQuotaFailure,
  stickyQuotaBlockerInForce,
  stickyRetainRetryHeaders,
  stickyRouteCandidateWeight,
} from '../sticky-routing.ts'

const now = Date.UTC(2030, 0, 2, 3)
const reset = Date.UTC(2030, 0, 2, 3, 4, 5)
const zoneLess = '2030-01-02T03:04:05'
const explicitOffset = '2030-01-02T04:04:05+01:00'
const testZone = 'Asia/Tokyo'

const window = (
  remainingPercent: number,
  resetsAt?: string,
): AccountQuotaWindow => ({
  checkedAt: now,
  remainingPercent,
  usedPercent: 100 - remainingPercent,
  resetsAt,
})

const exhaustedQuota = (resetsAt: string): OAuthQuotaSnapshot => ({
  source: 'poll',
  accountIdentity: 'account',
  five_hour: window(0, resetsAt),
  seven_day: window(100),
})

if (process.env.TZ !== testZone) {
  test('quota reset regressions run with a positive local UTC offset', () => {
    // Set TZ before Bun starts so its date cache and other test files cannot
    // override the local zone used by these assertions.
    const child = Bun.spawnSync([process.execPath, 'test', import.meta.path], {
      env: { ...process.env, TZ: testZone },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (!child.success) throw new Error(child.stderr.toString())
  })
} else {
  beforeAll(() => {
    expect(new Date(now).getTimezoneOffset()).toBe(-540)
  })
  afterEach(() => setSystemTime())

  test('quota join ties zone-less and explicit resets for the same UTC instant', () => {
    const offsetReset = '2030-01-02T02:04:05-01:00'
    expect(Date.parse(offsetReset)).toBe(reset)
    const zoneless = exhaustedQuota(zoneLess)
    const explicit = exhaustedQuota(offsetReset)
    // At equal clocks and utilization, equivalent resets leave the choice to
    // the stable text tie-break. The zone-less timestamp sorts later.
    expect(joinQuota(zoneless, explicit, now).five_hour?.resetsAt).toBe(
      zoneLess,
    )
    expect(joinQuota(explicit, zoneless, now).five_hour?.resetsAt).toBe(
      zoneLess,
    )
    const later = '2030-01-02T02:05:05-01:00'
    expect(
      joinQuota(zoneless, exhaustedQuota(later), now).five_hour?.resetsAt,
    ).toBe(later)
  })

  test('sticky candidate weight uses UTC hours until quota reset', () => {
    const weight = (resetsAt: string) =>
      stickyRouteCandidateWeight({
        candidate: {
          accountId: 'account',
          order: 0,
          quota: { five_hour: window(60, resetsAt), seven_day: window(100) },
        },
        family: 'general',
        storage: {
          version: 1,
          accounts: [],
          quota: { minimumRemaining: { five_hour: 0, seven_day: 0 } },
        },
        now,
      })
    const control = weight('2030-01-02T05:00:00Z')
    expect(control).toBe(30)
    expect(weight('2030-01-02T05:00:00')).toBe(control)
  })

  test('sticky quota failure holds until the UTC reset', () => {
    const decide = (resetsAt: string) =>
      decideStickyQuotaFailure({
        quota: exhaustedQuota(resetsAt),
        now,
        holdUntil: now + 300_000,
      })
    const control = decide(explicitOffset)
    expect(control).toEqual({
      action: 'hold',
      reason: 'five-hour-short-reset',
      retryAfterSeconds: 245,
    })
    expect(decide(zoneLess)).toEqual(control)
  })

  test('sticky refusal displays the UTC time from the exhausted window reset', async () => {
    const refusal = async (resetsAt: string) => {
      const blocker = stickyQuotaBlockerInForce({
        quota: exhaustedQuota(resetsAt),
        now,
      })
      const response = createExhaustedNoRouteResponse({
        exhausted: blocker ? [blocker] : [],
        now,
      })
      return (await response.json()) as { error: { message: string } }
    }
    const control = await refusal(explicitOffset)
    expect(control.error.message).toContain('The earliest reset is 03:04 UTC')
    expect(await refusal(zoneLess)).toEqual(control)
  })

  test('retained retry shortens to a zone-less reset and preserves the header', () => {
    const name = 'anthropic-ratelimit-tokens-reset'
    const retry = (value: string) =>
      stickyRetainRetryHeaders(new Headers({ [name]: value }), reset - 25_000)
    const control = retry(explicitOffset)
    expect(control.get('retry-after')).toBe('25')
    expect(control.get('retry-after-ms')).toBe('25000')
    const headers = retry(zoneLess)
    expect(headers.get('retry-after')).toBe(control.get('retry-after'))
    expect(headers.get('retry-after-ms')).toBe(control.get('retry-after-ms'))
    expect(headers.get(name)).toBe(zoneLess)
  })

  test('a quota window expires at the UTC reset', () => {
    for (const resetsAt of [explicitOffset, zoneLess]) {
      expect(quotaWindowHasReset(window(0, resetsAt), reset - 1)).toBe(false)
      expect(quotaWindowHasReset(window(0, resetsAt), reset)).toBe(true)
    }
  })

  test('a zone-less quota window does not expire before the fractional reset', () => {
    const quotaWindow = window(0, `${zoneLess}.125`)
    expect(quotaWindowHasReset(quotaWindow, reset + 124)).toBe(false)
    expect(quotaWindowHasReset(quotaWindow, reset + 125)).toBe(true)
  })

  test('a malformed reset keeps the confirmed sticky blocker without a reset time', () => {
    expect(
      stickyQuotaBlockerInForce({
        quota: exhaustedQuota('not-a-date'),
        now,
      }),
    ).toEqual({ reason: 'five-hour', limitName: '5-hour' })
  })

  test('quota refusal timing reports the UTC reset', () => {
    const timing = (resetsAt: string) =>
      quotaRefusalTiming({
        readings: [
          { quota: exhaustedQuota(resetsAt), accountIdentity: 'account' },
        ],
        now,
      })
    const control = timing(explicitOffset)
    expect(control.resetAt).toBe(reset)
    expect(timing(zoneLess)).toEqual(control)
  })

  test('quota refresh scheduling uses the UTC reset for a blocked window', () => {
    const storage: AccountStorage = {
      version: 1,
      accounts: [],
      quota: { checkIntervalMinutes: 15, minimumRemaining: { five_hour: 1 } },
    }
    const next = (resetsAt: string) =>
      getQuotaNextRefreshAt(exhaustedQuota(resetsAt), storage, now)
    const control = next(explicitOffset)
    expect(control).toBe(reset + 60_000)
    expect(next(zoneLess)).toBe(control)
  })

  test('Prime account status shows the same due instant for a UTC reset without an offset', () => {
    const due = (resetsAt: string) =>
      buildPrimeAccountStatuses({
        version: 1,
        accounts: [],
        quota: { mainQuota: { five_hour: window(100, resetsAt) } },
      })[0]?.nextDueAt
    const control = due(explicitOffset)
    expect(control).toBe(reset + 60_000)
    expect(due(zoneLess)).toBe(control)
  })

  test('Prime waits until one minute after a zone-less stored UTC reset', async () => {
    for (const resetsAt of [explicitOffset, zoneLess]) {
      const root = await mkdtemp(join(tmpdir(), 'prime-reset-time-'))
      let clock = reset + 59_999
      let polls = 0
      let sends = 0
      const prime = new PrimeManager({
        storagePath: join(root, 'accounts.json'),
        markerDir: root,
        now: () => clock,
        loadStorage: async () => ({
          version: 1,
          main: { type: 'opencode', provider: 'anthropic' },
          accounts: [],
          prime: { enabled: true },
          quota: { mainQuota: { five_hour: window(100, resetsAt) } },
        }),
        getAccountEvidence: async () => ({ lineage: '0123456789abcdef' }),
        refreshQuota: async () => {
          polls++
          return { fresh: true, quota: {} }
        },
        sendPrime: async () => {
          sends++
          return { ok: true, status: 200, ms: 1 }
        },
        recordSuccess: async () => ({
          count: 1,
          inputTokens: 0,
          outputTokens: 0,
          since: clock,
        }),
      })
      try {
        await prime.tick()
        expect(polls).toBe(0)
        expect(sends).toBe(0)
        clock++
        await prime.tick()
        expect(polls).toBe(1)
        expect(sends).toBe(1)
      } finally {
        prime.stop()
        await rm(root, { recursive: true, force: true })
      }
    }
  })

  test('routing reports a full stored scoped window with a future UTC reset', async () => {
    setSystemTime(now)
    const key = Symbol.for('cortexkit.routing')
    const globals = globalThis as Record<symbol, unknown>
    const original = globals[key]
    const report = async (resetsAt: string) => {
      const reports: unknown[] = []
      globals[key] = () => ({ report: (row: unknown) => reports.push(row) })
      reportRoutingResponse(
        'session',
        { accountIdentity: 'account' },
        new Headers(),
        429,
        'claude-fable-5-2',
        false,
        async () => ({
          source: 'poll',
          scoped: [
            {
              ...window(0, resetsAt),
              id: 'claude-weekly-scoped-fable',
              title: 'Fable',
              modelName: 'Fable',
            },
          ],
        }),
      )
      await Promise.resolve()
      await Promise.resolve()
      return reports
    }
    try {
      const control = await report(explicitOffset)
      expect(control).toEqual([
        {
          account_id: 'account',
          outcome: 'exhausted',
          window: '7d',
          pool: 'fable',
        },
      ])
      expect(await report(zoneLess)).toEqual(control)
    } finally {
      if (original === undefined) delete globals[key]
      else globals[key] = original
    }
  })

  test('quota header ingestion only accepts epoch resets and emits ISO strings with Z', () => {
    const headers = new Headers({
      'anthropic-ratelimit-unified-5h-status': 'rejected',
      'anthropic-ratelimit-unified-7d_fable-status': 'rejected',
    })
    const read = (value: string) => {
      headers.set('anthropic-ratelimit-unified-5h-reset', value)
      headers.set('anthropic-ratelimit-unified-7d_fable-reset', value)
      const quota = quotaExhaustionFromHeaders(headers, 'claude-fable-5-2', now)
      return [
        quota.five_hour?.resetsAt,
        quota.scoped?.[0]?.resetsAt,
        latestRejectedScopedQuotaWindow(headers)?.resetsAt,
      ]
    }
    expect(read(String(reset / 1000))).toEqual([
      '2030-01-02T03:04:05.000Z',
      '2030-01-02T03:04:05.000Z',
      reset,
    ])
    for (const value of [zoneLess, explicitOffset]) {
      expect(read(value)).toEqual([undefined, undefined, undefined])
    }
  })

  test('retained retry still shortens from an HTTP date or epoch seconds', () => {
    const resetHeader = 'anthropic-ratelimit-unified-5h-reset'
    for (const [name, value] of [
      ['retry-after', new Date(reset).toUTCString()],
      [resetHeader, String(reset / 1000)],
    ] as const) {
      const headers = stickyRetainRetryHeaders(
        new Headers({ [name]: value }),
        reset - 10_000,
      )
      expect(headers.get('retry-after')).toBe('10')
      expect(headers.get('retry-after-ms')).toBe('10000')
      if (name === resetHeader) expect(headers.get(resetHeader)).toBe(value)
    }
  })
}
