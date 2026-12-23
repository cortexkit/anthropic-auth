// Frozen from v2.17.1 (e480d1102b7779714f939166495b2566e01ea5d2): the quota
// merge helpers in accounts.ts, mergeHeaderQuotaSnapshot in quota-headers.ts,
// mergeInsulaQuota in insula-quota.ts, mergePollCompletionWithNewerHeaders in
// quota-manager.ts and the whole of native-quota-codec.ts. Tests use these to
// build the stored rows that released 2.17.1 writes, and to check that every
// row the current release writes still decodes with 2.17.1's reader. Only the
// imports and the export on mergePollCompletionWithNewerHeaders are changed, so
// the copy depends on no current merge code. Do not edit the function bodies.
import {
  isQuotaMap,
  type QuotaCodec,
  type QuotaMap,
  type QuotaReadingEntry,
} from '@cortexkit/common-auth/quota'

import type {
  AccountQuotaWindow,
  OAuthExtraUsageSnapshot,
  OAuthQuotaSnapshot,
  QuotaFieldName,
  QuotaFieldSource,
  QuotaFieldSources,
  QuotaMoney,
  QuotaWindowName,
} from '../accounts.ts'
import type { InsulaClaudeQuota } from '../insula-quota.ts'

const QUOTA_FIELD_NAMES = [
  'five_hour',
  'seven_day',
  'scoped',
  'extraUsage',
  'bindingWindow',
  'fallbackAdvised',
] as const

// accounts.ts
/** Returns the latest timestamp carried by any quota snapshot window. */
export function quotaSnapshotCheckedAt(quota: OAuthQuotaSnapshot | undefined) {
  return Math.max(
    quota?.five_hour?.checkedAt ?? 0,
    quota?.seven_day?.checkedAt ?? 0,
    ...(quota?.scoped?.map((window) => window.checkedAt) ?? []),
    quota?.checkedAt ?? 0,
  )
}

function quotaSourcePrecedence(quota: OAuthQuotaSnapshot | undefined) {
  if (quota?.source === 'poll') return 2
  if (quota?.source === 'headers') return 1
  return 0
}

function mergeHeaderScopedQuota(
  existing: OAuthQuotaSnapshot,
  incoming: OAuthQuotaSnapshot,
) {
  if (!('scoped' in existing)) return incoming.scoped
  if (!Array.isArray(existing.scoped) || existing.scoped.length === 0) {
    return existing.scoped
  }
  if (!Array.isArray(incoming.scoped) || incoming.scoped.length === 0) {
    return existing.scoped
  }
  const merged = new Map(incoming.scoped.map((window) => [window.id, window]))
  for (const window of existing.scoped) {
    const candidate = merged.get(window.id)
    if (!candidate || window.checkedAt >= candidate.checkedAt) {
      merged.set(window.id, window)
    }
  }
  return [...merged.values()]
}

function mergeHeaderOwnedWindow(
  existingSnapshot: OAuthQuotaSnapshot,
  incomingSnapshot: OAuthQuotaSnapshot,
  key: QuotaWindowName,
) {
  const existing = existingSnapshot[key]
  const incoming = incomingSnapshot[key]
  if (!incoming) return existing
  // A successful poll can remove the session limit. Older headers must not
  // resurrect a window that the provider no longer reports for this account.
  if (
    key === 'five_hour' &&
    quotaSnapshotOmitsFiveHour(existingSnapshot) &&
    incoming.checkedAt <= (existingSnapshot.checkedAt ?? 0)
  )
    return undefined
  if (!existing) return incoming
  if (incoming.checkedAt > existing.checkedAt) return incoming
  if (incoming.checkedAt < existing.checkedAt) return existing
  return quotaSourcePrecedence(existingSnapshot) >
    quotaSourcePrecedence(incomingSnapshot)
    ? existing
    : incoming
}

