import { expect, test } from 'bun:test'
import type { OAuthQuotaSnapshot } from '../accounts.ts'
import { ConfirmedRefusals } from '../confirmed-refusals.ts'

const now = Date.parse('2026-09-18T12:00:00Z')
const resetAt = now + 3_600_000
const login = 'oauth:anthropic:trial'
const sonnet = 'claude-sonnet-5-5'
const fable = 'claude-fable-5-1[1m]'

function rejection(window: string, reset = String(resetAt / 1000)) {
  const stem = `anthropic-ratelimit-unified-${window}`
  return new Headers({
    [`${stem}-status`]: 'rejected',
    [`${stem}-reset`]: reset,
  })
}

test('remembers only rejected windows with valid future resets on 429', () => {
  const refusals = new ConfirmedRefusals()
  const utilizationOnly = rejection('7d')
  utilizationOnly.delete('anthropic-ratelimit-unified-7d-status')
  utilizationOnly.set('anthropic-ratelimit-unified-7d-utilization', '1')
  const noReset = rejection('7d')
  noReset.delete('anthropic-ratelimit-unified-7d-reset')
  for (const [status, headers] of [
    [429, new Headers()],
    [429, utilizationOnly],
    [429, noReset],
    [429, rejection('7d', ' ')],
    [429, rejection('7d', 'later')],
    [429, rejection('7d', '1e40')],
    [429, rejection('7d', String(now / 1000))],
    [429, rejection('7d_unknown')],
    [503, rejection('7d')],
  ] as const) {
    refusals.observeResponse(login, sonnet, status, headers, now)
    expect(refusals.blocker(login, sonnet, undefined, now)).toBeUndefined()
  }
  refusals.observeResponse(login, sonnet, 429, rejection('7d'), now)
  expect(refusals.blocker(login, fable, undefined, resetAt - 1)).toMatchObject({
    reason: 'seven-day',
    resetAt,
  })
  expect(
    refusals.blocker(`${login}:other`, sonnet, undefined, now),
  ).toBeUndefined()
  expect(refusals.blocker(login, sonnet, undefined, resetAt)).toBeUndefined()
})

test('shares an oi refusal with sibling Fable requests until the weekly reset', () => {
  const refusals = new ConfirmedRefusals()
  const headers = rejection('7d_oi')
  headers.set('anthropic-ratelimit-unified-status', 'rejected')
  refusals.observeResponse(`${login}:sonnet`, sonnet, 429, headers, now)
  expect(
    refusals.blocker(`${login}:sonnet`, fable, undefined, now),
  ).toBeUndefined()

  refusals.observeResponse(login, fable, 429, headers, now)
  expect(
    refusals.blocker(login, 'claude-fable-5-2', undefined, resetAt - 1),
  ).toEqual({ reason: 'model-scoped', resetAt, limitName: 'fable weekly' })
  expect(refusals.blocker(login, sonnet, undefined, now)).toBeUndefined()
  expect(refusals.blocker(login, fable, undefined, resetAt)).toBeUndefined()
})

test('success clears standard windows and only the served model family on the same login', () => {
  const refusals = new ConfirmedRefusals()
  for (const [model, window] of [
    [sonnet, '5h'],
    [fable, '7d-fable'],
    [sonnet, '7d_sonnet'],
  ] as const)
    refusals.observeResponse(login, model, 429, rejection(window), now)
  refusals.observeResponse(
    `${login}:other`,
    sonnet,
    200,
    new Headers(),
    now + 1,
  )
  expect(refusals.blocker(login, sonnet, undefined, now + 1)?.reason).toBe(
    'five-hour',
  )
  refusals.observeResponse(login, sonnet, 200, new Headers(), now + 1)
  expect(refusals.blocker(login, sonnet, undefined, now + 1)).toBeUndefined()
  expect(refusals.blocker(login, fable, undefined, now + 1)?.reason).toBe(
    'model-scoped',
  )
  refusals.observeResponse(login, fable, 200, new Headers(), now + 2)
  expect(refusals.blocker(login, fable, undefined, now + 2)).toBeUndefined()
})

test('only a newer poll showing room clears the matching window', () => {
  const refusals = new ConfirmedRefusals()
  const polledAt = now + 1000
  const window = { usedPercent: 10, remainingPercent: 90, checkedAt: polledAt }
  const quota: OAuthQuotaSnapshot = {
    checkedAt: polledAt,
    source: 'poll',
    five_hour: window,
    seven_day: { ...window, checkedAt: now },
    scoped: [
      {
        ...window,
        id: 'fable',
        title: 'Fable weekly',
        modelName: 'Claude Fable 5.1',
      },
    ],
  }
  refusals.observeResponse(login, sonnet, 429, rejection('7d'), now)
  refusals.observeResponse(login, fable, 429, rejection('7d_fable'), now)
  expect(refusals.blocker(login, fable, quota, polledAt)?.reason).toBe(
    'seven-day',
  )
  expect(
    refusals.blocker(
      login,
      sonnet,
      {
        ...quota,
        seven_day: window,
        fieldSources: { seven_day: 'headers' },
      },
      polledAt,
    ),
  ).toBeDefined()
  expect(
    refusals.blocker(
      login,
      sonnet,
      {
        ...quota,
        seven_day: { ...window, remainingPercent: 0 },
      },
      polledAt,
    ),
  ).toBeDefined()
  expect(
    refusals.blocker(login, sonnet, { ...quota, seven_day: window }, polledAt),
  ).toBeUndefined()
  expect(refusals.blocker(login, fable, undefined, polledAt)).toBeUndefined()
})

