import { randomUUID } from 'node:crypto'
import {
  type AccountStorage,
  type AnthropicBillingRequest,
  type ApiKeyAccount,
  AUXILIARY_REQUEST_TIMEOUT_MS,
  applyAnthropicApiBaseUrl,
  applyClaudeCodeHeaders,
  applyClaudeCodeMetadata,
  applyClaudeGatewayHeaders,
  applyCustomHeaders,
  applyServerSideFallbackToBody,
  assertHostAuthorityStable,
  assignedRoutingAccount,
  buildBillingHeaderValue,
  buildCacheDiagnosticsRecord,
  buildPrimeRequestBody,
  CACHE_DIAGNOSTICS_SESSION_LIMIT,
  CACHE_KEEP_EXTENDED_TTL_BETA,
  type CacheChain,
  CacheDiagnosticsBetaTracker,
  CacheDiagnosticsTracker,
  type CacheKeepManager,
  type CacheKeepRealTurn,
  CacheKeepSessionRegistry,
  CLAUDE_CODE_ACCEPT_ENCODING,
  CLAUDE_CODE_ENTRYPOINT,
  CLAUDE_CODE_IDENTITY,
  type ClaudeCodeIdentity,
  cacheDiagnosticsMessageId,
  certificateFailure,
  chooseExhaustedWindow,
  claudeGatewayHeaderValues,
  claudeGatewayModelUrl,
  copyStreamResponseTiming,
  createAnthropicStreamCompletion,
  createDumpResponseObserver,
  createNativeLocalNoRouteError,
  createNativeLocalUsedUpResponse,
  createNativeVaultNoRouteResponse,
  createProviderErrorResponseScope,
  createQuotaRefusalResponse,
  createRefusalBillingFacts,
  createRoutingRelay,
  createServerSideFallbackStreamRewriter,
  createSseFramer,
  createStickyNoRouteResponse,
  currentCacheKeepRealTurn,
  DEFAULT_REFUSAL_FALLBACK_MODE,
  DEFAULT_SSE_MAX_FRAME_BYTES,
  type DumpHandle,
  decideStickyQuotaFailure,
  decodeSseFrame,
  describeUsedUpAccounts,
  dispatchRefusalFallback,
  dumpDirectRequest,
  dumpResponseArtifact,
  effectiveRelayStatus,
  effectiveRelayTransport,
  errorSummary,
  FAST_MODE_BETA,
  formatCacheDiagnosticsLogLine,
  getCache1hPersistentMode,
  getCacheDiagnosticsBetas,
  getCacheKeepRegistryDirectories,
  getClaudeCodeIdentityForVerifiedAccount,
  getMaxSameAccountWait,
  getQuotaCheckIntervalMs,
  getRequestGzipLatch,
  getRequestGzipLatchPath,
  getRoutingMode,
  getScopedQuotaWindowForModel,
  getThinkingPrefixMismatchBehavior,
  getUseExtraUsage,
  getWaitForReset,
  hasCacheDiagnosticsBeta,
  hasSharedRouting,
  hostRetryHeaders,
  hostRetryResponse,
  isCache1hPersistentlyEnabled,
  isCacheKeepHybridActive,
  isDumpPersistentlyEnabled,
  isFastModePersistentlyEnabled,
  isKillswitchEnabled,
  isNativeAuxiliaryHomeAway,
  isNativeTransientAccountError,
  isNativeVaultLoginRefusal,
  isOAuthAccount,
  isPermanentRefreshError,
  isValidAnthropicRequestId,
  isValidApiBaseURL,
  joinRefusalFallbackStream,
  killswitchPassesPolicy,
  LEGACY_STATE_LAYOUT,
  localMessageThreadCredential,
  logger,
  logServedServerFallback,
  type MessageThreadRequest,
  MessageThreadTracker,
  mergeAnthropicBetas,
  messageThreadCacheChain,
  NativeAccountRefusal,
  type NativeAccountSnapshot,
  type NativeAccountView,
  type NativeApiSubject,
  NativeCustodyError,
  type NativeVaultLoginRefusalCode,
  NativeVaultNoAccountError,
  nativeAccountCanServe,
  type OAuthAccount,
  type OAuthQuotaSnapshot,
  observeAnthropicBillingResponse,
  orderClaudeCodeBody,
  PROMPT_CACHE_DEFAULT_TTL_MS,
  type ProvedLimitWindow,
  type ProviderAccountUuid,
  type ProviderErrorResponseScope,
  parseSseFrame,
  passedLimitWindow,
  personUuidOf,
  prepareMessageThreadRequest,
  protectFallbackCreditResponse,
  provedLimitWindows,
  QuotaManager,
  type QuotaManagerOptions,
  type QuotaState,
  quotaBackoffActive,
  quotaExhaustionFromHeaders,
  quotaPollProvesGeneralExhaustion,
  quotaRefusalTiming,
  quotaSnapshotHasNoLimits,
  quotaSnapshotHasStandardWindows,
  quotaSnapshotModelScopeIsExhausted,
  quotaSnapshotPassesModelScope,
  quotaSnapshotPassesPolicy,
  quotaWindowHasReset,
  RecoveryThinkingStore,
  type RefusalFallbackDispatchOptions,
  type RefusalFallbackMode,
  RefusalFallbackRoundEngine,
  type RefusalFallbackRoundEvent,
  type RefusalFallbackRoundInput,
  type RefusalFallbackRoundPlan,
  type RoutingChoice,
  type RoutingWaitNotice,
  raceWithSignal,
  readSessionCachePolicy,
  readUnreadLogins,
  reportAnthropicBillingFailure,
  reportRoutingResponse,
  reportSessionCacheTouch,
  requestCacheLifetimeMs,
  requestShortestCacheLifetimeMs,
  requireCatalogTrust,
  resolveNativePoolPaths,
  routingCandidates,
  routingChoiceMatches,
  routingHasHeldAccount,
  routingSend,
  routingWarmCredential,
  runWithRequestSignal,
  SAVED_RESET_WAIT_MESSAGE,
  SERVER_SIDE_FALLBACK_BETA,
  STICKY_ROUTING_MAIN_ACCOUNT_ID,
  type StickyQuotaBlocker,
  type StickyQuotaRefusalObservation,
  StickyQuotaRefusals,
  StickyQuotaRetryCounter,
  type StickyRouteCandidate,
  StickySessionRouter,
  sameAccount,
  sanitizeClaudeCodeRequestBody,
  sendViaRelay,
  sendWithRequestGzip,
  sessionCacheActivity,
  setDumpEnabled,
  shouldEmit,
  shouldFallbackStatus,
  signRequestBody,
  startRoutingWait,
  stickyQuotaAdmissionIsFresh,
  stickyQuotaBlockerInForce,
  stickyQuotaSnapshotIsFresh,
  stickyRetainRetryHeaders,
  stickyRetryAfterWithJitter,
  stickyRouteCandidateWeight,
  stickyRouteFamilyForModel,
  summarizeCacheTtl,
  unreadUsage,
  warnClaudeGatewayRelayIgnored,
  withCacheKeepRealTurn,
  withCatalogTrustRefusal,
  withoutFallbackCredit,
} from '@cortexkit/anthropic-auth-core'
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  calculateCost,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
} from '@earendil-works/pi-ai'
import type { ToolCallArgumentsStream } from '@earendil-works/pi-ai/utils/streaming-json'
import { PiCacheKeep } from './cachekeep.ts'
import {
  buildAnthropicRequest,
  fromClaudeCodeToolName,
  piThreadCacheSlot,
  sanitizeToolId,
  toClaudeCodeToolName,
} from './convert.ts'
import type { PiEffortTransition } from './effort-history.ts'
import {
  type PiForkEffortHint,
  PiForkRefusal,
  type PiForkReplyReport,
  piForkEffortHint,
  piForkEffortSnapshots,
  piForkHeadSession,
} from './forks.ts'
import { takePiLaneStart } from './lane-start.ts'
import {
  getPiNativeRuntime,
  PiLocalSignInRequired,
  type PiNativeAttempt,
  PiNativeQuotaPolicyRefusal,
  type PiNativeRuntime,
  peekPiNativeSnapshot,
  piAttemptAccessToken,
  piClaudeGatewayFromMemory,
  piCredentialId,
  resolvePiSettingsFromMemory,
} from './native.ts'
import { getPiAccountStoragePath } from './paths.ts'
import { type PiPrimeSendOptions, registerPiPrimeSender } from './prime.ts'
import {
  isPiSendFailure,
  markPiAccountHold,
  markPiSendFailure,
  type PiQuotaWaitOptions,
  refuseDistantReset,
  withPiQuotaWait,
} from './quota-wait.ts'
import {
  buildPiOAuthMessagesUrl,
  createPiOAuthModelFetch,
  fetchPiOAuth,
  fetchPiStreamResponse,
  requirePiOAuthOrigin,
} from './transport.ts'

// Older Pi and compatible hosts can load the extension without this helper.
const streamingJson = import(
  '@earendil-works/pi-ai/utils/streaming-json'
).catch(() => undefined)

const messageThreads = MessageThreadTracker.withTailPersistence('pi')
const replanPiRound = Symbol('replan Pi refusal round')
const refusalRounds = new Map<string, RefusalFallbackRoundEvent>()
const roundRoutes = new Map<
  string,
  {
    accountId: string
    credentialId: string
    requestedModel: string
    url: string
    storagePath: string
    routeId: string
  }
>()
const roundNotices = new Map<string, (message?: string) => void>()

export function piRefusalRoundStatus(sessionId: string | undefined) {
  const round = sessionId && refusalRounds.get(sessionId)
  if (!round) return undefined
  const { requestedModel, servingModel, category, stepsLeft } = round
  return `Claude safety fallback: ${requestedModel} → ${servingModel} (${category}; ${stepsLeft} steps left)`
}

function observePiRefusalRound(event: RefusalFallbackRoundEvent) {
  if (event.kind === 'round_ended') refusalRounds.delete(event.sessionId)
  else refusalRounds.set(event.sessionId, event)
  logger.info('refusal-fallback', event.kind, event)
  roundNotices.get(event.sessionId)?.(piRefusalRoundStatus(event.sessionId))
}

export function forgetPiRefusalAccount(accountId: string) {
  rounds.forgetAccount(accountId)
  for (const [sessionId, route] of roundRoutes)
    if (route.accountId === accountId) roundRoutes.delete(sessionId)
}

export function forgetPiRefusalRoute(storagePath: string, routeId?: string) {
  for (const route of roundRoutes.values()) {
    if (
      route.storagePath === storagePath &&
      (!routeId || route.routeId === routeId)
    )
      forgetPiRefusalAccount(route.accountId)
  }
}
const dumpResponseObservers = new WeakMap<
  Response,
  ReturnType<typeof createDumpResponseObserver>
>()
// The active turn ends when the agent settles. The previous response ID is
// kept between turns in the same session, but cleared on session shutdown.
const primarySessions = new Map<
  string,
  {
    storagePath: string
    turn?: { promptId?: string; synthetic?: boolean }
    previousRequestId?: string
    sent: number
    committed: number
    compacted?: boolean
  }
>()

const cacheDiagnostics = new CacheDiagnosticsTracker()
const cacheDiagnosticBetas = new CacheDiagnosticsBetaTracker()
const cacheDiagnosticsSessions = new Map<string, object>()
const cacheDiagnosticsObservers = new WeakMap<
  Response,
  (message: unknown) => Promise<void>
>()

function cacheDiagnosticsSession(sessionId: string): object {
  const session = cacheDiagnosticsSessions.get(sessionId) ?? {}
  cacheDiagnosticsSessions.delete(sessionId)
  cacheDiagnosticsSessions.set(sessionId, session)
  if (cacheDiagnosticsSessions.size > CACHE_DIAGNOSTICS_SESSION_LIMIT) {
    const oldest = cacheDiagnosticsSessions.keys().next().value
    if (oldest !== undefined) cacheDiagnosticsSessions.delete(oldest)
  }
  return session
}

export function beginPiPrimaryTurn(
  storagePath: string,
  sessionId?: string,
): void {
  if (!sessionId) return
  piCacheKeep.realTurn(sessionId, rounds.hasRound(sessionId))
  const previous = primarySessions.get(sessionId)
  const session =
    previous?.storagePath === storagePath
      ? previous
      : { storagePath, sent: 0, committed: 0 }
  // Pi fires turn_start for each tool iteration, not only for a human prompt.
  session.turn ??= {}
  primarySessions.delete(sessionId)
  primarySessions.set(sessionId, session)
  while (primarySessions.size > 128) {
    const oldest = primarySessions.keys().next().value
    if (oldest === undefined) break
    primarySessions.delete(oldest)
    roundRoutes.delete(oldest)
    roundNotices.delete(oldest)
    refusalRounds.delete(oldest)
  }
}

export function observePiUserPrompt(
  storagePath: string,
  sessionId: string,
  synthetic = false,
) {
  const session = primarySessions.get(sessionId)
  // A queued user message can start a new prompt before the agent settles.
  if (session?.storagePath === storagePath && session.turn)
    session.turn = { synthetic }
}

export function invalidatePiPrimaryModel(
  storagePath: string,
  sessionId: string,
) {
  const session = primarySessions.get(sessionId)
  if (session?.storagePath === storagePath) {
    session.sent += 1
    roundRoutes.delete(sessionId)
  }
}

export function observePiCompaction(sessionId: string) {
  const session = primarySessions.get(sessionId)
  if (session) {
    session.compacted = true
    session.sent += 1
  }
  roundRoutes.delete(sessionId)
}

export function endPiPrimaryTurn(
  storagePath: string,
  sessionId?: string,
  closed = false,
): void {
  if (!sessionId) return
  const session = primarySessions.get(sessionId)
  if (session?.storagePath === storagePath) {
    if (closed) primarySessions.delete(sessionId)
    else delete session.turn
  }
  piCacheKeep.endTurn(sessionId)
}

export function untrackPiCacheKeepTurn(sessionId?: string) {
  try {
    if (sessionId) piCacheKeep.requestTurn(sessionId)?.finish()
  } catch {}
}

function isPiSdkWarm(options: SimpleStreamOptions | undefined) {
  return options?.maxTokens === 1
}

function isPiPrimaryRequest(
  options: SimpleStreamOptions | undefined,
  origin: 'agent-loop' | 'direct' | undefined,
) {
  // SDK summaries disable caching; SDK cache warms request exactly one token.
  return (
    origin === 'agent-loop' &&
    options?.cacheRetention !== 'none' &&
    !isPiSdkWarm(options)
  )
}

function piPrimarySession(
  storagePath: string,
  options: SimpleStreamOptions | undefined,
  origin: 'agent-loop' | 'direct' | undefined,
) {
  if (!options?.sessionId || !isPiPrimaryRequest(options, origin))
    return undefined
  const session = primarySessions.get(options.sessionId)
  return session?.storagePath === storagePath &&
    session.turn &&
    !session.turn.synthetic
    ? session
    : undefined
}

function piRoundSideRequest(
  options: SimpleStreamOptions | undefined,
  storagePath: string,
  origin: 'agent-loop' | 'direct' | undefined,
) {
  const sessionId = options?.sessionId
  return (
    !!sessionId &&
    primarySessions.get(sessionId)?.storagePath === storagePath &&
    !piPrimarySession(storagePath, options, origin)
  )
}

export function forgetPiMessageThread(
  sessionId: string,
  disposition: 'session_closed' | 'session_deleted' = 'session_deleted',
): void {
  messageThreads.forget(sessionId, disposition)
  cacheDiagnostics.forgetSession(sessionId)
  cacheDiagnosticsSessions.delete(sessionId)
  roundRoutes.delete(sessionId)
  roundNotices.get(sessionId)?.()
  roundNotices.delete(sessionId)
  refusalRounds.delete(sessionId)
  if (disposition === 'session_deleted') rounds.forgetSession(sessionId)
}

/** Dump label for a physical send that failed before any response arrived. */
const PHYSICAL_SEND_FAILED = 'physical send failed before a response'

let cacheKeepRegistry: CacheKeepSessionRegistry | undefined
let cacheKeepRegistryDirectory: string | undefined
const stickyRouters = new Map<
  string,
  { router: StickySessionRouter; owners: Set<PiNativeRuntime> }
>()
const stickyQuotaRetries = new StickyQuotaRetryCounter()
const stickyQuotaRefusals = new StickyQuotaRefusals()
// Match the retry counter's bound. A host retry has a fresh routing relay,
// but must not offer logins already left behind in the same turn.
const MAX_PI_REMOVED_LOGIN_SESSIONS = 4_096
// Each session keeps the removals of one user turn: the newest turn that has
// removed a login. A turn is named by its last user message's timestamp.
const piRemovedLogins = new Map<string, { turn: number; logins: Set<string> }>()

const piQuotaRetryKey = (storagePath: string, sessionId: string) =>
  JSON.stringify([storagePath, sessionId])

const piQuotaTurnId = (context: Context, sessionId: string) =>
  String(
    context.messages.findLast((message) => message.role === 'user')
      ?.timestamp ?? sessionId,
  )

/**
 * The user turn whose removals a request shares: its last user message's
 * timestamp, or undefined when its removals belong only to this request.
 */
function piRemovalTurn(context: Context) {
  const timestamp: unknown = context.messages.findLast(
    (message) => message.role === 'user',
  )?.timestamp
  return typeof timestamp === 'number' && Number.isFinite(timestamp)
    ? timestamp
    : undefined
}

type PiRoutingLogin = Pick<
  NativeAccountView,
  'accountIdentity' | 'credentialId' | 'binding'
>

const piRoutingLoginKey = (account: PiRoutingLogin) =>
  JSON.stringify([account.accountIdentity, account.credentialId ?? 'local'])

// Replacing a local login creates a new credential epoch, even on the same
// provider account. A token refresh stays on the same login.
const piTriedLoginKey = (account: PiRoutingLogin) =>
  account.binding
    ? localMessageThreadCredential(account.binding)
    : piRoutingLoginKey(account)

const piAttemptLogin = (attempt: PiNativeAttempt): PiRoutingLogin => ({
  accountIdentity: attempt.accountIdentity,
  credentialId:
    attempt.source === 'vault' ? attempt.receipt.credentialId : undefined,
  binding: attempt.source === 'local' ? attempt.admission.binding : undefined,
})

const piRefusalScope = (
  sessionKey: string,
  modelId: string,
  account: PiRoutingLogin,
) => ({ sessionId: sessionKey, modelId, login: piTriedLoginKey(account) })

const chargePiRefusal = (state: PiRoutingState, quota?: OAuthQuotaSnapshot) => {
  const pending = state.pendingStickyRefusal
  state.pendingStickyRefusal = undefined
  return (
    pending !== undefined &&
    stickyQuotaRefusals.observe(
      pending.scope,
      429,
      pending.headers,
      quota,
      undefined,
      pending.at,
    )
  )
}

function recordPiTriedLogin(
  state: PiRoutingState | undefined,
  attempt: PiNativeAttempt,
) {
  const login = piAttemptLogin(attempt)
  state?.attemptedOAuth?.set(piTriedLoginKey(login), piRoutingLoginKey(login))
  if (state && attempt.source === 'vault') {
    state.sentVaultLogins ??= new Map()
    state.sentVaultLogins.set(piRoutingLoginKey(login), login)
  }
}

function piRemovedLoginKeys(
  key: string,
  turn: number | undefined,
  requestRemovedLogins?: Set<string>,
) {
  if (turn === undefined) return requestRemovedLogins
  const entry = piRemovedLogins.get(key)
  return entry?.turn === turn ? entry.logins : undefined
}

function piRoutingChoiceWasRemoved(
  choice: RoutingChoice,
  key: string,
  turn: number | undefined,
  requestRemovedLogins?: Set<string>,
) {
  return piRemovedLoginKeys(key, turn, requestRemovedLogins)?.has(
    piRoutingLoginKey({
      accountIdentity: choice.account_id,
      credentialId: choice.credential_id,
    }),
  )
}

