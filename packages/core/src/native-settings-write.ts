import { existsSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import type { SettingsEdit } from '@cortexkit/common-auth/settings'
import {
  invalidSettingsWriteText,
  malformedSettingsText,
  refusedSettingsWriteText,
  SETTINGS_WRITE_FAILURES,
  type SettingsKey,
} from './settings-definition.ts'
import type { SettingsHost } from './settings-paths.ts'
import {
  type SettingsGeneration,
  type SettingsUpdatePlan,
  type SettingsValues,
  settingsRecreationFloors,
} from './settings-service.ts'

type Settings = Record<string, unknown>

/** Record paths for flat settings. Killswitch thresholds per account are compared as whole entries, not scalar leaves. */
const paths = {
  routing_mode: ['routing', 'mode'],
  max_same_account_wait: ['routing', 'maxSameAccountWait'],
  fallback_on: ['fallbackOn'],
  refresh_enabled: ['refresh', 'enabled'],
  refresh_interval_minutes: ['refresh', 'intervalMinutes'],
  refresh_refresh_before_expiry_minutes: [
    'refresh',
    'refreshBeforeExpiryMinutes',
  ],
  quota_enabled: ['quota', 'enabled'],
  quota_check_interval_minutes: ['quota', 'checkIntervalMinutes'],
  quota_refresh_every_n_requests: ['quota', 'refreshEveryNRequests'],
  quota_minimum_remaining_five_hour: ['quota', 'minimumRemaining', 'five_hour'],
  quota_minimum_remaining_seven_day: ['quota', 'minimumRemaining', 'seven_day'],
  quota_minimum_remaining_scoped: ['quota', 'minimumRemaining', 'scoped'],
  quota_fail_closed_on_unknown_quota: ['quota', 'failClosedOnUnknownQuota'],
  quota_show_toasts: ['quota', 'showToasts'],
  killswitch_enabled: ['killswitch', 'enabled'],
  killswitch_default_five_hour: ['killswitch', 'main', 'five_hour'],
  killswitch_default_seven_day: ['killswitch', 'main', 'seven_day'],
  killswitch_default_scoped: ['killswitch', 'main', 'scoped'],
  claude_cache_enabled: ['claudeCache', 'enabled'],
  claude_cache_mode: ['claudeCache', 'mode'],
  cache_keep_enabled: ['cacheKeep', 'enabled'],
  cache_keep_always: ['cacheKeep', 'always'],
  cache_keep_subagents: ['cacheKeep', 'subagents'],
  dump_enabled: ['dump', 'enabled'],
  prime_enabled: ['prime', 'enabled'],
  claude_fast_enabled: ['claudeFast', 'enabled'],
  cost_zeroing_enabled: ['costZeroing', 'enabled'],
  log_level: ['logging', 'level'],
  thinking_binding_prefix_mismatch_behavior: [
    'thinkingBinding',
    'prefixMismatchBehavior',
  ],
  turn_end_note_tools: ['turnEndNote', 'tools'],
} as const satisfies Partial<Record<SettingsKey, readonly string[]>>

function object(value: unknown): Settings {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Settings)
    : {}
}

function at(settings: Settings, path: readonly string[]): unknown {
  let value: unknown = settings
  for (const key of path) value = object(value)[key]
  return value
}

function flat(settings: Settings): Partial<Record<SettingsKey, unknown>> {
  const values: Partial<Record<SettingsKey, unknown>> = {}
  for (const [key, path] of Object.entries(paths)) {
    values[key as SettingsKey] = at(settings, path)
  }
  for (const key of [
    'claude_cache_enabled',
    'quota_enabled',
    'quota_fail_closed_on_unknown_quota',
  ] as const) {
    if (typeof values[key] === 'boolean')
      values[key] = values[key] ? 'on' : 'off'
  }
  const wait = values.max_same_account_wait
  values.max_same_account_wait =
    wait === '0' || wait === 0
      ? 'off'
      : wait === '15' || wait === 15
        ? '15m'
        : wait === 'max'
          ? 'cache'
          : wait
  for (const [path, prefix, defaults] of [
    [['killswitch', 'main'], 'killswitch_default', [5, 10, 0]],
    [['quota', 'minimumRemaining'], 'quota_minimum_remaining', [0, 0, 0]],
  ] as const) {
    const thresholds = at(settings, path)
    if (thresholds === undefined) continue
    for (const [index, field] of [
      'five_hour',
      'seven_day',
      'scoped',
    ].entries()) {
      const alias =
        field === 'five_hour' ? '5h' : field === 'seven_day' ? '1w' : field
      values[`${prefix}_${field}` as SettingsKey] =
        object(thresholds)[field] ??
        object(thresholds)[alias] ??
        defaults[index]
    }
  }
  const start = at(settings, ['cacheKeep', 'startHour'])
  const end = at(settings, ['cacheKeep', 'endHour'])
  values.cache_keep_window =
    start === undefined && end === undefined
      ? undefined
      : [{ start_hour: start, end_hour: end }]
  return values
}

