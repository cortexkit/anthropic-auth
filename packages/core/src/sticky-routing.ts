import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readVaultRoster } from '@cortexkit/common-auth/claustrum'
import {
  acquireRefreshFileLock,
  isChangingLockRecord,
} from '@cortexkit/common-auth/fs'
import { sameAccount, savedAccountIs } from './account-identity.ts'
import {
  type AccountStorage,
  failClosedOnUnknownQuota,
  getKillswitchThresholdsForAccount,
  getQuotaCheckIntervalMs,
  getQuotaMinimumRemainingThresholds,
  getScopedQuotaWindowForModel,
  isKillswitchEnabled,
  type OAuthQuotaSnapshot,
  quotaFieldSource,
  quotaRefusalRetryAfterSeconds,
  quotaRefusalTiming,
  quotaSnapshotModelScopeIsExhausted,
  quotaSnapshotOmitsFiveHour,
  quotaSnapshotPassesModelScope,
  quotaSnapshotPassesPolicy,
  quotaWindowHasReset,
} from './accounts.ts'
import { logger, shouldEmit } from './logger.ts'
import { isClaudeFableOrMythos5Model } from './models.ts'
import type { NativeQuotaPolicyLimit } from './native-account-runtime.ts'
import type { NativeAccountSnapshot } from './native-account-view.ts'
import {
  type NativeLockEvent,
  nativeLockObserver,
} from './native-lock-observer.ts'
import type { NativeVaultRosterDocument } from './native-roster-seed.ts'
import {
  type NativeVaultRoutingSeed,
  nativeVaultLegacyRoutes,
  readNativeVaultLegacyJson,
} from './native-vault-seed.ts'
import { classifyQuotaExhaustionFromHeaders } from './quota-headers.ts'
import {
  createQuotaRefusalResponse,
  UNREAD_ACCOUNT_NOTE,
} from './quota-refusal.ts'
import {
  commitRequestChange,
  requestSignal,
  runWithRequestSignal,
} from './request-abort.ts'
import { parseQuotaResetTime } from './reset-time.ts'
import { sessionCacheActivity } from './session-cache-activity.ts'
import type { UnreadUsage } from './unread-logins.ts'

export const STICKY_ROUTING_MAIN_ACCOUNT_ID = 'main'
export const STICKY_ROUTING_ASSIGNMENT_TTL_MS = 7 * 24 * 60 * 60_000

const STICKY_ROUTING_TOUCH_INTERVAL_MS = 60 * 60_000
const STICKY_ROUTING_DISK_PRUNE_MARGIN_MS = 30 * 24 * 60 * 60_000
const STICKY_ROUTING_LOCK_TTL_MS = 10_000
const STICKY_ROUTING_LOCK_WAIT_MS = 5_000
const STICKY_ROUTING_LOCK_POLL_MS = 10
const STICKY_ROUTING_RETRY_DELAYS = [2_000, 8_000, 30_000] as const
const STICKY_ROUTING_CLOSE_GRACE_MS = 1_000
const STICKY_ROUTING_MAX_ASSIGNMENTS = 4_096
const MIN_WEIGHT = 0.000_001

export type StickyRouteFamily = 'fable' | 'opus' | 'general'

export type IdentityState =
  { kind: 'known'; accountId: string } | { kind: 'unknown' }

export type QuotaState =
  { kind: 'known'; quota: OAuthQuotaSnapshot } | { kind: 'unknown' }

export type StickyRouteCandidate = {
  accountId: string
  quota: OAuthQuotaSnapshot | QuotaState
  order: number
  extraUsage?: boolean
}

export type StickyRouteAssignment = {
  accountId: string
  /** Verified account UUID for a credential held by the vault. Pins using credentials stored by this host omit the field. */
  accountIdentity?: string
  family: StickyRouteFamily
  affinityModelId?: string
  assignedAt: number
  lastSeenAt: number
  initialInputBytes: number
  quotaCheckedAt: number
}

type StickyRouteState = {
  version: 1
  updatedAt: number
  assignments: Record<string, StickyRouteAssignment>
  vaultLegacySeed?: 'pending' | 'complete'
}

type StickyRouteChange = {
  assignment?: StickyRouteAssignment
  operation: 'touch' | 'assign' | 'delete'
  base?: { assignment: StickyRouteAssignment | undefined }
  attempted: boolean
  queued: boolean
  retries: number
  timer?: ReturnType<typeof setTimeout>
}

export type StickyRouteResolution = {
  accountId: string
  assignment: StickyRouteAssignment
  created: boolean
  migrated: boolean
}

export type StickyQuotaFailureDecision =
  | { action: 'retain'; reason: 'not-exhausted' | 'unknown' }
  | {
      action: 'hold'
      reason:
        | 'five-hour-short-reset'
        | 'seven-day-short-reset'
        | 'model-scoped-short-reset'
      retryAfterSeconds: number
    }
  | {
      action: 'migrate'
      reason:
        | 'five-hour'
        | 'seven-day'
        | 'model-scoped'
        | 'unconfirmed-retry-limit'
    }

export const MAX_UNCONFIRMED_SAME_ACCOUNT_RETRIES = 2

/** Process-local retry budgets; only the current turn and account survive per session. */
export class StickyQuotaRetryCounter {
  private readonly sessions = new Map<
    string,
    { turnId: string; accountId: string; retains: number }
  >()

  constructor(private readonly maxSessions = STICKY_ROUTING_MAX_ASSIGNMENTS) {}

  retain(sessionId: string, turnId: string, accountId: string): boolean {
    let entry = this.sessions.get(sessionId)
    if (entry?.turnId !== turnId || entry.accountId !== accountId) {
      this.sessions.delete(sessionId)
      if (this.sessions.size >= this.maxSessions) {
        const oldest = this.sessions.keys().next().value
        if (oldest !== undefined) this.sessions.delete(oldest)
      }
      entry = { turnId, accountId, retains: 0 }
      this.sessions.set(sessionId, entry)
    }
    if (entry.retains >= MAX_UNCONFIRMED_SAME_ACCOUNT_RETRIES) return false
    entry.retains++
    return true
  }

  clear(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  attempt(sessionId: string): number | undefined {
    return this.sessions.get(sessionId)?.retains
  }
}

const UNCONFIRMED_REFUSAL_MAX_AGE_MS = 60 * 60 * 1000

export type StickyQuotaRefusalScope<Login = string> = {
  sessionId: string
  login: Login
  modelId?: string
}

export type StickyQuotaRefusalObservation<Login = string> =
  StickyQuotaRefusalScope<Login> & {
    generation: number | undefined
  }

type StickyQuotaRefusalSelection<Login> = {
  generation: number
  login?: Login
  modelId?: string
  streak?: { count: number; at: number }
}

/** Observed upstream refusals, bounded in memory and separate from turn retries. */
export class StickyQuotaRefusals<Login = string> {
  private readonly sessions = new Map<
    string,
    StickyQuotaRefusalSelection<Login>
  >()
  private nextGeneration = 0

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxSessions = STICKY_ROUTING_MAX_ASSIGNMENTS,
    private readonly sameLogin: (a: Login, b: Login) => boolean = Object.is,
  ) {}

  private isLogin(entry: { login?: Login }, login: Login) {
    return entry.login !== undefined && this.sameLogin(entry.login, login)
  }

  clear(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  /** Retries on the same login and model keep the selection's generation. */
  select(sessionId: string, modelId?: string, login?: Login): number {
    const entry = this.sessions.get(sessionId)
    if (
      entry &&
      entry.modelId === modelId &&
      (login === undefined || this.isLogin(entry, login))
    )
      return entry.generation
    const generation = ++this.nextGeneration
    this.remember(sessionId, { login, modelId, generation })
    return generation
  }

  private remember(
    sessionId: string,
    entry: StickyQuotaRefusalSelection<Login>,
  ) {
    this.clear(sessionId)
    if (this.sessions.size >= this.maxSessions) {
      let oldest = this.sessions.keys().next().value
      const now = this.now()
      for (const [id, selection] of this.sessions) {
        if (
          !selection.streak ||
          now - selection.streak.at >= UNCONFIRMED_REFUSAL_MAX_AGE_MS
        ) {
          oldest = id
          break
        }
      }
      if (oldest !== undefined) this.clear(oldest)
    }
    this.sessions.set(sessionId, entry)
  }

  private current(scope: StickyQuotaRefusalScope<Login>, now: number) {
    const entry = this.sessions.get(scope.sessionId)
    if (
      !entry ||
      !this.isLogin(entry, scope.login) ||
      entry.modelId !== scope.modelId
    )
      return undefined
    if (entry.streak && now - entry.streak.at >= UNCONFIRMED_REFUSAL_MAX_AGE_MS)
      delete entry.streak
    return entry
  }

  attempt(
    scope: StickyQuotaRefusalScope<Login>,
    now = this.now(),
  ): number | undefined {
    return this.current(scope, now)?.streak?.count
  }

  shouldLeave(
    scope: StickyQuotaRefusalScope<Login>,
    now = this.now(),
  ): boolean {
    return (
      (this.attempt(scope, now) ?? 0) > MAX_UNCONFIRMED_SAME_ACCOUNT_RETRIES
    )
  }

  isCurrentSelection(scope: StickyQuotaRefusalObservation<Login>): boolean {
    const entry = this.sessions.get(scope.sessionId)
    return (
      entry !== undefined &&
      entry.generation === scope.generation &&
      this.isLogin(entry, scope.login) &&
      entry.modelId === scope.modelId
    )
  }

  observe(
    scope: StickyQuotaRefusalObservation<Login>,
    status: number,
    responseHeaders: Headers,
    quota?: OAuthQuotaSnapshot | QuotaState,
    responseModelId = scope.modelId,
    now = this.now(),
  ): boolean {
    if (!this.isCurrentSelection(scope)) return false
    const current = this.current(scope, now)
    if (!current) return false
    if (status >= 200 && status < 300) {
      delete current.streak
      return false
    }
    if (
      status !== 429 ||
      decideStickyQuotaFailure({
        quota,
        responseHeaders,
        modelId: responseModelId,
        now,
      }).action !== 'retain'
    )
      return false

    current.streak = {
      count: Math.min(
        (current.streak?.count ?? 0) + 1,
        MAX_UNCONFIRMED_SAME_ACCOUNT_RETRIES + 1,
      ),
      at: Math.max(now, current.streak?.at ?? now),
    }
    this.remember(scope.sessionId, current)
    return true
  }
}

/** A terminal local OAuth refusal; account selection cannot always return HTTP. */
export class NativeLocalReauthError extends Error {
  readonly kind = 'local-oauth-reauth'
  readonly status = 401

