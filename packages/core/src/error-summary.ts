import { constants as osConstants } from 'node:os'
import { types as utilTypes } from 'node:util'
import { certificateFailure } from '@cortexkit/common-auth/certificates'
import { transientNetworkErrorCode } from './network-errors.ts'

/**
 * Closed lists for error facts that may appear in logs, traces, menus, RPC
 * replies and sidebar state. An exception's message, stack and name/code fields
 * can hold file paths, bearer tokens or a provider's reply, so only these names
 * and codes (plus Node's OS errno names and HTTP status codes) are kept.
 */
const ERROR_NAMES: ReadonlySet<string> = new Set([
  // Built-in and DOM error names.
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'EvalError',
  'URIError',
  'AggregateError',
  'DOMException',
  'AbortError',
  'TimeoutError',
  'NetworkError',
  'SecurityError',
  'NotFoundError',
  'InvalidStateError',
  'OperationError',
  'QuotaExceededError',
  // Anthropic SDK and AI SDK error names.
  'APIError',
  'APIConnectionError',
  'APIConnectionTimeoutError',
  'APITimeoutError',
  'AuthenticationError',
  'PermissionDeniedError',
  'RateLimitError',
  'InternalServerError',
  'BadRequestError',
  'UnprocessableEntityError',
  'AI_APICallError',
  'AI_RetryError',
  'AI_DownloadError',
  'AI_NoSuchModelError',
  'AI_ToolExecutionError',
  'AI_NoOutputGeneratedError',
  // Plugin, common-auth and client error classes.
  'NativeLocalReauthError',
  'StateLayoutFileError',
  'StateLayoutCrash',
  'PoolSnapshotChanged',
  'PoolUnreadable',
  'StateLayoutRollbackRefused',
  'MoveRefused',
  'StateLayoutOwnershipError',
  'StateLayoutRefusalError',
  'SseFrameTooLargeError',
  'SettingsRefusal',
  'SettingsRecreationRefusal',
  'SettingsAdoptionRefusal',
  'SettingsWriteError',
  'UnknownSettingsStateCopyError',
  'InvalidStateRepairError',
  'RoutingRefusalError',
  'TrailingAssistantHistoryError',
  'RelocatedError',
  'RelayWebSocketConnectionResetError',
  'QuotaJoinIdentityError',
  'ProviderErrorSourceOversizedError',
  'NativePoolBindingError',
  'NativeAuthorityError',
  'PoolOperationError',
  'AnthropicOAuthOriginError',
  'ClaudeGatewayProxyRefusal',
  'NativeVaultQuotaPolicyError',
  'NativeVaultNoAccountError',
  'NativeVaultActivationError',
  'NativeVaultEnrollmentError',
  'NativePiAuthSlotError',
  'NativeRuntimeError',
  'NativeRosterSeedError',
  'NativeQuotaCodecError',
  'NativeMigrationError',
  'NativeSetupSettingsWriteError',
  'NativeMigrationProjectionError',
  'NativeMigrationProofError',
  'NativeHostAuthError',
  'NativeHostAuthWriteError',
  'NativeCustodyError',
  'NativeCustodyActivationError',
  'NativeAccountReadError',
  'NativeAccountRefusal',
  'NativeMigrationSourceError',
  'NativeTransientAccountError',
  'HolderRegistrationError',
  'FallbackCreditResponseTooLargeError',
  'CustodyTombstoneRefreshError',
  'CustodyTombstoneLoginError',
  'ClaudeUnsupportedAccessError',
  'CacheKeepPrewarmError',
  'CacheKeepWarmRefusal',
  'CatalogTrustRefusal',
  'ClaudeOAuthRefreshError',
  'LockContentionError',
  'LockOwnershipError',
  'ClaustrumConsumerError',
  'LocalRefreshRefusal',
  'NativeAnthropicNoAccountError',
  'NativeAnthropicRevokedError',
  'NativeAnthropicTransportRefusal',
  'NativeAnthropicLocalRefusal',
  'NativeAnthropicStateRefusal',
  'UnsafeToolNameResponseError',
  'SetupRefusal',
  'SetupCommandError',
  'ProcessInspectionError',
  'ProcessFenceViolationError',
  'EffortMarkerCorrelationError',
  'NativeCredentialUnavailableError',
  'NativeCredentialChangedError',
  'NativeModelPolicyError',
  'NativeUnsupportedCredentialError',
  'PiNativeQuotaPolicyRefusal',
  'PiForkRefusal',
  'RelayAuthorizationError',
  'OpenCode2AuthError',
  'AccountLimitError',
  'ClaustrumUnreachableError',
  'ClaustrumCredentialError',
])

