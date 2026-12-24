import { expect, test } from 'bun:test'
import { createEmptyStorage, type OAuthQuotaSnapshot } from '../accounts.ts'
import { ConfirmedRefusals } from '../confirmed-refusals.ts'
import { foregroundExtraUsage } from '../quota-extra-usage.ts'

const now = Date.parse('2026-10-12T10:00:00Z')
const reset = now + 3_600_000
const modelId = 'claude-fable-5-1'
const storage = { ...createEmptyStorage(), routing: { useExtraUsage: true } }
const window = (remainingPercent: number) => ({
  remainingPercent,
  usedPercent: 100 - remainingPercent,
  checkedAt: now,
  resetsAt: new Date(reset).toISOString(),
})
const budget = {
  used: { currency: 'USD', exponent: 2, amountMinor: 100 },
  limit: { currency: 'USD', exponent: 2, amountMinor: 1000 },
  exhausted: false,
}
const quota: OAuthQuotaSnapshot = {
  source: 'poll',
  checkedAt: now,
  five_hour: window(80),
  seven_day: window(0),
  extraUsage: budget,
}

test('only raw exhaustion headers can provide included-window proof', () => {
  const ledger = new ConfirmedRefusals()
  const headers = new Headers({
    'anthropic-ratelimit-unified-7d-utilization': '0.999',
    'anthropic-ratelimit-unified-7d-reset': String(reset / 1000),
  })
  ledger.observeIncludedWindows('login', modelId, headers, now + 1)
  expect(
    ledger.includedWindowBlocker('login', modelId, quota, now + 2),
  ).toBeUndefined()
  headers.set('anthropic-ratelimit-unified-7d-utilization', '1')
  headers.set('anthropic-ratelimit-unified-5h-status', 'rejected')
  headers.set('anthropic-ratelimit-unified-5h-reset', String(reset / 1000 - 1))
  ledger.observeIncludedWindows('login', modelId, headers, now + 2)
  const snapshot = { ...quota, seven_day: window(10) }
  const confirmedReasons = new Set<'five-hour' | 'seven-day' | 'model-scoped'>()
  const proof = ledger.includedWindowBlocker(
    'login',
    modelId,
    snapshot,
    now + 3,
    confirmedReasons,
  )
  expect(proof).toMatchObject({ resetAt: reset, reason: 'seven-day' })
  expect(
    foregroundExtraUsage({
      quota: snapshot,
      storage,
      accountId: 'main',
      modelId,
      confirmedIncluded: proof,
      now: now + 3,
    }),
  ).toEqual(proof)
  expect(
    foregroundExtraUsage({
      quota: snapshot,
      storage: {
        ...storage,
        quota: { enabled: true, minimumRemaining: { five_hour: 1 } },
      },
      accountId: 'main',
      modelId,
      confirmedIncluded: proof,
      confirmedReasons,
      now: now + 3,
    }),
  ).toBeUndefined()
  expect(
    ledger.includedWindowBlocker('login', modelId, snapshot, reset),
  ).toBeUndefined()
})

test('only an included limit and a known unspent poll can grant foreground overage', () => {
  const input = { quota, storage, accountId: 'main', modelId, now }
  expect(foregroundExtraUsage(input)).toMatchObject({
    reason: 'seven-day',
    resetAt: reset,
  })
  expect(
    foregroundExtraUsage({
      ...input,
      quota: { ...quota, seven_day: window(80) },
    }),
  ).toBeUndefined()
  expect(
    foregroundExtraUsage({
      ...input,
      quota: { ...quota, extraUsage: undefined },
    }),
  ).toBeUndefined()
  expect(
    foregroundExtraUsage({
      ...input,
      quota: { ...quota, extraUsage: { ...budget, exhausted: true } },
    }),
  ).toBeUndefined()
  expect(
    foregroundExtraUsage({
      ...input,
      quota: { ...quota, seven_day: undefined },
    }),
  ).toBeUndefined()
  const floor = {
    ...storage,
    quota: { enabled: true, minimumRemaining: { seven_day: 1 } },
  }
  expect(foregroundExtraUsage({ ...input, storage: floor })).toBeUndefined()
  expect(
    foregroundExtraUsage({ ...input, storage: floor, routingAdmission: true }),
  ).toBeDefined()
  expect(
    foregroundExtraUsage({
      ...input,
      storage: floor,
      routingAdmission: true,
      overageRefused: true,
    }),
  ).toBeUndefined()
  expect(
    foregroundExtraUsage({
      ...input,
      storage: { ...storage, killswitch: { enabled: true } },
    }),
  ).toBeUndefined()
})

