// Compares what quota policy decides on rows the join writes with what it
// decides on rows 2.17.1's merge writes, for the same arrival order, and with
// a newest-evidence oracle. The join may be less protective than 2.17.1 only
// where 2.17.1 was stuck at unknown or older data; it must never be less
// protective than both.
import { describe, expect, test } from 'bun:test'

import {
  type AccountQuotaWindow,
  type AccountScopedQuotaWindow,
  type AccountSettingsReaderInput,
  killswitchPassesPolicy,
  type OAuthQuotaSnapshot,
  quotaSnapshotOmitsFiveHour,
  quotaSnapshotPassesPolicy,
} from '../accounts.ts'
import {
  fromNativeQuotaMap,
  nativeQuotaCodec,
  toNativeQuotaMap,
} from '../native-quota-codec.ts'
import {
  headerReading,
  headerScopedWindow,
  pollReading,
  pollScopedWindow,
  quotaWindow,
  randomReading,
  seededRandom,
} from './quota-join-fixture.ts'
import * as released from './quota-merge-v2.17.1.ts'

// Every clock in these tests is far below NOW, so the future-clock bound
// never applies.
const NOW = 10_000
const CASES = 3_000

type QuotaMap = ReturnType<typeof toNativeQuotaMap>

/** Store readings one by one through the current codec, as a host does. */
function storeWithJoin(history: readonly OAuthQuotaSnapshot[]) {
  let map: QuotaMap | undefined
  for (const reading of history)
    map = nativeQuotaCodec.merge(map, toNativeQuotaMap(reading)) as QuotaMap
  return fromNativeQuotaMap(map)
}

/** Store readings one by one through 2.17.1's codec. */
function storeWithReleased(history: readonly OAuthQuotaSnapshot[]) {
  let map: QuotaMap | undefined
  for (const reading of history)
    map = released.nativeQuotaCodec.merge(
      map,
      released.toNativeQuotaMap(reading),
    ) as QuotaMap
  return released.fromNativeQuotaMap(map)
}

const isHeaderScoped = (window: AccountScopedQuotaWindow) =>
  /^7d[_-][a-z0-9]+$/.test(window.id)
const family = (window: AccountScopedQuotaWindow) =>
  window.modelName.toLowerCase().includes('fable') ? 'fable' : 'mythos'
const remaining = (window: AccountQuotaWindow) => window.remainingPercent

/**
 * The newest reading of every field, by the approved rules: a newer clock
 * wins; at an equal clock a poll beats a header for a standard window, and
 * a present window beats an absence and the more protective model limit
 * stays; polls at an equal clock union their model limits; only a poll with
 * a weekly window and no five-hour window proves the five-hour limit absent.
 */
