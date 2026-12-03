import { expect, spyOn, test } from 'bun:test'
import { isQuotaMap } from '@cortexkit/common-auth/quota'

import {
  fetchOAuthQuotaSnapshot,
  getScopedQuotaWindowForModel,
  type OAuthQuotaSnapshot,
  quotaPollCheckedAt,
  quotaSnapshotCheckedAt,
} from '../accounts.ts'
import {
  fromNativeQuotaMap,
  type NativeQuotaMap,
  nativeQuotaCodec,
  nativeQuotaModelScope,
  toNativeQuotaMap,
} from '../native-quota-codec.ts'
import { NativeQuotaObservations } from '../native-quota-observations.ts'
import {
  normalizeQuotaHeaders,
  quotaExhaustionFromHeaders,
} from '../quota-headers.ts'
import { canonicalQuota, joinQuota } from '../quota-join.ts'

// Different timestamps expose accidental timestamp reuse between quota windows.
const full: OAuthQuotaSnapshot = {
  accountIdentity: 'synthetic-account-A',
  checkedAt: 1234,
  five_hour: {
    usedPercent: 99.96,
    remainingPercent: 0.04,
    checkedAt: 1100,
    resetsAt: '2030-01-01T05:00:00.000Z',
  },
  seven_day: {
    usedPercent: 43.125,
    remainingPercent: 56.875,
    checkedAt: 900,
    resetsAt: '2030-01-07T00:00:00.000Z',
  },
  scoped: [
    {
      id: 'claude-weekly-scoped-fable',
      title: 'Fable only',
      modelId: 'claude-fable-5',
      modelName: 'Claude Fable 5',
      usedPercent: 100,
      remainingPercent: 0,
      checkedAt: 1000,
      resetsAt: '2030-01-06T00:00:00.000Z',
    },
    {
      id: 'claude-weekly-scoped-mythos',
      title: 'Mythos only',
      modelName: 'Mythos',
      usedPercent: 0.125,
      remainingPercent: 99.875,
      checkedAt: 800,
    },
  ],
  extraUsage: {
    used: { amountMinor: 192.25, currency: 'USD', exponent: 2 },
    limit: { amountMinor: 1000, currency: 'USD', exponent: 2 },
    utilizationPercent: 19.225,
    severity: 'normal',
    exhausted: false,
  },
  bindingWindow: 'seven_day',
  bindingWindowSource: 'poll',
  fallbackAdvised: false,
  source: 'headers',
  fieldSources: {
    five_hour: 'headers',
    seven_day: 'poll',
    scoped: 'poll',
    extraUsage: 'poll',
    bindingWindow: 'poll',
    fallbackAdvised: 'headers',
  },
}

test('quota full fixture preserves independent timestamps, scope, provenance and extra usage', () => {
  const map = toNativeQuotaMap(full)
  expect(isQuotaMap(map)).toBe(true)
  expect(map.limits).toEqual([
    {
      scope: 'all',
      label: 'five_hour',
      kind: 'reading',
      usedPercent: 99.96,
      checkedAt: 1100,
      resetsAt: '2030-01-01T05:00:00.000Z',
    },
    {
      scope: 'all',
      label: 'seven_day',
      kind: 'reading',
      usedPercent: 43.125,
      checkedAt: 900,
      resetsAt: '2030-01-07T00:00:00.000Z',
    },
    {
      scope: 'fable',
      label: 'seven_day:claude-weekly-scoped-fable',
      kind: 'reading',
      usedPercent: 100,
      checkedAt: 1000,
      resetsAt: '2030-01-06T00:00:00.000Z',
    },
    {
      scope: 'mythos',
      label: 'seven_day:claude-weekly-scoped-mythos',
      kind: 'reading',
      usedPercent: 0.125,
      checkedAt: 800,
    },
  ])
  expect(map.budget).toEqual({
    kind: 'reading',
    checkedAt: 1234,
    reached: false,
    usedPercent: 19.225,
  })
  expect(fromNativeQuotaMap(map)).toEqual(full)
  expect(fromNativeQuotaMap(JSON.parse(JSON.stringify(map)))).toEqual(full)
  expect(quotaSnapshotCheckedAt(fromNativeQuotaMap(map))).toBe(1234)
  expect(
    getScopedQuotaWindowForModel(
      fromNativeQuotaMap(map),
      'anthropic/claude-fable-5@fast',
    )?.remainingPercent,
  ).toBe(0)
})

