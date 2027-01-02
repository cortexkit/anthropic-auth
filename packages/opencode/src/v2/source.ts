import { setTimeout as sleep } from 'node:timers/promises'
import {
  type AnthropicBillingWarming,
  assignedRoutingAccount,
  backgroundExtraUsageBlocked,
  type ClaudeGateway,
  ConfirmedRefusals,
  chooseExhaustedWindow,
  classifyQuotaExhaustionFromHeaders,
  claudeGatewayModelUrl,
  confirmedRefusalLogin,
  createExhaustedNoRouteResponse,
  createNativeLocalNoRouteError,
  createNativeUsagePublisher,
  createNativeVaultNoRouteResponse,
  createQuotaRefusalResponse,
  DEFAULT_REFUSAL_FALLBACK_MODE,
  decideStickyQuotaFailure,
  describeUsedUpAccounts,
  effectiveRelayTransport,
  extraUsagePollIsFresh,
  foregroundExtraUsagePolicy,
  formatNativeValidationBackoffMessage,
  getClaudeCodeIdentityForVerifiedAccount,
  getKillswitchThresholdsForAccount,
  getMaxSameAccountWait,
  getQuotaCheckIntervalMs,
  getQuotaNextRefreshAt,
  getRoutingMode,
  getScopedQuotaWindowForModel,
  getUseExtraUsage,
  getWaitForReset,
  hasSharedRouting,
  hasUnreadAccount,
  isDumpPersistentlyEnabled,
  isKillswitchEnabled,
  isNativeTransientAccountError,
  isNativeVaultLoginRefusal,
  isQuotaBearingHeaderFrame,
  joinQuota,
  localMessageThreadCredential,
  logger,
  logRetryAccountChoice,
  MAX_HOST_RETRY_MS,
  type NativeAccountPolicy,
  NativeAccountRefusal,
  type NativeAccountRefusalReason,
  type NativeAccountRuntime,
  type NativeAccountSnapshot,
  type NativeAccountView,
  type NativeApiSubject,
  NativeCustodyError,
  type NativeVaultLoginRefusalCode,
  type NativeCustodyReceipt,
  type NativeLocalCredentialValidation as NativeKnownCredentialSubject,
  type NativePoolPaths,
  type NativeQuotaObservation,
  NativeTransientAccountError,
  NativeVaultNoAccountError,
  NativeVaultQuotaPolicyError,
  nativeAccountCanServe,
  nativeAccountPolicy,
  nativeLocalAccountRefusal,
  nativeLocalQuotaLineage,
  nativeValidationRetryAt,
  normalizeQuotaHeaders,
  type OAuthQuotaSnapshot,
  type PrimeAccountEvidence,
  type ProvedLimitWindow,
  type ProviderAccountUuid,
  passedLimitWindow,
  peekRoutingAccount,
  personUuidOf,
  primeAccountEvidence,
  provedLimitWindows,
  quotaAccountsConflict,
  quotaPollProvesGeneralExhaustion,
  quotaRefusalDetails,
  quotaRefusalRetryAfterSeconds,
  quotaRefusalTiming,
  quotaSnapshotCheckedAt,
  quotaSnapshotHasNoLimits,
  quotaSnapshotHasStandardWindows,
  quotaWindowHasReset,
  RELAY_PROXY_REFUSAL,
  type RetryAccountCandidate,
  RoutingRefusalError,
  type RoutingReportSend,
  type RoutingWaitClock,
  raceWithSignal,
  readNativeAccountsForRequest,
  readSessionCachePolicy,
  readThreeWayBoolean,
  relayProxyApplies,
  remapModelId,
  reportSessionCacheTouch,
  requestCacheLifetimeMs,
  requestSignal,
  resolveClaudeModelCapabilities,
  routingHasHeldAccount,
  routingSend,
  runWithChildRequestSignal,
  type StickyQuotaBlocker,
  type StickyQuotaExhaustion,
  type StickyQuotaRefusalObservation,
  StickyQuotaRefusals,
  StickyQuotaRetryCounter,
  StickySessionRouter,
  sameAccount as sameClaudeAccount,
  sessionCacheActivity,
  setDumpEnabled,
  shouldFallbackStatus,
  startRoutingWait,
  stickyQuotaAdmissionIsFresh,
  stickyQuotaBlockerInForce,
  stickyQuotaSnapshotIsFresh,
  stickyRetainRetryHeaders,
  stickyRetryAfterWithJitter,
  stickyRouteCandidateWeight,
  stickyRouteFamilyForModel,
  vaultBillingSignIn,
  type WarmRetryRejection,
  warnClaudeGatewayRelayIgnored,
  warnRelayProxyRefused,
} from '@cortexkit/anthropic-auth-core'
import {
  AccountLimitError,
  AccountUnavailableError,
  type ChooseAccountInput,
  type ChooseAccountResult,
  type HeaderEdits,
  type LimitSignal,
  MAX_TERMINAL_HOLD_MS,
  type RequestScope,
  type RetryHold,
} from '@cortexkit/common-auth/opencode2'
import { extractAnthropicRequestId } from '../billing-lineage'
import { isMainAnthropicStep } from '../request-class'
import {
  createRoutingRelay,
  type RoutingChoice,
  routingCandidates,
  routingChoiceMatches,
  routingWarmCredential,
} from '../routing-relay'
import { formatPrimeTime } from '../sidebar-state'
import {
  type AccountChoiceInput,
  type NativeAnthropicAttemptContext,
  type NativeAnthropicAuthorization,
  type NativeAnthropicBodyOptions,
  type NativeAnthropicObservedSend,
  type NativeAnthropicRequestContext,
  type NativeAnthropicResponseContext,
  type NativeAnthropicResponseOptions,
  type NativeAnthropicSendScope,
  type NativeAnthropicSource,
  NativeAnthropicTransportRefusal,
} from './adapter'

/**
 * Identifies the account and credential version that served a send, so a
 * later 401 or quota reading is recorded against that exact version. It never
 * holds OAuth tokens, API keys or the private vault authorization receipt.
 */
export type NativeSourceProvenance =
  | { readonly kind: 'local'; readonly subject: NativeKnownCredentialSubject }
  | {
      readonly kind: 'vault'
      readonly credentialId: string
      readonly recordVersion: number
    }
  | { readonly kind: 'api'; readonly subject: NativeApiSubject }

type Authorization = NativeAnthropicAuthorization<NativeSourceProvenance>
const servingLogin = (provenance: NativeSourceProvenance) =>
  provenance.kind === 'vault'
    ? provenance.credentialId
    : provenance.kind === 'local'
      ? localMessageThreadCredential(provenance.subject.binding)
      : undefined

type OnAccountRefusal = (reason: NativeAccountRefusalReason) => void
type State = {
  readonly scope: NativeAnthropicSendScope & RequestChain
  readonly requestedModelID?: string
  readonly mainStep?: boolean
  readonly refusalSelection?: StickyQuotaRefusalObservation<RoutingLogin>
  stickyStreamAcceptance?: StickyQuotaRefusalObservation<RoutingLogin>
  /**
   * The model the send was authorized for, resolved as the account chooser
   * resolves it. Body rewriting can later name another serving model, but a
   * routing reservation was granted for this one.
   */
  readonly reservationModelID?: string
  /**
   * For a host retry that makes an attempt's send again (the relay's direct
   * resend or the resend with a rotated credential), the earlier attempt
   * whose routing hold this send continues.
   */
  readonly heldFrom?: string
  readonly active: AbortController
  readonly account: NativeAccountView
  readonly snapshot?: NativeAccountSnapshot
  readonly receipt?: NativeCustodyReceipt
  readonly access?: string
  readonly retry: boolean
  readonly skipVaultRefreshRetry?: boolean
  readonly relayFallback: boolean
  readonly paidUse?: PaidKeyUse
  readonly extraUsage?: StickyQuotaBlocker
  readonly extraUsageEnabled?: boolean
  quota?: OAuthQuotaSnapshot
  responseHeaders?: Headers
  exhaustionReported?: boolean
}
type Retry = {
  readonly scope: RequestScope & RequestChain
  readonly reason: string
  readonly accountId: string
  readonly account: NativeAccountView
  readonly direct?: boolean
  readonly assertedAccountIdentity?: string
  readonly auth?: Authorization
  readonly retry: boolean
  readonly skipVaultRefreshRetry?: boolean
  readonly routingChoice?: RoutingChoice
  readonly paidUse?: PaidKeyUse
}

const GENERAL_QUOTA_WINDOWS = ['five_hour', 'seven_day'] as const

type PaidReading = {
  readonly lineage: string
  readonly reply: OAuthQuotaSnapshot
}
type PaidChoice = { readonly accountId: string }
type PaidKeyUse = { readonly scopeKey: string; readonly accountId: string }

/**
 * One logical request in a session: its first send and the host's retries of
 * it. The installer names it with the host request id it gives the account
 * chooser and every send. Callers that pass no id (direct source callers and
 * background sends) are treated as one unnamed request.
 */
type RequestChain = {
  readonly sessionID: string
  readonly hostRequestId?: string
}
type RefusalReading = {
  readonly headers: Headers
  readonly receivedAt: number
  readonly login: RoutingLogin
  /** Times of the refused send, for a question about leaving the login. */
  readonly startedAtMs?: number
  readonly observedAtMs?: number
  /** Id of the question whose answer chose the login for that send. */
  readonly after?: string
}
type ContinueSkipCode =
  | 'no_proof'
  | 'proof_other_login'
  | 'window_unnamed'
  | 'window_expired'
  | 'not_servable'
  | 'removed'
  | 'held'
  | 'no_offer'

const REQUEST_KINDS: readonly RequestScope['kind'][] = [
  'primary',
  'compaction',
  'title',
  'generate',
]

const chainKey = (chain: RequestChain) => chain.hostRequestId ?? ''
const refusalChoiceKey = (chain: RequestChain) =>
  JSON.stringify([chain.sessionID, chainKey(chain)])
// Bound the per-session request records; a session rarely has more than a
// few requests in flight at once.
const MAX_CHAINS_PER_SESSION = 64

// Match common-auth: the ten retry labels are 2 through 11, inclusive.
const HOST_RETRY_LIMIT = 10
const CAPACITY_WAIT_BUDGET_MS = 240_000

// How long a cut reply waits for its login's credential, for example while
// another process renews the token or saves the accounts.
const CUT_REPLY_LOOKUP_BUDGET_MS = 10_000
const CUT_REPLY_LOOKUP_PAUSES_MS = [500, 1_000, 2_000, 3_000, 3_000]

const remainingHostRetries = (input: ChooseAccountInput) =>
  HOST_RETRY_LIMIT + 2 - (input.hostAttempt ?? 2)

function resetFitsRetryBudget(input: ChooseAccountInput, delayMs: number) {
  return Math.ceil(delayMs / MAX_HOST_RETRY_MS) <= remainingHostRetries(input)
}

// Only this source may authorize the installer to bypass the ordinary cap.
const terminalPoolDelays = new WeakMap<object, number>()
// Refusals from the retry hook that the person must see in place of the
// provider's error.
const retryRefusals = new WeakSet<Error>()

export function isRetryRefusal(error: unknown): error is Error {
  return error instanceof Error && retryRefusals.has(error)
}

export function terminalPoolDelay(choice: ChooseAccountResult) {
  return typeof choice === 'object' ? terminalPoolDelays.get(choice) : undefined
}

function quotaFailureDecision(
  input: ChooseAccountInput,
  snapshot: NativeAccountSnapshot,
  account: NativeAccountView,
  modelID: string,
  responseHeaders?: Headers,
  unconfirmedRetryLimit?: (turnLimit: boolean) => boolean | undefined,
  unconfirmedRetry?: Parameters<
    typeof decideStickyQuotaFailure
  >[0]['unconfirmedRetry'],
) {
  const now = Date.now()
  const quota =
    responseHeaders ||
    stickyQuotaSnapshotIsFresh(
      account.quota,
      snapshot.policyStorage,
      now,
      modelID,
    )
      ? account.quota
      : undefined
  const decision = decideStickyQuotaFailure({
    quota,
    modelId: modelID,
    responseHeaders,
    sessionId: input.sessionID,
    unconfirmedRetryLimit,
    unconfirmedRetry,
    holdUntil: sessionCacheActivity.holdUntil(
      input.sessionID,
      account.id,
      now,
      getMaxSameAccountWait(snapshot.policyStorage),
    ),
    now,
  })
  const resetWithJitterMs =
    decision.action === 'hold'
      ? stickyRetryAfterWithJitter(
          input.sessionID,
          decision.retryAfterSeconds,
        ) * 1000
      : undefined
  const holdMs =
    resetWithJitterMs !== undefined &&
    resetFitsRetryBudget(input, resetWithJitterMs)
      ? resetWithJitterMs
      : undefined
  return { decision, holdMs, quota, now }
}

function startAccountLimitHold(sessionId: string, holdMs: number): RetryHold {
  // OpenCode 2 caps each wait. If the user allows waits up to cache expiry,
  // each retry still checks the original deadline.
  const delayMs = Math.min(MAX_HOST_RETRY_MS, holdMs)
  startRoutingWait({
    sessionId,
    reason: 'account_limit',
    delayMs,
    nextMs: Date.now() + delayMs,
  })
  return { hold: { delayMs } }
}

function currentExhaustedWindow(
  proof: ReturnType<typeof provedLimitWindows>,
  now: number,
) {
  // An expired reading is not an exhausted window with an unknown reset.
  const windows = proof.windows.filter(
    ({ resetsAtMs }) => resetsAtMs === undefined || resetsAtMs > now,
  )
  return chooseExhaustedWindow({ ...proof, windows }, now)
}

/** Names a limit on record as Claude's headers do, for the routing question. */
function usedUpHeaders(limit: StickyQuotaExhaustion, modelID: string) {
  const window =
    limit.reason === 'five-hour'
      ? '5h'
      : limit.reason === 'seven-day'
        ? '7d'
        : `7d_${resolveClaudeModelCapabilities(modelID)?.family}`
  const prefix = `anthropic-ratelimit-unified-${window}`
  return new Headers({
    [`${prefix}-status`]: 'rejected',
    [`${prefix}-reset`]: String(Math.ceil(limit.resetAt / 1000)),
  })
}

function retainDelayMs(headers?: Headers) {
  return Number(
    stickyRetainRetryHeaders(headers ?? new Headers()).get('retry-after-ms'),
  )
}

function startRateLimitHold(
  sessionId: string,
  delayMs: number,
  attempt: number | undefined,
): RetryHold {
  startRoutingWait({
    sessionId,
    reason: 'rate_limited',
    delayMs,
    nextMs: Date.now() + delayMs,
    attempt,
  })
  return { hold: { delayMs } }
}

function isRemovalStatus(
  status: number | undefined,
  storage: NativeAccountSnapshot['policyStorage'],
) {
  return (
    status === 401 ||
    status === 403 ||
    (status !== undefined &&
      status >= 500 &&
      status < 600 &&
      storage.fallbackOn?.includes(status) === true)
  )
}

// For local attempt tracking, a new sign-in replaces the login even when the
// account UUID sent to routing stays the same.
type RoutingLogin = Pick<
  NativeAccountView,
  'accountIdentity' | 'credentialId' | 'binding'
>

/** Whether two ids name one account, or both are unknown. */
const accountsAgree = (a: string | undefined, b: string | undefined) =>
  a === b || (a !== undefined && b !== undefined && sameClaudeAccount(a, b))

/** What a record keeps of the login that made a send. */
const routingLogin = (account: RoutingLogin): RoutingLogin => ({
  accountIdentity: account.accountIdentity,
  credentialId: account.credentialId,
  binding: account.binding,
})

/**
 * Whether two sends used one login. A vault credential keeps its id when
 * someone signs in to another organization on it, so the full account ids are
 * compared: they differ for two organizations, and agree when only one of them
 * names the organization.
 */
const sameRoutingLogin = (a: RoutingLogin, b: RoutingLogin) =>
  accountsAgree(a.accountIdentity, b.accountIdentity) &&
  a.credentialId === b.credentialId &&
  nativeLocalQuotaLineage(a.binding) === nativeLocalQuotaLineage(b.binding)

const refusalScope = (
  input: { sessionID: string; modelID?: string },
  account: RoutingLogin,
) => ({
  sessionId: input.sessionID,
  modelId: input.modelID,
  login: routingLogin(account),
})

const servingRoutingLogin = (
  state: State,
  provenance: NativeSourceProvenance,
) =>
  provenance.kind === 'vault'
    ? {
        accountIdentity: state.receipt?.assertedAccountIdentity,
        credentialId: provenance.credentialId,
      }
    : provenance.kind === 'local'
      ? {
          accountIdentity: provenance.subject.binding.identity,
          binding: provenance.subject.binding,
        }
      : state.account

/**
 * A streak of unconfirmed 429s gets at most two short same-account retries.
 * Confirmed exhaustion holds only when every blocking reset, including jitter,
 * fits within the session's cache and wait budget. The common-auth retry installer
 * keeps the refused account and routing pin and replaces the host wait with the hold.
 *
 * `servable` holds the accounts that can serve this model right now. A
 * refused account outside it would be refused again by `authorizeAccount`
 * when the held retry runs, so it moves instead of waiting. That covers a
 * model-scoped window at zero and a configured quota floor or killswitch.
 *
 * `grant` learns of each hold for confirmed exhaustion: the account and when its
 * blocking reset, including jitter, ends. Request-phase selection keeps serving
 * that account until then instead of excluding it as exhausted.
 */
function stickyHold(
  input: ChooseAccountInput,
  snapshot: NativeAccountSnapshot,
  servable: readonly NativeAccountView[],
  modelID: string,
  refusals: StickyQuotaRefusals<RoutingLogin>,
  mayLeave: (account: NativeAccountView) => boolean,
  turnRetry: (
    account: NativeAccountView,
  ) => Parameters<typeof decideStickyQuotaFailure>[0]['unconfirmedRetry'],
  onStreakMigration: () => void,
  grant: (accountId: string, untilMs: number) => void,
  refusalFor: (account: NativeAccountView) => Headers | undefined,
): RetryHold | undefined {
  const refused = input.rerouteFrom
  if (
    input.phase !== 'retry' ||
    refused?.limit.status !== 429 ||
    getRoutingMode(snapshot.policyStorage) !== 'sticky-balanced'
  )
    return undefined
  const account = servable.find((row) => row.id === refused.accountId)
  // Only a current reading can show when the blocking windows reset.
  if (!account) return undefined
  const responseHeaders = refusalFor(account)
  const scope = refusalScope(input, account)
  const legacy = turnRetry(account)
  const useStreak =
    refused.limit.reason !== 'provider-rate-limit' && mayLeave(account)
  const { decision, holdMs } = quotaFailureDecision(
    input,
    snapshot,
    account,
    modelID,
    responseHeaders,
    useStreak ? () => refusals.shouldLeave(scope) : undefined,
    legacy,
  )
  if (decision.action === 'retain')
    return startRateLimitHold(
      input.sessionID,
      retainDelayMs(responseHeaders),
      useStreak
        ? refusals.attempt(scope)
        : legacy?.counter.attempt(input.sessionID),
    )
  if (
    useStreak &&
    decision.action === 'migrate' &&
    decision.reason === 'unconfirmed-retry-limit'
  )
    onStreakMigration()
  if (holdMs === undefined) return undefined
  grant(account.id, Date.now() + holdMs)
  return startAccountLimitHold(input.sessionID, holdMs)
}

export type NativeCacheRequestPrepared = Parameters<
  NonNullable<NativeSource['onRequestPrepared']>
>[0] & {
  readonly isCurrent?: () => boolean
  /** Longest cache lifetime in the body, when the caller already read it. */
  readonly cacheTtlMs?: number
  readonly sourceHeaders?: Headers
  readonly admission?: {
    readonly snapshot: NativeAccountSnapshot
    readonly account: NativeAccountView
  }
}

export interface NativeSourceOptions {
  readonly runtime: NativeAccountRuntime
  readonly paths: NativePoolPaths
  readonly isLaneStart?: (sessionID: string) => boolean
  readonly requestOptions: (
    scope: NativeAnthropicRequestContext<NativeSourceProvenance>,
    snapshot: NativeAccountSnapshot,
  ) => NativeAnthropicBodyOptions
  readonly responseOptions?: (
    scope: NativeAnthropicResponseContext<NativeSourceProvenance>,
  ) => NativeAnthropicResponseOptions
  readonly onRequestId?: (
    scope: NativeAnthropicResponseContext<NativeSourceProvenance>,
    requestId: string,
  ) => void
  readonly onForgetSession?: (sessionID: string) => void
  readonly onOwnedRequest?: () => void
  readonly beginRealTurn?: NativeSource['beginRealTurn']
  readonly onRequestPrepared?: (
    input: NativeCacheRequestPrepared,
  ) => Promise<void> | void
  readonly onCompletedFallbackRequest?: NativeSource['onCompletedFallbackRequest']
  readonly onResponseHeaders?: (
    input: NativeAnthropicResponseContext<NativeSourceProvenance>,
  ) => void
  readonly onAttemptEnd?: NativeSource['onAttemptEnd']
  readonly onCacheUsage?: (
    sessionID: string,
    bodyText: string,
    usage: {
      input_tokens?: number
      cache_creation_input_tokens?: number
      cache_read_input_tokens?: number
    },
  ) => void
  readonly onCacheResponse?: (input: {
    attemptId: string
    acceptedAt?: number
    ttlMs?: number
    acceptedUsage?: Record<string, number>
  }) => void
  /**
   * Keep-warm state for a model request's billing report, read from memory
   * once its response finishes; `undefined` leaves the state out.
   */
  readonly billingWarming?: (input: {
    sessionID: string
    route: string
  }) => AnthropicBillingWarming | undefined
  readonly fetch?: typeof fetch
  readonly routingWaitClock?: RoutingWaitClock
  /** Resolve a host model alias to the upstream ID before request-local policy. */
  readonly resolveModelId?: (scope: NativeAnthropicSendScope) => Promise<string>
}

export interface NativeSource
  extends NativeAnthropicSource<OAuthQuotaSnapshot, NativeSourceProvenance> {
  /** Background sends can stop retrying terminal refusals without changing live routing. */
  readonly authorizeAccount: (
    scope: NativeAnthropicSendScope<NativeSourceProvenance>,
    accountId: string,
    onRefusal?: OnAccountRefusal,
  ) => Promise<Authorization | undefined>
  readonly requestOptions?: (
    input: NativeAnthropicRequestContext<NativeSourceProvenance>,
    onRefusal?: OnAccountRefusal,
  ) => Promise<NativeAnthropicBodyOptions> | NativeAnthropicBodyOptions
  readonly admitRequest?: (
    input: NativeAnthropicAttemptContext<NativeSourceProvenance>,
    onRefusal?: OnAccountRefusal,
  ) => Promise<void> | void
  /**
   * Whether an account may serve the model that replaces a refused one for the
   * next messages. These are the plugin's own choice of model, so a used-up
   * included limit rules it out even on a login that shared routing named.
   */
  readonly roundTargetAllowed: (accountId: string, modelID: string) => boolean
  readonly close: () => Promise<void>
  readonly drainRoutingPublications: () => Promise<void>
  readonly resetRouting: (sessionID: string) => Promise<void>
  /** The account that served the session's latest authorization, if any. */
  readonly servedAccount: (sessionID: string) => string | undefined
  readonly peekAccount?: (
    sessionId: string,
    modelId: string | undefined,
    snapshot: NativeAccountSnapshot,
  ) => string | undefined
  readonly primeEvidence: (
    provenance: NativeSourceProvenance,
  ) => Promise<PrimeAccountEvidence | undefined>
  readonly recordPrime: (
    provenance: NativeSourceProvenance,
    usage: { inputTokens?: number; outputTokens?: number },
  ) => Promise<boolean>
}

function stickyPlacementQuota(quota: OAuthQuotaSnapshot | undefined) {
  // With no windows there is no percentage to weight; use roster order when
  // no candidate has a weighted reading.
  return quota && !quotaSnapshotHasNoLimits(quota)
    ? quota
    : { kind: 'unknown' as const }
}

type ExtraSendKind = NonNullable<NativeAnthropicSendScope['extraSend']>['kind']