export function quotaFieldSource(
  snapshot: OAuthQuotaSnapshot | undefined,
  field: QuotaFieldName,
): QuotaFieldSource | undefined {
  if (!snapshot || snapshot[field] === undefined) return undefined
  return (
    snapshot.fieldSources?.[field] ??
    (snapshot.source === 'poll' || snapshot.source === 'headers'
      ? snapshot.source
      : undefined)
  )
}

/** The poll's clock, independent of newer standard windows read from headers. */
export function quotaPollCheckedAt(quota: OAuthQuotaSnapshot | undefined) {
  if (!quota) return 0
  const standard = ['five_hour', 'seven_day'] as const
  const hasPoll =
    quota.source === 'poll' ||
    quotaSnapshotOmitsFiveHour(quota) ||
    quota.scoped !== undefined ||
    quota.extraUsage !== undefined ||
    standard.some((key) => quotaFieldSource(quota, key) === 'poll')
  if (!hasPoll) return 0
  // Older mixed snapshots could put a header's clock here. Use only the
  // surviving poll windows in that case; if none survived, the poll is due.
  const topLevelIsHeader = standard.some(
    (key) =>
      quotaFieldSource(quota, key) === 'headers' &&
      quota[key]?.checkedAt === quota.checkedAt,
  )
  return Math.max(
    !topLevelIsHeader ? (quota.checkedAt ?? 0) : 0,
    ...(quota.scoped ?? []).map((window) => window.checkedAt),
    ...standard.map((key) =>
      quotaFieldSource(quota, key) === 'poll'
        ? (quota[key]?.checkedAt ?? 0)
        : 0,
    ),
  )
}

function fieldSourcesForMergedQuota(
  existing: OAuthQuotaSnapshot,
  incoming: OAuthQuotaSnapshot,
  merged: OAuthQuotaSnapshot,
): QuotaFieldSources | undefined {
  const fieldSources: QuotaFieldSources = {}
  for (const field of QUOTA_FIELD_NAMES) {
    if (merged[field] === undefined) continue
    if (field === 'scoped' || field === 'extraUsage') {
      fieldSources[field] = 'poll'
      continue
    }
    if (
      field === 'bindingWindow' &&
      existing.bindingWindowSource === 'poll' &&
      existing.bindingWindow === merged.bindingWindow
    ) {
      fieldSources[field] = 'poll'
      continue
    }
    if (
      field === 'fallbackAdvised' &&
      incoming.fieldSources?.fallbackAdvised === undefined
    ) {
      const source = quotaFieldSource(existing, field)
      if (source) fieldSources[field] = source
      continue
    }
    const source =
      incoming[field] === merged[field]
        ? quotaFieldSource(incoming, field)
        : existing[field] === merged[field]
          ? quotaFieldSource(existing, field)
          : (quotaFieldSource(existing, field) ??
            quotaFieldSource(incoming, field))
    if (source) fieldSources[field] = source
  }
  // The existing provenance field can describe a poll-owned absence too.
  if (!merged.five_hour && quotaSnapshotOmitsFiveHour(existing))
    fieldSources.five_hour = 'poll'
  return Object.keys(fieldSources).length > 0 ? fieldSources : undefined
}

