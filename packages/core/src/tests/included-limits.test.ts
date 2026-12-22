import { describe, expect, test } from 'bun:test'
import type { AccountStorage, OAuthQuotaSnapshot } from '../accounts.ts'
import { quotaRefusalTiming } from '../accounts.ts'
import { ConfirmedRefusals } from '../confirmed-refusals.ts'
import { IncludedLimits, savedUsageCheckAt } from '../included-limits.ts'
import { NativeQuotaObservations } from '../native-quota-observations.ts'
import { NativeVaultNoAccountError } from '../native-vault-admission.ts'
import { createNativeVaultNoRouteResponse } from '../native-vault-refusal.ts'
import { backgroundExtraUsageBlocked } from '../quota-extra-usage.ts'
import { usedUpWindowsFromReply } from '../quota-headers.ts'
import { quotaRefusalDetails } from '../quota-refusal.ts'
import {
  createExhaustedNoRouteResponse,
  decideStickyQuotaFailure,
} from '../sticky-routing.ts'

const now = Date.parse('2026-12-22T12:00:00Z')
const minute = 60_000
const resetAt = now + 72 * 60 * minute
const login = 'trial-login'
const opus = 'claude-opus-5-5'
const fable = 'claude-fable-5-1'
const off: AccountStorage = { version: 1, accounts: [] }
const on: AccountStorage = { ...off, routing: { useExtraUsage: true } }

function reply(window: string, utilization = 1) {
  const stem = `anthropic-ratelimit-unified-${window}`
  return new Headers({
    'anthropic-ratelimit-unified-status': 'allowed',
    [`${stem}-status`]: 'allowed',
    [`${stem}-utilization`]: String(utilization),
    [`${stem}-reset`]: String(resetAt / 1000),
  })
}

function check(
  remaining: number,
  checkedAt: number,
  field: 'five_hour' | 'seven_day' | 'fable' = 'seven_day',
): OAuthQuotaSnapshot {
  const window = (remainingPercent: number) => ({
    usedPercent: 100 - remainingPercent,
    remainingPercent,
    checkedAt,
    resetsAt: new Date(resetAt).toISOString(),
  })
  return {
    accountIdentity: 'account-a',
    source: 'poll',
    checkedAt,
    five_hour: window(field === 'five_hour' ? remaining : 50),
    seven_day: window(field === 'seven_day' ? remaining : 50),
    scoped: [
      {
        id: 'claude-weekly-scoped-fable',
        title: 'Fable only',
        modelName: 'Fable',
        ...window(field === 'fable' ? remaining : 50),
      },
    ],
  }
}

function blocked(
  limits: IncludedLimits,
  model: string,
  at = now + 1,
  storage = off,
  quota?: OAuthQuotaSnapshot,
) {
  return limits.blocker({ login, model, quota, storage, now: at })
}

describe('proof from a successful reply', () => {
  test.each([
    ['7d_fable', fable, 'model-scoped', 'Fable weekly'],
    ['7d_oi', fable, 'model-scoped', 'Fable weekly'],
  ] as const)(
    '%s at 1.0 stops the login until its reset',
    (window, model, reason, limitName) => {
      const limits = new IncludedLimits()
      limits.observeReply({
        login,
        model,
        status: 200,
        headers: reply(window),
        now,
      })
      expect(blocked(limits, model)).toEqual({
        resetAt,
        reason,
        limitName,
        provedBy: 'reply',
      })
      expect(blocked(limits, model, resetAt)).toBeUndefined()
    },
  )

  test('a value just below the limit is no proof, whatever its status says', () => {
    for (const window of ['5h', '7d', '7d_fable', '7d_oi']) {
      const headers = reply(window, 0.996)
      headers.set(`anthropic-ratelimit-unified-${window}-status`, 'rejected')
      headers.set('anthropic-ratelimit-unified-status', 'rejected')
      expect(usedUpWindowsFromReply(headers, fable)).toEqual([])
    }
  })

  test('a model limit stops only that model', () => {
    const limits = new IncludedLimits()
    limits.observeReply({
      login,
      model: fable,
      status: 200,
      headers: reply('7d_oi'),
      now,
    })
    expect(blocked(limits, opus)).toBeUndefined()
    // Opus has no weekly limit of its own that an unnamed window could be.
    expect(usedUpWindowsFromReply(reply('7d_oi'), opus)).toEqual([])
    // A window named after another model never counts for this one.
    const other = new IncludedLimits()
    other.observeReply({
      login,
      model: fable,
      status: 200,
      headers: reply('7d_opus'),
      now,
    })
    expect(blocked(other, fable)).toBeUndefined()
    // When the reply names Fable's own limit, the unnamed one is another.
    const both = reply('7d_oi')
    both.set('anthropic-ratelimit-unified-7d_fable-utilization', '0.5')
    expect(usedUpWindowsFromReply(both, fable)).toEqual([])
  })

  test('a later successful reply clears a refusal but not a used-up limit', () => {
    const refusals = new ConfirmedRefusals()
    const refused = reply('7d')
    refused.set('anthropic-ratelimit-unified-7d-status', 'rejected')
    const send = (status: number, headers: Headers, at: number) =>
      refusals.observeSend({ login, model: opus, status, headers, now: at })
    send(200, reply('5h'), now)
    send(429, refused, now + 1)
    expect(refusals.blocker(login, opus, undefined, now + 2)).toBeDefined()
    // A refusal is not recorded as proof from a reply.
    expect(blocked(refusals.includedLimits, opus)?.reason).toBe('five-hour')
    send(200, reply('5h', 0.2), now + 3)
    expect(refusals.blocker(login, opus, undefined, now + 4)).toBeUndefined()
    expect(blocked(refusals.includedLimits, opus, now + 4)?.reason).toBe(
      'five-hour',
    )
  })

  test('counts only while extra usage is off, and never against routing', () => {
    const limits = new IncludedLimits()
    limits.observeReply({
      login,
      model: opus,
      status: 200,
      headers: reply('7d'),
      now,
    })
    expect(blocked(limits, opus, now + 1, on)).toBeUndefined()
    expect(blocked(limits, opus, now + 1, off)).toBeDefined()
    expect(
      limits.blocker({
        login,
        model: opus,
        quota: undefined,
        storage: off,
        routingAdmitted: true,
        now: now + 1,
      }),
    ).toBeUndefined()
  })
})

