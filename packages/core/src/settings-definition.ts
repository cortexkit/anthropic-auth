import { resolve } from 'node:path'
import {
  boolean,
  defineSettings,
  integer,
  list,
  number,
  object,
  oneOf,
  record,
  type SettingsRefusalCode,
  string,
} from '@cortexkit/common-auth/settings'
import { CACHE_1H_MODES } from './constants.ts'

const user = { hosts: 'both', project: 'user-only' } as const
const host = { ...user, overrides: { host: true } } as const
const model = { ...user, overrides: { host: true, model: true } } as const
const floor = number({ min: 0, max: 100 })
const nonnegative = number({ min: 0 })

const refusalFallbackModes = ['client', 'server', 'off'] as const
export type RefusalFallbackMode = (typeof refusalFallbackModes)[number]
export const DEFAULT_REFUSAL_FALLBACK_MODE: RefusalFallbackMode = 'client'

export function isRefusalFallbackMode(
  value: unknown,
): value is RefusalFallbackMode {
  return refusalFallbackModes.some((mode) => mode === value)
}

/** Scalar ranges follow validateNativeMigrationSettings; list entries replace whole values. */
export const settingsDefinition = defineSettings({
  plugin: 'anthropic-auth',
  settings: {
    routing_mode: {
      ...host,
      value: oneOf(['main-first', 'fallback-first', 'sticky-balanced']),
      default: 'main-first',
    },
    max_same_account_wait: {
      ...host,
      value: oneOf(['off', '15m', 'cache']),
      default: '15m',
    },
    wait_for_reset: { ...host, value: boolean(), default: false },
    use_extra_usage: { ...host, value: boolean(), default: false },
    refusal_fallback: {
      ...user,
      value: oneOf(refusalFallbackModes),
      default: DEFAULT_REFUSAL_FALLBACK_MODE,
    },
    fallback_on: { ...host, value: list(integer()), default: [401, 403, 429] },
    refresh_enabled: { ...host, value: boolean(), default: true },
    refresh_interval_minutes: { ...host, value: nonnegative, default: 10 },
    refresh_refresh_before_expiry_minutes: {
      ...host,
      value: nonnegative,
      default: 240,
    },
    quota_enabled: {
      ...host,
      value: oneOf(['default', 'on', 'off']),
      default: 'default',
    },
    quota_check_interval_minutes: { ...host, value: nonnegative, default: 5 },
    quota_refresh_every_n_requests: { ...host, value: nonnegative, default: 0 },
    quota_minimum_remaining_five_hour: { ...host, value: floor, default: 0 },
    quota_minimum_remaining_seven_day: { ...host, value: floor, default: 0 },
    quota_minimum_remaining_scoped: { ...host, value: floor, default: 0 },
    quota_fail_closed_on_unknown_quota: {
      ...host,
      value: oneOf(['default', 'on', 'off']),
      default: 'default',
    },
    quota_show_toasts: { ...host, value: boolean(), default: false },
    killswitch_enabled: { ...host, value: boolean(), default: false },
    killswitch_default_five_hour: { ...host, value: floor, default: 5 },
    killswitch_default_seven_day: { ...host, value: floor, default: 10 },
    killswitch_default_scoped: { ...host, value: floor, default: 0 },
    killswitch_account_floors: {
      ...user,
      value: list(
        object({
          account: string(),
          host: oneOf(['opencode', 'pi', 'both']),
          five_hour: floor,
          seven_day: floor,
          scoped: floor,
        }),
      ),
      default: [],
    },
    // Account id ('main' or a fallback row id) -> model id patterns. An
    // account with no entry serves every model.
    account_model_allowlist: {
      ...user,
      value: record(list(string())),
      default: {},
    },
    claude_cache_enabled: {
      ...model,
      value: oneOf(['default', 'on', 'off']),
      default: 'default',
    },
    claude_cache_mode: {
      ...model,
      value: oneOf(CACHE_1H_MODES),
      default: 'explicit',
    },
    cache_keep_enabled: { ...model, value: boolean(), default: false },
    cache_keep_always: { ...host, value: boolean(), default: false },
    cache_keep_window: {
      ...host,
      value: list(object({ start_hour: nonnegative, end_hour: nonnegative })),
      default: [],
    },
    cache_keep_subagents: { ...host, value: boolean(), default: false },
    dump_enabled: { ...host, value: boolean(), default: false },
    prime_enabled: { ...host, value: boolean(), default: false },
    claude_fast_enabled: { ...model, value: boolean(), default: false },
    cost_zeroing_enabled: { ...host, value: boolean(), default: true },
    log_level: {
      ...host,
      value: oneOf(['default', 'debug', 'info', 'warn', 'error', 'trace']),
      default: 'default',
    },
    thinking_binding_prefix_mismatch_behavior: {
      ...model,
      value: oneOf(['account-default', 'error', 'drop_block']),
      default: 'account-default',
    },
    turn_end_note_tools: {
      ...host,
      value: list(string()),
      default: ['board', 'ctx_reduce'],
    },
    // The user's gateway for Claude OAuth model requests; '' means none.
    // Gateway values are validated beyond their type in settings-service.ts.
    // Neither setting takes host or model overrides: one gateway with its
    // headers serves both hosts, so one host's secret headers can never go
    // to another host's gateway.
    gateway_url: { ...user, value: string(), default: '' },
    gateway_headers: { ...user, value: record(string()), default: {} },
  },
})