export function mergeHeaderQuotaForPersistence(
  existing: OAuthQuotaSnapshot | undefined,
  incoming: OAuthQuotaSnapshot,
) {
  if (!existing || incoming.source !== 'headers') return incoming
  const preservePollBinding = existing.bindingWindowSource === 'poll'
  const pollCheckedAt = quotaPollCheckedAt(existing)
  const preservePollFields =
    pollCheckedAt > 0 && quotaPollCheckedAt(incoming) <= pollCheckedAt
  const merged = {
    ...existing,
    ...incoming,
    five_hour: mergeHeaderOwnedWindow(existing, incoming, 'five_hour'),
    seven_day: mergeHeaderOwnedWindow(existing, incoming, 'seven_day'),
    // A response may carry the poll fields seen at dispatch. Do not let it
    // restore fields that a newer stored poll removed. Independently timed
    // scoped observations still merge by window.
    scoped:
      preservePollFields && quotaFieldSource(incoming, 'scoped') !== 'headers'
        ? existing.scoped
        : mergeHeaderScopedQuota(existing, incoming),
    extraUsage: preservePollFields
      ? existing.extraUsage
      : (existing.extraUsage ?? incoming.extraUsage),
    fallbackAdvised:
      incoming.fieldSources?.fallbackAdvised !== undefined
        ? incoming.fallbackAdvised
        : (existing.fallbackAdvised ?? incoming.fallbackAdvised),
    bindingWindow: preservePollBinding
      ? existing.bindingWindow
      : (incoming.bindingWindow ?? existing.bindingWindow),
    bindingWindowSource: preservePollBinding
      ? 'poll'
      : (incoming.bindingWindowSource ?? existing.bindingWindowSource),
    // Headers advance their own windows, not the age of the scoped limits or
    // credits. The poll clock also dates evidence that the 5h limit is absent.
    ...(pollCheckedAt > 0 && {
      checkedAt: pollCheckedAt,
    }),
  } satisfies OAuthQuotaSnapshot
  const fieldSources = fieldSourcesForMergedQuota(existing, incoming, merged)
  return {
    ...merged,
    ...(fieldSources && { fieldSources }),
  }
}

/** A poll's omitted session window is evidence, unlike a partial header harvest. */
export function quotaSnapshotOmitsFiveHour(
  quota: OAuthQuotaSnapshot | undefined,
): quota is OAuthQuotaSnapshot & {
  checkedAt: number
  five_hour?: undefined
  seven_day: AccountQuotaWindow
} {
  return Boolean(
    (quota?.source === 'poll' || quota?.fieldSources?.five_hour === 'poll') &&
      quota &&
      !quota.five_hour &&
      quota.seven_day &&
      Number.isFinite(quota.checkedAt) &&
      (quota.checkedAt ?? 0) > 0,
  )
}

// quota-headers.ts
export function mergeHeaderQuotaSnapshot(
  existing: OAuthQuotaSnapshot | undefined,
  incoming: OAuthQuotaSnapshot,
): OAuthQuotaSnapshot {
  if (
    quotaSnapshotOmitsFiveHour(existing) &&
    incoming.five_hour &&
    incoming.five_hour.checkedAt <= existing.checkedAt
  ) {
    // A late header frame cannot restore a session limit removed by a poll.
    return mergeHeaderQuotaSnapshot(existing, {
      ...incoming,
      five_hour: undefined,
    })
  }
  const {
    scoped: existingScoped,
    extraUsage: existingExtraUsage,
    fieldSources: existingFieldSources,
    ...existingWithoutPollOwnedFields
  } = existing ?? {}
  const {
    scoped: _incomingScoped,
    extraUsage: _incomingExtraUsage,
    fieldSources: incomingFieldSources,
    ...incomingWithoutPollOwnedFields
  } = incoming

  const fieldSources: QuotaFieldSources = {}
  for (const field of QUOTA_FIELD_NAMES) {
    const value =
      field === 'scoped'
        ? existingScoped
        : field === 'extraUsage'
          ? existingExtraUsage
          : field === 'fallbackAdvised'
            ? incomingFieldSources?.fallbackAdvised !== undefined
              ? incoming.fallbackAdvised
              : (existing?.fallbackAdvised ?? incoming.fallbackAdvised)
            : field === 'bindingWindow'
              ? existing?.bindingWindowSource === 'poll'
                ? existing?.bindingWindow
                : (incoming.bindingWindow ?? existing?.bindingWindow)
              : (incoming[field] ?? existing?.[field])
    if (value === undefined) continue
    const source =
      field === 'fallbackAdvised'
        ? (incomingFieldSources?.fallbackAdvised ??
          (existing?.fallbackAdvised !== undefined
            ? existingFieldSources
              ? existingFieldSources.fallbackAdvised
              : quotaFieldSource(existing, field)
            : undefined))
        : (field === 'scoped' || field === 'extraUsage') && value !== undefined
          ? 'poll'
          : field === 'bindingWindow' &&
              existing?.bindingWindowSource === 'poll' &&
              existing.bindingWindow !== undefined
            ? 'poll'
            : incoming[field] !== undefined
              ? (incomingFieldSources?.[field] ??
                quotaFieldSource(incoming, field))
              : (existingFieldSources?.[field] ??
                quotaFieldSource(existing, field))
    if (source) fieldSources[field] = source
  }
  if (quotaSnapshotOmitsFiveHour(existing) && !incoming.five_hour)
    fieldSources.five_hour = 'poll'

  return {
    ...existingWithoutPollOwnedFields,
    ...incomingWithoutPollOwnedFields,
    ...(Array.isArray(existingScoped) && { scoped: existingScoped }),
    ...(existingExtraUsage != null && { extraUsage: existingExtraUsage }),
    fallbackAdvised:
      incomingFieldSources?.fallbackAdvised !== undefined
        ? incoming.fallbackAdvised
        : (existing?.fallbackAdvised ?? incoming.fallbackAdvised),
    bindingWindow:
      existing?.bindingWindowSource === 'poll'
        ? existing.bindingWindow
        : (incoming.bindingWindow ?? existing?.bindingWindow),
    bindingWindowSource:
      existing?.bindingWindowSource === 'poll'
        ? 'poll'
        : (incoming.bindingWindowSource ?? existing?.bindingWindowSource),
    ...(Object.keys(fieldSources).length > 0 && { fieldSources }),
    // Keep the poll's absence evidence on its original clock so late header
    // or poll readings cannot resurrect the removed session limit.
    source: 'headers',
    ...(quotaSnapshotOmitsFiveHour(existing) && {
      checkedAt: existing.checkedAt,
    }),
  }
}