const ERROR_CODES: ReadonlySet<string> = new Set([
  // Vault custody refusal codes.
  'closed',
  'not-enrolled',
  'invalid-token',
  'unavailable',
  'vault-unreachable',
  'identity-changed',
  'identity-unasserted',
  'insufficient-validity',
  'invalid-material',
  'not-active',
  'route-unavailable',
  'route-declined',
  'no-receipt',
  'unsafe-file',
  'invalid-state',
  'wrong-consumer',
  'roster-busy',
  'host-slot-login',
  'host-slot-placeholder',
  'placeholder-refresh',
  'invalid-order',
  'migration-busy',
  'ownership-lost',
  // Native runtime storage codes.
  'invalid-runtime',
  'unsafe-runtime',
  'runtime-io',
  'runtime-busy',
  'runtime-conflict',
  'publication-refused',
  'relay-inconsistent',
  'relay-not-default-location',
  'relay-account-home-unknown',
  // State layout and holder registration codes.
  'conflict',
  'moved-elsewhere',
  'move-unfinished-elsewhere',
  'other-dataset',
  'marker-unreadable',
  'restore-unfinished',
  'busy',
  'unsafe',
  'unexpected-data',
  'restore-refused',
  'io-failed',
  'lock-timeout',
  'managed-folder',
  'malformed',
  // Account refusal codes.
  'account-policy',
  'account-unavailable',
  'credential-changed',
  'invalid-grant',
  // Bun, socket and undici transport codes (several are absent from osConstants.errno).
  'ConnectionRefused',
  'FailedToOpenSocket',
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_HEADERS_OVERFLOW',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_RESPONSE_STATUS_CODE',
  'UND_ERR_INVALID_ARG',
  'UND_ERR_INVALID_RETURN_VALUE',
  'UND_ERR_ABORTED',
  'UND_ERR_CLIENT_DESTROYED',
  'UND_ERR_CLIENT_CLOSED',
  'UND_ERR_SOCKET',
  'UND_ERR_NOT_SUPPORTED',
  'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH',
  'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
  'UND_ERR_INFO',
  'UND_ERR_RES_EXCEEDED_MAX_SIZE',
  'UND_ERR_PRX_TLS',
  // Private-files and common Node internal codes.
  'ERR_PRIVATE_FILES_SECURITY',
  'ERR_PRIVATE_FILES_UNAVAILABLE',
  'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_ARG_VALUE',
  'ERR_OUT_OF_RANGE',
  'ERR_BUFFER_OUT_OF_BOUNDS',
  'ERR_BUFFER_TOO_LARGE',
  'ERR_UNKNOWN_ENCODING',
  'ERR_INVALID_STATE',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'ERR_HTTP2_STREAM_ERROR',
  'ERR_HTTP2_INVALID_STREAM',
  'ERR_HTTP_INVALID_HEADER_VALUE',
  'ERR_HTTP_HEADERS_SENT',
  'ERR_SOCKET_CLOSED',
  'ERR_SOCKET_BAD_PORT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ERR_INVALID_URL',
])

export type ErrorLogSummary = {
  /** Error class name from a fixed list, or `'unknown'`. */
  name: string
  /** Allowlisted `error.code`, `HTTP_<status>`, network code, or `'unknown'`. */
  code: string
}

/**
 * Reads a data property without invoking getters or proxy traps. A found
 * accessor shadows the prototype chain and yields undefined, as in JS.
 */
function dataField(target: object, key: string, chain: boolean): unknown {
  let current: object | null = target
  for (let depth = 0; depth < 8 && current !== null; depth += 1) {
    if (utilTypes.isProxy(current)) return undefined
    const descriptor = Object.getOwnPropertyDescriptor(current, key)
    if (descriptor !== undefined)
      return 'value' in descriptor ? descriptor.value : undefined
    if (!chain) return undefined
    current = Object.getPrototypeOf(current)
  }
  return undefined
}

/** The first allowed code on the error or on up to three nested causes. */
export function errorCodeInCauses(
  error: unknown,
  allowed: ReadonlySet<string>,
): string | undefined {
  for (let depth = 0; depth < 4; depth++) {
    if (typeof error !== 'object' || error === null || utilTypes.isProxy(error))
      return undefined
    const code = dataField(error, 'code', false)
    if (typeof code === 'string' && allowed.has(code)) return code
    error = dataField(error, 'cause', false)
  }
  return undefined
}

const domExceptionName = Object.getOwnPropertyDescriptor(
  DOMException.prototype,
  'name',
)?.get

/** Names of errors that end a body read although its connection did not break. */
const DELIBERATE_READ_ENDS: ReadonlySet<unknown> = new Set([
  'AbortError',
  'SseFrameTooLargeError',
  'FallbackCreditResponseTooLargeError',
])

/**
 * True when a body read failed by itself, as when its connection breaks.
 * False for an abort, for our own size limits, and for thrown values that no
 * runtime reports for a read. Never calls a getter or proxy trap that the
 * value brings along.
 */
