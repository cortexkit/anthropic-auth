import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  NativeRefreshFailure,
  NativeSettingsWriteResult,
} from '@cortexkit/anthropic-auth-core'
import {
  type AccountCommandStatusProjection,
  type AccountStorage,
  ANTHROPIC_OAUTH_ORIGIN_REFUSAL,
  type AnthropicBillingRequest,
  type ApiKeyAccount,
  acquireNativeAccountRuntime,
  apiKeyRequestBetas,
  applyClaudeGatewayHeaders,
  applyCustomHeaders,
  applyLaneStartRequestCap,
  assertNotCustodyTombstone,
  assignedRoutingAccount,
  authorize,
  auxiliaryRequestSignal,
  backgroundExtraUsageBlocked,
  buildAccountList,
  buildClaudeQuotaSummary,
  buildFallbackQuotaSummaries,
  buildPrimeRequestBody,
  CACHE_KEEP_EXTENDED_TTL_BETA,
  type CacheChain,
  CacheKeepManager,
  CacheKeepSessionRegistry,
  type CacheKeepTarget,
  CacheKeepWarmRefusal,
  CatalogTrustRefusal,
  CLAUDE_FABLE_MYTHOS_5_MODEL_SPECS,
  CLAUDE_HAIKU_4_5_MODEL_ID,
  CLAUDE_HAIKU_5_5_CONTEXT_WINDOW,
  CLAUDE_HAIKU_5_5_LONG_CONTEXT_PRICING,
  CLAUDE_HAIKU_5_5_LONG_CONTEXT_THRESHOLD,
  CLAUDE_HAIKU_5_5_MAX_OUTPUT_TOKENS,
  CLAUDE_HAIKU_5_5_MODEL_ID,
  CLAUDE_HAIKU_5_5_PRICING,
  CLAUDE_HAIKU_5_5_RELEASE_DATE,
  CLAUDE_OPUS_5_5_CONTEXT_WINDOW,
  CLAUDE_OPUS_5_5_MAX_OUTPUT_TOKENS,
  CLAUDE_OPUS_5_5_MODEL_ID,
  CLAUDE_OPUS_5_5_PRICING,
  CLAUDE_OPUS_5_5_RELEASE_DATE,
  CLAUDE_OPUS_SONNET_5_6_MODEL_IDS,
  CLAUDE_PLAN_NOTICE,
  CLAUDE_SONNET_5_5_CONTEXT_WINDOW,
  CLAUDE_SONNET_5_5_MAX_OUTPUT_TOKENS,
  CLAUDE_SONNET_5_5_MODEL_ID,
  CLAUDE_SONNET_5_5_PRICING,
  CLAUDE_SONNET_5_5_RELEASE_DATE,
  CLAUSTRUM_OPENCODE_ENROLLMENT_NAME,
  ConfirmedRefusals,
  type CustodyStatusState,
  cacheDiagnosticsMessageId,
  cacheKeepAccountMatches,
  catalogTrustRefusalResponse,
  certificateFailure,
  clampHostRetryMs,
  claudeGatewayHeaderValues,
  claudeGatewayModelUrl,
  claudeGatewayStatusNotes,
  claudePlanWarningOn,
  commitRequestChange,
  confirmedRefusalLogin,
  createDumpResponseObserver,
  createEmptyStorage,
  createNativeAccountRuntime,
  createNativeLocalNoRouteError,
  createNativeLocalUsedUpResponse,
  createNativeUsagePublisher,
  createNativeVaultNoRouteResponse,
  createProviderErrorResponseScope,
  createQuotaRefusalResponse,
  createRefusalBillingFacts,
  createSseFramer,
  createStickyNoRouteResponse,
  custodyTombstoneOAuth,
  DEFAULT_REFUSAL_FALLBACK_MODE,
  type DumpHandle,
  decideOpenCodeStateLayoutOnce,
  decideStickyQuotaFailure,
  decodeSseFrame,
  describeUsedUpAccounts,
  detectClaustrumConnection,
  dispatchRefusalFallback,
  dumpDirectRequest,
  dumpResponseArtifact,
  effectiveRelayStatus,
  effectiveRelayTransport,
  errorReason,
  errorSummary,
  exchange,
  executeAccountCommand,
  executeCache1hCommand,
  executeCacheKeepCommand,
  executeDumpCommand,
  executeFastModeCommand,
  executeKillswitchCommand,
  executeLaneStartCommand,
  executeLoggingCommand,
  executePrimeCommand,
  executeRoutingCommand,
  FALLBACK_BACKGROUND_TICK_MS,
  fallbackAccountUuidForLineage,
  foregroundExtraUsagePolicy,
  formatEnrollmentStatus,
  formatNativeAccountState,
  formatNativeValidationBackoffMessage,
  formatOAuthAccountTier,
  formatQuotaBackoffMessage,
  formatRefreshBackoffMessage,
  getAccountStoragePath,
  getCache1hMode,
  getCache1hPersistentMode,
  getCacheDiagnosticsBetas,
  getCacheKeepRegistryDirectories,
  getCacheKeepWindow,
  getClaudeCodeIdentityForVerifiedAccount,
  getClaudeModelCapabilities,
  getClaudeModelCatalogue,
  getClaustrumMode,
  getHostClaustrumEnrollmentPaths,
  getKillswitchConfig,
  getMaxSameAccountWait,
  getPersistedLogLevel,
  getQuotaCheckIntervalMs,
  getQuotaNextRefreshAt,
  getRequestGzipLatch,
  getRequestGzipLatchPath,
  getRoutingMode,
  getScopedQuotaWindowForModel,
  getThinkingPrefixMismatchBehavior,
  getUseExtraUsage,
  getWaitForReset,
  hostRetryResponse,
  type IdentityState,
  type IncludedLimitBlocker,
  inspectNativeHostAuthEntry,
  isApiKeyAccount,
  isCache1hEnabled,
  isCache1hPersistentlyEnabled,
  isCacheKeepAlways,
  isCacheKeepHybridActive,
  isCacheKeepPersistentlyEnabled,
  isCacheKeepSubagentsEnabled,
  isCostZeroingEnabled,
  isCustodyTombstoneOAuth,
  isDumpPersistentlyEnabled,
  isFastModeEnabled,
  isFastModePersistentlyEnabled,
  isFastModeSupportedModel,
  isKillswitchEnabled,
  isNativeAuxiliaryHomeAway,
  isNativeTransientAccountError,
  isNativeVaultLoginRefusal,
  isOAuthAccount,
  isPermanentRefreshError,
  isPrimePersistentlyEnabled,
  isQuotaBearingHeaderFrame,
  isValidApiBaseURL,
  isVaultHosted,
  joinQuota,
  joinRefusalFallbackStream,
  killswitchPassesPolicy,
  legacySettingsProtection,
  localMessageThreadCredential,
  log,
  logger,
  logServedServerFallback,
  type MessageThreadRequest,
  MessageThreadTracker,
  markResetWaitResponse,
  mergeAnthropicBetas,
  messageThreadCacheChain,
  NativeAccountRefusal,
  type NativeAccountRuntime,
  type NativeAccountRuntimeOptions,
  type NativeAccountSnapshot,
  type NativeAccountView,
  type NativeCustodyAuthorizeOptions,
  type NativeCustodyClient,
  NativeCustodyError,
  type NativeCustodyReceipt,
  type NativeVaultLoginRefusalCode,
  type NativeLocalCredentialValidation as NativeKnownCredentialSubject,
  type NativeMenuDispatch,
  type NativeQuotaObservation,
  NativeRuntimeError,
  NativeTransientAccountError,
  type NativeUiOptions,
  NativeVaultNoAccountError,
  type NativeVaultRuntimeOptions,
  nativeAccountCanServe,
  nativeAccountPolicy,
  nativeAccountRefusal,
  nativeLocalAccountRefusal,
  nativeLocalQuotaLineage,
  nativeMigrationAuthorityPhase,
  nativeValidationRetryAt,
  nativeVaultQuotaLineage,
  normalizeQuotaHeaders,
  type OAuthAccount,
  type OAuthAccountProfile,
  type OAuthQuotaSnapshot,
  oauthProfileIsFresh,
  oauthProfileMatchesIdentity,
  observeAnthropicBillingResponse,
  PARALLEL_TOOL_CALLS_SYSTEM_PROMPT,
  PROMPT_CACHE_1H_TTL_MS,
  PROMPT_CACHE_DEFAULT_TTL_MS,
  type PrimeAccountEvidence,
  PrimeManager,
  type PrimeManagerOptions,
  type PrimeRefreshResult,
  type PrimeSendResult,
  type ProviderAccountUuid,
  type ProviderErrorResponseScope,
  parseAccountCommandAction,
  parseCache1hCommandAction,
  parseCacheKeepCommandAction,
  parseDumpCommandAction,
  parseFastModeCommandAction,
  parseLaneStartCommandAction,
  parseLoggingCommandAction,
  parsePrimeCommandAction,
  parseQuotaResetTime,
  parseRoutingCommandAction,
  parseSseFrame,
  peekRoutingAccount,
  personUuidOf,
  prepareMessageThreadRequest,
  primeAccountEvidence,
  primeAccountMatches,
  protectFallbackCreditResponse,
  provedLimitWindows,
  type QuotaAccountSummary,
  type QuotaEntry,
  QuotaManager,
  type QuotaManagerOptions,
  type QuotaReadingPurpose,
  type QuotaState,
  quotaAccountsConflict,
  quotaExhaustionFromHeaders,
  quotaPollProvesGeneralExhaustion,
  quotaRefusalTiming,
  quotaSnapshotCheckedAt,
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
  type RefusalFallbackRoundInput,
  type RefusalFallbackRoundPlan,
  raceWithSignal,
  readClaudePlanChoice,
  readClaustrumEnrollmentStatus,
  readNativeAccountsForRequest,
  readNativeEnrollmentMode,
  readNativeHostAuthKind,
  readNativeMigrationJournal,
  readPeerLegacySettingsProtection,
  readSessionCachePolicy,
  readThreeWayBoolean,
  readUnreadLogins,
  refreshBackoffActive,
  remapModelId,
  remapRequestBodyModel,
  reportAnthropicBillingFailure,
  reportSessionCacheTouch,
  requestCacheLifetimeMs,
  requestShortestCacheLifetimeMs,
  requireCatalogTrust,
  resetClaustrumEnrollmentState,
  resetWaitDelayMs,
  resolveClaudeModelCapabilities,
  resolveNativePoolPaths,
  rewriteApiKeyRequestBody,
  routingHasHeldAccount,
  routingSend,
  STICKY_ROUTING_MAIN_ACCOUNT_ID,
  type StickyQuotaBlocker,
  StickyQuotaRefusals,
  StickyQuotaRetryCounter,
  type StickyRouteAssignment,
  type StickyRouteCandidate,
  StickySessionRouter,
  sameAccount,
  savedAccountIs,
  sendViaRelay,
  sendWithRequestGzip,
  sessionCacheActivity,
  setCache1hState,
  setDumpEnabled,
  setFastModeEnabled,
  setLogLevel,
  shouldEmit,
  shouldFallbackStatus,
  signRequestBody,
  snapshotHasServableLocalOAuth,
  startCatalogTrust,
  startRoutingWait,
  startSettings,
  stateRefusalPublicMessage,
  stickyQuotaAdmissionIsFresh,
  stickyQuotaBlockerInForce,
  stickyQuotaSnapshotIsFresh,
  stickyRouteCandidateWeight,
  stickyRouteFamilyForModel,
  TrailingAssistantHistoryError,
  tokenFingerprint,
  UNREAD_ACCOUNT_NOTE,
  unreadUsage,
  usedUpWindowsFromReply,
  VAULT_HOST_CONNECT_REFUSAL,
  VAULT_HOST_STATUS,
  vaultBillingSignIn,
  waitForNativeUsageDrain,
  warnClaudeGatewayRelayIgnored,
  withAbortableFetch,
  withAnthropicBilling,
  withCatalogTrustRefusal,
  withoutFallbackCredit,
  withSessionCacheReportHandoff,
} from '@cortexkit/anthropic-auth-core'
import type { Hooks, Plugin } from '@opencode-ai/plugin'
import type { Model as ProviderModelV2 } from '@opencode-ai/sdk/v2'
import {
  BILLING_LINEAGE_REQUEST_HEADER,
  BillingLineageTracker,
  extractAnthropicRequestId,
} from './billing-lineage.ts'
import {
  buildCacheDiagnosticsRecord,
  CACHE_DIAGNOSTICS_BETA,
  CacheDiagnosticsBetaTracker,
  type CacheDiagnosticsRequestContext,
  type CacheDiagnosticsSource,
  CacheDiagnosticsTracker,
  copyCacheDiagnosticsContext,
  formatCacheDiagnosticsLogLine,
  summarizeCacheTtl,
  withStickyRetryAfter,
} from './cache-diagnostics.ts'
import {
  adoptCacheKeepRestart,
  cacheKeepRestartCredential,
} from './cachekeep-restart.ts'
import {
  API_KEY_METHOD_LABEL,
  createClaudePlanPrompt,
} from './claude-plan-method.js'
import {
  custodyStateFor,
  fallbackCustodyDimensions,
  isFallbackAccountVaultServed,
  mainCustodyDimension,
} from './custody-dimensions.ts'
import {
  CustodyStateMismatchError,
  reconcileCustodyStartup,
} from './custody-mode.ts'
import {
  applyOpenCodeEffortMarkers,
  EFFORT_PLAN_REQUEST_HEADER,
  EffortMarkerCorrelationError,
  markOpenCodeEffortTransitions,
  OpenCodeEffortPlanTracker,
} from './effort-history.ts'
import {
  fireLaneStart,
  LANE_START_REQUEST_HEADER,
  LaneStartTracker,
  LaneStartUnsupportedError,
} from './lane-start.ts'
import { createNativeCommand } from './native-command.js'
import {
  fetchOAuth,
  fetchOAuthModel,
  fetchOAuthPhysical,
  isAllowedOAuthDestination,
  oauthDestinationRefusal,
  requireOAuthDestination,
} from './oauth-destination.ts'
import { pluginTestHandles } from './plugin-test-handles.ts'
import { adoptPrimeManager } from './prime-manager-registry.ts'
import { resolvePromptContext } from './prompt-context.ts'
import { logFallbackQuotaPreflightWarning } from './quota-preflight.ts'
import {
  createRefusalRoundNotices,
  refusalRoundNoticeText,
} from './refusal-round-notices.ts'
import {
  BILLING_REQUEST_KIND_HEADER,
  isAuxiliaryAgent,
  REQUEST_CLASS_REQUEST_HEADER,
  takeBillingRequestKind,
  takeRequestClassHeader,
} from './request-class.ts'
import {
  formatKillswitchBlockMessage,
  resolveScopedDrivenBlock,
} from './request-policy.ts'
import {
  createRoutingRelay,
  type RoutingChoice,
  RoutingRefusalError,
  routingCandidates,
  routingChoiceMatches,
  routingWarmCredential,
} from './routing-relay.ts'
import {
  drainNotifications,
  isTuiConnected,
  missedTuiPickup,
  pushNotification,
  pushNotificationAwaitingPickup,
} from './rpc/notifications.ts'
import {
  type AccountDialogKnobs,
  type ApplyRequest,
  type ApplyResult,
  COMMAND_MODAL_NAMES,
  type CommandModalName,
  type OpenDialogPayload,
} from './rpc/protocol.ts'
import { getRpcDir } from './rpc/rpc-dir.ts'
import { startRpcServer } from './rpc/rpc-server.ts'
import {
  adoptRpcServer,
  type RpcServerAdoption,
} from './rpc/server-registry.ts'
import { getOpenCodeAuthPath } from './setup/paths.ts'
import {
  formatPrimeTime,
  getInitialSidebarRoutingTestHooks,
  getSidebarState,
  getSidebarStateFile,
  type SidebarState,
  setSidebarState,
} from './sidebar-state.ts'
import {
  addFastModeBetaHeader,
  cancelUnsafeToolNameResponse,
  createStrippedStream,
  mergeHeaders,
  normalizeToolNameResponseError,
  observeCompletedCacheReply,
  rewriteRequestBody,
  rewriteUrl,
  setOAuthHeaders,
  type ToolNameMap,
} from './transform.ts'

/** Dump label for a physical send that failed before any response arrived. */
const PHYSICAL_SEND_FAILED = 'physical send failed before a response'

const HANDLED_SENTINEL = '__OPENCODE_ANTHROPIC_AUTH_COMMAND_HANDLED__'
const HTTP_SERVER_RESPONSE_TYPE_ID = '~effect/http/HttpServerResponse'
const HTTP_COOKIES_TYPE_ID = '~effect/http/Cookies'
const HTTP_BODY_TYPE_ID = '~effect/http/HttpBody'
const ERROR_REPORTER_IGNORE = '~effect/ErrorReporter/ignore'
const PRIME_MESSAGES_URL = 'https://api.anthropic.com/v1/messages'

const localInvalidRequestResponses = new WeakSet<Response>()

function localInvalidRequestResponse(message: string): Response {
  const response = new Response(
    JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message,
      },
    }),
    {
      status: 400,
      headers: { 'content-type': 'application/json' },
    },
  )
  localInvalidRequestResponses.add(response)
  return response
}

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

// Selecting another account cannot repair a locally refused request.
// Provider-generated 400 responses still follow the configured fallbackOn list.
function shouldFallbackResponse(
  response: Response,
  storage: AccountStorage | null,
): boolean {
  return (
    (response.status !== 400 || !localInvalidRequestResponses.has(response)) &&
    shouldFallbackStatus(response.status, storage)
  )
}

function effortMarkerFailureResponse(
  error: EffortMarkerCorrelationError,
): Response {
  logger.warn(
    'effort-history',
    'refused uncorrelated per-message effort request',
    {
      check: error.check,
      ...error.details,
    },
  )
  return localInvalidRequestResponse(error.message)
}

// A request whose history ends on a meaningful assistant message is answered
// locally with a terminal 400 so the client shows the error instead of
// retrying, falling back to another account, or reaching the model.
function trailingAssistantHistoryFailureResponse(
  error: TrailingAssistantHistoryError,
): Response {
  logger.warn('transform', 'refused request ending on assistant history', {
    check: error.check,
    ...error.details,
  })
  return localInvalidRequestResponse(error.message)
}
const MAIN_AUTH_REFRESH_TICK_MS = 60_000
const MAIN_AUTH_REFRESH_TICK_JITTER_MS = 60_000
const MIN_MAIN_REFRESH_BEFORE_EXPIRY_MINUTES = 240
const DEFAULT_MAIN_REFRESH_BEFORE_EXPIRY_MINUTES =
  MIN_MAIN_REFRESH_BEFORE_EXPIRY_MINUTES
const SIDEBAR_ROUTING_FRESH_MS = 10 * 60 * 1000

function hasEnabledOAuthAccount(
  storage: AccountStorage | null,
  activeId: string,
) {
  return (storage?.accounts ?? []).some(
    (account) =>
      account.id === activeId &&
      nativeAccountCanServe(account) &&
      isOAuthAccount(account),
  )
}

function deriveSidebarRouting(storage: AccountStorage | null): SidebarRouting {
  const firstFallback = (storage?.accounts ?? []).find(
    (account): account is OAuthAccount =>
      nativeAccountCanServe(account) && isOAuthAccount(account),
  )
  if (getRoutingMode(storage) === 'fallback-first' && firstFallback) {
    return { activeId: firstFallback.id, route: 'fallback-first' }
  }
  return { activeId: 'main', route: 'main' }
}

// `activeId` is optional on the state so a state without an active account
// carries no key at all; callers here always get one back.
type SidebarRouting = { activeId: string | undefined; route: string }

function validateSidebarRouting(
  routing: SidebarRouting | undefined,
  storage: AccountStorage | null,
): SidebarRouting {
  if (
    routing?.activeId === 'main' ||
    (routing?.activeId && hasEnabledOAuthAccount(storage, routing.activeId))
  ) {
    return { activeId: routing.activeId, route: routing.route }
  }
  return deriveSidebarRouting(storage)
}

function resolveLoadedSidebarRouting(
  existing: SidebarState,
  freshStorage: AccountStorage | null,
  fallbackRouting?: SidebarRouting,
): SidebarRouting {
  const existingAge = Date.now() - existing.lastUpdated
  if (
    !existing.activeId ||
    existingAge < 0 ||
    existingAge > SIDEBAR_ROUTING_FRESH_MS
  ) {
    return validateSidebarRouting(fallbackRouting, freshStorage)
  }

  return validateSidebarRouting(
    { activeId: existing.activeId, route: existing.route },
    freshStorage,
  )
}

async function resolveFreshSidebarRouting(
  existing: SidebarState,
  loadFreshStorage: () => Promise<AccountStorage | null>,
  fallbackRouting?: SidebarRouting,
): Promise<{
  activeId: string | undefined
  route: string
  freshStorage: AccountStorage | null
}> {
  let freshStorage: AccountStorage | null
  try {
    freshStorage = await loadFreshStorage()
  } catch (error) {
    if (isNativeTransientAccountError(error)) throw error
    logger.warn('sidebar', 'account storage reload failed; routing preserved', {
      ...errorSummary(error),
    })
    const preservedRouting = existing.activeId
      ? { activeId: existing.activeId, route: existing.route }
      : (fallbackRouting ?? { activeId: 'main', route: 'main' })
    return { ...preservedRouting, freshStorage: null }
  }

  return {
    ...resolveLoadedSidebarRouting(existing, freshStorage, fallbackRouting),
    freshStorage,
  }
}

async function resolveInitialSidebarRouting(
  loadStorage: () => Promise<AccountStorage | null>,
): Promise<{
  activeId: string | undefined
  route: string
  freshStorage: AccountStorage | null
}> {
  await getInitialSidebarRoutingTestHooks()?.beforeStorageLoad?.()
  let freshStorage: AccountStorage | null
  try {
    freshStorage = await loadStorage()
  } catch {
    return { activeId: 'main', route: 'main', freshStorage: null }
  } finally {
    await getInitialSidebarRoutingTestHooks()?.afterStorageLoad?.()
  }

  await getInitialSidebarRoutingTestHooks()?.beforeSidebarRead?.()
  const existing = await getSidebarState()
  return {
    ...resolveLoadedSidebarRouting(existing, freshStorage),
    freshStorage,
  }
}

type NotificationRequest = {
  path: { id: string }
  body: {
    messageID?: string
    noReply: boolean
    parts: Array<{ type: 'text'; text: string; ignored: true }>
    agent?: string
    model?: { providerID: string; modelID: string }
    variant?: string
  }
}

type PluginSessionClient = {
  messages?: (input: {
    path: { id: string }
  }) =>
    | Promise<{ data?: unknown[] } | unknown[]>
    | { data?: unknown[] }
    | unknown[]
  prompt?: (input: NotificationRequest) => Promise<unknown> | unknown
  promptAsync?: (input: NotificationRequest) => Promise<unknown>
  status?: () => Promise<unknown> | unknown
}

type PerfTrace = {
  requestId: string
  start: number
  last: number
  mark: (stage: string, data?: Record<string, unknown>) => void
  done: (stage: string, data?: Record<string, unknown>) => void
}

let nextPerfRequestId = 1
let eventLoopLagMonitorStarted = false

function perfLoggingEnabled() {
  return process.env.OPENCODE_ANTHROPIC_AUTH_PERF === '1'
}

function nowMs() {
  return performance.now()
}

function roundMs(value: number) {
  return Math.round(value * 10) / 10
}

function jitterMs(maxMs: number) {
  return Math.floor(Math.random() * Math.max(0, maxMs))
}

function fetchInputUrl(input: string | URL | Request) {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function fetchMethod(
  input: string | URL | Request,
  init: RequestInit | undefined,
) {
  return init?.method ?? (input instanceof Request ? input.method : undefined)
}

async function fetchBody(
  input: string | URL | Request,
  init: RequestInit | undefined,
): Promise<RequestInit['body']> {
  if (init?.body !== undefined) return init.body
  if (!(input instanceof Request) || input.body === null) return undefined
  try {
    return await input.clone().text()
  } catch {
    return undefined
  }
}

/** Instead of a refusal: the request starts over, because a login was freed. */
class ChooseLoginAgain extends Error {}

function startEventLoopLagMonitor() {
  if (
    eventLoopLagMonitorStarted ||
    process.env.NODE_ENV === 'test' ||
    !perfLoggingEnabled()
  ) {
    return
  }
  eventLoopLagMonitorStarted = true
  const intervalMs = 100
  const thresholdMs = 250
  let expected = nowMs() + intervalMs
  setInterval(() => {
    const current = nowMs()
    const lag = current - expected
    expected = current + intervalMs
    if (lag < thresholdMs) return
    log('[perf] opencode event_loop_lag', {
      lagMs: roundMs(lag),
      thresholdMs,
    })
  }, intervalMs).unref?.()
}

function createPerfTrace(data?: Record<string, unknown>): PerfTrace {
  const start = nowMs()
  const trace: PerfTrace = {
    requestId: String(nextPerfRequestId++),
    start,
    last: start,
    mark(stage, stageData) {
      const current = nowMs()
      if (perfLoggingEnabled()) {
        log('[perf] opencode request stage', {
          requestId: trace.requestId,
          stage,
          deltaMs: roundMs(current - trace.last),
          totalMs: roundMs(current - trace.start),
          ...stageData,
        })
      }
      trace.last = current
    },
    done(stage, stageData) {
      const current = nowMs()
      if (perfLoggingEnabled()) {
        log('[perf] opencode request done', {
          requestId: trace.requestId,
          stage,
          deltaMs: roundMs(current - trace.last),
          totalMs: roundMs(current - trace.start),
          ...stageData,
        })
      }
      trace.last = current
    },
  }
  if (perfLoggingEnabled()) {
    log('[perf] opencode request start', {
      requestId: trace.requestId,
      ...data,
    })
  }
  return trace
}

function notificationMessageIdBeforeAssistant(
  latestAssistantMessageId: string,
  latestUserMessageId?: string,
) {
  const match = /^msg_([0-9a-fA-F]{12})/.exec(latestAssistantMessageId)
  if (!match) return undefined
  const encoded = BigInt(`0x${match[1]}`)
  if (encoded <= 0n) return undefined
  const previous = (encoded - 1n).toString(16).padStart(12, '0')
  const candidate = `msg_${previous}${'z'.repeat(14)}`
  // A previous ignored notice is itself a user message. Extend that lower
  // bound rather than falling back to a host-assigned (post-assistant) ID.
  const ordered =
    latestUserMessageId && candidate <= latestUserMessageId
      ? `${latestUserMessageId}z`
      : candidate
  // Bound repeated suffix growth and fail closed for incompatible host IDs.
  if (ordered.length > 128 || ordered >= latestAssistantMessageId) {
    return undefined
  }
  return ordered
}

async function sendIgnoredMessage(
  ctx: Parameters<Plugin>[0],
  sessionId: string,
  text: string,
  options: {
    noReply?: boolean
    beforeActiveAssistant?: boolean
    canSend?: () => boolean
    onPreparedMessageId?: (messageId: string) => void
    latestPreparedMessageId?: () => string | undefined
  } = {},
): Promise<boolean> {
  const session = ctx.client.session as PluginSessionClient | undefined
  const promptContext = await resolvePromptContext(ctx.client, sessionId)
  const request: NotificationRequest = {
    path: { id: sessionId },
    body: {
      noReply: options.noReply ?? true,
      parts: [{ type: 'text', text, ignored: true }],
    },
  }
  if (options.beforeActiveAssistant) {
    const preparedId = options.latestPreparedMessageId?.()
    const userId = promptContext?.latestUserMessageId
    const lowerBound =
      preparedId && (!userId || preparedId > userId) ? preparedId : userId
    const messageID = promptContext?.latestAssistantMessageId
      ? notificationMessageIdBeforeAssistant(
          promptContext.latestAssistantMessageId,
          lowerBound,
        )
      : undefined
    // Never let the host mint a newer user ID for a desktop notice: it can
    // become pending work. Retain the notice for a later safe boundary instead.
    if (!messageID) return false
    request.body.messageID = messageID
  }
  if (promptContext?.agent) request.body.agent = promptContext.agent
  if (promptContext?.model) request.body.model = promptContext.model
  if (promptContext?.variant) request.body.variant = promptContext.variant

  // Resolving the active prompt context crosses the OpenCode process boundary.
  // A new user prompt can start while that request is in flight, so re-check the
  // caller's delivery lease immediately before inserting the ignored message.
  if (options.canSend && !options.canSend()) return false
  if (request.body.messageID) {
    options.onPreparedMessageId?.(request.body.messageID)
  }

  if (typeof session?.promptAsync === 'function') {
    await session.promptAsync(request)
    return true
  }

  if (typeof session?.prompt === 'function') {
    await Promise.resolve(session.prompt(request))
    return true
  }

  throw new Error(
    'OpenCode session prompt API is unavailable for ignored replies.',
  )
}

function cleanAbort(): never {
  // OpenCode has no return value that says "this slash command was handled"
  // in command.execute.before, so the plugin throws. Older hosts only see an
  // Error. OpenCode 1.17+ recognises the fields below as Effect's empty HTTP
  // response (status 204, body tag `Empty`) and answers the command with no
  // content; the reporter-ignore marker keeps Effect's error reporter from
  // logging the handled command as a plugin failure.
  // The fields are set while the error is built rather than assigned
  // afterwards, because Effect's typing of the global Error makes the
  // reporter-ignore marker read-only.
  const sentinel = Object.assign(new Error(HANDLED_SENTINEL), {
    [HTTP_SERVER_RESPONSE_TYPE_ID]: HTTP_SERVER_RESPONSE_TYPE_ID,
    [ERROR_REPORTER_IGNORE]: true,
    status: 204,
    statusText: undefined,
    headers: {},
    cookies: {
      [HTTP_COOKIES_TYPE_ID]: HTTP_COOKIES_TYPE_ID,
      cookies: {},
    },
    body: { [HTTP_BODY_TYPE_ID]: HTTP_BODY_TYPE_ID, _tag: 'Empty' },
  })
  throw sentinel
}

function shouldInjectParallelToolPrompt(input: {
  sessionID?: string
  model?: { providerID?: string; api?: { npm?: string } }
}) {
  if (input.sessionID == null) return false
  const model = input.model
  return (
    model?.providerID === 'anthropic' ||
    model?.api?.npm === '@ai-sdk/anthropic' ||
    model?.api?.npm === '@ai-sdk/google-vertex/anthropic'
  )
}

function appendParallelToolPrompt(system: string[]) {
  if (system.some((entry) => entry.includes('<use_parallel_tool_calls>'))) {
    return false
  }
  system.push(PARALLEL_TOOL_CALLS_SYSTEM_PROMPT)
  return true
}

const ZERO_MODEL_COST = {
  input: 0,
  output: 0,
  cache: { read: 0, write: 0 },
}

type StickyOAuthRoute = {
  id: string
  access?: string
  quota?: OAuthQuotaSnapshot
  identity: IdentityState
  order: number
  account?: OAuthAccount
  scoped?: boolean
}

/** Whether two ids name one account, or both are unknown. */
const accountsAgree = (a: string | undefined, b: string | undefined) =>
  a === b || (a !== undefined && b !== undefined && sameAccount(a, b))

type StickyOAuthLogin = Pick<
  NativeAccountView,
  'accountIdentity' | 'credentialId' | 'binding'
>

const stickyOAuthLoginKey = (account: StickyOAuthLogin) =>
  JSON.stringify([
    account.accountIdentity,
    account.credentialId ?? 'local',
    nativeLocalQuotaLineage(account.binding),
  ])

type MainQuotaIdentityBinding = {
  quotaKey: string | undefined
  accountIdentity?: string
  generation: number
  routingLineage?: string
}

type MainQuotaIdentityResolution = MainQuotaIdentityBinding & {
  accountIdentity: string | undefined
  stale: boolean
  state: CustodyStatusState
}

const HEADER_ROUTING_OBSERVATION_LIMIT = 1000

type HeaderRoutingObservation = NativeQuotaObservation

type ServedQuotaHeaders = {
  accountId: 'main' | string
  accessToken: string
  authLineageId?: string
  accountIdentity?: string | null
  mainQuotaIdentity?: MainQuotaIdentityBinding
  localSubject?: NativeKnownCredentialSubject
  scopedAttempt?: NativeCustodyReceipt
}

function asProviderAccountUuid(
  value: string | null | undefined,
): ProviderAccountUuid | undefined {
  return value == null
    ? undefined
    : (personUuidOf(value) as ProviderAccountUuid)
}

type AnthropicProviderModel = {
  id?: string
  name?: string
  api?: { id?: string; [key: string]: unknown }
  cost?: unknown
  limit?: { context?: number; output?: number; [key: string]: unknown }
  capabilities?: Record<string, unknown>
  release_date?: string
  [key: string]: unknown
}

function haiku55ModelCost(): ProviderModelV2['cost'] {
  return {
    input: CLAUDE_HAIKU_5_5_PRICING.input,
    output: CLAUDE_HAIKU_5_5_PRICING.output,
    cache: {
      read: CLAUDE_HAIKU_5_5_PRICING.cacheRead,
      write: CLAUDE_HAIKU_5_5_PRICING.cacheWrite5m,
    },
    tiers: [
      {
        tier: {
          type: 'context',
          size: CLAUDE_HAIKU_5_5_LONG_CONTEXT_THRESHOLD,
        },
        input: CLAUDE_HAIKU_5_5_LONG_CONTEXT_PRICING.input,
        output: CLAUDE_HAIKU_5_5_LONG_CONTEXT_PRICING.output,
        cache: {
          read: CLAUDE_HAIKU_5_5_LONG_CONTEXT_PRICING.cacheRead,
          write: CLAUDE_HAIKU_5_5_LONG_CONTEXT_PRICING.cacheWrite5m,
        },
      },
    ],
  }
}

function addNativeClaudeModels<
  T extends Record<string, AnthropicProviderModel>,
>(models: T) {
  const base =
    models['claude-opus-4-8'] ??
    models['claude-opus-4-5'] ??
    Object.values(models)[0]
  if (!base) return models

  return {
    ...models,
    ...Object.fromEntries(
      Object.values(CLAUDE_FABLE_MYTHOS_5_MODEL_SPECS).map((spec) => {
        const catalogue = getClaudeModelCatalogue(spec.id)
        const pricing = catalogue.pricing
        return [
          spec.id,
          {
            ...base,
            id: spec.id,
            name: spec.name,
            api: base.api ? { ...base.api, id: spec.id } : undefined,
            cost: {
              input: pricing.input,
              output: pricing.output,
              cache: {
                read: pricing.cacheRead,
                write: pricing.cacheWrite5m,
              },
            },
            limit: {
              ...(base.limit ?? {}),
              context: catalogue.contextWindow,
              output: catalogue.maxOutputTokens,
            },
            capabilities: {
              ...(base.capabilities ?? {}),
              reasoning: true,
              attachment: true,
              toolcall: true,
            },
            release_date: catalogue.releaseDate,
          },
        ]
      }),
    ),
    ...(models[CLAUDE_HAIKU_5_5_MODEL_ID]
      ? {}
      : {
          [CLAUDE_HAIKU_5_5_MODEL_ID]: {
            ...base,
            id: CLAUDE_HAIKU_5_5_MODEL_ID,
            name: 'Claude Haiku 5.5',
            api: base.api
              ? { ...base.api, id: CLAUDE_HAIKU_5_5_MODEL_ID }
              : undefined,
            cost: haiku55ModelCost(),
            limit: {
              ...(base.limit ?? {}),
              context: CLAUDE_HAIKU_5_5_CONTEXT_WINDOW,
              output: CLAUDE_HAIKU_5_5_MAX_OUTPUT_TOKENS,
            },
            capabilities: {
              ...(base.capabilities ?? {}),
              reasoning: true,
              attachment: true,
              toolcall: true,
            },
            release_date: CLAUDE_HAIKU_5_5_RELEASE_DATE,
            variants: createNativeAdaptiveEffortVariants(),
          },
        }),
    ...(models[CLAUDE_SONNET_5_5_MODEL_ID]
      ? {}
      : {
          [CLAUDE_SONNET_5_5_MODEL_ID]: {
            ...base,
            id: CLAUDE_SONNET_5_5_MODEL_ID,
            name: 'Claude Sonnet 5.5',
            api: base.api
              ? { ...base.api, id: CLAUDE_SONNET_5_5_MODEL_ID }
              : undefined,
            cost: {
              input: CLAUDE_SONNET_5_5_PRICING.input,
              output: CLAUDE_SONNET_5_5_PRICING.output,
              cache: {
                read: CLAUDE_SONNET_5_5_PRICING.cacheRead,
                write: CLAUDE_SONNET_5_5_PRICING.cacheWrite5m,
              },
            },
            limit: {
              ...(base.limit ?? {}),
              context: CLAUDE_SONNET_5_5_CONTEXT_WINDOW,
              output: CLAUDE_SONNET_5_5_MAX_OUTPUT_TOKENS,
            },
            capabilities: {
              ...(base.capabilities ?? {}),
              reasoning: true,
              attachment: true,
              toolcall: true,
            },
            release_date: CLAUDE_SONNET_5_5_RELEASE_DATE,
            variants: createNativeAdaptiveEffortVariants(),
          },
        }),
    ...(models[CLAUDE_OPUS_5_5_MODEL_ID]
      ? {}
      : {
          [CLAUDE_OPUS_5_5_MODEL_ID]: {
            ...base,
            id: CLAUDE_OPUS_5_5_MODEL_ID,
            name: 'Claude Opus 5.5',
            api: base.api
              ? { ...base.api, id: CLAUDE_OPUS_5_5_MODEL_ID }
              : undefined,
            cost: {
              input: CLAUDE_OPUS_5_5_PRICING.input,
              output: CLAUDE_OPUS_5_5_PRICING.output,
              cache: {
                read: CLAUDE_OPUS_5_5_PRICING.cacheRead,
                write: CLAUDE_OPUS_5_5_PRICING.cacheWrite5m,
              },
            },
            limit: {
              ...(base.limit ?? {}),
              context: CLAUDE_OPUS_5_5_CONTEXT_WINDOW,
              output: CLAUDE_OPUS_5_5_MAX_OUTPUT_TOKENS,
            },
            capabilities: {
              ...(base.capabilities ?? {}),
              reasoning: true,
              attachment: true,
              toolcall: true,
            },
            release_date: CLAUDE_OPUS_5_5_RELEASE_DATE,
            variants: createNativeAdaptiveEffortVariants(),
          },
        }),
    ...Object.fromEntries(
      CLAUDE_OPUS_SONNET_5_6_MODEL_IDS.filter((id) => !models[id]).map((id) => {
        const catalogue = getClaudeModelCatalogue(id)
        const pricing = catalogue.pricing
        return [
          id,
          {
            ...base,
            id,
            name: getClaudeModelCapabilities(id).name,
            api: base.api ? { ...base.api, id } : undefined,
            cost: {
              input: pricing.input,
              output: pricing.output,
              cache: { read: pricing.cacheRead, write: pricing.cacheWrite5m },
            },
            limit: {
              ...(base.limit ?? {}),
              context: catalogue.contextWindow,
              output: catalogue.maxOutputTokens,
            },
            capabilities: {
              ...(base.capabilities ?? {}),
              reasoning: true,
              attachment: true,
              toolcall: true,
            },
            release_date: catalogue.releaseDate,
            variants: createNativeAdaptiveEffortVariants(),
          },
        ]
      }),
    ),
  } as T
}

const CLAUDE_NATIVE_ADAPTIVE_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

function createNativeAdaptiveEffortVariants(
  efforts: readonly string[] = CLAUDE_NATIVE_ADAPTIVE_EFFORTS,
) {
  return Object.fromEntries(
    efforts.map((effort) => [
      effort,
      {
        thinking: { type: 'adaptive', display: 'summarized' },
        effort,
      },
    ]),
  )
}

function applyNativeAdaptiveEffortVariants<
  T extends Record<string, AnthropicProviderModel>,
>(models: T) {
  return Object.fromEntries(
    Object.entries(models).map(([id, model]) => {
      const modelId = model.api?.id ?? model.id ?? id
      const efforts = resolveClaudeModelCapabilities(modelId)?.efforts.variants
      return [
        id,
        efforts
          ? { ...model, variants: createNativeAdaptiveEffortVariants(efforts) }
          : model,
      ]
    }),
  ) as T
}

function zeroModelCosts<T extends Record<string, AnthropicProviderModel>>(
  models: T,
) {
  return Object.fromEntries(
    Object.entries(models).map(([id, model]) => [
      id,
      { ...model, cost: ZERO_MODEL_COST },
    ]),
  ) as T
}

/**
 * How long /claude waits for an OpenCode 1 TUI to take its menu when that
 * session's TUI has not polled recently. The plugin's TUI part polls every
 * 500 ms while a session is open, so a TUI that has just started or just opened
 * the session answers well within this. No answer means no TUI took the menu
 * in time: the TUI part is not loaded, or not showing this session.
 */
const CLAUDE_MENU_TUI_PICKUP_MS = 2_000

/**
 * The plugin's own `name@version`, read once from its package.json, which sits
 * one directory above both src/index.ts and the bundled dist/index.js. When
 * the file is missing or belongs to another package, the name is used alone.
 */
const OPENCODE_PACKAGE_NAME = '@cortexkit/opencode-anthropic-auth'
let pluginPackageEntry: string | undefined
function readPluginPackageEntry(): string {
  if (pluginPackageEntry !== undefined) return pluginPackageEntry
  pluginPackageEntry = OPENCODE_PACKAGE_NAME
  try {
    const manifest = JSON.parse(
      readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'),
        'utf8',
      ),
    ) as { name?: unknown; version?: unknown }
    if (
      manifest.name === OPENCODE_PACKAGE_NAME &&
      typeof manifest.version === 'string' &&
      manifest.version.trim()
    )
      pluginPackageEntry = `${OPENCODE_PACKAGE_NAME}@${manifest.version.trim()}`
  } catch {
    // Keep the bare package name.
  }
  return pluginPackageEntry
}

/**
 * Leads the text reply the first time /claude finds no TUI in a session.
 * OpenCode 1 loads a plugin's terminal UI only from tui.json/tui.jsonc,
 * separately from opencode.json, so a plugin added by editing opencode.json
 * alone has a working server side and no menu; docs/sidebar.md describes the
 * entry. OpenCode Desktop cannot load TUI plugins at all, so the text has to
 * be true there too. Not exported: this module keeps its plugin as its only
 * export, because OpenCode 1 loads the exports of a plugin's entry module as
 * plugins.
 */
function claudeMenuNoTuiNotice(): string {
  return [
    "The Claude menu opens in OpenCode's terminal window when the plugin's TUI part is loaded.",
    `In the terminal, add "${readPluginPackageEntry()}" to the plugin list in tui.json (or rerun setup), then restart OpenCode.`,
    'In OpenCode Desktop, use the text menu below.',
  ].join('\n')
}

/**
 * OpenCode Desktop starts its server with OPENCODE_CLIENT=desktop, and the
 * plugin runs in that server process. Desktop cannot load TUI plugins, so
 * /claude there answers in text at once, without waiting for a TUI.
 */
function isOpenCodeDesktop(): boolean {
  return process.env.OPENCODE_CLIENT === 'desktop'
}

type PluginRuntimeOverrides = Partial<{
  authorize: typeof authorize
  /**
   * Replaces the switch for the Claude plan warning. A function, because
   * OpenCode 1 also passes a plugin's JSON options here and no user setting
   * may turn the warning on.
   */
  claudePlanWarningOn: typeof claudePlanWarningOn
  /** Domain clock for recovery, cache lifetimes and quota, never filesystem leases. */
  now: () => number
  setTimeout: typeof globalThis.setTimeout
  clearTimeout: typeof globalThis.clearTimeout
  setInterval: typeof globalThis.setInterval
  clearInterval: typeof globalThis.clearInterval
  scopedRosterPollIntervalMs: number
  claustrumScopedConnect: () => Promise<NativeCustodyClient>
  /** Clock and timers for vault waits; the plugin's own timers don't reach them. */
  vaultClock: Pick<
    NativeVaultRuntimeOptions,
    'now' | 'setTimeout' | 'clearTimeout'
  >
  nativeLocal: NativeAccountRuntimeOptions['local']
  cacheKeepAggregateRefreshIntervalMs: number
  /** Replaces the real-time wait between physical quota usage calls. */
  quotaCallPause: QuotaManagerOptions['pauseBetweenQuotaCalls']
  /** How long /claude waits for a TUI to take its menu; see CLAUDE_MENU_TUI_PICKUP_MS. */
  tuiPickupTimeoutMs: number
  beforeSidebarAccountReload: () => void | Promise<void>
}>

function getConfiguredClaustrumConnectionFile(): string | undefined {
  const configured =
    process.env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_CONNECTION_FILE?.trim() ||
    process.env.CLAUSTRUM_SUBC_CONNECTION?.trim()
  return configured || undefined
}

const anthropicAuthPlugin = async (
  ctx: Parameters<Plugin>[0],
  runtimeOverrides: PluginRuntimeOverrides = {},
) => {
  // Read Date.now at each call, not once here, so the default tracks the
  // process clock exactly as the direct Date.now() reads it replaces did.
  const runtimeNow = runtimeOverrides.now ?? (() => Date.now())
  const runtimeTimers = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    ...runtimeOverrides,
  }
  const authorizeImpl = runtimeOverrides.authorize ?? authorize
  startEventLoopLagMonitor()
  const { client } = ctx
  const profileFetch = globalThis.fetch
  const accountStoragePath = getAccountStoragePath()
  const messageThreads = MessageThreadTracker.withTailPersistence('opencode1')

  // -- OAuth add-flow pending state (Add account modal) --------------------
  interface OAuthPendingEntry {
    state: string
    verifier: string
    redirectUri: string
    createdAt: number
  }
  const OAUTH_PENDING_TTL_MS = 10 * 60 * 1000 // 10 minutes
  const OAUTH_PENDING_CAP = 50
  const oauthPending = new Map<string, OAuthPendingEntry>()

  function cleanupExpiredOAuthPending() {
    const now = Date.now()
    for (const [sessionId, entry] of oauthPending) {
      if (now - entry.createdAt > OAUTH_PENDING_TTL_MS) {
        oauthPending.delete(sessionId)
      }
    }
  }

  function storeOAuthPending(
    sessionId: string,
    entry: OAuthPendingEntry,
  ): void {
    cleanupExpiredOAuthPending()
    if (oauthPending.size >= OAUTH_PENDING_CAP) {
      let oldestSession = ''
      let oldestTime = Infinity
      for (const [sid, e] of oauthPending) {
        if (e.createdAt < oldestTime) {
          oldestTime = e.createdAt
          oldestSession = sid
        }
      }
      if (oldestSession) oauthPending.delete(oldestSession)
    }
    oauthPending.set(sessionId, entry)
  }

  function takeOAuthPending(sessionId: string): OAuthPendingEntry | undefined {
    cleanupExpiredOAuthPending()
    const entry = oauthPending.get(sessionId)
    if (!entry) return undefined
    if (Date.now() - entry.createdAt > OAUTH_PENDING_TTL_MS) {
      oauthPending.delete(sessionId)
      return undefined
    }
    return entry
  }

  startCatalogTrust()
  // Decide where this process keeps the account state before any pool path
  // is resolved: the config folder, or the state folder once it has moved
  // there. The decision also records that this process uses those files, so
  // a later version never moves them while it runs. It is made once per
  // process; a re-initialised plugin gets the same answer without a lock.
  let stateLayout: Awaited<ReturnType<typeof decideOpenCodeStateLayoutOnce>>
  try {
    stateLayout = await decideOpenCodeStateLayoutOnce({
      role: 'opencode1',
      onLockEvent: runtimeOverrides.nativeLocal?.onLockEvent,
    })
  } catch (error) {
    // The refusal names no folder on screen; the log line names them.
    const message = stateRefusalPublicMessage(error)
    if (message) throw new Error(message, { cause: error })
    throw error
  }
  const nativePaths = await resolveNativePoolPaths(
    accountStoragePath,
    undefined,
    stateLayout.layout,
  )
  const requestGzipLatch = getRequestGzipLatch(
    getRequestGzipLatchPath(accountStoragePath, stateLayout.layout),
  )
  const holderRegistration =
    stateLayout.kind === 'state-home' ? undefined : stateLayout.registration
  const runtimeOptions = {
    paths: nativePaths,
    host: 'opencode' as const,
    local: runtimeOverrides.nativeLocal,
    vault: runtimeOverrides.claustrumScopedConnect
      ? {
          connect: runtimeOverrides.claustrumScopedConnect,
          ...runtimeOverrides.vaultClock,
        }
      : undefined,
  }
  const withLegacy = async <T>(
    read: (runtime: NativeAccountRuntime) => Promise<T>,
  ) => {
    const legacy = createNativeAccountRuntime(runtimeOptions)
    try {
      return await read(legacy)
    } finally {
      await legacy.close()
    }
  }
  // Finish the move and first resolution before installing any request hooks.
  // Each project instance owns a lease, even when its account runtime is shared.
  const settingsStartup = await startSettings({
    host: 'opencode',
    ownPoolPaths: nativePaths,
    initializeVaultSettings: () =>
      withLegacy(async (legacy) => {
        await legacy.vault.initializeSettings()
      }),
    fence: {
      registration:
        holderRegistration ??
        (stateLayout.kind === 'state-home'
          ? { status: 'registered' }
          : undefined),
    },
    protection: {
      readLegacyProtection: () =>
        withLegacy(async (legacy) => {
          const snapshot = await legacy.read()
          return legacySettingsProtection(
            snapshot.settings,
            'opencode',
            snapshot.mode,
          )
        }),
      // Recreating a missing settings file needs Pi's own protection, read
      // with the same process environment this start resolved its paths from.
      readPeerLegacyProtection: (host) =>
        readPeerLegacySettingsProtection({ host }),
    },
  })
  const nativeAccounts = acquireNativeAccountRuntime({
    ...runtimeOptions,
    settingsService: settingsStartup.service,
    settingsFile: settingsStartup.file,
    settingsMode: () => settingsStartup.mode,
    settingsDiagnostic: settingsStartup.diagnostic,
    settingsFallback: settingsStartup.fallback,
    settingsReopen: settingsStartup.reopen,
    settingsAuthority: {
      schedule: (callback, delayMs) => {
        const timer = runtimeTimers.setTimeout(callback, delayMs)
        timer.unref?.()
        return () => runtimeTimers.clearTimeout(timer)
      },
    },
  })
  const readRefusalFallbackMode = () =>
    nativeAccounts.getRefusalFallbackMode?.() ?? DEFAULT_REFUSAL_FALLBACK_MODE
  type CacheRequest = {
    sessionId: string
    sequence: number
    model?: string
    kind: 'primary' | 'start'
  }
  const cacheRequestByTrace = new WeakMap<PerfTrace, CacheRequest>()
  const latestSessionSends = new Map<
    string,
    { cache: number; primary: number }
  >()
  /** Requests of which at least one OAuth send has left for Claude. */
  const sentRequests = new WeakSet<PerfTrace>()
  function noteSessionRequestSent(trace: PerfTrace | undefined) {
    if (trace) sentRequests.add(trace)
    const request = trace && cacheRequestByTrace.get(trace)
    if (!request) return
    const latest = latestSessionSends.get(request.sessionId)
    const cache = Math.max(latest?.cache ?? 0, request.sequence)
    // A synthetic /claude-start can warm CacheKeep without making an in-flight
    // conversation turn stale for refusal fallback.
    const primary = Math.max(
      latest?.primary ?? 0,
      request.kind === 'primary' ? request.sequence : 0,
    )
    if (latest && cache === latest.cache && primary === latest.primary) return
    latestSessionSends.delete(request.sessionId)
    latestSessionSends.set(request.sessionId, { cache, primary })
    if (latestSessionSends.size > HEADER_ROUTING_OBSERVATION_LIMIT) {
      const oldest = latestSessionSends.keys().next().value
      if (oldest !== undefined) latestSessionSends.delete(oldest)
    }
  }
  try {
    await nativeAccounts.prepareSettingsAction?.()
    nativeAccounts.applySettingsEffects?.()
  } catch {
    logger.warn(
      'settings',
      'Settings authority check failed; continuing with current settings.',
    )
  }
  // Header and poll readings share the native account/epoch-fenced overlay.
  const headerRoutingObservations = nativeAccounts.quotaObservations
  let headerRoutingPolicyStorage: AccountStorage | null = null
  function localHeaderRoutingLineage(binding: NativeAccountView['binding']) {
    return nativeLocalQuotaLineage(binding)
  }
  function headerRoutingLineage(
    subject: NativeKnownCredentialSubject | undefined,
    receipt?: NativeCustodyReceipt,
  ) {
    return subject
      ? localHeaderRoutingLineage(subject.binding)
      : receipt
        ? nativeVaultQuotaLineage(receipt)
        : undefined
  }
  function currentHeaderRoutingObservation(
    accountId: string,
    lineage: string | undefined,
    accountUuid: string | undefined,
    storage: AccountStorage | null = headerRoutingPolicyStorage,
  ) {
    const observation = headerRoutingObservations.get(accountId)
    if (
      !observation ||
      !lineage ||
      observation.lineage !== lineage ||
      !accountUuid ||
      !sameAccount(observation.accountUuid, accountUuid) ||
      getQuotaNextRefreshAt(
        observation.entry.quota,
        storage,
        observation.entry.checkedAt,
      ) <= Date.now()
    )
      return undefined
    return observation
  }
  function routingQuotaEntry(
    accountId: string,
    lineage: string | undefined,
    accountUuid: string | undefined,
    committed: QuotaEntry | null | undefined,
    storage: AccountStorage | null = headerRoutingPolicyStorage,
  ) {
    const observation = currentHeaderRoutingObservation(
      accountId,
      lineage,
      accountUuid,
      storage,
    )
    if (!observation) return committed
    if (!committed)
      return {
        ...observation.entry,
        refreshAfter: getQuotaNextRefreshAt(
          observation.entry.quota,
          storage,
          observation.entry.checkedAt,
        ),
      }
    const held = observation.entry.quota
    const quota = quotaAccountsConflict(committed.quota, held)
      ? committed.quota
      : joinQuota(committed.quota, held, Date.now())
    return {
      ...observation.entry,
      quota,
      refreshAfter: getQuotaNextRefreshAt(
        quota,
        storage,
        quotaSnapshotCheckedAt(quota),
      ),
    }
  }
  function routingAccountQuota(
    account: NativeAccountView,
    storage: AccountStorage,
    receipt?: NativeCustodyReceipt,
  ) {
    if (!headerRoutingObservations.has(account.id)) return account.quota
    const lineage = account.binding
      ? localHeaderRoutingLineage(account.binding)
      : headerRoutingLineage(undefined, receipt)
    const checkedAt = quotaSnapshotCheckedAt(account.quota)
    return routingQuotaEntry(
      account.id,
      lineage,
      account.accountIdentity,
      account.quota
        ? {
            quota: account.quota,
            checkedAt,
            refreshAfter: getQuotaNextRefreshAt(
              account.quota,
              storage,
              checkedAt,
            ),
          }
        : null,
      storage,
    )?.quota
  }
  let mainQuotaCredentialEpoch:
    | { rowId: string; credentialEpoch: number }
    | undefined
  // The AccountStorage-shaped projection supplies quota, settings, and account
  // metadata to routing and display code. It contains no OAuth access/refresh
  // tokens or API keys; credential material comes only from native authorization.
  async function loadAccounts(
    path = accountStoragePath,
    model?: string,
  ): Promise<AccountStorage | null> {
    if (path !== accountStoragePath)
      throw new Error('Native account storage mismatch')
    const snapshot = await nativeAccounts.read(model)
    headerRoutingPolicyStorage = snapshot.policyStorage
    if (!mainQuotaCredentialEpoch) {
      const binding = snapshot.accounts.find(
        (account) => account.id === 'main',
      )?.binding
      if (binding)
        mainQuotaCredentialEpoch = {
          rowId: binding.rowId,
          credentialEpoch: binding.credentialEpoch,
        }
    }
    if (snapshot.mode !== 'claustrum') return snapshot.policyStorage
    const primary = snapshot.accounts.find(
      (account) => account.id === 'main' && account.source === 'vault',
    )
    const primaryUuid = asProviderAccountUuid(primary?.accountIdentity)
    // Enrollment, not account settings, selects vault custody, so an enrolled
    // host routes over the vault account pool even before its first roster
    // discovery has listed any account. Derive the pool marker from the
    // native mode, not legacy config. This is routing metadata only; each
    // physical send obtains a fresh vault credential.
    return {
      ...snapshot.policyStorage,
      claustrum: {
        ...snapshot.policyStorage.claustrum,
        mode: 'claustrum',
        scopedRoster: true,
        primaryAccount:
          primary?.credentialId && primaryUuid
            ? {
                credentialId: primary.credentialId,
                accountId: primaryUuid,
                state: primary.state ?? 'cold',
                enabled: primary.enabled,
              }
            : undefined,
      },
    }
  }
  function requestWireSettings(
    storage: AccountStorage | null | undefined,
    model?: string,
  ) {
    // Legacy commands use process-wide cache and fast-mode settings. User-file
    // requests use their model context, not another project's settings.
    if (!nativeAccounts.getSettingsStatus?.())
      return {
        cacheEnabled: isCache1hEnabled(),
        cacheMode: getCache1hMode(),
        fastModeEnabled: isFastModeEnabled(),
      }
    const resolved =
      nativeAccounts.resolveSettings?.(
        storage ?? createEmptyStorage(),
        model,
      ) ??
      storage ??
      null
    return {
      cacheEnabled: isCache1hPersistentlyEnabled(resolved),
      cacheMode: getCache1hPersistentMode(resolved),
      fastModeEnabled: isFastModePersistentlyEnabled(resolved),
    }
  }
  async function updateNativeSection(
    section:
      | 'claudeCache'
      | 'cacheKeep'
      | 'dump'
      | 'claudeFast'
      | 'logging'
      | 'prime'
      | 'routing'
      | 'killswitch',
    patch: Record<string, unknown>,
  ) {
    requireSettingsSaved(
      await nativeAccounts.updateSettings((settings) =>
        mergeNativeSettingsSection(settings, section, patch),
      ),
    )
    return loadAccounts()
  }
  class SettingsWriteError extends Error {}
  function requireSettingsSaved(result: NativeSettingsWriteResult) {
    if (result.outcome === 'refused' || result.outcome === 'failed')
      throw new SettingsWriteError(result.reason)
  }
  // Turning the cache on or off also records the effective strategy, as the
  // standalone cache command always did: a pool without a stored mode is
  // saved as { enabled, mode: 'explicit' } instead of leaving mode implicit.
  const setCache1hPersistentEnabled = async (enabled: boolean) => {
    requireSettingsSaved(
      await nativeAccounts.updateSettings((settings) => ({
        ...settings,
        claudeCache: {
          ...plainSettingsSection(settings.claudeCache),
          enabled,
          mode: getCache1hPersistentMode({
            ...settings,
            version: 1,
            accounts: [],
          }),
        },
      })),
    )
    return loadAccounts()
  }
  const setCache1hPersistentMode = (
    mode: NonNullable<AccountStorage['claudeCache']>['mode'],
  ) => updateNativeSection('claudeCache', { mode })
  const setCacheKeepPersistentEnabled = (enabled: boolean) =>
    updateNativeSection('cacheKeep', { enabled })
  // An always-on schedule has no hour bounds. Leaving a previous window's
  // startHour/endHour behind would revive that window as soon as anything
  // reads the hours without first checking `always`.
  const setCacheKeepPersistentAlways = async () => {
    requireSettingsSaved(
      await nativeAccounts.updateSettings(nativeCacheKeepAlways),
    )
    return loadAccounts()
  }
  const setCacheKeepPersistentWindow = (startHour: number, endHour: number) =>
    updateNativeSection('cacheKeep', {
      enabled: true,
      always: false,
      startHour,
      endHour,
    })
  const setCacheKeepSubagentsEnabled = (subagents: boolean) =>
    updateNativeSection('cacheKeep', { subagents })
  const setDumpPersistentEnabled = (enabled: boolean) =>
    updateNativeSection('dump', { enabled })
  const setFastModePersistentEnabled = (enabled: boolean) =>
    updateNativeSection('claudeFast', { enabled })
  // Stores the level, then aligns this process's live logger level with it.
  const setLogLevelPersistent = async (
    level: NonNullable<NonNullable<AccountStorage['logging']>['level']>,
  ) => {
    requireSettingsSaved(await nativeAccounts.setLoggingLevel(level))
    return loadAccounts()
  }
  const setPrimePersistentEnabled = (
    enabled: boolean,
    _path = accountStoragePath,
  ) => updateNativeSection('prime', { enabled })
  const setRoutingMode = (
    mode: NonNullable<AccountStorage['routing']>['mode'],
    _path = accountStoragePath,
  ) => updateNativeSection('routing', { mode })
  const setKillswitchPersistent = (
    killswitch: NonNullable<AccountStorage['killswitch']>,
  ) => updateNativeSection('killswitch', killswitch)
  const setAccountEnabledPersistent = (
    routeId: string,
    enabled: boolean,
    _path = accountStoragePath,
  ) => nativeAccounts.setEnabled(routeId, enabled)
  const removeAccountPersistent = (
    routeId: string,
    _path = accountStoragePath,
  ) => nativeAccounts.remove(routeId)
  const reorderAccountsPersistent = (
    routeIds: string[],
    _path = accountStoragePath,
    movedRouteId?: string,
  ) => nativeAccounts.reorder(routeIds, movedRouteId)

  let initialStorage: AccountStorage | null = null
  try {
    initialStorage = await loadAccounts()
  } catch {}
  function isScopedCustodyActive(
    storage: AccountStorage | null | undefined,
  ): boolean {
    return Boolean(
      storage &&
        getClaustrumMode(storage) === 'claustrum' &&
        storage.claustrum?.scopedRoster === true,
    )
  }
  function getOpenCodeScopedRuntime(
    storagePath = accountStoragePath,
    _ctxDirectory = ctx.directory,
  ) {
    if (storagePath !== accountStoragePath)
      throw new Error('Native vault storage mismatch')
    return nativeAccounts.vault
  }
  const usagePublications = createNativeUsagePublisher('native-auth')
  const dispatchWork = new Set<Promise<unknown>>()
  async function trackDispatch<T>(work: () => Promise<T>): Promise<T> {
    const pending = Promise.resolve().then(work)
    dispatchWork.add(pending)
    try {
      return await pending
    } finally {
      dispatchWork.delete(pending)
    }
  }
  async function drainDispatchWork() {
    while (dispatchWork.size) await Promise.allSettled([...dispatchWork])
  }
  async function closeOpenCodeScopedRuntime(
    _storagePath = accountStoragePath,
  ): Promise<void> {
    vaultWatch?.close()
    // Aborting the caller does not cancel a version-fenced 401 report.
    // Finish dispatch cleanup before closing the custody client it uses.
    await drainDispatchWork()
    await Promise.all([
      usagePublications.close(),
      nativeAccounts.drainQuotaPublications(),
      closeSidebarRouteWrites(),
    ])
    await Promise.all(
      [...stickySessionRouters.values()].map((router) => router.close()),
    )
    await nativeAccounts.drainRoutingPublications()
    await nativeAccounts.close()
  }

  function assertNativeEnvironment() {
    if (process.env.OPENCODE_AUTH_CONTENT !== undefined)
      throw new Error(
        'Native OAuth cannot serve while OPENCODE_AUTH_CONTENT is set',
      )
  }
  type NativeOAuthAuthorization = {
    accessToken: string
    credentialId: string
    expires?: number
    accountIdentity?: string
    localSubject?: NativeKnownCredentialSubject
    localSource?: 'current' | 'validated' | 'rotated' | 'adopted'
    scopedAttempt?: NativeCustodyReceipt
    signIn?: AnthropicBillingRequest['signIn']
    extraUsage?: StickyQuotaBlocker
    extraUsageQuota?: OAuthQuotaSnapshot
    extraUsageEnabled?: boolean
    assertBackgroundHandoff?: () => void
  }
  const confirmedForegroundRefusals = new ConfirmedRefusals(
    nativeAccounts.quotaObservations.includedLimits,
  )
  /**
   * An included limit proven used up while extra usage is off. With a session,
   * a login that shared routing named for it may still serve.
   */
  function includedBlocker(
    account: NativeAccountView | undefined,
    storage: AccountStorage | null,
    modelId: string | undefined,
    sessionId?: string | null,
  ) {
    return account?.type === 'oauth'
      ? confirmedForegroundRefusals.includedLimitBlocker(account, {
          model: modelId,
          storage,
          routingAdmitted:
            !!sessionId &&
            hasSharedRouting() &&
            routingRelay.admitted(sessionId, account),
          now: runtimeNow(),
        })
      : undefined
  }
  function peekAccount(id: string) {
    return nativeAccounts.peek?.()?.accounts.find((row) => row.id === id)
  }
  /** Readings for choosing and refusing: used-up limits stand at 0%. */
  function decisionQuota(
    account: NativeAccountView | undefined,
    storage: AccountStorage | null,
    modelId: string | undefined,
    quota = account?.quota,
  ) {
    return account?.type === 'oauth'
      ? confirmedForegroundRefusals.includedDecisionQuota(account, {
          model: modelId,
          storage,
          quota,
          now: runtimeNow(),
        })
      : quota
  }
  const overageRefusedThisRequest = new WeakMap<PerfTrace, Set<string>>()
  function foregroundQuota(
    account: NativeAccountView | undefined,
    storage: AccountStorage | null,
    modelId?: string,
    quota = account?.quota,
    sessionId?: string,
  ) {
    if (
      !getUseExtraUsage(storage) ||
      !account ||
      !nativeAccountCanServe(account)
    )
      return undefined
    return foregroundExtraUsagePolicy({
      quota,
      storage,
      accountId: account.id,
      modelId,
      confirmed: confirmedForegroundRefusals,
      login: confirmedRefusalLogin(account),
      routingAdmission:
        !!sessionId &&
        hasSharedRouting() &&
        routingRelay.admitted(sessionId, account),
    })
  }
  function observeExtraUsageSend(
    authorization: NativeOAuthAuthorization,
    model: string | undefined,
    status: number,
    headers: Headers,
    startedAt?: number,
  ) {
    if (!authorization.extraUsageEnabled && !authorization.extraUsage) {
      confirmedForegroundRefusals.includedLimits.observeReply({
        login: {
          credential: authorization.credentialId,
          accountIdentity: authorization.accountIdentity,
        },
        model,
        status,
        headers,
        now: runtimeNow(),
      })
      const snapshot =
        status >= 200 && status < 300 ? nativeAccounts.peek?.() : undefined
      if (snapshot)
        confirmedForegroundRefusals.startDueUsageCheck({
          snapshot,
          login: authorization.credentialId,
          now: runtimeNow,
          fetchQuota: (accountId, signal) =>
            nativeAccounts.fetchQuota(
              accountId,
              undefined,
              signal,
              undefined,
              'admission',
            ),
        })
      return
    }
    confirmedForegroundRefusals.observeSend({
      login: authorization.credentialId,
      accountIdentity: authorization.accountIdentity,
      model,
      status,
      headers,
      extraUsageEnabled: authorization.extraUsageEnabled,
      quota: authorization.extraUsageQuota,
      attemptedOverage: authorization.extraUsage,
      startedAt,
    })
  }
  function hasSharedRouting() {
    try {
      return (
        typeof Reflect.get(globalThis, Symbol.for('cortexkit.routing')) ===
        'function'
      )
    } catch {
      return false
    }
  }
  function parseRequestModel(body: RequestInit['body'] | null | undefined) {
    if (typeof body !== 'string') return undefined
    try {
      const parsed = JSON.parse(body) as { model?: unknown }
      return typeof parsed.model === 'string' ? parsed.model : undefined
    } catch {
      return undefined
    }
  }
  function modelBillingRequest(
    sessionId: string | null | undefined,
    body: RequestInit['body'],
    payer: Pick<
      AnthropicBillingRequest,
      'accountId' | 'credentialId' | 'signIn'
    >,
    requestKind: AnthropicBillingRequest['requestKind'],
    chargeBasis: AnthropicBillingRequest['chargeBasis'],
    cacheChain?: CacheChain,
  ): AnthropicBillingRequest | undefined {
    if (!sessionId || typeof body !== 'string' || !hasSharedRouting()) return
    const model = parseRequestModel(body)
    if (!model) return
    const ttlMs = requestShortestCacheLifetimeMs(body)
    return {
      sessionId,
      ...payer,
      model,
      requestKind,
      chargeBasis,
      cacheChain,
      ...(ttlMs > 0 && { cache: { ttlMs } }),
    }
  }
  const cacheKeepCredential = (authorization: NativeOAuthAuthorization) =>
    cacheKeepRestartCredential(
      authorization.scopedAttempt ? 'vault' : 'local',
      authorization.accountIdentity,
      authorization.credentialId,
    )
  /** A restored warm-up may only be sent by the login whose cache it holds. */
  const warmsSavedLogin = (
    target: Readonly<CacheKeepTarget>,
    authorization: NativeOAuthAuthorization,
  ) => {
    const saved = target.hostMetadata?.restartCredential
    return (
      saved === undefined ||
      (typeof saved === 'string' &&
        cacheKeepAccountMatches(saved, cacheKeepCredential(authorization)))
    )
  }
  function nativeWireIdentity(accountIdentity: string | undefined) {
    const accountUuid = asProviderAccountUuid(accountIdentity)
    if (!accountIdentity || !accountUuid)
      throw new Error(
        'Native wire identity requires an admitted provider account',
      )
    // Credential checks already verified the Anthropic account UUID. Use it
    // for both the device identity cache key and the request's account metadata,
    // without another bootstrap request carrying an earlier access token.
    return getClaudeCodeIdentityForVerifiedAccount(accountIdentity, accountUuid)
  }
  class NativeModelPolicyError extends Error {
    constructor(
      readonly account: NativeAccountView,
      readonly checkIntervalMs: number,
    ) {
      super(
        'OAuth account cannot serve the requested model under current quota policy',
      )
      this.name = 'NativeModelPolicyError'
    }
  }
  class NativeUnsupportedCredentialError extends Error {
    constructor() {
      super(
        'Native OAuth requires a Claude Pro/Max credential. An API key belongs in OpenCode stock Anthropic authentication.',
      )
      this.name = 'NativeUnsupportedCredentialError'
    }
  }
  class NativeCredentialUnavailableError extends Error {
    constructor(
      readonly account: NativeAccountView,
      status: string,
      readonly tokenRefreshFailed = false,
      readonly failure?: NativeRefreshFailure,
      readonly validationRetryAt?: number,
      readonly localAuthDecline?: 'invalid-grant',
    ) {
      super(
        validationRetryAt !== undefined
          ? formatNativeValidationBackoffMessage(
              formatPrimeTime(validationRetryAt),
            )
          : failure?.kind === 'provider' && failure.status !== undefined
            ? `Claude OAuth refresh failed: ${failure.status} — ${failure.classification === 'invalid-grant' ? 'invalid_grant' : 'OAuth operation failed'}`
            : `Native OAuth authorization refused: ${status}`,
      )
      this.name = 'NativeCredentialUnavailableError'
    }
  }

  class VaultLoginRefusal extends NativeCustodyError {
    constructor(
      readonly routeId: string,
      code: NativeVaultLoginRefusalCode,
    ) {
      super(code)
    }
  }
  const isVaultRefusalForRequest = (error: unknown, laneStart: boolean) =>
    error instanceof VaultLoginRefusal ||
    (laneStart && isNativeAuxiliaryHomeAway(error))
  type VaultOmissions = Map<string, VaultLoginRefusal | undefined>
  type VaultSend = Pick<
    NativeCustodyReceipt,
    'credentialId' | 'assertedAccountIdentity'
  > & { routeId: string }
  type VaultRecovery = { sent: VaultSend[]; omissions: VaultOmissions }
  const vaultSends = new WeakMap<Set<string>, VaultRecovery>()
  const alreadySentWith = (sent: VaultSend[], account: NativeAccountView) =>
    sent.some(
      (login) =>
        login.credentialId === account.credentialId &&
        !!login.assertedAccountIdentity &&
        !!account.accountIdentity &&
        sameAccount(login.assertedAccountIdentity, account.accountIdentity),
    )

  class NativeCredentialChangedError extends Error {
    override readonly name = 'NativeCredentialChangedError'
  }

  type AdvisedCredentialFailure =
    | NativeCredentialChangedError
    | NativeCredentialUnavailableError
    | NativeModelPolicyError
    | NativeUnsupportedCredentialError

  function isAdvisedCredentialFailure(
    error: unknown,
  ): error is AdvisedCredentialFailure {
    return (
      error instanceof NativeCredentialChangedError ||
      error instanceof NativeCredentialUnavailableError ||
      error instanceof NativeModelPolicyError ||
      error instanceof NativeUnsupportedCredentialError
    )
  }

  async function authorizeOAuth(
    routeId: string,
    signal?: AbortSignal,
    rejectedAccessToken?: string,
    modelId?: string,
    intent: 'serve' | 'refresh' | 'last-main' | 'cachekeep' | 'prime' = 'serve',
    accountSnapshot?: NativeAccountSnapshot,
    routingSessionId?: string,
    foreground?: boolean,
    vaultOptions?: NativeCustodyAuthorizeOptions,
    spentVaultRetries?: Set<string>,
    /**
     * Routing's answer, when it chose this login for this send. It comes with
     * the send, not from the session's record, so that no other request of the
     * session can pass a limit with it.
     */
    routingChoice?: RoutingChoice,
  ): Promise<NativeOAuthAuthorization> {
    assertNativeEnvironment()
    signal?.throwIfAborted()
    const snapshot = accountSnapshot ?? (await nativeAccounts.read())
    const account = snapshot.accounts.find(
      (candidate) => candidate.id === routeId,
    )
    if (
      intent === 'cachekeep' &&
      (account?.type !== 'oauth' || !nativeAccountCanServe(account))
    )
      throw new NativeAccountRefusal('account-unavailable')
    if (account?.state === 'unsupported-access')
      throw new NativeUnsupportedCredentialError()
    if (account?.source === 'vault' && !nativeAccountCanServe(account))
      throw new NativeCredentialUnavailableError(account, 'not-active')
    if (account?.type !== 'oauth' || !nativeAccountCanServe(account)) {
      throw new NativeCredentialChangedError(
        'Native OAuth account is unavailable',
      )
    }
    const checkModelPolicy = (
      view: NativeAccountView,
      storage: AccountStorage,
      receipt?: NativeCustodyReceipt,
    ) => {
      const background =
        foreground === false || intent === 'cachekeep' || intent === 'prime'
      if (
        background &&
        getUseExtraUsage(storage) &&
        backgroundExtraUsageBlocked({
          quota: routingAccountQuota(view, storage, receipt),
          storage,
          modelId,
          login: confirmedRefusalLogin(view),
          confirmed: confirmedForegroundRefusals,
          now: runtimeNow(),
        })
      )
        throw intent === 'cachekeep'
          ? new NativeAccountRefusal('account-policy')
          : new NativeModelPolicyError(view, getQuotaCheckIntervalMs(storage))
      // Background work stops at a used-up included limit even when shared
      // routing named the login.
      if (background && includedBlocker(view, storage, modelId))
        throw intent === 'cachekeep'
          ? new NativeAccountRefusal('account-policy')
          : new NativeModelPolicyError(view, getQuotaCheckIntervalMs(storage))
      if (
        foreground &&
        getUseExtraUsage(storage) &&
        // An answer that ended a wait outweighs the included limits and the
        // refused extra usage this process recorded before it.
        !(routingChoice?.endedWait && routingChoiceMatches(routingChoice, view))
      ) {
        const usage = foregroundQuota(
          view,
          storage,
          modelId,
          routingAccountQuota(view, storage, receipt),
          routingSessionId,
        )
        if (usage?.blocked)
          throw new NativeModelPolicyError(
            view,
            getQuotaCheckIntervalMs(storage),
          )
        if (usage?.extra) return usage.extra
      }
      if (
        routingSessionId &&
        hasSharedRouting() &&
        routingRelay.admitted(routingSessionId, view)
      )
        return
      if (modelId && includedBlocker(view, storage, modelId)) {
        // Routing leaves out used-up logins. Proof that arrives between its
        // choice and this send means a new choice, not the end of the turn.
        if (foreground) throw new NativeTransientAccountError()
        throw new NativeModelPolicyError(view, getQuotaCheckIntervalMs(storage))
      }
      const quota = routingAccountQuota(view, storage, receipt)
      const now = runtimeNow()
      // Ordered routing can try main after eligible fallbacks are exhausted.
      // A cached scoped limit must not remove that final provider attempt;
      // explicit killswitch limits still block it before dispatch.
      const lastMainAttempt =
        intent === 'last-main' &&
        routeId === 'main' &&
        getRoutingMode(storage) !== 'sticky-balanced'
      if (
        modelId &&
        ((isKillswitchEnabled(storage) &&
          !killswitchPassesPolicy(
            quota,
            storage,
            routeId === 'main' ? undefined : routeId,
            modelId,
            now,
          )) ||
          ((!lastMainAttempt ||
            !quotaSnapshotModelScopeIsExhausted(quota, modelId, now)) &&
            !quotaSnapshotPassesModelScope(quota, modelId, storage, now)))
      )
        throw intent === 'cachekeep'
          ? new NativeAccountRefusal('account-policy')
          : new NativeModelPolicyError(view, getQuotaCheckIntervalMs(storage))
    }
    checkModelPolicy(account, snapshot.policyStorage)
    let result: NativeOAuthAuthorization
    if (account.source === 'vault') {
      const { credentialId } = account
      const options =
        foreground === false ||
        intent === 'cachekeep' ||
        intent === 'prime' ||
        (credentialId !== undefined && spentVaultRetries?.has(credentialId))
          ? { refreshRetry: false }
          : vaultOptions
      const receipt = await nativeAccounts
        .authorizeVault(routeId, signal, options)
        .catch((error) => {
          signal?.throwIfAborted()
          if (
            credentialId !== undefined &&
            options?.refreshRetry !== false &&
            error instanceof NativeCustodyError &&
            error.refreshFailed
          )
            spentVaultRetries?.add(credentialId)
          if (intent === 'cachekeep') {
            const refusal = nativeAccountRefusal(error)
            if (refusal) throw refusal
          }
          if (
            (intent === 'serve' || intent === 'last-main') &&
            error instanceof NativeCustodyError &&
            isNativeVaultLoginRefusal(error.code)
          )
            throw new VaultLoginRefusal(routeId, error.code)
          if (
            error instanceof NativeCustodyError &&
            ['not-active', 'route-declined', 'route-unavailable'].includes(
              error.code,
            )
          )
            throw new NativeCredentialUnavailableError(account, error.code)
          throw error
        })
      // The vault answered again and now holds a usable receipt, which an
      // authorization made without retries would refuse to reuse.
      if (credentialId !== undefined) spentVaultRetries?.delete(credentialId)
      result = {
        accessToken: receipt.accessToken,
        credentialId: receipt.credentialId,
        expires: receipt.expiresAtMs ?? undefined,
        accountIdentity: receipt.accountIdentity,
        scopedAttempt: receipt,
        signIn: vaultBillingSignIn(receipt),
      }
    } else {
      const authorization = await nativeAccounts.authorizeLocal(routeId, {
        signal,
        rejectedAccessToken,
        intent: rejectedAccessToken
          ? 'refresh'
          : intent === 'last-main' ||
              intent === 'cachekeep' ||
              intent === 'prime'
            ? 'serve'
            : intent,
      })
      if (authorization.status !== 'usable') {
        if (
          authorization.status === 'failed' &&
          authorization.failure.certificateCode
        )
          throw Object.assign(new Error('Claude OAuth certificate error'), {
            code: authorization.failure.certificateCode,
          })
        if (intent === 'cachekeep') {
          const refusal = nativeLocalAccountRefusal(authorization)
          if (refusal) throw refusal
        }
        throw new NativeCredentialUnavailableError(
          account,
          authorization.status,
          authorization.status === 'failed' &&
            authorization.failure.kind === 'provider',
          authorization.status === 'failed' ? authorization.failure : undefined,
          nativeValidationRetryAt(authorization),
          (authorization.status === 'refused' &&
            authorization.reason === 'invalid-grant') ||
            (authorization.status === 'failed' &&
              authorization.failure.classification === 'invalid-grant')
            ? 'invalid-grant'
            : undefined,
        )
      }
      result = {
        accessToken: authorization.access,
        credentialId: localMessageThreadCredential(authorization.binding),
        expires: authorization.expires,
        accountIdentity: authorization.binding.identity,
        localSubject: authorization.subject,
        localSource: authorization.source,
      }
    }
    // Concurrent requests can share token refresh while using different models.
    // After authorization waits, recheck that the account is still enabled and
    // that this request's model quota and killswitch rules still permit sending.
    const current = await nativeAccounts.read()
    const selected = current.accounts.find(
      (candidate) => candidate.id === routeId,
    )
    if (signal?.aborted) throw signal.reason ?? new Error('Request aborted')
    if (
      !selected ||
      !nativeAccountCanServe(selected) ||
      selected.source !== account.source ||
      (selected.accountIdentity !== undefined &&
      result.accountIdentity !== undefined
        ? !sameAccount(selected.accountIdentity, result.accountIdentity)
        : selected.accountIdentity !== result.accountIdentity)
    )
      throw intent === 'cachekeep'
        ? new NativeAccountRefusal('credential-changed')
        : new NativeCredentialChangedError(
            'Native OAuth account changed before dispatch',
          )
    if (
      result.localSubject &&
      (!selected.binding ||
        selected.binding.storageId !== result.localSubject.binding.storageId ||
        selected.binding.rowId !== result.localSubject.binding.rowId ||
        selected.binding.credentialEpoch !==
          result.localSubject.binding.credentialEpoch ||
        selected.binding.identity !== result.localSubject.binding.identity)
    )
      throw intent === 'cachekeep'
        ? new NativeAccountRefusal('credential-changed')
        : new NativeCredentialChangedError(
            'Native local account binding changed before dispatch',
          )
    if (
      result.scopedAttempt &&
      selected.credentialId !== result.scopedAttempt.credentialId
    )
      throw intent === 'cachekeep'
        ? new NativeAccountRefusal('credential-changed')
        : new NativeCredentialChangedError(
            'Native vault credential binding changed before dispatch',
          )
    const extraUsage = checkModelPolicy(
      selected,
      current.policyStorage,
      result.scopedAttempt,
    )
    if (extraUsage) result.extraUsage = extraUsage
    if (getUseExtraUsage(current.policyStorage)) {
      result.extraUsageEnabled = true
      result.extraUsageQuota = routingAccountQuota(
        selected,
        current.policyStorage,
        result.scopedAttempt,
      )
      if (foreground === false || intent === 'cachekeep' || intent === 'prime')
        result.assertBackgroundHandoff = () => {
          if (
            backgroundExtraUsageBlocked({
              quota: result.extraUsageQuota,
              storage: current.policyStorage,
              modelId,
              login: result.credentialId,
              confirmed: confirmedForegroundRefusals,
              now: runtimeNow(),
            })
          )
            throw intent === 'cachekeep'
              ? new NativeAccountRefusal('account-policy')
              : new NativeModelPolicyError(
                  selected,
                  getQuotaCheckIntervalMs(current.policyStorage),
                )
        }
    } else if (
      foreground === false ||
      intent === 'cachekeep' ||
      intent === 'prime'
    )
      result.assertBackgroundHandoff = () => {
        if (includedBlocker(selected, current.policyStorage, modelId))
          throw intent === 'cachekeep'
            ? new NativeAccountRefusal('account-policy')
            : new NativeModelPolicyError(
                selected,
                getQuotaCheckIntervalMs(current.policyStorage),
              )
      }
    return result
  }

  async function resetNativeBackoff(routeId: string, signal?: AbortSignal) {
    const snapshot = await nativeAccounts.read()
    const account = snapshot.accounts.find(
      (candidate) => candidate.id === routeId,
    )
    if (account?.type !== 'oauth')
      throw new Error('Native OAuth account is unavailable')
    const fence =
      account.source === 'vault'
        ? await nativeAccounts.authorizeVault(routeId, signal, {
            refreshRetry: false,
          })
        : await nativeAccounts.captureLocalSubject(routeId)
    if (!(await nativeAccounts.resetBackoff(routeId, fence)))
      throw new Error('Native reset fence changed')
  }
  const nativeLocalRefreshFailures = new WeakMap<Response, unknown>()
  const reportedVault401 = new WeakSet<NativeCustodyReceipt>()
  async function reportVault401(
    receipt: NativeCustodyReceipt,
    source: 'direct' | 'relay_status_field',
  ) {
    if (reportedVault401.has(receipt)) return
    reportedVault401.add(receipt)
    await trackDispatch(() =>
      nativeAccounts.vault.reportFailure(receipt, 401, source),
    ).catch(() => {
      logger.warn('claustrum', 'native auth-failure report unavailable')
    })
  }
  // Re-authorize after a 401 before anything is reported. When the vault admits
  // a strictly newer version of the same credential and account, the served
  // version is obsolete: the caller replays once and reports only the receipt
  // whose response is final. A refusal leaves the served receipt final.
  async function prepareVaultRetry(
    receipt: NativeCustodyReceipt,
    site: 'model' | 'model-relay' | 'cachekeep' | 'prime',
    signal?: AbortSignal,
    onRefusal?: (code: unknown) => void,
  ) {
    const result = await nativeAccounts.vault.prepareRetry(
      receipt,
      signal,
      site,
    )
    if (result.retry) return result.receipt
    onRefusal?.(result.code)
  }

  const laneStartTracker = new LaneStartTracker()
  const effortPlanTracker = new OpenCodeEffortPlanTracker()
  const billingLineageTracker = new BillingLineageTracker()
  const stickyQuotaRetries = new StickyQuotaRetryCounter()
  const stickyQuotaRefusals = new StickyQuotaRefusals(runtimeNow)
  const desktopNoticeMessageIds = new Map<string, Set<string>>()
  const pendingRoundDesktopNotices = new Map<string, string>()
  const desktopNoticeIdle = new Map<string, object>()
  // Session-to-account assignments live in separate files for local and vault
  // accounts. A local host uses the committed migration destination; an enrolled
  // host uses only the vault routing file the native runtime names, so vault
  // routing never opens or rewrites the local file. The runtime's mode is read
  // per use because enrollment can change while the plugin runs.
  const stickySessionRouters = new Map<string, StickySessionRouter>()
  const routingRelay = createRoutingRelay(async (subject) => {
    const snapshot = await nativeAccounts.read()
    return snapshot.accounts.find(
      (row) =>
        row.accountIdentity === subject.accountIdentity &&
        (!subject.credentialId || row.credentialId === subject.credentialId),
    )?.quota
  })
  const routingServedTurns = new WeakSet<PerfTrace>()
  const routingStreamLimits = new WeakMap<Response, () => void>()
  async function currentStickyRouting(): Promise<{
    router: StickySessionRouter
    accountIdentities?: ReadonlyMap<string, string>
  }> {
    const snapshot = await nativeAccounts.read()
    const path = snapshot.routingPath
    if (!path)
      throw new Error(
        snapshot.mode === 'claustrum'
          ? 'Vault routing storage is unavailable'
          : 'Native routing storage is unavailable',
      )
    // Vault pins are bound to the verified account UUID behind each route, so
    // a route whose vault account was replaced (such as a new default account
    // under the same credential) loses its pins and quota preference, while
    // other accounts keep theirs. Local routing passes no map and keeps its
    // assignments unchanged.
    let accountIdentities: Map<string, string> | undefined
    if (snapshot.mode === 'claustrum') {
      accountIdentities = new Map()
      for (const account of snapshot.accounts)
        if (account.source === 'vault' && account.accountIdentity)
          accountIdentities.set(account.id, account.accountIdentity)
    }
    let router = stickySessionRouters.get(path)
    if (!router) {
      router = new StickySessionRouter({
        path,
        vaultSeed: snapshot.routingSeed,
        onLockEvent: nativeAccounts.onLockEvent,
        relocationGuard: nativeAccounts.relocationGuard,
        localRecoveryPath:
          snapshot.mode === 'local' ? snapshot.routingRecoveryPath : undefined,
      })
      stickySessionRouters.set(path, router)
    }
    router.setVaultSeed(snapshot.routingSeed)
    return { router, ...(accountIdentities && { accountIdentities }) }
  }
  async function recordServedLogin(
    sessionId: string,
    accountId: string,
    modelId: string | undefined,
  ) {
    try {
      const { router } = await currentStickyRouting()
      const snapshot = await nativeAccounts.read()
      await router.recordServed({ sessionId, accountId, modelId, snapshot })
    } catch {}
  }
  // The runtime stores quota readings for the account and tokens used to fetch
  // them. QuotaManager caches those readings and when they were checked.
  // A failed poll supplies no exhaustion evidence and cannot prove that a
  // rejected refresh token became usable, so it must not clear refresh errors.
  const quotaManager = new QuotaManager({
    storage: initialStorage,
    hostPoolPath: async () => nativePaths.config,
    now: runtimeNow,
    pauseBetweenQuotaCalls: runtimeOverrides.quotaCallPause,
    fetchQuotaSnapshot: (request, dispatch) => {
      assertNativeEnvironment()
      const routeId = request.kind === 'main' ? 'main' : request.accountId
      if (!routeId) throw new Error('Quota request has no account identity')
      return nativeAccounts.fetchQuota(
        routeId,
        undefined,
        undefined,
        dispatch,
        request.purpose,
        request.onPollReply,
      )
    },
  })
  function quotaSnapshotIsExhausted(
    quota: OAuthQuotaSnapshot | null | undefined,
  ) {
    return (['five_hour', 'seven_day'] as const).some(
      (key) => (quota?.[key]?.remainingPercent ?? 1) <= 0,
    )
  }
  type MainProviderRestriction =
    | { exhausted: false; message: string; retryAfter: number }
    | {
        exhausted: true
        /** Only the record of used-up limits says so. Shared routing may overrule it. */
        included?: true
      }
  // Account-wide provider waits precede token acquisition in ordered routing.
  // Model-scoped readings retain their separate last-main policy; permanent
  // authentication failures and sticky allocation keep their own error paths.
  function mainProviderRestriction(
    storage: AccountStorage | null,
    accountUuid: string | undefined,
    headerExhaustionProven: boolean,
    usedUp: IncludedLimitBlocker | undefined,
  ): MainProviderRestriction | undefined {
    const observed = mainProviderQuotaRestriction(
      storage,
      accountUuid,
      headerExhaustionProven,
    )
    if (observed || !usedUp || getRoutingMode(storage) === 'sticky-balanced')
      return observed
    return { exhausted: true, included: true }
  }
  function mainProviderQuotaRestriction(
    storage: AccountStorage | null,
    accountUuid: string | undefined,
    headerExhaustionProven: boolean,
  ): MainProviderRestriction | undefined {
    if (
      !storage ||
      !readThreeWayBoolean(storage.quota?.enabled, true) ||
      !accountUuid ||
      getRoutingMode(storage) === 'sticky-balanced' ||
      isPermanentRefreshError(storage.refresh?.mainLastRefreshError)
    )
      return undefined
    const now = Date.now()
    const error = storage.quota?.mainLastQuotaApiError
    if (
      error &&
      error.accountIdentity === accountUuid &&
      error.nextRetryAt !== undefined &&
      error.nextRetryAt > now
    ) {
      return {
        exhausted: false,
        message: formatQuotaBackoffMessage(error, now),
        retryAfter: Math.max(1, Math.ceil((error.nextRetryAt - now) / 1000)),
      }
    }
    const quota = storage.quota?.mainQuota
    // Header percentages are rounded for display and cannot alone prove
    // exhaustion. Leave them to normal request and routing policy.
    const checkedAt = quotaSnapshotCheckedAt(quota)
    if (
      quota?.accountIdentity !== accountUuid ||
      (quota.source === 'headers' && !headerExhaustionProven) ||
      !quotaSnapshotIsExhausted(quota) ||
      checkedAt <= 0 ||
      checkedAt > now ||
      getQuotaNextRefreshAt(quota, storage, checkedAt) <= now
    )
      return undefined
    return { exhausted: true }
  }
  /** Every fallback account id the policy view shows, for ambiguity checks. */
  const storedAccountIds = (storage: AccountStorage | null) =>
    (storage?.accounts ?? []).map((account) =>
      isOAuthAccount(account) ? account.anthropicAccountUuid : undefined,
    )
  async function reconcileMainQuotaAccountIdentity(
    accessToken: string,
    quotaKey: string | undefined,
    accountIdentity: string | undefined,
    present: readonly (string | undefined)[],
  ): Promise<void> {
    if (
      mainQuotaIdentityAccessToken === accessToken &&
      mainQuotaAccountId === quotaKey
    )
      return
    const providerIdentityChanged =
      mainBoundAccountIdentity !== undefined &&
      accountIdentity !== undefined &&
      !savedAccountIs(mainBoundAccountIdentity, accountIdentity, present)
    mainQuotaIdentityAccessToken = accessToken
    mainQuotaAccountId = quotaKey
    quotaManager.setMainQuotaAccountIdentity(
      quotaKey,
      true,
      providerIdentityChanged,
    )
  }

  async function resolveMainQuotaAccountIdentity(
    accessToken: string,
    _model?: string,
    credentialAccountIdentity?: string,
    credentialRecordVersion?: number,
  ): Promise<MainQuotaIdentityResolution> {
    const resolutionKey = accessToken
    const inFlight = mainQuotaIdentityResolutions.get(resolutionKey)
    if (inFlight) {
      const resolved = await inFlight.promise
      return credentialRecordVersion === inFlight.recordVersion
        ? resolved
        : { ...resolved, stale: true }
    }

    const resolution = (async () => {
      const resolutionGeneration = ++mainQuotaIdentityResolutionGeneration
      const mainSlotQuotaKey = mainAccountId

      const currentSnapshot = await nativeAccounts.read()
      const currentStorage = currentSnapshot.policyStorage
      const nativePrimaryIdentity = currentSnapshot.accounts.find(
        (account) => account.id === 'main',
      )?.accountIdentity
      const claimedAccountIdentity =
        credentialAccountIdentity ?? nativePrimaryIdentity
      const scopedCustodyActive = currentSnapshot.mode === 'claustrum'
      // A scoped receipt may only bind quota to the account it was served
      // for. If the roster primary or the custody mode changed after the
      // receipt was issued, the receipt's quota must not land on the new
      // account: fail closed without touching the global main identity.
      if (
        (credentialAccountIdentity !== undefined &&
          (nativePrimaryIdentity === undefined ||
            !sameAccount(credentialAccountIdentity, nativePrimaryIdentity))) ||
        (scopedCustodyActive && credentialAccountIdentity === undefined)
      ) {
        return {
          quotaKey: undefined,
          accountIdentity: undefined,
          generation: quotaManager.getMainQuotaIdentityGeneration(),
          stale: true,
          state: 'on-identity-mismatch' as const,
        }
      }
      // Scoped custody binds main runtime state to the roster's primary
      // account id: core's state fence drops any main quota keyed otherwise,
      // so a slot-keyed quota would never persist. Outside scoped custody,
      // non-oat adapters keep their local slot for quota fencing; it is not a
      // provider identity and must never reach a provider-facing field.
      const quotaKey = nativePrimaryIdentity ?? mainSlotQuotaKey
      const persistedAccountIdentity =
        currentStorage?.main?.profile?.accountIdentity ??
        currentStorage?.main?.profile?.providerAccountUuid
      const accountIdentity = credentialAccountIdentity
        ? claimedAccountIdentity
        : accessToken.startsWith('sk-ant-oat')
          ? (claimedAccountIdentity ?? persistedAccountIdentity)
          : undefined
      const state: CustodyStatusState =
        getClaustrumMode(currentStorage) !== 'claustrum'
          ? 'na'
          : persistedAccountIdentity === undefined ||
              claimedAccountIdentity === undefined
            ? 'unknown-identity'
            : persistedAccountIdentity !== claimedAccountIdentity
              ? 'on-identity-mismatch'
              : 'on-vault-served'
      if (resolutionGeneration !== mainQuotaIdentityResolutionGeneration) {
        const identityChanged =
          mainQuotaIdentityAccessToken !== accessToken ||
          mainQuotaAccountId !== quotaKey
        return {
          quotaKey,
          accountIdentity,
          generation: quotaManager.getMainQuotaIdentityGeneration(),
          stale: identityChanged,
          state,
        }
      }
      await reconcileMainQuotaAccountIdentity(
        accessToken,
        quotaKey,
        accountIdentity,
        currentSnapshot.accounts.map((account) => account.accountIdentity),
      )
      if (
        accessToken.startsWith('sk-ant-oat') &&
        accountIdentity === undefined
      ) {
        quotaManager.clearMain()
      }
      mainBoundAccountIdentity = accountIdentity
      if (accessToken.startsWith('sk-ant-oat')) {
        mainServedAccessToken = accessToken
      }
      return {
        quotaKey,
        accountIdentity,
        generation: quotaManager.getMainQuotaIdentityGeneration(),
        stale: false,
        state,
      }
    })()
    mainQuotaIdentityResolutions.set(resolutionKey, {
      promise: resolution,
      recordVersion: credentialRecordVersion,
    })
    try {
      return await resolution
    } finally {
      if (
        mainQuotaIdentityResolutions.get(resolutionKey)?.promise === resolution
      ) {
        mainQuotaIdentityResolutions.delete(resolutionKey)
      }
    }
  }

  // Profiles fetched by this plugin instance, keyed by route and account
  // identity. A failed network request is not repeated for that account this
  // boot, and a fetched profile is reused until it goes stale, even if saving
  // it is slow or fails. Expired pending attempts and pre-request refusals
  // can retry.
  interface ProfileHydration {
    /** The sidebar route whose credentials produced this profile. */
    accountId: string
    /** Settles when the profile response arrives or the attempt fails, never on the save. */
    fetched: Promise<void>
    /**
     * The display bound the attempt started under. Once it has expired, a
     * later display does not wait on the same attempt again.
     */
    deadline?: AbortSignal
    /** True once the profile response arrived or the attempt failed. */
    settled?: boolean
    /** A dispatched request rejected; suppress repeats for that account this boot. */
    failed?: boolean
    /** Storage row and login epoch; identity discovery and token refresh leave these unchanged. */
    lineage?: string
    profile?: OAuthAccountProfile
    persistence?: 'pending' | 'saved' | 'refused' | 'failed'
    isCurrent?: () => Promise<boolean>
  }
  const profileHydrations = new Map<string, ProfileHydration>()
  // A completed fresh check prevents repeat requests for the same account,
  // even when a new login invalidates the credentials used by that check.
  // Keep this suppression separate from the attempt's displayable profile.
  const checkedProfiles = new Map<string, OAuthAccountProfile>()
  // Saving a fetched profile continues after the display has used it. Dispose
  // aborts unfinished profile requests and waits for these saves, so an
  // instance never leaves a metadata write running after it is torn down.
  const profilePublications = new Set<Promise<unknown>>()
  const profileHydrationShutdown = new AbortController()
  let bootProfileHydrationStarted = false

  function profileHydrationKey(id: string, accountIdentity?: string) {
    return JSON.stringify([id, accountIdentity ?? null])
  }

  function profileHydrationLineage(account: NativeAccountView) {
    const binding = account.binding
    if (account.source !== 'local' || !binding) return undefined
    return JSON.stringify([
      binding.storageId,
      binding.rowId,
      binding.credentialEpoch,
    ])
  }

  function canIdentifyProfileHydration(
    hydration: ProfileHydration,
    account: NativeAccountView,
  ) {
    // Learning an identity leaves the storage row and login epoch unchanged;
    // a replacement login changes the epoch. Only a matching row and epoch
    // link an initially unidentified request to the now-identified account.
    // Vault routes already have an identity before requesting a profile.
    return (
      hydration.lineage !== undefined &&
      hydration.lineage === profileHydrationLineage(account) &&
      (!hydration.profile ||
        hydration.profile.accountIdentity === account.accountIdentity)
    )
  }

  /** A fetched tier requires current credentials; a storage failure alone does not hide it. */
  async function displayableProfile(
    hydration: ProfileHydration | undefined,
    now: number,
  ) {
    if (
      !hydration?.profile ||
      !oauthProfileIsFresh(hydration.profile, now) ||
      !(await hydration.isCurrent?.())
    )
      return undefined
    return hydration.persistence === 'refused' ? undefined : hydration.profile
  }

  function failedProfileHydrationsForStorage(storage: AccountStorage | null) {
    if (!storage) return []
    const displayedAccounts = new Set([
      ...(storage.main ? ['main'] : []),
      ...(storage.accounts ?? [])
        .filter(
          (account) =>
            isOAuthAccount(account) &&
            (account.enabled !== false ||
              Boolean(account.claustrumScopedCredentialId)),
        )
        .map((account) => account.id),
    ])
    return [...new Set(profileHydrations.values())].filter(
      (hydration) =>
        hydration.persistence === 'failed' &&
        hydration.profile !== undefined &&
        displayedAccounts.has(hydration.accountId),
    )
  }

  async function overlayCurrentHydratedProfile(
    storage: AccountStorage,
    hydration: ProfileHydration,
    current: Awaited<ReturnType<typeof nativeAccounts.read>>,
    profile: OAuthAccountProfile,
  ) {
    // A failed save may still supply a sidebar tier, but only if the reloaded
    // account has the same identity and current credentials that fetched it.
    // Local accounts also match their pool row and credential epoch; vault
    // accounts are checked against their current record version.
    const accountId = hydration.accountId
    const account = current.accounts.find(
      (candidate) => candidate.id === accountId,
    )
    const sameLineage =
      account?.source === 'local'
        ? canIdentifyProfileHydration(hydration, account)
        : account?.source === 'vault' &&
          account.accountIdentity === profile.accountIdentity
    if (
      account?.type !== 'oauth' ||
      !nativeAccountCanServe(account) ||
      account.accountIdentity !== profile.accountIdentity ||
      !sameLineage ||
      (await displayableProfile(hydration, Date.now())) !== profile
    )
      return storage

    if (accountId === 'main')
      return storage.main
        ? { ...storage, main: { ...storage.main, profile } }
        : storage
    const stored = storage.accounts?.find(
      (candidate) => candidate.id === accountId,
    )
    if (!stored || !isOAuthAccount(stored)) return storage
    return {
      ...storage,
      accounts: storage.accounts.map((candidate) =>
        candidate.id === accountId && isOAuthAccount(candidate)
          ? { ...candidate, profile }
          : candidate,
      ),
    }
  }

  async function overlayFailedHydratedProfiles(
    storage: AccountStorage | null,
    currentSnapshot?: Awaited<ReturnType<typeof nativeAccounts.read>>,
    candidates = failedProfileHydrationsForStorage(storage),
  ) {
    if (!storage || candidates.length === 0) return storage

    const displayable: Array<{
      hydration: ProfileHydration
      profile: OAuthAccountProfile
    }> = []
    for (const hydration of candidates) {
      const profile = await displayableProfile(hydration, Date.now())
      if (profile) displayable.push({ hydration, profile })
    }
    if (!displayable.length) return storage

    const current = currentSnapshot ?? (await nativeAccounts.read())
    let displayStorage = storage
    for (const candidate of displayable)
      displayStorage = await overlayCurrentHydratedProfile(
        displayStorage,
        candidate.hydration,
        current,
        candidate.profile,
      )
    return displayStorage
  }

  function startProfileHydration(
    account: NativeAccountView,
    key: string,
    signal?: AbortSignal,
  ): ProfileHydration {
    assertNativeEnvironment()
    let requested = false
    const transport: typeof fetch = Object.assign(
      (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        requested = true
        return profileFetch(input, init)
      },
      { preconnect: profileFetch.preconnect },
    )
    const hydration: ProfileHydration = {
      accountId: account.id,
      fetched: Promise.resolve(),
      lineage: profileHydrationLineage(account),
      ...(signal && { deadline: signal }),
    }
    hydration.fetched = nativeAccounts
      .fetchProfileForDisplay(
        account.id,
        transport,
        AbortSignal.any([
          profileHydrationShutdown.signal,
          ...(signal ? [signal] : []),
        ]),
      )
      .then(
        ({ profile, persisted, isCurrent }) => {
          hydration.settled = true
          if (profile.accountIdentity !== undefined)
            checkedProfiles.set(
              profileHydrationKey(account.id, profile.accountIdentity),
              profile,
            )
          // Keep a profile only for the account it was read for. A route
          // whose identity was not yet known accepts the identity this read
          // reports; the display checks it against the route again later.
          if (
            account.accountIdentity === undefined ||
            profile.accountIdentity === account.accountIdentity
          ) {
            hydration.profile = profile
            hydration.isCurrent = isCurrent
            hydration.persistence = 'pending'
          }
          const saving = persisted.then(async (outcome) => {
            hydration.persistence = outcome
            if (outcome === 'failed')
              logger.warn('quota', 'failed to persist account profile', {
                account: account.id,
              })
            else if (outcome === 'refused')
              logger.debug('quota', 'refused account profile publication', {
                account: account.id,
              })
            if (
              (outcome === 'saved' || outcome === 'failed') &&
              !profileHydrationShutdown.signal.aborted
            ) {
              const displayableFailure =
                outcome === 'failed' &&
                (await displayableProfile(hydration, Date.now()))
              if (outcome === 'saved' || displayableFailure) {
                // Refresh after saving a profile or after a current fetched
                // profile's save fails so the sidebar can include its tier.
                try {
                  const current = await nativeAccounts.read()
                  if (!profileHydrationShutdown.signal.aborted)
                    await writeSidebarState(
                      current.policyStorage,
                      {
                        ...lastSidebarRouting,
                        routingAuthoritative: false,
                      },
                      current,
                    )
                } catch {
                  logger.debug(
                    'quota',
                    'failed to publish account profile to sidebar',
                    {
                      account: account.id,
                    },
                  )
                }
              }
            }
          })
          profilePublications.add(saving)
          void saving.then(() => profilePublications.delete(saving))
        },
        (error: unknown) => {
          hydration.settled = true
          hydration.failed = requested
          logger.debug('quota', 'failed to hydrate account profile', {
            account: account.id,
            ...errorSummary(error),
          })
          if (!requested && profileHydrations.get(key) === hydration)
            profileHydrations.delete(key)
        },
      )
    profilePublications.add(hydration.fetched)
    void hydration.fetched.then(() =>
      profilePublications.delete(hydration.fetched),
    )
    return hydration
  }

  /**
   * Wait for an attempt's profile response, but no longer than this display's
   * `signal` or the bound the attempt itself started under.
   */
  function waitForProfile(
    hydration: ProfileHydration,
    signal?: AbortSignal,
  ): Promise<void> {
    const bounds = [signal, hydration.deadline].filter(
      (bound): bound is AbortSignal => bound !== undefined,
    )
    if (!bounds.length) return hydration.fetched
    const bound = AbortSignal.any(bounds)
    if (bound.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const finish = () => {
        bound.removeEventListener('abort', finish)
        resolve()
      }
      bound.addEventListener('abort', finish, { once: true })
      void hydration.fetched.then(finish)
    })
  }

  function storedProfileIsFresh(account: NativeAccountView, now: number) {
    return (
      oauthProfileIsFresh(account.profile, now) &&
      oauthProfileMatchesIdentity(account.profile, account.accountIdentity)
    )
  }

  /**
   * Read native account metadata for the account and quota displays, first
   * fetching missing or stale OAuth profiles. Waiting stops when `signal`
   * aborts; a failed fetch or a refused save leaves the stored profile in
   * place, and the display never waits for a fetched profile to be saved.
   */
  async function readNativeSnapshotForDisplay(
    signal?: AbortSignal,
  ): Promise<NativeAccountSnapshot> {
    const snapshot = await nativeAccounts.read()
    if (process.env.OPENCODE_ANTHROPIC_AUTH_DISABLE_PROFILE_HYDRATION === '1')
      return snapshot
    const now = Date.now()
    const waits: Promise<void>[] = []
    // Attempts made for routes whose account identity was not yet known.
    const unidentified = new Map<string, ProfileHydration>()
    for (const account of snapshot.accounts) {
      if (
        account.type !== 'oauth' ||
        !nativeAccountCanServe(account) ||
        storedProfileIsFresh(account, now)
      )
        continue
      const key = profileHydrationKey(account.id, account.accountIdentity)
      let hydration = profileHydrations.get(key)
      if (
        hydration &&
        account.accountIdentity === undefined &&
        (hydration.lineage === undefined ||
          hydration.lineage !== profileHydrationLineage(account))
      )
        hydration = undefined
      if (!hydration && account.accountIdentity !== undefined) {
        // A profile attempt for a route whose account was not yet known
        // first authorizes the route, and that records the account identity.
        // A display that starts while such an attempt is still in flight
        // therefore sees the route as identified. Join only if the same
        // storage row and login epoch remain, not just the same route ID.
        const earlier = profileHydrations.get(profileHydrationKey(account.id))
        if (earlier && canIdentifyProfileHydration(earlier, account)) {
          hydration = earlier
          unidentified.set(account.id, earlier)
        }
      }
      if (hydration?.failed) continue
      if (!hydration && oauthProfileIsFresh(checkedProfiles.get(key), now))
        continue
      if (
        !hydration ||
        (!hydration.profile &&
          (hydration.deadline?.aborted || hydration.settled)) ||
        (hydration.profile && !oauthProfileIsFresh(hydration.profile, now))
      ) {
        if (signal?.aborted || profileHydrationShutdown.signal.aborted) continue
        hydration = startProfileHydration(account, key, signal)
        profileHydrations.set(key, hydration)
      }
      if (account.accountIdentity === undefined)
        unidentified.set(account.id, hydration)
      waits.push(waitForProfile(hydration, signal))
    }
    if (!waits.length) return snapshot
    await Promise.all(waits)
    // An account can be replaced or signed in again while profiles load.
    // Reread the accounts and attach each fetched profile only to the route
    // that still has the identity the profile was read for.
    const current = await nativeAccounts.read()
    const later = Date.now()
    for (const account of current.accounts) {
      if (account.type !== 'oauth' || !nativeAccountCanServe(account)) continue
      const key = profileHydrationKey(account.id, account.accountIdentity)
      // Authorizing a route records its account identity, so a route that
      // was unidentified when its attempt began is usually identified now.
      // File the attempt under the identified route as well; otherwise the
      // next display would repeat the request or miss the profile.
      const earlier = unidentified.get(account.id)
      if (
        earlier &&
        account.accountIdentity !== undefined &&
        !profileHydrations.has(key) &&
        canIdentifyProfileHydration(earlier, account)
      )
        profileHydrations.set(key, earlier)
      if (storedProfileIsFresh(account, later)) continue
      const profile = await displayableProfile(
        profileHydrations.get(key),
        later,
      )
      if (!profile || profile.accountIdentity !== account.accountIdentity)
        continue
      account.profile = profile
      if (account.id === 'main') {
        if (current.policyStorage.main)
          current.policyStorage.main.profile = profile
      } else {
        for (const stored of current.policyStorage.accounts)
          if (stored.id === account.id && isOAuthAccount(stored))
            stored.profile = profile
      }
    }
    return current
  }

  async function readNativeSnapshotForMenu(): Promise<NativeAccountSnapshot> {
    const deadline = new AbortController()
    const timer = runtimeTimers.setTimeout(() => {
      deadline.abort(
        new DOMException('The operation timed out.', 'TimeoutError'),
      )
    }, 3_000)
    timer.unref?.()
    try {
      return await readNativeSnapshotForDisplay(deadline.signal)
    } finally {
      runtimeTimers.clearTimeout(timer)
    }
  }

  async function ensureProfilesForQuotaDisplay(
    storage: AccountStorage,
    _mainAccessToken?: string,
    signal?: AbortSignal,
    _mainAccountIdentity?: string,
  ): Promise<AccountStorage> {
    if (process.env.OPENCODE_ANTHROPIC_AUTH_DISABLE_PROFILE_HYDRATION === '1')
      return storage
    return (await readNativeSnapshotForDisplay(signal)).policyStorage
  }

  const warnedQuotaNormalizeErrors = new Set<string>()

  async function persistPushedQuota(
    served: ServedQuotaHeaders,
    entry: QuotaEntry,
    previousEntry: QuotaEntry | null | undefined,
  ): Promise<QuotaEntry | null> {
    const snapshot = await nativeAccounts.read()
    const account = snapshot.accounts.find(
      (candidate) => candidate.id === served.accountId,
    )
    if (
      !account ||
      !served.accountIdentity ||
      !account.accountIdentity ||
      !sameAccount(account.accountIdentity, served.accountIdentity)
    )
      return null
    // Publish the reading itself: the store joins it with the saved quota
    // under its lock. Joining a copy captured before the lock could carry
    // that copy's older fields into the save.
    const quota = {
      ...entry.quota,
      accountIdentity: account.accountIdentity,
    }
    const persisted = served.scopedAttempt
      ? await nativeAccounts.vault.publish(
          served.scopedAttempt,
          { quota },
          usagePublications.signal,
        )
      : served.localSubject
        ? await nativeAccounts.publishLocal(
            served.localSubject,
            { quota },
            usagePublications.signal,
          )
        : false
    if (!persisted) {
      if (served.accountId === 'main') {
        if (
          quotaManager.getMain(served.mainQuotaIdentity?.quotaKey) ===
          previousEntry
        )
          quotaManager.clearMain()
      } else if (
        quotaManager.getAllFallbacks().get(served.accountId) === previousEntry
      ) {
        quotaManager.clearFallback(served.accountId)
      }
      logger.debug('quota', 'native quota publication refused', {
        accountId: served.accountId,
      })
      logger.warn('quota', 'Quota publication discarded')
      return null
    }
    // Read the store's merged accepted view, including its queued quota, rather
    // than replaying the pre-submission copy and losing fields already visible.
    const currentSnapshot = await nativeAccounts.read()
    const current = currentSnapshot.accounts.find(
      (candidate) => candidate.id === served.accountId,
    )
    if (
      !current?.quota ||
      !current.accountIdentity ||
      !sameAccount(current.accountIdentity, served.accountIdentity) ||
      current.source !== account.source
    )
      return null
    if (
      served.localSubject &&
      current.binding?.credentialEpoch !==
        served.localSubject.binding.credentialEpoch
    )
      return null
    if (
      served.scopedAttempt &&
      current.credentialId !== served.scopedAttempt.credentialId
    )
      return null
    return {
      ...entry,
      quota: current.quota,
      refreshAfter: getQuotaNextRefreshAt(
        current.quota,
        currentSnapshot.policyStorage,
        entry.checkedAt,
      ),
    }
  }

  function logPersistFailure(error: unknown) {
    logger.warn('quota', 'failed to persist harvested response quota', {
      ...errorSummary(error),
    })
  }

  function warnQuotaNormalizeOnce(error: unknown) {
    const summary = errorSummary(error)
    const shape = `${summary.name}:${summary.code}`
    if (warnedQuotaNormalizeErrors.has(shape)) return
    warnedQuotaNormalizeErrors.add(shape)
    logger.warn('quota', 'failed to normalize response quota headers', {
      ...summary,
    })
  }

  function harvestQuotaHeaders(
    headers: Headers,
    served: ServedQuotaHeaders,
    modelId?: string,
    status?: number,
  ): void {
    try {
      // One clock for both readings of this response, so the confirmed
      // limits and the reported windows compare as one frame.
      const receivedAt = Date.now()
      const confirmed = quotaExhaustionFromHeaders(headers, modelId, receivedAt)
      if (
        !isQuotaBearingHeaderFrame(headers) &&
        Object.keys(confirmed).length === 0
      ) {
        logger.trace('quota', 'skipped non-quota response headers', {
          account: served.accountId,
        })
        return
      }
      const confirmedFrame: OAuthQuotaSnapshot = {
        ...confirmed,
        source: 'headers',
        checkedAt: receivedAt,
        fieldSources: Object.fromEntries(
          (['five_hour', 'seven_day', 'scoped'] as const)
            .filter((key) => confirmed[key])
            .map((key) => [key, 'headers']),
        ),
      }
      const incoming = joinQuota(
        normalizeQuotaHeaders(headers, receivedAt),
        confirmedFrame,
        receivedAt,
      )
      const mainQuotaIdentity =
        served.accountId === 'main' ? served.mainQuotaIdentity : undefined
      if (served.accountId === 'main') {
        if (
          !mainQuotaIdentity ||
          quotaManager.getMainQuotaIdentityGeneration() !==
            mainQuotaIdentity.generation
        ) {
          logger.trace('quota', 'discarded stale main quota headers', {
            boundIdentity: mainQuotaIdentity?.quotaKey,
            currentGeneration: quotaManager.getMainQuotaIdentityGeneration(),
          })
          return
        }
      }
      const previousEntry =
        served.accountId === 'main'
          ? quotaManager.getMain(mainQuotaIdentity?.quotaKey)
          : quotaManager.getAllFallbacks().get(served.accountId)
      const checkedAt = incoming.checkedAt ?? Date.now()
      const lineage = headerRoutingLineage(
        served.localSubject,
        served.scopedAttempt,
      )
      const observation: HeaderRoutingObservation | undefined =
        lineage && served.accountIdentity
          ? {
              lineage,
              accountUuid: served.accountIdentity,
              entry: {
                quota: {
                  ...incoming,
                  accountIdentity: served.accountIdentity,
                },
                checkedAt,
                refreshAfter: checkedAt,
              },
              // With extra usage off, the record of used-up limits holds what
              // a successful reply proves, until a check or the reset ends it.
              // That record needs a reset time in the future, so exhaustion
              // without one is still kept in this observation.
              generalExhausted:
                Boolean(confirmed.five_hour || confirmed.seven_day) &&
                (getUseExtraUsage(headerRoutingPolicyStorage) ||
                  status === undefined ||
                  status < 200 ||
                  status >= 300 ||
                  !usedUpWindowsFromReply(headers, modelId).some(
                    ({ resetAt }) => resetAt > receivedAt,
                  )),
            }
          : undefined
      if (observation) {
        headerRoutingObservations.delete(served.accountId)
        if (
          headerRoutingObservations.size >= HEADER_ROUTING_OBSERVATION_LIMIT
        ) {
          const oldest = headerRoutingObservations.keys().next().value
          if (oldest !== undefined) headerRoutingObservations.delete(oldest)
        }
        headerRoutingObservations.set(served.accountId, observation)
      }
      void (async () => {
        let committed = false
        try {
          let persistedEntry: QuotaEntry | null
          try {
            const publication = persistPushedQuota(
              served,
              { quota: incoming, checkedAt, refreshAfter: checkedAt },
              previousEntry,
            )
            void usagePublications.observe(publication)
            persistedEntry = await publication
          } catch (error) {
            if (
              usagePublications.signal.aborted &&
              error === usagePublications.signal.reason
            )
              return
            logPersistFailure(error)
            return
          }
          if (persistedEntry === null) return
          if (
            served.accountId === 'main' &&
            quotaManager.getMainQuotaIdentityGeneration() !==
              mainQuotaIdentity?.generation
          )
            return
          // Store acceptance checks that the row still has the observed
          // credential epoch and account identity before updating the cache.
          // The accepted write may still be queued rather than on disk.
          const entry = persistedEntry
          if (
            observation &&
            headerRoutingObservations.get(served.accountId) === observation
          ) {
            observation.entry = entry
            committed = true
          }
          if (served.accountId === 'main')
            quotaManager.setMain(mainQuotaIdentity?.quotaKey, entry)
          else
            quotaManager.setFallback(served.accountId, entry, {
              authLineageId: served.authLineageId,
            })
          void refreshSidebarQuota().catch(() => {})
          logger.debug('quota', 'harvested response quota', {
            account: served.accountId,
            fiveHourPercent: entry.quota.five_hour?.usedPercent,
            sevenDayPercent: entry.quota.seven_day?.usedPercent,
            source: 'headers',
          })
        } finally {
          if (
            !committed &&
            observation &&
            headerRoutingObservations.get(served.accountId) === observation
          ) {
            headerRoutingObservations.delete(served.accountId)
            if (!usagePublications.signal.aborted)
              logger.debug('quota', 'discarded pending response quota', {
                accountId: served.accountId,
              })
          }
        }
      })().catch(logPersistFailure)
      logger.trace('quota', 'response quota awaiting publication', {
        account: served.accountId,
      })
    } catch (error) {
      warnQuotaNormalizeOnce(error)
    }
  }

  let fallbackQuotaRefreshQueue: Promise<void> = Promise.resolve()
  // `purpose` tells the vault runtime whether this sweep is the background
  // tick or a request's admission. That decides how it uses insula (the
  // vault daemon's quota monitor) instead of a usage GET; see
  // NativeVaultQuotaPurpose. Explicit refreshes leave it unset and always
  // poll Anthropic.
  function refreshFallbackQuotas(
    force = false,
    requiredByPolicy = false,
    modelId?: string,
    purpose?: QuotaReadingPurpose,
    includeUsedUp = false,
  ) {
    // Startup and request preflight can both observe missing quota before
    // either poll finishes. Serialize the read/check/poll sequence so the
    // next sweep sees the preceding result. Explicit refresh still polls.
    const operation = fallbackQuotaRefreshQueue.then(() =>
      pollFallbackQuotas(
        force,
        requiredByPolicy,
        modelId,
        purpose,
        includeUsedUp,
      ),
    )
    fallbackQuotaRefreshQueue = operation.then(
      () => {},
      () => {},
    )
    return operation
  }
  async function pollFallbackQuotas(
    force: boolean,
    requiredByPolicy: boolean,
    modelId?: string,
    purpose?: QuotaReadingPurpose,
    includeUsedUp = false,
  ) {
    const snapshot = await nativeAccounts.read()
    const unavailable = new Set<string>()
    if (
      !force &&
      !requiredByPolicy &&
      !readThreeWayBoolean(snapshot.policyStorage.quota?.enabled, true)
    )
      return unavailable
    for (const account of snapshot.accounts) {
      if (account.id === 'main' || account.type !== 'oauth') continue
      if (!nativeAccountCanServe(account)) {
        if (requiredByPolicy) unavailable.add(account.id)
        continue
      }
      if (
        !force &&
        getQuotaNextRefreshAt(
          account.quota,
          snapshot.policyStorage,
          quotaSnapshotCheckedAt(account.quota),
        ) > Date.now() &&
        (!modelId ||
          stickyQuotaAdmissionIsFresh(
            account.quota,
            snapshot.policyStorage,
            Date.now(),
            modelId,
          ))
      )
        continue
      // The check of a used-up login ran before or runs beside this request.
      if (
        purpose === 'admission' &&
        !includeUsedUp &&
        includedBlocker(account, snapshot.policyStorage, modelId)
      )
        continue
      try {
        const reading = await quotaManager.refreshFallback(
          account.id,
          '',
          snapshot.policyStorage.accounts.find(
            (candidate) =>
              candidate.id === account.id && isOAuthAccount(candidate),
          ) as OAuthAccount | undefined,
          force ? undefined : purpose,
        )
        if (!reading) {
          unavailable.add(account.id)
          logger.debug(
            'quota',
            'fallback quota preflight returned no reading',
            { accountId: account.id, requiredByPolicy },
          )
        }
      } catch (error) {
        // A local account that another writer is still saving is the account
        // routing chose: fail the request retryably instead of routing it
        // past that account.
        if (requiredByPolicy && isNativeTransientAccountError(error))
          throw error
        // A refused account read need not persist a quota error. Keep that
        // missing reading visible to admission without poisoning token state.
        unavailable.add(account.id)
        logFallbackQuotaPreflightWarning(account.id, requiredByPolicy, error)
      }
    }
    // Poll readings are visible in memory; publication and sidebar I/O must
    // not delay the active request's route.
    void refreshSidebarQuota().catch(() => {})
    return unavailable
  }
  function fallbackQuotaAllowsRouting(
    account: OAuthAccount,
    quota: OAuthQuotaSnapshot | undefined,
    storage: AccountStorage | null,
    modelId?: string,
  ) {
    return (
      quotaSnapshotPassesPolicy(quota, storage) &&
      quotaSnapshotPassesModelScope(quota, modelId, storage) &&
      (!isKillswitchEnabled(storage) ||
        killswitchPassesPolicy(quota, storage, account.id, modelId))
    )
  }
  const fallbackManager = {
    refreshQuotaForDueAccounts: async () => {
      await refreshFallbackQuotas()
    },
    refreshQuotaForAllAccounts: async (_options?: { force?: boolean }) => {
      await refreshFallbackQuotas(true)
    },
    refreshAccount: async (
      account: OAuthAccount,
      _storage: AccountStorage,
      options?: { force?: boolean },
    ) => {
      const credential = await authorizeOAuth(
        account.id,
        undefined,
        options?.force ? account.access : undefined,
      )
      return {
        ...account,
        access: credential.accessToken,
        expires: credential.expires,
      }
    },
    refreshAccountQuota: async (
      account: OAuthAccount,
      _storage: AccountStorage,
    ) => {
      assertNativeEnvironment()
      const quota = await nativeAccounts.fetchQuota(account.id)
      return { account: { ...account, quota }, fetched: true }
    },
    getUsableFallbackAccounts: async (
      storage: AccountStorage | null | undefined,
      options?: {
        modelId?: string
        credentialUnavailable?: Set<string>
        skipProviderBlocked?: (
          account: OAuthAccount,
          quota: OAuthQuotaSnapshot | undefined,
        ) => boolean
      },
    ) => {
      storage = storage ?? null
      const usable: OAuthAccount[] = []
      const currentAccounts = storage?.accounts.some(
        (account) =>
          isOAuthAccount(account) && headerRoutingObservations.has(account.id),
      )
        ? (await nativeAccounts.read()).accounts
        : []
      for (const account of storage?.accounts ?? []) {
        if (!isOAuthAccount(account) || !nativeAccountCanServe(account))
          continue
        const currentAccount = currentAccounts.find(
          (view) => view.id === account.id,
        )
        const committedQuota =
          quotaManager.getFallback(
            account.id,
            currentAccount?.binding
              ? {
                  authLineageId: localMessageThreadCredential(
                    currentAccount.binding,
                  ),
                }
              : account,
          )?.quota ??
          currentAccount?.quota ??
          account.quota
        const quota =
          currentAccount && storage
            ? routingAccountQuota(
                { ...currentAccount, quota: committedQuota },
                storage,
              )
            : committedQuota
        if (
          options?.skipProviderBlocked?.(account, quota) ||
          !fallbackQuotaAllowsRouting(account, quota, storage, options?.modelId)
        )
          continue
        if (isScopedCustodyActive(storage)) {
          // Collect vault candidates using roster and quota metadata only.
          // Authorize them at dispatch, outside the local-account catch below,
          // so vault access and integrity failures reject the request instead
          // of silently removing a candidate.
          if (isFallbackAccountVaultServed(account.id, storage))
            usable.push(account)
          continue
        }
        try {
          const credential = await authorizeOAuth(
            account.id,
            undefined,
            undefined,
            options?.modelId,
          )
          usable.push({
            ...account,
            access: credential.accessToken,
            expires: credential.expires,
          })
        } catch (error) {
          // A fallback that another writer is still saving cannot be skipped:
          // skipping it would send this request through a different account.
          if (isNativeTransientAccountError(error)) throw error
          if (
            isAdvisedCredentialFailure(error) &&
            !(error instanceof NativeModelPolicyError)
          )
            options?.credentialUnavailable?.add(account.id)
          // Do not use credentials that failed authorization. A failed or
          // missing quota reading also cannot prove the account's general
          // limits are exhausted and therefore cannot permit paid fallback.
        }
      }
      return usable
    },
  }
  async function refreshNativeFallbacks() {
    assertNativeEnvironment()
    const snapshot = await nativeAccounts.read()
    if (
      snapshot.mode === 'local' &&
      snapshot.policyStorage.refresh?.enabled !== false
    ) {
      for (const account of snapshot.accounts) {
        if (
          account.id === 'main' ||
          account.type !== 'oauth' ||
          !nativeAccountCanServe(account)
        )
          continue
        try {
          const credential = await authorizeOAuth(account.id)
          // Proactive refresh must honor an existing account backoff even when
          // the still-valid access token enters the refresh-before-expiry window.
          if (
            refreshBackoffActive(
              account.lastRefreshError,
              account.accountIdentity,
              Date.now(),
              undefined,
            )
          )
            continue
          if (
            credential.localSource !== 'rotated' &&
            credential.localSource !== 'adopted' &&
            (!credential.expires ||
              credential.expires - Date.now() <=
                mainRefreshBeforeExpiryMs(snapshot.policyStorage))
          ) {
            await authorizeOAuth(
              account.id,
              undefined,
              undefined,
              undefined,
              'refresh',
            )
          }
        } catch {
          // The runtime records whether refresh failed temporarily or the
          // provider rejected the refresh token with invalid_grant. A subsequent
          // quota poll cannot repair that rejected token or clear its error.
        }
      }
    }
    await refreshFallbackQuotas(false, false, undefined, 'background')
  }
  const canStartNativeServices =
    initialStorage !== null && process.env.OPENCODE_AUTH_CONTENT === undefined
  let knownVaultFallbacks = new Set<string>()
  async function refreshDiscoveredVaultFallbacks() {
    const snapshot = await nativeAccounts.read()
    const current = new Set(
      snapshot.accounts
        .filter(
          (account) =>
            account.id !== 'main' &&
            account.source === 'vault' &&
            account.type === 'oauth' &&
            nativeAccountCanServe(account),
        )
        .map((account) => account.id),
    )
    const discovered = [...current].some((id) => !knownVaultFallbacks.has(id))
    knownVaultFallbacks = current
    // Discovery and request preflight share the due sweep, so an arriving
    // account gets its first reading without duplicating an in-flight poll.
    if (discovered)
      await refreshFallbackQuotas(false, false, undefined, 'background')
    await refreshSidebarQuota()
  }
  const vaultWatch =
    canStartNativeServices && isScopedCustodyActive(initialStorage)
      ? nativeAccounts.vault.watch({
          intervalMs: runtimeOverrides.scopedRosterPollIntervalMs ?? 2000,
          shouldRefresh: () => process.env.OPENCODE_AUTH_CONTENT === undefined,
          onRefresh: refreshDiscoveredVaultFallbacks,
          setInterval: runtimeTimers.setInterval,
          clearInterval: runtimeTimers.clearInterval,
        })
      : undefined
  const fallbackRefreshReady = canStartNativeServices
    ? (vaultWatch
        ? vaultWatch.ready.then(() => refreshNativeFallbacks())
        : refreshNativeFallbacks()
      ).catch(() => {})
    : Promise.resolve()
  const fallbackRefreshTimer = canStartNativeServices
    ? runtimeTimers.setInterval(() => {
        void refreshNativeFallbacks().catch(() => {})
      }, FALLBACK_BACKGROUND_TICK_MS +
        jitterMs(MAIN_AUTH_REFRESH_TICK_JITTER_MS))
    : null
  fallbackRefreshTimer?.unref?.()
  const fallbackCustodyStateFor = (
    accountId: string,
    storage: AccountStorage | null,
  ): Exclude<CustodyStatusState, 'na'> => {
    const state = custodyStateFor({ id: accountId, role: 'fallback' }, storage)
    return state === 'na' ? 'off' : state
  }
  const cacheDiagnosticsTracker = new CacheDiagnosticsTracker()
  const cacheDiagnosticsBetaTracker = new CacheDiagnosticsBetaTracker()
  type CacheDiagnosticsResponse = {
    request?: CacheDiagnosticsRequestContext
    trackSessionId?: string
    source: CacheDiagnosticsSource
    accountId: string
    synthetic: boolean
    betaInfo: Promise<Awaited<
      ReturnType<typeof getCacheDiagnosticsBetas>
    > | null>
    requestedModel?: string
    dump: DumpHandle | null
    status: number
    streaming: boolean
    dumpWrite: Promise<void>
    dumpObserver?: ReturnType<typeof createDumpResponseObserver>
    messageStart?: Record<string, unknown>
    // Response inspection copies this metadata when it replaces the Response.
    toolNameMap?: ToolNameMap
    failThread?: () => void
  }
  const cacheDiagnosticsResponses = new WeakMap<
    Response,
    CacheDiagnosticsResponse
  >()
  const cacheReportDeliveries = new WeakMap<
    PerfTrace,
    {
      handedOff: boolean
      touches: Array<{
        sessionId: string
        at: number
        ttlMs: number
        signal?: AbortSignal | null
      }>
    }
  >()
  function cacheReportDelivery(trace: PerfTrace) {
    let state = cacheReportDeliveries.get(trace)
    if (!state) {
      state = { handedOff: false, touches: [] }
      cacheReportDeliveries.set(trace, state)
    }
    return state
  }
  function deliverCacheReports(trace: PerfTrace) {
    const state = cacheReportDelivery(trace)
    state.handedOff = true
    for (const { sessionId, signal, ...touch } of state.touches.splice(0))
      if (!signal?.aborted)
        reportSessionCacheTouch(sessionId, { ...touch, source: 'response' })
  }

  async function observeCacheDiagnosticsMessage(
    input: CacheDiagnosticsResponse,
    message: unknown,
    receivedAt: number,
  ) {
    if (!input.request) return
    const messageId = cacheDiagnosticsMessageId(message)
    // The next request needs the provider ID even when usage is incomplete or
    // the optional diagnostics log is still waiting for its beta hash.
    if (
      messageId &&
      input.trackSessionId &&
      !input.synthetic &&
      input.status >= 200 &&
      input.status < 300
    )
      cacheDiagnosticsTracker.capture(
        input.trackSessionId,
        messageId,
        receivedAt,
      )
    try {
      const betaInfo = await input.betaInfo
      if (!betaInfo) return
      const observed = buildCacheDiagnosticsRecord({
        request: input.request,
        source: input.source,
        accountId: input.accountId,
        synthetic: input.synthetic,
        betasHash: betaInfo.betasHash,
        requestedModel: input.requestedModel,
        onWarning: (message) => logger.warn('cache-diagnostics', message),
        message,
        receivedAt,
      })
      if (!observed.record || !observed.messageId) {
        logger.debug('cache-diagnostics', 'skipped invalid response envelope', {
          status: input.status,
        })
        return
      }
      logger.debug(
        'cache-diagnostics',
        formatCacheDiagnosticsLogLine(observed.record),
      )
      const betaLine = cacheDiagnosticsBetaTracker.capture(
        betaInfo.betasHash,
        betaInfo.betas,
      )
      if (betaLine) logger.debug('cache-diagnostics', betaLine)
      if (observed.canary) {
        logger.warn(
          'cache-diagnostics',
          'short-gap previous_message_not_found',
          {
            message_id: observed.canary.messageId,
            previous_message_id: observed.canary.previousMessageId,
          },
        )
      }
    } catch (error) {
      logger.debug('cache-diagnostics', 'response observation failed', {
        status: input.status,
        ...errorSummary(error),
      })
    }
  }

  function observeCacheDiagnosticsResponse(
    response: Response,
    message: unknown,
    complete = true,
  ) {
    const context = cacheDiagnosticsResponses.get(response)
    if (!context) return
    if (
      message &&
      typeof message === 'object' &&
      !Array.isArray(message) &&
      !complete
    ) {
      context.messageStart = message as Record<string, unknown>
    }
    context.dumpWrite = context.dumpWrite
      .then(() =>
        dumpResponseArtifact(context.dump, {
          status: context.status,
          message,
          complete,
          reply_text_edges: complete
            ? context.dumpObserver?.replyTextEdges()
            : undefined,
        }),
      )
      .catch(() => {})
    void observeCacheDiagnosticsMessage(context, message, Date.now())
  }

  function observeCacheDiagnosticsDelta(
    response: Response,
    delta: { usage?: Record<string, unknown>; stopReason?: string },
  ) {
    const context = cacheDiagnosticsResponses.get(response)
    if (!context) return
    const start = context.messageStart ?? {}
    const startUsage =
      start.usage &&
      typeof start.usage === 'object' &&
      !Array.isArray(start.usage)
        ? (start.usage as Record<string, unknown>)
        : {}
    const message = {
      ...start,
      ...(delta.usage ? { usage: { ...startUsage, ...delta.usage } } : {}),
      ...(delta.stopReason ? { stop_reason: delta.stopReason } : {}),
    }
    context.dumpWrite = context.dumpWrite
      .then(() =>
        dumpResponseArtifact(context.dump, {
          status: context.status,
          message,
          complete: true,
          reply_text_edges: context.dumpObserver?.replyTextEdges(),
        }),
      )
      .catch(() => {})
  }

  function attachCacheDiagnosticsResponse(
    response: Response,
    input: Omit<CacheDiagnosticsResponse, 'dumpWrite'>,
  ) {
    const dumpWrite = Promise.resolve(
      dumpResponseArtifact(input.dump, {
        status: input.status,
        message: null,
        complete: false,
      }),
    ).catch(() => {})
    cacheDiagnosticsResponses.set(response, { ...input, dumpWrite })
  }

  let latestGetActivation:
    | (() => Promise<{ type: string; active: boolean }>)
    | null = null
  // OpenCode's own reader for this host's Anthropic login, captured from the
  // first auth.loader call. The vault login method prefers it to reading
  // OpenCode's auth file itself.
  let latestHostGetAuth: (() => Promise<unknown>) | null = null

  function isRealHostLogin(value: unknown): boolean {
    return (
      value !== null &&
      typeof value === 'object' &&
      mainCustodyDimension(
        value as Parameters<typeof mainCustodyDimension>[0],
      ) === 'R'
    )
  }

  /** The native placeholder, field for field; a look-alike is a different login. */
  function isExactNativePlaceholder(auth: unknown) {
    const placeholder = custodyTombstoneOAuth('anthropic')
    if (!auth || typeof auth !== 'object') return false
    const value = auth as Record<string, unknown>
    return (
      value.type === placeholder.type &&
      value.access === placeholder.access &&
      value.refresh === placeholder.refresh &&
      value.expires === placeholder.expires
    )
  }

  /**
   * What OpenCode's login store holds for Anthropic: 'absent' or the kind of
   * login. Uses OpenCode's reader when a loader call supplied one; otherwise
   * reads OpenCode's auth file without changing it. Anything that cannot be
   * read or recognized with certainty throws, so callers refuse rather than
   * treat the slot as empty.
   */
  async function hostAnthropicLoginKind(): Promise<
    ReturnType<typeof inspectNativeHostAuthEntry>['kind']
  > {
    if (latestHostGetAuth) {
      // OpenCode's reader returns the Anthropic entry itself; undefined means
      // there is none, while null or a malformed entry is refused.
      const entry = await latestHostGetAuth()
      return inspectNativeHostAuthEntry(
        'opencode',
        entry === undefined ? {} : { anthropic: entry },
      ).kind
    }
    if (process.env.OPENCODE_AUTH_CONTENT !== undefined)
      throw new Error(
        'OpenCode logins cannot be checked while OPENCODE_AUTH_CONTENT is set',
      )
    return readNativeHostAuthKind('opencode', getOpenCodeAuthPath())
  }

  /**
   * The vault login only writes the native placeholder into an empty
   * Anthropic slot, and only while this host is enrolled with the vault.
   */
  async function requireVaultLoginAllowed() {
    if ((await readNativeEnrollmentMode('opencode')) !== 'claustrum')
      throw new Error(
        'This host is not connected to the credential vault; run setup to connect it first',
      )
    if ((await hostAnthropicLoginKind()) !== 'absent')
      throw new Error(
        'OpenCode already holds an Anthropic login; remove it before choosing the vault login',
      )
    if (isVaultHosted()) {
      await nativeAccounts.vault.refresh()
      if ((await readNativeEnrollmentMode('opencode')) !== 'claustrum')
        throw new Error('Vault authority changed; retry the vault login.')
    }
  }
  const claudePlanPrompt = (
    runtimeOverrides.claudePlanWarningOn ?? claudePlanWarningOn
  )()
    ? createClaudePlanPrompt()
    : undefined
  const vaultLoginMethod = {
    label: 'Claude via credential vault',
    type: 'oauth' as const,
    authorize: async () => {
      await requireVaultLoginAllowed()
      return {
        url: '',
        instructions:
          'Claude requests use the credential vault this host is connected to. OpenCode stores only a placeholder, never a credential.',
        method: 'auto' as const,
        callback: async () => {
          // The slot or enrollment may have changed while OpenCode waited.
          await requireVaultLoginAllowed()
          const placeholder = custodyTombstoneOAuth('anthropic')
          return {
            type: 'success' as const,
            access: placeholder.access,
            refresh: placeholder.refresh,
            expires: placeholder.expires,
          }
        },
      }
    },
  }
  /**
   * The user's gateway when `url` is a model request it takes, else
   * undefined: the OAuth destination check then allows only Anthropic.
   */
  function modelGateway(url: string) {
    const gateway = nativeAccounts.getClaudeGateway?.()
    return gateway && claudeGatewayModelUrl(url, gateway) ? gateway : undefined
  }
  const cacheKeepRegistry = new CacheKeepSessionRegistry({
    ...getCacheKeepRegistryDirectories('opencode'),
  })
  let aggregateCacheKeepSessions: ReturnType<
    CacheKeepManager['trackedSessions']
  > = []
  const cacheKeepScopedAttempts = new Map<number, NativeOAuthAuthorization>()
  const roundAccounts = new Map<string, string>()
  const recoveryThinking = new RecoveryThinkingStore()
  const roundNotices = createRefusalRoundNotices()
  const currentWarmGateway = () => nativeAccounts.getClaudeGateway?.()
  const cacheKeepManager: CacheKeepManager = new CacheKeepManager({
    loadStorage: () => loadAccounts(accountStoragePath),
    refusalFallbackMode: readRefusalFallbackMode,
    resolveSettings: (storage, model) =>
      nativeAccounts.resolveSettings?.(storage, model) ?? storage,
    now: runtimeNow,
    peekRoutingAccount: (_target, { sessionId, modelId }) => {
      const snapshot = nativeAccounts.peek?.()
      return peekRoutingAccount({
        snapshot,
        router: snapshot?.routingPath
          ? stickySessionRouters.get(snapshot.routingPath)
          : undefined,
        sessionId,
        modelId: modelId ? remapModelId(modelId) : undefined,
        usedUpAccountIds:
          snapshot &&
          confirmedForegroundRefusals.usedUpAccounts(
            snapshot,
            modelId ? remapModelId(modelId) : undefined,
            runtimeNow(),
          ),
      })
    },
    // Prewarms carry an OAuth bearer: recheck the destination, no redirects.
    // A keep-warm is a model request, so it follows the current gateway.
    fetchForTarget: (_, attempt) =>
      fetchOAuthModel(currentWarmGateway, requestGzipLatch, () =>
        cacheKeepScopedAttempts.get(attempt.id)?.assertBackgroundHandoff?.(),
      ),
    billingRequest: (target, attempt) => {
      const payer = cacheKeepScopedAttempts.get(attempt.id)
      if (!payer) return
      const billing = modelBillingRequest(
        target.policyState?.ownerSessionId ?? target.id,
        target.bodyText,
        {
          accountId: payer.accountIdentity,
          credentialId: payer.credentialId,
          signIn: payer.signIn,
        },
        'keep_warm',
        'subscription_included',
      )
      if (billing)
        return {
          ...billing,
          cache: { ...billing.cache, warming: { on: true } },
        }
    },
    setIntervalImpl: runtimeTimers.setInterval,
    clearIntervalImpl: runtimeTimers.clearInterval,
    reserveWarm: (target, text) => cacheKeepRestart.reserve(target, text),
    settleWarm: (target, text) => cacheKeepRestart.settle(target, text),
    onTargetChanged: (target) => cacheKeepRestart.changed(target),
    onTargetRemoved: (_id, target) => cacheKeepRestart.removed(target),
    onTrackedSessionsChanged: async (sessions) => {
      await cacheKeepRegistry.publish(sessions)
      aggregateCacheKeepSessions = await cacheKeepRegistry.list(sessions)
    },
    onResponseHeaders: ({ bodyText, status, headers, attempt }) => {
      const authorization = cacheKeepScopedAttempts.get(attempt.id)
      if (authorization)
        observeExtraUsageSend(
          authorization,
          parseRequestModel(bodyText),
          status,
          headers,
        )
    },
    onResponse: async ({ target, bodyText, status, receivedAt, attempt }) => {
      const authorization = cacheKeepScopedAttempts.get(attempt.id)
      if (
        status >= 200 &&
        status < 300 &&
        !attempt.signal?.aborted &&
        cacheKeepManager.isCurrentTarget(target)
      )
        sessionCacheActivity.recordPrewarm(
          target.id,
          target.oauthAccountId ?? 'main',
          receivedAt,
          requestCacheLifetimeMs(bodyText),
        )
      if (status === 401 && authorization?.scopedAttempt) {
        await reportVault401(authorization.scopedAttempt, 'direct')
      }
    },
    onComplete: ({ attempt }) => {
      cacheKeepScopedAttempts.delete(attempt.id)
    },
    retryOnUnauthorized: async ({ target, headers, attempt }) => {
      const served = cacheKeepScopedAttempts.get(attempt.id)
      if (!served) return undefined
      let modelId: string | undefined
      try {
        const body = JSON.parse(target.bodyText)
        if (typeof body.model === 'string') modelId = body.model
      } catch {}
      if (
        served.scopedAttempt &&
        !(await prepareVaultRetry(
          served.scopedAttempt,
          'cachekeep',
          attempt.signal,
        ))
      )
        return undefined
      const current = await authorizeOAuth(
        target.oauthAccountId ?? 'main',
        attempt.signal,
        served.scopedAttempt ? undefined : served.accessToken,
        modelId,
        'cachekeep',
      )
      if (
        !accountsAgree(served.accountIdentity, current.accountIdentity) ||
        !warmsSavedLogin(target, current) ||
        Boolean(current.scopedAttempt) !== Boolean(served.scopedAttempt)
      )
        return undefined
      if (
        served.scopedAttempt &&
        (!current.scopedAttempt ||
          current.scopedAttempt.credentialId !==
            served.scopedAttempt.credentialId ||
          current.scopedAttempt.recordVersion <=
            served.scopedAttempt.recordVersion)
      )
        return undefined
      if (!served.scopedAttempt && current.accessToken === served.accessToken)
        return undefined
      const rotatedHeaders = new Headers(headers)
      rotatedHeaders.set('authorization', `Bearer ${current.accessToken}`)
      cacheKeepScopedAttempts.set(attempt.id, current)
      return rotatedHeaders
    },
    prepareHeaders: async (headers, target, attempt, isTargetCurrent) => {
      await cacheKeepRestart.stagger(target, attempt.signal)
      if (!cacheKeepRestart.active() || !isTargetCurrent())
        throw new CacheKeepWarmRefusal('stopped')
      // A remembered URL gets the same destination rule as a live request;
      // refuse it before any credential is authorized for the prewarm.
      if (!isAllowedOAuthDestination(target.url, modelGateway(target.url)))
        return undefined
      const accountId = target.oauthAccountId ?? 'main'
      let modelId: string | undefined
      try {
        const body = JSON.parse(target.bodyText)
        if (typeof body.model === 'string') modelId = body.model
      } catch {}
      const credential = await authorizeOAuth(
        accountId,
        attempt.signal,
        undefined,
        modelId,
        'cachekeep',
      )
      if (
        (target.oauthAccountIdentity &&
          !accountsAgree(
            target.oauthAccountIdentity,
            credential.accountIdentity,
          )) ||
        !warmsSavedLogin(target, credential)
      )
        throw new NativeAccountRefusal('credential-changed')
      const accessToken = credential.accessToken
      cacheKeepScopedAttempts.set(attempt.id, credential)
      try {
        const parsedBody = JSON.parse(target.bodyText) as Record<
          string,
          unknown
        >
        const identity = nativeWireIdentity(credential.accountIdentity)
        headers.delete('anthropic-beta')
        setOAuthHeaders(headers, accessToken, {
          body: parsedBody,
          identity,
          refusalFallbackMode: attempt.refusalFallbackMode,
        })
        headers.set(
          'anthropic-beta',
          mergeAnthropicBetas(headers.get('anthropic-beta'), [
            CACHE_KEEP_EXTENDED_TTL_BETA,
          ]),
        )
        if (parsedBody.speed === 'fast') addFastModeBetaHeader(headers)
      } catch {
        setOAuthHeaders(headers, accessToken)
      }
      const betas = headers.get('anthropic-beta')?.split(',') ?? []
      headers.set(
        'anthropic-beta',
        betas
          .filter((beta) => beta.trim() !== CACHE_DIAGNOSTICS_BETA)
          .join(','),
      )

      const finalCredential = await authorizeOAuth(
        accountId,
        attempt.signal,
        undefined,
        modelId,
        'cachekeep',
      )
      if (
        !accountsAgree(
          credential.accountIdentity,
          finalCredential.accountIdentity,
        ) ||
        !warmsSavedLogin(target, finalCredential) ||
        Boolean(finalCredential.scopedAttempt) !==
          Boolean(credential.scopedAttempt)
      )
        throw new NativeAccountRefusal('credential-changed')
      headers.set('authorization', `Bearer ${finalCredential.accessToken}`)
      cacheKeepScopedAttempts.set(attempt.id, finalCredential)
      return headers
    },
  })
  const cacheKeepRestart = adoptCacheKeepRestart(accountStoragePath, {
    manager: cacheKeepManager,
    read: () => nativeAccounts.read(),
    allowUrl: (url) => isAllowedOAuthDestination(url, modelGateway(url)),
    now: runtimeNow,
  })
  // The same instance plans every request for its sessions and owns their warms.
  const rounds = new RefusalFallbackRoundEngine(
    (event) => {
      roundNotices.observe(event)
      if (event.kind === 'round_ended')
        messageThreads.forget(event.sessionId, 'response_fallback')
      publishRoundNotice(
        event.sessionId,
        event.kind === 'step_served'
          ? undefined
          : refusalRoundNoticeText(event),
      )
    },
    {
      thinkingStore: recoveryThinking,
      cacheKeep: cacheKeepManager,
      now: runtimeNow,
    },
  )
  function forgetRoundAccount(accountId: string) {
    rounds.forgetAccount(accountId)
    for (const [sessionId, account] of roundAccounts)
      if (account === accountId) roundAccounts.delete(sessionId)
  }

  // Prime sends a minimal Haiku request after the account's quota reset to
  // start its next five-hour usage window. One shared manager and an atomic
  // claim file prevent different projects or processes firing for the same reset.

  // OpenCode stores an empty OAuth marker to enable this provider, not a token
  // that can authenticate requests. Prime and CacheKeep must still validate
  // the current local credentials or freshly authorize them through the vault.
  async function getCurrentMainCredential(signal?: AbortSignal): Promise<{
    accessToken: string
    credentialAccountId?: string
    scopedAttempt?: NativeCustodyReceipt
    localSubject?: NativeKnownCredentialSubject
  }> {
    if (!latestGetActivation || !(await latestGetActivation()).active)
      throw new Error('Native main OAuth activation is not available')
    const credential = await authorizeOAuth(
      'main',
      signal,
      undefined,
      undefined,
      'serve',
      undefined,
      undefined,
      undefined,
      { refreshRetry: false },
    )
    return { ...credential, credentialAccountId: credential.accountIdentity }
  }

  async function refreshPrimeMainQuota(): Promise<PrimeRefreshResult> {
    const credential = await getCurrentMainCredential()
    const resolution = await resolveMainQuotaAccountIdentity(
      credential.accessToken,
      undefined,
      credential.credentialAccountId,
    )
    if (resolution.stale && credential.credentialAccountId !== undefined) {
      throw new Error('Main account identity changed before the prime refresh')
    }
    // The quota manager may already know about a cooldown that has not been
    // published to the account snapshot. This is a skipped check, not a failure.
    if (quotaManager.isBackedOff())
      return {
        quota: quotaManager.getMain(mainQuotaAccountId)?.quota ?? {},
        fresh: false,
      }
    // The usage poll independently validates local credentials or obtains vault
    // authorization. Report a 401 against the tokens used for that actual poll,
    // not the tokens obtained above to resolve the main account's identity.
    const result = await quotaManager.refreshMainWithMetadata(
      mainQuotaAccountId,
      credential.accessToken,
    )
    return { quota: result.quota, fresh: result.fetched }
  }

  async function refreshPrimeFallbackQuota(
    accountId: string,
  ): Promise<PrimeRefreshResult> {
    assertNativeEnvironment()
    const storage = await loadAccounts(accountStoragePath)
    const account = storage?.accounts.find(
      (candidate): candidate is OAuthAccount =>
        candidate.id === accountId &&
        nativeAccountCanServe(candidate) &&
        isOAuthAccount(candidate),
    )
    if (!account || !storage) {
      throw new Error(`prime: OAuth account ${accountId} is unavailable`)
    }
    // This poll stores current quota for the account and tokens used to fetch it.
    // Prime uses that reading to decide whether to start the next window;
    // sendPrime sends the minimal Haiku request without repeating this poll.
    const refreshed = await fallbackManager.refreshAccountQuota(
      account,
      storage,
    )

    return {
      quota: refreshed.account.quota ?? {},
      fresh: refreshed.fetched,
    }
  }

  const primePhysicalAttempts = new Map<string, NativeOAuthAuthorization>()
  function evidenceForPrime(
    accountId: string,
    authorization: NativeOAuthAuthorization,
  ) {
    const fence = authorization.scopedAttempt ?? authorization.localSubject
    return fence
      ? primeAccountEvidence(nativeAccounts, accountId, fence)
      : undefined
  }

  async function sendPrime(
    accountId: 'main' | string,
    evidence: PrimeAccountEvidence,
  ): Promise<PrimeSendResult> {
    const start = performance.now()
    let accessToken: string | undefined
    let resolvedModel: string | undefined
    let scopedAttempt: NativeCustodyReceipt | undefined
    // Token sent on the latest Prime network attempt, kept for error redaction.
    let primeSecret = ''
    // Header values of the gateway Prime is sent to, redacted the same way.
    let primeGatewaySecrets: string[] = []
    // The response scope of the latest physical Prime send.
    let physicalScope: ProviderErrorResponseScope | undefined
    const delivery = { dispatched: false }
    const matches = async (authorization: NativeOAuthAuthorization) =>
      primeAccountMatches(
        evidence,
        await evidenceForPrime(accountId, authorization),
      )
    const accountChanged = {
      ok: false,
      reason: 'account-changed',
      error: 'Prime account changed before dispatch',
    } as const
    try {
      // The manager already checked current quota. Validate the account and
      // tokens for this Haiku send without another quota poll. An upstream 401
      // may retry once with newer credentials for the same account.
      if (
        accountId === 'main' &&
        (!latestGetActivation || !(await latestGetActivation()).active)
      )
        throw new Error('Native main OAuth activation is not available')
      // Route through rewriteUrl so the request inherits the canonical
      // ?beta=true query param like every other direct Anthropic call in
      // this codebase. The URL is rendered back to a string here because the
      // surrounding fetch wrapper and test mocks expect a string input.
      // ANTHROPIC_BASE_URL can still move it, so check the destination before
      // any token is authorized for it.
      const primeRequest = rewriteUrl(PRIME_MESSAGES_URL, { baseURL: '' })
      const primeUrl =
        primeRequest.url?.toString() ?? primeRequest.input.toString()
      // Prime is a model request: it follows the user's gateway, if any.
      const primeGateway = nativeAccounts.getClaudeGateway?.()
      primeGatewaySecrets = claudeGatewayHeaderValues(primeGateway)
      requireOAuthDestination(primeUrl, modelGateway(primeUrl))
      const initialAuthorization = await authorizeOAuth(
        accountId,
        undefined,
        undefined,
        CLAUDE_HAIKU_4_5_MODEL_ID,
        'prime',
      )
      if (!(await matches(initialAuthorization))) return accountChanged
      accessToken = initialAuthorization.accessToken
      scopedAttempt = initialAuthorization.scopedAttempt
      resolvedModel = CLAUDE_HAIKU_4_5_MODEL_ID

      if (!accessToken) {
        return { ok: false, error: 'prime: no access token available' }
      }

      const primeBody = buildPrimeRequestBody()
      const identity = nativeWireIdentity(initialAuthorization.accountIdentity)
      const body = await rewriteRequestBody(JSON.stringify(primeBody), {
        identity,
      })
      const headers = new Headers({
        'content-type': 'application/json',
      })
      setOAuthHeaders(headers, accessToken, {
        body: JSON.parse(body),
        identity,
        // Claude Code marks its own quota-check request as auxiliary.
        requestClass: 'auxiliary',
      })
      headers.delete('content-length')
      headers.delete('transfer-encoding')
      const signal = AbortSignal.timeout(30_000)
      const primeInit = { method: 'POST', headers, body, signal }
      let physicalAuthorization = await authorizeOAuth(
        accountId,
        signal,
        undefined,
        resolvedModel,
        'prime',
      )
      if (!(await matches(physicalAuthorization))) return accountChanged
      if (
        !accountsAgree(
          initialAuthorization.accountIdentity,
          physicalAuthorization.accountIdentity,
        ) ||
        Boolean(physicalAuthorization.scopedAttempt) !==
          Boolean(initialAuthorization.scopedAttempt)
      )
        throw new Error('Prime credential authority changed before dispatch')
      scopedAttempt = physicalAuthorization.scopedAttempt
      primeSecret = physicalAuthorization.accessToken
      headers.set('authorization', `Bearer ${primeSecret}`)
      // Each Prime network attempt gets a redaction scope holding its
      // sent token before dispatch. Redact a rejected 401 before retry
      // handling; cancellation clears the copied token before cancelling
      // the underlying connection. Prime uses a non-streaming HTTP body.
      const sendPhysical = async () => {
        physicalAuthorization.assertBackgroundHandoff?.()
        const scope = createProviderErrorResponseScope(
          [primeSecret, ...primeGatewaySecrets],
          'http',
        )
        physicalScope = scope
        const response = await fetchOAuthModel(primeGateway)(
          primeUrl,
          primeInit,
        )
        observeExtraUsageSend(
          physicalAuthorization,
          resolvedModel,
          response.status,
          response.headers,
        )
        delivery.dispatched = true
        return scope.redactResponse(response)
      }
      let response = await sendPhysical()
      if (response.status === 401 && scopedAttempt && !signal.aborted) {
        let current: NativeCustodyReceipt | undefined
        try {
          current = await prepareVaultRetry(scopedAttempt, 'prime', signal)
        } catch {
          // The first 401 belongs to the original physical attempt unless
          // the vault confirms a newer version of this same account.
        }
        if (current) {
          physicalScope?.dispose()
          await response.body?.cancel().catch(() => {})
          logger.info(
            'claustrum',
            'retrying Prime after scoped credential rotation',
            {
              accountId,
              previousVersion: scopedAttempt.recordVersion,
              newVersion: current.recordVersion,
            },
          )
          physicalAuthorization = await authorizeOAuth(
            accountId,
            signal,
            undefined,
            resolvedModel,
            'prime',
          )
          const successor = physicalAuthorization.scopedAttempt
          if (
            !successor ||
            successor.credentialId !== scopedAttempt.credentialId ||
            !accountsAgree(
              scopedAttempt.accountIdentity,
              successor.accountIdentity,
            ) ||
            successor.recordVersion <= scopedAttempt.recordVersion ||
            !(await matches(physicalAuthorization))
          )
            throw new Error('Prime vault retry lost its strict newer receipt')
          scopedAttempt = successor
          primeSecret = successor.accessToken
          headers.set('authorization', `Bearer ${primeSecret}`)
          response = await sendPhysical()
        }
      }
      if (
        response.status === 401 &&
        !physicalAuthorization.scopedAttempt &&
        !signal.aborted
      ) {
        const rejectedAccess = physicalAuthorization.accessToken
        const replacement = await authorizeOAuth(
          accountId,
          signal,
          rejectedAccess,
          resolvedModel,
          'prime',
        ).catch(() => undefined)
        if (
          replacement &&
          replacement.accessToken !== rejectedAccess &&
          replacement.accountIdentity ===
            initialAuthorization.accountIdentity &&
          !replacement.scopedAttempt
        ) {
          physicalScope?.dispose()
          await response.body?.cancel().catch(() => {})
          physicalAuthorization = await authorizeOAuth(
            accountId,
            signal,
            undefined,
            resolvedModel,
            'prime',
          )
          if (
            physicalAuthorization.scopedAttempt ||
            physicalAuthorization.accountIdentity !==
              initialAuthorization.accountIdentity ||
            !(await matches(physicalAuthorization))
          )
            throw new Error('Prime local authority changed before retry')
          primeSecret = physicalAuthorization.accessToken
          headers.set('authorization', `Bearer ${primeSecret}`)
          response = await sendPhysical()
        }
      }
      const ms = Math.round(performance.now() - start)
      if (!response.ok) {
        // Prime reports this text as its failure reason. The final send's
        // scope scrubs its token, including JSON-escaped spellings, and
        // replaces an oversized body with a fixed message.
        let reason: string
        try {
          reason =
            (await response.text().catch(() => '')) || `HTTP ${response.status}`
        } finally {
          physicalScope?.dispose()
        }
        if (response.status === 401 && scopedAttempt) {
          await reportVault401(scopedAttempt, 'direct')
        }
        return {
          ok: false,
          dispatched: true,
          status: response.status,
          ms,
          error: reason,
        }
      }
      const data = (await response.json().catch(() => null)) as Record<
        string,
        unknown
      > | null
      const usageRaw = data?.usage as
        | { input_tokens?: number; output_tokens?: number }
        | undefined
      const usage =
        usageRaw &&
        (Number.isFinite(usageRaw.input_tokens) ||
          Number.isFinite(usageRaw.output_tokens))
          ? {
              inputTokens: Number.isFinite(usageRaw.input_tokens)
                ? usageRaw.input_tokens
                : undefined,
              outputTokens: Number.isFinite(usageRaw.output_tokens)
                ? usageRaw.output_tokens
                : undefined,
            }
          : undefined
      primePhysicalAttempts.set(accountId, physicalAuthorization)
      return { ok: true, status: response.status, ms, ...(usage && { usage }) }
    } catch (caught) {
      // No response will clear this attempt's copied token; clear it here.
      physicalScope?.dispose()
      const scope = createProviderErrorResponseScope(
        [primeSecret, ...primeGatewaySecrets],
        'http',
      )
      const error = scope.redactError(caught)
      scope.dispose()
      return {
        ok: false,
        ...(delivery.dispatched && { dispatched: true as const }),
        ...(caught instanceof NativeCredentialUnavailableError &&
          caught.tokenRefreshFailed && { reason: 'token-refresh' as const }),
        ms: Math.round(performance.now() - start),
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  const primeManagerOptions: PrimeManagerOptions = {
    storagePath: accountStoragePath,
    loadStorage: () => loadAccounts(accountStoragePath),
    getAccountEvidence: async (accountId) => {
      if (
        accountId === 'main' &&
        (!latestGetActivation || !(await latestGetActivation()).active)
      )
        return undefined
      return evidenceForPrime(
        accountId,
        await authorizeOAuth(
          accountId,
          undefined,
          undefined,
          undefined,
          'serve',
          undefined,
          undefined,
          undefined,
          { refreshRetry: false },
        ),
      )
    },
    refreshQuota: async (accountId) => {
      if (accountId === 'main') return refreshPrimeMainQuota()
      return refreshPrimeFallbackQuota(accountId)
    },
    sendPrime,
    recordSuccess: async (accountId, usage) => {
      const credential = primePhysicalAttempts.get(accountId)
      primePhysicalAttempts.delete(accountId)
      const fence = credential?.scopedAttempt ?? credential?.localSubject
      if (
        !fence ||
        !(await nativeAccounts.incrementPrimeUsage(accountId, fence, usage))
      ) {
        throw new Error(
          'Prime usage publication lost its native credential fence',
        )
      }
      const current = (await nativeAccounts.read()).accounts.find(
        (account) => account.id === accountId,
      )?.prime
      if (!current)
        throw new Error(
          'Prime usage counters are unavailable after publication',
        )
      return current
    },
    setIntervalImpl: runtimeTimers.setInterval,
    clearIntervalImpl: runtimeTimers.clearInterval,
    setTimeoutImpl: runtimeTimers.setTimeout,
    clearTimeoutImpl: runtimeTimers.clearTimeout,
  }
  const primeManagerAdoption = adoptPrimeManager(
    accountStoragePath,
    () => new PrimeManager(primeManagerOptions),
    {
      slot: ctx.directory ?? 'default',
      rebind: (manager) => manager.updateOptions(primeManagerOptions),
    },
  )
  const primeManager: PrimeManager = primeManagerAdoption.manager
  // Each tick checks the saved setting, so file edits can enable Prime live.
  primeManager.start()

  async function getAllTrackedCacheKeepSessions() {
    aggregateCacheKeepSessions = await cacheKeepRegistry.list(
      cacheKeepManager.trackedSessions(),
    )
    return aggregateCacheKeepSessions
  }

  // Keep the cross-process aggregate fresh on every instance: per-request
  // sidebar writes use the in-memory view, and without this an idle instance
  // would clobber a sibling's tracked-session count with a stale zero.
  const cacheKeepAggregateRefreshIntervalMs =
    runtimeOverrides.cacheKeepAggregateRefreshIntervalMs ?? 10_000
  const cacheKeepAggregateRefreshTimer =
    cacheKeepAggregateRefreshIntervalMs > 0
      ? runtimeTimers.setInterval(() => {
          void getAllTrackedCacheKeepSessions().catch(() => {})
        }, cacheKeepAggregateRefreshIntervalMs)
      : undefined
  ;(
    cacheKeepAggregateRefreshTimer as { unref?: () => void } | undefined
  )?.unref?.()

  setCache1hState({
    enabled: isCache1hPersistentlyEnabled(initialStorage),
    mode: getCache1hPersistentMode(initialStorage),
  })
  setDumpEnabled(isDumpPersistentlyEnabled(initialStorage))
  setFastModeEnabled(isFastModePersistentlyEnabled(initialStorage))
  if (!process.env.OPENCODE_ANTHROPIC_AUTH_LOG_LEVEL) {
    setLogLevel(getPersistedLogLevel(initialStorage) ?? 'info')
  }

  let rpcServerAdoption: RpcServerAdoption | null = null
  const dispose: NonNullable<Hooks['dispose']> = async () => {
    holderRegistration?.close()
    profileHydrationShutdown.abort()
    try {
      await cacheKeepRestart.dispose(() => cacheKeepRegistry.dispose())
    } catch {
      logger.warn('cachekeep', 'failed to stop')
    }
    while (profilePublications.size) await Promise.all([...profilePublications])
    try {
      await closeOpenCodeScopedRuntime(accountStoragePath)
    } catch (error) {
      logger.warn('claustrum', 'failed to close scoped runtime', {
        ...errorSummary(error),
      })
    }
    await settingsStartup.service?.dispose()
    try {
      quotaManager.close()
    } catch {}
    // Per-instance background services must be torn down before the RPC
    // guard so a disposed instance never leaves its timer running for the
    // rest of the process. Each step is isolated: one failure cannot skip
    // the others.
    try {
      if (mainBackgroundRefreshTimer) {
        runtimeTimers.clearInterval(mainBackgroundRefreshTimer)
        mainBackgroundRefreshTimer = null
      }
    } catch (error) {
      logger.warn('main-background', 'failed to stop', {
        ...errorSummary(error),
      })
    }
    try {
      if (fallbackRefreshTimer)
        runtimeTimers.clearInterval(fallbackRefreshTimer)
    } catch (error) {
      logger.warn('fallback-background', 'failed to stop', {
        ...errorSummary(error),
      })
    }
    try {
      if (cacheKeepAggregateRefreshTimer !== undefined) {
        runtimeTimers.clearInterval(cacheKeepAggregateRefreshTimer)
      }
    } catch (error) {
      logger.warn('cachekeep', 'failed to stop aggregate refresh', {
        ...errorSummary(error),
      })
    }
    // Bounded: waits at most about a second for the recovery record's
    // pending write, so a restart right after a round keeps the record.
    try {
      await recoveryThinking.close()
    } catch {}
    try {
      primeManagerAdoption.release()
    } catch (error) {
      logger.warn('prime', 'failed to release slot', {
        ...errorSummary(error),
      })
    }
    if (!rpcServerAdoption) return
    try {
      await rpcServerAdoption.release()
    } catch (error) {
      logger.warn('rpc', 'failed to stop', {
        ...errorSummary(error),
      })
    }
  }

  // Remembers the last explicit routing decision so quota-only sidebar refreshes
  // (background main/fallback quota landing) do not reset the active account.
  let lastSidebarRouting: { activeId: string | undefined; route: string } = {
    activeId: 'main',
    route: 'main',
  }
  let authoritativeSidebarRoutingGeneration = 0
  const sidebarStateFile = getSidebarStateFile()
  const sidebarRouteWrites = new Set<Promise<void>>()
  let sidebarRequestSequence = 0
  let latestSidebarRequest = 0
  let latestSidebarWrite = 0
  let sidebarRouteWritesClosed = false

  function warnSidebarWriteFailure() {
    logger.warn('sidebar', 'state write failed')
  }

  function queueSidebarRouteWrite(
    requestSequence: number,
    write: (isCurrent: () => boolean) => Promise<void>,
  ) {
    if (sidebarRouteWritesClosed || requestSequence < latestSidebarRequest)
      return
    latestSidebarRequest = requestSequence
    const sequence = ++latestSidebarWrite
    // The file writer serializes enqueued frames, but an older account reload
    // can finish after a newer frame has already been enqueued.
    const isCurrent = () =>
      !sidebarRouteWritesClosed && sequence === latestSidebarWrite
    const pending = write(isCurrent).catch(warnSidebarWriteFailure)
    sidebarRouteWrites.add(pending)
    void pending.then(() => sidebarRouteWrites.delete(pending))
  }

  async function drainSidebarRouteWrites() {
    while (sidebarRouteWrites.size) await Promise.all([...sidebarRouteWrites])
  }

  async function closeSidebarRouteWrites() {
    await waitForNativeUsageDrain(drainSidebarRouteWrites())
    sidebarRouteWritesClosed = true
  }

  interface SidebarStateInput {
    activeId?: string
    route: string
    mainAccessToken?: string
    mainRefreshToken?: string
    routingAuthoritative?: boolean
    skipFallbackQuotaSeed?: boolean
    isCurrent?: () => boolean
  }

  function buildSidebarState(
    storage: Awaited<ReturnType<typeof loadAccounts>>,
    options: SidebarStateInput,
  ): SidebarState {
    quotaManager.updateStorage(storage)
    quotaManager.seedMainFromStorage(storage, mainQuotaAccountId)
    if (!options.skipFallbackQuotaSeed) {
      quotaManager.seedFallbacksFromAccounts(
        (storage?.accounts ?? []).filter(isOAuthAccount),
      )
    }
    const mainEntry = quotaManager.getMain(mainQuotaAccountId)
    const lastApiError = quotaManager.getLastApiError()
    const mainRefreshError = storage?.refresh?.mainLastRefreshError
    const primary = storage?.claustrum?.primaryAccount
    const mainStateLine =
      isScopedCustodyActive(storage) && !nativeAccountCanServe(primary)
        ? formatNativeAccountState({
            source: 'vault',
            enabled: primary?.enabled,
            state: primary?.state,
          })
        : undefined
    return {
      main: {
        quota: mainEntry?.quota ?? null,
        enabled: primary?.enabled,
        tierLabel: formatOAuthAccountTier(storage?.main?.profile),
        quotaBackedOff: quotaManager.isBackedOff(),
        quotaBackoffUntil: lastApiError?.nextRetryAt,
        refreshBackedOff: mainRefreshError
          ? refreshBackoffActive(
              mainRefreshError,
              mainAccountId ?? storage?.mainAccountId,
              Date.now(),
              options.mainRefreshToken
                ? tokenFingerprint(options.mainRefreshToken)
                : undefined,
            )
          : false,
        refreshBackoffUntil: mainRefreshError?.nextRetryAt,
        stateLine: mainStateLine,
        quotaDated: Boolean(mainStateLine),
      },
      fallbacks: (storage?.accounts ?? [])
        .filter(
          (account): account is OAuthAccount =>
            isOAuthAccount(account) &&
            (account.enabled !== false ||
              Boolean(account.claustrumScopedCredentialId)),
        )
        .map((account) => {
          const vaultServed = isFallbackAccountVaultServed(account.id, storage)
          const custodyState = fallbackCustodyStateFor(account.id, storage)
          const stateLine =
            account.claustrumScopedCredentialId && !vaultServed
              ? formatNativeAccountState({
                  source: 'vault',
                  enabled: account.enabled !== false,
                  state: account.claustrumScopedState,
                })
              : undefined
          return {
            id: account.id,
            label: account.label,
            tierLabel: formatOAuthAccountTier(account.profile),
            // Native account reads verify the quota's current account binding.
            // Local and vault projections both omit bearer material, so an
            // empty access field must not hide their verified quota readings.
            quota: options.skipFallbackQuotaSeed
              ? null
              : (quotaManager.getFallback(account.id, account)?.quota ??
                account.quota ??
                null),
            // A fallback with a permanently-dead refresh token (400 invalid_grant)
            // is dropped by getUsableFallbackAccounts and silently degrades to
            // main — surface it as "needs re-login". Only flag truly-dead tokens
            // whose backoff is still active, not transient (429/5xx) backoff.
            needsReauth:
              account.lastRefreshError != null &&
              refreshBackoffActive(
                account.lastRefreshError,
                account.id,
                Date.now(),
                tokenFingerprint(account.refresh),
              ) &&
              isPermanentRefreshError(account.lastRefreshError),
            vaultReauth: custodyState === 'on-vault-reauth',
            vaultServed,
            custodyState,
            enabled: account.enabled !== false,
            stateLine,
            quotaDated: Boolean(stateLine),
          }
        }),
      activeId: options.activeId,
      route: options.route,
      // Same transport rule as request dispatch, and no relay unless requests
      // can actually use it (enabled, with a URL and a stored token).
      relay: effectiveRelayStatus(storage?.relay),
      fastMode: isFastModeEnabled(),
      cacheKeep: {
        enabled: isCacheKeepHybridActive(storage),
        window: isCacheKeepAlways(storage)
          ? 'always'
          : storage?.cacheKeep?.startHour != null &&
              storage?.cacheKeep?.endHour != null
            ? `${storage.cacheKeep.startHour}-${storage.cacheKeep.endHour}`
            : undefined,
        trackedSessions: aggregateCacheKeepSessions.length,
      },
      // Prime section is omitted from the wire when the feature is disabled
      // so the sidebar reads a clean `prime === undefined` and the expanded
      // view renders nothing (declutter rule). Enabled writes include
      // per-account status (next-due / last-primed / cumulative usage).
      prime: isPrimePersistentlyEnabled(storage)
        ? {
            enabled: true,
            accounts: primeManager.stats(storage),
          }
        : undefined,
      lastUpdated: Date.now(),
      fableRecoveries: roundNotices.snapshot(),
    }
  }

  let sidebarReadContended = false
  function noteSidebarReadContention(error: unknown) {
    if (!isNativeTransientAccountError(error)) return false
    if (!sidebarReadContended) {
      sidebarReadContended = true
      logger.warn(
        'sidebar',
        'Account update in progress; keeping sidebar state',
      )
    }
    return true
  }

  async function readSidebarAccounts() {
    try {
      const storage = await loadAccounts(accountStoragePath)
      sidebarReadContended = false
      return storage
    } catch (error) {
      noteSidebarReadContention(error)
      throw error
    }
  }

  function writeSidebarState(
    storage: Awaited<ReturnType<typeof loadAccounts>>,
    options: SidebarStateInput,
    currentSnapshot?: Awaited<ReturnType<typeof nativeAccounts.read>>,
  ) {
    const routingAuthoritative = options.routingAuthoritative !== false

    function write(displayStorage: typeof storage) {
      if (options.isCurrent && !options.isCurrent()) return Promise.resolve()
      const state = buildSidebarState(displayStorage, options)
      if (routingAuthoritative) {
        authoritativeSidebarRoutingGeneration++
        lastSidebarRouting = {
          activeId: options.activeId,
          route: options.route,
        }
      }
      const routingGeneration = authoritativeSidebarRoutingGeneration
      return setSidebarState(state, sidebarStateFile, {
        routingAuthoritative,
        onError: routingAuthoritative ? warnSidebarWriteFailure : undefined,
        resolvePreservedRouting: routingAuthoritative
          ? undefined
          : async (current) => {
              const preservedRouting = await resolveFreshSidebarRouting(
                current,
                readSidebarAccounts,
                { activeId: state.activeId, route: state.route },
              )
              const displayStorage = await overlayFailedHydratedProfiles(
                preservedRouting.freshStorage,
                currentSnapshot,
              ).catch((error) => {
                noteSidebarReadContention(error)
                throw error
              })
              return {
                activeId: preservedRouting.activeId,
                route: preservedRouting.route,
                state: buildSidebarState(displayStorage, {
                  ...options,
                  activeId: preservedRouting.activeId,
                  route: preservedRouting.route,
                }),
              }
            },
        onRoutingResolved: routingAuthoritative
          ? undefined
          : (routing) => {
              // An older quota write can finish after a request has queued a
              // new route. Keep that request's route as the in-memory fallback.
              if (routingGeneration === authoritativeSidebarRoutingGeneration)
                lastSidebarRouting = routing
            },
      })
    }

    if (routingAuthoritative) {
      const candidates = failedProfileHydrationsForStorage(storage)
      if (candidates.length > 0) {
        return overlayFailedHydratedProfiles(
          storage,
          currentSnapshot,
          candidates,
        ).then(write, (error) => {
          if (noteSidebarReadContention(error)) return
          logger.debug('quota', 'failed to recheck account profile for sidebar')
          return write(storage)
        })
      }
    }
    return write(storage)
  }

  async function resolveSidebarQuotaAccess() {
    // Read saved account quota and profile data without requesting an OAuth
    // token. Acquiring credentials can refresh main merely to redraw the sidebar.
    const storage = await readSidebarAccounts()
    return { storage, access: undefined }
  }

  // Quota timers do not choose the model request's account. Reuse the last
  // routing decision so a display-only write cannot select main instead.
  async function refreshSidebarQuota() {
    // Rebuild the cross-process CacheKeep aggregate first: sibling plugin
    // instances (other project directories) may track sessions this instance
    // never sees, and their writes must not be clobbered with a stale zero.
    await getAllTrackedCacheKeepSessions().catch(() => {})
    const accounts = await resolveSidebarQuotaAccess().catch((error) => {
      if (!isNativeTransientAccountError(error)) throw error
      return undefined
    })
    if (!accounts) return
    const { storage, access } = accounts
    writeSidebarState(storage, {
      activeId: lastSidebarRouting.activeId,
      route: lastSidebarRouting.route,
      mainAccessToken: access,
      mainRefreshToken: undefined,
      routingAuthoritative: false,
    })
  }

  function scheduleSidebarMainQuotaRefresh(
    storage: Awaited<ReturnType<typeof loadAccounts>>,
    accessToken: string | undefined,
    mainQuotaIdentity?: MainQuotaIdentityBinding,
  ) {
    if (!accessToken) return
    if (!readThreeWayBoolean(storage?.quota?.enabled, false)) return
    const quotaKey = mainQuotaIdentity?.quotaKey ?? mainQuotaAccountId
    if (quotaManager.getMain(quotaKey)) return
    if (sidebarMainQuotaRefreshInFlight) return

    sidebarMainQuotaRefreshInFlight = true
    void quotaManager
      .refreshMain(quotaKey, accessToken, mainQuotaIdentity?.generation)
      .then(() => refreshSidebarQuota())
      .catch(() => {})
      .finally(() => {
        sidebarMainQuotaRefreshInFlight = false
      })
  }

  let latestGetAuth:
    | (() => Promise<{
        type: string
        access?: string
        refresh?: string
        expires?: number
      }>)
    | null = null
  let custodyStartupMismatchVerdict: string | undefined
  let mainAccountId: string | undefined
  let mainQuotaAccountId: string | undefined
  let mainServedAccessToken: string | undefined
  let mainBoundAccountIdentity: string | undefined
  let mainQuotaIdentityAccessToken: string | undefined
  let mainQuotaIdentityResolutionGeneration = 0
  const mainQuotaIdentityResolutions = new Map<
    string,
    {
      promise: Promise<MainQuotaIdentityResolution>
      recordVersion?: number
    }
  >()
  let sidebarMainQuotaRefreshInFlight = false
  let mainBackgroundRefreshTimer: ReturnType<typeof setInterval> | null = null
  // Per-process counter of replayable model requests. Drives the every-N
  // quota refresh cadence (quota.refreshEveryNRequests) for the active route.
  let sessionRequestCount = 0

  function mainRefreshBeforeExpiryMs(
    storage: Awaited<ReturnType<typeof loadAccounts>>,
  ) {
    const minutes =
      storage?.refresh?.refreshBeforeExpiryMinutes ??
      DEFAULT_MAIN_REFRESH_BEFORE_EXPIRY_MINUTES
    return Math.max(MIN_MAIN_REFRESH_BEFORE_EXPIRY_MINUTES, minutes) * 60_000
  }

  function mainRefreshEnabled(
    storage: Awaited<ReturnType<typeof loadAccounts>>,
  ) {
    return storage?.refresh?.enabled !== false
  }

  async function buildQuotaCommandSummary(refresh = false) {
    const errors = new Map<string, string>()
    if (refresh) {
      // Only the explicit refresh action polls usage. Opening the menu reads
      // saved account metadata and cannot start credential recovery or a poll.
      if (latestGetActivation && (await latestGetActivation()).active) {
        try {
          await nativeAccounts.fetchQuota('main')
        } catch {
          errors.set('main', 'Native primary usage refresh unavailable')
        }
      }
      await refreshFallbackQuotas(true)
    }
    const snapshot = await readNativeSnapshotForMenu()
    quotaManager.updateStorage(snapshot.policyStorage)
    quotaManager.seedMainFromStorage(snapshot.policyStorage, mainQuotaAccountId)
    quotaManager.seedFallbacksFromAccounts(
      snapshot.policyStorage.accounts.filter(isOAuthAccount),
    )
    const accounts: QuotaAccountSummary[] = []
    const main = snapshot.accounts.find(
      (account) => account.id === 'main' && account.type === 'oauth',
    )
    if (main)
      accounts.push({
        name: main.label ?? 'OpenCode anthropic',
        role: 'main',
        quota: main.quota,
        tierLabel: formatOAuthAccountTier(main.profile),
        error: errors.get('main') ?? main.lastQuotaRefreshError?.message,
      })
    accounts.push(
      ...buildFallbackQuotaSummaries(snapshot.policyStorage, errors),
    )
    const checkedAt = Math.max(
      0,
      ...snapshot.accounts.map((account) =>
        quotaSnapshotCheckedAt(account.quota),
      ),
    )
    return buildClaudeQuotaSummary({
      accounts,
      refreshedAt: checkedAt || undefined,
    })
  }

  async function refreshSidebarAfterMutation(
    updatedStorage: AccountStorage | null,
  ) {
    await getAllTrackedCacheKeepSessions().catch(() => {})
    await writeSidebarState(updatedStorage, {
      activeId: lastSidebarRouting.activeId,
      route: lastSidebarRouting.route,
      routingAuthoritative: false,
    })
  }

  function trackDesktopNoticeMessageId(sessionId: string, messageId: string) {
    const messageIds =
      desktopNoticeMessageIds.get(sessionId) ?? new Set<string>()
    messageIds.delete(messageId)
    messageIds.add(messageId)
    while (messageIds.size > 4) {
      const oldest = messageIds.values().next().value
      if (typeof oldest !== 'string') break
      messageIds.delete(oldest)
    }
    desktopNoticeMessageIds.delete(sessionId)
    desktopNoticeMessageIds.set(sessionId, messageIds)
    while (desktopNoticeMessageIds.size > 128) {
      const oldestSession = desktopNoticeMessageIds.keys().next().value
      if (typeof oldestSession !== 'string') break
      desktopNoticeMessageIds.delete(oldestSession)
    }
  }

  function publishRoundNotice(sessionId: string, desktopText?: string) {
    void loadAccounts(accountStoragePath)
      .then((storage) =>
        writeSidebarState(storage, {
          activeId: lastSidebarRouting.activeId,
          route: lastSidebarRouting.route,
          routingAuthoritative: false,
        }),
      )
      .catch(() => {})
    if (!desktopText || isTuiConnected(sessionId)) return
    pendingRoundDesktopNotices.delete(sessionId)
    pendingRoundDesktopNotices.set(sessionId, desktopText)
    if (pendingRoundDesktopNotices.size > 128) {
      const oldest = pendingRoundDesktopNotices.keys().next()
      if (!oldest.done) pendingRoundDesktopNotices.delete(oldest.value)
    }
  }

  function flushRoundDesktopNotice(sessionId: string) {
    const text = pendingRoundDesktopNotices.get(sessionId)
    if (!text) return
    const idle = {}
    desktopNoticeIdle.set(sessionId, idle)
    const canSend = () =>
      desktopNoticeIdle.get(sessionId) === idle &&
      pendingRoundDesktopNotices.get(sessionId) === text &&
      !isTuiConnected(sessionId)
    // Leave the host's idle event before calling its prompt API. Any newer
    // activity invalidates this lease before we insert an ignored message.
    setImmediate(() => {
      void (async () => {
        const session = ctx.client.session as PluginSessionClient | undefined
        if (session?.status) {
          const response = (await session.status()) as
            | Record<string, unknown>
            | undefined
          const data = response?.data ?? response
          if (!data || typeof data !== 'object' || Array.isArray(data)) return
          const status = (data as Record<string, { type?: string }>)[sessionId]
          if (status && status.type !== 'idle') return
        }
        if (!canSend()) return
        const sent = await sendIgnoredMessage(ctx, sessionId, text, {
          beforeActiveAssistant: true,
          canSend,
          onPreparedMessageId: (id) =>
            trackDesktopNoticeMessageId(sessionId, id),
          latestPreparedMessageId: () =>
            [...(desktopNoticeMessageIds.get(sessionId) ?? [])].at(-1),
        })
        if (sent && pendingRoundDesktopNotices.get(sessionId) === text)
          pendingRoundDesktopNotices.delete(sessionId)
      })()
        .catch(() => {})
        .finally(() => {
          if (desktopNoticeIdle.get(sessionId) === idle)
            desktopNoticeIdle.delete(sessionId)
        })
    })
  }

  function isDesktopNoticeMessage(sessionId: string, messageId?: string) {
    return (
      typeof messageId === 'string' &&
      desktopNoticeMessageIds.get(sessionId)?.has(messageId) === true
    )
  }

  async function executePersistentCache1hCommand(argumentsText: string) {
    const action = parseCache1hCommandAction(argumentsText)
    if (action.type === 'enable' || action.type === 'disable') {
      const enabled = action.type === 'enable'
      const storage = await setCache1hPersistentEnabled(enabled)
      const mode = getCache1hPersistentMode(storage)
      setCache1hState({ enabled, mode })
      logger.info('commands', 'cache enabled changed', { enabled })
      return executeCache1hCommand({
        argumentsText,
        enabled,
        mode,
        settingsPath: await nativeAccounts.getSettingsPath(),
      })
    }

    if (action.type === 'mode') {
      const storage = await setCache1hPersistentMode(action.mode)
      const enabled = isCache1hPersistentlyEnabled(storage)
      setCache1hState({ enabled, mode: action.mode })
      logger.info('commands', 'cache mode changed', { mode: action.mode })
      return executeCache1hCommand({
        argumentsText,
        enabled,
        mode: action.mode,
        settingsPath: await nativeAccounts.getSettingsPath(),
      })
    }

    const storage = await loadAccounts(accountStoragePath)
    const enabled = isCache1hPersistentlyEnabled(storage)
    const mode = getCache1hPersistentMode(storage)
    setCache1hState({ enabled, mode })
    return executeCache1hCommand({ argumentsText, enabled, mode })
  }

  async function executePersistentCacheKeepCommand(argumentsText: string) {
    const action = parseCacheKeepCommandAction(argumentsText)
    let storage = await loadAccounts(accountStoragePath)
    if (action.type === 'window') {
      storage = await setCacheKeepPersistentWindow(
        action.startHour,
        action.endHour,
      )
      logger.info('commands', 'cachekeep schedule changed', {
        schedule: `${action.startHour}-${action.endHour}`,
      })
    } else if (action.type === 'always') {
      storage = await setCacheKeepPersistentAlways()
      logger.info('commands', 'cachekeep schedule changed', {
        schedule: 'always',
      })
    } else if (action.type === 'disable') {
      storage = await setCacheKeepPersistentEnabled(false)
      logger.info('commands', 'cachekeep enabled changed', { enabled: false })
    } else if (action.type === 'subagents') {
      storage = await setCacheKeepSubagentsEnabled(action.enabled)
      logger.info('commands', 'cachekeep subagents changed', {
        subagents: action.enabled,
      })
    }

    const window = getCacheKeepWindow(storage)
    const trackedSessionDetails = await getAllTrackedCacheKeepSessions()
    const nextPrewarmAt = trackedSessionDetails.length
      ? Math.min(
          ...trackedSessionDetails.map((session) => session.nextPrewarmAt),
        )
      : undefined
    return executeCacheKeepCommand({
      argumentsText,
      enabled: isCacheKeepPersistentlyEnabled(storage),
      always: isCacheKeepAlways(storage),
      window,
      hybridActive: isCacheKeepHybridActive(storage),
      trackedSessions: trackedSessionDetails.length,
      trackedSessionDetails,
      nextPrewarmAt,
    })
  }

  async function executePersistentDumpCommand(argumentsText: string) {
    const action = parseDumpCommandAction(argumentsText)
    if (action.type === 'enable' || action.type === 'disable') {
      const enabled = action.type === 'enable'
      await setDumpPersistentEnabled(enabled)
      setDumpEnabled(enabled)
      logger.info('commands', 'dump changed', { enabled })
      return executeDumpCommand({
        argumentsText,
        enabled,
        settingsPath: await nativeAccounts.getSettingsPath(),
      })
    }

    const storage = await loadAccounts(accountStoragePath)
    const enabled = isDumpPersistentlyEnabled(storage)
    setDumpEnabled(enabled)
    return executeDumpCommand({ argumentsText, enabled })
  }

  async function executePersistentFastModeCommand(argumentsText: string) {
    const action = parseFastModeCommandAction(argumentsText)
    if (action.type === 'enable' || action.type === 'disable') {
      const enabled = action.type === 'enable'
      await setFastModePersistentEnabled(enabled)
      setFastModeEnabled(enabled)
      logger.info('commands', 'fast mode changed', { enabled })
      return executeFastModeCommand({
        argumentsText,
        enabled,
        settingsPath: await nativeAccounts.getSettingsPath(),
      })
    }

    const storage = await loadAccounts(accountStoragePath)
    const enabled = isFastModePersistentlyEnabled(storage)
    setFastModeEnabled(enabled)
    return executeFastModeCommand({ argumentsText, enabled })
  }

  async function executePersistentStartCommand(
    argumentsText: string,
    sessionId?: string,
  ) {
    const action = parseLaneStartCommandAction(argumentsText)
    if (action.type === 'fire') {
      if (!sessionId) {
        return '## Claude Start Failed\n\n- OpenCode did not provide a session ID.'
      }
      try {
        await fireLaneStart(ctx.client, sessionId)
        return executeLaneStartCommand({ argumentsText }).text
      } catch (error) {
        const reason =
          error instanceof LaneStartUnsupportedError
            ? error.message
            : errorReason(error, 'lane start failed')
        return `## Claude Start Failed\n\n- ${reason}`
      }
    }
    return executeLaneStartCommand({ argumentsText }).text
  }

  async function executePersistentRoutingCommand(
    argumentsText: string,
    sessionId?: string,
  ) {
    const action = parseRoutingCommandAction(argumentsText)
    if (action.type === 'mode') {
      await setRoutingMode(action.mode, accountStoragePath)
      logger.info('commands', 'routing mode changed', { mode: action.mode })
      return executeRoutingCommand({ argumentsText, mode: action.mode })
    }

    if (action.type === 'reset' && sessionId) {
      await (await currentStickyRouting()).router.clear(sessionId)
      logger.info('commands', 'sticky routing assignment reset')
    }

    const storage = await loadAccounts(accountStoragePath)
    return executeRoutingCommand({
      argumentsText,
      mode: getRoutingMode(storage),
      maxSameAccountWait: getMaxSameAccountWait(storage),
    })
  }

  async function executePersistentLoggingCommand(argumentsText: string) {
    const action = parseLoggingCommandAction(argumentsText)
    if (action.type === 'level') {
      // The native runtime stores the level, applies it to this process's
      // logger and logs a live level change.
      await setLogLevelPersistent(action.level)
      return executeLoggingCommand({
        argumentsText,
        level: action.level,
        settingsPath: await nativeAccounts.getSettingsPath(),
      })
    }

    const storage = await loadAccounts(accountStoragePath)
    const level = getPersistedLogLevel(storage) ?? 'info'
    return executeLoggingCommand({
      argumentsText,
      level,
      settingsPath: await nativeAccounts.getSettingsPath(),
    })
  }

  async function executePersistentPrimeCommand(argumentsText: string) {
    const action = parsePrimeCommandAction(argumentsText)
    const previous = isPrimePersistentlyEnabled(
      await loadAccounts(accountStoragePath),
    )
    let enabled = previous
    if (action.type === 'enable') {
      enabled = true
      await setPrimePersistentEnabled(true, accountStoragePath)
      if (!previous) logger.info('commands', 'prime changed', { enabled: true })
    } else if (action.type === 'disable') {
      enabled = false
      await setPrimePersistentEnabled(false, accountStoragePath)
      if (previous) logger.info('commands', 'prime changed', { enabled: false })
    }

    // After toggling quota priming, update its sidebar status immediately.
    // Read storage again so the display uses the newly saved enabled flag.
    if (action.type === 'enable' || action.type === 'disable') {
      const reloaded = await loadAccounts(accountStoragePath)
      if (reloaded && latestGetAuth) {
        try {
          const cmdAuth = await latestGetAuth().catch(() => undefined)
          await writeSidebarState(reloaded, {
            activeId: lastSidebarRouting.activeId,
            route: lastSidebarRouting.route,
            mainAccessToken: cmdAuth?.access,
            routingAuthoritative: false,
          })
        } catch (error) {
          logger.warn('sidebar', 'prime-toggle sidebar write failed', {
            ...errorSummary(error),
          })
        }
      }
    }

    const storage = await loadAccounts(accountStoragePath)
    return executePrimeCommand({
      argumentsText,
      enabled,
      accounts: primeManager.stats(storage),
    }).text
  }

  async function executePersistentAccountCommand(
    argumentsText: string,
    sessionId?: string,
    checkedAction?: ReturnType<typeof parseAccountCommandAction>,
  ) {
    const action = checkedAction ?? parseAccountCommandAction(argumentsText)
    if (
      isVaultHosted() &&
      [
        'claustrum-mode',
        'enrollment-reset',
        'add-apikey',
        'add-oauth-start',
        'add-oauth-finish',
        'remove',
        'move-up',
        'move-down',
      ].includes(action.type)
    )
      throw new Error(VAULT_HOST_CONNECT_REFUSAL)
    if (isVaultHosted() && action.type === 'status')
      return {
        text: VAULT_HOST_STATUS,
        accounts: buildAccountList((await nativeAccounts.read()).policyStorage),
      }

    // -- add-apikey --------------------------------------------------------
    if (action.type === 'add-apikey') {
      if (!action.apiKey) {
        const accounts = buildAccountList(
          (await loadAccounts(accountStoragePath)) ?? createEmptyStorage(),
        )
        return { text: 'API key is required', accounts }
      }
      const label = action.label?.trim() || undefined
      const now = Date.now()
      const resolvedBaseURL =
        action.baseURL?.trim() || 'https://api.kie.ai/claude'
      if (!isValidApiBaseURL(resolvedBaseURL)) {
        const accounts = buildAccountList(
          (await loadAccounts(accountStoragePath)) ?? createEmptyStorage(),
        )
        return {
          text: 'Invalid base URL. Must be an http(s) URL without embedded credentials.',
          accounts,
        }
      }
      const resolvedAuthHeader = action.authHeader ?? 'authorization-bearer'

      const account: ApiKeyAccount = {
        id: label || randomUUID(),
        label: label || undefined,
        type: 'api' as const,
        apiKey: action.apiKey,
        baseURL: resolvedBaseURL,
        authHeader: resolvedAuthHeader,
        enabled: true,
        addedAt: now,
        lastUsed: now,
      }
      await nativeAccounts.addApi({
        routeId: account.id,
        apiKey: action.apiKey,
        label: account.label,
        baseURL: resolvedBaseURL,
        authHeader: resolvedAuthHeader,
      })
      // addApi logs only a newly saved account. Do not emit a second
      // account-added event from this command adapter.

      const updatedStorage = await loadAccounts(accountStoragePath)
      await refreshSidebarAfterMutation(updatedStorage)
      const accounts = buildAccountList(
        updatedStorage ?? { version: 1, accounts: [] },
      )
      return {
        text: `API key account "${account.label ?? account.id}" added.`,
        accounts,
      }
    }

    // -- add-oauth-start ---------------------------------------------------
    if (action.type === 'add-oauth-start') {
      if (
        (await readNativeEnrollmentMode('opencode', process.env)) !== 'local'
      ) {
        throw new Error('Disconnect from the vault first.')
      }
      const authResult = await authorizeImpl('max')
      const entry: OAuthPendingEntry = {
        state: authResult.state,
        verifier: authResult.verifier,
        redirectUri: authResult.redirectUri,
        createdAt: Date.now(),
      }
      const key = sessionId ?? 'default'
      storeOAuthPending(key, entry)
      return {
        text: `Open this URL in your browser:\n${authResult.url}`,
        knobs: { oauthUrl: authResult.url },
        accounts: buildAccountList(
          (await loadAccounts(accountStoragePath)) ?? createEmptyStorage(),
        ),
      }
    }

    // -- add-oauth-finish --------------------------------------------------
    if (action.type === 'add-oauth-finish') {
      const key = sessionId ?? 'default'
      const pending = takeOAuthPending(key)
      if (!pending) {
        const accounts = buildAccountList(
          (await loadAccounts(accountStoragePath)) ?? createEmptyStorage(),
        )
        return {
          text: 'OAuth session expired. Please start again.',
          accounts,
        }
      }

      try {
        const result = await exchange(
          action.code,
          pending.verifier,
          pending.redirectUri,
          pending.state,
        )

        if (result.type === 'failed') {
          const accounts = buildAccountList(
            (await loadAccounts(accountStoragePath)) ?? createEmptyStorage(),
          )
          return {
            text: 'OAuth authentication failed. Please check the code and try again.',
            accounts,
          }
        }

        const now = Date.now()
        // OAuth accounts have no natural key, so the id stays a UUID even when a
        // label is given (label collisions must not collide ids). The label is
        // optional — a blank one keeps the UUID-name fallback in the UI.
        const account: OAuthAccount = {
          id: randomUUID(),
          type: 'oauth' as const,
          authLineageId: randomUUID(),
          label: action.label || undefined,
          access: result.access,
          refresh: result.refresh,
          expires: result.expires,
          enabled: true,
          addedAt: now,
          lastUsed: now,
          lastRefreshedAt: now,
        }
        assertNativeEnvironment()
        await nativeAccounts.loginOAuth({
          routeId: account.id,
          label: account.label,
          credential: {
            access: result.access,
            refresh: result.refresh,
            expires: result.expires,
          },
        })
        // loginOAuth logs the saved account addition. This command adapter
        // must not emit a duplicate event.

        const updatedStorage = await loadAccounts(accountStoragePath)
        await refreshSidebarAfterMutation(updatedStorage)
        const accounts = buildAccountList(
          updatedStorage ?? createEmptyStorage(),
        )
        return { text: `OAuth account added.`, accounts }
      } catch (error) {
        const accounts = buildAccountList(
          (await loadAccounts(accountStoragePath)) ?? createEmptyStorage(),
        )
        return {
          text:
            certificateFailure(error, 'OpenCode')?.message ??
            'OAuth exchange failed due to a network error. Please try again.',
          accounts,
        }
      } finally {
        oauthPending.delete(key)
      }
    }

    // -- existing flows ----------------------------------------------------
    let storage = await loadAccounts(accountStoragePath)
    if (action.type === 'status' && storage) {
      let mainAccessToken: string | undefined
      if (latestGetAuth) {
        try {
          const auth = await latestGetAuth()
          if (auth.type === 'oauth')
            mainAccessToken = mainServedAccessToken ?? auth.access
        } catch {}
      }
      storage = await ensureProfilesForQuotaDisplay(
        storage,
        mainAccessToken,
        AbortSignal.timeout(3_000),
        mainBoundAccountIdentity,
      )
    }
    const statusProjection =
      action.type === 'status'
        ? ((await buildAccountDialogProjection(
            storage,
          )) satisfies AccountCommandStatusProjection)
        : undefined
    const result = await executeAccountCommand({
      argumentsText,
      storage: storage ?? { version: 1, accounts: [] },
      path: accountStoragePath,
      claustrum:
        action.type === 'status' && !statusProjection
          ? await detectClaustrumConnection(
              getConfiguredClaustrumConnectionFile(),
            )
          : undefined,
      statusProjection,
      transition: async (mode) => ({
        text:
          mode === 'claustrum'
            ? 'Run `npx @cortexkit/opencode-anthropic-auth setup` to enroll and activate scoped custody safely while OpenCode is stopped.'
            : 'Local exit requires replacing the OpenCode auth tombstone with a verified local OAuth login while OpenCode is stopped. Do not change custody mode alone.',
      }),
      resetEnrollment: async () => {
        const reset = await resetClaustrumEnrollmentState(
          getHostClaustrumEnrollmentPaths('opencode'),
          CLAUSTRUM_OPENCODE_ENROLLMENT_NAME,
        )
        switch (reset) {
          case 'reset':
            return {
              text: 'Terminal Claustrum enrollment state cleared. Run setup to enroll OpenCode again.',
            }
          case 'idle':
            return {
              text: 'No Claustrum enrollment state to reset. Run setup to enroll OpenCode.',
            }
          case 'refused-pending':
            return {
              // A pending state may hold a request the vault already stored
              // under this secret, so the menu keeps refusing and points at
              // setup, which replays the same secret and resumes that request.
              text: 'An enrollment request may still be in progress. Quit OpenCode and run setup again; it picks up the same request.',
            }
          case 'refused-approved':
            return {
              text: 'Claustrum enrollment is already approved. Revoke it in Claustrum before removing local enrollment state.',
            }
          case 'busy':
            return {
              text: 'Another process is updating Claustrum enrollment; retry shortly.',
            }
          case 'refused':
            return {
              text: 'Claustrum enrollment was not reset: its files or their folder failed a safety check. Nothing was changed. Check that they belong to you and that no other user can change them.',
            }
        }
      },
    })

    // These persistence helpers call the native account runtime, which logs
    // committed changes. Command parsing must not log attempted mutations.
    if (result.updated) {
      if (
        result.updated.action === 'enable' ||
        result.updated.action === 'disable'
      ) {
        await setAccountEnabledPersistent(
          result.updated.id,
          result.updated.action === 'enable',
          accountStoragePath,
        )
      } else if (result.updated.action === 'remove') {
        await removeAccountPersistent(result.updated.id, accountStoragePath)
        forgetRoundAccount(result.updated.id)
      } else if (result.updated.action === 'reorder') {
        await reorderAccountsPersistent(
          result.updated.newOrder ?? result.updated.previousOrder ?? [],
          accountStoragePath,
          result.updated.id,
        )
      } else if (result.updated.action === 'reset-backoff') {
        await resetNativeBackoff('main')
        quotaManager.clearMainBackoff()
        logger.info('commands', 'native main refresh and quota backoff cleared')
      }

      const updatedStorage = await loadAccounts(accountStoragePath)
      if (latestGetAuth) {
        try {
          const auth = await latestGetAuth()
          writeSidebarState(updatedStorage, {
            activeId: lastSidebarRouting.activeId,
            route: lastSidebarRouting.route,
            mainAccessToken: auth.access,
            mainRefreshToken: auth.refresh,
            routingAuthoritative: false,
          })
        } catch {
          // auth not yet available — sidebar will refresh on next request
        }
      }
    }

    const updatedStorage = await loadAccounts(accountStoragePath)
    const accounts = buildAccountList(
      updatedStorage ?? { version: 1, accounts: [] },
    )
    return { text: result.text, accounts, statusProjection }
  }

  async function buildAccountDialogProjection(
    storageOverride?: Awaited<ReturnType<typeof loadAccounts>>,
  ): Promise<AccountDialogKnobs> {
    const storage = storageOverride ?? (await loadAccounts(accountStoragePath))
    const accountStorage = storage ?? createEmptyStorage()
    const accounts = buildAccountList(accountStorage).map((account) => {
      const stored = accountStorage.accounts.find(
        (candidate) => candidate.id === account.id,
      )
      const claustrumGate =
        account.role === 'main'
          ? ('na' as const)
          : stored &&
              isOAuthAccount(stored) &&
              isFallbackAccountVaultServed(stored.id, accountStorage)
            ? ('on' as const)
            : ('off' as const)
      const custodyState = custodyStateFor(account, storage)
      return {
        id: account.id,
        label: account.label,
        role: account.role,
        enabled: account.enabled,
        quotaPercent: account.quotaPercent,
        ...(account.tierLabel && { tierLabel: account.tierLabel }),
        claustrumGate,
        custodyState,
        vaultServed: custodyState === 'on-vault-served',
        vaultReauth: custodyState === 'on-vault-reauth',
      }
    })
    const detection = await detectClaustrumConnection(
      getConfiguredClaustrumConnectionFile(),
    )
    const custodyMode = getClaustrumMode(accountStorage)
    const claustrumEnrollment =
      custodyMode === 'claustrum' && !isVaultHosted()
        ? await readClaustrumEnrollmentStatus(
            getHostClaustrumEnrollmentPaths('opencode'),
            CLAUSTRUM_OPENCODE_ENROLLMENT_NAME,
          )
        : undefined
    return {
      accounts,
      claustrumDetection: detection.status,
      custodyMode,
      ...(claustrumEnrollment && { claustrumEnrollment }),
    }
  }

  async function buildDialogPayload(
    command: CommandModalName,
    args: string,
    sessionId?: string,
  ): Promise<OpenDialogPayload> {
    if (command === 'claude-quota')
      return { command, text: await buildQuotaCommandSummary(), knobs: {} }
    if (command === 'claude-start') {
      const text = await executePersistentStartCommand(args, sessionId)
      return {
        command,
        text,
        knobs: {},
      }
    }
    if (command === 'claude-logging') {
      const text = await executePersistentLoggingCommand(args)
      const storage = await loadAccounts(accountStoragePath)
      return {
        command,
        text,
        knobs: { level: getPersistedLogLevel(storage) ?? 'info' },
      }
    }
    if (command === 'claude-account') {
      const result = await executePersistentAccountCommand(args, sessionId)
      const accountProjection =
        result.statusProjection ?? (await buildAccountDialogProjection())
      const knobs: Record<string, unknown> = {
        accounts: accountProjection.accounts,
        claustrumDetection: accountProjection.claustrumDetection,
        custodyMode: accountProjection.custodyMode,
        custodyModeKnown: true,
        ...(accountProjection.claustrumEnrollment && {
          enrollmentStatus: formatEnrollmentStatus(
            accountProjection.claustrumEnrollment,
            accountProjection.accounts.some(
              (account) => account.role === 'main' && account.vaultServed,
            ),
          ).join('\n'),
        }),
      }
      if ('knobs' in result && result.knobs) {
        Object.assign(knobs, result.knobs)
      }
      return {
        command,
        text: custodyStartupMismatchVerdict
          ? `${result.text}\n\n- Custody startup mismatch: ${custodyStartupMismatchVerdict}`
          : result.text,
        knobs,
      }
    }
    if (command === 'claude-routing') {
      const text = await executePersistentRoutingCommand(args, sessionId)
      const storage = await loadAccounts(accountStoragePath)
      return { command, text, knobs: { mode: getRoutingMode(storage) } }
    }
    if (command === 'claude-fast') {
      const text = await executePersistentFastModeCommand(args)
      const storage = await loadAccounts(accountStoragePath)
      return {
        command,
        text,
        knobs: { enabled: isFastModePersistentlyEnabled(storage) },
      }
    }
    if (command === 'claude-dump') {
      const text = await executePersistentDumpCommand(args)
      const storage = await loadAccounts(accountStoragePath)
      return {
        command,
        text,
        knobs: { enabled: isDumpPersistentlyEnabled(storage) },
      }
    }
    if (command === 'claude-cache') {
      const text = await executePersistentCache1hCommand(args)
      const storage = await loadAccounts(accountStoragePath)
      return {
        command,
        text,
        knobs: {
          enabled: isCache1hPersistentlyEnabled(storage),
          mode: getCache1hPersistentMode(storage),
        },
      }
    }
    if (command === 'claude-cachekeep') {
      const text = await executePersistentCacheKeepCommand(args)
      const storage = await loadAccounts(accountStoragePath)
      return { command, text, knobs: { window: getCacheKeepWindow(storage) } }
    }
    if (command === 'claude-prime') {
      const text = await executePersistentPrimeCommand(args)
      const storage = await loadAccounts(accountStoragePath)
      const enabled = isPrimePersistentlyEnabled(storage)
      return {
        command,
        text,
        knobs: {
          enabled,
          accounts: primeManager.stats(storage),
        },
      }
    }
    if (command !== 'claude-killswitch') {
      const unhandledCommand: never = command
      throw new Error(`Unhandled command modal: ${unhandledCommand}`)
    }

    const storage = await loadAccounts()
    const config = getKillswitchConfig(storage)
    const accountIds = (storage?.accounts ?? [])
      .filter((a) => a.enabled !== false)
      .map((a) => a.id)
    const result = executeKillswitchCommand({
      argumentsText: args,
      config,
      accountIds,
    })
    if (result.updatedConfig) {
      // This persistence call logs only committed setting changes. Keep
      // logging out of the parser so a failed write produces no change event.
      await setKillswitchPersistent(result.updatedConfig)
    }
    return {
      command,
      text: result.text,
      knobs: { config: getKillswitchConfig(await loadAccounts()), accountIds },
    }
  }

  async function applyCommand(_request: ApplyRequest): Promise<ApplyResult> {
    // Old dialog requests return guidance instead of changing accounts or
    // settings. The /claude menu requires confirmation and checks which
    // actions are allowed without an interactive UI before dispatching them.
    return { text: 'Open /claude to manage native Claude settings.', knobs: {} }
  }

  const applyNativeAction: NativeMenuDispatch = async (request, options) => {
    await nativeAccounts.prepareSettingsAction?.()
    if (options.signal?.aborted)
      throw options.signal.reason ?? new Error('Menu action aborted')
    let text: string
    switch (request.action) {
      case 'enable':
      case 'disable':
        await nativeAccounts.setEnabled(
          request.values.id,
          request.action === 'enable',
        )
        text = `Account ${request.values.id} ${request.action}d.`
        break
      case 'remove':
        await nativeAccounts.remove(request.values.id)
        text = `Account ${request.values.id} removed.`
        break
      case 'move-up':
      case 'move-down': {
        const order = (await nativeAccounts.read()).accounts
          .filter((account) => account.id !== 'main')
          .map((account) => account.id)
        const index = order.indexOf(request.values.id)
        if (index < 0) throw new Error('Native account not found')
        const target = index + (request.action === 'move-up' ? -1 : 1)
        if (target >= 0 && target < order.length) {
          const neighbor = order[target]
          if (neighbor === undefined)
            throw new Error('Native account order changed')
          order[target] = request.values.id
          order[index] = neighbor
          await nativeAccounts.reorder(order, request.values.id)
        }
        text = 'Native account order updated.'
        break
      }
      case 'add-apikey':
        // Use this plugin's established API-route defaults when values are
        // omitted: route id = the label, or a random UUID without one; base URL
        // = https://api.kie.ai/claude; auth header = authorization-bearer.
        // The generic native addApi would instead use a random UUID and
        // https://api.anthropic.com with no auth header set.
        text = (
          await executePersistentAccountCommand('', request.sessionId, {
            type: 'add-apikey',
            apiKey: request.values.apiKey,
            label: request.values.label ?? undefined,
            baseURL: request.values.baseURL ?? undefined,
            authHeader: request.values.authHeader ?? undefined,
          })
        ).text
        break
      case 'add-oauth-start':
        text = (
          await executePersistentAccountCommand('', request.sessionId, {
            type: 'add-oauth-start',
          })
        ).text
        break
      case 'add-oauth-finish':
        text = (
          await executePersistentAccountCommand('', request.sessionId, {
            type: 'add-oauth-finish',
            ...request.values,
          })
        ).text
        break
      case 'reset-backoff': {
        await resetNativeBackoff('main', options.signal)
        quotaManager.clearMainBackoff()
        text =
          'Native main refresh and quota backoff cleared; credential validation and quarantine are unchanged.'
        break
      }
      case 'enrollment-reset':
        text = (await executePersistentAccountCommand('enrollment-reset')).text
        break
      case 'quota-refresh':
        text = await buildQuotaCommandSummary(true)
        break
      case 'routing-mode':
        text = await executePersistentRoutingCommand(request.values.mode)
        break
      case 'routing-max-same-account-wait':
        await updateNativeSection('routing', {
          maxSameAccountWait: request.values.maxSameAccountWait,
        })
        text = 'Longest wait on the same account updated.'
        break
      case 'routing-reset':
        text = await executePersistentRoutingCommand('reset', request.sessionId)
        break
      case 'cache-on':
      case 'cache-off':
        text = await executePersistentCache1hCommand(
          request.action === 'cache-on' ? 'on' : 'off',
        )
        break
      case 'cache-mode':
        text = await executePersistentCache1hCommand(
          `mode ${request.values.mode}`,
        )
        break
      case 'cachekeep-always':
        text = await executePersistentCacheKeepCommand('always')
        break
      case 'cachekeep-off':
        text = await executePersistentCacheKeepCommand('off')
        break
      case 'cachekeep-window':
        text = await executePersistentCacheKeepCommand(
          `${request.values.startHour}-${request.values.endHour}`,
        )
        break
      case 'cachekeep-subagents':
        text = await executePersistentCacheKeepCommand(
          `subagents ${request.values.enabled}`,
        )
        break
      case 'dump-on':
      case 'dump-off':
        text = await executePersistentDumpCommand(
          request.action === 'dump-on' ? 'on' : 'off',
        )
        break
      case 'fast-on':
      case 'fast-off':
        text = await executePersistentFastModeCommand(
          request.action === 'fast-on' ? 'on' : 'off',
        )
        break
      case 'prime-on':
      case 'prime-off':
        text = await executePersistentPrimeCommand(
          request.action === 'prime-on' ? 'on' : 'off',
        )
        break
      case 'logging-level':
        text = await executePersistentLoggingCommand(request.values.level)
        break
      case 'killswitch-on':
      case 'killswitch-off':
      case 'killswitch-set': {
        const snapshot = await nativeAccounts.read()
        const accountIds = snapshot.accounts
          .filter((account) => account.id !== 'main')
          .map((account) => account.id)
        requireSettingsSaved(
          await nativeAccounts.updateSettings((settings) => {
            const config = getKillswitchConfig({
              ...settings,
              version: 1,
              accounts: [],
            })
            if (request.action !== 'killswitch-set') {
              const result = executeKillswitchCommand({
                argumentsText:
                  request.action === 'killswitch-on' ? 'on' : 'off',
                config,
                accountIds,
              })
              return { ...settings, killswitch: result.updatedConfig ?? config }
            }
            const accounts = { ...config.accounts }
            const updated: NonNullable<AccountStorage['killswitch']> = {
              ...config,
              accounts,
            }
            for (const entry of request.values.entries) {
              const thresholds = {
                five_hour: entry.fh,
                seven_day: entry.sd,
                ...(entry.scoped === undefined ? {} : { scoped: entry.scoped }),
              }
              if (entry.account === 'main' || entry.account === 'all')
                updated.main = thresholds
              if (entry.account === 'all') {
                for (const id of accountIds) accounts[id] = thresholds
              } else if (entry.account !== 'main')
                accounts[entry.account] = thresholds
            }
            return { ...settings, killswitch: updated }
          }),
        )
        text = 'Native killswitch policy updated.'
        break
      }
      case 'start-fire':
        text = await executePersistentStartCommand('', request.sessionId)
        break
      default: {
        const unsupported: never = request
        throw new Error(`Unsupported native menu action: ${unsupported}`)
      }
    }
    // Account and setting changes are committed before this display update.
    // A held sidebar writer must not delay the menu's action result.
    void refreshSidebarAfterMutation(await loadAccounts()).catch(() => {})
    return {
      ok: true,
      text: text
        .split('\n')
        .filter((line) => !line.includes('/claude-'))
        .join('\n'),
    }
  }

  const dispatchNative: NativeMenuDispatch = async (request, options) => {
    try {
      return await applyNativeAction(request, options)
    } catch (error) {
      if (error instanceof SettingsWriteError)
        return { ok: false, text: error.message }
      throw error
    }
  }

  const readNativeStatus: NativeUiOptions['readStatus'] = async (
    command,
    invocation,
  ) => {
    await nativeAccounts.prepareSettingsAction?.()
    if (command === 'account') {
      const snapshot = await readNativeSnapshotForMenu()
      const roster =
        snapshot.mode === 'claustrum'
          ? await nativeAccounts.vault.read()
          : undefined
      const enrollment =
        snapshot.mode === 'claustrum' && !isVaultHosted()
          ? await readClaustrumEnrollmentStatus(
              getHostClaustrumEnrollmentPaths('opencode'),
              CLAUSTRUM_OPENCODE_ENROLLMENT_NAME,
            )
          : undefined
      return [
        isVaultHosted() ? VAULT_HOST_STATUS : `Custody mode: ${snapshot.mode}`,
        ...(enrollment
          ? formatEnrollmentStatus(
              enrollment,
              snapshot.accounts.some(
                (account) =>
                  account.id === 'main' &&
                  account.source === 'vault' &&
                  nativeAccountCanServe(account),
              ),
            )
          : []),
        ...snapshot.accounts.map(
          (account) =>
            `${account.label ?? account.id} [${account.id === 'main' ? 'main' : 'fallback'}] ${account.enabled ? 'enabled' : 'disabled'} — ${account.source}${account.state ? ` (${formatNativeAccountState(account)})` : ''}${formatOAuthAccountTier(account.profile) ? ` — ${formatOAuthAccountTier(account.profile)}` : ''}`,
        ),
        ...(roster?.complete === false
          ? ['The vault account list is incomplete.']
          : []),
      ].join('\n')
    }
    const modalNames = {
      account: 'claude-account',
      quota: 'claude-quota',
      routing: 'claude-routing',
      killswitch: 'claude-killswitch',
      cache: 'claude-cache',
      cachekeep: 'claude-cachekeep',
      dump: 'claude-dump',
      logging: 'claude-logging',
      fast: 'claude-fast',
      prime: 'claude-prime',
    } satisfies Record<
      Parameters<NativeUiOptions['readStatus']>[0],
      CommandModalName
    >
    const payload = await buildDialogPayload(
      modalNames[command],
      '',
      invocation.sessionId,
    )
    const summary = payload.text
      .split('\n')
      .filter((line) => !line.includes('/claude-'))
      .join('\n')
    const status = nativeAccounts.getSettingsStatus?.()
    const modeStatus = nativeAccounts.getSettingsModeStatus?.()
    if (!status)
      return [
        summary,
        ...(modeStatus ? [modeStatus] : []),
        `Settings file: ${await nativeAccounts.getSettingsPath()}`,
        ...(nativeAccounts.getRelayStatusNotes?.() ?? []),
      ].join('\n')
    const { file } = status
    return [
      summary,
      ...(modeStatus ? [modeStatus] : []),
      `Settings file: ${file.file}`,
      ...(file.missing
        ? ['Settings file is missing; a menu write will recreate it.']
        : [`Settings file state: ${file.state}`]),
      ...(file.recreated
        ? ['Settings file was recreated by a menu write.']
        : []),
      ...file.invalidKeys.map((key) => `Invalid setting: ${key}`),
      ...file.ignoredModelKeys.map(
        ({ setting, model }) => `Ignored model key: ${setting}.${model}`,
      ),
      ...file.duplicateKeys.map((key) => `Duplicate setting: ${key}`),
      ...claudeGatewayStatusNotes(file.gatewayIgnored, status.values.gateway),
      ...(nativeAccounts.getRelayStatusNotes?.() ?? []),
      'Settings (no model):',
      ...Object.entries(status.values).map(
        ([key, value]) => `  ${key}: ${JSON.stringify(value)}`,
      ),
      ...Object.entries(status.modelOverrides).flatMap(([key, rows]) =>
        (rows ?? []).map(
          ({ model, value }) => `  ${key} [${model}]: ${JSON.stringify(value)}`,
        ),
      ),
    ].join('\n')
  }
  const nativeCommands = new Map<
    string,
    { interactive: boolean; command: ReturnType<typeof createNativeCommand> }
  >()
  function getNativeCommand(sessionId: string) {
    const interactive = isTuiConnected(sessionId)
    let entry = nativeCommands.get(sessionId)
    if (!entry || entry.interactive !== interactive) {
      entry = {
        interactive,
        command: createNativeCommand({
          host: 'opencode',
          dispatch: dispatchNative,
          readStatus: readNativeStatus,
          readAccounts: () => nativeAccounts.read(),
          readSeparateHostLoginNotice: async () => {
            if ((await readNativeEnrollmentMode('opencode')) !== 'local')
              return false
            const snapshot = await nativeAccounts.read()
            const phase = nativeMigrationAuthorityPhase(
              await readNativeMigrationJournal(nativePaths),
            )
            return (
              snapshot.mode === 'local' &&
              (phase === 'committed' || phase === 'retired') &&
              snapshotHasServableLocalOAuth(snapshot) &&
              isRealHostLogin(await latestHostGetAuth?.())
            )
          },
          interactive,
        }),
      }
      nativeCommands.set(sessionId, entry)
    }
    return entry.command
  }

  function quotaBar(pct: number, width = 10): string {
    const filled = Math.max(0, Math.min(Math.round((pct / 100) * width), width))
    return '█'.repeat(filled) + '░'.repeat(width - filled)
  }

  function quotaLine(label: string, pct: number): string {
    return `${label}  ${quotaBar(pct)}  ${String(Math.round(pct)).padStart(3)}%`
  }

  function formatResetIn(resetsAt: string | undefined): string {
    if (!resetsAt) return ''
    const ts = parseQuotaResetTime(resetsAt)
    if (Number.isNaN(ts)) return ''
    const ms = ts - Date.now()
    if (ms <= 0) return 'resets now'
    const mins = Math.floor(ms / 60_000)
    if (mins < 1) return 'resets <1m'
    if (mins < 60) return `resets ${mins}m`
    const hrs = Math.floor(mins / 60)
    const rm = mins % 60
    return rm > 0 ? `resets ${hrs}h${rm}m` : `resets ${hrs}h`
  }

  function showQuotaToast(
    quota: OAuthQuotaSnapshot | null,
    fallbacks?: Array<{
      id: string
      label?: string
      quota?: OAuthQuotaSnapshot
    }>,
    activeAccountId?: string,
  ) {
    const sections: string[] = []
    let globalMaxUsed = 0

    // Main account
    if (quota) {
      const fh = quota.five_hour
      const sd = quota.seven_day
      if (fh || sd) {
        const mainActive = activeAccountId === 'main'
        const status = mainActive ? 'active' : 'idle'
        const reset = formatResetIn(fh?.resetsAt)
        const lines: string[] = [
          `main · ${status}${reset ? ` (${reset})` : ''}`,
        ]
        if (fh) {
          lines.push(quotaLine('5h', fh.usedPercent))
          globalMaxUsed = Math.max(globalMaxUsed, fh.usedPercent)
        }
        if (sd) {
          lines.push(quotaLine('7d', sd.usedPercent))
          globalMaxUsed = Math.max(globalMaxUsed, sd.usedPercent)
        }
        sections.push(lines.join('\n'))
      }
    }

    // Fallback accounts
    if (fallbacks?.length) {
      for (const fb of fallbacks) {
        const q = fb.quota
        if (!q) continue
        const fh = q.five_hour
        const sd = q.seven_day
        if (!fh && !sd) continue
        const name = fb.label || 'alt'
        const fbActive = activeAccountId === fb.id
        const status = fbActive ? 'active' : 'idle'
        const fbReset = formatResetIn(fh?.resetsAt)
        const lines: string[] = [
          `${name} · ${status}${fbReset ? ` (${fbReset})` : ''}`,
        ]
        if (fh) {
          lines.push(quotaLine('5h', fh.usedPercent))
          globalMaxUsed = Math.max(globalMaxUsed, fh.usedPercent)
        }
        if (sd) {
          lines.push(quotaLine('7d', sd.usedPercent))
          globalMaxUsed = Math.max(globalMaxUsed, sd.usedPercent)
        }
        sections.push(lines.join('\n'))
      }
    }

    if (!sections.length) return
    const message = sections.join('\n\n')
    const variant =
      globalMaxUsed >= 90 ? 'error' : globalMaxUsed >= 70 ? 'warning' : 'info'

    // biome-ignore lint/suspicious/noExplicitAny: SDK client.tui type not exposed to server plugins
    void (client.tui as any)
      ?.showToast?.({
        body: {
          title: 'Claude Quota',
          message,
          variant,
          duration: variant === 'error' ? 8000 : 5000,
        },
      })
      ?.catch?.(() => {})
  }

  if (ctx.directory) {
    const rpcDir = getRpcDir(ctx.directory)
    try {
      rpcServerAdoption = await adoptRpcServer(rpcDir, () =>
        startRpcServer({
          dir: rpcDir,
          drain: drainNotifications,
          apply: applyCommand,
          applyMenu: async (request) => {
            await nativeAccounts.prepareSettingsAction?.()
            return getNativeCommand(request.sessionId ?? '').apply(request)
          },
        }),
      )
    } catch {
      logger.warn('rpc', 'native menu server unavailable')
    }
  }

  const plugin = {
    'experimental.chat.messages.transform': async (
      _input: Record<string, never>,
      output: { messages: { info?: unknown }[] },
    ) => {
      const messages = output.messages as Parameters<
        typeof markOpenCodeEffortTransitions
      >[0]
      billingLineageTracker.observeMessages(messages)
      const plan = markOpenCodeEffortTransitions(messages)
      if (plan) {
        effortPlanTracker.record(plan)
        return
      }
      const currentUser = messages.findLast(
        (message) => message.info?.role === 'user',
      )
      const sessionId = currentUser?.info?.sessionID
      const messageId = currentUser?.info?.id
      if (typeof sessionId === 'string' && typeof messageId === 'string') {
        effortPlanTracker.clear(sessionId, messageId)
      }
    },
    'chat.message': async (
      {
        sessionID,
      }: {
        sessionID: string
      },
      output: { message: { id: string }; parts: unknown[] },
    ) => {
      laneStartTracker.observeSyntheticMessage({
        sessionId: sessionID,
        messageId: output.message.id,
        parts: output.parts,
      })
    },
    'chat.headers': async (
      {
        sessionID,
        agent,
        message,
        model,
      }: {
        sessionID: string
        agent?: string
        message: { id: string }
        model?: { providerID?: string }
      },
      output: { headers: Record<string, string> },
    ) => {
      if (model?.providerID !== 'anthropic') return
      if (isAuxiliaryAgent(agent))
        output.headers[REQUEST_CLASS_REQUEST_HEADER] = 'auxiliary'
      if (agent === 'title' || agent === 'compaction' || agent === 'summary')
        output.headers[BILLING_REQUEST_KIND_HEADER] =
          agent === 'title' ? 'title' : 'compaction'
      laneStartTracker.markHeaders({
        sessionId: sessionID,
        messageId: message.id,
        headers: output.headers,
      })
      effortPlanTracker.markHeaders({
        sessionId: sessionID,
        messageId: message.id,
        headers: output.headers,
      })
      billingLineageTracker.markHeaders({
        sessionId: sessionID,
        messageId: message.id,
        headers: output.headers,
      })
    },
    event: async ({ event }: { event: unknown }) => {
      const value = event as unknown as {
        type?: string
        properties?: {
          sessionID?: string
          info?: {
            id?: string
            sessionID?: string
            role?: string
          }
          status?: { type?: string }
          messageID?: string
        }
      }
      const info = value.properties?.info
      const sessionId =
        value.properties?.sessionID ?? info?.sessionID ?? info?.id
      if (!sessionId) return

      if (value.type === 'session.idle') {
        stickyQuotaRetries.clear(sessionId)
        flushRoundDesktopNotice(sessionId)
      } else if (
        (value.type === 'session.status' &&
          value.properties?.status?.type !== 'idle') ||
        (value.type === 'message.updated' &&
          info?.role === 'user' &&
          !isDesktopNoticeMessage(sessionId, info.id))
      )
        desktopNoticeIdle.delete(sessionId)

      if (
        value.type === 'session.deleted' ||
        value.type === 'message.removed'
      ) {
        billingLineageTracker.clearSession(sessionId)
      }

      if (value.type === 'session.deleted') {
        rounds.forgetSession(sessionId)
        stickyQuotaRefusals.clear(sessionId)
        roundAccounts.delete(sessionId)
        roundNotices.forget(sessionId)
        pendingRoundDesktopNotices.delete(sessionId)
        desktopNoticeIdle.delete(sessionId)
        latestSessionSends.delete(sessionId)
        stickyQuotaRetries.clear(sessionId)
        sessionCacheActivity.forget(sessionId)
        messageThreads.forget(sessionId)
        cacheKeepRestart.forget(sessionId, true)
        nativeCommands.delete(sessionId)
        oauthPending.delete(sessionId)
        laneStartTracker.clearSession(sessionId)
        desktopNoticeMessageIds.delete(sessionId)
      }
    },
    config: async (config: { command?: Record<string, unknown> }) => {
      const commands = { ...(config.command ?? {}) }
      // Retire only commands owned by this plugin; unrelated user commands stay.
      for (const command of COMMAND_MODAL_NAMES) delete commands[command]
      config.command = {
        ...commands,
        claude: {
          template: 'claude',
          description:
            'Manage Claude accounts, quotas, routing, and cache settings.',
        },
      }
    },
    'experimental.chat.system.transform': async (
      input: {
        sessionID?: string
        model?: { providerID?: string; api?: { npm?: string } }
      },
      output: { system: string[] },
    ) => {
      if (!shouldInjectParallelToolPrompt(input)) return
      appendParallelToolPrompt(output.system)
    },
    provider: {
      id: 'anthropic',
      async models(
        provider: { models: Record<string, AnthropicProviderModel> },
        context: { auth?: { type?: string } },
      ) {
        const models = applyNativeAdaptiveEffortVariants(
          addNativeClaudeModels(provider.models),
        )
        // Zero OAuth model costs by default (quota-based, not per-token billed).
        // Opt out via persisted config costZeroing.enabled=false to show real costs.
        const storage =
          nativeAccounts.resolveSettings?.(
            initialStorage ?? createEmptyStorage(),
          ) ?? initialStorage
        if (
          context.auth?.type !== 'oauth' ||
          !isCostZeroingEnabled(storage ?? {})
        )
          return models
        return zeroModelCosts(models)
      },
    },
    'command.execute.before': async (input: {
      command: string
      arguments: string
      sessionID: string
    }) => {
      if (input.command !== 'claude') return
      await nativeAccounts.prepareSettingsAction?.()
      const payload = await getNativeCommand(input.sessionID).open(
        input.sessionID,
      )
      // A TUI that polled this session within the last few seconds is running
      // (possibly busy); queue the menu for it and never fall back to text.
      // OpenCode Desktop has no TUI to wait for, and a session whose last wait
      // found none (with no poll since) is not waited on again: both get the
      // text menu at once. Otherwise give a TUI that has just started or just
      // opened the session a short time to take the menu. If no TUI takes it
      // in time, reply in the chat, which OpenCode shows without the plugin's
      // TUI part, and say how to load that part, once per session.
      let pickedUp = isTuiConnected(input.sessionID)
      let notice = false
      if (pickedUp) pushNotification(payload, input.sessionID)
      else if (!isOpenCodeDesktop() && !missedTuiPickup(input.sessionID)) {
        pickedUp = await pushNotificationAwaitingPickup(
          payload,
          input.sessionID,
          {
            timeoutMs:
              runtimeOverrides.tuiPickupTimeoutMs ?? CLAUDE_MENU_TUI_PICKUP_MS,
            setTimeout: runtimeTimers.setTimeout,
            clearTimeout: runtimeTimers.clearTimeout,
          },
        )
        notice = !pickedUp
      }
      if (!pickedUp) {
        const text = [
          ...(notice ? [claudeMenuNoTuiNotice(), ''] : []),
          payload.menu.title,
          ...payload.menu.sections.flatMap((section) => [
            `\n## ${section.title}`,
            ...section.lines,
            ...section.items.map(
              (item) =>
                `${item.label}${item.detail ? ` — ${item.detail}` : ''}`,
            ),
          ]),
        ].join('\n')
        await sendIgnoredMessage(ctx, input.sessionID, text)
      }
      cleanAbort()
    },
    auth: {
      provider: 'anthropic',
      async loader(
        hostGetAuth: () => Promise<{
          type: string
          access?: string
          refresh?: string
          expires?: number
        }>,
        _provider: { models: Record<string, { cost: unknown }> },
      ) {
        latestGetActivation = async () => {
          const current = await hostGetAuth()
          return {
            type: current.type,
            active: isCustodyTombstoneOAuth(current, 'anthropic'),
          }
        }
        latestHostGetAuth = hostGetAuth
        const activation = await hostGetAuth()
        if (activation.type !== 'oauth') {
          for (const accountId of roundAccounts.values())
            forgetRoundAccount(accountId)
        }
        // Stock API-key authentication is not owned by the OAuth vault path.
        if (activation.type !== 'oauth') return {}
        // Enrollment and account availability can change while OpenCode is
        // running. Always install the Anthropic request handler; it rechecks
        // enrollment, the host marker and roster before authorizing each send.
        const startupMode = await readNativeEnrollmentMode('opencode').catch(
          () => undefined,
        )
        if (
          !bootProfileHydrationStarted &&
          isCustodyTombstoneOAuth(activation, 'anthropic') &&
          process.env.OPENCODE_ANTHROPIC_AUTH_DISABLE_PROFILE_HYDRATION !== '1'
        ) {
          // Show native account tiers before the first model request, without
          // making provider initialization wait for profile network or storage.
          bootProfileHydrationStarted = true
          const hydration = readNativeSnapshotForDisplay(
            profileHydrationShutdown.signal,
          )
            .then((snapshot) => {
              if (!profileHydrationShutdown.signal.aborted)
                return writeSidebarState(snapshot.policyStorage, {
                  ...lastSidebarRouting,
                  routingAuthoritative: false,
                })
            })
            .catch(() => {
              if (!profileHydrationShutdown.signal.aborted)
                logger.debug(
                  'quota',
                  'startup account profile hydration failed',
                )
            })
          profilePublications.add(hydration)
          void hydration.then(() => profilePublications.delete(hydration))
        }
        function requireNativeActivation(
          currentActivation: unknown,
          separateLocalLogin = false,
        ) {
          if (
            !isCustodyTombstoneOAuth(currentActivation, 'anthropic') &&
            !(separateLocalLogin && isRealHostLogin(currentActivation))
          )
            throw new Error(
              'Native OAuth requires inert OpenCode activation; run offline setup',
            )
        }
        async function requireCurrentNativeActivation(
          separateLocalLogin: boolean,
        ) {
          // Native authorization checks pool authority and the selected account
          // before dispatch. This fence only rechecks the host slot and custody;
          // the separate local login never supplies credential material.
          requireNativeActivation(
            await hostGetAuth(),
            separateLocalLogin &&
              (await readNativeEnrollmentMode('opencode')) === 'local',
          )
        }
        const getAuth = async (
          modelId?: string,
          signal?: AbortSignal,
          deferCredential = false,
          laneStartRequest = false,
          spentVaultRetries?: Set<string>,
          vaultOmissions?: VaultOmissions,
        ) => {
          const currentActivation = await hostGetAuth()
          if (currentActivation.type !== 'oauth')
            return {
              type: currentActivation.type,
              access: '',
              expires: 0,
              refresh: undefined,
              nativeAccountIdentity: undefined,
              nativeRoutingLineage: undefined,
              nativeLocalSource: undefined,
              nativeScopedAttempt: undefined,
              modelDenied: false,
              credentialUnavailable: false,
              credentialFailure: undefined,
              deferred: false,
            }
          const mode = await readNativeEnrollmentMode('opencode')
          if (
            mode === 'claustrum' &&
            !isExactNativePlaceholder(currentActivation)
          )
            throw new Error(
              'This host uses the credential vault, but OpenCode holds a separate Anthropic login. Remove it and choose the vault login, or disconnect from the vault.',
            )
          assertNativeEnvironment()
          const primarySnapshot = vaultOmissions?.size
            ? await nativeAccounts.read()
            : await readNativeAccountsForRequest(nativeAccounts, signal)
          signal?.throwIfAborted()
          const authority =
            mode === 'claustrum'
              ? 'committed'
              : nativeMigrationAuthorityPhase(
                  await readNativeMigrationJournal(nativePaths),
                )
          const localOAuthServable =
            snapshotHasServableLocalOAuth(primarySnapshot)
          requireNativeActivation(
            currentActivation,
            mode === 'local' &&
              (authority === 'committed' || authority === 'retired') &&
              localOAuthServable,
          )
          if (
            mode === 'claustrum' &&
            !primarySnapshot.accounts.some(
              (account) =>
                account.type === 'oauth' && nativeAccountCanServe(account),
            )
          )
            throw new NativeVaultNoAccountError(
              undefined,
              primarySnapshot.accounts.some(
                (account) =>
                  account.enabled && account.state === 'needs_reauth',
              ) ||
                [...(vaultOmissions?.values() ?? [])].some(
                  (error) => error?.code === 'sign-in-required',
                ),
            )
          const dimensions = fallbackCustodyDimensions(
            primarySnapshot.policyStorage,
          )
          try {
            reconcileCustodyStartup({
              mode: mode === 'claustrum' ? 'C' : 'L',
              main: mainCustodyDimension(currentActivation),
              fallbacks: mode === 'claustrum' ? 'T' : dimensions.fallbacks,
              evidence: 'V',
              authority,
              localOAuthServable,
            })
            custodyStartupMismatchVerdict = undefined
          } catch (error) {
            if (error instanceof CustodyStateMismatchError)
              custodyStartupMismatchVerdict = error.verdict
            throw error
          }
          headerRoutingPolicyStorage = primarySnapshot.policyStorage
          const primaryAccount = primarySnapshot.accounts.find(
            (account) => account.id === 'main',
          )
          const primaryBinding = primaryAccount?.binding
          const primaryRoutingQuota = primaryAccount
            ? routingAccountQuota(primaryAccount, primarySnapshot.policyStorage)
            : undefined
          const primaryRoutingStorage =
            primaryRoutingQuota && primaryRoutingQuota !== primaryAccount?.quota
              ? {
                  ...primarySnapshot.policyStorage,
                  quota: {
                    ...primarySnapshot.policyStorage.quota,
                    mainQuota: primaryRoutingQuota,
                  },
                }
              : primarySnapshot.policyStorage
          const primaryObservation = currentHeaderRoutingObservation(
            'main',
            localHeaderRoutingLineage(primaryBinding),
            primaryAccount?.accountIdentity,
            primarySnapshot.policyStorage,
          )
          const primaryHeaderExhaustionProven = Boolean(
            primaryBinding &&
              primaryObservation?.lineage ===
                localHeaderRoutingLineage(primaryBinding) &&
              primaryObservation?.generalExhausted === true,
          )
          if (
            primaryAccount &&
            primaryBinding &&
            (!mainQuotaCredentialEpoch ||
              primaryBinding.rowId !== mainQuotaCredentialEpoch.rowId ||
              primaryBinding.credentialEpoch >
                mainQuotaCredentialEpoch.credentialEpoch)
          ) {
            // An explicit replacement clears persisted quota, even when the
            // verified account UUID stays the same. Clear the matching cache
            // and fence old polls too; ordinary token refresh keeps its epoch.
            quotaManager.clearMain()
            quotaManager.setMainQuotaAccountIdentity(
              primaryAccount.accountIdentity,
            )
            mainQuotaCredentialEpoch = {
              rowId: primaryBinding.rowId,
              credentialEpoch: primaryBinding.credentialEpoch,
            }
          }
          if (
            deferCredential &&
            (getRoutingMode(primarySnapshot.policyStorage) ===
              'fallback-first' ||
              mainProviderRestriction(
                primaryRoutingStorage,
                primaryAccount?.accountIdentity,
                primaryHeaderExhaustionProven,
                includedBlocker(
                  primaryAccount,
                  primarySnapshot.policyStorage,
                  modelId,
                ),
              ))
          ) {
            const primary = primarySnapshot.accounts.find(
              (account) => account.id === 'main',
            )
            signal?.throwIfAborted()
            return {
              type: 'oauth',
              access: '',
              expires: 0,
              refresh: undefined,
              nativeAccountIdentity: primary?.accountIdentity,
              nativeRoutingLineage: primary?.binding
                ? localHeaderRoutingLineage(primary.binding)
                : undefined,
              nativeLocalSource: undefined,
              nativeScopedAttempt: undefined,
              modelDenied: false,
              credentialUnavailable: false,
              credentialFailure: undefined,
              deferred: true,
            }
          }
          let credential: NativeOAuthAuthorization | undefined
          let denied: NativeAccountView | undefined
          let unavailable: NativeAccountView | undefined
          let credentialFailure: NativeCredentialUnavailableError | undefined
          let triedExpiredScopeRefresh = false
          const omitted = vaultOmissions?.has('main')
          try {
            if (omitted) unavailable = primaryAccount
            else
              credential = await authorizeOAuth(
                'main',
                signal,
                undefined,
                modelId,
                'serve',
                primarySnapshot,
                undefined,
                undefined,
                laneStartRequest ? { refreshRetry: false } : undefined,
                spentVaultRetries,
              )
          } catch (error) {
            if (isVaultRefusalForRequest(error, laneStartRequest)) throw error
            if (error instanceof NativeUnsupportedCredentialError) throw error
            if (certificateFailure(error, 'OpenCode')) throw error
            // Main is still being saved by another writer: retry the request
            // rather than treat main as unavailable and route elsewhere.
            if (isNativeTransientAccountError(error)) throw error
            if (error instanceof NativeModelPolicyError) {
              denied = error.account
              // Recheck a stale limit for this model before moving the request
              // to another account. A neutral usage poll grants no permission
              // to send the model; authorization checks the new reading again.
              const scopedWindow = getScopedQuotaWindowForModel(
                denied.quota,
                modelId,
              )
              const scopedExpired = quotaWindowHasReset(
                scopedWindow,
                runtimeNow(),
              )
              const scopedStale =
                scopedWindow !== undefined &&
                (!Number.isFinite(scopedWindow.checkedAt) ||
                  (scopedWindow.checkedAt ?? 0) + error.checkIntervalMs <=
                    Date.now())
              // A used-up login already has its check, which this request
              // waited for if no other login could serve.
              const usedUp = includedBlocker(
                denied,
                primarySnapshot.policyStorage,
                modelId,
              )
              if (
                !usedUp &&
                (scopedExpired ||
                  scopedStale ||
                  (!quotaSnapshotHasStandardWindows(denied.quota) &&
                    !quotaSnapshotModelScopeIsExhausted(denied.quota, modelId)))
              ) {
                try {
                  triedExpiredScopeRefresh = scopedExpired
                  await nativeAccounts.fetchQuota(
                    'main',
                    undefined,
                    signal,
                    undefined,
                    scopedExpired ? 'admission' : undefined,
                  )
                  credential = await authorizeOAuth(
                    'main',
                    signal,
                    undefined,
                    modelId,
                    'serve',
                    undefined,
                    undefined,
                    undefined,
                    laneStartRequest ? { refreshRetry: false } : undefined,
                    spentVaultRetries,
                  )
                  denied = undefined
                } catch (retryError) {
                  if (isVaultRefusalForRequest(retryError, laneStartRequest))
                    throw retryError
                  if (certificateFailure(retryError, 'OpenCode'))
                    throw retryError
                  if (isNativeTransientAccountError(retryError))
                    throw retryError
                  if (retryError instanceof NativeModelPolicyError)
                    denied = retryError.account
                  else if (
                    retryError instanceof NativeCredentialUnavailableError
                  ) {
                    unavailable = retryError.account
                    credentialFailure = retryError
                  }
                }
              }
            } else if (error instanceof NativeCredentialUnavailableError) {
              unavailable = error.account
              credentialFailure = error
            }
          }
          signal?.throwIfAborted()
          return {
            type: 'oauth',
            access: credential?.accessToken ?? '',
            expires: credential?.expires ?? 0,
            refresh: undefined,
            nativeRoutingLineage:
              headerRoutingLineage(
                credential?.localSubject,
                credential?.scopedAttempt,
              ) ??
              (primaryAccount?.binding
                ? localHeaderRoutingLineage(primaryAccount.binding)
                : undefined),
            nativeAccountIdentity:
              credential?.accountIdentity ??
              denied?.accountIdentity ??
              unavailable?.accountIdentity,
            modelDenied: Boolean(denied),
            triedExpiredScopeRefresh,
            credentialUnavailable: Boolean(unavailable || omitted),
            credentialFailure,
            deferred: false,
            nativeLocalSource: credential?.localSource,
            nativeScopedAttempt: credential?.scopedAttempt,
          }
        }
        latestGetAuth = getAuth
        const auth: {
          type: string
          access: string
          refresh?: string
          expires: number
        } = { type: 'oauth', access: '', expires: 0 }
        if (auth.type === 'oauth') {
          const initialSnapshot = await nativeAccounts
            .read()
            .catch(() => undefined)
          const initialMain = initialSnapshot?.accounts.find(
            (account) => account.id === 'main',
          )
          mainAccountId =
            initialMain?.binding?.rowId ?? initialMain?.accountIdentity
          mainQuotaAccountId ??= initialMain?.accountIdentity ?? mainAccountId
          if (auth.access) {
            await resolveMainQuotaAccountIdentity(auth.access)
          }
          async function refreshMainAccessToken(
            rejectedAccess?: string,
            modelId?: string,
            signal?: AbortSignal,
          ) {
            const separateLocalLogin = isRealHostLogin(await hostGetAuth())
            // Recheck host admission before and after awaiting native credentials.
            await requireCurrentNativeActivation(separateLocalLogin)
            signal?.throwIfAborted()
            const credential = await authorizeOAuth(
              'main',
              signal,
              rejectedAccess,
              modelId,
              'refresh',
            )
            await requireCurrentNativeActivation(separateLocalLogin)
            signal?.throwIfAborted()
            return credential.accessToken
          }

          function startMainBackgroundRefresh() {
            if (mainBackgroundRefreshTimer)
              runtimeTimers.clearInterval(mainBackgroundRefreshTimer)
            const run = async () => {
              try {
                const storage = await loadAccounts(accountStoragePath)
                if (!mainRefreshEnabled(storage)) return
                const latestAuth = await getAuth()
                if (latestAuth.type !== 'oauth') return
                if (
                  latestAuth.nativeLocalSource === 'rotated' ||
                  latestAuth.nativeLocalSource === 'adopted'
                )
                  return
                if (
                  latestAuth.expires &&
                  latestAuth.expires - Date.now() >
                    mainRefreshBeforeExpiryMs(storage)
                )
                  return
                await refreshMainAccessToken()
              } catch {
                logger.warn(
                  'refresh',
                  'native main OAuth background refresh unavailable',
                )
              }
            }
            mainBackgroundRefreshTimer = runtimeTimers.setInterval(() => {
              void run()
            }, MAIN_AUTH_REFRESH_TICK_MS +
              jitterMs(MAIN_AUTH_REFRESH_TICK_JITTER_MS))
            mainBackgroundRefreshTimer.unref?.()
          }

          if (startupMode === 'local') startMainBackgroundRefresh()
          quotaManager.seedFallbacksFromAccounts(
            (initialStorage?.accounts ?? []).filter(isOAuthAccount),
          )
          const initialSidebarRouting = await resolveInitialSidebarRouting(() =>
            loadAccounts(accountStoragePath),
          ).catch(() => ({
            freshStorage: null,
            activeId: undefined,
            route: 'main' as const,
          }))
          await writeSidebarState(initialSidebarRouting.freshStorage, {
            activeId: initialSidebarRouting.activeId,
            route: initialSidebarRouting.route,
            mainAccessToken: auth.access,
            routingAuthoritative: false,
          })

          function isReplayableRequest(
            input: string | URL | Request,
            body: RequestInit['body'] | null | undefined,
          ) {
            if (input instanceof Request && input.body) return false
            return body == null || typeof body === 'string'
          }

          function isSubagentRequest(headers: Headers) {
            return headers.has('x-parent-session-id')
          }

          /**
           * A streamed rate limit is an `error` event whose `error.type` is
           * `rate_limit_error`. Parsing the event's JSON also reads escaped
           * spellings; reply text that merely mentions rate limits is not one.
           */
          function isStreamingRateLimitEvent(data: string) {
            let parsed: unknown
            try {
              parsed = JSON.parse(data)
            } catch {
              return false
            }
            if (typeof parsed !== 'object' || parsed === null) return false
            const error: unknown = Reflect.get(parsed, 'error')
            return (
              Reflect.get(parsed, 'type') === 'error' &&
              typeof error === 'object' &&
              error !== null &&
              Reflect.get(error, 'type') === 'rate_limit_error'
            )
          }

          function mainQuotaRoutingEnabled(
            storage: Awaited<ReturnType<typeof loadAccounts>>,
          ) {
            return readThreeWayBoolean(storage?.quota?.enabled, false)
          }

          async function inspectStreamingRateLimit(
            response: Response,
            trace?: PerfTrace,
          ) {
            if (!response.body || response.status !== 200) {
              trace?.mark('inspect_stream_skip', { status: response.status })
              return { response, rateLimited: false }
            }
            if (
              response.headers.get('x-cortexkit-relay-optimistic') === 'true'
            ) {
              trace?.mark('inspect_stream_skip', {
                status: response.status,
                reason: 'optimistic_relay',
              })
              return { response, rateLimited: false }
            }

            const start = nowMs()
            const reader = response.body.getReader()
            const chunks: Uint8Array[] = []
            let bytes = 0
            // Classify the first event, skipping comments and heartbeats that
            // carry no data. The shared framer handles CRLF, LF and CR line
            // endings and frames split across reads.
            const framer = createSseFramer({ maxFrameBytes: 65_536 })
            let rateLimited = false
            let decided = false
            // Only the stream's first frame may drop a leading byte-order mark.
            let streamStart = true
            while (!decided && bytes < 65_536) {
              const { done, value } = await reader
                .read()
                .catch(async (caught: unknown) => {
                  const error = normalizeToolNameResponseError(
                    caught,
                    cacheDiagnosticsResponses.get(response)?.toolNameMap,
                  )
                  if (error !== caught)
                    await cancelUnsafeToolNameResponse(reader, error)
                  throw error
                })
              if (done) break
              chunks.push(value)
              bytes += value.byteLength
              let frames: Uint8Array[]
              try {
                frames = framer.push(value)
              } catch {
                // The first frame exceeded the 64 KiB inspection limit; leave
                // the response unclassified rather than read further.
                break
              }
              for (const frame of frames) {
                const event = parseSseFrame(
                  decodeSseFrame(frame, { streamStart }),
                )
                streamStart = false
                if (event.data === undefined) continue
                rateLimited = isStreamingRateLimitEvent(event.data)
                decided = true
                break
              }
            }

            if (rateLimited) {
              routingStreamLimits.get(response)?.()
              routingStreamLimits.delete(response)
              void reader.cancel().catch(() => {})
              try {
                reader.releaseLock()
              } catch {}
              const stream = new ReadableStream({
                start(controller) {
                  for (const chunk of chunks) controller.enqueue(chunk)
                  controller.close()
                },
              })
              trace?.mark('inspect_stream_first_event', {
                ms: roundMs(nowMs() - start),
                bytes,
                rateLimited: true,
              })
              const inspectedResponse = new Response(stream, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
              })
              copyCacheDiagnosticsContext(
                cacheDiagnosticsResponses,
                response,
                inspectedResponse,
              )
              return {
                response: inspectedResponse,
                rateLimited: true,
              }
            }

            const stream = new ReadableStream({
              start(controller) {
                for (const chunk of chunks) controller.enqueue(chunk)
              },
              async pull(controller) {
                const { done, value } = await reader.read()
                if (done) {
                  controller.close()
                  return
                }
                controller.enqueue(value)
              },
              cancel(reason) {
                return reader.cancel(reason)
              },
            })

            trace?.mark('inspect_stream_first_event', {
              ms: roundMs(nowMs() - start),
              bytes,
              rateLimited: false,
            })
            const inspectedResponse = new Response(stream, {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            })
            copyCacheDiagnosticsContext(
              cacheDiagnosticsResponses,
              response,
              inspectedResponse,
            )
            return {
              response: inspectedResponse,
              rateLimited: false,
            }
          }

          function configureApiRouteHeaders(
            headers: Headers,
            account: ApiKeyAccount,
          ) {
            headers.delete('authorization')
            headers.delete('x-api-key')
            if (account.authHeader === 'x-api-key') {
              headers.set('x-api-key', account.apiKey ?? '')
            } else {
              headers.set('Authorization', `Bearer ${account.apiKey ?? ''}`)
            }
            headers.set('Content-Type', 'application/json')
            applyCustomHeaders(headers)
          }

          async function sendWithApiAccount(
            input: string | URL | Request,
            init: RequestInit | undefined,
            account: ApiKeyAccount,
            routing: RequestRouting,
            route: string,
          ) {
            const start = nowMs()
            const { trace, laneStartRequest } = routing
            const requestHeaders = mergeHeaders(input, init)
            const directAffinity =
              requestHeaders.get('x-session-affinity') ||
              requestHeaders.get('x-opencode-session')
            const effortPlanHeader =
              requestHeaders.get(EFFORT_PLAN_REQUEST_HEADER) ?? undefined
            const resolvedEffortPlan =
              effortPlanTracker.resolveHeader(effortPlanHeader)
            const effortPlanVersions = resolvedEffortPlan
              ? effortPlanTracker.versionsFor(
                  resolvedEffortPlan.sessionId,
                  resolvedEffortPlan.messageId,
                )
              : undefined
            requestHeaders.delete('x-parent-session-id')
            requestHeaders.delete('x-session-affinity')
            requestHeaders.delete('x-opencode-session')
            requestHeaders.delete('x-opencode-session-id')
            requestHeaders.delete('x-opencode-parent-session-id')
            requestHeaders.delete(EFFORT_PLAN_REQUEST_HEADER)
            requestHeaders.delete(BILLING_LINEAGE_REQUEST_HEADER)
            requestHeaders.delete(LANE_START_REQUEST_HEADER)
            // The API-key route sends no Claude Code headers; drop the marker.
            requestHeaders.delete(REQUEST_CLASS_REQUEST_HEADER)
            const billingRequestKind = takeBillingRequestKind(requestHeaders)
            let body = await fetchBody(input, init)
            let streaming = false
            let dump: DumpHandle | null = null

            const originalBytes =
              typeof body === 'string' ? body.length : undefined
            if (body && typeof body === 'string') {
              const rewriteStart = nowMs()
              try {
                const originalBody = body
                body = rewriteApiKeyRequestBody(body, {
                  sessionId: directAffinity || undefined,
                  modelId: parseRequestModel(body) ?? '',
                  laneStart: laneStartRequest,
                  // OpenCode 1 carries effort transitions in its transcript.
                  // Validate and consume them without sending OAuth effort messages.
                  scrubHostMarkers: (payload) => {
                    const messages = payload.messages
                    applyOpenCodeEffortMarkers(
                      payload,
                      false,
                      effortPlanHeader,
                      resolvedEffortPlan,
                      effortPlanVersions,
                    )
                    return payload.messages !== messages
                  },
                })
                if (body !== originalBody)
                  requestHeaders.delete('content-length')
              } catch (error) {
                if (error instanceof EffortMarkerCorrelationError) {
                  return effortMarkerFailureResponse(error)
                }
                if (error instanceof TrailingAssistantHistoryError) {
                  return trailingAssistantHistoryFailureResponse(error)
                }
                throw error
              }
              try {
                streaming = JSON.parse(body).stream === true
              } catch {}
              trace?.mark('rewrite_body', {
                route,
                ms: roundMs(nowMs() - rewriteStart),
                originalBytes,
                rewrittenBytes: body.length,
              })
            }

            const betas = requestHeaders.get('anthropic-beta')
            if (betas !== null) {
              const kept = apiKeyRequestBetas(betas)
              if (kept) requestHeaders.set('anthropic-beta', kept)
              else requestHeaders.delete('anthropic-beta')
            }
            const request = trace && cacheRequestByTrace.get(trace)
            const primary = request?.kind === 'primary' ? request : undefined
            if (primary?.model && typeof body === 'string')
              await rounds.loadThinking(primary.sessionId)
            // The host can switch to vault custody while preparation waits.
            // Read the local key only after preparation finishes.
            assertNativeEnvironment()
            const apiCredential = await nativeAccounts.authorizeApi(
              account.id,
              init?.signal ?? undefined,
            )
            account = { ...account, ...apiCredential }
            configureApiRouteHeaders(requestHeaders, account)
            await requireCatalogTrust()
            init?.signal?.throwIfAborted()
            const betaInfo = getCacheDiagnosticsBetas(requestHeaders).catch(
              () => null,
            )
            if (primary?.model && typeof body === 'string') {
              roundAccounts.delete(primary.sessionId)
              body = rounds.plan({
                sessionId: primary.sessionId,
                requestedModel: remapModelId(primary.model),
                kind: 'primary',
                mode: readRefusalFallbackMode(),
                bodyText: body,
              }).bodyText
            }
            const rewritten = rewriteUrl(input, { baseURL: account.baseURL })
            const sendStart = nowMs()
            // Keep the sent API key only to redact provider errors. Clear that
            // copy when the body ends, is cancelled or fails; clear it immediately
            // when a successful non-streaming body bypasses redaction. The request's
            // stream flag selects the pipeline, never the response's content type.
            const scope = createProviderErrorResponseScope(
              [account.apiKey ?? ''],
              streaming ? 'event-stream' : 'http',
            )
            let response: Response
            try {
              const billing = modelBillingRequest(
                directAffinity,
                body,
                {
                  accountId: apiCredential.subject.binding.identity,
                  credentialId: apiCredential.subject.credentialFingerprint,
                },
                billingRequestKind,
                'metered_api',
              )
              if (primary) noteSessionRequestSent(trace)
              routing.attemptedPaid.add(account.id)
              const send = () =>
                fetch(rewritten.input, {
                  ...init,
                  body,
                  headers: requestHeaders,
                  tls: {
                    ...(
                      init as
                        | (RequestInit & { tls?: Bun.TLSOptions })
                        | undefined
                    )?.tls,
                    rejectUnauthorized: true,
                  },
                })
              // Redact the sent API key before response dumps, diagnostics or routing.
              response = scope.redactResponse(
                await (billing ? withAnthropicBilling(billing, send) : send()),
              )
            } catch (caught) {
              const error = scope.redactError(caught)
              scope.dispose()
              if (typeof body === 'string') {
                await dumpDirectRequest({
                  affinity: directAffinity,
                  route,
                  // A fixed label: the error text can repeat provider output or a credential.
                  error: PHYSICAL_SEND_FAILED,
                  bodyText: body,
                  url:
                    rewritten.url?.toString() ?? fetchInputUrl(rewritten.input),
                  method: fetchMethod(input, init),
                  headers: requestHeaders,
                  tag: laneStartRequest ? 'start' : undefined,
                })
              }
              throw error
            }
            if (typeof body === 'string') {
              dump = await dumpDirectRequest({
                affinity: directAffinity,
                route,
                status: response.status,
                bodyText: body,
                url:
                  rewritten.url?.toString() ?? fetchInputUrl(rewritten.input),
                method: fetchMethod(input, init),
                headers: requestHeaders,
                tag: laneStartRequest ? 'start' : undefined,
              })
            }
            attachCacheDiagnosticsResponse(response, {
              source: laneStartRequest ? 'start' : 'turn',
              accountId: account.id,
              synthetic: laneStartRequest,
              betaInfo,
              requestedModel: parseRequestModel(body),
              dump,
              status: response.status,
              streaming,
            })
            trace?.mark('send_headers_received', {
              route,
              ms: roundMs(nowMs() - sendStart),
              status: response.status,
              relayConfigured: false,
              totalSendWithAccessMs: roundMs(nowMs() - start),
              baseURL: account.baseURL,
            })
            if (response.ok)
              usagePublications.publish((signal) =>
                nativeAccounts.publishApi(
                  apiCredential.subject,
                  {
                    lastUsed: Date.now(),
                  },
                  signal,
                ),
              )
            return response
          }

          async function sendWithAccessToken(
            input: string | URL | Request,
            init: RequestInit | undefined,
            hostRequestId: string,
            spentVaultRetries: Set<string>,
            accessToken: string,
            refusalFallbackMode: RefusalFallbackMode,
            trace?: PerfTrace,
            route = 'unknown',
            currentStorage?: Awaited<ReturnType<typeof loadAccounts>>,
            oauthAccountId = 'main',
            fallbackAuthLineageId?: string,
            laneStartRequest = false,
            mainQuotaIdentity?: MainQuotaIdentityBinding,
            scopedAttempt?: NativeCustodyReceipt,
            onUpstreamResponse?: (
              login: StickyOAuthLogin,
              status: number,
              headers: Headers,
              model: string | undefined,
              attemptedOverage: boolean,
            ) => void,
            /** Routing's answer, when it chose this login for this send. */
            routingChoice?: RoutingChoice,
          ) {
            assertNotCustodyTombstone(accessToken, 'anthropic')
            const observeStickyReply = (
              payer: NativeOAuthAuthorization,
              status: number,
              headers: Headers,
              model: string | undefined,
            ) =>
              onUpstreamResponse?.(
                {
                  accountIdentity: payer.scopedAttempt
                    ? payer.scopedAttempt.assertedAccountIdentity
                    : payer.localSubject?.binding.identity,
                  credentialId: payer.scopedAttempt?.credentialId,
                  binding: payer.localSubject?.binding,
                },
                status,
                headers,
                model,
                !!payer.extraUsage,
              )
            // The URL comes from the host's provider configuration, which a
            // project file in an opened repository can set. Refuse any
            // destination other than Anthropic before authorizing a token,
            // with a local 400 that no fallback account or retry repeats.
            const rewritten = rewriteUrl(input)
            const requestUrl =
              rewritten.url?.toString() ?? fetchInputUrl(rewritten.input)
            // The user's gateway from their own settings file takes model
            // requests only. It is read once, so every send of this request
            // (and its thread, relay and gzip decisions) agrees.
            const configuredGateway = nativeAccounts.getClaudeGateway?.()
            const gateway =
              configuredGateway &&
              (
                init?.method ??
                (input instanceof Request ? input.method : 'GET')
              ).toUpperCase() === 'POST' &&
              claudeGatewayModelUrl(requestUrl, configuredGateway)
                ? configuredGateway
                : undefined
            const destinationRefusal = oauthDestinationRefusal(
              requestUrl,
              gateway,
            )
            if (destinationRefusal) {
              // A gateway send refused because of a proxy setting has already
              // logged its own warning, once.
              if (destinationRefusal === ANTHROPIC_OAUTH_ORIGIN_REFUSAL)
                logger.warn(
                  'oauth-destination',
                  'refused a Claude OAuth request to a non-Anthropic origin; nothing was sent',
                  { route },
                )
              return localInvalidRequestResponse(destinationRefusal)
            }
            // A request admitted with the placeholder cannot switch to a
            // separate login while native authorization or refresh is waiting.
            const separateLocalLogin = isRealHostLogin(await hostGetAuth())
            const start = nowMs()
            let requestStorage = currentStorage
            const getRequestStorage = async () => {
              requestStorage ??= await loadAccounts(
                accountStoragePath,
                modelForIdentity,
              )
              return requestStorage
            }
            const requestHeaders = mergeHeaders(input, init)
            let serverFallbackModel: string | undefined
            const relayAffinity =
              requestHeaders.get('x-session-affinity') ||
              requestHeaders.get('x-opencode-session')
            const subagentRequest = isSubagentRequest(requestHeaders)
            const effortPlanHeader =
              requestHeaders.get(EFFORT_PLAN_REQUEST_HEADER) ?? undefined
            const resolvedEffortPlan =
              effortPlanTracker.resolveHeader(effortPlanHeader)
            const effortPlanVersions = resolvedEffortPlan
              ? effortPlanTracker.versionsFor(
                  resolvedEffortPlan.sessionId,
                  resolvedEffortPlan.messageId,
                )
              : undefined
            const billingLineageHeader =
              requestHeaders.get(BILLING_LINEAGE_REQUEST_HEADER) ?? undefined
            const resolvedBillingLineage =
              billingLineageTracker.resolveHeader(billingLineageHeader)
            const activeBillingLineage =
              !subagentRequest && !laneStartRequest
                ? resolvedBillingLineage
                : undefined
            requestHeaders.delete('x-parent-session-id')
            requestHeaders.delete('x-session-affinity')
            requestHeaders.delete('x-opencode-session')
            requestHeaders.delete('x-opencode-session-id')
            requestHeaders.delete('x-opencode-parent-session-id')
            requestHeaders.delete(EFFORT_PLAN_REQUEST_HEADER)
            requestHeaders.delete(BILLING_LINEAGE_REQUEST_HEADER)
            requestHeaders.delete(LANE_START_REQUEST_HEADER)
            const requestClass = takeRequestClassHeader(requestHeaders)
            const cacheRequest = trace && cacheRequestByTrace.get(trace)
            const primary =
              cacheRequest?.kind === 'primary' ? cacheRequest : undefined
            const billingRequestKind = takeBillingRequestKind(requestHeaders)
            let body = await fetchBody(input, init)
            const previousDiagnosticsMessage = relayAffinity
              ? cacheDiagnosticsTracker.previousFor(relayAffinity)
              : null
            const cacheDiagnosticsPreviousMessageId =
              previousDiagnosticsMessage?.messageId ?? null
            let cacheDiagnosticsRequest:
              | CacheDiagnosticsRequestContext
              | undefined
            let streaming = false
            let directDump: DumpHandle | null = null
            let relayDump: DumpHandle | null = null
            let toolNameMap: ToolNameMap | undefined
            let threadCacheSlot: Parameters<
              typeof prepareMessageThreadRequest
            >[1]['cacheSlot']
            let modelForIdentity: string | undefined
            if (body && typeof body === 'string') {
              const modelParseStart = nowMs()
              try {
                const parsedBody = JSON.parse(body) as { model?: unknown }
                if (typeof parsedBody.model === 'string') {
                  modelForIdentity = parsedBody.model
                }
              } catch {}
              trace?.mark('model_parse_for_identity', {
                route,
                ms: roundMs(nowMs() - modelParseStart),
                bodyBytes: body.length,
              })
            }
            if (requestStorage)
              requestStorage =
                nativeAccounts.resolveSettings?.(
                  requestStorage,
                  modelForIdentity,
                ) ?? requestStorage
            const wireSettings = requestWireSettings(
              requestStorage,
              modelForIdentity,
            )
            const admissionIntent =
              oauthAccountId === 'main' ? 'last-main' : 'serve'
            let nativeAuthorization = await authorizeOAuth(
              oauthAccountId,
              init?.signal ?? undefined,
              undefined,
              modelForIdentity,
              admissionIntent,
              undefined,
              relayAffinity ?? undefined,
              !laneStartRequest,
              undefined,
              spentVaultRetries,
              routingChoice,
            )
            if (
              trace &&
              !routingChoice?.endedWait &&
              overageRefusedThisRequest
                .get(trace)
                ?.has(nativeAuthorization.credentialId)
            )
              throw new Error(
                'The selected OAuth login was refused extra usage for this turn.',
              )
            accessToken = nativeAuthorization.accessToken
            if (
              oauthAccountId === 'main' &&
              mainQuotaIdentity?.accountIdentity &&
              (nativeAuthorization.accountIdentity === undefined ||
                !sameAccount(
                  mainQuotaIdentity.accountIdentity,
                  nativeAuthorization.accountIdentity,
                ))
            ) {
              throw new NativeCredentialChangedError(
                'Main account identity changed after request routing',
              )
            }
            scopedAttempt = nativeAuthorization.scopedAttempt
            const identityStart = nowMs()
            const identity = nativeWireIdentity(
              nativeAuthorization.accountIdentity,
            )
            trace?.mark('resolve_claude_code_identity', {
              route,
              ms: roundMs(nowMs() - identityStart),
              hasAccountUuid: Boolean(identity.accountUuid),
            })

            let acceptedCacheTtlMs = PROMPT_CACHE_DEFAULT_TTL_MS
            const originalBytes =
              typeof body === 'string' ? body.length : undefined
            if (body && typeof body === 'string') {
              const rewriteStart = nowMs()
              const fastModeRequested = (() => {
                if (!wireSettings.fastModeEnabled) return false
                try {
                  return isFastModeSupportedModel(JSON.parse(body).model)
                } catch {
                  return false
                }
              })()
              const cacheEnabled = !subagentRequest && wireSettings.cacheEnabled
              acceptedCacheTtlMs = cacheEnabled
                ? PROMPT_CACHE_1H_TTL_MS
                : PROMPT_CACHE_DEFAULT_TTL_MS
              const cacheMode = wireSettings.cacheMode
              try {
                body = await rewriteRequestBody(body, {
                  deferSigning: true,
                  onThreadCacheSlot: (slot) => {
                    threadCacheSlot = slot
                  },
                  onToolNameMap: (map) => {
                    toolNameMap = map
                  },
                  cache1hEnabled: cacheEnabled,
                  cache1hMode: cacheMode,
                  fastModeEnabled: fastModeRequested,
                  identity,
                  sessionId: relayAffinity || undefined,
                  modelId: modelForIdentity ?? '',
                  isOAuth: true,
                  thinkingPrefixMismatchBehavior:
                    getThinkingPrefixMismatchBehavior(
                      await getRequestStorage(),
                    ),
                  midConversationEffortEnabled: true,
                  turnEndNoteEnabled: true,
                  turnEndNote: (await getRequestStorage())?.turnEndNote,
                  midConversationEffortPlan: effortPlanHeader,
                  midConversationEffortResolvedPlan: resolvedEffortPlan,
                  midConversationEffortPlanVersions: effortPlanVersions,
                  serverSideFallbackEnabled: refusalFallbackMode === 'server',
                  laneStart: laneStartRequest,
                  billingLineage: activeBillingLineage,
                  cacheDiagnosticsPreviousMessageId,
                  perf: (stage, data) => {
                    trace?.mark(`rewrite_body_${stage}`, { route, ...data })
                  },
                })
              } catch (error) {
                if (error instanceof EffortMarkerCorrelationError) {
                  return effortMarkerFailureResponse(error)
                }
                if (error instanceof TrailingAssistantHistoryError) {
                  return trailingAssistantHistoryFailureResponse(error)
                }
                throw error
              }
              const headerBodyParseStart = nowMs()
              try {
                const finalBody = JSON.parse(body) as Record<string, unknown>
                if (
                  refusalFallbackMode === 'server' &&
                  finalBody.fallbacks === 'default' &&
                  typeof finalBody.model === 'string'
                )
                  serverFallbackModel = finalBody.model
                if (
                  readSessionCachePolicy(relayAffinity, true)?.ttl !== undefined
                )
                  acceptedCacheTtlMs = requestCacheLifetimeMs(finalBody)
                setOAuthHeaders(requestHeaders, accessToken, {
                  body: finalBody,
                  identity,
                  requestClass,
                  refusalFallbackMode,
                })
                const diagnostics = finalBody.diagnostics
                const sentPreviousMessageId =
                  diagnostics &&
                  typeof diagnostics === 'object' &&
                  !Array.isArray(diagnostics) &&
                  (diagnostics as { previous_message_id?: unknown })
                    .previous_message_id === cacheDiagnosticsPreviousMessageId
                    ? cacheDiagnosticsPreviousMessageId
                    : undefined
                if (
                  sentPreviousMessageId !== undefined &&
                  requestHeaders
                    .get('anthropic-beta')
                    ?.split(',')
                    .map((beta) => beta.trim())
                    .includes(CACHE_DIAGNOSTICS_BETA)
                ) {
                  cacheDiagnosticsRequest = {
                    sessionId: relayAffinity ?? 'session-unknown',
                    previousMessageId: sentPreviousMessageId,
                    ...(previousDiagnosticsMessage
                      ? {
                          previousMessageReceivedAt:
                            previousDiagnosticsMessage.receivedAt,
                        }
                      : {}),
                    isSubagent: subagentRequest,
                    ttlSent: summarizeCacheTtl(finalBody),
                  }
                }
                streaming = finalBody.stream === true
                trace?.mark('set_oauth_headers_body_parse', {
                  route,
                  ms: roundMs(nowMs() - headerBodyParseStart),
                  bodyBytes: body.length,
                  parsed: true,
                })
              } catch {
                setOAuthHeaders(requestHeaders, accessToken, {
                  identity,
                  requestClass,
                })
                trace?.mark('set_oauth_headers_body_parse', {
                  route,
                  ms: roundMs(nowMs() - headerBodyParseStart),
                  bodyBytes: body.length,
                  parsed: false,
                })
              }
              if (fastModeRequested) addFastModeBetaHeader(requestHeaders)
              trace?.mark('rewrite_body', {
                route,
                ms: roundMs(nowMs() - rewriteStart),
                originalBytes,
                rewrittenBytes: body.length,
                cacheEnabled: !subagentRequest && wireSettings.cacheEnabled,
                cacheMode: wireSettings.cacheMode,
                fastModeEnabled: fastModeRequested,
                subagent: subagentRequest,
              })
            }

            const betaInfo = getCacheDiagnosticsBetas(requestHeaders).catch(
              () => null,
            )
            const sourceBodyText = typeof body === 'string' ? body : undefined
            let fullBodyText = sourceBodyText
            let ordinaryTemplate: string | undefined
            const clientStreamSource =
              refusalFallbackMode === 'client' &&
              !laneStartRequest &&
              streaming &&
              Boolean(
                resolveClaudeModelCapabilities(modelForIdentity)
                  ?.refusalFallbacks?.length,
              )
            const cacheStorage =
              cacheRequest && fullBodyText ? await getRequestStorage() : null
            const keepCompletedReply = Boolean(
              cacheRequest &&
                fullBodyText &&
                (readSessionCachePolicy(relayAffinity, true)?.keep_warm !==
                  undefined ||
                  (wireSettings.cacheEnabled &&
                    wireSettings.cacheMode === 'hybrid' &&
                    (!subagentRequest ||
                      isCacheKeepSubagentsEnabled(cacheStorage)))),
            )
            let roundPlan: RefusalFallbackRoundPlan | undefined
            let lifecycleForPlan: ReturnType<typeof rounds.lifecycle>
            let roundTurn:
              | ReturnType<CacheKeepManager['beginRealTurn']>
              | undefined
            let roundMarked = false
            // A 401 retry, a move from relay to direct, a gzip resend or a
            // thread recovery is a new physical send with its own start.
            type PhysicalSend = {
              startedAtMs: number
              modelId: string | undefined
              respondedAtMs?: number
            }
            let sentModelId = modelForIdentity
            let lastSend: PhysicalSend | undefined
            // A refusal fallback answers inside the stream of an accepted
            // response, so it must not replace that response's own send.
            let streamedFallbackSend: PhysicalSend | undefined
            const startPhysicalSend = (
              modelId = sentModelId,
            ): PhysicalSend => ({
              startedAtMs: runtimeNow(),
              modelId,
            })
            const markResponded = () => {
              if (lastSend) lastSend.respondedAtMs ??= runtimeNow()
            }
            const replan = new Error('Refusal round changed before dispatch')
            const acceptedCacheAttempts = new WeakSet<object>()
            const trackAcceptedRequest = (attempt: object, sentBody = body) => {
              if (init?.signal?.aborted) return
              if (acceptedCacheAttempts.has(attempt)) return
              acceptedCacheAttempts.add(attempt)
              const wireTtlMs =
                typeof sentBody === 'string'
                  ? requestCacheLifetimeMs(sentBody)
                  : acceptedCacheTtlMs
              if (
                readSessionCachePolicy(relayAffinity, true)?.ttl !== undefined
              )
                acceptedCacheTtlMs = wireTtlMs
              if (relayAffinity && trace) {
                const touch = {
                  sessionId: relayAffinity,
                  at: runtimeNow(),
                  ttlMs: wireTtlMs,
                  signal: init?.signal,
                }
                const delivery = cacheReportDelivery(trace)
                if (delivery.handedOff)
                  reportSessionCacheTouch(relayAffinity, {
                    at: touch.at,
                    ttlMs: touch.ttlMs,
                    source: 'response',
                  })
                else delivery.touches.push(touch)
              }
              if (relayAffinity)
                sessionCacheActivity.record(
                  relayAffinity,
                  oauthAccountId,
                  acceptedCacheTtlMs,
                )
            }

            const requestAuthority = nativeAuthorization
            let retryFromVault:
              | {
                  served: NativeCustodyReceipt
                  successor: NativeCustodyReceipt
                }
              | undefined
            const sameVaultLogin = (
              a: NativeCustodyReceipt,
              b: NativeCustodyReceipt,
            ) =>
              a.credentialId === b.credentialId &&
              !!a.accountIdentity &&
              !!b.accountIdentity &&
              sameAccount(a.accountIdentity, b.accountIdentity) &&
              !!a.assertedAccountIdentity &&
              !!b.assertedAccountIdentity &&
              sameAccount(a.assertedAccountIdentity, b.assertedAccountIdentity)
            const authorizePhysical = async (rejectedAccessToken?: string) => {
              // Every physical attempt rechecks host admission, including retries.
              await requireCurrentNativeActivation(separateLocalLogin)
              init?.signal?.throwIfAborted()
              const current = await authorizeOAuth(
                oauthAccountId,
                init?.signal ?? undefined,
                rejectedAccessToken,
                roundPlan?.kind === 'round' || roundPlan?.kind === 'routed'
                  ? roundPlan.servingModel
                  : modelForIdentity,
                admissionIntent,
                undefined,
                relayAffinity ?? undefined,
                !laneStartRequest,
                retryFromVault ? { refreshRetry: false } : undefined,
                spentVaultRetries,
                routingChoice,
              )
              await requireCurrentNativeActivation(separateLocalLogin)
              init?.signal?.throwIfAborted()
              if (
                current.credentialId !== requestAuthority.credentialId ||
                (requestAuthority.scopedAttempt
                  ? !current.scopedAttempt ||
                    !sameVaultLogin(
                      requestAuthority.scopedAttempt,
                      current.scopedAttempt,
                    )
                  : current.scopedAttempt ||
                    current.accountIdentity !==
                      requestAuthority.accountIdentity)
              ) {
                throw new NativeCredentialChangedError(
                  'Native credential authority changed during the request',
                )
              }
              if (
                retryFromVault &&
                (!current.scopedAttempt ||
                  !sameVaultLogin(
                    retryFromVault.served,
                    current.scopedAttempt,
                  ) ||
                  !sameVaultLogin(
                    retryFromVault.successor,
                    current.scopedAttempt,
                  ) ||
                  current.scopedAttempt.recordVersion <=
                    retryFromVault.served.recordVersion)
              ) {
                throw new Error(
                  'Native vault retry has no strict newer same-account receipt',
                )
              }
              return current
            }
            let usedDirectFetch = false
            let lastSendRelayed = false
            let directAttempt = scopedAttempt

            let cacheChain: CacheChain | undefined
            const billingFor = async (
              payer: NativeOAuthAuthorization,
              relayed = false,
            ) => {
              const billing = modelBillingRequest(
                relayAffinity,
                typeof body === 'string'
                  ? await withoutFallbackCredit(body)
                  : body,
                {
                  accountId: payer.accountIdentity,
                  credentialId: payer.credentialId,
                  signIn: payer.signIn,
                },
                billingRequestKind,
                'subscription_included',
                cacheChain,
              )
              if (billing) {
                const refusalBilling =
                  roundPlan?.request &&
                  (roundPlan.kind === 'round' || roundPlan.kind === 'routed')
                    ? rounds.billingForRound(
                        roundPlan.request,
                        hostRequestId,
                        modelForIdentity,
                      )
                    : relayed && clientStreamSource && primary
                      ? createRefusalBillingFacts(true)
                      : undefined
                const publication =
                  roundLifecycle(payer)?.cacheKeepTemplateSettled
                return {
                  ...billing,
                  ...(serverFallbackModel && {
                    serverFallbackBilling: {
                      hostRequestId,
                      requestedModel: modelForIdentity ?? serverFallbackModel,
                      sentModel: serverFallbackModel,
                    },
                  }),
                  refusalBilling,
                  cacheWarming: () =>
                    !publication || isFresh(payer)
                      ? cacheKeepManager.warming(billing.sessionId)
                      : undefined,
                  ...(publication && {
                    cacheWarmingAfter: () =>
                      isFresh(payer) ? publication : undefined,
                  }),
                }
              }
            }

            const dispatchResponses = new WeakSet<Response>()
            const method = fetchMethod(input, init)
            const streamTiming = (model?: string, sentBody = body) => {
              if (
                !streaming ||
                laneStartRequest ||
                requestClass !== 'main' ||
                !shouldEmit('debug') ||
                new URL(requestUrl).pathname !== '/v1/messages'
              )
                return undefined
              const servedModel =
                model ?? parseRequestModel(sentBody) ?? modelForIdentity
              return servedModel
                ? {
                    requestId: hostRequestId,
                    sessionId: relayAffinity || undefined,
                    model: servedModel,
                  }
                : undefined
            }
            const finalUrl = (target: typeof gateway) =>
              (target &&
                claudeGatewayModelUrl(requestUrl, target)?.toString()) ||
              requestUrl
            const currentGateway = () =>
              method?.toUpperCase() === 'POST'
                ? modelGateway(requestUrl)
                : undefined
            const isCurrentSessionRequest = (
              request: CacheRequest | undefined,
              payer: NativeOAuthAuthorization,
              kind: 'cache' | 'primary',
            ) => {
              if (
                !request ||
                init?.signal?.aborted ||
                latestSessionSends.get(request.sessionId)?.[kind] !==
                  request.sequence ||
                finalUrl(currentGateway()) !== finalUrl(gateway)
              )
                return false
              const snapshot = nativeAccounts.peek?.()
              if (!snapshot) return true
              const account = snapshot.accounts.find(
                (row) => row.id === oauthAccountId,
              )
              return Boolean(
                account?.type === 'oauth' &&
                  nativeAccountCanServe(account) &&
                  accountsAgree(
                    payer.accountIdentity,
                    account.accountIdentity,
                  ) &&
                  (account.binding
                    ? localMessageThreadCredential(account.binding)
                    : account.credentialId) === payer.credentialId,
              )
            }
            const isCurrentPrimary = (payer: NativeOAuthAuthorization) =>
              isCurrentSessionRequest(primary, payer, 'primary')
            const isFresh = (payer: NativeOAuthAuthorization) =>
              isCurrentPrimary(payer) &&
              readRefusalFallbackMode() === refusalFallbackMode
            const isCurrentCacheRequest = (payer: NativeOAuthAuthorization) =>
              isCurrentSessionRequest(cacheRequest, payer, 'cache') &&
              (laneStartRequest ||
                readRefusalFallbackMode() === refusalFallbackMode)
            const targetModelAllowed = (
              quota: ReturnType<typeof routingAccountQuota>,
              storage: AccountStorage,
              model: string,
            ) =>
              quotaSnapshotPassesModelScope(quota, model, storage) &&
              (!isKillswitchEnabled(storage) ||
                killswitchPassesPolicy(
                  quota,
                  storage,
                  oauthAccountId === 'main' ? undefined : oauthAccountId,
                  model,
                ))
            const targetAllowed = (model: string) => {
              const snapshot = nativeAccounts.peek?.()
              if (!snapshot) return true // The physical authorization still checks quota.
              const account = snapshot.accounts.find(
                (row) => row.id === oauthAccountId,
              )
              if (!account || !nativeAccountCanServe(account)) return false
              const storage = snapshot.policyStorage
              // The retry is the plugin's own send, so a used-up included
              // limit stops it even when shared routing named the login.
              if (includedBlocker(account, storage, model)) return false
              const quota = routingAccountQuota(
                account,
                storage,
                nativeAuthorization.scopedAttempt,
              )
              return targetModelAllowed(quota, storage, model)
            }
            const observeCompletedReply = (
              response: Response,
              payer: NativeOAuthAuthorization,
              template = ordinaryTemplate,
            ) => {
              if (
                !keepCompletedReply ||
                !template ||
                !cacheRequest ||
                roundPlan?.request
              )
                return response
              return observeCompletedCacheReply(response, streaming, (usage) =>
                trackRoundTemplate(
                  payer,
                  template,
                  usage,
                  () => isCurrentCacheRequest(payer),
                  true,
                ),
              )
            }
            const trackRoundTemplate = (
              payer: NativeOAuthAuthorization,
              bodyText: string,
              usage:
                | Parameters<CacheKeepManager['recordAcceptedUsage']>[2]
                | undefined,
              isCurrent: () => boolean,
              preparedTemplate = false,
            ) => {
              if (
                !cacheRequest ||
                !keepCompletedReply ||
                !isCurrent() ||
                !cacheKeepRestart.active()
              )
                return
              const storeTemplate = (template: string) => {
                if (!isCurrent() || !cacheKeepRestart.active()) return
                const acceptedAt = runtimeNow()
                const tracked = cacheKeepManager.track({
                  sessionId: cacheRequest.sessionId,
                  url: requestUrl,
                  headers: requestHeaders,
                  bodyText: template,
                  storage: cacheStorage,
                  cacheMode: 'hybrid',
                  ttlMs: acceptedCacheTtlMs,
                  oauthAccountId,
                  oauthAccountIdentity: payer.accountIdentity,
                  hostMetadata: {
                    restartCredential: cacheKeepCredential(payer),
                  },
                  isSubagent: subagentRequest,
                  acceptedAt,
                })
                if (tracked.tracked) {
                  if (usage)
                    cacheKeepManager.recordAcceptedUsage(
                      cacheRequest.sessionId,
                      template,
                      usage,
                    )
                } else
                  cacheKeepRestart.forget(
                    cacheRequest.sessionId,
                    false,
                    acceptedAt,
                  )
                trace?.mark('cachekeep_track', {
                  session: cacheRequest.sessionId,
                  tracked: tracked.tracked,
                  reason: tracked.tracked ? undefined : tracked.reason,
                  bodyBytes: template.length,
                })
              }
              if (preparedTemplate) return storeTemplate(bodyText)
              return trackDispatch(async () => {
                storeTemplate(
                  await signRequestBody(await withoutFallbackCredit(bodyText)),
                )
              }).catch(() => {})
            }
            const roundLifecycle = (payer: NativeOAuthAuthorization) => {
              const handle = roundPlan?.request
              lifecycleForPlan ??=
                handle &&
                rounds.lifecycle(handle, {
                  isFresh: () => isFresh(payer),
                  targetAllowed,
                  sentBodyText: () =>
                    typeof body === 'string' ? body : undefined,
                  onRoundActivity(_cacheTtlMs, requestedModel) {
                    if (
                      cacheRequest &&
                      payer.accountIdentity &&
                      isCurrentCacheRequest(payer)
                    )
                      cacheKeepManager.recordRoundActivity(
                        cacheRequest.sessionId,
                        {
                          url: requestUrl,
                          accountId: oauthAccountId,
                          accountIdentity: payer.accountIdentity,
                          requestedModel,
                        },
                      )
                  },
                  onCacheKeepTemplate: keepCompletedReply
                    ? (template, isCurrent) =>
                        trackRoundTemplate(
                          payer,
                          template.bodyText,
                          template.usage,
                          () => isCurrent() && isCurrentCacheRequest(payer),
                        )
                    : undefined,
                })
              return lifecycleForPlan
            }

            const refusalDispatchOptions = (
              payer: NativeOAuthAuthorization,
              headers: Headers,
              physicalBody: string,
              billing: AnthropicBillingRequest | undefined,
              protectedOrigin?: RefusalFallbackDispatchOptions['protectedOrigin'],
              resend = false,
              resendViaRelay = false,
            ):
              | (RefusalFallbackDispatchOptions & {
                  sentSignIn: () => AnthropicBillingRequest['signIn']
                })
              | undefined => {
              const model = modelForIdentity
              if (
                (!resend &&
                  (!clientStreamSource ||
                    !primary ||
                    roundPlan?.kind === 'round')) ||
                !payer.accountIdentity ||
                !model
              )
                return undefined
              const accountId = resend ? oauthAccountId : payer.accountIdentity
              const url = finalUrl(gateway)
              const fresh = () =>
                resend ? !primary || isCurrentPrimary(payer) : isFresh(payer)
              let retryAuthorization: NativeOAuthAuthorization | undefined
              let sentSignIn: AnthropicBillingRequest['signIn']
              const options: RefusalFallbackDispatchOptions & {
                sentSignIn: () => AnthropicBillingRequest['signIn']
              } = {
                hostRequestId,
                streamTiming: streamTiming(model),
                sourceModel: model,
                origin: {
                  accountId,
                  credentialId: payer.credentialId,
                  url,
                  headers,
                  bodyText: physicalBody,
                  fullBodyText,
                },
                isFresh: fresh,
                requestGzipLatch,
                signal: init?.signal ?? undefined,
                protectedOrigin,
                lifecycle: resend ? undefined : roundLifecycle(payer),
                billing: billing ?? {
                  sessionId:
                    primary?.sessionId ?? relayAffinity ?? 'session-unknown',
                  requestKind: billingRequestKind,
                  chargeBasis: 'subscription_included',
                  cacheChain,
                },
                authorize: async ({ model, signal }) => {
                  await requireCurrentNativeActivation(separateLocalLogin)
                  const candidate = await authorizeOAuth(
                    oauthAccountId,
                    signal,
                    undefined,
                    model,
                    'serve',
                    undefined,
                    undefined,
                    undefined,
                    laneStartRequest || retryFromVault
                      ? { refreshRetry: false }
                      : undefined,
                    spentVaultRetries,
                  )
                  await requireCurrentNativeActivation(separateLocalLogin)
                  const currentRelay =
                    !resend &&
                    !gateway &&
                    (!protectedOrigin || relayConfig?.fallbackToDirect)
                      ? await nativeAccounts.getRelayConfig()
                      : null
                  const snapshot = await nativeAccounts.read(model)
                  const account = snapshot.accounts.find(
                    (row) => row.id === oauthAccountId,
                  )
                  const policy = snapshot.policyStorage
                  if (
                    !account ||
                    !nativeAccountCanServe(account) ||
                    !candidate.accountIdentity ||
                    !fresh()
                  )
                    return { kind: 'denied' }
                  const quota = routingAccountQuota(
                    account,
                    policy,
                    candidate.scopedAttempt,
                  )
                  const routed =
                    !resend &&
                    relayAffinity &&
                    hasSharedRouting() &&
                    routingRelay.admitted(relayAffinity, account)
                  if (
                    (!routed && !quotaSnapshotPassesPolicy(quota, policy)) ||
                    !targetModelAllowed(quota, policy, model)
                  )
                    return { kind: 'denied' }
                  const binding = {
                    accountId: resend
                      ? oauthAccountId
                      : candidate.accountIdentity,
                    credentialId: candidate.credentialId,
                    url: finalUrl(currentGateway()),
                  }
                  // Either read can veto direct transport. The account snapshot
                  // also catches relay policy changes during the final quota read.
                  const finalRelay = policy.relay
                  const finalRelayUsable = effectiveRelayStatus(finalRelay)
                  if (
                    !resend &&
                    (protectedOrigin
                      ? !currentRelay?.fallbackToDirect ||
                        !finalRelayUsable ||
                        finalRelay?.fallbackToDirect === false
                      : !gateway &&
                        (currentRelay?.fallbackToDirect === false ||
                          (finalRelayUsable &&
                            finalRelay?.fallbackToDirect === false)))
                  )
                    return { kind: 'defer', ...binding }
                  retryAuthorization = candidate
                  return {
                    kind: 'authorized',
                    ...binding,
                    accessToken: candidate.accessToken,
                    signIn: candidate.signIn,
                  }
                },
                send: async ({ url, headers, body, bodyText, signal }) => {
                  const model = parseRequestModel(bodyText)
                  const markStarted = () => {
                    sentSignIn = retryAuthorization?.signIn
                    const started = startPhysicalSend(model)
                    if (resend) lastSend = started
                    else streamedFallbackSend = started
                  }
                  if (resendViaRelay) {
                    if (!relayConfig) throw new Error('Relay is unavailable')
                    const relayHeaders = new Headers(headers)
                    relayHeaders.delete('content-length')
                    relayHeaders.delete('content-encoding')
                    return sendViaRelay({
                      config: relayConfig,
                      input: url,
                      requireUpstreamUrl: requireOAuthDestination,
                      init: { method, signal },
                      headers: relayHeaders,
                      body: bodyText,
                      affinity: relayAffinity,
                      authorizeAttempt: async () => {
                        if (!fresh()) throw new Error('Source resend is stale')
                        return {
                          headers: relayHeaders,
                          beforeDispatch: markStarted,
                          onUpstreamStatus: markResponded,
                        }
                      },
                      fallback: async () => {
                        if (
                          !relayConfig?.fallbackToDirect ||
                          !(await nativeAccounts.getRelayConfig())
                            ?.fallbackToDirect ||
                          !fresh()
                        )
                          throw new Error('Direct source resend is not allowed')
                        const origin = options.origin
                        const sourceModel = parseRequestModel(bodyText)
                        if (!sourceModel)
                          throw new Error('Source resend is missing its model')
                        const decision = await options.authorize({
                          model: sourceModel,
                          origin,
                          wait: false,
                          signal,
                        })
                        if (
                          decision.kind !== 'authorized' ||
                          decision.accountId !== origin.accountId ||
                          decision.credentialId !== origin.credentialId ||
                          decision.url !== url ||
                          !fresh()
                        )
                          throw new Error(
                            'Direct source resend is not authorized',
                          )
                        headers.set(
                          'authorization',
                          `Bearer ${decision.accessToken}`,
                        )
                        return sendDirect()
                      },
                    })
                  }
                  return sendDirect()

                  async function sendDirect() {
                    await requireCatalogTrust()
                    const scope = createProviderErrorResponseScope(
                      [
                        retryAuthorization?.accessToken ?? '',
                        ...claudeGatewayHeaderValues(gateway),
                      ],
                      'event-stream',
                    )
                    try {
                      markStarted()
                      const response = scope.redactResponse(
                        await fetchOAuthPhysical(gateway)(url, {
                          method,
                          headers,
                          body: body as RequestInit['body'],
                          signal,
                        }),
                      )
                      if (resend) markResponded()
                      await dumpDirectRequest({
                        affinity: relayAffinity,
                        route,
                        status: response.status,
                        bodyText,
                        url,
                        method,
                        headers,
                      })
                      return response
                    } catch (error) {
                      const safe = scope.redactError(error)
                      scope.dispose()
                      await dumpDirectRequest({
                        affinity: relayAffinity,
                        route,
                        error: PHYSICAL_SEND_FAILED,
                        bodyText,
                        url,
                        method,
                        headers,
                      })
                      throw safe
                    }
                  }
                },
                observePhysicalResponse: (response, attempt) => {
                  if (!attempt.refusalRetry)
                    return protectedOrigin
                      ? (threadRequest?.observe(response) ?? response)
                      : observeCompletedReply(
                          threadRequest?.observe(response) ?? response,
                          payer,
                        )
                  const candidate = retryAuthorization
                  if (!candidate) return response
                  harvestQuotaHeaders(
                    response.headers,
                    {
                      ...served,
                      accessToken: candidate.accessToken,
                      localSubject: candidate.localSubject,
                      scopedAttempt: candidate.scopedAttempt,
                    },
                    attempt.model,
                    response.status,
                  )
                  if (!candidate.extraUsageEnabled)
                    observeExtraUsageSend(
                      candidate,
                      attempt.model,
                      response.status,
                      response.headers,
                    )
                  return response
                },
                sentSignIn: () => sentSignIn,
              }
              return options
            }

            const directFetch = async () => {
              usedDirectFetch = true
              lastSendRelayed = false
              // Validate current local credentials or obtain new vault
              // authorization before every direct send, including relay rescue.
              // Tokens checked earlier may have expired or been revoked.
              nativeAuthorization = await authorizePhysical()
              directAttempt = nativeAuthorization.scopedAttempt
              requestHeaders.set(
                'authorization',
                `Bearer ${nativeAuthorization.accessToken}`,
              )
              served = {
                ...served,
                accessToken: nativeAuthorization.accessToken,
                accountIdentity: nativeAuthorization.accountIdentity,
                localSubject: nativeAuthorization.localSubject,
                scopedAttempt: nativeAuthorization.scopedAttempt,
              }
              try {
                const payer = nativeAuthorization
                const billing = await billingFor(payer)
                const physicalBody = typeof body === 'string' ? body : undefined
                const physicalSend = async (
                  wireBody: RequestInit['body'],
                  wireHeaders: Headers,
                ) => {
                  const headers = new Headers(wireHeaders)
                  headers.delete('content-length')
                  if (gateway) applyClaudeGatewayHeaders(headers, gateway)
                  await requireCatalogTrust()
                  payer.assertBackgroundHandoff?.()
                  const scope = createProviderErrorResponseScope(
                    [payer.accessToken, ...claudeGatewayHeaderValues(gateway)],
                    streaming ? 'event-stream' : 'http',
                  )
                  let response: Response
                  try {
                    markRoundSent()
                    noteSessionRequestSent(trace)
                    reportRoundSend()
                    lastSend = startPhysicalSend()
                    response = scope.redactResponse(
                      await fetchOAuthPhysical(gateway)(finalUrl(gateway), {
                        ...init,
                        method,
                        body: wireBody,
                        headers,
                      }),
                    )
                    markResponded()
                    observeExtraUsageSend(
                      payer,
                      modelForIdentity,
                      response.status,
                      response.headers,
                      lastSend.startedAtMs,
                    )
                    observeStickyReply(
                      payer,
                      response.status,
                      response.headers,
                      modelForIdentity,
                    )
                  } catch (error) {
                    if (error === replan) throw error
                    const safe = scope.redactError(error)
                    scope.dispose()
                    if (billing && !certificateFailure(error, 'OpenCode'))
                      reportAnthropicBillingFailure(billing)
                    throw safe
                  }
                  const dispatch =
                    response.ok && physicalBody !== undefined
                      ? refusalDispatchOptions(
                          payer,
                          headers,
                          physicalBody,
                          billing,
                        )
                      : undefined
                  if (dispatch) {
                    const joined = dispatchRefusalFallback(response, dispatch)
                    dispatchResponses.add(joined)
                    return joined
                  }
                  const guarded = protectFallbackCreditResponse(response, {
                    requestHeaders: headers,
                    requestBodyText: physicalBody,
                    framing: streaming ? 'event-stream' : 'http',
                  })
                  const observed = observeCompletedReply(guarded, payer)
                  return observeAnthropicBillingResponse(
                    billing,
                    observed,
                    undefined,
                    streamTiming(billing?.model),
                  )
                }
                // Claude Code gzips large bodies on the wire. `body` stays the
                // signed uncompressed wire text for dumps and relay fallback.
                // CacheKeep retains the separate full stateless template.
                // Claude Code compresses only to api.anthropic.com, so a
                // gateway gets the uncompressed body.
                const response =
                  typeof body === 'string' && !gateway
                    ? await sendWithRequestGzip({
                        url: requestUrl,
                        body,
                        headers: requestHeaders,
                        latch: requestGzipLatch,
                        send: physicalSend,
                      })
                    : await physicalSend(body, requestHeaders)
                if (response.ok && !init?.signal?.aborted)
                  trackAcceptedRequest(response)
                if (typeof body === 'string') {
                  directDump = await dumpDirectRequest({
                    affinity: relayAffinity,
                    route,
                    status: response.status,
                    bodyText: body,
                    url: finalUrl(gateway),
                    method,
                    headers: requestHeaders,
                    tag: laneStartRequest ? 'start' : undefined,
                  })
                }
                return response
              } catch (error) {
                if (error === replan || error instanceof CatalogTrustRefusal)
                  throw error
                if (typeof body === 'string') {
                  await dumpDirectRequest({
                    affinity: relayAffinity,
                    route,
                    // A fixed label: the error text can repeat provider output or a credential.
                    error: PHYSICAL_SEND_FAILED,
                    bodyText: body,
                    url: finalUrl(gateway),
                    method,
                    headers: requestHeaders,
                    tag: laneStartRequest ? 'start' : undefined,
                  })
                }
                throw error
              }
            }

            const requestStorageForIdentity = await getRequestStorage()
            let relayConfig: Awaited<
              ReturnType<typeof nativeAccounts.getRelayConfig>
            >
            try {
              relayConfig = await nativeAccounts.getRelayConfig()
            } catch (error) {
              if (
                error instanceof NativeRuntimeError &&
                error.code === 'relay-inconsistent'
              )
                return localInvalidRequestResponse(error.message)
              throw error
            }
            // A gateway takes model requests instead of the relay, with no
            // relay attempt and no fallback to api.anthropic.com.
            if (gateway && relayConfig) {
              warnClaudeGatewayRelayIgnored(gateway)
              relayConfig = null
            }
            let threadRequest: MessageThreadRequest | undefined
            const prepareRoundAndThread = async () => {
              lifecycleForPlan = undefined
              threadRequest = undefined
              cacheChain = undefined
              body = sourceBodyText
              const model = parseRequestModel(body)
              if (
                relayAffinity &&
                model &&
                body &&
                !laneStartRequest &&
                (primary || requestClass === 'auxiliary')
              ) {
                await rounds.loadThinking(relayAffinity)
                const credentialId = requestAuthority.credentialId
                const input: RefusalFallbackRoundInput = {
                  sessionId: relayAffinity,
                  requestedModel: model,
                  kind: primary ? 'primary' : 'auxiliary',
                  mode: readRefusalFallbackMode(),
                  bodyText: body,
                  oauth:
                    (streaming || !primary) && requestAuthority.accountIdentity
                      ? {
                          accountId: oauthAccountId,
                          credentialId,
                          targetAllowed,
                          cache: requestAuthority.accountIdentity
                            ? {
                                url: requestUrl,
                                accountId: oauthAccountId,
                                accountIdentity:
                                  requestAuthority.accountIdentity,
                              }
                            : undefined,
                        }
                      : undefined,
                }
                roundPlan = primary
                  ? rounds.plan(input)
                  : rounds.planRouted(input)
                body = roundPlan.bodyText
              }
              sentModelId =
                (body === sourceBodyText ? model : parseRequestModel(body)) ??
                modelForIdentity
              fullBodyText = body
              // Outside the round engine, warm replays sign their templates as usual.
              ordinaryTemplate =
                keepCompletedReply && !roundPlan?.request && fullBodyText
                  ? await withoutFallbackCredit(fullBodyText)
                  : undefined
              if (
                typeof body === 'string' &&
                requestClass === 'main' &&
                !subagentRequest &&
                !laneStartRequest &&
                // Gateways may refuse the thread route: send full requests.
                !gateway &&
                (!relayConfig ||
                  effectiveRelayTransport(
                    relayConfig.transport,
                    relayConfig.url,
                  ) !== 'websocket')
              ) {
                threadRequest = await prepareMessageThreadRequest(
                  messageThreads,
                  {
                    session: relayAffinity ?? undefined,
                    account:
                      nativeAuthorization.accountIdentity ?? oauthAccountId,
                    credential: nativeAuthorization.credentialId,
                    bodyText: body,
                    replyToolNames: toolNameMap,
                    cacheSlot:
                      roundPlan?.kind === 'source' &&
                      roundPlan.sourceCacheMarkerRestored
                        ? undefined
                        : threadCacheSlot,
                    headers: requestHeaders,
                    signal: init?.signal ?? undefined,
                  },
                )
                body = threadRequest.bodyText
                cacheChain = messageThreadCacheChain(threadRequest)
              } else if (typeof body === 'string') {
                body = await signRequestBody(body)
              }
            }
            const markRoundSent = () => {
              if (roundMarked) return
              if (roundPlan?.request && !rounds.markSent(roundPlan.request))
                throw replan
              const attempt = nativeAuthorization.scopedAttempt
              const recovery = vaultSends.get(spentVaultRetries)
              if (attempt && recovery) {
                recovery.sent.push({
                  routeId: oauthAccountId,
                  credentialId: attempt.credentialId,
                  assertedAccountIdentity: attempt.assertedAccountIdentity,
                })
                // In recovery, a later walk of the pool must not send this
                // message to the same login again.
                if (
                  recovery.omissions.size &&
                  !recovery.omissions.has(oauthAccountId)
                )
                  recovery.omissions.set(oauthAccountId, undefined)
              }
              if (primary && roundPlan?.kind === 'source' && roundPlan.request)
                roundTurn = cacheKeepManager.beginRealTurn(primary.sessionId)
              if (
                primary &&
                modelForIdentity &&
                requestAuthority.credentialId
              ) {
                const newest = latestSessionSends.get(
                  primary.sessionId,
                )?.primary
                if (newest === undefined || newest <= primary.sequence) {
                  roundAccounts.delete(primary.sessionId)
                  roundAccounts.set(primary.sessionId, oauthAccountId)
                  if (roundAccounts.size > 128) {
                    const oldest = roundAccounts.keys().next()
                    if (!oldest.done) roundAccounts.delete(oldest.value)
                  }
                }
              }
              roundMarked = true
            }
            const reportRoundSend = () => {
              if (roundPlan?.request)
                rounds.reportRoundSend(roundPlan.request, hostRequestId)
            }
            await prepareRoundAndThread()
            const persistedFallbackAccount =
              oauthAccountId === 'main'
                ? undefined
                : requestStorageForIdentity?.accounts.find(
                    (account): account is OAuthAccount =>
                      account.id === oauthAccountId && isOAuthAccount(account),
                  )
            const persistedFallbackAccountIdentity =
              fallbackAccountUuidForLineage(
                persistedFallbackAccount,
                fallbackAuthLineageId,
              )
            let served = {
              accountId: oauthAccountId,
              accessToken,
              authLineageId: fallbackAuthLineageId,
              accountIdentity:
                scopedAttempt?.accountIdentity ??
                (oauthAccountId === 'main'
                  ? mainQuotaIdentity?.accountIdentity
                  : (identity.accountIdentity ??
                    persistedFallbackAccountIdentity)),
              localSubject: nativeAuthorization.localSubject,
              scopedAttempt: nativeAuthorization.scopedAttempt,
              ...(oauthAccountId === 'main' && mainQuotaIdentity
                ? { mainQuotaIdentity }
                : {}),
            }
            const sendStart = nowMs()
            let relay401Attempt: NativeCustodyReceipt | undefined
            // Set once this dispatch has made its final retry decision. Before
            // that, a relayed upstream 401 is only recorded: the dispatch may
            // still replay on a newer version, which makes this one obsolete.
            let relayReturned = false
            let relayCacheAcceptance: object | undefined
            let routingHeaders: Headers | undefined
            let relayOrigin:
              | {
                  payer: NativeOAuthAuthorization
                  headers: Headers
                  bodyText: string
                  billing?: AnthropicBillingRequest
                  takeRefusalCredit: () => string | undefined
                }
              | undefined
            let routingStatus: number | undefined
            const reportScoped401 = reportVault401
            // The relay scrubs each physical relay attempt's responses and
            // errors with that attempt's own credentials and the relay token;
            // a direct fallback is scrubbed by directFetch.
            const sendOnce = () =>
              sendViaRelay({
                config: relayConfig,
                input: rewritten.input,
                // The envelope's upstream.url carries the bearer to that URL.
                requireUpstreamUrl: requireOAuthDestination,
                init,
                headers: requestHeaders,
                body,
                fallback: directFetch,
                affinity: relayAffinity,
                // A target 400 needs the real status for the source resend.
                optimisticResponse:
                  relayConfig?.transport === 'websocket' &&
                  roundPlan?.kind !== 'round' &&
                  roundPlan?.kind !== 'routed',
                authorizeAttempt: async () => {
                  const nextAuthorization = await authorizePhysical()
                  lastSendRelayed = true
                  const nextAttempt = nextAuthorization.scopedAttempt
                  nativeAuthorization = nextAuthorization
                  served = {
                    ...served,
                    accessToken: nextAuthorization.accessToken,
                    accountIdentity: nextAuthorization.accountIdentity,
                    localSubject: nextAuthorization.localSubject,
                    scopedAttempt: nextAttempt,
                  }
                  const relayHeaders = new Headers(requestHeaders)
                  relayHeaders.set(
                    'authorization',
                    `Bearer ${nextAuthorization.accessToken}`,
                  )
                  const cacheAcceptance = {}
                  relayCacheAcceptance = cacheAcceptance
                  const acceptedBody = body
                  const billing = await billingFor(nextAuthorization, true)
                  nextAuthorization.assertBackgroundHandoff?.()
                  let refusalCredit: string | undefined
                  if (typeof acceptedBody === 'string') {
                    relayOrigin = {
                      payer: nextAuthorization,
                      headers: relayHeaders,
                      bodyText: acceptedBody,
                      billing,
                      takeRefusalCredit: () => {
                        const credit = refusalCredit
                        refusalCredit = undefined
                        return credit
                      },
                    }
                  }
                  markRoundSent()
                  noteSessionRequestSent(trace)
                  reportRoundSend()
                  return {
                    headers: relayHeaders,
                    billing,
                    streamTiming: streamTiming(billing?.model, acceptedBody),
                    beforeDispatch: () => {
                      nextAuthorization.assertBackgroundHandoff?.()
                      lastSend = startPhysicalSend()
                    },
                    ...(keepCompletedReply && {
                      observePhysicalResponse: (response: Response) =>
                        observeCompletedReply(response, nextAuthorization),
                    }),
                    ...(primary &&
                      clientStreamSource && {
                        onRefusalCredit: (credit: string) => {
                          refusalCredit = credit
                        },
                      }),
                    errorSecrets: [nextAuthorization.accessToken],
                    onUpstreamResponse: (status: number, headers: Headers) => {
                      observeExtraUsageSend(
                        nextAuthorization,
                        modelForIdentity,
                        status,
                        headers,
                        lastSend?.startedAtMs,
                      )
                      observeStickyReply(
                        nextAuthorization,
                        status,
                        headers,
                        modelForIdentity,
                      )
                    },
                    onUpstreamStatus: (status) => {
                      routingStatus = status
                      markResponded()
                      if (
                        status >= 200 &&
                        status < 300 &&
                        !init?.signal?.aborted
                      )
                        trackAcceptedRequest(cacheAcceptance, acceptedBody)
                      if (status !== 401 || !nextAttempt) return
                      relay401Attempt = nextAttempt
                      // A WebSocket can deliver a real upstream 401 after its
                      // optimistic response was handed to the host. Report
                      // then the exact version used for this send, never a
                      // newer version obtained after the rejection.
                      if (relayReturned)
                        void reportScoped401(nextAttempt, 'relay_status_field')
                    },
                  }
                },
                onResponseHeaders: (headers) => {
                  routingHeaders = headers
                  markResponded()
                  harvestQuotaHeaders(
                    headers,
                    served,
                    modelForIdentity,
                    routingStatus,
                  )
                  billingLineageTracker.commit(
                    activeBillingLineage,
                    extractAnthropicRequestId(headers),
                  )
                },
                onDumpCreated: (handle) => {
                  relayDump = handle
                },
                dumpTag: laneStartRequest ? 'start' : undefined,
              })
            return trackDispatch(async () => {
              let response: Response
              let vaultRefusal: 'not-active' | 'sign-in-required' | undefined
              const retainVaultRefusal = (code: unknown) => {
                if (code === 'not-active' || code === 'sign-in-required')
                  vaultRefusal = code
              }
              for (;;) {
                try {
                  response = await sendOnce()
                  break
                } catch (error) {
                  if (error !== replan) throw error
                  await prepareRoundAndThread()
                }
              }
              if (
                !usedDirectFetch &&
                relay401Attempt &&
                response.status === 401 &&
                typeof body === 'string' &&
                (fetchMethod(input, init) ?? '').toUpperCase() === 'POST' &&
                !init?.signal?.aborted
              ) {
                let rotated: NativeCustodyReceipt | undefined
                try {
                  rotated = await prepareVaultRetry(
                    relay401Attempt,
                    'model-relay',
                    init?.signal ?? undefined,
                    retainVaultRefusal,
                  )
                } catch {
                  // Keep the 401 and report the exact relay-served record below.
                }
                if (rotated) {
                  cancelAbandonedResponse(response)
                  logger.info(
                    'claustrum',
                    'retrying after scoped credential rotation',
                    {
                      accountId: oauthAccountId,
                      previousVersion: relay401Attempt.recordVersion,
                      newVersion: rotated.recordVersion,
                      transport: 'relay',
                    },
                  )
                  retryFromVault = {
                    served: relay401Attempt,
                    successor: rotated,
                  }
                  relay401Attempt = undefined
                  // sendOnce obtains its own fresh receipt for this HTTP retry.
                  response = await sendOnce()
                }
              }
              if (
                usedDirectFetch &&
                directAttempt &&
                response.status === 401 &&
                typeof body === 'string' &&
                (fetchMethod(input, init) ?? '').toUpperCase() === 'POST' &&
                !init?.signal?.aborted
              ) {
                let rotated: NativeCustodyReceipt | undefined
                try {
                  rotated = await prepareVaultRetry(
                    directAttempt,
                    'model',
                    init?.signal ?? undefined,
                    retainVaultRefusal,
                  )
                } catch {
                  // Preserve the genuine 401 if no replacement can be verified.
                }
                if (rotated) {
                  cancelAbandonedResponse(response)
                  logger.info(
                    'claustrum',
                    'retrying after scoped credential rotation',
                    {
                      accountId: oauthAccountId,
                      previousVersion: directAttempt.recordVersion,
                      newVersion: rotated.recordVersion,
                      transport: 'direct',
                    },
                  )

                  retryFromVault = { served: directAttempt, successor: rotated }
                  // Transport failures on the new attempt must propagate. They
                  // are not evidence that the new record's token was rejected.
                  response = await directFetch()
                }
              }
              if (vaultRefusal) {
                if (usedDirectFetch && directAttempt)
                  await reportScoped401(directAttempt, 'direct')
                if (!usedDirectFetch && relay401Attempt)
                  await reportScoped401(relay401Attempt, 'relay_status_field')
                cancelAbandonedResponse(response)
                init?.signal?.throwIfAborted()
                throw new VaultLoginRefusal(oauthAccountId, vaultRefusal)
              }
              if (
                response.status === 401 &&
                !nativeAuthorization.scopedAttempt &&
                typeof body === 'string' &&
                (fetchMethod(input, init) ?? '').toUpperCase() === 'POST' &&
                !init?.signal?.aborted
              ) {
                const rejectedAccess = nativeAuthorization.accessToken
                let replacement: NativeOAuthAuthorization | undefined
                try {
                  replacement = await authorizePhysical(rejectedAccess)
                } catch (error) {
                  if (certificateFailure(error, 'OpenCode')) throw error
                  nativeLocalRefreshFailures.set(response, error)
                }
                if (replacement && replacement.accessToken !== rejectedAccess) {
                  cancelAbandonedResponse(response)
                  response = usedDirectFetch
                    ? await directFetch()
                    : await sendOnce()
                }
              }
              if (threadRequest) {
                response = await threadRequest.recover(
                  response,
                  async (createBody, resendChain) => {
                    body = createBody
                    cacheChain = resendChain
                    return sendOnce()
                  },
                )
              }
              const handle = roundPlan?.request
              const targetPlan =
                roundPlan?.kind === 'round' || roundPlan?.kind === 'routed'
              if (targetPlan && handle && response.status === 400) {
                const payer = nativeAuthorization
                const options = refusalDispatchOptions(
                  payer,
                  relayOrigin?.headers ?? requestHeaders,
                  fullBodyText ?? '',
                  undefined,
                  undefined,
                  true,
                  lastSendRelayed,
                )
                if (options) {
                  // Install the template callback before the terminal resend:
                  // the resend's completion is reported by the round engine's
                  // lifecycle (handleTarget400), not by source retry dispatch.
                  roundLifecycle(payer)
                  const resendBilling = (model: string, chain?: CacheChain) =>
                    modelBillingRequest(
                      relayAffinity,
                      JSON.stringify({ model }),
                      {
                        accountId: payer.accountIdentity,
                        credentialId: payer.credentialId,
                        signIn: options.sentSignIn(),
                      },
                      billingRequestKind,
                      'subscription_included',
                      chain,
                    )
                  const resent = await rounds.handleTarget400(
                    handle,
                    response,
                    {
                      ...options,
                      send(request) {
                        if (primary && !roundTurn)
                          roundTurn = cacheKeepManager.beginRealTurn(
                            primary.sessionId,
                          )
                        return options.send(request)
                      },
                      isCurrentPrimary: () => isCurrentPrimary(payer),
                      onResendFailure: (model, chain) => {
                        const billing = resendBilling(model, chain)
                        if (billing) reportAnthropicBillingFailure(billing)
                      },
                      observeResendResponse: (response, model, chain) => {
                        if (response.ok)
                          observeStickyReply(
                            payer,
                            response.status,
                            response.headers,
                            model,
                          )
                        const billing = resendBilling(model, chain)
                        return observeAnthropicBillingResponse(
                          billing,
                          response,
                          undefined,
                          streamTiming(model),
                        )
                      },
                    },
                  )
                  if (resent !== response) dispatchResponses.add(resent)
                  response = resent
                }
              }
              if (
                response.ok &&
                !usedDirectFetch &&
                relayOrigin &&
                !dispatchResponses.has(response)
              ) {
                const dispatch = refusalDispatchOptions(
                  relayOrigin.payer,
                  relayOrigin.headers,
                  relayOrigin.bodyText,
                  relayOrigin.billing,
                  relayOrigin,
                )
                if (dispatch) {
                  response = dispatchRefusalFallback(response, dispatch)
                  dispatchResponses.add(response)
                }
              }
              if (!dispatchResponses.has(response)) {
                response = threadRequest?.observe(response) ?? response
                if (
                  response.ok &&
                  (clientStreamSource || (streaming && targetPlan)) &&
                  modelForIdentity
                ) {
                  // Client responses that cannot initiate a retry still hold
                  // unfinished tools and release completed tools as one step.
                  response = joinRefusalFallbackStream(response, {
                    sourceModel: primary?.model ?? modelForIdentity,
                    signal: init?.signal ?? undefined,
                    lifecycle: targetPlan
                      ? roundLifecycle(nativeAuthorization)
                      : undefined,
                    isFresh: () =>
                      readRefusalFallbackMode() === 'client' &&
                      (!primary || isFresh(nativeAuthorization)),
                  })
                }
              }
              trace?.mark('send_headers_received', {
                route,
                ms: roundMs(nowMs() - sendStart),
                status: response.status,
                relayConfigured: relayConfig != null,
                totalSendWithAccessMs: roundMs(nowMs() - start),
              })

              if (
                nativeAuthorization.extraUsage ||
                nativeAuthorization.extraUsageEnabled
              ) {
                const status = usedDirectFetch
                  ? response.status
                  : (routingStatus ?? response.status)
                if (status === 429 && trace && nativeAuthorization.extraUsage) {
                  const refused =
                    overageRefusedThisRequest.get(trace) ?? new Set<string>()
                  refused.add(nativeAuthorization.credentialId)
                  overageRefusedThisRequest.set(trace, refused)
                }
              }

              if (usedDirectFetch) {
                harvestQuotaHeaders(
                  response.headers,
                  served,
                  modelForIdentity,
                  response.status,
                )
                billingLineageTracker.commit(
                  activeBillingLineage,
                  extractAnthropicRequestId(response.headers),
                )
              }
              if (relayAffinity && !laneStartRequest) {
                const headers = usedDirectFetch
                  ? response.headers
                  : (routingHeaders ?? response.headers)
                // All retries for one client request reuse its trace, so report served only once.
                const servedTurn =
                  response.status < 400 &&
                  (!trace || !routingServedTurns.has(trace))
                if (servedTurn && trace) routingServedTurns.add(trace)
                const subject = {
                  accountIdentity: nativeAuthorization.accountIdentity,
                  credentialId: nativeAuthorization.scopedAttempt?.credentialId,
                }
                const question =
                  routingChoice && routingChoiceMatches(routingChoice, subject)
                    ? routingChoice.question
                    : undefined
                const reportedSend = (
                  sent: PhysicalSend | undefined,
                  observedAtMs = runtimeNow(),
                ) =>
                  sent && {
                    ...routingSend(question, sent.modelId, sent.startedAtMs),
                    observedAtMs,
                  }
                routingRelay.report(
                  relayAffinity,
                  subject,
                  headers,
                  response.status,
                  modelForIdentity,
                  servedTurn,
                  usedDirectFetch || routingStatus === 429,
                  reportedSend(lastSend, lastSend?.respondedAtMs),
                )
                if (response.status === 200) {
                  // Keep the upstream headers before sticky retries replace the
                  // response's status or Retry-After for the host.
                  routingStreamLimits.set(response, () =>
                    routingRelay.report(
                      relayAffinity,
                      subject,
                      headers,
                      429,
                      modelForIdentity,
                      false,
                      false,
                      reportedSend(streamedFallbackSend ?? lastSend),
                    ),
                  )
                }
              }
              attachCacheDiagnosticsResponse(response, {
                source: laneStartRequest ? 'start' : 'turn',
                toolNameMap,
                failThread: threadRequest?.fail,
                accountId: oauthAccountId,
                synthetic: laneStartRequest,
                betaInfo,
                requestedModel: parseRequestModel(body),
                request: cacheDiagnosticsRequest,
                trackSessionId: relayAffinity ?? undefined,
                dump: usedDirectFetch ? directDump : relayDump,
                status: response.status,
                streaming,
              })
              if (usedDirectFetch && directAttempt && response.status === 401) {
                await reportScoped401(directAttempt, 'direct')
              }
              relayReturned = true
              if (!usedDirectFetch && relay401Attempt) {
                await reportScoped401(relay401Attempt, 'relay_status_field')
              }
              // The vault has been told about the 401 above. If the request was
              // cancelled after the 401 arrived (before or while the vault was
              // asked for a newer credential), end it as cancelled here.
              if (response.status === 401)
                await endIfCancelled(response, init?.signal)
              if (serverFallbackModel)
                serverFallbackResponses.set(response, serverFallbackModel)
              if (response.ok) {
                // HTTP relay success is accepted even without a request-id;
                // an optimistic WebSocket 200 still needs its upstream status.
                if (
                  !usedDirectFetch &&
                  relayCacheAcceptance &&
                  response.headers.get('x-cortexkit-relay-optimistic') !==
                    'true'
                )
                  trackAcceptedRequest(relayCacheAcceptance)
                // Local order chose this login. Later choices and cache
                // warm-ups must follow it. A title or another side request
                // doesn't hold the conversation's cache.
                if (
                  relayAffinity &&
                  requestClass === 'main' &&
                  billingRequestKind === 'primary' &&
                  !routingChoice &&
                  !init?.signal?.aborted &&
                  hasSharedRouting() &&
                  getRoutingMode(currentStorage ?? null) !== 'sticky-balanced'
                ) {
                  const sessionId = relayAffinity
                  commitRequestChange(() => {
                    void recordServedLogin(
                      sessionId,
                      oauthAccountId,
                      modelForIdentity,
                    )
                  })
                }
                usagePublications.publish(async (signal) => {
                  if (served.scopedAttempt)
                    await nativeAccounts.vault.publish(
                      served.scopedAttempt,
                      {
                        lastUsed: Date.now(),
                      },
                      signal,
                    )
                  else if (served.localSubject)
                    await nativeAccounts.publishLocal(
                      served.localSubject,
                      {
                        lastUsed: Date.now(),
                      },
                      signal,
                    )
                })
              }
              return response
            }).finally(() => roundTurn?.pause())
          }

          function getFallbackQuota(account: {
            id: string
            access?: string
            quota?: OAuthQuotaSnapshot
            authLineageId?: string
          }): OAuthQuotaSnapshot | undefined {
            // Cached entries are scoped to stable account ids; token rotation
            // must not discard an otherwise valid account-level observation.
            return (
              quotaManager.getFallback(account.id, account)?.quota ??
              account.quota
            )
          }

          function responseShowsMainQuotaExhausted(
            response: Response,
            streamingRateLimited: boolean,
          ) {
            return response.status === 429 || streamingRateLimited
          }

          function routingMainQuotaEntry(
            identity?: MainQuotaIdentityBinding,
            storage: AccountStorage | null = headerRoutingPolicyStorage,
          ) {
            return routingQuotaEntry(
              'main',
              identity?.routingLineage,
              identity?.accountIdentity,
              quotaManager.getMain(identity?.quotaKey ?? mainQuotaAccountId),
              storage,
            )
          }
          function mainQuotaEntryIsFreshExhausted(
            accessToken?: string,
            mainQuotaIdentity?: MainQuotaIdentityBinding,
          ) {
            if (!accessToken && !mainQuotaIdentity?.accountIdentity)
              return false
            const usedUp = includedBlocker(
              peekAccount('main'),
              headerRoutingPolicyStorage,
              undefined,
            )
            if (usedUp) return true
            const entry = routingMainQuotaEntry(mainQuotaIdentity)
            // Saved quota can select a paid candidate before authorizing main.
            // Each paid send still needs its own fresh poll.
            return Boolean(
              entry &&
                (accessToken ||
                  entry.quota.accountIdentity ===
                    mainQuotaIdentity?.accountIdentity) &&
                entry.refreshAfter > Date.now() &&
                quotaSnapshotIsExhausted(entry.quota) &&
                (entry.quota.source !== 'headers' ||
                  currentHeaderRoutingObservation(
                    'main',
                    mainQuotaIdentity?.routingLineage,
                    mainQuotaIdentity?.accountIdentity,
                  )?.generalExhausted === true ||
                  (['five_hour', 'seven_day'] as const).some(
                    (key) =>
                      entry.quota.fieldSources?.[key] === 'poll' &&
                      (entry.quota[key]?.remainingPercent ?? 1) <= 0,
                  )),
            )
          }

          async function pollMainForPaidFallback(
            accessToken?: string,
            mainQuotaIdentity?: MainQuotaIdentityBinding,
            signal?: AbortSignal,
          ): Promise<OAuthQuotaSnapshot | undefined> {
            try {
              let accountIdentity = mainQuotaIdentity?.accountIdentity
              if (!accessToken || !accountIdentity) {
                // Bind a deferred or newly selected main login without
                // granting admission for the refused model on that login.
                const primary = await authorizeOAuth(
                  'main',
                  signal,
                  undefined,
                  undefined,
                  'serve',
                  undefined,
                  undefined,
                  undefined,
                  { refreshRetry: false },
                )
                if (
                  accountIdentity &&
                  (!primary.accountIdentity ||
                    !sameAccount(accountIdentity, primary.accountIdentity))
                )
                  return undefined
                accountIdentity = primary.accountIdentity
                accessToken = primary.accessToken
              }
              if (!accountIdentity) return undefined
              let exhausted: OAuthQuotaSnapshot | undefined
              await quotaManager.refreshMain(
                mainQuotaIdentity?.quotaKey ?? accountIdentity,
                accessToken,
                mainQuotaIdentity?.generation,
                undefined,
                (raw) => {
                  if (
                    raw.accountIdentity === accountIdentity &&
                    quotaPollProvesGeneralExhaustion(raw)
                  )
                    exhausted = raw
                },
              )
              return exhausted
            } catch {
              signal?.throwIfAborted()
              return undefined
            }
          }

          // All fallback-selection paths apply killswitch policy after finding
          // usable accounts; softer quota routing cannot bypass a killswitch.
          async function getRoutableFallbackAccounts(
            storageArg: Awaited<ReturnType<typeof loadAccounts>>,
            options: {
              includeApiRoutes?: boolean
              includeExtraUsage?: boolean
              modelId?: string
              routing?: RequestRouting
            } = {},
          ): Promise<Array<OAuthAccount | ApiKeyAccount>> {
            // Ordered eligibility needs current quota even when hard-limit
            // enforcement (the killswitch) is off. The serialized sweep reuses
            // fresh readings without waiting for their persistence to disk.
            const requiredByPolicy = isKillswitchEnabled(storageArg)
            const unavailable = await refreshFallbackQuotas(
              false,
              requiredByPolicy,
              options.modelId,
              'admission',
              // After a refusal, a used-up login may be the last one left.
              !options.routing ||
                options.routing.refusedOAuth.size > 0 ||
                options.routing.refusal.latest !== undefined,
            )
            // Polling can also bind a newly discovered account UUID. Filter
            // the fresh native overlay, not the request's earlier account view.
            storageArg = await loadAccounts(accountStoragePath)
            if (requiredByPolicy) {
              if (storageArg && unavailable.size)
                storageArg = {
                  ...storageArg,
                  accounts: storageArg.accounts.filter(
                    (account) =>
                      !unavailable.has(account.id) ||
                      killswitchPassesPolicy(
                        undefined,
                        storageArg,
                        account.id,
                        options.modelId,
                      ),
                  ),
                }
            }
            const providerSkipped = new Set<string>()
            const { routing } = options
            const usableOAuth = await fallbackManager.getUsableFallbackAccounts(
              storageArg,
              {
                modelId: options.modelId,
                skipProviderBlocked: routing
                  ? (account, quota) => {
                      if (
                        !fallbackProviderBlocked(
                          account,
                          storageArg,
                          routing,
                          quota,
                        )
                      )
                        return false
                      providerSkipped.add(account.id)
                      return true
                    }
                  : undefined,
              },
            )
            const usableOAuthById = new Map(
              usableOAuth.map((account) => [account.id, account]),
            )
            const usable: Array<OAuthAccount | ApiKeyAccount> = []
            const extra: OAuthAccount[] = []
            const paid: ApiKeyAccount[] = []
            const views = getUseExtraUsage(storageArg)
              ? (await nativeAccounts.read()).accounts
              : []
            for (const account of storageArg?.accounts ?? []) {
              if (storageArg && isOAuthAccount(account)) {
                const view = views.find((row) => row.id === account.id)
                const login = view && confirmedRefusalLogin(view)
                if (
                  login &&
                  routing &&
                  overageRefusedThisRequest.get(routing.trace)?.has(login)
                )
                  continue
                const usage = foregroundQuota(
                  view,
                  storageArg,
                  options.modelId,
                  getFallbackQuota(account),
                )
                if (usage?.blocked) continue
                if (usage?.extra) {
                  if (options.includeExtraUsage !== false) extra.push(account)
                  continue
                }
                if (providerSkipped.has(account.id)) continue
                if (isScopedCustodyActive(storageArg)) {
                  const usableAccount = usableOAuthById.get(account.id)
                  if (usableAccount) usable.push(usableAccount)
                  continue
                }
                if (getClaustrumMode(storageArg) !== 'local') continue
                const usableAccount = usableOAuthById.get(account.id)
                if (usableAccount) {
                  usable.push(usableAccount)
                } else if (
                  account.access &&
                  (!account.expires || account.expires > Date.now()) &&
                  !isPermanentRefreshError(account.lastRefreshError) &&
                  !refreshBackoffActive(
                    account.lastRefreshError,
                    account.id,
                    Date.now(),
                    tokenFingerprint(account.refresh),
                  ) &&
                  !readThreeWayBoolean(
                    storageArg?.quota?.failClosedOnUnknownQuota,
                    false,
                  ) &&
                  !quotaSnapshotHasStandardWindows(getFallbackQuota(account))
                ) {
                  usable.push(account)
                }
                continue
              }
              if (
                options.includeApiRoutes === true &&
                isApiKeyAccount(account) &&
                nativeAccountCanServe(account) &&
                isValidApiBaseURL(account.baseURL)
              ) {
                paid.push(account)
              }
            }
            usable.push(...extra, ...paid)
            if (!isKillswitchEnabled(storageArg)) return usable
            return usable.filter((account) =>
              isOAuthAccount(account)
                ? killswitchPassesPolicy(
                    getFallbackQuota(account),
                    storageArg,
                    account.id,
                    options.modelId,
                  )
                : true,
            )
          }

          async function buildStickyOAuthRoutes(input: {
            sessionId: string
            storage: AccountStorage | null
            vaultOmissions: VaultOmissions
            mainAccessToken: string
            mainRefreshToken?: string
            mainPolicyDenied?: boolean
            mainCredentialUnavailable?: boolean
            requestedModelId?: string
            mainQuotaIdentity?: MainQuotaIdentityBinding
            afterRefusal?: boolean
          }) {
            const mainQuotaIdentity = input.mainQuotaIdentity?.quotaKey
            const mainEntry = routingMainQuotaEntry(
              input.mainQuotaIdentity,
              input.storage,
            )
            // The check of a used-up login ran before or runs beside this
            // request. After a refusal, that login may be the last one left.
            const usedUp = (id: string) =>
              !input.afterRefusal &&
              !!includedBlocker(
                peekAccount(id),
                input.storage,
                input.requestedModelId,
              )
            let mainQuota = mainEntry?.quota
            if (
              !usedUp(STICKY_ROUTING_MAIN_ACCOUNT_ID) &&
              !input.vaultOmissions.has(STICKY_ROUTING_MAIN_ACCOUNT_ID) &&
              !stickyQuotaAdmissionIsFresh(
                mainEntry?.quota,
                input.storage,
                runtimeNow(),
                input.requestedModelId,
              )
            ) {
              try {
                mainQuota = await quotaManager.refreshMain(
                  mainQuotaIdentity,
                  input.mainAccessToken,
                  input.mainQuotaIdentity?.generation,
                  'admission',
                )
              } catch {}
            }
            const credentialUnavailable = new Set(input.vaultOmissions.keys())
            if (input.mainCredentialUnavailable)
              credentialUnavailable.add(STICKY_ROUTING_MAIN_ACCOUNT_ID)
            const usableFallbacks =
              await fallbackManager.getUsableFallbackAccounts(input.storage, {
                modelId: input.requestedModelId,
                credentialUnavailable,
              })
            const latestStorage =
              (await loadAccounts(accountStoragePath)) ?? input.storage
            const allRoutes: StickyOAuthRoute[] = []
            const isScoped = isScopedCustodyActive(latestStorage)
            if (isScoped) {
              const primary = latestStorage?.claustrum?.primaryAccount
              const primaryIdentity = latestStorage?.mainAccountId
              const primaryAvailable =
                primary !== undefined &&
                primaryIdentity &&
                !input.vaultOmissions.has(STICKY_ROUTING_MAIN_ACCOUNT_ID) &&
                nativeAccountCanServe(primary) &&
                !latestStorage?.claustrum?.disabledAccountIdentities?.includes(
                  primaryIdentity,
                )
              if (primaryAvailable) {
                if (
                  mainQuotaIdentity &&
                  !sameAccount(mainQuotaIdentity, primaryIdentity)
                ) {
                  // Main can be rebound while the previous login's quota is
                  // still cached. Use only a reading for the new account.
                  const storedQuota = latestStorage?.quota?.mainQuota
                  mainQuota =
                    storedQuota?.accountIdentity === primaryIdentity
                      ? storedQuota
                      : undefined
                  if (
                    !stickyQuotaAdmissionIsFresh(
                      mainQuota,
                      latestStorage,
                      runtimeNow(),
                      input.requestedModelId,
                    )
                  ) {
                    try {
                      const quota = await nativeAccounts.fetchQuota(
                        STICKY_ROUTING_MAIN_ACCOUNT_ID,
                        undefined,
                        undefined,
                        undefined,
                        'admission',
                      )
                      if (quota.accountIdentity === primaryIdentity)
                        mainQuota = quota
                    } catch {}
                  }
                }
                allRoutes.push({
                  id: STICKY_ROUTING_MAIN_ACCOUNT_ID,
                  access: '',
                  quota: mainQuota,
                  identity: { kind: 'known', accountId: primaryIdentity },
                  order: 0,
                  scoped: true,
                })
              }
            } else if (
              (input.mainAccessToken || input.mainPolicyDenied) &&
              !isPermanentRefreshError(
                latestStorage?.refresh?.mainLastRefreshError,
              )
            ) {
              allRoutes.push({
                id: STICKY_ROUTING_MAIN_ACCOUNT_ID,
                access: input.mainAccessToken,
                quota: mainQuota,
                identity: mainQuotaIdentity
                  ? { kind: 'known', accountId: mainQuotaIdentity }
                  : { kind: 'unknown' },
                order: 0,
              })
            }
            if (isScoped) {
              for (const [index, stored] of (
                latestStorage?.accounts ?? []
              ).entries()) {
                if (!nativeAccountCanServe(stored) || !isOAuthAccount(stored))
                  continue
                if (stored.claustrumScopedCredentialId) {
                  let accountQuota = getFallbackQuota(stored)
                  if (
                    !usedUp(stored.id) &&
                    !stickyQuotaAdmissionIsFresh(
                      accountQuota,
                      latestStorage,
                      runtimeNow(),
                      input.requestedModelId,
                    )
                  ) {
                    try {
                      accountQuota = await quotaManager.refreshFallback(
                        stored.id,
                        '',
                        stored,
                        undefined,
                        true,
                      )
                    } catch {}
                  }
                  allRoutes.push({
                    id: stored.id,
                    access: '',
                    quota: accountQuota,
                    identity: { kind: 'known', accountId: stored.id },
                    order: index + 1,
                    account: stored,
                    scoped: true,
                  })
                }
              }
            } else {
              const usableFallbacksById = new Map(
                usableFallbacks.map((candidate) => [candidate.id, candidate]),
              )
              for (const [index, stored] of (
                latestStorage?.accounts ?? []
              ).entries()) {
                if (!nativeAccountCanServe(stored) || !isOAuthAccount(stored))
                  continue
                const account = usableFallbacksById.get(stored.id) ?? stored
                // Retain temporarily unavailable account metadata so sticky
                // sessions can keep their account assignment. Only IDs with
                // separately authorized credentials can serve requests;
                // these empty access fields cannot supply a bearer token.
                if (isPermanentRefreshError(account.lastRefreshError)) continue
                let accountQuota = getFallbackQuota(account)
                if (
                  !usedUp(account.id) &&
                  !stickyQuotaAdmissionIsFresh(
                    accountQuota,
                    latestStorage,
                    Date.now(),
                    input.requestedModelId,
                  )
                ) {
                  try {
                    accountQuota = await quotaManager.refreshFallback(
                      account.id,
                      account.access ?? '',
                      account,
                      undefined,
                      true,
                    )
                  } catch {}
                }
                allRoutes.push({
                  id: account.id,
                  access: account.access ?? '',
                  quota: accountQuota,
                  identity: { kind: 'known', accountId: account.id },
                  order: index + 1,
                  account,
                })
              }
            }

            const usableIds = new Set(
              usableFallbacks.map((account) => account.id),
            )
            const views = (await nativeAccounts.read()).accounts
            const usedUpAccountIds = new Set<string>()
            for (const route of allRoutes) {
              const view = views.find((row) => row.id === route.id)
              if (includedBlocker(view, latestStorage, input.requestedModelId))
                usedUpAccountIds.add(route.id)
              route.quota = decisionQuota(
                view,
                latestStorage,
                input.requestedModelId,
                route.quota,
              )
            }
            const usageFor = (route: StickyOAuthRoute) =>
              foregroundQuota(
                views.find((view) => view.id === route.id),
                latestStorage,
                input.requestedModelId,
                route.quota,
              )
            const retainAccountIds = new Set(
              allRoutes.flatMap((route) => {
                const refreshError =
                  route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID
                    ? latestStorage?.refresh?.mainLastRefreshError
                    : route.account?.lastRefreshError
                const sidecarRefreshError = !route.scoped
                const accountIdentity =
                  route.identity.kind === 'known'
                    ? route.identity.accountId
                    : undefined
                if (
                  sidecarRefreshError &&
                  isPermanentRefreshError(refreshError)
                )
                  return []
                if (
                  sidecarRefreshError &&
                  refreshBackoffActive(
                    refreshError,
                    accountIdentity,
                    Date.now(),
                    route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID
                      ? input.mainRefreshToken
                        ? tokenFingerprint(input.mainRefreshToken)
                        : undefined
                      : route.account?.refresh
                        ? tokenFingerprint(route.account.refresh)
                        : undefined,
                  ) &&
                  (route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID ||
                    !usableIds.has(route.id))
                )
                  return []
                const usage = usageFor(route)
                if (usage?.blocked) return []
                if (usage?.extra) return [route.id]
                if (
                  stickyQuotaAdmissionIsFresh(
                    route.quota,
                    latestStorage,
                    Date.now(),
                    input.requestedModelId,
                  ) &&
                  decideStickyQuotaFailure({
                    quota: route.quota,
                    modelId: input.requestedModelId,
                    sessionId: input.sessionId,
                    holdUntil: sessionCacheActivity.holdUntil(
                      input.sessionId,
                      route.id,
                      Date.now(),
                      getMaxSameAccountWait(latestStorage),
                    ),
                  }).action === 'migrate'
                ) {
                  return []
                }
                if (
                  quotaWindowHasReset(
                    getScopedQuotaWindowForModel(
                      route.quota,
                      input.requestedModelId,
                    ),
                  ) &&
                  !quotaSnapshotPassesModelScope(
                    route.quota,
                    input.requestedModelId,
                    latestStorage,
                  )
                )
                  return []
                if (
                  isKillswitchEnabled(latestStorage) &&
                  !killswitchPassesPolicy(
                    route.quota,
                    latestStorage,
                    route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID
                      ? undefined
                      : route.id,
                    input.requestedModelId,
                  )
                ) {
                  return []
                }
                return [route.id]
              }),
            )
            const candidates = allRoutes.flatMap<StickyRouteCandidate>(
              (route) => {
                const refreshError =
                  route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID
                    ? latestStorage?.refresh?.mainLastRefreshError
                    : route.account?.lastRefreshError
                const sidecarRefreshError = !route.scoped
                const accountIdentity =
                  route.identity.kind === 'known'
                    ? route.identity.accountId
                    : undefined
                if (
                  credentialUnavailable.has(route.id) ||
                  (sidecarRefreshError &&
                    isPermanentRefreshError(refreshError)) ||
                  (sidecarRefreshError &&
                    refreshBackoffActive(
                      refreshError,
                      accountIdentity,
                      Date.now(),
                      route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID
                        ? input.mainRefreshToken
                          ? tokenFingerprint(input.mainRefreshToken)
                          : undefined
                        : route.account?.refresh
                          ? tokenFingerprint(route.account.refresh)
                          : undefined,
                    ) &&
                    (route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID ||
                      !usableIds.has(route.id)))
                )
                  return []
                const usage = usageFor(route)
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
                const accountId =
                  route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID
                    ? undefined
                    : route.id
                const quota = quotaSnapshotHasStandardWindows(route.quota)
                  ? route.quota
                  : undefined
                const quotaState: QuotaState = quota
                  ? { kind: 'known', quota }
                  : { kind: 'unknown' }
                const policyQuota =
                  quota ??
                  (quotaSnapshotHasNoLimits(route.quota)
                    ? route.quota
                    : undefined)
                const passesKillswitch =
                  !isKillswitchEnabled(latestStorage) ||
                  killswitchPassesPolicy(
                    policyQuota,
                    latestStorage,
                    accountId,
                    input.requestedModelId,
                  )
                const passes =
                  passesKillswitch &&
                  quotaSnapshotPassesPolicy(policyQuota, latestStorage) &&
                  (quotaState.kind === 'unknown' ||
                    (quotaSnapshotPassesModelScope(
                      quotaState.quota,
                      input.requestedModelId,
                      latestStorage,
                    ) &&
                      (route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID ||
                        usableIds.has(route.id) ||
                        Boolean(route.scoped))))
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
              storage: latestStorage,
              allRoutes,
              candidates,
              retainAccountIds,
              usedUpAccountIds,
              credentialUnavailable,
            }
          }

          const serverFallbackResponses = new WeakMap<Response, string>()
          function cancelAbandonedResponse(response?: Response) {
            void response?.body?.cancel().catch(() => {})
          }

          function createRefusalOwner() {
            let latest: Response | undefined
            let main: Response | undefined
            return {
              get latest() {
                return latest
              },
              get main() {
                return main
              },
              keep(response: Response, isMain = false) {
                if (latest !== main && latest !== response)
                  cancelAbandonedResponse(latest)
                // Keep the primary response separately: fallback-first may have
                // already tried main on shared advice and must not send it again.
                if (isMain && main !== response) {
                  cancelAbandonedResponse(main)
                  main = response
                }
                latest = response
              },
              finish(response?: Response) {
                if (latest !== main && latest !== response)
                  cancelAbandonedResponse(latest)
                if (main !== response) cancelAbandonedResponse(main)
                latest = main = undefined
              },
            }
          }

          type FetchRoutingState = Pick<
            RequestRouting,
            | 'hostRequestId'
            | 'trace'
            | 'refusal'
            | 'attemptedPaid'
            | 'spentVaultRetries'
            | 'refusedOAuth'
            | 'vaultOmissions'
            | 'fallbackRefusalHeaders'
            | 'providerBlockers'
          > & {
            requestStartedAt: number
            requestSequence: number
            countedRequest: boolean
            refusalHeaders: Map<string, Headers>
            sentVaultRoutes: VaultSend[]
          }

          function withRefusalOwner(
            fetch: (
              input: string | URL | Request,
              init: RequestInit | undefined,
              choseAgain: boolean,
              state: FetchRoutingState,
            ) => Promise<Response>,
          ) {
            const run = async (
              input: string | URL | Request,
              init: RequestInit | undefined,
              choseAgain: boolean,
              state: FetchRoutingState,
            ) => {
              try {
                return await withCatalogTrustRefusal(async () => {
                  await requireCatalogTrust()
                  return fetch(input, init, choseAgain, state)
                })
              } catch (error) {
                const certificate = certificateFailure(error, 'OpenCode')
                // OpenCode retries an ECONNRESET or a message such as "fetch
                // failed", including on otherwise final errors. Only pass on
                // the fixed sentence, not the runtime's code, cause or name.
                if (certificate) throw new Error(certificate.message)
                if (!(error instanceof CatalogTrustRefusal)) throw error
                const response = catalogTrustRefusalResponse(error)
                localInvalidRequestResponses.add(response)
                return response
              }
            }
            return async (
              input: string | URL | Request,
              init?: RequestInit,
            ) => {
              let choseAgain = false
              const state: FetchRoutingState = {
                hostRequestId: randomUUID(),
                requestStartedAt: Date.now(),
                requestSequence: ++sidebarRequestSequence,
                trace: createPerfTrace({
                  bodyBytes:
                    typeof init?.body === 'string'
                      ? init.body.length
                      : undefined,
                }),
                refusal: createRefusalOwner(),
                attemptedPaid: new Set(),
                spentVaultRetries: new Set(),
                refusedOAuth: new Set(),
                vaultOmissions: new Map(),
                fallbackRefusalHeaders: new Map(),
                providerBlockers: new Map(),
                countedRequest: false,
                refusalHeaders: new Map(),
                sentVaultRoutes: [],
              }
              const { vaultOmissions, sentVaultRoutes } = state
              vaultSends.set(state.spentVaultRetries, {
                sent: sentVaultRoutes,
                omissions: vaultOmissions,
              })
              try {
                for (;;) {
                  try {
                    return await run(input, init, choseAgain, state)
                  } catch (error) {
                    if (error instanceof ChooseLoginAgain && !choseAgain) {
                      choseAgain = true
                      continue
                    }
                    // A lane start prepares the chat's cache on its chosen login only.
                    if (
                      !(error instanceof VaultLoginRefusal) ||
                      mergeHeaders(input, init).get(
                        LANE_START_REQUEST_HEADER,
                      ) === '1' ||
                      vaultOmissions.get(error.routeId) ||
                      !isReplayableRequest(input, init?.body)
                    )
                      throw error
                    // A fresh vault list can make this login available again,
                    // but the same message must never take it back.
                    for (const login of sentVaultRoutes)
                      if (!vaultOmissions.has(login.routeId))
                        vaultOmissions.set(login.routeId, undefined)
                    vaultOmissions.set(error.routeId, error)
                  }
                }
              } finally {
                state.refusal.finish()
              }
            }
          }

          function scheduleServedFallbackQuotaRefresh(
            account: OAuthAccount,
            storage: Awaited<ReturnType<typeof loadAccounts>>,
          ) {
            // Keep the serving fallback's quota fresh on the same cadence as
            // main, without delaying the response or polling idle fallbacks.
            if (
              !mainQuotaRoutingEnabled(storage) ||
              !quotaManager.shouldRefreshOnRequestCount(sessionRequestCount)
            )
              return
            // The empty token is deliberate: the shared account runtime
            // (nativeAccounts) fetches the account's credential for the poll.
            void quotaManager
              .refreshFallback(account.id, '', account)
              .then(() => refreshSidebarQuota())
              .catch(() => {})
          }

          type RequestRouting = {
            trace: PerfTrace
            refusalFallbackMode: RefusalFallbackMode
            refusal: ReturnType<typeof createRefusalOwner>
            attemptedPaid: Set<string>
            /**
             * Vault credentials whose refresh retries this request has used up.
             * Later authorizations for them ask the vault once, without waiting.
             */
            spentVaultRetries: Set<string>
            refusedOAuth: Set<string>
            vaultOmissions: VaultOmissions
            fallbackRefusalHeaders: Map<
              string,
              { identity: string | undefined; headers: Headers }
            >
            providerBlockers: Map<string, StickyQuotaBlocker>
            sessionId: string | null
            modelId: string | undefined
            laneStartRequest: boolean
            hostRequestId: string
            shared?: {
              afterRefusal: (
                id: string,
                response: Response,
              ) => Promise<Response | undefined>
              skipLocal: (id: string) => boolean
              allowPaidFallback: () => boolean
            }
          }

          function fallbackProviderBlocked(
            account: OAuthAccount,
            storage: AccountStorage | null,
            routing: RequestRouting,
            quota = getFallbackQuota(account),
          ): boolean {
            const modelId = routing.modelId
            const usedUp = includedBlocker(
              peekAccount(account.id),
              storage,
              modelId,
            )
            if (getRoutingMode(storage) === 'sticky-balanced') return !!usedUp
            const now = Date.now()
            const refusal = routing.fallbackRefusalHeaders.get(account.id)
            const observed = stickyQuotaBlockerInForce({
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
            const blocker =
              usedUp &&
              (observed?.resetAt === undefined ||
                usedUp.resetAt > observed.resetAt)
                ? usedUp
                : observed
            if (blocker) routing.providerBlockers.set(account.id, blocker)
            else routing.providerBlockers.delete(account.id)
            return Boolean(blocker)
          }

          async function tryUsableFallbackAccounts(
            input: string | URL | Request,
            init: RequestInit | undefined,
            accounts: Array<OAuthAccount | ApiKeyAccount>,
            storage: Awaited<ReturnType<typeof loadAccounts>>,
            currentResponse: Response | undefined,
            routing: RequestRouting,
            options?: {
              returnLastOnExhausted?: boolean
              mainAccessToken?: string
              mainQuotaIdentity?: MainQuotaIdentityBinding
              onSuccess?: (account: { id: string; access?: string }) => void
              laneStartRequest?: boolean
            },
          ) {
            if (!accounts.length) return currentResponse ?? null

            const returnLastOnExhausted = options?.returnLastOnExhausted ?? true
            const { trace, refusal, shared, attemptedPaid, refusedOAuth } =
              routing
            const views = getUseExtraUsage(storage)
              ? (await nativeAccounts.read()).accounts
              : []
            const fallbackUsage = (account: OAuthAccount) =>
              views.length
                ? foregroundQuota(
                    views.find((view) => view.id === account.id),
                    storage,
                    routing.modelId,
                    getFallbackQuota(account),
                    routing.sessionId ?? undefined,
                  )
                : undefined
            let attempted = false
            const ordered = [...accounts]
            for (let index = 0; index < ordered.length; index++) {
              const pending = ordered[index]
              if (pending && refusedOAuth.size && isOAuthAccount(pending)) {
                const pendingExtra = !!fallbackUsage(pending)?.extra
                const warm = sessionCacheActivity.warmRetryAccount(
                  routing.sessionId,
                  ordered.slice(index).filter((account) => {
                    if (
                      !isOAuthAccount(account) ||
                      !nativeAccountCanServe(account) ||
                      refusedOAuth.has(account.id) ||
                      shared?.skipLocal(account.id)
                    )
                      return false
                    const usage = fallbackUsage(account)
                    // A warm cache cannot move an extra-usage login ahead of
                    // a login that can still use included quota.
                    return (
                      !usage?.blocked &&
                      !!usage?.extra === pendingExtra &&
                      (pendingExtra ||
                        !stickyQuotaBlockerInForce({
                          quota: getFallbackQuota(account),
                          modelId: routing.modelId,
                        }))
                    )
                  }),
                  (account) => account.id,
                )
                if (warm && warm !== pending) {
                  ordered.splice(ordered.indexOf(warm, index), 1)
                  ordered.splice(index, 0, warm)
                }
              }
              const account = ordered[index]
              if (!account) break
              if (
                shared?.skipLocal(account.id) ||
                routing.vaultOmissions.has(account.id)
              )
                continue
              const usage = isOAuthAccount(account)
                ? fallbackUsage(account)
                : undefined
              if (
                isOAuthAccount(account) &&
                (usage?.blocked ||
                  (usage?.extra
                    ? options?.laneStartRequest || refusedOAuth.has(account.id)
                    : fallbackProviderBlocked(account, storage, routing)))
              )
                continue
              let response: Response
              if (isApiKeyAccount(account)) {
                if (getClaustrumMode(storage) !== 'local') continue
                if (shared && !shared.allowPaidFallback()) continue
                if (attemptedPaid.has(account.id)) continue
                // The subscription limit may have reset between paid attempts.
                const raw = await pollMainForPaidFallback(
                  options?.mainAccessToken,
                  options?.mainQuotaIdentity,
                  init?.signal ?? undefined,
                )
                if (!raw) break
                if (
                  getUseExtraUsage(storage) &&
                  !options?.laneStartRequest &&
                  !refusedOAuth.has('main')
                ) {
                  const main = (await nativeAccounts.read()).accounts.find(
                    (row) => row.id === 'main',
                  )
                  const login = main && confirmedRefusalLogin(main)
                  if (
                    login &&
                    !overageRefusedThisRequest.get(trace)?.has(login) &&
                    main?.accountIdentity === raw.accountIdentity &&
                    foregroundQuota(main, storage, routing.modelId, raw)?.extra
                  ) {
                    const subscription = await sendWithAccessToken(
                      input,
                      init,
                      routing.hostRequestId,
                      routing.spentVaultRetries,
                      '',
                      routing.refusalFallbackMode,
                      trace,
                      'main',
                      storage,
                      'main',
                      undefined,
                      false,
                      options?.mainQuotaIdentity,
                    )
                    if (!shouldFallbackResponse(subscription, storage)) {
                      const result = await inspectStreamingRateLimit(
                        subscription,
                        trace,
                      )
                      if (!result.rateLimited) {
                        return result.response
                      }
                      refusal.keep(result.response, true)
                    } else refusal.keep(subscription, true)
                    refusedOAuth.add('main')
                    attempted = true
                    // A key still needs fresh proof after the subscription attempt.
                    index--
                    continue
                  }
                }
                response = await sendWithApiAccount(
                  input,
                  init,
                  account,
                  routing,
                  `api_fallback_${index}`,
                )
              } else if (
                isScopedCustodyActive(storage) &&
                account.claustrumScopedCredentialId
              ) {
                let credential: NativeOAuthAuthorization
                try {
                  credential = await authorizeOAuth(
                    account.id,
                    init?.signal ?? undefined,
                    undefined,
                    parseRequestModel(await fetchBody(input, init)),
                    'serve',
                    undefined,
                    routing.sessionId ?? undefined,
                    !options?.laneStartRequest,
                    undefined,
                    routing.spentVaultRetries,
                  )
                } catch (error) {
                  if (error instanceof NativeModelPolicyError) continue
                  throw error
                }
                const scopedAttempt = credential.scopedAttempt
                if (!scopedAttempt)
                  throw new Error(
                    'Native vault fallback credential is unavailable',
                  )
                response = await sendWithAccessToken(
                  input,
                  init,
                  routing.hostRequestId,
                  routing.spentVaultRetries,
                  scopedAttempt.accessToken,
                  routing.refusalFallbackMode,
                  trace,
                  `fallback_${index}`,
                  storage,
                  account.id,
                  account.authLineageId,
                  options?.laneStartRequest,
                  undefined,
                  scopedAttempt,
                )
              } else if (
                getClaustrumMode(storage) === 'local' &&
                (account.access || usage?.extra)
              ) {
                response = await sendWithAccessToken(
                  input,
                  init,
                  routing.hostRequestId,
                  routing.spentVaultRetries,
                  account.access ?? '',
                  routing.refusalFallbackMode,
                  trace,
                  `fallback_${index}`,
                  storage,
                  account.id,
                  account.authLineageId,
                  options?.laneStartRequest,
                )
              } else continue
              let rateLimited = response.status === 429
              let fallbackAgain = shouldFallbackResponse(response, storage)
              if (!fallbackAgain) {
                const inspected = await inspectStreamingRateLimit(
                  response,
                  trace,
                )
                response = inspected.response
                fallbackAgain = rateLimited = inspected.rateLimited
              }
              if (!fallbackAgain) {
                options?.onSuccess?.(account)
                if (isOAuthAccount(account))
                  scheduleServedFallbackQuotaRefresh(account, storage)
                return response
              }
              attempted = true
              refusal.keep(response)
              if (isOAuthAccount(account)) {
                refusedOAuth.add(account.id)
                if (
                  rateLimited &&
                  getRoutingMode(storage) !== 'sticky-balanced'
                )
                  routing.fallbackRefusalHeaders.set(account.id, {
                    identity:
                      account.anthropicAccountUuid ?? account.authLineageId,
                    headers: response.headers,
                  })
              }
              if (shared && isOAuthAccount(account)) {
                const replacement = await shared.afterRefusal(
                  account.id,
                  response,
                )
                if (replacement) return replacement
              }
            }

            return returnLastOnExhausted
              ? ((attempted ? refusal.latest : currentResponse) ?? null)
              : null
          }

          async function tryFallbackAccounts(
            input: string | URL | Request,
            init: RequestInit | undefined,
            mainResponse: Response,
            preselectedAccounts:
              | Array<OAuthAccount | ApiKeyAccount>
              | undefined,
            routing: RequestRouting,
            existingStorage?: Awaited<ReturnType<typeof loadAccounts>>,
            mainAccessToken?: string,
            onFallbackSuccess?: (account: {
              id: string
              access?: string
            }) => void,
            modelId?: string,
            laneStartRequest = false,
            mainQuotaIdentity?: MainQuotaIdentityBinding,
          ) {
            if (!isReplayableRequest(input, init?.body)) return mainResponse

            const { trace, shared, attemptedPaid, refusal } = routing
            const loadStart = nowMs()
            const storage =
              existingStorage ?? (await loadAccounts(accountStoragePath))
            trace?.mark('fallback_load_storage', {
              ms: roundMs(nowMs() - loadStart),
              cached: !!existingStorage,
            })
            const hasPotentialPaidRoute = (storage?.accounts ?? []).some(
              (account) =>
                isApiKeyAccount(account) &&
                nativeAccountCanServe(account) &&
                isValidApiBaseURL(account.baseURL) &&
                !attemptedPaid.has(account.id),
            )
            const hasPotentialFallbackRoute =
              hasPotentialPaidRoute ||
              (storage?.accounts ?? []).some(
                (account) =>
                  isOAuthAccount(account) && nativeAccountCanServe(account),
              )
            if (!hasPotentialFallbackRoute && !shared) return mainResponse

            let currentResponse = mainResponse
            const mainAlreadyInspected = currentResponse === refusal.main
            let shouldFallback =
              mainAlreadyInspected ||
              shouldFallbackResponse(currentResponse, storage)
            let mainQuotaExhaustedByResponse = responseShowsMainQuotaExhausted(
              currentResponse,
              mainAlreadyInspected && currentResponse.status === 200,
            )
            if (!shouldFallback) {
              const inspected = await inspectStreamingRateLimit(
                currentResponse,
                trace,
              )
              currentResponse = inspected.response
              shouldFallback = inspected.rateLimited
              mainQuotaExhaustedByResponse = responseShowsMainQuotaExhausted(
                currentResponse,
                inspected.rateLimited,
              )
            }
            if (!shouldFallback) {
              return currentResponse
            }
            if (!mainAlreadyInspected) refusal.keep(currentResponse, true)
            routing.refusedOAuth.add('main')
            if (shared) {
              const replacement = await shared.afterRefusal(
                'main',
                currentResponse,
              )
              if (replacement) return replacement
              // Shared routing can revisit main while trying other accounts.
              // Only its latest primary refusal is still owned after that.
              currentResponse = refusal.main ?? currentResponse
            }
            if (!hasPotentialFallbackRoute) return currentResponse
            const includeApiRoutes =
              hasPotentialPaidRoute &&
              (!shared || shared.allowPaidFallback()) &&
              (!preselectedAccounts || shared) &&
              mainQuotaExhaustedByResponse &&
              !preselectedAccounts?.some(isApiKeyAccount)
            if (includeApiRoutes) preselectedAccounts = undefined

            let accounts = preselectedAccounts
            if (!accounts) {
              const accountsStart = nowMs()
              accounts = await getRoutableFallbackAccounts(storage, {
                includeApiRoutes,
                modelId,
                routing,
              })
              trace?.mark('fallback_get_accounts', {
                ms: roundMs(nowMs() - accountsStart),
                accounts: accounts.length,
              })
            }
            if (isKillswitchEnabled(storage)) {
              const before = accounts.length
              accounts = accounts.filter((a) =>
                isOAuthAccount(a)
                  ? // Prefer the fresh QuotaManager cache (updated by the eager
                    // killswitch refresh) over the request-start storage snapshot,
                    // matching the other killswitch fallback filters.
                    killswitchPassesPolicy(
                      getFallbackQuota(a),
                      storage,
                      a.id,
                      modelId,
                    )
                  : true,
              )
              if (accounts.length < before) {
                log('[killswitch] filtered fallbacks', {
                  before,
                  after: accounts.length,
                })
              }
            }
            return (
              (await tryUsableFallbackAccounts(
                input,
                init,
                accounts,
                storage,
                currentResponse,
                routing,
                {
                  onSuccess: onFallbackSuccess,
                  mainAccessToken,
                  mainQuotaIdentity,
                  laneStartRequest,
                },
              )) ?? currentResponse
            )
          }

          const authTransport = withAbortableFetch({
            apiKey: '',
            fetch: withRefusalOwner(
              // Choosing another login does not start another host request.
              async (input, init, choseAgain, state) => {
                const {
                  hostRequestId,
                  requestStartedAt,
                  requestSequence,
                  trace,
                  refusal,
                  vaultOmissions,
                  sentVaultRoutes,
                } = state
                if (vaultOmissions.size) {
                  const current = await nativeAccounts.read()
                  for (const account of current.accounts)
                    if (
                      !vaultOmissions.has(account.id) &&
                      alreadySentWith(sentVaultRoutes, account)
                    )
                      vaultOmissions.set(account.id, undefined)
                }
                if (input instanceof Request && init?.signal === undefined)
                  init = { ...init, signal: input.signal }
                const incomingHeaders = mergeHeaders(input, init)
                const laneStartRequest =
                  incomingHeaders.get(LANE_START_REQUEST_HEADER) === '1'
                incomingHeaders.delete(LANE_START_REQUEST_HEADER)
                const requestMetadata = new Headers(incomingHeaders)
                const requestClass = takeRequestClassHeader(requestMetadata)
                const billingRequestKind =
                  takeBillingRequestKind(requestMetadata)
                init = { ...init, headers: incomingHeaders }
                const sessionId =
                  incomingHeaders.get('x-session-affinity') ||
                  incomingHeaders.get('x-opencode-session')
                const turnId = billingLineageTracker.promptIdForHeader(
                  incomingHeaders.get(BILLING_LINEAGE_REQUEST_HEADER),
                )
                const refusalFallbackMode = readRefusalFallbackMode()

                const initialBody = init?.body
                const requestModel = parseRequestModel(initialBody)
                const requestRouting: RequestRouting = {
                  ...state,
                  refusalFallbackMode,
                  sessionId,
                  // The requested model: a refusal round's serving model is
                  // chosen later, per send, and checks its own quota there.
                  modelId: requestModel ?? undefined,
                  laneStartRequest,
                }
                if (sessionId && requestClass === 'main') {
                  cacheRequestByTrace.set(trace, {
                    sessionId,
                    sequence: requestSequence,
                    kind: laneStartRequest ? 'start' : 'primary',
                    ...(!laneStartRequest && {
                      model:
                        requestModel ??
                        parseRequestModel(await fetchBody(input, init)),
                    }),
                  })
                }
                const wrapResponse = (response: Response) => {
                  const serverFallbackModel =
                    serverFallbackResponses.get(response)
                  const diagnosticsContext =
                    cacheDiagnosticsResponses.get(response)
                  if (
                    diagnosticsContext?.streaming &&
                    !diagnosticsContext.dumpObserver
                  )
                    diagnosticsContext.dumpObserver =
                      createDumpResponseObserver(
                        diagnosticsContext.dump,
                        diagnosticsContext.status,
                      )
                  const dumpObserver = diagnosticsContext?.dumpObserver
                  const wrapped = createStrippedStream(response, {
                    requireMessageStop: true,
                    onIncompleteStream: async (diagnostics) => {
                      await diagnosticsContext?.dumpWrite
                      if (dumpObserver) {
                        dumpObserver.fail(diagnostics)
                        await dumpObserver.finish()
                        return
                      }
                      await dumpResponseArtifact(
                        diagnosticsContext?.dump ?? null,
                        {
                          status: response.status,
                          message: null,
                          complete: false,
                          incomplete_stream: diagnostics,
                        },
                      )
                    },
                    toolNameMap: diagnosticsContext?.toolNameMap,
                    onSseEvent: dumpObserver?.observe,
                    onResponseFailure: diagnosticsContext?.failThread,
                    perf: (stage, data) => trace.mark(stage, data),
                    laneStart: laneStartRequest,
                    ...(diagnosticsContext
                      ? diagnosticsContext.streaming
                        ? {
                            onMessageStart: (message) =>
                              observeCacheDiagnosticsResponse(
                                response,
                                message,
                                false,
                              ),
                            onMessageDelta: (delta) =>
                              observeCacheDiagnosticsDelta(response, delta),
                            onStreamEnd: () => diagnosticsContext.dumpWrite,
                          }
                        : {
                            onMessageResponse: (message) =>
                              observeCacheDiagnosticsResponse(
                                response,
                                message,
                              ),
                            onStreamEnd: () => diagnosticsContext.dumpWrite,
                            responseMode: 'json' as const,
                          }
                      : {}),
                    ...(serverFallbackModel
                      ? {
                          serverSideFallbackModel: serverFallbackModel,
                          serverSideFallbackSent: true,
                          onServerSideFallbackOutcome: (outcome) =>
                            logServedServerFallback(sessionId, outcome),
                        }
                      : {}),
                  })
                  deliverCacheReports(trace)
                  const resetWaitMs = resetWaitDelayMs(response)
                  if (resetWaitMs !== undefined)
                    markResetWaitResponse(wrapped, resetWaitMs)
                  refusal.finish(response)
                  return hostRetryResponse(wrapped)
                }
                const keptRefusalResponse = () => {
                  const response = refusal.latest
                  if (response && !response.bodyUsed && !response.body?.locked)
                    return wrapResponse(response)
                }
                const authStart = nowMs()
                const credentialModelId = parseRequestModel(
                  await fetchBody(input, init),
                )
                const known = nativeAccounts.peek?.()
                const usageCheck = known && {
                  snapshot: known,
                  model: credentialModelId,
                  signal: init?.signal,
                  now: runtimeNow,
                  fetchQuota: (accountId: string, signal: AbortSignal) =>
                    nativeAccounts.fetchQuota(
                      accountId,
                      undefined,
                      signal,
                      undefined,
                      'admission',
                    ),
                }
                if (usageCheck)
                  await confirmedForegroundRefusals.recheckBeforeChoice(
                    usageCheck,
                  )
                const usedUpAtStart =
                  known &&
                  !choseAgain &&
                  confirmedForegroundRefusals.usedUpAccounts(
                    known,
                    credentialModelId,
                    runtimeNow(),
                  )
                /** Read logins whose usage is unknown, or only the one named. */
                const readUnread = (onlyId?: string) =>
                  readUnreadLogins({
                    read: async () => {
                      const snapshot =
                        await nativeAccounts.read(credentialModelId)
                      return onlyId === undefined
                        ? snapshot
                        : {
                            ...snapshot,
                            accounts: snapshot.accounts.filter(
                              ({ id }) => id === onlyId,
                            ),
                          }
                    },
                    usedUp: (snapshot) =>
                      confirmedForegroundRefusals.usedUpAccounts(
                        snapshot,
                        credentialModelId,
                        runtimeNow(),
                      ),
                    quotaManager,
                    model: credentialModelId,
                    signal: init?.signal,
                    now: runtimeNow,
                  })
                /**
                 * Before a refusal, at most once per request: choose again when
                 * a used-up login is free, or when the usage of a login has
                 * become known that was refused only for lack of a reading.
                 */
                const chooseAgainIfFreed = async () => {
                  if (
                    usageCheck &&
                    usedUpAtStart &&
                    (await confirmedForegroundRefusals.freedSince(
                      usedUpAtStart,
                      usageCheck,
                    ))
                  )
                    throw new ChooseLoginAgain()
                  if (!choseAgain && !laneStartRequest && (await readUnread()))
                    throw new ChooseLoginAgain()
                }
                const auth = await getAuth(
                  credentialModelId,
                  init?.signal ?? undefined,
                  true,
                  laneStartRequest,
                  requestRouting.spentVaultRetries,
                  vaultOmissions,
                )
                trace.mark('get_auth', {
                  ms: roundMs(nowMs() - authStart),
                  authType: auth.type,
                  hasAccess: Boolean(auth.access),
                })
                if (auth.type !== 'oauth') {
                  const rewritten = rewriteUrl(input)
                  const passthroughHeaders = mergeHeaders(input, init)
                  passthroughHeaders.delete(BILLING_REQUEST_KIND_HEADER)
                  passthroughHeaders.delete(LANE_START_REQUEST_HEADER)
                  applyCustomHeaders(passthroughHeaders)
                  let passthroughBody = await fetchBody(input, init)
                  const originalPassthroughBody = passthroughBody
                  if (typeof passthroughBody === 'string') {
                    try {
                      const parsed = JSON.parse(passthroughBody)
                      let changed = remapRequestBodyModel(parsed)
                      if (
                        laneStartRequest &&
                        parsed !== null &&
                        typeof parsed === 'object' &&
                        !Array.isArray(parsed)
                      ) {
                        changed = applyLaneStartRequestCap(parsed) || changed
                      }
                      if (changed) passthroughBody = JSON.stringify(parsed)
                    } catch {}
                  }
                  if (
                    passthroughBody !== originalPassthroughBody &&
                    typeof passthroughBody === 'string'
                  )
                    passthroughHeaders.delete('content-length')
                  await requireCatalogTrust()
                  init?.signal?.throwIfAborted()
                  const response = await fetch(rewritten.input, {
                    ...init,
                    body: passthroughBody,
                    headers: passthroughHeaders,
                  })
                  trace.done('non_oauth_passthrough', {
                    status: response.status,
                  })
                  return hostRetryResponse(
                    laneStartRequest ? wrapResponse(response) : response,
                  )
                }
                const storage = await loadAccounts(
                  accountStoragePath,
                  parseRequestModel(init?.body) ?? credentialModelId,
                )
                const requestMainAccountIdentity = auth.nativeAccountIdentity
                const requestMainScopedAttempt = auth.nativeScopedAttempt
                let requestMainQuotaIdentity:
                  | MainQuotaIdentityResolution
                  | undefined
                if (auth.access) {
                  const resolution = await resolveMainQuotaAccountIdentity(
                    auth.access,
                    parseRequestModel(init?.body),
                    requestMainAccountIdentity,
                    requestMainScopedAttempt?.recordVersion,
                  )
                  if (resolution.stale) {
                    throw new Error(
                      'Main OAuth identity changed while resolving request credentials',
                    )
                  }
                  requestMainQuotaIdentity = {
                    ...resolution,
                    routingLineage: auth.nativeRoutingLineage,
                  }
                  if (requestMainAccountIdentity) {
                    mainServedAccessToken = auth.access
                    mainBoundAccountIdentity = resolution.accountIdentity
                  }
                } else if (
                  (auth.modelDenied ||
                    auth.credentialUnavailable ||
                    auth.deferred) &&
                  requestMainAccountIdentity
                ) {
                  // A known account keeps its quota in the routing inventory
                  // even when model policy or credential backoff blocks serving.
                  // This metadata does not authorize a model request.
                  // An API fallback still requires its separate primary-account
                  // credential check and fresh account-wide exhaustion proof.
                  await reconcileMainQuotaAccountIdentity(
                    '',
                    requestMainAccountIdentity,
                    requestMainAccountIdentity,
                    [storage?.mainAccountId, ...storedAccountIds(storage)],
                  )
                  requestMainQuotaIdentity = {
                    quotaKey: requestMainAccountIdentity,
                    accountIdentity: requestMainAccountIdentity,
                    generation: quotaManager.getMainQuotaIdentityGeneration(),
                    routingLineage: auth.nativeRoutingLineage,
                    stale: false,
                    state: isScopedCustodyActive(storage) ? 'on-cold' : 'na',
                  }
                }

                const loadStart = nowMs()
                trace.mark('load_storage', { ms: roundMs(nowMs() - loadStart) })
                quotaManager.updateStorage(storage)
                quotaManager.seedMainFromStorage(storage, mainQuotaAccountId)
                quotaManager.seedFallbacksFromAccounts(
                  (storage?.accounts ?? []).filter(isOAuthAccount),
                )
                const replayableRequest = isReplayableRequest(input, init?.body)
                const requestModelId =
                  parseRequestModel(init?.body) ?? credentialModelId
                const mainRoutingEntry = routingMainQuotaEntry(
                  requestMainQuotaIdentity,
                  storage,
                )
                const currentMainObservation = currentHeaderRoutingObservation(
                  'main',
                  requestMainQuotaIdentity?.routingLineage,
                  requestMainAccountIdentity,
                  storage,
                )
                const providerRestriction = auth.deferred
                  ? mainProviderRestriction(
                      mainRoutingEntry && storage
                        ? {
                            ...storage,
                            accounts: storage?.accounts ?? [],
                            quota: {
                              ...storage?.quota,
                              mainQuota: mainRoutingEntry.quota,
                            },
                          }
                        : storage,
                      requestMainAccountIdentity,
                      currentMainObservation?.lineage ===
                        requestMainQuotaIdentity?.routingLineage &&
                        currentMainObservation?.generalExhausted === true,
                      includedBlocker(
                        peekAccount('main'),
                        storage,
                        requestModelId,
                      ),
                    )
                  : undefined
                function reportHostWait(
                  response: Response,
                  reason: Parameters<typeof startRoutingWait>[0]['reason'],
                ) {
                  if (hasSharedRouting() && response.status === 429) {
                    const delayMs =
                      resetWaitDelayMs(response) ??
                      Number(response.headers.get('retry-after')) * 1000
                    startRoutingWait({
                      sessionId: sessionId ?? undefined,
                      reason,
                      delayMs,
                      nextMs: Date.now() + delayMs,
                    })
                  }
                  return response
                }
                function routingHoldResponse(delayMs: number) {
                  return reportHostWait(
                    new Response(
                      JSON.stringify({
                        type: 'error',
                        error: {
                          type: 'rate_limit_error',
                          message:
                            'Shared routing requested a wait; retaining session affinity.',
                        },
                      }),
                      {
                        status: 429,
                        headers: {
                          'content-type': 'application/json',
                          'retry-after': String(Math.ceil(delayMs / 1000)),
                        },
                      },
                    ),
                    'routing_hold',
                  )
                }
                const routingModelId = requestModelId
                const homeAway = () =>
                  [...vaultOmissions.values()].some(
                    (error) => error?.code === 'home-away',
                  )
                const withVaultOmissions = (snapshot: NativeAccountSnapshot) =>
                  !vaultOmissions.size
                    ? snapshot
                    : {
                        ...snapshot,
                        accounts: snapshot.accounts.map((account) => {
                          const refused = vaultOmissions.get(account.id)
                          return refused
                            ? {
                                ...account,
                                state:
                                  refused.code === 'sign-in-required'
                                    ? 'needs_reauth'
                                    : 'cold',
                              }
                            : account
                        }),
                      }
                const mainStep =
                  !laneStartRequest &&
                  requestClass === 'main' &&
                  billingRequestKind === 'primary'
                if (sessionId && mainStep)
                  stickyQuotaRefusals.select(sessionId, requestModel)
                function countSessionRequest() {
                  if (!replayableRequest || state.countedRequest) return
                  state.countedRequest = true
                  sessionRequestCount++
                  if (
                    auth.access &&
                    (!auth.expires || auth.expires > Date.now())
                  )
                    scheduleSidebarMainQuotaRefresh(
                      storage,
                      auth.access,
                      requestMainQuotaIdentity,
                    )
                }
                let sharedRoutingDecision = false
                // Each login's latest refusal in this request, for the text of a
                // wait that runs out.
                const { refusalHeaders } = state
                // The OpenCode 1 host (the app this plugin's fetch runs inside)
                // abandons a model request that has no response after 5 minutes.
                // The first ask may wait up to 4 minutes for an account. An ask
                // after a refusal may wait for what is left of 4 minutes since
                // the request began; then a full pool becomes a host retry.
                async function askSharedRouting(
                  routingSessionId: string,
                  afterRefusal = false,
                  omit?: (
                    snapshot: NativeAccountSnapshot,
                  ) => ReadonlySet<string>,
                ) {
                  const maxInRequestMs =
                    afterRefusal || vaultOmissions.size
                      ? Math.max(0, requestStartedAt + 240_000 - Date.now())
                      : 240_000
                  const offers = (view: NativeAccountSnapshot) => {
                    const omitted = omit?.(view)
                    return routingCandidates(view.accounts).filter(
                      (row) =>
                        !omitted?.has(row.id) && !vaultOmissions.has(row.id),
                    )
                  }
                  const snapshot = await nativeAccounts.read(routingModelId)
                  const routing = await currentStickyRouting()
                  const assignment =
                    await routing.router.readAssignment(routingSessionId)
                  const candidates = offers(snapshot)
                  let offeredFrom = snapshot
                  init?.signal?.throwIfAborted()
                  const probed = hasSharedRouting()
                  const advice =
                    candidates.length === 0 && vaultOmissions.size
                      ? undefined
                      : await routingRelay.accountFor(
                          routingSessionId,
                          routingModelId ?? '',
                          candidates,
                          {
                            requestId:
                              afterRefusal || vaultOmissions.size
                                ? undefined
                                : hostRequestId,
                            step: mainStep ? 'main' : undefined,
                            capacityWait: { maxInRequestMs },
                            afterRefusal,
                            waitsForSelection:
                              !afterRefusal &&
                              !routingHasHeldAccount(
                                assignment,
                                candidates,
                                snapshot.mode,
                                routingModelId,
                                requestModel,
                              ),
                            refreshSelectionOffer: async () => {
                              const fresh =
                                await nativeAccounts.read(routingModelId)
                              const candidates = offers(fresh)
                              offeredFrom = fresh
                              return {
                                candidates,
                                warmCredentialId: routingWarmCredential(
                                  candidates,
                                  fresh.routingPath === snapshot.routingPath
                                    ? routing.router.peekAssignment(
                                        routingSessionId,
                                      )
                                    : undefined,
                                  routingSessionId,
                                ),
                              }
                            },
                            signal: init?.signal ?? undefined,
                            earliestReset: () =>
                              confirmedForegroundRefusals.earliestReset(
                                offeredFrom,
                                routingModelId,
                                runtimeNow(),
                                (account) => refusalHeaders.get(account.id),
                              ),
                            warmCredentialId: routingWarmCredential(
                              omit || vaultOmissions.size
                                ? candidates
                                : snapshot.accounts,
                              assignment,
                              routingSessionId,
                            ),
                          },
                        )
                  init?.signal?.throwIfAborted()
                  sharedRoutingDecision = Boolean(advice)
                  const current = advice
                    ? await nativeAccounts.read(routingModelId)
                    : snapshot
                  const account =
                    advice &&
                    offers(current).find((row) =>
                      routingChoiceMatches(advice, row),
                    )
                  return {
                    advice,
                    account,
                    snapshot: current,
                    routing,
                    probed,
                    assignment,
                  }
                }
                const reopenedLogins = new Set<string>()
                /**
                 * Whether this request can still take the named login back
                 * although limits are on record for it: routing knows them and
                 * named it. A second refusal is new, so a request takes each
                 * login back only once.
                 */
                function reopens(advice: RoutingChoice) {
                  return (
                    !advice.hold &&
                    !reopenedLogins.has(
                      `${advice.account_id} ${advice.credential_id}`,
                    )
                  )
                }
                /** A 200 is a stream that began with a rate limit error. */
                function provesUsedUpLimit(
                  { status, headers }: Pick<Response, 'status' | 'headers'>,
                  account: NativeAccountView,
                  storage: AccountStorage,
                ) {
                  return (
                    (status === 429 || status === 200) &&
                    provedLimitWindows(
                      headers,
                      routingAccountQuota(account, storage),
                      routingModelId,
                      runtimeNow(),
                    ).windows.length > 0
                  )
                }
                /**
                 * Whether routing's answer can take back a login that already
                 * refused this request: never after another refusal than a rate
                 * limit. A delay that Claude asked for without naming a limit is
                 * waited out, because no reset ends it. A refusal of extra usage
                 * needs no name: the send had gone past a used-up limit.
                 */
                function mayReturnTo(
                  account: NativeAccountView,
                  refusal: Pick<Response, 'status' | 'headers'>,
                  advice: RoutingChoice,
                  storage: AccountStorage,
                ) {
                  const { status, headers } = refusal
                  const login = confirmedRefusalLogin(account)
                  const extraUsageRefused =
                    status === 429 &&
                    !!login &&
                    !!overageRefusedThisRequest.get(trace)?.has(login)
                  return (
                    provesUsedUpLimit(refusal, account, storage) ||
                    (advice.endedWait === true &&
                      (status === 429 || status === 200) &&
                      (extraUsageRefused ||
                        (!headers.has('retry-after') &&
                          !headers.has('retry-after-ms'))))
                  )
                }
                function rememberReopened(advice: RoutingChoice) {
                  reopenedLogins.add(
                    `${advice.account_id} ${advice.credential_id}`,
                  )
                }
                function retryQuotaBlocked(
                  account: NativeAccountView,
                  snapshot: NativeAccountSnapshot,
                ) {
                  const quota = routingAccountQuota(
                    account,
                    snapshot.policyStorage,
                  )
                  return (
                    stickyQuotaSnapshotIsFresh(
                      quota,
                      snapshot.policyStorage,
                      runtimeNow(),
                      routingModelId,
                    ) &&
                    (quotaSnapshotIsExhausted(quota) ||
                      quotaSnapshotModelScopeIsExhausted(quota, routingModelId))
                  )
                }

                let sharedRoutingFailed = false
                let mainSharedCredentialError: unknown
                if (
                  sessionId &&
                  getRoutingMode(storage) !== 'sticky-balanced' &&
                  hasSharedRouting()
                ) {
                  const routingSessionId = sessionId
                  const refused = new Map<
                    string,
                    Pick<Response, 'status' | 'headers'>
                  >()
                  const revisited = new Set<string>()
                  const unavailable = new Set<string>()
                  let triedSharedAccount = false
                  let allowPaidFallback = false
                  const judged = new WeakSet<Response>()
                  function blockedOnRetry(
                    account: NativeAccountView,
                    snapshot: NativeAccountSnapshot,
                  ) {
                    if (
                      unavailable.has(account.id) ||
                      vaultOmissions.has(account.id) ||
                      (account.id === 'main' &&
                        providerRestriction &&
                        !(
                          providerRestriction.exhausted &&
                          providerRestriction.included
                        ))
                    )
                      return true
                    const responseHeaders = refused.get(account.id)?.headers
                    const quota = routingAccountQuota(
                      account,
                      snapshot.policyStorage,
                    )
                    const now = runtimeNow()
                    return Boolean(
                      stickyQuotaBlockerInForce({
                        quota:
                          responseHeaders ||
                          stickyQuotaSnapshotIsFresh(
                            quota,
                            snapshot.policyStorage,
                            now,
                            routingModelId,
                          )
                            ? quota
                            : undefined,
                        responseHeaders,
                        modelId: routingModelId,
                        now,
                      }),
                    )
                  }
                  async function hasUntriedAlternative(
                    snapshot: NativeAccountSnapshot,
                    lastRefuser: string,
                  ) {
                    for (const row of routingCandidates(snapshot.accounts)) {
                      if (
                        row.id === lastRefuser ||
                        refused.has(row.id) ||
                        blockedOnRetry(row, snapshot) ||
                        routingRelay.policy(
                          routingSessionId,
                          row,
                          snapshot,
                          routingModelId,
                        ).status !== 'allowed'
                      )
                        continue
                      if (row.source === 'vault') return true
                      const admission = await nativeAccounts.authorizeLocal(
                        row.id,
                        {
                          signal: init?.signal ?? undefined,
                          policy: (account, view) =>
                            routingRelay.policy(
                              routingSessionId,
                              account,
                              view,
                              routingModelId,
                            ),
                        },
                      )
                      init?.signal?.throwIfAborted()
                      if (admission.status === 'usable') return true
                      unavailable.add(row.id)
                    }
                    return false
                  }
                  /**
                   * Routing gave no usable answer. Another login would write
                   * the session's whole cache again, so its own login comes
                   * before the local order when it can serve.
                   */
                  function storedAccount(
                    snapshot: NativeAccountSnapshot,
                    assignment: StickyRouteAssignment | undefined,
                  ) {
                    const account = assignedRoutingAccount(
                      assignment,
                      routingCandidates(snapshot.accounts),
                      snapshot.mode,
                      snapshot.accounts,
                    )
                    const { policyStorage } = snapshot
                    const usage =
                      account &&
                      foregroundQuota(account, policyStorage, routingModelId)
                    return account &&
                      !usage?.blocked &&
                      !usage?.extra &&
                      !blockedOnRetry(account, snapshot) &&
                      !includedBlocker(account, policyStorage, routingModelId)
                      ? account
                      : undefined
                  }
                  async function checkStoredUsage(
                    id: string,
                    { policyStorage }: NativeAccountSnapshot,
                  ) {
                    const deadline = auxiliaryRequestSignal(init?.signal)
                    try {
                      await raceWithSignal(deadline, () =>
                        id === 'main'
                          ? quotaManager.refreshMain(
                              requestMainQuotaIdentity?.quotaKey,
                              auth.access,
                              requestMainQuotaIdentity?.generation,
                              'admission',
                            )
                          : quotaManager.refreshFallback(
                              id,
                              '',
                              policyStorage.accounts.find(
                                (row): row is OAuthAccount =>
                                  row.id === id && isOAuthAccount(row),
                              ),
                              'admission',
                            ),
                      )
                    } catch {
                      init?.signal?.throwIfAborted()
                      // Another process may be checking this login; wait for
                      // it. After a failed check, this sends no second one.
                      await readUnread(id)
                    }
                  }
                  async function keepAccount(
                    snapshot: NativeAccountSnapshot,
                    assignment: StickyRouteAssignment | undefined,
                  ) {
                    let account = storedAccount(snapshot, assignment)
                    const current = () =>
                      !isKillswitchEnabled(snapshot.policyStorage) ||
                      stickyQuotaSnapshotIsFresh(
                        account?.quota,
                        snapshot.policyStorage,
                        runtimeNow(),
                        routingModelId,
                      )
                    // The killswitch needs a current reading, which an idle
                    // session's login may lack. One usage check costs less
                    // than writing the whole cache on another login.
                    if (account && requestClass === 'main' && !current()) {
                      await checkStoredUsage(account.id, snapshot)
                      snapshot = await nativeAccounts.read(routingModelId)
                      account = storedAccount(snapshot, assignment)
                    }
                    return account &&
                      current() &&
                      nativeAccountPolicy(account, snapshot, routingModelId)
                        .status === 'allowed'
                      ? { account, snapshot }
                      : undefined
                  }
                  async function consult(
                    lastRefuser?: string,
                  ): Promise<Response | undefined> {
                    for (;;) {
                      let pick: Awaited<ReturnType<typeof askSharedRouting>>
                      try {
                        pick = await askSharedRouting(
                          routingSessionId,
                          lastRefuser !== undefined,
                        )
                      } catch (error) {
                        if (error instanceof RoutingRefusalError)
                          return error.response()
                        throw error
                      }
                      const { advice, routing, probed } = pick
                      // A missing shared-routing hook is not a routing probe that returned no advice.
                      allowPaidFallback = probed && !advice
                      const kept =
                        advice || lastRefuser !== undefined
                          ? undefined
                          : await keepAccount(pick.snapshot, pick.assignment)
                      if (!advice && !kept) return
                      const { account, snapshot } = kept ?? pick
                      const recordedUsage = foregroundQuota(
                        account,
                        snapshot.policyStorage,
                        routingModelId,
                        account?.quota,
                        routingSessionId,
                      )
                      const advisedLogin =
                        account && confirmedRefusalLogin(account)
                      const ownRefusal = account && refused.get(account.id)
                      // Without a wait, routing's answer outweighs only used-up
                      // included limits, never a refusal of extra usage.
                      // A login that goes on with extra usage passes no limit, so
                      // it can still be taken back once after a wait.
                      const limitOnRecord =
                        !!account &&
                        !recordedUsage?.blocked &&
                        !(
                          advisedLogin &&
                          overageRefusedThisRequest
                            .get(trace)
                            ?.has(advisedLogin)
                        ) &&
                        (!!ownRefusal ||
                          (!recordedUsage?.extra &&
                            ((lastRefuser !== undefined &&
                              blockedOnRetry(account, snapshot)) ||
                              (account.id === 'main' &&
                                providerRestriction?.exhausted === true))))
                      const reopened =
                        !!advice &&
                        !!account &&
                        reopens(advice) &&
                        (advice.endedWait || limitOnRecord) &&
                        (!ownRefusal ||
                          mayReturnTo(
                            account,
                            ownRefusal,
                            advice,
                            snapshot.policyStorage,
                          ))
                      const advisedUsage =
                        reopened && advice?.endedWait
                          ? undefined
                          : recordedUsage
                      if (
                        account?.id === 'main' &&
                        providerRestriction &&
                        (!providerRestriction.exhausted ||
                          (!reopened &&
                            !providerRestriction.included &&
                            !advisedUsage?.extra))
                      ) {
                        routingRelay.override(
                          routingSessionId,
                          'provider wait on main account',
                        )
                        return
                      }
                      if (
                        !account ||
                        advisedUsage?.blocked ||
                        (!reopened &&
                          advisedLogin &&
                          overageRefusedThisRequest
                            .get(trace)
                            ?.has(advisedLogin)) ||
                        unavailable.has(account.id) ||
                        (advice?.hold
                          ? account.id !== lastRefuser
                          : !reopened &&
                            lastRefuser !== undefined &&
                            (account.id === lastRefuser ||
                              (!advisedUsage?.extra &&
                                blockedOnRetry(account, snapshot)) ||
                              (refused.has(account.id) &&
                                (await hasUntriedAlternative(
                                  snapshot,
                                  lastRefuser,
                                )))))
                      ) {
                        routingRelay.override(
                          routingSessionId,
                          'unknown account, credential or retry policy',
                        )
                        return
                      }
                      // This fetch loop sends retries without a host retry limit.
                      // Allow one revisit per account so alternating advice ends.
                      if (
                        !advice?.hold &&
                        !reopened &&
                        revisited.has(account.id)
                      ) {
                        routingRelay.override(
                          routingSessionId,
                          'account retry budget spent',
                        )
                        return refusal.latest
                      }
                      const selected = await routing.router.resolve({
                        sessionId: routingSessionId,
                        family: stickyRouteFamilyForModel(routingModelId),
                        modelId: routingModelId,
                        affinityModelId: requestModel,
                        candidates: [
                          {
                            accountId: account.id,
                            order: 0,
                            quota: account.quota ?? { kind: 'unknown' },
                          },
                        ],
                        retainAccountIds: new Set([account.id]),
                        storage: snapshot.policyStorage,
                        inputBytes: 1,
                        preserveOnNoCandidate: true,
                        routingAccountId: account.id,
                        preferWarmRetryAccount:
                          lastRefuser !== undefined &&
                          !advice?.hold &&
                          !reopened,
                        accountIdentities: routing.accountIdentities,
                      })
                      if (!selected) {
                        routingRelay.override(
                          routingSessionId,
                          'advised account is not selectable',
                        )
                        return
                      }
                      if (advice?.hold) {
                        return routingHoldResponse(advice.hold.retry_after_ms)
                      }
                      countSessionRequest()
                      triedSharedAccount = true
                      if (refused.has(account.id)) revisited.add(account.id)
                      if (
                        advice &&
                        reopened &&
                        (lastRefuser !== undefined || !advice.endedWait)
                      )
                        rememberReopened(advice)
                      let response: Response
                      try {
                        response = await sendWithAccessToken(
                          input,
                          init,
                          hostRequestId,
                          requestRouting.spentVaultRetries,
                          '',
                          refusalFallbackMode,
                          trace,
                          `routing:${account.id}`,
                          storage,
                          account.id,
                          undefined,
                          laneStartRequest,
                          account.id === 'main'
                            ? requestMainQuotaIdentity
                            : undefined,
                          undefined,
                          undefined,
                          // A login already taken back follows the usual rules.
                          advice && !reopened
                            ? { ...advice, endedWait: undefined }
                            : advice,
                        )
                      } catch (error) {
                        if (isVaultRefusalForRequest(error, laneStartRequest))
                          throw error
                        // The plugin itself kept the session's stored login.
                        // While nothing has reached Claude, any failure of it
                        // leaves the message to the local order.
                        const unsentKept = !!kept && !sentRequests.has(trace)
                        if (
                          init?.signal?.aborted ||
                          certificateFailure(error, 'OpenCode') ||
                          (!unsentKept && !isAdvisedCredentialFailure(error))
                        ) {
                          init?.signal?.throwIfAborted()
                          throw error
                        }
                        unavailable.add(account.id)
                        if (account.id === 'main')
                          mainSharedCredentialError = error
                        routingRelay.override(
                          routingSessionId,
                          unsentKept
                            ? 'stored login could not send'
                            : 'advised credential could not serve',
                        )
                        return
                      }
                      let retry =
                        replayableRequest &&
                        shouldFallbackResponse(response, storage)
                      if (replayableRequest && !retry) {
                        const inspected = await inspectStreamingRateLimit(
                          response,
                          trace,
                        )
                        response = inspected.response
                        retry = inspected.rateLimited
                      }
                      if (!retry) {
                        writeCurrentSidebarState(
                          account.id,
                          account.id === 'main' ? 'main' : 'fallback',
                        )
                        const fallback = snapshot.policyStorage.accounts.find(
                          (row) => row.id === account.id,
                        )
                        if (
                          replayableRequest &&
                          fallback &&
                          isOAuthAccount(fallback)
                        )
                          scheduleServedFallbackQuotaRefresh(
                            fallback,
                            snapshot.policyStorage,
                          )
                        return response
                      }
                      judged.add(response)
                      refused.set(account.id, response)
                      refusalHeaders.set(account.id, response.headers)
                      requestRouting.refusedOAuth.add(account.id)
                      lastRefuser = account.id
                      refusal.keep(response, account.id === 'main')
                    }
                  }
                  requestRouting.shared = {
                    allowPaidFallback: () => allowPaidFallback,
                    // Once shared routing sent on an account, the local loop
                    // should try routes that have not refused this request yet.
                    skipLocal: (id) =>
                      unavailable.has(id) ||
                      (triedSharedAccount && refused.has(id)),
                    async afterRefusal(id, response) {
                      if (!replayableRequest || judged.has(response)) return
                      judged.add(response)
                      refused.set(id, response)
                      refusalHeaders.set(id, response.headers)
                      try {
                        return await consult(id)
                      } catch (error) {
                        // The local fallback walk cannot recover a failed shared send.
                        sharedRoutingFailed = true
                        throw error
                      }
                    },
                  }
                  const selected = await consult()
                  if (selected) return wrapResponse(selected)
                  if (refusal.main)
                    return continueAfterSharedMainRefusal(refusal.main)
                }
                async function continueAfterSharedMainRefusal(
                  response: Response,
                ) {
                  return wrapResponse(
                    await tryFallbackAccounts(
                      input,
                      init,
                      response,
                      undefined,
                      requestRouting,
                      storage,
                      auth.access,
                      (account) =>
                        writeCurrentSidebarState(account.id, 'fallback'),
                      requestModelId,
                      laneStartRequest,
                      requestMainQuotaIdentity,
                    ),
                  )
                }
                const orderedForegroundMain =
                  !laneStartRequest &&
                  !vaultOmissions.has('main') &&
                  !sharedRoutingDecision &&
                  getUseExtraUsage(storage) &&
                  getRoutingMode(storage) !== 'sticky-balanced' &&
                  providerRestriction?.exhausted !== false
                    ? (await nativeAccounts.read()).accounts.find(
                        (row) => row.id === 'main',
                      )
                    : undefined
                const mainExtraUsage = foregroundQuota(
                  orderedForegroundMain,
                  storage,
                  requestModelId,
                )
                if (providerRestriction && !mainExtraUsage?.extra) {
                  // A provider-issued wait applies before primary token acquisition.
                  // Available fallbacks may serve; a blocked primary must not refresh
                  // or obtain a bearer merely to discover the same restriction again.
                  const fallbackAccounts = replayableRequest
                    ? await getRoutableFallbackAccounts(storage, {
                        includeApiRoutes:
                          !sharedRoutingDecision &&
                          mainQuotaEntryIsFreshExhausted(
                            undefined,
                            requestMainQuotaIdentity,
                          ),
                        modelId: requestModelId,
                        routing: requestRouting,
                      })
                    : []
                  const response = await tryUsableFallbackAccounts(
                    input,
                    init,
                    fallbackAccounts,
                    storage,
                    undefined,
                    requestRouting,
                    {
                      onSuccess: (account) =>
                        writeCurrentSidebarState(account.id, 'fallback'),
                      mainQuotaIdentity: requestMainQuotaIdentity,
                      laneStartRequest,
                    },
                  )
                  if (response) return wrapResponse(response)
                  const kept = keptRefusalResponse()
                  if (kept) return kept
                  if (providerRestriction.exhausted)
                    return quotaRefusal(
                      'No OAuth account currently satisfies quota policy.',
                    )
                  await chooseAgainIfFreed()
                  return reportHostWait(
                    new Response(
                      JSON.stringify({
                        type: 'error',
                        error: {
                          type: 'rate_limit_error',
                          message: providerRestriction.message,
                        },
                      }),
                      {
                        status: 429,
                        headers: {
                          'content-type': 'application/json',
                          'retry-after': String(
                            clampHostRetryMs(
                              providerRestriction.retryAfter * 1000,
                            ) / 1000,
                          ),
                        },
                      },
                    ),
                    'account_limit',
                  )
                }
                async function quotaRefusal(
                  reason: string,
                  scopedModelId?: string,
                ) {
                  await chooseAgainIfFreed()
                  const current = quotaManager.withQuotaErrors(
                    await nativeAccounts.read(),
                  )
                  const model = scopedModelId ?? credentialModelId
                  const waitForReset =
                    getWaitForReset(current.policyStorage) &&
                    !sharedRoutingDecision
                  const usedUp = confirmedForegroundRefusals.usedUpAccounts(
                    current,
                    model,
                    runtimeNow(),
                  )
                  const unread = unreadUsage(
                    current,
                    usedUp,
                    model,
                    runtimeNow(),
                  )
                  const usedUpReason = describeUsedUpAccounts(
                    [...usedUp.values()],
                    !!unread,
                  )
                  const reauth = createNativeLocalNoRouteError({
                    snapshot: current,
                    modelId: model,
                    otherReasons: [usedUpReason ?? reason],
                  })
                  if (reauth) return reauth.response()
                  const usedUpResponse = createNativeLocalUsedUpResponse({
                    snapshot: current,
                    usedUp,
                    sessionId,
                    waitForReset,
                  })
                  if (usedUpResponse)
                    return reportHostWait(usedUpResponse, 'account_free')
                  if (
                    usedUpReason &&
                    current.accounts.some(
                      (account) =>
                        account.enabled && account.state === 'needs_reauth',
                    )
                  )
                    reason = `${reason} Open /claude to see which account needs signing in again.`
                  if (unread?.besideUsedUp)
                    reason = `${reason} ${UNREAD_ACCOUNT_NOTE}`
                  return reportHostWait(
                    createQuotaRefusalResponse(
                      reason,
                      quotaRefusalTiming({
                        readings: current.accounts
                          .filter(
                            (account) =>
                              account.type === 'oauth' &&
                              nativeAccountCanServe(account),
                          )
                          .map((account) => ({
                            quota: decisionQuota(
                              account,
                              current.policyStorage,
                              model,
                            ),
                            accountIdentity: account.accountIdentity,
                            accountId: account.id,
                          })),
                        storage: current.policyStorage,
                        modelId: model,
                        sessionTtlMs: sessionCacheActivity.ttlMs(sessionId),
                        sessionId,
                        waitForReset,
                        unread,
                      }),
                      Date.now(),
                      {
                        providerLimitNames: Array.from(
                          requestRouting.providerBlockers.values(),
                          (blocker) => blocker.limitName,
                        ),
                      },
                    ),
                    'account_free',
                  )
                }
                const usedUpAccounts = (snapshot: NativeAccountSnapshot) =>
                  confirmedForegroundRefusals.usedUpAccounts(
                    snapshot,
                    requestModelId,
                    runtimeNow(),
                  )
                const modelDeniedResponse = async () => {
                  await chooseAgainIfFreed()
                  if (isScopedCustodyActive(storage)) {
                    const snapshot = withVaultOmissions(
                      quotaManager.withQuotaErrors(await nativeAccounts.read()),
                    )
                    const exhausted = new Map<string, StickyQuotaBlocker>([
                      ...requestRouting.providerBlockers,
                      ...usedUpAccounts(snapshot),
                    ])
                    return reportHostWait(
                      createNativeVaultNoRouteResponse({
                        snapshot,
                        modelId: credentialModelId,
                        sticky: getRoutingMode(storage) === 'sticky-balanced',
                        providerBlockers: [...exhausted.values()],
                        exhaustedIds: new Set(exhausted.keys()),
                        fallbackToProviderExhaustion: true,
                        homeAway: homeAway(),
                        sessionId,
                        waitForReset:
                          getWaitForReset(storage) && !sharedRoutingDecision,
                      }),
                      'account_free',
                    )
                  }
                  return quotaRefusal(
                    'No enabled OAuth route can serve the requested model under current quota policy.',
                    credentialModelId,
                  )
                }
                // Count requests before a fallback can return so the every-N
                // quota refresh cadence uses the account that serves them.
                countSessionRequest()
                function writeCurrentSidebarState(
                  activeId: string | undefined,
                  route: string,
                  revalidateQuota = true,
                ) {
                  queueSidebarRouteWrite(requestSequence, async (isCurrent) => {
                    let sidebarStorage = storage
                    let skipFallbackQuotaSeed = false
                    if (
                      revalidateQuota &&
                      (storage?.accounts ?? []).some(
                        (account) => isOAuthAccount(account) && account.quota,
                      )
                    ) {
                      try {
                        if (runtimeOverrides.beforeSidebarAccountReload)
                          await runtimeOverrides.beforeSidebarAccountReload()
                        if (!isCurrent()) return
                        const currentStorage = await readSidebarAccounts()
                        if (currentStorage) sidebarStorage = currentStorage
                        else skipFallbackQuotaSeed = true
                      } catch (error) {
                        if (isNativeTransientAccountError(error)) return
                        logger.warn(
                          'sidebar',
                          'account reload failed; keeping unverified quota out of sidebar state',
                        )
                        // An unverifiable snapshot must not seed spend-affecting state.
                        skipFallbackQuotaSeed = true
                      }
                    }
                    if (!isCurrent()) return
                    await writeSidebarState(sidebarStorage, {
                      activeId,
                      route,
                      mainAccessToken: auth.access,
                      skipFallbackQuotaSeed,
                      isCurrent,
                    })
                  })
                }
                let preselectedFallbackAccounts:
                  | Array<OAuthAccount | ApiKeyAccount>
                  | undefined

                if (
                  replayableRequest &&
                  sessionId &&
                  getRoutingMode(storage) === 'sticky-balanced'
                ) {
                  const family = stickyRouteFamilyForModel(routingModelId)
                  const trackedRoute =
                    cacheKeepManager.trackedOAuthRoute(sessionId)
                  const preferredAccountId = trackedRoute
                    ? (trackedRoute.oauthAccountId ??
                      STICKY_ROUTING_MAIN_ACCOUNT_ID)
                    : undefined
                  let stickyRouteSelected = false
                  try {
                    let stickyRoutes = await buildStickyOAuthRoutes({
                      sessionId,
                      storage,
                      vaultOmissions,
                      mainAccessToken: auth.access,
                      mainRefreshToken: auth.refresh,
                      mainPolicyDenied:
                        auth.modelDenied || auth.credentialUnavailable,
                      mainCredentialUnavailable: auth.credentialUnavailable,
                      requestedModelId: routingModelId,
                      mainQuotaIdentity: requestMainQuotaIdentity,
                    })
                    const startedWithSharedRouting = hasSharedRouting()
                    const refusalScope = (login: StickyOAuthLogin) => ({
                      sessionId,
                      login: stickyOAuthLoginKey(login),
                      modelId: requestModel,
                    })
                    const hasStickyAlternative = (
                      excluded: ReadonlySet<string>,
                    ) =>
                      stickyRoutes.candidates.some(
                        (candidate) =>
                          !excluded.has(candidate.accountId) &&
                          stickyRouteCandidateWeight({
                            candidate,
                            family,
                            modelId: routingModelId,
                            storage: stickyRoutes.storage,
                          }) > 0,
                      )
                    const omitSpentLogin = (view: NativeAccountSnapshot) => {
                      if (!mainStep) return new Set<string>()
                      const spent = new Set(
                        view.accounts
                          .filter(
                            (account) =>
                              stickyQuotaRefusals.shouldLeave(
                                refusalScope(account),
                              ) && !retryQuotaBlocked(account, view),
                          )
                          .map((account) => account.id),
                      )
                      return spent.size && hasStickyAlternative(spent)
                        ? spent
                        : new Set<string>()
                    }
                    const { snapshot, advice, account } =
                      await askSharedRouting(sessionId, false, omitSpentLogin)
                    const omittedOnRequest = omitSpentLogin(snapshot)
                    const credentialCanServe = (account: NativeAccountView) =>
                      // Advice can override local quota policy, not a missing credential.
                      nativeAccountCanServe(account) &&
                      !stickyRoutes.credentialUnavailable.has(account.id) &&
                      stickyRoutes.allRoutes.some(
                        (row) => row.id === account.id,
                      )
                    let advisedAccountId: string | undefined
                    // The answer that named `advisedAccountId`.
                    let advisedChoice = advice
                    if (advice) {
                      if (account && credentialCanServe(account)) {
                        advisedAccountId = account.id
                      } else {
                        routingRelay.override(
                          sessionId,
                          'unknown account, credential or account policy',
                        )
                      }
                    }
                    const resolveRoute = async (
                      excludeAccountIds = omittedOnRequest,
                    ) => {
                      const routing = await currentStickyRouting()
                      const advised = advisedAccountId
                      return routing.router.resolve({
                        sessionId,
                        family,
                        modelId: routingModelId,
                        affinityModelId: requestModel,
                        candidates: advised
                          ? stickyRoutes.allRoutes
                              .filter((row) => row.id === advised)
                              .map((row) => ({
                                accountId: row.id,
                                order: 0,
                                quota: row.quota ?? {
                                  kind: 'unknown' as const,
                                },
                              }))
                          : stickyRoutes.candidates,
                        retainAccountIds: advised
                          ? new Set([advised])
                          : stickyRoutes.retainAccountIds,
                        usedUpAccountIds: stickyRoutes.usedUpAccountIds,
                        storage: stickyRoutes.storage,
                        inputBytes:
                          typeof init?.body === 'string'
                            ? Buffer.byteLength(init.body)
                            : 1,
                        preferredAccountId,
                        preferWarmRetryAccount: excludeAccountIds.size > 0,
                        excludeAccountIds,
                        ...(advised && {
                          preserveOnNoCandidate: true,
                          routingAccountId: advised,
                        }),
                        ...(routing.accountIdentities && {
                          accountIdentities: routing.accountIdentities,
                        }),
                      })
                    }
                    const mainPermanentlyUnavailable = isPermanentRefreshError(
                      stickyRoutes.storage?.refresh?.mainLastRefreshError,
                    )
                    const incompleteQuotaPool =
                      (stickyRoutes.allRoutes.length === 0 &&
                        !mainPermanentlyUnavailable) ||
                      stickyRoutes.allRoutes.some(
                        (candidate) =>
                          !candidate.quota ||
                          !stickyQuotaSnapshotIsFresh(
                            candidate.quota,
                            stickyRoutes.storage,
                            Date.now(),
                            routingModelId,
                          ),
                      )
                    let resolution = await resolveRoute()
                    if (resolution?.migrated)
                      stickyQuotaRetries.clear(sessionId)
                    if (advisedAccountId && !resolution) {
                      routingRelay.override(
                        sessionId,
                        'advised account is not selectable',
                      )
                      advisedAccountId = undefined
                      resolution = await resolveRoute()
                    }
                    if (
                      advisedAccountId &&
                      resolution?.accountId === advisedAccountId &&
                      advice?.hold
                    ) {
                      return routingHoldResponse(advice.hold.retry_after_ms)
                    }
                    if (
                      !resolution &&
                      auth.credentialFailure?.validationRetryAt !== undefined &&
                      stickyRoutes.allRoutes.every(
                        (route) => route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID,
                      )
                    )
                      throw auth.credentialFailure
                    if (!resolution) await chooseAgainIfFreed()
                    if (!resolution && incompleteQuotaPool) {
                      if (!stickyRoutes.allRoutes.length) {
                        const reauth = createNativeLocalNoRouteError({
                          snapshot,
                          modelId: routingModelId,
                          sticky: true,
                        })
                        if (reauth) return reauth.response()
                      }
                      if (auth.modelDenied) return modelDeniedResponse()
                      throw new Error(
                        'Sticky-balanced routing is waiting for current OAuth quota snapshots',
                      )
                    }
                    const noRouteResponse = async () => {
                      if (auth.modelDenied) return modelDeniedResponse()
                      if (isScopedCustodyActive(storage)) {
                        const current = withVaultOmissions(
                          quotaManager.withQuotaErrors(
                            await nativeAccounts.read(),
                          ),
                        )
                        const usedUp = usedUpAccounts(current)
                        return reportHostWait(
                          createNativeVaultNoRouteResponse({
                            providerBlockers: [...usedUp.values()],
                            exhaustedIds: new Set(usedUp.keys()),
                            fallbackToProviderExhaustion: true,
                            homeAway: homeAway(),
                            snapshot: {
                              ...current,
                              // Use the refusal's quota before its background write reaches account storage.
                              accounts: current.accounts.map((account) => {
                                const quota = stickyRoutes.allRoutes.find(
                                  (route) => route.id === account.id,
                                )?.quota
                                return quota?.accountIdentity ===
                                  account.accountIdentity
                                  ? { ...account, quota }
                                  : account
                              }),
                            },
                            modelId: routingModelId,
                            sticky: true,
                            sessionId,
                            waitForReset: getWaitForReset(storage) && !advice,
                          }),
                          'account_free',
                        )
                      }
                      const usedUp = usedUpAccounts(snapshot)
                      const unread = unreadUsage(
                        quotaManager.withQuotaErrors(
                          await nativeAccounts.read(),
                        ),
                        usedUp,
                        routingModelId,
                        runtimeNow(),
                      )
                      const usedUpReason = describeUsedUpAccounts(
                        [...usedUp.values()],
                        !!unread,
                      )
                      const reauth = createNativeLocalNoRouteError({
                        otherReasons: usedUpReason ? [usedUpReason] : undefined,
                        snapshot: {
                          ...snapshot,
                          accounts: snapshot.accounts.map((account) => ({
                            ...account,
                            quota:
                              stickyRoutes.allRoutes.find(
                                (route) => route.id === account.id,
                              )?.quota ?? account.quota,
                          })),
                        },
                        modelId: routingModelId,
                        sticky: true,
                      })
                      if (reauth) return reauth.response()
                      const usedUpResponse = createNativeLocalUsedUpResponse({
                        snapshot,
                        usedUp,
                        sessionId,
                        waitForReset: getWaitForReset(storage) && !advice,
                      })
                      if (usedUpResponse)
                        return reportHostWait(usedUpResponse, 'account_free')
                      const response = createStickyNoRouteResponse({
                        routeQuotas: stickyRoutes.allRoutes.flatMap((route) =>
                          route.quota ? [route.quota] : [],
                        ),
                        routeIdentities: stickyRoutes.allRoutes
                          .filter((route) => route.quota)
                          .map(
                            (route) =>
                              snapshot.accounts.find(
                                (row) => row.id === route.id,
                              )?.accountIdentity,
                          ),
                        routeAccountIds: stickyRoutes.allRoutes
                          .filter((route) => route.quota)
                          .map((route) => route.id),
                        storage: stickyRoutes.storage,
                        sessionId,
                        modelId: routingModelId,
                        unread,
                        waitForReset: getWaitForReset(storage) && !advice,
                      })
                      trace.done('return_sticky_no_route', {
                        status: response.status,
                      })
                      return reportHostWait(response, 'account_free')
                    }
                    if (!resolution) return noRouteResponse()
                    let route = stickyRoutes.allRoutes.find(
                      (candidate) => candidate.id === resolution?.accountId,
                    )
                    if (resolution && route) {
                      stickyRouteSelected = true
                      let servedLogin: StickyOAuthLogin | undefined
                      let observedRefusal:
                        | {
                            headers: Headers
                            model?: string
                            at: number
                            generation: number | undefined
                          }
                        | undefined
                      const chargeRefusal = (quota?: OAuthQuotaSnapshot) => {
                        if (!servedLogin || !observedRefusal) return false
                        const scope = refusalScope(servedLogin)
                        const charged = stickyQuotaRefusals.observe(
                          { ...scope, generation: observedRefusal.generation },
                          429,
                          observedRefusal.headers,
                          quota,
                          observedRefusal.model,
                          observedRefusal.at,
                        )
                        observedRefusal = undefined
                        return charged && stickyQuotaRefusals.shouldLeave(scope)
                      }
                      const sendRoute = async (
                        selected: StickyOAuthRoute,
                        retry: boolean,
                      ) => {
                        servedLogin = undefined
                        observedRefusal = undefined
                        const choice =
                          selected.id === advisedAccountId
                            ? advisedChoice
                            : undefined
                        const chosen = snapshot.accounts.find(
                          (row) => row.id === selected.id,
                        )
                        const generation =
                          mainStep && chosen
                            ? stickyQuotaRefusals.select(
                                sessionId,
                                requestModel,
                                stickyOAuthLoginKey(chosen),
                              )
                            : undefined
                        let mainQuotaIdentity =
                          selected.id === STICKY_ROUTING_MAIN_ACCOUNT_ID
                            ? requestMainQuotaIdentity
                            : undefined
                        let scopedAttempt: NativeCustodyReceipt | undefined
                        if (selected.scoped) {
                          const credential = await authorizeOAuth(
                            selected.id,
                            init?.signal ?? undefined,
                            undefined,
                            routingModelId,
                            'serve',
                            undefined,
                            sessionId,
                            !laneStartRequest,
                            undefined,
                            requestRouting.spentVaultRetries,
                            choice,
                          )
                          scopedAttempt = credential.scopedAttempt
                          if (!scopedAttempt)
                            throw new NativeCredentialChangedError(
                              'Native vault sticky credential is unavailable',
                            )
                          if (
                            retry &&
                            selected.id === STICKY_ROUTING_MAIN_ACCOUNT_ID &&
                            selected.identity.kind === 'known' &&
                            selected.identity.accountId !==
                              mainQuotaIdentity?.accountIdentity
                          ) {
                            // Check the credential against the retry selection
                            // so another rebind cannot send on a different account.
                            if (
                              scopedAttempt.accountIdentity !==
                              selected.identity.accountId
                            )
                              throw new NativeCredentialChangedError(
                                'Main account identity changed after retry routing',
                              )
                            const resolved =
                              await resolveMainQuotaAccountIdentity(
                                scopedAttempt.accessToken,
                                routingModelId,
                                scopedAttempt.accountIdentity,
                                scopedAttempt.recordVersion,
                              )
                            if (resolved.stale)
                              throw new NativeCredentialChangedError(
                                'Main account identity changed after retry routing',
                              )
                            mainQuotaIdentity = {
                              ...resolved,
                              routingLineage: headerRoutingLineage(
                                undefined,
                                scopedAttempt,
                              ),
                            }
                          }
                        }
                        return sendWithAccessToken(
                          input,
                          init,
                          hostRequestId,
                          requestRouting.spentVaultRetries,
                          scopedAttempt?.accessToken ?? selected.access ?? '',
                          refusalFallbackMode,
                          trace,
                          `sticky:${selected.id}`,
                          stickyRoutes.storage,
                          selected.id,
                          selected.account?.authLineageId,
                          laneStartRequest,
                          mainQuotaIdentity,
                          scopedAttempt,
                          (login, status, headers, model, attemptedOverage) => {
                            servedLogin = login
                            if (
                              login.accountIdentity &&
                              mainStep &&
                              !init?.signal?.aborted &&
                              !(status === 429 && attemptedOverage)
                            ) {
                              if (status === 429)
                                observedRefusal = {
                                  headers,
                                  model,
                                  at: runtimeNow(),
                                  generation,
                                }
                              else if (status >= 200 && status < 300) {
                                observedRefusal = undefined
                                stickyQuotaRefusals.observe(
                                  { ...refusalScope(login), generation },
                                  status,
                                  headers,
                                )
                              }
                            }
                          },
                          choice,
                        )
                      }
                      const sendSelectedRoute = async (
                        selected: StickyOAuthRoute,
                        excluded?: ReadonlySet<string>,
                      ) => {
                        try {
                          return {
                            route: selected,
                            response: await sendRoute(selected, !!excluded),
                          }
                        } catch (error) {
                          init?.signal?.throwIfAborted()
                          if (
                            selected.id !== advisedAccountId ||
                            !isAdvisedCredentialFailure(error)
                          )
                            throw error
                          routingRelay.override(
                            sessionId,
                            'advised credential could not serve',
                          )
                          advisedAccountId = undefined
                          resolution = await resolveRoute(
                            new Set([...(excluded ?? []), selected.id]),
                          )
                          const replacement = stickyRoutes.allRoutes.find(
                            (candidate) =>
                              candidate.id === resolution?.accountId,
                          )
                          if (!replacement) return
                          stickyQuotaRetries.clear(sessionId)
                          return {
                            route: replacement,
                            response: await sendRoute(replacement, !!excluded),
                          }
                        }
                      }
                      const completeRoute = (
                        selected: StickyOAuthRoute,
                        response: Response,
                        _markUsed = true,
                      ) => {
                        writeCurrentSidebarState(selected.id, 'sticky-balanced')
                        trace.done('return_sticky_balanced', {
                          status: response.status,
                          accountId: selected.id,
                          created: resolution?.created,
                          migrated: resolution?.migrated,
                        })
                        return wrapResponse(response)
                      }
                      const inspectResponse = async (response: Response) => {
                        let inspectedResponse = response
                        let routeFailure = shouldFallbackResponse(
                          response,
                          stickyRoutes.storage,
                        )
                        let streamingRateLimit = false
                        if (!routeFailure) {
                          const inspected = await inspectStreamingRateLimit(
                            response,
                            trace,
                          )
                          inspectedResponse = inspected.response
                          streamingRateLimit = inspected.rateLimited
                          routeFailure = inspected.rateLimited
                        }
                        return {
                          response: inspectedResponse,
                          routeFailure,
                          streamingRateLimit,
                        }
                      }

                      const proactiveQuotaDecision =
                        !advisedAccountId &&
                        stickyQuotaAdmissionIsFresh(
                          route.quota,
                          stickyRoutes.storage,
                          Date.now(),
                          routingModelId,
                        )
                          ? decideStickyQuotaFailure({
                              quota: route.quota,
                              modelId: routingModelId,
                              sessionId,
                              holdUntil: sessionCacheActivity.holdUntil(
                                sessionId,
                                route.id,
                                Date.now(),
                                getMaxSameAccountWait(stickyRoutes.storage),
                              ),
                            })
                          : undefined
                      if (proactiveQuotaDecision?.action === 'hold') {
                        return completeRoute(
                          route,
                          reportHostWait(
                            await withStickyRetryAfter(
                              new Response(
                                JSON.stringify({
                                  type: 'error',
                                  error: {
                                    type: 'rate_limit_error',
                                    message:
                                      'Sticky OAuth account quota resets shortly; retaining session affinity.',
                                  },
                                }),
                                {
                                  status: 429,
                                  headers: {
                                    'content-type': 'application/json',
                                  },
                                },
                              ),
                              sessionId,
                              proactiveQuotaDecision.retryAfterSeconds,
                              false,
                              cacheDiagnosticsResponses,
                            ),
                            'account_limit',
                          ),
                          false,
                        )
                      }

                      const sent = await sendSelectedRoute(route)
                      if (!sent) return noRouteResponse()
                      route = sent.route
                      const inspected = await inspectResponse(sent.response)
                      let permanentAuthFailure = false
                      if (!inspected.routeFailure) {
                        return completeRoute(route, inspected.response)
                      }
                      if (inspected.response.status === 401) {
                        const failure = nativeLocalRefreshFailures.get(
                          inspected.response,
                        )
                        if (failure) {
                          const latest = await loadAccounts(accountStoragePath)
                          const failedRouteId = route.id
                          const refreshError =
                            route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID
                              ? latest?.refresh?.mainLastRefreshError
                              : latest?.accounts.find(
                                  (account): account is OAuthAccount =>
                                    account.id === failedRouteId &&
                                    isOAuthAccount(account),
                                )?.lastRefreshError
                          // This request already retried after token rejection;
                          // do not rotate again. Temporary refresh or network
                          // failure keeps the current account. Switch only after
                          // the runtime confirms its credentials are permanently invalid.
                          if (!isPermanentRefreshError(refreshError))
                            throw failure
                        }
                        permanentAuthFailure = true
                      }

                      let migrate =
                        inspected.response.status === 403 ||
                        permanentAuthFailure
                      let leaveUnconfirmed = false
                      let turnBudgetSpent = false
                      const shortRetain = async () =>
                        completeRoute(
                          sent.route,
                          reportHostWait(
                            await withStickyRetryAfter(
                              inspected.response,
                              sessionId,
                              60,
                              inspected.streamingRateLimit,
                              cacheDiagnosticsResponses,
                              true,
                            ),
                            'rate_limited',
                          ),
                        )
                      if (
                        inspected.response.status === 429 ||
                        inspected.streamingRateLimit
                      ) {
                        let quota: OAuthQuotaSnapshot | undefined =
                          quotaExhaustionFromHeaders(
                            inspected.response.headers,
                            routingModelId,
                          )
                        // Do not extend the usage endpoint's own rate limit when
                        // the refusal already confirms exhaustion.
                        if (Object.keys(quota).length === 0) {
                          try {
                            quota =
                              route.id === STICKY_ROUTING_MAIN_ACCOUNT_ID
                                ? await quotaManager.refreshMain(
                                    requestMainQuotaIdentity?.quotaKey,
                                    route.access ?? '',
                                    requestMainQuotaIdentity?.generation,
                                  )
                                : await quotaManager.refreshFallback(
                                    route.id,
                                    route.access ?? '',
                                    route.account,
                                  )
                          } catch {
                            // An unavailable probe leaves exhaustion unconfirmed.
                            quota = undefined
                          }
                        }
                        const decision = decideStickyQuotaFailure({
                          quota,
                          modelId: routingModelId,
                          responseHeaders: inspected.response.headers,
                          sessionId,
                          unconfirmedRetry: {
                            counter: stickyQuotaRetries,
                            sessionId,
                            turnId: turnId ?? sessionId,
                            accountId: route.id,
                          },
                          unconfirmedRetryLimit: (turnLimit) => {
                            turnBudgetSpent = turnLimit
                            if (!observedRefusal || !servedLogin)
                              return undefined
                            const login = stickyOAuthLoginKey(servedLogin)
                            const excluded = new Set([
                              sent.route.id,
                              ...snapshot.accounts
                                .filter(
                                  (account) =>
                                    stickyOAuthLoginKey(account) === login,
                                )
                                .map((account) => account.id),
                            ])
                            const spent = chargeRefusal(quota)
                            if (!hasStickyAlternative(excluded))
                              return undefined
                            leaveUnconfirmed =
                              spent && omitSpentLogin(snapshot).size > 0
                            return leaveUnconfirmed
                          },
                          holdUntil: sessionCacheActivity.holdUntil(
                            sessionId,
                            route.id,
                            Date.now(),
                            getMaxSameAccountWait(stickyRoutes.storage),
                          ),
                        })
                        trace.mark('sticky_quota_failure', {
                          accountId: route.id,
                          action: decision.action,
                          reason: decision.reason,
                        })
                        if (decision.action === 'hold') {
                          return completeRoute(
                            route,
                            reportHostWait(
                              await withStickyRetryAfter(
                                inspected.response,
                                sessionId,
                                decision.retryAfterSeconds,
                                inspected.streamingRateLimit,
                                cacheDiagnosticsResponses,
                              ),
                              'account_limit',
                            ),
                          )
                        }
                        if (decision.action === 'retain') return shortRetain()
                        migrate = decision.action === 'migrate'
                      }

                      if (migrate) {
                        // A cancelled request must not move the session's account.
                        refusal.keep(inspected.response)
                        init?.signal?.throwIfAborted()
                        const failedRouteId = route.id
                        refusalHeaders.set(
                          failedRouteId,
                          inspected.response.headers,
                        )
                        const failed = servedLogin
                        // The vault can rebind a route while the failed response
                        // is in flight. Compare the login that actually served.
                        const isFailedLogin = (
                          routeId: string,
                          account: NativeAccountView | undefined,
                        ) =>
                          failed?.accountIdentity && account?.accountIdentity
                            ? routingChoiceMatches(
                                {
                                  account_id: failed.accountIdentity,
                                  credential_id: failed.credentialId ?? 'local',
                                },
                                account,
                              ) &&
                              nativeLocalQuotaLineage(failed.binding) ===
                                nativeLocalQuotaLineage(account.binding)
                            : routeId === failedRouteId
                        const rebuildRetryRoutes = () =>
                          buildStickyOAuthRoutes({
                            sessionId,
                            afterRefusal: true,
                            storage: stickyRoutes.storage,
                            vaultOmissions,
                            mainAccessToken: auth.access,
                            mainRefreshToken: auth.refresh,
                            mainPolicyDenied:
                              auth.modelDenied || auth.credentialUnavailable,
                            mainCredentialUnavailable:
                              auth.credentialUnavailable,
                            requestedModelId: routingModelId,
                            mainQuotaIdentity: requestMainQuotaIdentity,
                          })
                        stickyRoutes = await rebuildRetryRoutes()
                        const refreshedAccounts = leaveUnconfirmed
                          ? (await nativeAccounts.read(routingModelId)).accounts
                          : undefined
                        if (
                          refreshedAccounts &&
                          !hasStickyAlternative(
                            new Set(
                              stickyRoutes.allRoutes.flatMap(({ id }) =>
                                isFailedLogin(
                                  id,
                                  refreshedAccounts.find(
                                    (account) => account.id === id,
                                  ),
                                )
                                  ? [id]
                                  : [],
                              ),
                            ),
                          )
                        ) {
                          if (!turnBudgetSpent) return shortRetain()
                          leaveUnconfirmed = false
                        }
                        // A skipped shared-routing retry is not permission to spend.
                        let allowPaidFallback = !startedWithSharedRouting
                        advisedAccountId = undefined
                        let retrySnapshot: NativeAccountSnapshot | undefined
                        if (hasSharedRouting()) {
                          const {
                            advice: retryAdvice,
                            account,
                            snapshot,
                            probed,
                          } = await askSharedRouting(
                            sessionId,
                            true,
                            leaveUnconfirmed ? omitSpentLogin : undefined,
                          )
                          // Accounts and tokens can have changed during a wait.
                          if (retryAdvice?.endedWait)
                            stickyRoutes = await rebuildRetryRoutes()
                          retrySnapshot = snapshot
                          allowPaidFallback = probed && !retryAdvice
                          if (retryAdvice) {
                            if (account && credentialCanServe(account)) {
                              const failed = isFailedLogin(account.id, account)
                              if (
                                retryAdvice.hold &&
                                failed &&
                                !leaveUnconfirmed
                              ) {
                                return routingHoldResponse(
                                  retryAdvice.hold.retry_after_ms,
                                )
                              }
                              // Routing knows which limits are used up, so
                              // its answer outweighs the readings here. This
                              // path sends only one replacement per request.
                              if (
                                !retryAdvice.hold &&
                                (!failed ||
                                  mayReturnTo(
                                    account,
                                    inspected.response,
                                    retryAdvice,
                                    snapshot.policyStorage,
                                  ))
                              )
                                advisedAccountId = account.id
                            }
                            advisedChoice = retryAdvice
                            if (!advisedAccountId)
                              routingRelay.override(
                                sessionId,
                                'unknown account, credential or retry policy',
                              )
                          }
                          if (leaveUnconfirmed && !advisedAccountId) {
                            // The offer may have changed while routing was answering.
                            stickyRoutes = await rebuildRetryRoutes()
                            retrySnapshot =
                              await nativeAccounts.read(routingModelId)
                          }
                        }
                        const retryAccounts =
                          retrySnapshot?.accounts ??
                          refreshedAccounts ??
                          (await nativeAccounts.read(routingModelId)).accounts
                        const excludedRouteIds = new Set(
                          stickyRoutes.allRoutes.flatMap(({ id }) =>
                            isFailedLogin(
                              id,
                              retryAccounts.find(
                                (account) => account.id === id,
                              ),
                            )
                              ? [id]
                              : [],
                          ),
                        )
                        if (
                          leaveUnconfirmed &&
                          !advisedAccountId &&
                          !hasStickyAlternative(excludedRouteIds)
                        ) {
                          if (!turnBudgetSpent) return shortRetain()
                          leaveUnconfirmed = false
                        }
                        const alternatives = stickyRoutes.candidates.filter(
                          (candidate) =>
                            !excludedRouteIds.has(candidate.accountId),
                        )
                        if (advisedAccountId || alternatives.length > 0) {
                          resolution = await resolveRoute(
                            new Set(
                              [...excludedRouteIds].filter(
                                (id) => id !== advisedAccountId,
                              ),
                            ),
                          )
                          if (advisedAccountId && !resolution) {
                            routingRelay.override(
                              sessionId,
                              'advised account is not selectable',
                            )
                            advisedAccountId = undefined
                            resolution = await resolveRoute(excludedRouteIds)
                          }
                          const migratedRoute = stickyRoutes.allRoutes.find(
                            (candidate) =>
                              candidate.id === resolution?.accountId,
                          )
                          if (resolution && migratedRoute) {
                            stickyQuotaRetries.clear(sessionId)
                            const migrated = await sendSelectedRoute(
                              migratedRoute,
                              excludedRouteIds,
                            )
                            if (migrated) {
                              chargeRefusal(migrated.route.quota)
                              return completeRoute(
                                migrated.route,
                                migrated.response,
                              )
                            }
                          }
                        } else if (
                          !leaveUnconfirmed &&
                          allowPaidFallback &&
                          (inspected.response.status === 429 ||
                            inspected.streamingRateLimit) &&
                          mainQuotaEntryIsFreshExhausted(
                            auth.access,
                            requestMainQuotaIdentity,
                          )
                        ) {
                          const fallbacks = await getRoutableFallbackAccounts(
                            stickyRoutes.storage,
                            {
                              includeApiRoutes: true,
                              modelId: routingModelId,
                            },
                          )
                          // Keep the subscription-only sticky path unchanged.
                          // A quota refresh can surface a subscription that the
                          // sticky candidates missed. Try it before spending.
                          if (fallbacks.some(isApiKeyAccount)) {
                            const currentAccounts = fallbacks.some(
                              isOAuthAccount,
                            )
                              ? (await nativeAccounts.read(routingModelId))
                                  .accounts
                              : []
                            const untried = fallbacks.filter(
                              (account) =>
                                isApiKeyAccount(account) ||
                                !isFailedLogin(
                                  account.id,
                                  currentAccounts.find(
                                    ({ id }) => id === account.id,
                                  ),
                                ),
                            )
                            const result = await tryUsableFallbackAccounts(
                              input,
                              init,
                              untried,
                              stickyRoutes.storage,
                              inspected.response,
                              requestRouting,
                              {
                                onSuccess: (account) =>
                                  writeCurrentSidebarState(
                                    account.id,
                                    'sticky-balanced',
                                  ),
                                mainAccessToken: auth.access,
                                mainQuotaIdentity: requestMainQuotaIdentity,
                                laneStartRequest,
                              },
                            )
                            if (result) {
                              stickyQuotaRetries.clear(sessionId)
                              if (mainStep) stickyQuotaRefusals.clear(sessionId)
                              trace.done('return_sticky_migration_fallback', {
                                status: result.status,
                              })
                              return wrapResponse(result)
                            }
                          }
                        }
                        if (leaveUnconfirmed && !turnBudgetSpent)
                          return shortRetain()
                      }
                      if (
                        inspected.response.status === 429 &&
                        stickyRoutes.candidates.every(
                          (candidate) =>
                            stickyRouteCandidateWeight({
                              candidate,
                              family,
                              modelId: routingModelId,
                              storage: stickyRoutes.storage,
                            }) === 0,
                        ) &&
                        stickyRoutes.allRoutes.length > 0 &&
                        stickyRoutes.allRoutes.every(
                          (candidate) =>
                            candidate.quota &&
                            stickyQuotaSnapshotIsFresh(
                              candidate.quota,
                              stickyRoutes.storage,
                              Date.now(),
                              routingModelId,
                            ),
                        )
                      ) {
                        refusal.keep(inspected.response)
                        return completeRoute(route, await noRouteResponse())
                      }
                      return completeRoute(route, inspected.response)
                    }
                  } catch (error) {
                    trace.mark('sticky_balanced_error', {
                      ...errorSummary(error),
                    })
                    if (error instanceof RoutingRefusalError)
                      return error.response()
                    init?.signal?.throwIfAborted()
                    if (
                      stickyRouteSelected ||
                      isVaultRefusalForRequest(error, laneStartRequest) ||
                      error instanceof NativeVaultNoAccountError ||
                      certificateFailure(error, 'OpenCode') ||
                      isNativeTransientAccountError(error) ||
                      (error instanceof NativeCredentialUnavailableError &&
                        error.validationRetryAt !== undefined)
                    )
                      throw error
                    const retryable =
                      error instanceof Error ? error : new Error(String(error))
                    Object.assign(retryable, {
                      code: 'ECONNRESET',
                      syscall: 'sticky-routing',
                    })
                    throw retryable
                  }
                }

                if (mainExtraUsage?.extra || mainExtraUsage?.blocked) {
                  const fallbackFirst =
                    getRoutingMode(storage) === 'fallback-first'
                  const fallbacks = replayableRequest
                    ? await getRoutableFallbackAccounts(storage, {
                        modelId: requestModelId,
                        routing: requestRouting,
                        includeExtraUsage:
                          fallbackFirst || !!mainExtraUsage.blocked,
                      })
                    : []
                  const fallback = await tryUsableFallbackAccounts(
                    input,
                    init,
                    fallbacks,
                    storage,
                    undefined,
                    requestRouting,
                    {
                      returnLastOnExhausted: false,
                      mainQuotaIdentity: requestMainQuotaIdentity,
                    },
                  )
                  if (fallback) return wrapResponse(fallback)
                  if (mainExtraUsage.blocked)
                    return quotaRefusal(
                      'No OAuth account currently satisfies quota policy.',
                      requestModelId,
                    )
                  const response = await sendWithAccessToken(
                    input,
                    init,
                    hostRequestId,
                    requestRouting.spentVaultRetries,
                    '',
                    refusalFallbackMode,
                    trace,
                    'main',
                    storage,
                    'main',
                    undefined,
                    laneStartRequest,
                    requestMainQuotaIdentity,
                  )
                  return wrapResponse(
                    await tryFallbackAccounts(
                      input,
                      init,
                      response,
                      undefined,
                      requestRouting,
                      storage,
                      undefined,
                      (account) =>
                        writeCurrentSidebarState(account.id, 'fallback'),
                      requestModelId,
                      laneStartRequest,
                      requestMainQuotaIdentity,
                    ),
                  )
                }

                if (
                  replayableRequest &&
                  getRoutingMode(storage) === 'fallback-first'
                ) {
                  try {
                    const fallbackStart = nowMs()
                    preselectedFallbackAccounts =
                      await getRoutableFallbackAccounts(storage, {
                        includeApiRoutes:
                          !sharedRoutingDecision &&
                          mainQuotaEntryIsFreshExhausted(
                            auth.access,
                            requestMainQuotaIdentity,
                          ),
                        includeExtraUsage:
                          !orderedForegroundMain ||
                          !nativeAccountCanServe(orderedForegroundMain) ||
                          !!mainExtraUsage?.included ||
                          !quotaSnapshotPassesPolicy(
                            orderedForegroundMain.quota,
                            storage,
                          ) ||
                          !quotaSnapshotPassesModelScope(
                            orderedForegroundMain.quota,
                            requestModelId,
                            storage,
                          ) ||
                          !killswitchPassesPolicy(
                            orderedForegroundMain.quota,
                            storage,
                            undefined,
                            requestModelId,
                          ),
                        modelId: requestModelId,
                        routing: requestRouting,
                      })
                    trace.mark('fallback_first_get_accounts', {
                      ms: roundMs(nowMs() - fallbackStart),
                      accounts: preselectedFallbackAccounts.length,
                    })
                    const fallbackResponse = await tryUsableFallbackAccounts(
                      input,
                      init,
                      preselectedFallbackAccounts,
                      storage,
                      undefined,
                      requestRouting,
                      {
                        returnLastOnExhausted: false,
                        mainAccessToken: auth.access,
                        mainQuotaIdentity: requestMainQuotaIdentity,
                        onSuccess: (account) =>
                          writeCurrentSidebarState(
                            account.id,
                            'fallback-first',
                          ),
                        laneStartRequest,
                      },
                    )
                    if (fallbackResponse) {
                      trace.done('return_fallback_first', {
                        status: fallbackResponse.status,
                      })
                      return wrapResponse(fallbackResponse)
                    }
                    preselectedFallbackAccounts = undefined
                  } catch (error) {
                    trace.mark('fallback_first_error', {
                      ...errorSummary(error),
                    })
                    if (
                      isVaultRefusalForRequest(error, laneStartRequest) ||
                      certificateFailure(error, 'OpenCode')
                    )
                      throw error
                    // A fallback still being saved by another writer must not
                    // be replaced by main for this request.
                    init?.signal?.throwIfAborted()
                    if (
                      sharedRoutingFailed ||
                      isNativeTransientAccountError(error)
                    )
                      throw error
                  }
                }

                if (refusal.main)
                  return continueAfterSharedMainRefusal(refusal.main)

                if (mainSharedCredentialError) {
                  const fallbackAccounts =
                    replayableRequest &&
                    getRoutingMode(storage) !== 'fallback-first'
                      ? await getRoutableFallbackAccounts(storage, {
                          modelId: requestModelId,
                          routing: requestRouting,
                        })
                      : []
                  const response = await tryUsableFallbackAccounts(
                    input,
                    init,
                    fallbackAccounts,
                    storage,
                    undefined,
                    requestRouting,
                    {
                      onSuccess: (account) =>
                        writeCurrentSidebarState(account.id, 'fallback'),
                      laneStartRequest,
                    },
                  )
                  if (response) return wrapResponse(response)
                  const kept = keptRefusalResponse()
                  if (kept) return kept
                  if (
                    mainSharedCredentialError instanceof NativeModelPolicyError
                  )
                    return modelDeniedResponse()
                  if (
                    isScopedCustodyActive(storage) &&
                    mainSharedCredentialError instanceof
                      NativeCredentialUnavailableError
                  )
                    throw new NativeVaultNoAccountError()
                  if (
                    mainSharedCredentialError instanceof
                      NativeCredentialUnavailableError &&
                    mainSharedCredentialError.localAuthDecline
                  ) {
                    const reauth = createNativeLocalNoRouteError({
                      snapshot: await nativeAccounts.read(credentialModelId),
                      modelId: credentialModelId,
                    })
                    if (reauth) return reauth.response()
                  }
                  throw mainSharedCredentialError
                }

                if (vaultOmissions.has('main')) {
                  const candidates = replayableRequest
                    ? await getRoutableFallbackAccounts(storage, {
                        modelId: requestModelId,
                        routing: requestRouting,
                      })
                    : []
                  const replacement = await tryUsableFallbackAccounts(
                    input,
                    init,
                    candidates,
                    storage,
                    undefined,
                    requestRouting,
                    {
                      onSuccess: (account) =>
                        writeCurrentSidebarState(account.id, 'fallback'),
                      laneStartRequest,
                    },
                  )
                  if (replacement) return wrapResponse(replacement)
                  const retained = refusal.latest
                  return retained
                    ? wrapResponse(retained)
                    : modelDeniedResponse()
                }

                // Fallback-first reached main only after its fallback attempts.
                // Resolve current access now; absence from the earlier metadata
                // view is not evidence that the stored token needs refreshing.
                if (auth.deferred) {
                  Object.assign(
                    auth,
                    await getAuth(
                      credentialModelId,
                      init?.signal ?? undefined,
                      false,
                      laneStartRequest,
                      requestRouting.spentVaultRetries,
                    ),
                  )
                  if (auth.access) {
                    const resolution = await resolveMainQuotaAccountIdentity(
                      auth.access,
                      credentialModelId,
                      auth.nativeAccountIdentity,
                      auth.nativeScopedAttempt?.recordVersion,
                    )
                    if (resolution.stale)
                      throw new Error(
                        'Main OAuth identity changed while resolving request credentials',
                      )
                    requestMainQuotaIdentity = {
                      ...resolution,
                      routingLineage: auth.nativeRoutingLineage,
                    }
                    mainServedAccessToken = auth.access
                    mainBoundAccountIdentity = resolution.accountIdentity
                  }
                }
                if (
                  !auth.modelDenied &&
                  (!auth.access || !auth.expires || auth.expires < Date.now())
                ) {
                  if (isScopedCustodyActive(storage)) {
                    try {
                      const credential = await authorizeOAuth(
                        'main',
                        init?.signal ?? undefined,
                        undefined,
                        credentialModelId,
                        'serve',
                        undefined,
                        undefined,
                        undefined,
                        laneStartRequest ? { refreshRetry: false } : undefined,
                        requestRouting.spentVaultRetries,
                      )
                      const scopedAttempt = credential.scopedAttempt
                      if (!scopedAttempt)
                        throw new Error(
                          'Native vault main credential is unavailable',
                        )
                      mainServedAccessToken = scopedAttempt.accessToken
                      const response = await sendWithAccessToken(
                        input,
                        init,
                        hostRequestId,
                        requestRouting.spentVaultRetries,
                        scopedAttempt.accessToken,
                        refusalFallbackMode,
                        trace,
                        'main',
                        storage,
                        'main',
                        undefined,
                        laneStartRequest,
                        requestMainQuotaIdentity,
                        scopedAttempt,
                      )
                      return wrapResponse(response)
                    } catch (error) {
                      if (isVaultRefusalForRequest(error, laneStartRequest))
                        throw error
                      if (certificateFailure(error, 'OpenCode')) throw error
                      const fallbackAccounts = replayableRequest
                        ? await getRoutableFallbackAccounts(storage, {
                            modelId: requestModelId,
                            routing: requestRouting,
                          })
                        : []
                      const fallbackResponse = await tryUsableFallbackAccounts(
                        input,
                        init,
                        fallbackAccounts,
                        storage,
                        undefined,
                        requestRouting,
                        {
                          onSuccess: (account) =>
                            writeCurrentSidebarState(account.id, 'fallback'),
                          mainAccessToken: auth.access,
                          mainQuotaIdentity: requestMainQuotaIdentity,
                          laneStartRequest,
                        },
                      )
                      if (fallbackResponse)
                        return wrapResponse(fallbackResponse)
                      if (error instanceof NativeCredentialUnavailableError)
                        throw new NativeVaultNoAccountError()
                      throw error
                    }
                  }
                  if (auth.credentialFailure?.localAuthDecline) {
                    if (
                      replayableRequest &&
                      getRoutingMode(storage) === 'main-first'
                    ) {
                      // A dead main login rules out main, so try the other
                      // Claude subscription logins. Paid API-key routes open only
                      // once the subscriptions are out of quota, which a dead
                      // login doesn't show, so they stay closed here.
                      const fallbackAccounts =
                        await getRoutableFallbackAccounts(storage, {
                          modelId: requestModelId,
                        })
                      const response = await tryUsableFallbackAccounts(
                        input,
                        init,
                        fallbackAccounts,
                        storage,
                        undefined,
                        requestRouting,
                        {
                          returnLastOnExhausted: false,
                          onSuccess: (account) =>
                            writeCurrentSidebarState(account.id, 'fallback'),
                          laneStartRequest,
                        },
                      )
                      if (response) return wrapResponse(response)
                    }
                    const reauth = createNativeLocalNoRouteError({
                      snapshot: await nativeAccounts.read(credentialModelId),
                      modelId: credentialModelId,
                    })
                    if (reauth) return reauth.response()
                    throw auth.credentialFailure
                  }
                  const current = nativeAccounts.peek?.()
                  if (
                    current &&
                    !current.accounts.some((account) => account.id === 'main')
                  ) {
                    const reauth = createNativeLocalNoRouteError({
                      snapshot: current,
                      modelId: credentialModelId,
                    })
                    if (reauth) return reauth.response()
                  }
                  // Report an OAuth exchange failure rather than immediately
                  // masking it with its backoff. A failed account check needs
                  // another lookup, not another exchange of the refresh token.
                  if (
                    auth.credentialFailure?.tokenRefreshFailed ||
                    auth.credentialFailure?.validationRetryAt !== undefined ||
                    auth.credentialFailure?.failure?.kind === 'validation'
                  )
                    throw auth.credentialFailure
                  // Check backoff before attempting refresh — avoids noisy
                  // per-request retries during prolonged rate limits
                  const refreshStorage = await loadAccounts()
                  const mainRefreshError =
                    refreshStorage?.refresh?.mainLastRefreshError
                  if (
                    mainRefreshError &&
                    refreshBackoffActive(
                      mainRefreshError,
                      auth.nativeAccountIdentity ??
                        mainAccountId ??
                        refreshStorage?.mainAccountId,
                      Date.now(),
                      auth.refresh ? tokenFingerprint(auth.refresh) : undefined,
                    )
                  ) {
                    log(
                      '[refresh] opencode main oauth request skipped backoff',
                      {
                        nextRetryAt: mainRefreshError.nextRetryAt,
                        retryCount: mainRefreshError.retryCount,
                        expiresInMs: auth.expires
                          ? auth.expires - Date.now()
                          : undefined,
                      },
                    )
                    throw new Error(
                      formatRefreshBackoffMessage(mainRefreshError, Date.now()),
                    )
                  }
                  log(
                    '[refresh] opencode main oauth refresh required for request',
                    {
                      hasAccess: Boolean(auth.access),
                      expiresInMs: auth.expires
                        ? auth.expires - Date.now()
                        : undefined,
                      expiredAgoMs:
                        auth.expires && auth.expires < Date.now()
                          ? Date.now() - auth.expires
                          : undefined,
                    },
                  )
                  const refreshStart = nowMs()
                  auth.access = await refreshMainAccessToken(
                    undefined,
                    credentialModelId,
                    init?.signal ?? undefined,
                  )
                  trace.mark('refresh_main_access', {
                    ms: roundMs(nowMs() - refreshStart),
                  })
                }

                if (!auth.access && !auth.modelDenied) {
                  trace.done('missing_access_error')
                  throw new Error('OAuth access token is missing after refresh')
                }
                /** Show quota toast from current QuotaManager state. */
                function showQuotaToastFromCache() {
                  if (storage?.quota?.showToasts !== true) return
                  const mainEntry = quotaManager.getMain(
                    requestMainQuotaIdentity?.quotaKey,
                  )
                  if (!mainEntry) return
                  // Prefer the shared QuotaManager cache for fallback quota so the
                  // toast matches the sidebar and reflects background refreshes
                  // rather than the request-start storage snapshot.
                  const fallbacks = (storage?.accounts ?? [])
                    .filter(
                      (a): a is OAuthAccount =>
                        a.enabled !== false && isOAuthAccount(a),
                    )
                    .map((a) => ({
                      ...a,
                      // Account ids scope quota observations across token rotation.
                      quota:
                        quotaManager.getFallback(a.id, a)?.quota ?? a.quota,
                    }))
                  const mainPassesPolicy = quotaSnapshotPassesPolicy(
                    mainEntry.quota,
                    storage,
                  )
                  let activeId: string | undefined
                  if (mainPassesPolicy) {
                    activeId = 'main'
                  } else {
                    // Mirror routing: the active account is the first fallback that
                    // actually passes quota policy; if none do, routing falls
                    // through to main, so label main — never a failing fallback.
                    activeId =
                      fallbacks.find((f) =>
                        quotaSnapshotPassesPolicy(f.quota, storage),
                      )?.id ?? 'main'
                  }
                  showQuotaToast(mainEntry.quota, fallbacks, activeId)
                }

                let triedExpiredScopeRefresh =
                  auth.triedExpiredScopeRefresh ?? false
                if (replayableRequest && mainQuotaRoutingEnabled(storage)) {
                  try {
                    const quotaStart = nowMs()
                    // Identity-aware read prevents routing with a previous main
                    // account's quota after a slot switch.
                    let routingQuotaEntry = routingMainQuotaEntry(
                      requestMainQuotaIdentity,
                      storage,
                    )
                    let routingQuota = routingQuotaEntry?.quota
                    if (!routingQuota && !triedExpiredScopeRefresh) {
                      routingQuota = await quotaManager.refreshMain(
                        requestMainQuotaIdentity?.quotaKey,
                        auth.access,
                        requestMainQuotaIdentity?.generation,
                        'admission',
                      )
                      routingQuotaEntry = routingMainQuotaEntry(
                        requestMainQuotaIdentity,
                        storage,
                      )
                      showQuotaToastFromCache()
                    } else if (
                      routingQuota &&
                      !triedExpiredScopeRefresh &&
                      quotaManager.needsRefresh(
                        sessionRequestCount,
                        requestModelId,
                      )
                    ) {
                      const expiredScope = quotaWindowHasReset(
                        getScopedQuotaWindowForModel(
                          routingQuota,
                          requestModelId,
                        ),
                        runtimeNow(),
                      )
                      if (
                        expiredScope ||
                        quotaSnapshotIsExhausted(routingQuota) ||
                        quotaSnapshotModelScopeIsExhausted(
                          routingQuota,
                          requestModelId,
                        )
                      ) {
                        // A stale exhausted snapshot is not strong enough evidence
                        // to spend API-key credits or skip the main account for a
                        // model-scoped quota. Re-check synchronously; if the quota API
                        // is backed off and only stale data is returned, the route gate
                        // below still refuses API-key routes because the entry is not
                        // fresh.
                        triedExpiredScopeRefresh = expiredScope
                        routingQuota = await quotaManager.refreshMain(
                          requestMainQuotaIdentity?.quotaKey,
                          auth.access,
                          requestMainQuotaIdentity?.generation,
                          expiredScope ? 'admission' : undefined,
                          undefined,
                          true,
                        )
                        routingQuotaEntry = routingMainQuotaEntry(
                          requestMainQuotaIdentity,
                          storage,
                        )
                      } else {
                        // Stale OR every-N request boundary — background refresh,
                        // return current snapshot to avoid blocking. Refresh the
                        // sidebar and show the toast once the new main quota lands.
                        void quotaManager
                          .refreshMain(
                            requestMainQuotaIdentity?.quotaKey,
                            auth.access,
                            requestMainQuotaIdentity?.generation,
                          )
                          .then(() => {
                            void refreshSidebarQuota().catch(() => {})
                            showQuotaToastFromCache()
                          })
                          .catch(() => {})
                      }
                    }
                    // Update the sidebar every replayable request so fallback
                    // quota refreshed by the background timer is reflected too.
                    writeCurrentSidebarState('main', 'main', false)
                    const routingQuotaPasses =
                      quotaSnapshotPassesPolicy(routingQuota, storage) &&
                      quotaSnapshotPassesModelScope(
                        routingQuota,
                        requestModelId,
                        storage,
                        runtimeNow(),
                      )
                    trace.mark('main_quota_for_routing', {
                      ms: roundMs(nowMs() - quotaStart),
                      passes: routingQuotaPasses,
                      model: requestModelId,
                      modelScopedExhausted: quotaSnapshotModelScopeIsExhausted(
                        routingQuota,
                        requestModelId,
                      ),
                    })
                    if (!routingQuotaPasses) {
                      const fallbackStart = nowMs()
                      preselectedFallbackAccounts =
                        await getRoutableFallbackAccounts(storage, {
                          includeApiRoutes:
                            !sharedRoutingDecision &&
                            Boolean(
                              routingQuotaEntry &&
                                routingQuotaEntry.refreshAfter > Date.now() &&
                                quotaSnapshotIsExhausted(
                                  routingQuotaEntry.quota,
                                ),
                            ),
                          modelId: requestModelId,
                          routing: requestRouting,
                        })
                      trace.mark('preselect_fallback_accounts', {
                        ms: roundMs(nowMs() - fallbackStart),
                        accounts: preselectedFallbackAccounts.length,
                      })
                      const fallbackResponse = await tryUsableFallbackAccounts(
                        input,
                        init,
                        preselectedFallbackAccounts,
                        storage,
                        undefined,
                        requestRouting,
                        {
                          onSuccess: (account) =>
                            writeCurrentSidebarState(account.id, 'fallback'),
                          mainAccessToken: auth.access,
                          mainQuotaIdentity: requestMainQuotaIdentity,
                          laneStartRequest,
                        },
                      )
                      if (fallbackResponse) {
                        trace.done('return_preselected_fallback', {
                          status: fallbackResponse.status,
                        })
                        return wrapResponse(fallbackResponse)
                      }
                    }
                  } catch (error) {
                    trace.mark('main_quota_for_routing_error', {
                      ...errorSummary(error),
                    })
                    if (certificateFailure(error, 'OpenCode')) throw error
                    // A fallback still being saved by another writer must not
                    // be replaced by main for this request.
                    init?.signal?.throwIfAborted()
                    if (
                      sharedRoutingFailed ||
                      isNativeTransientAccountError(error)
                    )
                      throw error
                    // Main quota checks should optimize routing, not break requests.
                  }
                }

                let mainQuota = routingMainQuotaEntry(
                  requestMainQuotaIdentity,
                  storage,
                )?.quota
                if (
                  readThreeWayBoolean(
                    storage?.quota?.failClosedOnUnknownQuota,
                    false,
                  ) &&
                  (mainQuota === undefined ||
                    (auth.access.startsWith('sk-ant-oat') &&
                      requestMainQuotaIdentity?.accountIdentity ===
                        undefined)) &&
                  quotaManager.isBackedOff()
                ) {
                  const kept = keptRefusalResponse()
                  if (kept) return kept
                  await chooseAgainIfFreed()
                  const lastError = quotaManager.getLastApiError()
                  const msg = lastError
                    ? formatQuotaBackoffMessage(lastError, Date.now())
                    : 'Quota API unavailable'
                  log('[quota] blocked: quota API backed off (failClosed)', {
                    nextRetryAt: lastError?.nextRetryAt,
                    retryCount: lastError?.retryCount,
                  })
                  return reportHostWait(
                    new Response(
                      JSON.stringify({
                        type: 'error',
                        error: { type: 'rate_limit_error', message: msg },
                      }),
                      {
                        status: 429,
                        headers: {
                          'content-type': 'application/json',
                          'retry-after': String(
                            clampHostRetryMs(
                              (lastError?.nextRetryAt
                                ? Math.max(
                                    1,
                                    Math.ceil(
                                      (lastError.nextRetryAt - Date.now()) /
                                        1000,
                                    ),
                                  )
                                : 60) * 1000,
                            ) / 1000,
                          ),
                        },
                      },
                    ),
                    'account_free',
                  )
                }
                // Killswitch — eagerly refresh quota so it can evaluate
                if (isKillswitchEnabled(storage)) {
                  const needsRefresh = quotaManager.needsRefresh(
                    sessionRequestCount,
                    requestModelId,
                  )
                  if (needsRefresh && !triedExpiredScopeRefresh) {
                    try {
                      await Promise.all([
                        quotaManager.refreshMain(
                          requestMainQuotaIdentity?.quotaKey,
                          auth.access,
                          requestMainQuotaIdentity?.generation,
                          quotaWindowHasReset(
                            getScopedQuotaWindowForModel(
                              mainQuota,
                              requestModelId,
                            ),
                            runtimeNow(),
                          )
                            ? 'admission'
                            : undefined,
                          undefined,
                          true,
                        ),
                        // Fallback-first may have just polled these accounts.
                        // Keep those fresh readings rather than polling twice.
                        refreshFallbackQuotas(
                          false,
                          true,
                          undefined,
                          'admission',
                        ),
                      ])
                    } catch (error) {
                      log('[quota] killswitch refresh failed', {
                        ...errorSummary(error),
                        backedOff: quotaManager.isBackedOff(),
                      })
                    }
                  }
                  // Re-read after the eager refresh so the killswitch evaluates
                  // against fresh quota. The initial read above is null on the
                  // first request, before the refresh populates the cache.
                  mainQuota = routingMainQuotaEntry(
                    requestMainQuotaIdentity,
                    storage,
                  )?.quota
                }

                if (
                  isKillswitchEnabled(storage) &&
                  // No `mainQuota &&` guard: when main quota is unknown (eager
                  // refresh failed on the first request) killswitchPassesPolicy
                  // returns false under failClosedOnUnknownQuota, so the killswitch
                  // must still block / reroute instead of falling through to main.
                  // accountId stays undefined for main; the optional trailing
                  // modelId adds the per-model scoped check.
                  !killswitchPassesPolicy(
                    mainQuota,
                    storage,
                    undefined,
                    requestModelId,
                  )
                ) {
                  // Main is killswitch-killed. Decide where to route from the SAME
                  // set routing will actually use — usable fallbacks that also
                  // pass the killswitch policy. Deriving the 429 decision from this
                  // single source of truth means an account that passes the quota
                  // check but is dropped by routing (expired/un-refreshable token,
                  // refresh backoff, below routing threshold) cannot suppress the
                  // 429 and let the request fall through to the killed main. A
                  // non-replayable body cannot use a fallback at all, so it has no
                  // survivors by definition.
                  const canReplayToFallback = isReplayableRequest(
                    input,
                    init?.body,
                  )
                  const survivingFallbacks = canReplayToFallback
                    ? await getRoutableFallbackAccounts(storage, {
                        includeApiRoutes:
                          !sharedRoutingDecision &&
                          mainQuotaEntryIsFreshExhausted(auth.access),
                        modelId: requestModelId,
                        routing: requestRouting,
                      })
                    : []

                  if (survivingFallbacks.length > 0) {
                    log('[route] skipping main (killswitch), trying fallbacks')
                    const fallbackResponse = await tryUsableFallbackAccounts(
                      input,
                      init,
                      survivingFallbacks,
                      storage,
                      undefined,
                      requestRouting,
                      {
                        // Correct the sidebar's active account — the routing
                        // writeback above optimistically set it to 'main', which
                        // is wrong once the killswitch hands off to a fallback.
                        onSuccess: (account) =>
                          writeCurrentSidebarState(account.id, 'fallback'),
                        mainAccessToken: auth.access,
                        mainQuotaIdentity: requestMainQuotaIdentity,
                        laneStartRequest,
                      },
                    )
                    // The killswitch is a HARD block: it must never fall through to
                    // the killed main. tryUsableFallbackAccounts returns the last
                    // upstream error on exhaustion (returnLastOnExhausted defaults
                    // to true), so a transient fallback failure surfaces that real
                    // error rather than being retried on the killswitched main.
                    if (fallbackResponse) {
                      trace.done('return_killswitch_fallback', {
                        status: fallbackResponse.status,
                      })
                      return wrapResponse(fallbackResponse)
                    }
                  }
                  // Nowhere to route (no surviving fallback, or none produced a
                  // response): hard-block instead of using the killed main.
                  const kept = keptRefusalResponse()
                  if (kept) return kept
                  // Decide whether the block is scoped-driven (request's
                  // model matches a scoped window that is at/below the scoped
                  // threshold) vs a whole-account 5h/7d-driven block. A
                  // healthy model-specific window + 5h/7d breach is NOT scoped-driven.
                  const scoped = resolveScopedDrivenBlock({
                    mainQuota,
                    requestModelId,
                    storage,
                  })
                  const message = formatKillswitchBlockMessage({
                    ...(scoped.isScopedDriven && {
                      modelName: scoped.modelName,
                    }),
                  })
                  return quotaRefusal(
                    message,
                    scoped.isScopedDriven ? scoped.modelId : undefined,
                  )
                }

                const mainUsedUp = includedBlocker(
                  peekAccount('main'),
                  storage,
                  requestModelId,
                )
                // A usage check of this request can prove main used up too late
                // for the choice above.
                if (auth.modelDenied || mainUsedUp) {
                  const fallbackAccounts = replayableRequest
                    ? await getRoutableFallbackAccounts(storage, {
                        // Main no longer sends to be refused first, so the paid
                        // keys must be reachable here. Each still needs a usage
                        // check of its own.
                        includeApiRoutes:
                          !!mainUsedUp &&
                          !sharedRoutingDecision &&
                          mainQuotaEntryIsFreshExhausted(
                            auth.access,
                            requestMainQuotaIdentity,
                          ),
                        modelId: credentialModelId,
                        routing: requestRouting,
                      })
                    : []
                  const response = await tryUsableFallbackAccounts(
                    input,
                    init,
                    fallbackAccounts,
                    storage,
                    undefined,
                    requestRouting,
                    {
                      onSuccess: (account) =>
                        writeCurrentSidebarState(account.id, 'fallback'),
                      laneStartRequest,
                      mainAccessToken: auth.access,
                      mainQuotaIdentity: requestMainQuotaIdentity,
                    },
                  )
                  if (response) return wrapResponse(response)
                  const lastMainAttempt =
                    !mainUsedUp &&
                    getRoutingMode(storage) !== 'sticky-balanced' &&
                    quotaSnapshotModelScopeIsExhausted(
                      mainQuota,
                      credentialModelId,
                    ) &&
                    quotaSnapshotPassesPolicy(mainQuota, storage) &&
                    killswitchPassesPolicy(
                      mainQuota,
                      storage,
                      undefined,
                      credentialModelId,
                    )
                  if (!lastMainAttempt)
                    return (
                      keptRefusalResponse() ??
                      wrapResponse(await modelDeniedResponse())
                    )
                  return wrapResponse(
                    await sendWithAccessToken(
                      input,
                      init,
                      hostRequestId,
                      requestRouting.spentVaultRetries,
                      '',
                      refusalFallbackMode,
                      trace,
                      'main',
                      storage,
                      'main',
                      undefined,
                      laneStartRequest,
                      requestMainQuotaIdentity,
                    ),
                  )
                }
                const mainResponse = await sendWithAccessToken(
                  input,
                  init,
                  hostRequestId,
                  requestRouting.spentVaultRetries,
                  auth.access,
                  refusalFallbackMode,
                  trace,
                  'main',
                  storage,
                  'main',
                  undefined,
                  laneStartRequest,
                  requestMainQuotaIdentity,
                  requestMainScopedAttempt,
                )
                let fallbackServed = false
                const response = await tryFallbackAccounts(
                  input,
                  init,
                  mainResponse,
                  preselectedFallbackAccounts,
                  requestRouting,
                  storage,
                  auth.access,
                  (account) => {
                    fallbackServed = true
                    writeCurrentSidebarState(account.id, 'fallback')
                  },
                  requestModelId,
                  laneStartRequest,
                  requestMainQuotaIdentity,
                )
                if (!fallbackServed) writeCurrentSidebarState('main', 'main')

                trace.done('return_response', { status: response.status })
                return wrapResponse(response)
              },
            ),
          })
          return {
            ...authTransport,
            fetch: withSessionCacheReportHandoff(authTransport.fetch),
          }
        }

        return {}
      },
      // Hosted authority needs no enrollment token. The method itself checks
      // vault availability and the empty host slot before returning a marker.
      get methods() {
        return [
          ...(isVaultHosted() ||
          existsSync(getHostClaustrumEnrollmentPaths('opencode').tokenPath)
            ? [vaultLoginMethod]
            : []),
          {
            label: 'Claude Pro/Max',
            type: 'oauth',
            ...(claudePlanPrompt && { prompts: [claudePlanPrompt.prompt] }),
            authorize: async (inputs?: Record<string, string>) => {
              const choice = claudePlanPrompt
                ? readClaudePlanChoice(inputs)
                : 'sign-in'
              if (claudePlanPrompt && choice === 'api-key')
                return claudePlanPrompt.useApiKey(inputs)
              // Enrollment alone decides whether this host signs in locally;
              // check it before the browser sign-in starts. Saving the new
              // login is refused again by the native runtime if the host
              // enrolls while the user is signing in.
              if (
                (await readNativeEnrollmentMode('opencode', process.env)) !==
                'local'
              ) {
                throw new Error('Disconnect from the vault first.')
              }
              // Local sign-in saves into the migrated local account pool;
              // reading it refuses before the browser flow when offline
              // migration has not run.
              await nativeAccounts.read()
              if (process.env.OPENCODE_AUTH_CONTENT !== undefined) {
                throw new Error(
                  'Local login cannot be verified while OPENCODE_AUTH_CONTENT is set',
                )
              }
              const result = await authorizeImpl('max')
              return {
                url: result.url,
                // A host that can't show the prompt passes no answer. Its
                // sign-in goes on, with the warning first in the text it does
                // show.
                instructions: `${choice === undefined ? `${CLAUDE_PLAN_NOTICE}\n\n` : ''}Paste the authorization code here:`,
                method: 'code',
                callback: async (code: string) => {
                  const exchanged = await exchange(
                    code,
                    result.verifier,
                    result.redirectUri,
                    result.state,
                  )
                  if (exchanged.type === 'failed') return exchanged
                  assertNativeEnvironment()
                  await nativeAccounts.loginOAuth({
                    routeId: 'main',
                    replace: true,
                    credential: {
                      access: exchanged.access,
                      refresh: exchanged.refresh,
                      expires: exchanged.expires,
                    },
                  })
                  forgetRoundAccount('main')
                  const activation = custodyTombstoneOAuth('anthropic')
                  return {
                    type: 'success' as const,
                    access: activation.access,
                    refresh: activation.refresh,
                    expires: activation.expires,
                  }
                },
              }
            },
          },
          {
            label: 'Create an API Key',
            type: 'oauth',
            authorize: async () => {
              const result = await authorize('console')
              return {
                url: result.url,
                instructions: 'Paste the authorization code here:',
                method: 'code',
                callback: async (code: string) => {
                  const credentials = await exchange(
                    code,
                    result.verifier,
                    result.redirectUri,
                    result.state,
                  )
                  if (credentials.type === 'failed') return credentials
                  const apiKey = await fetchOAuth(
                    `https://api.anthropic.com/api/oauth/claude_cli/create_api_key`,
                    {
                      method: 'POST',
                      headers: {
                        'Content-Type': 'application/json',
                        authorization: `Bearer ${credentials.access}`,
                      },
                    },
                  ).then((r) => r.json() as Promise<{ raw_key: string }>)
                  return { type: 'success' as const, key: apiKey.raw_key }
                },
              }
            },
          },
          {
            provider: 'anthropic',
            label: API_KEY_METHOD_LABEL,
            type: 'api',
          },
        ]
      },
    },
    dispose,
    // biome-ignore lint/suspicious/noExplicitAny: Plugin type doesn't include undocumented auth/hooks
  } as any
  const restoredCacheKeep = cacheKeepRestart.restore()
  pluginTestHandles?.set(plugin, {
    async drainDispatchWork() {
      await restoredCacheKeep
      await drainDispatchWork()
    },
    drainSidebarRouteWrites,
    primeManager,
    quotaManager,
    cacheKeepManager,
    messageThreads,
    nativeAccounts,
    resolveMainQuotaIdentity: resolveMainQuotaAccountIdentity,
    resolveSidebarQuotaAccess,
    refreshSidebarQuota,
    fallbackRefreshReady,
    get scopedRuntime() {
      return getOpenCodeScopedRuntime(accountStoragePath, ctx.directory)
    },
    notificationMessageIdBeforeAssistant,
    trackDesktopNoticeMessageId,
    isDesktopNoticeMessage,
  })
  return plugin
}

export const AnthropicAuthPlugin: Plugin = anthropicAuthPlugin

import {
  mergeNativeSettingsSection,
  nativeCacheKeepAlways,
  nativeSettingsRecord as plainSettingsSection,
} from '@cortexkit/anthropic-auth-core'
