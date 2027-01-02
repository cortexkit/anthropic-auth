import { AsyncLocalStorage } from 'node:async_hooks'
import {
  type CacheKeepDecision,
  decideCacheKeep,
} from '@cortexkit/common-auth/cachekeep'
import type { CacheWarmStopReason } from '@cortexkit/common-auth/routing-accessor'
import { sameAccount } from './account-identity.ts'
import type { AccountSettingsReaderInput, AccountStorage } from './accounts.ts'
import {
  type AnthropicBillingRequest,
  type AnthropicBillingWarming,
  withAnthropicBilling,
} from './billing.ts'
import {
  type CacheKeepFailure,
  type CacheKeepFailureStage,
  CacheKeepPrewarmError,
  classifyCacheKeepFailure,
} from './cachekeep-failure.ts'
import type {
  CacheKeepStopReason,
  CacheKeepTrackedSession,
} from './cachekeep-registry.ts'
import {
  CatalogTrustRefusal,
  requireCatalogTrust,
} from './catalog-trust-guard.ts'
import { signRequestBody, stripBillingLineageFromBody } from './cch.ts'
import { orderClaudeCodeBody } from './claude-code.ts'
import { dumpDirectRequest, dumpResponseArtifact } from './dump.ts'
import {
  hasFallbackCreditInRequest,
  protectFallbackCreditResponse,
  withoutFallbackCredit,
} from './fallback-credit.ts'
import { claudeGatewaySecretValues } from './gateway.ts'
import { CACHE_KEEP_MAX_BODY_BYTES, KeptBody } from './kept-body.ts'
import { logger } from './logger.ts'
import { getClaudeModelCatalogue } from './model-capabilities.ts'
import {
  NativeAccountRefusal,
  type NativeAccountRefusalReason,
  nativeAccountRefusal,
} from './native-account-refusal.ts'
import {
  createProviderErrorResponseScope,
  type ProviderErrorSummary,
  summarizePrewarmProviderError,
} from './provider-error.ts'
import { refusalFallbackReturnMarker } from './refusal-fallback-return-marker.ts'
import { sanitizeClaudeCodeRequestBody } from './server-fallback.ts'
import { stripServerFallbackUsageMarkers } from './server-fallback-usage.ts'
import { sessionCacheActivity } from './session-cache-activity.ts'
import {
  forgetRequestCacheLifetime,
  isSessionCacheWarmStopReason,
  readSessionCachePolicy,
  readSessionToolWait,
  reportSessionCacheTouch,
  reportSessionCacheWarmStopped,
  requestCacheLifetimeMs,
  type SessionCachePolicy,
} from './session-cache-policy.ts'
import type { RefusalFallbackMode } from './settings-definition.ts'
import { readThreeWayBoolean } from './settings-three-way.ts'

export const CLAUDE_CACHE_KEEP_COMMAND_NAME = 'claude-cachekeep'
export const CACHE_KEEP_TTL_MS = 60 * 60_000
// A planned warm needs room for transient retries before the prefix expires.
export const CACHE_KEEP_PREWARM_LEAD_MS = 5 * 60_000

function replayPrewarmLeadMs(ttlMs: number, planned: boolean): number {
  if (planned) return Math.min(CACHE_KEEP_PREWARM_LEAD_MS, ttlMs / 2)
  if (ttlMs === CACHE_KEEP_TTL_MS) return CACHE_KEEP_PREWARM_LEAD_MS
  // Unplanned short-lived prefixes keep their existing 30-second lead.
  return Math.min(30_000, ttlMs / 2)
}
export const CACHE_KEEP_TICK_MS = 60_000
export const CACHE_KEEP_EXTENDED_TTL_BETA = 'extended-cache-ttl-2025-04-11'
export const CACHE_KEEP_MAX_TARGETS = 32
export { CACHE_KEEP_MAX_BODY_BYTES, KeptBody }
export const CACHE_KEEP_PREWARM_TIMEOUT_MS = 30_000
export const CACHE_KEEP_RETRY_BASE_MS = 60_000
export const CACHE_KEEP_RETRY_MAX_MS = 15 * 60_000
export const CACHE_KEEP_RETRY_JITTER_MAX_MS = 30_000
// Cap transient backoff at 20, 40, then 60 seconds so several minute-tick
// attempts fit in the unchanged five-minute lead; reserve the request timeout
// plus five seconds before expiry, and never send after that last-start deadline.
export const CACHE_KEEP_TRANSIENT_RETRY_STEP_MS = 20_000
export const CACHE_KEEP_TRANSIENT_RETRY_MAX_MS = 60_000
export const CACHE_KEEP_EXPIRY_SAFETY_MS = 5_000
const STATUS_TITLE = '## Claude Cache Keep Status'
const ENABLED_TITLE = '## Claude Cache Keep Enabled'
const DISABLED_TITLE = '## Claude Cache Keep Disabled'
const USAGE_TITLE = '## Claude Cache Keep Usage'
const USAGE =
  'Usage: `/claude-cachekeep`, `/claude-cachekeep always`, `/claude-cachekeep off`, or `/claude-cachekeep HH-HH`.'

export type CacheKeepWindow = {
  startHour: number
  endHour: number
}

export type CacheKeepCommandAction =
  | { type: 'status' }
  | { type: 'disable' }
  | { type: 'always' }
  | { type: 'window'; startHour: number; endHour: number }
  | { type: 'usage' }
  | { type: 'subagents'; enabled: boolean }

export type CacheKeepStatus = {
  enabled: boolean
  always?: boolean
  window?: CacheKeepWindow
  trackedSessions?: number
  trackedSessionDetails?: CacheKeepTrackedSession[]
  nextPrewarmAt?: number
  hybridActive?: boolean
}

function padHour(hour: number) {
  return String(hour).padStart(2, '0')
}

export function parseCacheKeepCommandAction(
  input: string,
): CacheKeepCommandAction {
  const trimmed = input.trim()
  if (!trimmed) return { type: 'status' }
  if (trimmed === 'off') return { type: 'disable' }
  if (trimmed === 'always') return { type: 'always' }
  if (trimmed === 'subagents on') return { type: 'subagents', enabled: true }
  if (trimmed === 'subagents off') return { type: 'subagents', enabled: false }

  const match = /^(\d{1,2})-(\d{1,2})$/.exec(trimmed)
  if (!match) return { type: 'usage' }
  const startHour = Number(match[1])
  const endHour = Number(match[2])
  if (
    !Number.isInteger(startHour) ||
    !Number.isInteger(endHour) ||
    startHour < 0 ||
    startHour > 23 ||
    endHour < 0 ||
    endHour > 23 ||
    startHour === endHour
  ) {
    return { type: 'usage' }
  }

  return { type: 'window', startHour, endHour }
}

export function getCacheKeepWindow(
  storage: AccountSettingsReaderInput | null,
): CacheKeepWindow | undefined {
  const startHour = Number(storage?.cacheKeep?.startHour)
  const endHour = Number(storage?.cacheKeep?.endHour)
  if (
    !Number.isInteger(startHour) ||
    !Number.isInteger(endHour) ||
    startHour < 0 ||
    startHour > 23 ||
    endHour < 0 ||
    endHour > 23 ||
    startHour === endHour
  ) {
    return undefined
  }
  return { startHour, endHour }
}

export function isCacheKeepAlways(storage: AccountSettingsReaderInput | null) {
  return (
    storage?.cacheKeep?.enabled === true && storage.cacheKeep.always === true
  )
}

export function isCacheKeepPersistentlyEnabled(
  storage: AccountSettingsReaderInput | null,
) {
  return (
    storage?.cacheKeep?.enabled === true &&
    (isCacheKeepAlways(storage) || !!getCacheKeepWindow(storage))
  )
}

export function isCacheKeepHybridActive(
  storage: AccountSettingsReaderInput | null,
) {
  return (
    isCacheKeepPersistentlyEnabled(storage) &&
    readThreeWayBoolean(storage?.claudeCache?.enabled, false) &&
    storage?.claudeCache?.mode === 'hybrid'
  )
}

export function isWithinCacheKeepWindow(
  window: CacheKeepWindow | undefined,
  now = new Date(),
) {
  if (!window) return false
  const hour = now.getHours()
  if (window.startHour < window.endHour) {
    return hour >= window.startHour && hour < window.endHour
  }
  return hour >= window.startHour || hour < window.endHour
}

export function isCacheKeepActiveNow(
  storage: AccountStorage | null,
  now = new Date(),
) {
  if (storage?.cacheKeep?.enabled !== true) return false
  return (
    isCacheKeepAlways(storage) ||
    isWithinCacheKeepWindow(getCacheKeepWindow(storage), now)
  )
}

export function localDayKey(now = new Date()) {
  return `${now.getFullYear()}-${padHour(now.getMonth() + 1)}-${padHour(now.getDate())}`
}

function localWindowKey(window: CacheKeepWindow | undefined, now = new Date()) {
  if (
    window &&
    window.startHour > window.endHour &&
    now.getHours() < window.endHour
  ) {
    const previous = new Date(now)
    previous.setDate(previous.getDate() - 1)
    return localDayKey(previous)
  }
  return localDayKey(now)
}

function cacheKeepPeriodKey(
  storage: AccountStorage | null,
  window: CacheKeepWindow | undefined,
  now = new Date(),
) {
  return isCacheKeepAlways(storage) ? 'always' : localWindowKey(window, now)
}

export function buildCacheKeepStatusSummary(status: CacheKeepStatus) {
  const schedule = status.always
    ? 'always (while this process is running)'
    : status.window
      ? `${padHour(status.window.startHour)}-${padHour(status.window.endHour)}`
      : 'not configured'
  const lines = [
    `Cache keep: ${status.enabled ? 'enabled' : 'disabled'}`,
    `Schedule: ${schedule}`,
    'Mode requirement: `/claude-cache mode hybrid` must be active.',
  ]
  if (typeof status.hybridActive === 'boolean') {
    lines.push(`Hybrid active: ${status.hybridActive ? 'yes' : 'no'}`)
  }
  if (typeof status.trackedSessions === 'number') {
    lines.push(`Tracked sessions: ${status.trackedSessions}`)
  }
  if (status.trackedSessionDetails?.length) {
    lines.push('Sessions:')
    for (const session of status.trackedSessionDetails) {
      lines.push(`- ${session.id}`)
    }
  }
  if (status.nextPrewarmAt) {
    lines.push(
      `Next prewarm: ${new Date(status.nextPrewarmAt).toLocaleString()}`,
    )
  }
  return lines.join('\n')
}

export function executeCacheKeepCommand(input: {
  argumentsText: string
  enabled?: boolean
  always?: boolean
  window?: CacheKeepWindow
  trackedSessions?: number
  trackedSessionDetails?: CacheKeepTrackedSession[]
  nextPrewarmAt?: number
  hybridActive?: boolean
}) {
  const action = parseCacheKeepCommandAction(input.argumentsText)
  const status = {
    enabled: input.enabled ?? false,
    always: input.always,
    window: input.window,
    trackedSessions: input.trackedSessions,
    trackedSessionDetails: input.trackedSessionDetails,
    nextPrewarmAt: input.nextPrewarmAt,
    hybridActive: input.hybridActive,
  }

  if (action.type === 'status') {
    return [STATUS_TITLE, '', buildCacheKeepStatusSummary(status)].join('\n')
  }

  if (action.type === 'disable') {
    return [
      DISABLED_TITLE,
      '',
      buildCacheKeepStatusSummary({ ...status, enabled: false }),
    ].join('\n')
  }

  if (action.type === 'always') {
    return [
      ENABLED_TITLE,
      '',
      buildCacheKeepStatusSummary({
        ...status,
        enabled: true,
        always: true,
        window: undefined,
      }),
    ].join('\n')
  }

  if (action.type === 'window') {
    return [
      ENABLED_TITLE,
      '',
      buildCacheKeepStatusSummary({
        ...status,
        enabled: true,
        always: false,
        window: { startHour: action.startHour, endHour: action.endHour },
      }),
    ].join('\n')
  }

  if (action.type === 'subagents') {
    return [
      STATUS_TITLE,
      '',
      buildCacheKeepStatusSummary(status),
      '',
      `Subagent tracking: ${action.enabled ? 'enabled' : 'disabled'}`,
    ].join('\n')
  }

  return [USAGE_TITLE, '', USAGE, '', buildCacheKeepStatusSummary(status)].join(
    '\n',
  )
}

function hasExplicitCacheControl(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(hasExplicitCacheControl)
  const record = value as Record<string, unknown>
  const cacheControl = record.cache_control
  if (
    cacheControl &&
    typeof cacheControl === 'object' &&
    (cacheControl as Record<string, unknown>).type === 'ephemeral'
  ) {
    return true
  }
  return Object.values(record).some(hasExplicitCacheControl)
}

