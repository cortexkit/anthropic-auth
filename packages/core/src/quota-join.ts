/**
 * One merge for every quota reading of one Claude login.
 *
 * Every place that combines two quota snapshots (a stored row and a new
 * reading, a held reading and a committed one, two readings in memory) calls
 * joinQuota. It compares the snapshots field by field, each field by its own
 * clock, so a newer reading of one field never hides a newer reading of
 * another. The stored format is unchanged: the result is an ordinary
 * OAuthQuotaSnapshot that released 2.17.1 can still read.
 *
 * What a stored row can say, and how it is read:
 * - five_hour and seven_day carry their own clock and field source.
 * - The poll-owned group (model-scoped limits from a poll, credits and the
 *   poll's binding window) is dated by the poll clock. Rows written by this
 *   code keep the poll clock in the top-level checkedAt. A row with no poll
 *   evidence keeps its newest header clock there instead.
 * - A poll that reports a weekly window and no five-hour window proves the
 *   five-hour limit is absent, as of the poll clock.
 * - Header-confirmed model limits (ids `7d_<scope>`) carry their own clock.
 * - fallbackAdvised and a header binding window have no clock of their own.
 *   They are dated by the row's newest header evidence.
 *
 * Rows written by older releases can put a header clock in checkedAt. Those
 * rows are read with 2.17.1's rule: when a header window shares the top-level
 * clock, that clock is not trusted as the poll clock. The poll clock is then
 * only known to lie between the surviving poll evidence and checkedAt. A
 * reading whose clock falls in that range is compared as a tie, and a tie
 * keeps the more protective reading.
 */
import { sameAccount } from './account-identity.ts'
import type {
  AccountQuotaWindow,
  AccountScopedQuotaWindow,
  OAuthExtraUsageSnapshot,
  OAuthQuotaSnapshot,
  QuotaFieldSources,
} from './accounts.ts'
import { quotaFieldSource, quotaSnapshotOmitsFiveHour } from './accounts.ts'
import { parseQuotaResetTime } from './reset-time.ts'

/** A clock further ahead of the local clock than this is read as now plus this margin. */
export const QUOTA_FUTURE_CLOCK_MARGIN_MS = 60_000

/** Thrown when two snapshots for different Claude accounts are joined. */
export class QuotaJoinIdentityError extends Error {
  constructor() {
    super('Quota snapshots belong to different accounts')
    this.name = 'QuotaJoinIdentityError'
  }
}

/** Whether both readings name an account and the two are not the same one. */
export function quotaAccountsConflict(
  a: Pick<OAuthQuotaSnapshot, 'accountIdentity'>,
  b: Pick<OAuthQuotaSnapshot, 'accountIdentity'>,
): boolean {
  return (
    a.accountIdentity !== undefined &&
    b.accountIdentity !== undefined &&
    !sameAccount(a.accountIdentity, b.accountIdentity)
  )
}

type FieldSource = 'poll' | 'headers'

/** When a fact was read. lo equals hi unless an older row hides the exact time. */
type Span = { lo: number; hi: number }

/** A window from an older row may carry no provenance at all. */
type StandardReading = {
  window: AccountQuotaWindow
  source: FieldSource | undefined
}

type FiveHourReading = StandardReading | { absentSince: Span }

type PollGroup = {
  span: Span
  /** Undefined only for rows from releases whose polls had no model limits. */
  scoped?: AccountScopedQuotaWindow[]
  extraUsage?: OAuthExtraUsageSnapshot
  binding?: string
  /**
   * Set for an older row read as polled only because of its scoped list.
   * 2.17.1 dates that poll by the newest scoped window, so this does too.
   */
  datedByScoped?: true
}

type Evidence = {
  accountIdentity?: string
  fiveHour?: FiveHourReading
  sevenDay?: StandardReading
  poll?: PollGroup
  /** Header-confirmed model limits, at most one per model family. */
  headerScoped: AccountScopedQuotaWindow[]
  fallback?: { value: boolean; clock: number; source: FieldSource }
  headerBinding?: { value: string; clock: number }
  /** Newest clock of any header evidence in the row. */
  headerClock: number
}

