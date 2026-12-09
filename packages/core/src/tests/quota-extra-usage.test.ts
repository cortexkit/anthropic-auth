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

test('a 429 records the refusal’s own reset until that reset or a newer poll with room', () => {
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
    now: now + 1,
  })
  expect(ledger.extraUsageBlocker('login', quota, now + 2)?.resetAt).toBe(
    responseReset,
  )
  expect(
    ledger.extraUsageBlocker('replacement', quota, now + 2),
  ).toBeUndefined()
  const headersOnly = {
    ...quota,
    checkedAt: now + 2,
    seven_day: { ...window(0), checkedAt: now + 2 },
    fieldSources: { seven_day: 'headers' as const },
  }
  expect(ledger.extraUsageBlocker('login', headersOnly, now + 2)).toBeDefined()
  expect(
    ledger.extraUsageBlocker(
      'login',
      {
        ...quota,
        checkedAt: now + 2,
        extraUsage: { ...budget, exhausted: true },
      },
      now + 2,
    ),
  ).toBeDefined()
  expect(
    ledger.extraUsageBlocker(
      'login',
      { ...quota, checkedAt: now + 2 },
      now + 2,
    ),
  ).toBeUndefined()
  ledger.observeExtraUsageRefusal({
    login: 'login',
    model: modelId,
    headers,
    now: now + 1,
  })
  expect(
    ledger.extraUsageBlocker('login', quota, responseReset),
  ).toBeUndefined()
})
