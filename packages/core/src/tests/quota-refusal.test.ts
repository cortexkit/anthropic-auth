import { expect, test } from 'bun:test'
import {
  type AccountStorage,
  type OAuthQuotaSnapshot,
  quotaRefusalTiming,
} from '../accounts.ts'
import { hostRetryResponse } from '../host-retry.ts'
import { createQuotaRefusalResponse } from '../quota-refusal.ts'
import {
  createStickyNoRouteResponse,
  stickyQuotaBlockerInForce,
  stickyQuotaExhaustionInForce,
} from '../sticky-routing.ts'

const now = Date.parse('2026-11-02T10:00:00Z')
const resetAt = now + 2 * 3_600_000
const quota = (
  checkedAt = now,
  accountIdentity = 'current',
): OAuthQuotaSnapshot => ({
  accountIdentity,
  five_hour: {
    remainingPercent: 0,
    usedPercent: 100,
    checkedAt,
    resetsAt: new Date(resetAt).toISOString(),
  },
  seven_day: {
    remainingPercent: 0,
    usedPercent: 100,
    checkedAt,
    resetsAt: new Date(resetAt).toISOString(),
  },
})
const storage = (maxSameAccountWait: '0' | '15' | 'max'): AccountStorage => ({
  version: 1,
  accounts: [],
  routing: { maxSameAccountWait },
})

test('wait_for_reset preserves the real pool reset through host response headers', () => {
  const timing = quotaRefusalTiming({
    readings: [{ quota: quota(), accountIdentity: 'current' }],
    storage: { ...storage('15'), routing: { waitForReset: true } },
    waitForReset: true,
    now,
  })
  const response = hostRetryResponse(
    createQuotaRefusalResponse('No route.', timing, now),
    now,
  )
  const delay = Number(response.headers.get('retry-after')) * 1000
  expect(delay).toBeGreaterThanOrEqual(2 * 3_600_000)
  expect(delay).toBeLessThanOrEqual(2 * 3_600_000 + 20_000)
})

test('wait_for_reset requires every eligible account to be blocked with a known reset', () => {
  const healthy = quota()
  healthy.five_hour!.remainingPercent = 50
  healthy.seven_day!.remainingPercent = 50
  const unknown = quota()
  unknown.seven_day!.resetsAt = undefined
  for (const other of [
    healthy,
    unknown,
    quota(now - 3_600_000),
    { ...quota(), accountIdentity: 'previous' },
  ]) {
    const timing = quotaRefusalTiming({
      readings: [
        { quota: quota(), accountIdentity: 'current' },
        { quota: other, accountIdentity: 'current' },
      ],
      storage: { ...storage('15'), routing: { waitForReset: true } },
      waitForReset: true,
      now,
    })
    expect(
      Number(
        hostRetryResponse(
          createQuotaRefusalResponse('No route.', timing, now),
          now,
        ).headers.get('retry-after'),
      ),
    ).toBeLessThanOrEqual(900)
  }
})

test('wait_for_reset uses the earliest fully unblocked account, including quota floors', () => {
  const later = quota()
  later.seven_day!.resetsAt = new Date(resetAt + 86_400_000).toISOString()
  const floorBlocked = quota()
  floorBlocked.five_hour!.remainingPercent = 10
  floorBlocked.seven_day!.remainingPercent = 50
  const timing = quotaRefusalTiming({
    readings: [
      { quota: later, accountIdentity: 'current' },
      { quota: floorBlocked, accountIdentity: 'current' },
    ],
    storage: {
      ...storage('15'),
      routing: { waitForReset: true },
      quota: { enabled: true, minimumRemaining: { five_hour: 20 } },
    },
    waitForReset: true,
    now,
  })
  expect(timing.resetAt).toBe(resetAt)
  expect(timing.resetWaitMs).toBeGreaterThanOrEqual(resetAt - now)
})

test('only a new sticky placement treats equality at a positive floor as blocked', () => {
  const reading = quota()
  reading.five_hour!.remainingPercent = 100
  reading.seven_day!.remainingPercent = 30
  for (const enabled of [true, false]) {
    const input = {
      readings: [{ quota: reading, accountIdentity: 'current' }],
      storage: {
        ...storage('15'),
        quota: { enabled, minimumRemaining: { seven_day: 30 } },
      },
      now,
    }
    expect(quotaRefusalTiming(input).resetAt).toBeUndefined()
    expect(
      quotaRefusalTiming({ ...input, includePlacementFloorEquality: true })
        .resetAt,
    ).toBe(resetAt)
  }
})