test('quota decoding detaches nested metadata without another JSON round-trip clone', () => {
  const map = toNativeQuotaMap(full)
  const before = structuredClone(map)
  const parses = spyOn(JSON, 'parse')
  const serializes = spyOn(JSON, 'stringify')
  let decoded: OAuthQuotaSnapshot
  try {
    decoded = fromNativeQuotaMap(map)
    expect(parses).not.toHaveBeenCalled()
    // Shared quota validation serializes limit-key pairs, not whole snapshots.
    expect(serializes.mock.calls.every(([value]) => Array.isArray(value))).toBe(
      true,
    )
  } finally {
    parses.mockRestore()
    serializes.mockRestore()
  }
  expect(decoded).toEqual(full)
  decoded.extraUsage!.used.amountMinor = 999
  decoded.scoped![0]!.title = 'Changed'
  decoded.fieldSources!.five_hour = 'poll'
  expect(map).toEqual(before)
})

test('quota canonical validation still rejects explicit undefineds, holes and duplicate scoped ids', () => {
  const map = toNativeQuotaMap(full)
  const malformed: unknown[] = [
    { ...map, anthropic: { ...map.anthropic, source: undefined } },
    {
      ...map,
      anthropic: {
        ...map.anthropic,
        extraUsage: { ...map.anthropic.extraUsage, severity: undefined },
      },
    },
    {
      ...map,
      limits: map.limits.map((limit) => ({ ...limit, resetsAt: undefined })),
    },
    {
      limits: [],
      anthropic: { version: 1, remainingPercent: {}, scoped: Array(1) },
    },
    {
      ...map,
      anthropic: {
        ...map.anthropic,
        scoped: [map.anthropic.scoped![0], map.anthropic.scoped![0]],
      },
    },
  ]
  for (const value of malformed) {
    expect(() => fromNativeQuotaMap(value)).toThrow()
    expect(nativeQuotaCodec.validate(value)).toBe(false)
  }
  const negativeZero = toNativeQuotaMap({ checkedAt: 0 })
  negativeZero.anthropic.checkedAt = -0
  expect(Object.is(fromNativeQuotaMap(negativeZero).checkedAt, -0)).toBe(true)
})

test('quota encoding retains the existing serialized field order and undefined normalization', () => {
  const snapshot: OAuthQuotaSnapshot = {
    checkedAt: 10,
    source: 'poll',
    five_hour: {
      usedPercent: 12.5,
      remainingPercent: 87.5,
      checkedAt: 9,
      resetsAt: undefined,
    },
  }
  const bytes =
    '{"limits":[{"scope":"all","label":"five_hour","kind":"reading","usedPercent":12.5,"checkedAt":9}],"anthropic":{"version":1,"remainingPercent":{"five_hour":87.5},"checkedAt":10,"source":"poll"}}'
  expect(JSON.stringify(toNativeQuotaMap(snapshot))).toBe(bytes)
  expect(
    JSON.stringify(toNativeQuotaMap(fromNativeQuotaMap(JSON.parse(bytes)))),
  ).toBe(bytes)
})

test('quota timestamp metadata control preserves a windowless empty scoped observation', () => {
  const empty: OAuthQuotaSnapshot = {
    accountIdentity: 'synthetic-account-A',
    checkedAt: 2000,
    scoped: [],
    source: 'poll',
    fieldSources: { scoped: 'poll' },
  }
  const map = toNativeQuotaMap(empty)
  expect(map.limits).toEqual([])
  expect(map.anthropic.checkedAt).toBe(2000)
  expect(map.anthropic.scoped).toEqual([])
  expect(fromNativeQuotaMap(map)).toEqual(empty)
  expect(quotaSnapshotCheckedAt(fromNativeQuotaMap(map))).toBe(2000)
})