// insula-quota.ts
function newer<T extends { checkedAt: number }>(
  reading: T | undefined,
  stored: T | undefined,
): T | undefined {
  if (!stored) return reading
  if (!reading) return stored
  return stored.checkedAt > reading.checkedAt ? stored : reading
}

/**
 * Insula fetches on its own schedule, so the account's stored quota can hold
 * a window read after insula's fetch (a response header, or our own poll).
 * Stored quota is replaced as one snapshot, newest wins, so publishing the
 * older insula reading as is would be refused and lose its other windows.
 * Keep newer standard windows, but take scoped limits and credits together
 * from the newest poll, including fields it no longer reports.
 */
export function mergeInsulaQuota(
  reading: InsulaClaudeQuota,
  stored: OAuthQuotaSnapshot | undefined,
): OAuthQuotaSnapshot {
  if (!stored) return reading
  if (quotaPollCheckedAt(stored) > reading.checkedAt) return stored
  if (quotaSnapshotCheckedAt(stored) <= reading.checkedAt) return reading
  const five_hour =
    !reading.five_hour &&
    (stored.five_hour?.checkedAt ?? 0) <= reading.checkedAt
      ? undefined
      : newer(reading.five_hour, stored.five_hour)
  const seven_day = newer(reading.seven_day, stored.seven_day)
  const fieldSources: QuotaFieldSources = { ...reading.fieldSources }
  if (five_hour && five_hour !== reading.five_hour)
    fieldSources.five_hour = quotaFieldSource(stored, 'five_hour')
  if (seven_day !== reading.seven_day)
    fieldSources.seven_day = quotaFieldSource(stored, 'seven_day')
  return {
    ...reading,
    five_hour,
    ...(seven_day && { seven_day }),
    fieldSources,
  }
}