// Bound a map by dropping its earliest-inserted keys.
function setBoundedPiRemovals<V>(map: Map<string, V>, key: string, value: V) {
  map.delete(key)
  if (map.size >= MAX_PI_REMOVED_LOGIN_SESSIONS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

// Overlapping turns of one session share its single turn removal entry, so an
// older turn's late write or clear must not discard a newer turn's removals.
// Turns are ordered by their user messages' timestamps. A request without a
// turn never clears or writes a turn's removals, and never sees them.

/** At the start of a turn's request, drop removals from an older turn. */
function clearPiRemovedLoginsBefore(key: string, turn: number | undefined) {
  if (turn === undefined) return
  const entry = piRemovedLogins.get(key)
  if (entry && entry.turn < turn) piRemovedLogins.delete(key)
}

function removePiRoutingLogin(
  key: string,
  turn: number | undefined,
  account: PiRoutingLogin | undefined,
  requestRemovedLogins?: Set<string>,
) {
  if (!account?.accountIdentity) return
  const login = piRoutingLoginKey(account)
  if (turn === undefined) {
    requestRemovedLogins?.add(login)
    return
  }
  let entry = piRemovedLogins.get(key)
  if (entry && turn < entry.turn) return
  if (entry?.turn !== turn) {
    entry = { turn, logins: new Set() }
    setBoundedPiRemovals(piRemovedLogins, key, entry)
  }
  entry.logins.add(login)
}

/** A request served: its chain needs its removals no longer. */
function clearPiRemovedLogins(key: string, turn: number | undefined) {
  if (turn !== undefined && piRemovedLogins.get(key)?.turn === turn)
    piRemovedLogins.delete(key)
}

export function clearPiStickyQuotaRetries(
  storagePath: string,
  sessionId: string,
) {
  stickyQuotaRetries.clear(piQuotaRetryKey(storagePath, sessionId))
}

export function clearPiStickyQuotaRefusals(
  storagePath: string,
  sessionId: string,
) {
  stickyQuotaRefusals.clear(piQuotaRetryKey(storagePath, sessionId))
}
const quotaManagers = new Map<
  string,
  { identityKey: string; manager: QuotaManager }
>()

const PI_SERVICE_CACHE_LIMIT = 16
/**
 * Tests only: replaces the real-time wait between quota usage polls in quota
 * managers created after it is set. Unset, managers keep Core's real timer.
 */
let quotaCallPauseForTest: QuotaManagerOptions['pauseBetweenQuotaCalls']

/** Set or clear the test replacement for the wait between quota usage polls. */
export function __setPiQuotaCallPauseForTest(
  pause: QuotaManagerOptions['pauseBetweenQuotaCalls'],
) {
  quotaCallPauseForTest = pause
}

function setBoundedService<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key)
  map.set(key, value)
  while (map.size > PI_SERVICE_CACHE_LIMIT) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function getPiRoutingServices(
  storagePath: string,
  snapshot: NativeAccountSnapshot,
) {
  const storage = snapshot.policyStorage
  const native = getPiNativeRuntime(storagePath)
  const identityKey = JSON.stringify(
    snapshot.accounts.map((account) => [
      account.id,
      account.accountIdentity,
      account.source,
      account.credentialId,
      account.binding?.rowId,
      account.binding?.credentialEpoch,
    ]),
  )
  const existing = quotaManagers.get(storagePath)
  let quotaManager =
    existing?.identityKey === identityKey ? existing.manager : undefined
  if (!quotaManager) {
    quotaManager = new QuotaManager({
      storage,
      hostPoolPath: () => native.poolPath(),
      pauseBetweenQuotaCalls: quotaCallPauseForTest,
      fetchQuotaSnapshot: async (request, dispatch) => {
        const id = request.kind === 'main' ? 'main' : request.accountId
        if (!id) throw new Error('Native quota request has no account identity')
        return (await native.service()).fetchQuota(
          id,
          fetchPiOAuth,
          undefined,
          dispatch,
          request.purpose,
          request.onPollReply,
        )
      },
    })
    setBoundedService(quotaManagers, storagePath, {
      identityKey,
      manager: quotaManager,
    })
  } else {
    quotaManager.updateStorage(storage)
  }
  const quotas = quotaManager
  const getUsableFallbackAccounts = async (
    current: AccountStorage,
    options: { modelId?: string; afterRefusal?: boolean } = {},
  ) => {
    const snapshot = await native.view()
    const accounts = new Map(
      snapshot.accounts.map((account) => [account.id, account]),
    )
    const usable: OAuthAccount[] = []
    for (const account of current.accounts) {
      const view = accounts.get(account.id)
      if (
        !isOAuthAccount(account) ||
        !nativeAccountCanServe(view) ||
        view?.type !== 'oauth'
      )
        continue
      if (
        isPermanentRefreshError(view.lastRefreshError) ||
        (view.source === 'local' &&
          (view.lastRefreshError?.nextRetryAt ?? 0) > Date.now())
      )
        continue
      const needsProbe =
        view.source !== 'vault' ||
        Boolean(current.quota?.minimumRemaining) ||
        isKillswitchEnabled(current) ||
        quotaWindowHasReset(
          getScopedQuotaWindowForModel(view.quota, options.modelId),
        )
      if (
        needsProbe &&
        // The check of a used-up login ran before or runs beside this request.
        // After a refusal, that login may be the last one left.
        (options.afterRefusal ||
          !native.includedLimitBlocker(view, snapshot, options.modelId)) &&
        quotas.isFallbackStale(
          account.id,
          undefined,
          options.modelId,
          account,
        ) &&
        !quotaBackoffActive(account.lastQuotaRefreshError, Date.now())
      ) {
        try {
          await quotas.refreshFallback(account.id, '', account, 'admission')
        } catch (error) {
          // A transient account error means another writer is still saving
          // this fallback. Rethrow it: swallowing it would leave the fallback
          // without a quota reading, which can exclude it below and send the
          // request through a different account. Other probe errors are
          // ignored.
          if (isNativeTransientAccountError(error)) throw error
        }
      }
      const quota =
        quotas.getFallback(account.id, account)?.quota ?? account.quota
      if (
        (!needsProbe || quotaSnapshotPassesPolicy(quota, current)) &&
        quotaSnapshotPassesModelScope(quota, options.modelId, current)
      )
        usable.push({ ...account, quota })
    }
    return usable
  }
  return { quotaManager, getUsableFallbackAccounts }
}

/** Exercise fallback eligibility without authorizing or sending a request. */
export const __getPiRoutingServicesForTest = getPiRoutingServices

async function getPiStickyRouter(storagePath: string) {
  const native = getPiNativeRuntime(storagePath)
  const { path, vaultSeed } = await native.routingStorage()
  const runtime = await native.service()
  const shared = stickyRouters.get(path) ?? {
    router: new StickySessionRouter({
      path,
      vaultSeed,
      onLockEvent: runtime.onLockEvent,
      relocationGuard: runtime.relocationGuard,
    }),
    owners: new Set<PiNativeRuntime>(),
  }
  const { router, owners } = shared
  if (!owners.has(native)) {
    const registered = native.ownRoutingPublications(router, async () => {
      owners.delete(native)
      if (owners.size) return
      stickyRouters.delete(path)
      await router.close()
    })
    if (!registered) throw new Error('Pi sticky routing runtime is closed')
    owners.add(native)
    stickyRouters.set(path, shared)
  }
  router.setVaultSeed(vaultSeed)
  return router
}

export async function clearPiStickyRoutingSession(
  storagePath: string,
  sessionId: string,
) {
  sessionCacheActivity.forget(sessionId)
  clearPiStickyQuotaRetries(storagePath, sessionId)
  clearPiStickyQuotaRefusals(storagePath, sessionId)
  piRemovedLogins.delete(piQuotaRetryKey(storagePath, sessionId))
  await (await getPiStickyRouter(storagePath)).clear(sessionId)
}

function getPiCacheKeepRegistry() {
  const paths = getCacheKeepRegistryDirectories('pi')
  const { directory } = paths
  if (!cacheKeepRegistry || cacheKeepRegistryDirectory !== directory) {
    cacheKeepRegistry = new CacheKeepSessionRegistry(paths)
    cacheKeepRegistryDirectory = directory
  }
  return cacheKeepRegistry
}

/**
 * Sets the Claude Code headers for a Pi OAuth request to Anthropic, with the
 * betas this body needs. Model requests and CacheKeep prewarms both call it:
 * a prewarm replays a model request's body, and Anthropic needs the same
 * betas to accept it (for example, the effort beta for the empty
 * `role: "system"` effort markers in a Fable 5.1/5.2 body). `leadingBetas` appends
 * adapter-requested feature betas without changing Core's model-beta selection.
 */
function applyPiOAuthRequestHeaders(
  headers: Headers,
  accessToken: string,
  options: {
    body: Record<string, unknown>
    identity: ClaudeCodeIdentity | undefined
    refusalFallbackMode: RefusalFallbackMode
    leadingBetas?: string[]
    requestClass?: 'main' | 'auxiliary'
  },
) {
  const { body } = options
  applyClaudeCodeHeaders(headers, accessToken, {
    body,
    identity: options.identity,
    extraBetas: options.leadingBetas,
    requestClass: options.requestClass,
    refusalFallbackMode: options.refusalFallbackMode,
  })
  // Pi runs on undici, whose default encoding order differs from Claude Code's.
  headers.set('accept-encoding', CLAUDE_CODE_ACCEPT_ENCODING)
  if (body.speed === 'fast')
    headers.set(
      'anthropic-beta',
      mergeAnthropicBetas(headers.get('anthropic-beta'), [FAST_MODE_BETA]),
    )
  return headers
}

function piBillingPayer(attempt: PiNativeAttempt) {
  return {
    credentialId:
      attempt.source === 'vault'
        ? attempt.receipt.credentialId
        : localMessageThreadCredential(attempt.admission.binding),
    accountId: attempt.accountIdentity,
  }
}

const nativePrewarmAttempts = new Map<
  number,
  {
    runtime: ReturnType<typeof getPiNativeRuntime>
    served: PiNativeAttempt
    reported: boolean
  }
>()
const piCacheKeep = new PiCacheKeep(
  {
    billingRequest(target, attempt) {
      const entry = nativePrewarmAttempts.get(attempt.id)
      if (!entry) return undefined
      return {
        ...piBillingPayer(entry.served),
        signIn:
          entry.served.source === 'vault' ? entry.served.signIn : undefined,
        sessionId: target.policyState?.ownerSessionId ?? target.id,
        model: (JSON.parse(target.bodyText) as { model: string }).model,
        requestKind: 'keep_warm',
        chargeBasis: 'subscription_included',
        cache: {
          ttlMs: requestShortestCacheLifetimeMs(target.bodyText),
          warming: { on: true },
        },
      }
    },
    fetchImpl: fetchPiOAuth,
    // A keep-warm is a model request, so it follows the current gateway of
    // the target's own runtime.
    fetchForTarget: (target, attempt) => {
      const storagePath = target.accountStoragePath ?? getPiAccountStoragePath()
      const fetch = createPiOAuthModelFetch(
        () => piClaudeGatewayFromMemory(storagePath),
        getRequestGzipLatch(getRequestGzipLatchPath(storagePath)),
        () =>
          nativePrewarmAttempts
            .get(attempt.id)
            ?.served.assertBackgroundHandoff?.(),
      )
      return fetch
    },
    loadStorage: async () => (await getPiNativeRuntime().view()).policyStorage,
    resolveSettings: resolvePiSettingsFromMemory,
    refusalFallbackMode: () =>
      getPiNativeRuntime().refusalFallbackMode() ??
      DEFAULT_REFUSAL_FALLBACK_MODE,
    onTrackedSessionsChanged: (sessions) =>
      getPiCacheKeepRegistry().publish(sessions),
    prepareHeaders: async (headers, target, attempt) => {
      const runtime = getPiNativeRuntime(
        target.accountStoragePath ?? getPiAccountStoragePath(),
      )
      requirePiOAuthOrigin(target.url, runtime.claudeGateway())
      const id = target.oauthAccountId ?? STICKY_ROUTING_MAIN_ACCOUNT_ID
      const body = JSON.parse(target.bodyText) as Record<string, unknown>
      const served = await runtime.authorize(
        id,
        attempt.signal,
        typeof body.model === 'string' ? body.model : undefined,
        'cachekeep',
      )
      const asserted = target.hostMetadata?.assertedAccountIdentity
      if (
        !target.oauthAccountIdentity ||
        !sameAccount(target.oauthAccountIdentity, served.accountIdentity) ||
        target.hostMetadata?.credentialId !==
          piBillingPayer(served).credentialId ||
        (typeof asserted === 'string' &&
          (served.source !== 'vault' ||
            !served.receipt.assertedAccountIdentity ||
            !sameAccount(asserted, served.receipt.assertedAccountIdentity)))
      )
        throw new NativeAccountRefusal('credential-changed')
      const identity = getClaudeCodeIdentityForVerifiedAccount(
        served.accountIdentity,
        personUuidOf(served.accountIdentity) as ProviderAccountUuid,
      )
      headers.delete('anthropic-beta')
      applyPiOAuthRequestHeaders(headers, piAttemptAccessToken(served), {
        body,
        identity,
        leadingBetas: [CACHE_KEEP_EXTENDED_TTL_BETA],
        refusalFallbackMode:
          attempt.refusalFallbackMode ?? DEFAULT_REFUSAL_FALLBACK_MODE,
      })
      nativePrewarmAttempts.set(attempt.id, {
        runtime,
        served,
        reported: false,
      })
      return headers
    },
    retryOnUnauthorized: async ({ target, headers, attempt }) => {
      const entry = nativePrewarmAttempts.get(attempt.id)
      if (!entry) return undefined
      await entry.runtime.report(entry.served, 401, 'direct').catch(() => {
        logger.warn(
          'native-auth',
          'Pi CacheKeep auth-failure report unavailable',
        )
      })
      entry.reported = true
      const retryBody = JSON.parse(target.bodyText) as Record<string, unknown>
      const rotated = await entry.runtime
        .retry(
          target.oauthAccountId ?? STICKY_ROUTING_MAIN_ACCOUNT_ID,
          entry.served,
          attempt.signal,
          typeof retryBody.model === 'string' ? retryBody.model : undefined,
        )
        .catch(() => undefined)
      if (!rotated) return undefined
      const rotatedHeaders = new Headers(headers)
      rotatedHeaders.set(
        'authorization',
        `Bearer ${piAttemptAccessToken(rotated)}`,
      )
      nativePrewarmAttempts.set(attempt.id, {
        runtime: entry.runtime,
        served: rotated,
        reported: false,
      })
      return rotatedHeaders
    },
    onResponseHeaders: ({ attempt, status, headers, bodyText }) => {
      const entry = nativePrewarmAttempts.get(attempt.id)
      if (entry) {
        const { model } = JSON.parse(bodyText)
        if (typeof model === 'string')
          entry.runtime.observeWarmReply(entry.served, model, status, headers)
      }
    },
    onResponse: async ({ target, attempt, status, receivedAt, bodyText }) => {
      const entry = nativePrewarmAttempts.get(attempt.id)
      if (
        entry &&
        status >= 200 &&
        status < 300 &&
        !attempt.signal?.aborted &&
        cacheKeepManager.isCurrentTarget(target)
      )
        sessionCacheActivity.recordPrewarm(
          target.id,
          target.oauthAccountId ?? STICKY_ROUTING_MAIN_ACCOUNT_ID,
          receivedAt,
          requestCacheLifetimeMs(bodyText),
        )
      if (entry && status === 401 && !entry.reported)
        await entry.runtime.report(entry.served, status, 'direct').catch(() => {
          logger.warn(
            'native-auth',
            'Pi CacheKeep auth-failure report unavailable',
          )
        })
    },
    onComplete: ({ attempt }) => {
      nativePrewarmAttempts.delete(attempt.id)
    },
  },
  {
    storageId: async (storagePath) =>
      (
        await resolveNativePoolPaths(
          storagePath,
          undefined,
          LEGACY_STATE_LAYOUT,
        )
      ).storageId,
    read: (storagePath) => getPiNativeRuntime(storagePath).view(),
    routing: (storagePath, modelId) => {
      const snapshot = peekPiNativeSnapshot(storagePath)
      return {
        snapshot,
        usedUpAccountIds:
          snapshot &&
          getPiNativeRuntime(storagePath).usedUpAccounts(snapshot, modelId),
        router: snapshot?.routingPath
          ? stickyRouters.get(snapshot.routingPath)?.router
          : undefined,
      }
    },
  },
)
const cacheKeepManager = piCacheKeep.manager
const thinkingStore = new RecoveryThinkingStore()
function createPiRefusalRounds() {
  return new RefusalFallbackRoundEngine(observePiRefusalRound, {
    thinkingStore,
    cacheKeep: cacheKeepManager,
  })
}
let rounds = createPiRefusalRounds()

export function startPiCacheKeepSession(
  storagePath: string,
  sessionId: string,
) {
  return piCacheKeep.startSession(storagePath, sessionId)
}

export async function stopPiCacheKeep() {
  await piCacheKeep.stop()
  await getPiCacheKeepRegistry().dispose()
  // Pi can exit before the store's delayed write runs. Save the digests before
  // a resumed session can replay a turn containing both models' thinking.
  await thinkingStore.close()
  // Pi may reload the extension in the same process. Discard its old rounds
  // without deleting the saved thinking of sessions the user can still resume.
  rounds = createPiRefusalRounds()
}

export async function getPiTrackedCacheKeepSessions() {
  return getPiCacheKeepRegistry().list(cacheKeepManager.trackedSessions())
}

/** Call prewarmNow directly to exercise its provider request without clock or timer mocks. */
export async function __prewarmPiCacheKeepForTest(
  input: Parameters<CacheKeepManager['prewarmNow']>[0],
) {
  // Synthetic one-off warms have no tracked target. Bind those fixtures to
  // the current credential unless the test supplied a previously captured one.
  const native = getPiNativeRuntime(
    input.accountStoragePath ?? getPiAccountStoragePath(),
  )
  const view = !input.hostMetadata
    ? await native.view().catch(() => undefined)
    : undefined
  const account = view?.accounts.find(
    ({ id }) => id === (input.oauthAccountId ?? STICKY_ROUTING_MAIN_ACCOUNT_ID),
  )
  return cacheKeepManager.prewarmNow({
    ...input,
    hostMetadata: input.hostMetadata ?? {
      credentialId: piCredentialId(account),
    },
  })
}

function mapStopReason(reason: string | null | undefined): StopReason {
  switch (reason) {
    case 'end_turn':
    case 'pause_turn':
    case 'stop_sequence':
      return 'stop'
    case 'max_tokens':
      return 'length'
    case 'tool_use':
      return 'toolUse'
    default:
      return 'error'
  }
}

function safeStopLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return /^[a-z0-9_]{1,40}$/.exec(value)?.[0] === value ? value : undefined
}

function createOutput(model: Model<Api>): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  }
}

type AnthropicEvent = {
  type?: string
  index?: number
  content_block?: Record<string, unknown>
  delta?: Record<string, unknown>
  error?: Record<string, unknown>
  message?: { id?: string; usage?: Record<string, number> }
  usage?: Record<string, number>
}

type Block = (
  | TextContent
  | ThinkingContent
  | (ToolCall & { partialJson?: string })
) & {
  index?: number
}

type AnthropicStreamUsage = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  cache_creation?: { ephemeral_1h_input_tokens?: number }
}

function updateUsage(
  model: Model<Api>,
  output: AssistantMessage,
  usage?: AnthropicStreamUsage,
) {
  if (!usage) return
  output.usage.input = usage.input_tokens ?? output.usage.input
  output.usage.output = usage.output_tokens ?? output.usage.output
  output.usage.cacheRead =
    usage.cache_read_input_tokens ?? output.usage.cacheRead
  output.usage.cacheWrite =
    usage.cache_creation_input_tokens ?? output.usage.cacheWrite
  // Pi prices `cacheWrite1h` (a subset of `cacheWrite`) at the one-hour rate;
  // without it every cache write is priced as a five-minute write.
  const longWrite = usage.cache_creation?.ephemeral_1h_input_tokens
  if (typeof longWrite === 'number') output.usage.cacheWrite1h = longWrite
  output.usage.totalTokens =
    output.usage.input +
    output.usage.output +
    output.usage.cacheRead +
    output.usage.cacheWrite
  calculateCost(model, output.usage)
}

export function buildExplicitBaseMessagesUrl(baseURL: string) {
  const url = new URL(baseURL)
  const basePath = url.pathname.replace(/\/$/, '')
  // A route can already name the messages resource rather than a base path.
  url.pathname = /\/v\d[^/]*\/messages$/.test(basePath)
    ? basePath
    : '/v1/messages'
  applyAnthropicApiBaseUrl(url, baseURL)
  url.searchParams.set('beta', 'true')
  return url
}

export function configureApiRouteHeaders(
  account: ApiKeyAccount,
  fastMode: boolean,
) {
  const headers = new Headers()
  headers.set('accept', 'application/json')
  headers.set('content-type', 'application/json')
  headers.set('anthropic-version', '2023-06-01')
  headers.set('anthropic-beta', mergeAnthropicBetas(null, []))
  if (account.authHeader === 'x-api-key') {
    headers.set('x-api-key', account.apiKey ?? '')
  } else {
    headers.set('authorization', `Bearer ${account.apiKey ?? ''}`)
  }
  if (fastMode) {
    headers.set(
      'anthropic-beta',
      mergeAnthropicBetas(headers.get('anthropic-beta'), [FAST_MODE_BETA]),
    )
  }
  applyCustomHeaders(headers)
  return headers
}

export async function* parseSse(
  response: Response,
  completion?: ReturnType<typeof createAnthropicStreamCompletion>,
): AsyncGenerator<AnthropicEvent> {
  if (!response.body) {
    completion?.end()
    return
  }
  const dumpObserver = dumpResponseObservers.get(response)
  let cacheDiagnosticsObserver = cacheDiagnosticsObservers.get(response)
  const reader = response.body.getReader()
  // Core's byte framer ends frames at blank lines with CRLF, LF or CR line
  // endings and keeps a multibyte character split across reads in one frame,
  // so each frame is decoded once, whole. A frame without its closing blank
  // line at end of stream is incomplete and dispatches nothing, as in
  // EventSource.
  const framer = createSseFramer()
  // Only the stream's first frame may drop a leading byte-order mark.
  let streamStart = true

  try {
    while (true) {
      const { done, value } = await (completion?.read(reader) ?? reader.read())
      if (done) {
        completion?.end()
        break
      }
      completion?.push(value)
      for (const frame of framer.push(value)) {
        const data = parseSseFrame(decodeSseFrame(frame, { streamStart })).data
        streamStart = false
        if (!data || data === '[DONE]') continue
        const event = JSON.parse(data) as AnthropicEvent
        dumpObserver?.observe(event)
        if (event.type === 'message_start' && cacheDiagnosticsObserver) {
          const observe = cacheDiagnosticsObserver
          cacheDiagnosticsObserver = undefined
          void observe(event.message).catch(() => {})
        }
        yield event
      }
    }
  } catch (error) {
    dumpObserver?.fail()
    throw error
  } finally {
    // Only the lock is released when the consumer stops early: cancelling the
    // body on abandonment is the consumer's decision, not the parser's.
    reader.releaseLock()
    await dumpObserver?.finish()
  }
}

function observePiFallbackAttempt(
  response: Response,
  dump: DumpHandle | null,
  onComplete: (usage: Record<string, number>) => void | Promise<void>,
) {
  const observer = dump && createDumpResponseObserver(dump, response.status)
  const initialDump = dump
    ? dumpResponseArtifact(dump, {
        status: response.status,
        message: null,
        complete: false,
      })
    : undefined
  if (!response.ok || !response.body) return response
  const reader = response.body.getReader()
  const framer = createSseFramer()
  let stopReason: string | undefined
  let streamStart = true
  let failed = false
  let usage: Record<string, number> = {}
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (initialDump) await initialDump
          const next = await reader.read()
          if (next.done) {
            controller.close()
            reader.releaseLock()
            await observer?.finish()
            return
          }
          for (const frame of framer.push(next.value)) {
            const data = parseSseFrame(
              decodeSseFrame(frame, { streamStart }),
            ).data
            streamStart = false
            if (!data || data === '[DONE]') continue
            try {
              const event = JSON.parse(data) as AnthropicEvent
              if (event.type === 'message_start')
                usage = { ...event.message?.usage }
              if (event.type === 'message_delta')
                Object.assign(usage, event.usage)
              if (event.type === 'message_delta')
                stopReason = String(event.delta?.stop_reason ?? '')
              if (event.type === 'error') failed = true
              observer?.observe(event)
              if (event.type === 'message_stop') {
                if (
                  !failed &&
                  stopReason &&
                  mapStopReason(stopReason) !== 'error'
                )
                  await onComplete(usage)
                await observer?.finish()
              }
            } catch {
              failed = true
            }
          }
          controller.enqueue(next.value)
        } catch (error) {
          observer?.fail()
          await observer?.finish()
          reader.releaseLock()
          controller.error(error)
        }
      },
      async cancel(reason) {
        if (initialDump) await initialDump
        await observer?.finish()
        try {
          await reader.cancel(reason)
        } finally {
          reader.releaseLock()
        }
      },
    },
    { highWaterMark: 0 },
  )
  return copyStreamResponseTiming(
    response,
    new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
  )
}

function buildPiPrimeBody(identity?: ClaudeCodeIdentity) {
  const prime = buildPrimeRequestBody()
  const body: Record<string, unknown> = {
    ...prime,
    system: [
      {
        type: 'text',
        text: buildBillingHeaderValue(
          prime.messages,
          undefined,
          CLAUDE_CODE_ENTRYPOINT,
        ),
      },
      { type: 'text', text: CLAUDE_CODE_IDENTITY },
      { type: 'text', text: prime.system },
    ],
  }
  if (identity) applyClaudeCodeMetadata(body, identity)
  return {
    body,
    bodyText: JSON.stringify(orderClaudeCodeBody(body, { isOAuth: true })),
    sentBody: undefined,
    toolNames: new Map<string, string>(),
    cacheTtlMs: 0,
  }
}

/** Prime uses the model transport without a conversation, thread or cache target. */
export function sendPiPrimeRequest(options: PiPrimeSendOptions) {
  return sendAnthropicRequest(
    {
      model: {
        id: buildPrimeRequestBody().model,
        name: 'Prime',
        api: 'anthropic-messages',
        provider: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 1,
      },
      context: { messages: [] },
      storagePath: options.storagePath,
      oauthAccountId: options.accountId,
      streamOptions: { signal: options.signal },
      route: 'prime',
      prime: options,
    },
    { native: options.native, fetch: options.fetch },
  )
}

registerPiPrimeSender(sendPiPrimeRequest)

class PiVaultLoginRefusal extends NativeCustodyError {
  constructor(
    readonly routeId: string,
    code: NativeVaultLoginRefusalCode,
  ) {
    super(code)
  }
}

async function sendAnthropicRequest(
  input: Omit<
    Parameters<typeof sendAnthropicRequestAttempt>[0],
    'hostRequestId'
  > & { hostRequestId?: string },
  deps: Parameters<typeof sendAnthropicRequestAttempt>[1] = {},
): Promise<Response> {
  const options = {
    ...input,
    hostRequestId: input.hostRequestId ?? randomUUID(),
  }
  const forkHead = piForkHeadSession(options.streamOptions)
  const inherited = forkHead ? undefined : currentCacheKeepRealTurn()
  let turn = inherited
  try {
    if (
      !turn &&
      !forkHead &&
      !options.prime &&
      !piRoundSideRequest(
        options.streamOptions,
        options.storagePath,
        options.requestOrigin,
      ) &&
      options.streamOptions?.sessionId
    ) {
      const sessionId = options.streamOptions.sessionId
      const deferWarmExclusion = rounds.hasRound(sessionId)
      turn = deps.cacheKeep
        ? deps.cacheKeep.beginRealTurn(sessionId, { deferWarmExclusion })
        : piCacheKeep.requestTurn(sessionId, deferWarmExclusion)
    }
  } catch {}
  try {
    return await withCacheKeepRealTurn(turn, async () => {
      for (;;) {
        try {
          return await sendAnthropicRequestAttempt(options, deps)
        } catch (error) {
          if (
            !forkHead &&
            !options.laneStart &&
            !isPiSdkWarm(options.streamOptions) &&
            error instanceof NativeCustodyError &&
            isNativeVaultLoginRefusal(error.code)
          )
            throw new PiVaultLoginRefusal(
              options.oauthAccountId ?? 'main',
              error.code,
            )
          if (error !== replanPiRound) throw error
        }
      }
    })
  } finally {
    // An accepted routing hold belongs to this one host attempt, replans
    // included. It is spent when the attempt ends, so no later send can use it.
    if (options.routingHoldAdmission) options.routingHoldAdmission.used = true
    if (!inherited) piCacheKeep.finishTurn(turn)
  }
}