export type SettingsKey = keyof typeof settingsDefinition.settings

/**
 * Settings that exist only in the user settings file: no legacy store holds
 * them, so the one-time move never reads or writes them, and the `/claude`
 * menu never writes them.
 */
export const SETTINGS_FILE_ONLY_KEYS = [
  'wait_for_reset',
  'use_extra_usage',
  'refusal_fallback',
  'account_model_allowlist',
  'gateway_url',
  'gateway_headers',
] as const satisfies readonly SettingsKey[]

/** Empty: no Pi-specific default is needed beyond per-reader default/on/off handling. */
export const SETTINGS_PI_DIFFERING_FIELDS =
  [] as const satisfies readonly SettingsKey[]

/** Names the current readers whose absence behavior determines each schema default. */
export const SETTINGS_DEFAULT_READERS = {
  routing_mode: 'packages/core/src/routing.ts:getRoutingMode',
  max_same_account_wait: 'packages/core/src/routing.ts:getMaxSameAccountWait',
  wait_for_reset: 'packages/core/src/routing.ts:getWaitForReset',
  use_extra_usage: 'packages/core/src/routing.ts:getUseExtraUsage',
  refusal_fallback:
    'packages/core/src/native-runtime-settings.ts:refusalFallbackMode',
  fallback_on: 'packages/core/src/accounts.ts:shouldFallbackStatus',
  refresh_enabled: 'packages/opencode/src/index.ts:mainRefreshEnabled',
  refresh_interval_minutes:
    'packages/core/src/accounts.ts:getRefreshIntervalMs',
  refresh_refresh_before_expiry_minutes:
    'packages/core/src/accounts.ts:getRefreshBeforeExpiryMs',
  quota_enabled: 'packages/core/src/accounts.ts:quotaEnabled',
  quota_check_interval_minutes:
    'packages/core/src/accounts.ts:getQuotaCheckIntervalMs',
  quota_refresh_every_n_requests:
    'packages/core/src/accounts.ts:getQuotaRefreshEveryNRequests',
  quota_minimum_remaining_five_hour:
    'packages/core/src/accounts.ts:getQuotaMinimumRemainingThresholds',
  quota_minimum_remaining_seven_day:
    'packages/core/src/accounts.ts:getQuotaMinimumRemainingThresholds',
  // No quota policy reads scoped. The shared floor normalizer supplies its zero.
  quota_minimum_remaining_scoped:
    'packages/core/src/accounts.ts:normalizeKillswitchThresholds',
  quota_fail_closed_on_unknown_quota:
    'packages/core/src/accounts.ts:failClosedOnUnknownQuota',
  quota_show_toasts: 'packages/opencode/src/index.ts:showQuotaToastFromCache',
  killswitch_enabled: 'packages/core/src/accounts.ts:isKillswitchEnabled',
  killswitch_default_five_hour:
    'packages/core/src/accounts.ts:getKillswitchThresholdsForAccount',
  killswitch_default_seven_day:
    'packages/core/src/accounts.ts:getKillswitchThresholdsForAccount',
  killswitch_default_scoped:
    'packages/core/src/accounts.ts:getKillswitchThresholdsForAccount',
  killswitch_account_floors:
    'packages/core/src/accounts.ts:getKillswitchConfig',
  account_model_allowlist:
    'packages/core/src/model-allowlist.ts:accountServesModel',
  claude_cache_enabled:
    'packages/core/src/accounts.ts:isCache1hPersistentlyEnabled',
  claude_cache_mode: 'packages/core/src/accounts.ts:getCache1hPersistentMode',
  cache_keep_enabled:
    'packages/core/src/cachekeep.ts:isCacheKeepPersistentlyEnabled',
  cache_keep_always: 'packages/core/src/cachekeep.ts:isCacheKeepAlways',
  cache_keep_window: 'packages/core/src/cachekeep.ts:getCacheKeepWindow',
  cache_keep_subagents:
    'packages/core/src/accounts.ts:isCacheKeepSubagentsEnabled',
  dump_enabled: 'packages/core/src/accounts.ts:isDumpPersistentlyEnabled',
  prime_enabled: 'packages/core/src/accounts.ts:isPrimePersistentlyEnabled',
  claude_fast_enabled:
    'packages/core/src/accounts.ts:isFastModePersistentlyEnabled',
  cost_zeroing_enabled: 'packages/core/src/accounts.ts:isCostZeroingEnabled',
  log_level: 'packages/core/src/accounts.ts:getPersistedLogLevel',
  thinking_binding_prefix_mismatch_behavior:
    'packages/core/src/thinking-binding.ts:getThinkingPrefixMismatchBehavior',
  turn_end_note_tools: 'packages/core/src/turn-end-note.ts:applyTurnEndNotes',
  gateway_url: 'packages/core/src/native-runtime-settings.ts:gateway',
  gateway_headers: 'packages/core/src/native-runtime-settings.ts:gateway',
} as const satisfies Record<SettingsKey, string>