/** Model family of a scoped window name; matches the native quota map's scope. */
export function nativeQuotaModelScope(model: string): string {
  const normalized = model.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (normalized.includes('fable')) return 'fable'
  if (normalized.includes('mythos')) return 'mythos'
  return `model:${normalized}`
}

/** The model family a scoped window limits, whichever id scheme it uses. */
export function scopedQuotaFamily(window: {
  modelId?: string
  modelName: string
  title: string
}): string {
  const family = nativeQuotaModelScope(
    [window.modelId, window.modelName, window.title].join(' '),
  )
  return family === 'fable' || family === 'mythos'
    ? family
    : nativeQuotaModelScope(window.modelId ?? window.modelName)
}

/** Response headers name model limits `7d_<scope>`; polls use other ids. */
function isHeaderScopedWindow(window: AccountScopedQuotaWindow) {
  return /^7d[_-][a-z0-9]+$/.test(window.id)
}

// Stable text of a value with sorted keys, used as the last tie-break so that
// every comparison below is a total order.
function stableText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableText).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableText((value as Record<string, unknown>)[key])}`,
      )
      .join(',')}}`
  return JSON.stringify(value) ?? 'undefined'
}

function compareNumbers(a: number, b: number) {
  return a > b ? 1 : a < b ? -1 : 0
}

function resetTime(window: AccountQuotaWindow) {
  const parsed = parseQuotaResetTime(window.resetsAt ?? '')
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY
}

function remaining(window: AccountQuotaWindow) {
  return Number.isFinite(window.remainingPercent)
    ? window.remainingPercent
    : Number.NEGATIVE_INFINITY
}

/**
 * The more protective of two readings ranks higher: less remaining quota
 * (what quota floors and the killswitch read), then more used, then the
 * later reset.
 */
function compareRestrictive(a: AccountQuotaWindow, b: AccountQuotaWindow) {
  return (
    compareNumbers(remaining(b), remaining(a)) ||
    compareNumbers(a.usedPercent, b.usedPercent) ||
    compareNumbers(resetTime(a), resetTime(b)) ||
    compareNumbers(a.checkedAt, b.checkedAt) ||
    stableText(a).localeCompare(stableText(b))
  )
}

/** Newer clock, then poll over header, then more used, then the later reset. */
function compareReadings(
  a: AccountQuotaWindow,
  aSource: FieldSource | undefined,
  b: AccountQuotaWindow,
  bSource: FieldSource | undefined,
) {
  // A window of unknown provenance ranks between a poll's and a header's.
  const rank = (source: FieldSource | undefined) =>
    source === 'poll' ? 2 : source === undefined ? 1 : 0
  return (
    compareNumbers(a.checkedAt, b.checkedAt) ||
    compareNumbers(rank(aSource), rank(bSource)) ||
    compareNumbers(a.usedPercent, b.usedPercent) ||
    compareNumbers(resetTime(a), resetTime(b)) ||
    compareRestrictive(a, b)
  )
}

function newerReading(
  a: StandardReading | undefined,
  b: StandardReading | undefined,
) {
  if (!a) return b
  if (!b) return a
  return compareReadings(a.window, a.source, b.window, b.source) >= 0 ? a : b
}

/** Orders two spans; 'tie' when they are equal or the order is unknown. */
function compareSpans(a: Span, b: Span): 'newer' | 'older' | 'tie' {
  if (a.lo > b.hi) return 'newer'
  if (a.hi < b.lo) return 'older'
  return 'tie'
}

function exact(span: Span) {
  return span.lo === span.hi
}

function spanUnion(a: Span, b: Span): Span {
  return { lo: Math.max(a.lo, b.lo), hi: Math.max(a.hi, b.hi) }
}

/** Per model family, keep one window chosen by the given order. */
function byFamily(
  windows: readonly AccountScopedQuotaWindow[],
  prefer: (a: AccountScopedQuotaWindow, b: AccountScopedQuotaWindow) => number,
) {
  const kept = new Map<string, AccountScopedQuotaWindow>()
  for (const window of windows) {
    const family = scopedQuotaFamily(window)
    const current = kept.get(family)
    if (!current || prefer(window, current) > 0) kept.set(family, window)
  }
  return kept
}