// quota-manager.ts
export function mergePollCompletionWithNewerHeaders(
  current: OAuthQuotaSnapshot | undefined,
  polled: OAuthQuotaSnapshot,
): OAuthQuotaSnapshot {
  // A late poll must not undo a newer successful read that removed the limit.
  if (
    quotaSnapshotOmitsFiveHour(current) &&
    (polled.checkedAt ?? quotaSnapshotCheckedAt(polled)) < current.checkedAt
  )
    return current
  if (current?.source !== 'headers') return polled
  const fiveHourIsNewer = Boolean(
    current.five_hour &&
      current.five_hour.checkedAt >
        (polled.five_hour?.checkedAt ?? polled.checkedAt ?? 0),
  )
  const sevenDayIsNewer = Boolean(
    current.seven_day &&
      current.seven_day.checkedAt > (polled.seven_day?.checkedAt ?? 0),
  )
  if (!fiveHourIsNewer && !sevenDayIsNewer) return polled

  return mergeHeaderQuotaSnapshot(polled, {
    ...(fiveHourIsNewer && { five_hour: current.five_hour }),
    ...(sevenDayIsNewer && { seven_day: current.seven_day }),
    fallbackAdvised: current.fallbackAdvised,
    ...(current.bindingWindowSource === 'headers' && {
      bindingWindow: current.bindingWindow,
      bindingWindowSource: current.bindingWindowSource,
    }),
    source: 'headers',
    checkedAt: Math.max(
      fiveHourIsNewer ? (current.five_hour?.checkedAt ?? 0) : 0,
      sevenDayIsNewer ? (current.seven_day?.checkedAt ?? 0) : 0,
    ),
  })
}

// native-quota-codec.ts
type ScopedMetadata = {
  id: string
  title: string
  modelId?: string
  modelName: string
  remainingPercent: number
}

/** Snapshot checkedAt, remaining percentages, scoped labels/ownership, account/source provenance and monetary extra usage absent from QuotaMap. */
export type NativeQuotaMetadata = Omit<
  OAuthQuotaSnapshot,
  'five_hour' | 'seven_day' | 'scoped'
> & {
  version: 1
  remainingPercent: { five_hour?: number; seven_day?: number }
  scoped?: ScopedMetadata[]
}

export interface NativeQuotaMap extends QuotaMap {
  anthropic: NativeQuotaMetadata
}