async function sendAnthropicRequestAttempt(
  options: {
    model: Model<Api>
    hostedOutputLimit?: number
    context: Context
    hostRequestId: string
    streamOptions?: SimpleStreamOptions
    requestOrigin?: 'agent-loop' | 'direct'
    laneStart?: boolean
    apiAccount?: NativeAccountView
    storagePath: string
    oauthAccountId?: string
    routingChoice?: RoutingChoice
    routingHoldAdmission?: { used: boolean }
    routingRelay?: ReturnType<typeof createRoutingRelay>
    routingState?: PiRoutingState
    now?: () => number
    onStoredRoutingScope?: (scope: OAuthQuotaSnapshot['scoped']) => void
    onResponseLogin?: (
      login: PiRoutingLogin,
      times: { startedAtMs?: number; observedAtMs: number },
    ) => void
    requestRemovedLogins?: Set<string>
    expectedAccountIdentity?: string
    expectedCredentialId?: string
    route?: string
    effortTransitions?: readonly PiEffortTransition[]
    onResolvedToolNames?: (toolNames: ReadonlyMap<string, string>) => void
    onForkEffortApplied?: (effort: PiForkEffortHint | undefined) => void
    onThreadPrepared?: (fail: () => void) => void
    onCacheUsageRecorder?: (
      record: (usage?: Record<string, number>) => void,
    ) => void
    onServingModel?: (model: string | undefined, responseId?: string) => void
    prime?: Pick<
      PiPrimeSendOptions,
      'checkAccount' | 'beforeSend' | 'onServed' | 'onDispatched'
    >
  },
  deps: {
    fetch?: typeof fetch
    cacheKeep?: CacheKeepManager
    native?: PiNativeRuntime
  } = {},
): Promise<Response> {
  // Relay callbacks may run outside the request's async context. Keep the
  // request-owned lease with the callback rather than looking it up later.
  const realTurn = currentCacheKeepRealTurn()
  options.onCacheUsageRecorder?.(() => {})
  options.onServingModel?.(undefined)
  assertHostAuthorityStable()
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const fetchResponse = async (
    input: Parameters<typeof fetch>[0],
    init: Parameters<typeof fetch>[1],
  ) => {
    return fetchPiStreamResponse(input, init, fetchImpl)
  }
  const keep = deps.cacheKeep ?? cacheKeepManager
  const roundEngine = rounds
  const realSession = options.streamOptions?.sessionId
  const retryKey =
    realSession && piQuotaRetryKey(options.storagePath, realSession)
  const removalTurn = piRemovalTurn(options.context)
  const removedLogin = (account: PiRoutingLogin) =>
    options.routingState?.overageRefused?.has(piTriedLoginKey(account)) ||
    (retryKey &&
      hasSharedRouting() &&
      piRemovedLoginKeys(
        retryKey,
        removalTurn,
        options.requestRemovedLogins,
      )?.has(piRoutingLoginKey(account)))
  const attemptWasRemoved = (attempt: PiNativeAttempt) =>
    removedLogin(piAttemptLogin(attempt))
  const checkRemovedLogin = (attempt: PiNativeAttempt) => {
    if (attemptWasRemoved(attempt))
      throw new Error('The selected OAuth login was removed for this turn.')
  }
  const forkHead = piForkHeadSession(options.streamOptions)
  const primary =
    !options.prime && !forkHead
      ? piPrimarySession(
          options.storagePath,
          options.streamOptions,
          options.requestOrigin,
        )
      : undefined
  const turn =
    options.laneStart || primary?.turn?.synthetic ? undefined : primary?.turn
  const beginBillingLineage = () => {
    if (!primary || !turn) return undefined
    turn.promptId ??= randomUUID()
    primary.sent += 1
    return {
      promptId: turn.promptId,
      previousRequestId: primary.previousRequestId,
      sequence: primary.sent,
    }
  }
  let lineage = options.apiAccount ? undefined : beginBillingLineage()
  const observeRequestId = (headers: Headers) => {
    if (
      !lineage ||
      !primary ||
      !realSession ||
      primarySessions.get(realSession) !== primary ||
      lineage.sequence < primary.committed
    )
      return
    const id = headers.get('request-id') ?? headers.get('x-request-id')
    if (!id || !isValidAnthropicRequestId(id)) return
    primary.committed = lineage.sequence
    primary.previousRequestId = id
  }
  const diagnosticsSession =
    realSession &&
    !options.apiAccount &&
    !options.prime &&
    !forkHead &&
    options.streamOptions?.maxTokens !== 1
      ? {
          id: realSession,
          token: cacheDiagnosticsSession(realSession),
          previous: cacheDiagnostics.previousFor(realSession),
        }
      : undefined
  if (!options.prime && !forkHead && realSession) {
    if ((options.apiAccount && !primary) || !options.storagePath) {
      try {
        realTurn?.finish()
      } catch {}
    }
  }
  const native = deps.native ?? getPiNativeRuntime(options.storagePath)
  let dumpHandle: DumpHandle | null = null
  // Capture the serving service while authorization is open. Shutdown rejects
  // new serving work immediately but drains writes for already-served attempts.
  const servingRuntime = await native.service()
  const snapshot = await native.view(
    options.streamOptions?.signal,
    options.model.id,
  )
  const storage = snapshot.policyStorage
  const mode = snapshot.refusalFallbackMode ?? DEFAULT_REFUSAL_FALLBACK_MODE
  setDumpEnabled(isDumpPersistentlyEnabled(storage))
  const sdkWarm = isPiSdkWarm(options.streamOptions)
  // The SDK's one-token cache warm is background work, just like Prime.
  const oauthIntent =
    options.prime || options.laneStart || sdkWarm ? 'background' : 'foreground'
  const timingRequestId =
    !options.apiAccount && oauthIntent === 'foreground' && shouldEmit('debug')
      ? (options.hostRequestId ?? randomUUID())
      : undefined
  const routeId = options.oauthAccountId ?? STICKY_ROUTING_MAIN_ACCOUNT_ID
  const selected = snapshot.accounts.find((account) => account.id === routeId)
  if (!options.apiAccount && selected && removedLogin(selected))
    throw new Error('The selected OAuth login was removed for this turn.')
  let verifiedUuid = options.apiAccount ? undefined : selected?.accountIdentity
  let verifiedCredentialId = options.apiAccount
    ? undefined
    : piCredentialId(selected)
  if (
    (options.expectedAccountIdentity &&
      (!verifiedUuid ||
        !sameAccount(options.expectedAccountIdentity, verifiedUuid))) ||
    (options.expectedCredentialId !== undefined &&
      options.expectedCredentialId !== verifiedCredentialId)
  )
    throw new Error('The selected OAuth account changed while waiting.')
  if (!options.apiAccount && (!verifiedUuid || !verifiedCredentialId)) {
    if (selected?.source === 'vault')
      throw new Error('Pi vault route identity is unasserted')
    // Validation can learn the UUID of an account that has no verified identity.
    // Pin the account and credential before the model send authorizes again.
    const admission = await native.authorize(
      routeId,
      options.streamOptions?.signal,
      options.model.id,
      oauthIntent,
      options.routingChoice,
    )
    if (verifiedUuid && !sameAccount(verifiedUuid, admission.accountIdentity))
      throw new Error('The selected OAuth account changed while waiting.')
    verifiedUuid = admission.accountIdentity
    verifiedCredentialId = piBillingPayer(admission).credentialId
  }
  let nextAttempt: PiNativeAttempt | undefined
  let physicalModel = options.model.id
  const streamTiming = (model = physicalModel) =>
    timingRequestId
      ? {
          requestId: timingRequestId,
          sessionId: options.streamOptions?.sessionId,
          model,
        }
      : undefined
  const identity = verifiedUuid
    ? getClaudeCodeIdentityForVerifiedAccount(
        verifiedUuid,
        personUuidOf(verifiedUuid) as ProviderAccountUuid,
      )
    : undefined
  // Pi's per-request `cacheRetention: 'long'` asks for the provider's longest
  // retention (Anthropic's one-hour TTL), as Pi's own Anthropic provider
  // honours it; the account setting still enables it for all requests. Cache
  // activity below follows the final serialized body, since hooks can edit TTLs.
  const oneHourCache =
    isCache1hPersistentlyEnabled(storage) ||
    options.streamOptions?.cacheRetention === 'long'
  const forkBase = forkHead
    ? piForkEffortSnapshots.match(forkHead, options.context)
    : undefined
  const {
    body,
    bodyText: builtBodyText,
    sentBody,
    toolNames,
    cacheTtlMs,
    ...built
  } = options.prime
    ? buildPiPrimeBody(identity)
    : await buildAnthropicRequest(
        options.model.id,
        options.context,
        options.streamOptions,
        {
          enabled: oneHourCache,
          mode: getCache1hPersistentMode(storage),
        },
        isFastModePersistentlyEnabled(storage),
        identity,
        {
          modelLimits: options.model,
          hostedOutputLimit: options.hostedOutputLimit,
          apiKey: !!options.apiAccount,
          apiKeyModelCompat: options.model
            .compat as Model<'anthropic-messages'>['compat'],
          laneStart: options.laneStart,
          deferSigning: true,
          billingLineage: lineage,
          ...(diagnosticsSession && {
            cacheDiagnosticsPreviousMessageId:
              diagnosticsSession.previous?.messageId ?? null,
          }),
          forkBaseMessageCount: forkBase?.messageCount,
          // API-key routes send no effort history, so no fork hint either.
          forkEffort: options.apiAccount
            ? undefined
            : piForkEffortHint(options.streamOptions),
          effortTransitions: options.apiAccount
            ? []
            : forkBase
              ? forkBase.transitions
              : options.effortTransitions,
          turnEndNote: storage.turnEndNote,
          thinkingPrefixMismatchBehavior: options.apiAccount
            ? 'account-default'
            : getThinkingPrefixMismatchBehavior(storage),
          ...(options.streamOptions?.onPayload && {
            onPayload: (payload: unknown) =>
              forkHead
                ? raceWithSignal(options.streamOptions?.signal, async () =>
                    options.streamOptions?.onPayload?.(payload, options.model),
                  )
                : options.streamOptions?.onPayload?.(payload, options.model),
          }),
        },
      )
  if (!options.prime && !forkHead && realSession && !options.apiAccount)
    piForkEffortSnapshots.record(
      realSession,
      options.context,
      options.effortTransitions,
    )
  const bodyMode = options.apiAccount ? 'off' : mode
  const sanitized = sanitizeClaudeCodeRequestBody(body, bodyMode)
  if (typeof body.model === 'string') physicalModel = body.model
  const serverSideFallbackSent =
    bodyMode === 'server' && applyServerSideFallbackToBody(body, true).enabled
  options.onResolvedToolNames?.(toolNames)
  options.onForkEffortApplied?.(
    'forkEffortApplied' in built ? built.forkEffortApplied : undefined,
  )
  const fastMode = body.speed === 'fast'
  const headers = options.apiAccount
    ? new Headers()
    : applyPiOAuthRequestHeaders(new Headers(), '', {
        body,
        identity,
        refusalFallbackMode: mode,
        ...(options.prime && { requestClass: 'auxiliary' }),
      })
  const sourceBodyText =
    sanitized || bodyMode === 'server'
      ? JSON.stringify(
          options.apiAccount
            ? body
            : orderClaudeCodeBody(body, { isOAuth: !!identity }),
        )
      : builtBodyText
  let bodyText = sourceBodyText
  let wireBodyText = sourceBodyText
  const relayAffinity = options.streamOptions?.sessionId ?? null
  let refusalSelection = options.routingState?.refusalSelection
  const refusalAttempts = new WeakMap<
    PiNativeAttempt,
    StickyQuotaRefusalObservation
  >()
  const clock = () => options.now?.() ?? Date.now()
  // Each physical send of an attempt replaces the one before it: the
  // uncompressed resend of a rejected gzip body leaves later than the first.
  const physicalSends = new WeakMap<
    PiNativeAttempt,
    { startedAtMs: number; respondedAtMs?: number }
  >()
  const markStarted = (attempt: PiNativeAttempt) => {
    physicalSends.set(attempt, { startedAtMs: clock() })
  }
  const markResponded = (attempt: PiNativeAttempt) => {
    const sent = physicalSends.get(attempt)
    if (sent) sent.respondedAtMs ??= clock()
  }
  // Routing knows a local login as `local`, not by the billing credential.
  const routingChoiceFor = (attempt: PiNativeAttempt) => {
    const choice = options.routingChoice
    return choice && routingChoiceMatches(choice, piAttemptLogin(attempt))
      ? choice
      : undefined
  }
  const observeResponseHeaders = (
    attempt: PiNativeAttempt,
    responseHeaders: Headers,
    status: number,
    sentModel = physicalModel,
    upstreamConfirmed = true,
    alreadyRecorded = false,
    finalQuotaEvidence = false,
  ) => {
    const sent = physicalSends.get(attempt)
    const observedAtMs = sent?.respondedAtMs ?? clock()
    // The logical route can be rebound after placement. Attribute the result
    // to the credential that actually got an upstream response.
    if (upstreamConfirmed) {
      const login = piAttemptLogin(attempt)
      options.onResponseLogin?.(login, {
        startedAtMs: sent?.startedAtMs,
        observedAtMs,
      })
      const scope = refusalAttempts.get(attempt)
      if (
        options.routingState?.trackStickyRefusals &&
        scope &&
        login.accountIdentity &&
        !options.streamOptions?.signal?.aborted &&
        !(status === 429 && attempt.extraUsage)
      ) {
        const at = options.now?.() ?? Date.now()
        if (status === 429 && !finalQuotaEvidence) {
          options.routingState.pendingStickyRefusal = {
            scope,
            headers: responseHeaders,
            at,
          }
        } else {
          if (status >= 200 && status < 300)
            options.routingState.pendingStickyRefusal = undefined
          stickyQuotaRefusals.observe(
            scope,
            status,
            responseHeaders,
            selected?.accountIdentity === login.accountIdentity
              ? selected.quota
              : undefined,
            undefined,
            at,
          )
        }
      }
    }
    if (upstreamConfirmed && status === 429 && attempt.extraUsage)
      options.routingState?.overageRefused?.set(
        piTriedLoginKey(piAttemptLogin(attempt)),
        passedLimitWindow(
          attempt.extraUsage,
          attempt.extraUsageQuota,
          sentModel,
        ),
      )
    if (upstreamConfirmed && !alreadyRecorded)
      native.observeConfirmedResponse(
        attempt,
        sentModel,
        status,
        responseHeaders,
        sent?.startedAtMs,
      )
    native.observeQuotaHeaders(attempt, responseHeaders, servingRuntime)
    if (options.prime || !relayAffinity) return
    if (
      options.routingRelay &&
      !options.routingRelay.shouldReport(relayAffinity)
    )
      return
    const payer = piBillingPayer(attempt)
    const question = routingChoiceFor(attempt)?.question
    const reportQuota = () =>
      selected?.accountIdentity === payer.accountId ? selected.quota : undefined
    if (status === 429) options.onStoredRoutingScope?.(reportQuota()?.scoped)
    reportRoutingResponse(
      relayAffinity,
      { accountIdentity: payer.accountId, credentialId: payer.credentialId },
      responseHeaders,
      status,
      sentModel,
      status < 400,
      async () => reportQuota(),
      undefined,
      sent && {
        ...routingSend(question, sentModel, sent.startedAtMs),
        observedAtMs,
      },
    )
  }
  const billingForBody = (
    attempt?: PiNativeAttempt,
    apiSubject?: NativeApiSubject,
    sentBody = wireBodyText,
    sentModel = physicalModel,
    after?: () => Promise<void> | undefined,
    refusalBilling?: AnthropicBillingRequest['refusalBilling'],
    cacheChain?: CacheChain,
  ): AnthropicBillingRequest | undefined => {
    // Prime (the five-hour window starter) has no session transcript, and
    // Thalamus bills a fork's answer itself from the answer's usage, so
    // neither request may emit a session billing report here.
    if (
      options.prime ||
      forkHead ||
      !relayAffinity ||
      (!attempt && !apiSubject)
    )
      return undefined
    const credentialId = attempt
      ? piBillingPayer(attempt).credentialId
      : apiSubject?.credentialFingerprint
    if (!credentialId) return undefined
    const ttlMs = requestShortestCacheLifetimeMs(sentBody)
    const sessionId = relayAffinity
    return {
      ...(attempt ? piBillingPayer(attempt) : { credentialId }),
      signIn: attempt?.source === 'vault' ? attempt.signIn : undefined,
      sessionId,
      model: sentModel,
      requestKind: options.requestOrigin === 'direct' ? 'generate' : 'primary',
      chargeBasis: options.apiAccount ? 'metered_api' : 'subscription_included',
      ...(attempt &&
        routingChoiceFor(attempt)?.paidCredits === true && {
          paidCredits: true,
        }),
      cacheChain,
      ...(serverSideFallbackSent && {
        serverFallbackBilling: {
          hostRequestId: options.hostRequestId,
          requestedModel,
          sentModel,
        },
      }),
      refusalBilling,
      ...(ttlMs > 0 ? { cache: { ttlMs } } : {}),
      // Only the accepted report waits for a round template publication;
      // the stream itself never waits.
      cacheWarmingAfter: after,
      cacheWarming: () => {
        if (options.apiAccount) return { on: false }
        if (!attempt || cacheTracking.get(attempt) !== 'settled')
          return undefined
        return keep.warming(sessionId)
      },
    }
  }
  const billingInput = async (...args: Parameters<typeof billingForBody>) => {
    args[2] = await withoutFallbackCredit(args[2] ?? wireBodyText)
    return billingForBody(...args)
  }
  let input = options.apiAccount
    ? new URL('https://api.anthropic.com/v1/messages')
    : buildPiOAuthMessagesUrl(options.model.baseUrl)
  // The user's gateway from their own settings file takes OAuth model
  // requests, Prime included. It is read once, so the relay, thread, gzip and
  // URL choices below agree. `input` stays the Anthropic URL for CacheKeep,
  // which applies the gateway current at each warm.
  const configuredGateway = options.apiAccount
    ? undefined
    : servingRuntime.getClaudeGateway?.()
  const gatewayUrl = configuredGateway
    ? claudeGatewayModelUrl(input, configuredGateway)
    : undefined
  const gateway = gatewayUrl ? configuredGateway : undefined
  const init: RequestInit = {
    method: 'POST',
    headers,
    body: bodyText,
    signal: options.streamOptions?.signal,
    ...(!options.apiAccount && { redirect: 'error' as const }),
  }
  const cacheAccepted = new Set<PiNativeAttempt>()
  const cacheTracking = new Map<PiNativeAttempt, 'pending' | 'settled'>()
  const recordCacheAcceptance = (appliedTtl: number, at: number) => {
    const localTtl =
      readSessionCachePolicy(relayAffinity, true)?.ttl !== undefined
        ? appliedTtl
        : cacheTtlMs || PROMPT_CACHE_DEFAULT_TTL_MS
    if (relayAffinity) {
      sessionCacheActivity.record(relayAffinity, routeId, localTtl)
      reportSessionCacheTouch(relayAffinity, {
        at,
        ttlMs: appliedTtl,
        source: 'response',
      })
    }
    return localTtl
  }
  const trackAcceptedRequest = async (
    attempt: PiNativeAttempt,
    sentBody = wireBodyText,
    template = bodyText,
    isFresh = () => true,
    finalUsage?: Record<string, number>,
    prepare?: (bodyText: string) => Promise<string>,
  ) => {
    if (options.prime || options.apiAccount || init.signal?.aborted) return
    if (cacheAccepted.has(attempt)) return
    cacheAccepted.add(attempt)
    const at = Date.now()
    const cleanTemplate = prepare
      ? template
      : await withoutFallbackCredit(template)
    const cleanSentBody =
      template === sentBody
        ? cleanTemplate
        : await withoutFallbackCredit(sentBody)
    if (init.signal?.aborted || !isFresh()) return
    const appliedTtl = requestCacheLifetimeMs(cleanSentBody)
    if (forkHead) {
      sessionCacheActivity.record(forkHead, routeId, appliedTtl)
      return
    }
    const localTtl = recordCacheAcceptance(appliedTtl, at)
    const target: Parameters<CacheKeepManager['track']>[0] = {
      sessionId: relayAffinity,
      url: input.toString(),
      headers,
      bodyText: cleanTemplate,
      storage,
      cacheMode: isCacheKeepHybridActive(storage) ? 'hybrid' : 'disabled',
      ttlMs: localTtl,
      oauthAccountId: routeId,
      oauthAccountIdentity: verifiedUuid,
      hostMetadata: {
        credentialId: piBillingPayer(attempt).credentialId,
        ...(attempt.source === 'vault' && {
          assertedAccountIdentity: attempt.receipt.assertedAccountIdentity,
        }),
      },
      accountStoragePath: options.storagePath,
    }
    const activeTurn = realTurn?.active ? realTurn : undefined
    let usageBody = cleanTemplate
    const prepareTemplate =
      prepare &&
      (async (text: string) => {
        usageBody = await prepare(text)
        return usageBody
      })
    const tracked = deps.cacheKeep
      ? (async () => {
          if (prepareTemplate)
            target.bodyText = await prepareTemplate(cleanTemplate)
          if (isFresh()) return activeTurn?.track(target) ?? keep.track(target)
        })()
      : piCacheKeep.trackAccepted(
          target,
          snapshot,
          activeTurn,
          isFresh,
          prepareTemplate,
        )
    cacheTracking.set(attempt, 'pending')
    void tracked.then(
      () => cacheTracking.set(attempt, 'settled'),
      () => {},
    )
    let latestUsage: Record<string, number> = finalUsage ?? {}
    if (finalUsage && relayAffinity) {
      await tracked.then(() => {
        if (isFresh())
          keep.recordAcceptedUsage(relayAffinity, usageBody, finalUsage)
      })
      return
    }
    options.onCacheUsageRecorder?.((usage) => {
      if (!usage || init.signal?.aborted || !relayAffinity) return
      const merged = { ...latestUsage, ...usage }
      latestUsage = merged
      void tracked.then(() =>
        keep.recordAcceptedUsage(relayAffinity, cleanTemplate, merged),
      )
    })
  }

  const reported = new Set<PiNativeAttempt>()
  let retried401 = false
  let forkCredential: string | undefined
  let lastTransport: 'direct' | 'relay' | undefined
  const used = new Set<PiNativeAttempt>()
  const report = async (
    attempt: PiNativeAttempt,
    status: number,
    source: 'direct' | 'relay_status_field',
  ) => {
    if (status !== 401 || reported.has(attempt)) return
    reported.add(attempt)
    await native.report(attempt, status, source).catch(() => {
      logger.warn('native-auth', 'Pi auth-failure report unavailable')
    })
  }
  const markServed = (attempt: PiNativeAttempt) => {
    options.prime?.onServed(attempt)
    if (used.has(attempt)) return
    used.add(attempt)
    native.usagePublications.publish(() =>
      native.markUsed(attempt, servingRuntime),
    )
  }
  const heldAdmission = options.routingHoldAdmission
  // An accepted routing hold admits every physical send of this host attempt:
  // the first send, the transport's own resend (the relay's retry or direct
  // fallback, or the uncompressed resend of a rejected gzip body), a 401
  // credential rotation and the requested-model resend after a fallback
  // target's 400. The sends run one after another, and the hold is spent
  // when the attempt ends.
  const underHeldAdmission = () => !!heldAdmission && !heldAdmission.used
  let lastVaultAssertion: string | undefined
  const takeAttempt = async () => {
    let attempt = nextAttempt
    nextAttempt = undefined
    if (!attempt)
      attempt = await native.authorize(
        routeId,
        init.signal ?? undefined,
        targetPlan ? physicalModel : requestedModel,
        oauthIntent,
        options.routingChoice,
        underHeldAdmission(),
        retried401 ? { refreshRetry: false } : undefined,
      )
    await options.prime?.checkAccount(attempt)
    checkRemovedLogin(attempt)
    const assertion =
      attempt.source === 'vault'
        ? attempt.receipt.assertedAccountIdentity
        : undefined
    if (
      !verifiedUuid ||
      !sameAccount(verifiedUuid, attempt.accountIdentity) ||
      verifiedCredentialId !== piBillingPayer(attempt).credentialId ||
      (lastVaultAssertion !== undefined &&
        (!assertion || !sameAccount(lastVaultAssertion, assertion)))
    )
      throw new Error('Pi native OAuth route identity changed')
    if (
      forkHead &&
      options.routingChoice &&
      !routingChoiceMatches(options.routingChoice, {
        accountIdentity: attempt.accountIdentity,
        credentialId:
          attempt.source === 'vault' ? attempt.receipt.credentialId : 'local',
      })
    )
      throw new PiForkRefusal('account')
    if (forkHead) {
      const credential =
        attempt.source === 'vault'
          ? attempt.receipt.credentialId
          : localMessageThreadCredential(attempt.admission.binding)
      if (forkCredential && forkCredential !== credential)
        throw new PiForkRefusal('account')
      forkCredential = credential
    }
    lastVaultAssertion = assertion
    selectRefusalModel(attempt, targetPlan ? physicalModel : options.model.id)
    return attempt
  }
  const selectRefusalModel = (attempt: PiNativeAttempt, model: string) => {
    if (
      !refusalSelection ||
      !stickyQuotaRefusals.isCurrentSelection(refusalSelection)
    )
      return
    const login = piTriedLoginKey(piAttemptLogin(attempt))
    if (login !== refusalSelection.login) return
    if (model !== refusalSelection.modelId) {
      const { sessionId } = refusalSelection
      refusalSelection = {
        sessionId,
        login,
        modelId: model,
        generation: stickyQuotaRefusals.select(sessionId, model, login),
      }
    }
    refusalAttempts.set(attempt, refusalSelection)
  }
  let relayConfig = options.apiAccount
    ? null
    : await (await native.service()).getRelayConfig()
  // A gateway takes the request instead of the relay, with no relay attempt
  // and no fallback to api.anthropic.com.
  if (gateway && relayConfig) {
    warnClaudeGatewayRelayIgnored(gateway)
    relayConfig = null
  }
  let threadRequest: MessageThreadRequest | undefined
  let cacheChain: CacheChain | undefined
  // A human prompt can replace the session's turn while a lane start is routing.
  const primaryRequest =
    !options.laneStart &&
    primary !== undefined &&
    primary ===
      piPrimarySession(
        options.storagePath,
        options.streamOptions,
        options.requestOrigin,
      )
  const sideRequest =
    !primaryRequest &&
    piRoundSideRequest(
      options.streamOptions,
      options.storagePath,
      options.requestOrigin,
    )
  const primaryThread =
    primaryRequest &&
    !options.apiAccount &&
    // Gateways may refuse the thread route: send full requests.
    !gateway &&
    typeof options.streamOptions?.onPayload === 'function' &&
    typeof options.streamOptions.onResponse === 'function' &&
    typeof options.streamOptions.onProviderStreamEvent === 'function' &&
    (!relayConfig ||
      effectiveRelayTransport(relayConfig.transport, relayConfig.url) !==
        'websocket')
  const requestedModel = options.model.id
  const currentMode = () => {
    try {
      return servingRuntime.getRefusalFallbackMode?.() ?? mode
    } catch {
      // A response can finish after its account runtime closes.
      return undefined
    }
  }
  const resolvedUrl = () => {
    try {
      const currentGateway = servingRuntime.getClaudeGateway?.()
      return (
        (currentGateway && claudeGatewayModelUrl(input, currentGateway)) ||
        input
      ).toString()
    } catch {
      return undefined
    }
  }
  const originUrl = (gatewayUrl ?? input).toString()
  const boundCredential = piCredentialId(selected)
  const accountMatches = (payer: ReturnType<typeof piBillingPayer>) => {
    const current = native.peek?.()
    if (!current) return false
    const account = current.accounts.find((row) => row.id === routeId)
    if (
      account?.accountIdentity !== payer.accountId ||
      piCredentialId(account) !== payer.credentialId
    ) {
      forgetPiRefusalAccount(payer.accountId)
      return false
    }
    return account?.type === 'oauth' && nativeAccountCanServe(account)
  }
  const targetAllowed = (
    model: string,
    view = native.peek?.() ?? snapshot,
    inheritRouting = false,
    refusalRetry = true,
  ) => {
    const account = view.accounts.find((row) => row.id === routeId)
    // A refusal retry is the plugin's own send, so it asks the record of
    // used-up limits even when shared routing named the login.
    if (
      refusalRetry &&
      account &&
      native.includedLimitBlocker(account, view, model)
    )
      return false
    const policyStorage =
      servingRuntime.resolveSettings?.(view.policyStorage, model) ??
      view.policyStorage
    return (
      account?.type === 'oauth' &&
      nativeAccountCanServe(account) &&
      killswitchPassesPolicy(
        account.quota,
        policyStorage,
        routeId === STICKY_ROUTING_MAIN_ACCOUNT_ID ? undefined : routeId,
        model,
      ) &&
      ((inheritRouting &&
        options.routingChoice &&
        routingChoiceMatches(options.routingChoice, account)) ||
        quotaSnapshotPassesPolicy(account.quota, policyStorage)) &&
      quotaSnapshotPassesModelScope(account.quota, model, policyStorage)
    )
  }
  const currentPrimary = (payer: ReturnType<typeof piBillingPayer>) =>
    !init.signal?.aborted &&
    !!realSession &&
    !!primary &&
    !!lineage &&
    primarySessions.get(realSession) === primary &&
    primary.sent === lineage.sequence &&
    options.model.id === requestedModel &&
    (!primary.turn || primary.turn === turn) &&
    accountMatches(payer)
  const isFresh = (payer: ReturnType<typeof piBillingPayer>) =>
    currentPrimary(payer) &&
    currentMode() === mode &&
    resolvedUrl() === originUrl

  // The SDK's one-token warm, Prime, and fork dispatches choose their own
  // model. None becomes a round request or advances a thread.
  const routedRequest =
    !primaryRequest &&
    !options.prime &&
    !forkHead &&
    !options.apiAccount &&
    !options.laneStart &&
    !sdkWarm
  const planRound = (sessionId: string): RefusalFallbackRoundPlan => {
    const route = roundRoutes.get(sessionId)
    if (route && route.storagePath === options.storagePath) {
      const priorAccount = (native.peek?.() ?? snapshot).accounts.find(
        (row) => row.id === route.routeId,
      )
      if (
        priorAccount?.accountIdentity !== route.accountId ||
        piCredentialId(priorAccount) !== route.credentialId
      )
        forgetPiRefusalAccount(route.accountId)
    }
    const planInput: RefusalFallbackRoundInput = {
      sessionId,
      requestedModel,
      kind: primaryRequest
        ? 'primary'
        : options.requestOrigin === 'direct'
          ? 'generate'
          : 'summary',
      mode,
      bodyText: sourceBodyText,
      compacted: primaryRequest && primary.compacted,
      routeChanged:
        primaryRequest &&
        route?.requestedModel === requestedModel &&
        route.url !== originUrl,
      oauth:
        !options.apiAccount && verifiedUuid && boundCredential
          ? {
              accountId: verifiedUuid,
              credentialId: boundCredential,
              targetAllowed,
              cache: {
                url: input.toString(),
                accountId: routeId,
                accountIdentity: verifiedUuid,
              },
            }
          : undefined,
    }
    return primaryRequest
      ? roundEngine.plan(planInput)
      : roundEngine.planRouted(planInput)
  }
  let roundPlan: RefusalFallbackRoundPlan | undefined
  if (realSession && (primaryRequest || routedRequest)) {
    await roundEngine.loadThinking(realSession)
    if (!options.apiAccount) {
      roundPlan = planRound(realSession)
      bodyText = roundPlan.bodyText
      wireBodyText = bodyText
      init.body = bodyText
      if (roundPlan.kind !== 'source') physicalModel = roundPlan.servingModel
    }
  }
  const preserveTurnForRound = () => {
    if (primaryRequest && realSession && roundPlan) {
      // Keep warming the requested model's cached prefix through a fallback
      // step. A reply on the requested model may still start a new round.
      piCacheKeep.preserveTurn(
        realTurn,
        roundPlan.kind === 'round'
          ? undefined
          : () => roundEngine.hasRound(realSession),
      )
      if (options.apiAccount) piCacheKeep.finishTurn(realTurn)
    } else if (
      roundPlan?.request ||
      (sideRequest &&
        (!options.laneStart || (realSession && refusalRounds.has(realSession))))
    )
      piCacheKeep.preserveTurn(realTurn)
  }
  if (!options.apiAccount) preserveTurnForRound()
  const roundRequest = roundPlan?.request
  const targetPlan = roundPlan?.kind === 'round' || roundPlan?.kind === 'routed'
  const roundBilling =
    roundRequest &&
    roundEngine.billingForRound(roundRequest, options.hostRequestId)
  const engineOwnsTemplate = !!roundRequest && roundPlan?.kind !== 'routed'
  const trackOrdinary =
    !engineOwnsTemplate &&
    !targetPlan &&
    (!sideRequest ||
      (options.laneStart && !(realSession && refusalRounds.has(realSession))))
  let roundMarked = false
  const markRoundSent = (attempt?: PiNativeAttempt) => {
    if (roundMarked) return
    if (
      roundRequest &&
      attempt &&
      (piBillingPayer(attempt).credentialId !== boundCredential ||
        currentMode() !== mode ||
        resolvedUrl() !== originUrl)
    )
      throw replanPiRound
    if (roundRequest && !roundEngine.markSent(roundRequest)) throw replanPiRound
    if (primaryRequest) {
      if (roundPlan?.kind === 'round') realTurn?.allowWarms()
      else realTurn?.excludeWarms()
    }
    roundMarked = true
    if (primaryRequest && realSession) {
      delete primary.compacted
      if (attempt)
        roundRoutes.set(realSession, {
          ...piBillingPayer(attempt),
          requestedModel,
          url: originUrl,
          storagePath: options.storagePath,
          routeId,
        })
      else roundRoutes.delete(realSession)
    }
  }
  if (primaryThread) {
    nextAttempt = await takeAttempt()
    threadRequest = await prepareMessageThreadRequest(messageThreads, {
      session: relayAffinity ?? undefined,
      account: nextAttempt.accountIdentity,
      credential:
        nextAttempt.source === 'vault'
          ? nextAttempt.receipt.credentialId
          : localMessageThreadCredential(nextAttempt.admission.binding),
      bodyText,
      parsedBody: bodyText === builtBodyText ? sentBody : undefined,
      replyToolNames: toolNames,
      cacheSlot:
        roundPlan?.kind === 'source' && roundPlan.sourceCacheMarkerRestored
          ? undefined
          : piThreadCacheSlot,
      headers,
      signal: init.signal ?? undefined,
    })
    options.onThreadPrepared?.(threadRequest.fail)
    cacheChain = messageThreadCacheChain(threadRequest)
    wireBodyText = threadRequest.bodyText
    init.body = wireBodyText
  } else if (!options.apiAccount) {
    wireBodyText = await signRequestBody(bodyText)
    init.body = wireBodyText
  }
  const clientStream =
    mode === 'client' &&
    (headers
      .get('anthropic-beta')
      ?.split(',')
      .includes(SERVER_SIDE_FALLBACK_BETA) ??
      false)
  const clientSource = clientStream && primaryRequest && !targetPlan
  const lifecycleFor = (attempt: PiNativeAttempt) =>
    roundRequest &&
    roundEngine.lifecycle(roundRequest, {
      isFresh: () => isFresh(piBillingPayer(attempt)),
      targetAllowed,
      projectReply: (blocks) =>
        blocks.map((block) =>
          block.type === 'tool_use'
            ? {
                ...block,
                ...(typeof block.name === 'string' && {
                  name: toClaudeCodeToolName(
                    fromClaudeCodeToolName(block.name, toolNames),
                  ),
                }),
                ...(typeof block.id === 'string' && {
                  id: sanitizeToolId(block.id),
                }),
              }
            : block,
        ),
      sentBodyText: () => wireBodyText,
      onRoundActivity(cacheTtlMs) {
        recordCacheAcceptance(cacheTtlMs, Date.now())
        if (relayAffinity && verifiedUuid)
          keep.recordRoundActivity(relayAffinity, {
            url: input.toString(),
            accountId: routeId,
            accountIdentity: verifiedUuid,
            requestedModel,
          })
      },
      async onCacheKeepTemplate(template, isCurrent) {
        if (!isCurrent() || !realSession) return
        const usage = Object.fromEntries(
          Object.entries(template.usage ?? {}).filter(
            (entry): entry is [string, number] => typeof entry[1] === 'number',
          ),
        )
        await trackAcceptedRequest(
          attempt,
          template.bodyText,
          template.bodyText,
          isCurrent,
          usage,
          signRequestBody,
        )
      },
    })
  const extraSender = (refusalRetry = false, relayedOrigin = false) => {
    let candidate: PiNativeAttempt | undefined
    let sentSignIn: AnthropicBillingRequest['signIn']
    let dump: DumpHandle | null = null
    let scope: ProviderErrorResponseScope | undefined
    let direct = false
    let upstreamStatus: number | undefined
    const authorize: RefusalFallbackDispatchOptions['authorize'] = async ({
      model,
      origin,
      signal,
    }) => {
      candidate = undefined
      try {
        if (refusalRetry && relayedOrigin && !relayConfig?.fallbackToDirect) {
          // Check the existing payer and target without obtaining credentials
          // for a direct request that the relay policy already forbids.
          const view = await native.view(signal, model)
          const account = view.accounts.find((row) => row.id === routeId)
          if (
            targetAllowed(model, view, true) &&
            account?.accountIdentity === origin.accountId &&
            piCredentialId(account) === origin.credentialId &&
            resolvedUrl() === origin.url
          )
            return { kind: 'defer', ...origin }
          return { kind: 'denied' }
        }
        // This is the same routed step. Reuse its account choice, but check
        // the retry model's protections separately on the final account view.
        // The requested-model resend after a target's 400 is still a send of
        // the host attempt, so an accepted routing hold admits it.
        const heldResend = !refusalRetry && underHeldAdmission()
        const routingChoice =
          refusalRetry || heldResend ? options.routingChoice : undefined
        const admission = [routeId, signal, model, 'serve'] as const
        const attempt =
          oauthIntent === 'background' || retried401
            ? await native.authorize(...admission, routingChoice, heldResend, {
                refreshRetry: false,
              })
            : heldResend
              ? await native.authorize(...admission, routingChoice, true)
              : routingChoice
                ? await native.authorize(...admission, routingChoice)
                : await native.authorize(...admission)
        const currentRelay =
          refusalRetry && !gateway
            ? await servingRuntime.getRelayConfig()
            : null
        const view = await native.view(signal, model)
        const account = view.accounts.find((row) => row.id === routeId)
        const payer = piBillingPayer(attempt)
        if (
          !targetAllowed(model, view, refusalRetry, refusalRetry) ||
          attemptWasRemoved(attempt) ||
          account?.accountIdentity !== payer.accountId ||
          piCredentialId(account) !== payer.credentialId
        )
          return { kind: 'denied' }
        const url = resolvedUrl()
        if (!url) return { kind: 'denied' }
        const binding = { ...payer, url }
        // Either read can veto direct transport. The account snapshot also
        // catches relay policy changes during the final quota read.
        const finalRelay = view.policyStorage.relay
        const finalRelayUsable = effectiveRelayStatus(finalRelay)
        if (
          refusalRetry &&
          (relayedOrigin
            ? !currentRelay?.fallbackToDirect ||
              !finalRelayUsable ||
              finalRelay?.fallbackToDirect === false
            : !gateway &&
              (currentRelay?.fallbackToDirect === false ||
                (finalRelayUsable && finalRelay?.fallbackToDirect === false)))
        )
          return { kind: 'defer', ...binding }
        candidate = attempt
        selectRefusalModel(attempt, model)
        return {
          kind: 'authorized',
          ...binding,
          accessToken: piAttemptAccessToken(attempt),
          signIn: attempt.source === 'vault' ? attempt.signIn : undefined,
        }
      } catch {
        return { kind: 'denied' }
      }
    }
    // A local check can still veto an extra send before it reaches its
    // transport, and a veto sent nothing. Only a failure after the relay post
    // or direct fetch started counts as a failed physical send.
    const send: RefusalFallbackDispatchOptions['send'] = async (request) => {
      const physical = { started: false }
      try {
        return await sendOnce(request, physical)
      } catch (error) {
        if (physical.started) markPiSendFailure(error)
        throw error
      }
    }
    const sendOnce = async (
      {
        url,
        headers,
        body,
        bodyText,
        signal,
      }: Parameters<RefusalFallbackDispatchOptions['send']>[0],
      physical: { started: boolean },
    ) => {
      const currentGateway = servingRuntime.getClaudeGateway?.()
      requirePiOAuthOrigin(url, currentGateway)
      signal.throwIfAborted()
      assertHostAuthorityStable()
      if (refusalRetry) realTurn?.allowWarms()
      else realTurn?.excludeWarms()
      if (!refusalRetry && relayedOrigin) {
        const config = relayConfig
        if (!config || !candidate) throw new Error('Relay is unavailable')
        const relayedCandidate = candidate
        const payer = piBillingPayer(relayedCandidate)
        const relayHeaders = new Headers(headers)
        relayHeaders.delete('content-length')
        relayHeaders.delete('content-encoding')
        return sendViaRelay({
          config,
          input: url,
          requireUpstreamUrl: (url) =>
            requirePiOAuthOrigin(url, currentGateway),
          init: { method: 'POST', signal },
          headers: relayHeaders,
          body: bodyText,
          affinity: relayAffinity,
          authorizeAttempt: async () => {
            if (!currentPrimary(payer) || resolvedUrl() !== url)
              throw new Error('Source resend is stale')
            checkRemovedLogin(relayedCandidate)
            assertHostAuthorityStable()
            physical.started = true
            return {
              headers: relayHeaders,
              beforeDispatch: () => {
                sentSignIn =
                  relayedCandidate.source === 'vault'
                    ? relayedCandidate.signIn
                    : undefined
                markStarted(relayedCandidate)
              },
              onUpstreamStatus: (status) => {
                markResponded(relayedCandidate)
                upstreamStatus = status
              },
            }
          },
          onDumpCreated: (handle) => {
            dump = handle
          },
          fallback: async () => {
            if (
              !config.fallbackToDirect ||
              !(await (await native.service()).getRelayConfig())
                ?.fallbackToDirect
            )
              throw new Error('Direct source resend is not allowed')
            const origin = { ...payer, url }
            const decision = await authorize({
              model: requestedModel,
              origin,
              wait: false,
              signal,
            })
            if (
              decision.kind !== 'authorized' ||
              decision.accountId !== payer.accountId ||
              decision.credentialId !== payer.credentialId ||
              decision.url !== url ||
              !currentPrimary(payer)
            )
              throw new Error('Direct source resend is not authorized')
            headers.set('authorization', `Bearer ${decision.accessToken}`)
            signal.throwIfAborted()
            assertHostAuthorityStable()
            return sendDirect()
          },
        })
      }
      return sendDirect()

      async function sendDirect() {
        await requireCatalogTrust()
        signal.throwIfAborted()
        if (candidate) checkRemovedLogin(candidate)
        direct = true
        physical.started = true
        sentSignIn =
          candidate?.source === 'vault' ? candidate.signIn : undefined
        if (candidate) markStarted(candidate)
        const response = await fetchResponse(url, {
          method: 'POST',
          body,
          headers,
          signal,
          redirect: 'error',
        })
        if (candidate) markResponded(candidate)
        scope = createProviderErrorResponseScope(
          [
            ...(candidate ? [piAttemptAccessToken(candidate)] : []),
            ...claudeGatewayHeaderValues(currentGateway),
          ],
          'event-stream',
        )
        dump = await dumpDirectRequest({
          affinity: relayAffinity,
          route: options.route ?? 'oauth',
          status: response.status,
          bodyText,
          url,
          method: 'POST',
          headers,
        })
        return response
      }
    }
    const observe = (
      guarded: Response,
      model: string,
      onComplete?: () => void,
    ) => {
      const safe = scope?.redactResponse(guarded) ?? guarded
      if (candidate && (direct || upstreamStatus !== undefined || safe.ok)) {
        observeResponseHeaders(
          candidate,
          safe.headers,
          safe.status,
          model,
          direct || upstreamStatus === safe.status,
          false,
          true,
        )
        if (safe.ok) markServed(candidate)
        void report(
          candidate,
          safe.status,
          direct ? 'direct' : 'relay_status_field',
        )
      }
      return observePiFallbackAttempt(safe, dump, () => onComplete?.())
    }
    return { authorize, send, observe, sentSignIn: () => sentSignIn }
  }
  const dispatchClient = (
    response: Response,
    originAttempt: PiNativeAttempt,
    url: string,
    sentHeaders: Headers,
    sentBody: string,
    billing: NonNullable<Awaited<ReturnType<typeof billingInput>>>,
    originDump: DumpHandle | null,
    protectedOrigin?: { takeRefusalCredit: () => string | undefined },
    sourceScope?: ProviderErrorResponseScope,
    lifecycle?: ReturnType<typeof lifecycleFor>,
  ) => {
    const originHeaders = new Headers(sentHeaders)
    originHeaders.delete('content-length')
    const origin = {
      ...piBillingPayer(originAttempt),
      url,
      headers: originHeaders,
      bodyText: sentBody,
      fullBodyText: bodyText,
    }
    const extra = extraSender(true, protectedOrigin !== undefined)
    const fresh = () => isFresh(origin)
    const originalThread = threadRequest
    return dispatchRefusalFallback(response, {
      hostRequestId: options.hostRequestId,
      streamTiming: streamTiming(),
      sourceModel: requestedModel,
      origin,
      billing,
      protectedOrigin,
      isFresh: fresh,
      requestGzipLatch: getRequestGzipLatch(
        getRequestGzipLatchPath(options.storagePath),
      ),
      lifecycle,
      signal: init.signal ?? undefined,
      authorize: extra.authorize,
      send: extra.send,
      wasSent: isPiSendFailure,
      onRetryCommitted: ({ model, responseId }) =>
        options.onServingModel?.(model, responseId),
      observePhysicalResponse: (guarded, physical) => {
        if (!physical.refusalRetry) {
          const safe = sourceScope?.redactResponse(guarded) ?? guarded
          if (!protectedOrigin)
            observeResponseHeaders(originAttempt, safe.headers, safe.status)
          const observed = originalThread?.observe(safe, true) ?? safe
          return observePiFallbackAttempt(
            observed,
            originDump,
            async (usage) => {
              if (!fresh()) {
                originalThread?.fail()
                return
              }
              observeRequestId(safe.headers)
              if (!lifecycle && trackOrdinary)
                await trackAcceptedRequest(
                  originAttempt,
                  sentBody,
                  bodyText,
                  fresh,
                  usage,
                )
            },
          )
        }
        return extra.observe(guarded, physical.model, () => {
          if (fresh()) observeRequestId(guarded.headers)
        })
      },
    })
  }
  let physicalRound:
    | {
        attempt: PiNativeAttempt
        url: string
        headers: Headers
        lifecycle: ReturnType<typeof lifecycleFor>
      }
    | undefined
  let observedThreadResponse: Response | undefined
  const directFetch = async () => {
    let attempt: PiNativeAttempt | undefined
    let apiSubject: NativeApiSubject | undefined
    // The secret this physical send goes out with; a provider error may repeat it.
    let secret = ''
    if (options.apiAccount) {
      await options.prime?.beforeSend()
      const credential = await (await native.service()).authorizeApi(
        options.apiAccount.id,
        init.signal ?? undefined,
      )
      apiSubject = credential.subject
      secret = credential.apiKey ?? ''
      input = buildExplicitBaseMessagesUrl(credential.baseURL)
      const authorized = configureApiRouteHeaders(
        {
          ...credential,
          id: options.apiAccount.id,
        },
        fastMode,
      )
      init.headers = authorized
    } else {
      attempt = await takeAttempt()
      secret = piAttemptAccessToken(attempt)
      headers.set('authorization', `Bearer ${secret}`)
    }
    lastTransport = 'direct'
    // The response scope of the latest physical send. Each send gets its own
    // before the request leaves, so a rejected 401 is already scrubbed when
    // it is reported, dumped or cancelled.
    const physical: { scope?: ProviderErrorResponseScope } = {}
    const send = async () => {
      if (!options.apiAccount) await options.prime?.beforeSend()
      init.signal?.throwIfAborted()
      assertHostAuthorityStable()
      // Only the destination and the gateway's own headers change; the body
      // goes uncompressed, as Claude Code compresses only to
      // api.anthropic.com.
      if (gateway && gatewayUrl) {
        requirePiOAuthOrigin(gatewayUrl.toString(), gateway)
        const gatewayHeaders = applyClaudeGatewayHeaders(
          new Headers(headers),
          gateway,
        )
        return physicalFetch(gatewayUrl, { ...init, headers: gatewayHeaders })
      }
      // OAuth bodies go gzipped as Claude Code sends them; `bodyText` stays
      // the signed identity text for dumps and CacheKeep.
      if (options.apiAccount || typeof init.body !== 'string')
        return physicalFetch(input, init)
      return sendWithRequestGzip({
        url: input,
        body: init.body,
        headers,
        latch: getRequestGzipLatch(
          getRequestGzipLatchPath(options.storagePath),
        ),
        send: async (wireBody, wireHeaders) => {
          await options.prime?.beforeSend()
          init.signal?.throwIfAborted()
          assertHostAuthorityStable()
          return physicalFetch(input, {
            ...init,
            body: wireBody,
            headers: wireHeaders,
          })
        },
      })
    }
    const physicalFetch = async (destination: URL, request: RequestInit) => {
      const requestHeaders = new Headers(request.headers)
      // A rejected gzip body is resent uncompressed on this same attempt, so
      // that resend stays admitted under an accepted routing hold.
      let sentBody = wireBodyText
      const lifecycle = attempt && lifecycleFor(attempt)
      let billing = options.apiAccount
        ? undefined
        : await billingInput(
            attempt,
            undefined,
            sentBody,
            physicalModel,
            lifecycle && (() => lifecycle.cacheKeepTemplateSettled),
            roundBilling,
            cacheChain,
          )
      await requireCatalogTrust()
      const scope = createProviderErrorResponseScope(
        [secret, ...claudeGatewayHeaderValues(gateway)],
        'event-stream',
      )
      physical.scope = scope
      let raw: Response
      request.signal?.throwIfAborted()
      assertHostAuthorityStable()
      if (options.apiAccount) {
        // Planning a route away from OAuth can end its active refusal round.
        // Do that when the paid request is about to be sent.
        if (primaryRequest && realSession) {
          roundPlan = planRound(realSession)
          sentBody = bodyText = wireBodyText = roundPlan.bodyText
          request = { ...request, body: sentBody }
        }
        preserveTurnForRound()
        lineage = beginBillingLineage()
        // Read cache lifetimes without yielding again before dispatch.
        billing = billingForBody(undefined, apiSubject, sentBody)
      }
      if (attempt)
        physicalRound = {
          attempt,
          url: destination.toString(),
          headers: requestHeaders,
          lifecycle,
        }
      // The login can be removed while billing input is prepared above.
      if (attempt) checkRemovedLogin(attempt)
      attempt?.assertBackgroundHandoff?.()
      markRoundSent(attempt)
      if (roundRequest)
        roundEngine.reportRoundSend(roundRequest, options.hostRequestId)
      const deadline = options.prime
        ? AbortSignal.timeout(AUXILIARY_REQUEST_TIMEOUT_MS)
        : undefined
      const primeSignal =
        deadline && request.signal
          ? AbortSignal.any([request.signal, deadline])
          : deadline
      if (attempt) recordPiTriedLogin(options.routingState, attempt)
      if (options.apiAccount) {
        const tried = options.routingState?.attemptedPaid
        if (!tried || tried.has(options.apiAccount.id))
          throw new Error(
            'Cannot send a paid key without unused request history',
          )
        tried.add(options.apiAccount.id)
      }
      try {
        if (attempt) markStarted(attempt)
        raw = await fetchResponse(
          destination,
          primeSignal ? { ...request, signal: primeSignal } : request,
        )
        if (attempt) markResponded(attempt)
        if (primeSignal) options.prime?.onDispatched?.(primeSignal)
      } catch (error) {
        // A response can time out before headers even if the provider got it.
        if (
          primeSignal &&
          deadline?.aborted &&
          primeSignal.reason === deadline.reason
        )
          options.prime?.onDispatched?.(primeSignal)
        if (billing && !certificateFailure(error, 'Pi'))
          reportAnthropicBillingFailure(billing)
        markPiSendFailure(error)
        throw error
      }
      if (clientSource && raw.ok && attempt && billing) {
        const handle = await dumpDirectRequest({
          affinity: relayAffinity,
          route: options.route ?? 'oauth',
          status: raw.status,
          bodyText: sentBody,
          url: destination.toString(),
          method: request.method,
          headers: requestHeaders,
        })
        const response = dispatchClient(
          raw,
          attempt,
          destination.toString(),
          requestHeaders,
          sentBody,
          billing,
          handle,
          undefined,
          scope,
          lifecycle,
        )
        observedThreadResponse = response
        return response
      }
      const guarded = scope.redactResponse(
        protectFallbackCreditResponse(raw, {
          requestHeaders,
          requestBodyText: sentBody,
          framing: 'event-stream',
        }),
      )
      const response = observeAnthropicBillingResponse(
        billing,
        guarded,
        undefined,
        streamTiming(),
      )
      if (attempt)
        observeResponseHeaders(attempt, response.headers, response.status)
      return response
    }
    let response: Response
    try {
      response = await send()
      if (attempt && response.status === 401) {
        // Report the rejected credential version before retrying, even if its replacement later succeeds.
        await report(attempt, response.status, 'direct')
        let refusal: 'sign-in-required' | 'not-active' | undefined
        const rotated =
          !retried401 &&
          !init.signal?.aborted &&
          (!forkHead || attempt.source === 'vault')
            ? await native
                .retry(
                  routeId,
                  attempt,
                  init.signal ?? undefined,
                  targetPlan ? physicalModel : requestedModel,
                  options.routingChoice,
                  underHeldAdmission(),
                  (code) => {
                    refusal = code
                  },
                )
                .catch(() => undefined)
            : undefined
        if (
          refusal &&
          !forkHead &&
          !options.laneStart &&
          !isPiSdkWarm(options.streamOptions)
        ) {
          void response.body?.cancel().catch(() => {})
          init.signal?.throwIfAborted()
          throw new PiVaultLoginRefusal(routeId, refusal)
        }
        if (rotated) {
          if (
            forkHead &&
            options.routingChoice &&
            !routingChoiceMatches(options.routingChoice, {
              accountIdentity: rotated.accountIdentity,
              credentialId:
                rotated.source === 'vault'
                  ? rotated.receipt.credentialId
                  : 'local',
            })
          )
            throw new PiForkRefusal('account')
          retried401 = true
          await dumpDirectRequest({
            affinity: relayAffinity,
            route: options.route ?? 'oauth',
            status: response.status,
            bodyText: wireBodyText,
            url: input.toString(),
            method: init.method,
            headers,
          })
          // Retire the rejected send's credentials before cancelling its
          // body, since that cancellation may never settle.
          physical.scope?.dispose()
          await response.body?.cancel().catch(() => {})
          await options.prime?.checkAccount(rotated)
          attempt = rotated
          secret = piAttemptAccessToken(rotated)
          headers.set('authorization', `Bearer ${secret}`)
          response = await send()
        }
      }
      if (attempt) await report(attempt, response.status, 'direct')
      // The vault has been told about the 401 above. If the request was
      // cancelled after the 401 arrived (before or while the vault was asked
      // for a newer credential), end it as cancelled here.
      if (attempt && response.status === 401)
        await endIfCancelled(response, init.signal)
      dumpHandle =
        response === observedThreadResponse
          ? null
          : await dumpDirectRequest({
              affinity: relayAffinity,
              route:
                options.route ??
                (options.apiAccount ? `api:${options.apiAccount.id}` : 'oauth'),
              status: response.status,
              bodyText: wireBodyText,
              url: input.toString(),
              method: init.method,
              headers: init.headers,
            })
    } catch (caught) {
      // No response leaves this send, so its credentials retire here.
      physical.scope?.dispose()
      if (
        caught === replanPiRound ||
        caught instanceof PiVaultLoginRefusal ||
        caught instanceof NativeCustodyError
      )
        throw caught
      const scope = createProviderErrorResponseScope(
        // A gateway error may echo the gateway's own header values.
        [secret, ...claudeGatewayHeaderValues(gateway)],
        'event-stream',
      )
      const error = scope.redactError(caught)
      scope.dispose()
      if (isPiSendFailure(caught)) markPiSendFailure(error)
      await dumpDirectRequest({
        affinity: relayAffinity,
        route:
          options.route ??
          (options.apiAccount ? `api:${options.apiAccount.id}` : 'oauth'),
        // A fixed label: the error text can repeat provider output or a credential.
        error: PHYSICAL_SEND_FAILED,
        bodyText: wireBodyText,
        url: input.toString(),
        method: init.method,
        headers: init.headers,
      })
      throw error
    }
    if (apiSubject && response.ok) {
      const subject = apiSubject
      native.usagePublications.publish(() =>
        servingRuntime.publishApi(
          subject,
          { lastUsed: Date.now() },
          native.usagePublications.signal,
        ),
      )
    }
    if (attempt && response.ok) {
      if (!clientSource && trackOrdinary) await trackAcceptedRequest(attempt)
      markServed(attempt)
    }
    if (options.apiAccount && dumpHandle) {
      await dumpResponseArtifact(dumpHandle, {
        status: response.status,
        message: null,
        complete: false,
      })
      dumpResponseObservers.set(
        response,
        createDumpResponseObserver(dumpHandle, response.status),
      )
    }
    return response
  }
  if (options.apiAccount) return directFetch()

  let relay401Attempt: PiNativeAttempt | undefined
  let relayAttempt: PiNativeAttempt | undefined
  const relayReports: Promise<void>[] = []
  // The relay scrubs each physical relay attempt's responses and errors with
  // that attempt's own credentials and the relay token; a direct fallback is
  // scrubbed by directFetch.
  const sendRelayAttempt = async () => {
    let upstream: { attempt: PiNativeAttempt; status: number } | undefined
    let accepted: Promise<void> | undefined
    let clientRelay:
      | {
          attempt: PiNativeAttempt
          headers: Headers
          bodyText: string
          billing: NonNullable<Awaited<ReturnType<typeof billingInput>>>
          takeRefusalCredit: () => string | undefined
          lifecycle: ReturnType<typeof lifecycleFor>
        }
      | undefined
    // Classify a relay failure for the routing-hold wait: a relay post that
    // failed after its attempt was authorized is a send failure. A refusal
    // while authorizing is local, and the direct fallback marks its own.
    let relaySent = false
    let directStarted = false
    let authorizing = false
    const response = await sendViaRelay({
      config: relayConfig,
      input,
      init,
      headers,
      body: wireBodyText,
      fallback: () => {
        directStarted = true
        return directFetch()
      },
      affinity: relayAffinity,
      // Some relay streams start before the provider answers. Report the
      // provider's actual status and headers, not that early placeholder.
      onResponseHeaders: (responseHeaders) => {
        observeRequestId(responseHeaders)
        if (upstream)
          observeResponseHeaders(
            upstream.attempt,
            responseHeaders,
            upstream.status,
            physicalModel,
            true,
            upstream.attempt.background && upstream.attempt.extraUsageEnabled,
          )
      },
      onDumpCreated: (handle) => {
        dumpHandle = handle
      },
      authorizeAttempt: async () => {
        authorizing = true
        const attempt = await takeAttempt()
        await options.prime?.beforeSend()
        init.signal?.throwIfAborted()
        assertHostAuthorityStable()
        relayAttempt = attempt
        lastTransport = 'relay'
        const authorizedHeaders = new Headers(headers)
        const sentBody = wireBodyText
        const access = piAttemptAccessToken(attempt)
        authorizedHeaders.set('authorization', `Bearer ${access}`)
        const lifecycle = lifecycleFor(attempt)
        const billing = await billingInput(
          attempt,
          undefined,
          sentBody,
          physicalModel,
          lifecycle && (() => lifecycle.cacheKeepTemplateSettled),
          roundBilling ??
            (clientSource ? createRefusalBillingFacts(true) : undefined),
          cacheChain,
        )
        let credit: string | undefined
        if (clientSource && billing) {
          clientRelay = {
            attempt,
            headers: authorizedHeaders,
            bodyText: sentBody,
            billing,
            lifecycle,
            takeRefusalCredit: () => {
              const token = credit
              credit = undefined
              return token
            },
          }
        }
        physicalRound = {
          attempt,
          url: input.toString(),
          headers: authorizedHeaders,
          lifecycle,
        }
        checkRemovedLogin(attempt)
        attempt.assertBackgroundHandoff?.()
        markRoundSent(attempt)
        if (roundRequest)
          roundEngine.reportRoundSend(roundRequest, options.hostRequestId)
        recordPiTriedLogin(options.routingState, attempt)
        relaySent = true
        authorizing = false
        return {
          headers: authorizedHeaders,
          billing,
          streamTiming: streamTiming(),
          beforeDispatch: () => {
            attempt.assertBackgroundHandoff?.()
            markStarted(attempt)
          },
          ...(clientRelay && {
            onRefusalCredit: (value: string) => {
              credit = value
            },
          }),
          errorSecrets: [access],
          ...(attempt.background &&
            attempt.extraUsageEnabled && {
              onUpstreamResponse: (status: number, headers: Headers) =>
                native.observeConfirmedResponse(
                  attempt,
                  physicalModel,
                  status,
                  headers,
                ),
            }),
          onUpstreamStatus: (status) => {
            markResponded(attempt)
            upstream = { attempt, status }
            if (!clientSource && trackOrdinary && status >= 200 && status < 300)
              accepted = trackAcceptedRequest(attempt, sentBody)
            if (status === 401) {
              relay401Attempt = attempt
              // The relay can report an upstream 401 after returning the streaming response.
              relayReports.push(report(attempt, status, 'relay_status_field'))
            }
          },
        }
      },
    }).catch((error) => {
      if (relaySent && !directStarted && !authorizing) markPiSendFailure(error)
      throw error
    })
    await accepted
    if (!response.ok || lastTransport !== 'relay' || !clientRelay)
      return response
    const joined = dispatchClient(
      response,
      clientRelay.attempt,
      input.toString(),
      clientRelay.headers,
      clientRelay.bodyText,
      clientRelay.billing,
      dumpHandle,
      clientRelay,
      undefined,
      clientRelay.lifecycle,
    )
    observedThreadResponse = joined
    dumpHandle = null
    return joined
  }
  let response = await sendRelayAttempt()
  await Promise.all(relayReports)
  if (
    relay401Attempt &&
    response.status === 401 &&
    !retried401 &&
    (!forkHead || relay401Attempt.source === 'vault') &&
    !init.signal?.aborted
  ) {
    let refusal: 'sign-in-required' | 'not-active' | undefined
    const rotated = await native
      .retry(
        routeId,
        relay401Attempt,
        init.signal ?? undefined,
        targetPlan ? physicalModel : requestedModel,
        options.routingChoice,
        underHeldAdmission(),
        (code) => {
          refusal = code
        },
      )
      .catch(() => undefined)
    if (
      refusal &&
      !forkHead &&
      !options.laneStart &&
      !isPiSdkWarm(options.streamOptions)
    ) {
      void response.body?.cancel().catch(() => {})
      init.signal?.throwIfAborted()
      throw new PiVaultLoginRefusal(routeId, refusal)
    }
    if (rotated) {
      retried401 = true
      await response.body?.cancel().catch(() => {})
      // Use the replacement credential only for the retried relay request.
      // A direct request after relay failure obtains its own authorization.
      nextAttempt = rotated
      relay401Attempt = undefined
      response = await sendRelayAttempt()
      await Promise.all(relayReports)
    }
  }
  // A relayed 401 is reported to the vault as soon as the relay returns it.
  // If the request was cancelled since, end it as cancelled here.
  if (relay401Attempt && response.status === 401)
    await endIfCancelled(response, init.signal)
  if (threadRequest) {
    response = await threadRequest.recover(
      response,
      async (createBody, resendChain) => {
        cacheChain = resendChain
        wireBodyText = createBody
        init.body = createBody
        return sendRelayAttempt()
      },
    )
  }
  let terminalResend = false
  if (targetPlan && roundRequest && physicalRound && response.status === 400) {
    const { attempt, url, headers, lifecycle } = physicalRound
    const payer = piBillingPayer(attempt)
    const extra = extraSender(false, lastTransport === 'relay')
    const sourceBilling = await billingInput(
      attempt,
      undefined,
      sourceBodyText,
      requestedModel,
      lifecycle && (() => lifecycle.cacheKeepTemplateSettled),
    )
    const resendBilling = (chain?: CacheChain) =>
      sourceBilling && {
        ...sourceBilling,
        cacheChain: chain,
        signIn: extra.sentSignIn(),
      }
    const resendHeaders = new Headers(headers)
    resendHeaders.delete('content-length')
    const resent = await roundEngine.handleTarget400(roundRequest, response, {
      sourceModel: requestedModel,
      origin: { ...payer, url, headers: resendHeaders },
      billing: {
        chargeBasis: 'subscription_included',
        cacheChain,
      },
      signal: init.signal ?? undefined,
      isCurrentPrimary: () => currentPrimary(payer),
      authorize: extra.authorize,
      send: extra.send,
      wasSent: isPiSendFailure,
      onResendFailure: (_model, chain) => {
        const billing = resendBilling(chain)
        if (billing) reportAnthropicBillingFailure(billing)
      },
      observeResendResponse: (guarded, model, chain) => {
        const observed = extra.observe(guarded, model)
        return observeAnthropicBillingResponse(
          resendBilling(chain),
          observed,
          undefined,
          streamTiming(model),
        )
      },
    })
    terminalResend = resent !== response
    if (terminalResend) {
      threadRequest?.fail()
      options.onThreadPrepared?.(() => {})
      dumpHandle = null
    }
    response = resent
  }
  if (threadRequest && response !== observedThreadResponse && !terminalResend)
    response = threadRequest.observe(response, true)
  if (lastTransport === 'direct') observeRequestId(response.headers)
  if (
    !terminalResend &&
    response.ok &&
    lastTransport === 'relay' &&
    relayAttempt
  ) {
    if (
      options.prime &&
      !/^req_[A-Za-z0-9_-]+$/.test(response.headers.get('request-id') ?? '')
    ) {
      void response.body?.cancel().catch(() => {})
      throw new Error('Pi Prime relay response has no upstream provenance')
    }
    // HTTP relays forward the accepted status even without a request-id.
    // Optimistic WebSocket responses must wait for their real upstream status.
    if (
      !clientSource &&
      trackOrdinary &&
      response.headers.get('x-cortexkit-relay-optimistic') !== 'true'
    )
      await trackAcceptedRequest(relayAttempt)
    markServed(relayAttempt)
  }
  if (targetPlan && !terminalResend && response.ok)
    options.onServingModel?.(physicalModel)
  if (
    !terminalResend &&
    response.ok &&
    response !== observedThreadResponse &&
    clientStream &&
    (clientSource || targetPlan)
  )
    response = joinRefusalFallbackStream(response, {
      sourceModel: requestedModel,
      lifecycle: physicalRound?.lifecycle,
      isFresh: () =>
        currentMode() === mode &&
        !init.signal?.aborted &&
        (!primaryRequest ||
          (!!physicalRound && isFresh(piBillingPayer(physicalRound.attempt)))),
      signal: init.signal ?? undefined,
    })
  if (serverSideFallbackSent && response.ok && response.body) {
    const rewriter = createServerSideFallbackStreamRewriter({
      requestedModel: physicalModel,
      serverSideFallbackSent,
      maxPendingBytes: DEFAULT_SSE_MAX_FRAME_BYTES,
      onOutcome: (outcome) => {
        // Sticky routing can change the serving model without a fallback block.
        if (outcome.fallback) threadRequest?.fail('response_fallback')
        logServedServerFallback(relayAffinity, outcome)
      },
    })
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    const rewritten = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          const output = rewriter.push(decoder.decode(chunk, { stream: true }))
          if (output) controller.enqueue(encoder.encode(output))
        },
        flush(controller) {
          const output = rewriter.push(decoder.decode()) + rewriter.flush()
          if (output) controller.enqueue(encoder.encode(output))
        },
      }),
    )
    response = copyStreamResponseTiming(
      response,
      new Response(rewritten, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      }),
    )
  }
  if (dumpHandle) {
    await dumpResponseArtifact(dumpHandle, {
      status: response.status,
      message: null,
      complete: false,
    })
    dumpResponseObservers.set(
      response,
      createDumpResponseObserver(dumpHandle, response.status),
    )
  }
  if (diagnosticsSession && response.ok) {
    const previousMessageId = diagnosticsSession.previous?.messageId ?? null
    const payload = JSON.parse(wireBodyText) as {
      diagnostics?: { previous_message_id?: string | null }
      model?: unknown
    }
    // Thread recovery can replace the prepared body. Attribute the result only
    // if the actual send carried this diagnostic predecessor and beta.
    if (
      payload.diagnostics?.previous_message_id === previousMessageId &&
      hasCacheDiagnosticsBeta(headers)
    ) {
      const betas = getCacheDiagnosticsBetas(headers).catch(() => undefined)
      const ttlSent = summarizeCacheTtl(payload)
      const requestedModel =
        typeof payload.model === 'string' ? payload.model : undefined
      const current = () =>
        !init.signal?.aborted &&
        cacheDiagnosticsSessions.get(diagnosticsSession.id) ===
          diagnosticsSession.token
      cacheDiagnosticsObservers.set(response, async (message) => {
        if (!current()) return
        const receivedAt = Date.now()
        const messageId = cacheDiagnosticsMessageId(message)
        // Record the predecessor before yielding, even if debug logging is delayed or skipped.
        if (primaryRequest && messageId)
          cacheDiagnostics.capture(diagnosticsSession.id, messageId, receivedAt)
        const sent = await betas
        if (!sent || !current()) return
        const { record, canary } = buildCacheDiagnosticsRecord({
          request: {
            sessionId: diagnosticsSession.id,
            previousMessageId,
            previousMessageReceivedAt: diagnosticsSession.previous?.receivedAt,
            isSubagent: false,
            ttlSent,
          },
          source: options.laneStart ? 'start' : 'turn',
          accountId: routeId,
          synthetic: options.laneStart === true,
          betasHash: sent.betasHash,
          requestedModel,
          message,
          receivedAt,
        })
        if (!record) return
        logger.debug('cache-diagnostics', formatCacheDiagnosticsLogLine(record))
        const betaLine = cacheDiagnosticBetas.capture(
          sent.betasHash,
          sent.betas,
        )
        if (betaLine) logger.debug('cache-diagnostics', betaLine)
        if (canary)
          logger.warn(
            'cache-diagnostics',
            'short-gap previous_message_not_found',
            {
              message_id: canary.messageId,
              previous_message_id: canary.previousMessageId,
            },
          )
      })
    }
  }
  if (response.ok && cacheChain?.continued && !roundRequest) {
    // Transport retries and diagnostics have consumed the outgoing delta.
    // A client fallback, if offered, has its own full text to retry from.
    init.body = undefined
    wireBodyText = ''
  }
  return response
}