  response(): Response {
    return Response.json(
      {
        type: 'error',
        error: { type: 'authentication_error', message: this.message },
      },
      { status: this.status },
    )
  }
}

export function createOAuthReauthError(input: {
  mainRequiresReauth?: boolean
  fallbackReauthLabels?: readonly string[]
  modelName?: string
  quotaReason?: string
}): NativeLocalReauthError | undefined {
  const scope = input.modelName ? ` for ${input.modelName}` : ''
  const labels = input.fallbackReauthLabels ?? []
  const fallback = `Fallback Claude OAuth ${labels.length === 1 ? 'account requires' : 'accounts require'} re-login: ${labels.join(', ')}.`
  const authentication = input.mainRequiresReauth
    ? `Main Claude OAuth account requires re-login, and no fallback OAuth account is currently routable${scope}.${labels.length ? ` ${fallback}` : ''}`
    : labels.length
      ? `${fallback} No OAuth account is currently routable${scope}.`
      : undefined
  if (!authentication) return undefined
  const error = new NativeLocalReauthError(
    input.quotaReason
      ? `${authentication} ${input.quotaReason}`
      : authentication,
  )
  error.name = 'NativeLocalReauthError'
  return error
}

/**
 * Build the terminal response for a complete sticky quota pool that has no
 * eligible route. This prevents callers from silently falling through to the
 * main account after the router deliberately excluded it.
 */
export function createStickyNoRouteResponse(input: {
  mainRequiresReauth?: boolean
  fallbackReauthLabels?: readonly string[]
  routeQuotas: readonly OAuthQuotaSnapshot[]
  routeIdentities?: readonly (string | undefined)[]
  routeAccountIds?: readonly string[]
  storage?: AccountStorage | null
  sessionId?: string | null
  vaultPolicyLimits?: readonly NativeQuotaPolicyLimit[]
  providerLimitNames?: readonly string[]
  routingMode?: 'main-first' | 'fallback-first' | 'sticky-balanced'
  waitForReset?: boolean
  /** See `unreadUsage`. */
  unread?: UnreadUsage
  modelId?: string
  now?: number
}): Response {
  const modelId = input.modelId
  const modelName = modelId
    ? input.routeQuotas
        .map((quota) => getScopedQuotaWindowForModel(quota, modelId))
        .find(Boolean)?.modelName
    : undefined

  const reauth = createOAuthReauthError({ ...input, modelName })
  if (reauth) return reauth.response()

  const now = input.now ?? Date.now()
  const scopedBlocked = Boolean(
    modelId &&
      input.routeQuotas.length > 0 &&
      input.routeQuotas.every((quota) =>
        quotaSnapshotModelScopeIsExhausted(quota, modelId, now),
      ),
  )
  const timing = quotaRefusalTiming({
    readings: input.routeQuotas.map((quota, index) => ({
      quota,
      accountIdentity: input.routeIdentities?.[index],
      accountId: input.routeAccountIds?.[index],
    })),
    storage: input.storage,
    modelId,
    now,
    sessionTtlMs: sessionCacheActivity.ttlMs(input.sessionId),
    waitForReset: input.waitForReset,
    unread: input.unread,
    sessionId: input.sessionId,
  })
  const limitNames = input.vaultPolicyLimits?.map((limit) =>
    limit === 'model-scoped'
      ? `${modelName ?? 'Model'} scoped limit`
      : limit === 'killswitch'
        ? 'killswitch limit'
        : 'quota floor',
  )
  const reason = limitNames
    ? `${input.providerLimitNames?.length ? 'Quota policy blocks some vault accounts' : 'No vault account currently satisfies quota policy'}: ${limitNames.join(', ')}. Open /claude → Killswitch / Quota to change these limits.`
    : scopedBlocked && modelName
      ? `${modelName} weekly limit reached, no routable OAuth accounts.`
      : `No OAuth account currently satisfies ${input.routingMode ?? 'sticky-balanced'} quota policy.`
  return createQuotaRefusalResponse(
    input.unread?.besideUsedUp ? `${reason} ${UNREAD_ACCOUNT_NOTE}` : reason,
    timing,
    now,
    { providerLimitNames: input.providerLimitNames },
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeAssignment(
  value: unknown,
): StickyRouteAssignment | undefined {
  if (!isRecord(value)) return
  if (
    typeof value.accountId !== 'string' ||
    !['fable', 'opus', 'general'].includes(String(value.family))
  ) {
    return
  }
  const assignedAt = finiteNumber(value.assignedAt)
  const lastSeenAt = finiteNumber(value.lastSeenAt)
  const initialInputBytes = finiteNumber(value.initialInputBytes)
  const quotaCheckedAt = finiteNumber(value.quotaCheckedAt)
  if (
    assignedAt === undefined ||
    lastSeenAt === undefined ||
    initialInputBytes === undefined ||
    quotaCheckedAt === undefined
  ) {
    return
  }
  if (
    Object.hasOwn(value, 'affinityModelId') &&
    typeof value.affinityModelId !== 'string'
  ) {
    return
  }
  if (
    Object.hasOwn(value, 'accountIdentity') &&
    (typeof value.accountIdentity !== 'string' ||
      value.accountIdentity.length === 0 ||
      value.accountIdentity.trim() !== value.accountIdentity)
  )
    return
  return {
    accountId: value.accountId,
    ...(typeof value.accountIdentity === 'string'
      ? { accountIdentity: value.accountIdentity }
      : {}),
    family: value.family as StickyRouteFamily,
    affinityModelId:
      typeof value.affinityModelId === 'string'
        ? value.affinityModelId
        : undefined,
    assignedAt,
    lastSeenAt,
    initialInputBytes: Math.max(0, initialInputBytes),
    quotaCheckedAt,
  }
}

function normalizeState(value: unknown): StickyRouteState | undefined {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.assignments)) {
    return
  }
  const assignments: Record<string, StickyRouteAssignment> = {}
  for (const [key, assignment] of Object.entries(value.assignments)) {
    const normalized = normalizeAssignment(assignment)
    if (normalized) assignments[key] = normalized
  }
  return {
    version: 1,
    updatedAt: finiteNumber(value.updatedAt) ?? 0,
    assignments,
    ...(value.vaultLegacySeed === 'pending' ||
    value.vaultLegacySeed === 'complete'
      ? { vaultLegacySeed: value.vaultLegacySeed }
      : {}),
  }
}

/**
 * Produce deterministic journal bytes from captured, parsed legacy routing JSON.
 * The offline caller must prove each old-to-concrete row binding, including main;
 * a map entry is not credential or identity proof. Unmapped assignments and their
 * implicit prompt-byte deficits are dropped. Quota observations must separately
 * retain their proven checkedAt values for those deficits to remain attributable.
 *
 * The caller owns source/path revalidation, the digest, journal authority and the
 * locked temp-plus-rename write with an ownership check before rename. An absent
 * source is handled by the caller, not by substituting an empty state here. This
 * helper neither authorizes migration nor reads clocks, prunes or writes state.
 * Invalid source data or unusable map values throw Error('invalid-source') without
 * including any captured data. Input must be parsed JSON, not executable objects.
 */
export function migrateStickyRoutingState(
  source: unknown,
  rowIdMap: ReadonlyMap<string, string>,
): string {
  try {
    if (!isRecord(source) || !isRecord(source.assignments)) throw new Error()
    const entries = Object.entries(source.assignments)
    // The runtime normalizer writes into an ordinary dictionary. Neutral keys
    // let it validate every record without invoking the __proto__ setter; the
    // original session keys are restored only into a null-prototype dictionary.
    const state = normalizeState({
      ...source,
      assignments: Object.fromEntries(
        entries.map(([, assignment], index) => [String(index), assignment]),
      ),
    })
    if (
      !state ||
      Object.keys(source).length !== 3 ||
      !Object.hasOwn(source, 'version') ||
      !Object.hasOwn(source, 'updatedAt') ||
      !Object.hasOwn(source, 'assignments') ||
      !Object.is(source.updatedAt, state.updatedAt)
    ) {
      throw new Error()
    }

    // Validate even unused mappings. These are concrete pool row IDs, whose
    // binding contract requires nonempty strings without surrounding whitespace.
    for (const accountId of rowIdMap.values()) {
      if (
        typeof accountId !== 'string' ||
        accountId.length === 0 ||
        accountId.trim() !== accountId
      ) {
        throw new Error()
      }
    }

    const assignments: Record<string, StickyRouteAssignment> =
      Object.create(null)
    for (const [index, [key, original]] of entries.entries()) {
      const assignment = state.assignments[String(index)]
      if (!isRecord(original) || !assignment) throw new Error()
      // An absent legacy affinity is valid, but no other missing, extra or
      // changed field is safe to import. Compare fields, not JSON key order.
      const fields = Object.keys(assignment).filter(
        (field) =>
          field !== 'affinityModelId' ||
          Object.hasOwn(original, 'affinityModelId'),
      )
      if (
        Object.keys(original).length !== fields.length ||
        fields.some(
          (field) =>
            !Object.hasOwn(original, field) ||
            !Object.is(original[field], Reflect.get(assignment, field)),
        )
      ) {
        throw new Error()
      }
      const accountId = rowIdMap.get(assignment.accountId)
      if (accountId === undefined) continue
      assignments[key] = { ...assignment, accountId }
    }
    return `${JSON.stringify({ ...state, assignments }, null, 2)}\n`
  } catch {
    throw new Error('invalid-source')
  }
}

function emptyState(now: number): StickyRouteState {
  return { version: 1, updatedAt: now, assignments: {} }
}

function sessionKey(sessionId: string) {
  return createHash('sha256').update(sessionId).digest('hex')
}

export function stickyQuotaSnapshotIsFresh(
  quota: OAuthQuotaSnapshot | undefined,
  storage: AccountStorage | null,
  now = Date.now(),
  modelId?: string,
) {
  return stickyQuotaWindowsAreFresh(
    quota,
    storage,
    now,
    getScopedQuotaWindowForModel(quota, modelId),
  )
}

export function stickyQuotaAdmissionIsFresh(
  quota: OAuthQuotaSnapshot | undefined,
  storage: AccountStorage | null,
  now = Date.now(),
  modelId?: string,
) {
  const scoped = getScopedQuotaWindowForModel(quota, modelId)
  return (
    stickyQuotaWindowsAreFresh(quota, storage, now, scoped) &&
    !quotaWindowHasReset(scoped, now)
  )
}

function stickyQuotaWindowsAreFresh(
  quota: OAuthQuotaSnapshot | undefined,
  storage: AccountStorage | null,
  now: number,
  scoped: ReturnType<typeof getScopedQuotaWindowForModel>,
) {
  const maxAge = getQuotaCheckIntervalMs(storage)
  const standardFresh = (['five_hour', 'seven_day'] as const).every((key) => {
    if (key === 'five_hour' && quotaSnapshotOmitsFiveHour(quota)) return true
    const window = quota?.[key]
    return Boolean(window && now - window.checkedAt < maxAge)
  })
  if (!standardFresh) return false
  return !scoped || now - scoped.checkedAt < maxAge
}

function snapshotCheckedAt(quota: OAuthQuotaSnapshot) {
  return Math.max(
    quota.checkedAt ?? 0,
    quota.five_hour?.checkedAt ?? 0,
    quota.seven_day?.checkedAt ?? 0,
    ...(quota.scoped ?? []).map((window) => window.checkedAt ?? 0),
  )
}

function knownQuota(
  quota: OAuthQuotaSnapshot | QuotaState | undefined,
): OAuthQuotaSnapshot | undefined {
  if (!quota) return undefined
  if ('kind' in quota) return quota.kind === 'known' ? quota.quota : undefined
  return quota
}

function remainingThreshold(
  storage: AccountStorage | null,
  accountId: string,
  key: 'five_hour' | 'seven_day' | 'scoped',
) {
  const quotaMinimum = getQuotaMinimumRemainingThresholds(storage)
  const quotaThreshold =
    key === 'five_hour'
      ? quotaMinimum.five_hour
      : key === 'seven_day'
        ? quotaMinimum.seven_day
        : 0
  if (!isKillswitchEnabled(storage)) return quotaThreshold
  const killswitch = getKillswitchThresholdsForAccount(
    storage,
    accountId === STICKY_ROUTING_MAIN_ACCOUNT_ID ? undefined : accountId,
  )
  return Math.max(quotaThreshold, killswitch[key])
}

function sustainableWindowWeight(
  remainingPercent: number,
  reservePercent: number,
  resetsAt: string | undefined,
  now: number,
) {
  const spendable = Math.max(0, remainingPercent - reservePercent)
  if (spendable <= 0) return 0
  if (!resetsAt) return spendable
  const resetAt = parseQuotaResetTime(resetsAt)
  if (!Number.isFinite(resetAt) || resetAt <= now) return spendable
  const hoursUntilReset = Math.max((resetAt - now) / 3_600_000, 1 / 60)
  return spendable / hoursUntilReset
}

export function stickyRouteFamilyForModel(model: unknown): StickyRouteFamily {
  if (isClaudeFableOrMythos5Model(model)) return 'fable'
  return typeof model === 'string' && model.toLowerCase().includes('opus')
    ? 'opus'
    : 'general'
}

export function stickyRouteCandidateWeight(input: {
  candidate: StickyRouteCandidate
  family: StickyRouteFamily
  modelId?: string
  storage: AccountStorage | null
  now?: number
  onPolicyBlock?: (limit: NativeQuotaPolicyLimit) => void
  /** Use the last reading even when it is older than the check interval. */
  acceptStale?: boolean
}) {
  const now = input.now ?? Date.now()
  const { candidate, storage } = input
  const quota = knownQuota(candidate.quota)
  if (!quota) return 0
  const scoped = getScopedQuotaWindowForModel(quota, input.modelId)
  const scopedExpired = quotaWindowHasReset(scoped, now)
  // Expiry makes a scope due for polling, but a failed poll must not make the
  // router use the expired percentage or discard otherwise usable evidence.
  if (
    !input.acceptStale &&
    !stickyQuotaWindowsAreFresh(
      quota,
      storage,
      now,
      scopedExpired ? undefined : scoped,
    )
  ) {
    return 0
  }
  if (candidate.extraUsage) return MIN_WEIGHT
  if (
    scopedExpired &&
    (!quotaSnapshotPassesModelScope(quota, input.modelId, storage, now) ||
      remainingThreshold(storage, candidate.accountId, 'scoped') > 0 ||
      (isKillswitchEnabled(storage) && failClosedOnUnknownQuota(storage)))
  ) {
    input.onPolicyBlock?.('model-scoped')
    return 0
  }
  const weights: number[] = []
  for (const key of ['five_hour', 'seven_day'] as const) {
    if (key === 'five_hour' && quotaSnapshotOmitsFiveHour(quota)) continue
    const window = quota[key]
    if (!window || !Number.isFinite(window.remainingPercent)) return 0
    if (input.acceptStale && quotaWindowHasReset(window, now)) {
      // The old percentage ended with the window, so it blocks nothing.
      weights.push(MIN_WEIGHT)
      continue
    }
    const threshold = remainingThreshold(storage, candidate.accountId, key)
    if (window.remainingPercent <= threshold) {
      const quotaThreshold = getQuotaMinimumRemainingThresholds(storage)[key]
      input.onPolicyBlock?.(
        isKillswitchEnabled(storage) && threshold > quotaThreshold
          ? 'killswitch'
          : 'quota-floor',
      )
    }
    weights.push(
      sustainableWindowWeight(
        window.remainingPercent,
        threshold,
        window.resetsAt,
        now,
      ),
    )
  }
  if (input.family === 'fable' && !scopedExpired) {
    const window = scoped
    if (window && Number.isFinite(window.remainingPercent)) {
      if (
        window.remainingPercent <=
        remainingThreshold(storage, candidate.accountId, 'scoped')
      )
        input.onPolicyBlock?.('model-scoped')
      weights.push(
        sustainableWindowWeight(
          window.remainingPercent,
          remainingThreshold(storage, candidate.accountId, 'scoped'),
          window.resetsAt,
          now,
        ),
      )
    }
  }
  return Math.min(...weights)
}

export function stickyRouteKnownFableExhausted(
  candidate: StickyRouteCandidate,
  storage: AccountStorage | null,
  now = Date.now(),
) {
  const quota = knownQuota(candidate.quota)
  return (
    stickyQuotaSnapshotIsFresh(quota, storage, now, 'claude-fable-5') &&
    quotaSnapshotModelScopeIsExhausted(quota, 'claude-fable-5', now)
  )
}

export function decideStickyQuotaFailure(input: {
  quota: OAuthQuotaSnapshot | QuotaState | undefined
  responseHeaders?: Headers
  modelId?: string
  now?: number
  sessionId?: string
  holdUntil?: number
  unconfirmedRetryLimit?: (turnLimit: boolean) => boolean | undefined
  unconfirmedRetry?: {
    counter: StickyQuotaRetryCounter
    sessionId: string
    turnId: string
    accountId: string
  }
}): StickyQuotaFailureDecision {
  const now = input.now ?? Date.now()
  const retain = (
    reason: 'unknown' | 'not-exhausted',
  ): StickyQuotaFailureDecision => {
    const scope = input.unconfirmedRetry
    // Count the turn's unconfirmed refusals even when routing uses the
    // cross-turn count. Losing the last alternate restores the turn budget.
    const turnLimit =
      !!scope &&
      !scope.counter.retain(scope.sessionId, scope.turnId, scope.accountId)
    return (input.unconfirmedRetryLimit?.(turnLimit) ?? turnLimit)
      ? { action: 'migrate', reason: 'unconfirmed-retry-limit' }
      : { action: 'retain', reason }
  }
  const quota = stickyQuotaEvidence({
    quota: input.quota,
    responseHeaders: input.responseHeaders,
    modelId: input.modelId,
    now,
    storedHeaderReadings: true,
  })
  if (!quota) return retain('unknown')
  let blocking:
    | { resetAt: number; reason: 'five-hour' | 'seven-day' | 'model-scoped' }
    | undefined
  for (const [reason, window] of [
    ['model-scoped', getScopedQuotaWindowForModel(quota, input.modelId)],
    ['seven-day', quota.seven_day],
    ['five-hour', quota.five_hour],
  ] as const) {
    if (
      !window ||
      !Number.isFinite(window.remainingPercent) ||
      window.remainingPercent > 0
    )
      continue
    const resetAt = window.resetsAt ? parseQuotaResetTime(window.resetsAt) : NaN
    if (!Number.isFinite(resetAt) || resetAt <= now)
      return { action: 'migrate', reason }
    // A request can resume only after every exhausted window blocking its model resets.
    if (!blocking || resetAt > blocking.resetAt) blocking = { resetAt, reason }
  }
  if (!blocking) return retain('not-exhausted')
  const jitterMs = input.sessionId
    ? (stickyRetryAfterWithJitter(input.sessionId, 1) - 1) * 1000
    : 0
  if (
    input.holdUntil !== undefined &&
    blocking.resetAt + jitterMs <= input.holdUntil
  ) {
    return {
      action: 'hold',
      reason: `${blocking.reason}-short-reset`,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((blocking.resetAt - now) / 1000),
      ),
    }
  }
  return { action: 'migrate', reason: blocking.reason }
}

