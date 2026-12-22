import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { canonicalFilePathSync } from '@cortexkit/common-auth/fs'

import { personUuidOf, sameAccount } from './account-identity.ts'
import {
  type AccountOperationError,
  type AccountQuotaWindow,
  type AccountStorage,
  type FallbackAccount,
  getClaustrumMode,
  isOAuthAccount,
  isPermanentRefreshError,
  killswitchPassesPolicy,
  type OAuthQuotaSnapshot,
  type PrimeUsageCounters,
  quotaBackoffActive,
  quotaSnapshotOmitsFiveHour,
  quotaSnapshotPassesPolicy,
} from './accounts.ts'
import {
  CatalogTrustRefusal,
  requireCatalogTrust,
} from './catalog-trust-guard.ts'
import { getHostDataHome } from './host-paths.ts'
import { logger } from './logger.ts'
import {
  CLAUDE_HAIKU_4_5_MODEL_ID,
  CLAUDE_HAIKU_4_5_PRICING,
} from './models.ts'
import type { NativeAccountRuntime } from './native-account-runtime.ts'
import { nativeAccountCanServe } from './native-account-view.ts'
import { classifySafeErrorForLog } from './native-usage-publication.ts'
import {
  ensureHolderDirectory,
  ensureWindowsOwnerOnlyDirectory,
} from './owner-only.ts'
import { beginPrimeQuotaCheck } from './prime-refresh-backoff.ts'
import { parseQuotaResetTime } from './reset-time.ts'
import { tokenFingerprint } from './token-fingerprint.ts'

// Re-export pricing for downstream packages that import it through core's
// public surface (the test suite verifies exact per-million-token values).
export { CLAUDE_HAIKU_4_5_PRICING }

/**
 * `/claude-prime` — opt-in 5h quota window priming. Default OFF.
 *
 * Every OAuth account (main + enabled fallbacks) gets one minimal request
 * fired ~60s after its `five_hour.resetsAt`, exactly once across concurrent
 * OpenCode processes. Catch-up on boot; redundancy guard via fresh quota
 * check; cross-process atomic marker claim via exclusive file creation.
 */

export const CLAUDE_PRIME_COMMAND_NAME = 'claude-prime'

export const PRIME_TICK_MS = 60_000
export const PRIME_DUE_OFFSET_MS = 60_000
export const PRIME_MARKER_MAX_AGE_MS = 6 * 60 * 60_000
export const PRIME_POST_FIRE_REFRESH_MS = 90_000
/** Minimum interval between forced quota checks for an unchanged reset epoch. */
export const PRIME_CHECK_THROTTLE_MS = 5 * 60_000

export type PrimeCommandAction =
  | { type: 'status' }
  | { type: 'enable' }
  | { type: 'disable' }
  | { type: 'usage' }

export type PrimeAccountStatus = {
  id: string
  label: string
  nextDueAt?: number
  lastPrimedAt?: number | null
  lastResult?: 'ok' | 'error' | 'skipped'
  usage?: import('./accounts.ts').PrimeUsageCounters
  estimatedCostUsd?: number
}

export type PrimeSendResult =
  | {
      ok: true
      status: number
      ms: number
      usage?: { inputTokens?: number; outputTokens?: number }
    }
  | {
      ok: false
      status?: number
      ms?: number
      error: string
      // A failed Prime can still have reached Anthropic (e.g. a 401 before retry).
      dispatched?: true
      // `vault-cold` is an expected off-path cache warm state, not evidence
      // of a failed provider request, so it must not emit the fire-failure warn.
      reason?: 'token-refresh' | 'vault-cold' | 'send' | 'account-changed'
    }

export type PrimeAccountEvidence = {
  readonly lineage: string
  readonly accountIdentity?: string
}

/** Derive both parts from the authorized credential, not a second slot lookup. */
export async function primeAccountEvidence(
  runtime: Pick<NativeAccountRuntime, 'getOrCreateAuthLineage'>,
  accountId: string,
  fence: Parameters<NativeAccountRuntime['getOrCreateAuthLineage']>[1],
): Promise<PrimeAccountEvidence | undefined> {
  const lineage = await runtime.getOrCreateAuthLineage(accountId, fence)
  if (!lineage) return undefined
  const accountIdentity =
    'accessToken' in fence ? fence.accountIdentity : fence.binding.identity
  return { lineage, accountIdentity }
}

export function primeAccountMatches(
  expected: PrimeAccountEvidence,
  authorized: PrimeAccountEvidence | undefined,
): boolean {
  return (
    expected.lineage === authorized?.lineage &&
    (expected.accountIdentity === undefined ||
      (authorized.accountIdentity !== undefined &&
        sameAccount(expected.accountIdentity, authorized.accountIdentity)))
  )
}

/**
 * Pure command parser — accepts `''` / `on` / `off` and treats anything else
 * as a usage error. Mirrors `parseFastModeCommandAction` shape so all
 * `claude-*` commands stay uniform.
 */
export function parsePrimeCommandAction(input: string): PrimeCommandAction {
  const normalized = input.trim().split(/\s+/).filter(Boolean)
  if (normalized.length === 0) return { type: 'status' }
  if (normalized.length === 1 && normalized[0] === 'on')
    return { type: 'enable' }
  if (normalized.length === 1 && normalized[0] === 'off')
    return { type: 'disable' }
  return { type: 'usage' }
}

/**
 * Per-million-token USD cost projection. Locale-independent math; the display
 * layer is responsible for formatting. Returns 0 for absent counters so
 * pre-fire accounts still get a clean number in the sidebar/dialog.
 */
export function estimatePrimeCostUsd(
  usage?: import('./accounts.ts').PrimeUsageCounters,
): number {
  if (!usage) return 0
  return (
    (usage.inputTokens * CLAUDE_HAIKU_4_5_PRICING.input +
      usage.outputTokens * CLAUDE_HAIKU_4_5_PRICING.output) /
    1_000_000
  )
}

function accountLabel(
  id: string,
  storage: AccountStorage | null,
  fallbackAccount?: { label?: string },
): string {
  if (fallbackAccount?.label?.trim()) return fallbackAccount.label
  if (id === 'main') return 'main'
  // Stale-storage fallback: the caller passed a non-empty storage so prefer
  // the first matching account label.
  const found = storage?.accounts?.find((a) => a.id === id)
  if (found?.label?.trim()) return found.label
  return id
}

