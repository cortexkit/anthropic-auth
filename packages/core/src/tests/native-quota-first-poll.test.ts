import { expect, mock, test } from 'bun:test'
import {
  type OAuthQuotaSnapshot,
  quotaPollCheckedAt,
  quotaSnapshotCheckedAt,
} from '../accounts.ts'
import { mergeInsulaQuota } from '../insula-quota.ts'
import {
  fromNativeQuotaMap,
  nativeQuotaCodec,
  toNativeQuotaMap,
} from '../native-quota-codec.ts'
import {
  type NativeQuotaObservation,
  NativeQuotaObservations,
} from '../native-quota-observations.ts'
import { normalizeQuotaHeaders } from '../quota-headers.ts'
import { fromNativeQuotaMap as fromPublishedQuotaMap } from './native-quota-codec-v2.17.1.ts'

const pollAt = 1_700_000_000_000
const headerAt = pollAt + 1
const accountId = 'main'
const accountUuid = crypto.randomUUID()
const lineage = 'synthetic-lineage'
const storage = { version: 1 as const, accounts: [] }
const poll: OAuthQuotaSnapshot = {
  accountIdentity: accountUuid,
  checkedAt: pollAt,
  source: 'poll',
  five_hour: { usedPercent: 10, remainingPercent: 90, checkedAt: pollAt },
  seven_day: { usedPercent: 20, remainingPercent: 80, checkedAt: pollAt },
  scoped: [
    {
      id: 'fable',
      title: 'Fable',
      modelName: 'Fable',
      usedPercent: 70,
      remainingPercent: 30,
      checkedAt: pollAt,
    },
  ],
  extraUsage: {
    used: { amountMinor: 40, currency: 'USD', exponent: 2 },
    limit: { amountMinor: 100, currency: 'USD', exponent: 2 },
    utilizationPercent: 40,
    severity: 'normal',
    exhausted: false,
  },
}
const headers: OAuthQuotaSnapshot = {
  ...normalizeQuotaHeaders(
    new Headers({
      'anthropic-ratelimit-unified-5h-utilization': '0.3',
      'anthropic-ratelimit-unified-5h-reset': '1700003600',
      'anthropic-ratelimit-unified-7d-utilization': '0.4',
      'anthropic-ratelimit-unified-7d-reset': '1700604800',
    }),
    headerAt,
  ),
  accountIdentity: accountUuid,
}

function observation(
  quota: OAuthQuotaSnapshot,
  checkedAt: number,
): NativeQuotaObservation {
  return {
    lineage,
    accountUuid,
    generalExhausted: false,
    entry: { quota, checkedAt, refreshAfter: checkedAt },
    ...(quota.source === 'headers' ? { routeBeforeSave: true } : {}),
  }
}

function merge(
  stored: OAuthQuotaSnapshot | undefined,
  incoming: OAuthQuotaSnapshot,
) {
  const map = nativeQuotaCodec.merge(
    stored ? toNativeQuotaMap(stored) : undefined,
    toNativeQuotaMap(incoming),
  )
  const snapshot = fromNativeQuotaMap(map)
  // Check rollback on every stored map, including intermediate merges.
  expect(fromPublishedQuotaMap(map)).toEqual(snapshot)
  return snapshot
}

function pollFields(quota: OAuthQuotaSnapshot | undefined) {
  return { scoped: quota?.scoped, extraUsage: quota?.extraUsage }
}

test('control: newer headers retain poll-owned fields once the first poll is committed', () => {
  const merged = merge(merge(undefined, poll), headers)
  expect(merged.five_hour?.checkedAt).toBe(headerAt)
  expect(merged.seven_day?.checkedAt).toBe(headerAt)
  expect(pollFields(merged)).toEqual(pollFields(poll))
})

test('newer header-only quota cannot erase the first full poll before its detached write', async () => {
  const observations = new NativeQuotaObservations()
  let committed: OAuthQuotaSnapshot | undefined
  const overlay = () =>
    observations.quota(lineage, accountUuid, committed, storage, headerAt)
      ?.quota
  try {
    const firstPublication = observations.publish(
      accountId,
      observation(poll, pollAt),
      async () => {
        committed = merge(committed, poll)
        return true
      },
    )
    expect(pollFields(overlay())).toEqual(pollFields(poll))
    expect(observations.hold(accountId, observation(headers, headerAt))).toBe(
      true,
    )
    const beforeSave = overlay()
    expect(beforeSave?.five_hour?.checkedAt).toBe(headerAt)
    expect(beforeSave?.seven_day?.checkedAt).toBe(headerAt)
    committed = merge(committed, headers)
    await firstPublication
    expect({
      beforeSave: pollFields(beforeSave),
      afterSave: pollFields(committed),
    }).toEqual({
      beforeSave: pollFields(poll),
      afterSave: pollFields(poll),
    })
  } finally {
    await observations.close()
  }
})