test('unsupported hosts and setting off keep capped pool headers', () => {
  for (const [enabled, supported] of [
    [false, true],
    [true, false],
  ]) {
    const timing = quotaRefusalTiming({
      readings: [{ quota: quota(), accountIdentity: 'current' }],
      storage: { ...storage('15'), routing: { waitForReset: enabled } },
      waitForReset: supported,
      now,
    })
    expect(
      hostRetryResponse(
        createQuotaRefusalResponse('No route.', timing, now),
        now,
      ).headers.get('retry-after'),
    ).toBe('900')
  }
})

test('unknown exhausted blockers prevent a hold without changing the known-reset scan', () => {
  const reading = quota()
  reading.seven_day!.resetsAt = undefined
  expect(stickyQuotaBlockerInForce({ quota: reading, now })).toEqual({
    reason: 'seven-day',
    limitName: 'weekly',
  })
  expect(stickyQuotaExhaustionInForce({ quota: reading, now })).toMatchObject({
    resetAt,
    reason: 'five-hour',
  })
  reading.seven_day!.resetsAt = new Date(resetAt + 3_600_000).toISOString()
  expect(stickyQuotaBlockerInForce({ quota: reading, now })).toMatchObject({
    resetAt: resetAt + 3_600_000,
    reason: 'seven-day',
  })
})

test('only fresh current-identity scope-covered resets feed the terminal scan', () => {
  for (const reading of [
    { quota: quota(now - 3_600_000), accountIdentity: 'current' },
    { quota: quota(), accountIdentity: undefined },
    { quota: quota(now, 'previous'), accountIdentity: 'current' },
    { quota: { ...quota(), seven_day: undefined }, accountIdentity: 'current' },
  ]) {
    expect(quotaRefusalTiming({ readings: [reading], now })).toEqual({
      resetAt: undefined,
      retryAfterSeconds: 300,
    })
  }
  expect(
    quotaRefusalTiming({
      readings: [{ quota: quota(), accountIdentity: 'current' }],
      now,
    }),
  ).toMatchObject({ resetAt, retryAfterSeconds: 900 })
  const earlier = quota()
  earlier.five_hour!.resetsAt = new Date(now + 600_000).toISOString()
  earlier.seven_day!.resetsAt = new Date(now + 600_000).toISOString()
  expect(
    quotaRefusalTiming({
      readings: [
        { quota: quota(), accountIdentity: 'current' },
        { quota: earlier, accountIdentity: 'current' },
      ],
      now,
    }),
  ).toMatchObject({ resetAt: now + 600_000, retryAfterSeconds: 600 })
})

test('refusal caps follow zero, fifteen and max without hiding the true reset', async () => {
  for (const [wait, ttl, expected] of [
    ['0', undefined, undefined],
    ['15', undefined, 900],
    ['max', undefined, 300],
    ['max', 3_600_000, 900],
  ] as const) {
    const timing = quotaRefusalTiming({
      readings: [{ quota: quota(), accountIdentity: 'current' }],
      storage: storage(wait),
      sessionTtlMs: ttl,
      now,
    })
    expect(timing).toMatchObject({ resetAt, retryAfterSeconds: expected })
    const response = createQuotaRefusalResponse(
      'No OAuth account currently satisfies sticky-balanced quota policy.',
      timing,
      now,
    )
    expect(response.status).toBe(wait === '0' ? 412 : 429)
    expect(response.headers.get('retry-after')).toBe(
      expected === undefined ? null : String(expected),
    )
    const body = (await response.json()) as {
      error: { type: string; message: string }
    }
    expect(body.error.message).toContain('The earliest reset is 12:00 UTC')
    if (wait === '0') {
      expect(body.error.type).toBe('FAILED_PRECONDITION')
      expect(body.error.message).not.toMatch(
        /429|500|502|503|504|524|retry|rate.?limit|overloaded|timeout/i,
      )
    } else
      expect(body.error.message).toContain(
        `Retrying every ${expected / 60} minutes.`,
      )
  }
})

