import { describe, expect } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { acquireRefreshFileLock } from '@cortexkit/common-auth/fs'
import {
  type AccountOperationError,
  getAccountStoragePath,
  quotaCheckFailedOnTheWay,
} from '../accounts.ts'
import {
  type NativeAccountSnapshot,
  nativeAccountReadError,
  nativeQuotaFailure,
} from '../native-account-view.ts'
import { createNativeVaultNoRouteResponse } from '../native-vault-refusal.ts'
import { type QuotaLoginState, QuotaManager } from '../quota-manager.ts'
import { unreadUsage } from '../unread-logins.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'

const { test, deferCleanup } = createTestLifetimeSuite()
const minute = 60_000

/** One account store whose usage endpoint answers with `status`. */
async function store() {
  const root = await mkdtemp(join(tmpdir(), 'refused-message-check-'))
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  const pool = join(root, 'pool.json')
  const gets: string[] = []
  const seat = {
    now: 1_000_000,
    status: 200,
    gets,
    reply: undefined as unknown,
  }
  const id = root.slice(-12)
  const manager = () => {
    const manager = new QuotaManager({
      storage: null,
      now: () => seat.now,
      pauseBetweenQuotaCalls: async () => {},
      hostPoolPath: async () => pool,
      fetchQuotaSnapshot: async (request, dispatch) => {
        const response = await dispatch(
          async () => {
            gets.push(request.purpose ?? 'direct')
            await seat.reply
            return new Response('{}', { status: seat.status })
          },
          async () => {},
        )
        if (!response.ok) throw nativeAccountReadError({}, response.status)
        return { source: 'poll', checkedAt: seat.now }
      },
    })
    deferCleanup(() => manager.close())
    return manager
  }
  const unread = async (): Promise<QuotaLoginState> => ({ hasReading: false })
  const fail = async (to: QuotaManager, status: number) => {
    seat.status = status
    await expect(
      to.refreshFallback(id, '', undefined, 'background'),
    ).rejects.toThrow()
  }
  return { seat, id, manager, unread, fail, gets }
}

describe('a login that a refused message needs', () => {
  test('is checked once in a backoff that a server error began', async () => {
    const { seat, id, manager, unread, fail, gets } = await store()
    const [first, second] = [manager(), manager()]
    await fail(first, 500)
    await fail(second, 500)
    const answers = await Promise.all([
      first.checkForRefusedMessage({ id }, unread),
      first.checkForRefusedMessage({ id }, unread),
    ])
    expect(answers).toEqual([false, false])
    expect(gets).toEqual(['background', 'background', 'admission'])
    // Another project in this process keeps to the same limit.
    expect(await second.checkForRefusedMessage({ id }, unread)).toBe(false)
    expect(gets).toHaveLength(3)
    // The message's failure was the second in a row: two minutes.
    seat.now += 2 * minute + 1
    await fail(first, 500)
    seat.status = 200
    expect(await first.checkForRefusedMessage({ id }, unread)).toBe(true)
    expect(first.getFallback(id)?.quota.source).toBe('poll')
    expect(first.isFallbackBackedOff(id)).toBe(false)
    expect(gets).toHaveLength(5)
  })

  test('is not checked again when the check that failed was a message’s own', async () => {
    const { id, manager, unread, gets, seat } = await store()
    const own = manager()
    seat.status = 500
    await expect(
      own.refreshFallback(id, '', undefined, 'admission'),
    ).rejects.toThrow()
    expect(await own.checkForRefusedMessage({ id }, unread)).toBe(false)
    expect(gets).toEqual(['admission'])
  })

  for (const status of [429, 400])
    test(`is left alone after a ${status}`, async () => {
      const { id, manager, unread, fail, gets } = await store()
      const own = manager()
      await fail(own, status)
      expect(await own.checkForRefusedMessage({ id }, unread)).toBe(false)
      expect(gets).toHaveLength(1)
    })

  test('is left alone when the stored accounts know a later 429', async () => {
    const { seat, id, manager, fail, gets } = await store()
    const own = manager()
    await fail(own, 500)
    const error: AccountOperationError = {
      message: 'OAuth operation failed',
      status: 429,
      checkedAt: seat.now + 1,
      nextRetryAt: seat.now + minute,
    }
    expect(
      await own.checkForRefusedMessage({ id }, async () => ({
        hasReading: false,
        error,
      })),
    ).toBe(false)
    expect(gets).toHaveLength(1)
  })

  for (const main of [false, true])
    for (const stored of [true, false])
      test(`${main ? 'main ' : ''}waits for a check in another process${stored ? ' and uses its reading' : ', then is checked here if that brought nothing'}`, async () => {
        const f = await store()
        const own = f.manager()
        const id = main ? 'main' : f.id
        // Polls lock beside OpenCode's account file when its folder exists.
        await mkdir(dirname(getAccountStoragePath()), { recursive: true })
        const lock = await acquireRefreshFileLock({
          name: main
            ? 'opencode-main-quota-refresh'
            : `opencode-fallback-quota-refresh-${id}`,
          path: getAccountStoragePath(),
          ttlMs: 30_000,
        })
        if (!lock) throw new Error('Fixture failed to hold the quota lock')
        await expect(
          main
            ? own.refreshMain('account-a', '', undefined, 'admission')
            : own.refreshFallback(id, '', undefined, 'admission'),
        ).rejects.toThrow('already in progress')
        let hasReading = false
        const asked = Promise.withResolvers<void>()
        const check = own.checkForRefusedMessage(
          { id, accountIdentity: main ? 'account-a' : undefined },
          async () => {
            asked.resolve()
            return { hasReading }
          },
        )
        await asked.promise
        hasReading = stored
        expect(f.gets).toEqual([])
        await lock.release()
        expect(await check).toBe(true)
        expect(f.gets).toEqual(stored ? [] : ['admission'])
      })
})