interface StoreChange {
  path: string[]
  value: unknown
}

function put(settings: Settings, path: readonly string[], value: unknown) {
  const [key, ...rest] = path
  if (key === undefined) return
  if (rest.length) {
    const child = object(settings[key])
    put(child, rest, value)
    if (Object.keys(child).length) settings[key] = child
    else delete settings[key]
  } else if (value === undefined) delete settings[key]
  else settings[key] = structuredClone(value)
}

function storeHeld(settings: Settings) {
  const held = structuredClone(settings)
  for (const path of Object.values(paths)) put(held, path, undefined)
  for (const path of [
    ['cacheKeep', 'startHour'],
    ['cacheKeep', 'endHour'],
    ['killswitch', 'accounts'],
  ])
    put(held, path, undefined)
  return held
}

function changes(
  before: Settings,
  after: Settings,
  path: string[] = [],
): StoreChange[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(
    (key) => {
      const left = before[key]
      const right = after[key]
      if (isDeepStrictEqual(left, right)) return []
      const child = [...path, key]
      if (
        left &&
        right &&
        typeof left === 'object' &&
        typeof right === 'object' &&
        !Array.isArray(left) &&
        !Array.isArray(right)
      )
        return changes(object(left), object(right), child)
      return [{ path: child, value: right }]
    },
  )
}

function accountFloors(settings: Settings) {
  return new Map(
    Object.entries(object(at(settings, ['killswitch', 'accounts']))).map(
      ([account, value]) => [
        account,
        {
          five_hour: object(value).five_hour ?? object(value)['5h'] ?? 5,
          seven_day: object(value).seven_day ?? object(value)['1w'] ?? 10,
          scoped: object(value).scoped ?? 0,
        },
      ],
    ),
  )
}

function diffNativeFileSettings(before: Settings, after: Settings) {
  const left = flat(before)
  const right = flat(after)
  const edits: SettingsEdit[] = []
  for (const key of Object.keys(left) as SettingsKey[]) {
    if (isDeepStrictEqual(left[key], right[key])) continue
    edits.push(
      right[key] === undefined
        ? { setting: key, remove: true }
        : { setting: key, value: right[key] },
    )
  }
  const previousAccounts = accountFloors(before)
  const nextAccounts = accountFloors(after)
  const accounts = [
    ...new Set([...previousAccounts.keys(), ...nextAccounts.keys()]),
  ].filter(
    (account) =>
      !isDeepStrictEqual(
        previousAccounts.get(account),
        nextAccounts.get(account),
      ),
  )
  const floorChanges = new Map(
    accounts.map((account) => [account, nextAccounts.get(account)]),
  )
  return { edits, floorChanges }
}

/** Whether the change touches a field routed to the file rather than the store. */
export function changesNativeFileSettings(before: Settings, after: Settings) {
  const { edits, floorChanges } = diffNativeFileSettings(before, after)
  return edits.length > 0 || floorChanges.size > 0
}