test('quota scoped metadata control preserves scoped-only ownership versus missing', () => {
  const scoped: OAuthQuotaSnapshot = {
    scoped: [
      {
        id: 'weekly-custom',
        title: 'Custom only',
        modelId: 'claude-custom-1',
        modelName: 'Custom',
        usedPercent: 22.125,
        remainingPercent: 77.875,
        checkedAt: 456,
        resetsAt: '2030-02-01T00:00:00Z',
      },
    ],
  }
  const map = toNativeQuotaMap(scoped)
  expect(map.limits).toEqual([
    {
      scope: 'model:claudecustom1',
      label: 'seven_day:weekly-custom',
      kind: 'reading',
      usedPercent: 22.125,
      checkedAt: 456,
      resetsAt: '2030-02-01T00:00:00Z',
    },
  ])
  expect(fromNativeQuotaMap(map)).toEqual(scoped)
  expect(fromNativeQuotaMap(toNativeQuotaMap({}))).toEqual({})
  expect(
    Object.hasOwn(fromNativeQuotaMap(toNativeQuotaMap({})), 'scoped'),
  ).toBe(false)
  expect(fromNativeQuotaMap(toNativeQuotaMap({ scoped: [] }))).toEqual({
    scoped: [],
  })
})

test('extra usage without a clock stays lossless without fabricated budget freshness', () => {
  const quota: OAuthQuotaSnapshot = {
    extraUsage: {
      used: { amountMinor: 11, currency: 'EUR', exponent: 3 },
      limit: { amountMinor: 10, currency: 'EUR', exponent: 3 },
      exhausted: true,
    },
  }
  const map = toNativeQuotaMap(quota)
  expect(Object.hasOwn(map, 'budget')).toBe(false)
  expect(fromNativeQuotaMap(map)).toEqual(quota)
  expect(
    toNativeQuotaMap({
      five_hour: {
        usedPercent: 3.14,
        remainingPercent: 96.86,
        checkedAt: 0,
        resetsAt: undefined,
      },
    }).limits,
  ).toEqual([
    {
      scope: 'all',
      label: 'five_hour',
      kind: 'reading',
      usedPercent: 3.14,
      checkedAt: 0,
    },
  ])
  expect(nativeQuotaModelScope('ALL')).toBe('model:all')
})

test('scoped family attribution matches native model names even with an opaque provider model id', () => {
  const quota: OAuthQuotaSnapshot = {
    scoped: [
      {
        id: 'weekly-opaque',
        title: 'Fable only',
        modelId: 'provider-model-123',
        modelName: 'Fable 5',
        usedPercent: 100,
        remainingPercent: 0,
        checkedAt: 1,
      },
    ],
  }
  expect(getScopedQuotaWindowForModel(quota, 'claude-fable-5@fast')?.id).toBe(
    'weekly-opaque',
  )
  expect(toNativeQuotaMap(quota).limits).toEqual([
    {
      scope: 'fable',
      label: 'seven_day:weekly-opaque',
      kind: 'reading',
      usedPercent: 100,
      checkedAt: 1,
    },
  ])
})

test('quota extension is closed and cannot hide foreign or contradictory shared data', () => {
  const map = toNativeQuotaMap(full)
  const malformed: unknown[] = [
    { ...map, secret: 'synthetic-secret' },
    { ...map, anthropic: { ...map.anthropic, version: 2 } },
    { ...map, anthropic: { ...map.anthropic, secret: 'synthetic-secret' } },
    {
      ...map,
      limits: [
        ...map.limits,
        {
          scope: 'all',
          label: 'unowned',
          kind: 'reading',
          usedPercent: 7,
          checkedAt: 8,
        },
      ],
    },
    {
      ...map,
      limits: map.limits.map((entry) => ({ ...entry, windowMinutes: 300 })),
    },
    {
      ...map,
      budget: {
        kind: 'reading',
        checkedAt: 1234,
        reached: true,
        usedPercent: 19.225,
      },
    },
    {
      ...map,
      anthropic: { ...map.anthropic, remainingPercent: { five_hour: 0.04 } },
    },
    {
      ...map,
      limits: map.limits.map((entry) => ({
        ...entry,
        kind: 'retired',
        retiredAt: 333,
      })),
    },
    { limits: [] },
  ]
  for (const input of malformed) {
    expect(nativeQuotaCodec.validate(input)).toBe(false)
    expect(() => fromNativeQuotaMap(input)).toThrow(
      'Anthropic quota observation is invalid',
    )
  }
  expect(() =>
    toNativeQuotaMap({
      scoped: [
        {
          id: 'same',
          title: 'A',
          modelName: 'A',
          checkedAt: 1,
          usedPercent: 1,
          remainingPercent: 99,
        },
        {
          id: 'same',
          title: 'B',
          modelName: 'B',
          checkedAt: 1,
          usedPercent: 2,
          remainingPercent: 98,
        },
      ],
    }),
  ).toThrow()
})