function sortScoped(windows: AccountScopedQuotaWindow[]) {
  return windows
    .map((window) => ({ window, family: scopedQuotaFamily(window) }))
    .sort(
      (a, b) =>
        a.family.localeCompare(b.family) ||
        a.window.id.localeCompare(b.window.id),
    )
    .map(({ window }) => window)
}

function creditLeft(credit: OAuthExtraUsageSnapshot) {
  return (
    (credit.limit.amountMinor - credit.used.amountMinor) /
    10 ** credit.limit.exponent
  )
}

/** The smaller remaining credit ranks higher; exhausted credit ranks highest. */
function compareCredit(a: OAuthExtraUsageSnapshot, b: OAuthExtraUsageSnapshot) {
  return (
    compareNumbers(Number(a.exhausted), Number(b.exhausted)) ||
    compareNumbers(creditLeft(b), creditLeft(a)) ||
    stableText(a).localeCompare(stableText(b))
  )
}

function decode(row: OAuthQuotaSnapshot, now: number): Evidence {
  const limit = now + QUOTA_FUTURE_CLOCK_MARGIN_MS
  const clamp = (clock: number) => Math.min(clock, limit)
  const clampWindow = <T extends AccountQuotaWindow>(window: T): T =>
    window.checkedAt > limit ? { ...window, checkedAt: limit } : window
  const standard = (key: 'five_hour' | 'seven_day') => {
    const window = row[key]
    if (!window) return undefined
    return {
      window: clampWindow(window),
      source: quotaFieldSource(row, key),
    }
  }
  const fiveHour = standard('five_hour')
  const sevenDay = standard('seven_day')
  const scoped = Array.isArray(row.scoped)
    ? row.scoped.map(clampWindow)
    : undefined
  const headerScoped = (scoped ?? []).filter(isHeaderScopedWindow)
  const pollScoped = scoped?.filter((window) => !isHeaderScopedWindow(window))
  const omitsFiveHour = quotaSnapshotOmitsFiveHour(row)
  const pollMarker =
    row.extraUsage === undefined && row.fieldSources?.extraUsage === 'poll'
  // Facts only a poll writes, apart from poll-read standard windows.
  const pollOwnedEvidence =
    row.source === 'poll' ||
    omitsFiveHour ||
    pollMarker ||
    row.extraUsage !== undefined ||
    row.bindingWindowSource === 'poll' ||
    (scoped !== undefined &&
      (scoped.length === 0 || (pollScoped?.length ?? 0) > 0))
  // Older releases tagged every scoped list 'poll', including one that held
  // only header-confirmed limits. Without a poll-owned fact, such a row may be
  // a poll whose windows were all superseded, so it is read as 2.17.1 reads
  // it: polled, at the clock of its newest scoped window.
  const inheritedScopedPoll =
    !pollOwnedEvidence &&
    row.source !== undefined &&
    row.fieldSources?.scoped !== 'headers' &&
    headerScoped.length > 0
  const hasPoll =
    pollOwnedEvidence ||
    inheritedScopedPoll ||
    fiveHour?.source === 'poll' ||
    sevenDay?.source === 'poll'
  const top =
    typeof row.checkedAt === 'number' && Number.isFinite(row.checkedAt)
      ? clamp(row.checkedAt)
      : 0
  const headerWindowClocks = [
    ...[fiveHour, sevenDay]
      .filter((reading) => reading?.source === 'headers')
      .map((reading) => reading?.window.checkedAt ?? 0),
    ...headerScoped.map((window) => window.checkedAt),
  ]
  let poll: PollGroup | undefined
  let absentSince: Span | undefined
  if (hasPoll) {
    // 2.17.1's rule: a header window that shares the top-level clock means
    // an older release may have stamped that header's clock there.
    const topIsHeader = (['five_hour', 'seven_day'] as const).some(
      (key) =>
        quotaFieldSource(row, key) === 'headers' &&
        row[key] !== undefined &&
        clamp(row[key].checkedAt) === top,
    )
    const lo = Math.max(
      topIsHeader ? 0 : top,
      ...(inheritedScopedPoll ? headerScoped : (pollScoped ?? [])).map(
        (window) => window.checkedAt,
      ),
      ...[fiveHour, sevenDay]
        .filter((reading) => reading?.source === 'poll')
        .map((reading) => reading?.window.checkedAt ?? 0),
    )
    // The top-level clock dates a five-hour absence, even when a newer poll
    // that read no standard window dates the rest of the poll group.
    if (omitsFiveHour && !fiveHour)
      absentSince = topIsHeader
        ? { lo: Math.min(lo, top), hi: top }
        : { lo: top, hi: top }
    // A scoped list with only header-confirmed limits says nothing about the
    // poll's own list when it comes from an older release, so that list is
    // unknown and cannot retire them. Otherwise the poll reported none.
    const groupScoped =
      scoped === undefined
        ? undefined
        : inheritedScopedPoll
          ? undefined
          : [
              ...byFamily(pollScoped ?? [], (a, b) =>
                compareReadings(a, 'poll', b, 'poll'),
              ).values(),
            ]
    poll = {
      span: { lo, hi: topIsHeader ? Math.max(lo, top) : lo },
      ...(groupScoped && { scoped: groupScoped }),
      ...(row.extraUsage !== undefined && { extraUsage: row.extraUsage }),
      ...(row.bindingWindowSource === 'poll' &&
        row.bindingWindow !== undefined && { binding: row.bindingWindow }),
      ...(inheritedScopedPoll && { datedByScoped: true as const }),
    }
  }
  const headerClock = Math.max(0, ...headerWindowClocks, hasPoll ? 0 : top)
  // Header-only fields in a polled row with no header windows can only be
  // dated by the row's own clock.
  const fieldClock = headerClock > 0 ? headerClock : top
  return {
    ...(row.accountIdentity !== undefined && {
      accountIdentity: row.accountIdentity,
    }),
    ...(fiveHour
      ? { fiveHour }
      : absentSince
        ? { fiveHour: { absentSince } }
        : {}),
    ...(sevenDay && { sevenDay }),
    ...(poll && { poll }),
    headerScoped: [
      ...byFamily(headerScoped, (a, b) =>
        compareReadings(a, 'headers', b, 'headers'),
      ).values(),
    ],
    // A value without its own provenance is the parser's default, not a reading.
    ...(row.fallbackAdvised !== undefined &&
      row.fieldSources?.fallbackAdvised !== undefined && {
        fallback: {
          value: row.fallbackAdvised,
          clock: fieldClock,
          source: row.fieldSources.fallbackAdvised,
        },
      }),
    ...(row.bindingWindow !== undefined &&
      row.bindingWindowSource !== 'poll' && {
        headerBinding: { value: row.bindingWindow, clock: fieldClock },
      }),
    headerClock,
  }
}

