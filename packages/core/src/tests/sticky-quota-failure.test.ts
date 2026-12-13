import { describe, expect, test } from 'bun:test'
import type { OAuthQuotaSnapshot } from '../accounts.ts'
import { provedLimitWindows } from '../routing-reports.ts'
import { SessionCacheActivity } from '../session-cache-activity.ts'
import {
  decideStickyQuotaFailure,
  MAX_UNCONFIRMED_SAME_ACCOUNT_RETRIES,
  StickyQuotaRefusals,
  StickyQuotaRetryCounter,
  stickyRetainRetryHeaders,
  stickyRetryAfterWithJitter,
} from '../sticky-routing.ts'

const NOW = Date.parse('2026-10-24T08:00:00Z')
const MODEL = 'claude-fable-5'
const kinds = ['five-hour', 'seven-day', 'model-scoped'] as const
type Kind = (typeof kinds)[number]

function exhausted(kind: Kind, reset: string | undefined): OAuthQuotaSnapshot {
  const window = {
    usedPercent: 100,
    remainingPercent: 0,
    resetsAt: reset,
    checkedAt: NOW,
  }
  if (kind === 'five-hour') return { five_hour: window }
  if (kind === 'seven-day') return { seven_day: window }
  return {
    scoped: [
      {
        ...window,
        id: 'fable-weekly',
        title: 'Fable only',
        modelName: 'Fable',
      },
    ],
  }
}

function decide(quota: OAuthQuotaSnapshot, modelId = MODEL) {
  return decideStickyQuotaFailure({
    quota,
    modelId,
    now: NOW,
    sessionId: 'session-a',
    holdUntil: NOW + 40 * 60_000,
  })
}

const resetIn = (ms: number) => new Date(NOW + ms).toISOString()

describe('observed unconfirmed quota refusals', () => {
  const scope = {
    sessionId: 'session',
    login: 'verified-login',
    modelId: MODEL,
  }
  const headers = new Headers({ 'retry-after': '5' })
  const select = (streak: StickyQuotaRefusals, target = scope) => ({
    ...target,
    generation: streak.select(target.sessionId, target.modelId, target.login),
  })

  test('only observed unconfirmed HTTP 429s spend the budget, not choices or proved limits', () => {
    const streak = new StickyQuotaRefusals(() => NOW)
    const active = select(streak)
    streak.observe(active, 429, headers)
    streak.observe(
      active,
      429,
      headers,
      exhausted('five-hour', resetIn(60_000)),
    )
    streak.observe(active, 503, headers)
    expect(streak.attempt(scope)).toBe(1)
    expect(streak.shouldLeave(scope)).toBe(false)
    expect(streak.shouldLeave(scope)).toBe(false)
    streak.observe(active, 429, headers)
    expect(streak.shouldLeave(scope)).toBe(false)
    streak.observe(active, 429, headers)
    expect(streak.shouldLeave(scope)).toBe(true)
    expect(streak.attempt({ ...scope, sessionId: 'other' })).toBeUndefined()
    expect(streak.attempt({ ...scope, login: 'other' })).toBeUndefined()
    expect(streak.attempt({ ...scope, modelId: 'other' })).toBeUndefined()
    expect(streak.shouldLeave(scope)).toBe(true)
  })

  test('acceptance, login moves and requested-model changes end the streak', () => {
    const streak = new StickyQuotaRefusals(() => NOW)
    const active = select(streak)
    streak.observe(active, 429, headers)
    streak.observe({ ...active, login: 'other' }, 200, headers)
    expect(streak.attempt(scope)).toBe(1)
    streak.observe(active, 200, headers)
    expect(streak.attempt(scope)).toBeUndefined()
    streak.observe(active, 429, headers)
    streak.select(scope.sessionId, scope.modelId, 'other')
    expect(streak.attempt(scope)).toBeUndefined()
    streak.observe(select(streak), 429, headers)
    streak.select(scope.sessionId, 'other-model')
    expect(streak.attempt(scope)).toBeUndefined()
  })

  test('audit #1032: a refusal at exactly one hour starts a new streak', () => {
    let now = NOW
    const streak = new StickyQuotaRefusals(() => now)
    const active = select(streak)
    streak.observe(active, 429, headers)
    now += 60 * 60_000 - 1
    streak.observe(active, 429, headers)
    expect(streak.attempt(scope)).toBe(2)
    now += 60 * 60_000
    streak.observe(active, 429, headers)
    expect(streak.attempt(scope)).toBe(1)
  })

  test('audit #1032: late replies cannot replace the selected login and model', () => {
    const streak = new StickyQuotaRefusals(() => NOW)
    const previous = select(streak)
    const next = select(streak, {
      ...scope,
      login: 'next-login',
      modelId: 'next-model',
    })
    streak.observe(next, 429, headers)
    streak.observe(next, 429, headers)
    streak.observe(previous, 429, headers)
    streak.observe(previous, 200, headers)
    streak.observe(next, 429, headers)
    expect(streak.shouldLeave(next)).toBe(true)
    expect(streak.attempt(scope)).toBeUndefined()
  })

  test('recheck #1032: returning to a login and model cannot revive an earlier selection', () => {
    const streak = new StickyQuotaRefusals(() => NOW)
    const previous = select(streak)
    streak.select(scope.sessionId, 'other-model', 'other-login')
    const current = select(streak)
    streak.observe(previous, 429, headers)
    streak.observe(current, 429, headers)
    streak.observe(current, 429, headers)
    expect(streak.attempt(scope)).toBe(2)
    streak.observe(previous, 200, headers)
    expect(streak.attempt(scope)).toBe(2)
  })

  test('recheck #1032: a full map evicts a selection without refusals first', () => {
    const streak = new StickyQuotaRefusals(() => NOW, 2)
    const charged = select(streak)
    streak.observe(charged, 429, headers)
    streak.select('idle-session', scope.modelId, scope.login)
    streak.select('new-session', scope.modelId, scope.login)
    expect(streak.attempt(scope)).toBe(1)
  })
})

