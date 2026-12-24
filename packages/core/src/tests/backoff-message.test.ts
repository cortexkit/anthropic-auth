import { expect, test } from 'bun:test'
import {
  type AccountOperationError,
  createEmptyStorage,
  formatQuotaBackoffMessage,
  formatRefreshBackoffMessage,
} from '../accounts.ts'
import { QuotaManager } from '../quota-manager.ts'

const now = 1_000_000
const failed = (
  message: string,
  extra: Partial<AccountOperationError> = {},
): AccountOperationError => ({
  message,
  checkedAt: now,
  nextRetryAt: now + 30_000,
  ...extra,
})

test('the quota backoff text does not show an exception that a usage check ended with', async () => {
  const manager = new QuotaManager({
    storage: createEmptyStorage(),
    now: () => now,
    fetchQuotaSnapshot: async () => {
      throw new Error("EACCES: permission denied, open '/home/someone/pool'")
    },
  })
  await manager.refreshMain('synthetic-access').catch(() => {})
  const error = manager.getLastApiError()
  if (!error) throw new Error('The failed check recorded no error')
  expect(formatQuotaBackoffMessage(error, now)).toMatch(
    /^Quota API backed off for \d+s after: the last usage check failed$/,
  )
})

test.each([
  [
    failed('Claude quota check failed: 429 — {"error":"<secret>"}'),
    'HTTP status 429',
  ],
  [failed('OAuth operation failed', { status: 503 }), 'HTTP status 503'],
  [failed('<secret> connect ECONNREFUSED 10.0.0.7:443'), 'a network error'],
  [
    failed('Claude OAuth refresh failed: 400 — <secret>', { permanent: true }),
    'the login was refused',
  ],
  [
    failed('Quota refresh is already in progress'),
    'another usage check was still running',
  ],
  [failed('<secret>', { status: Number.NaN }), undefined],
] as const)('a backoff text names a fixed reason, case %#', (error, reason) => {
  expect(formatRefreshBackoffMessage(error, now)).toBe(
    `Claude OAuth refresh is backed off for 30s after: ${reason ?? 'the last refresh failed'}`,
  )
  expect(formatQuotaBackoffMessage(error, now)).toBe(
    `Quota API backed off for 30s after: ${reason ?? 'the last usage check failed'}`,
  )
})