test('store codec follows native header/poll merge and refuses cross-account provenance', () => {
  const poll: OAuthQuotaSnapshot = { ...full, source: 'poll' }
  const headers: OAuthQuotaSnapshot = {
    accountIdentity: 'synthetic-account-A',
    source: 'headers',
    checkedAt: 1400,
    five_hour: { usedPercent: 12.5, remainingPercent: 87.5, checkedAt: 1400 },
    fieldSources: { five_hour: 'headers' },
  }
  const merged = fromNativeQuotaMap(
    nativeQuotaCodec.merge(toNativeQuotaMap(poll), toNativeQuotaMap(headers)),
  )
  expect(merged).toEqual(
    JSON.parse(JSON.stringify(joinQuota(poll, headers, Date.now()))),
  )
  expect(merged.scoped).toEqual(full.scoped)
  expect(merged.seven_day?.checkedAt).toBe(900)
  expect(merged.five_hour?.checkedAt).toBe(1400)
  const afterStalePoll = fromNativeQuotaMap(
    nativeQuotaCodec.merge(
      toNativeQuotaMap(poll),
      toNativeQuotaMap({
        accountIdentity: 'synthetic-account-A',
        checkedAt: 1,
        source: 'poll',
      }),
    ),
  )
  // An older poll that read nothing changes no reading; the row is only
  // written in its canonical form.
  expect(afterStalePoll).toEqual(canonicalQuota(poll, Date.now()))
  expect(afterStalePoll.extraUsage).toEqual(full.extraUsage)
  expect(afterStalePoll.scoped).toEqual(full.scoped)
  expect(afterStalePoll.checkedAt).toBe(full.checkedAt)
  expect(
    fromNativeQuotaMap(
      nativeQuotaCodec.merge(undefined, toNativeQuotaMap(headers)),
    ),
  ).toEqual(headers)
  expect(() =>
    nativeQuotaCodec.merge(
      toNativeQuotaMap(poll),
      toNativeQuotaMap({ ...headers, accountIdentity: 'synthetic-account-B' }),
    ),
  ).toThrow()
})

