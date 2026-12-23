import { describe, expect, test } from 'bun:test'

import {
  type AccountSettingsReaderInput,
  killswitchPassesPolicy,
  type OAuthQuotaSnapshot,
  quotaSnapshotOmitsFiveHour,
} from '../accounts.ts'
import {
  fromNativeQuotaMap,
  nativeQuotaCodec,
  toNativeQuotaMap,
} from '../native-quota-codec.ts'
import {
  canonicalQuota,
  joinQuota,
  quotaDominates,
  quotaEvidenceRegressed,
} from '../quota-join.ts'
import {
  ACCOUNT,
  credit,
  headerReading,
  headerScopedWindow,
  pollReading,
  pollScopedWindow,
  quotaWindow,
  type Random,
  type ReadingOptions,
  randomReading,
  seededRandom,
  stableJson,
} from './quota-join-fixture.ts'
import * as released from './quota-merge-v2.17.1.ts'

// Every clock in these tests is far below NOW, so the future-clock bound
// never applies unless a test asks for it.
const NOW = 10_000
const CASES = 400

const join = (a: OAuthQuotaSnapshot | undefined, b: OAuthQuotaSnapshot) =>
  joinQuota(a, b, NOW)

/** Join readings in order, as a store does when they arrive one by one. */
function fold(readings: readonly OAuthQuotaSnapshot[]) {
  let row: OAuthQuotaSnapshot | undefined
  for (const reading of readings) row = join(row, reading)
  return row as OAuthQuotaSnapshot
}

/** A row this release writes: one to three readings joined in arrival order. */
function canonicalRow(random: Random, options: ReadingOptions = {}) {
  const count = 1 + Math.floor(random() * 3)
  return fold(
    Array.from({ length: count }, () => randomReading(random, options)),
  )
}

/** Stores a row as 2.17.1 does: through its codec, one reading at a time. */
function releasedFold(readings: readonly OAuthQuotaSnapshot[]) {
  let map: ReturnType<typeof released.toNativeQuotaMap> | undefined
  for (const reading of readings)
    map = released.nativeQuotaCodec.merge(
      map,
      released.toNativeQuotaMap(reading),
    ) as ReturnType<typeof released.toNativeQuotaMap>
  return released.fromNativeQuotaMap(map)
}

function decodesWithReleasedReader(row: OAuthQuotaSnapshot) {
  expect(() =>
    released.fromNativeQuotaMap(
      JSON.parse(JSON.stringify(toNativeQuotaMap(row))),
    ),
  ).not.toThrow()
}

const killswitch = (scoped = 0, fiveHour = 0) =>
  ({
    killswitch: {
      enabled: true,
      main: { five_hour: fiveHour, seven_day: 0, scoped },
    },
    quota: { failClosedOnUnknownQuota: false },
  }) as unknown as AccountSettingsReaderInput

const passes = (quota: OAuthQuotaSnapshot, model: string, scoped = 0) =>
  killswitchPassesPolicy(quota, killswitch(scoped), undefined, model, NOW)

// The two display-only fields whose clock the stored format can't carry.
function withoutHeaderOnlyFields(row: OAuthQuotaSnapshot) {
  const { fallbackAdvised: _fallback, ...rest } = row
  return rest
}