test('a stale budget cannot authorize extra usage even when included headers are fresh', () => {
  const staleAt = now + 5 * 60_000
  const mixed: OAuthQuotaSnapshot = {
    ...quota,
    five_hour: { ...window(80), checkedAt: staleAt },
    fieldSources: { five_hour: 'headers' },
  }
  expect(
    foregroundExtraUsage({
      quota: mixed,
      storage,
      accountId: 'main',
      now: staleAt,
    }),
  ).toBeUndefined()
})

test('a fresh header-scoped Fable zero does not refresh the budget poll', () => {
  const staleAt = now + 5 * 60_000
  const mixed: OAuthQuotaSnapshot = {
    ...quota,
    source: 'headers',
    five_hour: { ...window(80), checkedAt: staleAt },
    seven_day: { ...window(80), checkedAt: staleAt },
    fieldSources: {
      five_hour: 'headers',
      seven_day: 'headers',
      scoped: 'poll',
      extraUsage: 'poll',
    },
    scoped: [
      {
        ...window(0),
        id: '7d_fable',
        title: 'Fable weekly',
        modelName: 'Fable',
        modelId,
        checkedAt: staleAt,
      },
    ],
  }
  expect(
    foregroundExtraUsage({
      quota: mixed,
      storage,
      accountId: 'main',
      modelId,
      now: staleAt,
    }),
  ).toBeUndefined()
})

test('an overage denial lasts until the included reset in the 429 despite a newer budget poll', () => {
  const ledger = new ConfirmedRefusals()
  const responseReset = now + 120_000
  const headers = new Headers({
    'anthropic-ratelimit-unified-7d-status': 'rejected',
    'anthropic-ratelimit-unified-7d-reset': String(responseReset / 1000),
    'anthropic-ratelimit-unified-overage-status': 'rejected',
  })
  ledger.observeExtraUsageRefusal({
    login: 'login',
    model: modelId,
    headers,
    quota,
    now: now + 1,
  })
  expect(ledger.extraUsageBlocker('login', now + 2)?.resetAt).toBe(
    responseReset,
  )
  expect(ledger.extraUsageBlocker('replacement', now + 2)).toBeUndefined()
  const newer = { ...quota, checkedAt: now + 2 }
  const input = {
    quota: newer,
    storage,
    accountId: 'main',
    modelId,
    now: now + 2,
  }
  expect(foregroundExtraUsage(input)).toBeDefined()
  expect(
    foregroundExtraUsage({
      ...input,
      overageRefused: !!ledger.extraUsageBlocker('login', now + 2),
    }),
  ).toBeUndefined()
  expect(ledger.extraUsageBlocker('login', responseReset)).toBeUndefined()
})

test('an overage-only 429 without an included reset blocks the login for one hour', () => {
  const ledger = new ConfirmedRefusals()
  const headers = new Headers({
    'anthropic-ratelimit-unified-overage-status': 'rejected',
    'anthropic-ratelimit-unified-overage-reset': String(
      (now + 86_400_000) / 1000,
    ),
  })
  ledger.observeExtraUsageRefusal({
    login: 'login',
    model: modelId,
    headers,
    now,
  })
  expect(ledger.extraUsageBlocker('login', reset - 1)?.resetAt).toBe(reset)
  expect(ledger.extraUsageBlocker('login', reset)).toBeUndefined()
})