/** These enum members defer to the existing environment/account inference. */
export const SETTINGS_INFERRED_FIELDS = [
  'log_level',
  'thinking_binding_prefix_mismatch_behavior',
] as const satisfies readonly SettingsKey[]

export const SETTINGS_INFER_MEMBERS = {
  log_level: 'default',
  thinking_binding_prefix_mismatch_behavior: 'account-default',
} as const satisfies Record<(typeof SETTINGS_INFERRED_FIELDS)[number], string>

/** Direct policy reads, enum mappings and host entry points that delegate to shared helpers. */
export const SETTINGS_THREE_WAY_READERS = {
  claude_cache_enabled: [
    {
      path: 'packages/core/src/accounts.ts',
      reader: 'isCache1hPersistentlyEnabled',
      absent: false,
    },
    {
      path: 'packages/core/src/cachekeep.ts',
      reader: 'isCacheKeepHybridActive',
      absent: false,
    },
    {
      path: 'packages/opencode/src/index.ts',
      reader:
        'AnthropicAuthPlugin (persistent cache latch via isCache1hPersistentlyEnabled)',
      absent: false,
    },
    {
      path: 'packages/opencode/src/v2/wire.ts',
      reader: 'createNativeWirePolicy transformOptions',
      absent: false,
    },
    {
      path: 'packages/pi/src/stream.ts',
      reader: 'sendAnthropicRequest (via isCache1hPersistentlyEnabled)',
      absent: false,
    },
    {
      path: 'packages/pi/src/native-commands.ts',
      reader:
        'createPiNativeCommands status cache (via isCache1hPersistentlyEnabled)',
      absent: false,
    },
  ],
  quota_enabled: [
    {
      path: 'packages/core/src/accounts.ts',
      reader: 'quotaEnabled',
      absent: true,
    },
    {
      path: 'packages/core/src/accounts.ts',
      reader: 'quotaSnapshotPassesPolicy (via quotaEnabled)',
      absent: true,
    },
    {
      path: 'packages/core/src/accounts.ts',
      reader: 'quotaRefusalTiming (via quotaEnabled)',
      absent: true,
    },
    {
      path: 'packages/core/src/accounts.ts',
      reader: 'getQuotaNextRefreshAt (via quotaEnabled)',
      absent: true,
    },
    {
      path: 'packages/opencode/src/index.ts',
      reader: 'mainProviderQuotaRestriction',
      absent: true,
    },
    {
      path: 'packages/opencode/src/index.ts',
      reader: 'pollFallbackQuotas',
      absent: true,
    },
    {
      path: 'packages/opencode/src/index.ts',
      reader: 'scheduleSidebarMainQuotaRefresh',
      absent: false,
    },
    {
      path: 'packages/opencode/src/index.ts',
      reader: 'mainQuotaRoutingEnabled',
      absent: false,
    },
    {
      path: 'packages/opencode/src/v2/source.ts',
      reader: 'createNativeAnthropicSource chooseAccount',
      absent: true,
    },
    {
      path: 'packages/opencode/src/v2/lifecycle.ts',
      reader: 'startNativeAnthropicLifecycle run',
      absent: true,
    },
    {
      path: 'packages/pi/src/native.ts',
      reader: 'requestPolicy (via quotaSnapshotPassesPolicy)',
      absent: true,
    },
    {
      path: 'packages/pi/src/stream.ts',
      reader:
        'getPiRoutingServices getUsableFallbackAccounts (via quotaSnapshotPassesPolicy)',
      absent: true,
    },
  ],
  quota_fail_closed_on_unknown_quota: [
    {
      path: 'packages/core/src/settings-protection-legacy.ts',
      reader: 'legacySettingsProtection',
      kind: 'mapping',
      absent: 'default',
    },
    {
      path: 'packages/core/src/accounts.ts',
      reader: 'failClosedOnUnknownQuota',
      absent: true,
    },
    {
      path: 'packages/core/src/accounts.ts',
      reader: 'quotaSnapshotPassesPolicy (via failClosedOnUnknownQuota)',
      absent: true,
    },
    {
      path: 'packages/core/src/accounts.ts',
      reader: 'killswitchPassesPolicy (via failClosedOnUnknownQuota)',
      absent: true,
    },
    {
      path: 'packages/opencode/src/index.ts',
      reader: 'getRoutableFallbackAccounts',
      absent: false,
    },
    {
      path: 'packages/opencode/src/index.ts',
      reader:
        'AnthropicAuthPlugin authTransport.fetch main quota backoff check',
      absent: false,
    },
  ],
} as const