/** Exercise one native send with isolated transport and scheduling in tests. */
export const __sendPiAnthropicRequestForTest: typeof sendAnthropicRequest = (
  options,
  deps,
) =>
  sendAnthropicRequest(
    options.apiAccount && !options.routingState
      ? { ...options, routingState: newPiRoutingState() }
      : options,
    deps,
  )

/**
 * If the request's signal is aborted, cancels the response body and throws the
 * signal's abort error; otherwise does nothing. Call it before a rejected
 * response is handed to account routing. Routing treats a returned 401 as a
 * failure of the account and may move the session to another account (sticky
 * migration); a request the user cancelled must end as cancelled instead.
 */
async function endIfCancelled(
  response: Response,
  signal: AbortSignal | null | undefined,
) {
  if (!signal?.aborted) return
  await response.body?.cancel().catch(() => {})
  signal.throwIfAborted()
}

export function primaryResponseAllowsApiFallback(preflight: Response | string) {
  return (
    preflight === 'rate_limit_error' ||
    (preflight instanceof Response && preflight.status === 429)
  )
}

/**
 * Bytes read while looking for a successful stream's first event. Comments
 * and heartbeats carry no event, so a stream of them alone must not keep the
 * inspection reading (and buffering) without end.
 */
const FIRST_EVENT_INSPECTION_BYTES = 65_536