function timedHeaders(fiveHourAt?: number, sevenDayAt?: number) {
  return {
    ...headers,
    checkedAt: Math.max(fiveHourAt ?? 0, sevenDayAt ?? 0),
    five_hour:
      fiveHourAt === undefined
        ? undefined
        : { ...headers.five_hour!, checkedAt: fiveHourAt },
    seven_day:
      sevenDayAt === undefined
        ? undefined
        : { ...headers.seven_day!, checkedAt: sevenDayAt },
  }
}

test('an Insula write keeps a five-hour header that committed after premerge at the same maximum clock', () => {
  const weekly = merge(undefined, timedHeaders(undefined, pollAt + 200))
  const hybrid = mergeInsulaQuota(pollReading(pollAt), weekly)
  const fiveHour = timedHeaders(pollAt + 150)
  const stored = merge(weekly, fiveHour)
  expect(quotaSnapshotCheckedAt(hybrid)).toBe(quotaSnapshotCheckedAt(stored))
  expect(hybrid.five_hour?.checkedAt).toBe(pollAt)
  const result = merge(stored, hybrid)
  expect(result.five_hour).toEqual(fiveHour.five_hour)
  expect(result.seven_day).toEqual(weekly.seven_day)
  expect(pollFields(result)).toEqual(pollFields(hybrid))
  expect(stored.checkedAt).toBe(pollAt + 200)
})

test('a kept Insula poll overlays an unflushed poll without regressing headers and is idempotent after commit', async () => {
  const observations = new NativeQuotaObservations()
  const first = merge(undefined, timedHeaders(undefined, pollAt + 200))
  const hybrid = mergeInsulaQuota(pollReading(pollAt), first)
  const secondHeader = timedHeaders(pollAt + 150)
  const beforeFlush = merge(first, secondHeader)
  const overlay = (snapshot: OAuthQuotaSnapshot) =>
    observations.quota(lineage, accountUuid, snapshot, storage, pollAt + 200)
      ?.quota
  try {
    // The store can accept a poll into its queue without committing it yet.
    await observations.publish(
      accountId,
      observation(hybrid, pollAt),
      async () => true,
    )
    expect(quotaPollCheckedAt(beforeFlush)).toBe(0)
    expect(quotaSnapshotCheckedAt(beforeFlush)).toBe(
      quotaSnapshotCheckedAt(hybrid),
    )
    const pending = overlay(beforeFlush)
    expect(pending?.five_hour).toEqual(secondHeader.five_hour)
    expect(pending?.seven_day).toEqual(first.seven_day)
    expect(pollFields(pending)).toEqual(pollFields(hybrid))

    const sameMaximum = merge(merge(first, hybrid), secondHeader)
    const higherMaximum = merge(
      sameMaximum,
      timedHeaders(undefined, pollAt + 250),
    )
    expect(quotaPollCheckedAt(sameMaximum)).toBe(pollAt)
    expect(quotaPollCheckedAt(higherMaximum)).toBe(pollAt)
    expect(overlay(sameMaximum)).toEqual(sameMaximum)
    expect(overlay(higherMaximum)).toEqual(higherMaximum)
    expect(overlay(beforeFlush)).toEqual(pending)
  } finally {
    await observations.close()
  }
})

test('a refused poll no longer overlays the header held during its write', async () => {
  const observations = new NativeQuotaObservations()
  const held = observation(headers, headerAt)
  const overlay = () =>
    observations.quota(lineage, accountUuid, undefined, storage, headerAt)
      ?.quota
  try {
    const publication = observations.publish(
      accountId,
      observation(poll, pollAt),
      async () => false,
    )
    observations.hold(accountId, held)
    expect(pollFields(overlay())).toEqual(pollFields(poll))
    await publication
    expect(observations.get(accountId)).toBe(held)
    expect(overlay()).toEqual(merge(undefined, headers))
  } finally {
    await observations.close()
  }
})