test('an unnamed overage-only 429 is login-wide for one hour even with a known poll zero', () => {
  const ledger = new ConfirmedRefusals()
  const weeklyReset = now + 2 * 3_600_000
  ledger.observeExtraUsageRefusal({
    login: 'login',
    headers: new Headers({
      'anthropic-ratelimit-unified-overage-status': 'rejected',
    }),
    quota: {
      ...quota,
      seven_day: {
        ...window(0),
        resetsAt: new Date(weeklyReset).toISOString(),
      },
    },
    now,
  })
  expect(ledger.extraUsageBlocker('login', reset - 1)?.resetAt).toBe(reset)
  expect(ledger.extraUsageBlocker('login', reset)).toBeUndefined()
})

test('a Fable overage denial uses a previously observed reset and does not cover Haiku', () => {
  const ledger = new ConfirmedRefusals()
  const weeklyReset = now + 86_400_000
  ledger.observeIncludedWindows(
    'login',
    modelId,
    new Headers({
      'anthropic-ratelimit-unified-7d_fable-status': 'rejected',
      'anthropic-ratelimit-unified-7d_fable-reset': String(weeklyReset / 1000),
    }),
    now,
  )
  ledger.observeExtraUsageRefusal({
    login: 'login',
    model: modelId,
    headers: new Headers({
      'anthropic-ratelimit-unified-7d_fable-status': 'rejected',
      'anthropic-ratelimit-unified-overage-status': 'rejected',
    }),
    now: now + 1,
  })
  expect(
    ledger.extraUsageBlocker('login', now + 2, 'claude-haiku-4-5'),
  ).toBeUndefined()
  expect(ledger.extraUsageBlocker('login', reset, modelId)?.resetAt).toBe(
    weeklyReset,
  )
  expect(
    ledger.extraUsageBlocker('login', weeklyReset, modelId),
  ).toBeUndefined()
})

test('an attempted overage carries its known raw reset into the denial', () => {
  const ledger = new ConfirmedRefusals()
  const weeklyReset = now + 86_400_000
  ledger.observeExtraUsageRefusal({
    login: 'login',
    model: modelId,
    headers: new Headers(),
    attemptedOverage: {
      reason: 'seven-day',
      resetAt: weeklyReset,
      limitName: 'weekly',
    },
    now,
  })
  expect(ledger.extraUsageBlocker('login', reset)?.resetAt).toBe(weeklyReset)
})

const accepted = (
  window: string,
  utilization = '1.0',
  resetAt = reset,
): Record<string, string> => ({
  [`anthropic-ratelimit-unified-${window}-utilization`]: utilization,
  [`anthropic-ratelimit-unified-${window}-reset`]: String(resetAt / 1000),
})
const haiku = 'claude-haiku-4-5'

/** Proof from a reply is kept apart from refusals and counts only with extra usage off. */
const usedUp = (
  ledger: ConfirmedRefusals,
  login: string,
  model: string,
  quota: OAuthQuotaSnapshot | undefined,
  at: number,
) =>
  ledger.includedLimits.blocker({
    login,
    model,
    quota,
    storage: { version: 1, accounts: [] },
    now: at,
  })

test('with extra usage off, an accepted reply at the included limit blocks later requests until the reset', () => {
  for (const [window, reason] of [
    ['5h', 'five-hour'],
    ['7d', 'seven-day'],
  ] as const) {
    const ledger = new ConfirmedRefusals()
    ledger.observeSend({
      login: 'login',
      model: modelId,
      status: 200,
      headers: new Headers(accepted(window)),
      now,
    })
    expect(usedUp(ledger, 'login', haiku, undefined, reset - 1)).toMatchObject({
      reason,
      resetAt: reset,
    })
    expect(usedUp(ledger, 'other', haiku, undefined, now)).toBeUndefined()
    expect(usedUp(ledger, 'login', haiku, undefined, reset)).toBeUndefined()
  }
})

test('an accepted reply below the limit, or one that only refuses overage, does not block', () => {
  const ledger = new ConfirmedRefusals()
  ledger.observeSend({
    login: 'login',
    model: modelId,
    status: 200,
    headers: new Headers({
      ...accepted('5h', '0.2'),
      ...accepted('7d', '0.996'),
      'anthropic-ratelimit-unified-5h-status': 'allowed',
      'anthropic-ratelimit-unified-overage-status': 'rejected',
      'anthropic-ratelimit-unified-overage-utilization': '1.0',
      'anthropic-ratelimit-unified-overage-reset': String(reset / 1000),
    }),
    now,
  })
  expect(usedUp(ledger, 'login', modelId, undefined, now)).toBeUndefined()
})