export function isBrokenRead(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || utilTypes.isProxy(error))
    return false
  if (error instanceof DOMException)
    return !DELIBERATE_READ_ENDS.has(domExceptionName?.call(error))
  return (
    utilTypes.isNativeError(error) &&
    !DELIBERATE_READ_ENDS.has(dataField(error, 'name', true))
  )
}

export function isAllowedErrorCode(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (ERROR_CODES.has(value) ||
      Object.hasOwn(osConstants.errno, value) ||
      certificateFailure({ code: value }, 'OpenCode') !== undefined)
  )
}

export function certificateErrorCode(error: unknown): string | undefined {
  // Check the error and up to three causes without invoking getters or proxy traps.
  for (let depth = 0; depth < 4; depth++) {
    if (typeof error !== 'object' || error === null || utilTypes.isProxy(error))
      return undefined
    const failure = certificateFailure(
      { code: dataField(error, 'code', false) },
      'OpenCode',
    )
    if (failure) return failure.code
    error = dataField(error, 'cause', false)
  }
  return undefined
}

export type CertificateErrorReason = `a certificate error (${string})`

export function certificateErrorReason(
  error: unknown,
): CertificateErrorReason | undefined {
  const code = certificateErrorCode(error)
  return code ? `a certificate error (${code})` : undefined
}

export function savedCertificateErrorReason(
  message: string,
): string | undefined {
  const code = /^a certificate error \(([A-Z_]+)\)$/.exec(message)?.[1]
  return certificateErrorReason({ code })
}

export function safeCertificateError(error: unknown): Error | undefined {
  const code = certificateErrorCode(error)
  if (code)
    return Object.assign(new Error(`a certificate error (${code})`), { code })
}

function safeCode(error: object): string {
  const certificate = certificateErrorCode(error)
  if (certificate) return certificate
  const rawCode = dataField(error, 'code', false)
  if (isAllowedErrorCode(rawCode)) return rawCode
  const rawStatus =
    dataField(error, 'status', false) ?? dataField(error, 'statusCode', false)
  if (
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
  )
    return `HTTP_${rawStatus}`
  // Node's fetch wraps socket failures in a TypeError whose `cause` holds the
  // socket code; reading only that closed code keeps the useful fact.
  const cause = dataField(error, 'cause', false)
  if (
    cause !== null &&
    typeof cause === 'object' &&
    !utilTypes.isProxy(cause)
  ) {
    const causeCode = dataField(cause, 'code', false)
    if (isAllowedErrorCode(causeCode)) return causeCode
  }
  const rawMessage = dataField(error, 'message', false)
  // transientNetworkErrorCode returns only members of its fixed code list.
  return (
    transientNetworkErrorCode({
      code: typeof rawCode === 'string' ? rawCode : '',
      message: typeof rawMessage === 'string' ? rawMessage : '',
    }) ?? 'unknown'
  )
}

/**
 * Closed `{ name, code }` summary of a caught value for logs and traces. Never
 * returns exception text, stack frames, URLs, paths or provider text, never
 * invokes getters, and never throws (hostile or non-object inputs give
 * `{ name: 'unknown', code: 'unknown' }`).
 */
export function errorSummary(error: unknown): ErrorLogSummary {
  try {
    if (typeof error !== 'object' || error === null || utilTypes.isProxy(error))
      return { name: 'unknown', code: 'unknown' }
    const rawName = dataField(error, 'name', true)
    return {
      name:
        typeof rawName === 'string' && ERROR_NAMES.has(rawName)
          ? rawName
          : 'unknown',
      code: safeCode(error),
    }
  } catch {
    return { name: 'unknown', code: 'unknown' }
  }
}

/**
 * A single fixed reason string for a field that expects text: a caller-written
 * fixed `reason` phrase (which step failed) followed by the closed class name
 * and code in parentheses. `reason` must be a literal written in the source,
 * never a caught or stored message.
 */
export function errorReason(
  error: unknown,
  reason = 'operation failed',
): string {
  const certificate = certificateErrorReason(error)
  if (certificate) return `${reason}: ${certificate}`
  const summary = errorSummary(error)
  // The plain class name tells a reader nothing beyond "an error". Nor does
  // TypeError beside a code: Node and Bun 1.4 throw it when fetch can't connect.
  if (
    summary.name === 'Error' ||
    (summary.name === 'TypeError' && summary.code !== 'unknown')
  )
    summary.name = 'unknown'
  if (summary.name !== 'unknown' && summary.code !== 'unknown')
    return `${reason} (${summary.name}, ${summary.code})`
  if (summary.code !== 'unknown') return `${reason} (${summary.code})`
  if (summary.name !== 'unknown') return `${reason} (${summary.name})`
  return reason
}