function newestEvidence(history: readonly OAuthQuotaSnapshot[]) {
  const rank = (source: string | undefined) => (source === 'poll' ? 1 : 0)
  const standard = (key: 'five_hour' | 'seven_day') => {
    let best: { window: AccountQuotaWindow; source?: string } | undefined
    for (const reading of history) {
      const window = reading[key]
      if (!window) continue
      const source = reading.fieldSources?.[key] ?? reading.source
      if (
        !best ||
        window.checkedAt > best.window.checkedAt ||
        (window.checkedAt === best.window.checkedAt &&
          (rank(source) > rank(best.source) ||
            (rank(source) === rank(best.source) &&
              window.usedPercent > best.window.usedPercent)))
      )
        best = { window, source }
    }
    return best?.window
  }
  const seven_day = standard('seven_day')
  let five_hour = standard('five_hour')
  const absences = history
    .filter((r) => r.source === 'poll' && r.seven_day && !r.five_hour)
    .map((r) => r.checkedAt ?? 0)
  const absentAt = absences.length > 0 ? Math.max(...absences) : undefined
  const fiveHourAbsent =
    absentAt !== undefined && (!five_hour || five_hour.checkedAt < absentAt)
  if (fiveHourAbsent) five_hour = undefined
  const polls = history.filter((r) => r.source === 'poll')
  const pollAt =
    polls.length > 0
      ? Math.max(...polls.map((p) => p.checkedAt ?? 0))
      : undefined
  const scoped = new Map<string, AccountScopedQuotaWindow>()
  for (const poll of polls.filter((p) => p.checkedAt === pollAt))
    for (const window of poll.scoped ?? []) {
      const current = scoped.get(family(window))
      if (!current || remaining(window) < remaining(current))
        scoped.set(family(window), window)
    }
  for (const reading of history)
    for (const window of (reading.scoped ?? []).filter(isHeaderScoped)) {
      if (pollAt !== undefined && window.checkedAt < pollAt) continue
      const current = scoped.get(family(window))
      if (
        !current ||
        window.checkedAt > current.checkedAt ||
        (window.checkedAt === current.checkedAt &&
          remaining(window) < remaining(current))
      )
        scoped.set(family(window), window)
    }
  return {
    accountIdentity: history[0]?.accountIdentity,
    ...(five_hour && { five_hour }),
    ...(seven_day && { seven_day }),
    ...((polls.length > 0 || scoped.size > 0) && {
      scoped: [...scoped.values()],
    }),
    source: fiveHourAbsent ? 'poll' : 'headers',
    checkedAt: fiveHourAbsent ? absentAt : (pollAt ?? 0),
    fieldSources: fiveHourAbsent ? { five_hour: 'poll' } : {},
  } satisfies OAuthQuotaSnapshot
}

const settings: AccountSettingsReaderInput[] = []
for (const fiveHour of [0, 50])
  for (const sevenDay of [0, 50])
    for (const scoped of [0, 50])
      for (const failClosedOnUnknownQuota of [false, true])
        settings.push({
          killswitch: {
            enabled: true,
            main: { five_hour: fiveHour, seven_day: sevenDay, scoped },
          },
          quota: {
            enabled: true,
            minimumRemaining: { five_hour: fiveHour, seven_day: sevenDay },
            failClosedOnUnknownQuota,
          },
        } as unknown as AccountSettingsReaderInput)
const models = [undefined, 'claude-fable-5', 'claude-mythos-5']

/** Every killswitch and floor decision, in a fixed order; true passes. */
function decisions(quota: OAuthQuotaSnapshot) {
  return settings.flatMap((storage) => [
    quotaSnapshotPassesPolicy(quota, storage),
    ...models.map((model) =>
      killswitchPassesPolicy(quota, storage, undefined, model, NOW),
    ),
  ])
}