describe('unconfirmed sticky retry budget', () => {
  test('the original turn budget is ready if the alternative login becomes unavailable', () => {
    const counter = new StickyQuotaRetryCounter()
    const unconfirmedRetry = {
      counter,
      sessionId: 'session',
      turnId: 'turn',
      accountId: 'only-login',
    }
    const fail = (alternateAvailable: boolean) =>
      decideStickyQuotaFailure({
        quota: undefined,
        unconfirmedRetry,
        unconfirmedRetryLimit: () => (alternateAvailable ? false : undefined),
      }).action
    expect(fail(true)).toBe('retain')
    expect(fail(true)).toBe('retain')
    expect(fail(false)).toBe('migrate')
  })

  test('retains twice then migrates per session, turn and account', () => {
    expect(MAX_UNCONFIRMED_SAME_ACCOUNT_RETRIES).toBe(2)
    const counter = new StickyQuotaRetryCounter()
    const fail = (
      sessionId = 'session',
      turnId = 'turn',
      accountId = 'account',
    ) =>
      decideStickyQuotaFailure({
        quota: undefined,
        unconfirmedRetry: { counter, sessionId, turnId, accountId },
      }).action
    expect(fail()).toBe('retain')
    expect(fail('other-session')).toBe('retain')
    expect(fail()).toBe('retain')
    expect(fail()).toBe('migrate')
    expect(fail('other-session')).toBe('retain')
    expect(fail('session', 'new-turn')).toBe('retain')
    expect(fail('session', 'new-turn')).toBe('retain')
    expect(fail('session', 'new-turn')).toBe('migrate')
    expect(fail('session', 'new-turn', 'moved-account')).toBe('retain')
    counter.clear('session')
    expect(fail('session', 'new-turn', 'moved-account')).toBe('retain')
  })

  test('confirmed holds and migration do not consume unconfirmed retains', () => {
    const counter = new StickyQuotaRetryCounter()
    const scope = {
      counter,
      sessionId: 'session',
      turnId: 'turn',
      accountId: 'account',
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(
        decideStickyQuotaFailure({
          quota: exhausted('five-hour', resetIn(60_000)),
          now: NOW,
          holdUntil: NOW + 120_000,
          unconfirmedRetry: scope,
        }).action,
      ).toBe('hold')
      expect(
        decideStickyQuotaFailure({
          quota: exhausted('seven-day', resetIn(86_400_000)),
          now: NOW,
          unconfirmedRetry: scope,
        }).action,
      ).toBe('migrate')
    }
    expect(
      decideStickyQuotaFailure({ quota: {}, unconfirmedRetry: scope }).action,
    ).toBe('retain')
    expect(
      decideStickyQuotaFailure({ quota: {}, unconfirmedRetry: scope }).action,
    ).toBe('retain')
    expect(
      decideStickyQuotaFailure({ quota: {}, unconfirmedRetry: scope }).action,
    ).toBe('migrate')
  })

  test('evicts old sessions instead of growing without a bound', () => {
    const counter = new StickyQuotaRetryCounter(2)
    expect(counter.retain('first', 'turn', 'account')).toBe(true)
    expect(counter.retain('first', 'turn', 'account')).toBe(true)
    expect(counter.retain('second', 'turn', 'account')).toBe(true)
    expect(counter.retain('third', 'turn', 'account')).toBe(true)
    expect(counter.retain('first', 'turn', 'account')).toBe(true)
  })
})