export class NativeQuotaCodecError extends Error {
  constructor() {
    super('Anthropic quota observation is invalid')
    this.name = 'NativeQuotaCodecError'
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function keys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  return (
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every(
      (key) => required.includes(key) || optional.includes(key),
    )
  )
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function time(value: unknown): value is number {
  return finite(value) && value >= 0
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function optional(
  value: Record<string, unknown>,
  key: string,
  validate: (value: unknown) => boolean,
): boolean {
  return value[key] === undefined || validate(value[key])
}

function source(value: unknown): boolean {
  return value === 'poll' || value === 'headers'
}

function money(value: unknown): value is QuotaMoney {
  return (
    record(value) &&
    keys(value, ['amountMinor', 'currency', 'exponent']) &&
    finite(value.amountMinor) &&
    text(value.currency) &&
    /^[A-Za-z]{3}$/.test(value.currency) &&
    finite(value.exponent) &&
    Number.isInteger(value.exponent) &&
    value.exponent >= 0 &&
    value.exponent <= 20
  )
}

function extraUsage(value: unknown): value is OAuthExtraUsageSnapshot {
  return (
    record(value) &&
    keys(
      value,
      ['used', 'limit', 'exhausted'],
      ['utilizationPercent', 'severity'],
    ) &&
    money(value.used) &&
    money(value.limit) &&
    typeof value.exhausted === 'boolean' &&
    optional(value, 'utilizationPercent', finite) &&
    optional(value, 'severity', (entry) => typeof entry === 'string')
  )
}

function fieldSources(value: unknown): value is QuotaFieldSources {
  return (
    record(value) &&
    keys(value, [], QUOTA_FIELD_NAMES) &&
    Object.values(value).every(source)
  )
}

const metadataKeys: readonly string[] = [
  'checkedAt',
  'accountIdentity',
  'extraUsage',
  'bindingWindow',
  'bindingWindowSource',
  'fieldSources',
  'fallbackAdvised',
  'source',
]

function metadataFields(value: Record<string, unknown>): boolean {
  return (
    optional(value, 'checkedAt', time) &&
    optional(value, 'accountIdentity', text) &&
    optional(value, 'extraUsage', extraUsage) &&
    optional(value, 'bindingWindow', text) &&
    optional(value, 'bindingWindowSource', source) &&
    optional(value, 'fieldSources', fieldSources) &&
    optional(value, 'fallbackAdvised', (entry) => typeof entry === 'boolean') &&
    optional(value, 'source', source)
  )
}

function window(value: unknown, scoped: boolean): boolean {
  if (
    !record(value) ||
    !keys(
      value,
      scoped
        ? [
            'usedPercent',
            'remainingPercent',
            'checkedAt',
            'id',
            'title',
            'modelName',
          ]
        : ['usedPercent', 'remainingPercent', 'checkedAt'],
      scoped ? ['resetsAt', 'modelId'] : ['resetsAt'],
    )
  )
    return false
  return (
    finite(value.usedPercent) &&
    finite(value.remainingPercent) &&
    time(value.checkedAt) &&
    optional(value, 'resetsAt', (entry) => typeof entry === 'string') &&
    (!scoped ||
      (text(value.id) &&
        text(value.title) &&
        text(value.modelName) &&
        optional(value, 'modelId', text)))
  )
}

export function isNativeOAuthQuotaSnapshot(
  value: unknown,
): value is OAuthQuotaSnapshot {
  return (
    record(value) &&
    keys(value, [], ['five_hour', 'seven_day', 'scoped', ...metadataKeys]) &&
    metadataFields(value) &&
    optional(value, 'five_hour', (entry) => window(entry, false)) &&
    optional(value, 'seven_day', (entry) => window(entry, false)) &&
    optional(
      value,
      'scoped',
      (entry) =>
        Array.isArray(entry) &&
        entry.every((item) => window(item, true)) &&
        new Set(entry.map((item) => item.id)).size === entry.length,
    )
  )
}

function scopedMetadata(value: unknown): value is ScopedMetadata {
  return (
    record(value) &&
    keys(
      value,
      ['id', 'title', 'modelName', 'remainingPercent'],
      ['modelId'],
    ) &&
    text(value.id) &&
    text(value.title) &&
    text(value.modelName) &&
    optional(value, 'modelId', text) &&
    finite(value.remainingPercent)
  )
}

function nativeMetadata(value: unknown): value is NativeQuotaMetadata {
  return (
    record(value) &&
    keys(value, ['version', 'remainingPercent'], ['scoped', ...metadataKeys]) &&
    value.version === 1 &&
    metadataFields(value) &&
    record(value.remainingPercent) &&
    keys(value.remainingPercent, [], ['five_hour', 'seven_day']) &&
    Object.values(value.remainingPercent).every(finite) &&
    optional(
      value,
      'scoped',
      (entry) => Array.isArray(entry) && entry.every(scopedMetadata),
    )
  )
}

export function nativeQuotaModelScope(model: string): string {
  const normalized = model.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (normalized.includes('fable')) return 'fable'
  if (normalized.includes('mythos')) return 'mythos'
  return `model:${normalized}`
}

function scopedPair(entry: ScopedMetadata): { scope: string; label: string } {
  const family = nativeQuotaModelScope(
    [entry.modelId, entry.modelName, entry.title].join(' '),
  )
  return {
    scope:
      family === 'fable' || family === 'mythos'
        ? family
        : nativeQuotaModelScope(entry.modelId ?? entry.modelName),
    label: `seven_day:${entry.id}`,
  }
}

/** Conversion is arithmetic-free: preserve independent clocks and raw percentages. */
export function toNativeQuotaMap(snapshot: OAuthQuotaSnapshot): NativeQuotaMap {
  if (!isNativeOAuthQuotaSnapshot(snapshot)) throw new NativeQuotaCodecError()
  const json: unknown = JSON.parse(JSON.stringify(snapshot))
  if (!isNativeOAuthQuotaSnapshot(json)) throw new NativeQuotaCodecError()
  return encodeNativeQuotaMap(json)
}

function encodeNativeQuotaMap(json: OAuthQuotaSnapshot): NativeQuotaMap {
  const { five_hour, seven_day, scoped, ...metadata } = json
  const limits: QuotaReadingEntry[] = []
  const remainingPercent: NativeQuotaMetadata['remainingPercent'] = {}
  if (five_hour) {
    const { remainingPercent: remaining, ...reading } = five_hour
    remainingPercent.five_hour = remaining
    limits.push({
      scope: 'all',
      label: 'five_hour',
      kind: 'reading',
      ...reading,
    })
  }
  if (seven_day) {
    const { remainingPercent: remaining, ...reading } = seven_day
    remainingPercent.seven_day = remaining
    limits.push({
      scope: 'all',
      label: 'seven_day',
      kind: 'reading',
      ...reading,
    })
  }
  const scopedMetadataEntries = scoped?.map((entry) => {
    const { usedPercent, checkedAt, resetsAt, ...metadata } = entry
    limits.push({
      ...scopedPair(metadata),
      kind: 'reading',
      usedPercent,
      checkedAt,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    })
    return metadata
  })
  const result: NativeQuotaMap = {
    limits,
    anthropic: {
      version: 1,
      remainingPercent,
      ...metadata,
      ...(scopedMetadataEntries !== undefined
        ? { scoped: scopedMetadataEntries }
        : {}),
    },
  }
  // Extra usage has no independent clock in OAuthQuotaSnapshot. Without a
  // snapshot stamp keep it in the extension, rather than invent budget freshness.
  if (metadata.extraUsage && metadata.checkedAt !== undefined) {
    result.budget = {
      kind: 'reading',
      checkedAt: metadata.checkedAt,
      reached: metadata.extraUsage.exhausted,
      ...(metadata.extraUsage.utilizationPercent !== undefined
        ? { usedPercent: metadata.extraUsage.utilizationPercent }
        : {}),
    }
  }
  if (!isQuotaMap(result)) throw new NativeQuotaCodecError()
  return result
}

function reading(value: unknown): value is QuotaReadingEntry {
  return (
    record(value) &&
    keys(
      value,
      ['scope', 'label', 'kind', 'checkedAt', 'usedPercent'],
      ['resetsAt'],
    ) &&
    text(value.scope) &&
    text(value.label) &&
    value.kind === 'reading' &&
    time(value.checkedAt) &&
    finite(value.usedPercent) &&
    optional(value, 'resetsAt', (entry) => typeof entry === 'string')
  )
}

function equalJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!equalJson(a[i], b[i])) return false
    }
    return true
  }
  if (record(a) && record(b))
    return (
      Object.keys(a).length === Object.keys(b).length &&
      Object.keys(a).every(
        (key) => Object.hasOwn(b, key) && equalJson(a[key], b[key]),
      )
    )
  // Stored maps must be JSON-canonical: explicit undefineds and array holes
  // used to disappear or become null in the encoder's JSON round trip.
  return a !== undefined && a === b
}

