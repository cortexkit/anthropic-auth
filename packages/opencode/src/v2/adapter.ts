// OpenCode sends the requests; this adapter supplies account credentials,
// Claude Code request transforms and response classification to common-auth's
// transport hooks. The injected source uses Core's account and policy services.
// Each response keeps the credential version and account of its own request,
// including HTTP relay responses. Message-thread recovery and Core's client
// refusal fallback can make an extra send within the same host request.

import { createHash, randomUUID } from 'node:crypto'
import {
  type AnthropicBillingRequest,
  AnthropicOAuthOriginError,
  type AnthropicStreamTimingOptions,
  apiKeyRequestBetas,
  applyClaudeGatewayHeaders,
  applyCustomHeaders,
  assertHostAuthorityStable,
  assertNotCustodyTombstone,
  type CacheChain,
  type CacheDiagnosticsRequestContext,
  type CacheKeepRealTurn,
  CatalogTrustRefusal,
  type ClaudeCodeIdentity,
  type ClaudeGateway,
  catalogTrustRefusalResponse,
  classifyGzipRejection,
  claudeGatewayHeaderValues,
  claudeGatewayModelUrl,
  copyStreamResponseTiming,
  createAnthropicBillingObserver,
  createDumpResponseObserver,
  createProviderErrorRedactor,
  createProviderErrorResponseScope,
  createRefusalBillingFacts,
  createSseFramer,
  currentCacheKeepRealTurn,
  DEFAULT_REFUSAL_FALLBACK_MODE,
  type DumpHandle,
  type DumpTag,
  decideRequestGzip,
  decodeSseFrame,
  dispatchRefusalFallback,
  dumpDirectRequest,
  dumpRelayRequest,
  dumpResponseArtifact,
  encodeGzipRequestBody,
  getCacheDiagnosticsBetas,
  getRequestGzipLatch,
  getRequestGzipLatchPath,
  guardAnthropicStreamResponse,
  hasCacheDiagnosticsBeta,
  hasFallbackCreditInRequest,
  type IncompleteStreamDiagnostics,
  isDumpEnabled as isDumpEnabledCore,
  isNativeTransientAccountError,
  isTerminatedSseFrame,
  joinRefusalFallbackStream,
  type MessageThreadRequest,
  MessageThreadTracker,
  messageThreadCacheChain,
  observeAnthropicBillingResponse,
  type ProviderErrorRedactor,
  type ProviderErrorResponseScope,
  type ProviderResponseMode,
  parseSseFrame,
  prepareMessageThreadRequest,
  protectFallbackCreditResponse,
  RELAY_PROXY_REFUSAL,
  type RefusalFallbackCacheKeepTemplate,
  type RefusalFallbackDispatchOptions,
  type RefusalFallbackMode,
  type RefusalFallbackRoundEngine,
  type RefusalFallbackRoundInput,
  type RefusalFallbackStreamOptions,
  type RequestGzipLatch,
  raceWithSignal,
  relayProxyApplies,
  remapModelId,
  reportAnthropicBillingFailure,
  requestCacheLifetimeMs,
  requestShortestCacheLifetimeMs,
  requestSignal,
  requireCatalogTrust,
  resolveClaudeModelCapabilities,
  resolveNativePoolPaths,
  rewriteApiKeyRequestBody,
  runWithRequestSignal,
  SERVER_SIDE_FALLBACK_BETA,
  sameAccount,
  sanitizeClaudeCodeRequestBody,
  sendWithRequestGzip,
  setDumpEnabled as setDumpEnabledCore,
  shouldEmit,
  signRequestBody,
  stateLayoutOfPaths,
  stateRefusalCause,
  stateRefusalPublicMessage,
  summarizeCacheTtl,
  TrailingAssistantHistoryError,
  withCatalogTrustRefusal,
  withoutFallbackCredit,
} from '@cortexkit/anthropic-auth-core'
import type {
  AccountHeadersResult,
  AccountRequest,
  Attempt,
  AttemptOutcome,
  ChooseAccountInput,
  ChooseAccountResult,
  EventVerdict,
  HeaderEdits,
  HostError,
  LimitSignal,
  OpenCode2AuthAdapter,
  RequestScope,
  SameAccountRetryInput,
  SameAccountRetryResult,
  Transport,
} from '@cortexkit/common-auth/opencode2'
import { findNodeAtLocation, type ParseError, parseTree } from 'jsonc-parser'
import { BILLING_LINEAGE_REQUEST_HEADER } from '../billing-lineage'
import {
  EFFORT_PLAN_REQUEST_HEADER,
  EffortMarkerCorrelationError,
} from '../effort-history'
import {
  LANE_START_EMPTY_REPLY_TEXT,
  LANE_START_REQUEST_HEADER,
} from '../lane-start'
import { requireOAuthDestination } from '../oauth-destination'
import { isAuxiliaryAgent, isMainAnthropicStep } from '../request-class'
import {
  createStrippedStream,
  NON_STREAMING_DIAGNOSTICS_MAX_BYTES,
  observeCompletedCacheReply,
  rewriteLaneStartResponse,
  rewriteRequestBody,
  rewriteUrl,
  setOAuthHeaders,
} from '../transform'

/** The provider OpenCode 2 serves Claude under. */
export const ANTHROPIC_PROVIDER_ID = 'anthropic'

/**
 * The request header the installer marks a send with. The installer removes
 * it itself; it is listed here so that no copy of it can ever reach the wire
 * through this adapter either. Kept as a literal because the adapter imports
 * nothing from common-auth at runtime.
 */
const INSTALLER_ATTEMPT_HEADER = 'x-common-auth-attempt'

/**
 * Plugin-internal request headers that correlate a request with this
 * plugin's own state. They are meaningful only inside the plugin and are
 * removed before the request goes upstream, on both routes.
 */
export const INTERNAL_REQUEST_HEADERS: readonly string[] = [
  'x-session-affinity',
  'x-opencode-session',
  'x-parent-session-id',
  EFFORT_PLAN_REQUEST_HEADER,
  BILLING_LINEAGE_REQUEST_HEADER,
  LANE_START_REQUEST_HEADER,
  INSTALLER_ATTEMPT_HEADER,
]

/** Headers that carry a credential; on the OAuth route only the adapter sets them. */
const CREDENTIAL_HEADERS = new Set(['authorization', 'x-api-key'])

/** Fixed error label for a dump whose send never reached Anthropic. */
const DUMP_PHYSICAL_SEND_FAILED = 'physical send before a response'

/**
 * Fixed text of the refusal raised when the source has no credential for a
 * send. It names no account, route or vault, because the host shows and logs
 * it.
 */
export const NO_ACCOUNT_REFUSAL =
  'Claude pool login is selected but no native account is usable. Complete offline migration or repair the pool and its quota policy before retrying.'

/**
 * Most sends whose credential may wait between `accountHeaders` and
 * `rewriteRequest` at once. Matches the installer's own default record bound;
 * the oldest is dropped first, and a send whose entry was dropped is refused
 * rather than sent without it.
 */
export const DEFAULT_MAX_PENDING_SENDS = 512

/**
 * How long `onAttemptEnd` waits for the source to finish recording how a send
 * ended. After that the adapter returns and logs a warning; the source's own
 * work is not cancelled.
 */
export const DEFAULT_ATTEMPT_END_TIMEOUT_MS = 5_000

/** Longest provider error text kept in an attempt's failure message. */
const MAX_STREAM_ERROR_MESSAGE = 500

/** The error `type` values Anthropic documents for its API errors. */
const ANTHROPIC_ERROR_TYPES: ReadonlySet<string> = new Set([
  'invalid_request_error',
  'authentication_error',
  'billing_error',
  'permission_error',
  'not_found_error',
  'request_too_large',
  'rate_limit_error',
  'timeout_error',
  'api_error',
  'overloaded_error',
])

const safeHostError = (
  error: HostError,
  message = 'provider request failed',
): HostError => ({
  type: ANTHROPIC_ERROR_TYPES.has(error.type) ? error.type : 'provider_error',
  message,
  ...(error.status !== undefined ? { status: error.status } : {}),
})

/** Which kind of credential one send goes out with. */
export type NativeAnthropicRoute = 'oauth' | 'api'

/**
 * Where one send goes: directly to Anthropic, or through the selected HTTP
 * relay. A selected WebSocket relay appears here only so the adapter can
 * refuse it before anything is sent. No local proxy transport is used.
 */
export type NativeAnthropicDispatch =
  | { readonly kind: 'direct' }
  | {
      readonly kind: 'http-relay'
      readonly url: string
      readonly token: string
    }
  | { readonly kind: 'websocket-relay' }

/**
 * What the source authorizes for one send. `provenance` is the source's own
 * record of the account and credential version that serve it (a local slot,
 * a vault receipt with its version, an API key row). The adapter hands it back
 * unchanged with every response, error and end of that send, so the source
 * can tie a 401 or a quota reading to the exact account and version served.
 */
export type NativeAnthropicAuthorization<P> =
  | {
      readonly route: 'oauth'
      readonly accessToken: string
      /** Stable credential row identity, unchanged by token refresh and changed by login replacement. */
      readonly credentialId: string
      /** The Claude Code identity of the account, when the source knows it. */
      readonly identity?: ClaudeCodeIdentity
      /** The raw assertion, separate from the roster identity, for a vault send. */
      readonly assertedAccountIdentity?: string
      readonly signIn?: AnthropicBillingRequest['signIn']
      /** Repeating a warm-up or a post-401 send must not wait on vault refresh failures. */
      readonly skipVaultRefreshRetry?: boolean
      /** Additional OAuth request headers; authorization and x-api-key edits are ignored so they cannot replace the authorized bearer. */
      readonly headers?: HeaderEdits
      readonly provenance: P
      readonly dispatch?: NativeAnthropicDispatch
      /**
       * The user's gateway from their own settings file, read once when this
       * send was authorized. A model request goes there directly instead of
       * api.anthropic.com, whatever `dispatch` says; any other request uses
       * `dispatch`.
       */
      readonly gateway?: ClaudeGateway
    }
  | {
      readonly route: 'api'
      /**
       * API-route authentication headers must set authorization or x-api-key.
       */
      readonly headers: HeaderEdits
      /** The URL the send goes to instead of the host's, for this account. */
      readonly baseURL?: string
      readonly provenance: P
      readonly dispatch?: NativeAnthropicDispatch
    }

/**
 * Correlation metadata carried by common-auth's request hooks for one send.
 * It contains neither credentials nor request body content.
 */
export interface NativeAnthropicAttemptData<P> {
  readonly route: NativeAnthropicRoute
  readonly provenance: P
  readonly dispatch: 'direct' | 'http-relay'
}

/**
 * One send, as the source's response, error and end callbacks receive it:
 * the host's request scope, the attempt, and what the source authorized.
 */
type HookSignal = { readonly signal?: AbortSignal }

export interface NativeAnthropicSendScope<P = unknown>
  extends RequestScope,
    HookSignal {
  /** The synthetic lane start is identified by its internal request header. */
  readonly laneStart?: boolean
  /**
   * The installer's id for the logical request: its first send and the host's
   * retries of it share one id.
   */
  readonly hostRequestId?: string
  /** An extra send reuses the account's credential binding without waiting for quota. */
  readonly extraSend?: {
    readonly kind: 'refusal' | 'thread' | 'source-resend'
    readonly credentialId: string
    readonly skipVaultRefreshRetry?: boolean
    /**
     * The host attempt making the extra send. A routing hold that attempt
     * claimed admits its requested-model resend after a fallback target's 400.
     */
    readonly attemptId?: string
    /** The authorization whose login this physical resend repeats. */
    readonly resendOf?: P
  }
}

export interface NativeAnthropicAttemptContext<P>
  extends AccountRequest,
    NativeAnthropicSendScope {
  readonly attemptId: string
  readonly transport: Transport | undefined
  readonly route: NativeAnthropicRoute
  readonly provenance: P
  readonly dispatch: 'direct' | 'http-relay'
}

/**
 * The physical request behind a response, and when that response was seen.
 * One host attempt can send more than once (a thread recovery or a refusal
 * fallback), so this describes the latest send, not the attempt.
 */
export interface NativeAnthropicObservedSend {
  readonly physicalSend?: {
    /** When the request left, or was handed to the host to send. */
    readonly startedAtMs: number
    /** The model in the body that was sent. */
    readonly modelID: string
  }
  readonly observedAtMs?: number
}

/** Non-nullable options accepted by rewriteRequestBody. */
type RewriteBodyOptions = NonNullable<Parameters<typeof rewriteRequestBody>[1]>

/**
 * The source supplies billing, effort, cache, fast-mode, safety and diagnostic
 * inputs. The adapter owns identity/session correlation, final signing and
 * the tool-name callback that binds response names to this send.
 */
export type NativeAnthropicBodyOptions = Omit<
  RewriteBodyOptions,
  | 'identity'
  | 'sessionId'
  | 'modelId'
  | 'isOAuth'
  | 'onToolNameMap'
  | 'deferSigning'
> & {
  readonly cacheDiagnosticsPreviousMessageReceivedAt?: number
  readonly refusalFallbackMode?: RefusalFallbackMode
}

type StrippedStreamOptions = NonNullable<
  Parameters<typeof createStrippedStream>[1]
>

/**
 * The response observers a source may attach to an OAuth response. Content
 * filter recovery and relay error hooks are left out on purpose: they exist
 * to send the request again, and this adapter never sends.
 */
export type NativeAnthropicResponseOptions = Pick<
  StrippedStreamOptions,
  | 'perf'
  | 'onComplete'
  | 'serverSideFallbackModel'
  | 'serverSideFallbackSent'
  | 'onServerSideFallbackOutcome'
  | 'onMessageStart'
  | 'onMessageDelta'
  | 'onMessageResponse'
  | 'onStreamEnd'
  | 'laneStart'
  | 'laneStartEmptyReplyText'
>

/** What `requestOptions` receives for an OAuth send, before its body is rewritten. */
export interface NativeAnthropicRequestContext<P>
  extends NativeAnthropicAttemptContext<P> {
  readonly route: 'oauth'
  /**
   * This plugin's own correlation headers found on the request (lower-case
   * names, such as the effort plan or billing lineage id), already removed
   * from it. The adapter does not interpret them; the source looks them up
   * in its own trackers.
   */
  readonly correlation: Readonly<Record<string, string>>
}

/**
 * What the source's response callbacks receive: the send, plus the HTTP
 * status of its response, before the body is read.
 */
export interface NativeAnthropicResponseContext<P>
  extends NativeAnthropicAttemptContext<P> {
  readonly status: number
  readonly cacheDiagnostics?: CacheDiagnosticsSend
  readonly hasJoinedRefusalRetry?: () => boolean
  /** Model of the OAuth request as sent, only when its body enabled fallback. */
  readonly serverSideFallbackModel?: string
}

type CacheDiagnosticsSend = Omit<
  CacheDiagnosticsRequestContext,
  'sessionId' | 'isSubagent'
> & {
  betaInfo: Promise<
    Awaited<ReturnType<typeof getCacheDiagnosticsBetas>> | undefined
  >
  requestedModel?: string
}

/** An `error` event inside a streamed response. */
export interface NativeAnthropicStreamErrorContext<P>
  extends NativeAnthropicAttemptContext<P>,
    NativeAnthropicObservedSend {
  /** The provider's `error.type`, such as `overloaded_error`. */
  readonly errorType: string | undefined
  readonly message: string | undefined
}

/**
 * How a send ended. `localRefusal` is set when the adapter refused the
 * request itself before anything was sent (a malformed history, say); a
 * provider 400 never carries it.
 */
export interface NativeAnthropicAttemptOutcome extends AttemptOutcome {
  readonly localRefusal?: { readonly check: string }
  /** A successful paid send delivered an Anthropic message stop. */
  readonly replyCompleted?: boolean
}

/**
 * `pinnedAccountId` names the login that showed the first part of a cut reply
 * that this request asks for again; any other login's answer ends the turn. It
 * is missing once that login has answered with a limit marked `exhausted`.
 * common-auth sets it from 0.78.0 on.
 */
export type AccountChoiceInput = ChooseAccountInput & {
  readonly pinnedAccountId?: string
  readonly firstChoiceAt?: number
}

type DropChoiceInput = AccountRequest &
  HookSignal &
  Pick<ChooseAccountInput, 'choiceId'>

/**
 * The Core-owned source of accounts and policy. Every member is a function
 * property, so under `strictFunctionTypes` a callback that accepts less than
 * the adapter passes it is rejected at compile time.
 */