test('captured Team poll and response headers survive the production provider parsers and codec', async () => {
  const capture = {
    five_hour: { utilization: 77 },
    seven_day: { utilization: 40 },
    limits: [
      { kind: 'session', group: 'session', percent: 77, is_active: true },
      { kind: 'weekly_all', group: 'weekly', percent: 40, is_active: false },
      {
        kind: 'weekly_scoped',
        group: 'weekly',
        percent: 51,
        is_active: false,
        scope: { model: { id: null, display_name: 'Fable' } },
      },
    ],
    extra_usage: {
      is_enabled: true,
      monthly_limit: 10000,
      used_credits: 10035,
      utilization: 100,
    },
    spend: {
      severity: 'critical',
      limit: { amount_minor: 10000, currency: 'USD', exponent: 2 },
      can_purchase_credits: false,
    },
  }
  const fetchImpl: typeof fetch = Object.assign(
    async () => Response.json(capture),
    { preconnect: fetch.preconnect },
  )
  const snapshot = await fetchOAuthQuotaSnapshot({
    accessToken: 'synthetic-fixture-token',
    now: () => 1700000000000,
    fetchImpl,
  })
  const map = toNativeQuotaMap(snapshot)
  expect(map.limits).toEqual([
    {
      scope: 'all',
      label: 'five_hour',
      kind: 'reading',
      usedPercent: 77,
      checkedAt: 1700000000000,
    },
    {
      scope: 'all',
      label: 'seven_day',
      kind: 'reading',
      usedPercent: 40,
      checkedAt: 1700000000000,
    },
    {
      scope: 'fable',
      label: 'seven_day:claude-weekly-scoped-fable',
      kind: 'reading',
      usedPercent: 51,
      checkedAt: 1700000000000,
    },
  ])
  expect(map.budget).toEqual({
    kind: 'reading',
    checkedAt: 1700000000000,
    reached: true,
    usedPercent: 100,
  })
  expect(fromNativeQuotaMap(map)).toEqual(JSON.parse(JSON.stringify(snapshot)))
  const headers = normalizeQuotaHeaders(
    new Headers({
      'anthropic-ratelimit-unified-5h-utilization': '0.78',
      'anthropic-ratelimit-unified-5h-reset': '1784246400',
      'anthropic-ratelimit-unified-7d-utilization': '0.4',
      'anthropic-ratelimit-unified-7d-reset': '1784628000',
      'anthropic-ratelimit-unified-representative-claim': 'five_hour',
      'anthropic-ratelimit-unified-fallback': 'available',
    }),
    1700000000001,
  )
  expect(toNativeQuotaMap(headers).limits).toEqual([
    {
      scope: 'all',
      label: 'five_hour',
      kind: 'reading',
      usedPercent: 78,
      checkedAt: 1700000000001,
      resetsAt: '2026-07-17T00:00:00.000Z',
    },
    {
      scope: 'all',
      label: 'seven_day',
      kind: 'reading',
      usedPercent: 40,
      checkedAt: 1700000000001,
      resetsAt: '2026-07-21T10:00:00.000Z',
    },
  ])
  expect(fromNativeQuotaMap(toNativeQuotaMap(headers))).toEqual(headers)
})

test('new native header merges retain the poll clock even though legacy data could lose it', () => {
  const emptyPoll = (checkedAt: number) =>
    toNativeQuotaMap({
      accountIdentity: 'synthetic-account-A',
      source: 'poll',
      checkedAt,
      five_hour: { usedPercent: 10, remainingPercent: 90, checkedAt },
      seven_day: { usedPercent: 20, remainingPercent: 80, checkedAt },
      scoped: [],
    })
  const headers = toNativeQuotaMap({
    accountIdentity: 'synthetic-account-A',
    source: 'headers',
    checkedAt: 2000,
    five_hour: { usedPercent: 12, remainingPercent: 88, checkedAt: 2000 },
    seven_day: { usedPercent: 21, remainingPercent: 79, checkedAt: 2000 },
  })
  const history = (pollAt: number) =>
    nativeQuotaCodec.merge(
      nativeQuotaCodec.merge(undefined, emptyPoll(pollAt)),
      headers,
    ) as NativeQuotaMap
  const earlierPollAt = 1000
  const laterPollAt = 1500
  const latePollAt = 1200
  const first = history(earlierPollAt)
  const second = history(laterPollAt)
  expect(first.anthropic.source).toBe('headers')
  expect(first.anthropic.checkedAt).toBe(earlierPollAt)
  expect(second.anthropic.checkedAt).toBe(laterPollAt)
  // Before the poll clock was retained, both histories produced the same map.
  // Neither the two header windows nor the empty scoped list can recover it.
  const legacy = (map: NativeQuotaMap): NativeQuotaMap => ({
    ...map,
    anthropic: { ...map.anthropic, checkedAt: 2000 },
  })
  expect(legacy(first)).toEqual(legacy(second))
  expect(quotaPollCheckedAt(fromNativeQuotaMap(legacy(first)))).toBe(0)
  const latePoll = toNativeQuotaMap({
    accountIdentity: 'synthetic-account-A',
    source: 'poll',
    checkedAt: latePollAt,
    five_hour: { usedPercent: 30, remainingPercent: 70, checkedAt: latePollAt },
    seven_day: { usedPercent: 40, remainingPercent: 60, checkedAt: latePollAt },
    scoped: [
      {
        id: 'fable',
        title: 'Fable',
        modelName: 'Fable',
        checkedAt: latePollAt,
        usedPercent: 50,
        remainingPercent: 50,
      },
    ],
    extraUsage: full.extraUsage,
  })
  const afterFirst = fromNativeQuotaMap(nativeQuotaCodec.merge(first, latePoll))
  const afterSecond = fromNativeQuotaMap(
    nativeQuotaCodec.merge(second, latePoll),
  )
  expect(afterFirst.checkedAt).toBe(latePollAt)
  expect(afterFirst.scoped?.[0]?.id).toBe('fable')
  expect(afterFirst.extraUsage).toEqual(full.extraUsage)
  expect(afterFirst.five_hour?.checkedAt).toBe(2000)
  expect(afterSecond.checkedAt).toBe(laterPollAt)
  expect(afterSecond.scoped).toEqual([])
  expect(afterSecond.extraUsage).toBeUndefined()
  // A legacy snapshot without a recoverable poll clock may already have seen
  // a later poll. A poll inside that unknown range is a tie, so its model
  // limits join the empty list and the newer header windows stay.
  const afterLegacy = fromNativeQuotaMap(
    nativeQuotaCodec.merge(legacy(first), latePoll),
  )
  expect(afterLegacy.scoped?.map((window) => window.id)).toEqual(['fable'])
  expect(afterLegacy.five_hour?.checkedAt).toBe(2000)
  expect(afterLegacy.seven_day?.checkedAt).toBe(2000)
})