describe('joinQuota laws over rows this release writes', () => {
  test('commutative: argument order never changes the result', () => {
    const random = seededRandom(910)
    for (let i = 0; i < CASES; i++) {
      const options = { windowlessPolls: true, headerBinding: true }
      const a = canonicalRow(random, options)
      const b = canonicalRow(random, options)
      expect(stableJson(join(a, b))).toBe(stableJson(join(b, a)))
    }
  })

  test('idempotent: joining a row with itself changes nothing', () => {
    const random = seededRandom(911)
    for (let i = 0; i < CASES; i++) {
      const a = canonicalRow(random, {
        windowlessPolls: true,
        headerBinding: true,
      })
      expect(stableJson(join(a, a))).toBe(stableJson(a))
      expect(stableJson(canonicalQuota(a, NOW))).toBe(stableJson(a))
    }
  })

  // Polls that read no standard window are left out: the stored format dates
  // a five-hour absence and the poll group with one clock (see the windowless
  // trace below). Polls and headers don't share a clock here: a header window
  // read in the same millisecond as the poll clock makes 2.17.1's rule treat
  // that clock as unknown, and such rows join fail-closed rather than
  // exactly. The header-only display fields are compared without their value
  // because the stored format has no clock for them.
  test('associative: grouping never changes the result', () => {
    const random = seededRandom(912)
    for (let i = 0; i < CASES; i++) {
      const options = { crossSourceTies: false }
      const a = canonicalRow(random, options)
      const b = canonicalRow(random, options)
      const c = canonicalRow(random, options)
      expect(stableJson(withoutHeaderOnlyFields(join(join(a, b), c)))).toBe(
        stableJson(withoutHeaderOnlyFields(join(a, join(b, c)))),
      )
    }
  })

  test('every row written decodes with the 2.17.1 reader', () => {
    const random = seededRandom(913)
    for (let i = 0; i < CASES; i++) {
      const options = { windowlessPolls: true, headerBinding: true }
      decodesWithReleasedReader(
        join(canonicalRow(random, options), canonicalRow(random, options)),
      )
    }
  })

  test('a row covers every reading joined into it', () => {
    const random = seededRandom(914)
    for (let i = 0; i < CASES; i++) {
      const reading = randomReading(random, { windowlessPolls: true })
      const row = join(canonicalRow(random, { windowlessPolls: true }), reading)
      expect(quotaDominates(row, reading, NOW)).toBe(true)
    }
  })
})

describe('joinQuota over rows 2.17.1 wrote', () => {
  test('joined rows decode with the 2.17.1 reader and lose no evidence', () => {
    const random = seededRandom(920)
    for (let i = 0; i < CASES; i++) {
      const history = Array.from({ length: 1 + Math.floor(random() * 4) }, () =>
        randomReading(random, { windowlessPolls: true, headerBinding: true }),
      )
      const inherited = releasedFold(history)
      const reading = randomReading(random, { windowlessPolls: true })
      const joined = join(inherited, reading)
      decodesWithReleasedReader(joined)
      // The native runtime refuses a write whose quota lost evidence.
      expect(quotaEvidenceRegressed(inherited, joined, NOW)).toBe(false)
      expect(quotaEvidenceRegressed(joined, join(joined, reading), NOW)).toBe(
        false,
      )
      expect(stableJson(join(joined, joined))).toBe(stableJson(joined))
      expect(stableJson(join(reading, inherited))).toBe(stableJson(joined))
    }
  })

  // An older row can stamp a header clock over its poll clock. A poll whose
  // clock falls in that unknown range is a tie, and every model limit either
  // side reports stays at its most protective reading.
  test('ambiguous rows fail closed for every model limit', () => {
    const random = seededRandom(921)
    let ambiguous = 0
    for (let i = 0; i < CASES; i++) {
      const pollAt = 100 + 50 * Math.floor(random() * 3)
      const stampAt = pollAt + 50 + 50 * Math.floor(random() * 3)
      const families = (['fable', 'mythos'] as const).filter(
        () => random() < 0.5,
      )
      const first = pollReading(pollAt, {
        seven_day: quotaWindow(10, pollAt),
        scoped: families.map((family) =>
          pollScopedWindow(family, random() < 0.5 ? 100 : 20, pollAt),
        ),
      })
      // 2.17.1 writes this shape when two headers tie with the poll and a
      // later header follows: checkedAt is the later header's clock.
      const inherited = releasedFold([
        first,
        headerReading(pollAt, { seven_day: quotaWindow(10, pollAt) }),
        headerReading(pollAt, { seven_day: quotaWindow(10, pollAt) }),
        headerReading(stampAt, { seven_day: quotaWindow(10, stampAt) }),
      ])
      if (released.quotaPollCheckedAt(inherited) >= (inherited.checkedAt ?? 0))
        continue
      ambiguous++
      const incomingAt = pollAt + 50 * Math.floor(random() * 3)
      const incoming = pollReading(incomingAt, {
        seven_day: quotaWindow(10, incomingAt),
        scoped: (['fable', 'mythos'] as const)
          .filter(() => random() < 0.5)
          .map((family) =>
            pollScopedWindow(family, random() < 0.5 ? 100 : 20, incomingAt),
          ),
      })
      if (incomingAt > (inherited.checkedAt ?? 0)) continue
      const joined = join(inherited, incoming)
      for (const model of ['claude-fable-5', 'claude-mythos-5']) {
        const blocked = !passes(inherited, model) || !passes(incoming, model)
        if (blocked) expect(passes(joined, model)).toBe(false)
      }
    }
    expect(ambiguous).toBeGreaterThan(0)
  })
})