/**
 * Project per-account prime status. Enumerates a synthetic `main` plus each
 * enabled OAuth fallback. `nextDueAt` is the stored five-hour reset plus
 * `PRIME_DUE_OFFSET_MS`; null when no reset is known. Manager-transient
 * `lastPrimedAt`/`lastResult` overlay the persisted counters so the dialog and
 * sidebar can show "just attempted" without waiting for the next save.
 */
export function buildPrimeAccountStatuses(
  storage: AccountStorage | null,
  options?: {
    now?: number
    transient?: ReadonlyMap<
      string,
      { lastPrimedAt?: number; lastResult?: 'ok' | 'error' | 'skipped' }
    >
  },
): PrimeAccountStatus[] {
  const transient = options?.transient
  const mainStoredQuota = storage?.quota?.mainQuota
  const mainUsage = storage?.prime?.main
  const mainStatus: PrimeAccountStatus = {
    id: 'main',
    label: 'main',
    nextDueAt: primeNextDueAt(mainStoredQuota?.five_hour),
    lastPrimedAt: transient?.get('main')?.lastPrimedAt ?? null,
    lastResult: transient?.get('main')?.lastResult,
    usage: mainUsage,
    estimatedCostUsd: estimatePrimeCostUsd(mainUsage),
  }

  const fallbacks: PrimeAccountStatus[] = (storage?.accounts ?? [])
    .filter(isOAuthAccount)
    .filter((account) => account.id !== 'main')
    .filter(nativeAccountCanServe)
    .map((account) => ({
      id: account.id,
      label: accountLabel(account.id, storage, account),
      nextDueAt: primeNextDueAt(account.quota?.five_hour),
      lastPrimedAt: transient?.get(account.id)?.lastPrimedAt ?? null,
      lastResult: transient?.get(account.id)?.lastResult,
      usage: account.prime,
      estimatedCostUsd: estimatePrimeCostUsd(account.prime),
    }))

  return [mainStatus, ...fallbacks]
}

function primeNextDueAt(window?: AccountQuotaWindow): number | undefined {
  if (!window?.resetsAt) return undefined
  const ms = parseQuotaResetTime(window.resetsAt)
  if (!Number.isFinite(ms)) return undefined
  return ms + PRIME_DUE_OFFSET_MS
}

/**
 * Pure multi-line status summary shared by the OpenCode dialog, the sidebar
 * expanded row, and the Pi display. Title is stable text the dialog uses to
 * anchor and the orchestrator uses to assert RED.
 */
export function buildPrimeStatusSummary(input: {
  enabled: boolean
  accounts: PrimeAccountStatus[]
}): string {
  const header = input.enabled
    ? '## Claude Prime Status'
    : '## Claude Prime Disabled'
  const lines: string[] = [header, '']
  lines.push(`Status: ${input.enabled ? 'enabled' : 'disabled'}`)
  lines.push('')
  lines.push('Accounts:')
  for (const account of input.accounts) {
    const usage = account.usage
    const count = usage?.count ?? 0
    const due = formatDue(account.nextDueAt)
    const primed = formatPrimed(account.lastPrimedAt, account.lastResult)
    const segments: string[] = [`${account.label}`]
    if (due) segments.push(`next prime ${due}`)
    if (primed) segments.push(primed)
    if (count > 0) {
      segments.push(
        `${count} ${count === 1 ? 'prime' : 'primes'} \u2248 $${formatUsd(
          account.estimatedCostUsd ?? 0,
        )}`,
      )
    }
    lines.push(`- ${segments.join(' · ')}`)
  }
  lines.push('')
  lines.push('Usage: `/claude-prime on`, `/claude-prime off`, or status.')
  return lines.join('\n')
}

function formatDue(nextDueAt: number | null | undefined): string {
  if (typeof nextDueAt !== 'number') return ''
  return new Date(nextDueAt).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  })
}

function formatPrimed(
  lastPrimedAt: number | null | undefined,
  lastResult: 'ok' | 'error' | 'skipped' | undefined,
): string {
  if (typeof lastPrimedAt !== 'number') return ''
  const time = new Date(lastPrimedAt).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  })
  if (lastResult === 'error') return `primed ${time} err`
  if (lastResult === 'skipped') return `primed ${time} skipped`
  return `primed ${time} \u2713`
}

function formatUsd(value: number): string {
  if (value === 0) return '0'
  if (value < 0.0001) return value.toExponential(2)
  return value.toFixed(Math.min(6, Math.max(0, 4)))
}

/**
 * Pure executor — returns markdown text and an optional `updated` envelope.
 * Effects (persistent toggle, manager start/stop) are the caller's job; Pi
 * uses this same function in display-only mode.
 */
export function executePrimeCommand(input: {
  argumentsText: string
  enabled: boolean
  accounts: PrimeAccountStatus[]
}): { text: string; updated?: { enabled: boolean } } {
  const action = parsePrimeCommandAction(input.argumentsText)

  if (action.type === 'status') {
    return {
      text: buildPrimeStatusSummary({
        enabled: input.enabled,
        accounts: input.accounts,
      }),
    }
  }

  if (action.type === 'enable') {
    return {
      text: buildPrimeStatusSummary({
        enabled: true,
        accounts: input.accounts,
      }),
      updated: { enabled: true },
    }
  }

  if (action.type === 'disable') {
    return {
      text: buildPrimeStatusSummary({
        enabled: false,
        accounts: input.accounts,
      }),
      updated: { enabled: false },
    }
  }

  return {
    text: [
      '## Claude Prime Usage',
      '',
      'Usage: `/claude-prime`, `/claude-prime on`, or `/claude-prime off`.',
      '',
      buildPrimeStatusSummary({
        enabled: input.enabled,
        accounts: input.accounts,
      }),
    ].join('\n'),
  }
}

/**
 * Which gate of the eligibility check failed. The manager logs the human
 * reason string on every ineligible account (including API-key and
 * disabled), per the spec's Logging table.
 */
export type PrimeEligibilityReason =
  'not-oauth' | 'disabled' | 'needs-reauth' | 'killswitch' | 'quota-floor'

export type PrimeEligibilityResult =
  { eligible: true } | { eligible: false; reason: PrimeEligibilityReason }

const ELIGIBILITY_REASON_LABEL: Record<PrimeEligibilityReason, string> = {
  'not-oauth': 'API-key account',
  disabled: 'disabled',
  'needs-reauth': 'needs re-login',
  killswitch: 'killswitch',
  'quota-floor': 'quota floor',
}

/**
 * Eligibility check shared by the manager tick and the dialog preview.
 * The manager logs why it skips accounts and checks quota policy separately:
 * a saved window can only block while its reset is still ahead.
 */