/**
 * Classify a successful stream by its first event without a tee: the bytes
 * read are replayed in front of the rest of the body, so cancelling the
 * returned response cancels the provider body itself. `preflight` is
 * `rate_limit_error` for a streamed rate limit (the provider body is then
 * cancelled and only the bytes read are replayed), else the returned
 * response. A stream whose first event does not arrive within the budget, or
 * cannot be read, is returned unclassified.
 */
export async function firstStreamingError(
  response: Response,
): Promise<{ response: Response; preflight: Response | 'rate_limit_error' }> {
  if (!response.ok || !response.body) return { response, preflight: response }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  const framer = createSseFramer({
    maxFrameBytes: FIRST_EVENT_INSPECTION_BYTES,
  })
  let bytes = 0
  let rateLimited = false
  let decided = false
  // Only the stream's first frame may drop a leading byte-order mark.
  let streamStart = true
  try {
    while (!decided && bytes < FIRST_EVENT_INSPECTION_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      bytes += value.byteLength
      for (const frame of framer.push(value)) {
        const data = parseSseFrame(decodeSseFrame(frame, { streamStart })).data
        streamStart = false
        if (!data || data === '[DONE]') continue
        const event = JSON.parse(data) as AnthropicEvent
        // Anthropic reports a streamed rate limit as an `error` event whose
        // `error.type` is `rate_limit_error`; only that event is a rate limit.
        rateLimited =
          event.type === 'error' && event.error?.type === 'rate_limit_error'
        decided = true
        break
      }
    }
  } catch {
    // An unreadable body, an oversized first frame or a first event that is
    // not JSON is not treated as a rate limit: the response is returned for
    // the consumer to read, and an unreadable body fails that read too.
  }
  // The provider reader is released as soon as nothing will read it again:
  // at end of stream, after a read failure, or once a cancellation settles.
  const release = () => {
    try {
      reader.releaseLock()
    } catch {
      // Already released.
    }
  }
  const replay = (rest: boolean) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk)
          if (!rest) controller.close()
        },
        async pull(controller) {
          let next: Awaited<ReturnType<typeof reader.read>>
          try {
            next = await reader.read()
          } catch (error) {
            release()
            throw error
          }
          if (next.done) {
            release()
            controller.close()
          } else controller.enqueue(next.value)
        },
        async cancel(reason) {
          if (!rest) return
          try {
            await reader.cancel(reason)
          } finally {
            release()
          }
        },
      }),
      {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      },
    )
  if (rateLimited) {
    // Routing replaces this response. Cancel the provider body and clear its
    // copied redaction material; retain the inspected error event for callers
    // that still return the replay response.
    await reader.cancel().catch(() => {})
    release()
    return { response: replay(false), preflight: 'rate_limit_error' }
  }
  const inspected = copyStreamResponseTiming(response, replay(true))
  const dumpObserver = dumpResponseObservers.get(response)
  if (dumpObserver) dumpResponseObservers.set(inspected, dumpObserver)
  const cacheDiagnosticsObserver = cacheDiagnosticsObservers.get(response)
  if (cacheDiagnosticsObserver)
    cacheDiagnosticsObservers.set(inspected, cacheDiagnosticsObserver)
  return { response: inspected, preflight: inspected }
}

// A local completion, not a provider response. Keep routing's quota-wait path
// able to hand it back without treating a skipped lane start as a refusal.
const skippedPaidBackground = new Response(null, { status: 204 })

const ROUTING_NO_ANSWER_WAIT_MS = 240_000

type PiRoutingState = {
  relay: ReturnType<typeof createRoutingRelay>
  trackStickyRefusals?: boolean
  refusalSelection?: StickyQuotaRefusalObservation
  pendingStickyRefusal?: {
    scope: StickyQuotaRefusalObservation
    headers: Headers
    at: number
  }
  advice?: Promise<RoutingChoice | undefined>
  // Keep the sign-in version for paid routing and the account-level routing
  // key for subscription-only retries.
  attemptedOAuth?: Map<string, string>
  sentVaultLogins?: Map<string, PiRoutingLogin>
  routingQuestionId?: string
  refusedOAuth?: Set<string>
  refusedLogins?: Set<string>
  fallbackRefusalHeaders?: Map<
    string,
    { identity: string | undefined; headers: Headers }
  >
  providerBlockers?: Map<string, StickyQuotaBlocker>
  /**
   * Logins whose extra usage Claude refused in this request, each with the
   * included limit the send went past, if routing has a name for that limit.
   */
  overageRefused?: Map<string, ProvedLimitWindow | undefined>
  /** The session's stored login, when it failed before anything was sent. */
  unsentKeptLogin?: string
  refusedVaultRoutes?: Map<string, NativeVaultLoginRefusalCode>
  refusedLocalRoutes?: Set<string>
  attemptedPaid?: Set<string>
  askedInStream?: boolean
  // Logins this request took back on routing's word. A second refusal is new,
  // so the request doesn't take them back again.
  reopenedLogins?: Set<string>
  recordHeldFailure?: (
    response: Response,
    login?: PiRoutingLogin,
  ) => Promise<void>
}

function newPiRoutingState(): PiRoutingState {
  return {
    relay: createRoutingRelay(),
    attemptedPaid: new Set(),
  }
}

type PiFallbackOptions = {
  model: Model<Api>
  hostedOutputLimit?: number
  context: Context
  hostRequestId?: string
  streamOptions?: SimpleStreamOptions
  requestOrigin?: 'agent-loop' | 'direct'
  laneStart?: boolean
  storagePath: string
  effortTransitions?: readonly PiEffortTransition[]
  onResolvedToolNames?: (toolNames: ReadonlyMap<string, string>) => void
  onForkEffortApplied?: (effort: PiForkEffortHint | undefined) => void
  onThreadPrepared?: (fail: () => void) => void
  onCapacityWait?: (reason?: RoutingWaitNotice) => () => void
  routingRelay?: ReturnType<typeof createRoutingRelay>
  routingState?: PiRoutingState
  now?: () => number
  requestRemovedLogins?: Set<string>
  /** The request already chose a login a second time. */
  choseAgain?: boolean
  /** Logins the request sent to before that second choice, which leaves them out. */
  triedLogins?: ReadonlySet<string>
  /** The session's stored login refused, so this choice leaves it out. */
  refusedKeptLogin?: string
}

async function executeWithFallback(
  options: PiFallbackOptions,
): Promise<Response> {
  const routingState = options.routingState ?? newPiRoutingState()
  const hostRequestId = options.hostRequestId ?? randomUUID()
  routingState.routingQuestionId ??= hostRequestId
  for (;;) {
    try {
      return await chooseAndSend({ ...options, routingState, hostRequestId })
    } catch (error) {
      if (
        error instanceof PiLocalSignInRequired &&
        !piForkHeadSession(options.streamOptions) &&
        !options.laneStart
      ) {
        routingState.refusedLocalRoutes ??= new Set()
        if (routingState.refusedLocalRoutes.has(error.routeId)) throw error
        routingState.refusedLocalRoutes.add(error.routeId)
        routingState.advice = undefined
        routingState.routingQuestionId = randomUUID()
        continue
      }
      if (
        !(error instanceof PiVaultLoginRefusal) ||
        options.laneStart ||
        isPiSdkWarm(options.streamOptions) ||
        !isNativeVaultLoginRefusal(error.code)
      )
        throw error
      options.streamOptions?.signal?.throwIfAborted()
      routingState.refusedVaultRoutes ??= new Map()
      const refused = routingState.refusedVaultRoutes
      if (refused.has(error.routeId)) throw error
      // A later vault inventory may let this login serve other messages.
      // This message still chooses from the remaining logins only.
      refused.set(error.routeId, error.code)
      routingState.advice = undefined
      routingState.routingQuestionId = randomUUID()
    }
  }
}