/** The native account service supplies fresh credentials; existing quota and routing rules choose each OpenCode 2 request's route. */
export function createNativeAnthropicSource(
  options: NativeSourceOptions,
): NativeSource {
  const { runtime } = options
  const confirmedRefusals = new ConfirmedRefusals(
    runtime.quotaObservations?.includedLimits,
  )
  const usagePublications = createNativeUsagePublisher('native-auth')
  const routingRelay = createRoutingRelay(async (subject) => {
    const snapshot = await runtime.read()
    return snapshot.accounts.find(
      (row) =>
        row.accountIdentity === subject.accountIdentity &&
        (!subject.credentialId || row.credentialId === subject.credentialId),
    )?.quota
  }, options.routingWaitClock)
  const servedTurns = new Set<string>()
  // Logins a request's retries removed, kept for that request alone, so that
  // overlapping requests in one session neither reopen nor inherit each
  // other's removals. The host cannot identify which request it retries when
  // two share a scope, so their subscription routing follows that scope.
  // Removals last until the request's retries end or its session is forgotten.
  // `passedLimit` is set when only a refusal of extra usage removed the login.
  // Routing still hears of it, and a saved reset can open its included limit.
  type RemovedLogin = RoutingLogin & {
    readonly passedLimit?: ProvedLimitWindow
    readonly vaultRefusal?: NativeVaultLoginRefusalCode
    readonly vaultRetry?: { limit: LimitSignal; laneStart?: boolean }
  }
  const removedLogins = new Map<string, Map<string, RemovedLogin[]>>()
  // A caller that names no request (a keep-warm or Prime send, or a direct
  // source caller) is its own unnamed request: it never sees the removals of
  // the session's named requests.
  const isRemoved = (chain: RequestChain, account: RoutingLogin) =>
    removedLogins
      .get(chain.sessionID)
      ?.get(chainKey(chain))
      ?.some((login) => sameRoutingLogin(login, account)) === true
  const hasRemovals = (chain: RequestChain) =>
    removedLogins.get(chain.sessionID)?.has(chainKey(chain)) === true
  const provedVaultRefusal = (
    chain: RequestChain,
    code: NativeVaultLoginRefusalCode,
  ) =>
    removedLogins
      .get(chain.sessionID)
      ?.get(chainKey(chain))
      ?.some((login) => login.vaultRefusal === code) === true
  const removeLogin = (
    chain: RequestChain,
    account: RoutingLogin,
    passedLimit?: ProvedLimitWindow,
    vaultRefusal?: RemovedLogin['vaultRefusal'],
    vaultRetry?: RemovedLogin['vaultRetry'],
  ) => {
    let chains = removedLogins.get(chain.sessionID)
    if (!chains) {
      chains = new Map()
      removedLogins.set(chain.sessionID, chains)
    }
    let removed = chains.get(chainKey(chain))
    if (!removed) {
      removed = []
      chains.set(chainKey(chain), removed)
      while (chains.size > MAX_CHAINS_PER_SESSION) {
        const oldest = chains.keys().next().value
        if (oldest !== undefined) chains.delete(oldest)
      }
    }
    const index = removed.findIndex((login) => sameRoutingLogin(login, account))
    const login = {
      ...routingLogin(account),
      ...(passedLimit && { passedLimit }),
      vaultRefusal: vaultRefusal ?? removed[index]?.vaultRefusal,
      vaultRetry: vaultRetry ?? removed[index]?.vaultRetry,
    }
    if (index === -1) removed.push(login)
    // Any other removal is final.
    else if (!passedLimit) removed[index] = login
  }
  /** The included limit past which Claude refused this request extra usage. */
  const passedLimitOf = (chain: RequestChain, account: RoutingLogin) =>
    removedLogins
      .get(chain.sessionID)
      ?.get(chainKey(chain))
      ?.find((login) => sameRoutingLogin(login, account))?.passedLimit
  /**
   * Routing named the login after a wait, so its included limit has room again.
   * The request may use it once more, but not on extra usage.
   */
  const restoreAfterWait = (chain: RequestChain, choice: RoutingChoice) => {
    const removed = removedLogins.get(chain.sessionID)?.get(chainKey(chain))
    const index =
      removed?.findIndex(
        (login) =>
          login.passedLimit !== undefined &&
          routingChoiceMatches(choice, login) &&
          !wasReopened(chain, login),
      ) ?? -1
    if (index === -1) return
    removed?.splice(index, 1)
    if (!removed?.length) clearRemovals(chain)
  }
  const clearRemovals = (chain: RequestChain, keepVaultRefusals = false) => {
    const chains = removedLogins.get(chain.sessionID)
    if (keepVaultRefusals) {
      const refusals = chains
        ?.get(chainKey(chain))
        ?.filter((login) => login.vaultRefusal)
      if (refusals?.length) {
        chains?.set(chainKey(chain), refusals)
        return
      }
    }
    chains?.delete(chainKey(chain))
    if (chains?.size === 0) removedLogins.delete(chain.sessionID)
  }
  const stickyQuotaRefusals = new StickyQuotaRefusals<RoutingLogin>(
    options.routingWaitClock?.now,
    undefined,
    sameRoutingLogin,
  )
  // Carry the chooser's generation from chooseAccount to the later http.request authorization.
  const refusalChoices = new Map<
    string,
    StickyQuotaRefusalObservation<RoutingLogin>
  >()
  // Local waits and their retry count belong to one kind of request. A title
  // that is refused while the session's task waits must not end or replace the
  // task's wait, nor the other way round.
  const waitKey = (scope: Pick<RequestScope, 'sessionID' | 'kind'>) =>
    JSON.stringify([scope.sessionID, scope.kind])
  const turnQuotaRetries = new StickyQuotaRetryCounter()
  const forgetRetryCounts = (sessionID: string) => {
    for (const kind of REQUEST_KINDS)
      turnQuotaRetries.clear(waitKey({ sessionID, kind }))
  }
  const turnIds = new Map<string, string>()
  const isMainStep = (
    input: Pick<
      NativeAnthropicSendScope,
      'kind' | 'agent' | 'sessionID' | 'laneStart'
    >,
  ) =>
    isMainAnthropicStep(
      input,
      !!input.laneStart || !!options.isLaneStart?.(input.sessionID),
    )
  const turnRetryScope = (
    input: ChooseAccountInput,
    account: NativeAccountView,
  ) => ({
    counter: turnQuotaRetries,
    sessionId: waitKey(input),
    turnId: turnIds.get(input.sessionID) ?? input.kind,
    accountId: account.id,
  })
  // Local waits target the provider reset.
  const grantedHolds = new Map<
    string,
    {
      accountId: string
      accountIdentity?: string
      login?: string
      untilMs: number
      admissionOnly?: true
    }
  >()
  // An explicit routing hold sets its own wait deadline and reserves one send
  // independently of the reset. The reservation belongs to the request whose
  // retry routing answered (with the shared-id caveat noted for removals).
  // It then belongs to the host attempt whose send passes final admission:
  // preparing that send again before it is handed to the host keeps the
  // claim, and no other attempt, retry or request can use it. The hold
  // admits every physical send of the claiming attempt, including the
  // requested-model resend after a fallback target's 400, and is spent when
  // the claiming attempt ends (after a 400, only once that resend can no
  // longer come: see onAttemptEnd). Two host retries continue it, because
  // each is the same send made again: the relay's single direct resend after
  // the attempt's HTTP relay fails before Anthropic answers, and the single
  // resend with a rotated credential after Anthropic answers 401. The
  // retry's attempt takes the claim over.
  type RoutingReservation = {
    readonly accountId: string
    readonly accountIdentity?: string
    readonly login?: string
    readonly routingWaitUntilMs: number
    readonly scopeKey: string
    // Routing named this login although limits are on record for it, and they
    // don't count against the send: every limit after a wait for an account,
    // but without one only a used-up included limit.
    readonly reopened?: 'after wait' | 'included limit'
    // The host attempt that claimed the hold at final admission.
    claimedBy?: string
    // Set once the claiming send is handed to the host. The hold then admits
    // no new wait: a later 429 on the login is judged as a new refusal.
    sent?: true
    // The reason naming the host retry scheduled for the claiming attempt
    // that inherits the claim: the relay's direct resend or the resend with
    // a rotated credential.
    heldRetry?: string
  }
  const routingReservations = new Map<string, Map<string, RoutingReservation>>()
  // Routing's answer that chose the login a request is on, kept from the
  // account choice until that request's sends read it. Requests of one session
  // can overlap, so it belongs to the request and not to the session.
  const routingChoices = new Map<string, Map<string, RoutingChoice>>()
  const rememberRoutingChoice = (
    chain: RequestChain,
    choice: RoutingChoice,
  ) => {
    let chains = routingChoices.get(chain.sessionID)
    if (!chains) {
      chains = new Map()
      routingChoices.set(chain.sessionID, chains)
    }
    chains.delete(chainKey(chain))
    chains.set(chainKey(chain), choice)
    if (chains.size > MAX_CHAINS_PER_SESSION) {
      const oldest = chains.keys().next().value
      if (oldest !== undefined) chains.delete(oldest)
    }
  }
  const dropRoutingChoice = (chain: RequestChain) => {
    const chains = routingChoices.get(chain.sessionID)
    chains?.delete(chainKey(chain))
    if (chains?.size === 0) routingChoices.delete(chain.sessionID)
  }
  const choiceFor = (chain: RequestChain, account: RoutingLogin) => {
    const choice = routingChoices.get(chain.sessionID)?.get(chainKey(chain))
    return choice && routingChoiceMatches(choice, account) ? choice : undefined
  }
  const reservationFor = (chain: RequestChain) =>
    routingReservations.get(chain.sessionID)?.get(chainKey(chain))
  const reserve = (chain: RequestChain, reservation: RoutingReservation) => {
    let chains = routingReservations.get(chain.sessionID)
    if (!chains) {
      chains = new Map()
      routingReservations.set(chain.sessionID, chains)
    }
    chains.delete(chainKey(chain))
    chains.set(chainKey(chain), reservation)
    while (chains.size > MAX_CHAINS_PER_SESSION) {
      const oldest = chains.keys().next().value
      if (oldest !== undefined) chains.delete(oldest)
    }
  }
  const dropReservation = (chain: RequestChain) => {
    const chains = routingReservations.get(chain.sessionID)
    chains?.delete(chainKey(chain))
    if (chains?.size === 0) routingReservations.delete(chain.sessionID)
  }
  // Logins a request already took back on routing's word. A second refusal is
  // new, so the same request doesn't take them back again.
  const reopenedLogins = new Map<string, Map<string, RoutingLogin[]>>()
  const wasReopened = (chain: RequestChain, account: RoutingLogin) =>
    reopenedLogins
      .get(chain.sessionID)
      ?.get(chainKey(chain))
      ?.some((login) => sameRoutingLogin(login, account)) === true
  const rememberReopened = (chain: RequestChain, account: RoutingLogin) => {
    let chains = reopenedLogins.get(chain.sessionID)
    if (!chains) {
      chains = new Map()
      reopenedLogins.set(chain.sessionID, chains)
    }
    chains.set(chainKey(chain), [
      ...(chains.get(chainKey(chain)) ?? []),
      routingLogin(account),
    ])
    if (chains.size > MAX_CHAINS_PER_SESSION) {
      const oldest = chains.keys().next().value
      if (oldest !== undefined) chains.delete(oldest)
    }
  }
  const clearReopened = (chain: RequestChain) => {
    const chains = reopenedLogins.get(chain.sessionID)
    chains?.delete(chainKey(chain))
    if (chains?.size === 0) reopenedLogins.delete(chain.sessionID)
  }
  // A raw usage poll authorizes just one choice. Use the same handoff as
  // subscription routing to pass that choice to credential lookup.
  const paidChoices = new Map<
    string,
    Map<string, PaidChoice & { scopeKey: string }>
  >()
  const rememberPaidChoice = (
    input: ChooseAccountInput & RequestChain,
    choice: PaidChoice,
  ) => {
    if (!input.hostRequestId || paidKeyInUse(input, choice.accountId))
      return false
    let choices = paidChoices.get(input.sessionID)
    if (!choices) {
      choices = new Map()
      paidChoices.set(input.sessionID, choices)
    }
    choices.set(input.hostRequestId, {
      ...choice,
      scopeKey: key(input, choice.accountId),
    })
    if (choices.size > MAX_CHAINS_PER_SESSION) {
      const oldest = choices.keys().next().value
      if (oldest !== undefined) choices.delete(oldest)
    }
    return true
  }
  const dropPaidChoice = (chain: RequestChain) => {
    if (!chain.hostRequestId) return
    const choices = paidChoices.get(chain.sessionID)
    choices?.delete(chain.hostRequestId)
    if (choices?.size === 0) paidChoices.delete(chain.sessionID)
  }
  // A drop may arrive after the next choice of the same request, or after a
  // send has claimed the choice. Only drop the entries this choice installed.
  type PendingChoice = {
    readonly id: string
    readonly chain: RequestChain
    routing?: RoutingChoice
    hold?: RoutingReservation
    paid?: PaidChoice
    refusal?: StickyQuotaRefusalObservation<RoutingLogin>
  }
  const pendingChoices = new Map<string, PendingChoice>()
  const pendingChoiceFor = (chain: RequestChain) => {
    for (const pending of pendingChoices.values())
      if (
        pending.chain.sessionID === chain.sessionID &&
        pending.chain.hostRequestId === chain.hostRequestId
      )
        return pending
  }
  // Record the login that actually went out, not its slot: a slot may name a
  // different subscription by the time the request considers paying.
  const triedRoutes = new Map<string, Map<string, Map<string, RoutingLogin>>>()
  // Only a committed attempt can acquire proof. When its chain ends, a late
  // response can still update quota, but cannot recreate the attempt record.
  const refusalAttempts = new Map<
    string,
    {
      readonly chain: RequestChain
      readonly scopeKey: string
      refusal?: RefusalReading
    }
  >()
  // Common-auth passes the attributed attempt's limit back to the chooser.
  // A host request ID alone also matches earlier sends in that request's retry chain.
  const attemptByLimit = new WeakMap<LimitSignal, string>()
  const triedFor = (chain: RequestChain) =>
    chain.hostRequestId
      ? triedRoutes.get(chain.sessionID)?.get(chain.hostRequestId)
      : undefined
  const rememberRoute = (chain: RequestChain & { hostRequestId: string }) => {
    let requests = triedRoutes.get(chain.sessionID)
    if (!requests) {
      requests = new Map()
      triedRoutes.set(chain.sessionID, requests)
    }
    let tried = requests.get(chain.hostRequestId)
    if (!tried) {
      tried = new Map()
      requests.set(chain.hostRequestId, tried)
      if (requests.size > MAX_CHAINS_PER_SESSION) {
        const oldest = requests.keys().next().value
        if (oldest !== undefined) requests.delete(oldest)
      }
    }
    return tried
  }
  const takePaidChoice = (
    scope: NativeAnthropicSendScope,
    accountId: string,
  ) => {
    if (!scope.hostRequestId) return undefined
    const choice = paidChoices.get(scope.sessionID)?.get(scope.hostRequestId)
    if (choice?.scopeKey !== key(scope, accountId)) return undefined
    dropPaidChoice(scope)
    return choice
  }
  // The reservation a host attempt claimed, found by the attempt alone:
  // attempt ids are unique, and an ending attempt may no longer name its
  // request.
  const claimedReservation = (sessionID: string, attemptId: string) => {
    for (const [chain, held] of routingReservations.get(sessionID) ?? [])
      if (held.claimedBy === attemptId) return { chain, held }
    return undefined
  }
  const endRequest = (chain: RequestChain) => {
    const pending = pendingChoiceFor(chain)
    if (pending) pendingChoices.delete(pending.id)
    refusalChoices.delete(refusalChoiceKey(chain))
    clearRemovals(chain)
    clearReopened(chain)
    dropReservation(chain)
    dropRoutingChoice(chain)
    dropPaidChoice(chain)
    if (chain.hostRequestId) {
      for (const [attemptId, attempt] of refusalAttempts)
        if (
          attempt.chain.sessionID === chain.sessionID &&
          attempt.chain.hostRequestId === chain.hostRequestId
        )
          refusalAttempts.delete(attemptId)
      const requests = triedRoutes.get(chain.sessionID)
      requests?.delete(chain.hostRequestId)
      if (requests?.size === 0) triedRoutes.delete(chain.sessionID)
    }
  }
  // The attempt's send is to be made again as the host retry `reason`: the
  // relay's direct resend after the relay failed before Anthropic answered,
  // or the resend with a rotated credential after a 401. That retry
  // continues the hold the attempt claimed.
  const linkHeldRetry = (
    input: { sessionID: string; attemptId: string },
    reason: string,
  ) => {
    const claimed = claimedReservation(input.sessionID, input.attemptId)
    if (claimed) claimed.held.heldRetry = reason
  }
  // Drops a hold that only the host retry `reason` could continue.
  const dropHeldRetry = (sessionID: string, reason: string) => {
    for (const [chain, held] of routingReservations.get(sessionID) ?? [])
      if (held.heldRetry === reason)
        dropReservation({
          sessionID,
          ...(chain !== '' && { hostRequestId: chain }),
        })
  }
  // Vault mode keeps session affinity in its own file, named by the snapshot,
  // so vault sessions never read or write the local account's routing state.
  // Local mode uses the destination from the runtime's existing authority read.
  const routers = new Map<string, StickySessionRouter>()
  const routerFor = (snapshot: NativeAccountSnapshot) => {
    const path = snapshot.routingPath
    if (!path) throw new Error('Native routing storage is unavailable')
    let router = routers.get(path)
    if (!router) {
      router = new StickySessionRouter({
        path,
        vaultSeed: snapshot.routingSeed,
        onLockEvent: runtime.onLockEvent,
        relocationGuard: runtime.relocationGuard,
        localRecoveryPath:
          snapshot.mode === 'local' ? snapshot.routingRecoveryPath : undefined,
      })
      routers.set(path, router)
    }
    router.setVaultSeed(snapshot.routingSeed)
    return router
  }
  const states = new WeakMap<NativeSourceProvenance, State>()
  // The host can end an attempt before its recovery send. Keep the choice
  // with the credential provenance that the adapter passes to that resend.
  const attemptRoutingChoices = new WeakMap<
    NativeSourceProvenance,
    RoutingChoice
  >()
  const cacheAttempts = new Map<
    string,
    {
      sessionID: string
      /** The conversation's own request, not a title or another side request. */
      conversation: boolean
      accountId: string
      requestedModelID: string
      signal?: AbortSignal
      cacheTtlMs: number
      ttlOverridden: boolean
      bodyText: string
      accepted?: boolean
      finalWire?: { ttlMs: number }
      usage?: Record<string, number>
      sessionSignal?: AbortSignal
      ended?: boolean
      handedOff?: boolean
    }
  >()
  const wireRequests = new Map<
    string,
    { attemptId: string; sessionID: string }
  >()
  const retries = new Map<string, Retry>()
  const refusalHeaders = new Map<
    string,
    RefusalReading & { readonly sessionID: string }
  >()
  const recoveries = new Map<string, Retry[]>()
  // Logins approved to go on with a cut reply, until their next credential
  // lookup. If that lookup finds the login used up, another one takes over. Any
  // other refusal ends the turn without another try, so its error must tell the
  // person why and what to do.
  const continuedReads = new Set<string>()
  const sessions = new Map<string, AbortController>()
  // The account behind each session's latest authorization, for the sidebar.
  // Entries leave with forgetSession, which also bounds `sessions`.
  const servedBy = new Map<string, string>()
  // Keep token-free identity snapshots after attempt teardown: an interrupted
  // body has already ended when the host asks whether the reply may continue.
  const servedAccounts = new Map<
    string,
    { scope: RequestScope & RequestChain; account: NativeAccountView }
  >()
  const reported = new WeakSet<NativeCustodyReceipt>()
  let closed = false
  const boundRetries = () => {
    while (retries.size > 512) {
      const first = retries.keys().next()
      if (!first.done) retries.delete(first.value)
    }
  }

  // Mirror the resolved switch, whether supplied by the user file or the
  // current custody store, so Core's prewarms and adapter dumps agree.
  const syncDumpEnabled = (snapshot: NativeAccountSnapshot) => {
    try {
      setDumpEnabled(isDumpPersistentlyEnabled(snapshot.policyStorage))
    } catch {}
  }
  const readDumpEnabled = async (signal?: AbortSignal): Promise<boolean> => {
    try {
      const enabled = await raceWithSignal(signal, () =>
        runtime.readDumpEnabled(),
      )
      try {
        setDumpEnabled(enabled)
      } catch {}
      return enabled
    } catch {
      return false
    }
  }

  const retryScope = (
    scope: RequestScope & RequestChain,
  ): RequestScope & RequestChain => ({
    providerID: scope.providerID,
    sessionID: scope.sessionID,
    kind: scope.kind,
    modelID: scope.modelID,
    agent: scope.agent,
    ...(scope.hostRequestId && { hostRequestId: scope.hostRequestId }),
  })
  const key = (scope: RequestScope, accountId: string) =>
    JSON.stringify([
      scope.providerID,
      scope.sessionID,
      scope.kind,
      scope.modelID,
      scope.agent,
      accountId,
    ])
  const paidScopeKey = (scope: RequestScope) =>
    JSON.stringify([
      scope.sessionID,
      scope.agent,
      scope.providerID,
      scope.modelID,
    ])
  const paidScopes = new Map<
    string,
    { sessionID: string; keys: Map<string, PaidKeyUse> }
  >()
  // Keep a key unavailable until its send produces a complete reply. This
  // also covers a host fetch that fails without handing us a response.
  const paidKeyInUse = (scope: RequestScope, accountId: string) =>
    paidScopes.get(paidScopeKey(scope))?.keys.get(accountId)
  const usePaidKey = (scope: RequestScope, accountId: string) => {
    const scopeKey = paidScopeKey(scope)
    let entry = paidScopes.get(scopeKey)
    if (!entry) {
      entry = { sessionID: scope.sessionID, keys: new Map() }
      paidScopes.set(scopeKey, entry)
      if (paidScopes.size > 512) {
        const oldest = paidScopes.keys().next().value
        if (oldest !== undefined) paidScopes.delete(oldest)
      }
    }
    if (entry.keys.has(accountId)) return undefined
    const use = { scopeKey, accountId }
    entry.keys.set(accountId, use)
    return use
  }
  const completePaidUse = (use: PaidKeyUse) => {
    const entry = paidScopes.get(use.scopeKey)
    // A reply from before idle must not clear a newer use of this key.
    if (entry?.keys.get(use.accountId) !== use) return
    entry.keys.delete(use.accountId)
    if (!entry.keys.size) paidScopes.delete(use.scopeKey)
  }
  const controller = (scope: NativeAnthropicSendScope) => {
    if (closed) throw new Error('Native Anthropic source is closed')
    let current = sessions.get(scope.sessionID)
    if (!current) {
      current = new AbortController()
      sessions.set(scope.sessionID, current)
      while (sessions.size > 512) {
        const first = sessions.keys().next()
        if (!first.done) source.forgetSession?.(first.value)
      }
    }
    const signal = scope.signal ?? requestSignal()
    return signal
      ? {
          signal: AbortSignal.any([current.signal, signal]),
          abort: current.abort.bind(current),
        }
      : current
  }
  // When the usage check made before opening a paid key shows that main still
  // has room, keep that reading through reselection and authorization, even if
  // its background save failed. It only adds to the same login's fresh quota;
  // no other slot or replacement login inherits it.
  let mainDisproof: PaidReading | undefined
  const withMainDisproof = (
    account: NativeAccountView,
    view: NativeAccountSnapshot,
  ) => {
    const reading = mainDisproof
    if (
      view.mode !== 'local' ||
      account.id !== 'main' ||
      !reading ||
      account.accountIdentity !== reading.reply.accountIdentity ||
      nativeLocalQuotaLineage(account.binding) !== reading.lineage
    )
      return account
    const { reply } = reading
    const now = Date.now()
    if (
      getQuotaNextRefreshAt(
        reply,
        view.policyStorage,
        quotaSnapshotCheckedAt(reply),
      ) <= now
    )
      return account
    return { ...account, quota: joinQuota(account.quota, reply, now) }
  }
  const readSnapshot = (signal: AbortSignal, modelID?: string) =>
    raceWithSignal(signal, async () => {
      const snapshot = await runtime.read(modelID)
      return mainDisproof
        ? {
            ...snapshot,
            accounts: snapshot.accounts.map((account) =>
              withMainDisproof(account, snapshot),
            ),
          }
        : snapshot
    })
  const resolveModel = (scope: NativeAnthropicSendScope, signal: AbortSignal) =>
    raceWithSignal(signal, async () =>
      remapModelId(
        (await options.resolveModelId?.({ ...scope, signal })) ?? scope.modelID,
      ),
    )
  // Response hooks have their own installer lifetime, but still stop when the
  // session or the request that served the credential is cancelled.
  const responseSignal = (state: State, signal?: AbortSignal) =>
    signal
      ? AbortSignal.any([state.active.signal, signal])
      : state.active.signal
  const eligible = (
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    modelID: string,
    chain: RequestScope & RequestChain,
    extraSend?: NativeAnthropicSendScope['extraSend'],
  ) => {
    const { sessionID } = chain
    return (
      nativeAccountCanServe(account) &&
      !isRemoved(chain, account) &&
      (extraSend
        ? account.type === 'oauth' &&
          !backgroundBlocked(chain, account, snapshot, modelID) &&
          extraSendPolicy(account, snapshot, modelID, sessionID, extraSend.kind)
            .status === 'allowed'
        : account.type === 'api' ||
          foregroundPolicy(chain, account, snapshot, remapModelId(modelID))
            .status === 'allowed')
    )
  }

  const extraSendPolicy = (
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    modelID: string,
    sessionID: string,
    kind: ExtraSendKind,
  ): NativeAccountPolicy => {
    if (
      includedBlocker(
        { sessionID, extraSend: { kind } },
        account,
        snapshot,
        modelID,
      )
    )
      return { status: 'blocked', reason: 'quota-ineligible' }
    let policy = nativeAccountPolicy(account, snapshot, modelID)
    // Shared routing waives only the general quota floor, not the retry
    // model's scoped quota or either killswitch check.
    if (
      kind === 'refusal' &&
      routingRelay.admitted(sessionID, account) &&
      policy.quotaPolicyLimits?.length === 1 &&
      policy.quotaPolicyLimits[0] === 'quota-floor'
    )
      policy = { status: 'allowed' }
    if (
      policy.status !== 'allowed' ||
      !isKillswitchEnabled(snapshot.policyStorage)
    )
      return policy
    // A discretionary extra send must also leave quota at the killswitch
    // threshold untouched. Ordinary account routing has its own policy.
    const floor = getKillswitchThresholdsForAccount(
      snapshot.policyStorage,
      account.id === 'main' ? undefined : account.id,
    )
    const quota = account.quota
    if (
      quota?.five_hour?.remainingPercent === floor.five_hour ||
      quota?.seven_day?.remainingPercent === floor.seven_day
    )
      return {
        status: 'blocked',
        reason: 'quota-ineligible',
        quotaPolicyLimits: ['killswitch'],
      }
    return policy
  }

  const credentialFor = (account: NativeAccountView) =>
    account.binding
      ? localMessageThreadCredential(account.binding)
      : account.credentialId

  const currentRefusalHeaders = (
    refusal: RefusalReading,
    account: NativeAccountView,
    modelID: string,
    now: number,
  ) => {
    if (!account.quota) return refusal.headers
    const { quota: rejected } = classifyQuotaExhaustionFromHeaders(
      refusal.headers,
      modelID,
      refusal.receivedAt,
    )
    const scoped = rejected.scoped?.[0]
    let headers: Headers | undefined
    // A refusal without a reset can outlive the turn that saw it. Only a later
    // reading of the same window can show that the refusal no longer applies.
    for (const [suffix, refused, current] of [
      ['5h', rejected.five_hour, account.quota.five_hour],
      ['7d', rejected.seven_day, account.quota.seven_day],
      [
        scoped?.id,
        scoped,
        getScopedQuotaWindowForModel(account.quota, modelID),
      ],
    ] as const) {
      if (
        !suffix ||
        !refused ||
        refused.resetsAt ||
        !current ||
        !(current.checkedAt > refusal.receivedAt) ||
        !Number.isFinite(current.remainingPercent) ||
        current.remainingPercent <= 0
      )
        continue
      headers ??= new Headers(refusal.headers)
      headers.delete(`anthropic-ratelimit-unified-${suffix}-status`)
      headers.delete(`anthropic-ratelimit-unified-${suffix}-utilization`)
    }
    if (!headers) return refusal.headers
    return stickyQuotaBlockerInForce({
      quota: undefined,
      responseHeaders: headers,
      modelId: modelID,
      now,
    })
      ? headers
      : undefined
  }

  const refusalInForce = (
    scope: RequestScope,
    account: NativeAccountView,
    modelID: string,
    now: number,
  ) => {
    const refusalKey = key({ ...scope, modelID }, account.id)
    const refusal = refusalHeaders.get(refusalKey)
    if (!refusal || !sameRoutingLogin(refusal.login, account)) return undefined
    const headers = currentRefusalHeaders(refusal, account, modelID, now)
    if (!headers) refusalHeaders.delete(refusalKey)
    else if (headers !== refusal.headers)
      refusalHeaders.set(refusalKey, { ...refusal, headers })
    return headers
  }

  const sharedQuotaFailure = (
    input: ChooseAccountInput & RequestChain,
    snapshot: NativeAccountSnapshot,
    modelID: string,
    attemptId?: string,
    chooseUnconfirmedRetry = false,
    mayLeave: (account: NativeAccountView) => boolean = () => false,
  ) => {
    if (input.phase !== 'retry' || input.rerouteFrom?.limit.status !== 429)
      return undefined
    // Confirmed exhaustion is evidence about the refused login, not a local
    // eligibility check. The login may already be below the user's minimum
    // remaining quota for a local send.
    const account = snapshot.accounts.find(
      (row) => row.id === input.rerouteFrom?.accountId && row.type === 'oauth',
    )
    const skipped = (code: ContinueSkipCode) => ({
      kind: 'skipped' as const,
      code,
    })
    if (!account) return skipped('not_servable')
    const passedLimit = passedLimitOf(input, account)
    if (!passedLimit && isRemoved(input, account)) return skipped('removed')
    const attempt =
      attemptId === undefined ? undefined : refusalAttempts.get(attemptId)
    const scopeKey = key({ ...input, modelID }, account.id)
    // Unmapped or evicted attempts can still use the shared reading. For a
    // known attempt, the shared slot may describe a different response.
    const refusal = !attempt
      ? refusalHeaders.get(scopeKey)
      : input.hostRequestId !== undefined &&
          attempt.chain.hostRequestId === input.hostRequestId &&
          attempt.scopeKey === scopeKey
        ? attempt.refusal
        : undefined
    // The default route can be reassigned without changing its local id.
    if (refusal && !sameRoutingLogin(refusal.login, account))
      return skipped('proof_other_login')
    const responseHeaders = refusal
      ? currentRefusalHeaders(refusal, account, modelID, Date.now())
      : undefined
    if (passedLimit) {
      const now = Date.now()
      const upcoming = ({ resetsAtMs }: ProvedLimitWindow) =>
        resetsAtMs === undefined || resetsAtMs > now
      const proof = provedLimitWindows(
        responseHeaders ?? new Headers(),
        responseHeaders && account.quota,
        modelID,
        now,
      )
      const named = proof.windows.filter(upcoming)
      return {
        kind: 'proved' as const,
        account,
        // The login is not kept for a local wait.
        holdUntilMs: undefined,
        exhausted: chooseExhaustedWindow(
          {
            ...proof,
            windows: named.length ? named : [passedLimit].filter(upcoming),
          },
          now,
        ),
        code: 'window_expired' as ContinueSkipCode,
        observedAtMs: refusal?.observedAtMs ?? refusal?.receivedAt,
        startedAtMs: refusal?.startedAtMs,
        after: refusal?.after,
      }
    }
    const unconfirmedRetry =
      chooseUnconfirmedRetry && eligible(account, snapshot, modelID, input)
    const legacy = unconfirmedRetry ? turnRetryScope(input, account) : undefined
    const useStreak =
      unconfirmedRetry &&
      input.rerouteFrom.limit.reason !== 'provider-rate-limit' &&
      mayLeave(account)
    let turnDelayMs: number | undefined
    const { decision, holdMs, quota, now } = quotaFailureDecision(
      input,
      snapshot,
      account,
      modelID,
      responseHeaders,
      useStreak
        ? (turnLimit) => {
            if (!turnLimit) turnDelayMs = retainDelayMs(responseHeaders)
            return stickyQuotaRefusals.shouldLeave(refusalScope(input, account))
          }
        : undefined,
      legacy,
    )
    const askedDelay =
      !!responseHeaders &&
      (responseHeaders.has('retry-after') ||
        responseHeaders.has('retry-after-ms'))
    const noWindow: ContinueSkipCode = responseHeaders
      ? 'window_unnamed'
      : 'no_proof'
    if (decision.action === 'retain')
      return {
        kind: 'unconfirmed' as const,
        code: noWindow,
        account,
        delayMs: unconfirmedRetry ? retainDelayMs(responseHeaders) : undefined,
        askedDelay,
        attempt: useStreak
          ? stickyQuotaRefusals.attempt(refusalScope(input, account))
          : legacy?.counter.attempt(input.sessionID),
      }
    if (
      decision.action === 'migrate' &&
      decision.reason === 'unconfirmed-retry-limit'
    )
      return {
        kind: 'unconfirmed' as const,
        code: noWindow,
        account,
        delayMs: undefined,
        askedDelay,
        attempt: undefined,
        streakMigration: useStreak,
        turnDelayMs,
      }
    const proof = provedLimitWindows(
      responseHeaders ?? new Headers(),
      quota,
      modelID,
      now,
    )
    const canProveWindow = responseHeaders !== undefined || !attempt
    const exhausted = canProveWindow
      ? currentExhaustedWindow(proof, now)
      : undefined
    const holdUntilMs = holdMs === undefined ? undefined : now + holdMs
    const code: ContinueSkipCode =
      canProveWindow && proof.windows.length ? 'window_expired' : noWindow
    return {
      kind: 'proved' as const,
      account,
      holdUntilMs,
      exhausted,
      code,
      observedAtMs: refusal?.observedAtMs ?? refusal?.receivedAt,
      startedAtMs: refusal?.startedAtMs,
      after: refusal?.after,
    }
  }

  const hasGrantedHold = (
    scope: RequestScope,
    account: NativeAccountView,
    now: number,
    forAdmission = false,
  ) => {
    const held = grantedHolds.get(waitKey(scope))
    return (
      held?.accountId === account.id &&
      held.untilMs !== undefined &&
      now < held.untilMs &&
      (forAdmission || !held.admissionOnly)
    )
  }
  /**
   * Whether `scope`'s request holds an unspent routing reservation for this
   * login. `attemptId` names the send asking at final admission: once one
   * send has claimed the reservation, no other send of the request can use
   * it. A credential lookup passes no send and needs an unclaimed one.
   */
  const hasRoutingReservation = (
    scope: RequestScope & RequestChain,
    account: NativeAccountView,
    modelID: string,
    login: string | undefined,
    attemptId?: string,
  ) => {
    const held = reservationFor(scope)
    return (
      held !== undefined &&
      held.scopeKey === key({ ...scope, modelID }, account.id) &&
      accountsAgree(held.accountIdentity, account.accountIdentity) &&
      held.login === login &&
      (held.claimedBy === undefined || held.claimedBy === attemptId)
    )
  }
  /**
   * Whether `scope` is an extra send made by the host attempt that claimed
   * this login's routing reservation. The requested-model resend after a
   * fallback target's 400 is a send of that attempt, and so is the resend's
   * own direct send after its relay fails. The claimed hold admits them as
   * it admitted the attempt's first send. Other extra sends (a client
   * refusal retry or a thread recovery) are never admitted under a hold.
   */
  const heldExtraSend = (
    scope: NativeAnthropicSendScope & RequestChain,
    account: NativeAccountView,
    modelID: string,
    login = confirmedRefusalLogin(account),
  ) => {
    const extra = scope.extraSend
    return (
      extra?.kind === 'source-resend' &&
      extra.attemptId !== undefined &&
      reservationFor(scope)?.claimedBy === extra.attemptId &&
      hasRoutingReservation(scope, account, modelID, login, extra.attemptId)
    )
  }
  /**
   * Which limits on record don't count, because this send takes the login back
   * on routing's word. Credential lookup and final admission must agree on it.
   */
  const reopenedAdmission = (
    scope: RequestScope & RequestChain,
    account: NativeAccountView,
    modelID: string,
    login: string | undefined,
    attemptId: string | undefined,
    underHold: boolean,
  ) =>
    underHold ||
    hasRoutingReservation(scope, account, modelID, login, attemptId)
      ? reservationFor(scope)?.reopened
      : undefined
  /**
   * `reservation` names the model the request was authorized for, when body
   * rewriting sends a different one, and the send asking at final admission.
   */
  const heldAdmission = (
    scope: RequestScope & RequestChain,
    account: NativeAccountView,
    modelID: string,
    now = Date.now(),
    login = confirmedRefusalLogin(account),
    reservation?: { modelID: string; attemptId?: string },
  ) =>
    hasRoutingReservation(
      scope,
      account,
      reservation?.modelID ?? modelID,
      login,
      reservation?.attemptId,
    ) ||
    (grantedHolds.get(waitKey(scope))?.login === login &&
      hasGrantedHold(scope, account, now, true))
  const confirmedBlocker = (
    scope: RequestScope & RequestChain,
    account: NativeAccountView,
    modelID: string,
    ignoreGrantedHold = false,
    now = Date.now(),
    login = confirmedRefusalLogin(account),
    reservation?: { modelID: string; attemptId?: string },
  ) =>
    !ignoreGrantedHold &&
    heldAdmission(scope, account, modelID, now, login, reservation)
      ? undefined
      : confirmedRefusals.blocker(
          login,
          modelID,
          login === confirmedRefusalLogin(account) ? account.quota : undefined,
          now,
        )
  /**
   * An included limit proven used up while extra usage is off. The login that
   * shared routing named may still serve the request itself, but not a refusal
   * fallback's extra send.
   */
  const includedBlocker = (
    scope: Pick<RequestScope, 'sessionID'> & {
      extraSend?: { readonly kind: ExtraSendKind }
    },
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    modelID: string,
    now = Date.now(),
  ) =>
    confirmedRefusals.includedLimitBlocker(account, {
      model: modelID,
      storage: snapshot.policyStorage,
      routingAdmitted:
        scope.extraSend?.kind !== 'refusal' &&
        routingRelay.admitted(scope.sessionID, account),
      now,
    })
  /**
   * The chooser leaves out used-up logins. When another request's reply or a
   * usage check proves the limit after the choice, nothing was sent yet, so the
   * host retries with a fresh choice instead of ending the turn.
   */
  const assertIncludedRoom = (
    scope: RequestScope & RequestChain,
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    modelID: string,
    login = confirmedRefusalLogin(account),
    reservation?: { modelID: string; attemptId?: string },
  ) => {
    if (
      account.type === 'oauth' &&
      !heldAdmission(scope, account, modelID, Date.now(), login, reservation) &&
      includedBlocker(scope, account, snapshot, modelID)
    )
      throw new NativeTransientAccountError()
  }
  /** With a paid key ready to serve, its own check of main comes first. */
  const recheckIncluded = (
    snapshot: NativeAccountSnapshot,
    modelID: string,
    signal: AbortSignal,
    paidKeyReady: boolean,
    wait = true,
  ) =>
    confirmedRefusals.recheckIncludedLimits({
      snapshot,
      model: modelID,
      signal,
      wait,
      skip: (account) => paidKeyReady && account.id === 'main',
      fetchQuota: (accountId, checkSignal) =>
        runtime.fetchQuota(
          accountId,
          options.fetch,
          checkSignal,
          undefined,
          'admission',
        ),
    })
  // Called with a reply, not before a send: a check that ends between choosing
  // a login and sending on it would only make the host choose again.
  const startDueUsageCheck = (snapshot: NativeAccountSnapshot, login: string) =>
    confirmedRefusals.startDueUsageCheck({
      snapshot,
      login,
      fetchQuota: (accountId, signal) =>
        runtime.fetchQuota(
          accountId,
          options.fetch,
          signal,
          undefined,
          'admission',
        ),
    })
  // The host reserves a retry on the refused account when it accepts a hold.
  // Preserve admission for that retry without changing account selection.
  const permitHeldAdmission = (
    scope: RequestScope,
    account: NativeAccountView,
    modelID: string,
    holdUntil?: number,
  ) => {
    if (holdUntil !== undefined) {
      grantedHolds.set(waitKey(scope), {
        accountId: account.id,
        accountIdentity: account.accountIdentity,
        login: confirmedRefusalLogin(account),
        untilMs: holdUntil,
      })
      return
    }
    const blocker = confirmedBlocker(scope, account, modelID, true)
    if (blocker)
      grantedHolds.set(waitKey(scope), {
        accountId: account.id,
        accountIdentity: account.accountIdentity,
        login: confirmedRefusalLogin(account),
        untilMs: blocker.resetAt,
        admissionOnly: true,
      })
  }

  /**
   * Confirmed exhaustion that keeps `account` from serving this request until
   * a reset, read from the login-wide records and the evidence used for sticky
   * holds. The existing hold exception applies only to the session granted it.
   */
  const exhaustionInForce = (
    scope: RequestScope & Pick<NativeAnthropicSendScope, 'extraSend'>,
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    modelID: string,
    ignoreGrantedHold = false,
  ) => {
    const now = Date.now()
    if (!ignoreGrantedHold && hasGrantedHold(scope, account, now))
      return undefined
    const responseHeaders = refusalInForce(scope, account, modelID, now)
    const existing = stickyQuotaBlockerInForce({
      quota:
        responseHeaders ||
        stickyQuotaSnapshotIsFresh(
          account.quota,
          snapshot.policyStorage,
          now,
          modelID,
        )
          ? account.quota
          : undefined,
      responseHeaders,
      modelId: modelID,
      now,
    })
    const confirmed = confirmedBlocker(scope, account, modelID, true, now)
    const refused =
      existing &&
      (!confirmed ||
        existing.resetAt === undefined ||
        existing.resetAt >= confirmed.resetAt)
        ? existing
        : confirmed
    const included = includedBlocker(scope, account, snapshot, modelID, now)
    return included &&
      (!refused ||
        (refused.resetAt !== undefined && included.resetAt > refused.resetAt))
      ? included
      : refused
  }
  const overageBlocker = (
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    modelID: string,
  ) =>
    getUseExtraUsage(snapshot.policyStorage) &&
    extraUsagePollIsFresh(account.quota, snapshot.policyStorage)
      ? confirmedRefusals.extraUsageBlocker(
          confirmedRefusalLogin(account),
          undefined,
          modelID,
        )
      : undefined
  const isBackground = (scope: NativeAnthropicSendScope) =>
    scope.agent === 'cachekeep' || scope.agent === 'prime' || scope.laneStart
  const backgroundBlocked = (
    scope: NativeAnthropicSendScope,
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    modelID: string,
  ) =>
    isBackground(scope) &&
    backgroundExtraUsageBlocked({
      accountIdentity: account.accountIdentity,
      quota: account.quota,
      storage: snapshot.policyStorage,
      modelId: modelID,
      login: confirmedRefusalLogin(account),
      confirmed: confirmedRefusals,
    })
  const extraUsageFor = (
    scope: RequestScope,
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    modelID: string,
  ) => {
    if (
      !getUseExtraUsage(snapshot.policyStorage) ||
      isBackground(scope) ||
      !nativeAccountCanServe(account) ||
      account.type !== 'oauth'
    )
      return undefined
    return foregroundExtraUsagePolicy({
      quota: account.quota,
      storage: snapshot.policyStorage,
      accountId: account.id,
      modelId: modelID,
      confirmed: confirmedRefusals,
      login: confirmedRefusalLogin(account),
      requestIncluded: exhaustionInForce(
        scope,
        account,
        snapshot,
        modelID,
        true,
      ),
      routingAdmission: routingRelay.admitted(scope.sessionID, account),
    })?.extra
  }
  const foregroundPolicy = (
    scope: RequestScope,
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    modelID: string,
  ): NativeAccountPolicy => {
    if (backgroundBlocked(scope, account, snapshot, modelID))
      return { status: 'blocked', reason: 'quota-ineligible' }
    const policy = routingRelay.policy(
      scope.sessionID,
      account,
      snapshot,
      modelID,
    )
    return policy.status === 'allowed' ||
      !extraUsageFor(scope, account, snapshot, modelID)
      ? policy
      : { status: 'allowed' }
  }
  const poolDecision = (
    input: ChooseAccountInput,
    snapshot: NativeAccountSnapshot,
    oauth: readonly NativeAccountView[],
    modelID: string,
    advice: unknown,
  ) => {
    if (
      advice ||
      input.phase !== 'retry' ||
      input.rerouteFrom?.limit.status !== 429 ||
      getMaxSameAccountWait(snapshot.policyStorage) === '0' ||
      snapshot.accounts.some(
        (row) => row.enabled && row.state === 'needs_reauth',
      )
    )
      return undefined
    const exhausted: StickyQuotaBlocker[] = []
    for (const row of oauth) {
      if (
        row.id !== input.rerouteFrom.accountId &&
        extraUsageFor(input, row, snapshot, modelID)
      )
        return undefined
      // While a hold we granted is running, exhaustionInForce treats the held
      // account as usable so the session stays on it. This account has just
      // been refused again, so that hold is over: judge it by its quota.
      const blocked = exhaustionInForce(
        input,
        row,
        snapshot,
        modelID,
        row.id === input.rerouteFrom.accountId,
      )
      if (!blocked) return undefined
      exhausted.push(blocked)
    }
    const index = oauth.findIndex(
      (row) => row.id === input.rerouteFrom?.accountId,
    )
    if (index < 0) return undefined
    const blocked = exhausted[index]
    if (!blocked) return undefined
    if (blocked.resetAt === undefined) return { exhausted }
    const delayToReset =
      stickyRetryAfterWithJitter(
        input.sessionID,
        Math.max(1, Math.ceil((blocked.resetAt - Date.now()) / 1000)),
      ) * 1000
    return {
      exhausted,
      delayMs: resetFitsRetryBudget(input, delayToReset)
        ? Math.min(MAX_HOST_RETRY_MS, delayToReset)
        : undefined,
    }
  }
  const oauthPool = async (
    input: RequestScope,
    snapshot: NativeAccountSnapshot,
    modelID: string,
    active: { signal: AbortSignal },
  ) => {
    const oauth: NativeAccountView[] = []
    const policies = new Map<string, NativeAccountPolicy>()
    const validationWaits: { account: NativeAccountView; retryAt: number }[] =
      []
    const declines: NativeAccountView[] = []
    for (const account of snapshot.accounts) {
      if (account.type !== 'oauth' || isRemoved(input, account)) continue
      const policy = foregroundPolicy(input, account, snapshot, modelID)
      policies.set(account.id, policy)
      if (policy.status !== 'allowed') continue
      if (account.source === 'local') {
        // Do not count a local credential whose refresh cannot serve a request.
        const admission = await raceWithSignal(active.signal, () =>
          runtime.authorizeLocal(account.id, {
            signal: active.signal,
            policy: (row, view) =>
              foregroundPolicy(
                input,
                withMainDisproof(row, view),
                view,
                modelID,
              ),
          }),
        )
        active.signal.throwIfAborted()
        if (admission.status !== 'usable') {
          if (
            admission.status === 'refused' &&
            admission.reason === 'invalid-grant'
          )
            declines.push(account)
          const retryAt = nativeValidationRetryAt(admission)
          if (retryAt !== undefined) validationWaits.push({ account, retryAt })
          continue
        }
      }
      oauth.push(account)
    }
    return { oauth, policies, validationWaits, declines }
  }
  const vaultCanServe = async (
    account: NativeAccountView,
    input: RequestScope,
    signal: AbortSignal,
  ) => {
    try {
      const receipt = await raceWithSignal(signal, () =>
        runtime.authorizeVault(
          account.id,
          signal,
          options.isLaneStart?.(input.sessionID)
            ? { refreshRetry: false }
            : undefined,
        ),
      )
      return !!receipt.accountIdentity && !!receipt.assertedAccountIdentity
    } catch {
      signal.throwIfAborted()
      return false
    }
  }
  const primaryOAuth = (snapshot: NativeAccountSnapshot) =>
    snapshot.accounts.find((row) => row.id === 'main' && row.type === 'oauth')
  const paidProbe = (active: { signal: AbortSignal }) => {
    let latest:
      | { accountId: string; reading: Promise<PaidReading | undefined> }
      | undefined
    return (main: NativeAccountView, accountId: string) => {
      if (latest?.accountId === accountId) return latest.reading
      const reading = (async () => {
        let raw: PaidReading | undefined
        const lineage = nativeLocalQuotaLineage(main.binding)
        if (!lineage) return undefined
        try {
          await raceWithSignal(active.signal, () =>
            runtime.fetchQuota(
              'main',
              options.fetch,
              active.signal,
              undefined,
              undefined,
              (reply) => {
                if (reply.accountIdentity !== main.accountIdentity) return
                raw = { lineage, reply }
              },
            ),
          )
        } catch {
          active.signal.throwIfAborted()
          return undefined
        }
        active.signal.throwIfAborted()
        return raw
      })()
      // Every poll reads the main subscription's quota, whichever key asked.
      // Keep only the newest reading, so a key never opens on an older reading
      // that a later poll has replaced.
      latest = { accountId, reading }
      return reading
    }
  }
  const paidCandidate = (
    input: ChooseAccountInput & RequestChain,
    snapshot: NativeAccountSnapshot,
    skipped?: ReadonlySet<string>,
  ) => {
    return input.hostRequestId && snapshot.mode === 'local'
      ? snapshot.accounts.find(
          (account) =>
            account.type === 'api' &&
            nativeAccountCanServe(account) &&
            account.id !== input.rerouteFrom?.accountId &&
            !skipped?.has(account.id) &&
            !paidKeyInUse(input, account.id),
        )
      : undefined
  }
  const paidFallback = async (
    input: ChooseAccountInput & RequestChain,
    snapshot: NativeAccountSnapshot,
    poll: ReturnType<typeof paidProbe>,
    onSavedZeroDisproved?: () => void,
    acceptChoice?: (choice: PaidChoice) => boolean,
  ): Promise<
    | { choice: PaidChoice; exhausted?: never }
    | { choice?: never; exhausted: OAuthQuotaSnapshot }
    | undefined
  > => {
    const main = primaryOAuth(snapshot)
    const lineage = nativeLocalQuotaLineage(main?.binding)
    if (!main?.accountIdentity || !lineage) return undefined
    const skipped = new Set<string>()
    let exhausted: OAuthQuotaSnapshot | undefined
    for (;;) {
      const accountId = paidCandidate(input, snapshot, skipped)?.id
      if (accountId === undefined) return exhausted && { exhausted }
      const reading = await poll(main, accountId)
      if (
        !reading ||
        reading.lineage !== lineage ||
        reading.reply.accountIdentity !== main.accountIdentity
      )
        return undefined
      const { reply } = reading
      if (quotaPollProvesGeneralExhaustion(reply)) {
        if (
          !isRemoved(input, main) &&
          input.rerouteFrom?.accountId !== main.id &&
          !(input.phase === 'retry' && input.excluded?.includes(main.id)) &&
          extraUsageFor(
            input,
            { ...main, quota: reply },
            snapshot,
            input.modelID,
          )
        ) {
          if (onSavedZeroDisproved) mainDisproof = reading
          onSavedZeroDisproved?.()
          return undefined
        }
        const choice = { accountId }
        if (
          !paidKeyInUse(input, accountId) &&
          (!acceptChoice || acceptChoice(choice))
        )
          return { choice }
        // A peer can take this key while the poll is running. Its replacement
        // needs its own reading rather than inheriting this key's proof.
        skipped.add(accountId)
        exhausted = reply
        continue
      }
      // A saved zero can keep main out of the subscription pool or set the
      // timing for a hold. A positive reply warrants rebuilding that choice.
      if (
        GENERAL_QUOTA_WINDOWS.some(
          (key) =>
            (main.quota?.[key]?.remainingPercent ?? 1) <= 0 &&
            (reply[key]?.remainingPercent ?? 0) > 0,
        )
      ) {
        if (onSavedZeroDisproved) mainDisproof = reading
        onSavedZeroDisproved?.()
      }
      return undefined
    }
  }
  const quotaPool = (
    input: ChooseAccountInput,
    snapshot: NativeAccountSnapshot,
  ) =>
    snapshot.accounts.filter(
      (row) =>
        row.type === 'oauth' &&
        nativeAccountCanServe(row) &&
        !isRemoved(input, row),
    )
  const poolRefusalTiming = (
    input: ChooseAccountInput,
    snapshot: NativeAccountSnapshot,
    modelID: string,
    pool: readonly NativeAccountView[],
    options: Pick<
      Parameters<typeof quotaRefusalTiming>[0],
      'waitForReset' | 'now' | 'includePlacementFloorEquality'
    >,
  ) =>
    quotaRefusalTiming({
      readings: pool.map((account) => ({
        quota: confirmedRefusals.includedDecisionQuota(account, {
          model: modelID,
          storage: snapshot.policyStorage,
          routingAdmitted: routingRelay.admitted(input.sessionID, account),
          now: options.now,
        }),
        accountIdentity: account.accountIdentity,
        accountId: account.id,
      })),
      storage: snapshot.policyStorage,
      modelId: modelID,
      sessionId: input.sessionID,
      sessionTtlMs: sessionCacheActivity.ttlMs(input.sessionID),
      ...options,
    })
  const terminalPoolDecision = (
    input: ChooseAccountInput,
    snapshot: NativeAccountSnapshot,
    modelID: string,
    advice: unknown,
    localTiming?: (now: number) => ReturnType<typeof quotaRefusalTiming>,
  ) => {
    if (
      advice ||
      input.phase !== 'retry' ||
      (!input.localLimit && input.rerouteFrom?.limit.status !== 429) ||
      !(remainingHostRetries(input) >= 1) ||
      !getWaitForReset(snapshot.policyStorage) ||
      snapshot.accounts.some(
        (row) => row.enabled && row.state === 'needs_reauth',
      )
    )
      return undefined
    // Include accounts blocked by a quota floor: they can be the first to
    // recover, but an unknown or stale blocker cannot justify a long wait.
    const eligible = quotaPool(input, snapshot)
    if (
      eligible.some(
        (row) =>
          row.id !== input.rerouteFrom?.accountId &&
          extraUsageFor(input, row, snapshot, modelID),
      )
    )
      return undefined
    if (
      !input.localLimit &&
      !eligible.some((row) => row.id === input.rerouteFrom?.accountId)
    )
      return undefined
    const now = Date.now()
    const timing =
      localTiming?.(now) ??
      poolRefusalTiming(input, snapshot, modelID, eligible, {
        waitForReset: true,
        now,
      })
    if (
      (input.localLimit && timing.retryAfterSeconds === undefined) ||
      timing.resetWaitMs === undefined ||
      timing.resetAt === undefined ||
      timing.resetAt - now > MAX_TERMINAL_HOLD_MS
    )
      return undefined
    const delayMs = Math.min(timing.resetWaitMs, MAX_TERMINAL_HOLD_MS)
    return {
      timing: { ...timing, resetWaitMs: delayMs },
      target: now + delayMs,
    }
  }
  const sameAccount = (
    account: NativeAccountView,
    expected: NativeAccountView,
  ) =>
    account.source === expected.source &&
    (account.source === 'vault'
      ? accountsAgree(expected.accountIdentity, account.accountIdentity)
      : account.accountIdentity === expected.accountIdentity) &&
    account.credentialId === expected.credentialId
  const sameRetryAccount = (
    account: NativeAccountView,
    expected: NativeAccountView,
  ) =>
    account.source === expected.source &&
    credentialFor(account) === credentialFor(expected) &&
    accountsAgree(expected.accountIdentity, account.accountIdentity)
  const heldRetryUntil = (
    input: ChooseAccountInput & RequestChain,
    snapshot: NativeAccountSnapshot,
    modelID: string,
  ) => {
    const refused = input.rerouteFrom
    // A hold whose send was already handed to the host is spent for retry
    // decisions: a later refusal of that send is judged afresh.
    const current = reservationFor(input)
    const reservation = current?.sent ? undefined : current
    const held = reservation ?? grantedHolds.get(waitKey(input))
    const waitUntil = reservation
      ? reservation.routingWaitUntilMs
      : grantedHolds.get(waitKey(input))?.untilMs
    if (
      input.phase !== 'retry' ||
      refused?.limit.status !== 429 ||
      held?.accountId !== refused.accountId ||
      waitUntil === undefined ||
      waitUntil <= Date.now()
    )
      return undefined
    const scopeKey = key({ ...input, modelID }, held.accountId)
    if (reservation && reservation.scopeKey !== scopeKey) return undefined
    const served = servedAccounts.get(scopeKey)
    const account = snapshot.accounts.find((row) => row.id === held.accountId)
    if (
      account &&
      nativeAccountCanServe(account) &&
      !isRemoved(input, account) &&
      accountsAgree(held.accountIdentity, account.accountIdentity) &&
      confirmedRefusalLogin(account) === held.login &&
      (!served || sameAccount(account, served.account))
    )
      return waitUntil
  }
  /** Whether a login other than `accountId` can take this scope's next message. */
  const anotherLoginIsFree = (
    scope: RequestScope & RequestChain,
    snapshot: NativeAccountSnapshot,
    accountId: string,
    modelID: string,
  ) =>
    snapshot.accounts.some(
      (row) =>
        row.id !== accountId &&
        row.type === 'oauth' &&
        eligible(row, snapshot, modelID, scope) &&
        ((!exhaustionInForce(scope, row, snapshot, modelID, true) &&
          !overageBlocker(row, snapshot, modelID)) ||
          extraUsageFor(scope, row, snapshot, modelID)),
    )
  /** A quota refusal for a turn that ends: the person sends the message again. */
  const manualRefusal = (
    response: Response,
    signal: AbortSignal,
    anotherLoginIsFree = false,
  ) => {
    const details = quotaRefusalDetails(response)
    if (details)
      response = createQuotaRefusalResponse(
        details.reason,
        details.timing,
        Date.now(),
        {
          retry: 'manual',
          providerLimitNames: details.providerLimitNames,
          anotherLoginIsFree,
        },
      )
    return raceWithSignal(signal, () =>
      NativeVaultQuotaPolicyError.fromResponse(response),
    )
  }
  /**
   * Whether Claude's own headers on this 429 name a used-up limit and its
   * reset, for the model asked for. A short rate limit names none. A login that
   * this request is told to wait for keeps the reply.
   */
  const limitProvedUntilReset = (
    input: NativeAnthropicAttemptContext<NativeSourceProvenance> & {
      status: number
      headers: Headers
    },
    state: State,
    snapshot: NativeAccountSnapshot,
  ) => {
    if (input.route !== 'oauth' || input.status !== 429) return false
    const { modelID } = state.scope
    const blocker = stickyQuotaBlockerInForce({
      quota: undefined,
      responseHeaders: input.headers,
      modelId: modelID,
      now: Date.now(),
    })
    return (
      blocker?.resetAt !== undefined &&
      heldRetryUntil(
        {
          ...input,
          hostRequestId: state.scope.hostRequestId,
          phase: 'retry',
          rerouteFrom: {
            accountId: input.accountId,
            limit: { status: 429, reason: 'provider-429' },
          },
        },
        snapshot,
        modelID,
      ) === undefined
    )
  }
  /**
   * The limit, confirmed by Claude until its reset, that stops this login's
   * next send. A login that is off, signed out, removed or held for this
   * request isn't stopped by a limit, and one below only the person's own
   * floors isn't used up.
   */
  const provedStop = (
    scope: RequestScope & RequestChain,
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    modelID: string,
  ): StickyQuotaExhaustion | undefined => {
    if (
      account.type !== 'oauth' ||
      !nativeAccountCanServe(account) ||
      account.state === 'needs_reauth' ||
      isRemoved(scope, account) ||
      heldAdmission(scope, account, modelID) ||
      extraUsageFor(scope, account, snapshot, modelID)
    )
      return undefined
    const blocker =
      confirmedBlocker(scope, account, modelID) ??
      includedBlocker(scope, account, snapshot, modelID) ??
      (eligible(account, snapshot, modelID, scope)
        ? undefined
        : exhaustionInForce(scope, account, snapshot, modelID, true))
    return blocker?.resetAt === undefined
      ? undefined
      : { ...blocker, resetAt: blocker.resetAt }
  }
  /**
   * The included limit that the login of a cut reply has used up, when another
   * login finishes the reply rather than this one on extra usage. The rule is
   * the one for a new message: a sticky-balanced session keeps its login, and
   * so does a request whose login shared routing named. The reply can't come
   * back to its login, so another one counts only once its credential is
   * known to be usable.
   */
  const limitToLeave = async (
    scope: RequestScope & RequestChain,
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    modelID: string,
    active: { signal: AbortSignal },
  ): Promise<StickyQuotaExhaustion | undefined> => {
    const limit = extraUsageFor(scope, account, snapshot, modelID)
    if (
      limit?.resetAt === undefined ||
      getRoutingMode(snapshot.policyStorage) === 'sticky-balanced' ||
      routingRelay.admitted(scope.sessionID, account) ||
      account.state === 'needs_reauth' ||
      isRemoved(scope, account) ||
      heldAdmission(scope, account, modelID)
    )
      return undefined
    const { signal } = active
    const withRoom = snapshot.accounts.filter(
      (row) =>
        row.id !== account.id &&
        row.type === 'oauth' &&
        eligible(row, snapshot, modelID, scope) &&
        !extraUsageFor(scope, row, snapshot, modelID) &&
        !exhaustionInForce(scope, row, snapshot, modelID, true) &&
        !confirmedRefusals.includedWindowBlocker(
          confirmedRefusalLogin(row),
          modelID,
          row.quota,
        ) &&
        !overageBlocker(row, snapshot, modelID),
    )
    for (const row of withRoom) {
      const usable =
        row.source === 'vault'
          ? await vaultCanServe(row, scope, signal)
          : await oauthPool(
              scope,
              { ...snapshot, accounts: [row] },
              modelID,
              active,
            ).then(
              ({ oauth }) => oauth.length > 0,
              () => false,
            )
      signal.throwIfAborted()
      if (usable) return { ...limit, resetAt: limit.resetAt }
    }
    return undefined
  }
  // The proof behind each AccountLimitError. Common-auth's
  // installer hands the error's limit back when it asks for the next login.
  const usedUpLogins = new WeakMap<
    LimitSignal,
    { limit: StickyQuotaExhaustion; login: RoutingLogin }
  >()
  /** Makes common-auth's installer ask for another login before any send. */
  const usedUpError = (
    message: string,
    account: NativeAccountView,
    limit: StickyQuotaExhaustion,
  ) => {
    const signal: LimitSignal = {
      reason: 'used-up-before-send',
      status: 429,
      exhausted: true,
    }
    usedUpLogins.set(signal, { limit, login: routingLogin(account) })
    return new AccountLimitError(message, signal)
  }
  /** The text for a login that a used-up limit keeps from sending. */
  const usedUpRefusal = (
    scope: RequestScope & RequestChain,
    accountId: string,
    snapshot: NativeAccountSnapshot,
    modelID: string,
    limit: StickyQuotaBlocker,
    signal: AbortSignal,
  ) =>
    manualRefusal(
      createExhaustedNoRouteResponse({
        exhausted: [limit],
        storage: snapshot.policyStorage,
        sessionId: scope.sessionID,
      }),
      signal,
      anotherLoginIsFree(scope, snapshot, accountId, modelID),
    )
  const recordServed = (scope: RequestScope, account: NativeAccountView) => {
    servedBy.set(scope.sessionID, account.id)
    const servedKey = key(scope, account.id)
    servedAccounts.delete(servedKey)
    servedAccounts.set(servedKey, { scope: retryScope(scope), account })
    if (servedAccounts.size > 512) {
      const oldest = servedAccounts.keys().next().value
      if (oldest !== undefined) servedAccounts.delete(oldest)
    }
  }
  const admitted = async (
    accountId: string,
    modelID: string,
    route: 'oauth' | 'api',
    active: { signal: AbortSignal },
    scope: NativeAnthropicSendScope,
    onRefusal?: (reason: NativeAccountRefusalReason) => void,
    send?: {
      login: string | undefined
      routingLogin: RoutingLogin
      attemptId: string
      // The model the send was authorized for, which a routing reservation
      // names even when a fallback round sends another model.
      reservationModelID: string
      // The attempt whose routing hold this send continues: the relay's
      // direct resend or the rotated-credential resend takes over the claim
      // of the attempt it makes again.
      heldFrom?: string
    },
    // A credential lookup for a host retry that continues a hold names the
    // attempt whose hold it continues.
    heldClaim?: string,
  ) => {
    const current = await readSnapshot(active.signal, modelID)
    active.signal.throwIfAborted()
    syncDumpEnabled(current)
    assertTransport(current, route === 'oauth' ? gateway() : undefined)
    const account = current.accounts.find((row) => row.id === accountId)
    const sameLogin =
      !send || (account && sameRoutingLogin(send.routingLogin, account))
    const held = reservationFor(scope)
    const inherits =
      send?.heldFrom !== undefined &&
      held?.heldRetry !== undefined &&
      held.claimedBy === send.heldFrom
    const reservation = send
      ? {
          modelID: send.reservationModelID,
          attemptId: inherits ? send.heldFrom : send.attemptId,
        }
      : heldClaim !== undefined
        ? { modelID, attemptId: heldClaim }
        : undefined
    // An extra send that the routing hold claimed by its own attempt admits
    // is checked as that attempt's first send was.
    const underHold =
      !!account &&
      !!sameLogin &&
      heldExtraSend(
        scope,
        account,
        send?.reservationModelID ?? modelID,
        send?.login,
      )
    const extraRules = underHold ? undefined : scope.extraSend
    const afterWait =
      !!account &&
      sameLogin &&
      reopenedAdmission(
        scope,
        account,
        reservation?.modelID ?? modelID,
        send?.login ?? confirmedRefusalLogin(account),
        reservation?.attemptId,
        underHold,
      ) === 'after wait'
    const usesExtra =
      account &&
      sameLogin &&
      !afterWait &&
      !scope.extraSend &&
      extraUsageFor(scope, account, current, modelID)
    if (
      !account ||
      account.type !== route ||
      !eligible(account, current, modelID, scope, extraRules) ||
      (send && isRemoved(scope, send.routingLogin)) ||
      (!afterWait && overageBlocker(account, current, modelID)) ||
      (!usesExtra &&
        !underHold &&
        confirmedBlocker(
          scope,
          account,
          modelID,
          !!scope.extraSend || !sameLogin,
          Date.now(),
          send?.login,
          reservation,
        )) ||
      (scope.extraSend &&
        (credentialFor(account) !== scope.extraSend.credentialId ||
          (!underHold &&
            exhaustionInForce(scope, account, current, modelID, true))))
    ) {
      onRefusal?.(
        !account || !nativeAccountCanServe(account)
          ? 'account-unavailable'
          : 'account-policy',
      )
      return false
    }
    if (!usesExtra && !underHold && !scope.extraSend)
      assertIncludedRoom(
        scope,
        account,
        current,
        modelID,
        send?.login,
        reservation,
      )
    // Credential lookup and final admission both need the reservation. Final
    // admission claims it for this send's attempt, with no await since the
    // check above, so no other attempt can use it; the claim ends with the
    // attempt. Preparing the same send again finds its own claim.
    if (
      send &&
      reservation &&
      !scope.extraSend &&
      sameLogin &&
      hasRoutingReservation(
        scope,
        account,
        reservation.modelID,
        send.login,
        reservation.attemptId,
      )
    ) {
      const claimed = reservationFor(scope)
      if (claimed) {
        claimed.claimedBy = send.attemptId
        if (inherits) {
          delete claimed.heldRetry
          delete claimed.sent
        }
      }
    }
    return { snapshot: current, account, extraUsage: usesExtra || undefined }
  }

  // The user's gateway from their own settings file, read from memory.
  const gateway = () => runtime.getClaudeGateway?.()
  // Callers always pass the gateway the send would use, never a default:
  // `undefined` means no gateway (for example an API-key route), and must not
  // be replaced by a fresh read of the settings.
  const assertTransport = (
    snapshot: NativeAccountSnapshot,
    current: ClaudeGateway | undefined,
  ) => {
    const selected = snapshot.policyStorage.relay
    // With a gateway, a WebSocket relay does not refuse here: dispatchFor
    // hands the adapter the WebSocket relay's dispatch, and the adapter sends
    // a gateway-routed model request to the gateway and refuses any other
    // request itself, once its URL is known. Without a gateway (an API-key
    // route always passes none) the refusal happens here.
    if (
      !current &&
      selected?.enabled === true &&
      effectiveRelayTransport(selected.transport, selected.url) === 'websocket'
    )
      throw new NativeAnthropicTransportRefusal()
  }
  const dispatchFor = async (
    snapshot: NativeAccountSnapshot,
    direct: boolean,
    route: 'oauth' | 'api',
    signal: AbortSignal,
  ) => {
    // The gateway is read once per authorization; the adapter uses this
    // value for the send. The URL is not known yet, so the dispatch below is
    // the one a request the gateway does not take uses (the relay, or the
    // WebSocket relay's refusal); the adapter sends only a gateway-routed
    // model request directly to the gateway instead.
    const current = route === 'oauth' ? gateway() : undefined
    assertTransport(snapshot, current)
    const gatewayField = current ? { gateway: current } : {}
    if (current && snapshot.policyStorage.relay?.enabled === true)
      warnClaudeGatewayRelayIgnored(current)
    const selected = snapshot.policyStorage.relay
    // Decided before the direct case: a queued direct retry must still meet
    // the WebSocket relay's refusal for any request the gateway does not take.
    if (
      current &&
      selected?.enabled === true &&
      effectiveRelayTransport(selected.transport, selected.url) === 'websocket'
    )
      return {
        dispatch: { kind: 'websocket-relay' as const },
        relayFallback: false,
        ...gatewayField,
      }
    if (direct || selected?.enabled !== true)
      return {
        dispatch: { kind: 'direct' as const },
        relayFallback: false,
        ...gatewayField,
      }
    // Account and status data exclude the relay secret. Obtain it through the
    // private transport accessor immediately before preparing the send.
    const relay = await raceWithSignal(signal, () => runtime.getRelayConfig())
    if (!relay)
      throw new Error(
        'request refused: native HTTP relay configuration is unavailable',
      )
    if (relay.transport !== 'http') {
      if (current)
        return {
          dispatch: { kind: 'websocket-relay' as const },
          relayFallback: false,
          ...gatewayField,
        }
      throw new NativeAnthropicTransportRefusal()
    }
    if (relayProxyApplies(relay.url)) {
      // Nothing is sent to the relay. Like a relay that cannot be reached,
      // this goes direct when fallbackToDirect allows it and fails otherwise.
      warnRelayProxyRefused()
      if (!relay.fallbackToDirect) throw new Error(RELAY_PROXY_REFUSAL)
      return {
        dispatch: { kind: 'direct' as const },
        relayFallback: false,
        ...gatewayField,
      }
    }
    return {
      dispatch: {
        kind: 'http-relay' as const,
        url: relay.url,
        token: relay.token,
      },
      relayFallback: relay.fallbackToDirect,
      ...gatewayField,
    }
  }

  async function publish(
    provenance: NativeSourceProvenance,
    state: State,
    patch: { quota?: OAuthQuotaSnapshot; lastUsed?: number },
  ): Promise<boolean> {
    if (provenance.kind === 'local') {
      const kept = await runtime.publishLocal(
        provenance.subject,
        patch,
        usagePublications.signal,
      )
      if (!kept && patch.quota)
        logger.warn('quota', 'Quota publication discarded')
      return kept
    }
    if (provenance.kind === 'vault' && state.receipt)
      await runtime.vault.publish(
        state.receipt,
        patch,
        usagePublications.signal,
      )
    else if (provenance.kind === 'api' && patch.lastUsed !== undefined)
      await runtime.publishApi(
        provenance.subject,
        { lastUsed: patch.lastUsed },
        usagePublications.signal,
      )
    return true
  }

  /**
   * Local header readings are saved by a detached, lock-taking write. Hold the
   * reading in the runtime's shared quota observations first, bound to the
   * serving credential's lineage and account UUID, so a later account choice
   * in this process routes by it while that save waits. A refused save drops
   * it again; a later reading for the same account replaces it.
   */
  function holdLocalReading(
    provenance: NativeSourceProvenance,
    state: State,
    quota: OAuthQuotaSnapshot,
  ) {
    if (provenance.kind !== 'local') return undefined
    const binding = provenance.subject.binding
    const checkedAt = quotaSnapshotCheckedAt(quota)
    const observation: NativeQuotaObservation = {
      lineage: nativeLocalQuotaLineage(binding),
      accountUuid: binding.identity,
      entry: { quota, checkedAt, refreshAfter: checkedAt },
      generalExhausted: false,
      routeBeforeSave: true,
    }
    return runtime.quotaObservations.hold(state.account.id, observation)
      ? observation
      : undefined
  }

  function reportRateLimit(
    input: NativeAnthropicAttemptContext<NativeSourceProvenance>,
    state: State,
    upstreamHttp429: boolean,
    sent: RoutingReportSend | undefined,
  ) {
    if (state.exhaustionReported) return
    state.exhaustionReported = true
    routingRelay.report(
      input.sessionID,
      {
        accountIdentity: state.account.accountIdentity,
        credentialId:
          input.provenance.kind === 'vault'
            ? input.provenance.credentialId
            : state.account.credentialId,
      },
      state.responseHeaders ?? new Headers(),
      429,
      state.scope.modelID,
      false,
      upstreamHttp429,
      sent,
    )
  }

  /** The send a response answers, as routing reports and questions name it. */
  const routingSendOf = (
    input: NativeAnthropicObservedSend &
      Pick<NativeAnthropicAttemptContext<NativeSourceProvenance>, 'provenance'>,
  ): RoutingReportSend | undefined =>
    input.physicalSend && {
      ...routingSend(
        attemptRoutingChoices.get(input.provenance)?.question,
        input.physicalSend.modelID,
        input.physicalSend.startedAtMs,
      ),
      ...(input.observedAtMs !== undefined && {
        observedAtMs: input.observedAtMs,
      }),
    }

  const queueDirectResend = (
    input: NativeAnthropicAttemptContext<NativeSourceProvenance>,
    state: State,
  ) => {
    const reason = `relay-direct:${input.attemptId}`
    if (!retries.has(reason)) {
      retries.set(reason, {
        scope: retryScope(input),
        reason,
        accountId: input.accountId,
        account: state.account,
        direct: true,
        routingChoice: attemptRoutingChoices.get(input.provenance),
        assertedAccountIdentity: state.receipt?.assertedAccountIdentity,
        retry: false,
        skipVaultRefreshRetry:
          state.skipVaultRefreshRetry ||
          isBackground(state.scope) ||
          (!!state.receipt && state.retry),
        ...(state.paidUse && { paidUse: state.paidUse }),
      })
      boundRetries()
      linkHeldRetry(input, reason)
    }
    return { reason }
  }

  const finishStickyStream = (
    input: NativeAnthropicAttemptContext<NativeSourceProvenance>,
    rateLimited: boolean,
  ) => {
    const state = states.get(input.provenance)
    if (!state?.stickyStreamAcceptance) return
    const accepted = state.stickyStreamAcceptance
    state.stickyStreamAcceptance = undefined
    if (!rateLimited) stickyQuotaRefusals.observe(accepted, 200, new Headers())
  }
  const withPendingChoice =
    (
      choose: (
        args: Parameters<NativeSource['chooseAccount']>,
        active: ReturnType<typeof controller>,
        pending?: PendingChoice,
      ) => Promise<ChooseAccountResult>,
    ): NativeSource['chooseAccount'] =>
    async (...args) => {
      const [choice, hostRequestId] = args
      choice.signal?.throwIfAborted()
      const active = controller(choice)
      active.signal.throwIfAborted()
      const chain = { sessionID: choice.sessionID, hostRequestId }
      const previous = pendingChoiceFor(chain)
      if (previous) pendingChoices.delete(previous.id)
      const pending = choice.choiceId
        ? { id: choice.choiceId, chain }
        : undefined
      if (pending) pendingChoices.set(pending.id, pending)
      let keepsChoice = false
      try {
        const result = await choose(args, active, pending)
        keepsChoice =
          !active.signal.aborted &&
          (typeof result === 'string' ? !!result : !!result && 'hold' in result)
        return result
      } finally {
        if (
          pending &&
          !keepsChoice &&
          pendingChoices.get(pending.id) === pending
        )
          pendingChoices.delete(pending.id)
      }
    }
  const source: NativeSource = {
    async allowsDirectRefusalRetry(input) {
      return (
        states.get(input.provenance)?.relayFallback === true &&
        (await raceWithSignal(input.signal, () => runtime.getRelayConfig()))
          ?.fallbackToDirect === true
      )
    },
    isRefusalFallbackCurrent(input) {
      if (closed || states.get(input.provenance)?.active.signal.aborted)
        return false
      const snapshot = runtime.peek?.()
      const mode =
        runtime.getRefusalFallbackMode?.() ??
        snapshot?.refusalFallbackMode ??
        DEFAULT_REFUSAL_FALLBACK_MODE
      const currentGateway = gateway()
      const url =
        currentGateway && claudeGatewayModelUrl(input.baseUrl, currentGateway)
      if (
        (!input.ignoreMode && mode !== 'client') ||
        (url?.toString() || input.baseUrl) !== input.url
      )
        return false
      if (!snapshot) return true
      const account = snapshot.accounts.find(
        (row) => row.id === input.accountId,
      )
      return Boolean(
        account?.type === 'oauth' &&
          nativeAccountCanServe(account) &&
          credentialFor(account) === input.credentialId,
      )
    },
    billingRequest(input) {
      if (input.agent === 'prime') return undefined
      const state = states.get(input.provenance)
      if (!state) return undefined
      const provenance = input.provenance
      return {
        sessionId: input.sessionID,
        credentialId:
          provenance.kind === 'vault'
            ? provenance.credentialId
            : provenance.kind === 'local'
              ? localMessageThreadCredential(provenance.subject.binding)
              : provenance.subject.credentialFingerprint,
        accountId: state.account.accountIdentity,
        model: state.scope.modelID,
        requestKind: input.agent === 'cachekeep' ? 'keep_warm' : input.kind,
        chargeBasis:
          input.route === 'api' ? 'metered_api' : 'subscription_included',
        ...(input.route === 'oauth' &&
          input.agent !== 'cachekeep' &&
          attemptRoutingChoices.get(provenance)?.paidCredits === true && {
            paidCredits: true,
          }),
        ...(input.agent !== 'cachekeep' &&
          options.billingWarming && {
            cacheWarming: () =>
              options.billingWarming?.({
                sessionID: input.sessionID,
                route: input.route,
              }),
          }),
      }
    },
    beginRealTurn: options.beginRealTurn,
    chooseAccount: withPendingChoice(async (args, active, pending) => {
      const [
        choice,
        hostRequestId,
        canAnswerLocalLimit = false,
        explainNoAccount,
      ] = args
      // The request this choice serves keeps its own removed logins and
      // routing reservation.
      const vaultLoss =
        choice.rerouteFrom &&
        removedLogins
          .get(choice.sessionID)
          ?.get(hostRequestId ?? '')
          ?.find(
            (login) =>
              login.vaultRefusal &&
              login.vaultRetry?.limit === choice.rerouteFrom?.limit,
          )
      if (vaultLoss?.vaultRefusal && vaultLoss.vaultRetry?.laneStart) {
        const error = new NativeCustodyError(vaultLoss.vaultRefusal)
        retryRefusals.add(error)
        throw error
      }
      const reselecting =
        choice.unavailableAccountId !== undefined || vaultLoss !== undefined
      const input: AccountChoiceInput & RequestChain = {
        ...choice,
        ...(hostRequestId === undefined ? {} : { hostRequestId }),
        ...(reselecting && { rerouteFrom: undefined }),
      }
      const excludedLogins = new Set(input.excluded)
      const cannotChoose = (account: NativeAccountView) =>
        reselecting &&
        (excludedLogins.has(account.id) ||
          [...(triedFor(input)?.values() ?? [])].some((login) =>
            sameRoutingLogin(login, account),
          ))
      const step = isMainStep(input) ? ('main' as const) : undefined
      // Credential maintenance and quota readings may occur without selecting
      // an account. Returning undefined must not consume a pending retry,
      // queue an account choice, or create, move or delete a session pin.
      const { signal } = active
      dropPaidChoice(input)
      signal.throwIfAborted()
      options.onOwnedRequest?.()
      const modelID = await resolveModel(input, signal)
      if (step) stickyQuotaRefusals.select(input.sessionID, input.modelID)
      const selectLogin = (account: NativeAccountView) => {
        if (!step) return
        const scope = refusalScope(input, account)
        const generation = stickyQuotaRefusals.select(
          scope.sessionId,
          scope.modelId,
          scope.login,
        )
        const chosenKey = refusalChoiceKey(input)
        refusalChoices.delete(chosenKey)
        const selected = { ...scope, generation }
        refusalChoices.set(chosenKey, selected)
        if (pending) pending.refusal = selected
        if (refusalChoices.size > 512) {
          const oldest = refusalChoices.keys().next().value
          if (oldest !== undefined) refusalChoices.delete(oldest)
        }
      }
      // A cut reply can go on only with the login that showed its first part.
      // Leaving every other account out of the view keeps routing, the stored
      // assignment, usage checks and paid keys from turning to one of them.
      const pinned = input.pinnedAccountId
      let everyAccount: NativeAccountSnapshot | undefined
      const view = (full: NativeAccountSnapshot): NativeAccountSnapshot => {
        if (pinned === undefined) return full
        everyAccount = full
        // Another login can have taken this id since the reply started.
        const shown = servedAccounts.get(key(input, pinned))?.account
        return {
          ...full,
          accounts: full.accounts.filter(
            (row) =>
              row.id === pinned &&
              row.type === 'oauth' &&
              shown !== undefined &&
              sameAccount(row, shown),
          ),
        }
      }
      const anotherCanServe = () =>
        pinned !== undefined &&
        everyAccount !== undefined &&
        anotherLoginIsFree(input, everyAccount, pinned, modelID)
      const leavesExtraUsage = async (login: NativeAccountView) =>
        everyAccount !== undefined &&
        (await limitToLeave(input, login, everyAccount, modelID, active)) !==
          undefined
      const quotaRefusal = async (response: Response) => {
        const error = await manualRefusal(response, signal, anotherCanServe())
        if ((pinned !== undefined || reselecting) && input.phase === 'retry')
          retryRefusals.add(error)
        return error
      }
      let snapshot = view(await readSnapshot(signal, modelID))
      signal.throwIfAborted()
      if (reselecting && snapshot.mode !== 'claustrum') return undefined
      syncDumpEnabled(snapshot)
      // Account selection rejects a WebSocket relay before any OAuth token
      // refresh or retrieval starts.
      assertTransport(snapshot, gateway())
      if (snapshot.mode === 'claustrum' && !reselecting) {
        const roster = await raceWithSignal(signal, () =>
          readNativeAccountsForRequest(runtime, signal),
        )
        snapshot = view({
          ...roster,
          policyStorage:
            runtime.resolveSettings?.(roster.policyStorage, modelID) ??
            roster.policyStorage,
        })
        active.signal.throwIfAborted()
      }
      if (
        !reselecting &&
        readThreeWayBoolean(snapshot.policyStorage.quota?.enabled, true)
      ) {
        let refreshed = false
        for (const account of snapshot.accounts) {
          if (
            !nativeAccountCanServe(account) ||
            account.type !== 'oauth' ||
            cannotChoose(account)
          )
            continue
          // Its own check runs beside this request; see below.
          if (includedBlocker(input, account, snapshot, modelID)) continue
          const now = Date.now()
          const fresh = quotaSnapshotHasStandardWindows(account.quota)
            ? stickyQuotaAdmissionIsFresh(
                account.quota,
                snapshot.policyStorage,
                now,
                modelID,
              )
            : !quotaWindowHasReset(
                getScopedQuotaWindowForModel(account.quota, modelID),
                now,
              ) &&
              now - quotaSnapshotCheckedAt(account.quota) <
                getQuotaCheckIntervalMs(snapshot.policyStorage)
          if (fresh) continue
          try {
            // Admission: for a vault account the runtime may answer from its
            // cached insula reading (the vault daemon's quota monitor), then
            // polls on a miss; it never refreshes that cache here.
            await raceWithSignal(signal, () =>
              runtime.fetchQuota(
                account.id,
                options.fetch,
                active.signal,
                undefined,
                'admission',
              ),
            )
            refreshed = true
          } catch {
            active.signal.throwIfAborted()
          }
        }
        // A login that serves nothing gets no new quota readings from replies,
        // and the percentages in a busy login's replies are rounded, which
        // can't show room for sure. Check a used-up login on time, beside this
        // request. It waits for the check only when nothing else can serve,
        // which shows below.
        void recheckIncluded(
          snapshot,
          modelID,
          signal,
          !!paidCandidate(input, snapshot),
          false,
        )
        if (refreshed) snapshot = view(await readSnapshot(signal, modelID))
        active.signal.throwIfAborted()
      }
      const usedUpAtStart = confirmedRefusals.usedUpAccounts(snapshot, modelID)
      const retryReason = input.rerouteFrom?.limit.reason
      if (
        retryReason &&
        /^(vault-newer|local-newer|relay-direct):/.test(retryReason)
      )
        return undefined
      // Only the credential lookup can release a cut reply to another login, so
      // name the used-up one again and let that lookup refuse it.
      const releaseReply = (accountId: string) => {
        continuedReads.add(key(input, accountId))
        return accountId
      }
      const [pinnedLogin] = pinned === undefined ? [] : snapshot.accounts
      if (pinnedLogin?.enabled && pinnedLogin.state === 'needs_reauth') {
        const error = new NativeCustodyError('sign-in-required')
        if (input.phase === 'retry') retryRefusals.add(error)
        throw error
      }
      if (
        pinned !== undefined &&
        input.phase === 'request' &&
        pinnedLogin &&
        nativeAccountCanServe(pinnedLogin) &&
        !heldAdmission(input, pinnedLogin, modelID) &&
        (extraUsageFor(input, pinnedLogin, snapshot, modelID)
          ? await leavesExtraUsage(pinnedLogin)
          : exhaustionInForce(input, pinnedLogin, snapshot, modelID, true)
              ?.resetAt !== undefined && anotherCanServe())
      )
        return releaseReply(pinned)
      // This login was used up before it could send. Common-auth's installer
      // can't wait here or go back to it, so another login takes over or the
      // turn ends.
      const usedUp =
        input.phase === 'request' && input.rerouteFrom
          ? usedUpLogins.get(input.rerouteFrom.limit)
          : undefined
      const afterLimit =
        !reselecting && (input.phase === 'retry' || usedUp !== undefined)
      if (input.phase === 'request') {
        servedTurns.delete(input.sessionID)
        // Logins that this request's retries removed stay out.
        if (!usedUp && !reselecting) clearRemovals(input, !!input.hostRequestId)
        // Callers that name no request share one record for the session.
        if (!input.hostRequestId) clearReopened(input)
      }
      const lastRefuser = input.rerouteFrom?.accountId
      const sharedRouting = hasSharedRouting()
      const logContinueSkip = (code: ContinueSkipCode) => {
        if (
          input.phase === 'retry' &&
          input.rerouteFrom?.limit.status === 429 &&
          retryReason === 'provider-429'
        )
          logger.debug('routing', 'Skipping continue after HTTP 429', {
            code,
            sessionID: input.sessionID,
            hostRequestId: input.hostRequestId,
          })
      }
      const localRetry = !!input.localLimit && !sharedRouting
      const heldUntil =
        sharedRouting && !reselecting
          ? heldRetryUntil(input, snapshot, modelID)
          : undefined
      // Wait only until the original hold expires. Asking again would clear
      // the routing admission that lets the refused login retry.
      if (heldUntil !== undefined) {
        if (pending) pending.hold = reservationFor(input)
        logContinueSkip('held')
        return startAccountLimitHold(
          input.sessionID,
          Math.max(0, heldUntil - Date.now()),
        )
      }
      // This request has moved on from its routing hold. Other requests in
      // the session keep theirs.
      dropReservation(input)
      const eligibleSubscription = (
        row: NativeAccountView,
        view: NativeAccountSnapshot,
      ) =>
        row.type === 'oauth' &&
        eligible(row, view, modelID, input) &&
        !exhaustionInForce(input, row, view, modelID, true) &&
        !overageBlocker(row, view, modelID)
      // Waiting for a reset is for when no login has room. If another login can
      // take the next message, ending this turn is quicker for the person.
      const mayWaitForReset = () =>
        everyAccount === undefined ||
        !(
          anotherCanServe() ||
          paidCandidate(input, everyAccount) ||
          everyAccount.accounts.some(
            (row) => row.enabled && row.state === 'needs_reauth',
          )
        )
      const exhaustedResponse = (
        exhausted: readonly Pick<StickyQuotaBlocker, 'resetAt' | 'limitName'>[],
        unread?: { besideUsedUp: true },
      ) =>
        createExhaustedNoRouteResponse({
          exhausted,
          unread,
          providerRefused:
            input.phase === 'retry' && input.rerouteFrom?.limit.status === 429,
          storage: snapshot.policyStorage,
          sessionId: input.sessionID,
        })
      let validatedRetryPool: NativeAccountView[] | undefined
      const mayLeave = (refused: NativeAccountView) =>
        !!step &&
        (validatedRetryPool ?? snapshot.accounts).some(
          (row) =>
            row.accountIdentity &&
            !sameRoutingLogin(row, refused) &&
            eligibleSubscription(row, snapshot),
        )
      const refusedAccount = snapshot.accounts.find(
        (account) => account.id === lastRefuser,
      )
      if (
        sharedRouting &&
        input.phase === 'retry' &&
        input.rerouteFrom?.limit.status === 429 &&
        input.rerouteFrom.limit.reason !== 'provider-rate-limit' &&
        refusedAccount &&
        stickyQuotaRefusals.shouldLeave(refusalScope(input, refusedAccount)) &&
        mayLeave(refusedAccount) &&
        snapshot.accounts.some(
          (row) => row.source === 'local' && row.id !== lastRefuser,
        )
      ) {
        // A roster row with an unusable local credential is not an alternate.
        validatedRetryPool = (await oauthPool(input, snapshot, modelID, active))
          .oauth
      }
      const limit = input.rerouteFrom?.limit
      const failure = sharedRouting
        ? sharedQuotaFailure(
            input,
            snapshot,
            modelID,
            limit && attemptByLimit.get(limit),
            true,
            mayLeave,
          )
        : undefined
      let streakMigration =
        failure?.kind === 'unconfirmed' && !!failure.streakMigration
      const proved = failure?.kind === 'proved' ? failure : undefined
      const judgedAt = Date.now()
      let waited = false
      const retainDelay = (account: NativeAccountView) =>
        failure?.kind === 'unconfirmed' &&
        failure.delayMs !== undefined &&
        sameAccount(account, failure.account)
          ? // A wait for routing's answer has already used up part of the delay.
            Math.max(0, failure.delayMs - (waited ? Date.now() - judgedAt : 0))
          : undefined
      const localLimitHold = (
        account: NativeAccountView,
        holdUntilMs: number,
      ) => {
        permitHeldAdmission(input, account, modelID, holdUntilMs)
        return startAccountLimitHold(
          input.sessionID,
          Math.max(0, holdUntilMs - Date.now()),
        )
      }
      const assignment = await raceWithSignal(signal, () =>
        routerFor(snapshot).readAssignment(input.sessionID),
      )
      active.signal.throwIfAborted()
      // Routing hears of a login whose extra usage was refused, because a saved
      // reset can open it. It stays out when the request finishes a reply that
      // broke off, because such a request never waits.
      const mayOffer = (row: NativeAccountView) =>
        !cannotChoose(row) &&
        (!isRemoved(input, row) ||
          (sharedRouting &&
            pinned === undefined &&
            passedLimitOf(input, row) !== undefined))
      const provedRemoved = proved && !mayOffer(proved.account)
      const provedCanServe = proved && nativeAccountCanServe(proved.account)
      const usedUpAccount =
        usedUp &&
        snapshot.accounts.find((row) => sameRoutingLogin(row, usedUp.login))
      const usedUpWindow =
        sharedRouting && usedUp && usedUpAccount
          ? currentExhaustedWindow(
              provedLimitWindows(
                usedUpHeaders(usedUp.limit, modelID),
                usedUpAccount.quota,
                modelID,
              ),
              Date.now(),
            )
          : undefined
      const continueFrom = reselecting
        ? undefined
        : proved?.exhausted &&
            proved.account.accountIdentity &&
            provedCanServe &&
            !provedRemoved
          ? {
              ...proved.exhausted,
              accountIdentity: proved.account.accountIdentity,
              credentialId: proved.account.credentialId,
              observedAtMs: proved.observedAtMs,
              startedAtMs: proved.startedAtMs,
              after: proved.after,
            }
          : usedUpWindow &&
              usedUpAccount?.accountIdentity &&
              nativeAccountCanServe(usedUpAccount)
            ? {
                ...usedUpWindow,
                accountIdentity: usedUpAccount.accountIdentity,
                credentialId: usedUpAccount.credentialId,
                // The answer that put this request on the used-up login.
                after: choiceFor(input, usedUpAccount)?.question.requestId,
              }
            : undefined
      if (
        proved?.holdUntilMs !== undefined &&
        !continueFrom &&
        provedCanServe &&
        !provedRemoved
      ) {
        logContinueSkip('held')
        return localLimitHold(proved.account, proved.holdUntilMs)
      }
      // An exhausted window with no routing pool name cannot go on the wire.
      // If no hold or continue applies, leave the failed login out of the ask.
      const refusedStatus = input.rerouteFrom?.limit.status
      const served =
        lastRefuser === undefined
          ? undefined
          : servedAccounts.get(key(input, lastRefuser))
      const refusedLogin =
        input.phase === 'retry' && lastRefuser !== undefined
          ? ((served?.scope.hostRequestId === input.hostRequestId
              ? served?.account
              : undefined) ??
            snapshot.accounts.find((account) => account.id === lastRefuser))
          : undefined
      // The slot may now hold another login, or the refuser may have moved.
      // Use the login that actually went out when the host identified its chain.
      const lastRefuserLogin =
        usedUp?.login ??
        (lastRefuser === undefined
          ? undefined
          : triedFor(input)?.get(lastRefuser)) ??
        (refusedLogin &&
        (refusedLogin.accountIdentity || refusedLogin.credentialId)
          ? routingLogin(refusedLogin)
          : undefined)
      const isLastRefuser = (account: NativeAccountView) =>
        lastRefuserLogin === undefined
          ? account.id === lastRefuser
          : sameRoutingLogin(lastRefuserLogin, account)
      const removal =
        sharedRouting &&
        refusedLogin?.type === 'oauth' &&
        isLastRefuser(refusedLogin) &&
        (isRemovalStatus(refusedStatus, snapshot.policyStorage) ||
          (refusedStatus === 429 &&
            !continueFrom &&
            (failure?.kind !== 'unconfirmed' || failure.delayMs === undefined)))
      if (removal && !streakMigration) removeLogin(input, refusedLogin)
      if (sharedRouting && usedUpAccount && !continueFrom)
        removeLogin(input, usedUpAccount)
      const persistStreakMigration = (account: NativeAccountView) => {
        if (
          sharedRouting &&
          streakMigration &&
          refusedLogin &&
          !isLastRefuser(account)
        )
          removeLogin(input, refusedLogin)
      }
      const spentLogin = (account: NativeAccountView) =>
        !!step &&
        account.type === 'oauth' &&
        !hasGrantedHold(input, account, Date.now()) &&
        stickyQuotaRefusals.shouldLeave(refusalScope(input, account))
      const offeredAccounts = (view: NativeAccountSnapshot) => {
        const offers = routingCandidates(view.accounts).filter(
          (row) => mayOffer(row) && !(streakMigration && isLastRefuser(row)),
        )
        if (
          afterLimit ||
          !offers.some(
            (row) =>
              row.accountIdentity &&
              !spentLogin(row) &&
              eligibleSubscription(row, view),
          )
        )
          return offers
        return offers.filter((row) => !spentLogin(row))
      }
      const candidates = offeredAccounts(snapshot)
      let answeredOffer = candidates
      let offeredFrom = snapshot
      let refusedPinned = false
      const waitLeft =
        reselecting && input.firstChoiceAt !== undefined
          ? Math.max(
              0,
              input.firstChoiceAt + CAPACITY_WAIT_BUDGET_MS - Date.now(),
            )
          : CAPACITY_WAIT_BUDGET_MS
      const askOptions = {
        step,
        ...(input.agent !== 'prime' &&
          input.agent !== 'cachekeep' && { paidCredits: true as const }),
        // OpenCode times the request middleware without aborting it and offers
        // no pre-send retry. Waiting longer leaves the routing wait running
        // after the host returns a generic header timeout. Its retry hook has
        // no time limit; it keeps the same bound so that a turn never waits
        // longer in the middle than at its start.
        capacityWait: {
          // No other login can join the offer for a pinned one.
          maxInRequestMs: pinned === undefined ? waitLeft : 0,
          stopWithinBudget: true as const,
        },
        refreshSelectionOffer: async () => {
          const fresh = view(await readSnapshot(signal, modelID))
          assertTransport(fresh, gateway())
          // Routing can answer with a login that joined during the wait.
          answeredOffer = offeredAccounts(fresh)
          offeredFrom = fresh
          return {
            candidates: answeredOffer,
            warmCredentialId: routingWarmCredential(
              answeredOffer,
              routerFor(fresh).peekAssignment(input.sessionID),
              input.sessionID,
            ),
          }
        },
        signal,
        warmCredentialId: routingWarmCredential(
          candidates,
          assignment,
          input.sessionID,
        ),
        earliestReset: () =>
          confirmedRefusals.earliestReset(offeredFrom, modelID),
      }
      const noOffer =
        (reselecting || hasRemovals(input)) &&
        !candidates.some((account) => account.accountIdentity)
      if (noOffer || !sharedRouting) logContinueSkip('no_offer')
      else if (!continueFrom)
        logContinueSkip(
          provedRemoved
            ? 'removed'
            : proved && (!proved.account.accountIdentity || !provedCanServe)
              ? 'not_servable'
              : (failure?.code ?? 'no_proof'),
        )
      if (noOffer)
        routingRelay.override(input.sessionID, 'no remaining account to offer')
      // The login is chosen anew from here, by routing or by the local rules.
      dropRoutingChoice(input)
      const advice = noOffer
        ? undefined
        : await raceWithSignal(signal, async () => {
            try {
              if (!continueFrom)
                return await routingRelay.accountFor(
                  input.sessionID,
                  modelID,
                  candidates,
                  {
                    ...askOptions,
                    // A smaller offer is a new routing question.
                    requestId:
                      reselecting || hasRemovals(input)
                        ? undefined
                        : hostRequestId,
                    afterRefusal: afterLimit,
                    waitsForSelection:
                      !afterLimit &&
                      pinned === undefined &&
                      !routingHasHeldAccount(
                        assignment,
                        candidates,
                        snapshot.mode,
                        modelID,
                        input.modelID,
                      ),
                  },
                )
              // Response handling has already scheduled the exhausted report.
              return await routingRelay.continueAfterLimit(
                input.sessionID,
                modelID,
                candidates,
                continueFrom,
                askOptions,
              )
            } catch (error) {
              if (!(error instanceof RoutingRefusalError)) throw error
              const [login] = pinned === undefined ? [] : snapshot.accounts
              const blocked =
                login &&
                error.code !== 'account_selection_final' &&
                exhaustionInForce(input, login, snapshot, modelID, true)
              // Routing was asked about one login only, so its text about every
              // login would be wrong. Name this login's own limit and reset.
              if (blocked) {
                refusedPinned =
                  input.phase === 'request' &&
                  blocked.resetAt !== undefined &&
                  anotherCanServe()
                if (refusedPinned) return undefined
                throw await quotaRefusal(exhaustedResponse([blocked]))
              }
              // A pause for a free login names itself. These two codes only say
              // that no login can serve now, without the reset.
              if (
                usedUp &&
                (error.code === 'account_limit_exhausted' ||
                  error.code === 'account_selection_refused')
              )
                throw await quotaRefusal(
                  exhaustedResponse([
                    {
                      ...usedUp.limit,
                      resetAt: error.resetsAtMs ?? usedUp.limit.resetAt,
                    },
                  ]),
                )
              if (input.phase !== 'retry') throw error
              if (reselecting) {
                retryRefusals.add(error)
                throw error
              }
              if (streakMigration) {
                const fresh = view(await readSnapshot(signal, modelID))
                const { oauth } = await oauthPool(input, fresh, modelID, active)
                if (
                  !oauth.some(
                    (row) =>
                      !isLastRefuser(row) && eligibleSubscription(row, fresh),
                  )
                )
                  return undefined
              }
              // The host will not retry a refused ask; capacity text must
              // tell the user to retry manually rather than promise a retry.
              const refusal =
                error.code === 'concurrency_full'
                  ? new RoutingRefusalError(
                      {
                        code: error.code,
                        reason: error.capacityCause,
                        resetsAtMs: error.resetsAtMs,
                        retryAfterSecs: error.retryAfterSecs,
                        limitResetsAtMs: error.limitResetsAtMs,
                      },
                      Date.now(),
                      true,
                      error.reason,
                    )
                  : error
              retryRefusals.add(refusal)
              throw refusal
            }
          })
      active.signal.throwIfAborted()
      if (refusedPinned && pinned !== undefined) return releaseReply(pinned)
      waited = advice?.endedWait === true
      if (advice?.endedWait) restoreAfterWait(input, advice)
      if (advice || streakMigration) {
        snapshot = view(await readSnapshot(signal, modelID))
        active.signal.throwIfAborted()
        assertTransport(snapshot, gateway())
      }
      // A paid route's poll can show that main still has quota after
      // all. The choice then runs once more with that fresh reading.
      let rechecked = false
      let includedRechecked = false
      for (;;) {
        const {
          oauth: policyAllowed,
          policies,
          validationWaits,
          declines,
        } = await oauthPool(input, snapshot, modelID, active)
        const oauth = policyAllowed.filter((account) => !cannotChoose(account))
        if (
          sharedRouting &&
          streakMigration &&
          !oauth.some(
            (row) =>
              !isLastRefuser(row) &&
              (eligibleSubscription(row, snapshot) ||
                (!!advice &&
                  !advice.hold &&
                  routingChoiceMatches(advice, row) &&
                  (advice.endedWait === true ||
                    !overageBlocker(row, snapshot, modelID)))),
          )
        ) {
          streakMigration = false
          const refused = oauth.find(isLastRefuser)
          if (advice)
            routingRelay.override(
              input.sessionID,
              'no validated alternate login',
            )
          if (
            refused &&
            failure?.kind === 'unconfirmed' &&
            failure.turnDelayMs !== undefined
          )
            return startRateLimitHold(
              input.sessionID,
              failure.turnDelayMs,
              turnQuotaRetries.attempt(waitKey(input)),
            )
          if (refusedLogin) removeLogin(input, refusedLogin)
          if (refused) oauth.splice(oauth.indexOf(refused), 1)
        }
        const excluded = afterLimit ? input.excluded : undefined
        const previouslyRefused = (account: NativeAccountView) =>
          account.id === lastRefuser
            ? isLastRefuser(account)
            : excluded?.includes(account.id)
        const checkedHostBlockers = new Map<
          string,
          NonNullable<RetryAccountCandidate['hostBlocker']> | null
        >()
        const blockerFor = (account: NativeAccountView) => {
          const blocker =
            exhaustionInForce(
              input,
              account,
              snapshot,
              modelID,
              input.phase === 'retry',
            ) ?? overageBlocker(account, snapshot, modelID)
          if (input.phase === 'retry')
            checkedHostBlockers.set(
              account.id,
              blocker && 'reason' in blocker ? blocker.reason : null,
            )
          return extraUsageFor(input, account, snapshot, modelID)
            ? undefined
            : blocker
        }
        const overriddenPolicies = new Map<string, NativeAccountPolicy>()
        const retryPool = (routes: readonly NativeAccountView[]) => () => {
          const eligibleIds = new Set(routes.map((account) => account.id))
          const oauthIds = new Set(oauth.map((account) => account.id))
          return snapshot.accounts
            .filter((account) => account.type === 'oauth')
            .map((account, order): RetryAccountCandidate => {
              const id = account.id
              const policy = overriddenPolicies.get(id) ?? policies.get(id)
              const limits = policy?.quotaPolicyLimits
              const blocker = checkedHostBlockers.get(id)
              const ineligibleReason: WarmRetryRejection | undefined =
                eligibleIds.has(id)
                  ? undefined
                  : isLastRefuser(account) || isRemoved(input, account)
                    ? 'excluded'
                    : (limits?.[0] ??
                      (blocker
                        ? 'quota-exhausted'
                        : !oauthIds.has(id)
                          ? 'credential-unavailable'
                          : previouslyRefused(account)
                            ? 'excluded'
                            : 'not-candidate'))
              return {
                candidate: {
                  accountId: id,
                  order,
                  quota: stickyPlacementQuota(account.quota),
                },
                hostBlocker: blocker,
                policyLimits: limits,
                ineligibleReason,
              }
            })
        }
        const advisedAccountId =
          advice &&
          snapshot.accounts.find((row) => routingChoiceMatches(advice, row))?.id
        let refusedRoutingPick = false
        if (advice) {
          const account = oauth.find((row) => routingChoiceMatches(advice, row))
          const routes = oauth.map((row, order) => ({
            accountId: row.id,
            order,
            quota: stickyPlacementQuota(row.quota),
          }))
          const supportedHold =
            !advice.hold ||
            (input.phase === 'retry' && !!account && isLastRefuser(account))
          // Routing named a login that this host would leave because of limits
          // on record. Routing knows those limits, so its answer counts. When the
          // reset is near enough to hold for, the login isn't left, and only the
          // end of a wait skips that hold. Without a wait, a refusal of extra
          // usage still blocks. The login that just refused is taken back only
          // after a 429, and not before a delay that Claude asked for without
          // naming a limit: no reset ends that one.
          const overageRefused =
            account && overageBlocker(account, snapshot, modelID)
          const justRefused =
            input.phase === 'retry' && !!account && isLastRefuser(account)
          const reopened =
            account &&
            !advice.hold &&
            !(usedUp && isLastRefuser(account)) &&
            !wasReopened(input, account) &&
            (justRefused ||
              overageRefused ||
              (confirmedBlocker(input, account, modelID, true) &&
                !extraUsageFor(input, account, snapshot, modelID)) ||
              (input.phase === 'retry' && blockerFor(account)))
              ? advice.endedWait
                ? !justRefused ||
                  (refusedStatus === 429 &&
                    !(failure?.kind === 'unconfirmed' && failure.askedDelay))
                  ? ('after wait' as const)
                  : undefined
                : !overageRefused &&
                    (!justRefused ||
                      (proved && proved.holdUntilMs === undefined))
                  ? ('included limit' as const)
                  : undefined
              : undefined
          const implicitHoldUntil =
            !reopened &&
            continueFrom &&
            !advice.hold &&
            routingChoiceMatches(advice, continueFrom)
              ? proved?.holdUntilMs
              : undefined
          const retainMs =
            account && !reopened && isLastRefuser(account)
              ? retainDelay(account)
              : undefined
          const overageDenied = !reopened && overageRefused
          if (overageDenied) refusedRoutingPick = true
          const acceptsRoutingPick = (pick: NativeAccountView) => {
            if (
              confirmedBlocker(input, pick, modelID, true) &&
              !extraUsageFor(input, pick, snapshot, modelID)
            ) {
              refusedRoutingPick = true
              return false
            }
            if (isLastRefuser(pick) && retainMs === undefined) return false
            return input.phase !== 'retry' || !blockerFor(pick)
          }
          if (
            account &&
            answeredOffer.some((candidate) =>
              routingChoiceMatches(advice, candidate),
            ) &&
            supportedHold &&
            !overageDenied &&
            (advice.hold ||
              reopened ||
              implicitHoldUntil !== undefined ||
              acceptsRoutingPick(account))
          ) {
            const selected = await runWithChildRequestSignal(signal, () =>
              routerFor(snapshot).resolve({
                sessionId: input.sessionID,
                family: stickyRouteFamilyForModel(modelID),
                modelId: modelID,
                affinityModelId: input.modelID,
                candidates: routes.filter(
                  (row) => row.accountId === account.id,
                ),
                retainAccountIds: new Set([account.id]),
                ...(snapshot.mode === 'claustrum'
                  ? {
                      accountIdentities: new Map([
                        [
                          account.id,
                          account.accountIdentity ?? advice.account_id,
                        ],
                      ]),
                    }
                  : {}),
                storage: snapshot.policyStorage,
                inputBytes: 1,
                preserveOnNoCandidate: true,
                routingAccountId: account.id,
                preferWarmRetryAccount:
                  afterLimit &&
                  !advice.hold &&
                  !reopened &&
                  implicitHoldUntil === undefined &&
                  retainMs === undefined,
                retryPool: retryPool([account]),
              }),
            )
            active.signal.throwIfAborted()
            if (selected) {
              persistStreakMigration(account)
              if (selected.migrated && retainMs === undefined)
                turnQuotaRetries.clear(waitKey(input))
              selectLogin(account)
              rememberRoutingChoice(input, advice)
              if (pending) pending.routing = advice
              if (reopened) {
                // The login's old limits still stand in this host's records.
                // Reserve one send past them, as after a hold from routing.
                rememberReopened(input, account)
                grantedHolds.delete(waitKey(input))
                reserve(input, {
                  accountId: account.id,
                  accountIdentity: account.accountIdentity,
                  login: confirmedRefusalLogin(account),
                  routingWaitUntilMs: Date.now(),
                  scopeKey: key({ ...input, modelID }, account.id),
                  reopened,
                })
                if (pending) pending.hold = reservationFor(input)
                // The host resends at once on the login that just refused only
                // as a hold; naming the login would add the host's own delay.
                return input.phase === 'retry' && isLastRefuser(account)
                  ? { hold: { delayMs: 0 } }
                  : account.id
              }
              if (implicitHoldUntil !== undefined)
                return localLimitHold(account, implicitHoldUntil)
              if (advice.hold) {
                const routingWaitUntilMs =
                  Date.now() + advice.hold.retry_after_ms
                // The routing hold replaces any local hold this session had.
                grantedHolds.delete(waitKey(input))
                reserve(input, {
                  accountId: account.id,
                  accountIdentity: account.accountIdentity,
                  login: confirmedRefusalLogin(account),
                  routingWaitUntilMs,
                  scopeKey: key({ ...input, modelID }, account.id),
                })
                if (pending) pending.hold = reservationFor(input)
                startRoutingWait({
                  sessionId: input.sessionID,
                  reason: 'routing_hold',
                  delayMs: advice.hold.retry_after_ms,
                  nextMs: routingWaitUntilMs,
                })
                return { hold: { delayMs: advice.hold.retry_after_ms } }
              }
              if (retainMs !== undefined)
                return startRateLimitHold(
                  input.sessionID,
                  retainMs,
                  failure?.kind === 'unconfirmed' ? failure.attempt : undefined,
                )
              return account.id
            }
          }
          // OpenCode 2 can hold only when retrying the same refused account.
          routingRelay.override(
            input.sessionID,
            !supportedHold
              ? 'hold requires the same refused retry account'
              : 'unknown account, credential or account policy',
          )
          // Discard quota exemptions before making our own subscription choice.
          oauth.splice(
            0,
            oauth.length,
            ...oauth.filter((account) => {
              const policy = routingRelay.policy(
                input.sessionID,
                account,
                snapshot,
                modelID,
              )
              overriddenPolicies.set(account.id, policy)
              return policy.status === 'allowed'
            }),
          )
        }
        // Nothing is left to choose. Before refusing or waiting for a used-up
        // limit, check whether it still is, even if periodic checks are off.
        if (
          !reselecting &&
          !includedRechecked &&
          oauth.every(
            (account) => isLastRefuser(account) || blockerFor(account),
          )
        ) {
          includedRechecked = true
          const freed = await recheckIncluded(
            snapshot,
            modelID,
            signal,
            !input.localLimit && !!paidCandidate(input, snapshot),
          )
          // The usage check started above can also have ended in the meantime.
          const usedUp = confirmedRefusals.usedUpAccounts(snapshot, modelID)
          if (
            freed ||
            [...usedUpAtStart.keys()].some((id) => !usedUp.has(id))
          ) {
            snapshot = view(await readSnapshot(signal, modelID))
            active.signal.throwIfAborted()
            assertTransport(snapshot, gateway())
            continue
          }
        }
        // A refusal from a held account ends its hold unless this probe grants
        // another one.
        if (
          input.rerouteFrom &&
          grantedHolds.get(waitKey(input))?.accountId ===
            input.rerouteFrom.accountId
        )
          grantedHolds.delete(waitKey(input))
        if (proved?.holdUntilMs !== undefined) {
          const account = snapshot.accounts.find(
            (row) => isLastRefuser(row) && sameAccount(row, proved.account),
          )
          if (
            account &&
            nativeAccountCanServe(account) &&
            !isRemoved(input, account)
          )
            return localLimitHold(account, proved.holdUntilMs)
        }
        const refused = oauth.find(isLastRefuser)
        const retainMs = refused && retainDelay(refused)
        if (refused && retainMs !== undefined)
          return startRateLimitHold(
            input.sessionID,
            retainMs,
            failure?.kind === 'unconfirmed' ? failure.attempt : undefined,
          )
        const holdForTerminalPool = (
          localTiming?: (now: number) => ReturnType<typeof quotaRefusalTiming>,
        ) => {
          if (
            reselecting ||
            (input.localLimit && !localRetry) ||
            !mayWaitForReset()
          )
            return undefined
          const terminal = terminalPoolDecision(
            input,
            snapshot,
            modelID,
            advice,
            localTiming,
          )
          if (!terminal) return undefined
          const delayMs = terminal.timing.resetWaitMs
          const hold = localRetry
            ? { waitThenReselect: { kind: 'terminal' as const, delayMs } }
            : {
                hold: {
                  kind: 'terminal' as const,
                  delayMs,
                  target: terminal.target,
                },
              }
          terminalPoolDelays.set(hold, delayMs)
          startRoutingWait({
            sessionId: input.sessionID,
            reason: 'account_free',
            delayMs,
            nextMs: terminal.target,
          })
          return hold
        }
        // Without a paid route, retain the usual terminal wait. Otherwise
        // consider the wait only after subscriptions and the key are ruled out.
        const hasPaidCandidate =
          !input.localLimit && !!paidCandidate(input, snapshot)
        if (!localRetry && !hasPaidCandidate) {
          const terminalHold = holdForTerminalPool()
          if (terminalHold) return terminalHold
        }
        const hold =
          sharedRouting || reselecting
            ? undefined
            : stickyHold(
                input,
                snapshot,
                oauth,
                modelID,
                stickyQuotaRefusals,
                (account) => {
                  const alternatives = oauth.filter(
                    (row) =>
                      !sameRoutingLogin(row, account) && !blockerFor(row),
                  )
                  const usable =
                    alternatives.length > 0 &&
                    (alternatives.every(
                      (row) =>
                        !row.quota || quotaSnapshotHasNoLimits(row.quota),
                    ) ||
                      alternatives.some(
                        (row, order) =>
                          stickyRouteCandidateWeight({
                            candidate: {
                              accountId: row.id,
                              order,
                              quota: stickyPlacementQuota(row.quota),
                            },
                            family: stickyRouteFamilyForModel(modelID),
                            modelId: modelID,
                            storage: snapshot.policyStorage,
                          }) > 0,
                      ))
                  return !!step && usable
                },
                (account) => turnRetryScope(input, account),
                () => {
                  streakMigration = true
                },
                (accountId, untilMs) => {
                  const account = oauth.find((row) => row.id === accountId)
                  grantedHolds.set(waitKey(input), {
                    accountId,
                    accountIdentity: account?.accountIdentity,
                    untilMs,
                    login: account && confirmedRefusalLogin(account),
                  })
                },
                (account) =>
                  refusalInForce(input, account, modelID, Date.now()),
              )
        if (hold) return hold
        // After considering holds, leave out the last refuser and any account
        // with confirmed exhaustion. Retry on an untried account first; only
        // revisit an earlier refuser if no untried account can serve.
        const exhausted: Pick<StickyQuotaBlocker, 'resetAt' | 'limitName'>[] =
          []
        const exhaustedIds = new Set<string>()
        // A login that cannot be chosen can still explain why no route remains.
        for (const account of snapshot.accounts) {
          if (account.type !== 'oauth' || !cannotChoose(account)) continue
          const blocker = blockerFor(account)
          if (blocker) {
            exhausted.push(blocker)
            exhaustedIds.add(account.id)
          }
        }
        const usedUpAccountIds = new Set(
          // Not `oauth`: a floor already left out a login at 0% there.
          snapshot.accounts
            .filter(
              (row) =>
                row.type === 'oauth' &&
                nativeAccountCanServe(row) &&
                includedBlocker(input, row, snapshot, modelID),
            )
            .map((row) => row.id),
        )
        const usable = oauth.filter((account) => {
          const refuser = isLastRefuser(account)
          if (refuser && pinned === undefined) return false
          const blocked = blockerFor(account)
          if (blocked) {
            exhausted.push(blocked)
            exhaustedIds.add(account.id)
          }
          return !blocked && !refuser
        })
        const untried = excluded
          ? usable.filter((row) => !previouslyRefused(row))
          : usable
        const available = untried.length ? untried : usable
        const alternatives =
          input.phase === 'request' && step
            ? available.filter((account) => !spentLogin(account))
            : available
        let routes = alternatives.length ? alternatives : available
        const logLocalRetryChoice = (accountId: string) => {
          if (afterLimit)
            logRetryAccountChoice({
              sessionId: input.sessionID,
              accountId,
              family: stickyRouteFamilyForModel(modelID),
              modelId: modelID,
              storage: snapshot.policyStorage,
              routingUsable: false,
              routingAccountId: advisedAccountId,
              pinnedAccountId: assignment?.accountId,
              preferredAccountId: input.previousAccountId,
              candidates: retryPool(routes),
            })
        }
        const unreadAccount = () =>
          usedUpAccountIds.size > 0 && hasUnreadAccount(snapshot, exhaustedIds)
        // As in the vault refusal, a sign-in failure takes precedence over quota.
        const quotaExplainsRefusal = () =>
          exhausted.length > 0 &&
          !snapshot.accounts.some(
            (account) =>
              account.type === 'oauth' &&
              account.enabled &&
              account.state === 'needs_reauth',
          )
        const exhaustedRefusal = () =>
          exhaustedResponse(
            exhausted,
            unreadAccount() ? { besideUsedUp: true } : undefined,
          )
        // The sticky deadline decides when to move, not when to stop a turn
        // whose entire eligible pool is exhausted. With no alternate route,
        // let the host recheck the refused account in bounded gaps.
        const poolHold = (): RetryHold | undefined => {
          if (reselecting || !mayWaitForReset()) return undefined
          const delayMs = poolDecision(
            input,
            snapshot,
            oauth,
            modelID,
            advice,
          )?.delayMs
          if (delayMs === undefined) return undefined
          const held = oauth.find(isLastRefuser)
          if (held) permitHeldAdmission(input, held, modelID)
          startRoutingWait({
            sessionId: input.sessionID,
            reason: 'account_free',
            delayMs,
            nextMs: Date.now() + delayMs,
          })
          return { hold: { delayMs } }
        }
        const sticky =
          getRoutingMode(snapshot.policyStorage) === 'sticky-balanced'
        if (sticky) {
          const resolveRoute = () =>
            runWithChildRequestSignal(signal, () =>
              routerFor(snapshot).resolve({
                sessionId: input.sessionID,
                family: stickyRouteFamilyForModel(modelID),
                modelId: modelID,
                affinityModelId: input.modelID,
                candidates: routes.map((account, order) => ({
                  accountId: account.id,
                  order,
                  quota: stickyPlacementQuota(account.quota),
                  extraUsage: !!extraUsageFor(
                    input,
                    account,
                    snapshot,
                    modelID,
                  ),
                })),
                retainAccountIds: new Set(routes.map((account) => account.id)),
                // Vault routes are bound to the verified account UUID they served,
                // so a route whose UUID changed (a replaced vault default) is
                // re-placed instead of keeping another account's session pin. List
                // every vault account with a UUID, even ones quota excludes from
                // `candidates`. Local routes omit the map and keep their old pins.
                ...(snapshot.mode === 'claustrum'
                  ? {
                      accountIdentities: new Map(
                        snapshot.accounts.flatMap((account) =>
                          account.accountIdentity
                            ? [[account.id, account.accountIdentity] as const]
                            : [],
                        ),
                      ),
                    }
                  : {}),
                usedUpAccountIds,
                storage: snapshot.policyStorage,
                inputBytes: 1,
                preferredAccountId: input.previousAccountId,
                preferWarmRetryAccount: afterLimit,
                retryPool: retryPool(routes),
                rejectedRoutingAccountId: advisedAccountId,
                // A refusal leaves the host in charge; it must not clear its route.
                preserveOnNoCandidate: true,
              }),
            )
          let selected = await resolveRoute()
          // A route may be admissible but lack enough quota data for a new
          // placement. In that case the streak must not discard a usable pin.
          if (!selected && routes.length < available.length) {
            routes = available
            selected = await resolveRoute()
          }
          active.signal.throwIfAborted()
          if (selected) {
            if (
              selected.migrated ||
              (input.rerouteFrom &&
                selected.accountId !== input.rerouteFrom.accountId)
            )
              turnQuotaRetries.clear(waitKey(input))
            const account = routes.find((row) => row.id === selected.accountId)
            if (account) {
              persistStreakMigration(account)
              selectLogin(account)
            }
            return selected.accountId
          }
        } else {
          const mode = getRoutingMode(snapshot.policyStorage)
          const ordered =
            mode === 'fallback-first'
              ? [
                  ...routes.filter((account) => account.id !== 'main'),
                  ...routes.filter((account) => account.id === 'main'),
                ]
              : [
                  ...routes.filter((account) => account.id === 'main'),
                  ...routes.filter((account) => account.id !== 'main'),
                ]
          const cheapestTier = (accounts: NativeAccountView[]) => {
            const included = accounts.filter(
              (account) => !extraUsageFor(input, account, snapshot, modelID),
            )
            return included.length ? included : accounts
          }
          let tier = cheapestTier(ordered)
          const warm = afterLimit
            ? sessionCacheActivity.warmRetryAccount(
                input.sessionID,
                tier,
                (account) => account.id,
              )
            : undefined
          // Routing gave no usable answer. Another login would write the
          // session's whole cache again, so its own login comes first.
          let kept = sharedRouting
            ? assignedRoutingAccount(
                assignment,
                tier,
                snapshot.mode,
                snapshot.accounts,
              )
            : undefined
          // Check a retained login while the local order can still choose
          // another one. A lane start must stay on the login it prepares.
          if (
            !reselecting &&
            kept?.source === 'vault' &&
            input.phase === 'request' &&
            !options.isLaneStart?.(input.sessionID) &&
            ordered.length > 1 &&
            !(await vaultCanServe(kept, input, signal))
          ) {
            const { id } = kept
            routingRelay.override(
              input.sessionID,
              'stored login could not be authorized',
            )
            kept = undefined
            tier = cheapestTier(ordered.filter((account) => account.id !== id))
          }
          const selected = kept ?? warm ?? tier[0]
          if (selected) {
            selectLogin(selected)
            logLocalRetryChoice(selected.id)
            return selected.id
          }
        }
        const policyBlockedFor = (
          account: NativeAccountView,
          order: number,
        ) => {
          if (policies.get(account.id)?.quotaPolicyLimits?.length) return true
          if (!sticky || !routes.includes(account)) return false
          let blocked = false
          stickyRouteCandidateWeight({
            candidate: {
              accountId: account.id,
              order,
              quota: stickyPlacementQuota(account.quota),
            },
            family: stickyRouteFamilyForModel(modelID),
            modelId: modelID,
            storage: snapshot.policyStorage,
            onPolicyBlock: () => {
              blocked = true
            },
          })
          return blocked
        }
        const localTiming = (
          now: number,
        ): ReturnType<typeof quotaRefusalTiming> => {
          let resetAt: number | undefined
          let complete = true
          for (const [order, account] of quotaPool(input, snapshot).entries()) {
            // Header-confirmed exhaustion can outlive a snapshot and still
            // block this login even if its quota refresh failed.
            const blocker = blockerFor(account)
            const policyBlocked = policyBlockedFor(account, order)
            const policyReset = policyBlocked
              ? poolRefusalTiming(input, snapshot, modelID, [account], {
                  includePlacementFloorEquality:
                    sticky && routes.includes(account),
                  now,
                }).resetAt
              : undefined
            const accountReset = Math.max(
              blocker?.resetAt ?? -Infinity,
              policyReset ?? -Infinity,
            )
            if (Number.isFinite(accountReset))
              resetAt = Math.min(resetAt ?? Infinity, accountReset)
            // Only a reset for every effective blocker can justify a long wait.
            if (
              !Number.isFinite(accountReset) ||
              (blocker && blocker.resetAt === undefined) ||
              (policyBlocked && policyReset === undefined)
            )
              complete = false
          }
          return {
            // The reset still sets the pace, but it may not be the earliest.
            resetAt: unreadAccount() ? undefined : resetAt,
            retryAfterSeconds: quotaRefusalRetryAfterSeconds({
              resetAt,
              storage: snapshot.policyStorage,
              sessionTtlMs: sessionCacheActivity.ttlMs(input.sessionID),
              now,
            }),
            resetWaitMs:
              complete && resetAt !== undefined
                ? stickyRetryAfterWithJitter(
                    input.sessionID,
                    (resetAt - now) / 1000,
                  ) * 1000
                : undefined,
          }
        }
        const quotaReply = (reason: string): ChooseAccountResult => {
          // The installer drops a local reply for a pinned login, and its text
          // with it. The caller throws the refusal instead.
          if (
            input.phase !== 'request' ||
            reselecting ||
            !canAnswerLocalLimit ||
            sharedRouting ||
            pinned !== undefined
          )
            return undefined
          const { retryAfterSeconds, resetAt } = localTiming(Date.now())
          return retryAfterSeconds === undefined
            ? undefined
            : {
                rateLimited: {
                  reason,
                  retryAfterMs: retryAfterSeconds * 1000,
                  ...(resetAt === undefined ? {} : { resetAt }),
                },
              }
        }
        // A synthetic reply has no refused account. Only subscriptions can
        // serve this retry; a paid key still needs ordinary request selection.
        if (localRetry) {
          if (getMaxSameAccountWait(snapshot.policyStorage) === '0')
            return { hostRetry: 'veto' }
          return holdForTerminalPool(localTiming)
        }
        const noLoginLeft = async (limit: StickyQuotaExhaustion) =>
          // Routing ended a wait by naming a login that this request can't use,
          // such as the used-up one after its saved reset. The limits on record
          // are older than that answer, so don't name their reset.
          advice?.endedWait
            ? new RoutingRefusalError(
                { code: 'concurrency_full', reason: 'saved_reset' },
                Date.now(),
                true,
              )
            : quotaRefusal(exhaustedResponse([...exhausted, limit]))
        if (snapshot.mode === 'claustrum') {
          if (usedUp) throw await noLoginLeft(usedUp.limit)
          const holdForPool = poolHold()
          if (holdForPool) return holdForPool
          let response: Response
          let reason = 'quota-policy'
          const homeAway = reselecting && provedVaultRefusal(input, 'home-away')
          try {
            response = createNativeVaultNoRouteResponse({
              snapshot,
              sessionId: input.sessionID,
              modelId: modelID,
              policies,
              providerBlockers: exhausted,
              exhaustedIds,
              homeAway,
              sticky,
            })
          } catch (error) {
            // The vault's no-route builder explains a refusal only by the user's
            // own quota policy, such as the quota floor (the minimum remaining
            // quota they set), and throws when none applies. Accounts left out
            // because they're confirmed out of quota get the plain exhausted
            // refusal instead, unless a sign-in failure explains it.
            if (
              error instanceof NativeCustodyError &&
              error.code === 'home-away'
            ) {
              if (input.phase === 'retry') retryRefusals.add(error)
              throw error
            }
            if (!(error instanceof NativeVaultNoAccountError)) throw error
            // A retry without sign-in evidence must keep Claude's own failure.
            // A fresh inventory can remove the mark before this retry starts.
            if (
              !homeAway &&
              (input.phase === 'retry' || reselecting) &&
              provedVaultRefusal(input, 'sign-in-required')
            ) {
              const refusal = new NativeVaultNoAccountError(
                describeUsedUpAccounts(exhausted, unreadAccount()),
                true,
              )
              if (input.phase === 'retry') retryRefusals.add(refusal)
              throw refusal
            }
            if (!homeAway && !quotaExplainsRefusal()) throw error
            response = exhaustedRefusal()
            reason = 'quota-exhausted'
          }
          const reply = quotaReply(reason)
          if (reply) return reply
          throw await quotaRefusal(response)
        }
        if (!reselecting && !advice && !input.localLimit && !streakMigration) {
          let savedZeroDisproved = false
          const main = primaryOAuth(snapshot)
          const mainUsedUp =
            main && includedBlocker(input, main, snapshot, modelID)
          const api = await paidFallback(
            input,
            snapshot,
            paidProbe(active),
            () => {
              savedZeroDisproved = true
            },
            (choice) => {
              const saved = rememberPaidChoice(input, choice)
              if (saved && pending && input.hostRequestId)
                pending.paid = paidChoices
                  .get(input.sessionID)
                  ?.get(input.hostRequestId)
              return saved
            },
          )
          if (
            mainUsedUp &&
            !includedBlocker(
              input,
              { ...main, quota: undefined },
              snapshot,
              modelID,
            )
          )
            savedZeroDisproved = true
          if (savedZeroDisproved && !rechecked) {
            // The poll showed main has room that the saved reading missed. Choose
            // again from a re-read snapshot, with a fresh paid poll per key
            // (paidProbe is created anew for each pass).
            rechecked = true
            snapshot = view(await readSnapshot(signal, modelID))
            active.signal.throwIfAborted()
            assertTransport(snapshot, gateway())
            continue
          }
          if (api?.choice) {
            logLocalRetryChoice(api.choice.accountId)
            return api.choice.accountId
          }
          if (hasPaidCandidate) {
            const terminalHold = holdForTerminalPool()
            if (terminalHold) return terminalHold
          }
          const holdForPool = poolHold()
          if (holdForPool) return holdForPool
          if (api?.exhausted && !exhausted.length) {
            // The refused login can be absent from the subscription pool.
            // Its poll still explains the refusal when all keys were taken.
            const blocked = stickyQuotaBlockerInForce({
              quota: api.exhausted,
              modelId: modelID,
              now: Date.now(),
            })
            if (blocked) exhausted.push(blocked)
          }
        }
        if (usedUp) throw await noLoginLeft(usedUp.limit)
        // Explain the earliest check only for a login that could otherwise serve.
        let earliestCheck = Infinity
        for (const { account, retryAt } of validationWaits)
          if (
            !isLastRefuser(account) &&
            !blockerFor(account) &&
            routingRelay.policy(input.sessionID, account, snapshot, modelID)
              .status === 'allowed'
          )
            earliestCheck = Math.min(earliestCheck, retryAt)
        const validationMessage = Number.isFinite(earliestCheck)
          ? formatNativeValidationBackoffMessage(formatPrimeTime(earliestCheck))
          : undefined
        if (declines.length) {
          const quotaReason =
            !advice && quotaExplainsRefusal()
              ? quotaRefusalDetails(exhaustedRefusal())?.reason
              : undefined
          const reauth = createNativeLocalNoRouteError({
            snapshot,
            modelId: modelID,
            declinedIds: declines
              .filter(
                (account) =>
                  routingRelay.policy(
                    input.sessionID,
                    account,
                    snapshot,
                    modelID,
                  ).status === 'allowed',
              )
              .map((account) => account.id),
            policies,
            sticky,
            otherReasons: [quotaReason, validationMessage].filter(
              (reason) => reason !== undefined,
            ),
          })
          if (reauth) throw reauth
        }
        // A failed refresh or sign-in is not quota evidence. Include policy
        // exclusions as well as provider exhaustion, but only when quota
        // explains why every usable subscription was left out.
        if (
          (canAnswerLocalLimit || pinned !== undefined) &&
          !sharedRouting &&
          !validationMessage &&
          !declines.length &&
          !snapshot.accounts.some(
            (row) =>
              row.type === 'oauth' &&
              row.enabled &&
              row.state === 'needs_reauth',
          )
        ) {
          const pool = quotaPool(input, snapshot)
          if (
            pool.length &&
            pool.every(
              (account, order) =>
                policyBlockedFor(account, order) || blockerFor(account),
            )
          ) {
            const reply = quotaReply(
              pool.length === exhausted.length
                ? 'quota-exhausted'
                : 'quota-policy',
            )
            if (reply) return reply
            if (pinned !== undefined && !exhausted.length)
              throw await quotaRefusal(
                createQuotaRefusalResponse(
                  'Your quota settings stop the login that started this reply.',
                  localTiming(Date.now()),
                ),
              )
          }
        }
        // Older hosts still stop with the detailed quota error.
        if ((!advice || refusedRoutingPick) && quotaExplainsRefusal())
          throw await quotaRefusal(exhaustedRefusal())
        if (validationMessage) throw new Error(validationMessage)
        // A live model-weekly limit can exclude every account before the
        // general exhaustion check. Explain that limit on older hosts too.
        if (
          explainNoAccount &&
          !advice &&
          !declines.length &&
          !snapshot.accounts.some(
            (row) =>
              row.type === 'oauth' &&
              row.enabled &&
              row.state === 'needs_reauth',
          )
        ) {
          const family = resolveClaudeModelCapabilities(modelID)?.family
          const limitName = family
            ? `${family[0]?.toUpperCase()}${family.slice(1)} weekly`
            : 'Model weekly'
          const pool = quotaPool(input, snapshot)
          const scoped = pool.flatMap((row) => {
            const blocker = exhaustionInForce(input, row, snapshot, modelID)
            return blocker?.reason === 'model-scoped' &&
              policies.get(row.id)?.quotaPolicyLimits?.includes('model-scoped')
              ? [{ ...blocker, limitName }]
              : []
          })
          if (scoped.length && scoped.length === pool.length)
            explainNoAccount(
              (
                await quotaRefusal(
                  createExhaustedNoRouteResponse({
                    exhausted: scoped,
                    storage: snapshot.policyStorage,
                    sessionId: input.sessionID,
                  }),
                )
              ).message,
            )
        }
        return undefined
      }
    }),
    dropChoice(scope) {
      if (!scope.choiceId) return
      const pending = pendingChoices.get(scope.choiceId)
      if (!pending) return
      pendingChoices.delete(pending.id)
      const chain = pending.chain
      const { hostRequestId } = chain
      const pendingKey = refusalChoiceKey(chain)
      const hold = reservationFor(chain)
      if (hold && hold === pending.hold && !hold.claimedBy)
        dropReservation(chain)
      if (
        pending.routing &&
        routingChoices.get(chain.sessionID)?.get(chainKey(chain)) ===
          pending.routing
      )
        dropRoutingChoice(chain)
      if (
        hostRequestId &&
        pending.paid &&
        paidChoices.get(chain.sessionID)?.get(hostRequestId) === pending.paid
      )
        dropPaidChoice(chain)
      if (pending.refusal && refusalChoices.get(pendingKey) === pending.refusal)
        refusalChoices.delete(pendingKey)
    },
    async retrySameAccount(input) {
      if (input.continuation === 'interrupted-read') {
        const served = servedAccounts.get(key(input, input.accountId))
        // A new paid attempt must go through the chooser's own usage check.
        if (!served || served.account.type === 'api') return undefined
        const active = controller(input)
        const modelID = await resolveModel(input, active.signal)
        const snapshot = await readSnapshot(active.signal, modelID)
        active.signal.throwIfAborted()
        assertTransport(snapshot, gateway())
        const account = snapshot.accounts.find(
          (row) => row.id === input.accountId,
        )
        if (!account || !sameAccount(account, served.account)) return undefined
        if (!eligible(account, snapshot, modelID, input)) {
          const limit = provedStop(input, account, snapshot, modelID)
          if (!limit) return undefined
          const refusal = await usedUpRefusal(
            input,
            account.id,
            snapshot,
            modelID,
            limit,
            active.signal,
          )
          throw usedUpError(refusal.message, account, limit)
        }
        continuedReads.add(key(input, input.accountId))
        return { accountId: input.accountId }
      }
      const reason = input.limit?.reason
      const retry = reason ? retries.get(reason) : undefined
      if (
        !retry ||
        key(retry.scope, retry.accountId) !== key(input, input.accountId)
      )
        return undefined
      // Remove the prepared retry now, so a retry this call declines or fails
      // on can never be handed to a later request.
      retries.delete(retry.reason)
      const active = controller(input)
      const modelID = await resolveModel(input, active.signal)
      const snapshot = await readSnapshot(active.signal, modelID)
      active.signal.throwIfAborted()
      assertTransport(snapshot, gateway())
      const account = snapshot.accounts.find(
        (row) => row.id === input.accountId,
      )
      if (
        !account ||
        !sameRetryAccount(account, retry.account) ||
        !eligible(account, snapshot, modelID, input)
      )
        return undefined
      const queueKey = key(input, input.accountId)
      const queue = recoveries.get(queueKey) ?? []
      queue.push(retry)
      recoveries.set(queueKey, queue)
      return { accountId: input.accountId }
    },
    dropSameAccountRetry(input) {
      const queueKey = key(input, input.accountId)
      if (!input.limit) {
        continuedReads.delete(queueKey)
        return
      }
      const queue = recoveries.get(queueKey)
      const index =
        queue?.findIndex((retry) => retry.reason === input.limit?.reason) ?? -1
      if (index !== -1) queue?.splice(index, 1)
      if (queue?.length === 0) recoveries.delete(queueKey)
      dropHeldRetry(input.sessionID, input.limit.reason)
    },
    async authorizeAccount(scope, accountId, onRefusal) {
      const refusalSelection = refusalChoices.get(refusalChoiceKey(scope))
      const paidChoice = scope.extraSend
        ? undefined
        : takePaidChoice(scope, accountId)
      const active = controller(scope)
      const { signal } = active
      const { extraSend } = scope
      const modelID = extraSend
        ? scope.modelID
        : await resolveModel(scope, signal)
      const snapshot = await readSnapshot(signal, modelID)
      signal.throwIfAborted()
      syncDumpEnabled(snapshot)
      assertTransport(snapshot, gateway())
      const account = snapshot.accounts.find((row) => row.id === accountId)
      const refuseVaultLogin = (code: NativeVaultLoginRefusalCode) => {
        if (onRefusal) {
          onRefusal('account-unavailable')
          return undefined
        }
        const message =
          code === 'not-active'
            ? 'This Claude login is unavailable in the vault.'
            : new NativeCustodyError(code).message
        if (extraSend || options.isLaneStart?.(scope.sessionID))
          throw new Error(message)
        if (account) removeLogin(scope, account, undefined, code)
        throw new AccountUnavailableError(message)
      }
      if (
        account?.source === 'vault' &&
        account.enabled &&
        account.state === 'needs_reauth'
      )
        return refuseVaultLogin('sign-in-required')
      const queueKey = key(scope, accountId)
      const queue = extraSend ? undefined : recoveries.get(queueKey)
      // A host retry that makes an attempt's send again (the relay's direct
      // resend or the rotated-credential resend) is admitted under the
      // routing hold that attempt claimed, and under no other.
      const held = reservationFor(scope)
      const nextIndex =
        queue?.findIndex(
          (retry) =>
            retry.account.type !== 'api' ||
            (!!scope.hostRequestId &&
              retry.scope.hostRequestId === scope.hostRequestId),
        ) ?? -1
      const next = nextIndex >= 0 ? queue?.[nextIndex] : undefined
      const heldClaim =
        next !== undefined &&
        held?.heldRetry !== undefined &&
        held.heldRetry === next.reason
          ? held.claimedBy
          : undefined
      // An extra send that the routing hold claimed by its own attempt admits
      // is checked as that attempt's first send was.
      const underHold = !!account && heldExtraSend(scope, account, modelID)
      const extraRules = underHold ? undefined : extraSend
      const afterWait =
        !!account &&
        reopenedAdmission(
          scope,
          account,
          modelID,
          confirmedRefusalLogin(account),
          heldClaim,
          underHold,
        ) === 'after wait'
      const usesExtra =
        account &&
        !afterWait &&
        !extraSend &&
        extraUsageFor(scope, account, snapshot, modelID)
      const continued = !extraSend && continuedReads.delete(queueKey)
      const shown = continued && servedAccounts.get(queueKey)?.account
      // Another login can have taken this id since the reply was approved.
      if (
        shown &&
        account?.accountIdentity !== undefined &&
        !sameAccount(account, shown)
      ) {
        onRefusal?.('account-unavailable')
        return undefined
      }
      const leaves =
        continued && account && usesExtra
          ? await limitToLeave(scope, account, snapshot, modelID, active)
          : undefined
      if (continued && account && !afterWait && (leaves || !usesExtra)) {
        // The cut reply can itself have used up the last of a limit.
        const proved = leaves ?? provedStop(scope, account, snapshot, modelID)
        const spent =
          proved ??
          confirmedBlocker(scope, account, modelID) ??
          (heldAdmission(scope, account, modelID)
            ? undefined
            : includedBlocker(scope, account, snapshot, modelID))
        if (spent) {
          const refusal = await usedUpRefusal(
            scope,
            accountId,
            snapshot,
            modelID,
            spent,
            signal,
          )
          throw proved ? usedUpError(refusal.message, account, proved) : refusal
        }
      }
      if (
        !account ||
        !eligible(account, snapshot, modelID, scope, extraRules) ||
        (!afterWait && overageBlocker(account, snapshot, modelID)) ||
        (!usesExtra &&
          !underHold &&
          confirmedBlocker(
            scope,
            account,
            modelID,
            !!extraSend,
            Date.now(),
            undefined,
            heldClaim === undefined
              ? undefined
              : { modelID, attemptId: heldClaim },
          )) ||
        (extraSend &&
          (credentialFor(account) !== extraSend.credentialId ||
            (!underHold &&
              exhaustionInForce(scope, account, snapshot, modelID, true))))
      ) {
        onRefusal?.(
          !account || !nativeAccountCanServe(account)
            ? 'account-unavailable'
            : 'account-policy',
        )
        return undefined
      }
      if (!usesExtra && !underHold && !extraSend)
        assertIncludedRoom(
          scope,
          account,
          snapshot,
          modelID,
          undefined,
          heldClaim === undefined
            ? undefined
            : { modelID, attemptId: heldClaim },
        )
      const choice = nextIndex >= 0 ? queue?.splice(nextIndex, 1)[0] : undefined
      if (queue?.length === 0) recoveries.delete(queueKey)
      if (choice && !sameRetryAccount(account, choice.account)) return undefined
      // Resends of the same request keep their choice. A queued OAuth refresh
      // can supply a credential to another request, but not its routing choice.
      const routingChoice = extraSend
        ? extraSend.resendOf && attemptRoutingChoices.get(extraSend.resendOf)
        : choice && choice.scope.hostRequestId === scope.hostRequestId
          ? choice.routingChoice
          : choiceFor(scope, account)
      const bindRoutingChoice = (
        provenance: NativeSourceProvenance,
        login: RoutingLogin,
      ) => {
        if (routingChoice && routingChoiceMatches(routingChoice, login))
          attemptRoutingChoices.set(provenance, routingChoice)
        else attemptRoutingChoices.delete(provenance)
      }
      // The chooser's poll permits a new paid send. A relay's direct resend
      // instead continues the existing use of the same key.
      const paidResend = choice?.paidUse
      if (
        account.type === 'api' &&
        (paidResend
          ? paidKeyInUse(scope, accountId) !== paidResend
          : !paidChoice)
      ) {
        onRefusal?.('account-policy')
        return undefined
      }
      // Another authorization may claim the same key before this lookup
      // finishes. Nothing was sent, so let the host retry with a fresh choice.
      if (
        account.type === 'api' &&
        !paidResend &&
        paidKeyInUse(scope, accountId)
      )
        throw new NativeTransientAccountError()
      const {
        dispatch,
        relayFallback,
        gateway: sendGateway,
      } = await dispatchFor(
        snapshot,
        extraSend?.kind === 'source-resend' ||
          extraSend?.kind === 'refusal' ||
          choice?.direct === true,
        account.type,
        signal,
      )
      const gatewayField = sendGateway ? { gateway: sendGateway } : {}
      active.signal.throwIfAborted()
      if (choice?.auth) {
        const served = states.get(choice.auth.provenance)
        const receipt = served?.receipt
        if (
          receipt &&
          (account.credentialId !== receipt.credentialId ||
            !account.accountIdentity ||
            !receipt.accountIdentity ||
            !sameClaudeAccount(
              receipt.accountIdentity,
              account.accountIdentity,
            ))
        )
          return undefined
        if (
          !(await admitted(
            accountId,
            modelID,
            choice.auth.route,
            active,
            scope,
            onRefusal,
            undefined,
            heldClaim,
          ))
        )
          return undefined
        if (
          served?.receipt?.expiresAtMs !== undefined &&
          served.receipt.expiresAtMs !== null &&
          served.receipt.expiresAtMs < Date.now() + 300_000
        )
          return undefined
        if (served) {
          // The prepared state copies the rejected send's; only this lookup
          // says which claim, if any, the resend continues.
          const { heldFrom: _earlier, ...rest } = served
          states.set(choice.auth.provenance, {
            ...rest,
            scope: { ...scope, modelID },
            reservationModelID: modelID,
            account,
            active,
            relayFallback,
            ...(heldClaim !== undefined && { heldFrom: heldClaim }),
          })
          bindRoutingChoice(
            choice.auth.provenance,
            servingRoutingLogin(served, choice.auth.provenance),
          )
        }
        recordServed(scope, account)
        if (choice.auth.route === 'api') return { ...choice.auth, dispatch }
        const { gateway: _earlier, ...auth } = choice.auth
        return { ...auth, dispatch, ...gatewayField }
      }
      const skipVaultRefreshRetry =
        !!choice?.skipVaultRefreshRetry ||
        !!extraSend?.skipVaultRefreshRetry ||
        !!isBackground(scope) ||
        !!options.isLaneStart?.(scope.sessionID)
      const common = {
        scope: { ...scope, modelID },
        requestedModelID: scope.modelID,
        mainStep: isMainStep(scope),
        refusalSelection,
        reservationModelID: modelID,
        active,
        account,
        retry: choice?.retry ?? false,
        skipVaultRefreshRetry,
        relayFallback,
        quota: account.quota,
        extraUsageEnabled: getUseExtraUsage(snapshot.policyStorage),
        ...(heldClaim !== undefined && { heldFrom: heldClaim }),
      }
      if (account.type === 'api') {
        const material = await raceWithSignal(signal, () =>
          runtime.authorizeApi(accountId, signal),
        )
        active.signal.throwIfAborted()
        if (
          !(await admitted(
            accountId,
            modelID,
            'api',
            active,
            scope,
            onRefusal,
            undefined,
            heldClaim,
          ))
        )
          return undefined
        const provenance: NativeSourceProvenance = {
          kind: 'api',
          subject: material.subject,
        }
        const paidUse = paidResend
          ? paidKeyInUse(scope, accountId) === paidResend
            ? paidResend
            : undefined
          : usePaidKey(scope, accountId)
        if (!paidUse) {
          if (!paidResend) throw new NativeTransientAccountError()
          onRefusal?.('account-policy')
          return undefined
        }
        states.set(provenance, { ...common, paidUse })
        recordServed(scope, account)
        const headers: HeaderEdits =
          material.authHeader === 'authorization-bearer'
            ? { authorization: `Bearer ${material.apiKey}` }
            : { 'x-api-key': material.apiKey }
        return {
          route: 'api',
          headers,
          baseURL: material.baseURL,
          provenance,
          dispatch,
        }
      }
      if (account.source === 'vault') {
        const receipt = await raceWithSignal(signal, () =>
          runtime.authorizeVault(
            accountId,
            signal,
            skipVaultRefreshRetry ? { refreshRetry: false } : undefined,
          ),
        ).catch((error: unknown) => {
          signal.throwIfAborted()
          if (
            error instanceof NativeCustodyError &&
            isNativeVaultLoginRefusal(error.code)
          )
            return refuseVaultLogin(error.code)
          throw error
        })
        if (!receipt) return undefined
        active.signal.throwIfAborted()
        const identity = receipt.accountIdentity
        const assertion = receipt.assertedAccountIdentity
        if (!identity || !assertion) {
          onRefusal?.('account-unavailable')
          return undefined
        }
        if (
          (extraSend && receipt.credentialId !== extraSend.credentialId) ||
          (choice &&
            (receipt.credentialId !== choice.account.credentialId ||
              !choice.account.accountIdentity ||
              !sameClaudeAccount(choice.account.accountIdentity, identity) ||
              !sameClaudeAccount(choice.account.accountIdentity, assertion) ||
              (choice.assertedAccountIdentity !== undefined &&
                !sameClaudeAccount(choice.assertedAccountIdentity, assertion))))
        )
          return undefined
        if (
          !(await admitted(
            accountId,
            modelID,
            'oauth',
            active,
            scope,
            onRefusal,
            undefined,
            heldClaim,
          ))
        )
          return undefined
        const provenance: NativeSourceProvenance = {
          kind: 'vault',
          credentialId: receipt.credentialId,
          recordVersion: receipt.recordVersion,
        }
        states.set(provenance, { ...common, receipt })
        bindRoutingChoice(provenance, {
          accountIdentity: assertion,
          credentialId: receipt.credentialId,
        })
        if (!extraSend) recordServed(scope, account)
        return {
          route: 'oauth',
          accessToken: receipt.accessToken,
          credentialId: receipt.credentialId,
          assertedAccountIdentity: assertion,
          signIn: vaultBillingSignIn(receipt),
          provenance,
          dispatch,
          ...(skipVaultRefreshRetry && { skipVaultRefreshRetry: true }),
          ...gatewayField,
          identity: getClaudeCodeIdentityForVerifiedAccount(
            identity,
            personUuidOf(identity) as ProviderAccountUuid,
          ),
        }
      }
      const material = await raceWithSignal(signal, () =>
        runtime.authorizeLocal(accountId, {
          signal: active.signal,
          policy: (row, view) =>
            extraRules
              ? extraSendPolicy(
                  row,
                  view,
                  modelID,
                  scope.sessionID,
                  extraRules.kind,
                )
              : foregroundPolicy(
                  scope,
                  withMainDisproof(row, view),
                  view,
                  modelID,
                ),
        }),
      )
      active.signal.throwIfAborted()
      if (material.status !== 'usable') {
        const retryAt = nativeValidationRetryAt(material)
        if (!onRefusal && retryAt !== undefined)
          throw new Error(
            formatNativeValidationBackoffMessage(formatPrimeTime(retryAt)),
          )
        const refusal = nativeLocalAccountRefusal(material)
        if (refusal) onRefusal?.(refusal.reason)
        return undefined
      }
      if (
        !(await admitted(
          accountId,
          modelID,
          'oauth',
          active,
          scope,
          onRefusal,
          undefined,
          heldClaim,
        ))
      )
        return undefined
      const provenance: NativeSourceProvenance = {
        kind: 'local',
        subject: material.subject,
      }
      const identity = material.subject.binding.identity
      states.set(provenance, { ...common, access: material.access })
      bindRoutingChoice(provenance, { accountIdentity: identity })
      if (!extraSend) recordServed(scope, account)
      return {
        route: 'oauth',
        accessToken: material.access,
        credentialId: localMessageThreadCredential(material.subject.binding),
        provenance,
        dispatch,
        ...gatewayField,
        identity: getClaudeCodeIdentityForVerifiedAccount(
          identity,
          personUuidOf(identity) as ProviderAccountUuid,
        ),
      }
    },
    async requestOptions(input, onRefusal) {
      const active = controller(input)
      const snapshot = await readSnapshot(active.signal, input.modelID)
      active.signal.throwIfAborted()
      syncDumpEnabled(snapshot)
      const account = snapshot.accounts.find(
        (row) => row.id === input.accountId,
      )
      if (!account || !eligible(account, snapshot, input.modelID, input)) {
        onRefusal?.(
          !account || !nativeAccountCanServe(account)
            ? 'account-unavailable'
            : 'account-policy',
        )
        throw new Error(
          'request refused: native account is ineligible for this model',
        )
      }
      const bodyOptions = options.requestOptions(input, snapshot)
      const turnId = bodyOptions.billingLineage?.promptId
      if (turnId && turnIds.get(input.sessionID) !== turnId) {
        turnQuotaRetries.clear(waitKey(input))
        turnIds.set(input.sessionID, turnId)
      }
      const state = states.get(input.provenance)
      if (state)
        states.set(input.provenance, {
          ...state,
          scope: { ...state.scope, modelID: input.modelID },
        })
      return bodyOptions
    },
    async admitRequest(input, onRefusal) {
      const state = states.get(input.provenance)
      const pending = pendingChoiceFor(input)
      const admission =
        state &&
        (await admitted(
          input.accountId,
          input.modelID,
          input.route,
          { signal: responseSignal(state, input.signal) },
          input,
          onRefusal,
          {
            login: servingLogin(input.provenance),
            routingLogin: servingRoutingLogin(state, input.provenance),
            attemptId: input.attemptId,
            reservationModelID: state.reservationModelID ?? input.modelID,
            ...(state.heldFrom !== undefined && { heldFrom: state.heldFrom }),
          },
        ))
      if (!state || !admission)
        throw new Error(
          'request refused: native account policy changed before dispatch',
        )
      if (pending && pendingChoices.get(pending.id) === pending)
        pendingChoices.delete(pending.id)
      states.set(input.provenance, {
        ...state,
        snapshot: admission.snapshot,
        account: admission.account,
        scope: {
          ...state.scope,
          modelID: input.modelID,
          laneStart: input.laneStart ?? state.scope.laneStart,
        },
        // Quota can change after credential lookup. Response handling must
        // use the billing tier that admitted the send.
        extraUsage: admission.extraUsage,
      })
    },
    assertBackgroundHandoff(provenance) {
      const state = states.get(provenance)
      if (
        state?.snapshot &&
        backgroundBlocked(
          state.scope,
          state.account,
          state.snapshot,
          state.scope.modelID,
        )
      )
        throw new NativeAccountRefusal('account-policy')
    },
    commitRequest(input) {
      // The send is now handed to the host. Its attempt keeps the claim until
      // it ends, but the hold can no longer start another wait. The adapter
      // calls this only for sends that passed final admission; extra sends
      // never claim one.
      const held = reservationFor(input)
      if (held?.claimedBy !== undefined && held.claimedBy === input.attemptId)
        held.sent = true
      const state = states.get(input.provenance)
      if (input.route === 'oauth' && state && input.hostRequestId) {
        rememberRoute({
          ...input,
          hostRequestId: input.hostRequestId,
        }).set(
          input.accountId,
          routingLogin(servingRoutingLogin(state, input.provenance)),
        )
        refusalAttempts.set(input.attemptId, {
          chain: {
            sessionID: input.sessionID,
            hostRequestId: input.hostRequestId,
          },
          scopeKey: key(
            { ...input, modelID: state.scope.modelID },
            input.accountId,
          ),
        })
        if (refusalAttempts.size > 512) {
          const oldest = refusalAttempts.keys().next().value
          if (oldest !== undefined) refusalAttempts.delete(oldest)
        }
      }
    },
    isDumpEnabled: readDumpEnabled,
    onCompletedFallbackRequest: options.onCompletedFallbackRequest,
    onRequestPrepared: async (input) => {
      input.signal?.throwIfAborted()
      // This text stays unsigned. The adapter signs what it sends, and
      // CacheKeep signs each warm request when it builds it. Signing copies the
      // complete history several times.
      const { bodyText } = input
      let cacheTtlMs: number | undefined
      if (
        input.route === 'oauth' &&
        input.agent !== 'prime' &&
        input.agent !== 'cachekeep' &&
        !input.signal?.aborted
      ) {
        cacheTtlMs = requestCacheLifetimeMs(input.body ?? bodyText)
        cacheAttempts.set(input.attemptId, {
          sessionID: input.sessionID,
          conversation: isMainAnthropicStep(input, false),
          accountId: input.accountId,
          requestedModelID:
            states.get(input.provenance)?.requestedModelID ?? input.modelID,
          signal: input.signal,
          cacheTtlMs,
          ttlOverridden:
            readSessionCachePolicy(input.sessionID, true)?.ttl !== undefined,
          bodyText,
          sessionSignal: states.get(input.provenance)?.active.signal,
        })
        if (cacheAttempts.size > 4096) {
          const oldest = cacheAttempts.keys().next().value
          if (oldest !== undefined) cacheAttempts.delete(oldest)
        }
      }
      // Refusal fallback publishes its own template. The live attempt above
      // still needs to join the final wire request to the host's acceptance.
      if (input.deferCacheTemplate) return
      const state = states.get(input.provenance)
      return raceWithSignal(input.signal, async () =>
        options.onRequestPrepared?.({
          ...input,
          cacheTtlMs,
          ...(state?.snapshot && {
            admission: { snapshot: state.snapshot, account: state.account },
          }),
        }),
      )
    },
    onFinalRequestPrepared(input) {
      const cached = cacheAttempts.get(input.attemptId)
      if (!cached) return
      if (input.requestId) {
        wireRequests.set(input.requestId, {
          attemptId: input.attemptId,
          sessionID: cached.sessionID,
        })
        if (wireRequests.size > 4096) {
          const oldest = wireRequests.keys().next().value
          if (oldest !== undefined) wireRequests.delete(oldest)
        }
      }
      cached.finalWire = { ttlMs: input.ttlMs }
    },
    onResponseHandedToHost(request, accepted) {
      const requestId = request.headers.get('x-client-request-id')
      if (!requestId) return
      const wire = wireRequests.get(requestId)
      if (!wire) return
      const { attemptId } = wire
      wireRequests.delete(requestId)
      const cached = cacheAttempts.get(attemptId)
      if (!cached) return
      cached.handedOff = true
      cached.accepted = Boolean(
        accepted &&
          cached.finalWire &&
          !cached.signal?.aborted &&
          !cached.sessionSignal?.aborted,
      )
      options.onCacheResponse?.({
        attemptId,
        acceptedUsage: cached.usage,
        ...(cached.accepted && accepted && { acceptedAt: accepted.at }),
        ttlMs:
          cached.finalWire?.ttlMs === 0 && !cached.ttlOverridden
            ? undefined
            : cached.finalWire?.ttlMs,
      })
      if (cached.accepted && accepted && cached.finalWire) {
        sessionCacheActivity.record(
          cached.sessionID,
          cached.accountId,
          cached.finalWire.ttlMs === 0 && !cached.ttlOverridden
            ? undefined
            : cached.finalWire.ttlMs,
          accepted.at,
        )
        const snapshot =
          cached.conversation && hasSharedRouting()
            ? runtime.peek?.()
            : undefined
        if (snapshot?.routingPath)
          void routerFor(snapshot).recordServed({
            sessionId: cached.sessionID,
            accountId: cached.accountId,
            modelId: cached.requestedModelID,
            snapshot,
          })
        if (cached.usage)
          options.onCacheUsage?.(
            cached.sessionID,
            cached.bodyText,
            cached.usage,
          )
        reportSessionCacheTouch(cached.sessionID, {
          at: accepted.at,
          ttlMs: cached.finalWire.ttlMs,
          source: 'response',
        })
      }
      if (cached.ended) cacheAttempts.delete(attemptId)
    },
    async quotaStopMessage(input) {
      const state = states.get(input.provenance)
      if (!state || state.active.signal.aborted || input.route !== 'oauth')
        return undefined
      const signal = responseSignal(state, input.signal)
      const active = { signal }
      const pollPaid = paidProbe(active)
      const modelID = state.scope.modelID
      let snapshot = await readSnapshot(signal, modelID)
      const retry: ChooseAccountInput & RequestChain = {
        ...input,
        hostRequestId: input.hostRequestId ?? state.scope.hostRequestId,
        modelID,
        phase: 'retry',
        hostAttempt: input.hostAttempt + 1,
        rerouteFrom: {
          accountId: input.accountId,
          limit: { status: 429, reason: 'provider-429' },
        },
      }
      // Paid usage is tracked by the model the host named, not the model
      // resolved for subscription quota or rewritten into the request body.
      const paidRetry = { ...retry, modelID: input.modelID }
      const sharedRouting = hasSharedRouting()
      if (
        sharedRouting &&
        heldRetryUntil(retry, snapshot, modelID) !== undefined
      )
        return undefined
      const failure = sharedRouting
        ? sharedQuotaFailure(retry, snapshot, modelID, input.attemptId)
        : undefined
      const proved = failure?.kind === 'proved' ? failure : undefined
      if (proved?.holdUntilMs !== undefined) return undefined
      // Only the retry hook acts on the unconfirmed refusal streak.
      if (failure?.kind === 'unconfirmed') return undefined
      // Only the retry chooser sends a continue or asks with the login removed.
      // A response-text ask would clear the admission before either operation.
      const advice = sharedRouting
        ? undefined
        : await raceWithSignal(signal, async () => {
            const assignment = await routerFor(snapshot).readAssignment(
              input.sessionID,
            )
            return routingRelay.accountFor(
              input.sessionID,
              modelID,
              routingCandidates(snapshot.accounts),
              {
                requestId: input.hostRequestId,
                // This probe only decides the text of an existing 429 response.
                capacityWait: { maxInRequestMs: 0 },
                signal,
                warmCredentialId: routingWarmCredential(
                  snapshot.accounts,
                  assignment,
                  input.sessionID,
                ),
              },
            )
          })
      let terminalZeroDisproved = false
      let terminal = terminalPoolDecision(retry, snapshot, modelID, advice)
      if (
        terminal &&
        (
          await paidFallback(paidRetry, snapshot, pollPaid, () => {
            terminalZeroDisproved = true
          })
        )?.choice
      )
        return undefined
      // The wait was timed from main's saved header zero, which the paid
      // route's poll just disproved. Decide again with the reading that poll
      // saved, as the retry chooser does, so the text matches its choice.
      // This text probe never authorizes a paid send; the chooser must poll
      // for itself if it reaches a key.
      if (terminalZeroDisproved) {
        snapshot = await readSnapshot(signal, modelID)
        terminal = terminalPoolDecision(retry, snapshot, modelID, advice)
      }
      if (terminal) {
        const waiting = createQuotaRefusalResponse(
          'No Claude account can take this request until a quota window resets.',
          terminal.timing,
        )
        const body = (await raceWithSignal(signal, () => waiting.json())) as {
          error: { message: string }
        }
        return body.error.message
      }
      const { oauth } = await oauthPool(input, snapshot, modelID, active)
      const decision = poolDecision(retry, snapshot, oauth, modelID, advice)
      if (!decision || decision.delayMs !== undefined) return undefined
      if ((await paidFallback(paidRetry, snapshot, pollPaid))?.choice)
        return undefined
      const refusal = createExhaustedNoRouteResponse({
        exhausted: decision.exhausted,
        providerRefused: true,
        storage: snapshot.policyStorage,
        sessionId: input.sessionID,
      })
      const details = quotaRefusalDetails(refusal)
      if (!details) return undefined
      const manual = createQuotaRefusalResponse(
        details.reason,
        details.timing,
        Date.now(),
        { retry: 'manual' },
      )
      const body = (await raceWithSignal(signal, () => manual.json())) as {
        error: { message: string }
      }
      return body.error.message
    },
    responseOptions(input) {
      const cached = cacheAttempts.get(input.attemptId)
      const active = states.get(input.provenance)?.active.signal
      if (cached && active) cached.sessionSignal = active
      const configured = options.responseOptions?.({
        ...input,
        modelID: states.get(input.provenance)?.scope.modelID ?? input.modelID,
      })
      const usage = (message: unknown) => {
        // Keep the fallback model's token counts out of the requested model's warm budget.
        if (input.hasJoinedRefusalRetry?.()) return
        if (
          !cached ||
          cached.signal?.aborted ||
          cached.sessionSignal?.aborted ||
          !message ||
          typeof message !== 'object'
        )
          return
        const value = (message as { usage?: unknown }).usage
        if (!value || typeof value !== 'object' || Array.isArray(value)) return
        cached.usage = { ...cached.usage, ...value }
        if (cached.accepted)
          options.onCacheUsage?.(
            cached.sessionID,
            cached.bodyText,
            cached.usage,
          )
      }
      return {
        ...configured,
        onMessageStart: (message) => {
          configured?.onMessageStart?.(message)
          usage(message)
        },
        onMessageResponse: (message) => {
          configured?.onMessageResponse?.(message)
          usage(message)
        },
        onMessageDelta: (delta) => {
          configured?.onMessageDelta?.(delta)
          usage(delta)
        },
      }
    },
    quotaFromHeaders(headers, input) {
      const receivedAt = Date.now()
      options.onResponseHeaders?.(input)
      const state = states.get(input.provenance)
      const sent = state && routingSendOf(input)
      const cacheAttempt = cacheAttempts.get(input.attemptId)
      if (state) {
        const login = input.route === 'oauth' && servingLogin(input.provenance)
        if (login) {
          const serving = servingRoutingLogin(state, input.provenance)
          if (
            state.mainStep &&
            serving.accountIdentity &&
            (!state.scope.extraSend ||
              (state.scope.extraSend.kind === 'source-resend' &&
                input.status >= 200 &&
                input.status < 300)) &&
            !state.active.signal.aborted &&
            !(input.status === 429 && state.extraUsage)
          ) {
            const observation = {
              ...refusalScope(
                { ...input, modelID: state.requestedModelID },
                serving,
              ),
              generation: state.refusalSelection?.generation,
            }
            if (
              input.status >= 200 &&
              input.status < 300 &&
              headers.get('content-type')?.includes('text/event-stream')
            ) {
              // An SSE rate-limit event is not an accepted reply, despite its HTTP 200.
              state.stickyStreamAcceptance = observation
            } else
              stickyQuotaRefusals.observe(
                observation,
                input.status,
                headers,
                state.account.quota,
                state.scope.modelID,
              )
          }
          confirmedRefusals.observeSend({
            login,
            accountIdentity: serving.accountIdentity,
            model: state.scope.modelID,
            status: input.status,
            headers,
            extraUsageEnabled: state.extraUsageEnabled,
            quota: state.account.quota,
            attemptedOverage: state.extraUsage,
            startedAt: sent?.startedAtMs,
            now: receivedAt,
          })
          if (input.status === 429 && state.extraUsage) {
            // Do not reconsider the login inside this request, even if the
            // included window resets while the host is retrying. Only routing's
            // answer after a wait brings it back.
            removeLogin(
              state.scope,
              servingRoutingLogin(state, input.provenance),
              passedLimitWindow(
                state.extraUsage,
                state.account.quota,
                state.scope.modelID,
              ),
            )
          }
        }
        if (
          input.route === 'oauth' &&
          input.status >= 200 &&
          input.status < 300 &&
          !state.active.signal.aborted &&
          cacheAttempt?.sessionID === input.sessionID &&
          cacheAttempt.accountId === input.accountId &&
          !cacheAttempt.signal?.aborted
        )
          // Without a TTL override, unmarked local requests keep their legacy
          // five-minute sticky-account hold before quota routing may switch the
          // session to another account. Runner reports use the actual wire TTL.
          sessionCacheActivity.record(
            input.sessionID,
            input.accountId,
            (cacheAttempt.finalWire?.ttlMs ?? cacheAttempt.cacheTtlMs) === 0 &&
              !cacheAttempt.ttlOverridden
              ? undefined
              : (cacheAttempt.finalWire?.ttlMs ?? cacheAttempt.cacheTtlMs),
          )
        const refusalKey = key(
          { ...input, modelID: state.scope.modelID },
          input.accountId,
        )
        if (input.status === 429) {
          const refusedSend = {
            startedAtMs: sent?.startedAtMs,
            observedAtMs: sent?.observedAtMs,
            after: attemptRoutingChoices.get(input.provenance)?.question
              .requestId,
          }
          refusalHeaders.delete(refusalKey)
          refusalHeaders.set(refusalKey, {
            sessionID: input.sessionID,
            headers,
            receivedAt,
            login: routingLogin(servingRoutingLogin(state, input.provenance)),
            ...refusedSend,
          })
          if (refusalHeaders.size > 512) {
            const oldest = refusalHeaders.keys().next().value
            if (oldest !== undefined) refusalHeaders.delete(oldest)
          }
          const attempt = refusalAttempts.get(input.attemptId)
          if (
            attempt &&
            !attempt.refusal &&
            attempt.chain.hostRequestId === input.hostRequestId &&
            attempt.scopeKey === refusalKey
          ) {
            const quotaHeaders = new Headers()
            for (const [name, value] of headers)
              if (
                name.startsWith('anthropic-ratelimit-') ||
                name === 'retry-after' ||
                name === 'retry-after-ms'
              )
                quotaHeaders.set(name, value)
            attempt.refusal = {
              headers: quotaHeaders,
              receivedAt,
              login: routingLogin(servingRoutingLogin(state, input.provenance)),
              ...refusedSend,
            }
          }
        } else refusalHeaders.delete(refusalKey)
        if (login && input.status < 300 && state.snapshot)
          startDueUsageCheck(runtime.peek?.() ?? state.snapshot, login)
        state.responseHeaders = headers
        if (input.reportRouting !== false) {
          const served = input.status < 400 && !servedTurns.has(input.sessionID)
          if (served) servedTurns.add(input.sessionID)
          if (input.status === 429) reportRateLimit(input, state, true, sent)
          else
            routingRelay.report(
              input.sessionID,
              {
                accountIdentity: state.account.accountIdentity,
                credentialId:
                  input.provenance.kind === 'vault'
                    ? input.provenance.credentialId
                    : state.account.credentialId,
              },
              headers,
              input.status,
              state.scope.modelID,
              served,
              undefined,
              sent,
            )
        }
      }
      const requestId = extractAnthropicRequestId(headers)
      if (requestId) options.onRequestId?.(input, requestId)
      if (
        !state ||
        input.route !== 'oauth' ||
        !isQuotaBearingHeaderFrame(headers)
      )
        return undefined
      const identity =
        input.provenance.kind === 'local'
          ? input.provenance.subject.binding.identity
          : state.receipt?.assertedAccountIdentity
      const incoming = {
        ...normalizeQuotaHeaders(headers, receivedAt),
        ...(identity ? { accountIdentity: identity } : {}),
      }
      const previous = state.quota
      const quota =
        previous && quotaAccountsConflict(previous, incoming)
          ? incoming
          : joinQuota(previous, incoming, receivedAt)
      state.quota = quota
      const held = holdLocalReading(input.provenance, state, quota)
      // Publish these headers with the provenance of the send that observed
      // them. The runtime's account and authority fences decide whether to
      // keep the observation. The write is started, not awaited:
      // streaming and attempt completion never wait on file locks. A refused
      // observation is logged and dropped, never a failure of the request.
      const accountId = state.account.id
      const forget = () => {
        if (held) runtime.quotaObservations.forget(accountId, held)
      }
      void usagePublications.observe(
        publish(input.provenance, state, { quota }).then(
          (kept) => {
            if (!kept) forget()
          },
          (error: unknown) => {
            forget()
            throw error
          },
        ),
      )
      return incoming
    },
    async limitFromResponse(input) {
      const state = states.get(input.provenance)
      if (!state) return undefined
      const signal = responseSignal(state, input.signal)
      if (signal.aborted) return undefined
      const sharedRouting = input.route === 'oauth' && hasSharedRouting()
      const terminal401 = () =>
        sharedRouting && !signal.aborted
          ? { reason: 'provider-401', status: 401 }
          : undefined
      const waitForRefresh = <T>(work: () => Promise<T>) =>
        raceWithSignal(signal, work).catch((error: unknown) => {
          if (!sharedRouting || !signal.aborted) throw error
          return undefined
        })
      const served = state.receipt
      if (input.status === 401 && served) {
        if (!reported.has(served)) {
          await waitForRefresh(() => {
            reported.add(served)
            return runtime.vault.reportFailure(
              served,
              401,
              input.dispatch === 'http-relay' ? 'relay_status_field' : 'direct',
            )
          })
        }
        if (state.retry || signal.aborted) return terminal401()
        const result = await waitForRefresh(() =>
          runtime.vault.prepareRetry(served, signal),
        )
        if (sharedRouting && signal.aborted) return undefined
        signal.throwIfAborted()
        if (!result) return undefined
        if (!result.retry) {
          if (
            result.code === 'not-active' ||
            result.code === 'sign-in-required'
          ) {
            const limit = { reason: 'provider-401', status: 401 }
            removeLogin(input, state.account, undefined, result.code, {
              limit,
              laneStart: state.scope.laneStart,
            })
            return limit
          }
          return terminal401()
        }
        const receipt = result.receipt
        const identity = receipt.accountIdentity
        if (!identity || !receipt.assertedAccountIdentity) return terminal401()
        const provenance: NativeSourceProvenance = {
          kind: 'vault',
          credentialId: receipt.credentialId,
          recordVersion: receipt.recordVersion,
        }
        states.set(provenance, { ...state, receipt, retry: true })
        const reason = `vault-newer:${input.attemptId}`
        retries.set(reason, {
          scope: retryScope(input),
          reason,
          accountId: input.accountId,
          account: state.account,
          retry: true,
          routingChoice: attemptRoutingChoices.get(input.provenance),
          auth: {
            route: 'oauth',
            accessToken: receipt.accessToken,
            credentialId: receipt.credentialId,
            assertedAccountIdentity: receipt.assertedAccountIdentity,
            signIn: vaultBillingSignIn(receipt),
            provenance,
            skipVaultRefreshRetry: true,
            identity: getClaudeCodeIdentityForVerifiedAccount(
              identity,
              personUuidOf(identity) as ProviderAccountUuid,
            ),
          },
        })
        boundRetries()
        // The rotated-credential resend continues any routing hold this
        // attempt claimed.
        linkHeldRetry(input, reason)
        return { reason, status: 401 }
      }
      if (
        input.status === 401 &&
        input.provenance.kind === 'local' &&
        state.access &&
        !state.retry
      ) {
        const result = await waitForRefresh(() =>
          runtime.authorizeLocal(input.accountId, {
            rejectedAccessToken: state.access,
            signal,
            // Rotating a rejected token must not lose the attempt's extra-usage policy.
            policy: (account, snapshot) =>
              state.extraUsage
                ? foregroundPolicy(
                    state.scope,
                    withMainDisproof(account, snapshot),
                    snapshot,
                    state.scope.modelID,
                  )
                : routingRelay.policy(
                    input.sessionID,
                    account,
                    snapshot,
                    state.scope.modelID,
                  ),
          }),
        )
        if (sharedRouting && signal.aborted) return undefined
        signal.throwIfAborted()
        if (!result) return undefined
        if (
          (result.status === 'failed' &&
            result.failure.classification === 'invalid-grant') ||
          (result.status === 'refused' && result.reason === 'invalid-grant')
        )
          return undefined
        if (result.status !== 'usable' || result.access === state.access)
          return terminal401()
        const provenance: NativeSourceProvenance = {
          kind: 'local',
          subject: result.subject,
        }
        states.set(provenance, { ...state, access: result.access, retry: true })
        const identity = result.subject.binding.identity
        const reason = `local-newer:${input.attemptId}`
        retries.set(reason, {
          scope: retryScope(input),
          reason,
          accountId: input.accountId,
          account: state.account,
          retry: true,
          routingChoice: attemptRoutingChoices.get(input.provenance),
          auth: {
            route: 'oauth',
            accessToken: result.access,
            credentialId: localMessageThreadCredential(result.subject.binding),
            provenance,
            identity: getClaudeCodeIdentityForVerifiedAccount(
              identity,
              personUuidOf(identity) as ProviderAccountUuid,
            ),
          },
        })
        boundRetries()
        linkHeldRetry(input, reason)
        return { reason, status: 401 }
      }
      if (sharedRouting && input.status === 401) return terminal401()
      if (sharedRouting && input.status === 403)
        return { reason: 'provider-403', status: 403 }
      const snapshot = await readSnapshot(signal)
      if (shouldFallbackStatus(input.status, snapshot.policyStorage)) {
        const limit = {
          reason: `provider-${input.status}`,
          status: input.status,
          // Since common-auth 0.78.0: lets another login finish a cut reply.
          ...(limitProvedUntilReset(input, state, snapshot) && {
            exhausted: true,
          }),
        }
        if (input.status === 429 && refusalAttempts.has(input.attemptId))
          attemptByLimit.set(limit, input.attemptId)
        return limit
      }
      return undefined
    },
    limitFromRelayFailure(input) {
      const state = states.get(input.provenance)
      if (
        !state?.relayFallback ||
        responseSignal(state, input.signal).aborted ||
        !(input.status === 401 || input.status >= 500)
      )
        return undefined
      return queueDirectResend(input, state)
    },
    limitFromStreamError(input) {
      const state = states.get(input.provenance)
      if (state && input.errorType === 'rate_limit_error') {
        state.stickyStreamAcceptance = undefined
        reportRateLimit(input, state, false, routingSendOf(input))
      }
      return input.errorType === 'rate_limit_error'
        ? { reason: 'provider-rate-limit', status: 429 }
        : undefined
    },
    roundTargetAllowed(accountId, modelID) {
      const snapshot = runtime.peek?.()
      const account = snapshot?.accounts.find((row) => row.id === accountId)
      return Boolean(
        snapshot &&
          account &&
          nativeAccountPolicy(account, snapshot, modelID).status ===
            'allowed' &&
          !confirmedRefusals.includedLimitBlocker(account, {
            model: modelID,
            storage: snapshot.policyStorage,
          }),
      )
    },
    onResendStreamEnd(input, rateLimited) {
      finishStickyStream(input, rateLimited)
    },
    limitFromHostError(error, input) {
      const state = states.get(input.provenance)
      if (
        input.dispatch === 'http-relay' &&
        state?.relayFallback &&
        !responseSignal(state, input.signal).aborted &&
        error.status === undefined
      ) {
        return queueDirectResend(input, state)
      }
      return undefined
    },
    async onAttemptEnd(input, outcome) {
      // The routing hold this attempt claimed is spent with it, with two
      // exceptions. A host retry that makes its send again (the relay's
      // direct resend or the rotated-credential resend) is still to take the
      // claim over. And after Anthropic answers the claiming send with a 400,
      // which the host treats as the attempt's end, the adapter may still
      // resend the requested model in place of a rejected fallback target.
      // That resend is a send of this attempt, so the claim stays bound to the
      // ended attempt for it alone, until the request's next choice, its end
      // or the session's end drops it.
      const claimed = claimedReservation(input.sessionID, input.attemptId)
      if (
        claimed &&
        claimed.held.heldRetry === undefined &&
        outcome.status !== 400
      )
        dropReservation({
          sessionID: input.sessionID,
          ...(claimed.chain !== '' && { hostRequestId: claimed.chain }),
        })
      const cached = cacheAttempts.get(input.attemptId)
      if (cached) cached.ended = true
      if (cached?.handedOff || outcome.status === undefined)
        cacheAttempts.delete(input.attemptId)
      finishStickyStream(input, outcome.limit?.reason === 'provider-rate-limit')
      const state = states.get(input.provenance)
      states.delete(input.provenance)
      if (state?.paidUse && outcome.replyCompleted)
        completePaidUse(state.paidUse)
      // The observer's synchronous work releases its attempt bookkeeping,
      // even on abandonment. Only its asynchronous work is interruptible.
      const observer = Promise.resolve(options.onAttemptEnd?.(input, outcome))
      void observer.catch(() => {})
      if (state && !outcome.localRefusal && outcome.status !== undefined)
        usagePublications.publish(() =>
          publish(input.provenance, state, { lastUsed: Date.now() }),
        )
      const signal = input.signal
      const served = state?.receipt
      let reportFailure: (() => Promise<void>) | undefined
      if (outcome.status === 401 && served) {
        reportFailure = async () => {
          if (reported.has(served)) return
          reported.add(served)
          return runtime.vault.reportFailure(
            served,
            401,
            input.dispatch === 'http-relay' ? 'relay_status_field' : 'direct',
          )
        }
      }
      // When custody serves a cached receipt during an outage, reporting its
      // rejection evicts that version locally without calling the vault.
      // Start the eviction before any abortable observer wait.
      const eviction = served?.fromKeptReceipt ? reportFailure?.() : undefined
      void eviction?.catch(() => {})
      if (signal?.aborted) return
      await raceWithSignal(signal, () => observer)
      if (eviction) await raceWithSignal(signal, () => eviction)
      else if (reportFailure) await raceWithSignal(signal, reportFailure)
    },
    forgetTurn(sessionID) {
      forgetRetryCounts(sessionID)
      turnIds.delete(sessionID)
      for (const [key, scope] of paidScopes)
        if (scope.sessionID === sessionID) paidScopes.delete(key)
    },
    endRequest(sessionID, hostRequestId) {
      endRequest({ sessionID, hostRequestId })
    },
    forgetSession(sessionID) {
      stickyQuotaRefusals.clear(sessionID)
      for (const [key, pending] of pendingChoices)
        if (pending.chain.sessionID === sessionID) pendingChoices.delete(key)
      for (const [key, choice] of refusalChoices)
        if (choice.sessionId === sessionID) refusalChoices.delete(key)
      for (const [requestId, wire] of wireRequests)
        if (wire.sessionID === sessionID) wireRequests.delete(requestId)
      source.forgetTurn?.(sessionID)
      for (const [attemptId, attempt] of cacheAttempts)
        if (attempt.sessionID === sessionID) cacheAttempts.delete(attemptId)
      sessionCacheActivity.forget(sessionID)
      for (const [key, value] of refusalHeaders)
        if (value.sessionID === sessionID) refusalHeaders.delete(key)
      for (const [attemptId, attempt] of refusalAttempts)
        if (attempt.chain.sessionID === sessionID)
          refusalAttempts.delete(attemptId)
      servedTurns.delete(sessionID)
      removedLogins.delete(sessionID)
      reopenedLogins.delete(sessionID)
      for (const kind of REQUEST_KINDS)
        grantedHolds.delete(waitKey({ sessionID, kind }))
      routingReservations.delete(sessionID)
      routingChoices.delete(sessionID)
      paidChoices.delete(sessionID)
      triedRoutes.delete(sessionID)
      sessions.get(sessionID)?.abort()
      sessions.delete(sessionID)
      servedBy.delete(sessionID)
      for (const [servedKey, served] of servedAccounts)
        if (served.scope.sessionID === sessionID)
          servedAccounts.delete(servedKey)
      for (const [reason, retry] of retries)
        if (retry.scope.sessionID === sessionID) retries.delete(reason)
      for (const [queueKey, queue] of recoveries)
        if (queue[0]?.scope.sessionID === sessionID) recoveries.delete(queueKey)
      options.onForgetSession?.(sessionID)
    },
    peekAccount: (sessionId, modelId, snapshot) =>
      peekRoutingAccount({
        snapshot,
        router: snapshot.routingPath
          ? routers.get(snapshot.routingPath)
          : undefined,
        sessionId,
        modelId: modelId ? remapModelId(modelId) : undefined,
        usedUpAccountIds: confirmedRefusals.usedUpAccounts(
          snapshot,
          modelId ? remapModelId(modelId) : undefined,
        ),
      }),
    servedAccount: (sessionID) => servedBy.get(sessionID),
    resetRouting: async (sessionID) => {
      // Resetting the session's routing also returns the logins its requests
      // removed. It does not end the run or reopen failed paid keys.
      stickyQuotaRefusals.clear(sessionID)
      forgetRetryCounts(sessionID)
      turnIds.delete(sessionID)
      removedLogins.delete(sessionID)
      await routerFor(await runtime.read()).clear(sessionID)
    },
    async primeEvidence(provenance) {
      const state = states.get(provenance)
      if (!state || state.active.signal.aborted) return undefined
      const fence =
        provenance.kind === 'local' ? provenance.subject : state.receipt
      return fence
        ? primeAccountEvidence(runtime, state.account.id, fence)
        : undefined
    },
    async recordPrime(provenance, usage) {
      const state = states.get(provenance)
      if (!state || state.active.signal.aborted) return false
      if (provenance.kind === 'local')
        return runtime.incrementPrimeUsage(
          state.account.id,
          provenance.subject,
          usage,
        )
      if (provenance.kind === 'vault' && state.receipt)
        return runtime.incrementPrimeUsage(
          state.account.id,
          state.receipt,
          usage,
        )
      return false
    },
    drainRoutingPublications: () =>
      Promise.all([
        runtime.drainRoutingPublications(),
        ...[...routers.values()].map((router) => router.drain()),
      ]).then(() => {}),
    close() {
      pendingChoices.clear()
      wireRequests.clear()
      cacheAttempts.clear()
      removedLogins.clear()
      reopenedLogins.clear()
      routingReservations.clear()
      routingChoices.clear()
      paidChoices.clear()
      paidScopes.clear()
      triedRoutes.clear()
      refusalAttempts.clear()
      closed = true
      for (const active of sessions.values()) active.abort()
      sessions.clear()
      servedAccounts.clear()
      recoveries.clear()
      retries.clear()
      return Promise.all([
        usagePublications.close(),
        runtime.drainRoutingPublications(),
        ...[...routers.values()].map((router) => router.close()),
      ]).then(() => {})
    },
  }
  const lookUp = source.authorizeAccount
  return Object.assign(source, {
    /**
     * A cut reply can go on only with its own login, so a lookup that fails
     * for a moment is made again instead of ending the turn. Every lookup reads
     * the accounts anew, and nothing is held between two of them.
     */
    async authorizeAccount(
      ...request: Parameters<NativeSource['authorizeAccount']>
    ) {
      const [scope, accountId] = request
      const continuation = key(scope, accountId)
      if (scope.extraSend || !continuedReads.has(continuation))
        return lookUp(...request)
      const { signal } = controller(scope)
      const { now, sleep: pause } = options.routingWaitClock ?? {
        now: Date.now,
        sleep: (ms: number, signal?: AbortSignal) =>
          sleep(ms, undefined, { signal }),
      }
      const until = now() + CUT_REPLY_LOOKUP_BUDGET_MS
      const pauses = [...CUT_REPLY_LOOKUP_PAUSES_MS]
      try {
        for (;;) {
          try {
            return await lookUp(...request)
          } catch (error) {
            const next = pauses.shift()
            if (
              !isNativeTransientAccountError(error) ||
              next === undefined ||
              now() + next > until
            )
              throw error
            await raceWithSignal(signal, () => pause(next, signal))
            // The failed lookup took this login off the list of approved
            // continuations, so put it back for the next one.
            continuedReads.add(continuation)
          }
        }
      } finally {
        continuedReads.delete(continuation)
      }
    },
  })
}