describe('usage checks', () => {
  test.each([
    ['five_hour', opus],
    ['seven_day', opus],
    ['fable', fable],
  ] as const)(
    '%s: a check records proof that a reply cannot undo, and a newer check ends it',
    (field, model) => {
      const limits = new IncludedLimits()
      limits.observeCheck(login, check(0, now, field), now)
      expect(blocked(limits, model)?.provedBy).toBe('check')
      // The saved reading now holds a newer, rounded reading from a reply.
      const saved = check(1, now + minute, field)
      saved.source = 'headers'
      expect(blocked(limits, model, now + minute, off, saved)).toBeDefined()
      limits.observeCheck(login, check(40, now + 5 * minute, field), now)
      expect(blocked(limits, model, now + 6 * minute)).toBeUndefined()
      // An older saved zero, whose replacement isn't written yet, stays undone.
      expect(
        blocked(limits, model, now + 6 * minute, off, check(0, now, field)),
      ).toBeUndefined()
    },
  )

  test('an older check does not end newer proof', () => {
    const limits = new IncludedLimits()
    limits.observeReply({
      login,
      model: opus,
      status: 200,
      headers: reply('7d'),
      now,
    })
    limits.observeCheck(login, check(40, now - 1), now)
    expect(blocked(limits, opus)).toBeDefined()
  })

  test('the age counts from the last check, not from replies', () => {
    const limits = new IncludedLimits()
    limits.observeCheck(login, check(50, now), now)
    for (let at = now; at <= now + 4 * minute; at += minute)
      limits.observeReply({
        login,
        model: opus,
        status: 200,
        headers: reply('7d', 0.9),
        now: at,
      })
    expect(limits.checkDue(login, off, now + 5 * minute - 1)).toBe(false)
    expect(limits.checkDue(login, off, now + 5 * minute)).toBe(true)
  })

  test('a model limit read from a reply does not date the last check', () => {
    const saved = check(50, now)
    saved.scoped = [
      {
        id: '7d_fable',
        title: 'fable',
        modelName: 'fable',
        usedPercent: 100,
        remainingPercent: 0,
        checkedAt: now + 4 * minute,
      },
    ]
    expect(savedUsageCheckAt(saved)).toBe(now)
  })

  test('the runtime feeds every check into the shared record', async () => {
    const observations = new NativeQuotaObservations(() => now)
    await observations.publish(
      'main',
      {
        lineage: 'lineage',
        login,
        accountUuid: 'account-a',
        entry: { quota: check(0, now), checkedAt: now, refreshAfter: now },
        generalExhausted: true,
      },
      async () => true,
    )
    expect(blocked(observations.includedLimits, opus)).toBeDefined()
  })
})