describe('sticky quota hold', () => {
  test('429 headers confirm raw exhaustion, including rejected windows without utilization', () => {
    for (const suffix of ['5h', '7d', '7d_opus', '7d-opus']) {
      for (const evidence of [{ utilization: '1.0' }, { status: 'rejected' }]) {
        const headers = new Headers({
          [`anthropic-ratelimit-unified-${suffix}-reset`]: String(
            (NOW + 5 * 24 * 60 * 60_000) / 1000,
          ),
        })
        for (const [name, value] of Object.entries(evidence))
          headers.set(`anthropic-ratelimit-unified-${suffix}-${name}`, value)
        expect(
          decideStickyQuotaFailure({
            quota: undefined,
            responseHeaders: headers,
            modelId: 'claude-opus-5-5',
            now: NOW,
          }).action,
        ).toBe('migrate')
      }
    }
  })

  test('429 header confirmation ignores rounded near-exhaustion and other models', () => {
    for (const suffix of ['5h', '7d']) {
      const headers = new Headers({
        [`anthropic-ratelimit-unified-${suffix}-utilization`]: '0.999',
      })
      expect(
        decideStickyQuotaFailure({
          quota: {
            source: 'headers',
            ...exhausted(
              suffix === '5h' ? 'five-hour' : 'seven-day',
              undefined,
            ),
          },
          responseHeaders: headers,
          now: NOW,
        }).action,
      ).toBe('retain')
    }
    expect(
      decideStickyQuotaFailure({
        quota: undefined,
        responseHeaders: new Headers({
          'anthropic-ratelimit-unified-7d_opus-status': 'rejected',
        }),
        modelId: 'claude-sonnet-4-6',
        now: NOW,
      }).action,
    ).toBe('retain')
  })

  test('an unnamed weekly rejection proves only the Fable scoped window', () => {
    const reset = NOW + 60_000
    const responseHeaders = new Headers({
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-5h-status': 'allowed',
      'anthropic-ratelimit-unified-7d-status': 'allowed',
      'anthropic-ratelimit-unified-7d_oi-status': 'rejected',
      'anthropic-ratelimit-unified-7d_oi-reset': String(reset / 1000),
    })
    const input = { quota: undefined, responseHeaders, now: NOW }
    const modelId = 'claude-fable-5-2'
    expect(decideStickyQuotaFailure({ ...input, modelId })).toEqual({
      action: 'migrate',
      reason: 'model-scoped',
    })
    expect(
      provedLimitWindows(responseHeaders, undefined, modelId, NOW),
    ).toEqual({
      windows: [{ window: 'scoped', pool: 'fable', resetsAtMs: reset }],
    })
    const stored: OAuthQuotaSnapshot = {
      source: 'poll',
      scoped: [
        {
          id: 'claude-weekly-scoped-fable-alias',
          title: 'Fable weekly',
          modelName: 'Fable',
          modelId: 'claude-fable-alias',
          usedPercent: 100,
          remainingPercent: 0,
          checkedAt: NOW,
        },
      ],
    }
    expect(provedLimitWindows(responseHeaders, stored, modelId, NOW)).toEqual({
      windows: [{ window: 'scoped', pool: 'fable', resetsAtMs: reset }],
    })
    expect(
      decideStickyQuotaFailure({ ...input, modelId: 'claude-sonnet-4-6' })
        .action,
    ).toBe('retain')
    responseHeaders.set('anthropic-ratelimit-unified-status', 'allowed')
    expect(decideStickyQuotaFailure({ ...input, modelId }).action).toBe(
      'retain',
    )
  })

  test.each(['7d_fable', '5h'] as const)(
    'opaque Fable rejection does not override explicit %s proof',
    (suffix) => {
      const explicitReset = NOW + 60_000
      const responseHeaders = new Headers({
        'anthropic-ratelimit-unified-status': 'rejected',
        [`anthropic-ratelimit-unified-${suffix}-status`]: 'rejected',
        [`anthropic-ratelimit-unified-${suffix}-reset`]: String(
          explicitReset / 1000,
        ),
        'anthropic-ratelimit-unified-7d_oi-status': 'rejected',
        'anthropic-ratelimit-unified-7d_oi-reset': String(
          (NOW + 120_000) / 1000,
        ),
      })
      expect(
        provedLimitWindows(responseHeaders, undefined, 'claude-fable-5-2', NOW),
      ).toEqual({
        windows: [
          suffix === '5h'
            ? { window: 'five_hour', resetsAtMs: explicitReset }
            : { window: 'scoped', pool: 'fable', resetsAtMs: explicitReset },
        ],
      })
    },
  )

  test('Fable quota proof ignores a named Opus rejection', () => {
    const responseHeaders = new Headers({
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-7d_opus-status': 'rejected',
      'anthropic-ratelimit-unified-7d_opus-reset': String(
        (NOW + 120_000) / 1000,
      ),
    })
    const modelId = 'claude-fable-5-2'
    expect(
      decideStickyQuotaFailure({
        quota: undefined,
        responseHeaders,
        modelId,
        now: NOW,
      }).action,
    ).toBe('retain')
    expect(
      provedLimitWindows(responseHeaders, undefined, modelId, NOW),
    ).toEqual({ windows: [] })
  })

  test('Fable quota proof uses the oi reset even when Opus resets later', () => {
    const reset = NOW + 60_000
    const responseHeaders = new Headers({
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-7d_oi-status': 'rejected',
      'anthropic-ratelimit-unified-7d_oi-reset': String(reset / 1000),
      'anthropic-ratelimit-unified-7d_opus-status': 'rejected',
      'anthropic-ratelimit-unified-7d_opus-reset': String(
        (NOW + 120_000) / 1000,
      ),
    })
    expect(
      provedLimitWindows(responseHeaders, undefined, 'claude-fable-5-2', NOW),
    ).toEqual({
      windows: [{ window: 'scoped', pool: 'fable', resetsAtMs: reset }],
    })
  })

  test('429 headers override a non-exhausted probe and preserve the latest blocking reset', () => {
    expect(
      decideStickyQuotaFailure({
        quota: exhausted('five-hour', resetIn(12 * 60_000)),
        holdUntil: NOW + 40 * 60_000,
        responseHeaders: new Headers({
          'anthropic-ratelimit-unified-7d-status': 'rejected',
          'anthropic-ratelimit-unified-7d-reset': String(
            (NOW + 10 * 60_000) / 1000,
          ),
        }),
        now: NOW,
      }),
    ).toEqual({
      action: 'hold',
      reason: 'five-hour-short-reset',
      retryAfterSeconds: 720,
    })
  })

  test('retained retry caps retry hints without changing rate-limit evidence', () => {
    for (const seconds of [2, 60, 5 * 24 * 60 * 60]) {
      const headers = stickyRetainRetryHeaders(
        new Headers({
          'retry-after': new Date(NOW + seconds * 1000).toUTCString(),
          'retry-after-ms': String(seconds * 1000),
          'anthropic-ratelimit-unified-7d-reset': String(
            (NOW + seconds * 1000) / 1000,
          ),
          'anthropic-ratelimit-tokens-reset': new Date(
            NOW + seconds * 1000,
          ).toISOString(),
        }),
        NOW,
      )
      const expected = Math.min(60, seconds)
      expect(headers.get('retry-after')).toBe(String(expected))
      expect(headers.get('retry-after-ms')).toBe(String(expected * 1000))
      expect(headers.get('anthropic-ratelimit-unified-7d-reset')).toBe(
        String(NOW / 1000 + seconds),
      )
      expect(headers.get('anthropic-ratelimit-tokens-reset')).toBe(
        new Date(NOW + seconds * 1000).toISOString(),
      )
    }
  })

  test('retained retry can shorten its wait from reset evidence without changing any rate-limit header', () => {
    const upstream = new Headers({
      'retry-after': '432000',
      'retry-after-ms': '432000000',
      'anthropic-ratelimit-unified-7d-reset': String(NOW / 1000 + 432000),
      'anthropic-ratelimit-requests-reset': new Date(NOW + 2000).toISOString(),
      'anthropic-ratelimit-tokens-reset': 'invalid-reset',
      'anthropic-ratelimit-unified-7d-utilization': '0.999',
      'anthropic-ratelimit-unified-status': 'allowed_warning',
    })
    const headers = stickyRetainRetryHeaders(upstream, NOW)
    expect(headers.get('retry-after')).toBe('2')
    expect(headers.get('retry-after-ms')).toBe('2000')
    expect(
      [...headers].filter(([name]) => name.startsWith('anthropic-ratelimit-')),
    ).toEqual(
      [...upstream].filter(([name]) => name.startsWith('anthropic-ratelimit-')),
    )
  })

  for (const kind of kinds) {
    test(`${kind} holds while the reset and jitter fit the cache lifetime`, () => {
      for (const ms of [1, 10 * 60_000, 40 * 60_000 - 16_000]) {
        expect(decide(exhausted(kind, resetIn(ms)))).toEqual({
          action: 'hold',
          reason: `${kind}-short-reset`,
          retryAfterSeconds: Math.max(1, Math.ceil(ms / 1000)),
        })
      }
    })

    test(`${kind} moves when jitter pushes past the cache lifetime`, () => {
      expect(decide(exhausted(kind, resetIn(40 * 60_000 - 15_999)))).toEqual({
        action: 'migrate',
        reason: kind,
      })
    })

    test(`${kind} moves for unknown invalid or past resets even with another short reset`, () => {
      for (const reset of [undefined, '', 'invalid', resetIn(0), resetIn(-1)]) {
        const other = kind === 'five-hour' ? 'seven-day' : 'five-hour'
        expect(
          decide({
            ...exhausted(other, resetIn(60_000)),
            ...exhausted(kind, reset),
          }),
        ).toEqual({ action: 'migrate', reason: kind })
      }
    })
  }

  test('uses the latest blocking reset for both the hold and its duration', () => {
    for (const first of kinds) {
      for (const second of kinds.filter((kind) => kind !== first)) {
        const quota = {
          ...exhausted(first, resetIn(5 * 60_000)),
          ...exhausted(second, resetIn(12 * 60_000)),
        }
        expect(decide(quota)).toEqual({
          action: 'hold',
          reason: `${second}-short-reset`,
          retryAfterSeconds: 12 * 60,
        })
        expect(
          decide({ ...quota, ...exhausted(second, resetIn(40 * 60_000)) }),
        ).toEqual({ action: 'migrate', reason: second })
      }
    }
    expect(
      decide({
        ...exhausted('five-hour', resetIn(14 * 60_000)),
        ...exhausted('seven-day', resetIn(10 * 60_000)),
        ...exhausted('model-scoped', resetIn(2 * 60_000)),
      }),
    ).toEqual({
      action: 'hold',
      reason: 'five-hour-short-reset',
      retryAfterSeconds: 14 * 60,
    })
  })

  test('ignores an exhausted scope for a different model including an unknown reset', () => {
    for (const reset of [undefined, resetIn(60 * 60_000)]) {
      const scoped = exhausted('model-scoped', reset)
      expect(decide(scoped, 'claude-opus-5')).toEqual({
        action: 'retain',
        reason: 'not-exhausted',
      })
      expect(
        decide(
          { ...scoped, ...exhausted('five-hour', resetIn(10 * 60_000)) },
          'claude-opus-5',
        ),
      ).toEqual({
        action: 'hold',
        reason: 'five-hour-short-reset',
        retryAfterSeconds: 600,
      })
    }
  })

  test('retains unknown and non-exhausted quotas unchanged', () => {
    for (const quota of [undefined, { kind: 'unknown' as const }]) {
      expect(decideStickyQuotaFailure({ quota, now: NOW })).toEqual({
        action: 'retain',
        reason: 'unknown',
      })
    }
    expect(decide({})).toEqual({ action: 'retain', reason: 'not-exhausted' })
    expect(
      decide({
        five_hour: { usedPercent: 99, remainingPercent: 1, checkedAt: NOW },
      }),
    ).toEqual({ action: 'retain', reason: 'not-exhausted' })
  })

  test('keeps the existing deterministic SHA256 session jitter', () => {
    expect(stickyRetryAfterWithJitter('session-a', 840)).toBe(856)
    expect(stickyRetryAfterWithJitter('session-a', 0)).toBe(17)
    expect(stickyRetryAfterWithJitter('session-a', 1.1)).toBe(18)
  })

  test('holds a thirty-minute reset with a warm one-hour cache only under max, not the default fifteen minutes', () => {
    const activity = new SessionCacheActivity()
    activity.record('session-a', 'account-a', 3_600_000, NOW - 5 * 60_000)
    for (const maxWait of [undefined, '15', 'max'] as const) {
      expect(
        decideStickyQuotaFailure({
          quota: exhausted('five-hour', resetIn(30 * 60_000)),
          now: NOW,
          sessionId: 'session-a',
          holdUntil: activity.holdUntil('session-a', 'account-a', NOW, maxWait),
        }).action,
      ).toBe(maxWait === 'max' ? 'hold' : 'migrate')
    }
  })

  test('zero wait migrates even with a live cache and a two-minute reset', () => {
    const activity = new SessionCacheActivity()
    activity.record('session-a', 'account-a', 3_600_000, NOW)
    expect(
      decideStickyQuotaFailure({
        quota: exhausted('five-hour', resetIn(2 * 60_000)),
        now: NOW,
        sessionId: 'session-a',
        holdUntil: activity.holdUntil('session-a', 'account-a', NOW, '0'),
      }).action,
    ).toBe('migrate')
  })

  test('migrates a ten-minute reset when the five-minute cache expires in three minutes', () => {
    const activity = new SessionCacheActivity()
    activity.record('session-a', 'account-a', 300_000, NOW - 2 * 60_000)
    expect(
      decideStickyQuotaFailure({
        quota: exhausted('five-hour', resetIn(10 * 60_000)),
        now: NOW,
        sessionId: 'session-a',
        holdUntil: activity.holdUntil('session-a', 'account-a', NOW),
      }).action,
    ).toBe('migrate')
  })

  test('migrates without activity on the same account', () => {
    const activity = new SessionCacheActivity()
    activity.record('other-session', 'account-a', 3_600_000, NOW)
    activity.record('different-account', 'account-b', 3_600_000, NOW)
    for (const sessionId of ['missing', 'different-account']) {
      expect(
        decideStickyQuotaFailure({
          quota: exhausted('five-hour', resetIn(10 * 60_000)),
          now: NOW,
          sessionId,
          holdUntil: activity.holdUntil(sessionId, 'account-a', NOW),
        }).action,
      ).toBe('migrate')
    }
  })
})