async function chooseAndSend(
  options: PiFallbackOptions & {
    routingState: PiRoutingState
    hostRequestId: string
  },
): Promise<Response> {
  const { routingState, hostRequestId } = options
  routingState.attemptedOAuth ??= new Map()
  routingState.overageRefused ??= new Map()
  const { attemptedOAuth, attemptedPaid } = routingState
  const vaultLoginAlreadySent = (account: PiRoutingLogin) => {
    if (!routingState.refusedVaultRoutes?.size || !account.accountIdentity)
      return false
    for (const login of routingState.sentVaultLogins?.values() ?? []) {
      if (
        login.credentialId === account.credentialId &&
        login.accountIdentity &&
        sameAccount(login.accountIdentity, account.accountIdentity)
      )
        return true
    }
    return false
  }
  options = {
    ...options,
    hostRequestId,
    routingRelay: routingState.relay,
    routingState,
  }
  const native = getPiNativeRuntime(options.storagePath)
  const readChoiceView = () =>
    routingState.refusedVaultRoutes?.size
      ? native.view(options.streamOptions?.signal, options.model.id)
      : native.requestView(options.streamOptions?.signal, options.model.id)
  let snapshot = await readChoiceView()
  const sdkWarm = isPiSdkWarm(options.streamOptions)
  if (
    !options.laneStart &&
    !sdkWarm &&
    (await native.recheckIncludedLimits(
      snapshot,
      options.model.id,
      options.streamOptions?.signal,
    ))
  )
    snapshot = await readChoiceView()
  const chosenFrom = snapshot
  const usedUpAtStart =
    options.choseAgain || options.laneStart || sdkWarm
      ? undefined
      : native.usedUpAccounts(chosenFrom, options.model.id)
  const heldAtStart =
    usedUpAtStart && native.heldAccounts(chosenFrom, options.model.id)
  const triedBefore = new Set(attemptedOAuth.keys())
  const triedNow = (account: PiRoutingLogin) => {
    const login = piTriedLoginKey(account)
    return attemptedOAuth.has(login) && !triedBefore.has(login)
  }
  /**
   * Whether a login that a limit held back at the start may serve now, for
   * example because another chat's usage check has shown room since. Looks at
   * the current accounts, not at the ones this request chose from.
   */
  const heldLoginFreed = async (onlyId?: string) => {
    if (!heldAtStart?.size) return false
    const { accounts } = await native.view(
      options.streamOptions?.signal,
      options.model.id,
    )
    for (const account of accounts)
      if (
        heldAtStart.has(account.id) &&
        (onlyId === undefined || account.id === onlyId) &&
        !wasRemoved(account) &&
        !triedNow(account) &&
        nativeReady(account) &&
        (await sendAdmits(account.id))
      )
        return true
    return false
  }
  const chooseAgain = () =>
    executeWithFallback({
      ...options,
      choseAgain: true,
      triedLogins: new Set(
        [...attemptedOAuth.keys()].filter((login) => !triedBefore.has(login)),
      ),
    })
  /**
   * Before a refusal: start over once if a login that a limit held back is
   * free. `chooseAgainIfRead` starts no check of a used-up login, but also
   * starts over when the usage of a login has become known that was refused
   * only for lack of a reading.
   */
  const chooseAgainIfFreed = async () =>
    usedUpAtStart &&
    (await native.freedSince(
      usedUpAtStart,
      chosenFrom,
      options.model.id,
      options.streamOptions?.signal,
    ))
      ? chooseAgain()
      : chooseAgainIfRead()
  const chooseAgainIfRead = async () =>
    usedUpAtStart &&
    ((await heldLoginFreed()) ||
      (await readUnreadLogins({
        read: () =>
          native.view(options.streamOptions?.signal, options.model.id),
        usedUp: (current) => native.usedUpAccounts(current, options.model.id),
        quotaManager,
        model: options.model.id,
        signal: options.streamOptions?.signal,
      })) ||
      // The usage check above can take many seconds.
      (await heldLoginFreed()))
      ? chooseAgain()
      : undefined
  let storage = snapshot.policyStorage
  const routingRelay = routingState.relay
  const routingSessionId = options.streamOptions?.sessionId
  const forkHead = piForkHeadSession(options.streamOptions)
  const step =
    !options.laneStart &&
    !forkHead &&
    isPiPrimaryRequest(options.streamOptions, options.requestOrigin)
      ? 'main'
      : undefined
  const retryKey = routingSessionId
    ? piQuotaRetryKey(options.storagePath, routingSessionId)
    : ''
  const turnId = routingSessionId
    ? piQuotaTurnId(options.context, routingSessionId)
    : ''
  if (
    routingSessionId &&
    step &&
    (getRoutingMode(storage) === 'sticky-balanced' || hasSharedRouting())
  )
    stickyQuotaRefusals.select(retryKey, options.model.id)
  const refusalScope = (account: PiRoutingLogin) =>
    piRefusalScope(retryKey, options.model.id, account)
  const spentLogin = (account: PiRoutingLogin) =>
    !!step &&
    stickyQuotaRefusals.shouldLeave(refusalScope(account), options.now?.())
  // The turn whose removals this request shares.
  const removalTurn = piRemovalTurn(options.context)
  const sharedRouting = !!routingSessionId && hasSharedRouting()
  const removedLogins = () =>
    piRemovedLoginKeys(retryKey, removalTurn, options.requestRemovedLogins)
  const removedForGood = (account: PiRoutingLogin) =>
    routingState.unsentKeptLogin === piTriedLoginKey(account) ||
    options.refusedKeptLogin === piTriedLoginKey(account) ||
    (sharedRouting && removedLogins()?.has(piRoutingLoginKey(account)))
  const wasRemoved = (account: PiRoutingLogin) =>
    routingState.overageRefused?.has(piTriedLoginKey(account)) ||
    removedForGood(account)
  /**
   * The included limit past which Claude refused this request extra usage.
   * Routing still hears of such a login, because a saved reset can open it.
   */
  const passedLimitOf = (account: PiRoutingLogin) =>
    sharedRouting && !sdkWarm && !options.laneStart && !removedForGood(account)
      ? routingState.overageRefused?.get(piTriedLoginKey(account))
      : undefined
  const earliestReset = () => native.earliestReset(snapshot, options.model.id)
  /**
   * Whether routing's answer outweighs the limits this host has on record for
   * the login: every one after a wait, but without a wait only a used-up
   * included limit, never a refusal of extra usage. A request takes each login
   * back this way only once.
   */
  const reopens = (choice: RoutingChoice, account: NativeAccountView) =>
    !sdkWarm &&
    !options.laneStart &&
    !choice.hold &&
    routingChoiceMatches(choice, account) &&
    !routingState.reopenedLogins?.has(piRoutingLoginKey(account)) &&
    (choice.endedWait === true ||
      !native.foregroundQuota(account, snapshot, options.model.id, choice)
        ?.blocked)
  /**
   * The admission past those limits, for one send on the login. Without such a
   * limit there is nothing to pass, unless the login just refused this request.
   */
  const reopen = (
    choice: RoutingChoice | undefined,
    id: string,
    justRefused = false,
  ) => {
    const account = accountView(id)
    if (!choice || !account || !reopens(choice, account)) return undefined
    if (
      !justRefused &&
      !native.confirmedQuotaBlocked(
        account,
        snapshot,
        options.model.id,
        true,
      ) &&
      !native.foregroundQuota(account, snapshot, options.model.id, choice)
        ?.blocked
    )
      return undefined
    routingState.reopenedLogins ??= new Set()
    routingState.reopenedLogins.add(piRoutingLoginKey(account))
    return { used: false }
  }
  const removeLogin = (account: PiRoutingLogin | undefined) =>
    removePiRoutingLogin(
      retryKey,
      removalTurn,
      account,
      options.requestRemovedLogins,
    )
  const vaultRefusalSnapshot = async () => {
    const current = await native.view(
      options.streamOptions?.signal,
      options.model.id,
    )
    const withEvidence: NativeAccountSnapshot = {
      ...current,
      accounts: quotaManager
        .withQuotaErrors(current)
        .accounts.map((account) => {
          const refusal = routingState.refusedVaultRoutes?.get(account.id)
          return refusal
            ? {
                ...account,
                state: refusal === 'sign-in-required' ? 'needs_reauth' : 'cold',
              }
            : account
        }),
    }
    const usedUp = native.limitedAccounts(withEvidence, options.model.id)
    return {
      ...withEvidence,
      // A removed login's floor is not why this message stopped. An actual
      // provider limit on that login can still explain when to try again.
      accounts: withEvidence.accounts.filter(
        (account) =>
          account.state === 'needs_reauth' ||
          !wasRemoved(account) ||
          usedUp.has(account.id),
      ),
    }
  }
  const homeAway = () =>
    [...(routingState.refusedVaultRoutes?.values() ?? [])].includes('home-away')
  const accountView = (id: string) =>
    snapshot.accounts.find((account) => account.id === id)
  const vaultAccountIdentities = () => {
    if (snapshot.mode !== 'claustrum') return undefined
    const identities = new Map<string, string>()
    for (const account of snapshot.accounts) {
      if (account.source === 'vault' && account.accountIdentity)
        identities.set(account.id, account.accountIdentity)
    }
    return identities
  }
  const nativeReady = (account: NativeAccountView | undefined) => {
    return Boolean(
      account?.type === 'oauth' &&
        nativeAccountCanServe(account) &&
        !isPermanentRefreshError(account.lastRefreshError) &&
        (account.source !== 'local' ||
          (account.lastRefreshError?.nextRetryAt ?? 0) <= Date.now()),
    )
  }
  const routeReady = (id: string) => {
    const account = accountView(id)
    return (
      account &&
      !routingState.refusedVaultRoutes?.has(id) &&
      !routingState.refusedLocalRoutes?.has(id) &&
      !vaultLoginAlreadySent(account) &&
      !wasRemoved(account) &&
      !options.triedLogins?.has(piTriedLoginKey(account)) &&
      nativeReady(account)
    )
  }
  const primaryAvailable = () => routeReady(STICKY_ROUTING_MAIN_ACCOUNT_ID)
  const warmQuotaBlocked = (
    account: NativeAccountView,
    quota?: OAuthQuotaSnapshot,
    modelId = options.model.id,
  ) =>
    sdkWarm && native.backgroundQuotaBlocked(account, snapshot, modelId, quota)
  const extraUsageFor = (
    id: string,
    quota?: OAuthQuotaSnapshot,
    modelId = options.model.id,
  ) => {
    if (options.laneStart || !routeReady(id)) return undefined
    const account = accountView(id)
    if (!account) return undefined
    // Apply the same veto as background authorization while choosing a route,
    // so an exhausted login doesn't stop the walk before another can serve.
    if (sdkWarm)
      return warmQuotaBlocked(account, quota, modelId)
        ? { blocked: true, extra: undefined }
        : undefined
    return native.foregroundQuota(account, snapshot, modelId, undefined, quota)
  }
  /** The included limit, proven used up, that stops this login without extra usage. */
  const usedUpLimit = (id: string, quota?: OAuthQuotaSnapshot) => {
    const account = accountView(id)
    return account && routeReady(id)
      ? native.includedLimitBlocker(account, snapshot, options.model.id, quota)
      : undefined
  }
  const usageFor = (id: string, quota?: OAuthQuotaSnapshot) =>
    usedUpLimit(id, quota)
      ? { blocked: true, extra: undefined }
      : extraUsageFor(id, quota)
  let { quotaManager, getUsableFallbackAccounts } = getPiRoutingServices(
    options.storagePath,
    snapshot,
  )
  let mainAccountId = accountView(
    STICKY_ROUTING_MAIN_ACCOUNT_ID,
  )?.accountIdentity
  quotaManager.seedMainFromStorage(storage, mainAccountId)
  quotaManager.seedFallbacksFromAccounts(
    (storage?.accounts ?? []).filter(isOAuthAccount),
  )

  type PiStickyRoute = {
    id: string
    quota?: OAuthQuotaSnapshot
    order: number
    account?: OAuthAccount
  }

  function quotaObservationIsFresh(
    quota: OAuthQuotaSnapshot | undefined,
    modelId: string,
  ): boolean {
    if (stickyQuotaSnapshotIsFresh(quota, storage, Date.now(), modelId))
      return true
    // A successful usage response without quota windows is not a failed poll.
    // Pi can serve that OAuth account without a known remaining capacity.
    if (
      !quota ||
      quota.five_hour ||
      quota.seven_day ||
      quota.source !== 'poll' ||
      quota.checkedAt === undefined
    )
      return false
    const age = getQuotaCheckIntervalMs(storage)
    const scopedWindow = getScopedQuotaWindowForModel(quota, modelId)
    return (
      Date.now() - quota.checkedAt < age &&
      (!scopedWindow || Date.now() - scopedWindow.checkedAt < age)
    )
  }

  async function refreshRoutingSnapshot() {
    snapshot = await native.view(
      options.streamOptions?.signal,
      options.model.id,
    )
    storage = snapshot.policyStorage
    mainAccountId = accountView(STICKY_ROUTING_MAIN_ACCOUNT_ID)?.accountIdentity
    ;({ quotaManager, getUsableFallbackAccounts } = getPiRoutingServices(
      options.storagePath,
      snapshot,
    ))
    quotaManager.seedMainFromStorage(storage, mainAccountId)
    quotaManager.seedFallbacksFromAccounts(
      storage.accounts.filter(isOAuthAccount),
    )
  }

  async function buildStickyRoutes(modelId: string, migrating = false) {
    await refreshRoutingSnapshot()
    const mainEntry = quotaManager.getMain(mainAccountId)
    let mainQuota = mainEntry?.quota
    // The check of a used-up login ran before or runs beside this request.
    // After a refusal, that login may be the last one left.
    const usedUp = (id: string) => {
      const account = accountView(id)
      return (
        !migrating &&
        !!account &&
        !!native.includedLimitBlocker(account, snapshot, modelId)
      )
    }
    if (
      primaryAvailable() &&
      !usedUp(STICKY_ROUTING_MAIN_ACCOUNT_ID) &&
      !stickyQuotaAdmissionIsFresh(
        mainEntry?.quota,
        storage,
        Date.now(),
        modelId,
      )
    ) {
      try {
        mainQuota = await quotaManager.refreshMain(
          mainAccountId,
          '',
          undefined,
          'admission',
        )
      } catch {}
    }
    const usableFallbacks = await getUsableFallbackAccounts(storage, {
      modelId,
      afterRefusal: migrating,
    })
    const usableById = new Map(
      usableFallbacks.map((account) => [account.id, account]),
    )
    const usableIds = new Set(usableById.keys())
    const beforePaidFallback = migrating && hasPaidRoute()
    const allRoutes: PiStickyRoute[] = []
    if (primaryAvailable()) {
      allRoutes.push({
        id: STICKY_ROUTING_MAIN_ACCOUNT_ID,
        quota: mainQuota,
        order: 0,
      })
    }
    for (const [index, configured] of (storage?.accounts ?? []).entries()) {
      if (!nativeAccountCanServe(configured) || !isOAuthAccount(configured))
        continue
      const account = usableById.get(configured.id) ?? configured
      if (!routeReady(account.id)) continue
      let accountQuota =
        quotaManager.getFallback(account.id, account)?.quota ?? account.quota
      if (
        !usedUp(account.id) &&
        !stickyQuotaAdmissionIsFresh(accountQuota, storage, Date.now(), modelId)
      ) {
        try {
          accountQuota = await quotaManager.refreshFallback(
            account.id,
            '',
            account,
            'admission',
          )
        } catch {}
      }
      // Another request may have refreshed the shared reading after the first
      // eligibility scan. Check the current reading against policy before paying.
      if (
        beforePaidFallback &&
        stickyQuotaAdmissionIsFresh(accountQuota, storage, Date.now(), modelId)
      )
        usableIds.add(account.id)
      allRoutes.push({
        id: account.id,
        quota: accountQuota,
        order: index + 1,
        account,
      })
    }
    // Both new placements and cached pins use this pool. A removal may have
    // landed while a quota poll was in flight.
    const availableRoutes = allRoutes.filter((route) => routeReady(route.id))
    // Used-up limits stand at 0% here, so holds, moves and refusals treat them
    // like any other exhausted window.
    const usedUpAccountIds = new Set<string>()
    for (const route of availableRoutes) {
      const account = accountView(route.id)
      if (!account) continue
      if (native.includedLimitBlocker(account, snapshot, modelId, route.quota))
        usedUpAccountIds.add(route.id)
      route.quota = native.decisionQuota(
        account,
        snapshot,
        modelId,
        route.quota,
      )
    }
    const retainAccountIds = new Set(
      availableRoutes.flatMap((route) => {
        const refreshError =
          route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID
            ? storage?.refresh?.mainLastRefreshError
            : route.account?.lastRefreshError
        if (isPermanentRefreshError(refreshError)) return []
        const usage = extraUsageFor(route.id, route.quota, modelId)
        if (usage?.blocked) return []
        if (usage?.extra) return [route.id]
        if (
          stickyQuotaAdmissionIsFresh(
            route.quota,
            storage,
            Date.now(),
            modelId,
          ) &&
          decideStickyQuotaFailure({
            quota: route.quota,
            modelId,
            sessionId: options.streamOptions?.sessionId,
            holdUntil: sessionCacheActivity.holdUntil(
              options.streamOptions?.sessionId,
              route.id,
              Date.now(),
              getMaxSameAccountWait(storage),
            ),
          }).action === 'migrate'
        ) {
          return []
        }
        if (
          (quotaWindowHasReset(
            getScopedQuotaWindowForModel(route.quota, modelId),
          ) ||
            (!quotaSnapshotHasStandardWindows(route.quota) &&
              quotaObservationIsFresh(route.quota, modelId))) &&
          !quotaSnapshotPassesModelScope(route.quota, modelId, storage)
        )
          return []
        if (
          isKillswitchEnabled(storage) &&
          !killswitchPassesPolicy(
            route.quota,
            storage,
            route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID ? undefined : route.id,
            modelId,
          )
        ) {
          return []
        }
        return [route.id]
      }),
    )
    const candidates = availableRoutes.flatMap<StickyRouteCandidate>(
      (route) => {
        const usage = extraUsageFor(route.id, route.quota, modelId)
        if (usage?.blocked) return []
        if (usage?.extra && route.quota)
          return [
            {
              accountId: route.id,
              quota: route.quota,
              order: route.order,
              extraUsage: true,
            },
          ]
        // A poll can omit the standard windows and still prove that this
        // particular model is exhausted.
        if (!quotaSnapshotPassesModelScope(route.quota, modelId, storage))
          return []
        const quota = quotaSnapshotHasStandardWindows(route.quota)
          ? route.quota
          : undefined
        const accountId =
          route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID ? undefined : route.id
        const quotaState: QuotaState = quota
          ? { kind: 'known', quota }
          : { kind: 'unknown' }
        const policyQuota =
          quota ??
          (quotaSnapshotHasNoLimits(route.quota) ? route.quota : undefined)
        const passesKillswitch =
          !isKillswitchEnabled(storage) ||
          killswitchPassesPolicy(policyQuota, storage, accountId, modelId)
        const passes =
          passesKillswitch &&
          (quotaState.kind === 'unknown'
            ? // Beside a used-up login, a chat is placed without waiting for
              // every reading, so the rule for unknown quota applies here.
              !usedUpAccountIds.size ||
              quotaObservationIsFresh(route.quota, modelId) ||
              quotaSnapshotPassesPolicy(policyQuota, storage)
            : quotaSnapshotPassesPolicy(quotaState.quota, storage) &&
              (route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID ||
                usableIds.has(route.id)))
        return passes
          ? [
              {
                accountId: route.id,
                quota: quotaState,
                order: route.order,
              },
            ]
          : []
      },
    )
    return {
      allRoutes: availableRoutes,
      candidates,
      retainAccountIds,
      usedUpAccountIds,
    }
  }

  async function pollPrimaryQuota(afterRefusal: boolean) {
    const main = accountView(STICKY_ROUTING_MAIN_ACCOUNT_ID)
    // Removal bars model sends to this login, not a usage-only read.
    if (!main || !nativeReady(main) || (!afterRefusal && wasRemoved(main)))
      return undefined
    const identity = main.accountIdentity
    let rawExhausted: OAuthQuotaSnapshot | undefined
    try {
      const quota = await quotaManager.refreshMain(
        identity,
        '',
        undefined,
        undefined,
        afterRefusal && identity
          ? (raw) => {
              if (
                raw.accountIdentity === identity &&
                quotaPollProvesGeneralExhaustion(raw)
              )
                rawExhausted = raw
            }
          : undefined,
      )
      if (rawExhausted)
        return {
          generalExhausted: true,
          modelScopeExhausted: false,
          rawExhausted,
        }
      const entry = quotaManager.getMain(identity)
      return {
        generalExhausted: false,
        modelScopeExhausted: Boolean(
          entry &&
            entry.refreshAfter > Date.now() &&
            quotaSnapshotModelScopeIsExhausted(quota, options.model.id),
        ),
      }
    } catch {
      return undefined
    }
  }

  async function refreshPrimaryModelScope() {
    await refreshRoutingSnapshot()
    return (await pollPrimaryQuota(false))?.modelScopeExhausted
  }

  function primaryCachedModelScopeExhausted() {
    if (!primaryAvailable()) return false
    const entry = quotaManager.getMain(mainAccountId)
    return Boolean(
      entry &&
        quotaSnapshotModelScopeIsExhausted(entry.quota, options.model.id),
    )
  }

  function primaryFreshModelScopeExhausted() {
    if (!primaryAvailable()) return false
    const entry = quotaManager.getMain(mainAccountId)
    return Boolean(
      entry &&
        !quotaManager.isMainStale(options.model.id) &&
        quotaSnapshotModelScopeIsExhausted(entry.quota, options.model.id),
    )
  }

  routingState.refusedOAuth ??= new Set()
  routingState.refusedLogins ??= new Set()
  routingState.fallbackRefusalHeaders ??= new Map()
  routingState.providerBlockers ??= new Map()
  const {
    refusedOAuth,
    refusedLogins,
    fallbackRefusalHeaders,
    providerBlockers,
  } = routingState
  const routingMode = getRoutingMode(storage)
  let orderedQuotaRefusal: PiNativeQuotaPolicyRefusal | undefined
  const quotaRefusedRoutes = new Set<string>()

  function skipConfirmedQuota(id: string) {
    const account = accountView(id)
    if (
      !account ||
      !native.confirmedQuotaBlocked(
        account,
        snapshot,
        options.model.id,
        !sdkWarm && !options.laneStart,
      )
    )
      return false
    orderedQuotaRefusal ??= new PiNativeQuotaPolicyRefusal()
    return true
  }

  /**
   * Whether the send's own policy accepts a login that shared routing did not
   * name. A sticky send doesn't try the next login when that policy refuses, so
   * check before placing the session.
   */
  const sendAdmits = (id: string) =>
    native.admits(
      id,
      options.model.id,
      sdkWarm || options.laneStart ? 'background' : 'foreground',
    )

  /** Later choices and cache warm-ups then follow the login local order chose. */
  function recordServedLogin(sessionId: string, accountId: string) {
    void getPiStickyRouter(options.storagePath)
      .then((router) =>
        router.recordServed({
          sessionId,
          accountId,
          modelId: options.model.id,
          snapshot,
        }),
      )
      .catch(() => {})
  }

  async function sendOrderedOAuth(
    id: string,
    onResponseLogin?: (login: PiRoutingLogin) => void,
  ) {
    try {
      const response = await sendAnthropicRequest({
        ...options,
        oauthAccountId: id,
        onResponseLogin,
      })
      if (response.ok && sharedRouting && routingSessionId)
        recordServedLogin(routingSessionId, id)
      return response
    } catch (error) {
      if (!(error instanceof PiNativeQuotaPolicyRefusal)) throw error
      orderedQuotaRefusal ??= error
      quotaRefusedRoutes.add(id)
      return error
    }
  }

  const fallbackQuota = (account: OAuthAccount) =>
    quotaManager.getFallback(account.id, account)?.quota ?? account.quota
  function fallbackProviderBlocked(
    account: OAuthAccount,
    quota = fallbackQuota(account),
  ) {
    if (routingMode === 'sticky-balanced') return false
    const now = Date.now()
    const modelId = options.model.id
    const refusal = fallbackRefusalHeaders.get(account.id)
    const blocker = stickyQuotaBlockerInForce({
      quota: stickyQuotaSnapshotIsFresh(quota, storage, now, modelId)
        ? quota
        : undefined,
      responseHeaders:
        refusal?.identity ===
        (account.anthropicAccountUuid ?? account.authLineageId)
          ? refusal?.headers
          : undefined,
      modelId,
      now,
    })
    if (blocker) providerBlockers.set(account.id, blocker)
    else providerBlockers.delete(account.id)
    return Boolean(blocker)
  }

  function paidRoute(id: string) {
    const account = accountView(id)
    if (
      snapshot.mode === 'local' &&
      !routingState.refusedLocalRoutes?.size &&
      account?.type === 'api' &&
      nativeAccountCanServe(account) &&
      isValidApiBaseURL(account.baseURL) &&
      attemptedPaid &&
      !attemptedPaid.has(id)
    )
      return account
  }

  const hasPaidRoute = () => storage.accounts.some(({ id }) => paidRoute(id))

  async function tryFallbackAccounts(
    admitsLogin?: (login: NativeAccountView) => boolean,
    tier?: 'included' | 'extra',
  ): Promise<Response | null> {
    if (sdkWarm && tier === 'extra') return null
    const useExtraUsage = getUseExtraUsage(storage)
    const usableOAuth = await getUsableFallbackAccounts(storage, {
      modelId: options.model.id,
      afterRefusal: refusedOAuth.size > 0,
    })
    const usableOAuthById = new Map(
      usableOAuth.map((account) => [account.id, account]),
    )
    const oauthRoute = (configured: OAuthAccount) => {
      if (!routeReady(configured.id) || quotaRefusedRoutes.has(configured.id))
        return undefined
      const view = accountView(configured.id)
      if (useExtraUsage && view && refusedLogins.has(piTriedLoginKey(view)))
        return undefined
      if (admitsLogin && (!view || !admitsLogin(view))) return undefined
      const account = usableOAuthById.get(configured.id) ?? configured
      const quota = fallbackQuota(account)
      const usedUp = usedUpLimit(account.id, quota)
      if (usedUp) {
        providerBlockers.set(account.id, usedUp)
        return undefined
      }
      const usage = extraUsageFor(account.id, quota)
      if (usage?.blocked) return undefined
      if (usage?.extra) {
        if (tier === 'included') return undefined
      } else if (
        tier === 'extra' ||
        fallbackProviderBlocked(account, quota) ||
        (!usableOAuthById.has(account.id) &&
          quotaSnapshotHasStandardWindows(quota)) ||
        (isKillswitchEnabled(storage) &&
          !killswitchPassesPolicy(quota, storage, account.id, options.model.id))
      ) {
        return undefined
      }
      return skipConfirmedQuota(account.id) ? undefined : account
    }
    const remainingOAuth = storage.accounts.flatMap((account) => {
      if (!nativeAccountCanServe(account) || !isOAuthAccount(account)) return []
      const route = oauthRoute(account)
      return route ? [route] : []
    })
    const isExtra = (account?: OAuthAccount) =>
      !!account &&
      useExtraUsage &&
      !!usageFor(account.id, fallbackQuota(account))?.extra
    if (useExtraUsage)
      remainingOAuth.sort((a, b) => Number(isExtra(a)) - Number(isExtra(b)))
    while (remainingOAuth.length) {
      // Cache warmth breaks ties within a billing tier, not across tiers.
      const nextIsExtra = isExtra(remainingOAuth[0])
      const warm = refusedOAuth.size
        ? sessionCacheActivity.warmRetryAccount(
            options.streamOptions?.sessionId,
            remainingOAuth.filter(
              (account) =>
                (useExtraUsage || !refusedOAuth.has(account.id)) &&
                isExtra(account) === nextIsExtra &&
                (nextIsExtra ||
                  !stickyQuotaBlockerInForce({
                    quota: fallbackQuota(account),
                    modelId: options.model.id,
                  })),
            ),
            (account) => account.id,
          )
        : undefined
      const [account] = remainingOAuth.splice(
        warm ? remainingOAuth.indexOf(warm) : 0,
        1,
      )
      if (!account || !routeReady(account.id)) continue
      let login: PiRoutingLogin | undefined = useExtraUsage
        ? accountView(account.id)
        : undefined
      const response = await sendOrderedOAuth(
        account.id,
        useExtraUsage
          ? (served) => {
              login = served
            }
          : undefined,
      )
      if (response instanceof PiNativeQuotaPolicyRefusal) continue
      const inspected = await firstStreamingError(response)
      const preflight = inspected.preflight
      if (preflight instanceof Response && preflight.ok) return preflight
      if (
        preflight instanceof Response &&
        !shouldFallbackStatus(preflight.status, storage)
      )
        return preflight
      refusedOAuth.add(account.id)
      if (login) refusedLogins.add(piTriedLoginKey(login))
      if (
        routingMode !== 'sticky-balanced' &&
        (preflight === 'rate_limit_error' || preflight.status === 429)
      ) {
        fallbackRefusalHeaders.set(account.id, {
          identity: account.anthropicAccountUuid ?? account.authLineageId,
          headers: inspected.response.headers,
        })
        fallbackProviderBlocked(account)
      }
      void inspected.response.body?.cancel().catch(() => {})
    }
    return null
  }

  async function tryPaidFallbackAccounts() {
    let opened = false
    for (const { id } of storage.accounts) {
      const account = paidRoute(id)
      if (!account) continue
      // Each paid key needs its own fresh usage poll proving the main
      // subscription's limit is used up. The previous key's attempt may have
      // lasted past the subscription's reset, so its poll can't be reused.
      const quota = await pollPrimaryQuota(true)
      if (!quota?.generalExhausted)
        return { opened, modelScopeExhausted: quota?.modelScopeExhausted }
      const main = primaryAvailable()
        ? accountView(STICKY_ROUTING_MAIN_ACCOUNT_ID)
        : undefined
      if (
        main &&
        !attemptedOAuth.has(piTriedLoginKey(main)) &&
        usageFor(main.id, quota.rawExhausted)?.extra
      )
        return { opened, recoveredMain: true as const }
      opened = true
      if (options.laneStart || sdkWarm)
        return { opened, response: skippedPaidBackground }
      const { preflight, response } = await firstStreamingError(
        await sendAnthropicRequest({ ...options, apiAccount: account }),
      )
      if (
        preflight instanceof Response &&
        (preflight.ok || !shouldFallbackStatus(preflight.status, storage))
      )
        return { opened, response: preflight }
      void response.body?.cancel().catch(() => {})
    }
    return { opened }
  }

  if (forkHead && routingSessionId) {
    const signal = options.streamOptions?.signal
    // The account comes only from the shared routing answer for the fork's
    // session, which names the head's account (whose cache the fork reads).
    // Bypass local session-account assignments so neither the head nor the
    // fork moves.
    const advice = await raceWithSignal(
      signal,
      () =>
        (routingState.advice ??= routingRelay.accountFor(
          routingSessionId,
          options.model.id,
          routingCandidates(snapshot.accounts),
          {
            requestId: randomUUID(),
            capacityWait: 'wait',
            maxNoAnswerWaitMs: ROUTING_NO_ANSWER_WAIT_MS,
            signal,
            onCapacityWait: options.onCapacityWait,
            earliestReset,
            warmCredentialId: routingWarmCredential(
              snapshot.accounts,
              undefined,
              routingSessionId,
            ),
          },
        )),
    )
    signal?.throwIfAborted()
    if (!advice) throw new PiForkRefusal('routing')
    const account = snapshot.accounts.find((candidate) =>
      routingChoiceMatches(advice, candidate),
    )
    if (!account || !routeReady(account.id) || advice.hold)
      throw new PiForkRefusal('account')
    try {
      const inspected = await raceWithSignal(signal, async () =>
        firstStreamingError(
          await sendAnthropicRequest({
            ...options,
            oauthAccountId: account.id,
            expectedAccountIdentity: account.accountIdentity,
            expectedCredentialId: piCredentialId(account),
            routingChoice: advice,
          }),
        ),
      )
      signal?.throwIfAborted()
      const response =
        inspected.preflight instanceof Response
          ? inspected.preflight
          : inspected.response
      if (inspected.preflight instanceof Response && response.ok)
        return response
      if (response.status === 429) {
        let quota: OAuthQuotaSnapshot | undefined = quotaExhaustionFromHeaders(
          response.headers,
          options.model.id,
        )
        if (Object.keys(quota).length === 0) {
          try {
            quota = await raceWithSignal(signal, () =>
              account.id === STICKY_ROUTING_MAIN_ACCOUNT_ID
                ? quotaManager.refreshMain(mainAccountId, '')
                : quotaManager.refreshFallback(
                    account.id,
                    '',
                    storage.accounts.find(
                      (candidate) =>
                        candidate.id === account.id &&
                        isOAuthAccount(candidate),
                    ) as OAuthAccount | undefined,
                  ),
            )
          } catch {
            quota = undefined
          }
        }
        signal?.throwIfAborted()
        const decision = decideStickyQuotaFailure({
          quota,
          modelId: options.model.id,
          responseHeaders: response.headers,
          unconfirmedRetry: {
            counter: stickyQuotaRetries,
            sessionId: JSON.stringify([options.storagePath, routingSessionId]),
            turnId: String(
              options.context.messages.findLast(
                (message) => message.role === 'user',
              )?.timestamp ?? routingSessionId,
            ),
            accountId: account.id,
          },
        })
        if (decision.action === 'retain') {
          return hostRetryResponse(
            new Response(response.body, {
              status: 429,
              headers: stickyRetainRetryHeaders(response.headers),
            }),
          )
        }
        void response.body?.cancel().catch(() => {})
        throw new PiForkRefusal('limit')
      }
      void response.body?.cancel().catch(() => {})
      throw new PiForkRefusal('failed')
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof PiForkRefusal) throw error
      throw new PiForkRefusal('failed')
    }
  }
  if (sharedRouting) clearPiRemovedLoginsBefore(retryKey, removalTurn)
  const proactiveQuotaDecision = (
    accountId: string,
    quota?: OAuthQuotaSnapshot,
  ) => {
    const now = Date.now()
    return stickyQuotaAdmissionIsFresh(quota, storage, now, options.model.id)
      ? decideStickyQuotaFailure({
          quota,
          modelId: options.model.id,
          sessionId: routingSessionId,
          holdUntil: sessionCacheActivity.holdUntil(
            routingSessionId,
            accountId,
            now,
            getMaxSameAccountWait(storage),
          ),
          now,
        })
      : undefined
  }
  const routingOffers = () => {
    const offers = routingCandidates(snapshot.accounts).filter(
      (account) =>
        !routingState.refusedVaultRoutes?.has(account.id) &&
        !routingState.refusedLocalRoutes?.has(account.id) &&
        !vaultLoginAlreadySent(account) &&
        (!wasRemoved(account) || passedLimitOf(account)),
    )
    return offers.some(
      (account) =>
        account.accountIdentity &&
        !spentLogin(account) &&
        routeReady(account.id) &&
        !warmQuotaBlocked(account, account.quota) &&
        !native.foregroundQuota(account, snapshot, options.model.id)?.blocked,
    )
      ? offers.filter(
          (account) =>
            !spentLogin(account) ||
            proactiveQuotaDecision(account.id, account.quota)?.action ===
              'hold',
        )
      : offers
  }
  if (routingSessionId && !routingState.advice) {
    routingState.advice = (async () => {
      const router = await getPiStickyRouter(options.storagePath)
      const assignment = await router.readAssignment(routingSessionId)
      const routingPath = snapshot.routingPath
      const candidates = sharedRouting
        ? routingOffers()
        : routingCandidates(snapshot.accounts)
      if (
        sharedRouting &&
        (removedLogins()?.size ||
          routingState.refusedVaultRoutes?.size ||
          routingState.refusedLocalRoutes?.size ||
          !snapshot.accounts.some(
            (account) =>
              account.type === 'oauth' && nativeAccountCanServe(account),
          )) &&
        !candidates.some((account) => account.accountIdentity)
      ) {
        routingRelay.override(routingSessionId, 'no routing offers remain')
        return undefined
      }
      return routingRelay.accountFor(
        routingSessionId,
        options.model.id,
        candidates,
        {
          requestId: routingState.routingQuestionId ?? hostRequestId,
          step,
          paidCredits: true,
          capacityWait: 'wait',
          maxNoAnswerWaitMs: ROUTING_NO_ANSWER_WAIT_MS,
          waitsForSelection: !routingHasHeldAccount(
            assignment,
            candidates,
            snapshot.mode,
            options.model.id,
          ),
          refreshSelectionOffer: async () => {
            await refreshRoutingSnapshot()
            const candidates = routingOffers()
            return {
              candidates,
              warmCredentialId: routingWarmCredential(
                candidates,
                snapshot.routingPath === routingPath
                  ? router.peekAssignment(routingSessionId)
                  : undefined,
                routingSessionId,
              ),
            }
          },
          signal: options.streamOptions?.signal,
          onCapacityWait: options.onCapacityWait,
          earliestReset,
          warmCredentialId: routingWarmCredential(
            candidates,
            assignment,
            routingSessionId,
          ),
        },
      )
    })()
  }
  const cachedAdvice = await routingState.advice
  const removedAdvice =
    sharedRouting &&
    cachedAdvice &&
    piRoutingChoiceWasRemoved(
      cachedAdvice,
      retryKey,
      removalTurn,
      options.requestRemovedLogins,
    )
  if (removedAdvice) {
    routingRelay.override(routingSessionId ?? '', 'login was removed this turn')
    routingState.advice = Promise.resolve(undefined)
  }
  const advice = removedAdvice ? undefined : cachedAdvice
  const readKeepableAssignment = async (sessionId: string) => {
    const router = await getPiStickyRouter(options.storagePath)
    const stored = await router.readAssignment(sessionId)
    return assignedRoutingAccount(
      stored,
      snapshot.accounts.filter((account) => routeReady(account.id)),
      snapshot.mode,
      snapshot.accounts,
    )
      ? stored
      : undefined
  }
  const assignment =
    sharedRouting && routingSessionId && routingMode !== 'sticky-balanced'
      ? await readKeepableAssignment(routingSessionId)
      : undefined
  const stickyRouter =
    routingSessionId &&
    (routingMode === 'sticky-balanced' || advice || assignment)
      ? await getPiStickyRouter(options.storagePath)
      : undefined
  const stickyRoutes = stickyRouter
    ? await buildStickyRoutes(options.model.id)
    : undefined
  // Routing chose a login, not a logical route ID. The login may have moved
  // to a different route while the placement snapshot was being refreshed.
  const advisedAccountId = advice
    ? stickyRoutes?.allRoutes.find(({ id, quota }) => {
        const account = accountView(id)
        return (
          account &&
          routeReady(id) &&
          (!sharedRouting ||
            routingOffers().some((offer) => offer.id === id)) &&
          routingChoiceMatches(advice, account) &&
          (sdkWarm
            ? !warmQuotaBlocked(account, quota)
            : reopens(advice, account) ||
              !native.foregroundQuota(
                account,
                snapshot,
                options.model.id,
                advice,
              )?.blocked)
        )
      })?.id
    : undefined
  if (advice && !advisedAccountId)
    routingRelay.override(routingSessionId ?? '', 'account unavailable')
  /**
   * Routing gave no usable answer. Another login would write the session's
   * whole cache again, so its own login comes before the local order, unless it
   * can't serve now or would spend extra usage that another login would not.
   */
  const keptAccountId = await (async () => {
    if (!assignment || !stickyRoutes || advisedAccountId) return undefined
    const { allRoutes, candidates, retainAccountIds } = stickyRoutes
    const included = candidates.filter((candidate) => !candidate.extraUsage)
    const account = assignedRoutingAccount(
      assignment,
      (included.length ? included : candidates).flatMap(
        ({ accountId }) => accountView(accountId) ?? [],
      ),
      snapshot.mode,
      snapshot.accounts,
    )
    if (!account || !retainAccountIds.has(account.id) || spentLogin(account))
      return undefined
    const quota = allRoutes.find(({ id }) => id === account.id)?.quota
    const limited =
      included.length &&
      proactiveQuotaDecision(account.id, quota)?.action === 'hold'
    return !limited && (await sendAdmits(account.id)) ? account.id : undefined
  })()
  const placedAccountId = advisedAccountId ?? keptAccountId
  if (
    routingSessionId &&
    stickyRouter &&
    stickyRoutes &&
    (routingMode === 'sticky-balanced' || placedAccountId)
  ) {
    const sessionId = routingSessionId
    routingState.trackStickyRefusals = !!step
    const router = stickyRouter
    let routes = stickyRoutes
    let measuredBytes: number | undefined
    const initialInputBytes = () =>
      (measuredBytes ??= Math.max(
        1,
        Buffer.byteLength(JSON.stringify(options.context)),
      ))
    const mainPermanentlyUnavailable = !primaryAvailable()
    const incompleteQuotaPool =
      (routes.allRoutes.length === 0 && !mainPermanentlyUnavailable) ||
      routes.allRoutes.some(
        (candidate) =>
          !quotaObservationIsFresh(candidate.quota, options.model.id),
      )
    const family = stickyRouteFamilyForModel(options.model.id)
    const canReplace = (failed: PiRoutingLogin) =>
      routes.candidates.some((candidate) => {
        const account = accountView(candidate.accountId)
        return (
          account &&
          piTriedLoginKey(account) !== piTriedLoginKey(failed) &&
          stickyRouteCandidateWeight({
            candidate,
            family,
            modelId: options.model.id,
            storage,
          }) > 0
        )
      })
    const alternate =
      !incompleteQuotaPool &&
      routes.candidates.some((candidate) => {
        const account = accountView(candidate.accountId)
        return (
          account &&
          !spentLogin(account) &&
          stickyRouteCandidateWeight({
            candidate,
            family,
            modelId: options.model.id,
            storage,
          }) > 0
        )
      })
    const excludeAccountIds = alternate
      ? new Set(
          routes.allRoutes.flatMap((route) => {
            const account = accountView(route.id)
            return account &&
              spentLogin(account) &&
              proactiveQuotaDecision(route.id, route.quota)?.action !== 'hold'
              ? [route.id]
              : []
          }),
        )
      : undefined
    /** The wait for the reset that Claude's refusal of the login named. */
    const refusalHold = (id: string) => {
      const account = accountView(id)
      const limit = account && native.confirmedLimit(account, options.model.id)
      const now = Date.now()
      return limit
        ? decideStickyQuotaFailure({
            quota: {
              source: 'poll',
              checkedAt: now,
              seven_day: {
                usedPercent: 100,
                remainingPercent: 0,
                checkedAt: now,
                resetsAt: new Date(limit.resetAt).toISOString(),
              },
            },
            sessionId,
            holdUntil: sessionCacheActivity.holdUntil(
              sessionId,
              id,
              now,
              getMaxSameAccountWait(storage),
            ),
            now,
          })
        : undefined
    }
    // A usage reading can lag behind a refusal, so a login can look free that
    // the send's own policy then rejects, and the message would end there. Keep
    // such a login only when its reset is near enough to wait for.
    const rejected = new Set<string>()
    if (!placedAccountId && !sdkWarm && !options.laneStart)
      for (const { id, quota } of routes.allRoutes)
        if (
          !(await sendAdmits(id)) &&
          proactiveQuotaDecision(id, quota)?.action !== 'hold' &&
          refusalHold(id)?.action !== 'hold'
        )
          rejected.add(id)
    const usedUpAccountIds = new Set([...routes.usedUpAccountIds, ...rejected])
    let resolution = await router.resolve({
      sessionId,
      family,
      modelId: options.model.id,
      affinityModelId: options.model.id,
      // Keep an existing route after a temporary quota poll failure, but do not
      // choose a new balanced route until the account pool has current quota data.
      // A used-up login can't keep the route, so then the choice doesn't wait.
      candidates: placedAccountId
        ? routes.allRoutes
            .filter((route) => route.id === placedAccountId)
            .map((route) => ({
              accountId: route.id,
              order: route.order,
              quota: route.quota ?? { kind: 'unknown' as const },
            }))
        : incompleteQuotaPool && !usedUpAccountIds.size
          ? []
          : routes.candidates,
      retainAccountIds: placedAccountId
        ? new Set([placedAccountId])
        : routes.retainAccountIds,
      usedUpAccountIds,
      ...(placedAccountId
        ? { routingAccountId: placedAccountId }
        : {
            excludeAccountIds:
              excludeAccountIds || rejected.size
                ? new Set([...(excludeAccountIds ?? []), ...rejected])
                : undefined,
          }),
      accountIdentities: vaultAccountIdentities(),
      storage,
      inputBytes: initialInputBytes,
    })
    if (resolution?.migrated) {
      clearPiStickyQuotaRetries(options.storagePath, sessionId)
    }
    const again = resolution ? undefined : await chooseAgainIfFreed()
    if (again) return again
    if (
      !resolution &&
      incompleteQuotaPool &&
      !(
        rejected.size &&
        routes.allRoutes.every((route) => rejected.has(route.id))
      )
    ) {
      const error = new Error(
        'Sticky-balanced routing is waiting for current OAuth quota snapshots',
      )
      Object.assign(error, {
        code: 'ECONNRESET',
        syscall: 'sticky-routing',
      })
      throw error
    }
    const noRouteResponse = async () => {
      const waitForReset = getWaitForReset(storage) && !advice
      if (
        (options.laneStart || sdkWarm) &&
        native.limitedAccounts(snapshot, options.model.id).size
      )
        throw new PiNativeQuotaPolicyRefusal()
      if (snapshot.mode === 'claustrum') {
        const current = await vaultRefusalSnapshot()
        const usedUp = native.limitedAccounts(current, options.model.id)
        return createNativeVaultNoRouteResponse({
          snapshot: current,
          modelId: options.model.id,
          sticky: true,
          sessionId,
          providerBlockers: [...usedUp.values()],
          exhaustedIds: new Set(usedUp.keys()),
          fallbackToProviderExhaustion: true,
          homeAway: homeAway(),
          waitForReset,
        })
      }
      const usedUp = native.limitedAccounts(snapshot, options.model.id)
      const unread = unreadUsage(
        quotaManager.withQuotaErrors(snapshot),
        usedUp,
        options.model.id,
      )
      const usedUpReason = describeUsedUpAccounts(
        [...usedUp.values()],
        !!unread,
      )
      const reauth = createNativeLocalNoRouteError({
        snapshot: {
          ...snapshot,
          accounts: snapshot.accounts.map((account) => ({
            ...account,
            quota:
              routes.allRoutes.find((route) => route.id === account.id)
                ?.quota ?? account.quota,
          })),
        },
        modelId: options.model.id,
        sticky: true,
        otherReasons: usedUpReason ? [usedUpReason] : undefined,
        declinedIds: routingState.refusedLocalRoutes?.size
          ? [...routingState.refusedLocalRoutes]
          : undefined,
      })
      if (reauth) return reauth.response()
      const usedUpResponse = createNativeLocalUsedUpResponse({
        snapshot,
        usedUp,
        sessionId,
        waitForReset,
      })
      if (usedUpResponse) return usedUpResponse
      return createStickyNoRouteResponse({
        routeQuotas: routes.allRoutes.flatMap((route) =>
          route.quota ? [route.quota] : [],
        ),
        routeIdentities: routes.allRoutes
          .filter((route) => route.quota)
          .map((route) => accountView(route.id)?.accountIdentity),
        routeAccountIds: routes.allRoutes
          .filter((route) => route.quota)
          .map((route) => route.id),
        storage,
        sessionId,
        modelId: options.model.id,
        unread,
        waitForReset,
      })
    }
    if (!resolution) return noRouteResponse()
    let route = routes.allRoutes.find(
      (candidate) => candidate.id === resolution?.accountId,
    )
    if (resolution && route) {
      let storedRoutingScope: OAuthQuotaSnapshot['scoped']
      let servedLogin: PiRoutingLogin | undefined
      let servedTimes:
        | { startedAtMs?: number; observedAtMs: number }
        | undefined
      const selectRefusalLogin = (id: string) => {
        const account = accountView(id)
        if (!routingState.trackStickyRefusals || !account) return
        const scope = refusalScope(account)
        routingState.refusalSelection = {
          ...scope,
          generation: stickyQuotaRefusals.select(
            scope.sessionId,
            scope.modelId,
            scope.login,
          ),
        }
      }
      selectRefusalLogin(route.id)
      const sendRoute = (
        selected: PiStickyRoute,
        choice?: RoutingChoice,
        admission = reopen(choice, selected.id),
      ) => {
        servedLogin = undefined
        servedTimes = undefined
        routingState.pendingStickyRefusal = undefined
        selectRefusalLogin(selected.id)
        return sendAnthropicRequest({
          ...options,
          oauthAccountId: selected.id,
          expectedAccountIdentity:
            choice?.account_id ?? accountView(selected.id)?.accountIdentity,
          expectedCredentialId: piCredentialId(accountView(selected.id)),
          routingChoice: choice,
          routingHoldAdmission: admission,
          onResponseLogin: (login, times) => {
            servedLogin = login
            servedTimes = times
          },
          onStoredRoutingScope: (scope) => {
            storedRoutingScope = scope
          },
          route: `sticky:${selected.id}`,
        })
      }
      const removesStatus = (status: number) =>
        status === 401 ||
        status === 403 ||
        (status >= 500 && storage.fallbackOn?.includes(status) === true)
      const inspectQuotaFailure = async (
        selected: PiStickyRoute,
        responseHeaders: Headers,
        login: PiRoutingLogin | undefined,
        streaming = false,
      ) => {
        const modelId = options.model.id
        const headerQuota = quotaExhaustionFromHeaders(responseHeaders, modelId)
        let quota: OAuthQuotaSnapshot | undefined = headerQuota
        // Do not extend the usage endpoint's own rate limit when the refusal
        // already confirms exhaustion.
        if (Object.keys(headerQuota).length === 0) {
          try {
            quota =
              selected.id === STICKY_ROUTING_MAIN_ACCOUNT_ID
                ? await quotaManager.refreshMain(mainAccountId, '')
                : await quotaManager.refreshFallback(
                    selected.id,
                    '',
                    selected.account,
                  )
          } catch {
            // Retain affinity when the quota probe itself is unavailable.
            quota = undefined
          }
        }
        const observed = routingState.pendingStickyRefusal
        let useStreak = false
        let streakMigration = false
        let turnBudgetSpent = false
        const decision = decideStickyQuotaFailure({
          quota,
          modelId,
          responseHeaders,
          sessionId,
          unconfirmedRetry: {
            counter: stickyQuotaRetries,
            sessionId: retryKey,
            turnId,
            accountId: selected.id,
          },
          unconfirmedRetryLimit: (turnLimit) => {
            turnBudgetSpent = turnLimit
            if (streaming || !observed) return undefined
            const charged = chargePiRefusal(routingState, quota)
            if (!login || !canReplace(login)) return undefined
            useStreak = true
            streakMigration = charged && spentLogin(login)
            // Confirm another subscription can still serve before migrating.
            return false
          },
          holdUntil: sessionCacheActivity.holdUntil(
            sessionId,
            selected.id,
            Date.now(),
            getMaxSameAccountWait(storage),
          ),
        })
        routingState.pendingStickyRefusal = undefined
        return {
          decision,
          headerQuota,
          quota,
          streakMigration,
          useStreak,
          turnBudgetSpent,
        }
      }
      const exhaustedWindow = (
        headers: Headers,
        { headerQuota, quota }: Awaited<ReturnType<typeof inspectQuotaFailure>>,
        passedLimit?: ProvedLimitWindow,
      ) => {
        // The rejected header can identify the window while the stored scope
        // supplies its name. Use the same name the send reports to routing.
        const namingQuota =
          headerQuota.scoped?.length && storedRoutingScope
            ? { ...headerQuota, scoped: storedRoutingScope }
            : quota
        const now = Date.now()
        const proof = provedLimitWindows(
          headers,
          namingQuota,
          options.model.id,
          now,
        )
        // An expired reading is not an exhausted window with an unknown reset.
        const upcoming = ({ resetsAtMs }: ProvedLimitWindow) =>
          resetsAtMs === undefined || resetsAtMs > now
        const named = proof.windows.filter(upcoming)
        return chooseExhaustedWindow(
          {
            ...proof,
            windows:
              named.length || !passedLimit
                ? named
                : [passedLimit].filter(upcoming),
          },
          now,
        )
      }
      const recordReplacementFailure = async (
        selected: PiStickyRoute,
        account: PiRoutingLogin | undefined,
        response: Response,
      ) => {
        let remove = removesStatus(response.status)
        if (response.status === 429) {
          const failure = await inspectQuotaFailure(
            selected,
            response.headers,
            account,
          )
          remove =
            failure.decision.action === 'migrate' &&
            !exhaustedWindow(response.headers, failure)
        }
        if (remove && !options.streamOptions?.signal?.aborted)
          removeLogin(account)
      }
      const sendReplacement = async (
        answer: RoutingChoice,
        selected: PiStickyRoute,
        pending: Response,
        onPlaced?: () => void,
        admission?: ReturnType<typeof reopen>,
      ) => {
        const replacement = await router.resolve({
          sessionId,
          family: stickyRouteFamilyForModel(options.model.id),
          modelId: options.model.id,
          affinityModelId: options.model.id,
          candidates: [
            {
              accountId: selected.id,
              order: selected.order,
              quota: selected.quota ?? { kind: 'unknown' },
            },
          ],
          retainAccountIds: new Set([selected.id]),
          routingAccountId: selected.id,
          accountIdentities: vaultAccountIdentities(),
          storage,
          inputBytes: initialInputBytes,
        })
        if (replacement?.accountId !== selected.id) return undefined
        onPlaced?.()
        routingState.advice = Promise.resolve(answer)
        void pending.body?.cancel().catch(() => {})
        clearPiStickyQuotaRetries(options.storagePath, sessionId)
        const response = await sendRoute(selected, answer, admission)
        // A routed replacement uses the same return path as a local migration.
        // Only record its failure for the host's next invocation.
        await recordReplacementFailure(selected, servedLogin, response)
        return hostRetryResponse(response)
      }
      const inStreamOffer = (candidates: NativeAccountView[]) => ({
        candidates,
        warmCredentialId: routingWarmCredential(
          candidates,
          resolution?.assignment,
          sessionId,
        ),
      })
      const resolveInStreamAnswer = async (
        answer: RoutingChoice,
        candidates: NativeAccountView[],
      ) => {
        if (
          !candidates.some((account) => routingChoiceMatches(answer, account))
        )
          return undefined
        // After a wait, the included limit of a login whose extra usage was
        // refused has room again. The request may use the login once more.
        if (answer.endedWait)
          for (const account of candidates)
            if (passedLimitOf(account) && reopens(answer, account))
              routingState.overageRefused?.delete(piTriedLoginKey(account))
        const refreshed = await buildStickyRoutes(options.model.id)
        return refreshed.allRoutes.find((candidate) => {
          const account = accountView(candidate.id)
          return (
            account &&
            routingChoiceMatches(answer, account) &&
            routeReady(candidate.id) &&
            !warmQuotaBlocked(account, candidate.quota)
          )
        })
      }
      const heldAccountId = route.id
      const heldAccountIdentity = accountView(route.id)?.accountIdentity
      const heldCredentialId = piCredentialId(accountView(route.id))
      const holdResponse = (
        retryAfterSeconds: number,
        upstream?: Headers,
        routingHold = false,
        refusedLoginChoice?: RoutingChoice,
      ) => {
        const headers = new Headers(upstream)
        headers.set('content-type', 'application/json')
        headers.set(
          'retry-after',
          String(
            routingHold
              ? retryAfterSeconds
              : stickyRetryAfterWithJitter(sessionId, retryAfterSeconds),
          ),
        )
        return markPiAccountHold(
          new Response(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'rate_limit_error',
                message:
                  'Sticky OAuth account quota resets shortly; retaining session affinity.',
              },
            }),
            { status: 429, headers: hostRetryHeaders(headers) },
          ),
          {
            accountId: heldAccountId,
            accountIdentity: heldAccountIdentity,
            credentialId: heldCredentialId,
            resetAt:
              Date.now() +
              (refusedLoginChoice?.hold?.retry_after_ms ??
                retryAfterSeconds * 1000),
            reason: routingHold ? 'routing_hold' : 'account_limit',
            refusedLoginChoice,
          },
        )
      }
      if (advisedAccountId && advice?.hold) {
        // The reserved send after this hold fails like any held send, so it
        // is recorded the same way as after a continue hold.
        const heldRoute = route
        routingState.recordHeldFailure = (response, login) =>
          recordReplacementFailure(heldRoute, login, response)
        return holdResponse(
          Math.ceil(advice.hold.retry_after_ms / 1000),
          undefined,
          true,
          advice,
        )
      }
      const proactiveHold = placedAccountId
        ? undefined
        : [
            proactiveQuotaDecision(route.id, route.quota),
            sdkWarm || options.laneStart ? undefined : refusalHold(route.id),
          ].find((decision) => decision?.action === 'hold')
      if (proactiveHold?.action === 'hold')
        return (await heldLoginFreed(route.id))
          ? chooseAgain()
          : holdResponse(proactiveHold.retryAfterSeconds)

      const routeChoice = route.id === advisedAccountId ? advice : undefined
      let sent: Response
      try {
        sent = await sendRoute(route, routeChoice)
      } catch (error) {
        if (
          error instanceof PiVaultLoginRefusal ||
          error instanceof PiLocalSignInRequired ||
          (options.laneStart && isNativeAuxiliaryHomeAway(error))
        )
          throw error
        const kept = accountView(route.id)
        if (
          certificateFailure(error, 'Pi') ||
          route.id !== keptAccountId ||
          !kept ||
          sdkWarm ||
          options.streamOptions?.signal?.aborted ||
          attemptedOAuth.size > 0 ||
          !snapshot.accounts.some(
            (account) => account.id !== route?.id && routeReady(account.id),
          )
        )
          throw error
        // This plugin chose the login only to keep the session's cache, and
        // nothing reached Claude, so the local order serves without it.
        logger.warn('pi', 'Stored login could not send; using local order', {
          accountId: route.id,
          // Closed name and code only: the message can carry a provider's or vault's own text.
          ...errorSummary(error),
        })
        routingState.unsentKeptLogin = piTriedLoginKey(kept)
        routingState.trackStickyRefusals = false
        return executeWithFallback(options)
      }
      const { response, preflight } = await firstStreamingError(sent)
      if (preflight instanceof Response && preflight.ok) {
        return hostRetryResponse(preflight)
      }

      let retainedResponse: Response | undefined
      let streakMigration = false
      let turnBudgetSpent = false
      let removalClass =
        sharedRouting &&
        preflight instanceof Response &&
        removesStatus(preflight.status)
      let migrate =
        removalClass ||
        (preflight instanceof Response &&
          (preflight.status === 403 || preflight.status === 401))
      const failed = servedLogin
      const retainUnconfirmed = (
        responseHeaders: Headers,
        attempt?: number,
      ) => {
        const now = Date.now()
        const headers = stickyRetainRetryHeaders(responseHeaders, now)
        const delayMs = Number(headers.get('retry-after-ms'))
        startRoutingWait({
          sessionId,
          reason: 'rate_limited',
          delayMs,
          nextMs: now + delayMs,
          attempt,
        })
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        })
      }
      if (primaryResponseAllowsApiFallback(preflight)) {
        const failedTimes = servedTimes ?? { observedAtMs: Date.now() }
        const responseHeaders =
          preflight instanceof Response ? preflight.headers : response.headers
        const failure = await inspectQuotaFailure(
          route,
          responseHeaders,
          failed,
          !(preflight instanceof Response),
        )
        let { decision } = failure
        turnBudgetSpent = failure.turnBudgetSpent
        if (failure.streakMigration && failed) {
          routes = await buildStickyRoutes(options.model.id, true)
          streakMigration = canReplace(failed)
          if (!streakMigration && turnBudgetSpent)
            decision = { action: 'migrate', reason: 'unconfirmed-retry-limit' }
        }
        const passedLimit = failed && passedLimitOf(failed)
        const exhausted =
          sharedRouting &&
          (passedLimit ||
            (decision.action !== 'retain' &&
              decision.reason !== 'unconfirmed-retry-limit'))
            ? exhaustedWindow(responseHeaders, failure, passedLimit)
            : undefined
        removalClass =
          sharedRouting &&
          (decision.action === 'migrate' || streakMigration) &&
          !exhausted
        if (
          exhausted &&
          preflight instanceof Response &&
          preflight.status === 429 &&
          failed?.accountIdentity &&
          (!wasRemoved(failed) || passedLimit) &&
          !routingState.askedInStream
        ) {
          // The send already scheduled reports for the exhausted windows.
          // Spend the ask before awaiting it so a resumed wait can't ask again.
          routingState.askedInStream = true
          const placed = accountView(route.id)
          if (
            !placed ||
            piRoutingLoginKey(placed) !== piRoutingLoginKey(failed)
          )
            await refreshRoutingSnapshot()
          let candidates = routingOffers()
          const signal = options.streamOptions?.signal
          let answer: RoutingChoice | undefined
          try {
            answer = await routingRelay.continueAfterLimit(
              sessionId,
              options.model.id,
              candidates,
              {
                ...exhausted,
                accountIdentity: failed.accountIdentity,
                credentialId: failed.credentialId,
                ...failedTimes,
                ...(routeChoice &&
                  routingChoiceMatches(routeChoice, failed) && {
                    after: routeChoice.question.requestId,
                  }),
              },
              {
                capacityWait: 'wait',
                paidCredits: true,
                maxNoAnswerWaitMs: ROUTING_NO_ANSWER_WAIT_MS,
                onCapacityWait: options.onCapacityWait,
                earliestReset,
                refreshSelectionOffer: async () => {
                  await refreshRoutingSnapshot()
                  candidates = routingOffers()
                  return inStreamOffer(candidates)
                },
                step,
                signal,
                warmCredentialId: routingWarmCredential(
                  candidates,
                  resolution.assignment,
                  sessionId,
                ),
              },
            )
          } catch (error) {
            // A refusal from routing ends the turn, as before the first send.
            // As a 429 response Pi would retry it and ask routing again.
            void preflight.body?.cancel().catch(() => {})
            throw error
          }
          const answeredFailed = answer && routingChoiceMatches(answer, failed)
          const refusedLogin =
            answer &&
            answeredFailed &&
            candidates.find((account) => routingChoiceMatches(answer, account))
          // Routing knows the refusal and still named the login: it is open
          // again. A reset near enough to hold for is waited out, except when
          // the request already waited for this answer.
          const failedReopened =
            !!answer &&
            !!refusedLogin &&
            (answer.endedWait === true || decision.action !== 'hold') &&
            reopens(answer, refusedLogin)
          if (
            answer &&
            (answeredFailed
              ? !!answer.hold || decision.action === 'hold' || failedReopened
              : !answer.hold)
          ) {
            const admitted = await resolveInStreamAnswer(answer, candidates)
            if (admitted) {
              if (answeredFailed && !failedReopened) {
                routingState.advice = Promise.resolve(answer)
                routingState.recordHeldFailure = (response, login) =>
                  recordReplacementFailure(admitted, login, response)
                void preflight.body?.cancel().catch(() => {})
                if (answer.hold)
                  return holdResponse(
                    Math.ceil(answer.hold.retry_after_ms / 1000),
                    undefined,
                    true,
                    answer,
                  )
                if (decision.action === 'hold')
                  return holdResponse(
                    decision.retryAfterSeconds,
                    responseHeaders,
                  )
              } else {
                const replacement = await sendReplacement(
                  answer,
                  admitted,
                  preflight,
                  undefined,
                  failedReopened
                    ? reopen(answer, admitted.id, true)
                    : undefined,
                )
                if (replacement) return replacement
              }
            }
          }
          if (answer)
            routingRelay.override(sessionId, 'unusable continue answer')
          // An unanswered ask already overrode the relay. Do not reuse the
          // initial admission when a locally chosen hold resumes.
          routingState.advice = Promise.resolve(undefined)
        }
        if (decision.action === 'hold') {
          void response.body?.cancel().catch(() => {})
          return holdResponse(decision.retryAfterSeconds, responseHeaders)
        }
        if (decision.action === 'retain' && !streakMigration) {
          retainedResponse = retainUnconfirmed(
            responseHeaders,
            failure.useStreak && !failure.streakMigration && failed
              ? stickyQuotaRefusals.attempt(
                  refusalScope(failed),
                  options.now?.(),
                )
              : stickyQuotaRetries.attempt(retryKey),
          )
        }
        migrate = decision.action === 'migrate' || streakMigration
      }

      if (migrate) {
        // A cancelled request must not move the session's account.
        const pending = preflight instanceof Response ? preflight : response
        const signal = options.streamOptions?.signal
        await endIfCancelled(pending, signal)
        // Keep the refused login available for a short retry until another login is placed.
        const deferRemoval = removalClass && streakMigration && !turnBudgetSpent
        const commitRemoval = deferRemoval
          ? () => removeLogin(failed)
          : undefined
        if (removalClass) {
          if (!deferRemoval) removeLogin(failed)
          if (!routingState.askedInStream) {
            await refreshRoutingSnapshot()
            const remainingOffers = () =>
              routingOffers().filter(
                (account) =>
                  !deferRemoval ||
                  !failed ||
                  piRoutingLoginKey(account) !== piRoutingLoginKey(failed),
              )
            let candidates = remainingOffers()
            if (candidates.some((account) => account.accountIdentity)) {
              routingState.askedInStream = true
              let answer: RoutingChoice | undefined
              try {
                answer = await routingRelay.accountFor(
                  sessionId,
                  options.model.id,
                  candidates,
                  {
                    requestId: randomUUID(),
                    step,
                    paidCredits: true,
                    capacityWait: 'wait',
                    maxNoAnswerWaitMs: ROUTING_NO_ANSWER_WAIT_MS,
                    onCapacityWait: options.onCapacityWait,
                    earliestReset,
                    afterRefusal: true,
                    refreshSelectionOffer: async () => {
                      await refreshRoutingSnapshot()
                      candidates = remainingOffers()
                      return inStreamOffer(candidates)
                    },
                    signal,
                    warmCredentialId: routingWarmCredential(
                      candidates,
                      resolution.assignment,
                      sessionId,
                    ),
                  },
                )
              } catch (error) {
                void pending.body?.cancel().catch(() => {})
                throw error
              }
              if (answer && !answer.hold) {
                const admitted = await resolveInStreamAnswer(answer, candidates)
                if (admitted) {
                  const replacement = await sendReplacement(
                    answer,
                    admitted,
                    pending,
                    commitRemoval,
                  )
                  if (replacement) return replacement
                }
              }
              if (answer)
                routingRelay.override(sessionId, 'unusable removal answer')
            } else {
              routingRelay.override(sessionId, 'no routing offers remain')
            }
            routingState.advice = Promise.resolve(undefined)
          }
        }
        const failedRouteId = route.id
        if (!streakMigration || removalClass)
          routes = await buildStickyRoutes(options.model.id, true)
        // A route may now hold a different login. Exclude the current routes
        // that still hold the failed login, not the slot that held it before.
        const beforePaidFallback = hasPaidRoute()
        const loginKey = beforePaidFallback
          ? piTriedLoginKey
          : piRoutingLoginKey
        const failedLoginKey =
          failed &&
          (failed.accountIdentity ||
            failed.credentialId ||
            (beforePaidFallback && failed.binding))
            ? loginKey(failed)
            : undefined
        const excludedRouteIds = new Set(
          routes.allRoutes.flatMap((candidate) => {
            const login = accountView(candidate.id)
            const excluded =
              failedLoginKey !== undefined && login
                ? loginKey(login) === failedLoginKey
                : candidate.id === failedRouteId
            return excluded ? [candidate.id] : []
          }),
        )
        const migrate = async () => {
          const unusableRouteIds = new Set(excludedRouteIds)
          for (const { accountId } of routes.candidates)
            if (!(await sendAdmits(accountId))) unusableRouteIds.add(accountId)
          if (
            routes.candidates.some(
              (candidate) => !unusableRouteIds.has(candidate.accountId),
            )
          ) {
            if (failed && failedRouteId === keptAccountId) {
              commitRemoval?.()
              void pending.body?.cancel().catch(() => {})
              clearPiStickyQuotaRetries(options.storagePath, sessionId)
              routingState.trackStickyRefusals = false
              return executeWithFallback({
                ...options,
                refusedKeptLogin: piTriedLoginKey(failed),
              })
            }
            resolution = await router.resolve({
              sessionId,
              family: stickyRouteFamilyForModel(options.model.id),
              modelId: options.model.id,
              candidates: routes.candidates,
              retainAccountIds: routes.retainAccountIds,
              usedUpAccountIds: routes.usedUpAccountIds,
              accountIdentities: vaultAccountIdentities(),
              storage,
              inputBytes: initialInputBytes,
              excludeAccountIds: unusableRouteIds,
              preferWarmRetryAccount: true,
            })
            const migrated = routes.allRoutes.find(
              (candidate) => candidate.id === resolution?.accountId,
            )
            if (resolution && migrated) {
              commitRemoval?.()
              // A stalled cancellation must not hold back the migrated request.
              void pending.body?.cancel().catch(() => {})
              clearPiStickyQuotaRetries(options.storagePath, sessionId)
              route = migrated
              const replacement = await sendRoute(route)
              chargePiRefusal(routingState, route.quota)
              return hostRetryResponse(replacement)
            }
          }
        }
        const replacement =
          !streakMigration || (failed && canReplace(failed))
            ? await migrate()
            : undefined
        if (replacement) return replacement
        /** The same once more, when a login that a limit held back is free now. */
        const migrateToFreed = async () => {
          if (!(await heldLoginFreed())) return undefined
          routes = await buildStickyRoutes(options.model.id, true)
          return migrate()
        }
        if (streakMigration && !turnBudgetSpent)
          return hostRetryResponse(
            retainUnconfirmed(
              pending.headers,
              stickyQuotaRetries.attempt(retryKey),
            ),
          )
        const shouldProvePaid =
          !(advice && !advisedAccountId) &&
          primaryResponseAllowsApiFallback(preflight)
        if (shouldProvePaid) {
          if (hasPaidRoute()) {
            const paid = await tryPaidFallbackAccounts()
            if (paid.recoveredMain) {
              routes = await buildStickyRoutes(options.model.id, true)
              const recovered = await migrate()
              if (recovered) return recovered
            }
            if (paid.response) {
              // A stalled cancellation must not hold back the replacement reply.
              void pending.body?.cancel().catch(() => {})
              clearPiStickyQuotaRetries(options.storagePath, sessionId)
              if (step) stickyQuotaRefusals.clear(retryKey)
              return paid.response
            }
            if (!paid.opened)
              return (await migrateToFreed()) ?? hostRetryResponse(pending)
          } else {
            // Without a key, only a confirmed general limit warrants replacing
            // the provider's refusal with a local pool stop or reset wait.
            await refreshRoutingSnapshot()
            if (!(await pollPrimaryQuota(true))?.generalExhausted)
              return (await migrateToFreed()) ?? hostRetryResponse(pending)
          }
          routes = await buildStickyRoutes(options.model.id)
        }
        const freed = await migrateToFreed()
        if (freed) return freed
      }
      if (
        primaryResponseAllowsApiFallback(preflight) &&
        routes.candidates.every(
          (candidate) =>
            stickyRouteCandidateWeight({
              candidate,
              family: stickyRouteFamilyForModel(options.model.id),
              modelId: options.model.id,
              storage,
            }) === 0,
        ) &&
        routes.allRoutes.length > 0 &&
        routes.allRoutes.every((candidate) =>
          quotaObservationIsFresh(candidate.quota, options.model.id),
        )
      ) {
        void response.body?.cancel().catch(() => {})
        if (preflight instanceof Response)
          void preflight.body?.cancel().catch(() => {})
        return noRouteResponse()
      }
      return hostRetryResponse(
        retainedResponse ??
          (preflight instanceof Response ? preflight : response),
      )
    }
  }

  const fallbackFirst = routingMode === 'fallback-first'
  if (fallbackFirst) {
    const fallback = await tryFallbackAccounts(
      undefined,
      getUseExtraUsage(storage) ? 'included' : undefined,
    )
    if (fallback) return fallback
  }
  const expiredPrimaryScope =
    primaryAvailable() &&
    quotaWindowHasReset(
      getScopedQuotaWindowForModel(
        quotaManager.getMain(mainAccountId)?.quota,
        options.model.id,
      ),
    )
  if (expiredPrimaryScope) {
    try {
      await quotaManager.refreshMain(mainAccountId, '', undefined, 'admission')
    } catch {}
  }
  const primaryUsage = usageFor(
    STICKY_ROUTING_MAIN_ACCOUNT_ID,
    quotaManager.getMain(mainAccountId)?.quota,
  )
  const primaryConfirmedBlocked =
    primaryAvailable() &&
    !primaryUsage?.blocked &&
    skipConfirmedQuota(STICKY_ROUTING_MAIN_ACCOUNT_ID)
  const primaryUsedUp = () =>
    !!usedUpLimit(
      STICKY_ROUTING_MAIN_ACCOUNT_ID,
      quotaManager.getMain(mainAccountId)?.quota,
    )
  if (
    !primaryConfirmedBlocked &&
    !primaryUsedUp() &&
    (primaryUsage?.extra || (!sdkWarm && primaryUsage?.blocked))
  ) {
    // The ordered modes still decide within a tier, but an included-quota
    // fallback can serve without charging extra usage on the main login.
    const fallback = await tryFallbackAccounts(
      undefined,
      fallbackFirst ? 'extra' : primaryUsage.extra ? 'included' : undefined,
    )
    if (fallback) return fallback
  }
  if (
    !fallbackFirst &&
    !primaryConfirmedBlocked &&
    !primaryUsage?.extra &&
    !primaryUsage?.blocked &&
    (primaryFreshModelScopeExhausted() ||
      (!expiredPrimaryScope &&
        primaryCachedModelScopeExhausted() &&
        (await refreshPrimaryModelScope())))
  ) {
    const fallback = await tryFallbackAccounts()
    if (fallback) return fallback
  }

  /** Serve or refuse a request that main can't take. */
  async function withoutPrimary(fallbacksTried = false): Promise<Response> {
    const primaryBlocked = primaryUsage?.blocked || primaryUsedUp()
    if (
      !fallbacksTried &&
      (!fallbackFirst || (!sdkWarm && getUseExtraUsage(storage)))
    ) {
      const fallback = await tryFallbackAccounts(
        undefined,
        sdkWarm ? 'included' : undefined,
      )
      if (fallback) return fallback
    }
    const usedUpBefore = primaryUsedUp()
    if (
      primaryBlocked &&
      !sdkWarm &&
      !advice &&
      !(usedUpBefore && options.laneStart)
    ) {
      // An overage denial or a local floor is not proof for a paid send.
      // The paid walk still requires a fresh general-exhaustion poll per key.
      const paid = await tryPaidFallbackAccounts()
      if (paid.response) return paid.response
      // A key's usage check can also show that main has room again.
      if (paid.recoveredMain || (usedUpBefore && !primaryUsedUp())) {
        const main = await sendOrderedOAuth(STICKY_ROUTING_MAIN_ACCOUNT_ID)
        if (!(main instanceof PiNativeQuotaPolicyRefusal)) return main
      }
    }
    const again = await chooseAgainIfFreed()
    if (again) return again
    const current =
      snapshot.mode === 'claustrum' ? await vaultRefusalSnapshot() : snapshot
    const usedUp = native.limitedAccounts(current, options.model.id)
    if (orderedQuotaRefusal && !usedUp.size) throw orderedQuotaRefusal
    // Background work must not wait for a reset the way a turn does.
    if (usedUp.size && (options.laneStart || sdkWarm))
      throw orderedQuotaRefusal ?? new PiNativeQuotaPolicyRefusal()
    const waitForReset = getWaitForReset(storage) && !advice
    const refuse = (response: Response) =>
      usedUp.size && !getWaitForReset(storage)
        ? refuseDistantReset(response)
        : response
    if (snapshot.mode === 'claustrum') {
      const exhausted = new Map<string, StickyQuotaBlocker>([
        ...providerBlockers,
        ...usedUp,
      ])
      return refuse(
        createNativeVaultNoRouteResponse({
          snapshot: current,
          modelId: options.model.id,
          sessionId: options.streamOptions?.sessionId,
          providerBlockers: [...exhausted.values()],
          exhaustedIds: new Set(usedUp.keys()),
          fallbackToProviderExhaustion: true,
          homeAway: homeAway(),
          waitForReset,
        }),
      )
    }
    const unread = unreadUsage(
      quotaManager.withQuotaErrors(snapshot),
      usedUp,
      options.model.id,
    )
    const usedUpReason = describeUsedUpAccounts([...usedUp.values()], !!unread)
    const reauth = createNativeLocalNoRouteError({
      snapshot,
      modelId: options.model.id,
      otherReasons: usedUpReason ? [usedUpReason] : undefined,
      declinedIds: routingState.refusedLocalRoutes?.size
        ? [...routingState.refusedLocalRoutes]
        : undefined,
    })
    if (reauth) return reauth.response()
    const usedUpResponse = createNativeLocalUsedUpResponse({
      snapshot,
      usedUp,
      sessionId: options.streamOptions?.sessionId,
      waitForReset,
    })
    if (usedUpResponse) return refuse(usedUpResponse)
    const readings = snapshot.accounts.flatMap((account) => {
      if (account.type !== 'oauth' || !nativeAccountCanServe(account)) return []
      // Main's reading explains the refusal only when its included limit does.
      if (account.id === STICKY_ROUTING_MAIN_ACCOUNT_ID && !usedUp.has('main'))
        return []
      const quota = native.decisionQuota(account, snapshot, options.model.id)
      return quota ? [{ account, quota }] : []
    })
    return refuse(
      createStickyNoRouteResponse({
        routeQuotas: readings.map(({ quota }) => quota),
        routeIdentities: readings.map(({ account }) => account.accountIdentity),
        routeAccountIds: readings.map(({ account }) => account.id),
        storage,
        routingMode: primaryBlocked ? routingMode : undefined,
        sessionId: options.streamOptions?.sessionId,
        modelId: options.model.id,
        providerLimitNames: Array.from(
          providerBlockers.values(),
          (blocker) => blocker.limitName,
        ),
        unread,
        waitForReset,
      }),
    )
  }
  if (!primaryAvailable() || primaryUsage?.blocked || primaryConfirmedBlocked)
    return withoutPrimary()

  if (isKillswitchEnabled(storage)) {
    let mainQuota = quotaManager.getMain(mainAccountId)?.quota
    if (
      !expiredPrimaryScope &&
      (!mainQuota || quotaManager.isMainStale(options.model.id))
    ) {
      try {
        mainQuota = await quotaManager.refreshMain(
          mainAccountId,
          '',
          undefined,
          'admission',
        )
      } catch {}
    }
    if (
      !killswitchPassesPolicy(mainQuota, storage, undefined, options.model.id)
    ) {
      if (!fallbackFirst || getUseExtraUsage(storage)) {
        const fallback = await tryFallbackAccounts()
        if (fallback) return fallback
      }
      const again = await chooseAgainIfRead()
      if (again) return again
      if (orderedQuotaRefusal) throw orderedQuotaRefusal
      const current = quotaManager.withQuotaErrors(
        await native.view(options.streamOptions?.signal, options.model.id),
      )
      const reauth = createNativeLocalNoRouteError({
        snapshot: current,
        modelId: options.model.id,
      })
      if (reauth) return reauth.response()
      return createQuotaRefusalResponse(
        'Killswitch blocked all OAuth routes',
        quotaRefusalTiming({
          readings: current.accounts
            .filter(
              (account) =>
                account.type === 'oauth' && nativeAccountCanServe(account),
            )
            .map((account) => ({
              quota: native.decisionQuota(account, current, options.model.id),
              accountIdentity: account.accountIdentity,
              accountId: account.id,
            })),
          storage: current.policyStorage,
          modelId: options.model.id,
          sessionId: options.streamOptions?.sessionId,
          waitForReset: getWaitForReset(current.policyStorage) && !advice,
          sessionTtlMs: sessionCacheActivity.ttlMs(
            options.streamOptions?.sessionId,
          ),
          unread: unreadUsage(
            current,
            native.usedUpAccounts(current, options.model.id),
            options.model.id,
          ),
        }),
        Date.now(),
        {
          providerLimitNames: Array.from(
            providerBlockers.values(),
            (blocker) => blocker.limitName,
          ),
        },
      )
    }
  }

  // A usage check of this request can prove main used up after the choice above.
  if (primaryUsedUp()) return withoutPrimary()
  const primaryResponse = await sendOrderedOAuth(STICKY_ROUTING_MAIN_ACCOUNT_ID)
  if (primaryResponse instanceof PiNativeQuotaPolicyRefusal) {
    const fallback = await tryFallbackAccounts(
      (login) => !attemptedOAuth.has(piTriedLoginKey(login)),
    )
    if (fallback) return fallback
    return withoutPrimary(true)
  }
  const { response: primary, preflight: primaryPreflight } =
    await firstStreamingError(primaryResponse)
  if (primaryPreflight instanceof Response) {
    if (!shouldFallbackStatus(primaryPreflight.status, storage))
      return primaryPreflight
  }
  refusedOAuth.add(STICKY_ROUTING_MAIN_ACCOUNT_ID)

  const pending =
    primaryPreflight instanceof Response ? primaryPreflight : primary
  let replacement: Response | null | undefined
  if (primaryResponseAllowsApiFallback(primaryPreflight)) {
    await refreshRoutingSnapshot()
    if (hasPaidRoute()) {
      // Avoid doubling up on OAuth attempts before spending. If the paid
      // poll fails, a subscription-only retry can still revisit logins from
      // before this walk, but shouldn't repeat the ones just attempted.
      const triedBeforeWalk = new Set(attemptedOAuth.keys())
      replacement = await tryFallbackAccounts(
        (login) => !triedBeforeWalk.has(piTriedLoginKey(login)),
      )
      if (!replacement) {
        const paid = await tryPaidFallbackAccounts()
        replacement = paid.response
        if (paid.recoveredMain) {
          const main = await sendOrderedOAuth(STICKY_ROUTING_MAIN_ACCOUNT_ID)
          if (!(main instanceof PiNativeQuotaPolicyRefusal)) replacement = main
        }
        if (
          !replacement?.ok &&
          !paid.opened &&
          triedBeforeWalk.size &&
          (!fallbackFirst || paid.modelScopeExhausted)
        )
          replacement = await tryFallbackAccounts((login) =>
            triedBeforeWalk.has(piTriedLoginKey(login)),
          )
      }
    } else {
      const quota = await pollPrimaryQuota(true)
      if (quota?.generalExhausted) {
        // After a confirmed general limit, skip subscriptions we've already
        // tried, even if a local sign-in on the same account has been replaced.
        const triedLogins = new Set(attemptedOAuth.values())
        replacement = await tryFallbackAccounts(
          (login) => !triedLogins.has(piRoutingLoginKey(login)),
        )
      } else if (!fallbackFirst || quota?.modelScopeExhausted) {
        replacement = await tryFallbackAccounts()
      } else if (getUseExtraUsage(storage)) {
        replacement = await tryFallbackAccounts(undefined, 'extra')
      }
    }
  } else if (!fallbackFirst) {
    replacement = await tryFallbackAccounts()
  } else if (getUseExtraUsage(storage)) {
    replacement = await tryFallbackAccounts(undefined, 'extra')
  }
  if (!replacement && (await heldLoginFreed())) {
    await refreshRoutingSnapshot()
    replacement = await tryFallbackAccounts((login) => !triedNow(login))
  }
  if (!replacement) return pending

  void pending.body?.cancel().catch(() => {})
  return replacement
}