describe('check before refusing', () => {
  function usedUp() {
    const limits = new IncludedLimits()
    limits.observeCheck(login, check(50, now), now)
    limits.observeReply({
      login,
      model: opus,
      status: 200,
      headers: reply('7d'),
      now,
    })
    let calls = 0
    const recheck = (
      at: number,
      run: () => Promise<unknown>,
      storage = off,
      signal?: AbortSignal,
    ) =>
      limits.recheck({
        accounts: [
          {
            login,
            quota: undefined,
            check: () => {
              calls++
              return run()
            },
          },
        ],
        model: opus,
        storage,
        now: () => at,
        signal,
      })
    return { limits, recheck, calls: () => calls }
  }

  test('waits for the interval, then finds a used saved reset', async () => {
    const { limits, recheck, calls } = usedUp()
    const room = (at: number) => async () =>
      limits.observeCheck(login, check(100, at), at)
    expect(await recheck(now + 4 * minute, room(now + 4 * minute))).toBe(false)
    expect(calls()).toBe(0)
    expect(await recheck(now + 5 * minute, room(now + 5 * minute))).toBe(true)
    expect(calls()).toBe(1)
    expect(blocked(limits, opus, now + 6 * minute)).toBeUndefined()
  })

  test('runs when periodic checks are off', async () => {
    const { limits, recheck } = usedUp()
    const at = now + 5 * minute
    expect(
      await recheck(
        at,
        async () => limits.observeCheck(login, check(100, at), at),
        { ...off, quota: { enabled: false } },
      ),
    ).toBe(true)
  })

  test('a failed check keeps the block and counts for the interval', async () => {
    const { limits, recheck, calls } = usedUp()
    const fail = async () => {
      throw new Error('usage endpoint unavailable')
    }
    expect(await recheck(now + 5 * minute, fail)).toBe(false)
    expect(await recheck(now + 9 * minute, fail)).toBe(false)
    expect(calls()).toBe(1)
    expect(blocked(limits, opus, now + 9 * minute)).toBeDefined()
    expect(await recheck(now + 10 * minute, fail)).toBe(false)
    expect(calls()).toBe(2)
  })

  test('concurrent requests share one check and abort on their own', async () => {
    const { limits, recheck, calls } = usedUp()
    const at = now + 5 * minute
    let finish = () => {}
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const run = async () => {
      await pending
      limits.observeCheck(login, check(100, at), at)
    }
    const cancelled = new AbortController()
    const first = recheck(at, run, off, cancelled.signal)
    const second = recheck(at, run)
    cancelled.abort(new Error('cancelled'))
    await expect(first).rejects.toThrow('cancelled')
    finish()
    expect(await second).toBe(true)
    expect(calls()).toBe(1)
  })
})

describe('decisions and texts', () => {
  test('the decision reading names the limit even when the check is old', () => {
    const limits = new IncludedLimits()
    limits.observeReply({
      login,
      model: fable,
      status: 200,
      headers: reply('7d_oi'),
      now,
    })
    const at = now + 60 * minute
    for (const quota of [undefined, check(50, now)]) {
      const decision = limits.decisionQuota({
        login,
        model: fable,
        quota,
        storage: off,
        accountIdentity: 'account-a',
        now: at,
      })
      expect(
        decideStickyQuotaFailure({
          quota: decision,
          modelId: fable,
          now: at,
        }),
      ).toEqual({ action: 'migrate', reason: 'model-scoped' })
      expect(
        quotaRefusalTiming({
          readings: [{ quota: decision, accountIdentity: 'account-a' }],
          storage: { ...off, routing: { waitForReset: true } },
          waitForReset: true,
          modelId: fable,
          now: at,
        }),
      ).toMatchObject({
        resetAt,
        limitName: 'Fable weekly',
        resetWaitMs: expect.any(Number),
      })
    }
    const untouched = check(50, now)
    expect(
      limits.decisionQuota({
        login,
        model: opus,
        quota: untouched,
        storage: off,
        now: at,
      }),
    ).toBe(untouched)
  })

  test('the refusal says whether a reply or a check proved it', () => {
    const reason = (provedBy: 'reply' | 'check') =>
      quotaRefusalDetails(
        createExhaustedNoRouteResponse({
          exhausted: [{ resetAt, limitName: 'weekly', provedBy }],
          now,
        }),
      )?.reason
    expect(reason('reply')).toBe(
      'Claude’s last reply showed the included limit used up.',
    )
    expect(reason('check')).toBe(
      'The plugin’s last usage check found the included limit used up.',
    )
  })

  test('names both facts when one login needs sign-in and the other is used up', () => {
    const resetAt = Date.now() + 90 * minute
    let message = ''
    try {
      createNativeVaultNoRouteResponse({
        snapshot: {
          mode: 'claustrum',
          policyStorage: off,
          accounts: [
            {
              id: 'main',
              type: 'oauth',
              source: 'vault',
              enabled: true,
              state: 'needs_reauth',
            },
          ],
        } as never,
        providerBlockers: [{ resetAt, limitName: 'weekly', provedBy: 'reply' }],
      })
    } catch (error) {
      expect(error).toBeInstanceOf(NativeVaultNoAccountError)
      message = (error as Error).message
    }
    expect(message).toContain('which account needs signing in again.')
    expect(message).toContain(
      'the weekly limit is used up, and the earliest reset is ',
    )
    expect(message).toContain('(in 2 h)')
  })

  test('background sends stop on any proof while extra usage is off', () => {
    const confirmed = new ConfirmedRefusals()
    const ask = (storage: AccountStorage, quota?: OAuthQuotaSnapshot) =>
      backgroundExtraUsageBlocked({
        quota,
        storage,
        modelId: opus,
        confirmed,
        login,
        now: now + 1,
      })
    expect(ask(off, check(50, now))).toBe(false)
    expect(ask(off, check(0, now, 'five_hour'))).toBe(true)
    const other = new ConfirmedRefusals()
    other.observeSend({
      login,
      model: opus,
      status: 200,
      headers: reply('7d'),
      now,
    })
    expect(
      backgroundExtraUsageBlocked({
        quota: check(50, now),
        storage: off,
        modelId: opus,
        confirmed: other,
        login,
        now: now + 1,
      }),
    ).toBe(true)
  })
})