test('an older poll cannot replace a poll already covered by newer headers', () => {
  const poll = (checkedAt: number, withDetails: boolean) =>
    toNativeQuotaMap({
      accountIdentity: full.accountIdentity,
      source: 'poll',
      checkedAt,
      five_hour: { usedPercent: 10, remainingPercent: 90, checkedAt },
      seven_day: { usedPercent: 20, remainingPercent: 80, checkedAt },
      ...(withDetails && {
        scoped: full.scoped?.map((window) => ({ ...window, checkedAt })),
        extraUsage: full.extraUsage,
      }),
    })
  const headers = toNativeQuotaMap({
    ...normalizeQuotaHeaders(
      new Headers({
        'anthropic-ratelimit-unified-5h-utilization': '0.12',
        'anthropic-ratelimit-unified-7d-utilization': '0.21',
      }),
      300,
    ),
    accountIdentity: full.accountIdentity,
  })
  const stored = nativeQuotaCodec.merge(poll(200, false), headers)
  expect(fromNativeQuotaMap(stored)).toMatchObject({
    source: 'headers',
    checkedAt: 200,
    five_hour: { checkedAt: 300 },
    seven_day: { checkedAt: 300 },
  })
  expect(nativeQuotaCodec.merge(stored, poll(100, true))).toEqual(stored)

  const newer = poll(400, true)
  expect(fromNativeQuotaMap(nativeQuotaCodec.merge(stored, newer))).toEqual(
    canonicalQuota(fromNativeQuotaMap(newer), Date.now()),
  )
})

test('a header-only snapshot keeps the first poll even when its headers are newer (#910)', () => {
  const headers: OAuthQuotaSnapshot = {
    accountIdentity: full.accountIdentity,
    source: 'headers',
    checkedAt: 2000,
    five_hour: { usedPercent: 12, remainingPercent: 88, checkedAt: 2000 },
    seven_day: { usedPercent: 21, remainingPercent: 79, checkedAt: 2000 },
  }
  const poll: OAuthQuotaSnapshot = {
    accountIdentity: full.accountIdentity,
    source: 'poll',
    checkedAt: full.checkedAt,
    five_hour: full.five_hour,
    seven_day: full.seven_day,
    scoped: full.scoped,
    extraUsage: full.extraUsage,
  }
  expect(quotaPollCheckedAt(headers)).toBe(0)
  const merged = fromNativeQuotaMap(
    nativeQuotaCodec.merge(toNativeQuotaMap(headers), toNativeQuotaMap(poll)),
  )
  expect(merged.five_hour).toEqual(headers.five_hour)
  expect(merged.seven_day).toEqual(headers.seven_day)
  expect(merged.scoped).toEqual(full.scoped)
  expect(merged.extraUsage).toEqual(full.extraUsage)
  expect(merged.checkedAt).toBe(full.checkedAt)
})