/**
 * Combine a stored quota reading with the exhaustion a refused request's raw
 * headers confirm. The refused request can confirm exhaustion even when a quota
 * probe fails or serves an older cached reading. Stored header readings hold
 * display-rounded percentages, not raw evidence, so they are dropped whenever
 * raw headers are given, and also when `storedHeaderReadings` is false.
 */
function stickyQuotaEvidence(input: {
  quota: OAuthQuotaSnapshot | QuotaState | undefined
  responseHeaders?: Headers
  modelId?: string
  now: number
  storedHeaderReadings: boolean
}): OAuthQuotaSnapshot | undefined {
  let reading = knownQuota(input.quota)
  const confirmed = input.responseHeaders
    ? classifyQuotaExhaustionFromHeaders(
        input.responseHeaders,
        input.modelId,
        input.now,
      ).quota
    : undefined
  if (reading && (input.responseHeaders || !input.storedHeaderReadings)) {
    reading = { ...reading }
    for (const key of ['five_hour', 'seven_day', 'scoped'] as const) {
      if (quotaFieldSource(reading, key) === 'headers') delete reading[key]
    }
  }
  return reading || (confirmed && Object.keys(confirmed).length)
    ? { ...reading, ...confirmed }
    : undefined
}

export type StickyQuotaExhaustion = {
  /** When the last exhausted window blocking the request resets. */
  readonly resetAt: number
  readonly reason: 'five-hour' | 'seven-day' | 'model-scoped'
  /** The window's name as quota refusals show it, such as "weekly". */
  readonly limitName: string
  /**
   * What proved it. Without it, a refusal of this request or a reading did.
   * `refusal` is Claude's refusal of an earlier request.
   */
  readonly provedBy?: 'reply' | 'check' | 'refusal'
}