/** Reject missing Anthropic metadata, extra keys, duplicate/unowned limits, absent/retired entries and inconsistent budgets. */
export function fromNativeQuotaMap(value: unknown): OAuthQuotaSnapshot {
  if (
    !record(value) ||
    !keys(value, ['limits', 'anthropic'], ['budget']) ||
    !isQuotaMap(value) ||
    !value.limits.every(reading) ||
    !nativeMetadata(value.anthropic)
  )
    throw new NativeQuotaCodecError()
  const {
    version: _version,
    remainingPercent,
    scoped,
    ...metadata
  } = value.anthropic
  const snapshot: OAuthQuotaSnapshot = structuredClone(metadata)
  for (const label of ['five_hour', 'seven_day']) {
    const entry = value.limits.find(
      (entry) => entry.scope === 'all' && entry.label === label,
    )
    const remaining =
      label === 'five_hour'
        ? remainingPercent.five_hour
        : remainingPercent.seven_day
    if (entry?.kind !== 'reading' || remaining === undefined) continue
    const nativeWindow = {
      usedPercent: entry.usedPercent,
      remainingPercent: remaining,
      checkedAt: entry.checkedAt,
      ...(entry.resetsAt !== undefined ? { resetsAt: entry.resetsAt } : {}),
    }
    if (label === 'five_hour') snapshot.five_hour = nativeWindow
    else snapshot.seven_day = nativeWindow
  }
  if (scoped !== undefined) {
    snapshot.scoped = scoped.map((metadata) => {
      const pair = scopedPair(metadata)
      const entry = value.limits.find(
        (entry) => entry.scope === pair.scope && entry.label === pair.label,
      )
      if (entry?.kind !== 'reading') throw new NativeQuotaCodecError()
      return {
        ...structuredClone(metadata),
        usedPercent: entry.usedPercent,
        checkedAt: entry.checkedAt,
        ...(entry.resetsAt !== undefined ? { resetsAt: entry.resetsAt } : {}),
      }
    })
  }
  // Reconstruction already detached the metadata. Re-encode only to compare,
  // without another JSON clone of the same snapshot.
  if (
    !isNativeOAuthQuotaSnapshot(snapshot) ||
    !equalJson(encodeNativeQuotaMap(snapshot), value)
  )
    throw new NativeQuotaCodecError()
  return snapshot
}