export async function buildCacheKeepPrewarmBody(
  bodyText: string,
  options: {
    refusalFallbackMode?: RefusalFallbackMode
  } = {},
): Promise<{ ok: true; bodyText: string } | { ok: false; reason: string }> {
  let body: Record<string, unknown>
  try {
    body = JSON.parse(bodyText) as Record<string, unknown>
  } catch {
    return { ok: false, reason: 'body is not valid JSON' }
  }

  if (isRecord(body.thread) && body.thread.type === 'continue')
    return {
      ok: false,
      reason: 'a thread continuation is not a full cache prefix',
    }

  // Keep-warm refreshes the cache without advancing the conversation's previous-message ID.
  delete body.diagnostics
  delete body.fallback_credit_token
  if (!hasExplicitCacheControl(body)) {
    return { ok: false, reason: 'body has no explicit cache breakpoints' }
  }

  const warm = structuredClone(body) as Record<string, unknown>
  const mode = options.refusalFallbackMode ?? 'server'
  if (mode === 'server') stripServerFallbackUsageMarkers(warm)
  sanitizeClaudeCodeRequestBody(warm, mode)
  delete warm.thread
  stripBillingLineageFromBody(warm)
  warm.max_tokens = 0
  delete warm.stream

  const thinking = warm.thinking as Record<string, unknown> | undefined
  if (thinking?.type === 'enabled') delete warm.thinking

  const outputConfig = warm.output_config as Record<string, unknown> | undefined
  if (outputConfig?.format) delete warm.output_config

  const toolChoice = warm.tool_choice as Record<string, unknown> | undefined
  if (toolChoice?.type === 'tool' || toolChoice?.type === 'any') {
    delete warm.tool_choice
  }

  const signedBodyText = await signRequestBody(
    JSON.stringify(orderClaudeCodeBody(warm, { isOAuth: true })),
  )
  return { ok: true, bodyText: signedBodyText }
}

export type CacheKeepPolicyState = {
  ownerSessionId: string
  planned: boolean
  /** Last Thalamus policy, used on restart until its routing bridge can read the session again. */
  policy?: SessionCachePolicy
  lastRealRequestAt: number
  lastWarmAt?: number
  warmsSinceLastRealRequest: number
  /** Micro-USD: per-million-token catalogue rate multiplied by prefix tokens. */
  warmCostSoFar: number
  /** Admitted cost durably reserved for dispatches whose result is not saved yet. */
  pendingWarmCost?: number
  prefixTokens?: number
  inputTokens?: number
  hasWarmed: boolean
  /** A restored local hours-window record lacks the accepted real-request baseline. */
  needsRealRequest?: boolean
}

export type CacheKeepTarget = {
  id: string
  url: string
  headers: Record<string, string>
  body: KeptBody
  bodyBytes: number
  modelId?: string
  requestTtlMs: number
  cacheExpiresAt: number
  nextPrewarmAt: number
  consecutiveFailures: number
  dayKey: string
  oauthAccountId?: string
  oauthAccountIdentity?: string
  /** Host-owned facts carried with this target, never interpreted or persisted by Core. */
  hostMetadata?: Readonly<Record<string, unknown>>
  accountStoragePath?: string
  isSubagent: boolean
  policyState?: CacheKeepPolicyState
} & Pick<CacheKeepTrackedSession, 'ttlMs' | 'lastTouchAt' | 'lastTouchKind'>

// Authorization and billing can inspect the wire body of the active warm.
type CacheKeepPreparedTarget = CacheKeepTarget & { bodyText: string }

function parseKeptRequest(text: string): Record<string, unknown> | undefined {
  try {
    const body: unknown = JSON.parse(text)
    if (isRecord(body)) return body
  } catch {}
}

function releaseTargetBody(target: CacheKeepTarget) {
  const text = target.body.unsealedText()
  if (text !== undefined) forgetRequestCacheLifetime(text)
  target.body.beforeDrop()
  target.body.release()
}

type AcceptedCacheUsage = {
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  input_tokens?: number
}

function updateAcceptedUsage(
  target: CacheKeepTarget,
  usage: AcceptedCacheUsage,
): boolean {
  const state = target.policyState
  if (
    !state ||
    (usage.cache_read_input_tokens === undefined &&
      usage.cache_creation_input_tokens === undefined)
  )
    return false
  const read = usage.cache_read_input_tokens ?? 0
  const write = usage.cache_creation_input_tokens ?? 0
  const uncached = usage.input_tokens ?? 0
  if (![read, write, uncached].every((n) => Number.isFinite(n) && n >= 0))
    return false
  const prefix = read + write
  const input = prefix + uncached
  if (state.prefixTokens === prefix && state.inputTokens === input) return false
  state.prefixTokens = prefix
  state.inputTokens = input
  return true
}

function sessionMetadata(target: CacheKeepTarget): CacheKeepTrackedSession {
  return {
    id: target.id,
    cacheExpiresAt: target.cacheExpiresAt,
    nextPrewarmAt: target.nextPrewarmAt,
    ...(target.ttlMs !== undefined && { ttlMs: target.ttlMs }),
    ...(target.lastTouchAt !== undefined && {
      lastTouchAt: target.lastTouchAt,
    }),
    ...(target.lastTouchKind !== undefined && {
      lastTouchKind: target.lastTouchKind,
    }),
  }
}

function stopReason(reason: string): CacheKeepStopReason {
  switch (reason) {
    case 'budget':
    case 'count':
      return 'evicted'
    case 'schedule-period-ended':
      return 'schedule'
    case 'retry-window-ended':
    case 'deadline-missed':
      return 'retries-exhausted'
    case 'cachekeep-hybrid-inactive':
      return 'disabled'
    case 'routing-moved':
      return 'routing-moved'
    default:
      return 'policy-refused'
  }
}