/** Use the poll's earliest supported clock, not a header's ambiguous clock. */
export function extraUsagePollCheckedAt(
  quota: OAuthQuotaSnapshot | undefined,
  now: number,
) {
  if (!quota?.extraUsage || quotaFieldSource(quota, 'extraUsage') !== 'poll')
    return 0
  return decode(quota, now).poll?.span.lo ?? 0
}

function joinFiveHour(
  a: FiveHourReading | undefined,
  b: FiveHourReading | undefined,
): FiveHourReading | undefined {
  if (!a) return b
  if (!b) return a
  if ('absentSince' in a && 'absentSince' in b)
    return { absentSince: spanUnion(a.absentSince, b.absentSince) }
  if ('window' in a && 'window' in b) return newerReading(a, b)
  const [absent, present] = 'absentSince' in a ? [a, b] : [b, a]
  if (!('absentSince' in absent) || !('window' in present)) return a
  // A header saying the window exists, read at the same moment as a poll
  // that doesn't list it, is ambiguous, so the window stays. Only a
  // strictly newer proof of absence removes it.
  return present.window.checkedAt < absent.absentSince.lo ? absent : present
}

function joinPollGroups(
  a: PollGroup | undefined,
  b: PollGroup | undefined,
): PollGroup | undefined {
  if (!a) return b
  if (!b) return a
  const order = compareSpans(a.span, b.span)
  if (order === 'newer') return a
  if (order === 'older') return b
  // Two polls at the same clock, or an old row whose poll clock is not known
  // exactly: keep the more protective value of every field. The order is
  // total, so the result does not depend on which side arrived first.
  const scoped =
    a.scoped && b.scoped
      ? [...byFamily([...a.scoped, ...b.scoped], compareRestrictive).values()]
      : (a.scoped ?? b.scoped)
  const extraUsage =
    a.extraUsage && b.extraUsage
      ? compareCredit(a.extraUsage, b.extraUsage) >= 0
        ? a.extraUsage
        : b.extraUsage
      : (a.extraUsage ?? b.extraUsage)
  const binding =
    a.binding !== undefined && b.binding !== undefined
      ? a.binding.localeCompare(b.binding) >= 0
        ? a.binding
        : b.binding
      : (a.binding ?? b.binding)
  return {
    span: spanUnion(a.span, b.span),
    ...(scoped && { scoped }),
    ...(extraUsage && { extraUsage }),
    ...(binding !== undefined && { binding }),
    ...(a.datedByScoped && b.datedByScoped && { datedByScoped: true as const }),
  }
}