function pollReading(checkedAt: number) {
  return {
    ...poll,
    checkedAt,
    five_hour: { ...poll.five_hour!, checkedAt },
    seven_day: { ...poll.seven_day!, checkedAt },
    scoped: poll.scoped!.map((window) => ({ ...window, checkedAt })),
  }
}

test('the newest poll keeps its fields when two polls arrive out of order beneath stored headers', () => {
  const newer = pollReading(pollAt)
  const older = {
    ...pollReading(pollAt - 1),
    extraUsage: undefined,
    scoped: [],
  }
  const afterNewer = merge(merge(undefined, headers), newer)
  expect(quotaPollCheckedAt(afterNewer)).toBe(pollAt)
  const afterOlder = merge(afterNewer, older)
  expect(afterOlder.five_hour).toEqual(headers.five_hour)
  expect(afterOlder.seven_day).toEqual(headers.seven_day)
  expect(pollFields(afterOlder)).toEqual(pollFields(newer))
  expect(afterOlder).toEqual(afterNewer)
})

test('control: the newer of two polls sharing a header maximum still owns scoped limits and credits', () => {
  const stored = merge(
    merge(undefined, poll),
    timedHeaders(undefined, pollAt + 200),
  )
  const newer = mergeInsulaQuota(
    { ...pollReading(pollAt + 100), scoped: [], extraUsage: undefined },
    stored,
  )
  expect(quotaSnapshotCheckedAt(stored)).toBe(quotaSnapshotCheckedAt(newer))
  const result = merge(stored, newer)
  expect(result.checkedAt).toBe(pollAt + 100)
  expect(result.five_hour).toEqual(newer.five_hour)
  expect(result.seven_day).toEqual(stored.seven_day)
  expect(pollFields(result)).toEqual({ scoped: [], extraUsage: undefined })
})

test('a delayed weekly-only poll cannot restore fields retired by a full poll before newer headers', () => {
  const retired = { ...pollReading(pollAt), scoped: [], extraUsage: undefined }
  const stored = merge(merge(undefined, retired), headers)
  const delayed = { ...pollReading(pollAt - 1), five_hour: undefined }
  expect(quotaPollCheckedAt(stored)).toBe(pollAt)
  expect(merge(stored, delayed)).toEqual(stored)
  expect(stored.scoped).toEqual([])
  expect(stored.extraUsage).toBeUndefined()
})

test.each([false, true])(
  'a delayed poll cannot refill a covered legacy poll (poll-owned binding: %s)',
  (hasBinding) => {
    const legacy = {
      ...pollReading(pollAt),
      scoped: undefined,
      extraUsage: undefined,
      ...(hasBinding && {
        bindingWindow: 'seven_day',
        bindingWindowSource: 'poll' as const,
      }),
    }
    const stored = merge(merge(undefined, legacy), headers)
    expect(quotaPollCheckedAt(stored)).toBe(0)
    expect(stored.checkedAt).toBe(pollAt)
    expect(stored.bindingWindow).toBe(legacy.bindingWindow)
    const delayed = {
      ...pollReading(pollAt - 100),
      bindingWindow: 'five_hour',
      bindingWindowSource: 'poll' as const,
    }
    expect(merge(stored, delayed)).toEqual(stored)
  },
)

test('a poll-owned binding alone prevents an older full poll from filling a legacy snapshot', () => {
  const stored = merge(undefined, {
    ...headers,
    bindingWindow: 'seven_day',
    bindingWindowSource: 'poll',
  })
  expect(quotaPollCheckedAt(stored)).toBe(0)
  expect(merge(stored, poll)).toEqual(stored)
})

function secondTiedHeader(): OAuthQuotaSnapshot {
  return {
    ...headers,
    seven_day: { ...headers.seven_day!, usedPercent: 60, remainingPercent: 40 },
  }
}

test('a same-millisecond header tie retains the marked full poll clock', () => {
  const retired = {
    ...pollReading(headerAt),
    scoped: [],
    extraUsage: undefined,
  }
  // A header tied with the poll first keeps the poll windows. A second
  // header at the same time replaces them, leaving only the empty array.
  const laterHeader = secondTiedHeader()
  const stored = merge(merge(merge(undefined, retired), headers), laterHeader)
  expect(quotaPollCheckedAt(stored)).toBe(headerAt)
  expect(stored.five_hour).toEqual(headers.five_hour)
  expect(stored.seven_day).toEqual(laterHeader.seven_day)
  expect(stored.scoped).toEqual([])
  expect(stored.extraUsage).toBeUndefined()
  expect(merge(stored, poll)).toEqual(stored)
})