export function malformedSettingsText(file: string): string {
  return `Cannot write settings to "${resolve(file)}": the settings file is malformed or contains duplicate keys. Edit the file to fix it before trying again.`
}

export function refusedSettingsWriteText(
  key: SettingsKey,
  file: string,
): string {
  return `Cannot remove setting "${key}" from "${resolve(file)}": a lower level would still supply a value. Edit the settings file to set the value you want.`
}

export function refusedSettingsRecreationText(file: string): string {
  return `Cannot recreate settings file "${resolve(file)}": protection settings are unknown. Edit the settings file to set them before trying again.`
}

export function invalidSettingsWriteText(
  key: SettingsKey,
  file: string,
): string {
  return `Cannot write setting "${key}" to "${resolve(file)}": the existing value is invalid. Edit the settings file to set a valid value.`
}

/**
 * A menu write while this host still checks the settings file against its
 * legacy settings before using it: neither source can take the write yet.
 */
export function settingsCheckPendingText(file?: string): string {
  return `Settings were not changed: ${file ? `the settings file "${resolve(file)}"` : 'the settings file'} is still being checked against this host's settings. Try again shortly.`
}

/**
 * A menu write while this host can't use the settings file until the user
 * fixes it. `problem` says what is wrong in plain words, such as "is empty";
 * it never quotes a value from the file.
 */
export function settingsFileUnusableText(
  problem: string,
  file?: string,
): string {
  return `Settings were not changed: ${file ? `the settings file "${resolve(file)}"` : 'the settings file'} ${problem}. Fix the file to change settings.`
}

/** Only fixed, local text is shown; dependency errors can contain file contents. */
export const SETTINGS_WRITE_FAILURES = {
  'settings-unparseable': {
    outcome: 'refused',
    text: malformedSettingsText,
  },
  'settings-newer-version': {
    outcome: 'refused',
    text: (file: string) =>
      `Cannot write settings to "${resolve(file)}": the file uses a newer settings version. Update the plugin or edit the settings file before trying again.`,
  },
  'settings-invalid-value': {
    outcome: 'refused',
    text: (file: string) =>
      `Cannot write settings to "${resolve(file)}": the requested setting value is invalid. Edit the settings file to set a valid value.`,
  },
  'settings-busy': {
    outcome: 'failed',
    text: (file: string) =>
      `Could not write settings to "${resolve(file)}": the settings file is busy. Try again after the other settings write finishes.`,
  },
  'settings-unavailable': {
    outcome: 'failed',
    text: (file: string) =>
      `Could not write settings to "${resolve(file)}": the settings file is unavailable. Check its folder and permissions before trying again.`,
  },
} as const satisfies Record<
  SettingsRefusalCode,
  { outcome: 'refused' | 'failed'; text: (file: string) => string }
>