test('a newer held header does not cancel a pending poll write (#910)', async () => {
  const observations = new NativeQuotaObservations()
  const reading = (source: 'headers' | 'poll', checkedAt: number) => ({
    lineage: 'same-credential',
    accountUuid: 'same-account',
    generalExhausted: false,
    entry: {
      quota: {
        source,
        checkedAt,
        five_hour: { usedPercent: 10, remainingPercent: 90, checkedAt },
        ...(source === 'poll' && { scoped: [] }),
      },
      checkedAt,
      refreshAfter: checkedAt,
    },
  })
  let writes = 0
  try {
    const published = observations.publish(
      'main',
      reading('poll', 1000),
      async () => {
        writes++
        return true
      },
    )
    const latest = reading('headers', 2000)
    expect(observations.hold('main', latest)).toBe(true)
    await published
    expect(writes).toBe(1)
    expect(observations.get('main')).toBe(latest)
  } finally {
    await observations.close()
  }
})

const sameLoginReading = (utilization: string, at: number) => {
  const headers = new Headers({
    'anthropic-ratelimit-unified-5h-utilization': utilization,
  })
  return {
    lineage: 'same-login',
    accountUuid: 'same-account',
    generalExhausted: Boolean(
      quotaExhaustionFromHeaders(headers, undefined, at).five_hour,
    ),
    entry: {
      quota: normalizeQuotaHeaders(headers, at),
      checkedAt: at,
      refreshAfter: at,
    },
  }
}

test('a same-millisecond header confirms exhaustion without replacing held quota', () => {
  const checkedAt = 2000
  const observations = new NativeQuotaObservations(() => checkedAt)
  const reading = (utilization: string, at = checkedAt) =>
    sameLoginReading(utilization, at)
  const rounded = reading('0.996')
  const confirmed = reading('1.0')
  const heldQuota = rounded.entry.quota
  expect(heldQuota.five_hour?.remainingPercent).toBe(0)
  expect(confirmed.entry.quota).toEqual(heldQuota)
  expect(rounded.generalExhausted).toBe(false)
  expect(confirmed.generalExhausted).toBe(true)
  expect(observations.hold('main', rounded)).toBe(true)

  expect(observations.hold('main', reading('1.0', checkedAt - 1))).toBe(false)
  expect(
    observations.hold('main', { ...confirmed, accountUuid: 'other-account' }),
  ).toBe(false)
  expect(observations.get('main')?.generalExhausted).toBe(false)

  expect(observations.hold('main', confirmed)).toBe(false)
  expect(observations.get('main')?.generalExhausted).toBe(true)
  expect(observations.get('main')).toBe(rounded)
  expect(observations.get('main')?.entry.quota).toBe(heldQuota)
  expect(observations.hold('main', reading('0.996'))).toBe(false)
  expect(observations.get('main')?.generalExhausted).toBe(true)
})

test('a newer reading and then a different-lineage reading replace the held reading', () => {
  const checkedAt = 2000
  const observations = new NativeQuotaObservations(() => checkedAt)
  expect(observations.hold('main', sameLoginReading('0.996', checkedAt))).toBe(
    true,
  )
  expect(observations.hold('main', sameLoginReading('1.0', checkedAt))).toBe(
    false,
  )
  expect(observations.get('main')?.generalExhausted).toBe(true)

  const next = sameLoginReading('0.996', checkedAt + 1)
  const replacement = {
    ...sameLoginReading('1.0', checkedAt + 1),
    lineage: 'replacement-login',
  }
  expect(observations.hold('main', next)).toBe(true)
  expect(observations.hold('main', replacement)).toBe(true)
  expect(observations.get('main')).toBe(replacement)
  expect(next.generalExhausted).toBe(false)
})