function newerClocked<T extends { clock: number }>(
  a: T | undefined,
  b: T | undefined,
  value: (entry: T) => string,
) {
  if (!a) return b
  if (!b) return a
  return (compareNumbers(a.clock, b.clock) ||
    value(a).localeCompare(value(b))) >= 0
    ? a
    : b
}

function joinEvidence(a: Evidence, b: Evidence): Evidence {
  if (quotaAccountsConflict(a, b)) throw new QuotaJoinIdentityError()
  // A reading that names the organization keeps it. A person id alone would let
  // a third reading, from another organization, join the result.
  const accountIdentity =
    a.accountIdentity !== undefined &&
    b.accountIdentity !== undefined &&
    b.accountIdentity.length > a.accountIdentity.length
      ? b.accountIdentity
      : (a.accountIdentity ?? b.accountIdentity)
  const fiveHour = joinFiveHour(a.fiveHour, b.fiveHour)
  const sevenDay = newerReading(a.sevenDay, b.sevenDay)
  const poll = joinPollGroups(a.poll, b.poll)
  return {
    ...(accountIdentity !== undefined && { accountIdentity }),
    ...(fiveHour && { fiveHour }),
    ...(sevenDay && { sevenDay }),
    ...(poll && { poll }),
    headerScoped: [
      ...byFamily([...a.headerScoped, ...b.headerScoped], (x, y) =>
        compareReadings(x, 'headers', y, 'headers'),
      ).values(),
    ],
    // fallbackAdvised and a header binding window are dated by the newest
    // header evidence of the row that carried them, because the stored
    // format has no clock of their own. A later frame that omits them keeps
    // them, so these two display-only fields can depend on the order in
    // which three or more readings are joined.
    ...(() => {
      const fallback = newerClocked(
        a.fallback,
        b.fallback,
        (entry) => `${entry.value} ${entry.source}`,
      )
      return fallback ? { fallback } : {}
    })(),
    ...(() => {
      const headerBinding = newerClocked(
        a.headerBinding,
        b.headerBinding,
        (entry) => entry.value,
      )
      return headerBinding ? { headerBinding } : {}
    })(),
    headerClock: Math.max(a.headerClock, b.headerClock),
  }
}

/** The clock written for a span, so that reading the row back gives the same span. */
function encodeSpan(span: Span, headerWindowClocks: readonly number[]) {
  if (exact(span)) return span.hi
  // The header window that hid the poll clock is still there: writing the
  // same clock keeps the row's ambiguity for the next reader.
  if (headerWindowClocks.includes(span.hi)) return span.hi
  // As 2.17.1 does, fall back to the surviving poll evidence.
  return span.lo > 0 ? span.lo : span.hi
}