describe('review traces', () => {
  test('equal poll clocks union model limits, whatever the order', () => {
    const a = pollReading(200, {
      seven_day: quotaWindow(10, 200),
      scoped: [pollScopedWindow('fable', 100, 200)],
    })
    const b = pollReading(200, { seven_day: quotaWindow(10, 200), scoped: [] })
    expect(join(a, b)).toEqual(join(b, a))
    expect(join(a, b).scoped).toEqual([pollScopedWindow('fable', 100, 200)])
    expect(passes(join(b, a), 'claude-fable-5')).toBe(false)
  })

  test('equal poll clocks keep the smaller remaining credit', () => {
    const a = pollReading(200, { extraUsage: credit(100) })
    const b = pollReading(200, { extraUsage: credit(900) })
    expect(join(a, b).extraUsage).toEqual(credit(900))
    expect(join(b, a).extraUsage).toEqual(credit(900))
  })

  test('equal poll clocks compare remaining credit at its decimal scale', () => {
    const cents = credit(900)
    const creditAtThreePlaces = credit(800)
    const mills = {
      ...creditAtThreePlaces,
      used: { ...creditAtThreePlaces.used, exponent: 3 },
      limit: { ...creditAtThreePlaces.limit, exponent: 3 },
    }
    const a = pollReading(200, { extraUsage: cents })
    const b = pollReading(200, { extraUsage: mills })

    expect(join(a, b).extraUsage).toEqual(mills)
    expect(join(b, a).extraUsage).toEqual(mills)
  })

  test('fallback advice follows the frame that carried it', () => {
    const available = headerReading(100, {
      seven_day: quotaWindow(10, 100),
      fallbackAdvised: true,
    })
    const unavailable = headerReading(200, {
      seven_day: quotaWindow(10, 200),
      fallbackAdvised: false,
    })
    expect(join(available, unavailable).fallbackAdvised).toBe(false)
    expect(join(unavailable, available).fallbackAdvised).toBe(false)
    // A frame without the fallback header is not a reading of it.
    expect(
      join(available, headerReading(300, { seven_day: quotaWindow(10, 300) }))
        .fallbackAdvised,
    ).toBe(true)
  })

  // Known gap: the stored format has no clock for fallbackAdvised, so a row
  // dates it by its newest header. Three frames can then depend on grouping.
  test('fallback advice across three frames depends on grouping', () => {
    const h100 = headerReading(100, {
      seven_day: quotaWindow(10, 100),
      fallbackAdvised: true,
    })
    const h300 = headerReading(300, { seven_day: quotaWindow(10, 300) })
    const h200 = headerReading(200, {
      seven_day: quotaWindow(10, 200),
      fallbackAdvised: false,
    })
    expect(join(join(h100, h300), h200).fallbackAdvised).toBe(true)
    expect(join(h100, join(h300, h200)).fallbackAdvised).toBe(false)
  })

  test('a header binding window follows the newer frame', () => {
    const h100 = headerReading(100, {
      seven_day: quotaWindow(10, 100),
      bindingWindow: 'five_hour',
    })
    const h200 = headerReading(200, {
      seven_day: quotaWindow(10, 200),
      bindingWindow: 'seven_day',
    })
    expect(join(h100, h200).bindingWindow).toBe('seven_day')
    expect(join(h200, h100).bindingWindow).toBe('seven_day')
    const poll = pollReading(300, { bindingWindow: 'five_hour' })
    expect(join(h200, poll)).toMatchObject({
      bindingWindow: 'five_hour',
      bindingWindowSource: 'poll',
    })
    const h400 = headerReading(400, {
      seven_day: quotaWindow(10, 400),
      bindingWindow: 'seven_day',
    })
    expect(join(join(h200, poll), h400)).toMatchObject({
      bindingWindow: 'seven_day',
      bindingWindowSource: 'headers',
    })
  })

  test('tied windows keep the later reset, whatever the order', () => {
    const early = headerReading(200, {
      seven_day: quotaWindow(40, 200, '2030-01-01T00:00:00.000Z'),
    })
    const late = headerReading(200, {
      seven_day: quotaWindow(40, 200, '2030-01-02T00:00:00.000Z'),
    })
    expect(join(early, late).seven_day?.resetsAt).toBe(
      '2030-01-02T00:00:00.000Z',
    )
    expect(join(late, early).seven_day?.resetsAt).toBe(
      '2030-01-02T00:00:00.000Z',
    )
  })

  // A poll that reads no standard window proves nothing about the five-hour
  // limit and keeps the older absence clock (the stored format has one clock
  // for both). The five-hour reading agrees in both groupings; only the poll
  // group's clock is dated by the older absence on one side.
  test('a windowless poll does not move a five-hour absence', () => {
    const a = join(
      pollReading(100, { seven_day: quotaWindow(10, 100) }),
      headerReading(400, { seven_day: quotaWindow(10, 400) }),
    )
    const b = pollReading(300, { scoped: [] })
    const c = headerReading(200, { five_hour: quotaWindow(100, 200) })
    const left = join(join(a, b), c)
    const right = join(a, join(b, c))
    expect(left.five_hour).toEqual(quotaWindow(100, 200))
    expect(right.five_hour).toEqual(quotaWindow(100, 200))
    expect(join(a, b).checkedAt).toBe(100)
    expect(quotaSnapshotOmitsFiveHour(join(a, b))).toBe(true)
    expect(left.checkedAt).toBe(100)
    expect(right.checkedAt).toBe(300)
  })

  test('a first poll keeps its model limits under an out-of-order header row', () => {
    const inherited = releasedFold([
      headerReading(300, { seven_day: quotaWindow(10, 300) }),
      headerReading(250, { five_hour: quotaWindow(10, 250) }),
    ])
    expect(inherited.checkedAt).toBe(250)
    const first = pollReading(200, {
      five_hour: quotaWindow(5, 200),
      seven_day: quotaWindow(5, 200),
      scoped: [pollScopedWindow('fable', 100, 200)],
      extraUsage: credit(400),
    })
    for (const joined of [join(inherited, first), join(first, inherited)]) {
      expect(joined.scoped).toEqual(first.scoped)
      expect(joined.extraUsage).toEqual(credit(400))
      expect(joined.five_hour?.checkedAt).toBe(250)
      expect(joined.seven_day?.checkedAt).toBe(300)
      expect(passes(joined, 'claude-fable-5')).toBe(false)
    }
  })

  // The row is byte-identical to a header-only history, so a delayed poll's
  // limits fill in, as for any first poll; 2.17.1 kept the row unchanged.
  test('a covered legacy poll reads as headers, so a delayed poll fills in', () => {
    const legacy: OAuthQuotaSnapshot = {
      accountIdentity: ACCOUNT,
      five_hour: quotaWindow(10, 200),
      seven_day: quotaWindow(10, 200),
      source: 'poll',
      checkedAt: 200,
    }
    const inherited = releasedFold([
      legacy,
      headerReading(300, {
        five_hour: quotaWindow(20, 300),
        seven_day: quotaWindow(20, 300),
      }),
      headerReading(400, {
        five_hour: quotaWindow(30, 400),
        seven_day: quotaWindow(30, 400),
      }),
    ])
    expect(inherited.checkedAt).toBe(400)
    const delayed = pollReading(100, {
      five_hour: quotaWindow(90, 100),
      seven_day: quotaWindow(90, 100),
      scoped: [pollScopedWindow('fable', 100, 100)],
    })
    const joined = join(inherited, delayed)
    expect(joined.five_hour).toEqual(quotaWindow(30, 400))
    expect(joined.seven_day).toEqual(quotaWindow(30, 400))
    expect(joined.scoped).toEqual(delayed.scoped)
    expect(joined.checkedAt).toBe(100)
  })

  test('a newer poll keeps its model limits on a header-stamped weekly row', () => {
    const inherited = releasedFold([
      pollReading(200, { seven_day: quotaWindow(10, 200), scoped: [] }),
      headerReading(200, { seven_day: quotaWindow(10, 200) }),
      headerReading(200, { seven_day: quotaWindow(10, 200) }),
      headerReading(300, { seven_day: quotaWindow(10, 300) }),
    ])
    expect(inherited.checkedAt).toBe(300)
    expect(inherited.seven_day?.checkedAt).toBe(300)
    const newer = pollReading(250, {
      seven_day: quotaWindow(10, 250),
      scoped: [pollScopedWindow('fable', 100, 250)],
    })
    expect(passes(join(inherited, newer), 'claude-fable-5')).toBe(false)
    expect(passes(join(newer, inherited), 'claude-fable-5')).toBe(false)
  })

  test('a header-confirmed limit and a polled one keep one window per model', () => {
    const poll = pollReading(200, {
      seven_day: quotaWindow(10, 200),
      scoped: [pollScopedWindow('fable', 40, 200)],
    })
    const confirmed = headerReading(300, {
      seven_day: quotaWindow(10, 300),
      scoped: [headerScopedWindow('fable', 300)],
    })
    for (const joined of [join(poll, confirmed), join(confirmed, poll)]) {
      expect(joined.scoped).toEqual([headerScopedWindow('fable', 300)])
      expect(passes(joined, 'claude-fable-5')).toBe(false)
    }
    // A newer poll shows which model limits exist and retires the header's.
    const newer = pollReading(400, { seven_day: quotaWindow(10, 400) })
    expect(join(join(poll, confirmed), newer).scoped).toEqual([])
  })

  test('a header-confirmed limit and a poll window at the same clock keep the more protective one', () => {
    const poll = pollReading(200, {
      seven_day: quotaWindow(10, 200),
      scoped: [pollScopedWindow('fable', 0, 200)],
    })
    const header = headerReading(200, {
      seven_day: quotaWindow(10, 200),
      scoped: [headerScopedWindow('fable', 200)],
    })
    for (const joined of [join(poll, header), join(header, poll)]) {
      expect(joined.scoped).toEqual([headerScopedWindow('fable', 200)])
      expect(passes(joined, 'claude-fable-5')).toBe(false)
    }
    // Through the store codec, in both arrival orders.
    for (const order of [
      [poll, header],
      [header, poll],
    ]) {
      let map: ReturnType<typeof toNativeQuotaMap> | undefined
      for (const reading of order)
        map = nativeQuotaCodec.merge(
          map,
          toNativeQuotaMap(reading),
        ) as ReturnType<typeof toNativeQuotaMap>
      expect(passes(fromNativeQuotaMap(map), 'claude-fable-5')).toBe(false)
    }
  })

  test('an absence at the same clock as a present five-hour header keeps the window', () => {
    const stored = join(
      headerReading(200, { five_hour: quotaWindow(100, 200) }),
      headerReading(300, { seven_day: quotaWindow(10, 300) }),
    )
    const weekly = pollReading(200, { seven_day: quotaWindow(10, 200) })
    for (const joined of [join(stored, weekly), join(weekly, stored)]) {
      expect(joined.five_hour).toEqual(quotaWindow(100, 200))
      expect(
        killswitchPassesPolicy(joined, killswitch(0, 5), undefined, 'x', NOW),
      ).toBe(false)
    }
    // A strictly newer proof of absence removes it.
    const newer = pollReading(250, { seven_day: quotaWindow(10, 250) })
    expect(join(stored, newer).five_hour).toBeUndefined()
  })

  // 2.17.1 can stamp a header clock over a row that still carries credits
  // from an older poll. A poll inside that unknown range is a tie: its model
  // limits are kept, and so is the older credit, as the protective reading.
  test('a mixed-writer row keeps a newer poll model limits', () => {
    const inherited = releasedFold([
      pollReading(100, {
        five_hour: quotaWindow(10, 100),
        seven_day: quotaWindow(10, 100),
        extraUsage: credit(900),
      }),
      headerReading(100, {
        five_hour: quotaWindow(10, 100),
        seven_day: quotaWindow(10, 100),
      }),
      headerReading(100, {
        five_hour: quotaWindow(10, 100),
        seven_day: quotaWindow(10, 100),
      }),
      headerReading(300, { seven_day: quotaWindow(10, 300) }),
    ])
    expect(inherited.checkedAt).toBe(300)
    const poll = pollReading(200, {
      seven_day: quotaWindow(10, 200),
      scoped: [pollScopedWindow('fable', 100, 200)],
    })
    const joined = join(inherited, poll)
    expect(passes(joined, 'claude-fable-5')).toBe(false)
    expect(joined.extraUsage).toEqual(credit(900))
    expect(stableJson(join(poll, inherited))).toBe(stableJson(joined))
  })

  test('a poll missing the weekly window keeps the older weekly reading', () => {
    const first = pollReading(100, {
      five_hour: quotaWindow(10, 100),
      seven_day: quotaWindow(10, 100),
    })
    const sessionOnly = pollReading(200, { five_hour: quotaWindow(20, 200) })
    const joined = join(first, sessionOnly)
    expect(joined.seven_day).toEqual(quotaWindow(10, 100))
    expect(joined.five_hour).toEqual(quotaWindow(20, 200))
    expect(joined.checkedAt).toBe(200)
  })

  test('a windowless header frame does not hide an older first poll', () => {
    const frame = headerReading(300, { fallbackAdvised: true })
    const first = pollReading(200, {
      five_hour: quotaWindow(10, 200),
      seven_day: quotaWindow(10, 200),
      scoped: [pollScopedWindow('fable', 100, 200)],
    })
    const joined = join(frame, first)
    expect(joined.scoped).toEqual(first.scoped)
    expect(joined.fallbackAdvised).toBe(true)
    expect(quotaDominates(joined, frame, NOW)).toBe(true)
    expect(quotaDominates(joined, first, NOW)).toBe(true)
  })

  test('an insula hybrid row is idempotent once written', () => {
    const insula = {
      ...pollReading(100, {
        five_hour: quotaWindow(10, 100),
        seven_day: quotaWindow(10, 100),
      }),
      checkedAt: 100,
    } as Parameters<typeof released.mergeInsulaQuota>[0]
    const hybrid = released.mergeInsulaQuota(
      insula,
      headerReading(300, { seven_day: quotaWindow(30, 300) }),
    )
    const written = join(hybrid, hybrid)
    expect(stableJson(join(written, written))).toBe(stableJson(written))
    expect(written.seven_day).toEqual(quotaWindow(30, 300))
    expect(written.checkedAt).toBe(100)
  })
})