test('a kept poll preserves committed header windows and still reaches a reader without the poll', async () => {
  const observations = new NativeQuotaObservations()
  const tiedPoll = pollReading(headerAt)
  let committed: OAuthQuotaSnapshot | undefined
  try {
    await observations.publish(
      accountId,
      observation(tiedPoll, headerAt),
      async () => {
        committed = merge(committed, tiedPoll)
        return true
      },
    )
    const laterHeader = secondTiedHeader()
    const held = observation(laterHeader, headerAt)
    expect(observations.hold(accountId, held)).toBe(true)
    committed = merge(merge(committed, headers), laterHeader)
    expect(committed.seven_day).toEqual(laterHeader.seven_day)
    observations.forget(accountId, held)
    const overlay = (snapshot: OAuthQuotaSnapshot | undefined) =>
      observations.quota(lineage, accountUuid, snapshot, storage, headerAt + 50)
        ?.quota
    expect(overlay(committed)).toEqual(committed)
    const newerHeaders = merge(committed, timedHeaders(headerAt + 50))
    expect(overlay(newerHeaders)).toEqual(newerHeaders)
    // A reader using another store handle still needs the poll before flush.
    expect(overlay(undefined)).toEqual(tiedPoll)
  } finally {
    await observations.close()
  }
})

function coverWeeklyPoll(weeklyPoll: OAuthQuotaSnapshot) {
  const first = { ...headers, five_hour: undefined }
  const second = { ...secondTiedHeader(), five_hour: undefined }
  return merge(merge(merge(undefined, weeklyPoll), first), second)
}

test('an older full poll cannot restore a legacy poll-proven five-hour absence', () => {
  // No binding provenance: the omitted five-hour window is the only evidence.
  const legacy = {
    ...pollReading(headerAt),
    five_hour: undefined,
    scoped: undefined,
    extraUsage: undefined,
  }
  const stored = coverWeeklyPoll(legacy)
  expect(quotaPollCheckedAt(stored)).toBe(0)
  expect(stored.five_hour).toBeUndefined()
  expect(stored.fieldSources?.five_hour).toBe('poll')
  expect(merge(stored, poll)).toEqual(stored)
})

test('an older weekly-only poll cannot restore retired limits and credits after a header tie', () => {
  const stored = coverWeeklyPoll({
    ...pollReading(headerAt),
    five_hour: undefined,
    scoped: [],
    extraUsage: undefined,
    bindingWindow: 'seven_day',
    bindingWindowSource: 'poll',
  })
  const delayed = {
    ...pollReading(pollAt),
    five_hour: undefined,
    bindingWindow: 'five_hour',
    bindingWindowSource: 'poll' as const,
  }
  expect(stored.scoped).toEqual([])
  expect(stored.extraUsage).toBeUndefined()
  expect(stored.fieldSources?.seven_day).toBe('headers')
  expect(merge(stored, delayed)).toEqual(stored)
  expect(quotaPollCheckedAt(stored)).toBe(headerAt)
})

test('a refused newer poll does not erase or advance the last kept poll clock', async () => {
  const observations = new NativeQuotaObservations()
  try {
    const publish = (time: number, write: () => Promise<boolean>) =>
      observations.publish(
        accountId,
        observation(pollReading(time), time),
        write,
      )
    await publish(pollAt, async () => true)
    await publish(pollAt + 100, async () => false)

    const older = mock(async () => true)
    const intermediate = mock(async () => true)
    await publish(pollAt - 100, older)
    await publish(pollAt + 50, intermediate)
    expect(older).not.toHaveBeenCalled()
    expect(intermediate).toHaveBeenCalledTimes(1)

    const differentLineage = mock(async () => true)
    await observations.publish(
      accountId,
      { ...observation(pollReading(pollAt), pollAt), lineage: 'replacement' },
      differentLineage,
    )
    expect(differentLineage).toHaveBeenCalledTimes(1)
  } finally {
    await observations.close()
  }
})