function reportStopReason(reason: string): CacheWarmStopReason {
  if (isSessionCacheWarmStopReason(reason)) return reason
  switch (reason) {
    case 'schedule':
    case 'schedule-period-ended':
      return 'outside-hours'
    case 'stopped':
    case 'session-forgotten':
      return 'session-ended'
    case 'retry-window-ended':
    case 'retries-exhausted':
    case 'expired':
      return 'deadline-missed'
    case 'idle':
      // The idle bound for unpriced automatic warming acts as its cost limit.
      return 'cost-cap'
    default:
      return 'unsupported'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export type CacheKeepPrewarmAttempt = {
  id: number
  /** Shared by the prepared body and its authorization headers. */
  refusalFallbackMode?: RefusalFallbackMode
  /** One deadline covers credential authorization and the HTTP attempt. */
  signal?: AbortSignal
  /** Buffered host senders call this as soon as the physical response headers arrive. */
  onResponseHeaders?: () => void
  /** Native senders reserve after authorization, using the request already read for this warm. */
  reserveDispatch?: <T>(
    dispatch: () => Promise<T>,
    signal: AbortSignal,
  ) => Promise<T>
}

function cacheKeepRetryDelayMs(targetId: string, failureCount: number) {
  const exponential = Math.min(
    CACHE_KEEP_RETRY_MAX_MS,
    CACHE_KEEP_RETRY_BASE_MS * 2 ** Math.min(Math.max(failureCount - 1, 0), 8),
  )
  let hash = 2_166_136_261
  for (const character of `${targetId}:${failureCount}`) {
    hash ^= character.charCodeAt(0)
    hash = Math.imul(hash, 16_777_619)
  }
  const jitter =
    (hash >>> 0) %
    (Math.min(CACHE_KEEP_RETRY_JITTER_MAX_MS, exponential / 4) + 1)
  return exponential + jitter
}

/**
 * Credentials one prewarm send actually carried: the whole authorization
 * value, its token without the `Bearer` scheme, and any x-api-key. Read from
 * the headers handed to that send, so a rotated replay is scrubbed with its
 * own credential rather than an earlier or later one.
 */
function cacheKeepSentCredentials(headers: Headers): string[] {
  const credentials: string[] = []
  const authorization = headers.get('authorization')
  if (authorization) {
    credentials.push(authorization)
    const token = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim()
    if (token) credentials.push(token)
  }
  const apiKey = headers.get('x-api-key')
  if (apiKey) credentials.push(apiKey)
  // The host's fetch may send the warm to the user's gateway with its own
  // headers, which are added after these headers; a gateway error may echo
  // them, so every configured gateway header value is redacted too.
  credentials.push(...claudeGatewaySecretValues())
  return credentials
}

export type CacheKeepPrewarmResult =
  | {
      ok: true
      refused?: false
      ttlMs?: number
      usage?: {
        input_tokens?: number
        cache_creation_input_tokens?: number
        cache_read_input_tokens?: number
      }
    }
  | {
      ok: false
      refused?: false
      reason: string
      refusal?: NativeAccountRefusalReason
      status?: number
      transient?: true
      /** Eligibility changed while queued; keep the target without sending. */
      skipped?: true
      provider_error?: ProviderErrorSummary['provider_error']
      stage?: CacheKeepFailure['stage']
      class?: CacheKeepFailure['class']
    }
  | {
      /** The warm was refused before any send; the target is removed. */
      ok: false
      refused: true
      reason: string
      status?: undefined
      transient?: undefined
      provider_error?: undefined
    }

export type CacheKeepPrewarmValidation =
  { ok: true } | { ok: false; reason: string }

// common-auth/cachekeep's default maxIdleWarmMs and maxSubagentIdleMs.
const PLANNED_UNPRICED_MAIN_IDLE_MS = 60 * 60_000
const PLANNED_UNPRICED_SUBAGENT_IDLE_MS = 30 * 60_000
/** Bounds the per-session warming records kept for billing reports. */
const WARMING_RECORD_LIMIT = 4096

export class CacheKeepWarmRefusal extends Error {
  constructor(readonly reason: string) {
    super('CacheKeep policy refused')
  }
}

/** False means the warm count could not be stored, not that a peer owns it. */
export type CacheKeepWarmReservation =
  boolean | 'not-owner' | 'ownership-unverified'

const CACHE_KEEP_WARM_WAIT = Symbol.for(
  'cortexkit.anthropic-auth.cachekeep.wait',
)
export class CacheKeepWarmWait extends Error {
  readonly [CACHE_KEEP_WARM_WAIT] = true
}

/** Preserve nonterminal waits across independently loaded host/Core bundles. */
export function isCacheKeepWarmWait(
  error: unknown,
): error is CacheKeepWarmWait {
  try {
    return (
      typeof error === 'object' &&
      error !== null &&
      Object.getOwnPropertyDescriptor(error, CACHE_KEEP_WARM_WAIT)?.value ===
        true
    )
  } catch {
    return false
  }
}

export interface CacheKeepRealTurn {
  readonly active: boolean
  /** Exclude warms once a tentative turn is about to send to the kept model. */
  excludeWarms(): void
  /** Keep ownership, but allow warms while the turn uses another model. */
  allowWarms(): void
  track(
    input: Parameters<CacheKeepManager['track']>[0],
  ): ReturnType<CacheKeepManager['track']>
  /** Use retireTentative when planning returns to the requested model but no send excludes warms. */
  finish(options?: { retireTentative?: boolean }): void
  /** Release a host being paused without terminally ending its retained target. */
  pause(): void
  /** Release a turn that answered locally, restoring its predecessor if still latest. */
  withdraw(): void
}

interface CacheKeepTurnLink {
  previous: number | undefined
  successors: number
  withdrawn?: boolean
  retryExclusion?: () => void
}

const realTurnContext = new AsyncLocalStorage<CacheKeepRealTurn | undefined>()
export const currentCacheKeepRealTurn = () => realTurnContext.getStore()
export function withCacheKeepRealTurn<T>(
  turn: CacheKeepRealTurn | undefined,
  run: () => T,
): T {
  return realTurnContext.run(turn, run)
}

/**
 * Whether a warm-up kept for `saved` belongs to the login `current`. Hosts keep
 * either the account id or a JSON key of source, account id and credential. A
 * vault login keeps its credential when the vault starts to list its account
 * under a longer id.
 */
export function cacheKeepAccountMatches(
  saved: string | undefined,
  current: string | undefined,
): boolean {
  if (saved === current) return true
  if (!saved || !current) return false
  const parts = (key: string): unknown[] | undefined => {
    if (!key.startsWith('[')) return undefined
    try {
      const value: unknown = JSON.parse(key)
      return Array.isArray(value) ? value : undefined
    } catch {
      return undefined
    }
  }
  const left = parts(saved)
  const right = parts(current)
  if (!left && !right) return sameAccount(saved, current)
  return (
    left?.[0] === 'vault' &&
    left.length === right?.length &&
    typeof left[1] === 'string' &&
    typeof right[1] === 'string' &&
    typeof left[2] === 'string' &&
    sameAccount(left[1], right[1]) &&
    left.every((part, index) => index === 1 || part === right[index])
  )
}

export class CacheKeepManager {
  private readonly targets = new Map<string, CacheKeepTarget>()
  // Standalone warms are not retained targets. Their object identity fences
  // callbacks when a real request, newer warm or explicit stop supersedes them.
  private readonly immediateTargets = new Map<string, CacheKeepTarget>()
  // Only the body-free public projection survives when warming stops.
  private readonly stoppedSessions = new Map<string, CacheKeepTrackedSession>()
  // Why a session has no live target, for billing reports: the reason its
  // warming last stopped, or `undefined` when its settings kept warming off.
  // Latest event wins; a newly tracked target clears the record.
  private readonly warmingRecords = new Map<
    string,
    { stopReason?: CacheWarmStopReason | 'deadline-missed' }
  >()
  private timer: ReturnType<typeof setInterval> | null = null
  private dueTimer: ReturnType<typeof setTimeout> | null = null
  private tickPromise: Promise<void> | null = null
  private lifetime = 0
  private schedulerGeneration = 0
  private nextRealTurn = 0
  private readonly realTurns = new Map<
    string,
    {
      latest: number | undefined
      pending: number
      leases: Set<{ id: number; expiresAt: number; expire: () => void }>
      links: Map<number, CacheKeepTurnLink>
    }
  >()
  private readonly turnTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly ticks = new Set<Promise<void>>()
  private readonly warmRuns = new Set<Promise<CacheKeepPrewarmResult>>()
  private readonly warmControllers = new Map<
    AbortController,
    { targetId: string; sessionId: string }
  >()
  private nextPrewarmAttemptId = 0
  private readonly reportedStops = new WeakSet<CacheKeepPolicyState>()
  private readonly restoredTargets = new WeakSet<object>()
  private readonly restoringPolicies = new WeakSet<CacheKeepPolicyState>()
  private readonly toolWaitBudgetSince = new WeakMap<
    CacheKeepPolicyState,
    number
  >()
  private readonly lastRoundActivityAt = new WeakMap<CacheKeepTarget, number>()
  private readonly sessionWarms = new Map<
    string,
    Promise<CacheKeepPrewarmResult>
  >()
  private readonly admittedWarmCosts = new WeakMap<
    CacheKeepPolicyState,
    number
  >()

  constructor(
    private readonly options: {
      loadStorage: () => Promise<AccountStorage | null>
      /** Memory-only settings projection; omitted by hosts that still use legacy settings. */
      resolveSettings?: (
        storage: AccountStorage,
        model?: string,
      ) => AccountStorage
      refusalFallbackMode?: () => RefusalFallbackMode
      fetchImpl?: typeof fetch
      /**
       * The fetch for one target's warm, when it depends on the target (for
       * example the gateway of the target's own runtime). Wins over fetchImpl.
       */
      fetchForTarget?: (
        target: Readonly<CacheKeepTarget>,
        attempt: CacheKeepPrewarmAttempt,
      ) => typeof fetch
      billingRequest?: (
        target: CacheKeepPreparedTarget,
        attempt: CacheKeepPrewarmAttempt,
      ) => AnthropicBillingRequest | undefined
      now?: () => number
      /**
       * Names the keeper on each prewarm timing line, so a warm can be traced
       * to the plugin copy that sent it when several share one process.
       */
      prewarmTimingKeeperId?: string
      prewarmTimeoutMs?: number
      setIntervalImpl?: typeof globalThis.setInterval
      clearIntervalImpl?: typeof globalThis.clearInterval
      setTimeoutImpl?: typeof globalThis.setTimeout
      clearTimeoutImpl?: typeof globalThis.clearTimeout
      prepareHeaders?: (
        headers: Headers,
        target: CacheKeepPreparedTarget,
        attempt: CacheKeepPrewarmAttempt,
        /** Check the original target after waiting; `target` carries the rewritten body. */
        isTargetCurrent: () => boolean,
      ) => Promise<Headers | undefined> | Headers | undefined
      /** Pure in-memory route lookup; an unknown answer keeps the target. */
      peekRoutingAccount?: (
        target: Readonly<CacheKeepTarget>,
        route: { sessionId: string; modelId?: string },
      ) => string | undefined
      /** Optionally reauthorize a replayable prewarm after a genuine 401.
       * Return headers only for a verified newer version of the same account;
       * onResponse observes only the final physical attempt. */
      retryOnUnauthorized?: (input: {
        target: CacheKeepPreparedTarget
        headers: Headers
        bodyText: string
        attempt: CacheKeepPrewarmAttempt
      }) => Promise<Headers | undefined> | Headers | undefined
      onTrackedSessionsChanged?: (
        sessions: readonly CacheKeepTrackedSession[],
      ) => Promise<void> | void
      /** Hosts may mirror targets without delaying a live request on storage I/O. */
      onTargetChanged?: (target: Readonly<CacheKeepTarget>) => void
      onTargetRemoved?: (id: string, target: Readonly<CacheKeepTarget>) => void
      /** Called after the session's last real turn and its cleanup settle. */
      onRealTurnsSettled?: (id: string) => void
      /** Commit before physical send. Reuse the unmodified text of target.body when provided. */
      reserveWarm?: (
        target: Readonly<CacheKeepTarget>,
        originalBodyText?: string,
      ) => Promise<CacheKeepWarmReservation>
      /** Persist a known failed dispatch so restore need not charge its cost. */
      settleWarm?: (
        target: Readonly<CacheKeepTarget>,
        originalBodyText?: string,
      ) => Promise<CacheKeepWarmReservation>
      /** Native hosts authorize asynchronously inside fetchImpl and reserve there. */
      deferWarmReservation?: boolean
      /** A native host may rewrite the final physical warm after fetchImpl starts. */
      responseTtlMs?: (response: Response) => number | undefined
      prepareBody?: (
        bodyText: string,
        target: CacheKeepTarget,
      ) => string | Promise<string>
      /**
       * Veto a prewarm after its body is built but before anything is
       * sent. A refusal removes the target without sending. Throwing also
       * refuses, so a failing check can never send a mismatched warm.
       */
      validatePrewarm?: (input: {
        target: CacheKeepTarget
        warmBodyText: string
      }) => CacheKeepPrewarmValidation | Promise<CacheKeepPrewarmValidation>
      onResponseHeaders?: (input: {
        bodyText: string
        status: number
        headers: Headers
        attempt: CacheKeepPrewarmAttempt
      }) => void
      onResponse?: (input: {
        target: CacheKeepTarget
        bodyText: string
        status: number
        data: unknown
        receivedAt: number
        attempt: CacheKeepPrewarmAttempt
      }) => void | Promise<void>
      onComplete?: (input: {
        target: CacheKeepTarget
        attempt: CacheKeepPrewarmAttempt
      }) => void | Promise<void>
    },
  ) {}

  start() {
    if (this.timer) return
    logger.debug('cachekeep', 'started')
    this.timer = (this.options.setIntervalImpl ?? globalThis.setInterval)(
      () => {
        // The caught value can carry provider or peer text, so only the fixed
        // stage name is logged.
        return this.tick().catch(() => {
          logger.warn('cachekeep', 'tick failed')
        })
      },
      CACHE_KEEP_TICK_MS,
    )
    if ('unref' in this.timer) this.timer.unref()
    this.scheduleDueTimer()
  }

  stop() {
    // Keep the targets, but cancel work waiting to authorize, dispatch or retry
    // before a later host resumes this scheduler.
    this.schedulerGeneration++
    this.tickPromise = null
    this.immediateTargets.clear()
    if (this.dueTimer) {
      ;(this.options.clearTimeoutImpl ?? clearTimeout)(this.dueTimer)
      this.dueTimer = null
    }
    if (!this.timer) return
    logger.debug('cachekeep', 'stopped')
    const clearIntervalImpl =
      this.options.clearIntervalImpl ?? globalThis.clearInterval
    clearIntervalImpl(this.timer)
    this.timer = null
  }

  /** Release a closed host lifetime without retiring its saved restart records. */
  dispose() {
    this.lifetime++
    this.stop()
    this.abortWarms()
    for (const timer of this.turnTimers) {
      try {
        ;(this.options.clearTimeoutImpl ?? clearTimeout)(timer)
      } catch {}
    }
    this.turnTimers.clear()
    for (const turns of this.realTurns.values()) turns.links.clear()
    this.realTurns.clear()
    for (const target of this.targets.values()) releaseTargetBody(target)
    this.targets.clear()
    this.immediateTargets.clear()
    this.stoppedSessions.clear()
    this.warmingRecords.clear()
    this.sessionWarms.clear()
    this.tickPromise = null
    return this.drain()
  }

  abortWarms() {
    for (const controller of this.warmControllers.keys()) controller.abort()
  }

  /** Join current work without waiting for a successor host's later sends. */
  async drain() {
    await Promise.allSettled([...this.ticks, ...this.warmRuns])
  }

  /** A request owns its busy lease; an older completion cannot retire a newer turn. */
  beginRealTurn(
    sessionId: string,
    { deferWarmExclusion = false } = {},
  ): CacheKeepRealTurn {
    let active = true
    let busy = false
    let everExcludedWarms = !deferWarmExclusion
    let leaseExpired = false
    let tracked = false
    const lifetime = this.lifetime
    const id = ++this.nextRealTurn
    let now = Date.now()
    try {
      now = this.options.now?.() ?? now
    } catch {}
    const targetExpiry = () => {
      const primary = this.targets.get(sessionId)
      if (primary) return primary.cacheExpiresAt
      const ownerExpiry = Math.min(
        ...[...this.targets.values()]
          .filter((target) => target.policyState?.ownerSessionId === sessionId)
          .map((target) => target.cacheExpiresAt),
      )
      return Number.isFinite(ownerExpiry) ? ownerExpiry : undefined
    }
    const turns = this.realTurns.get(sessionId) ?? {
      latest: undefined,
      pending: 0,
      leases: new Set<{ id: number; expiresAt: number; expire: () => void }>(),
      links: new Map<number, CacheKeepTurnLink>(),
    }
    const link: CacheKeepTurnLink = { previous: turns.latest, successors: 0 }
    const predecessor =
      link.previous === undefined ? undefined : turns.links.get(link.previous)
    if (predecessor) predecessor.successors++
    turns.links.set(id, link)
    turns.latest = id
    turns.pending++
    this.realTurns.set(sessionId, turns)
    let timer: ReturnType<typeof setTimeout> | undefined
    const currentTime = () => {
      try {
        return this.options.now?.() ?? Date.now()
      } catch {
        return Date.now()
      }
    }
    const clearTimer = () => {
      if (timer) {
        this.turnTimers.delete(timer)
        try {
          ;(this.options.clearTimeoutImpl ?? clearTimeout)(timer)
        } catch {}
        timer = undefined
      }
    }
    const releaseBusy = () => {
      if (!busy) return
      busy = false
      turns.leases.delete(record)
    }
    const releaseLink = () => {
      // Keep withdrawn links only while a successor can still follow them.
      // A normally settled turn's ID is already a valid stopping point.
      let cursor = id
      let released = link
      while (!released.withdrawn || released.successors === 0) {
        turns.links.delete(cursor)
        if (released.previous === undefined) break
        cursor = released.previous
        const predecessor = turns.links.get(cursor)
        if (!predecessor) break
        predecessor.successors--
        if (!predecessor.withdrawn) break
        released = predecessor
      }
    }
    const release = (silent = false, retireTentative = false) => {
      if (!active) return
      active = false
      delete link.retryExclusion
      releaseLink()
      releaseBusy()
      clearTimer()
      turns.pending--
      try {
        if (
          !silent &&
          (everExcludedWarms || retireTentative) &&
          lifetime === this.lifetime &&
          turns.latest === id &&
          currentTime() < record.expiresAt + CACHE_KEEP_TTL_MS
        )
          this.finishSessionTargets(
            sessionId,
            tracked ? this.targets.get(sessionId) : undefined,
          )
      } catch {
      } finally {
        if (turns.pending === 0 && this.realTurns.get(sessionId) === turns) {
          this.realTurns.delete(sessionId)
          try {
            this.options.onRealTurnsSettled?.(sessionId)
          } catch {}
        }
        try {
          if (lifetime === this.lifetime) this.scheduleDueTimer()
        } catch {}
      }
    }
    // Busy ownership expires with the old cache. Response authority lasts one
    // more cache lifetime, so a legitimate late response can still replace it.
    const record = {
      id,
      expiresAt: targetExpiry() ?? now + CACHE_KEEP_TTL_MS,
      expire: () => {
        if (!active || lifetime !== this.lifetime) {
          release(true)
          return
        }
        if (leaseExpired) return
        leaseExpired = true
        releaseBusy()
        clearTimer()
        const remaining = record.expiresAt + CACHE_KEEP_TTL_MS - currentTime()
        if (remaining <= 0) release(true)
        else {
          try {
            timer = (this.options.setTimeoutImpl ?? setTimeout)(
              () => release(true),
              remaining,
            )
            timer.unref?.()
            this.turnTimers.add(timer)
            if (lifetime === this.lifetime) this.scheduleDueTimer()
          } catch {}
        }
      },
    }
    const armExpiry = (now: number) => {
      timer = (this.options.setTimeoutImpl ?? setTimeout)(
        record.expire,
        Math.max(0, record.expiresAt - now),
      )
      timer.unref?.()
      this.turnTimers.add(timer)
    }
    const excludeWarms = () => {
      delete link.retryExclusion
      const now = currentTime()
      if (
        !active ||
        busy ||
        lifetime !== this.lifetime ||
        now >= record.expiresAt + CACHE_KEEP_TTL_MS
      )
        return
      if (turns.latest !== id) {
        // A local reply can restore this send's authority after it has already
        // asked to block warms. Retry only when the send becomes latest again.
        link.retryExclusion = excludeWarms
        return
      }
      // A warm allowed during fallback may have renewed the same kept cache.
      // Use its current deadline without reviving a superseded or ended turn.
      const expiresAt = targetExpiry() ?? record.expiresAt
      if (now >= expiresAt) return
      if (leaseExpired || expiresAt !== record.expiresAt) {
        clearTimer()
        leaseExpired = false
        record.expiresAt = expiresAt
        try {
          armExpiry(now)
        } catch {}
      }
      busy = true
      everExcludedWarms = true
      turns.leases.add(record)
      this.abortSessionWarms(sessionId)
      try {
        this.scheduleDueTimer()
      } catch {}
    }
    try {
      armExpiry(now)
      if (!deferWarmExclusion) excludeWarms()
    } catch {}
    const thisManager = this
    return {
      get active() {
        try {
          return (
            active &&
            !leaseExpired &&
            lifetime === thisManager.lifetime &&
            (thisManager.options.now?.() ?? Date.now()) < record.expiresAt
          )
        } catch {
          return false
        }
      },
      excludeWarms,
      allowWarms: () => {
        delete link.retryExclusion
        if (!busy) return
        releaseBusy()
        try {
          this.scheduleDueTimer()
        } catch {}
      },
      track: (input) => {
        if (turns.latest !== id) {
          release()
          return { tracked: false, reason: 'superseded real turn' }
        }
        if (
          !active ||
          lifetime !== this.lifetime ||
          currentTime() >= record.expiresAt + CACHE_KEEP_TTL_MS
        ) {
          release(true)
          return { tracked: false, reason: 'real turn ended' }
        }
        try {
          const result = this.track({ ...input, sessionId })
          tracked = result.tracked
          return result
        } catch {
          return { tracked: false, reason: 'real turn tracking failed' }
        } finally {
          release()
        }
      },
      finish: ({ retireTentative = false } = {}) =>
        release(false, retireTentative),
      pause: () => release(true),
      withdraw: () => {
        if (!active) return
        link.withdrawn = true
        let restored: CacheKeepTurnLink | undefined
        if (turns.latest === id) {
          let previous = link.previous
          while (previous !== undefined) {
            const predecessor = turns.links.get(previous)
            if (!predecessor?.withdrawn) {
              restored = predecessor
              break
            }
            previous = predecessor.previous
          }
          turns.latest = previous
        }
        release(true)
        restored?.retryExclusion?.()
      },
    }
  }

  /** Includes late responses that can still track or retire a restart target. */
  hasRealTurn(sessionId: string) {
    return this.realTurns.has(sessionId)
  }

  private realTurnBusy(sessionId: string) {
    const turns = this.realTurns.get(sessionId)
    if (!turns) return false
    let now = Date.now()
    try {
      now = this.options.now?.() ?? now
    } catch {}
    return [...turns.leases].some((turn) => turn.expiresAt > now)
  }

  stats(
    window?: CacheKeepWindow,
    now = this.options.now?.() ?? Date.now(),
    always = false,
  ) {
    const today = always ? 'always' : localWindowKey(window, new Date(now))
    const targets = [...this.targets.values()].filter(
      (target) => target.dayKey === today,
    )
    const nextPrewarmAt = targets.length
      ? Math.min(...targets.map((target) => target.nextPrewarmAt))
      : undefined
    return { trackedSessions: targets.length, nextPrewarmAt }
  }

  trackedSessions(): CacheKeepTrackedSession[] {
    return [...this.targets.values()]
      .map((target) => ({
        id: target.id,
        cacheExpiresAt: target.cacheExpiresAt,
        nextPrewarmAt: target.nextPrewarmAt,
      }))
      .sort((left, right) => left.id.localeCompare(right.id))
  }

  registrySessions(): CacheKeepTrackedSession[] {
    const now = this.options.now?.() ?? Date.now()
    for (const [id, session] of this.stoppedSessions)
      if (session.cacheExpiresAt <= now) this.stoppedSessions.delete(id)
    return [
      ...this.stoppedSessions.values(),
      ...[...this.targets.values()].map(sessionMetadata),
    ].sort((left, right) => left.id.localeCompare(right.id))
  }

  trackedOAuthRoute(
    sessionId: string,
  ): { oauthAccountId?: string } | undefined {
    const target = this.targets.get(sessionId)
    return target ? { oauthAccountId: target.oauthAccountId } : undefined
  }

  /**
   * The last request actually sent for a session, with a copy of the headers.
   * The body holder is shared; callers don't keep an extra copy of the bytes.
   */
  trackedRequest(id: string):
    | {
        body: KeptBody
        modelId?: string
        url: string
        headers: Record<string, string>
        oauthAccountId?: string
        oauthAccountIdentity?: string
        isSubagent: boolean
        cacheExpiresAt: number
      }
    | undefined {
    const target = this.targets.get(id)
    if (!target) return undefined
    return {
      body: target.body,
      ...(target.modelId !== undefined && { modelId: target.modelId }),
      url: target.url,
      headers: { ...target.headers },
      ...(target.oauthAccountId !== undefined && {
        oauthAccountId: target.oauthAccountId,
      }),
      ...(target.oauthAccountIdentity !== undefined && {
        oauthAccountIdentity: target.oauthAccountIdentity,
      }),
      isSubagent: target.isSubagent,
      cacheExpiresAt: target.cacheExpiresAt,
    }
  }

  trackedReturnMarker(id: string) {
    const target = this.targets.get(id)
    if (!target) return undefined
    const text = target.body.unsealedText()
    if (text === undefined) return undefined
    const parsed = parseKeptRequest(text)
    return parsed && refusalFallbackReturnMarker(parsed)
  }

  async prepareTrackedReturnMarker(id: string, isCurrent?: () => boolean) {
    const target = this.targets.get(id)
    if (!target) return undefined
    const { body } = target
    try {
      const text = await body.text()
      if (this.targets.get(id)?.body !== body || isCurrent?.() === false)
        return undefined
      const parsed = parseKeptRequest(text)
      const marker = parsed && refusalFallbackReturnMarker(parsed)
      return marker && { body, marker }
    } catch {
      // A retired request may no longer be readable for the return marker.
      return undefined
    }
  }

  /**
   * Stop warming a session without logging: the caller owns the reason
   * (a finished recovery round, a model change, a cleared session) and
   * logs it where the decision is made. Returns whether a target existed.
   */
  untrack(
    id: string,
    reason: CacheKeepStopReason = 'session-forgotten',
  ): boolean {
    this.immediateTargets.delete(id)
    const target = this.targets.get(id)
    if (target) {
      const now = this.options.now?.() ?? Date.now()
      this.reportStop(target, reason, now)
      this.retainStopped(target, reason, now)
      this.targets.delete(id)
    }
    for (const [controller, { targetId }] of this.warmControllers)
      if (targetId === id) controller.abort()
    if (!target) return false
    this.options.onTargetRemoved?.(id, target)
    releaseTargetBody(target)
    this.publishTrackedSessions()
    return true
  }

  /** Hand a target to another live host instance without reporting a stop. */
  releaseTarget(id: string) {
    this.immediateTargets.delete(id)
    const target = this.targets.get(id)
    if (!target) return
    this.targets.delete(id)
    releaseTargetBody(target)
    this.abortSessionWarms(id)
    this.publishTrackedSessions()
    this.scheduleDueTimer()
  }

  private abortSessionWarms(id: string) {
    for (const [controller, { targetId, sessionId }] of this.warmControllers)
      if (targetId === id || sessionId === id) controller.abort()
  }

  trackedCount(): number {
    return this.targets.size
  }

  /** A paused keeper can hand off its unsaved targets without keeping plaintext. */
  compactTrackedBodies() {
    for (const target of this.targets.values()) target.body.scheduleSeal(0)
  }

  isCurrentTarget(target: Readonly<CacheKeepTarget>): boolean {
    const current = this.targets.get(target.id)
    return current
      ? current.policyState === target.policyState
      : this.immediateTargets.get(target.id) === target
  }

  isRestoredTarget(target: Readonly<CacheKeepTarget>): boolean {
    return this.restoredTargets.has(target)
  }

  /**
   * The tracked policy state keeps the same object identity across warm
   * updates; each newly accepted real request gets a new one.
   */
  trackedPolicyState(id: string): Readonly<CacheKeepPolicyState> | undefined {
    return this.targets.get(id)?.policyState
  }

  untrackIfModelChanged(sessionId: string, requestedModel: string): boolean {
    const target = this.targets.get(sessionId)
    if (!target) return false
    return target.modelId !== requestedModel && this.untrack(sessionId)
  }

  /** A fallback step spends on a different cache, so it only renews the budget. */
  recordRoundActivity(
    sessionId: string,
    route: {
      url: string
      accountId: string
      accountIdentity: string
      requestedModel: string
    },
  ): void {
    const target = this.targets.get(sessionId)
    if (!target) return
    const now = this.options.now?.() ?? Date.now()
    if (
      target.oauthAccountId !== route.accountId ||
      !cacheKeepAccountMatches(
        target.oauthAccountIdentity,
        route.accountIdentity,
      )
    ) {
      this.removeTarget(target, 'account-changed', now)
      this.publishTrackedSessions()
      this.scheduleDueTimer()
      return
    }
    if (target.url !== route.url) {
      this.removeTarget(target, 'routing-moved', now)
      this.publishTrackedSessions()
      this.scheduleDueTimer()
      return
    }
    if (this.untrackIfModelChanged(sessionId, route.requestedModel)) return
    const state = target.policyState
    if (!state || now >= target.cacheExpiresAt) return
    // Keep the replay target so an in-flight warm can extend its lifetime.
    // Replace only the budget so an earlier reservation cannot charge it.
    const policyState = {
      ...state,
      warmsSinceLastRealRequest: 0,
      warmCostSoFar: 0,
      pendingWarmCost: undefined,
    }
    if (this.restoringPolicies.has(state))
      this.restoringPolicies.add(policyState)
    target.policyState = policyState
    this.lastRoundActivityAt.set(target, now)
    const decision = this.policyDecision(target, now)
    if (decision?.action === 'stop') {
      this.removeTarget(target, decision.reason, now)
      this.publishTrackedSessions()
      this.scheduleDueTimer()
      return
    }
    this.options.onTargetChanged?.(target)
    this.scheduleDueTimer()
  }

  hasPlannedTarget(id: string): boolean {
    return this.targets.get(id)?.policyState?.planned === true
  }

  /**
   * Whether keep-warm tracks a session, read from memory only (no lock, no
   * storage). `on: true` means a live target holds the session's cache. A stop
   * carries the nearest reason accepted by common-auth's billing contract;
   * settings that kept warming off report `on: false` alone.
   * `undefined` means this manager has seen nothing that decides it.
   */
  warming(id: string): AnthropicBillingWarming | undefined {
    const target = this.targets.get(id)
    if (target && (this.options.now?.() ?? Date.now()) < target.cacheExpiresAt)
      return { on: true }
    const record = this.warmingRecords.get(id)
    if (!record) return undefined
    return isSessionCacheWarmStopReason(record.stopReason)
      ? ({
          on: false,
          stopReason: record.stopReason,
        } as AnthropicBillingWarming)
      : { on: false }
  }

  /**
   * Record that a session's policy or settings keep warming off, for a host
   * that refuses to track before reaching this manager (an API-key route,
   * local keep-warm disabled, or a subagent without subagent warming).
   */
  recordWarmingOff(id: string): void {
    this.setWarmingRecord(id, {})
  }

  private setWarmingRecord(
    id: string,
    record: { stopReason?: CacheWarmStopReason | 'deadline-missed' },
  ) {
    this.warmingRecords.delete(id)
    this.warmingRecords.set(id, record)
    while (this.warmingRecords.size > WARMING_RECORD_LIMIT) {
      const oldest = this.warmingRecords.keys().next()
      if (oldest.done) break
      this.warmingRecords.delete(oldest.value)
    }
  }

  updateSubagent(id: string, isSubagent: boolean): void {
    const target = this.targets.get(id)
    if (!target || target.isSubagent === isSubagent) return
    target.isSubagent = isSubagent
    this.options.onTargetChanged?.(target)
    this.scheduleDueTimer()
  }

  /** An old response cannot price or reset a newer captured request. */
  recordAcceptedUsage(id: string, bodyText: string, usage: AcceptedCacheUsage) {
    const target = this.targets.get(id)
    if (!target?.body.matches(bodyText)) return
    if (!updateAcceptedUsage(target, usage)) return
    this.options.onTargetChanged?.(target)
    this.scheduleDueTimer()
  }

  private costs(target: CacheKeepTarget, ownReservation = false) {
    const state = target.policyState
    if (state?.prefixTokens === undefined) return undefined
    const model = target.modelId
    if (model === undefined) return undefined
    let catalogue: ReturnType<typeof getClaudeModelCatalogue>
    try {
      catalogue = getClaudeModelCatalogue(model)
    } catch {
      return undefined
    }
    if (!catalogue) return undefined
    const prices =
      catalogue.longContext &&
      (state.inputTokens ?? 0) > catalogue.longContext.inputTokensAbove
        ? catalogue.longContext.pricing
        : catalogue.pricing
    const read = prices.cacheRead
    const write =
      target.ttlMs === 3_600_000 ? prices.cacheWrite1h : prices.cacheWrite5m
    if (![read, write].every((price) => Number.isFinite(price) && price >= 0))
      return undefined
    return {
      nextWarmCost: read * state.prefixTokens,
      rewriteCost: write * state.prefixTokens,
      warmCostSoFar:
        state.warmCostSoFar +
        Math.max(
          0,
          (state.pendingWarmCost ?? 0) -
            (ownReservation ? (this.admittedWarmCosts.get(state) ?? 0) : 0),
        ),
    }
  }

  private policyDecision(
    target: CacheKeepTarget,
    now: number,
    { checkToolWait = false, ownReservation = false } = {},
  ): CacheKeepDecision | undefined {
    const state = target.policyState
    if (!state) return undefined
    const freshPolicy = readSessionCachePolicy(state.ownerSessionId, true)
    if (freshPolicy) {
      if (JSON.stringify(state.policy) !== JSON.stringify(freshPolicy)) {
        state.policy = structuredClone(freshPolicy)
        this.options.onTargetChanged?.(target)
      }
      this.restoringPolicies.delete(state)
    }
    const policy =
      freshPolicy ??
      (this.restoringPolicies.has(state) ? state.policy : undefined)
    if (!policy && state.planned)
      return { action: 'stop', reason: 'session-ended' }
    if (!policy) return undefined
    if (policy.ttl === 'none' || policy.keep_warm === 'off')
      return { action: 'stop', reason: 'unsupported' }
    if (
      policy.ttl &&
      (policy.ttl === 'long' ? 3_600_000 : 300_000) !== target.ttlMs
    )
      return { action: 'stop', reason: 'unsupported' }
    if (policy.keep_warm === undefined)
      return state.planned
        ? { action: 'stop', reason: 'session-ended' }
        : undefined
    if (state.needsRealRequest) return { action: 'stop', reason: 'unsupported' }
    state.planned = true
    const mode = policy.keep_warm
    const plan =
      mode === 'hours'
        ? policy.hours && { mode, hours: policy.hours }
        : { mode }
    if (!plan) return { action: 'stop', reason: 'unsupported' }
    if (mode === 'tool_waits' && checkToolWait) {
      if (target.nextPrewarmAt > now)
        return { action: 'wait', until: target.nextPrewarmAt }
      // Fallback turns may allow ordinary warms, but a missing tool wait
      // during generation does not mean the run ended.
      if (this.hasRealTurn(state.ownerSessionId))
        return { action: 'wait', until: target.nextPrewarmAt }
      const wait = readSessionToolWait(state.ownerSessionId, true)
      if (!wait) return { action: 'stop', reason: 'run-ended' }
      const since = this.toolWaitBudgetSince.get(state)
      // The wait key is not saved. Keep restored spend on the first read so a
      // restart during a long tool wait cannot reset its cap.
      if (since !== undefined && since !== wait.since) {
        state.warmCostSoFar = 0
        // A reservation already made for this dispatch belongs to the new wait.
        state.pendingWarmCost = ownReservation
          ? this.admittedWarmCosts.get(state)
          : undefined
      }
      this.toolWaitBudgetSince.set(state, wait.since)
    }
    // A tool-wait budget cannot be checked until we know which wait is live.
    const costs =
      mode !== 'tool_waits' || checkToolWait
        ? this.costs(target, ownReservation)
        : undefined
    const lastRealRequestAt =
      this.lastRoundActivityAt.get(target) ?? state.lastRealRequestAt
    if (
      (mode === 'auto' || (mode === 'tool_waits' && checkToolWait)) &&
      !costs &&
      lastRealRequestAt <
        now -
          (target.isSubagent
            ? PLANNED_UNPRICED_SUBAGENT_IDLE_MS
            : PLANNED_UNPRICED_MAIN_IDLE_MS)
    )
      return { action: 'stop', reason: 'idle' }
    return decideCacheKeep({
      ...plan,
      now,
      ttlMs: target.ttlMs ?? 0,
      leadMs: CACHE_KEEP_PREWARM_LEAD_MS,
      lastRealRequestAt: state.lastRealRequestAt,
      lastWarmAt: state.lastWarmAt,
      warmsSinceLastRealRequest:
        state.warmsSinceLastRealRequest - Number(ownReservation),
      ...costs,
    })
  }

  private countDecision(
    target: CacheKeepTarget,
  ): CacheKeepDecision | undefined {
    const state = target.policyState
    if (!state || state.needsRealRequest)
      return { action: 'stop', reason: 'unsupported' }
    const result = decideCacheKeep({
      mode: 'always',
      now: state.lastRealRequestAt,
      ttlMs: CACHE_KEEP_TTL_MS,
      ...(state.planned && { leadMs: CACHE_KEEP_PREWARM_LEAD_MS }),
      lastRealRequestAt: state.lastRealRequestAt,
      warmsSinceLastRealRequest: state.warmsSinceLastRealRequest,
    })
    return result.action === 'stop' && result.reason === 'count-cap'
      ? result
      : undefined
  }

  /** Called at the physical boundary, after authorization and before fetch. */
  async reserveWarmDispatch(
    target: Readonly<CacheKeepTarget>,
    dispatch?: undefined,
    signal?: AbortSignal,
    originalBodyText?: string,
  ): Promise<void>
  async reserveWarmDispatch<T>(
    target: Readonly<CacheKeepTarget>,
    dispatch: () => Promise<T>,
    signal: AbortSignal,
    originalBodyText?: string,
  ): Promise<T>
  async reserveWarmDispatch<T>(
    target: Readonly<CacheKeepTarget>,
    dispatch?: () => Promise<T>,
    signal?: AbortSignal,
    originalBodyText?: string,
  ): Promise<T | undefined> {
    const generation = this.schedulerGeneration
    const initial = this.targets.get(target.id)
    if (!initial || !this.isCurrentTarget(target))
      throw new CacheKeepWarmRefusal('stopped')
    if (this.realTurnBusy(initial.policyState?.ownerSessionId ?? target.id))
      throw new CacheKeepWarmWait()
    const loaded = await this.options.loadStorage()
    const cancelled = () =>
      generation !== this.schedulerGeneration || signal?.aborted
    if (cancelled()) throw new CacheKeepWarmWait()
    const storage =
      loaded && this.options.resolveSettings
        ? this.targetSettings(
            this.options.resolveSettings(loaded),
            target.modelId,
          )
        : loaded
    const current = this.targets.get(target.id)
    if (!current || !this.isCurrentTarget(target))
      throw new CacheKeepWarmRefusal('stopped')
    const bodyText = current.body === target.body ? originalBodyText : undefined
    const state = current.policyState
    if (this.realTurnBusy(state?.ownerSessionId ?? target.id))
      throw new CacheKeepWarmWait()
    const now = this.options.now?.() ?? Date.now()
    const decision =
      this.policyDecision(current, now, { checkToolWait: true }) ??
      (isCacheKeepAlways(storage) ? this.countDecision(current) : undefined)
    if (decision?.action === 'stop')
      throw new CacheKeepWarmRefusal(decision.reason)
    if (decision?.action === 'wait') throw new CacheKeepWarmWait()
    const admittedCost = this.costs(current)?.nextWarmCost ?? 0
    const pendingCost = state?.pendingWarmCost
    const waitSince = state && this.toolWaitBudgetSince.get(state)
    if (state) {
      state.warmsSinceLastRealRequest++
      state.pendingWarmCost = (pendingCost ?? 0) + admittedCost
    }
    const refund = () => {
      if (!state) return
      state.warmsSinceLastRealRequest--
      state.pendingWarmCost =
        this.toolWaitBudgetSince.get(state) === waitSince
          ? pendingCost
          : undefined
      // A same-body update can copy the charge before the reservation returns.
      // Supersede that snapshot even if the warm cannot prove ownership.
      if (this.isCurrentTarget(target))
        return this.options.settleWarm?.(current, bodyText)
    }
    // Process-only keepers have no restart replay. Persistent hosts must prove
    // the new count is stored before sending; a failed attempt keeps its slot.
    if (this.options.reserveWarm) {
      let reservation: CacheKeepWarmReservation = false
      try {
        reservation = await this.options.reserveWarm(current, bodyText)
      } catch {
        // A memory-only store returns success without I/O. An exception from
        // the reservation cannot establish ownership of a persisted session.
        reservation = 'ownership-unverified'
      }
      if (cancelled()) {
        // Only the caller that hands us dispatch can tie the reservation to
        // the send. Keep the conservative charge for a standalone reservation.
        if (dispatch) await refund()
        throw new CacheKeepWarmWait()
      }
      if (
        reservation === 'not-owner' ||
        reservation === 'ownership-unverified' ||
        (!reservation && (state?.planned || isCacheKeepAlways(storage)))
      ) {
        await refund()
        if (reservation === 'not-owner') {
          if (this.isCurrentTarget(target)) this.releaseTarget(target.id)
          throw new CacheKeepWarmRefusal('stopped')
        }
        if (reservation === 'ownership-unverified') {
          // An unverified claim can become usable again, but retrying a still
          // due target immediately would spin the due timer until expiry.
          if (!cancelled() && this.targets.get(target.id) === current)
            this.scheduleRetry(current, true, 'ownership-unverified')
          throw new CacheKeepWarmWait()
        }
        throw new CacheKeepPrewarmError('authorization', undefined)
      }
    }
    if (state) this.admittedWarmCosts.set(state, admittedCost)
    if (!this.isCurrentTarget(target)) throw new CacheKeepWarmRefusal('stopped')
    const fresh = this.realTurnBusy(state?.ownerSessionId ?? target.id)
      ? { action: 'wait' as const, until: 0 }
      : this.policyDecision(current, this.options.now?.() ?? Date.now(), {
          checkToolWait: true,
          ownReservation: true,
        })
    if (
      fresh?.action === 'wait' ||
      (fresh?.action === 'stop' && fresh.reason === 'run-ended')
    ) {
      if (state) this.admittedWarmCosts.delete(state)
      await refund()
    }
    if (fresh?.action === 'stop') throw new CacheKeepWarmRefusal(fresh.reason)
    if (fresh?.action === 'wait') throw new CacheKeepWarmWait()
    // Do not yield between the cancellation check and dispatch: either the
    // cancelled reservation is refunded or the charge is for a real send.
    return dispatch?.()
  }

  private scheduleDueTimer() {
    if (this.dueTimer)
      (this.options.clearTimeoutImpl ?? clearTimeout)(this.dueTimer)
    this.dueTimer = null
    if (!this.timer) return
    let due = Infinity
    // Restored or near-expiry caches may not survive the next interval tick.
    for (const target of this.targets.values()) {
      const state = target.policyState
      const owner = state?.ownerSessionId ?? target.id
      if (this.realTurnBusy(owner)) continue
      // Releasing the turn re-arms the timer; a due tool wait would spin here.
      if (state?.policy?.keep_warm === 'tool_waits' && this.hasRealTurn(owner))
        continue
      due = Math.min(due, target.nextPrewarmAt)
    }
    if (!Number.isFinite(due)) return
    this.dueTimer = (this.options.setTimeoutImpl ?? setTimeout)(
      () => {
        this.dueTimer = null
        return this.tick().catch(() => logger.warn('cachekeep', 'tick failed'))
      },
      Math.max(1, due - (this.options.now?.() ?? Date.now())),
    )
    this.dueTimer.unref?.()
  }

  /**
   * Drop targets whose cache has already expired, without sending or
   * publishing anything. Returns the earliest expiry among the targets that
   * remain, or undefined when none remain.
   */
  dropExpiredTargets(
    now = this.options.now?.() ?? Date.now(),
  ): number | undefined {
    this.pruneTargets(now)
    let earliest: number | undefined
    for (const target of this.targets.values())
      earliest = Math.min(
        earliest ?? target.cacheExpiresAt,
        target.cacheExpiresAt,
      )
    return earliest
  }

  private publishTrackedSessions() {
    const callback = this.options.onTrackedSessionsChanged
    if (!callback) return
    try {
      // Host callback failures may echo arbitrary text; log the stage only.
      void Promise.resolve(callback(this.registrySessions())).catch(() => {
        logger.warn('cachekeep', 'failed to publish tracked sessions')
      })
    } catch {
      logger.warn('cachekeep', 'failed to publish tracked sessions')
    }
  }

  /** Restart scans can fill spare capacity without evicting a live target. */
  hasRoomForRestore(bodyBytes: number) {
    return (
      this.targets.size < CACHE_KEEP_MAX_TARGETS &&
      this.totalBodyBytes() + bodyBytes <= CACHE_KEEP_MAX_BODY_BYTES
    )
  }

  private totalBodyBytes() {
    return [...this.targets.values()].reduce(
      (sum, target) => sum + target.bodyBytes,
      0,
    )
  }

  private removeTarget(
    target: CacheKeepTarget,
    reason: string,
    now: number,
    details: Record<string, unknown> = {},
  ) {
    if (this.targets.get(target.id) !== target) return
    // A turn may have opened while a dispatch refusal was still unwinding.
    if (
      reason === 'run-ended' &&
      this.hasRealTurn(target.policyState?.ownerSessionId ?? target.id)
    )
      return
    this.reportStop(target, reason, now)
    logger[
      now >= target.cacheExpiresAt
        ? 'info'
        : reason === 'count-cap'
          ? 'debug'
          : 'warn'
    ]('cachekeep', 'stopped warming session', {
      session: target.id,
      reason,
      bodyBytes: target.bodyBytes,
      totalBodyBytes: this.totalBodyBytes(),
      budgetBytes: CACHE_KEEP_MAX_BODY_BYTES,
      targets: this.targets.size,
      maxTargets: CACHE_KEEP_MAX_TARGETS,
      cacheExpiresAt: target.cacheExpiresAt,
      nextPrewarmAt: target.nextPrewarmAt,
      ...details,
    })
    this.retainStopped(target, stopReason(reason), now)
    this.targets.delete(target.id)
    this.options.onTargetRemoved?.(target.id, target)
    releaseTargetBody(target)
  }

  private retainStopped(
    target: CacheKeepTarget,
    reason: CacheKeepStopReason,
    now: number,
  ) {
    if (now >= target.cacheExpiresAt) return
    this.stoppedSessions.set(target.id, {
      ...sessionMetadata(target),
      warmStopped: { at: now, reason },
    })
  }

  private finishSessionTargets(sessionId: string, keep?: CacheKeepTarget) {
    for (const target of [...this.targets.values()])
      if (
        target !== keep &&
        (target.id === sessionId ||
          target.policyState?.ownerSessionId === sessionId)
      )
        try {
          this.untrack(target.id)
        } catch {}
  }

  private reportStop(target: CacheKeepTarget, reason: string, at: number) {
    if (this.targets.get(target.id) !== target) return
    const state = target.policyState
    this.setWarmingRecord(target.id, { stopReason: reportStopReason(reason) })
    if (
      !state ||
      (!state.hasWarmed &&
        (reason === 'run-ended' || !this.restoredTargets.has(target))) ||
      this.reportedStops.has(state)
    )
      return
    this.reportedStops.add(state)
    reportSessionCacheWarmStopped(state.ownerSessionId, {
      at,
      reason: reportStopReason(reason),
    })
  }

  private evictOldestTarget(now: number, reason: 'budget' | 'count') {
    const oldest = this.targets.values().next().value
    if (!oldest) return
    // Map order follows user turns, not prewarms. Preserve sessions about to
    // be warmed when a less urgent candidate (even the new session) can go.
    const target =
      [...this.targets.values()].find(
        (candidate) => candidate.nextPrewarmAt > now + 60_000,
      ) ?? oldest
    this.removeTarget(target, reason, now, {
      detail: 'evicted by cachekeep limits',
      ...(target !== oldest && { selection: 'imminent-protected' }),
    })
  }

  private pruneTargets(now: number, today?: string) {
    for (const [id, target] of this.targets) {
      if (today && !target.policyState?.planned && target.dayKey !== today) {
        this.removeTarget(target, 'schedule-period-ended', now)
        continue
      }
      if (now >= target.cacheExpiresAt) {
        const reason = target.policyState?.planned
          ? 'retry-window-ended'
          : 'expired'
        logger.info('cachekeep', 'stopped warming session', {
          session: target.id,
          reason,
          stage: 'prune',
          cacheExpiresAt: target.cacheExpiresAt,
          nextPrewarmAt: target.nextPrewarmAt,
          overdueMs: now - target.cacheExpiresAt,
        })
        this.reportStop(target, reason, now)
        this.targets.delete(id)
        this.options.onTargetRemoved?.(id, target)
        releaseTargetBody(target)
      }
    }
    while (this.targets.size > CACHE_KEEP_MAX_TARGETS)
      this.evictOldestTarget(now, 'count')
    while (this.totalBodyBytes() > CACHE_KEEP_MAX_BODY_BYTES) {
      const before = this.targets.size
      this.evictOldestTarget(now, 'budget')
      if (this.targets.size === before) break
    }
  }

  track(input: {
    sessionId?: string | null
    url: string
    headers: Headers
    bodyText: string
    /** A validated restart record can lend its already compressed body. */
    restoredBody?: KeptBody
    storage: AccountStorage | null
    cacheMode: string
    oauthAccountId?: string
    oauthAccountIdentity?: string
    hostMetadata?: Readonly<Record<string, unknown>>
    accountStoragePath?: string
    isSubagent?: boolean
    acceptedAt?: number
    acceptedUsage?: AcceptedCacheUsage
    ttlMs?: number
    /** Restore only the remaining lifetime, never grant a restarted cache a new hour. */
    retained?: Pick<
      CacheKeepTarget,
      | 'cacheExpiresAt'
      | 'nextPrewarmAt'
      | 'ttlMs'
      | 'lastTouchAt'
      | 'lastTouchKind'
      | 'policyState'
    >
  }): { tracked: true } | { tracked: false; reason: string } {
    // Live tracking is synchronous. The caller must re-sign a credited body
    // before handing it to CacheKeep; don't replace the last safe template.
    if (hasFallbackCreditInRequest(input.bodyText))
      return { tracked: false, reason: 'request contains fallback credit' }
    let parsed: Record<string, unknown> | undefined
    if (input.storage && this.options.resolveSettings) {
      parsed = parseKeptRequest(input.bodyText)
      const schedule = this.options.resolveSettings(input.storage)
      const target = this.targetSettings(
        schedule,
        typeof parsed?.model === 'string' ? parsed.model : undefined,
      )
      input = {
        ...input,
        storage: target,
        cacheMode: target.claudeCache?.mode ?? input.cacheMode,
      }
    }
    const now = this.options.now?.() ?? Date.now()
    const acceptedAt = input.acceptedAt ?? input.retained?.lastTouchAt ?? now
    // Measured only once the policy checks pass: track() runs on every live
    // request, and most requests are excluded before the body matters.
    let bodyBytes: number | undefined
    const refuse = (reason: string, reasonCode: string) => {
      if (input.sessionId && !input.retained)
        this.finishSessionTargets(input.sessionId)
      // Only a body that cannot fit in the budget warrants a warning;
      // normal eligibility exclusions remain short debug diagnostics.
      if (reasonCode === 'body-budget')
        logger.warn('cachekeep', 'tracking skipped', {
          session: input.sessionId ?? null,
          reason: reasonCode,
          detail: reason,
          bodyBytes,
          totalBodyBytes: this.totalBodyBytes(),
          budgetBytes: CACHE_KEEP_MAX_BODY_BYTES,
          targets: this.targets.size,
          maxTargets: CACHE_KEEP_MAX_TARGETS,
          cacheExpiresAt: input.sessionId
            ? this.targets.get(input.sessionId)?.cacheExpiresAt
            : undefined,
        })
      else
        logger.debug('cachekeep', 'tracking skipped', {
          session: input.sessionId ?? null,
          reason: reasonCode,
        })
      return { tracked: false as const, reason }
    }
    if (!input.sessionId) return refuse('missing session id', 'missing-session')
    this.immediateTargets.delete(input.sessionId)
    let previous = this.targets.get(input.sessionId)
    if (
      previous &&
      (previous.oauthAccountId !== input.oauthAccountId ||
        !cacheKeepAccountMatches(
          previous.oauthAccountIdentity,
          input.oauthAccountIdentity,
        ))
    ) {
      this.removeTarget(previous, 'account-changed', now)
      previous = undefined
    }
    const ownerSessionId =
      input.retained?.policyState?.ownerSessionId ?? input.sessionId
    const freshPolicy = readSessionCachePolicy(ownerSessionId, true)
    const restoredPlan = input.retained?.policyState?.planned === true
    const policy =
      freshPolicy ??
      (restoredPlan
        ? (input.retained?.policyState?.policy ?? {
            keep_warm: 'auto' as const,
          })
        : null)
    const planned = policy?.keep_warm !== undefined
    const sessionId = input.sessionId
    const retire = (reason: string) => {
      if (previous) this.removeTarget(previous, reason, now)
      return refuse(reason, reason)
    }
    if (input.retained && input.retained.cacheExpiresAt <= now) {
      return { tracked: false, reason: 'cache expired' }
    }
    if (restoredPlan && freshPolicy && freshPolicy.keep_warm === undefined)
      return retire('session-ended')
    if (
      input.retained &&
      (planned || isCacheKeepAlways(input.storage)) &&
      input.retained.policyState?.needsRealRequest
    )
      return retire('unsupported')
    if (!input.retained && !policy && previous?.policyState?.planned)
      return retire('session-ended')
    // A plan or setting that keeps warming off is recorded for billing, unless
    // this call stops a live target: then that stop is the session's record.
    const keptOff = () => {
      if (!previous) this.recordWarmingOff(sessionId)
    }
    if (policy?.ttl === 'none' || policy?.keep_warm === 'off') {
      if (policy.keep_warm === 'off') keptOff()
      return retire('unsupported')
    }
    if (!planned && !isCacheKeepPersistentlyEnabled(input.storage)) {
      keptOff()
      return refuse('cachekeep disabled', 'disabled')
    }
    if (
      !planned &&
      (input.cacheMode !== 'hybrid' ||
        (this.options.resolveSettings &&
          !isCacheKeepHybridActive(input.storage)))
    ) {
      keptOff()
      return refuse('cache mode is not hybrid', 'not-hybrid')
    }
    bodyBytes =
      input.restoredBody?.bytes ?? Buffer.byteLength(input.bodyText, 'utf8')
    if (bodyBytes > CACHE_KEEP_MAX_BODY_BYTES) {
      if (planned) return retire('evicted')
      return refuse('body exceeds cachekeep memory budget', 'body-budget')
    }
    parsed ??= parseKeptRequest(input.bodyText)
    if (parsed?.thread && input.bodyText.includes('"thread"')) {
      if (planned) return retire('unsupported')
      return refuse(
        'thread wire bodies are not full stateless cache prefixes',
        'message-thread-wire-body',
      )
    }
    const window = getCacheKeepWindow(input.storage)
    const appliedTtlMs = parsed ? requestCacheLifetimeMs(parsed) : 0
    const replayTtlMs = planned ? appliedTtlMs : input.ttlMs
    if (planned && appliedTtlMs === 0) return retire('unsupported')
    if (!planned && !isCacheKeepActiveNow(input.storage, new Date(now))) {
      return refuse('outside configured schedule', 'outside-schedule')
    }
    const today = cacheKeepPeriodKey(input.storage, window, new Date(now))
    this.pruneTargets(now, today)
    previous = this.targets.get(input.sessionId)
    if (previous) {
      this.targets.delete(input.sessionId)
      releaseTargetBody(previous)
    }
    this.stoppedSessions.delete(input.sessionId)
    this.warmingRecords.delete(input.sessionId)

    const headers: Record<string, string> = {}
    input.headers.forEach((value, key) => {
      headers[key] = value
    })

    this.targets.set(input.sessionId, {
      id: input.sessionId,
      url: input.url,
      headers,
      body:
        input.restoredBody?.retain() ??
        new KeptBody(input.bodyText, bodyBytes, false),
      bodyBytes,
      modelId: typeof parsed?.model === 'string' ? parsed.model : undefined,
      requestTtlMs: appliedTtlMs,
      // Restoring a replay prefix is not evidence of a newly accepted response.
      ...(input.retained
        ? {
            ttlMs: input.retained.ttlMs,
            lastTouchAt: input.retained.lastTouchAt,
            lastTouchKind: input.retained.lastTouchKind,
          }
        : {
            ttlMs: input.ttlMs ?? CACHE_KEEP_TTL_MS,
            lastTouchAt: acceptedAt,
            lastTouchKind: 'response' as const,
          }),
      cacheExpiresAt:
        input.retained?.cacheExpiresAt ??
        acceptedAt + (replayTtlMs ?? CACHE_KEEP_TTL_MS),
      nextPrewarmAt:
        input.retained?.nextPrewarmAt ??
        (planned
          ? acceptedAt +
            (replayTtlMs ?? CACHE_KEEP_TTL_MS) -
            replayPrewarmLeadMs(replayTtlMs ?? CACHE_KEEP_TTL_MS, planned)
          : acceptedAt +
            (policy?.ttl
              ? CACHE_KEEP_TTL_MS
              : (replayTtlMs ?? CACHE_KEEP_TTL_MS)) -
            CACHE_KEEP_PREWARM_LEAD_MS),
      consecutiveFailures: 0,
      dayKey: today,
      oauthAccountId: input.oauthAccountId,
      oauthAccountIdentity: input.oauthAccountIdentity,
      hostMetadata: input.hostMetadata,
      accountStoragePath: input.accountStoragePath,
      isSubagent: input.isSubagent ?? false,
      // Every 2.7 writer saves policyState for tracked targets. Its absence means
      // an older record: start its count here using the same state as a new target.
      // onTargetChanged and reserveWarm persist that state before the first send.
      policyState: input.retained?.policyState
        ? {
            ...input.retained.policyState,
            warmCostSoFar:
              input.retained.policyState.warmCostSoFar +
              (input.retained.policyState.pendingWarmCost ?? 0),
            pendingWarmCost: undefined,
            ...(policy && { policy: structuredClone(policy) }),
          }
        : {
            ownerSessionId,
            planned,
            ...(policy && { policy: structuredClone(policy) }),
            lastRealRequestAt: acceptedAt,
            warmsSinceLastRealRequest: 0,
            warmCostSoFar: 0,
            hasWarmed: input.retained
              ? false
              : (previous?.policyState?.hasWarmed ?? false),
          },
    })
    const target = this.targets.get(input.sessionId)
    if (!target)
      return { tracked: false, reason: 'evicted by cachekeep limits' }
    if (input.retained) {
      this.restoredTargets.add(target)
      if (restoredPlan && !freshPolicy && target.policyState) {
        this.restoringPolicies.add(target.policyState)
        if (!input.retained.policyState?.policy)
          logger.info('cachekeep', 'restored legacy planned policy as auto', {
            session: target.id,
          })
      }
    }
    this.pruneTargets(now, today)
    this.publishTrackedSessions()
    if (this.targets.get(input.sessionId) !== target)
      return { tracked: false, reason: 'evicted by cachekeep limits' }
    if (input.acceptedUsage) updateAcceptedUsage(target, input.acceptedUsage)
    if (planned) {
      target.ttlMs = appliedTtlMs
      if (!input.retained) target.cacheExpiresAt = acceptedAt + appliedTtlMs
      const decision = this.policyDecision(target, now)
      if (decision?.action === 'stop') {
        this.removeTarget(target, decision.reason, now)
        return { tracked: false, reason: decision.reason }
      }
      if (decision?.action === 'wait') target.nextPrewarmAt = decision.until
    }
    if (input.retained && target.oauthAccountId) {
      // A prewarm can renew the cache without accepting a new request body.
      // Use saved touches only: the restore clock is not cache evidence.
      const lastAcceptedAt = Math.max(
        ...[
          input.retained.lastTouchAt,
          input.retained.policyState?.lastRealRequestAt,
          input.retained.policyState?.lastWarmAt,
        ].filter((at): at is number => Number.isFinite(at)),
      )
      sessionCacheActivity.seedFromRestore(
        target.id,
        target.oauthAccountId,
        {
          lastAcceptedAt,
          ttlMs: target.ttlMs ?? appliedTtlMs,
          cacheExpiresAt: target.cacheExpiresAt,
        },
        now,
      )
    }
    target.body.beforeDrop(forgetRequestCacheLifetime)
    this.options.onTargetChanged?.(target)
    target.body.scheduleSeal(this.options.onTargetChanged ? 10_000 : 0)
    this.start()
    this.scheduleDueTimer()
    return { tracked: true }
  }

  async prewarmNow(input: {
    sessionId: string
    url: string
    headers: Headers
    bodyText: string
    oauthAccountId?: string
    oauthAccountIdentity?: string
    hostMetadata?: Readonly<Record<string, unknown>>
    accountStoragePath?: string
    isSubagent?: boolean
  }): Promise<CacheKeepPrewarmResult> {
    const bodyText = await withoutFallbackCredit(input.bodyText)
    const current = this.targets.get(input.sessionId)
    if (
      current &&
      (current.body.hash !== KeptBody.hashText(bodyText) ||
        current.url !== input.url ||
        current.oauthAccountId !== input.oauthAccountId ||
        !cacheKeepAccountMatches(
          current.oauthAccountIdentity,
          input.oauthAccountIdentity,
        ))
    )
      return { ok: false, refused: true, reason: 'stopped' }
    const headers: Record<string, string> = {}
    input.headers.forEach((value, key) => {
      headers[key] = value
    })
    const body = current?.body ?? new KeptBody(bodyText, undefined, false)
    const parsed = current ? undefined : parseKeptRequest(bodyText)
    const target: CacheKeepTarget = {
      id: input.sessionId,
      url: input.url,
      body,
      bodyBytes: body.bytes,
      modelId: typeof parsed?.model === 'string' ? parsed.model : undefined,
      requestTtlMs: parsed ? requestCacheLifetimeMs(parsed) : 0,
      cacheExpiresAt: this.options.now?.() ?? Date.now(),
      nextPrewarmAt: this.options.now?.() ?? Date.now(),
      consecutiveFailures: 0,
      dayKey: '',
      oauthAccountId: input.oauthAccountId,
      oauthAccountIdentity: input.oauthAccountIdentity,
      hostMetadata: input.hostMetadata,
      accountStoragePath: input.accountStoragePath,
      isSubagent: input.isSubagent ?? false,
      // Share the tracked request's warm count, admitted cost and state object.
      // Replacing that state for a later request invalidates this replay.
      ...current,
      headers,
    }
    if (!current) this.immediateTargets.set(target.id, target)
    try {
      return await this.sendPrewarm(target, (receivedAt, result) => {
        if (current && this.isCurrentTarget(target)) {
          this.acceptWarm(current, result, receivedAt)
          this.scheduleDueTimer()
        }
      })
    } finally {
      if (!current) body.release()
      if (this.immediateTargets.get(target.id) === target)
        this.immediateTargets.delete(target.id)
    }
  }

  tick(): Promise<void> {
    if (this.tickPromise) return this.tickPromise
    const lifetime = this.lifetime
    const generation = this.schedulerGeneration
    let run: Promise<void>
    run = this.runTick(lifetime).finally(() => {
      this.ticks.delete(run)
      if (this.tickPromise === run) this.tickPromise = null
      if (lifetime === this.lifetime && generation === this.schedulerGeneration)
        this.scheduleDueTimer()
    })
    this.tickPromise = run
    this.ticks.add(run)
    return run
  }

  private async runTick(lifetime: number) {
    const generation = this.schedulerGeneration
    const loaded = await this.options.loadStorage()
    if (lifetime !== this.lifetime || generation !== this.schedulerGeneration)
      return
    const storage =
      loaded && this.options.resolveSettings
        ? this.options.resolveSettings(loaded)
        : loaded
    const window = getCacheKeepWindow(storage)
    const now = this.options.now?.() ?? Date.now()
    const today = cacheKeepPeriodKey(storage, window, new Date(now))
    if (isCacheKeepAlways(storage)) {
      for (const target of this.targets.values()) target.dayKey = 'always'
    }

    this.pruneTargets(now, this.options.resolveSettings ? undefined : today)
    if (!this.targets.size) {
      this.publishTrackedSessions()
      if (!this.stoppedSessions.size) this.stop()
      return
    }

    logger.debug('cachekeep', 'fired', { targets: this.targets.size })
    // Start the tightest windows first, without letting one slow send block all sessions.
    const targets = [...this.targets.values()].sort(
      (a, b) => this.lastPrewarmStart(a) - this.lastPrewarmStart(b),
    )
    const warm = async (target: CacheKeepTarget) => {
      if (generation !== this.schedulerGeneration) return
      // An earlier prewarm's await can let a real request replace or retire
      // this target; only the current one is decided and sent.
      if (this.targets.get(target.id) !== target) return
      if (this.realTurnBusy(target.policyState?.ownerSessionId ?? target.id))
        return
      const attemptAt = this.options.now?.() ?? Date.now()
      const decision = this.policyDecision(target, attemptAt, {
        checkToolWait: true,
      })
      if (decision?.action === 'stop') {
        this.removeTarget(target, decision.reason, attemptAt)
        return
      }
      if (decision?.action === 'wait') {
        target.nextPrewarmAt = Math.max(target.nextPrewarmAt, decision.until)
        return
      }
      if (!target.policyState?.planned) {
        const targetStorage = storage
          ? this.targetSettings(storage, target.modelId)
          : storage
        if (!isCacheKeepHybridActive(targetStorage)) {
          this.removeTarget(target, 'cachekeep-hybrid-inactive', attemptAt)
          return
        }
        const targetToday = cacheKeepPeriodKey(
          targetStorage,
          window,
          new Date(attemptAt),
        )
        if (isCacheKeepAlways(targetStorage)) target.dayKey = 'always'
        if (
          !isCacheKeepActiveNow(targetStorage, new Date(attemptAt)) ||
          target.dayKey !== targetToday
        ) {
          this.removeTarget(target, 'schedule-period-ended', attemptAt)
          return
        }
        if (isCacheKeepAlways(targetStorage)) {
          const count = this.countDecision(target)
          if (count?.action === 'stop') {
            this.removeTarget(target, count.reason, attemptAt)
            return
          }
        }
      }
      if (target.nextPrewarmAt > attemptAt) return
      if (attemptAt > this.lastPrewarmStart(target)) {
        this.removeTarget(target, 'retry-window-ended', attemptAt, {
          stage: 'dispatch',
          overdueMs: attemptAt - this.lastPrewarmStart(target),
        })
        return
      }
      try {
        await this.prewarm(target, attemptAt)
      } catch (error) {
        if (generation !== this.schedulerGeneration) return
        logger.warn('cachekeep', 'prewarm failed', {
          session: target.id,
          ...classifyCacheKeepFailure(error, 'send'),
          transient: true,
          ...summarizePrewarmProviderError({ failure: 'transport' }),
        })
        this.scheduleRetry(target, true)
      } finally {
        if (
          generation === this.schedulerGeneration &&
          this.targets.get(target.id) === target
        )
          this.options.onTargetChanged?.(target)
      }
    }
    let index = 0
    await Promise.all(
      Array.from({ length: Math.min(4, targets.length) }, async () => {
        while (index < targets.length) {
          const target = targets[index++]
          if (target) await warm(target)
        }
      }),
    )
    if (lifetime === this.lifetime && generation === this.schedulerGeneration)
      this.publishTrackedSessions()
  }

  private targetSettings(storage: AccountStorage, model?: string) {
    if (!this.options.resolveSettings) return storage
    const resolved = this.options.resolveSettings(storage, model)
    // Schedule and status values are process-wide; only these target checks take a model.
    return {
      ...storage,
      cacheKeep: { ...storage.cacheKeep, enabled: resolved.cacheKeep?.enabled },
      claudeCache: resolved.claudeCache,
    }
  }

  private lastPrewarmStart(target: CacheKeepTarget) {
    return (
      target.cacheExpiresAt -
      (target.policyState?.planned
        ? 0
        : (this.options.prewarmTimeoutMs ?? CACHE_KEEP_PREWARM_TIMEOUT_MS)) -
      CACHE_KEEP_EXPIRY_SAFETY_MS
    )
  }

  private scheduleRetry(
    target: CacheKeepTarget,
    transient: boolean,
    wait?: 'ownership-unverified',
  ) {
    const now = this.options.now?.() ?? Date.now()
    const deadline = this.lastPrewarmStart(target)
    if (now >= deadline) {
      this.removeTarget(target, 'retry-window-ended', now, {
        stage: 'retry',
        overdueMs: now - deadline,
      })
      return
    }
    const failures = target.consecutiveFailures + 1
    // A reservation wait has not attempted a provider request.
    if (!wait) target.consecutiveFailures = failures
    const backoff = cacheKeepRetryDelayMs(target.id, failures)
    const delay = transient
      ? Math.min(
          backoff,
          CACHE_KEEP_TRANSIENT_RETRY_STEP_MS * failures,
          CACHE_KEEP_TRANSIENT_RETRY_MAX_MS,
        )
      : backoff
    target.nextPrewarmAt = Math.max(
      wait ? now + 1000 : now,
      Math.min(now + delay, deadline),
    )
  }

  private async sendPrewarm(
    target: CacheKeepTarget,
    onAccepted?: (
      receivedAt: number,
      result: Extract<CacheKeepPrewarmResult, { ok: true }>,
    ) => void,
  ): Promise<CacheKeepPrewarmResult> {
    const generation = this.schedulerGeneration
    const session = target.policyState?.ownerSessionId ?? target.id
    if (this.realTurnBusy(session))
      return { ok: false, skipped: true, reason: 'real-turn-in-flight' }
    let queued = false
    while (this.sessionWarms.has(session)) {
      queued = true
      await this.sessionWarms.get(session)
      if (generation !== this.schedulerGeneration)
        return { ok: false, skipped: true, reason: 'scheduler-paused' }
    }
    if (!this.isCurrentTarget(target))
      return { ok: false, skipped: true, reason: 'target-replaced' }
    if (this.realTurnBusy(session))
      return { ok: false, skipped: true, reason: 'real-turn-in-flight' }
    const current = this.targets.get(target.id)
    if (
      queued &&
      current &&
      current.nextPrewarmAt > (this.options.now?.() ?? Date.now())
    )
      return { ok: false, skipped: true, reason: 'already-warmed' }
    let acceptedAt: number | undefined
    // Publish the renewal while still holding the session slot, before any
    // queued attempt can recheck due-ness or reserve another paid dispatch.
    const sending = this.sendPrewarmAttempt(target, (receivedAt) => {
      acceptedAt = receivedAt
    }).then((result) => {
      if (generation !== this.schedulerGeneration)
        return {
          ok: false as const,
          skipped: true as const,
          reason: 'scheduler-paused',
        }
      if (result.ok && this.realTurnBusy(session))
        return {
          ok: false as const,
          skipped: true as const,
          reason: 'real-turn-in-flight',
        }
      if (result.ok)
        onAccepted?.(acceptedAt ?? this.options.now?.() ?? Date.now(), result)
      return result
    })
    this.sessionWarms.set(session, sending)
    this.warmRuns.add(sending)
    try {
      return await sending
    } finally {
      this.warmRuns.delete(sending)
      if (this.sessionWarms.get(session) === sending)
        this.sessionWarms.delete(session)
    }
  }

  private async sendPrewarmAttempt(
    target: CacheKeepTarget,
    onAccepted?: (receivedAt: number) => void,
  ): Promise<CacheKeepPrewarmResult> {
    const generation = this.schedulerGeneration
    const remaining =
      target.cacheExpiresAt -
      (this.options.now?.() ?? Date.now()) -
      CACHE_KEEP_EXPIRY_SAFETY_MS
    const timeout = Math.min(
      this.options.prewarmTimeoutMs ?? CACHE_KEEP_PREWARM_TIMEOUT_MS,
      target.policyState?.planned ? remaining : Infinity,
    )
    if (timeout <= 0)
      return { ok: false, refused: true, reason: 'retry-window-ended' }
    const startedAt = this.options.now?.() ?? Date.now()
    const controller = new AbortController()
    this.warmControllers.set(controller, {
      targetId: target.id,
      sessionId: target.policyState?.ownerSessionId ?? target.id,
    })
    let headersMs: number | null = null
    const attempt: CacheKeepPrewarmAttempt & { signal: AbortSignal } = {
      id: ++this.nextPrewarmAttemptId,
      signal: AbortSignal.any([
        AbortSignal.timeout(timeout),
        controller.signal,
      ]),
      onResponseHeaders: () => {
        headersMs ??= (this.options.now?.() ?? Date.now()) - startedAt
      },
    }
    const ensureActive = () => {
      if (generation !== this.schedulerGeneration || controller.signal.aborted)
        throw new CacheKeepWarmWait()
      attempt.signal.throwIfAborted()
    }
    let stage: CacheKeepFailureStage = 'authorization'
    let responseStatus: number | undefined
    const checkRouting = () => {
      // One-off diagnostic probes are not idle sessions following a real turn.
      if (!this.targets.has(target.id)) return
      const sessionId = target.policyState?.ownerSessionId ?? target.id
      const owner = this.targets.get(sessionId) ?? target
      const routed = this.options.peekRoutingAccount?.(target, {
        sessionId,
        modelId: owner.modelId,
      })
      if (routed !== undefined && routed !== (target.oauthAccountId ?? 'main'))
        throw new CacheKeepWarmRefusal('routing-moved')
    }
    try {
      ensureActive()
      checkRouting()
      let originalBodyText: string
      try {
        originalBodyText = await target.body.text()
      } catch {
        ensureActive()
        return { ok: false, reason: 'body is not valid JSON' }
      }
      ensureActive()
      let bodyText = originalBodyText
      if (this.options.prepareBody) {
        try {
          bodyText = await this.options.prepareBody(bodyText, target)
        } catch {
          ensureActive()
          logger.warn('cachekeep', 'prepare body failed', {
            session: target.id,
          })
        }
        ensureActive()
      }
      attempt.refusalFallbackMode = this.options.refusalFallbackMode?.()
      const prewarm = await buildCacheKeepPrewarmBody(bodyText, {
        refusalFallbackMode: attempt.refusalFallbackMode,
      })
      ensureActive()
      if (!prewarm.ok) return prewarm

      if (this.options.validatePrewarm) {
        let verdict: CacheKeepPrewarmValidation | undefined
        try {
          verdict = await this.options.validatePrewarm({
            target,
            warmBodyText: prewarm.bodyText,
          })
        } catch {
          verdict = undefined
        }
        ensureActive()
        if (!verdict?.ok) {
          // Refused before any send: never dispatch a warm the keeper no
          // longer trusts. The failure branch below removes the target and
          // logs the single warning with the session id and reason code.
          return {
            ok: false,
            refused: true as const,
            reason:
              verdict && !verdict.ok
                ? verdict.reason
                : 'prewarm-validation-failed',
          }
        }
      }

      await requireCatalogTrust()
      if (this.options.deferWarmReservation)
        attempt.reserveDispatch = (dispatch, signal) =>
          this.reserveWarmDispatch(target, dispatch, signal, originalBodyText)
      const fetchImpl =
        this.options.fetchForTarget?.(target, attempt) ??
        this.options.fetchImpl ??
        fetch
      const prewarmTarget = { ...target, bodyText: prewarm.bodyText }
      ensureActive()
      let headers = this.options.prepareHeaders
        ? await this.options.prepareHeaders(
            new Headers(target.headers),
            prewarmTarget,
            attempt,
            () => this.isCurrentTarget(target),
          )
        : new Headers(target.headers)
      ensureActive()
      if (!headers) {
        const summary = summarizePrewarmProviderError({
          failure: 'credential_unavailable',
        })
        return {
          ok: false,
          ...summary,
          reason: summary.provider_error.message,
          transient: true,
          ...classifyCacheKeepFailure(undefined, 'authorization'),
        }
      }
      headers.delete('content-length')
      headers.delete('transfer-encoding')
      stage = 'send'
      let response: Response
      // Every physical send gets its own response scope holding exactly the
      // credentials that send carried. Provider bodies are scrubbed before
      // callbacks or dumps read them; transport exceptions retain only closed
      // diagnostics. The scope retires when the error body is read or cancelled;
      // fallback-beta bodies also need credit redaction before billing.
      const send = async (attemptHeaders: Headers): Promise<Response> => {
        ensureActive()
        if (!this.isCurrentTarget(target))
          throw new CacheKeepWarmRefusal('stopped')
        checkRouting()
        if (this.targets.has(target.id) || target.policyState) {
          if (!this.options.deferWarmReservation)
            await this.reserveWarmDispatch(
              target,
              undefined,
              undefined,
              originalBodyText,
            )
        }
        await requireCatalogTrust()
        ensureActive()
        const scope = createProviderErrorResponseScope(
          cacheKeepSentCredentials(attemptHeaders),
          'http',
        )
        try {
          const dispatch = async () => {
            ensureActive()
            if (!this.isCurrentTarget(target))
              throw new CacheKeepWarmRefusal('stopped')
            const raw = await fetchImpl(target.url, {
              method: 'POST',
              headers: attemptHeaders,
              body: prewarm.bodyText,
              signal: attempt.signal,
            })
            try {
              this.options.onResponseHeaders?.({
                bodyText: prewarm.bodyText,
                status: raw.status,
                headers: raw.headers,
                attempt,
              })
            } catch {}
            return protectFallbackCreditResponse(scope.redactResponse(raw), {
              requestHeaders: attemptHeaders,
              framing: 'http',
            })
          }
          let billing: AnthropicBillingRequest | undefined
          try {
            billing = this.options.billingRequest?.(prewarmTarget, attempt)
          } catch {}
          const sent = await (billing
            ? withAnthropicBilling(billing, dispatch)
            : dispatch())
          try {
            ensureActive()
          } catch (error) {
            await sent.body?.cancel().catch(() => {})
            throw error
          }
          headersMs ??= (this.options.now?.() ?? Date.now()) - startedAt
          if (!sent.ok && this.isCurrentTarget(target) && target.policyState) {
            const state = target.policyState
            const cost = this.admittedWarmCosts.get(state) ?? 0
            target.policyState.pendingWarmCost =
              Math.max(0, (target.policyState.pendingWarmCost ?? 0) - cost) ||
              undefined
            this.admittedWarmCosts.delete(state)
            await this.options.settleWarm?.(target, originalBodyText)
            ensureActive()
          }
          return sent
        } catch (error) {
          if (
            error instanceof CacheKeepWarmRefusal ||
            error instanceof CatalogTrustRefusal ||
            isCacheKeepWarmWait(error) ||
            nativeAccountRefusal(error)
          ) {
            scope.dispose()
            throw error
          }
          scope.dispose()
          throw new CacheKeepPrewarmError('send', error)
        }
      }
      response = await send(headers)
      ensureActive()
      if (
        response.status === 401 &&
        !attempt.signal?.aborted &&
        this.options.retryOnUnauthorized
      ) {
        let rotatedHeaders: Headers | undefined
        try {
          rotatedHeaders = await this.options.retryOnUnauthorized({
            target: prewarmTarget,
            headers,
            bodyText: prewarm.bodyText,
            attempt,
          })
        } catch (error) {
          ensureActive()
          if (error instanceof NativeAccountRefusal) {
            await response.body?.cancel().catch(() => {})
            ensureActive()
            throw error
          }
          // A failed credential lookup cannot justify replay. Observe and
          // report the original 401 against its actual send-time receipt.
        }
        ensureActive()
        if (rotatedHeaders && !attempt.signal?.aborted) {
          rotatedHeaders.delete('content-length')
          rotatedHeaders.delete('transfer-encoding')
          await response.body?.cancel().catch(() => {})
          ensureActive()
          headers = rotatedHeaders
          response = await send(headers)
          ensureActive()
        }
      }
      stage = 'response'
      responseStatus = response.status
      const receivedAt = this.options.now?.() ?? Date.now()
      const raw = await response.text()
      ensureActive()
      let data: unknown = null
      try {
        data = raw ? JSON.parse(raw) : null
      } catch {}
      ensureActive()
      const summary = response.ok
        ? undefined
        : summarizePrewarmProviderError({ status: response.status, body: raw })
      try {
        await this.options.onResponse?.({
          target,
          bodyText: prewarm.bodyText,
          status: response.status,
          data,
          receivedAt,
          attempt,
        })
      } catch {}
      ensureActive()
      try {
        const dumpHandle = await dumpDirectRequest({
          affinity: target.id,
          route: 'cachekeep',
          status: response.status,
          bodyText: prewarm.bodyText,
          url: target.url,
          method: 'POST',
          headers,
          tag: 'cachekeep',
        })
        ensureActive()
        await dumpResponseArtifact(dumpHandle, {
          status: response.status,
          message: data,
          ...(summary && { provider_error: summary.provider_error }),
        })
      } catch {
        ensureActive()
        logger.debug('cachekeep', 'dump failed', { session: target.id })
      }
      ensureActive()
      if (summary) {
        return {
          ok: false,
          ...summary,
          reason: summary.provider_error.message,
          ...classifyCacheKeepFailure(undefined, 'response', response.status),
        }
      }
      const objectData =
        data && typeof data === 'object' && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : null
      const usage = objectData?.usage as
        | {
            input_tokens?: number
            cache_creation_input_tokens?: number
            cache_read_input_tokens?: number
          }
        | undefined
      onAccepted?.(receivedAt)
      return {
        ok: true,
        ttlMs:
          this.options.responseTtlMs?.(response) ??
          requestCacheLifetimeMs(prewarm.bodyText),
        ...(usage && { usage }),
      }
    } catch (error) {
      if (controller.signal.aborted || generation !== this.schedulerGeneration)
        return { ok: false, skipped: true, reason: 'warm-cancelled' }
      if (isCacheKeepWarmWait(error))
        return { ok: false, skipped: true, reason: 'wait' }
      if (error instanceof CacheKeepWarmRefusal)
        return { ok: false, refused: true, reason: error.reason }
      if (error instanceof CatalogTrustRefusal)
        return { ok: false, refused: true, reason: `catalog-${error.reason}` }
      const failure = classifyCacheKeepFailure(error, stage, responseStatus)
      const refusal = nativeAccountRefusal(error)
      if (refusal)
        return {
          ok: false,
          reason: refusal.reason,
          refusal: refusal.reason,
          ...failure,
        }
      const summary = summarizePrewarmProviderError({ failure: 'transport' })
      return {
        ok: false,
        ...summary,
        ...failure,
        reason: summary.provider_error.message,
        transient: true,
      }
    } finally {
      this.warmControllers.delete(controller)
      try {
        const keeperId = this.options.prewarmTimingKeeperId
        logger.info('cachekeep', 'prewarm timing', {
          session: target.id,
          ...(keeperId ? { keeperId } : {}),
          stage,
          headersMs,
          totalMs: (this.options.now?.() ?? Date.now()) - startedAt,
        })
      } catch {}
      attempt.reserveDispatch = undefined
      try {
        await this.options.onComplete?.({ target, attempt })
      } catch {}
    }
  }

  private async prewarm(target: CacheKeepTarget, now: number) {
    const generation = this.schedulerGeneration
    const result = await this.sendPrewarm(target, (receivedAt, accepted) => {
      if (this.targets.get(target.id) === target)
        this.acceptWarm(target, accepted, receivedAt)
    })
    if (generation !== this.schedulerGeneration) return
    if (!result.ok) {
      if (result.refused !== true && result.skipped) return
      if (result.refused === true) {
        this.removeTarget(target, result.reason, now, {
          detail: 'prewarm refused before send',
        })
        return
      }
      if (result.refusal) {
        this.removeTarget(target, result.refusal, now, {
          stage: result.stage,
          class: result.class,
        })
      } else if (result.status == null && !result.transient) {
        this.removeTarget(
          target,
          result.reason === 'body is not valid JSON'
            ? 'invalid-json'
            : 'no-breakpoints',
          now,
          { detail: result.reason },
        )
      } else {
        logger.warn('cachekeep', 'prewarm failed', {
          session: target.id,
          status: result.status,
          stage: result.stage,
          class: result.class,
          ...(result.transient && { transient: true }),
          ...(result.provider_error && {
            provider_error: result.provider_error,
          }),
        })
        this.scheduleRetry(
          target,
          result.transient === true ||
            result.status === 408 ||
            result.status === 429 ||
            (result.status !== undefined && result.status >= 500),
        )
      }
      return
    }
  }

  private acceptWarm(
    target: CacheKeepTarget,
    result: Extract<CacheKeepPrewarmResult, { ok: true }>,
    acceptedAt: number,
  ) {
    const state = target.policyState
    if (state) {
      state.hasWarmed = true
      state.lastWarmAt = acceptedAt
      const cost = this.admittedWarmCosts.get(state) ?? 0
      state.warmCostSoFar += cost
      state.pendingWarmCost =
        Math.max(0, (state.pendingWarmCost ?? 0) - cost) || undefined
      this.admittedWarmCosts.delete(state)
      this.reportedStops.delete(state)
      reportSessionCacheTouch(state.ownerSessionId, {
        at: acceptedAt,
        ttlMs: result.ttlMs ?? target.requestTtlMs,
        source: 'warm',
      })
    }
    target.ttlMs = state?.planned ? target.ttlMs : CACHE_KEEP_TTL_MS
    target.lastTouchAt = acceptedAt
    target.lastTouchKind = 'warm'
    target.cacheExpiresAt = acceptedAt + (target.ttlMs ?? CACHE_KEEP_TTL_MS)
    target.nextPrewarmAt = state?.planned
      ? target.cacheExpiresAt -
        replayPrewarmLeadMs(
          target.ttlMs ?? CACHE_KEEP_TTL_MS,
          state?.planned === true,
        )
      : (readSessionCachePolicy(state?.ownerSessionId ?? target.id, true)?.ttl
          ? acceptedAt + CACHE_KEEP_TTL_MS
          : target.cacheExpiresAt) - CACHE_KEEP_PREWARM_LEAD_MS
    target.consecutiveFailures = 0
    logger.debug('cachekeep', 'prewarm succeeded', {
      session: target.id,
      ...(result.usage && { usage: result.usage }),
    })
    const decision = this.policyDecision(target, acceptedAt)
    if (decision?.action === 'stop')
      this.removeTarget(target, decision.reason, acceptedAt)
  }
}
