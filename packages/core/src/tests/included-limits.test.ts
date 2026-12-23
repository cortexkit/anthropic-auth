import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AccountStorage, OAuthQuotaSnapshot } from '../accounts.ts'
import {
  fetchOAuthQuotaSnapshot,
  quotaRefusalTiming,
  quotaSnapshotPassesModelScope,
} from '../accounts.ts'
import { ConfirmedRefusals } from '../confirmed-refusals.ts'
import { IncludedLimits, savedUsageCheckAt } from '../included-limits.ts'
import { normalizeInsulaClaudeQuota } from '../insula-quota.ts'
import { NativeQuotaObservations } from '../native-quota-observations.ts'
import { NativeVaultNoAccountError } from '../native-vault-admission.ts'
import { createNativeVaultNoRouteResponse } from '../native-vault-refusal.ts'
import { backgroundExtraUsageBlocked } from '../quota-extra-usage.ts'
import { usedUpWindowsFromReply } from '../quota-headers.ts'
import {
  describeUsedUpAccounts,
  quotaRefusalDetails,
  UNREAD_ACCOUNT_NOTE,
} from '../quota-refusal.ts'
import {
  createExhaustedNoRouteResponse,
  decideStickyQuotaFailure,
  StickySessionRouter,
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

  test('a newer check that no longer lists the limit ends the block', () => {
    const at = now + 5 * minute
    const listed = check(50, at)
    const extraUsage = {
      used: { amountMinor: 1, currency: 'USD', exponent: 2 },
      limit: { amountMinor: 100, currency: 'USD', exponent: 2 },
      exhausted: false,
    }
    for (const [window, model, quota] of [
      ['7d_oi', fable, { ...listed, scoped: [] }],
      ['5h', opus, { ...listed, five_hour: undefined }],
      ['7d', opus, { source: 'poll', checkedAt: at, scoped: [], extraUsage }],
    ] as [string, string, OAuthQuotaSnapshot][]) {
      const limits = new IncludedLimits()
      const send = (sentAt: number) =>
        limits.observeReply({
          login,
          model,
          status: 200,
          headers: reply(window),
          now: sentAt,
        })
      send(now)
      limits.observeCheck(login, { ...quota, checkedAt: now - 1 }, now)
      limits.observeCheck(login, quota, at)
      expect(blocked(limits, model, at + 1)).toBeUndefined()
      // A later reply at the limit is new proof.
      send(at + 2)
      expect(blocked(limits, model, at + 3)?.provedBy).toBe('reply')
    }
  })

  test('a check whose model list is missing or unreadable ends no model block', async () => {
    const at = now + 5 * minute
    const resets_at = new Date(resetAt).toISOString()
    const row = (percent: unknown, model: unknown) => ({
      kind: 'weekly_scoped',
      group: 'weekly',
      percent,
      resets_at,
      scope: { model },
    })
    const afterCheck = (quota: OAuthQuotaSnapshot) => {
      const limits = new IncludedLimits()
      limits.observeReply({
        login,
        model: fable,
        status: 200,
        headers: reply('7d_oi'),
        now,
      })
      limits.observeCheck(login, { ...quota, accountIdentity: 'a' }, at)
      return blocked(limits, fable, at + 1) !== undefined
    }
    for (const [limits, stillBlocked] of [
      [undefined, true],
      [null, true],
      [[row(null, { display_name: 'Fable' })], true],
      [[row(100, { id: fable })], true],
      [[row(100, { display_name: 'Fable' })], true],
      [[], false],
      [[row(20, { display_name: 'Sonnet' })], false],
    ] as [unknown, boolean][]) {
      const quota = await fetchOAuthQuotaSnapshot({
        accessToken: 'sk-ant-oat01-synthetic',
        now: () => at,
        fetchImpl: Object.assign(
          async () =>
            Response.json({
              five_hour: { utilization: 10, resets_at },
              seven_day: { utilization: 20, resets_at },
              ...(limits !== undefined && { limits }),
            }),
          { preconnect: fetch.preconnect },
        ),
      })
      expect(afterCheck(quota)).toBe(stillBlocked)
    }
    // The vault's monitor leaves the list out when it has no model limits.
    for (const [extraRateWindows, stillBlocked] of [
      [undefined, false],
      [[{ id: 'Fable' }], true],
    ] as const) {
      const quota = normalizeInsulaClaudeQuota(
        {
          provider: 'claude',
          usage: {
            secondary: {
              usedPercent: 5,
              windowKind: 'weekly',
              windowMinutes: 10_080,
            },
            extraRateWindows: extraRateWindows && [...extraRateWindows],
          },
        },
        { fetchedAt: at },
      )
      if (!quota) throw new Error('Missing monitor reading')
      expect(afterCheck(quota)).toBe(stillBlocked)
    }
  })

  test('a check that names one version stops only that version', () => {
    const named = (modelName: string, modelId?: string) => {
      const quota = check(50, now)
      const { resetsAt } = check(0, now).seven_day ?? {}
      quota.scoped = [
        {
          id: 'claude-weekly-scoped-opus',
          title: `${modelName} only`,
          modelName,
          ...(modelId && { modelId }),
          usedPercent: 100,
          remainingPercent: 0,
          checkedAt: now,
          resetsAt,
        },
      ]
      const limits = new IncludedLimits()
      limits.observeCheck(login, quota, now)
      return ['claude-opus-4-1-20250805', opus, 'claude-haiku-5-5'].map(
        (model) => blocked(limits, model)?.limitName,
      )
    }
    for (const id of [undefined, 'claude-opus-4-1'])
      expect(named('Opus 4.1', id)).toEqual([
        'Opus 4.1 weekly',
        undefined,
        undefined,
      ])
    expect(named('claude-opus-4-1', 'claude-opus-4-1')[1]).toBeUndefined()
    // A family name covers the family, whatever version its id mentions.
    for (const id of [undefined, 'claude-opus-4-1'])
      expect(named('Opus', id)).toEqual([
        'Opus weekly',
        'Opus weekly',
        undefined,
      ])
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

  test('a request that another login can serve does not wait for the check', async () => {
    const account = (id: string, quota?: OAuthQuotaSnapshot) => ({
      id,
      type: 'oauth',
      source: 'vault',
      credentialId: id,
      enabled: true,
      state: 'active',
      accountIdentity: id,
      quota,
    })
    for (const [backup, enabled, waits, checks] of [
      [check(50, now), true, false, 1],
      // With periodic checks off, nothing asks for one here.
      [check(50, now), false, false, 0],
      // An unread login can't serve, so this request would be refused.
      [undefined, true, true, 1],
    ] as const) {
      const refusals = new ConfirmedRefusals()
      refusals.includedLimits.observeReply({
        login: 'main',
        model: opus,
        status: 200,
        headers: reply('7d'),
        now,
      })
      let calls = 0
      let finish = () => {}
      const hanging = new Promise<void>((resolve) => {
        finish = resolve
      })
      const settled = refusals
        .recheckBeforeChoice({
          snapshot: {
            mode: 'claustrum',
            policyStorage: { ...off, quota: { enabled } },
            accounts: [account('main', check(50, now)), account('b', backup)],
          } as never,
          model: opus,
          now: () => now + 6 * minute,
          fetchQuota: () => {
            calls++
            return hanging
          },
        })
        .then(() => 'chose')
      const first = await Promise.race([
        settled,
        Bun.sleep(20).then(() => 'waits'),
      ])
      expect([first, calls]).toEqual([waits ? 'waits' : 'chose', checks])
      finish()
      expect(await settled).toBe('chose')
    }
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

  test('routing finds the used-up limit of every model family', () => {
    const at = now + minute
    for (const family of ['fable', 'opus', 'sonnet', 'haiku']) {
      const model = `claude-${family}-5-5`
      const name = `${family[0]?.toUpperCase()}${family.slice(1)}`
      const checked = check(50, now)
      checked.scoped = [
        {
          id: `claude-weekly-scoped-${family}`,
          title: `${name} only`,
          modelName: name,
          usedPercent: 100,
          remainingPercent: 0,
          checkedAt: now,
          resetsAt: new Date(resetAt).toISOString(),
        },
      ]
      const byCheck = new IncludedLimits()
      byCheck.observeCheck(login, checked, now)
      const byReply = new IncludedLimits()
      byReply.observeReply({
        login,
        model,
        status: 200,
        headers: reply(`7d_${family}`),
        now,
      })
      const cases: [IncludedLimits, OAuthQuotaSnapshot | undefined][] = [
        [byCheck, checked],
        [byReply, { ...checked, scoped: [] }],
        [byReply, undefined],
      ]
      for (const [limits, quota] of cases) {
        const decision = limits.decisionQuota({
          login,
          model,
          quota,
          storage: off,
          now: at,
        })
        expect(quotaSnapshotPassesModelScope(decision, model, off, at)).toBe(
          false,
        )
        expect(decision?.scoped).toHaveLength(1)
        expect(decision?.scoped?.[0]?.modelName).toBe(name)
      }
    }
  })

  test('sticky routing takes the next login when only used-up limits are in the way', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'included-limit-'))
    const router = new StickySessionRouter({
      path: join(directory, 'routing.json'),
      now: () => now,
    })
    try {
      const old = now - 60 * minute
      const choose = async (
        sessionId: string,
        rest: OAuthQuotaSnapshot[],
        storage = off,
        usedUp = ['main'],
      ) =>
        (
          await router.resolve({
            sessionId,
            family: 'opus',
            modelId: opus,
            candidates: [check(0, now), ...rest].map((quota, order) => ({
              accountId: order ? `login-${order}` : 'main',
              order,
              quota,
            })),
            retainAccountIds: new Set(),
            usedUpAccountIds: new Set(usedUp),
            storage,
            inputBytes: 1,
          })
        )?.accountId
      const stale = check(50, old)
      expect(await choose('a', [stale, stale])).toBe('login-1')
      // A login with a current reading still goes first.
      expect(await choose('b', [stale, check(30, now)])).toBe('login-2')
      // The person's own floor stays in force for an old reading.
      const floor = { ...off, quota: { minimumRemaining: { seven_day: 60 } } }
      expect(await choose('c', [stale], floor)).toBeUndefined()
      expect(await choose('d', [check(0, old)])).toBeUndefined()
      // An old zero counts no more once its window has reset.
      const ended = check(0, old, 'five_hour')
      if (ended.five_hour)
        ended.five_hour.resetsAt = new Date(now - minute).toISOString()
      expect(await choose('f', [ended])).toBe('login-1')
      // The killswitch needs a current reading.
      const guarded = { ...off, killswitch: { enabled: true } }
      expect(await choose('g', [stale], guarded)).toBeUndefined()
      expect(await choose('h', [check(50, now)], guarded)).toBe('login-1')
      // Without a used-up login, old readings wait for a check as before.
      expect(await choose('e', [stale], off, [])).toBeUndefined()
    } finally {
      await router.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('a refusal does not name a reset when another login only lacks a reading', async () => {
    const account = (id: string, quota?: OAuthQuotaSnapshot) => ({
      id,
      type: 'oauth',
      source: 'vault',
      credentialId: id,
      enabled: true,
      state: 'active',
      accountIdentity: 'account-a',
      quota,
    })
    const at = Date.now()
    const refuse = () =>
      createNativeVaultNoRouteResponse({
        snapshot: {
          mode: 'claustrum',
          policyStorage: { ...off, routing: { waitForReset: true } },
          accounts: [account('main', check(0, at)), account('b')],
        } as never,
        modelId: opus,
        providerBlockers: [
          { resetAt: at + 90 * minute, limitName: 'weekly', provedBy: 'reply' },
        ],
        exhaustedIds: new Set(['main']),
        fallbackToProviderExhaustion: true,
        waitForReset: true,
      })
    const { error } = (await refuse().json()) as { error: { message: string } }
    expect(error.message).toContain('Reset time is unknown.')
    expect(error.message).toContain(UNREAD_ACCOUNT_NOTE)
    expect(error.message).not.toContain('UTC')
    expect(
      describeUsedUpAccounts([{ resetAt: at, limitName: 'weekly' }], true),
    ).toBe(
      'No other Claude account can serve this request now: the weekly limit is used up on one, and the usage of another could not be read.',
    )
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