test.each([
  ['an identical re-publication', 1000, 1000, ['A', 'B']],
  ['a newer second poll', 1000, 2000, ['B']],
] as const)(
  '%s is written when the first write fails',
  async (_name, firstAt, secondAt, attempts) => {
    const observations = new NativeQuotaObservations()
    const poll = (checkedAt: number) => ({
      lineage: 'same-credential',
      accountUuid: 'same-account',
      generalExhausted: false,
      entry: {
        quota: {
          source: 'poll' as const,
          checkedAt,
          five_hour: { usedPercent: 90, remainingPercent: 10, checkedAt },
          seven_day: { usedPercent: 10, remainingPercent: 90, checkedAt },
          scoped: [],
        },
        checkedAt,
        refreshAfter: checkedAt,
      },
    })
    const written: string[] = []
    try {
      // A's write fails, for example on a lock timeout; B's succeeds.
      const first = observations.publish('acct', poll(firstAt), async () => {
        written.push('A')
        return false
      })
      const second = observations.publish('acct', poll(secondAt), async () => {
        written.push('B')
        return true
      })
      await Promise.all([first, second])
      expect(written).toEqual([...attempts])
    } finally {
      await observations.close()
    }
  },
)

test('a newer poll that covers a pending poll write cancels it', async () => {
  const observations = new NativeQuotaObservations()
  const poll = (checkedAt: number) => ({
    lineage: 'same-credential',
    accountUuid: 'same-account',
    generalExhausted: false,
    entry: {
      quota: {
        source: 'poll' as const,
        checkedAt,
        five_hour: { usedPercent: 10, remainingPercent: 90, checkedAt },
        scoped: [],
      },
      checkedAt,
      refreshAfter: checkedAt,
    },
  })
  const written: number[] = []
  try {
    const first = observations.publish('main', poll(1000), async () => {
      written.push(1000)
      return true
    })
    const second = observations.publish('main', poll(2000), async () => {
      written.push(2000)
      return true
    })
    await Promise.all([first, second])
    expect(written).toEqual([2000])
  } finally {
    await observations.close()
  }
})

test('a newer poll replaces the poll-owned fields and clears older scoped limits and extra usage', () => {
  const stored = toNativeQuotaMap({ ...full, source: 'poll' })
  for (const scoped of [undefined, []] as const) {
    const incoming: OAuthQuotaSnapshot = {
      accountIdentity: full.accountIdentity,
      source: 'poll',
      checkedAt: 2000,
      five_hour: { usedPercent: 12, remainingPercent: 88, checkedAt: 2000 },
      ...(scoped !== undefined ? { scoped: [...scoped] } : {}),
    }
    const merged = fromNativeQuotaMap(
      nativeQuotaCodec.merge(stored, toNativeQuotaMap(incoming)),
    )
    expect(merged.five_hour).toEqual(incoming.five_hour)
    expect(merged.checkedAt).toBe(2000)
    expect(merged.scoped ?? []).toEqual([])
    expect(merged.extraUsage).toBeUndefined()
    // The poll read no weekly window, so the older weekly reading stays.
    expect(merged.seven_day).toEqual(full.seven_day)
  }
})

test('a late header carrying a prior poll cannot restore removed credits or scoped limits', () => {
  const old: OAuthQuotaSnapshot = { ...full, source: 'poll' }
  const latest: OAuthQuotaSnapshot = {
    accountIdentity: full.accountIdentity,
    checkedAt: 2000,
    source: 'poll',
    scoped: [{ ...full.scoped![1]!, checkedAt: 2000 }],
  }
  const lateHeaders = joinQuota(
    old,
    {
      accountIdentity: full.accountIdentity,
      source: 'headers',
      checkedAt: 3000,
      seven_day: { usedPercent: 30, remainingPercent: 70, checkedAt: 3000 },
    },
    Date.now(),
  )
  const merged = fromNativeQuotaMap(
    nativeQuotaCodec.merge(
      toNativeQuotaMap(latest),
      toNativeQuotaMap(lateHeaders),
    ),
  )
  expect(merged.seven_day).toEqual(lateHeaders.seven_day)
  expect(merged.scoped).toEqual(latest.scoped)
  expect(merged.extraUsage).toBeUndefined()
  expect(merged.checkedAt).toBe(2000)
})