export interface NativeAnthropicSource<Q, P> {
  readonly beginRealTurn?: (
    scope: RequestScope,
    deferPersistence?: boolean,
  ) => (CacheKeepRealTurn & { confirmPersistence?: () => void }) | undefined
  readonly billingRequest?: (
    input: NativeAnthropicAttemptContext<P>,
  ) => AnthropicBillingRequest | undefined
  /**
   * Picks the account for one request. A capable HTTP host can receive a local
   * quota reply; in the retry hook a directive can change the host's decision.
   * A source can explain an undefined choice with a fixed local message.
   */
  readonly chooseAccount: (
    input: AccountChoiceInput,
    hostRequestId?: string,
    canAnswerLocalLimit?: boolean,
    explainNoAccount?: (message: string) => void,
  ) => Promise<ChooseAccountResult> | ChooseAccountResult
  /** Discards one queued choice that the installer will not authorize. */
  readonly dropChoice?: (input: DropChoiceInput) => Promise<void> | void
  /** Retries a prepared credential or switches relay to direct on the same account. */
  readonly retrySameAccount?: (
    input: SameAccountRetryInput,
  ) =>
    | Promise<SameAccountRetryResult | undefined>
    | SameAccountRetryResult
    | undefined
  /**
   * Discards the retry `retrySameAccount` prepared (the newer credential or
   * the switch from relay to direct) when the host decides not to send it.
   */
  readonly dropSameAccountRetry?: (
    input: SameAccountRetryInput & SameAccountRetryResult,
  ) => Promise<void> | void
  /**
   * The credential for one send with the chosen account; `undefined` refuses
   * the request before anything is sent.
   */
  readonly authorizeAccount: (
    scope: NativeAnthropicSendScope<P>,
    accountId: string,
  ) =>
    | Promise<NativeAnthropicAuthorization<P> | undefined>
    | NativeAnthropicAuthorization<P>
    | undefined
  /** Body rewrite options for an OAuth send. */
  readonly requestOptions?: (
    input: NativeAnthropicRequestContext<P>,
  ) => Promise<NativeAnthropicBodyOptions> | NativeAnthropicBodyOptions
  /** Rechecks policy after asynchronous rewriting, immediately before dispatch. */
  readonly admitRequest?: (
    input: NativeAnthropicAttemptContext<P>,
  ) => Promise<void> | void
  /** Rechecks a synthetic send against refusals observed during preparation. */
  readonly assertBackgroundHandoff?: (provenance: P) => void
  /**
   * Called once an admitted send is handed to the host and can no longer be
   * prepared again. One-use admission granted for the send is spent here, not
   * at `admitRequest`, which runs again if preparation has to start over.
   */
  readonly commitRequest?: (input: NativeAnthropicAttemptContext<P>) => void
  /** Memory-only check; dispatch still authorizes and admits against current policy. */
  readonly isRefusalFallbackCurrent?: (
    input: NativeAnthropicAttemptContext<P> & {
      readonly credentialId: string
      readonly baseUrl: string
      readonly url: string
      readonly ignoreMode?: boolean
    },
  ) => boolean
  /** A relayed origin can only spend its one-use credit on an allowed direct send. */
  readonly allowsDirectRefusalRetry?: (
    input: NativeAnthropicAttemptContext<P>,
  ) => boolean | Promise<boolean>
  readonly onCompletedFallbackRequest?: (
    input: Parameters<
      NonNullable<NativeAnthropicSource<Q, P>['onRequestPrepared']>
    >[0] & {
      readonly usage: Record<string, unknown>
      readonly acceptedAt: number
      readonly isFresh: () => boolean
    },
  ) => Promise<void> | void
  /** Register the live cache attempt and, unless deferred, prepare its warm template. */
  readonly onRequestPrepared?: (
    input: NativeAnthropicAttemptContext<P> & {
      readonly url: string
      readonly bodyText: string
      /** `bodyText` as already parsed. Read-only: the adapter still uses it. */
      readonly body?: Readonly<Record<string, unknown>>
      readonly deferCacheTemplate?: boolean
    },
  ) => Promise<void> | void
  readonly onFinalRequestPrepared?: (input: {
    attemptId: string
    requestId: string | undefined
    bodyText: string
    ttlMs: number
  }) => void
  readonly onResponseHandedToHost?: (
    request: Request,
    accepted: { at: number } | undefined,
  ) => void
  /** Response observers for an OAuth response. */
  readonly responseOptions?: (
    input: NativeAnthropicResponseContext<P>,
  ) => NativeAnthropicResponseOptions | undefined
  /** Manual quota refusal only when the exhausted pool cannot hold another retry. */
  readonly quotaStopMessage?: (
    input: NativeAnthropicResponseContext<P> & { readonly hostAttempt: number },
  ) => Promise<string | undefined> | string | undefined
  /** Quota carried by the upstream response headers, read once per response. */
  readonly quotaFromHeaders?: (
    headers: Headers,
    input: NativeAnthropicResponseContext<P> &
      NativeAnthropicObservedSend & {
        /** Background cache requests harvest quota without reporting turn routing. */
        readonly reportRouting?: boolean
      },
  ) => Q | undefined
  /**
   * Classifies an error response before its body streams. `body()` reads a
   * copy, so the host still receives the body.
   */
  readonly limitFromResponse?: (
    input: NativeAnthropicResponseContext<P> & {
      readonly headers: Headers
      readonly body: () => Promise<string>
    },
  ) => Promise<LimitSignal | undefined> | LimitSignal | undefined
  /** Classifies a relay-local failure, never an Anthropic credential failure. */
  readonly limitFromRelayFailure?: (
    input: NativeAnthropicResponseContext<P>,
  ) => Promise<LimitSignal | undefined> | LimitSignal | undefined
  /** Classifies an `error` event inside a streamed response. */
  readonly limitFromStreamError?: (
    input: NativeAnthropicStreamErrorContext<P>,
  ) => LimitSignal | undefined
  /**
   * Classifies the error the host hands the retry hook. Never asked about a
   * send the adapter refused locally.
   */
  readonly limitFromHostError?: (
    error: HostError,
    input: NativeAnthropicAttemptContext<P>,
  ) => LimitSignal | undefined
  /**
   * How a send ended, with the provenance of the credential it used, so a
   * 401 can be reported against the exact vault receipt version served.
   */
  readonly onAttemptEnd?: (
    input: NativeAnthropicAttemptContext<P>,
    outcome: NativeAnthropicAttemptOutcome,
  ) => Promise<void> | void
  readonly onResendStreamEnd?: (
    input: NativeAnthropicAttemptContext<P>,
    rateLimited: boolean,
  ) => void
  /**
   * Whether request dumps are enabled in the current custody mode's settings.
   * The adapter consults this before writing any dump, so a stale global flag
   * from another host mode never decides. Sources backed by the native runtime
   * read `dump.enabled` from the current snapshot; synthetic test sources may
   * omit it, in which case the adapter falls back to the Core global flag.
   */
  readonly isDumpEnabled?: (signal?: AbortSignal) => Promise<boolean> | boolean
  /**
   * Called by the adapter's `forgetSession`; drops whatever the source keeps
   * for the session.
   */
  readonly forgetSession?: (sessionID: string) => void
  /** Drop the retry budget when the host finishes the user turn, not an HTTP attempt. */
  readonly forgetTurn?: (sessionID: string) => void
  /**
   * The host will not send this request again: its last attempt ended with
   * no retry scheduled, a new request took its place, or the run that owned
   * it stopped. Drops what only its retries could use (removed logins and a
   * routing hold).
   */
  readonly endRequest?: (sessionID: string, hostRequestId: string) => void
}

export interface NativeAnthropicAdapterLogger {
  warn(message: string, data?: Record<string, unknown>): void
  debug?(message: string, data?: Record<string, unknown>): void
}

export interface NativeAnthropicAdapterDeps<Q, P> {
  readonly source: NativeAnthropicSource<Q, P>
  readonly rounds?: RefusalFallbackRoundEngine
  readonly takeRoundThreadReset?: (sessionID: string) => boolean
  readonly roundPolicy?: (
    input: NativeAnthropicAttemptContext<P> & {
      baseUrl: string
    },
  ) => {
    targetAllowed: (model: string) => boolean
    cacheRoute?: NonNullable<RefusalFallbackRoundInput['oauth']>['cache']
    onRoundActivity?: () => void
  }
  readonly onRoundCacheTemplate?: (
    input: NativeAnthropicAttemptContext<P> & {
      url: string
      headers: Headers
      signal: AbortSignal
      template: RefusalFallbackCacheKeepTemplate
      isCurrent: () => boolean
    },
  ) => void | Promise<void>
  /** A warm replays the source-shaped headers that its live request used. */
  readonly cacheKeepHeaders?: Headers
  readonly log?: NativeAnthropicAdapterLogger
  /** Maximum number of authorized sends waiting for their request rewrite. */
  readonly maxPendingSends?: number
  /**
   * How long `onAttemptEnd` waits for the source to record how a send
   * ended; the source's work is not cancelled.
   */
  readonly attemptEndTimeoutMs?: number
  /**
   * Remembers a rejected gzipped body. Defaults to the latch in the state
   * layout OpenCode chose at host startup.
   */
  readonly requestGzipLatch?: RequestGzipLatch
  readonly fetch?: typeof fetch
  /** Receipt clock; production uses epoch milliseconds from Date.now. */
  readonly now?: () => number
}

export interface NativeAnthropicAdapter<Q, P> {
  preservesCacheTemplate(data: NativeAnthropicAttemptData<P>): boolean
  /** Bind the installer's host retry count to this physical send, never its session. */
  bindHostAttempt(
    attempt: Attempt<NativeAnthropicAttemptData<P>>,
    hostAttempt: number,
    hostRequestId?: string,
  ): void
  /** Drop the pending quota-stop message if the send ends before its response body is rewritten. */
  discardQuotaStopMessage(data: NativeAnthropicAttemptData<P>): void
  /** Background drivers can refuse a rewritten request before their final dispatch. */
  discardUnsentBilling(data: NativeAnthropicAttemptData<P>): void
  /** Receipt time of this adapter's final verified upstream OAuth 2xx response. */
  acceptedResponse(response: Response): { at: number } | undefined
  readonly adapter: OpenCode2AuthAdapter<
    Q,
    NativeAnthropicAttemptData<P>,
    ChooseAccountResult
  > & {
    readonly chooseAccount: (
      input: AccountChoiceInput,
      hostRequestId?: string,
      canAnswerLocalLimit?: boolean,
    ) => Promise<ChooseAccountResult>
    readonly accountHeaders: (
      request: AccountRequest & HookSignal,
      hostRequestId?: string,
    ) => Promise<AccountHeadersResult<NativeAnthropicAttemptData<P>>>
    readonly dropChoice: (input: DropChoiceInput) => Promise<void> | void
  }
  /**
   * Drops the session's authorized sends that have not been rewritten yet,
   * revokes its choices, authorizations and rewrites still in progress so
   * none of them can return, and calls the source's `forgetSession`.
   */
  forgetSession(sessionID: string): void
  /** Revokes all pending work. Later calls refuse without invoking the source. */
  dispose(): void
  /** Number of sends authorized and not yet rewritten or ended. */
  readonly pendingSendCount: number
  /** Number of OAuth access tokens held for sends not yet rewritten. */
  readonly heldCredentialCount: number
  /**
   * Number of sends whose credentials are still held to scrub their errors:
   * kept until the send ends cleanly, the retry hook has classified its
   * failure, its session is forgotten, or maxPendingSends evicts the oldest.
   */
  readonly heldRedactorCount: number
  /** Number of choices, authorizations and rewrites still in progress. */
  readonly operationsInProgress: number
}

/**
 * The request was refused before anything was sent because the source had
 * no credential for it. Never retried on the host's own credential.
 */
export class NativeAnthropicNoAccountError extends Error {
  readonly kind = 'no-account'
  readonly providerID = ANTHROPIC_PROVIDER_ID

  constructor(
    readonly sessionID: string,
    readonly requestKind: string,
    message = NO_ACCOUNT_REFUSAL,
  ) {
    super(message)
    this.name = 'NativeAnthropicNoAccountError'
  }
}

/**
 * The request was refused because its session was forgotten while the
 * account choice, authorization or request rewrite for it was still in
 * progress. Nothing from that work is returned or kept, and nothing is sent.
 */
export class NativeAnthropicRevokedError extends Error {
  readonly kind = 'session-forgotten'
  readonly providerID = ANTHROPIC_PROVIDER_ID

  constructor(
    readonly sessionID: string,
    readonly requestKind: string,
  ) {
    super('request refused: its session was closed while it was being prepared')
    this.name = 'NativeAnthropicRevokedError'
  }
}

/** OpenCode 2's HTTP model driver cannot speak the relay's binary WebSocket protocol. */
export class NativeAnthropicTransportRefusal extends Error {
  readonly kind = 'unsupported-transport'
  readonly providerID = ANTHROPIC_PROVIDER_ID

  constructor() {
    super(
      'request refused: WebSocket relay is not supported on OpenCode 2; select HTTP relay or direct transport',
    )
    this.name = 'NativeAnthropicTransportRefusal'
  }
}

/**
 * The request was refused with a local 400 because it can never succeed as
 * written: its history ends on a meaningful assistant turn, an effort marker
 * in it cannot be matched to the session's effort plan, or it is an OAuth
 * request whose URL is not Anthropic's API server. Nothing was
 * sent, and another account cannot help, so the adapter never reports it as
 * an account limit. The message and `check` describe only the shape of the
 * problem, never conversation content.
 */
export class NativeAnthropicLocalRefusal extends Error {
  readonly kind = 'local-invalid-request'
  readonly status = 400
  readonly check: string

  constructor(
    cause:
      | TrailingAssistantHistoryError
      | EffortMarkerCorrelationError
      | AnthropicOAuthOriginError,
  ) {
    super(cause.message, { cause })
    this.name = 'NativeAnthropicLocalRefusal'
    this.check = cause.check
  }
}

/**
 * The request was refused because a newer anthropic-auth version moved the
 * account state files this process uses, or because this process could not
 * record its use of a folder it may only use once recorded. Nothing was
 * sent. The message is Core's fixed text and names no path; the plugin log
 * names the folders.
 */
export class NativeAnthropicStateRefusal extends Error {
  readonly kind = 'state-relocated'
  readonly providerID = ANTHROPIC_PROVIDER_ID

  constructor(cause: NonNullable<ReturnType<typeof stateRefusalCause>>) {
    // A layout refusal's own message names files; show its fixed text.
    super(stateRefusalPublicMessage(cause) ?? cause.message, { cause })
    this.name = 'NativeAnthropicStateRefusal'
  }
}

/** The refusal behind `error` as the adapter reports it, if there is one. */
export function stateRefusalFrom(error: unknown) {
  const cause = stateRefusalCause(error)
  return cause ? new NativeAnthropicStateRefusal(cause) : undefined
}

/**
 * What the adapter keeps for one authorized send until its request is
 * rewritten: the OAuth access token and identity, or the API base URL.
 */
interface PendingSend {
  readonly sessionID: string
  readonly oauth?: {
    readonly accessToken: string
    readonly credentialId: string
    readonly identity?: ClaudeCodeIdentity
    readonly assertedAccountIdentity?: string
    readonly signIn?: AnthropicBillingRequest['signIn']
  }
  readonly baseURL?: string
  readonly dispatch?: NativeAnthropicDispatch
  readonly apiHeaders?: HeaderEdits
  readonly oauthHeaders?: HeaderEdits
  readonly skipVaultRefreshRetry?: boolean
  readonly gateway?: ClaudeGateway
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function isRecoveryTransportFailure(error: unknown): boolean {
  const seen = new Set<unknown>()
  while (isRecord(error) && !seen.has(error)) {
    seen.add(error)
    if (error.name === 'AbortError') return false
    if (
      (typeof error.code === 'string' &&
        /^(?:ConnectionRefused|ConnectionClosed|FailedToOpenSocket|EAI_AGAIN|ECONNABORTED|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EPIPE|ETIMEDOUT|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/.test(
          error.code,
        )) ||
      error.name === 'TimeoutError' ||
      (error.name === 'TypeError' &&
        typeof error.message === 'string' &&
        /fetch failed|Failed to fetch|Load failed|NetworkError|ECONNRESET|socket connection was closed unexpectedly/i.test(
          error.message,
        ))
    )
      return true
    error = error.cause
  }
  return false
}

function inspectableThreadError(
  response: Response,
  signal?: AbortSignal,
): Response {
  if ((response.status !== 400 && response.status !== 404) || !response.body)
    return response
  // Bun 1.3 can drain a cached native response body when both the thread and
  // gzip inspectors clone it. Own a JavaScript stream before those reads so
  // later error redaction receives all bytes.
  return new Response(
    response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
      signal,
    }),
    response,
  )
}

// Request.text() and Response.text() do not cancel a stalled body reader.
async function readBodyText(
  message: Pick<Request, 'body' | 'text'>,
  signal?: AbortSignal,
) {
  if (!signal || !message.body) return message.text()
  signal.throwIfAborted()
  const reader = message.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (true) {
      const { done, value } = await raceWithSignal(signal, () => reader.read())
      if (done) return text + decoder.decode()
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    // Cancelling one clone branch can wait for the other branch to finish.
    if (signal.aborted) void reader.cancel(signal.reason).catch(() => {})
    reader.releaseLock()
  }
}

function combinedSignal(signal?: AbortSignal, other?: AbortSignal | null) {
  return signal && other && signal !== other
    ? AbortSignal.any([signal, other])
    : (signal ?? other ?? undefined)
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Observe a reply passed through without retrying or changing its bytes. */
function observeUnjoinedReply(
  response: Response,
  settle: (() => void) | undefined,
  paidJson?: (completed: boolean) => void,
  resendAccepted?: (rateLimited: boolean) => void,
): Response {
  if (
    !response.body ||
    (paidJson || resendAccepted
      ? !response.ok
      : !settle || response.status !== 200)
  ) {
    paidJson?.(false)
    resendAccepted?.(false)
    return response
  }
  const contentType = response.headers.get('content-type') ?? ''
  const json =
    !!paidJson ||
    (/\bjson\b/i.test(contentType) && !/text\/event-stream/i.test(contentType))
  const framer = json ? undefined : createSseFramer()
  const decoder = json ? new TextDecoder() : undefined
  let text = ''
  let bytes = 0
  let streamStart = true
  let started = false
  let hasStopReason = false
  let observing = true
  let completed = false
  let rateLimited = false
  const inspectFrame = (frame: Uint8Array) => {
    const { event, data } = parseSseFrame(
      decodeSseFrame(frame, { streamStart }),
    )
    streamStart = false
    if (
      resendAccepted &&
      data &&
      (event === 'error' || data.includes('rate_limit_error'))
    ) {
      const payload = parseJson(data)
      if (
        isRecord(payload) &&
        isRecord(payload.error) &&
        payload.error.type === 'rate_limit_error'
      )
        rateLimited = true
    }
    if (event === 'error') observing = false
    if (!observing || !data || data === '[DONE]') return
    const payload = parseJson(data)
    if (!isRecord(payload) || payload.type === 'error') observing = false
    else if (payload.type === 'message_start') {
      started = true
      hasStopReason = false
    } else if (payload.type === 'message_delta' && started) {
      const reason = isRecord(payload.delta) && payload.delta.stop_reason
      if (typeof reason === 'string' && reason) hasStopReason = true
    } else if (payload.type === 'message_stop' && hasStopReason) {
      observing = false
      settle?.()
    }
  }
  const observer = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (observing) {
        try {
          if (framer) {
            for (const frame of framer.push(chunk)) inspectFrame(frame)
          } else if (decoder) {
            bytes += chunk.byteLength
            observing = bytes <= NON_STREAMING_DIAGNOSTICS_MAX_BYTES
            text = observing
              ? text + decoder.decode(chunk, { stream: true })
              : ''
          }
        } catch {
          observing = false
        }
      }
      controller.enqueue(chunk)
    },
    flush() {
      if (!observing) return
      try {
        if (framer) {
          const tail = framer.finish()
          if (tail && isTerminatedSseFrame(tail)) inspectFrame(tail)
        } else if (decoder) {
          const message = parseJson(text + decoder.decode())
          if (isRecord(message) && message.type === 'message') {
            const reason = message.stop_reason
            if (paidJson) completed = reason !== null && reason !== undefined
            else if (typeof reason === 'string' && reason) settle?.()
          }
        }
      } catch {
        // A failed observation must not change the reply the host receives.
      } finally {
        text = ''
      }
    },
  })
  if (paidJson || resendAccepted) {
    // Settle even if a body read fails or the host cancels before JSON EOF.
    void response.body
      .pipeTo(observer.writable)
      .then(
        () => {
          paidJson?.(completed)
          resendAccepted?.(rateLimited)
        },
        () => {
          paidJson?.(false)
          resendAccepted?.(rateLimited)
        },
      )
      .catch(() => {})
    return copyStreamResponseTiming(
      response,
      new Response(observer.readable, response),
    )
  }
  const body = response.body.pipeThrough(observer)
  return copyStreamResponseTiming(response, new Response(body, response))
}