export function primeIsEligible(input: {
  storage: AccountStorage | null
  accountId: 'main' | string
  isOAuth: boolean
  isEnabled: boolean
  hasPermanentRefreshError: boolean
  quota?: OAuthQuotaSnapshot
}): PrimeEligibilityResult {
  if (!input.isOAuth) return { eligible: false, reason: 'not-oauth' }
  if (!input.isEnabled) return { eligible: false, reason: 'disabled' }
  if (input.hasPermanentRefreshError)
    return { eligible: false, reason: 'needs-reauth' }
  return { eligible: true }
}

export function primeEligibilityReasonLabel(
  reason: PrimeEligibilityReason,
): string {
  return ELIGIBILITY_REASON_LABEL[reason]
}

export const PRIME_REQUEST_BODY = {
  model: CLAUDE_HAIKU_4_5_MODEL_ID,
  max_tokens: 1,
  system: 'Reply with 1 when you receive 0.',
  messages: [{ role: 'user', content: '0' }],
} as const

export function buildPrimeRequestBody(): {
  model: string
  max_tokens: number
  system: string
  messages: Array<{ role: 'user'; content: string }>
} {
  // Copy to keep callers from accidentally mutating the canonical frozen body.
  return JSON.parse(JSON.stringify(PRIME_REQUEST_BODY))
}

// -- PrimeManager -----------------------------------------------------------

/**
 * Refresh result from a fresh-check. `fresh=false` means the adapter
 * returned a cached snapshot (e.g. quota API in 429-backoff, or another
 * process holds the quota file lock). PrimeManager treats a stale
 * result as "do not claim, retry next tick" so a cached past
 * `resetsAt` can never cause a duplicate prime against an
 * already-started window.
 */
export type PrimeRefreshResult = {
  quota: OAuthQuotaSnapshot
  fresh: boolean
}

type AccountEvaluation = {
  id: 'main' | string
  label: string
  isOAuth: boolean
  isEnabled: boolean
  hasPermanentRefreshError: boolean
  storedQuota?: OAuthQuotaSnapshot
  quotaError?: AccountOperationError
  storedFiveHour?: AccountQuotaWindow
}

function defaultMarkerDir(): string {
  return join(getHostDataHome(), 'cortexkit', 'anthropic-auth', 'prime')
}

const warnedMarkerDirectories = new Set<string>()