export const nativeQuotaCodec: QuotaCodec = {
  validate(value) {
    try {
      fromNativeQuotaMap(value)
      return true
    } catch {
      return false
    }
  },
  merge(stored, observation) {
    const incoming = fromNativeQuotaMap(observation)
    if (stored === undefined) return toNativeQuotaMap(incoming)
    const previous = fromNativeQuotaMap(stored)
    if (previous.accountIdentity !== incoming.accountIdentity)
      throw new NativeQuotaCodecError()
    if (incoming.source === 'headers')
      return toNativeQuotaMap(
        mergeHeaderQuotaForPersistence(previous, incoming),
      )
    const previousTime = quotaSnapshotCheckedAt(previous)
    const incomingTime = quotaSnapshotCheckedAt(incoming)
    const previousPollAt = quotaPollCheckedAt(previous)
    // Poll order is the read's own clock, not a retained scoped/header clock.
    if (
      incoming.source === 'poll' &&
      incoming.checkedAt !== undefined &&
      incoming.checkedAt < previousPollAt
    )
      return toNativeQuotaMap(previous)
    // A newer complete poll owns the absence of a session limit even if a
    // later weekly header makes the old snapshot's maximum clock newer.
    if (
      incoming.source === 'poll' &&
      incoming.seven_day &&
      !incoming.five_hour &&
      incoming.checkedAt !== undefined &&
      incoming.checkedAt > (previous.five_hour?.checkedAt ?? 0) &&
      (previous.source !== 'poll' ||
        incoming.checkedAt >= (previous.checkedAt ?? 0))
    )
      return toNativeQuotaMap(
        previous.source === 'headers'
          ? mergeHeaderQuotaForPersistence(incoming, {
              ...previous,
              five_hour: undefined,
              scoped: undefined,
              extraUsage: undefined,
            })
          : incoming,
      )
    if (
      incoming.source === 'poll' &&
      incoming.checkedAt !== undefined &&
      previous.source === 'headers' &&
      previousPollAt > 0 &&
      previousTime > incomingTime
    )
      // A header can arrive after the poll completed but before it was stored.
      // Preserve the newer standard readings without copying old poll fields.
      return toNativeQuotaMap(
        mergeHeaderQuotaForPersistence(incoming, {
          ...previous,
          scoped: undefined,
          extraUsage: undefined,
        }),
      )
    return toNativeQuotaMap(
      previousTime > incomingTime ||
        (previousTime === incomingTime &&
          previous.source === 'poll' &&
          incoming.source !== 'poll')
        ? previous
        : incoming,
    )
  },
}