/**
 * Confirmed exhaustion that still blocks a request for `modelId`: an exhausted
 * 5-hour, weekly or model-scoped window whose reset is known and still ahead.
 * It reads the same evidence as `decideStickyQuotaFailure`, except that stored
 * header readings never count, because their percentages are display-rounded:
 * only raw refused-request headers or a polled reading confirm exhaustion.
 * Returns the latest such reset, since the account can serve the request again
 * only after every one of those windows resets. Windows whose reset is unknown
 * or already past are not counted.
 */
export function stickyQuotaExhaustionInForce(input: {
  quota: OAuthQuotaSnapshot | QuotaState | undefined
  responseHeaders?: Headers
  modelId?: string
  now?: number
}): StickyQuotaExhaustion | undefined {
  const blocker = quotaBlockerInForce(input, false)
  return blocker?.resetAt === undefined
    ? undefined
    : { ...blocker, resetAt: blocker.resetAt }
}

export type StickyQuotaBlocker = Omit<StickyQuotaExhaustion, 'resetAt'> & {
  readonly resetAt?: number
}

/**
 * Like stickyQuotaExhaustionInForce, but also report confirmed exhaustion whose
 * reset time is unknown. Callers use it to stop a turn: without a known reset
 * there is nothing to wait for, so the host is not asked to retry later.
 */
export function stickyQuotaBlockerInForce(input: {
  quota: OAuthQuotaSnapshot | QuotaState | undefined
  responseHeaders?: Headers
  modelId?: string
  now?: number
}): StickyQuotaBlocker | undefined {
  return quotaBlockerInForce(input, true)
}

function quotaBlockerInForce(
  input: {
    quota: OAuthQuotaSnapshot | QuotaState | undefined
    responseHeaders?: Headers
    modelId?: string
    now?: number
  },
  includeUnknown: boolean,
): StickyQuotaBlocker | undefined {
  const now = input.now ?? Date.now()
  const quota = stickyQuotaEvidence({
    quota: input.quota,
    responseHeaders: input.responseHeaders,
    modelId: input.modelId,
    now,
    storedHeaderReadings: false,
  })
  if (!quota) return undefined
  const scoped = getScopedQuotaWindowForModel(quota, input.modelId)
  let blocking: StickyQuotaExhaustion | undefined
  let unknown: StickyQuotaBlocker | undefined
  for (const [reason, limitName, window] of [
    ['model-scoped', `${scoped?.modelName ?? 'Model'} weekly`, scoped],
    ['seven-day', 'weekly', quota.seven_day],
    ['five-hour', '5-hour', quota.five_hour],
  ] as const) {
    if (
      !window ||
      !Number.isFinite(window.remainingPercent) ||
      window.remainingPercent > 0
    )
      continue
    const resetAt = window.resetsAt ? parseQuotaResetTime(window.resetsAt) : NaN
    if (!Number.isFinite(resetAt)) {
      if (includeUnknown) unknown = { reason, limitName }
      continue
    }
    if (resetAt <= now) continue
    if (!blocking || resetAt > blocking.resetAt)
      blocking = { resetAt, reason, limitName }
  }
  return unknown ?? blocking
}

/**
 * The quota refusal for a request that no account can take because every
 * account that could is confirmed exhausted (see `stickyQuotaExhaustionInForce`).
 * It names the window that resets first across those accounts.
 */
export function createExhaustedNoRouteResponse(input: {
  exhausted: readonly Pick<
    StickyQuotaBlocker,
    'resetAt' | 'limitName' | 'provedBy'
  >[]
  providerRefused?: boolean
  providerLimitNames?: readonly string[]
  storage?: AccountStorage | null
  sessionId?: string | null
  /** The host supports waits as long as the reset, and nothing else can serve. */
  waitForReset?: boolean
  /** See `unreadUsage`. */
  unread?: UnreadUsage
  /** One more sentence for the person, after the reason. */
  note?: string
  now?: number
}): Response {
  const now = input.now ?? Date.now()
  const earliest = input.exhausted
    .filter(
      (
        row,
      ): row is Pick<
        StickyQuotaExhaustion,
        'resetAt' | 'limitName' | 'provedBy'
      > => row.resetAt !== undefined,
    )
    .sort((a, b) => a.resetAt - b.resetAt)[0]
  const provedBy = (earliest ?? input.exhausted[0])?.provedBy
  const reason = input.providerRefused
    ? 'Claude refused this request because its quota limit was reached.'
    : provedBy === 'reply'
      ? 'Claude’s last reply showed the included limit used up.'
      : provedBy === 'refusal'
        ? 'Claude refused an earlier request because the included limit was used up.'
        : 'The plugin’s last usage check found the included limit used up.'
  const resetAt = earliest?.resetAt
  return createQuotaRefusalResponse(
    [reason, input.unread && UNREAD_ACCOUNT_NOTE, input.note]
      .filter(Boolean)
      .join(' '),
    {
      resetAt,
      unread: input.unread,
      limitName: earliest?.limitName ?? input.exhausted[0]?.limitName,
      ...(input.waitForReset &&
        earliest &&
        !((input.unread?.nextCheckAt ?? Infinity) < earliest.resetAt) &&
        input.exhausted.every((row) => row.resetAt !== undefined) && {
          resetWaitMs:
            stickyRetryAfterWithJitter(
              input.sessionId ?? '',
              (earliest.resetAt - now) / 1000,
            ) * 1000,
        }),
      retryAfterSeconds: quotaRefusalRetryAfterSeconds({
        resetAt,
        nextCheckAt: input.unread?.nextCheckAt,
        storage: input.storage,
        sessionTtlMs: sessionCacheActivity.ttlMs(input.sessionId),
        now,
      }),
    },
    now,
    { providerLimitNames: input.providerLimitNames },
  )
}

/** Bound an unconfirmed 429's host retry while preserving any shorter upstream wait. */
export function stickyRetainRetryHeaders(upstream: Headers, now = Date.now()) {
  const headers = new Headers(upstream)
  let seconds = 60
  const shorten = (value: number) => {
    if (Number.isFinite(value)) seconds = Math.min(seconds, Math.max(0, value))
  }
  const after = headers.get('retry-after')
  if (after?.trim()) {
    shorten(
      Number.isFinite(Number(after))
        ? Number(after)
        : (Date.parse(after) - now) / 1000,
    )
  }
  const ms = headers.get('retry-after-ms')
  if (ms?.trim()) shorten(Number(ms) / 1000)
  const resets = [...headers.keys()].filter((name) =>
    /^anthropic-ratelimit-.*-reset$/.test(name),
  )
  for (const name of resets) {
    const value = headers.get(name)!
    if (!value.trim()) continue
    shorten(
      (Number.isFinite(Number(value))
        ? Number(value) * 1000
        : parseQuotaResetTime(value)) /
        1000 -
        now / 1000,
    )
  }
  headers.set('retry-after', String(seconds))
  headers.set('retry-after-ms', String(seconds * 1000))
  // Reset headers are quota evidence, not retry controls. Preserve them even
  // when the host should retry sooner than the account's next quota reset.
  return headers
}

export function getStickyRoutingStatePath(accountStoragePath: string) {
  const name = basename(accountStoragePath)
  const stem = name.endsWith('.json') ? name.slice(0, -5) : name
  return join(dirname(accountStoragePath), `${stem}-routing-state.json`)
}

export function stickyRetryAfterWithJitter(
  sessionId: string,
  retryAfterSeconds: number,
) {
  const hash = createHash('sha256').update(sessionId).digest().readUInt32BE(0)
  return Math.max(1, Math.ceil(retryAfterSeconds)) + (hash % 21)
}

// Share recovery attempts across router instances, including concurrent plugin loads.
const localRecoveries = new Map<string, Promise<void>>()
const warnedInvalidStates = new Set<string>()

class InvalidStateRepairError extends Error {}