test('capped retry text agrees with the header while retaining the actual later reset', async () => {
  const actualReset = now + 3 * 24 * 3_600_000
  const response = createQuotaRefusalResponse(
    'No account can serve this request.',
    {
      resetAt: actualReset,
      retryAfterSeconds: 900,
    },
    now,
  )
  expect(response.headers.get('retry-after')).toBe('900')
  const body = (await response.json()) as { error: { message: string } }
  expect(body.error.message).toContain('Retry in 15m 0s.')
  expect(body.error.message).not.toContain('4320m')
  expect(body.error.message).toContain(
    new Intl.DateTimeFormat('en-US', {
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(actualReset),
  )
})

test('manual quota messages name the stopped turn and resend time without changing response policy', async () => {
  for (const limitName of [undefined, '5-hour']) {
    for (const retryAfterSeconds of [undefined, 900]) {
      const response = createQuotaRefusalResponse(
        'No account can serve this request.',
        { resetAt, limitName, retryAfterSeconds },
        now,
        { retry: 'manual' },
      )
      expect(response.status).toBe(retryAfterSeconds === undefined ? 412 : 429)
      expect(response.headers.get('retry-after')).toBe(
        retryAfterSeconds === undefined ? null : '900',
      )
      const body = (await response.json()) as { error: { message: string } }
      expect(body.error.message).toContain('This turn has stopped.')
      expect(body.error.message).toContain(
        'Send the message again after 12:00 UTC.',
      )
      expect(body.error.message).not.toMatch(/Retrying|Retry in /)
    }
  }
  const unknown = createQuotaRefusalResponse(
    'No account can serve this request.',
    { resetAt: undefined, retryAfterSeconds: undefined },
    now,
    { retry: 'manual' },
  )
  expect(
    ((await unknown.json()) as { error: { message: string } }).error.message,
  ).toContain('This turn has stopped. Reset time is unknown.')
})

test('scoped refusal includes the matching scope and standard blockers', () => {
  const q = quota()
  q.scoped = [
    {
      id: 'fable',
      title: 'Fable',
      modelName: 'Fable',
      remainingPercent: 0,
      usedPercent: 100,
      checkedAt: now,
      resetsAt: new Date(resetAt + 3_600_000).toISOString(),
    },
  ]
  expect(
    quotaRefusalTiming({
      readings: [{ quota: q, accountIdentity: 'current' }],
      scopedModelId: 'claude-fable-5',
      now,
    }).resetAt,
  ).toBe(resetAt + 3_600_000)
  expect(
    quotaRefusalTiming({
      readings: [{ quota: q, accountIdentity: 'current' }],
      scopedModelId: 'claude-opus-5',
      now,
    }).resetAt,
  ).toBe(resetAt)
})

test('an exhausted weekly window determines usable time despite an earlier five-hour reset', () => {
  const q = quota()
  q.seven_day!.resetsAt = new Date(now + 4 * 24 * 3_600_000).toISOString()
  expect(
    quotaRefusalTiming({
      readings: [{ quota: q, accountIdentity: 'current' }],
      now,
    }),
  ).toMatchObject({
    resetAt: now + 4 * 24 * 3_600_000,
    retryAfterSeconds: 900,
  })
})

test('the earlier usable account wins only after all its blockers reset', () => {
  const slow = quota()
  slow.seven_day!.resetsAt = new Date(now + 4 * 24 * 3_600_000).toISOString()
  const fast = quota(now, 'second')
  fast.five_hour!.resetsAt = new Date(now + 120_000).toISOString()
  fast.seven_day!.resetsAt = new Date(now + 600_000).toISOString()
  expect(
    quotaRefusalTiming({
      readings: [
        { quota: slow, accountIdentity: 'current' },
        { quota: fast, accountIdentity: 'second' },
      ],
      now,
    }),
  ).toMatchObject({ resetAt: now + 600_000, retryAfterSeconds: 600 })
  fast.seven_day!.resetsAt = undefined
  expect(
    quotaRefusalTiming({
      readings: [
        { quota: slow, accountIdentity: 'current' },
        { quota: fast, accountIdentity: 'second' },
      ],
      now,
    }).resetAt,
  ).toBe(now + 4 * 24 * 3_600_000)
})

test('healthy resets do not shorten per-account floors or requested model blockers', () => {
  const q = quota()
  q.five_hour!.remainingPercent = 10
  q.seven_day!.remainingPercent = 90
  q.seven_day!.resetsAt = new Date(now + 60_000).toISOString()
  q.scoped = [
    {
      id: 'fable',
      title: 'Fable',
      modelName: 'Fable',
      remainingPercent: 3,
      usedPercent: 97,
      checkedAt: now,
      resetsAt: new Date(now + 4 * 3_600_000).toISOString(),
    },
  ]
  const policy = storage('15')
  policy.killswitch = {
    enabled: true,
    main: { five_hour: 0, seven_day: 0, scoped: 0 },
    accounts: { work: { five_hour: 20, scoped: 5 } },
  }
  expect(
    quotaRefusalTiming({
      readings: [{ quota: q, accountIdentity: 'current', accountId: 'work' }],
      storage: policy,
      modelId: 'claude-fable-5',
      now,
    }).resetAt,
  ).toBe(now + 4 * 3_600_000)
  expect(
    quotaRefusalTiming({
      readings: [{ quota: q, accountIdentity: 'current', accountId: 'work' }],
      storage: policy,
      modelId: 'claude-opus-5',
      now,
    }).resetAt,
  ).toBe(resetAt)
  expect(
    quotaRefusalTiming({
      readings: [{ quota: q, accountIdentity: 'current', accountId: 'other' }],
      storage: policy,
      modelId: 'claude-opus-5',
      now,
    }).resetAt,
  ).toBeUndefined()
  policy.quota = {
    enabled: true,
    minimumRemaining: { five_hour: 15, seven_day: 0 },
  }
  expect(
    quotaRefusalTiming({
      readings: [{ quota: q, accountIdentity: 'current', accountId: 'other' }],
      storage: policy,
      modelId: 'claude-opus-5',
      now,
    }).resetAt,
  ).toBe(resetAt)
})

test('zero wait does not change re-login precedence', () => {
  expect(
    createStickyNoRouteResponse({
      routeQuotas: [quota()],
      routeIdentities: ['current'],
      storage: storage('0'),
      fallbackReauthLabels: ['work'],
      now,
    }).status,
  ).toBe(401)
})

test('host retry cap names the limiting window and the real 26-hour reset for a complete pool', async () => {
  const actualReset = now + 26 * 3_600_000
  for (const limit of ['5-hour', 'weekly', 'Fable weekly']) {
    const q = quota()
    q.accountIdentity = 'private-account@example.com'
    q.five_hour!.remainingPercent = 90
    q.seven_day!.remainingPercent = 90
    const blocked =
      limit === '5-hour'
        ? q.five_hour!
        : limit === 'weekly'
          ? q.seven_day!
          : {
              id: 'fable',
              title: 'Fable',
              modelName: 'Fable',
              checkedAt: now,
              usedPercent: 100,
              remainingPercent: 0,
            }
    blocked.remainingPercent = 0
    Object.assign(blocked, { resetsAt: new Date(actualReset).toISOString() })
    if (limit === 'Fable weekly')
      q.scoped = [blocked as NonNullable<OAuthQuotaSnapshot['scoped']>[number]]
    const response = createStickyNoRouteResponse({
      routeQuotas: [q, q],
      routeIdentities: [
        'private-account@example.com',
        'private-account@example.com',
      ],
      storage: storage('max'),
      sessionId: 'long-reset',
      modelId: 'claude-fable-5',
      now,
    })
    expect(Number(response.headers.get('retry-after'))).toBeLessThanOrEqual(900)
    const { error } = (await response.json()) as { error: { message: string } }
    expect(error.message).toContain(`${limit} limit`)
    expect(error.message).toContain('12:00 UTC (in 26 h)')
    expect(error.message).toContain('Retrying every ')
    expect(error.message).not.toContain('private-account@example.com')
  }
  const timing = quotaRefusalTiming({
    readings: [{ quota: quota(), accountIdentity: 'current' }],
    storage: storage('max'),
    sessionTtlMs: 26 * 3_600_000,
    now,
  })
  expect(timing.retryAfterSeconds).toBe(900)
  const defensive = createQuotaRefusalResponse(
    'No route.',
    { resetAt: actualReset, retryAfterSeconds: 93_151, limitName: 'weekly' },
    now,
  )
  expect(defensive.headers.get('retry-after')).toBe('900')
})