/** Lower-cases every header name, keeping the last value for a name. */
function lowerCaseEdits(edits: HeaderEdits | undefined) {
  const out: Record<string, string | null> = {}
  for (const [name, value] of Object.entries(edits ?? {})) {
    out[name.toLowerCase()] = value
  }
  return out
}

/** Removes the plugin-internal headers and returns what they held. */
function takeInternalHeaders(headers: Headers) {
  const found: Record<string, string> = {}
  for (const name of INTERNAL_REQUEST_HEADERS) {
    const value = headers.get(name)
    if (value !== null && name !== INSTALLER_ATTEMPT_HEADER) found[name] = value
    headers.delete(name)
  }
  return found
}

function isMessagesUrl(url: string) {
  try {
    return new URL(url).pathname.endsWith('/messages')
  } catch {
    return false
  }
}

function localRefusalFrom(error: unknown) {
  return error instanceof TrailingAssistantHistoryError ||
    error instanceof EffortMarkerCorrelationError ||
    error instanceof AnthropicOAuthOriginError
    ? new NativeAnthropicLocalRefusal(error)
    : undefined
}

/**
 * The secrets one request is sent with: its OAuth access token or API key
 * header values, plus the HTTP relay's own token when a relay carries it.
 * A provider or relay error may repeat any of them. `physical` holds the
 * headers as they leave: setting a header drops leading and trailing
 * whitespace, so a configured value can differ from the one the provider
 * receives and echoes. Both spellings are kept.
 */
function sendSecrets(send: PendingSend, physical: Headers): string[] {
  const secrets: string[] = []
  if (send.oauth) secrets.push(send.oauth.accessToken)
  for (const [name, value] of Object.entries(send.apiHeaders ?? {})) {
    if (value === null || !CREDENTIAL_HEADERS.has(name)) continue
    secrets.push(value.replace(/^Bearer\s+/i, ''))
  }
  for (const name of CREDENTIAL_HEADERS) {
    const value = physical.get(name)
    if (value !== null) secrets.push(value.replace(/^Bearer\s+/i, ''))
  }
  if (send.dispatch?.kind === 'http-relay') secrets.push(send.dispatch.token)
  return [...new Set(secrets.filter(Boolean))]
}