export type WarmRetryRejection =
  | NativeQuotaPolicyLimit
  | 'excluded'
  | 'missing-identity'
  | 'credential-unavailable'
  | 'not-candidate'
  | 'quota-exhausted'
  | 'quota-unknown'
  | 'quota-stale'
  | 'quota-invalid'

export type RetryAccountCandidate = {
  candidate: StickyRouteCandidate
  ineligibleReason?: WarmRetryRejection
  /** Null means the host checked for a blocker and found none. */
  hostBlocker?: StickyQuotaBlocker['reason'] | null
  policyLimits?: readonly NativeQuotaPolicyLimit[]
}

export function logRetryAccountChoice(input: {
  sessionId: string
  accountId: string
  modelId?: string
  family: StickyRouteFamily
  storage: AccountStorage | null
  routingUsable: boolean
  routingAccountId?: string
  pinnedAccountId?: string
  preferredAccountId?: string
  candidates: () => readonly RetryAccountCandidate[]
  warmRejection?: WarmRetryRejection
  now?: number
}) {
  if (!shouldEmit('debug')) return
  const now = input.now ?? Date.now()
  const activity = sessionCacheActivity.lastAcceptedAccount(input.sessionId)
  const candidates = input.candidates()
  const warmReason = !activity
    ? 'cache-missing'
    : activity.expiresAt <= now
      ? 'cache-expired'
      : activity.accountId === input.accountId
        ? 'warm-selected'
        : input.routingUsable
          ? 'routed'
          : (input.warmRejection ??
            candidates.find(
              (entry) => entry.candidate.accountId === activity.accountId,
            )?.ineligibleReason ??
            'not-candidate')
  logger.debug('sticky-routing', 'retry account choice', {
    sessionId: input.sessionId,
    accountId: input.accountId,
    modelId: input.modelId,
    routingUsable: input.routingUsable,
    routingAccountId: input.routingAccountId ?? null,
    pinnedAccountId: input.pinnedAccountId ?? null,
    preferredAccountId: input.preferredAccountId ?? null,
    warmAccountId: activity?.accountId ?? null,
    warmExpiresAt: activity?.expiresAt ?? null,
    warmReason,
    candidates: candidates.map(
      ({ candidate, ineligibleReason, hostBlocker, policyLimits }) => {
        const quota = knownQuota(candidate.quota)
        const weightLimits = new Set<NativeQuotaPolicyLimit>()
        const weight = stickyRouteCandidateWeight({
          candidate,
          family: input.family,
          modelId: input.modelId,
          storage: input.storage,
          now,
          onPolicyBlock: (limit) => weightLimits.add(limit),
        })
        return {
          accountId: candidate.accountId,
          order: candidate.order,
          ineligibleReason: ineligibleReason ?? null,
          quotaState: !quota
            ? 'unknown'
            : stickyQuotaSnapshotIsFresh(
                  quota,
                  input.storage,
                  now,
                  input.modelId,
                )
              ? 'fresh'
              : 'stale',
          floorPassed: quotaSnapshotPassesPolicy(quota, input.storage),
          policyLimits: policyLimits ?? [],
          weight,
          weightLimits: [...weightLimits],
          blocker:
            stickyQuotaBlockerInForce({ quota, modelId: input.modelId, now })
              ?.reason ?? null,
          hostBlockerChecked: hostBlocker !== undefined,
          hostBlocker: hostBlocker ?? null,
        }
      },
    ),
  })
}

export function stickyRouteMatchesAffinity(
  assignment: StickyRouteAssignment,
  family: StickyRouteFamily,
  affinityModelId?: string,
) {
  return affinityModelId !== undefined
    ? assignment.affinityModelId === affinityModelId
    : assignment.family === family
}

function verifiedStickyRouteIdentity(identity: string | undefined) {
  return typeof identity === 'string' &&
    identity.length > 0 &&
    identity.trim() === identity
    ? identity
    : undefined
}

/**
 * Whether a pin still names the account now at its route. `present` lists every
 * account the vault shows. A vault route id belongs to one login, so there the
 * ids only have to fit each other. The main slot can move to another login: a
 * pin on it that saved only the person must not follow it to another
 * organization of that person.
 */
export function stickyRouteMatchesIdentity(
  assignment: Pick<StickyRouteAssignment, 'accountId' | 'accountIdentity'>,
  accountIdentity: string | undefined,
  present: Iterable<string | undefined>,
) {
  const identity = verifiedStickyRouteIdentity(accountIdentity)
  if (identity === undefined || !assignment.accountIdentity) return false
  return assignment.accountId === STICKY_ROUTING_MAIN_ACCOUNT_ID
    ? savedAccountIs(assignment.accountIdentity, identity, present)
    : sameAccount(assignment.accountIdentity, identity)
}

type SavedPin = StickyRouteAssignment | undefined

/** Whether two copies of a pin name one account, in either form of its id. */
function samePinAccount(a: StickyRouteAssignment, b: StickyRouteAssignment) {
  return (
    a.accountIdentity === b.accountIdentity ||
    (a.accountIdentity !== undefined &&
      b.accountIdentity !== undefined &&
      sameAccount(a.accountIdentity, b.accountIdentity))
  )
}

function samePin(a: SavedPin, b: SavedPin) {
  if (!a || !b) return a === b
  return (
    samePinAccount(a, b) &&
    isDeepStrictEqual(
      { ...a, accountIdentity: undefined },
      { ...b, accountIdentity: undefined },
    )
  )
}

function readInputBytes(input: number | (() => number)): number {
  return typeof input === 'function' ? input() : input
}

export class StickySessionRouter {
  private loaded = false
  private state: StickyRouteState
  private stateMtimeNs: bigint | undefined
  private publicationChain: Promise<void> = Promise.resolve()
  private seedPublication: Promise<void> | undefined
  private readonly changes = new Map<string, StickyRouteChange>()
  /**
   * Longer account ids learned for pins saved with a shorter one. They wait in
   * memory for the next write of this file, by any session.
   */
  private readonly learnedIdentities = new Map<
    string,
    { accountId: string; accountIdentity: string }
  >()
  private readonly retryShutdown = new AbortController()
  private closing: Promise<void> | undefined
  private seedFinalized = false
  private readonly setTimeout: typeof globalThis.setTimeout
  private readonly clearTimeout: typeof globalThis.clearTimeout

  constructor(
    private readonly options: {
      path: string
      now?: () => number
      /** Supply both timer functions to control this router's waits independently of other routers. */
      setTimeout?: typeof globalThis.setTimeout
      clearTimeout?: typeof globalThis.clearTimeout
      assignmentTtlMs?: number
      vaultSeed?: NativeVaultRoutingSeed
      localRecoveryPath?: string
      onLockEvent?: (event: NativeLockEvent) => void
      /**
       * Refuses once a newer version has moved the dataset this routing
       * file belongs to. Every write runs it under the routing file's lock,
       * before any temporary file is created.
       */
      relocationGuard?: { assertNotRelocated(): Promise<void> }
    },
  ) {
    this.setTimeout = options.setTimeout ?? globalThis.setTimeout
    this.clearTimeout = options.clearTimeout ?? globalThis.clearTimeout
    this.state = emptyState(this.now())
  }

  private now() {
    return this.options.now?.() ?? Date.now()
  }

  private async readState(lock?: { assertOwned(): Promise<void> }) {
    const raw = await readFile(this.options.path).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (raw !== undefined) {
      let normalized: StickyRouteState | undefined
      try {
        normalized = normalizeState(JSON.parse(raw.toString('utf8')))
      } catch {
        // Malformed bytes are invalid state, unlike a failed disk read.
      }
      if (normalized) return normalized
      // Request reads never take the routing lock. Only a publisher holding
      // it can move the invalid file it just read under that lock.
      if (lock) await this.setAsideInvalidState(raw, lock)
    }
    return {
      ...emptyState(this.now()),
      ...(this.options.vaultSeed
        ? { vaultLegacySeed: 'pending' as const }
        : {}),
    }
  }

  private async setAsideInvalidState(
    raw: Buffer,
    lock: { assertOwned(): Promise<void> },
  ) {
    const { path, relocationGuard } = this.options
    let moved = false
    try {
      await relocationGuard?.assertNotRelocated()
      const file = await lstat(path)
      // Do not chmod a symlink target or keep a symlink as a private backup.
      if (!file.isFile()) throw new Error('Routing state is not a regular file')
      await lock.assertOwned()
      await chmod(path, 0o600)
      await lock.assertOwned()
      await rename(path, `${path}.invalid-${this.now()}-${randomUUID()}`)
      moved = true
    } catch (cause) {
      throw new InvalidStateRepairError(undefined, { cause })
    } finally {
      const key = `${path}\0${createHash('sha256').update(raw).digest('hex')}`
      if (!warnedInvalidStates.has(key)) {
        warnedInvalidStates.add(key)
        logger.warn(
          'sticky-routing',
          moved
            ? 'invalid state set aside'
            : 'invalid state could not be set aside',
        )
      }
    }
  }

  private async readStateMtimeNs() {
    try {
      return (await stat(this.options.path, { bigint: true })).mtimeNs
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0n
      throw error
    }
  }