describe('older rows without provenance', () => {
  test('a window without a field source gets none from the join', () => {
    const legacy: OAuthQuotaSnapshot = {
      accountIdentity: ACCOUNT,
      five_hour: quotaWindow(100, 200),
      seven_day: quotaWindow(100, 200),
      checkedAt: 200,
    }
    const written = canonicalQuota(legacy, NOW)
    expect(written.five_hour).toEqual(quotaWindow(100, 200))
    expect(written.fieldSources?.five_hour).toBeUndefined()
    expect(written.source).toBeUndefined()
    const joined = join(
      legacy,
      headerReading(300, { seven_day: quotaWindow(10, 300) }),
    )
    expect(joined.five_hour).toEqual(quotaWindow(100, 200))
    expect(joined.fieldSources?.five_hour).toBeUndefined()
    expect(joined.fieldSources?.seven_day).toBe('headers')
  })
})

describe('poll marker', () => {
  // A poll whose every window a newer header superseded, with no credits.
  const marked = () =>
    join(
      pollReading(300, {
        five_hour: quotaWindow(10, 300),
        seven_day: quotaWindow(10, 300),
        scoped: [pollScopedWindow('fable', 40, 300)],
      }),
      headerReading(350, {
        five_hour: quotaWindow(20, 350),
        seven_day: quotaWindow(20, 350),
        scoped: [headerScopedWindow('fable', 350)],
      }),
    )
  const delayed = pollReading(200, {
    five_hour: quotaWindow(90, 200),
    seven_day: quotaWindow(90, 200),
    scoped: [pollScopedWindow('mythos', 100, 200)],
    extraUsage: credit(900),
  })

  test('keeps a superseded poll visible to the next reader', () => {
    const row = marked()
    expect(row.extraUsage).toBeUndefined()
    expect(row.fieldSources?.extraUsage).toBe('poll')
    expect(row.checkedAt).toBe(300)
    const joined = join(row, delayed)
    expect(joined.extraUsage).toBeUndefined()
    expect(joined.scoped).toEqual([headerScopedWindow('fable', 350)])
    expect(joined.checkedAt).toBe(300)
  })

  test('2.17.1 decodes a marked row and reads it as it reads the unmarked one', () => {
    const row = marked()
    const { extraUsage: _marker, ...sources } = row.fieldSources ?? {}
    const unmarked = { ...row, fieldSources: sources }
    const decoded = released.fromNativeQuotaMap(
      JSON.parse(JSON.stringify(toNativeQuotaMap(row))),
    )
    expect(decoded).toEqual(row)
    expect(released.quotaFieldSource(decoded, 'extraUsage')).toBeUndefined()
    expect(released.quotaPollCheckedAt(decoded)).toBe(
      released.quotaPollCheckedAt(unmarked),
    )
    expect(released.quotaSnapshotOmitsFiveHour(decoded)).toBe(
      released.quotaSnapshotOmitsFiveHour(unmarked),
    )
    for (const model of ['claude-fable-5', 'claude-mythos-5'])
      for (const scoped of [0, 50])
        expect(passes(decoded, model, scoped)).toBe(
          passes(unmarked, model, scoped),
        )
  })

  test('a 2.17.1 rewrite drops the marker and the row reads as 2.17.1 reads it', () => {
    const rewritten = released.fromNativeQuotaMap(
      released.nativeQuotaCodec.merge(
        toNativeQuotaMap(marked()),
        released.toNativeQuotaMap(
          headerReading(400, { seven_day: quotaWindow(30, 400) }),
        ),
      ),
    )
    expect(rewritten.fieldSources?.extraUsage).toBeUndefined()
    const releasedResult = released.fromNativeQuotaMap(
      released.nativeQuotaCodec.merge(
        released.toNativeQuotaMap(rewritten),
        released.toNativeQuotaMap(delayed),
      ),
    )
    const joined = join(rewritten, delayed)
    // Neither brings back the delayed poll's credits or model limits.
    expect(releasedResult.extraUsage).toBeUndefined()
    expect(joined.extraUsage).toBeUndefined()
    expect(joined.scoped).toEqual(rewritten.scoped)
    expect(passes(joined, 'claude-mythos-5')).toBe(
      passes(releasedResult, 'claude-mythos-5'),
    )
  })
})