test('only a failure at the server or on the way lets a message check again', () => {
  const now = 1_000_000
  const saved = (error: unknown) => {
    const failure = nativeQuotaFailure(error, 'account-a', now)
    if (!failure) throw new Error('No backoff')
    // The account view keeps no message.
    return quotaCheckFailedOnTheWay({
      ...failure,
      message: 'OAuth operation failed',
    })
  }
  expect({
    500: saved(nativeAccountReadError({}, 500)),
    529: saved(nativeAccountReadError({}, 529)),
    timeout: saved(
      nativeAccountReadError(
        new DOMException('The operation timed out.', 'TimeoutError'),
      ),
    ),
    connection: saved(nativeAccountReadError({ code: 'ECONNREFUSED' })),
    429: saved(nativeAccountReadError({}, 429)),
    400: saved(nativeAccountReadError({}, 400)),
    unreadable: saved(nativeAccountReadError(new SyntaxError('Unexpected'))),
  }).toEqual({
    500: true,
    529: true,
    timeout: true,
    connection: true,
    429: false,
    400: false,
    unreadable: false,
  })
})

describe('a refusal with an unread login', () => {
  const at = () => Date.now()
  const pool = (options: { nextRetryAt?: number; resetInMs: number }) => {
    const checkedAt = at()
    const window = (remainingPercent: number) => ({
      remainingPercent,
      usedPercent: 100 - remainingPercent,
      checkedAt,
      resetsAt: new Date(checkedAt + options.resetInMs).toISOString(),
    })
    const account = {
      type: 'oauth',
      source: 'vault',
      enabled: true,
      state: 'active',
    }
    return {
      mode: 'claustrum',
      policyStorage: {
        version: 1,
        main: { type: 'opencode', provider: 'anthropic' },
        accounts: [],
        killswitch: { enabled: true },
      },
      accounts: [
        {
          ...account,
          id: 'main',
          accountIdentity: 'account-a',
          quota: {
            source: 'poll',
            accountIdentity: 'account-a',
            checkedAt,
            five_hour: window(2),
            seven_day: window(90),
          },
        },
        {
          ...account,
          id: 'other',
          accountIdentity: 'account-b',
          ...(options.nextRetryAt !== undefined && {
            lastQuotaRefreshError: {
              message: 'OAuth operation failed',
              status: 503,
              checkedAt,
              nextRetryAt: options.nextRetryAt,
            },
          }),
        },
      ],
    } as unknown as NativeAccountSnapshot
  }
  const refuse = async (snapshot: NativeAccountSnapshot) => {
    const response = createNativeVaultNoRouteResponse({ snapshot })
    const { error } = (await response.json()) as { error: { message: string } }
    return {
      seconds: Number(response.headers.get('retry-after')),
      message: error.message,
    }
  }

  test('waits for the next check when that is earlier than the reset', async () => {
    const { seconds, message } = await refuse(
      pool({ nextRetryAt: at() + 2 * minute, resetInMs: 120 * minute }),
    )
    expect(seconds).toBeGreaterThan(110)
    expect(seconds).toBeLessThanOrEqual(120)
    expect(message).toStartWith(
      'The usage of a Claude account could not be checked, so it cannot serve this request yet. Checking again in 2 minutes.',
    )
    expect(message).not.toContain('has room')
    expect(message).not.toContain('reset')
  })

  test('waits for the reset when that is earlier than the next check', async () => {
    const { seconds } = await refuse(
      pool({ nextRetryAt: at() + 10 * minute, resetInMs: 3 * minute }),
    )
    expect(seconds).toBeGreaterThan(170)
    expect(seconds).toBeLessThanOrEqual(180)
  })

  test('is worded as before when every login has a reading', async () => {
    const snapshot = pool({ resetInMs: 120 * minute })
    const [main] = snapshot.accounts
    if (!main) throw new Error('Missing main')
    const known = { ...snapshot, accounts: [main] }
    expect(unreadUsage(known, new Map())).toBeUndefined()
    expect((await refuse(known)).message).toStartWith(
      'No Claude account has room for this request (5-hour limit or your quota floor). The earliest reset is ',
    )
  })
})