describe('quota policy on joined rows, against 2.17.1 and the newest evidence', () => {
  test('a joined row never passes where 2.17.1 and the newest evidence both block', () => {
    const random = seededRandom(4242)
    let lessProtectiveThan2171 = 0
    for (let i = 0; i < CASES; i++) {
      const history = Array.from({ length: 2 + Math.floor(random() * 4) }, () =>
        randomReading(random, { windowlessPolls: true }),
      )
      const joined = decisions(storeWithJoin(history))
      const before = decisions(storeWithReleased(history))
      const oracle = decisions(newestEvidence(history))
      joined.forEach((passes, index) => {
        if (!passes || before[index]) return
        lessProtectiveThan2171++
        expect({ index, oracle: oracle[index] }).toEqual({
          index,
          oracle: true,
        })
      })
    }
    // The accepted relaxations below do occur in random histories.
    expect(lessProtectiveThan2171).toBeGreaterThan(0)
  })

  test('F1: an equal-clock header-confirmed limit blocks the model in both orders', () => {
    const poll = pollReading(200, {
      seven_day: quotaWindow(10, 200),
      scoped: [pollScopedWindow('fable', 0, 200)],
    })
    const header = headerReading(200, {
      seven_day: quotaWindow(10, 200),
      scoped: [headerScopedWindow('fable', 200)],
    })
    for (const order of [
      [poll, header],
      [header, poll],
    ]) {
      const row = storeWithJoin(order)
      for (const storage of settings)
        expect(
          killswitchPassesPolicy(
            row,
            storage,
            undefined,
            'claude-fable-5',
            NOW,
          ),
        ).toBe(false)
    }
  })

  const killswitch = (
    floors: { five_hour?: number; seven_day?: number; scoped?: number },
    failClosedOnUnknownQuota = false,
  ) =>
    ({
      killswitch: {
        enabled: true,
        main: { five_hour: 0, seven_day: 0, scoped: 0, ...floors },
      },
      quota: { failClosedOnUnknownQuota },
    }) as unknown as AccountSettingsReaderInput

  // Accepted relaxation F2(a): a first poll older than
  // the headers now lands, so its model limits are known rather than
  // unknown, and a healthy limit passes a configured model floor.
  test('F2(a): a first poll under newer headers makes its model limits known', () => {
    const history = [
      headerReading(300, {
        five_hour: quotaWindow(10, 300),
        seven_day: quotaWindow(10, 300),
      }),
      pollReading(200, {
        five_hour: quotaWindow(10, 200),
        seven_day: quotaWindow(10, 200),
        scoped: [pollScopedWindow('fable', 20, 200)],
      }),
    ]
    const storage = killswitch({ scoped: 50 })
    const pass = (row: OAuthQuotaSnapshot) =>
      killswitchPassesPolicy(row, storage, undefined, 'claude-fable-5', NOW)
    expect(pass(storeWithReleased(history))).toBe(false)
    expect(pass(storeWithJoin(history))).toBe(true)
    expect(pass(newestEvidence(history))).toBe(true)
  })

  // Accepted relaxation F2(b), the approved rule that each field keeps its
  // newest reading: 2.17.1 dropped the weekly window to unknown.
  test('F2(b): a poll that reports only the five-hour window keeps the older weekly reading', () => {
    const history = [
      pollReading(100, {
        five_hour: quotaWindow(10, 100),
        seven_day: quotaWindow(10, 100),
      }),
      pollReading(200, { five_hour: quotaWindow(10, 200) }),
    ]
    const storage = killswitch({ seven_day: 50 })
    const pass = (row: OAuthQuotaSnapshot) =>
      killswitchPassesPolicy(row, storage, undefined, undefined, NOW)
    expect(storeWithReleased(history).seven_day).toBeUndefined()
    expect(pass(storeWithReleased(history))).toBe(false)
    expect(storeWithJoin(history).seven_day).toEqual(quotaWindow(10, 100))
    expect(pass(storeWithJoin(history))).toBe(true)
    expect(pass(newestEvidence(history))).toBe(true)
  })

  // The join keeps the older weekly window and its proof of five-hour
  // absence. The 2.17.1 merge discarded the older reading altogether.
  test('F2(c): an older weekly-only poll proves five-hour absence under a newer windowless poll', () => {
    const history = [
      pollReading(400, { scoped: [] }),
      pollReading(100, { seven_day: quotaWindow(10, 100) }),
    ]
    const storage = killswitch({ five_hour: 50 }, true)
    const pass = (row: OAuthQuotaSnapshot) =>
      killswitchPassesPolicy(row, storage, undefined, undefined, NOW)
    const releasedRow = storeWithReleased(history)
    expect(releasedRow.seven_day).toBeUndefined()
    // Both rows now pass, but the released merge only kept the empty poll.
    expect(pass(releasedRow)).toBe(true)
    const joined = storeWithJoin(history)
    expect(joined.seven_day).toEqual(quotaWindow(10, 100))
    expect(quotaSnapshotOmitsFiveHour(joined)).toBe(true)
    expect(pass(joined)).toBe(true)
    expect(pass(newestEvidence(history))).toBe(true)
  })
})