export function primeStorageFingerprint(storagePath: string): string {
  const absolutePath = resolve(storagePath)
  let canonicalPath: string
  try {
    if (process.platform === 'win32') {
      canonicalPath = fs.realpathSync(absolutePath)
    } else {
      // Missing files historically hash the configured absolute path, even
      // when an existing parent is an alias. Keep that persisted identity.
      fs.lstatSync(absolutePath)
      canonicalPath = canonicalFilePathSync(absolutePath, fs)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    canonicalPath = absolutePath
  }
  return createHash('sha256').update(canonicalPath).digest('hex').slice(0, 12)
}

export function primeMarkerNamespaceDir(
  markerDir: string,
  storagePath: string,
): string {
  // Legacy root markers are intentionally not migrated: an upgrade may send
  // one extra Haiku request per account, whose usage is measured from response
  // accounting, then the namespaced claim self-heals.
  return join(markerDir, primeStorageFingerprint(storagePath))
}

export function primeAccountMarkerDir(
  markerDir: string,
  storagePath: string,
  accountFingerprint: string,
): string {
  if (!/^[a-f0-9]{12,}$/i.test(accountFingerprint)) {
    throw new Error('Prime account fingerprint must be a hexadecimal digest')
  }
  return join(
    primeMarkerNamespaceDir(markerDir, storagePath),
    accountFingerprint.toLowerCase().slice(0, 12),
  )
}

export function primeMarkerPath(
  markerDir: string,
  accountId: 'main' | string,
  resetsAtEpochMs: number,
): string {
  return join(markerDir, `${encodeURIComponent(accountId)}-${resetsAtEpochMs}`)
}

function primeBootstrapMarkerPath(
  markerDir: string,
  accountId: 'main' | string,
): string {
  return join(markerDir, `${encodeURIComponent(accountId)}-bootstrap`)
}

const claimMarkerSuffix = /-(?:bootstrap|-?\d+)$/

function isClaimMarkerFor(name: string, owner: string): boolean {
  return (
    name.startsWith(owner) &&
    name.slice(owner.length).search(claimMarkerSuffix) === 0
  )
}

function isVerifiedMarkerName(name: string): boolean {
  const digest = name.slice(0, 64)
  return /^[a-f0-9]{64}$/.test(digest) && isClaimMarkerFor(name, digest)
}

function isStorageMarkerName(name: string): boolean {
  const suffixStart = name.search(claimMarkerSuffix)
  if (suffixStart < 1) return false
  const account = name.slice(0, suffixStart)
  try {
    return encodeURIComponent(decodeURIComponent(account)) === account
  } catch {
    return false
  }
}

function verifiedMarkerDigest(accountIdentity: string): string {
  return createHash('sha256').update(accountIdentity).digest('hex')
}

/**
 * The ids one account's verified claims can be under. A local login, an older
 * plugin or an older vault knows only the person, so a claim for an account
 * that also names its organization has to be visible to them too.
 */
function verifiedMarkerIds(accountIdentity: string): string[] {
  return [...new Set([personUuidOf(accountIdentity), accountIdentity])]
}

type RetainedStorageClaim = {
  accountIdentity: string
  file: fs.Stats
}

function primeAccountLabel(
  id: 'main' | string,
  fallback?: FallbackAccount,
): string {
  if (id === 'main') return 'main'
  if (fallback && 'label' in fallback && fallback.label?.trim()) {
    return fallback.label
  }
  return id
}

/**
 * Build the list of accounts the manager should evaluate EVERY tick.
 * Includes disabled and API-key accounts so the eligibility log fires
 * for them too (the spec Logging table mandates the debug log for
 * every non-eligible case so operators can troubleshoot). Filter for
 * the actual fire decision happens via `primeIsEligible`.
 */
function evaluateAccounts(storage: AccountStorage): AccountEvaluation[] {
  const evaluations = [evaluateAccount(storage)]
  for (const account of storage.accounts ?? []) {
    if (account.id === 'main') {
      logger.debug('prime', 'ineligible', {
        account: primeAccountLabel(account.id, account),
        reason: 'reserved-id',
      })
      continue
    }
    evaluations.push(evaluateAccount(storage, account))
  }
  return evaluations
}

function evaluateAccount(
  storage: AccountStorage,
  account?: FallbackAccount,
): AccountEvaluation {
  if (!account) {
    return {
      id: 'main',
      label: 'main',
      isOAuth: true,
      isEnabled:
        getClaustrumMode(storage) !== 'claustrum' ||
        nativeAccountCanServe(storage.claustrum?.primaryAccount),
      hasPermanentRefreshError: isPermanentRefreshError(
        storage.refresh?.mainLastRefreshError,
      ),
      storedQuota: storage.quota?.mainQuota,
      storedFiveHour: storage.quota?.mainQuota?.five_hour,
      quotaError: storage.quota?.mainLastQuotaApiError,
    }
  }
  const oauth = isOAuthAccount(account) ? account : undefined
  return {
    id: account.id,
    label: primeAccountLabel(account.id, account),
    isOAuth: oauth !== undefined,
    isEnabled: nativeAccountCanServe(account),
    hasPermanentRefreshError: isPermanentRefreshError(oauth?.lastRefreshError),
    storedQuota: oauth?.quota,
    storedFiveHour: oauth?.quota?.five_hour,
    quotaError: oauth?.lastQuotaRefreshError,
  }
}

function hasMeasuredRemainingQuota(
  window: AccountQuotaWindow | undefined,
): window is AccountQuotaWindow {
  return !!window && Number.isFinite(window.remainingPercent)
}

function primeQuotaBlock(
  quota: OAuthQuotaSnapshot | undefined,
  storage: AccountStorage,
  accountId: string,
  now: number,
  includeWindow?: (window: AccountQuotaWindow | undefined) => boolean,
): PrimeEligibilityReason | undefined {
  if (
    !killswitchPassesPolicy(
      quota,
      storage,
      accountId,
      CLAUDE_HAIKU_4_5_MODEL_ID,
      now,
      includeWindow,
    )
  )
    return 'killswitch'
  // A partial fresh check can still identify an idle window. The host
  // handles unknown quota when authorizing the actual Prime request.
  if (
    !quotaSnapshotPassesPolicy(
      quota,
      storage,
      includeWindow ?? hasMeasuredRemainingQuota,
    )
  )
    return 'quota-floor'
}

function primeCanCheckQuota(
  evaluation: AccountEvaluation,
  storage: AccountStorage,
  now: number,
): boolean {
  const eligibility = primeIsEligible({
    ...evaluation,
    storage,
    accountId: evaluation.id,
  })
  // A passed or missing reset cannot prove the account still has too little
  // quota. Only a measured window that has not reset can rule out a poll.
  const reason = eligibility.eligible
    ? primeQuotaBlock(
        evaluation.storedQuota,
        storage,
        evaluation.id,
        now,
        (window) =>
          hasMeasuredRemainingQuota(window) &&
          (storedResetMs(window) ?? 0) > now,
      )
    : eligibility.reason
  if (reason) {
    logger.debug('prime', 'ineligible', {
      account: evaluation.label,
      reason: primeEligibilityReasonLabel(reason),
    })
    return false
  }
  if (quotaSnapshotOmitsFiveHour(evaluation.storedQuota)) {
    logger.debug('prime', 'no five-hour limit', { account: evaluation.label })
    return false
  }
  return !quotaBackoffActive(evaluation.quotaError, now)
}

function storedResetMs(window?: AccountQuotaWindow): number | undefined {
  if (!window?.resetsAt) return undefined
  const ms = parseQuotaResetTime(window.resetsAt)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * Scheduler for `/claude-prime`. Mirrors `CacheKeepManager` lifecycle (unref'd
 * 60s interval, idempotent start/stop, swallowed tick errors) but adds the
 * cross-process atomic marker claim before firing, shared across hosts and
 * account stores when the Claude account identity is verified.
 *
 * Dependencies are injected so the manager can be exercised deterministically
 * without filesystem, network, or live OAuth state.
 */
export type PrimeManagerOptions = {
  loadStorage: () => Promise<AccountStorage | null>
  /** Returns the authorized lineage and its verified Claude UUID, when known. */
  getAccountEvidence: (
    accountId: 'main' | string,
  ) => Promise<PrimeAccountEvidence | undefined>
  refreshQuota: (accountId: 'main' | string) => Promise<PrimeRefreshResult>
  sendPrime: (
    accountId: 'main' | string,
    evidence: PrimeAccountEvidence,
  ) => Promise<PrimeSendResult>
  recordSuccess: (
    accountId: 'main' | string,
    usage: { inputTokens?: number; outputTokens?: number },
  ) => Promise<PrimeUsageCounters>
  now?: () => number
  markerDir?: string
  storagePath: string
  setIntervalImpl?: typeof globalThis.setInterval
  clearIntervalImpl?: typeof globalThis.clearInterval
  setTimeoutImpl?: typeof globalThis.setTimeout
  clearTimeoutImpl?: typeof globalThis.clearTimeout
}

export class PrimeManager {
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly setIntervalImpl: typeof globalThis.setInterval
  private readonly clearIntervalImpl: typeof globalThis.clearInterval
  private readonly setTimeoutImpl: typeof globalThis.setTimeout
  private readonly clearTimeoutImpl: typeof globalThis.clearTimeout
  private postFireRefreshTimers = new Set<ReturnType<typeof setTimeout>>()
  private lastForcedCheck = new Map<
    string,
    { at: number; resetEpoch: number | undefined }
  >()
  // Keep losing storage markers visible to older hosts. Only the manager
  // that created one can reuse it; after restart it ages out like any marker.
  private readonly retainedClaims = new Map<string, RetainedStorageClaim>()
  // Set true by `stop()` so a tick already in flight can short-circuit
  // before claim/send, preventing a stale in-flight cycle from firing
  // after `/claude-prime off` or after a newer plugin invocation has
  // replaced this instance.
  private stopped = false
  // The registry replaces this dependency bundle on plugin reload so the
  // singleton manager cannot retain closures from an obsolete plugin context.
  public options: PrimeManagerOptions
  // Per-account transient state from the last ATTEMPT — overlays persisted
  // counters in `stats()` so the sidebar/dialog can show "just attempted"
  // without waiting for the next save. NOT persisted.
  //
  // Crucially, fresh-check skips do NOT touch this map. Only an actual
  // claim+fire attempt mutates it. See `runForAccount` for the invariant
  // (M4): skip is not the same as a successful prime.
  private transient = new Map<
    string,
    { lastPrimedAt: number; lastResult: 'ok' | 'error' | 'skipped' }
  >()
  // Latest cumulative counters returned by recordSuccess. Overlays the
  // persisted counters in stats() before the next load persists them.
  private counters = new Map<'main' | string, PrimeUsageCounters>()
  // Per-account "window active" observation from the most recent fresh
  // check (M4). Surfaced in the status as the rendered "— window active"
  // text; independent of lastPrimedAt/lastResult.
  private windowActive = new Map<'main' | string, number>()

  constructor(options: PrimeManagerOptions) {
    this.options = options
    this.setIntervalImpl = options.setIntervalImpl ?? globalThis.setInterval
    this.clearIntervalImpl =
      options.clearIntervalImpl ?? globalThis.clearInterval
    this.setTimeoutImpl = options.setTimeoutImpl ?? globalThis.setTimeout
    this.clearTimeoutImpl = options.clearTimeoutImpl ?? globalThis.clearTimeout
  }

  updateOptions(options: PrimeManagerOptions): void {
    this.options = options
  }

  start(): void {
    if (this.timer) return
    this.stopped = false
    logger.trace('prime', 'manager started')
    this.timer = this.setIntervalImpl(() => {
      // Caught values can carry provider or host text; log the stage only.
      void this.tick().catch(() => {
        logger.warn('prime', 'tick failed')
      })
    }, PRIME_TICK_MS)
    if (typeof this.timer === 'object' && 'unref' in this.timer) {
      ;(this.timer as { unref?: () => void }).unref?.()
    }
  }

  stop(): void {
    const hadTimer = this.timer !== null
    const hadPostFireRefresh = this.postFireRefreshTimers.size > 0
    this.stopped = true
    if (this.timer) {
      this.clearIntervalImpl(this.timer)
      this.timer = null
    }
    for (const timer of this.postFireRefreshTimers) {
      this.clearTimeoutImpl(timer)
    }
    this.postFireRefreshTimers.clear()
    this.lastForcedCheck.clear()
    if (!hadTimer && !hadPostFireRefresh) return
    logger.trace('prime', 'manager stopped')
  }

  isStopped(): boolean {
    return this.stopped
  }

  async tick(): Promise<void> {
    const now = this.options.now?.() ?? Date.now()
    logger.trace('prime', 'tick start', { now })
    if (this.stopped) {
      logger.trace('prime', 'tick: stopped, aborting')
      return
    }
    // Re-load persisted state at the start of every tick. The previous
    // read may pre-date an `/claude-prime off` from another process or
    // a settings edit.
    const storage = await this.options.loadStorage()
    if (!storage) {
      logger.trace('prime', 'tick: no storage, skipping')
      return
    }
    if (storage.prime?.enabled !== true) {
      logger.trace('prime', 'tick: feature disabled, skipping')
      return
    }
    if (!(await this.privateMarkerDirectory(this.markerRoot())) || this.stopped)
      return
    await this.sweepMarkers(now)
    for (const [path, { file }] of this.retainedClaims) {
      if (now - file.mtimeMs > PRIME_MARKER_MAX_AGE_MS)
        this.retainedClaims.delete(path)
    }
    const evaluations = evaluateAccounts(storage)
    await Promise.all(
      evaluations.map((evaluation) =>
        this.runForAccount(evaluation, storage, now),
      ),
    )
    logger.trace('prime', 'tick end')
  }

  /**
   * Project cumulative per-account status for the sidebar and dialog. Machine
   * values only — formatting belongs in the TUI/sidebar/Pi layer.
   */
  stats(
    storage?: AccountStorage | null,
    nowArg?: number,
  ): PrimeAccountStatus[] {
    const baseStatuses = buildPrimeAccountStatuses(storage ?? null, {
      now: nowArg,
      transient: this.transient,
    })
    if (this.counters.size === 0) return baseStatuses
    return baseStatuses.map((status) => {
      const overlay = this.counters.get(status.id)
      if (!overlay) return status
      return {
        ...status,
        usage: overlay,
        estimatedCostUsd: estimatePrimeCostUsd(overlay),
      }
    })
  }

  /** True if the most recent fresh-check observed the window as already running. */
  isWindowActive(accountId: 'main' | string): boolean {
    return this.windowActive.has(accountId)
  }

  private async runForAccount(
    evaluation: AccountEvaluation,
    storage: AccountStorage,
    now: number,
  ): Promise<void> {
    // The step the current attempt reached. The catch below logs only this
    // fixed label, so provider text and other error details never reach the log.
    let stage: 'fingerprint' | 'marker' | 'claim' | 'refresh' | 'fire' =
      'fingerprint'
    try {
      if (this.stopped) return

      if (!primeCanCheckQuota(evaluation, storage, now)) return

      const storedResetEpoch = storedResetMs(evaluation.storedFiveHour)
      if (
        storedResetEpoch !== undefined &&
        now < storedResetEpoch + PRIME_DUE_OFFSET_MS
      ) {
        // "Not due" is a routine outcome of most ticks, so it logs at trace
        // level rather than as an operator-visible diagnostic.
        logger.trace('prime', 'not due', { account: evaluation.label })
        return
      }

      const evidence = await this.options.getAccountEvidence(evaluation.id)
      if (!evidence) {
        logger.debug('prime', 'credential identity unavailable', {
          account: evaluation.label,
        })
        return
      }
      const accountFingerprint = tokenFingerprint(evidence.lineage)
      const { accountIdentity } = evidence
      const claimIdentity = `${evaluation.id}:${accountFingerprint
        .toLowerCase()
        .slice(0, 12)}`
      stage = 'marker'
      const markerDir = this.markerDir(accountFingerprint)
      const bootstrapMarkerPath = primeBootstrapMarkerPath(
        markerDir,
        evaluation.id,
      )

      const expectedMarkerPath =
        storedResetEpoch === undefined
          ? bootstrapMarkerPath
          : primeMarkerPath(markerDir, evaluation.id, storedResetEpoch)
      if (await this.privateMarkerDirectory(markerDir, false)) {
        try {
          const file = await lstat(expectedMarkerPath)
          // A completed claim makes another forced poll redundant; the normal
          // background refresh will persist the reset when the usage API catches up.
          if (
            !this.retainedStorageClaim(
              expectedMarkerPath,
              accountIdentity,
              file,
            )
          )
            return
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        if (
          storedResetEpoch === undefined &&
          (await this.hasAnyClaimMarker(
            markerDir,
            evaluation.id,
            accountIdentity,
          ))
        ) {
          // The bootstrap sentinel is replaced only after an epoch claim exists.
          // A stale process must observe one side of that transition.
          return
        }
      }
      if (this.stopped) return

      // The quota fresh-check gates the claim; its own failure already logs
      // separately and skips this tick without consuming a claim.
      stage = 'refresh'
      // Binding the throttle to the observed epoch preserves the immediate
      // check when a newly passed reset replaces the previous window.
      const lastForcedCheck = this.lastForcedCheck.get(claimIdentity)
      if (
        lastForcedCheck !== undefined &&
        lastForcedCheck.resetEpoch === storedResetEpoch &&
        now < lastForcedCheck.at + PRIME_CHECK_THROTTLE_MS
      ) {
        return
      }
      const refreshed = await this.checkQuota(evaluation, evidence, 'fresh')
      if (!refreshed) return
      if (refreshed.fresh)
        this.lastForcedCheck.set(claimIdentity, {
          at: now,
          resetEpoch: storedResetEpoch,
        })
      // Re-check stop + persist opt-in after every await boundary so
      // an `/claude-prime off` (or a newer plugin instance's stop())
      // aborts the cycle BEFORE claim or send.
      if (this.stopped) return
      const reloaded = await this.options.loadStorage()
      if (reloaded?.prime?.enabled !== true) return

      const fresh = refreshed.quota
      // Stale fresh-check: the adapter returned a cached snapshot (quota
      // API 429-backoff, another process owns the file lock, or the
      // account was just refreshed by someone else). Skip without
      // claiming — a cached past `resetsAt` would otherwise let us
      // prime against an already-started window. Retry next tick.
      if (!refreshed.fresh) {
        logger.debug('prime', 'stale fresh-check', {
          account: evaluation.label,
        })
        return
      }

      if (quotaSnapshotOmitsFiveHour(fresh)) {
        logger.debug('prime', 'no five-hour limit', {
          account: evaluation.label,
        })
        return
      }

      const quotaBlock = primeQuotaBlock(fresh, reloaded, evaluation.id, now)
      if (quotaBlock) {
        logger.debug('prime', 'ineligible', {
          account: evaluation.label,
          reason: primeEligibilityReasonLabel(quotaBlock),
        })
        return
      }

      const freshResetEpoch = storedResetMs(fresh?.five_hour)
      if (freshResetEpoch !== undefined && freshResetEpoch > now) {
        // Window already started by a real request. Track the active-
        // window observation separately (M4) so the status renderer can
        // show "— window active" without conflating it with a successful
        // prime. Do NOT touch lastPrimedAt / lastResult.
        logger.debug('prime', 'window active', {
          account: evaluation.label,
          resetsAt: fresh.five_hour?.resetsAt,
        })
        this.windowActive.set(evaluation.id, now)
        return
      }
      this.windowActive.delete(evaluation.id)

      const markerEpoch = freshResetEpoch ?? storedResetEpoch
      // Claiming the marker is the cross-process exactly-once gate; only one
      // process per reset epoch reaches the send.
      stage = 'claim'
      const markerPaths = await this.tryClaim(
        evaluation.id,
        accountFingerprint,
        markerEpoch,
        accountIdentity,
      )
      if (!markerPaths) {
        logger.debug('prime', 'claim lost', {
          account: evaluation.label,
          marker: `${evaluation.id}-${markerEpoch ?? 'bootstrap'}`,
        })
        return
      }

      let postClaimStorage: Awaited<
        ReturnType<PrimeManagerOptions['loadStorage']>
      >
      try {
        postClaimStorage = await this.options.loadStorage()
      } catch {
        await Promise.all(markerPaths.map((path) => rm(path, { force: true })))
        this.lastForcedCheck.delete(claimIdentity)
        logger.warn('prime', 'post-claim settings read failed')
        return
      }
      if (this.stopped || postClaimStorage?.prime?.enabled !== true) {
        await Promise.all(markerPaths.map((path) => rm(path, { force: true })))
        return
      }

      // The send and its counter update run only after this process owns the
      // marker; unexpected failures there are reported with the fire stage.
      stage = 'fire'
      await this.fire(
        evaluation,
        now,
        evidence,
        markerPaths,
        claimIdentity,
        markerEpoch === undefined
          ? []
          : [
              bootstrapMarkerPath,
              ...(accountIdentity
                ? verifiedMarkerIds(accountIdentity).map((id) =>
                    this.verifiedMarkerPath(id),
                  )
                : []),
            ],
      )
    } catch {
      logger.warn('prime', 'account evaluation failed', {
        account: evaluation.label,
        stage,
      })
    }
  }

  private async tryClaim(
    accountId: 'main' | string,
    accountFingerprint: string,
    resetsAtEpochMs: number | undefined,
    accountIdentity: string | undefined,
  ): Promise<string[] | null> {
    const dir = this.markerDir(accountFingerprint)
    const markerPath =
      resetsAtEpochMs === undefined
        ? primeBootstrapMarkerPath(dir, accountId)
        : primeMarkerPath(dir, accountId, resetsAtEpochMs)
    // Older hosts claim only the storage marker; always own it first.
    if (!(await this.privateMarkerDirectory(dir))) return null
    let file: fs.Stats | null = null
    if (this.retainedClaims.has(markerPath)) {
      try {
        const existing = await lstat(markerPath)
        if (this.retainedStorageClaim(markerPath, accountIdentity, existing)) {
          // Consume the record before awaiting the UUID claim so concurrent
          // ticks cannot both reuse the same storage marker.
          this.retainedClaims.delete(markerPath)
          file = existing
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    file ??= await this.tryClaimPath(markerPath)
    if (!file) return null
    if (!accountIdentity) return [markerPath]
    if (!(await this.privateMarkerDirectory(this.verifiedMarkerDir()))) {
      await rm(markerPath, { force: true })
      return null
    }
    const verifiedPaths =
      resetsAtEpochMs === undefined &&
      (await this.bootstrapBlocked(accountIdentity))
        ? null
        : await this.tryClaimVerified(accountIdentity, resetsAtEpochMs)
    if (!verifiedPaths) {
      this.retainedClaims.set(markerPath, { accountIdentity, file })
      return null
    }
    return [markerPath, ...verifiedPaths]
  }

  /**
   * Another store may already have retired its bootstrap marker for an epoch
   * this store hasn't seen yet, so any verified claim blocks bootstrap. A claim
   * under the person id alone can be another organization's, so of those only an
   * unfinished bootstrap counts.
   */
  private async bootstrapBlocked(accountIdentity: string): Promise<boolean> {
    const person = personUuidOf(accountIdentity)
    return (await this.readMarkerNames(this.verifiedMarkerDir())).some(
      (name) =>
        isClaimMarkerFor(name, verifiedMarkerDigest(accountIdentity)) ||
        (person !== accountIdentity &&
          name === `${verifiedMarkerDigest(person)}-bootstrap`),
    )
  }

  /**
   * Claim this reset for the account, and return the markers it now owns. An
   * account that names its organization also claims under the person id, for
   * hosts that know only that. Two organizations of one person can share a
   * reset, so that marker holds the digest of the account that wrote it, and
   * one from another organization doesn't block. An empty one, from an older
   * version or an account known only by its person id, does. A claim without a
   * known reset is made under the full id only.
   */
  private async tryClaimVerified(
    accountIdentity: string,
    resetsAtEpochMs: number | undefined,
  ): Promise<string[] | null> {
    const own = this.verifiedMarkerPath(accountIdentity, resetsAtEpochMs)
    const person = personUuidOf(accountIdentity)
    const owned: string[] = []
    if (person !== accountIdentity && resetsAtEpochMs !== undefined) {
      const digest = verifiedMarkerDigest(accountIdentity)
      const shared = this.verifiedMarkerPath(person, resetsAtEpochMs)
      if (await this.tryClaimPath(shared, digest)) owned.push(shared)
      else {
        const owner = await readFile(shared, 'utf8').catch(() => '')
        if (!/^[a-f0-9]{64}$/.test(owner) || owner === digest) return null
      }
    }
    return (await this.tryClaimPath(own)) ? [...owned, own] : null
  }

  private retainedStorageClaim(
    path: string,
    accountIdentity: string | undefined,
    file: fs.Stats,
  ): boolean {
    const retained = this.retainedClaims.get(path)
    if (!retained) return false
    if (
      file.dev !== retained.file.dev ||
      file.ino !== retained.file.ino ||
      file.ctimeMs !== retained.file.ctimeMs
    ) {
      this.retainedClaims.delete(path)
      return false
    }
    return retained.accountIdentity === accountIdentity
  }

  private verifiedMarkerDir(): string {
    return join(this.markerRoot(), 'accounts')
  }

  private verifiedMarkerPath(
    accountIdentity: string,
    resetsAtEpochMs?: number,
  ): string {
    const digest = verifiedMarkerDigest(accountIdentity)
    return join(
      this.verifiedMarkerDir(),
      `${digest}-${resetsAtEpochMs ?? 'bootstrap'}`,
    )
  }

  private async readMarkerNames(dir: string): Promise<string[]> {
    try {
      return await readdir(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private async tryClaimPath(
    markerPath: string,
    content?: string,
  ): Promise<fs.Stats | null> {
    try {
      const file = await open(markerPath, 'wx', 0o600)
      try {
        if (content) await file.writeFile(content)
        return await file.stat()
      } finally {
        await file.close()
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') return null
      throw error
    }
  }

  private async hasAnyClaimMarker(
    dir: string,
    accountId: 'main' | string,
    accountIdentity: string | undefined,
  ): Promise<boolean> {
    const owner = encodeURIComponent(accountId)
    for (const name of await this.readMarkerNames(dir)) {
      if (!isClaimMarkerFor(name, owner)) continue
      const path = join(dir, name)
      if (!this.retainedClaims.has(path)) return true
      try {
        if (
          !this.retainedStorageClaim(path, accountIdentity, await lstat(path))
        )
          return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return false
  }

  private async fire(
    evaluation: AccountEvaluation,
    now: number,
    evidence: PrimeAccountEvidence,
    markerPaths: readonly string[],
    claimIdentity: string,
    bootstrapMarkers: readonly string[],
  ): Promise<void> {
    let result: PrimeSendResult
    try {
      await requireCatalogTrust()
      result = await this.options.sendPrime(evaluation.id, evidence)
    } catch (error) {
      if (error instanceof CatalogTrustRefusal) {
        // No request was sent, so another process may still use this window.
        await Promise.all(markerPaths.map((path) => rm(path, { force: true })))
        this.transient.set(evaluation.id, {
          lastPrimedAt: now,
          lastResult: 'skipped',
        })
        return
      }
      logger.warn('prime', 'prime fire threw', { account: evaluation.label })
      this.transient.set(evaluation.id, {
        lastPrimedAt: now,
        lastResult: 'error',
      })
      return
    }
    if (result.ok || result.dispatched) {
      // Keep the bootstrap marker until a request goes out, so a process
      // without a reset time still sees a claim if the epoch marker is removed.
      await Promise.all(
        bootstrapMarkers.map((path) => rm(path, { force: true })),
      )
    } else if (result.reason === 'account-changed') {
      // No request was sent. A later tick must evaluate the slot again.
      await Promise.all(markerPaths.map((path) => rm(path, { force: true })))
      this.lastForcedCheck.delete(claimIdentity)
      return
    }
    if (this.stopped) return

    if (!result.ok) {
      // `vault-cold` is a cache-warm skip; it is not a provider failure.
      // - `prime token refresh failed` — token-refresh failure
      //   before the request fires (reason: 'token-refresh').
      // - `prime fire failed` — HTTP error / fetch throw /
      //   identity failure during the request (reason: 'send').
      // `result.error` is free text from the sender and may hold a provider
      // response body, so the logs carry only the fixed reason and status.
      if (result.reason === 'token-refresh') {
        logger.warn('prime', 'prime token refresh failed', {
          account: evaluation.label,
          reason: 'token-refresh',
        })
      } else if (result.reason === 'vault-cold') {
        logger.debug('prime', 'prime vault credential cold', {
          account: evaluation.label,
          reason: result.reason,
        })
      } else {
        logger.warn('prime', 'prime fire failed', {
          account: evaluation.label,
          status: result.status,
          reason: 'send',
        })
      }
      this.transient.set(evaluation.id, {
        lastPrimedAt: now,
        lastResult: result.reason === 'vault-cold' ? 'skipped' : 'error',
      })
      return
    }

    const usage = {
      inputTokens: result.usage?.inputTokens,
      outputTokens: result.usage?.outputTokens,
    }
    try {
      const counters = await this.options.recordSuccess(evaluation.id, usage)
      if (this.stopped) {
        // If stopped mid-fire, roll back the transient so a later
        // `stats()` does not report a phantom success.
        this.transient.delete(evaluation.id)
        this.counters.delete(evaluation.id)
        return
      }
      this.counters.set(evaluation.id, counters)
      this.transient.set(evaluation.id, {
        lastPrimedAt: now,
        lastResult: 'ok',
      })
      logger.info('prime', 'prime fired', {
        account: evaluation.label,
        status: result.status,
        ms: result.ms,
        usage: {
          inputTokens: counters.inputTokens,
          outputTokens: counters.outputTokens,
        },
      })
      this.schedulePostFireRefresh(evaluation, evidence)
    } catch {
      // Persisting usage counters failed. Log the failed step, but keep the
      // claim marker file so this quota window still counts as attempted;
      // the next prime happens after the next five-hour reset.
      logger.warn('prime', 'recordSuccess failed', {
        account: evaluation.label,
      })
      this.transient.set(evaluation.id, {
        lastPrimedAt: now,
        lastResult: 'error',
      })
    }
  }

  private async checkQuota(
    evaluation: AccountEvaluation,
    evidence: PrimeAccountEvidence,
    purpose: 'fresh' | 'post-fire',
  ): Promise<PrimeRefreshResult | undefined> {
    const now = this.options.now ?? Date.now
    const finish = beginPrimeQuotaCheck(evidence.lineage, now())
    if (!finish) return
    let outcome: Parameters<typeof finish>[0] = 'skipped'
    try {
      // Another manager or background poll may have published a cooldown
      // while this tick was checking credentials and markers.
      const storage = await this.options.loadStorage()
      if (this.stopped || storage?.prime?.enabled !== true) return
      const account =
        evaluation.id === 'main'
          ? undefined
          : storage.accounts.find((row) => row.id === evaluation.id)
      if (evaluation.id !== 'main' && !account) return
      if (
        !primeCanCheckQuota(evaluateAccount(storage, account), storage, now())
      )
        return
      if (purpose === 'post-fire') {
        const current = await this.options.getAccountEvidence(evaluation.id)
        if (this.stopped || !primeAccountMatches(evidence, current)) return
      }
      const refreshed = await this.options.refreshQuota(evaluation.id)
      if (refreshed.fresh) outcome = 'success'
      return refreshed
    } catch (error) {
      const { code } = classifySafeErrorForLog(error)
      // The usage check owns the 429 deadline; a Prime timer could delay its
      // retry even after the usage check is allowed again.
      if (code !== 'HTTP_429') outcome = 'failure'
      const payload = { account: evaluation.label, code }
      if (purpose === 'fresh') logger.warn('prime', 'refresh failed', payload)
      else logger.debug('prime', 'post-fire refresh failed', payload)
    } finally {
      finish(outcome, now())
    }
  }

  private schedulePostFireRefresh(
    evaluation: AccountEvaluation,
    evidence: PrimeAccountEvidence,
  ): void {
    // Unified fire-response headers can arm the window instantly on newer
    // trees. This branch predates header harvesting, so a delayed poll captures
    // the reset after the usage API's observed propagation lag.
    const timer = this.setTimeoutImpl(() => {
      this.postFireRefreshTimers.delete(timer)
      if (this.stopped) return
      void this.checkQuota(evaluation, evidence, 'post-fire')
    }, PRIME_POST_FIRE_REFRESH_MS)
    this.postFireRefreshTimers.add(timer)
    if (typeof timer === 'object' && 'unref' in timer) {
      ;(timer as { unref?: () => void }).unref?.()
    }
  }

  private async sweepMarkers(now: number): Promise<void> {
    const dir = this.storageMarkerDir()
    let swept = await this.sweepMarkerDirectory(
      this.verifiedMarkerDir(),
      now,
      isVerifiedMarkerName,
    )
    if (await this.privateMarkerDirectory(dir, false)) {
      for (const name of await this.readMarkerNames(dir)) {
        if (/^[a-f0-9]{12}$/.test(name)) {
          swept += await this.sweepMarkerDirectory(
            join(dir, name),
            now,
            isStorageMarkerName,
          )
        }
      }
    }
    if (swept > 0) {
      logger.trace('prime', 'swept stale markers', { swept })
    }
  }

  private async sweepMarkerDirectory(
    dir: string,
    now: number,
    matches: (name: string) => boolean,
  ): Promise<number> {
    if (!(await this.privateMarkerDirectory(dir, false))) return 0
    const entries = await this.readMarkerNames(dir)
    let swept = 0
    for (const entry of entries) {
      if (!matches(entry)) continue
      try {
        const path = join(dir, entry)
        const s = await lstat(path)
        if (s.isFile() && now - s.mtimeMs > PRIME_MARKER_MAX_AGE_MS) {
          await rm(path, { force: true })
          swept += 1
        }
      } catch {
        // Markers can vanish between listing and deletion.
      }
    }
    return swept
  }

  private markerRoot(): string {
    return this.options.markerDir ?? defaultMarkerDir()
  }

  private async privateMarkerDirectory(
    path: string,
    create = true,
  ): Promise<boolean> {
    const directory = resolve(path)
    const root = resolve(this.markerRoot())
    const parent = dirname(directory)
    if (directory !== root && parent !== root) {
      // Check the storage namespace before touching its account directory.
      if (
        dirname(parent) !== root ||
        !(await this.privateMarkerDirectory(parent, create))
      )
        return false
    }
    const explicit = this.options.markerDir !== undefined
    try {
      let stat = await lstat(directory).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined
          throw error
        },
      )
      if (!stat) {
        if (!create) return false
        if (explicit && process.platform !== 'win32') {
          // An explicit path retains its non-recursive creation policy.
          await mkdir(directory, { mode: 0o700 }).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code !== 'EEXIST') throw error
            },
          )
        } else {
          await ensureHolderDirectory(directory)
        }
        stat = await lstat(directory)
      }
      if (!stat.isDirectory()) throw new Error('Not a directory')
      if (await ensureWindowsOwnerOnlyDirectory(directory, undefined, false))
        return true
      if (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0)
        throw new Error('Unsafe directory')
      if (explicit && (stat.mode & 0o7777) !== 0o700)
        await chmod(directory, 0o700)
      return true
    } catch {
      if (!warnedMarkerDirectories.has(directory)) {
        warnedMarkerDirectories.add(directory)
        logger.warn('prime', 'private directory refused', { directory })
      }
      return false
    }
  }

  private storageMarkerDir(): string {
    return primeMarkerNamespaceDir(this.markerRoot(), this.options.storagePath)
  }

  private markerDir(accountFingerprint: string): string {
    return primeAccountMarkerDir(
      this.markerRoot(),
      this.options.storagePath,
      accountFingerprint,
    )
  }
}