/** Plan the whole menu transaction before either the file or the legacy store changes. */
export function planNativeSettingsWrite(
  before: Settings,
  after: Settings,
  generation: SettingsGeneration,
  host: SettingsHost,
) {
  const { edits, floorChanges } = diffNativeFileSettings(before, after)
  const storeChanges = changes(storeHeld(before), storeHeld(after))
  const plan = {
    edits,
    storeChanges,
    refusal: undefined as string | undefined,
    update: undefined as SettingsUpdatePlan | undefined,
  }
  if (!edits.length && !floorChanges.size && !storeChanges.length) return plan
  // A watch's save grace period can retain old provenance after the user deletes the file.
  const present = existsSync(generation.file)
  if (
    present &&
    (generation.status === 'unparseable' ||
      generation.fileStatus.duplicateKeys.length)
  ) {
    plan.refusal = malformedSettingsText(generation.file)
    return plan
  }
  // An unreadable file has no source text and possibly stale levels: a floor
  // list or a removal planned from it could drop entries the file still holds.
  if (
    present &&
    generation.status === 'unreadable' &&
    (floorChanges.size || edits.some((edit) => edit.remove))
  ) {
    plan.refusal = SETTINGS_WRITE_FAILURES['settings-unavailable'].text(
      generation.file,
    )
    return plan
  }
  for (const [index, edit] of [...edits.entries()].reverse()) {
    if (!edit.remove) continue
    const key = edit.setting as SettingsKey
    const levels = (present && generation.fileLevels[key]) || []
    if (levels.includes(host) && levels.includes('default')) {
      plan.refusal = refusedSettingsWriteText(key, generation.file)
      return plan
    }
    // Only explicit file values for this host or the file's default count, not declared schema defaults.
    if (!levels.includes(host) && !levels.includes('default'))
      edits.splice(index, 1)
  }
  if (!floorChanges.size) return plan
  const key = 'killswitch_account_floors'
  if (present && generation.report.some((entry) => entry.keyPath[0] === key)) {
    plan.refusal = invalidSettingsWriteText(key, generation.file)
    return plan
  }
  plan.update = (current, carry) => {
    const carried = carry?.find((edit) => edit.setting === key)?.value
    const edit = planSettingsAccountFloors(
      current,
      floorChanges,
      host,
      (carried as SettingsValues[typeof key] | undefined) ??
        settingsRecreationFloors(generation.protection[host].values, host),
    )
    return edit ? [...edits, edit] : edits
  }
  return plan
}

/**
 * The acting host's floor-list edit, as a pure function of the file it
 * finds: the parsed document, or a missing file, which starts from the list
 * a recreation carries. Only the acting host's entries for the changed
 * accounts change; a `both` entry for such an account is split first so the
 * other host keeps its floor. Returns undefined when the list is unchanged.
 *
 * The caller passes the document read under the settings writer lock, so
 * concurrent writers retain each other's entries.
 */
export function planSettingsAccountFloors(
  current: { status: 'missing' } | { status: 'ready'; document: unknown },
  changes: ReadonlyMap<string, Record<string, unknown> | undefined>,
  host: SettingsHost,
  recreation: SettingsValues['killswitch_account_floors'],
): SettingsEdit | undefined {
  const key = 'killswitch_account_floors'
  let floors = structuredClone(
    (current.status === 'ready'
      ? (object(current.document)[key] ?? [])
      : recreation) as SettingsValues['killswitch_account_floors'],
  )
  const original = structuredClone(floors)
  for (const [account, value] of changes) {
    floors = floors.flatMap((entry) =>
      entry.account === account && entry.host === 'both'
        ? [
            { ...entry, host: 'opencode' as const },
            { ...entry, host: 'pi' as const },
          ]
        : [entry],
    )
    const index = floors.findIndex(
      (entry) => entry.account === account && entry.host === host,
    )
    if (value === undefined) {
      if (index !== -1) floors.splice(index, 1)
    } else {
      const entry = { account, host, ...value }
      if (index === -1) floors.push(entry as (typeof floors)[number])
      else floors[index] = entry as (typeof floors)[number]
    }
  }
  return isDeepStrictEqual(original, floors)
    ? undefined
    : { setting: key, value: floors }
}

/** Apply only store-held deltas to a fresh legacy record, never the resolved settings projection. */
export function applyNativeStoreSettingsChanges(
  stored: Settings,
  changes: readonly StoreChange[],
) {
  const next = structuredClone(stored)
  for (const change of changes) put(next, change.path, change.value)
  return next
}

/** Old releases only understand booleans in these legacy fields. */
export function legacyNativeSettings(settings: Settings) {
  for (const path of [
    ['claudeCache', 'enabled'],
    ['quota', 'enabled'],
    ['quota', 'failClosedOnUnknownQuota'],
  ]) {
    const value = at(settings, path)
    if (value === 'on' || value === 'off' || value === 'default')
      put(settings, path, value === 'default' ? undefined : value === 'on')
  }
  return settings
}