/** Resolves `work` or gives up after `ms`, so a stuck callback cannot hold the host. */
async function settleWithin(
  work: Promise<void> | void,
  ms: number,
  signal?: AbortSignal,
): Promise<'settled' | 'timed-out'> {
  if (!(work instanceof Promise)) return 'settled'
  // The cleanup has already started, even if the hook is already aborted.
  void work.catch(() => {})
  if (signal?.aborted) return 'settled'
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      raceWithSignal(signal, () => work).then(() => 'settled' as const),
      new Promise<'timed-out'>((resolve) => {
        timer = setTimeout(() => resolve('timed-out'), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function createNativeAnthropicAdapter<Q, P>(
  deps: NativeAnthropicAdapterDeps<Q, P>,
): NativeAnthropicAdapter<Q, P> {
  const { source, log } = deps
  const maxPending = Math.max(
    1,
    deps.maxPendingSends ?? DEFAULT_MAX_PENDING_SENDS,
  )
  const endTimeoutMs =
    deps.attemptEndTimeoutMs ?? DEFAULT_ATTEMPT_END_TIMEOUT_MS
  type Data = NativeAnthropicAttemptData<P>
  type BillingSend = { input: AnthropicBillingRequest; received: boolean }
  // Only host-owned sends belong here. Recovery fetches own their billing
  // state so ending the original host attempt cannot retire an in-flight resend.
  const billingSends = new WeakMap<Data, BillingSend>()
  const hostAttempts = new Map<
    Data,
    { sessionID: string; attempt: number; id?: string }
  >()
  let quotaStopMessages = new WeakMap<Data, string>()
  let requestGzipLatch = deps.requestGzipLatch
  const gzipLatch = async () => {
    if (requestGzipLatch) return requestGzipLatch
    const paths = await resolveNativePoolPaths()
    requestGzipLatch ??= getRequestGzipLatch(
      getRequestGzipLatchPath(paths.legacyConfig, stateLayoutOfPaths(paths)),
    )
    return requestGzipLatch
  }
  // Direct sends whose body this adapter gzipped. The host performs the fetch
  // and its limit and output detection see the response before
  // rewriteResponse does, so a rejected gzipped body cannot be resent here
  // the way OpenCode 1 and Pi resend it. Instead a rejection turns gzip off
  // for this process and the next request goes out uncompressed.
  const gzippedSends = new WeakSet<Data>()

  // Keyed by the fresh per-send data object that `accountHeaders` returns
  // alongside the credential headers, so two sends never share an entry even
  // on the same account and session. An entry is removed when its request is
  // rewritten, when the send ends, when its session is forgotten, or when it
  // is the oldest beyond the bound.
  const pending = new Map<Data, PendingSend>()
  // Sends refused locally, by the check that refused them. Weakly held: the
  // entry lasts while that per-send data object is reachable (the installer
  // keeps it on the attempt), because the retry hook may ask about the send
  // after it has ended.
  const localRefusals = new WeakMap<Data, string>()
  // A relay's own failure is not a provider credential failure. Only a
  // provider request-id proves that its response came from Anthropic.
  const relayUpstream = new WeakMap<Data, boolean>()
  // The same-account hook has scope but no attempt handle. Retain only the
  // latest send's correlation data to classify a relay network error when no
  // response supplied a limit. Credentials remain in the per-send stores.
  const retryKey = (scope: AccountRequest) =>
    JSON.stringify([
      scope.providerID,
      scope.sessionID,
      scope.kind,
      scope.modelID,
      scope.agent,
      scope.accountId,
    ])
  const retryAttempts = new Map<string, Attempt<Data>>()
  const responseToolNameMaps = new WeakMap<
    Data,
    NonNullable<StrippedStreamOptions['toolNameMap']>
  >()
  const cacheDiagnosticsSends = new WeakMap<Data, CacheDiagnosticsSend>()
  const serverFallbackSends = new WeakMap<Data, string>()
  const laneStartSends = new WeakSet<Data>()
  type PhysicalSend = {
    headers: Headers
    bodyText: string
    framing: ProviderResponseMode
    streamTiming?: AnthropicStreamTimingOptions
    join?: RefusalFallbackStreamOptions
    fallback?: RefusalFallbackDispatchOptions
    target400?: (response: Response, signal?: AbortSignal) => Promise<Response>
    observeCompletion?: (response: Response) => Response
    settleSourceReturn?: () => void
  }
  const physicalSends = new WeakMap<Data, PhysicalSend>()
  const startedSends = new WeakMap<
    Data,
    NonNullable<NativeAnthropicObservedSend['physicalSend']>
  >()
  const markStarted = (data: Data, modelID: string) => {
    startedSends.set(data, {
      startedAtMs: deps.now?.() ?? Date.now(),
      modelID,
    })
  }
  const observedSend = (data: Data): NativeAnthropicObservedSend => {
    const physicalSend = startedSends.get(data)
    return {
      ...(physicalSend && { physicalSend }),
      observedAtMs: deps.now?.() ?? Date.now(),
    }
  }
  const roundCacheSends = new WeakSet<Data>()
  const latestPrimary = new Map<string, object>()
  const markPrimary = (sessionID: string, marker: object) => {
    latestPrimary.delete(sessionID)
    latestPrimary.set(sessionID, marker)
    if (latestPrimary.size > maxPending) {
      const oldest = latestPrimary.keys().next()
      if (!oldest.done) latestPrimary.delete(oldest.value)
    }
  }
  // Each sent request privately holds its own credentials, so errors about
  // it can be scrubbed after rewriteSend has dropped the pending credential:
  // a response scope for the one response the request gets, and a redactor
  // for the classifier inputs read while the request is live. Entries are
  // keyed by the per-send data object, so concurrent and retried sends never
  // share them, and are bounded like `pending`. Both are disposed when the
  // response scope settles (its body ended, was cancelled or failed, or a
  // success was left untouched), when the send ends cleanly, is cancelled or
  // abandoned, after the retry hook classified it, when its session is
  // forgotten, or on disposal. No credential is kept past that point.
  const owned = new Map<
    Data,
    {
      readonly sessionID: string
      readonly redactor: ProviderErrorRedactor
      readonly scope: ProviderErrorResponseScope
      readonly preparedAt: number
    }
  >()
  // What the retry hook may still read about a send after its credentials
  // were retired: the status or the already-scrubbed stream error.
  const safeSummaries = new WeakMap<Data, string>()
  // Used once a send's credentials are gone, or for a send this adapter never
  // rewrote: successful frames pass unchanged, while error text and error
  // bodies are replaced with a generic message.
  const withheld = createProviderErrorRedactor([])
  withheld.dispose()
  const scrubberFor = (data: Data | undefined) =>
    (data && owned.get(data)?.redactor) ?? withheld
  const release = (data: Data) => {
    threadRequests.get(data)?.thread.fail()
    threadRequests.delete(data)
    const entry = owned.get(data)
    if (!entry) return
    owned.delete(data)
    entry.redactor.dispose()
    entry.scope.dispose()
  }
  const holdRedactor = (
    data: Data,
    send: PendingSend,
    mode: ProviderResponseMode,
    physical: Headers,
    // Header values of the gateway this send goes to; its errors may echo them.
    gatewaySecrets: readonly string[] = [],
  ) => {
    const secrets = [
      ...new Set([...sendSecrets(send, physical), ...gatewaySecrets]),
    ]
    const preparedAt = performance.now()
    const scope = createProviderErrorResponseScope(secrets, mode)
    modes.set(data, mode)
    owned.set(data, {
      sessionID: send.sessionID,
      redactor: createProviderErrorRedactor(secrets),
      scope,
      preparedAt,
    })
    void scope.settled.then(() => {
      if (owned.get(data)?.scope === scope) release(data)
    })
    while (owned.size > maxPending) {
      const oldest = owned.keys().next().value
      if (oldest === undefined) break
      release(oldest)
    }
  }
  // Each sent request's response mode, which holds no secret, so a response
  // arriving after its credentials were retired is still read the way its
  // request asked for (a streamed request's error frames are withheld even
  // when the response has no event-stream content type).
  const modes = new WeakMap<Data, ProviderResponseMode>()
  const paidStreamStops = new WeakSet<Data>()
  const paidJsonReplies = new WeakMap<Data, Promise<boolean>>()
  /**
   * Fails closed for a response whose credentials are gone. A successful
   * response is read by a secretless scope in the request's mode, retired
   * before any byte is read: successful bytes are unchanged and error frames
   * are replaced with a generic message.
   */
  const scrubLate = (data: Data | undefined, response: Response) => {
    const mode = data ? modes.get(data) : undefined
    // A non-2xx response is an HTTP error in either mode. The disposed
    // redactor drops its status text and keeps only headers whose values it
    // can still verify (retry and rate-limit fields), so a credential in the
    // status text or a custom header never passes.
    if (!mode || !response.ok) return withheld.redactResponse(response)
    const late = createProviderErrorResponseScope([], mode)
    const safe = late.redactResponse(response)
    late.dispose()
    return safe
  }
  /** Scrubs the send's one response with its live scope, or fails closed. */
  const scrubResponse = (data: Data | undefined, response: Response) => {
    const scope = data ? owned.get(data)?.scope : undefined
    if (!scope) return scrubLate(data, response)
    try {
      return scope.redactResponse(response)
    } catch {
      return scrubLate(data, response)
    }
  }
  let disposed = false

  // Request-dump state for OpenCode 2. One entry per physical send, keyed by
  // the send's per-attempt data object. The entry holds the final signed
  // request body (never the gzipped wire bytes), the URL, method and headers
  // as sent, and for HTTP-relay sends the envelope actually posted. Entries
  // are written in `rewriteResponse` once the status is known, or in
  // `onAttemptEnd` with a fixed error label when no response arrived. They
  // hold a credential-bearing headers copy only until that dump finishes, and
  // are dropped on `forgetSession` and `dispose`. Background CacheKeep and
  // Prime sends never store an entry here: CacheKeep prewarms are dumped by
  // Core's manager with the `cachekeep` tag, and Prime has no OpenCode 1 dump.
  type DumpContext = {
    readonly affinity: string
    readonly route: string
    readonly bodyText: string
    readonly url: string
    readonly method: string
    readonly headers: Headers
    readonly dispatch: 'direct' | 'http-relay'
    readonly relayUrl?: string
    readonly envelope?: Record<string, unknown>
    readonly relayBytes?: number
    readonly tag?: DumpTag
  }
  const dumpContexts = new Map<Data, DumpContext>()
  const detachedDumpLifetime = new AbortController()
  const dumpHandles = new WeakMap<Data, DumpHandle>()
  const dumpMessageStarts = new WeakMap<Data, Record<string, unknown>>()
  const dumpWrites = new WeakMap<Data, Promise<void>>()
  const isBackgroundDumpScope = (attempt: Attempt<Data>) =>
    attempt.agent === 'cachekeep' || attempt.agent === 'prime'
  const dumpEnabledForSend = async (signal?: AbortSignal): Promise<boolean> => {
    try {
      signal?.throwIfAborted()
      const read = source.isDumpEnabled
      if (read) return await raceWithSignal(signal, async () => read(signal))
    } catch {
      signal?.throwIfAborted()
      return false
    }
    try {
      return isDumpEnabledCore()
    } catch {
      return false
    }
  }
  const dropDumpContext = (data: Data) => {
    dumpContexts.delete(data)
  }
  const fetchDuring = (url: string, init: RequestInit, signal: AbortSignal) =>
    raceWithSignal(signal, async () => {
      const sentAt = shouldEmit('debug') ? performance.now() : undefined
      const response = await (deps.fetch ?? globalThis.fetch)(url, {
        ...init,
        signal,
      })
      if (signal.aborted) void response.body?.cancel().catch(() => {})
      return copyStreamResponseTiming(response, response, sentAt)
    })
  const writeRejectedRecoveryDump = async (
    dump: DumpContext,
    status: number,
    signals: readonly AbortSignal[],
  ) => {
    if (!(await dumpEnabledForSend())) return
    if (signals.some((signal) => signal.aborted)) return
    try {
      setDumpEnabledCore(true)
    } catch {}
    try {
      const requestDump = {
        affinity: dump.affinity,
        status,
        signals,
        diffBaseline: false as const,
        bodyText: dump.bodyText,
        ...(dump.tag ? { tag: dump.tag } : {}),
      }
      const handle =
        dump.dispatch === 'http-relay'
          ? await dumpRelayRequest({
              ...requestDump,
              transport: 'http',
              protocol: 1,
              mode: 'full_sync',
              payload: dump.envelope ?? {},
              relayBytes: dump.relayBytes ?? 0,
            })
          : await dumpDirectRequest({
              ...requestDump,
              route: dump.route,
              url: dump.url,
              method: dump.method,
              headers: dump.headers,
            })
      await dumpResponseArtifact(handle, {
        status,
        message: null,
        complete: false,
      })
    } catch {}
  }

  // The headers object of each failed response this adapter rewrote, mapped
  // to its send. Holding no secret and only weak references, it lets the
  // response classifier recognize that exact rewritten response: its body
  // went through the send's response scope, so it is already scrubbed and
  // bounded even after that scope has ended. A copy of the headers, or any
  // other response, is not recognized and is scrubbed as raw text.
  const rewrittenFailures = new WeakMap<Headers, Data>()
  const physicalAcceptances = new WeakMap<Data, { at: number }>()
  const finalAcceptances = new WeakMap<Response, { at: number }>()
  const rewrittenFailure = (data: Data | undefined, response: Response) => {
    if (data && !response.ok) rewrittenFailures.set(response.headers, data)
    const accepted =
      data?.route === 'oauth' && response.ok
        ? physicalAcceptances.get(data)
        : undefined
    if (accepted) finalAcceptances.set(response, accepted)
    return response
  }

  // Sends authorized for an HTTP relay that went straight to the user's
  // gateway instead (a gateway-routed model request). Every later step treats
  // them as direct sends.
  const sentDirect = new WeakSet<Data>()
  const dispatchOf = (data: Data): 'direct' | 'http-relay' =>
    sentDirect.has(data) ? 'direct' : data.dispatch

  const hasUpstreamReceipt = (headers: Headers) =>
    /^req_[A-Za-z0-9_-]+$/.test(headers.get('request-id') ?? '')
  const fromUpstream = (headers: Headers, data: Data) => {
    if (dispatchOf(data) !== 'http-relay') return true
    const upstream = hasUpstreamReceipt(headers)
    relayUpstream.set(data, upstream)
    return upstream
  }

  const refuse = (scope: RequestScope, message?: string) =>
    new NativeAnthropicNoAccountError(scope.sessionID, scope.kind, message)

  // Choices, authorizations and rewrites still waiting on the source or on
  // the request body, by session. `forgetSession` marks a session's entries
  // revoked; each one checks after its waits and again as it settles, so
  // work for a forgotten session can never hand back an account, a
  // credential or a request. An
  // entry is removed as soon as its work finishes, so the map only holds
  // sessions with work in progress and keeps nothing for closed sessions.
  const inProgress = new Map<string, Set<{ revoked: boolean }>>()

  const tracked = async <T>(
    scope: NativeAnthropicSendScope,
    work: (ensureLive: () => void) => Promise<T>,
  ): Promise<T> => {
    if (disposed)
      throw new NativeAnthropicRevokedError(scope.sessionID, scope.kind)
    const operation = { revoked: false }
    let operations = inProgress.get(scope.sessionID)
    if (!operations) {
      operations = new Set()
      inProgress.set(scope.sessionID, operations)
    }
    operations.add(operation)
    const signal = scope.signal ?? requestSignal()
    const ensureLive = () => {
      signal?.throwIfAborted()
      if (disposed || operation.revoked) {
        throw new NativeAnthropicRevokedError(scope.sessionID, scope.kind)
      }
    }
    try {
      ensureLive()
      const result = await work(ensureLive)
      // Checked again once the work has settled: a session forgotten after
      // the work's last own check but before this point gets nothing back.
      ensureLive()
      return result
    } finally {
      const current = inProgress.get(scope.sessionID)
      if (current?.delete(operation) && current.size === 0) {
        inProgress.delete(scope.sessionID)
      }
    }
  }

  const remember = (data: Data, send: PendingSend) => {
    pending.set(data, send)
    while (pending.size > maxPending) {
      const oldest = pending.keys().next().value
      if (oldest === undefined) break
      pending.delete(oldest)
      log?.warn('dropped the oldest pending Anthropic send to stay bounded', {
        bound: maxPending,
      })
    }
  }

  const contextOf = (
    attempt: Attempt<Data>,
    data: Data,
    signal?: AbortSignal,
  ): NativeAnthropicAttemptContext<P> => ({
    providerID: attempt.providerID,
    modelID: attempt.modelID,
    sessionID: attempt.sessionID,
    agent: attempt.agent,
    kind: attempt.kind,
    accountId: attempt.accountId,
    attemptId: attempt.attemptId,
    ...(hostAttempts.get(data)?.id && {
      hostRequestId: hostAttempts.get(data)?.id,
    }),
    transport: attempt.transport,
    route: data.route,
    provenance: resendProvenance.get(data) ?? data.provenance,
    dispatch: dispatchOf(data),
    ...(signal && { signal }),
  })

  const accountHeaders = (
    request: AccountRequest & HookSignal,
    hostRequestId?: string,
  ): Promise<AccountHeadersResult<Data>> =>
    tracked(request, async (ensureLive) => {
      const { accountId, ...scope } = request
      const signal = scope.signal ?? requestSignal() ?? undefined
      // A host retry can keep its earlier account, so this check can't be
      // left to chooseAccount.
      await requireCatalogTrust()
      let auth: NativeAnthropicAuthorization<P> | undefined
      try {
        auth = await raceWithSignal(signal, async () =>
          source.authorizeAccount(
            {
              ...scope,
              ...(signal && { signal }),
              ...(hostRequestId !== undefined && { hostRequestId }),
            },
            accountId,
          ),
        )
      } catch (error) {
        const refusal = stateRefusalFrom(error)
        if (refusal) {
          log?.warn(
            'refused an Anthropic request: its account state was moved or could not be recorded',
            { error: refusal.cause instanceof Error ? refusal.cause.name : '' },
          )
          throw refusal
        }
        throw error
      }
      ensureLive()
      return headersFor(scope, auth)
    })

  const headersFor = (
    scope: RequestScope,
    auth: NativeAnthropicAuthorization<P> | undefined,
  ): AccountHeadersResult<Data> => {
    if (!auth) throw refuse(scope)
    // With the user's gateway, a model request goes to the gateway and only
    // other requests meet the WebSocket relay's refusal, which rewriteSend
    // applies once the request URL is known.
    if (
      auth.dispatch?.kind === 'websocket-relay' &&
      !(auth.route === 'oauth' && auth.gateway)
    )
      throw new NativeAnthropicTransportRefusal()
    const dispatch =
      auth.dispatch?.kind === 'http-relay' ? 'http-relay' : 'direct'
    const relayHeaders: HeaderEdits | undefined =
      auth.dispatch?.kind === 'http-relay'
        ? {
            authorization: null,
            'x-api-key': null,
            'x-relay-token': auth.dispatch.token,
          }
        : undefined
    if (auth.route === 'oauth') {
      if (!auth.accessToken) throw refuse(scope)
      // A slot whose credential the vault owns holds a non-secret activation
      // marker (a tombstone) in place of a token. It stands for the vault's
      // ownership, not for credential content, so it is never sent as a
      // bearer token.
      assertNotCustodyTombstone(auth.accessToken, ANTHROPIC_PROVIDER_ID)
      const data: Data = Object.freeze({
        route: 'oauth',
        provenance: auth.provenance,
        dispatch,
      })
      remember(data, {
        sessionID: scope.sessionID,
        oauth: {
          accessToken: auth.accessToken,
          credentialId: auth.credentialId,
          ...(auth.identity ? { identity: auth.identity } : {}),
          assertedAccountIdentity: auth.assertedAccountIdentity,
          signIn: auth.signIn,
        },
        dispatch: auth.dispatch,
        oauthHeaders: auth.headers,
        skipVaultRefreshRetry: auth.skipVaultRefreshRetry,
        ...(auth.gateway ? { gateway: auth.gateway } : {}),
      })
      const extra = lowerCaseEdits(auth.headers)
      for (const name of CREDENTIAL_HEADERS) delete extra[name]
      // rewriteRequest finalizes betas for the outgoing body. Omit that header
      // here so the installer's later generic edits cannot overwrite it.
      delete extra['anthropic-beta']
      // With a gateway, a send authorized for an HTTP relay may still go
      // straight to the gateway once rewriteSend sees its URL. These edits
      // win on the wire after that rewrite, so they must suit both sends:
      // they neither remove the bearer rewriteSend sets for the gateway nor
      // add the relay token, which the relay request carries itself.
      if (auth.dispatch?.kind === 'http-relay' && auth.gateway)
        return { headers: { ...extra, 'x-api-key': null }, attempt: data }
      return {
        headers: relayHeaders ?? {
          ...extra,
          'x-api-key': null,
          authorization: `Bearer ${auth.accessToken}`,
        },
        attempt: data,
      }
    }
    const headers = {
      authorization: null,
      'x-api-key': null,
      ...lowerCaseEdits(auth.headers),
    }
    if (!headers.authorization && !headers['x-api-key']) throw refuse(scope)
    const data: Data = Object.freeze({
      route: 'api',
      provenance: auth.provenance,
      dispatch,
    })
    remember(data, {
      sessionID: scope.sessionID,
      ...(auth.baseURL ? { baseURL: auth.baseURL } : {}),
      dispatch: auth.dispatch,
      apiHeaders: headers,
    })
    return { headers: relayHeaders ?? headers, attempt: data }
  }

  const messageThreads = MessageThreadTracker.withTailPersistence('opencode2')
  const threadRequests = new WeakMap<
    Data,
    {
      thread: MessageThreadRequest
      beforeResend: (
        rejected: Response,
        signal?: AbortSignal,
      ) => Promise<false | { credential: string }>
      resend: (
        body: string,
        cacheChain: CacheChain,
        signal?: AbortSignal,
      ) => Promise<Response>
    }
  >()
  const resendProvenance = new WeakMap<Data, P>()
  const recoveredSource = new WeakMap<
    Response,
    Pick<RefusalFallbackDispatchOptions, 'protectedOrigin'> & {
      headers: Headers
      bodyText: string
      billing?: AnthropicBillingRequest
      cacheChain: CacheChain
    }
  >()
  const classifiedForRetry = new WeakSet<Data>()
  const rewriteRequest = (
    input: AccountRequest &
      HookSignal & {
        readonly request: Request
        readonly attempt: Attempt<Data>
      },
  ): Promise<Request> =>
    tracked(input, (ensureLive) => rewriteSend(input, ensureLive))

  const rewriteSend = async (
    input: AccountRequest &
      HookSignal & {
        readonly request: Request
        readonly attempt: Attempt<Data>
      },
    ensureLive: () => void,
  ): Promise<Request> => {
    const { request, attempt } = input
    const signal =
      combinedSignal(
        input.signal ?? requestSignal() ?? undefined,
        request.signal,
      ) ?? request.signal
    const wait = <T>(work: () => Promise<T>) => raceWithSignal(signal, work)
    const data = attempt.data
    retryAttempts.set(retryKey(input), attempt)
    while (retryAttempts.size > maxPending) {
      const first = retryAttempts.keys().next()
      if (!first.done) retryAttempts.delete(first.value)
    }
    const send = data ? pending.get(data) : undefined
    // One authorization serves one send: the entry is gone after this call,
    // so a credential never outlives the request it was issued for.
    if (data) pending.delete(data)
    if (!data || !send || (data.route === 'oauth' && !send.oauth)) {
      throw refuse(input)
    }
    const hostRequestId = hostAttempts.get(data)?.id ?? randomUUID()
    // The request this send belongs to, as the installer named it at send
    // time. A resend after the host attempt ended (the requested-model resend
    // after a fallback target's 400) still belongs to it.
    const sendRequestId = hostAttempts.get(data)?.id

    let headers = new Headers(request.headers)
    if (data.route === 'api') applyCustomHeaders(headers)
    const correlation = takeInternalHeaders(headers)
    const primary = isMainAnthropicStep(
      attempt,
      correlation[LANE_START_REQUEST_HEADER] === '1',
    )
    const primaryMarker = {}
    let originalBody =
      request.body === null ? undefined : await readBodyText(request, signal)
    let body = originalBody
    let cacheChain: CacheChain | undefined
    let threadCacheSlot: Parameters<
      typeof prepareMessageThreadRequest
    >[1]['cacheSlot']
    let diagnosticsOptIn:
      | Pick<
          CacheDiagnosticsRequestContext,
          'previousMessageId' | 'previousMessageReceivedAt'
        >
      | undefined
    // A session forgotten while the body was read never reaches the source's
    // options or the body rewrite.
    ensureLive()
    const messages = body !== undefined && isMessagesUrl(request.url)
    let cacheKeepBodyChanged = false
    const url =
      rewriteUrl(
        request.url,
        send.baseURL !== undefined ? { baseURL: send.baseURL } : {},
      ).url?.toString() ?? request.url
    // The user's gateway, as read when this send was authorized, takes OAuth
    // model requests. The thread, gzip, URL and redaction choices below all
    // use this value.
    const configuredGateway =
      data.route === 'oauth' && request.method.toUpperCase() === 'POST'
        ? send.gateway
        : undefined
    const gatewayUrl = configuredGateway
      ? claudeGatewayModelUrl(url, configuredGateway)
      : undefined
    const gateway: ClaudeGateway | undefined = gatewayUrl
      ? configuredGateway
      : undefined
    // The relay choice is made per request: a gateway-routed model request
    // goes straight to the gateway, never through a relay; any other request
    // keeps the authorized dispatch, so it still uses the relay or meets the
    // WebSocket relay's refusal.
    const dispatch = gateway ? undefined : send.dispatch
    if (dispatch?.kind === 'websocket-relay')
      throw new NativeAnthropicTransportRefusal()
    if (gateway && send.dispatch?.kind === 'http-relay') sentDirect.add(data)
    // A send authorized for a relay carries the relay token header from its
    // authorization. The relay envelope sets its own, and a send routed to
    // the gateway must never carry it, so it is dropped here for every send.
    headers.delete('x-relay-token')

    let refusalFallbackMode: RefusalFallbackMode | undefined
    let headerPayload: { bodyText: string; payload: unknown } | undefined
    try {
      if (data.route === 'oauth' && send.oauth) {
        // The request URL comes from provider configuration, which a project
        // file in an opened repository can set. An OAuth token goes only to
        // Anthropic (or the user's own gateway, for a model request): refuse
        // anything else before the request is built.
        requireOAuthDestination(url, gateway)
        const { accessToken, identity } = send.oauth
        for (const [name, value] of Object.entries(
          lowerCaseEdits(send.oauthHeaders),
        )) {
          if (CREDENTIAL_HEADERS.has(name)) continue
          if (value === null) headers.delete(name)
          else headers.set(name, value)
        }
        let finalBody: Record<string, unknown> | null = null
        if (body !== undefined && messages) {
          const hostPayload = parseJson(body)
          const context: NativeAnthropicRequestContext<P> = {
            ...contextOf(attempt, data, signal),
            modelID: remapModelId(
              isRecord(hostPayload) && typeof hostPayload.model === 'string'
                ? hostPayload.model
                : input.modelID,
            ),
            route: 'oauth',
            correlation,
          }
          const { cacheDiagnosticsPreviousMessageReceivedAt, ...options } =
            (await wait(async () => source.requestOptions?.(context))) ?? {}
          refusalFallbackMode =
            options.refusalFallbackMode ??
            (options.serverSideFallbackEnabled
              ? 'server'
              : DEFAULT_REFUSAL_FALLBACK_MODE)
          // Recheck session revocation after awaiting policy options. A
          // cleared session must not enter body rewriting or signing.
          ensureLive()
          // A CacheKeep prewarm carries the body this session already sent,
          // re-signed for the prewarm. Rewriting it again would prefix the
          // tool names twice and add the system blocks again, so the prewarm
          // would miss the session's cache instead of reading it.
          if (attempt.agent !== 'cachekeep') {
            if (options.cacheDiagnosticsPreviousMessageId !== undefined) {
              diagnosticsOptIn = {
                previousMessageId: options.cacheDiagnosticsPreviousMessageId,
                previousMessageReceivedAt:
                  cacheDiagnosticsPreviousMessageReceivedAt,
              }
            }
            const text = body
            body = await wait(() =>
              rewriteRequestBody(text, {
                ...options,
                // The rewrite owns and changes this object from here on.
                ...(isRecord(hostPayload) && { parsedBody: hostPayload }),
                serverSideFallbackEnabled:
                  refusalFallbackMode === 'server' &&
                  options.serverSideFallbackEnabled === true,
                deferSigning: true,
                onThreadCacheSlot: (slot) => {
                  threadCacheSlot = slot
                },
                ...(identity ? { identity } : {}),
                sessionId: input.sessionID,
                modelId: input.modelID,
                isOAuth: true,
                onToolNameMap: (map) => {
                  if (!signal.aborted) responseToolNameMaps.set(data, map)
                },
              }),
            )
          }
          const parsed = parseJson(body)
          finalBody = isRecord(parsed) ? parsed : null
          if (
            attempt.agent === 'cachekeep' &&
            finalBody &&
            sanitizeClaudeCodeRequestBody(finalBody, refusalFallbackMode)
          ) {
            body = JSON.stringify(finalBody)
            cacheKeepBodyChanged = true
          } else {
            headerPayload = { bodyText: body, payload: parsed }
          }
        }
        if (attempt.agent === 'cachekeep' && deps.cacheKeepHeaders) {
          headers = new Headers(deps.cacheKeepHeaders)
          headers.delete('content-encoding')
          headers.set('authorization', `Bearer ${accessToken}`)
        } else {
          setOAuthHeaders(headers, accessToken, {
            body: finalBody,
            refusalFallbackMode,
            ...(identity ? { identity } : {}),
            // A keep-warm request replays a conversation request, so it goes
            // out with the same class and betas, as on OpenCode 1 and Pi.
            requestClass:
              attempt.agent !== 'cachekeep' &&
              (attempt.kind !== 'primary' || isAuxiliaryAgent(attempt.agent))
                ? 'auxiliary'
                : 'main',
          })
        }
      } else {
        if (body !== undefined && messages) {
          const laneStart = correlation[LANE_START_REQUEST_HEADER] === '1'
          if (laneStart) laneStartSends.add(data)
          body = rewriteApiKeyRequestBody(body, {
            sessionId: input.sessionID,
            modelId: input.modelID,
            laneStart,
          })
        }
        headers.delete('authorization')
        headers.delete('x-api-key')
        for (const [name, value] of Object.entries(send.apiHeaders ?? {})) {
          if (value === null) headers.delete(name)
          else headers.set(name, value)
        }
        if (body !== undefined && messages && !headers.has('content-type')) {
          headers.set('content-type', 'application/json')
        }
        const betas = headers.get('anthropic-beta')
        if (betas !== null) {
          const kept = apiKeyRequestBetas(betas)
          if (kept) headers.set('anthropic-beta', kept)
          else headers.delete('anthropic-beta')
        }
      }
    } catch (error) {
      const refusal = localRefusalFrom(error)
      if (!refusal) throw error
      localRefusals.set(data, refusal.check)
      log?.warn('refused an Anthropic request locally; nothing was sent', {
        check: refusal.check,
      })
      throw refusal
    }

    const sourceHeaders = new Headers(headers)
    const sourceBody = body
    const rounds = deps.rounds
    const model =
      headerPayload && headerPayload.bodyText === sourceBody
        ? headerPayload.payload
        : sourceBody && parseJson(sourceBody)
    const requestedModel =
      isRecord(model) && typeof model.model === 'string'
        ? model.model
        : remapModelId(input.modelID)
    const mode = refusalFallbackMode ?? DEFAULT_REFUSAL_FALLBACK_MODE
    const isBackground =
      isBackgroundDumpScope(attempt) ||
      correlation[LANE_START_REQUEST_HEADER] === '1'
    const policy =
      rounds &&
      !isBackground &&
      messages &&
      deps.roundPolicy?.({
        ...contextOf(attempt, data),
        modelID: requestedModel,
        baseUrl: url,
      })
    const targetAllowed = (model: string) =>
      policy ? policy.targetAllowed(model) : true
    const roundPlan =
      rounds && messages && sourceBody !== undefined && !isBackground
        ? await (async () => {
            await wait(() => rounds.loadThinking(input.sessionID))
            ensureLive()
            const plan: RefusalFallbackRoundInput = {
              sessionId: input.sessionID,
              requestedModel,
              kind: primary ? 'primary' : 'auxiliary',
              mode,
              bodyText: sourceBody,
              oauth:
                send.oauth &&
                isRecord(model) &&
                (model.stream === true || !primary)
                  ? {
                      accountId: input.accountId,
                      credentialId: send.oauth.credentialId,
                      targetAllowed,
                      cache: primary && policy ? policy.cacheRoute : undefined,
                    }
                  : undefined,
            }
            return primary ? rounds.plan(plan) : rounds.planRouted(plan)
          })()
        : undefined
    if (roundPlan) body = roundPlan.bodyText
    let recoveredRoundBody: string | undefined
    let bindRoundBilling: ((input: AnthropicBillingRequest) => void) | undefined
    if (primary && messages && deps.takeRoundThreadReset?.(input.sessionID))
      messageThreads.forget(input.sessionID, 'response_fallback')
    // The body may have changed length; let the runtime compute it.
    let finalPayload =
      body !== undefined && headerPayload?.bodyText === body
        ? headerPayload.payload
        : body !== undefined
          ? parseJson(body)
          : undefined
    headerPayload = undefined
    const admit = () =>
      wait(async () =>
        source.admitRequest?.({
          ...contextOf(attempt, data, signal),
          ...(correlation[LANE_START_REQUEST_HEADER] === '1' && {
            laneStart: true,
          }),
          modelID: remapModelId(
            isRecord(finalPayload) && typeof finalPayload.model === 'string'
              ? finalPayload.model
              : input.modelID,
          ),
        }),
      )
    await admit()
    takeInternalHeaders(headers)
    if (body !== undefined) headers.delete('content-length')
    // Recheck session revocation after rewriting and signing before the
    // authenticated request can be returned to the caller.
    ensureLive()
    // Dispatch begins here; use this send's copied secrets to redact its errors.
    // The request's own stream flag decides how its response is read, never
    // the response's content type.
    const responseMode =
      isRecord(finalPayload) && finalPayload.stream === true
        ? 'event-stream'
        : 'http'
    const sentModel =
      isRecord(finalPayload) && typeof finalPayload.model === 'string'
        ? finalPayload.model
        : undefined
    const streamTiming =
      data.route === 'oauth' &&
      messages &&
      responseMode === 'event-stream' &&
      !isBackgroundDumpScope(attempt) &&
      !isAuxiliaryAgent(attempt.agent) &&
      correlation[LANE_START_REQUEST_HEADER] !== '1' &&
      shouldEmit('debug')
        ? {
            requestId: hostRequestId,
            sessionId: input.sessionID,
            model: sentModel ?? input.modelID,
          }
        : undefined
    const fullBodyText = body
    const routed =
      sentModel !== undefined && remapModelId(input.modelID) !== sentModel
    const clientStream =
      data.route === 'oauth' &&
      messages &&
      responseMode === 'event-stream' &&
      refusalFallbackMode === 'client' &&
      (headers
        .get('anthropic-beta')
        ?.split(',')
        .some((beta) => beta.trim() === SERVER_SIDE_FALLBACK_BETA) ??
        false)
    const clientSource =
      clientStream &&
      primary &&
      !routed &&
      Boolean(
        sentModel &&
          resolveClaudeModelCapabilities(sentModel)?.refusalFallbacks?.length,
      )
    const deferCacheTemplate =
      Boolean(roundPlan?.request) ||
      (clientStream && primary && (clientSource || routed))
    holdRedactor(
      data,
      send,
      responseMode,
      headers,
      claudeGatewayHeaderValues(gateway),
    )
    if (data.route === 'oauth' && messages && body !== undefined) {
      const text = body
      const bodyText = await wait(() => withoutFallbackCredit(text))
      await wait(async () =>
        source.onRequestPrepared?.({
          ...contextOf(attempt, data, signal),
          url,
          bodyText,
          ...(bodyText === text &&
            isRecord(finalPayload) && { body: finalPayload }),
          deferCacheTemplate,
        }),
      )
      ensureLive()
    }
    if (
      data.route === 'oauth' &&
      send.oauth &&
      messages &&
      body !== undefined &&
      primary &&
      roundPlan?.kind !== 'routed' &&
      // Gateways may refuse the thread route: send full requests.
      !gateway
    ) {
      const { identity, credentialId } = send.oauth
      const expectedAccountIdentity = identity?.accountIdentity
      let resendAuthorization: NativeAnthropicAuthorization<P> | undefined
      const text = body
      const thread = await wait(async () => {
        const prepared = await prepareMessageThreadRequest(messageThreads, {
          session: input.sessionID,
          account: expectedAccountIdentity ?? input.accountId,
          credential: credentialId,
          bodyText: text,
          parsedBody: isRecord(finalPayload) ? finalPayload : undefined,
          replyToolNames: responseToolNameMaps.get(data),
          cacheSlot:
            roundPlan?.kind === 'source' && roundPlan.sourceCacheMarkerRestored
              ? undefined
              : threadCacheSlot,
          headers,
          signal,
        })
        if (signal.aborted) prepared.fail()
        return prepared
      })
      body = thread.bodyText
      cacheChain = messageThreadCacheChain(thread)
      let recoveryResponse: Response | undefined
      threadRequests.set(data, {
        thread,
        beforeResend: async (rejected, responseSignal) => {
          const recoverySignal =
            combinedSignal(responseSignal, signal) ?? signal
          // common-auth's OpenCode 2 HTTP installer classifies errors before this rewrite.
          if (classifiedForRetry.has(data) || !owned.has(data)) return false
          ensureLive()
          recoverySignal.throwIfAborted()
          const authorized = await authorizeResend(
            sentModel ?? input.modelID,
            'thread',
            recoverySignal,
          )
          ensureLive()
          recoverySignal.throwIfAborted()
          if (
            !owned.has(data) ||
            authorized?.route !== 'oauth' ||
            authorized.credentialId !== credentialId ||
            !authorized.accessToken ||
            authorized.gateway ||
            !expectedAccountIdentity ||
            !authorized.identity?.accountIdentity ||
            !sameAccount(
              expectedAccountIdentity,
              authorized.identity.accountIdentity,
            )
          )
            return false
          if (
            (authorized.dispatch?.kind ?? 'direct') !==
            (send.dispatch?.kind ?? 'direct')
          )
            return false
          ensureLive()
          if (!owned.has(data)) return false
          // The internal create has no host hook to dump it before the resend.
          if (rejected === recoveryResponse) {
            const dump = dumpContexts.get(data)
            if (dump) {
              dropDumpContext(data)
              if (
                dump.dispatch === 'direct' ||
                hasUpstreamReceipt(rejected.headers)
              )
                void writeRejectedRecoveryDump(dump, rejected.status, [
                  signal,
                  ...(responseSignal ? [responseSignal] : []),
                  detachedDumpLifetime.signal,
                ])
            }
          }
          resendAuthorization = authorized
          return { credential: authorized.credentialId }
        },
        resend: async (createBody, resendChain, responseSignal) => {
          const recoverySignal =
            combinedSignal(responseSignal, signal) ?? signal
          ensureLive()
          recoverySignal.throwIfAborted()
          const authorized = resendAuthorization
          resendAuthorization = undefined
          if (!owned.has(data))
            throw new NativeAnthropicRevokedError(input.sessionID, input.kind)
          if (authorized?.route !== 'oauth' || !authorized.accessToken)
            throw refuse(input)
          resendProvenance.set(data, authorized.provenance)
          const retryHeaders = new Headers(headers)
          retryHeaders.set('authorization', `Bearer ${authorized.accessToken}`)
          release(data)
          holdRedactor(
            data,
            {
              ...send,
              oauth: {
                accessToken: authorized.accessToken,
                credentialId: authorized.credentialId,
                identity: authorized.identity,
                assertedAccountIdentity: authorized.assertedAccountIdentity,
              },
            },
            responseMode,
            retryHeaders,
          )
          const dispatch = authorized.dispatch
          const resendFetch = async (url: string, init: RequestInit) => {
            let billingSend: BillingSend | undefined
            // Set once the fetch is invoked. A check that refuses the resend
            // before then, such as a host authority change during the awaited
            // preparation, sent nothing and bills nothing.
            let posted = false
            try {
              assertHostAuthorityStable()
              const cleanBody = await raceWithSignal(recoverySignal, () =>
                withoutFallbackCredit(createBody),
              )
              await requireCatalogTrust()
              recoverySignal.throwIfAborted()
              billingSend = observeFinalWire(
                cleanBody,
                parseJson(cleanBody),
                resendChain,
                authorized,
              )
              if (billingSend && clientSource)
                billingSend.input.refusalBilling =
                  createRefusalBillingFacts(true)
              assertHostAuthorityStable()
              notifyFinal(retryHeaders, attempt.attemptId, cleanBody)
              if (roundPlan?.request)
                rounds?.reportRoundSend(roundPlan.request, hostRequestId)
              posted = true
              markStarted(data, sentModel ?? input.modelID)
              let received = await fetchDuring(url, init, recoverySignal)
              if (recoverySignal.aborted) {
                void received.body?.cancel().catch(() => {})
                recoverySignal.throwIfAborted()
              }
              let credit: string | undefined
              received = protectFallbackCreditResponse(received, {
                requestHeaders: retryHeaders,
                requestBodyText: createBody,
                framing: responseMode,
                ...(clientSource &&
                  received.ok && {
                    onRefusalCredit: (value: string) => {
                      credit = value
                    },
                  }),
              })
              if (billingSend) {
                if (roundPlan?.kind === 'round')
                  bindRoundBilling?.(billingSend.input)
                billingSend.received = true
              }
              if (
                (billingSend || streamTiming) &&
                fromUpstream(received.headers, data)
              )
                received = observeAnthropicBillingResponse(
                  billingSend?.input,
                  received,
                  undefined,
                  streamTiming,
                )
              if (received.ok && fromUpstream(received.headers, data)) {
                recoveredRoundBody = createBody
                if (clientSource) {
                  recoveredSource.set(received, {
                    headers:
                      dispatch?.kind === 'http-relay'
                        ? retryHeaders
                        : new Headers(init.headers),
                    bodyText: createBody,
                    billing: billingSend?.input,
                    cacheChain: resendChain,
                    protectedOrigin: {
                      takeRefusalCredit() {
                        const token = credit
                        credit = undefined
                        return token
                      },
                    },
                  })
                }
                physicalAcceptances.set(data, {
                  at: deps.now?.() ?? Date.now(),
                })
                source.quotaFromHeaders?.(received.headers, {
                  ...contextOf(attempt, data, recoverySignal),
                  ...observedSend(data),
                  provenance: authorized.provenance,
                  status: received.status,
                })
              }
              return received
            } catch (error) {
              if (
                posted &&
                billingSend &&
                !billingSend.received &&
                dispatch?.kind !== 'http-relay'
              ) {
                billingSend.received = true
                reportAnthropicBillingFailure(billingSend.input)
              }
              recoverySignal.throwIfAborted()
              if (!isRecoveryTransportFailure(error)) throw error
              // Return an HTTP failure instead of rejecting the response hook,
              // so OpenCode can classify it and retry before any output starts.
              return Response.json(
                {
                  type: 'error',
                  error: {
                    type: 'api_error',
                    message:
                      'Connection lost while resending a rejected thread request',
                  },
                },
                { status: 502 },
              )
            }
          }
          let response: Response
          if (dispatch?.kind === 'http-relay') {
            if (hasFallbackCreditInRequest(createBody))
              throw new NativeAnthropicTransportRefusal()
            // Checked again at send time: the dispatch was chosen before a
            // proxy setting could have appeared.
            if (relayProxyApplies(dispatch.url))
              throw new Error(RELAY_PROXY_REFUSAL)
            const envelope = {
              protocol: 1,
              type: 'request',
              affinity: input.sessionID,
              upstream: {
                url,
                method: request.method,
                headers: Object.fromEntries(retryHeaders),
              },
              mode: 'full_sync',
              revision: 1,
              body: createBody,
              next_hash: `sha256:${createHash('sha256').update(createBody).digest('hex')}`,
            }
            dumpContexts.set(data, {
              affinity: input.sessionID,
              route: input.accountId,
              bodyText: createBody,
              url,
              method: request.method,
              headers: retryHeaders,
              dispatch: 'http-relay',
              relayUrl: dispatch.url,
              envelope,
              relayBytes: JSON.stringify(envelope).length,
            })
            response = await resendFetch(dispatch.url, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-relay-token': dispatch.token,
              },
              body: JSON.stringify(envelope),
              redirect: 'error',
            })
          } else {
            if (dispatch?.kind === 'websocket-relay')
              throw new NativeAnthropicTransportRefusal()
            dumpContexts.set(data, {
              affinity: input.sessionID,
              route: input.accountId,
              bodyText: createBody,
              url,
              method: request.method,
              headers: retryHeaders,
              dispatch: 'direct',
            })
            const latch = await raceWithSignal(recoverySignal, gzipLatch)
            response = await raceWithSignal(recoverySignal, () =>
              sendWithRequestGzip({
                url,
                body: createBody,
                headers: retryHeaders,
                latch,
                send: (wireBody, wireHeaders) => {
                  assertHostAuthorityStable()
                  return resendFetch(url, {
                    method: request.method,
                    body: wireBody,
                    headers: wireHeaders,
                    redirect: 'error',
                  })
                },
              }),
            )
          }
          recoveryResponse = inspectableThreadError(response, recoverySignal)
          return recoveryResponse
        },
      })
      ensureLive()
    } else if (
      data.route === 'oauth' &&
      messages &&
      body !== undefined &&
      (attempt.agent !== 'cachekeep' || cacheKeepBodyChanged)
    ) {
      const text = body
      body = await wait(() => signRequestBody(text))
      ensureLive()
    }
    if (dispatch?.kind === 'http-relay') {
      // Each HTTP relay attempt sends the complete upstream body, not a patch.
      // A host retry authorizes credentials again and builds a new envelope;
      // it must not reuse this attempt's authorization.
      const upstreamBody = body ?? ''
      if (hasFallbackCreditInRequest(upstreamBody))
        throw new NativeAnthropicTransportRefusal()
      headers.delete('x-relay-token')
      const envelope = {
        protocol: 1,
        type: 'request',
        affinity: input.sessionID,
        upstream: {
          url,
          method: request.method,
          headers: Object.fromEntries(headers),
        },
        mode: 'full_sync',
        revision: 1,
        body: upstreamBody,
        next_hash: `sha256:${createHash('sha256').update(upstreamBody).digest('hex')}`,
      }
      // Remember the final signed upstream body for the request dump. The
      // dump is written in `rewriteResponse` once the status is known, so a
      // 401 retry writes one dump per physical attempt. Background CacheKeep
      // and Prime sends never store an entry: the manager dumps prewarms with
      // the `cachekeep` tag and Prime has no OpenCode 1 dump.
      if (messages && body !== undefined && !isBackgroundDumpScope(attempt)) {
        const tag: DumpTag | undefined =
          correlation[LANE_START_REQUEST_HEADER] === '1' ? 'start' : undefined
        const envelopeText = JSON.stringify(envelope)
        dumpContexts.set(data, {
          affinity: input.sessionID,
          route: input.accountId,
          bodyText: upstreamBody,
          url,
          method: request.method,
          headers: new Headers(headers),
          dispatch: 'http-relay',
          relayUrl: dispatch.url,
          envelope: envelope as Record<string, unknown>,
          relayBytes: envelopeText.length,
          ...(tag ? { tag } : {}),
        })
      } else {
        dropDumpContext(data)
      }
      assertHostAuthorityStable()
      // Checked again at send time: the dispatch was chosen before a proxy
      // setting could have appeared.
      if (relayProxyApplies(dispatch.url)) throw new Error(RELAY_PROXY_REFUSAL)
      const clientRequestId = headers.get('x-client-request-id')
      const relayRequest = new Request(dispatch.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-relay-token': dispatch.token,
          ...(clientRequestId
            ? { 'x-client-request-id': clientRequestId }
            : {}),
        },
        redirect: 'error',
        signal,
        body: JSON.stringify(envelope),
      })
      return await registerPhysical(relayRequest, headers, url)
    }
    let wireBody: string | Uint8Array | undefined = body
    // Claude Code compresses only to api.anthropic.com, so a gateway gets the
    // uncompressed body.
    if (data.route === 'oauth' && messages && body !== undefined && !gateway) {
      const text = body
      const latch = await wait(gzipLatch)
      const decision = await wait(() =>
        decideRequestGzip({
          url,
          body: text,
          latch,
        }),
      )
      ensureLive()
      if (decision.gzip) {
        // `body` stays the signed identity text; only the wire bytes change.
        wireBody = await wait(() => encodeGzipRequestBody(text))
        headers.set('content-encoding', 'gzip')
        gzippedSends.add(data)
        ensureLive()
      }
    }
    // Remember the final signed body for the request dump. `body` stays the
    // signed uncompressed text even when the wire carries gzipped bytes, as
    // on OpenCode 1, so the dump always holds the identity text.
    if (messages && body !== undefined && !isBackgroundDumpScope(attempt)) {
      const tag: DumpTag | undefined =
        correlation[LANE_START_REQUEST_HEADER] === '1' ? 'start' : undefined
      dumpContexts.set(data, {
        affinity: input.sessionID,
        route: input.accountId,
        bodyText: body,
        url,
        method: request.method,
        headers: new Headers(headers),
        dispatch: 'direct',
        ...(tag ? { tag } : {}),
      })
    } else {
      dropDumpContext(data)
    }
    assertHostAuthorityStable()
    // Only the destination and the gateway's own headers change.
    if (gateway && gatewayUrl) {
      requireOAuthDestination(gatewayUrl.toString(), gateway)
      applyClaudeGatewayHeaders(headers, gateway)
    }
    const finalRequest = new Request(gatewayUrl?.toString() ?? url, {
      method: request.method,
      headers,
      // An OAuth bearer must not follow a redirect to another host.
      redirect: data.route === 'oauth' ? 'error' : request.redirect,
      signal,
      ...(wireBody !== undefined ? { body: wireBody } : {}),
    })
    return await registerPhysical(
      finalRequest,
      finalRequest.headers,
      finalRequest.url,
    )

    function notifyFinal(
      headers: Headers,
      attemptId: string,
      cleanBody: string,
      cleanPayload?: unknown,
    ) {
      try {
        source.onFinalRequestPrepared?.({
          attemptId,
          requestId: headers.get('x-client-request-id') ?? undefined,
          bodyText: cleanBody,
          ttlMs: requestCacheLifetimeMs(
            isRecord(cleanPayload) ? cleanPayload : cleanBody,
          ),
        })
      } catch {
        /* Optional cache observation cannot fail a physical send. */
      }
    }

    async function authorizeResend(
      modelID: string,
      kind: NonNullable<NativeAnthropicSendScope['extraSend']>['kind'],
      signal: AbortSignal,
    ) {
      if (!data || !send?.oauth) return undefined
      const extraSend = {
        kind,
        credentialId: send.oauth.credentialId,
        attemptId: attempt.attemptId,
        resendOf: resendProvenance.get(data) ?? data.provenance,
        ...((send.skipVaultRefreshRetry ||
          correlation[LANE_START_REQUEST_HEADER] === '1') && {
          skipVaultRefreshRetry: true,
        }),
      }
      // The resend belongs to the request that made the refused send, so it
      // answers to that request's removed logins and no other request's.
      const requestId = hostAttempts.get(data)?.id ?? sendRequestId
      const requestField = requestId !== undefined && {
        hostRequestId: requestId,
      }
      return runWithRequestSignal(signal, async () => {
        const authorized = await source.authorizeAccount(
          {
            ...input,
            ...requestField,
            modelID,
            extraSend,
            signal,
          },
          input.accountId,
        )
        signal.throwIfAborted()
        if (
          authorized?.route !== 'oauth' ||
          !authorized.accessToken ||
          authorized.credentialId !== extraSend.credentialId
        )
          return undefined
        const previousAssertion = send?.oauth?.assertedAccountIdentity
        const assertion = authorized.assertedAccountIdentity
        if (
          (previousAssertion !== undefined || assertion !== undefined) &&
          (!previousAssertion ||
            !assertion ||
            !sameAccount(previousAssertion, assertion))
        )
          return undefined
        const expected = send.oauth?.identity
        const observed = authorized.identity
        if (
          expected?.accountIdentity && observed?.accountIdentity
            ? !sameAccount(expected.accountIdentity, observed.accountIdentity)
            : Boolean(
                expected?.accountIdentity ||
                  observed?.accountIdentity ||
                  expected?.accountUuid ||
                  observed?.accountUuid,
              )
        )
          return undefined
        await source.admitRequest?.({
          ...contextOf(attempt, data, signal),
          ...requestField,
          modelID,
          extraSend,
          provenance: authorized.provenance,
        })
        signal.throwIfAborted()
        return authorized
      })
    }

    // The host sends the prepared request as soon as it is returned.
    async function requirePhysicalTrust(data: Data) {
      try {
        await requireCatalogTrust()
      } catch (error) {
        if (error instanceof CatalogTrustRefusal) {
          localRefusals.set(data, 'catalog_trust')
          dropDumpContext(data)
          release(data)
        }
        throw error
      }
    }

    async function registerPhysical(
      prepared: Request,
      upstreamHeaders: Headers,
      destination: string,
    ): Promise<Request> {
      if (!data || !send) return prepared
      const text = body
      const cleaned =
        text === undefined
          ? undefined
          : await wait(() => withoutFallbackCredit(text))
      await requirePhysicalTrust(data)
      ensureLive()
      signal.throwIfAborted()
      // Threading, signing and credit removal can change the observed text.
      const cleanPayload =
        messages && cleaned !== undefined
          ? cleaned === fullBodyText
            ? finalPayload
            : parseJson(cleaned)
          : undefined
      const billing = observeFinalWire(cleaned, cleanPayload, cacheChain)
      assertHostAuthorityStable()
      if (roundPlan?.request && !rounds?.markSent(roundPlan.request)) {
        // The plan changed during thread preparation or signing. Nothing was
        // sent; redo final preparation from the host's original request.
        threadRequests.delete(data)
        gzippedSends.delete(data)
        dropDumpContext(data)
        pending.set(data, send)
        return rewriteSend(
          { ...input, request: new Request(request, { body: originalBody }) },
          ensureLive,
        )
      }
      // Body preparation awaits after admission. Check that the account is
      // still eligible before handing the credential to the host.
      if (data.route === 'api') {
        await admit()
        await requirePhysicalTrust(data)
        ensureLive()
        signal.throwIfAborted()
        assertHostAuthorityStable()
      }
      // Replanning and admission are complete. Response callbacks must not
      // keep the unmodified host text or the parsed full request alive.
      originalBody = undefined
      finalPayload = undefined
      source.assertBackgroundHandoff?.(data.provenance)
      // The plan is accepted and the request goes to the host next: nothing
      // can prepare this send again, so its one-use admission is spent.
      source.commitRequest?.(contextOf(attempt, data))
      markStarted(data, sentModel ?? input.modelID)
      const realTurn = currentCacheKeepRealTurn()
      if (roundPlan?.request) roundCacheSends.add(data)
      if (roundPlan?.request)
        rounds?.reportRoundSend(roundPlan.request, hostRequestId)
      if (billing) billingSends.set(data, billing)
      if (data.route === 'oauth' && messages && cleaned !== undefined)
        notifyFinal(prepared.headers, attempt.attemptId, cleaned, cleanPayload)
      if (primary && messages) {
        if (roundPlan?.kind === 'round') realTurn?.allowWarms()
        else realTurn?.excludeWarms()
        markPrimary(input.sessionID, primaryMarker)
      }
      if (!send.oauth || !messages || body === undefined) return prepared

      const originHeaders = new Headers(upstreamHeaders)
      originHeaders.delete('content-length')
      const context = contextOf(attempt, data)
      const allowsDirectRetry = (signal: AbortSignal) =>
        raceWithSignal(signal, async () =>
          source.allowsDirectRefusalRetry?.({ ...context, signal }),
        )
      const relayOrigin = dispatch?.kind === 'http-relay' ? dispatch : undefined
      const physical: PhysicalSend = {
        headers: originHeaders,
        bodyText: body,
        framing: responseMode,
        streamTiming,
      }
      physicalSends.set(data, physical)
      const credentialId = send.oauth.credentialId
      const isCurrent = (ignoreMode = false) =>
        !disposed &&
        !signal.aborted &&
        (!primary || latestPrimary.get(input.sessionID) === primaryMarker) &&
        (source.isRefusalFallbackCurrent?.({
          ...context,
          credentialId,
          baseUrl: url,
          url: destination,
          ignoreMode,
        }) ??
          true)
      const isFresh = () => isCurrent()
      const handle = roundPlan?.request
      if (handle)
        physical.settleSourceReturn = rounds?.sourceReturnSettlement(
          handle,
          isFresh,
        )
      const targetPlan =
        roundPlan?.kind === 'round' || roundPlan?.kind === 'routed'
      const sourceResend = targetPlan && !clientSource
      if (!targetPlan && (!clientStream || (!clientSource && !routed)))
        return prepared

      const complete = (
        response: Response,
        template: string,
        served: NativeAnthropicAttemptContext<P>,
      ) => {
        const onCompleted = source.onCompletedFallbackRequest
        if (!onCompleted) return response
        const acceptedAt = deps.now?.() ?? Date.now()
        return observeCompletedCacheReply(response, true, (usage) => {
          if (!isFresh()) return
          void Promise.resolve()
            .then(() => {
              if (!isFresh()) return
              return onCompleted({
                ...served,
                url,
                bodyText: template,
                signal,
                usage,
                acceptedAt,
                isFresh,
              })
            })
            .catch(() => {})
        })
      }
      const sourceModel = input.modelID
      // Thread preparation can change the beta list. Keep it, not the
      // gateway's transport headers, which the warmer must resolve anew.
      const templateHeaders = new Headers(sourceHeaders)
      const preparedBetas = originHeaders.get('anthropic-beta')
      if (preparedBetas) templateHeaders.set('anthropic-beta', preparedBetas)
      const lifecycle =
        handle &&
        rounds?.lifecycle(handle, {
          isFresh,
          targetAllowed,
          sentBodyText: () => recoveredRoundBody ?? body,
          onRoundActivity: policy ? policy.onRoundActivity : undefined,
          onCacheKeepTemplate:
            deps.onRoundCacheTemplate &&
            ((template, isCurrent) =>
              deps.onRoundCacheTemplate?.({
                ...context,
                url,
                headers: templateHeaders,
                signal,
                template,
                isCurrent,
              })),
        })
      if (clientStream)
        physical.join = { sourceModel, isFresh, signal, lifecycle }
      if (billing && lifecycle?.cacheKeepTemplateSettled) {
        const publication = lifecycle.cacheKeepTemplateSettled
        bindRoundBilling = (input) => {
          const warming = input.cacheWarming
          input.cacheWarmingAfter = () => (isFresh() ? publication : undefined)
          input.cacheWarming = () => (isFresh() ? warming?.() : undefined)
        }
        bindRoundBilling(billing.input)
      }
      if (!handle && deferCacheTemplate && fullBodyText !== undefined)
        physical.observeCompletion = (response) =>
          complete(response, fullBodyText, {
            ...context,
            modelID: sentModel ?? input.modelID,
          })
      const accountId =
        (roundPlan?.kind === 'round' || roundPlan?.kind === 'routed'
          ? input.accountId
          : billing?.input.accountId) ??
        send.oauth.identity?.accountIdentity ??
        input.accountId
      let candidate:
        | Extract<NativeAnthropicAuthorization<P>, { route: 'oauth' }>
        | undefined
      let retry:
        | {
            context: NativeAnthropicAttemptContext<P>
            scope: ProviderErrorResponseScope
            upstream: boolean
          }
        | undefined
      // Failures of an extra send whose relay post or direct fetch was
      // invoked. Only these record a failed billing row: a send refused by a
      // local check first (a proxy setting that forbids the relay, a refused
      // direct authorization, a stale plan or a host authority change) sent
      // nothing.
      const postedSendFailures = new WeakSet<object>()
      let sentSignIn: AnthropicBillingRequest['signIn']
      const fallback: RefusalFallbackDispatchOptions = {
        hostRequestId,
        streamTiming,
        sourceModel,
        origin: {
          accountId,
          credentialId,
          url: destination,
          headers: originHeaders,
          bodyText: body,
          fullBodyText,
        },
        isFresh,
        requestGzipLatch: gzipLatch,
        lifecycle,
        signal,
        billing: billing?.input ?? {
          sessionId: context.sessionID,
          requestKind: context.kind,
          chargeBasis: 'subscription_included',
          cacheChain,
        },
        onBillingReport: billing?.input.onReport,
        authorize: async ({ model, signal }) => {
          const fresh = () =>
            isCurrent(
              roundPlan?.kind === 'round' || roundPlan?.kind === 'routed',
            )
          if (!fresh()) return { kind: 'denied' }
          candidate = await authorizeResend(
            model,
            clientSource ? 'refusal' : 'source-resend',
            signal,
          )
          if (!candidate || !fresh()) return { kind: 'denied' }
          const transportBlocked =
            clientSource && relayOrigin && !(await allowsDirectRetry(signal))
          if (!fresh()) return { kind: 'denied' }
          const gateway = candidate.gateway
          const nextUrl = gateway && claudeGatewayModelUrl(url, gateway)
          if (
            !nextUrl &&
            candidate.dispatch &&
            candidate.dispatch.kind !== 'direct' &&
            !(
              clientSource &&
              relayOrigin &&
              candidate.dispatch.kind === 'http-relay'
            )
          )
            return { kind: 'denied' }
          const resolved = nextUrl?.toString() ?? url
          requireOAuthDestination(resolved, nextUrl ? gateway : undefined)
          const binding = {
            accountId,
            credentialId: candidate.credentialId,
            url: resolved,
          }
          if (transportBlocked) return { kind: 'defer', ...binding }
          return {
            kind: 'authorized',
            ...binding,
            accessToken: candidate.accessToken,
            signIn: candidate.signIn,
          }
        },
        send: async ({ url, headers, body, bodyText, signal }) => {
          await requireCatalogTrust()
          let authorization = candidate
          if (
            !authorization ||
            !isCurrent(
              roundPlan?.kind === 'round' || roundPlan?.kind === 'routed',
            )
          )
            throw refuse(input)
          signal.throwIfAborted()
          assertHostAuthorityStable()
          const payload = parseJson(bodyText)
          const modelID =
            isRecord(payload) && typeof payload.model === 'string'
              ? payload.model
              : input.modelID
          const attemptId = randomUUID()
          const relay = !clientSource ? relayOrigin : undefined
          const makeScope = (auth: NonNullable<typeof authorization>) =>
            createProviderErrorResponseScope(
              [
                auth.accessToken,
                ...claudeGatewayHeaderValues(auth.gateway),
                ...(relay ? [relay.token] : []),
              ],
              'event-stream',
            )
          let scope = makeScope(authorization)
          let usedRelay = false
          // Set once the relay post or the direct fetch is invoked. A local
          // check that refuses the send before then sent nothing.
          let posted = false
          let envelope: Record<string, unknown> | undefined
          let status: number | undefined
          try {
            let response: Response | undefined
            let upstream = true
            if (relay) {
              const upstreamHeaders = new Headers(headers)
              upstreamHeaders.delete('content-encoding')
              upstreamHeaders.delete('x-relay-token')
              envelope = {
                protocol: 1,
                type: 'request',
                affinity: input.sessionID,
                upstream: {
                  url,
                  method: prepared.method,
                  headers: Object.fromEntries(upstreamHeaders),
                },
                mode: 'full_sync',
                revision: 1,
                body: bodyText,
                next_hash: `sha256:${createHash('sha256').update(bodyText).digest('hex')}`,
              }
              try {
                if (relayProxyApplies(relay.url))
                  throw new Error(RELAY_PROXY_REFUSAL)
                usedRelay = true
                const clientRequestId = headers.get('x-client-request-id')
                posted = true
                sentSignIn = authorization.signIn
                markStarted(data, modelID)
                response = await fetchDuring(
                  relay.url,
                  {
                    method: 'POST',
                    headers: {
                      'content-type': 'application/json',
                      'x-relay-token': relay.token,
                      ...(clientRequestId
                        ? { 'x-client-request-id': clientRequestId }
                        : {}),
                    },
                    body: JSON.stringify(envelope),
                    redirect: 'error',
                  },
                  signal,
                )
              } catch (error) {
                if (!(await allowsDirectRetry(signal))) throw error
              }
              upstream = !!response && hasUpstreamReceipt(response.headers)
              if (
                !response ||
                (!upstream &&
                  (response.status === 401 || response.status >= 500) &&
                  (await allowsDirectRetry(signal)))
              ) {
                void response?.body?.cancel().catch(() => {})
                response = undefined
                signal.throwIfAborted()
                const fresh = await authorizeResend(
                  modelID,
                  'source-resend',
                  signal,
                )
                if (
                  !fresh ||
                  !isCurrent(true) ||
                  fresh.gateway ||
                  (fresh.dispatch && fresh.dispatch.kind !== 'direct')
                )
                  throw refuse(input)
                authorization = fresh
                headers.set('authorization', `Bearer ${fresh.accessToken}`)
                scope.dispose()
                scope = makeScope(fresh)
                await requireCatalogTrust()
                signal.throwIfAborted()
                assertHostAuthorityStable()
              } else if (!upstream && response.status === 401) {
                void response.body?.cancel().catch(() => {})
                throw new NativeAnthropicTransportRefusal()
              }
            }
            if (!response) {
              usedRelay = false
              upstream = true
              posted = true
              sentSignIn = authorization.signIn
              markStarted(data, modelID)
              response = await fetchDuring(
                url,
                {
                  method: prepared.method,
                  headers,
                  body: body as RequestInit['body'],
                  redirect: 'error',
                },
                signal,
              )
            }
            signal.throwIfAborted()
            // A successful source resend replaces the round's failed HTTP
            // response for this host attempt. Relay-generated 2xx do not count.
            if (sourceResend && upstream && response.ok)
              physicalAcceptances.set(data, { at: deps.now?.() ?? Date.now() })
            retry = {
              context: {
                ...context,
                modelID,
                attemptId,
                provenance: authorization.provenance,
                dispatch: usedRelay ? 'http-relay' : 'direct',
                signal,
              },
              scope,
              upstream,
            }
            status = response.status
            return response
          } catch (error) {
            scope.dispose()
            if (posted && typeof error === 'object' && error !== null)
              postedSendFailures.add(error)
            throw error
          } finally {
            // Keep the fallback credit token out of the final-wire callback.
            // Dumps get the real JSON so Core can write a token placeholder.
            try {
              notifyFinal(
                headers,
                sourceResend ? attempt.attemptId : attemptId,
                await raceWithSignal(signal, () =>
                  withoutFallbackCredit(bodyText),
                ),
              )
              if (await dumpEnabledForSend(signal)) {
                setDumpEnabledCore(true)
                if (usedRelay && envelope && status !== undefined)
                  await raceWithSignal(signal, () =>
                    dumpRelayRequest({
                      affinity: input.sessionID,
                      transport: 'http',
                      protocol: 1,
                      mode: 'full_sync',
                      status,
                      bodyText,
                      payload: envelope,
                      relayBytes: JSON.stringify(envelope).length,
                    }),
                  )
                else if (!usedRelay)
                  await raceWithSignal(signal, () =>
                    dumpDirectRequest({
                      affinity: input.sessionID,
                      route: input.accountId,
                      status,
                      ...(status === undefined && {
                        error: DUMP_PHYSICAL_SEND_FAILED,
                      }),
                      bodyText,
                      url,
                      method: prepared.method,
                      headers,
                    }),
                  )
              }
            } catch {}
          }
        },
        wasSent: (error) =>
          typeof error === 'object' &&
          error !== null &&
          postedSendFailures.has(error),
        observePhysicalResponse(response, physicalAttempt) {
          if (!physicalAttempt.refusalRetry) return response
          if (!retry) return response
          const { scope, context, upstream } = retry
          retry = undefined
          const safe = scope.redactResponse(response)
          try {
            if (upstream)
              source.quotaFromHeaders?.(safe.headers, {
                ...context,
                ...observedSend(data),
                status: safe.status,
                reportRouting: false,
              })
          } catch {}
          if (upstream && safe.status === 401) {
            // The host attempt ends only the original send. Retire the
            // rejected target's receipt without asking for another retry.
            try {
              void Promise.resolve(
                source.onAttemptEnd?.(context, {
                  status: 401,
                  outputStarted: false,
                }),
              ).catch(() => {})
            } catch {}
          }
          if (
            sourceResend &&
            upstream &&
            safe.ok &&
            safe.headers.get('content-type')?.includes('text/event-stream') &&
            source.onResendStreamEnd
          )
            return observeUnjoinedReply(
              safe,
              undefined,
              undefined,
              (rateLimited) => source.onResendStreamEnd?.(context, rateLimited),
            )
          return safe
        },
      }
      if (clientSource) physical.fallback = fallback
      else if (handle && rounds && sourceResend) {
        const resendBilling = (model: string, chain?: CacheChain) =>
          billing && {
            ...billing.input,
            attemptId: randomUUID(),
            model,
            cacheWarmingAfter: undefined,
            refusalBilling: undefined,
            cacheChain: chain,
            signIn: sentSignIn,
          }
        physical.target400 = (response, responseSignal) =>
          rounds.handleTarget400(handle, response, {
            ...fallback,
            signal: combinedSignal(responseSignal, signal),
            send(request) {
              realTurn?.excludeWarms()
              return fallback.send(request)
            },
            isCurrentPrimary: () => isCurrent(true),
            onResendFailure: (model, chain) => {
              const input = resendBilling(model, chain)
              if (input) reportAnthropicBillingFailure(input)
            },
            observeResendResponse: (response, model, chain) => {
              let safe =
                fallback.observePhysicalResponse?.(response, {
                  model,
                  ordinal: 2,
                  refusalRetry: true,
                  paysCacheWrite: false,
                  folded: false,
                }) ?? response
              const input = resendBilling(model, chain)
              if (input || streamTiming)
                safe = observeAnthropicBillingResponse(
                  input,
                  safe,
                  undefined,
                  streamTiming && { ...streamTiming, model },
                )
              return safe
            },
          })
      }
      return prepared
    }

    function observeFinalWire(
      bodyText: string | undefined,
      payload: unknown,
      cacheChain: CacheChain | undefined,
      payer: Pick<AnthropicBillingRequest, 'signIn'> | undefined = send?.oauth,
    ) {
      let billingSend: BillingSend | undefined
      if (data && messages && bodyText !== undefined) {
        try {
          const metadata = source.billingRequest?.(contextOf(attempt, data))
          if (metadata) {
            const ttlMs = isRecord(payload)
              ? requestShortestCacheLifetimeMs(payload)
              : 0
            billingSend = {
              input: {
                ...metadata,
                signIn: payer?.signIn,
                cacheChain,
                // The host's attempt id is a counter that restarts with each
                // plugin load, so it repeats across server restarts. A billing
                // report's id must be unique per provider attempt for good.
                attemptId: randomUUID(),
                model:
                  isRecord(payload) && typeof payload.model === 'string'
                    ? payload.model
                    : metadata.model,
                ...(ttlMs > 0 ? { cache: { ...metadata.cache, ttlMs } } : {}),
                ...(roundPlan?.request && {
                  refusalBilling: rounds?.billingForRound(
                    roundPlan.request,
                    hostRequestId,
                  ),
                }),
                ...(data.route === 'oauth' &&
                  isRecord(payload) &&
                  payload.fallbacks === 'default' &&
                  typeof payload.model === 'string' && {
                    serverFallbackBilling: {
                      hostRequestId,
                      requestedModel: input.modelID,
                      sentModel: payload.model,
                    },
                  }),
              },
              received: false,
            }
          }
        } catch {}
      }
      if (data?.route !== 'oauth' || !messages || bodyText === undefined)
        return billingSend
      serverFallbackSends.delete(data)
      if (
        isRecord(payload) &&
        payload.fallbacks === 'default' &&
        typeof payload.model === 'string'
      )
        serverFallbackSends.set(data, payload.model)
      if (diagnosticsOptIn) {
        cacheDiagnosticsSends.delete(data)
        // For a relay, these are the upstream headers inside the envelope,
        // not the headers on the outer Request to the relay itself.
        if (
          hasCacheDiagnosticsBeta(headers) &&
          isRecord(payload) &&
          isRecord(payload.diagnostics) &&
          payload.diagnostics.previous_message_id ===
            diagnosticsOptIn.previousMessageId
        ) {
          cacheDiagnosticsSends.set(data, {
            ...diagnosticsOptIn,
            requestedModel:
              typeof payload.model === 'string' ? payload.model : undefined,
            ttlSent: summarizeCacheTtl(payload),
            betaInfo: getCacheDiagnosticsBetas(headers).catch(() => undefined),
          })
        }
      }
      return billingSend
    }
  }

  const adapter: NativeAnthropicAdapter<Q, P>['adapter'] = {
    providerID: ANTHROPIC_PROVIDER_ID,
    chooseAccount: (
      input: AccountChoiceInput,
      hostRequestId?: string,
      canAnswerLocalLimit?: boolean,
    ) =>
      tracked(input, async () => {
        const signal = input.signal ?? requestSignal() ?? undefined
        await requireCatalogTrust()
        let noAccountMessage: string | undefined
        const choice = await raceWithSignal(signal, async () =>
          source.chooseAccount(
            { ...input, ...(signal && { signal }) },
            hostRequestId,
            canAnswerLocalLimit,
            (message) => {
              noAccountMessage = message
            },
          ),
        )
        if (
          input.phase === 'retry' &&
          (typeof choice === 'object' ||
            (input.localLimit && choice === undefined))
        )
          return choice
        if (
          input.phase === 'request' &&
          canAnswerLocalLimit &&
          typeof choice === 'object' &&
          'rateLimited' in choice
        )
          return choice
        if (typeof choice !== 'string' || !choice)
          throw refuse(input, noAccountMessage)
        return choice
      }),
    dropChoice: (input: DropChoiceInput) => source.dropChoice?.(input),
    async retrySameAccount(input) {
      if (!source.retrySameAccount) return undefined
      const key = retryKey(input)
      const attempt = retryAttempts.get(key)
      retryAttempts.delete(key)
      input.signal?.throwIfAborted()
      const limit =
        input.limit ??
        (attempt
          ? adapter.limitFromError?.(
              input.error,
              attempt,
              input.signal ? { signal: input.signal } : undefined,
            )
          : undefined)
      return raceWithSignal(input.signal, async () =>
        source.retrySameAccount?.({
          ...input,
          error: safeHostError(input.error),
          ...(limit ? { limit } : {}),
        }),
      )
    },
    dropSameAccountRetry: (input) =>
      source.dropSameAccountRetry?.({
        ...input,
        error: safeHostError(input.error),
      }),
    accountHeaders,
    rewriteRequest,
    rewriteHandshakeURL() {
      throw new NativeAnthropicTransportRefusal()
    },
    async rewriteResponse({ response, attempt, signal }) {
      const data = attempt.data
      const upstream = data && fromUpstream(response.headers, data)
      signal?.throwIfAborted()
      const wait = <T>(work: () => Promise<T>) => raceWithSignal(signal, work)
      const quotaStopMessage = data ? quotaStopMessages.get(data) : undefined
      if (data) quotaStopMessages.delete(data)
      const billingSend = data ? billingSends.get(data) : undefined
      const physical = data ? physicalSends.get(data) : undefined
      if (data) physicalSends.delete(data)
      const timing = physical?.streamTiming
      if (timing && upstream) {
        // The host owns the fetch. Credential preparation precedes the send,
        // so send_to_headers_ms is an upper bound when fetch timing is absent.
        copyStreamResponseTiming(
          response,
          response,
          data && owned.get(data)?.preparedAt,
          'credential_scope',
        )
      }
      const observeUnjoined = (reply: Response) => {
        if (data?.route === 'api' && modes.get(data) === 'http') {
          const { promise, resolve } = Promise.withResolvers<boolean>()
          paidJsonReplies.set(data, promise)
          return observeUnjoinedReply(reply, undefined, resolve)
        }
        return observeUnjoinedReply(reply, physical?.settleSourceReturn)
      }
      const threaded = data ? threadRequests.get(data) : undefined
      const failThread = threaded?.thread.fail
      if (data) threadRequests.delete(data)
      const rawResponse = response
      let abandoned = false
      const ensureResponseLive = () => {
        if (!signal?.aborted) return
        if (!abandoned) {
          abandoned = true
          // Only the hook owns wrappers it has not handed back to the host.
          // Cancel the outermost one to settle billing and unlock its inputs.
          if (response !== rawResponse)
            void response.body?.cancel(signal.reason).catch(() => {})
          failThread?.()
          if (data) release(data)
        }
        signal.throwIfAborted()
      }
      const rewriteWait = <T>(work: () => Promise<T>) =>
        wait(work).catch((error: unknown) => {
          ensureResponseLive()
          throw error
        })
      let fallback = upstream && response.ok && physical?.fallback
      let joined = false
      let joinedRefusalRetry = false
      let terminalResend = false
      let targetStatus: number | undefined
      // A send whose failure was already reported (the fetch threw) must not
      // be billed a second time from the response it was replaced with.
      const firstReceipt = !!billingSend && !billingSend.received
      if (billingSend) billingSend.received = true
      const dispatchFallback = (fallback: RefusalFallbackDispatchOptions) => {
        // The dispatcher leaves JSON replies unjoined even on a streaming request.
        const contentType = response.headers.get('content-type') ?? ''
        joined =
          /text\/event-stream/i.test(contentType) ||
          !/\bjson\b/i.test(contentType)
        return dispatchRefusalFallback(response, {
          ...fallback,
          onRetryCommitted(info) {
            joinedRefusalRetry = true
            fallback.onRetryCommitted?.(info)
          },
          observePhysicalResponse: (guarded, attempt) => {
            if (attempt.refusalRetry)
              return (
                fallback.observePhysicalResponse?.(guarded, attempt) ?? guarded
              )
            let observed = scrubResponse(data, guarded)
            if (threaded) observed = threaded.thread.observe(observed, true)
            return physical?.observeCompletion?.(observed) ?? observed
          },
        })
      }
      if (fallback) {
        response = dispatchFallback(fallback)
      } else {
        if (physical)
          response = protectFallbackCreditResponse(response, {
            requestHeaders: physical.headers,
            requestBodyText: physical.bodyText,
            framing: physical.framing,
          })
        if ((firstReceipt || timing) && upstream)
          response = observeAnthropicBillingResponse(
            firstReceipt ? billingSend?.input : undefined,
            response,
            undefined,
            timing,
          )
        if (threaded && upstream) {
          response = await rewriteWait(() =>
            threaded.thread.recover(
              inspectableThreadError(response, signal),
              (body, chain) => threaded.resend(body, chain, signal),
              (rejected) => threaded.beforeResend(rejected, signal),
            ),
          )
          const recovered = recoveredSource.get(response)
          if (recovered && physical?.fallback) {
            recoveredSource.delete(response)
            const original = physical.fallback
            fallback = {
              ...original,
              origin: {
                ...original.origin,
                headers: recovered.headers,
                bodyText: recovered.bodyText,
              },
              protectedOrigin: recovered.protectedOrigin,
              billing: recovered.billing
                ? {
                    ...recovered.billing,
                    cacheWarming: original.billing.cacheWarming,
                    cacheWarmingAfter: original.billing.cacheWarmingAfter,
                  }
                : { ...original.billing, cacheChain: recovered.cacheChain },
            }
            response = dispatchFallback(fallback)
          } else response = threaded.thread.observe(response, true)
        } else threaded?.thread.fail()
        if (upstream && response.status === 400 && physical?.target400) {
          targetStatus = response.status
          const target400 = physical.target400
          const resent = await rewriteWait(() => target400(response, signal))
          terminalResend = resent !== response
          response = resent
        }
      }
      if (data && !terminalResend && !fromUpstream(response.headers, data)) {
        if (data) dropDumpContext(data)
        // Relay authentication errors must not appear as an OAuth 401 to the
        // host or the native credential service.
        if (response.status === 401) {
          // Replace the relay's own 401 with a fixed 502. Clear the copied
          // credentials and cancel its unread network body before returning.
          release(data)
          void response.body?.cancel().catch(() => {})
          return Response.json(
            {
              type: 'error',
              error: {
                type: 'api_error',
                message:
                  'Relay authentication failed before Anthropic received the request',
              },
            },
            { status: 502 },
          )
        }
        // The relay's own failure can repeat the relay token or the
        // credential in the envelope it was given.
        return observeUnjoined(scrubResponse(data, response))
      }
      if (data && gzippedSends.has(data)) {
        gzippedSends.delete(data)
        // Start the probe now: cloning a JavaScript stream after the host has
        // taken its body can lock it and hide Claude's prompt-length error.
        void classifyGzipRejection(response)
          .then(async (kind) => {
            if (!kind || signal?.aborted) return
            const latch = await wait(gzipLatch)
            if (signal?.aborted) return
            latch.latchProcess()
            log?.warn(
              'gzipped request body rejected; later requests go uncompressed',
              { kind, status: response.status },
            )
          })
          .catch(() => {})
      }
      // Write the request dump now that the status is known, as OpenCode 1
      // does after its fetch. Dumping never blocks or fails the request: any
      // filesystem error leaves no handle and the response is still served.
      // The stored headers copy (which carries the bearer) is dropped once the
      // dump finishes, and the body dumped is always the signed uncompressed
      // text, never the gzipped wire bytes.
      let dumpHandle: DumpHandle | null = null
      const pendingDump = data ? dumpContexts.get(data) : undefined
      if (data && pendingDump) {
        dropDumpContext(data)
        let enabled = false
        try {
          enabled = await dumpEnabledForSend(signal)
        } catch {
          ensureResponseLive()
          enabled = false
        }
        if (enabled) {
          try {
            setDumpEnabledCore(true)
          } catch {}
          try {
            if (pendingDump.dispatch === 'http-relay') {
              dumpHandle = await wait(() =>
                dumpRelayRequest({
                  affinity: pendingDump.affinity,
                  transport: 'http',
                  protocol: 1,
                  mode: 'full_sync',
                  status: targetStatus ?? response.status,
                  bodyText: pendingDump.bodyText,
                  payload: pendingDump.envelope ?? {},
                  relayBytes: pendingDump.relayBytes ?? 0,
                  ...(pendingDump.tag ? { tag: pendingDump.tag } : {}),
                }),
              )
            } else {
              dumpHandle = await wait(() =>
                dumpDirectRequest({
                  affinity: pendingDump.affinity,
                  route: pendingDump.route,
                  status: targetStatus ?? response.status,
                  bodyText: pendingDump.bodyText,
                  url: pendingDump.url,
                  method: pendingDump.method,
                  headers: pendingDump.headers,
                  ...(pendingDump.tag ? { tag: pendingDump.tag } : {}),
                }),
              )
            }
          } catch {
            dumpHandle = null
          }
          ensureResponseLive()
          if (dumpHandle) {
            dumpHandles.set(data, dumpHandle)
            try {
              const handle = dumpHandle
              await wait(() =>
                dumpResponseArtifact(handle, {
                  status: response.status,
                  message: null,
                  complete: false,
                }),
              )
            } catch {}
            ensureResponseLive()
            dumpWrites.set(data, Promise.resolve())
          }
        }
      }
      if (
        data?.route === 'oauth' &&
        response.status === 429 &&
        quotaStopMessage !== undefined
      ) {
        const text = await rewriteWait(() =>
          readBodyText(response.clone(), signal),
        )
        ensureResponseLive()
        const errors: ParseError[] = []
        const tree = parseTree(text, errors, {
          disallowComments: true,
          allowTrailingComma: false,
        })
        const node =
          tree && errors.length === 0
            ? findNodeAtLocation(tree, ['error', 'message'])
            : undefined
        if (node?.type === 'string') {
          // Splice just the message token, preserving every other body byte
          // and the original quota headers the installer has harvested.
          response = new Response(
            text.slice(0, node.offset) +
              JSON.stringify(quotaStopMessage) +
              text.slice(node.offset + node.length),
            {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            },
          )
        }
      }
      ensureResponseLive()
      // Remove this send's secrets from provider errors before any other
      // reader; successful bytes pass through unchanged.
      let safe = fallback ? response : scrubResponse(data, response)
      if (
        !fallback &&
        !terminalResend &&
        safe.ok &&
        physical?.join &&
        !/\bjson\b/i.test(safe.headers.get('content-type') ?? '')
      ) {
        safe = physical.observeCompletion?.(safe) ?? safe
        safe = joinRefusalFallbackStream(safe, physical.join)
      } else if (!joined) safe = observeUnjoined(safe)
      let incompleteObserver:
        | ReturnType<typeof createDumpResponseObserver>
        | undefined
      const onIncompleteStream = async (
        diagnostics: IncompleteStreamDiagnostics,
      ) => {
        if (data) await dumpWrites.get(data)
        if (incompleteObserver) {
          incompleteObserver.fail(diagnostics)
          await incompleteObserver.finish()
          return
        }
        await dumpResponseArtifact(dumpHandle ?? null, {
          status: response.status,
          message: null,
          complete: false,
          incomplete_stream: diagnostics,
        })
      }
      // Only the OAuth route prefixes tool names, so only its responses are
      // mapped back. An API response reaches the host byte for byte, apart from
      // the lane-start finish and empty-reply text on a lane-start stream.
      if (data?.route !== 'oauth' || !safe.body) {
        const paidLaneStart =
          data?.route === 'api' &&
          laneStartSends.has(data) &&
          safe.ok &&
          modes.get(data) === 'event-stream'
        if (data) laneStartSends.delete(data)
        return rewrittenFailure(
          data,
          paidLaneStart && data
            ? rewriteLaneStartResponse(safe, {
                emptyReplyText: LANE_START_EMPTY_REPLY_TEXT,
                onIncompleteStream,
              })
            : data && modes.get(data) === 'event-stream'
              ? guardAnthropicStreamResponse(safe, onIncompleteStream)
              : safe,
        )
      }
      const diagnostics = cacheDiagnosticsSends.get(data)
      cacheDiagnosticsSends.delete(data)
      const serverSideFallbackModel = serverFallbackSends.get(data)
      serverFallbackSends.delete(data)
      const context = {
        ...contextOf(attempt, data),
        status: response.status,
        ...(fallback && { hasJoinedRefusalRetry: () => joinedRefusalRetry }),
        ...(diagnostics ? { cacheDiagnostics: diagnostics } : {}),
        ...(serverSideFallbackModel ? { serverSideFallbackModel } : {}),
      }
      const options = source.responseOptions?.(context) ?? {}
      const json = data
        ? modes.get(data) === 'http'
        : (response.headers.get('content-type') ?? '').includes(
            'application/json',
          )
      const baseStreamOptions = {
        ...options,
        requireMessageStop: true,
        onIncompleteStream,
        toolNameMap: data ? responseToolNameMaps.get(data) : undefined,
        onResponseFailure: failThread,
        // Unsafe response names depend on this request's tool declarations,
        // not the Anthropic account. Changing accounts must not bypass refusal.
        onToolNameRefusal: () => {
          if (!data) return
          localRefusals.set(data, 'response_tool_names')
          release(data)
        },
        ...(json ? { responseMode: 'json' as const } : {}),
      }
      if (!data || !dumpHandle) {
        return rewrittenFailure(
          data,
          createStrippedStream(safe, baseStreamOptions),
        )
      }
      // Observe the stripped stream the same way OpenCode 1 does, so the
      // response artifact carries the provider message id, model, usage and
      // stop reason instead of only the status.
      const handleForStream = dumpHandle
      const statusForStream = response.status
      const dumpObserver = createDumpResponseObserver(
        handleForStream,
        statusForStream,
      )
      incompleteObserver = dumpObserver
      const appendDumpWrite = (write: () => Promise<unknown>) => {
        const previous = dumpWrites.get(data) ?? Promise.resolve()
        const next: Promise<void> = previous
          .then(() => write().then(() => undefined))
          .catch(() => undefined)
        dumpWrites.set(data, next)
      }
      const originalStart = options.onMessageStart
      const originalDelta = options.onMessageDelta as
        | ((delta: {
            usage?: Record<string, unknown>
            stopReason?: string
          }) => void)
        | undefined
      const originalResponse = (
        options as {
          onMessageResponse?: (message: Record<string, unknown>) => void
        }
      ).onMessageResponse
      const originalEnd = options.onStreamEnd
      return rewrittenFailure(
        data,
        createStrippedStream(safe, {
          ...baseStreamOptions,
          onSseEvent: dumpObserver.observe,
          onMessageStart: (message: Record<string, unknown>) => {
            try {
              originalStart?.(message)
            } catch {}
            try {
              dumpMessageStarts.set(data, { ...message })
              appendDumpWrite(() =>
                dumpResponseArtifact(handleForStream, {
                  status: statusForStream,
                  message,
                  complete: false,
                }),
              )
            } catch {}
          },
          onMessageDelta: (delta: {
            usage?: Record<string, unknown>
            stopReason?: string
          }) => {
            try {
              originalDelta?.(delta)
            } catch {}
            try {
              const start = dumpMessageStarts.get(data) ?? {}
              const startUsage =
                start.usage &&
                typeof start.usage === 'object' &&
                !Array.isArray(start.usage)
                  ? (start.usage as Record<string, unknown>)
                  : {}
              const merged = {
                ...start,
                ...(delta.usage
                  ? { usage: { ...startUsage, ...delta.usage } }
                  : {}),
                ...(delta.stopReason ? { stop_reason: delta.stopReason } : {}),
              }
              appendDumpWrite(() =>
                dumpResponseArtifact(handleForStream, {
                  status: statusForStream,
                  message: merged,
                  complete: true,
                  reply_text_edges: dumpObserver.replyTextEdges(),
                }),
              )
            } catch {}
          },
          onMessageResponse: (message: Record<string, unknown>) => {
            try {
              originalResponse?.(message)
            } catch {}
            try {
              appendDumpWrite(() =>
                dumpResponseArtifact(handleForStream, {
                  status: statusForStream,
                  message,
                  complete: true,
                }),
              )
            } catch {}
          },
          onStreamEnd: async () => {
            try {
              await originalEnd?.()
            } catch {}
            try {
              await (dumpWrites.get(data) ?? Promise.resolve())
            } catch {}
          },
        }),
      )
    },
    quotaFromHeaders(headers, status, attempt, hook) {
      const data = attempt.data
      if (!data || !fromUpstream(headers, data)) return undefined
      const billingSend = billingSends.get(data)
      if (status >= 400 && billingSend && !billingSend.received) {
        // common-auth ends HTTP errors before rewriteResponse. Capture the
        // upstream status and request ID before attempt cleanup drops them.
        billingSend.received = true
        createAnthropicBillingObserver(
          billingSend.input,
          status,
          headers,
        ).finish()
      }
      if (hook?.signal.aborted) return undefined
      // An upstream 2xx refreshes the prompt cache even if its stream later
      // ends in a refusal; the touch does not depend on the stream outcome.
      if (data.route === 'oauth' && status >= 200 && status < 300)
        physicalAcceptances.set(data, { at: deps.now?.() ?? Date.now() })
      return source.quotaFromHeaders?.(headers, {
        ...contextOf(attempt, data),
        ...observedSend(data),
        status,
      })
    },
    async limitFromResponse({ status, headers, body, attempt, signal }) {
      signal?.throwIfAborted()
      const wait = <T>(work: () => Promise<T>) => raceWithSignal(signal, work)
      const data = attempt.data
      if (!data || localRefusals.get(data) === 'response_tool_names')
        return undefined
      if (!fromUpstream(headers, data))
        return wait(async () =>
          source.limitFromRelayFailure?.({
            ...contextOf(attempt, data, signal),
            status,
          }),
        )
      safeSummaries.set(data, `provider responded with HTTP ${status}`)
      // A failed response this adapter rewrote is read through its own
      // response scope, which scrubbed it while the credentials were live.
      // Once that read reaches the end the credentials are gone, so its text
      // is passed on as it is. Anything else is scrubbed here.
      const rewritten = rewrittenFailures.get(headers) === data
      const scrubber = scrubberFor(data)
      let limit: LimitSignal | undefined
      try {
        limit = await wait(async () =>
          source.limitFromResponse?.({
            ...contextOf(attempt, data, signal),
            status,
            headers,
            body: async () => {
              const text = await wait(body)
              if (rewritten) return text
              const physical = physicalSends.get(data)
              // The host can classify an HTTP error before rewriting it. Guard
              // its clone so fallback credit tokens never reach the classifier.
              const guarded = physical
                ? await readBodyText(
                    protectFallbackCreditResponse(
                      new Response(text, { status, headers }),
                      {
                        requestHeaders: physical.headers,
                        requestBodyText: physical.bodyText,
                        framing: 'http',
                      },
                    ),
                    signal,
                  )
                : text
              return scrubber.redactText(guarded)
            },
          }),
        )
      } catch (error) {
        if (!isNativeTransientAccountError(error) || !error.poolRead)
          throw error
        // A busy account file prevents rerouting, not delivery of the provider's
        // response. Let the host classify and retry that response normally.
        return undefined
      }
      const hostAttempt = hostAttempts.get(data)?.attempt
      if (
        status === 429 &&
        data.route === 'oauth' &&
        hostAttempt !== undefined
      ) {
        // common-auth ends HTTP errors before rewriteResponse. Decide while
        // provenance is live; retain only the final text for that body's rewrite.
        const message = await wait(async () =>
          source.quotaStopMessage?.({
            ...contextOf(attempt, data, signal),
            status,
            hostAttempt,
          }),
        ).catch(() => undefined)
        signal?.throwIfAborted()
        if (message !== undefined && hostAttempts.has(data))
          quotaStopMessages.set(data, message)
      }
      if (limit) classifiedForRetry.add(data)
      return limit
    },
    inspectEvent({ data: payload, event, attempt }) {
      if (
        attempt.data &&
        localRefusals.get(attempt.data) === 'response_tool_names'
      )
        return undefined
      const parsed = parseJson(payload)
      if (!isRecord(parsed)) return undefined
      const type = typeof parsed.type === 'string' ? parsed.type : event
      // Mark output at the first text, thinking or tool block so a later
      // quota error cannot trigger account migration and replay that output.
      // An empty block counts too. Hidden thinking can take minutes before any
      // visible text, and a connection lost in that time must still let the
      // reply go on. The host's retry limit bounds how often that happens.
      if (type === 'content_block_start' || type === 'content_block_delta') {
        return { outputStarted: true }
      }
      if (type === 'message_stop') {
        if (attempt.data?.route === 'api') paidStreamStops.add(attempt.data)
        return { done: true }
      }
      if (type !== 'error') return undefined
      const data = attempt.data
      // The error type and message reach both the source's classifier and
      // the host's failure record, so neither may carry this send's secrets.
      const scrubber = scrubberFor(data)
      const error = isRecord(parsed.error) ? parsed.error : {}
      // A documented Anthropic error type is kept as is, so a rate limit is
      // classified the same even after this send's redactor was disposed
      // (its send ended, its session was forgotten, or it was evicted). Any
      // other value is scrubbed like the message; once the redactor is
      // disposed it is replaced by a generic message.
      const errorType =
        typeof error.type !== 'string'
          ? undefined
          : ANTHROPIC_ERROR_TYPES.has(error.type)
            ? error.type
            : scrubber.redactText(error.type)
      const message =
        typeof error.message === 'string'
          ? scrubber.redactText(error.message)
          : undefined
      if (data?.dispatch === 'http-relay' && relayUpstream.get(data) === false)
        return undefined
      const limit = data
        ? source.limitFromStreamError?.({
            ...contextOf(attempt, data),
            ...observedSend(data),
            errorType,
            message,
          })
        : undefined
      const verdict: EventVerdict<Q> = {
        error: [errorType ?? 'error', message]
          .filter(Boolean)
          .join(': ')
          .slice(0, MAX_STREAM_ERROR_MESSAGE),
        ...(limit ? { limit } : {}),
      }
      if (data && verdict.error) safeSummaries.set(data, verdict.error)
      return verdict
    },
    limitFromError(error, attempt, hook) {
      const data = attempt.data
      // A local refusal is about the request, not the account: answering it
      // with a limit would move the same broken request to another account.
      if (!data || localRefusals.has(data)) return undefined
      // The host's error text is never re-scrubbed here: the send's
      // credentials may already be retired. The source gets the status, a
      // documented error type, and safe text recorded while the send was live.
      const safe = safeHostError(error, safeSummaries.get(data))
      // This hook has copied the failed send's classification into safe data.
      // It no longer needs the redactor's credentials to classify the error.
      release(data)
      if (hook?.signal.aborted) return undefined
      if (
        dispatchOf(data) === 'http-relay' &&
        relayUpstream.get(data) === false
      )
        return undefined
      return source.limitFromHostError?.(
        safe,
        contextOf(attempt, data, hook?.signal),
      )
    },
    async onAttemptEnd(attempt, outcome, hook) {
      const data = attempt.data
      if (!data) return
      const signal = hook?.signal
      hostAttempts.delete(data)
      if (outcome.error || outcome.status !== 429)
        quotaStopMessages.delete(data)
      const billingSend = billingSends.get(data)
      billingSends.delete(data)
      if (
        billingSend &&
        !billingSend.received &&
        !localRefusals.has(data) &&
        (dispatchOf(data) === 'direct' || relayUpstream.get(data) === true)
      )
        reportAnthropicBillingFailure(billingSend.input)
      pending.delete(data)
      // Abandonment still retires credentials and source bookkeeping even when
      // the installer passes an already-aborted signal.
      const reason = outcome.error?.reason
      if (
        reason === 'cancelled' ||
        reason === 'abandoned' ||
        (reason === undefined &&
          (outcome.status === undefined || outcome.status < 400))
      )
        release(data)
      const check = localRefusals.get(data)
      const { status, ...rest } = outcome
      const upstream =
        dispatchOf(data) !== 'http-relay' || relayUpstream.get(data) === true
      const wait = <T>(work: () => Promise<T>) => raceWithSignal(signal, work)
      let replyCompleted = false
      if (
        data.route === 'api' &&
        status !== undefined &&
        status >= 200 &&
        status < 300 &&
        !outcome.limit &&
        !outcome.error &&
        check === undefined
      ) {
        // The host can report EOF before the JSON observer parses the reply.
        // A clean HTTP end alone is not proof of an Anthropic message stop.
        // The wait is bounded like the end hook itself: if the body is never
        // read to its end, the key simply stays unavailable until idle.
        const json = paidJsonReplies.get(data)
        let jsonCompleted = false
        if (json)
          await settleWithin(
            json.then((done) => {
              jsonCompleted = done
            }),
            endTimeoutMs,
            signal,
          )
        replyCompleted = paidStreamStops.has(data) || jsonCompleted
      }
      const ended = source.onAttemptEnd?.(contextOf(attempt, data, signal), {
        ...rest,
        ...(status !== undefined && upstream ? { status } : {}),
        ...(data.route === 'api' && { replyCompleted }),
        ...(check !== undefined ? { localRefusal: { check } } : {}),
      })
      const settle = settleWithin(ended, endTimeoutMs, signal).then(
        (result) => {
          if (result === 'timed-out')
            log?.warn('the account source did not finish recording a send', {
              timeoutMs: endTimeoutMs,
            })
        },
      )
      void settle.catch(() => {})
      // A send that never reached `rewriteResponse` (the host's fetch threw,
      // say) still writes its request dump with a fixed error label, as
      // OpenCode 1 does. Sends that already dumped in `rewriteResponse` have
      // no pending entry here, so each physical attempt writes at most once.
      const pendingDump = dumpContexts.get(data)
      if (pendingDump) {
        dropDumpContext(data)
        try {
          const enabled = !signal?.aborted && (await dumpEnabledForSend(signal))
          if (enabled) {
            try {
              setDumpEnabledCore(true)
            } catch {}
            try {
              if (pendingDump.dispatch === 'http-relay') {
                // A relay send that never produced a response writes no relay
                // dump, as on OpenCode 1: the host retries direct, and that
                // direct attempt writes its own dump.
                if (outcome.status !== undefined) {
                  await wait(() =>
                    dumpRelayRequest({
                      affinity: pendingDump.affinity,
                      transport: 'http',
                      protocol: 1,
                      mode: 'full_sync',
                      status: outcome.status,
                      bodyText: pendingDump.bodyText,
                      payload: pendingDump.envelope ?? {},
                      relayBytes: pendingDump.relayBytes ?? 0,
                      ...(pendingDump.tag ? { tag: pendingDump.tag } : {}),
                    }),
                  )
                }
              } else {
                await wait(() =>
                  dumpDirectRequest({
                    affinity: pendingDump.affinity,
                    route: pendingDump.route,
                    status: outcome.status,
                    error:
                      outcome.status === undefined
                        ? DUMP_PHYSICAL_SEND_FAILED
                        : undefined,
                    bodyText: pendingDump.bodyText,
                    url: pendingDump.url,
                    method: pendingDump.method,
                    headers: pendingDump.headers,
                    ...(pendingDump.tag ? { tag: pendingDump.tag } : {}),
                  }),
                )
              }
            } catch {}
          }
        } catch {}
      }
      try {
        await settle
      } catch (error) {
        if (!signal?.aborted) throw error
      }
    },
  }

  const { rewriteResponse } = adapter
  return {
    preservesCacheTemplate: (data) => roundCacheSends.has(data),
    adapter: {
      ...adapter,
      // Recovery sends run inside this hook. Answer a refused one with a
      // response the host ends the turn on; a throw could look like a failed
      // connection.
      async rewriteResponse(input) {
        try {
          return await withCatalogTrustRefusal(async () =>
            rewriteResponse?.(input),
          )
        } catch (error) {
          if (!(error instanceof CatalogTrustRefusal)) throw error
          const { data } = input.attempt
          if (data) {
            localRefusals.set(data, 'catalog_trust')
            dropDumpContext(data)
            release(data)
          }
          if (!input.response.body?.locked)
            void input.response.body?.cancel().catch(() => {})
          return catalogTrustRefusalResponse(error)
        }
      },
    },
    discardQuotaStopMessage(data) {
      quotaStopMessages.delete(data)
    },
    bindHostAttempt(attempt, hostAttempt, hostRequestId) {
      if (
        !attempt.data ||
        disposed ||
        !Number.isInteger(hostAttempt) ||
        hostAttempt < 1
      )
        return
      hostAttempts.set(attempt.data, {
        sessionID: attempt.sessionID,
        attempt: hostAttempt,
        id: hostRequestId,
      })
      while (hostAttempts.size > maxPending) {
        const first = hostAttempts.keys().next().value
        if (first) hostAttempts.delete(first)
      }
    },
    discardUnsentBilling: (data) => {
      billingSends.delete(data)
    },
    acceptedResponse: (response) => finalAcceptances.get(response),
    dispose() {
      disposed = true
      detachedDumpLifetime.abort()
      for (const [sessionID, operations] of inProgress) {
        for (const operation of operations) operation.revoked = true
        source.forgetSession?.(sessionID)
      }
      inProgress.clear()
      pending.clear()
      hostAttempts.clear()
      quotaStopMessages = new WeakMap()
      retryAttempts.clear()
      latestPrimary.clear()
      dumpContexts.clear()
      for (const data of [...owned.keys()]) release(data)
    },
    forgetSession(sessionID) {
      latestPrimary.delete(sessionID)
      for (const [data, send] of hostAttempts)
        if (send.sessionID === sessionID) {
          hostAttempts.delete(data)
          quotaStopMessages.delete(data)
        }
      messageThreads.forget(sessionID)
      for (const operation of inProgress.get(sessionID) ?? []) {
        operation.revoked = true
      }
      inProgress.delete(sessionID)
      for (const [key, attempt] of retryAttempts) {
        if (attempt.sessionID === sessionID) retryAttempts.delete(key)
      }
      for (const [data, send] of pending) {
        if (send.sessionID === sessionID) pending.delete(data)
      }
      for (const [data, entry] of [...owned]) {
        if (entry.sessionID === sessionID) {
          quotaStopMessages.delete(data)
          release(data)
        }
      }
      for (const [data, dump] of [...dumpContexts]) {
        if (dump.affinity === sessionID) dumpContexts.delete(data)
      }
      source.forgetSession?.(sessionID)
    },
    get pendingSendCount() {
      return pending.size
    },
    get heldCredentialCount() {
      let count = 0
      for (const send of pending.values()) if (send.oauth) count++
      return count
    },
    get heldRedactorCount() {
      return owned.size
    },
    get operationsInProgress() {
      let count = 0
      for (const operations of inProgress.values()) count += operations.size
      return count
    },
  }
}