function encode(evidence: Evidence): OAuthQuotaSnapshot {
  const { poll } = evidence
  const fieldSources: QuotaFieldSources = {}
  let headerEvidence = false
  const fiveHour =
    evidence.fiveHour && 'window' in evidence.fiveHour
      ? evidence.fiveHour
      : undefined
  const absence =
    evidence.fiveHour && 'absentSince' in evidence.fiveHour
      ? evidence.fiveHour.absentSince
      : undefined
  if (fiveHour?.source) fieldSources.five_hour = fiveHour.source
  else if (absence) fieldSources.five_hour = 'poll'
  if (evidence.sevenDay?.source)
    fieldSources.seven_day = evidence.sevenDay.source
  // An older row's window without provenance keeps none. With no poll or
  // header reading in the row either, the row names no source, which would
  // otherwise be read as that window's.
  const unknownSource =
    (fiveHour !== undefined && fiveHour.source === undefined) ||
    (evidence.sevenDay !== undefined && evidence.sevenDay.source === undefined)
  if (fiveHour?.source === 'headers' || evidence.sevenDay?.source === 'headers')
    headerEvidence = true

  // Model limits: the poll's list, with a header-confirmed limit added or
  // replacing the poll's window for its family when the header is newer. A
  // poll newer than a header-confirmed limit retires it: only a poll shows
  // which model limits exist.
  let scoped: AccountScopedQuotaWindow[] | undefined
  if (poll) {
    const pollWindows = new Map(
      (poll.scoped ?? []).map((window) => [scopedQuotaFamily(window), window]),
    )
    const keptHeaders: AccountScopedQuotaWindow[] = []
    for (const header of evidence.headerScoped) {
      const family = scopedQuotaFamily(header)
      const polled = pollWindows.get(family)
      // A poll whose own list is unknown can't retire a confirmed limit.
      if (header.checkedAt > poll.span.hi || poll.scoped === undefined) {
        pollWindows.delete(family)
        keptHeaders.push(header)
      } else if (header.checkedAt >= poll.span.lo) {
        // Same clock or an unknown order. A header confirming a model limit
        // at the same moment as a poll's reading of it is ambiguous, so the
        // more protective window stays, as for the five-hour window; a
        // header-confirmed limit the poll doesn't list stays too.
        if (!polled) keptHeaders.push(header)
        else if (compareRestrictive(header, polled) > 0) {
          pollWindows.delete(family)
          keptHeaders.push(header)
        }
      }
    }
    if (poll.scoped || keptHeaders.length > 0)
      scoped = sortScoped([...pollWindows.values(), ...keptHeaders])
    if (keptHeaders.length > 0) headerEvidence = true
  } else if (evidence.headerScoped.length > 0) {
    scoped = sortScoped([...evidence.headerScoped])
    headerEvidence = true
  }
  if (scoped) fieldSources.scoped = poll ? 'poll' : 'headers'
  if (poll?.extraUsage) fieldSources.extraUsage = 'poll'

  const headerWindowClocks = [fiveHour, evidence.sevenDay]
    .filter((reading) => reading?.source === 'headers')
    .map((reading) => reading?.window.checkedAt ?? 0)
  // A polled row carries its poll clock. A five-hour absence carries the
  // clock of the poll that proved it, even under a newer poll that read no
  // standard windows at all.
  const checkedAt = poll
    ? Math.max(
        encodeSpan(absence ?? poll.span, headerWindowClocks),
        ...(poll.datedByScoped && scoped
          ? scoped.map((window) => window.checkedAt)
          : []),
      )
    : evidence.headerClock > 0
      ? evidence.headerClock
      : undefined
  // The clock the next reader will give the poll group.
  const pollClock = poll?.datedByScoped ? (checkedAt ?? 0) : poll?.span.hi

  // A poll that names no binding window is itself a reading at its clock.
  const binding =
    evidence.headerBinding &&
    (pollClock === undefined || evidence.headerBinding.clock > pollClock)
      ? { value: evidence.headerBinding.value, source: 'headers' as const }
      : poll?.binding !== undefined
        ? { value: poll.binding, source: 'poll' as const }
        : undefined
  if (binding) {
    fieldSources.bindingWindow = binding.source
    if (binding.source === 'headers') headerEvidence = true
  }
  if (evidence.fallback) {
    fieldSources.fallbackAdvised = evidence.fallback.source
    if (evidence.fallback.source === 'headers') headerEvidence = true
  }
  // This marks poll evidence in a row whose poll windows were all superseded
  // by newer header readings: no fact only a poll writes would remain to show
  // that the poll happened and that its list of model limits is known,
  // because the stored format has no separate poll clock. 2.17.1 accepts the
  // entry and ignores it, since extraUsage is absent.
  const source =
    poll && !headerEvidence
      ? ('poll' as const)
      : headerEvidence || !unknownSource
        ? ('headers' as const)
        : undefined
  const pollOwnedShown =
    source === 'poll' ||
    absence !== undefined ||
    poll?.extraUsage !== undefined ||
    binding?.source === 'poll' ||
    (scoped !== undefined &&
      (scoped.length === 0 ||
        scoped.some((window) => !isHeaderScopedWindow(window))))
  // A poll whose own list is unknown and whose row lists header-confirmed
  // limits is read back as an older release's row, so it needs no marker.
  const unknownListWithHeaders =
    poll?.scoped === undefined &&
    (scoped ?? []).some((window) => isHeaderScopedWindow(window))
  if (poll && !pollOwnedShown && !unknownListWithHeaders)
    fieldSources.extraUsage = 'poll'
  return {
    ...(evidence.accountIdentity !== undefined && {
      accountIdentity: evidence.accountIdentity,
    }),
    ...(fiveHour && { five_hour: fiveHour.window }),
    ...(evidence.sevenDay && { seven_day: evidence.sevenDay.window }),
    ...(scoped && { scoped }),
    ...(poll?.extraUsage && { extraUsage: poll.extraUsage }),
    ...(binding && {
      bindingWindow: binding.value,
      bindingWindowSource: binding.source,
    }),
    ...(evidence.fallback && { fallbackAdvised: evidence.fallback.value }),
    ...(Object.keys(fieldSources).length > 0 && { fieldSources }),
    ...(source && { source }),
    ...(checkedAt !== undefined && { checkedAt }),
  }
}