describe('evidence regression', () => {
  test('a stale row written over a newer one has lost evidence', () => {
    const stale = pollReading(100, {
      five_hour: quotaWindow(10, 100),
      seven_day: quotaWindow(10, 100),
    })
    const current = join(
      stale,
      headerReading(300, { five_hour: quotaWindow(100, 300) }),
    )
    expect(quotaEvidenceRegressed(current, stale, NOW)).toBe(true)
    expect(quotaEvidenceRegressed(stale, current, NOW)).toBe(false)
  })
})

describe('issue 910', () => {
  test('the first poll after newer headers keeps model limits and credits', () => {
    const headers = headerReading(300, {
      five_hour: quotaWindow(10, 300),
      seven_day: quotaWindow(10, 300),
    })
    const first = pollReading(200, {
      five_hour: quotaWindow(5, 200),
      seven_day: quotaWindow(5, 200),
      scoped: [pollScopedWindow('fable', 100, 200)],
      extraUsage: credit(400),
    })
    const joined = join(headers, first)
    expect(joined.five_hour).toEqual(quotaWindow(10, 300))
    expect(joined.seven_day).toEqual(quotaWindow(10, 300))
    expect(joined.scoped).toEqual(first.scoped)
    expect(joined.extraUsage).toEqual(credit(400))
    expect(joined.checkedAt).toBe(200)
  })
})

describe('future clocks', () => {
  test('a clock far ahead is bounded, so a later honest reading wins', () => {
    const future = headerReading(NOW + 600_000, {
      seven_day: quotaWindow(100, NOW + 600_000),
    })
    const stored = joinQuota(undefined, future, NOW)
    expect(stored.seven_day?.checkedAt).toBe(NOW + 60_000)
    const later = NOW + 120_000
    const honest = headerReading(later, { seven_day: quotaWindow(10, later) })
    expect(joinQuota(stored, honest, later).seven_day).toEqual(
      quotaWindow(10, later),
    )
  })
})