test('a newer poll with nonfinite remaining quota does not clear a block', () => {
  const refusals = new ConfirmedRefusals()
  const checkedAt = now + 1000
  const quota: OAuthQuotaSnapshot = {
    source: 'poll',
    checkedAt,
    seven_day: {
      usedPercent: 0,
      remainingPercent: Number.POSITIVE_INFINITY,
      checkedAt,
    },
  }

  refusals.observeResponse(login, sonnet, 429, rejection('7d'), now)
  expect(refusals.blocker(login, sonnet, quota, checkedAt)?.resetAt).toBe(
    resetAt,
  )
})

test('a newer Sonnet poll clears the Sonnet block but not the Fable block', () => {
  const refusals = new ConfirmedRefusals()
  const checkedAt = now + 1000
  const quota: OAuthQuotaSnapshot = {
    source: 'poll',
    checkedAt,
    scoped: [
      {
        id: 'sonnet',
        title: 'Sonnet weekly',
        modelId: sonnet,
        modelName: 'Claude Sonnet 5.5',
        usedPercent: 10,
        remainingPercent: 90,
        checkedAt,
      },
    ],
  }

  refusals.observeResponse(login, sonnet, 429, rejection('7d_sonnet'), now)
  refusals.observeResponse(login, fable, 429, rejection('7d_fable'), now)
  expect(refusals.blocker(login, sonnet, quota, checkedAt)).toBeUndefined()
  expect(refusals.blocker(login, fable, undefined, checkedAt)).toEqual({
    reason: 'model-scoped',
    limitName: 'fable weekly',
    resetAt,
  })
})

test('uses the latest applicable reset when quota blocks overlap', () => {
  const refusals = new ConfirmedRefusals()
  const weeklyReset = resetAt + 60_000
  refusals.observeResponse(login, sonnet, 429, rejection('5h'), now)
  refusals.observeResponse(
    login,
    sonnet,
    429,
    rejection('7d', String(weeklyReset / 1000)),
    now,
  )

  expect(refusals.blocker(login, sonnet, undefined, now)).toEqual({
    reason: 'seven-day',
    limitName: 'weekly',
    resetAt: weeklyReset,
  })
})

test('bounds the number of logins and evicts the least recently recorded login', () => {
  const refusals = new ConfirmedRefusals()
  const headers = rejection('7d')
  for (let i = 0; i < 256; i++)
    refusals.observeResponse(String(i), sonnet, 429, headers, now + i)
  refusals.observeResponse('0', sonnet, 429, headers, now + 256)
  refusals.observeResponse('1', sonnet, 429, new Headers(), now + 257)
  refusals.observeResponse('256', sonnet, 429, headers, now + 258)
  expect(refusals.blocker('0', sonnet, undefined, now + 259)).toBeDefined()
  expect(refusals.blocker('1', sonnet, undefined, now + 259)).toBeUndefined()
  expect(refusals.blocker('2', sonnet, undefined, now + 259)).toBeDefined()
  expect(refusals.blocker('256', sonnet, undefined, now + 259)).toBeDefined()
})

test('only distinct supported windows occupy a login’s bounded record', () => {
  const refusals = new ConfirmedRefusals()
  const scopes = ['fable', 'mythos', 'opus', 'sonnet', 'haiku']
  for (const window of ['5h', '7d'])
    refusals.observeResponse(login, sonnet, 429, rejection(window), now)
  for (const family of scopes)
    refusals.observeResponse(
      login,
      sonnet,
      429,
      rejection(`7d_${family}`, String((resetAt + 2000) / 1000)),
      now,
    )
  for (let i = 0; i < 20; i++)
    refusals.observeResponse(
      login,
      sonnet,
      429,
      rejection(`7d_unknown${i}`, String((resetAt + 2000) / 1000)),
      now,
    )
  // The five supported families and two standard windows fit below the cap.
  // Alternate header spelling replaces the existing family window.
  refusals.observeResponse(
    login,
    sonnet,
    429,
    rejection('7d-sonnet', String((resetAt + 1000) / 1000)),
    now,
  )
  for (const family of scopes) {
    expect(
      refusals.blocker(login, `claude-${family}-next`, undefined, resetAt)
        ?.reason,
    ).toBe('model-scoped')
  }
  expect(refusals.blocker(login, sonnet, undefined, resetAt)?.resetAt).toBe(
    resetAt + 1000,
  )
  expect(
    refusals.blocker(login, 'claude-unknown19-next', undefined, resetAt),
  ).toBeUndefined()
})