export const __executePiWithFallbackForTest = executeWithFallback

/** A refusal ends the turn with its own message, whatever account routing makes of it. */
function withPiCatalogTrust<T>(
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  return runWithRequestSignal(signal, () =>
    withCatalogTrustRefusal(async () => {
      await requireCatalogTrust()
      return work()
    }),
  )
}

export function streamCortexKitAnthropic(
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
  effortTransitions?: readonly PiEffortTransition[],
  wait?: PiQuotaWaitOptions,
  requestOrigin: 'agent-loop' | 'direct' = 'direct',
  lookupServingModelCost?: (id: string) => Model<Api>['cost'] | undefined,
  hostedOutputLimit?: number,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream()
  let turn: CacheKeepRealTurn | undefined
  const noticeSession = options?.sessionId
  if (
    noticeSession &&
    wait?.setWorkingMessage &&
    requestOrigin === 'agent-loop' &&
    !isPiSdkWarm(options) &&
    options?.cacheRetention !== 'none' &&
    !piForkHeadSession(options)
  ) {
    roundNotices.set(noticeSession, wait.setWorkingMessage)
    const notice = piRefusalRoundStatus(noticeSession)
    if (notice) wait.setWorkingMessage(notice)
  }
  try {
    if (
      options?.sessionId &&
      !piForkHeadSession(options) &&
      !piRoundSideRequest(options, getPiAccountStoragePath(), requestOrigin)
    )
      turn = piCacheKeep.requestTurn(
        options.sessionId,
        rounds.hasRound(options.sessionId),
      )
  } catch {}

  void withCacheKeepRealTurn(turn, async () => {
    const output = createOutput(model)
    let failThread: (() => void) | undefined
    stream.push({ type: 'start', partial: output })

    try {
      buildPiOAuthMessagesUrl(model.baseUrl)
      const storagePath = getPiAccountStoragePath()
      const laneStart =
        requestOrigin === 'agent-loop' &&
        !piForkHeadSession(options) &&
        takePiLaneStart(context.messages, options?.sessionId)
      if (laneStart && options?.sessionId)
        observePiUserPrompt(storagePath, options.sessionId, true)
      let toolNames: ReadonlyMap<string, string> = new Map()
      let recordCacheUsage:
        | ((usage?: Record<string, number>) => void)
        | undefined
      let servingModel: string | undefined
      let retryResponseId: string | undefined
      const setWorkingMessage = wait?.setWorkingMessage
      const request = {
        model,
        hostedOutputLimit,
        context,
        hostRequestId: randomUUID(),
        streamOptions: options,
        requestOrigin,
        laneStart,
        storagePath,
        // Without a timestamped turn, only this request's retries share removals.
        requestRemovedLogins:
          piRemovalTurn(context) === undefined ? new Set<string>() : undefined,
        onCapacityWait: setWorkingMessage
          ? (reason?: RoutingWaitNotice) => {
              setWorkingMessage(
                reason === 'saved_reset'
                  ? `${SAVED_RESET_WAIT_MESSAGE} (Esc to cancel)`
                  : reason === 'selection'
                    ? 'Waiting for routing to choose an account (Esc to cancel)'
                    : 'Waiting for a free account slot (Esc to cancel)',
              )
              return () =>
                setWorkingMessage(piRefusalRoundStatus(noticeSession))
            }
          : undefined,
        onThreadPrepared: (fail: () => void) => {
          failThread = fail
        },
        onCacheUsageRecorder: (
          record: (usage?: Record<string, number>) => void,
        ) => {
          recordCacheUsage = record
        },
        onServingModel: (model: string | undefined, responseId?: string) => {
          servingModel = model
          if (responseId !== undefined) {
            retryResponseId = responseId
            output.responseId = responseId
          }
        },
        now: wait?.now,
        effortTransitions,
        onResolvedToolNames: (names: ReadonlyMap<string, string>) => {
          toolNames = names
        },
        // The last request built is the one sent; report only what it carried.
        onForkEffortApplied: (effort: PiForkEffortHint | undefined) => {
          const reply = output as typeof output & PiForkReplyReport
          if (effort) reply.cortexkitFork = { effortApplied: effort }
          else delete reply.cortexkitFork
        },
      }
      const routingState = newPiRoutingState()
      Object.assign(request, { routingState })
      const response = await withPiCatalogTrust(options?.signal, () =>
        withPiQuotaWait({
          signal: options?.signal,
          sessionId: options?.sessionId,
          wait: wait && {
            ...wait,
            setWorkingMessage:
              setWorkingMessage &&
              ((message) =>
                setWorkingMessage(
                  message ?? piRefusalRoundStatus(noticeSession),
                )),
          },
          run: () => executeWithFallback(request),
          isCredentialRefusal: (error) =>
            (error instanceof NativeCustodyError &&
              isNativeVaultLoginRefusal(error.code)) ||
            error instanceof PiLocalSignInRequired ||
            (error instanceof NativeVaultNoAccountError && error.needsSignIn),
          resume: async (hold) => {
            const native = getPiNativeRuntime(storagePath)
            const before = await native.requestView(options?.signal, model.id)
            const heldAccount =
              hold &&
              before.accounts.find((account) => account.id === hold.accountId)
            if (
              hold &&
              (!hold.accountIdentity ||
                !heldAccount?.accountIdentity ||
                !sameAccount(hold.accountIdentity, heldAccount.accountIdentity))
            )
              throw new Error(
                'The selected OAuth account changed while waiting.',
              )
            if (heldAccount?.state === 'needs_reauth')
              throw new NativeCustodyError('sign-in-required')
            const runtime = await native.service()
            let heldStillBlocked = false
            for (const account of before.accounts) {
              if (
                account.type !== 'oauth' ||
                !nativeAccountCanServe(account) ||
                (hold && account.id !== hold.accountId)
              )
                continue
              options?.signal?.throwIfAborted()
              try {
                const quota = await runtime.fetchQuota(
                  account.id,
                  fetchPiOAuth,
                  options?.signal,
                  undefined,
                  'admission',
                )
                if (
                  hold &&
                  !routingState.relay.admitted(
                    options?.sessionId ?? '',
                    account,
                  ) &&
                  decideStickyQuotaFailure({ quota, modelId: model.id })
                    .action === 'migrate'
                )
                  heldStillBlocked = true
              } catch (error) {
                if (options?.signal?.aborted) throw error
                if (
                  hold &&
                  error instanceof NativeCustodyError &&
                  (error.code === 'sign-in-required' ||
                    error.code === 'not-active')
                )
                  throw error
              }
            }
            options?.signal?.throwIfAborted()
            if (heldStillBlocked)
              throw new Error(
                'The selected OAuth account cannot serve this request.',
              )
            if (!hold) return executeWithFallback(request)
            const advice = await routingState.advice
            const sessionId = options?.sessionId
            if (sessionId && hasSharedRouting()) {
              const retryKey = piQuotaRetryKey(storagePath, sessionId)
              const turn = piRemovalTurn(context)
              if (
                (advice &&
                  piRoutingChoiceWasRemoved(
                    advice,
                    retryKey,
                    turn,
                    request.requestRemovedLogins,
                  )) ||
                (heldAccount &&
                  piRemovedLoginKeys(
                    retryKey,
                    turn,
                    request.requestRemovedLogins,
                  )?.has(piRoutingLoginKey(heldAccount)))
              )
                return executeWithFallback(request)
            }
            let servedLogin: PiRoutingLogin | undefined
            const inspected = await firstStreamingError(
              await sendAnthropicRequest({
                ...request,
                oauthAccountId: hold.accountId,
                expectedAccountIdentity: hold.accountIdentity,
                expectedCredentialId: hold.credentialId,
                routingRelay: routingState.relay,
                routingChoice: advice,
                onResponseLogin: (login) => {
                  servedLogin = login
                },
                routingHoldAdmission:
                  advice && advice === hold.refusedLoginChoice
                    ? { used: false }
                    : undefined,
              }),
            )
            if (inspected.preflight instanceof Response) {
              await routingState.recordHeldFailure?.(
                inspected.preflight,
                servedLogin,
              )
              return inspected.preflight
            }
            void inspected.response.body?.cancel().catch(() => {})
            return new Response(null, { status: 429 })
          },
        }),
      )

      if (response === skippedPaidBackground) {
        options?.signal?.throwIfAborted()
        output.content.push({
          type: 'text',
          text: laneStart
            ? 'Lane start skipped on a paid route.'
            : 'Cache warm-up skipped on a paid route.',
        })
        output.stopReason = 'stop'
        stream.push({ type: 'done', reason: 'stop', message: output })
        stream.end()
        return
      }
      if (!response.ok) {
        throw new Error(
          `Anthropic request failed: HTTP ${response.status} ${await response.text()}`,
        )
      }

      const blocks = output.content as Block[]
      const ArgumentsStream = (await streamingJson)?.ToolCallArgumentsStream
      const toolArguments = new Map<ToolCall, ToolCallArgumentsStream>()
      const completion = createAnthropicStreamCompletion(response)
      let eventError: Error | undefined
      for await (const event of parseSse(response, completion)) {
        if (event.type === 'message_start') {
          // Keep the requested model in the transcript so Pi replays signed
          // thinking on the next turn, even when Anthropic serves a fallback model.
          // A refusal-fallback retry reaches Pi as one joined stream that keeps
          // the refused attempt's message_start. If the retry has already
          // committed, keep the answering response's ID instead.
          output.responseId = retryResponseId ?? event.message?.id
          recordCacheUsage?.(event.message?.usage)
          updateUsage(model, output, event.message?.usage)
        } else if (event.type === 'content_block_start') {
          const block = event.content_block
          if (block?.type === 'text') {
            output.content.push({
              type: 'text',
              text: '',
              index: event.index,
            } as Block)
            stream.push({
              type: 'text_start',
              contentIndex: output.content.length - 1,
              partial: output,
            })
          } else if (block?.type === 'thinking') {
            output.content.push({
              type: 'thinking',
              // The server fallback rewriter emits marker text in the start frame.
              thinking:
                typeof block.thinking === 'string' ? block.thinking : '',
              thinkingSignature: '',
              index: event.index,
            } as Block)
            stream.push({
              type: 'thinking_start',
              contentIndex: output.content.length - 1,
              partial: output,
            })
          } else if (block?.type === 'redacted_thinking') {
            output.content.push({
              type: 'thinking',
              thinking: '[Reasoning redacted]',
              thinkingSignature: String(block.data ?? ''),
              redacted: true,
              index: event.index,
            } as Block)
            stream.push({
              type: 'thinking_start',
              contentIndex: output.content.length - 1,
              partial: output,
            })
          } else if (block?.type === 'tool_use') {
            const tool: Block = {
              type: 'toolCall',
              id: String(block.id),
              name: fromClaudeCodeToolName(String(block.name), toolNames),
              arguments: {},
              index: event.index,
            }
            if (ArgumentsStream) toolArguments.set(tool, new ArgumentsStream())
            else tool.partialJson = ''
            output.content.push(tool)
            stream.push({
              type: 'toolcall_start',
              contentIndex: output.content.length - 1,
              partial: output,
            })
          }
        } else if (event.type === 'content_block_delta') {
          const contentIndex = blocks.findIndex(
            (block) => block.index === event.index,
          )
          const block = blocks[contentIndex]
          if (!block || !event.delta) continue
          if (event.delta.type === 'text_delta' && block.type === 'text') {
            const delta = String(event.delta.text ?? '')
            block.text += delta
            stream.push({
              type: 'text_delta',
              contentIndex,
              delta,
              partial: output,
            })
          } else if (
            event.delta.type === 'thinking_delta' &&
            block.type === 'thinking'
          ) {
            const delta = String(event.delta.thinking ?? '')
            block.thinking += delta
            stream.push({
              type: 'thinking_delta',
              contentIndex,
              delta,
              partial: output,
            })
          } else if (
            event.delta.type === 'signature_delta' &&
            block.type === 'thinking'
          ) {
            block.thinkingSignature = `${block.thinkingSignature ?? ''}${String(event.delta.signature ?? '')}`
          } else if (
            event.delta.type === 'input_json_delta' &&
            block.type === 'toolCall'
          ) {
            const delta = String(event.delta.partial_json ?? '')
            const args = toolArguments.get(block)
            if (args) block.arguments = args.append(delta)
            else {
              block.partialJson = `${block.partialJson ?? ''}${delta}`
              try {
                block.arguments = JSON.parse(block.partialJson)
              } catch {}
            }
            stream.push({
              type: 'toolcall_delta',
              contentIndex,
              delta,
              partial: output,
            })
          }
        } else if (event.type === 'content_block_stop') {
          const contentIndex = blocks.findIndex(
            (block) => block.index === event.index,
          )
          const block = blocks[contentIndex]
          if (!block) continue
          delete block.index
          if (block.type === 'text') {
            stream.push({
              type: 'text_end',
              contentIndex,
              content: block.text,
              partial: output,
            })
          } else if (block.type === 'thinking') {
            stream.push({
              type: 'thinking_end',
              contentIndex,
              content: block.thinking,
              partial: output,
            })
          } else if (block.type === 'toolCall') {
            const args = toolArguments.get(block)
            if (args) {
              toolArguments.delete(block)
              Object.assign(block, args.finish())
            } else {
              try {
                block.arguments = JSON.parse(block.partialJson ?? '{}')
              } catch {}
              delete block.partialJson
            }
            stream.push({
              type: 'toolcall_end',
              contentIndex,
              toolCall: block,
              partial: output,
            })
          }
        } else if (event.type === 'message_delta') {
          recordCacheUsage?.(event.usage)
          output.stopReason = mapStopReason(
            String(event.delta?.stop_reason ?? ''),
          )
          const servingCost =
            servingModel && lookupServingModelCost?.(servingModel)
          if (servingModel && !servingCost)
            logger.warn(
              'pi',
              'Serving model has no Pi prices; using requested model rates',
              {
                requestedModel: model.id,
                servingModel,
              },
            )
          updateUsage(
            servingCost ? { ...model, cost: servingCost } : model,
            output,
            event.usage,
          )
          if (output.stopReason === 'error' && !output.errorMessage) {
            const stopReason =
              safeStopLabel(event.delta?.stop_reason) ?? 'unknown'
            const details = event.delta?.stop_details
            const category =
              stopReason === 'refusal' &&
              details !== null &&
              typeof details === 'object' &&
              'type' in details &&
              details.type === 'refusal' &&
              'category' in details
                ? safeStopLabel(details.category)
                : undefined
            // Provider explanations can echo the prompt; expose only bounded labels.
            output.errorMessage =
              stopReason === 'refusal'
                ? `Claude refused this request (stop_reason: refusal${category ? `, category: ${category}` : ''}).`
                : `Claude ended this request with an unsupported stop reason (stop_reason: ${stopReason}).`
            logger.warn(
              'pi',
              'Anthropic response ended with an error stop reason',
              {
                stopReason,
                ...(category ? { category } : {}),
                model: model.id,
                sessionId: options?.sessionId,
              },
            )
            failThread?.()
          }
        } else if (event.type === 'error') {
          eventError = new Error(JSON.stringify(event))
          break
        }
      }
      if (eventError) {
        // Claude can leave the connection open after its error event. The body
        // can be cancelled only now, because the parser held its reader lock.
        void response.body?.cancel(eventError).catch(() => {})
        throw eventError
      }

      if (options?.signal?.aborted) throw new Error('Request was aborted')
      const incomplete = completion.finish()
      if (incomplete) {
        const observer = dumpResponseObservers.get(response)
        observer?.fail(incomplete.diagnostics)
        await observer?.finish()
        throw incomplete
      }
      if (output.errorMessage) throw new Error(output.errorMessage)
      const sessionId = options?.sessionId
      if (sessionId && !piForkHeadSession(options) && hasSharedRouting()) {
        const key = piQuotaRetryKey(storagePath, sessionId)
        clearPiRemovedLogins(key, piRemovalTurn(context))
      }
      for (const block of output.content as Block[]) delete block.index
      stream.push({
        type: 'done',
        reason: output.stopReason as 'stop' | 'length' | 'toolUse',
        message: output,
      })
      stream.end()
    } catch (error) {
      failThread?.()
      for (const block of output.content as Block[]) delete block.index
      output.stopReason = options?.signal?.aborted ? 'aborted' : 'error'
      // Pi bases host retries on the assistant's error text, so never pass on
      // Node's "fetch failed" for a certificate rejection.
      output.errorMessage =
        certificateFailure(error, 'Pi')?.message ??
        (output.stopReason === 'error' &&
        isNativeTransientAccountError(error) &&
        error.poolRead
          ? 'Anthropic account service unavailable while an update is in progress; retry the request'
          : error instanceof Error
            ? error.message
            : String(error))
      stream.push({ type: 'error', reason: output.stopReason, error: output })
      stream.end()
    } finally {
      piCacheKeep.finishTurn(turn)
    }
  })

  return stream
}