  private async refreshStateIfChanged() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.readStateMtimeNs()
      if (this.loaded && before === this.stateMtimeNs) return
      const state = await this.readState()
      const after = await this.readStateMtimeNs()
      if (before !== after) continue
      this.state = state
      this.overlayChanges()
      this.stateMtimeNs = after
      this.loaded = true
      return
    }
    this.state = await this.readState()
    this.overlayChanges()
    this.stateMtimeNs = await this.readStateMtimeNs()
    this.loaded = true
  }

  private async acquireLock(
    wait = true,
    detached = false,
    signal?: AbortSignal,
  ) {
    const observer = nativeLockObserver(this.options.onLockEvent)
    const event = { name: 'write', path: this.options.path, detached }
    observer?.({ ...event, type: 'acquiring' })
    await mkdir(dirname(this.options.path), { recursive: true, mode: 0o700 })
    const deadline = performance.now() + STICKY_ROUTING_LOCK_WAIT_MS
    while (true) {
      signal?.throwIfAborted()
      const lock = await acquireRefreshFileLock({
        name: 'write',
        path: this.options.path,
        ttlMs: STICKY_ROUTING_LOCK_TTL_MS,
        renew: true,
      }).catch((error) => {
        // On Windows, a lock that another process is creating or removing at
        // this moment can refuse to be read. That is a busy lock.
        if (isChangingLockRecord(error, this.options.path, 'write')) return null
        throw error
      })
      if (lock) {
        observer?.({ ...event, type: 'acquired' })
        return {
          assertOwned: () => lock.assertOwned(),
          release: async () => {
            try {
              await lock.release()
            } catch {
              // The state is already written, and a lock that can't be removed
              // expires by itself.
            } finally {
              observer?.({ ...event, type: 'released' })
            }
          },
        }
      }
      observer?.({ ...event, type: 'contended' })
      if (!wait || performance.now() >= deadline) {
        throw new Error('Timed out acquiring sticky routing state lock')
      }
      await new Promise((resolve) =>
        this.setTimeout(resolve, STICKY_ROUTING_LOCK_POLL_MS),
      )
    }
  }

  private recoverLocalPins() {
    const source = this.options.localRecoveryPath
    if (!source || source === this.options.path) return
    const key = JSON.stringify([this.options.path, source])
    let recovery = localRecoveries.get(key)
    if (!recovery) {
      recovery = this.enqueuePublication('recovery', () =>
        this.fillLocalPins(source),
      )
      localRecoveries.set(key, recovery)
    } else {
      const shared = recovery
      this.publicationChain = this.publicationChain.then(() => shared)
    }
  }

  private async fillLocalPins(source: string) {
    const lock = await this.acquireLock(true, true)
    try {
      let legacy: StickyRouteState | undefined
      try {
        legacy = normalizeState(JSON.parse(await readFile(source, 'utf8')))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
      }
      if (!legacy) return
      const state = await this.readState(lock)
      let changed = false
      for (const [key, assignment] of Object.entries(legacy.assignments)) {
        if (
          !/^[0-9a-f]{64}$/.test(key) ||
          Object.hasOwn(state.assignments, key)
        )
          continue
        state.assignments[key] = assignment
        changed = true
      }
      // Imported pins must not replace newer destination choices. Ordinary
      // routing handles expired pins and accounts that no longer exist.
      if (changed) await this.writeState(state, () => lock.assertOwned())
    } finally {
      await lock.release()
    }
  }

  private assignmentIsActive(assignment: StickyRouteAssignment) {
    return (
      assignment.lastSeenAt >=
      this.now() -
        (this.options.assignmentTtlMs ?? STICKY_ROUTING_ASSIGNMENT_TTL_MS)
    )
  }

  private prune(state: StickyRouteState) {
    const cutoff =
      this.now() -
      (this.options.assignmentTtlMs ?? STICKY_ROUTING_ASSIGNMENT_TTL_MS)
    for (const [key, assignment] of Object.entries(state.assignments)) {
      if (assignment.lastSeenAt < cutoff) delete state.assignments[key]
    }
    const entries = Object.entries(state.assignments)
    if (entries.length <= STICKY_ROUTING_MAX_ASSIGNMENTS) return
    entries
      .sort((left, right) => right[1].lastSeenAt - left[1].lastSeenAt)
      .slice(STICKY_ROUTING_MAX_ASSIGNMENTS)
      .forEach(([key]) => {
        delete state.assignments[key]
      })
  }

  private async writeState(
    state: StickyRouteState,
    beforeRename: () => Promise<void>,
  ) {
    await this.options.relocationGuard?.assertNotRelocated()
    // Keep pins well past read expiry so delayed touches and imports can finish.
    // Bound disk retention by age only; a count cap could evict live pins.
    const cutoff =
      this.now() -
      (this.options.assignmentTtlMs ?? STICKY_ROUTING_ASSIGNMENT_TTL_MS) -
      STICKY_ROUTING_DISK_PRUNE_MARGIN_MS
    for (const [key, assignment] of Object.entries(state.assignments)) {
      if (assignment.lastSeenAt < cutoff) delete state.assignments[key]
    }
    state.updatedAt = this.now()
    const tempPath = `${this.options.path}.${randomUUID()}.tmp`
    try {
      await writeFile(tempPath, `${JSON.stringify(state)}\n`, { mode: 0o600 })
      await beforeRename()
      await rename(tempPath, this.options.path)
    } finally {
      await rm(tempPath, { force: true }).catch(() => {})
    }
    // A background merge must not replace newer in-memory session changes.
    // Re-read the atomically published file before the next route decision.
    this.loaded = false
  }

  private async writeResolutionState(
    state: StickyRouteState,
    assertOwned: () => Promise<void>,
    operation: 'touch' | 'delete' | 'assign',
  ) {
    let ownershipLost = false
    try {
      await this.writeState(state, async () => {
        try {
          await assertOwned()
        } catch (error) {
          ownershipLost = true
          throw error
        }
      })
      return 'saved'
    } catch {
      // A failed publication keeps its session change pending for a later retry.
      logger.warn('sticky-routing', 'assignment write refused', {
        operation,
        reason: ownershipLost ? 'ownership-lost' : 'storage-unavailable',
      })
      return ownershipLost ? 'ownership-lost' : 'storage-unavailable'
    }
  }

  /** Queue legacy-pin import in the background; take its writer lease only after verifying a complete roster. */
  async prepareLegacySeed(knownRoster?: NativeVaultRosterDocument | null) {
    const seed = this.options.vaultSeed
    if (!seed || this.seedFinalized || this.seedPublication) return
    if (knownRoster !== undefined && !knownRoster?.complete) return
    this.seedPublication = this.enqueuePublication('seed', async () => {
      const roster =
        knownRoster === undefined
          ? await readVaultRoster(seed.roster)
          : knownRoster
      if (!roster?.complete) return
      const lock = await this.acquireLock(true, true)
      try {
        const state = await this.readState(lock)
        if (state.vaultLegacySeed !== 'pending') {
          this.seedFinalized = true
          return
        }
        const source = await readNativeVaultLegacyJson(seed.legacyConfig)
        const routes = nativeVaultLegacyRoutes(source, roster)
        const legacy = await readNativeVaultLegacyJson(
          getStickyRoutingStatePath(seed.legacyConfig),
        )
        if (
          isRecord(legacy) &&
          legacy.version === 1 &&
          isRecord(legacy.assignments)
        ) {
          for (const [key, raw] of Object.entries(legacy.assignments)) {
            if (
              !/^[0-9a-f]{64}$/.test(key) ||
              Object.hasOwn(state.assignments, key)
            )
              continue
            const assignment = normalizeAssignment(raw)
            const target = assignment && routes.get(assignment.accountId)
            if (assignment && target)
              state.assignments[key] = {
                ...assignment,
                accountId: target.routeId,
                accountIdentity: target.accountIdentity,
              }
          }
        }
        state.vaultLegacySeed = 'complete'
        // Imported pins fill only missing assignments, leaving existing ones
        // unchanged. Publish the marker and additions in one owned rename.
        await this.writeState(state, () => lock.assertOwned())
        this.seedFinalized = true
      } finally {
        await lock.release()
      }
    }).finally(() => {
      this.seedPublication = undefined
    })
  }

  private logicalAccountId(assignment: StickyRouteAssignment) {
    return assignment.accountId === this.options.vaultSeed?.mainRouteId
      ? STICKY_ROUTING_MAIN_ACCOUNT_ID
      : assignment.accountId
  }

  setVaultSeed(seed: NativeVaultRoutingSeed | undefined) {
    this.options.vaultSeed = seed
  }

  private overlayChanges() {
    for (const [key, change] of this.changes) {
      if (change.assignment)
        this.state.assignments[key] = { ...change.assignment }
      else delete this.state.assignments[key]
    }
    this.applyLearnedIdentities(this.state)
  }

  /**
   * A used pin that saved only the person takes the organization of the account
   * it matched. Otherwise a second organization of that person, added later,
   * would leave it unclear which of the two the pin means.
   */
  private learnIdentity(
    key: string,
    assignment: StickyRouteAssignment,
    identity: string | undefined,
  ) {
    if (
      !identity ||
      !assignment.accountIdentity ||
      identity.length <= assignment.accountIdentity.length
    )
      return
    assignment.accountIdentity = identity
    this.learnedIdentities.set(key, {
      accountId: assignment.accountId,
      accountIdentity: identity,
    })
  }

  private applyLearnedIdentities(state: StickyRouteState) {
    for (const [key, learned] of this.learnedIdentities) {
      const pin = state.assignments[key]
      if (
        pin?.accountId === learned.accountId &&
        pin.accountIdentity &&
        sameAccount(pin.accountIdentity, learned.accountIdentity)
      )
        pin.accountIdentity = learned.accountIdentity
      else this.learnedIdentities.delete(key)
    }
  }

  private enqueuePublication(operation: string, work: () => Promise<void>) {
    const pending = this.publicationChain.then(work).catch((error) => {
      if (error instanceof InvalidStateRepairError) return
      if (operation === 'recovery') {
        logger.warn('sticky-routing', 'local pin recovery unavailable', {
          reason: 'recovery-failed',
        })
        return
      }
      logger.warn('sticky-routing', 'assignment write refused', {
        operation,
        reason: 'storage-unavailable',
      })
    })
    this.publicationChain = pending
    return pending
  }

  private scheduleChange(
    key: string,
    assignment: StickyRouteAssignment | undefined,
    operation: 'touch' | 'assign' | 'delete',
    basedOn?: { assignment: StickyRouteAssignment | undefined },
  ) {
    if (this.closing) return
    const previous = this.changes.get(key)
    this.clearTimeout(previous?.timer)
    const change: StickyRouteChange = {
      assignment: assignment ? { ...assignment } : undefined,
      operation,
      // Replacing an optimistic change doesn't make it the last saved pin.
      base: previous ? previous.base : basedOn,
      attempted: false,
      queued: false,
      retries: 0,
    }
    this.changes.set(key, change)
    this.overlayChanges()
    this.retryChange(key)
  }

  private retryChange(key: string, delayed = false) {
    const change = this.changes.get(key)
    if (!change || change.queued || this.closing) return
    this.clearTimeout(change.timer)
    change.timer = undefined
    change.queued = true
    const replay = change.attempted
    change.attempted = true
    let unavailable = false
    void this.enqueuePublication(change.operation, async () => {
      if (this.changes.get(key) !== change || (delayed && this.closing)) return
      const signal = delayed ? this.retryShutdown.signal : undefined
      try {
        // A clear can be queued before this router has read the file. Capture
        // its starting pin once, without making the caller wait for disk.
        if (!replay && !change.base)
          change.base = {
            assignment: (await this.readState()).assignments[key],
          }
        const lock = await this.acquireLock(true, true, signal)
        try {
          const state = await this.readState(lock)
          // A reset or reassignment may supersede a change while publication waits.
          if (this.changes.get(key) !== change) return
          const current = state.assignments[key]
          // Another router may clear or reassign a pin without advancing its timestamp.
          // Replays only apply to the exact pin (or absence) seen by the decision.
          if (
            replay &&
            (!change.base || !samePin(current, change.base.assignment))
          ) {
            this.changes.delete(key)
            this.loaded = false
            return
          }
          // Re-read under the publication lease and merge only this session, so
          // another project's pins cannot be overwritten by a request snapshot.
          if (change.assignment) {
            if (change.operation === 'touch') {
              if (
                current?.accountId !== change.assignment.accountId ||
                !samePinAccount(current, change.assignment) ||
                current.affinityModelId !== change.assignment.affinityModelId ||
                current.family !== change.assignment.family
              ) {
                if (this.changes.get(key) === change) this.changes.delete(key)
                return
              }
              current.lastSeenAt = Math.max(
                current.lastSeenAt,
                change.assignment.lastSeenAt,
              )
            } else state.assignments[key] = { ...change.assignment }
          } else delete state.assignments[key]
          this.applyLearnedIdentities(state)
          const outcome = await this.writeResolutionState(
            state,
            () => lock.assertOwned(),
            change.operation,
          )
          if (outcome === 'saved') {
            for (const [id, { accountIdentity }] of this.learnedIdentities)
              if (state.assignments[id]?.accountIdentity === accountIdentity)
                this.learnedIdentities.delete(id)
            const latest = this.changes.get(key)
            if (latest === change) this.changes.delete(key)
            else if (latest && latest.base === change.base)
              latest.base = { assignment: state.assignments[key] }
          }
          unavailable = outcome === 'storage-unavailable'
        } finally {
          await lock.release().catch(() => {})
        }
      } catch (error) {
        if (signal?.aborted && error === signal.reason) return
        unavailable = !(error instanceof InvalidStateRepairError)
        throw error
      }
    }).finally(() => {
      change.queued = false
      const delay = STICKY_ROUTING_RETRY_DELAYS[change.retries]
      if (
        !unavailable ||
        delay === undefined ||
        this.closing ||
        this.changes.get(key) !== change
      )
        return
      const timer = this.setTimeout(() => {
        if (change.timer !== timer) return
        change.timer = undefined
        if (this.changes.get(key) !== change || this.closing) return
        change.retries++
        this.retryChange(key, true)
      }, delay)
      change.timer = timer
      timer.unref()
    })
  }

  /** Wait for queued publications, but not a future retry timer. */
  async drain() {
    let pending: Promise<void>
    do {
      pending = this.publicationChain
      await pending
    } while (pending !== this.publicationChain)
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    for (const change of this.changes.values()) this.clearTimeout(change.timer)
    const timer = this.setTimeout(
      () => this.retryShutdown.abort(),
      STICKY_ROUTING_CLOSE_GRACE_MS,
    )
    this.closing = this.drain().finally(() => this.clearTimeout(timer))
    return this.closing
  }

  private selectCandidate(input: {
    state: StickyRouteState
    candidates: readonly StickyRouteCandidate[]
    family: StickyRouteFamily
    modelId?: string
    storage: AccountStorage | null
    inputBytes: number | (() => number)
    usedUpAccountIds?: ReadonlySet<string>
  }) {
    const { candidates } = input
    const now = this.now()
    let weighted = candidates.flatMap((candidate) => {
      const weight = stickyRouteCandidateWeight({
        candidate,
        family: input.family,
        modelId: input.modelId,
        storage: input.storage,
        now,
      })
      return weight > 0 ? [{ candidate, weight }] : []
    })
    if (input.family === 'opus') {
      // Save Fable quota for Fable sessions, but only if an exhausted account
      // still has quota for a new Opus session.
      const depleted = weighted.filter(({ candidate }) =>
        stickyRouteKnownFableExhausted(candidate, input.storage, now),
      )
      if (depleted.length > 0) weighted = depleted
    }
    const usedUp = input.usedUpAccountIds
    if (weighted.length === 0 && usedUp?.size) {
      return candidates
        .filter(
          (candidate) =>
            !usedUp.has(candidate.accountId) &&
            (!knownQuota(candidate.quota) ||
              stickyRouteCandidateWeight({
                candidate,
                family: input.family,
                modelId: input.modelId,
                storage: input.storage,
                now,
                // The killswitch needs a current reading.
                acceptStale: !isKillswitchEnabled(input.storage),
              }) > 0),
        )
        .sort(
          (left, right) =>
            left.order - right.order ||
            left.accountId.localeCompare(right.accountId),
        )[0]
    }
    if (
      weighted.length === 0 &&
      candidates.every((candidate) => !knownQuota(candidate.quota))
    ) {
      return [...candidates].sort(
        (left, right) =>
          left.order - right.order ||
          left.accountId.localeCompare(right.accountId),
      )[0]
    }

    const pendingBytes = new Map<string, number>()
    for (const assignment of Object.values(input.state.assignments)) {
      const candidate = weighted.find(
        (entry) =>
          entry.candidate.accountId === this.logicalAccountId(assignment),
      )?.candidate
      if (!candidate) continue
      const quota = knownQuota(candidate.quota)
      if (quota && assignment.quotaCheckedAt !== snapshotCheckedAt(quota))
        continue
      pendingBytes.set(
        this.logicalAccountId(assignment),
        (pendingBytes.get(this.logicalAccountId(assignment)) ?? 0) +
          assignment.initialInputBytes,
      )
    }

    if (!weighted.length) return undefined
    const inputBytes = readInputBytes(input.inputBytes)
    return weighted
      .map(({ candidate, weight }) => ({
        candidate,
        score:
          ((pendingBytes.get(candidate.accountId) ?? 0) + inputBytes) /
          Math.max(weight, MIN_WEIGHT),
      }))
      .sort(
        (left, right) =>
          left.score - right.score ||
          left.candidate.order - right.candidate.order ||
          left.candidate.accountId.localeCompare(right.candidate.accountId),
      )[0]?.candidate
  }

  /** Read a published pin without loading, touching, pruning or publishing it. */
  peekAssignment(sessionId: string, affinityModelId?: string) {
    const assignment = this.state.assignments[sessionKey(sessionId)]
    if (
      !assignment ||
      !this.assignmentIsActive(assignment) ||
      (affinityModelId !== undefined &&
        assignment.affinityModelId !== affinityModelId)
    )
      return undefined
    return { ...assignment, accountId: this.logicalAccountId(assignment) }
  }

  /** Load the current pin without touching or publishing it. An unreadable pin
   * omits the advisory hint; normal route resolution still validates its state. */
  async readAssignment(sessionId: string) {
    try {
      await this.refreshStateIfChanged()
      return this.peekAssignment(sessionId)
    } catch {
      return undefined
    }
  }

  async resolve(input: {
    sessionId: string
    family: StickyRouteFamily
    modelId?: string
    affinityModelId?: string
    candidates: readonly StickyRouteCandidate[]
    retainAccountIds: ReadonlySet<string>
    /** Verified UUIDs for every vault account the host retains, even when quota prevents selection. Omit when credentials are stored by the host instead of the vault. */
    accountIdentities?: ReadonlyMap<string, string>
    storage: AccountStorage | null
    /** A size callback is only needed when placing the session, not when retaining its pin. */
    inputBytes: number | (() => number)
    preferredAccountId?: string
    /** Prefer live cache activity over the sticky assignment when choosing our own retry. */
    preferWarmRetryAccount?: boolean
    /** Include the host's retry filters in diagnostics, even for accounts not passed to the resolver. */
    retryPool?: () => readonly RetryAccountCandidate[]
    /** Account ID from routing advice the host could not admit. */
    rejectedRoutingAccountId?: string
    excludeAccountIds?: ReadonlySet<string>
    /** Leave the current pin intact when selection cannot offer an account. */
    preserveOnNoCandidate?: boolean
    /**
     * Logins with a used-up included limit. When they leave no login with a
     * current reading above its floor, the next one in roster order serves with
     * its last reading, as in the ordered modes.
     */
    usedUpAccountIds?: ReadonlySet<string>
    /** Routing already applied the quota reserve; select its admitted candidate without local quota weighting. */
    routingAccountId?: string
  }): Promise<StickyRouteResolution | null> {
    requestSignal()?.throwIfAborted()
    if (!input.sessionId) return null
    this.recoverLocalPins()
    await this.prepareLegacySeed()
    await this.refreshStateIfChanged().catch(() => {})
    requestSignal()?.throwIfAborted()
    const key = sessionKey(input.sessionId)
    const affinityModelId = input.affinityModelId ?? input.modelId
    const matchesAffinity = (assignment: StickyRouteAssignment) =>
      stickyRouteMatchesAffinity(assignment, input.family, affinityModelId)
    const identityForAccount = (accountId: string) =>
      verifiedStickyRouteIdentity(input.accountIdentities?.get(accountId))
    const matchesAccountIdentity = (assignment: StickyRouteAssignment) => {
      if (!input.accountIdentities) return true
      return stickyRouteMatchesIdentity(
        assignment,
        input.accountIdentities.get(this.logicalAccountId(assignment)),
        input.accountIdentities.values(),
      )
    }
    const canSelect = (candidate: StickyRouteCandidate) =>
      !input.excludeAccountIds?.has(candidate.accountId) &&
      (!input.accountIdentities ||
        identityForAccount(candidate.accountId) !== undefined)
    const candidates = input.candidates.filter(canSelect)
    const routed = input.routingAccountId
      ? candidates.find(
          (candidate) => candidate.accountId === input.routingAccountId,
        )
      : undefined
    const retryNow = this.now()
    let warmRejection: WarmRetryRejection | undefined
    const warmRetry = (() => {
      if (!input.preferWarmRetryAccount || routed) return undefined
      const warm = sessionCacheActivity.warmRetryAccount(
        input.sessionId,
        input.candidates,
        (candidate) => candidate.accountId,
        retryNow,
      )
      if (!warm) return undefined
      if (!canSelect(warm)) {
        warmRejection = input.excludeAccountIds?.has(warm.accountId)
          ? 'excluded'
          : 'missing-identity'
        return undefined
      }
      if (
        warm.extraUsage ||
        stickyQuotaBlockerInForce({
          quota: warm.quota,
          modelId: input.modelId,
          now: retryNow,
        })
      ) {
        warmRejection = 'quota-exhausted'
        return undefined
      }
      const quota = knownQuota(warm.quota)
      if (!quota) {
        if (candidates.every((candidate) => !knownQuota(candidate.quota)))
          return warm
        warmRejection = 'quota-unknown'
        return undefined
      }
      if (
        stickyRouteCandidateWeight({
          candidate: warm,
          family: input.family,
          modelId: input.modelId,
          storage: input.storage,
          now: retryNow,
          onPolicyBlock: (limit) => {
            warmRejection ??= limit
          },
        }) > 0
      )
        return warm
      warmRejection ??= stickyQuotaSnapshotIsFresh(
        quota,
        input.storage,
        retryNow,
        input.modelId,
      )
        ? 'quota-invalid'
        : 'quota-stale'
      return undefined
    })()
    const retryPick =
      (input.preferWarmRetryAccount ? routed : undefined) ?? warmRetry
    const cached = this.state.assignments[key]
    const logChoice = (accountId: string) => {
      if (!input.preferWarmRetryAccount) return
      logRetryAccountChoice({
        sessionId: input.sessionId,
        accountId,
        modelId: input.modelId,
        family: input.family,
        storage: input.storage,
        routingUsable: routed !== undefined,
        routingAccountId:
          input.routingAccountId ?? input.rejectedRoutingAccountId,
        pinnedAccountId: cached && this.logicalAccountId(cached),
        preferredAccountId: input.preferredAccountId,
        now: retryNow,
        warmRejection,
        candidates: () => {
          const entries = new Map(
            input
              .retryPool?.()
              .map((entry) => [entry.candidate.accountId, entry]),
          )
          for (const candidate of input.candidates) {
            const previous = entries.get(candidate.accountId)
            entries.set(candidate.accountId, {
              ...previous,
              candidate,
              ineligibleReason: !canSelect(candidate)
                ? input.excludeAccountIds?.has(candidate.accountId)
                  ? 'excluded'
                  : 'missing-identity'
                : undefined,
            })
          }
          return [...entries.values()]
        },
      })
    }
    if (
      cached &&
      this.assignmentIsActive(cached) &&
      matchesAffinity(cached) &&
      matchesAccountIdentity(cached) &&
      (!retryPick || this.logicalAccountId(cached) === retryPick.accountId) &&
      input.retainAccountIds.has(this.logicalAccountId(cached)) &&
      !input.excludeAccountIds?.has(this.logicalAccountId(cached))
    ) {
      this.learnIdentity(
        key,
        cached,
        identityForAccount(this.logicalAccountId(cached)),
      )
      if (
        !this.changes.has(key) &&
        this.now() - cached.lastSeenAt >= STICKY_ROUTING_TOUCH_INTERVAL_MS
      ) {
        commitRequestChange(() => {
          const base = { assignment: { ...cached } }
          cached.lastSeenAt = this.now()
          this.scheduleChange(key, cached, 'touch', base)
        })
      }
      commitRequestChange(() => this.retryChange(key))
      logChoice(this.logicalAccountId(cached))
      return {
        accountId: this.logicalAccountId(cached),
        assignment: { ...cached },
        created: false,
        migrated: false,
      }
    }

    // Route decisions use the atomically published state, never a writer lease.
    const state = structuredClone(this.state)
    const save = (operation: 'touch' | 'delete' | 'assign') => {
      commitRequestChange(() =>
        this.scheduleChange(key, state.assignments[key], operation, {
          assignment: cached && { ...cached },
        }),
      )
    }
    this.prune(state)
    const current = state.assignments[key]
    if (
      current &&
      matchesAffinity(current) &&
      matchesAccountIdentity(current) &&
      (!retryPick || this.logicalAccountId(current) === retryPick.accountId) &&
      input.retainAccountIds.has(this.logicalAccountId(current)) &&
      !input.excludeAccountIds?.has(this.logicalAccountId(current))
    ) {
      this.learnIdentity(
        key,
        current,
        identityForAccount(this.logicalAccountId(current)),
      )
      current.lastSeenAt = this.now()
      save('touch')
      logChoice(this.logicalAccountId(current))
      return {
        accountId: this.logicalAccountId(current),
        assignment: { ...current },
        created: false,
        migrated: false,
      }
    }
    const affinityChanged = Boolean(current && !matchesAffinity(current))
    const identityChanged = Boolean(current && !matchesAccountIdentity(current))
    if (affinityChanged || identityChanged) {
      delete state.assignments[key]
    }
    // Keep an eligible pin above, but never let a positive extra-usage weight
    // compete with included quota for a new placement, even a preferred one.
    const placementCandidates =
      candidates.some((candidate) => candidate.extraUsage) &&
      candidates.some(
        (candidate) =>
          !candidate.extraUsage &&
          stickyRouteCandidateWeight({ ...input, candidate, now: retryNow }) >
            0,
      )
        ? candidates.filter((candidate) => !candidate.extraUsage)
        : candidates
    const preferred =
      !affinityChanged && !identityChanged && input.preferredAccountId
        ? placementCandidates.find(
            (candidate) =>
              candidate.accountId === input.preferredAccountId &&
              stickyRouteCandidateWeight({
                candidate,
                family: input.family,
                modelId: input.modelId,
                storage: input.storage,
                now: this.now(),
              }) > 0,
          )
        : undefined
    const selected =
      input.routingAccountId && !input.preferWarmRetryAccount
        ? routed
        : (retryPick ??
          preferred ??
          this.selectCandidate({
            ...input,
            candidates: placementCandidates,
            state,
          }))
    if (!selected) {
      if (current && !input.preserveOnNoCandidate) {
        delete state.assignments[key]
        save('delete')
      }
      return null
    }
    const now = this.now()
    const selectedQuota = knownQuota(selected.quota)
    const assignment: StickyRouteAssignment = {
      accountId: selected.accountId,
      ...(input.accountIdentities
        ? { accountIdentity: identityForAccount(selected.accountId) }
        : {}),
      family: input.family,
      affinityModelId,
      assignedAt: now,
      lastSeenAt: now,
      initialInputBytes: Math.max(1, readInputBytes(input.inputBytes)),
      quotaCheckedAt: selectedQuota ? snapshotCheckedAt(selectedQuota) : 0,
    }
    state.assignments[key] = assignment
    save('assign')
    logChoice(selected.accountId)
    return {
      accountId: selected.accountId,
      assignment: { ...assignment },
      created: !current,
      migrated: Boolean(
        current &&
          (identityChanged || current.accountId !== selected.accountId),
      ),
    }
  }

  /**
   * Store the login that just served a session, unless its assignment already
   * names that login. Shared routing's answers are stored when they are taken,
   * but a login chosen by local order after routing gave no answer is not. The
   * next choice and the keep-warm check would otherwise still see the old one.
   * This never rejects, and runs apart from the request that calls it.
   */
  async recordServed(input: {
    sessionId: string
    accountId: string
    modelId?: string
    snapshot: Pick<NativeAccountSnapshot, 'mode' | 'accounts'>
  }) {
    const { accountId, sessionId, modelId, snapshot } = input
    const accountIdentities =
      snapshot.mode === 'claustrum'
        ? new Map(
            snapshot.accounts.flatMap((account) =>
              account.accountIdentity
                ? [[account.id, account.accountIdentity] as const]
                : [],
            ),
          )
        : undefined
    try {
      await runWithRequestSignal(undefined, async () => {
        const pin = await this.readAssignment(sessionId)
        if (
          pin?.accountId === accountId &&
          (!accountIdentities ||
            stickyRouteMatchesIdentity(
              pin,
              accountIdentities.get(accountId),
              accountIdentities.values(),
            ))
        )
          return
        await this.resolve({
          sessionId,
          modelId,
          accountIdentities,
          family: stickyRouteFamilyForModel(modelId),
          candidates: [{ accountId, order: 0, quota: { kind: 'unknown' } }],
          retainAccountIds: new Set([accountId]),
          routingAccountId: accountId,
          storage: null,
          inputBytes: 1,
          preserveOnNoCandidate: true,
        })
      })
    } catch {
      logger.warn('sticky-routing', 'served login could not be stored')
    }
  }

  async clear(sessionId: string) {
    if (!sessionId) return
    this.recoverLocalPins()
    this.scheduleChange(sessionKey(sessionId), undefined, 'delete')
  }
}