/**
 * The part of a snapshot that response headers can report: standard windows,
 * header-confirmed model limits, fallback advice and a header binding
 * window. Used where a caller promises a header reading, so a snapshot that
 * also carries poll-owned fields can't pass them off as header evidence.
 */
export function headerOnlyQuota(
  snapshot: OAuthQuotaSnapshot,
): OAuthQuotaSnapshot {
  const {
    extraUsage: _extraUsage,
    scoped,
    bindingWindow,
    bindingWindowSource,
    fieldSources,
    ...rest
  } = snapshot
  const confirmed = scoped?.filter(isHeaderScopedWindow) ?? []
  const keepBinding =
    bindingWindow !== undefined && bindingWindowSource !== 'poll'
  const {
    extraUsage: _extraUsageSource,
    scoped: _scopedSource,
    bindingWindow: _bindingSource,
    ...otherSources
  } = fieldSources ?? {}
  const sources: QuotaFieldSources = {
    ...otherSources,
    ...(confirmed.length > 0 && { scoped: 'headers' as const }),
    ...(keepBinding && { bindingWindow: 'headers' as const }),
  }
  return {
    ...rest,
    ...(confirmed.length > 0 && { scoped: confirmed }),
    ...(keepBinding && {
      bindingWindow,
      bindingWindowSource: 'headers' as const,
    }),
    ...(Object.keys(sources).length > 0 && { fieldSources: sources }),
    source: 'headers',
  }
}

/**
 * Join two quota snapshots of one login, field by field. For rows this
 * release writes, the result doesn't depend on argument order, and joining a
 * snapshot with itself changes nothing. Grouping doesn't change it either,
 * with these exceptions, because the stored format has one clock where
 * several would be needed:
 * - fallbackAdvised and a header binding window, dated by the row's newest
 *   header evidence;
 * - a poll that read no standard window, whose poll group is dated by an
 *   older poll's proof that the five-hour limit is absent;
 * - a header window read in the same millisecond as the poll clock, which
 *   makes the next reader treat the poll clock as unknown.
 * `now` bounds clocks that lie in the future.
 */