test('only a newer poll with room ends the block from an accepted reply before its reset', () => {
  const ledger = new ConfirmedRefusals()
  ledger.observeSend({
    login: 'login',
    model: modelId,
    status: 200,
    headers: new Headers(accepted('7d')),
    now,
  })
  const poll = (checkedAt: number, remainingPercent: number) => ({
    ...quota,
    seven_day: { ...window(remainingPercent), checkedAt },
  })
  expect(usedUp(ledger, 'login', modelId, poll(now - 1, 40), now)).toBeDefined()
  // A check that still reads 0% is proof itself, so only a newer one ends it.
  expect(
    usedUp(ledger, 'login', modelId, poll(now + 1, 0), now + 2),
  ).toBeDefined()
  expect(
    usedUp(ledger, 'login', modelId, poll(now + 2, 100), now + 2),
  ).toBeUndefined()
})

test('an accepted reply at a model limit blocks only that model family', () => {
  const ledger = new ConfirmedRefusals()
  ledger.observeSend({
    login: 'login',
    model: modelId,
    status: 200,
    headers: new Headers(accepted('7d_fable')),
    now,
  })
  expect(usedUp(ledger, 'login', modelId, undefined, now)?.reason).toBe(
    'model-scoped',
  )
  expect(usedUp(ledger, 'login', haiku, undefined, now)).toBeUndefined()
})

test('with extra usage on, an accepted reply at the limit is not a refusal', () => {
  const ledger = new ConfirmedRefusals()
  ledger.observeSend({
    login: 'login',
    model: modelId,
    status: 200,
    headers: new Headers(accepted('7d')),
    extraUsageEnabled: true,
    now,
  })
  expect(ledger.blocker('login', modelId, undefined, now)).toBeUndefined()
  expect(
    ledger.includedWindowBlocker('login', modelId, undefined, now)?.reason,
  ).toBe('seven-day')
})

test('an accepted reply below the limit that arrives late does not end the block', () => {
  const ledger = new ConfirmedRefusals()
  for (const [utilization, at] of [
    ['1.0', now],
    ['0.99', now + 1],
    ['0.02', now + 2],
  ] as const)
    ledger.observeSend({
      login: 'login',
      model: modelId,
      status: 200,
      headers: new Headers(accepted('7d', utilization)),
      now: at,
    })
  expect(usedUp(ledger, 'login', modelId, undefined, now + 3)).toMatchObject({
    reason: 'seven-day',
    resetAt: reset,
  })
})

test('a served request ends the refusals of extra usage that cover its model, unless it left before them', () => {
  const ledger = new ConfirmedRefusals()
  const send = (
    status: number,
    headers: Record<string, string>,
    startedAt: number | undefined,
    at: number,
  ) =>
    ledger.observeSend({
      login: 'login',
      model: modelId,
      status,
      headers: new Headers(headers),
      extraUsageEnabled: true,
      startedAt,
      now: at,
    })
  const refused = (model = modelId) =>
    !!ledger.extraUsageBlocker('login', now + 10, model)
  for (const window of ['5h', '7d_fable', undefined]) {
    send(
      429,
      {
        'anthropic-ratelimit-unified-overage-status': 'rejected',
        ...(window && {
          [`anthropic-ratelimit-unified-${window}-status`]: 'rejected',
          [`anthropic-ratelimit-unified-${window}-reset`]: String(reset / 1000),
        }),
      },
      now,
      now + 2,
    )
    expect(refused()).toBe(true)
    // A reply to a request that left before the refusal, or at an unknown time.
    send(200, {}, now + 1, now + 3)
    send(200, {}, undefined, now + 3)
    expect(refused()).toBe(true)
    send(200, {}, now + 3, now + 4)
    expect(refused()).toBe(false)
  }
})
