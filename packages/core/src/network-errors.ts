import { certificateFailure } from '@cortexkit/common-auth/certificates'

const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  // Bun's names for a connection that could not be made. It reports a failed
  // name lookup as ConnectionRefused too.
  'ConnectionRefused',
  'FailedToOpenSocket',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
])

/**
 * Bun's fixed messages for the same two failures. A saved error keeps only its
 * message, so the code must be found again from the text.
 */
const BUN_CONNECT_MESSAGES = [
  [
    'Unable to connect. Is the computer able to access the url?',
    'ConnectionRefused',
  ],
  ['Was there a typo in the url or port?', 'FailedToOpenSocket'],
] as const

function errorField(error: unknown, field: 'code' | 'message') {
  if (!error || typeof error !== 'object') return undefined
  const value = (error as Record<string, unknown>)[field]
  return typeof value === 'string' ? value : undefined
}

export function transientNetworkErrorCode(error: unknown) {
  if (certificateFailure(error, 'OpenCode')) return undefined
  const code = errorField(error, 'code')
  if (code && TRANSIENT_NETWORK_ERROR_CODES.has(code)) return code

  const message =
    error instanceof Error
      ? error.message
      : (errorField(error, 'message') ?? String(error))
  if (message.includes('fetch failed')) return 'ECONNRESET'
  return (
    BUN_CONNECT_MESSAGES.find(([text]) => message.includes(text))?.[1] ??
    [...TRANSIENT_NETWORK_ERROR_CODES].find((candidate) =>
      message.includes(candidate),
    )
  )
}

export function isTransientNetworkError(error: unknown) {
  return transientNetworkErrorCode(error) !== undefined
}