export function joinQuota(
  a: OAuthQuotaSnapshot | undefined,
  b: OAuthQuotaSnapshot,
  now: number,
): OAuthQuotaSnapshot
export function joinQuota(
  a: OAuthQuotaSnapshot,
  b: OAuthQuotaSnapshot | undefined,
  now: number,
): OAuthQuotaSnapshot
export function joinQuota(
  a: OAuthQuotaSnapshot | undefined,
  b: OAuthQuotaSnapshot | undefined,
  now: number,
): OAuthQuotaSnapshot | undefined
export function joinQuota(
  a: OAuthQuotaSnapshot | undefined,
  b: OAuthQuotaSnapshot | undefined,
  now: number,
): OAuthQuotaSnapshot | undefined {
  if (!a && !b) return undefined
  if (!a) return encode(decode(b as OAuthQuotaSnapshot, now))
  if (!b) return encode(decode(a, now))
  return encode(joinEvidence(decode(a, now), decode(b, now)))
}

/** The snapshot as this release writes it. */
export function canonicalQuota(
  quota: OAuthQuotaSnapshot,
  now: number,
): OAuthQuotaSnapshot {
  return joinQuota(quota, undefined, now)
}

/**
 * True when `next` has lost evidence that `previous` carried: some field's
 * newest reading in `next` is older than in `previous`, and no newer poll
 * retired it. A runtime write of a joined row never does this.
 */
export function quotaEvidenceRegressed(
  previous: OAuthQuotaSnapshot,
  next: OAuthQuotaSnapshot,
  now: number,
): boolean {
  const before = decode(previous, now)
  const after = decode(next, now)
  const fiveHourSpan = (reading: FiveHourReading | undefined) =>
    reading === undefined
      ? undefined
      : 'window' in reading
        ? { lo: reading.window.checkedAt, hi: reading.window.checkedAt }
        : reading.absentSince
  const at = (clock: number | undefined) =>
    clock === undefined ? undefined : { lo: clock, hi: clock }
  // An old row's unknown clock is a range; only a result that is certainly
  // older than the earlier reading has lost it.
  const older = (was: Span | undefined, is: Span | undefined) =>
    was !== undefined && (is === undefined || is.hi < was.lo)
  if (older(fiveHourSpan(before.fiveHour), fiveHourSpan(after.fiveHour)))
    return true
  if (
    older(
      at(before.sevenDay?.window.checkedAt),
      at(after.sevenDay?.window.checkedAt),
    )
  )
    return true
  // A row holding a five-hour absence dates its poll group by the absence,
  // which can be older than a later poll that read no standard window.
  const datedByAbsence =
    after.fiveHour !== undefined && 'absentSince' in after.fiveHour
  if (!datedByAbsence && older(before.poll?.span, after.poll?.span)) return true
  const scopedAfter = byFamily(
    [...(after.poll?.scoped ?? []), ...after.headerScoped],
    (a, b) => compareNumbers(a.checkedAt, b.checkedAt),
  )
  return before.headerScoped.some((window) => {
    const kept = scopedAfter.get(scopedQuotaFamily(window))
    return (
      (kept === undefined || kept.checkedAt < window.checkedAt) &&
      !datedByAbsence &&
      (after.poll?.span.hi ?? Number.NEGATIVE_INFINITY) < window.checkedAt
    )
  })
}

/** True when `held` already carries every reading in `reading`, field by field. */
export function quotaDominates(
  held: OAuthQuotaSnapshot | undefined,
  reading: OAuthQuotaSnapshot,
  now: number,
): boolean {
  if (!held) return false
  if (quotaAccountsConflict(held, reading)) return false
  const joined = joinQuota(held, reading, now)
  // Compare the readings alone: learning the organization does not count as a
  // quota change.
  return (
    stableText(
      held.accountIdentity === undefined
        ? joined
        : { ...joined, accountIdentity: held.accountIdentity },
    ) === stableText(canonicalQuota(held, now))
  )
}
