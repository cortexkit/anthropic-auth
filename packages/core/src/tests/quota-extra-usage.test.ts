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

test('an overage-only 429 uses the included reset from the poll when known', () => {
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
  expect(ledger.extraUsageBlocker('login', reset)?.resetAt).toBe(weeklyReset)
  expect(ledger.extraUsageBlocker('login', weeklyReset)).toBeUndefined()
})
