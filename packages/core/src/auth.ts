import {
  type ClaudeOAuthIdentity,
  readClaudeOAuthIdentity,
} from './account-identity.ts'
import { assertNotCustodyTombstone } from './claustrum.ts'
import {
  AUTHORIZE_URLS,
  AXIOS_USER_AGENT,
  CLIENT_ID,
  CODE_CALLBACK_URL,
  OAUTH_SCOPES,
  REFRESH_SCOPE,
  TOKEN_URL,
} from './constants.ts'
import { logger } from './logger.ts'
import { isTransientNetworkError } from './network-errors.ts'
import { generatePKCE } from './pkce.ts'
import { auxiliaryRequestSignal, raceWithSignal } from './request-abort.ts'

type CallbackParams = {
  code: string
  state: string
}

export function parseRetryAfterHeader(
  value: string | undefined | null,
): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds)
  const date = Date.parse(value)
  if (Number.isFinite(date)) {
    const delta = Math.ceil((date - Date.now()) / 1000)
    return delta > 0 ? delta : undefined
  }
  return undefined
}

export class ClaudeOAuthRefreshError extends Error {
  /** Parsed Retry-After value in seconds, if the server provided one. */
  public readonly retryAfter: number | undefined

  /**
   * Duck-typed marker: any error carrying `isRefreshError: true` arms the
   * refresh backoff in consumers that receive it (recordQuotaRefreshError).
   * Provider-agnostic — shared-core extraction of anthropic-auth and
   * openai-auth relies on this field instead of instanceof.
   */
  public readonly isRefreshError = true

  constructor(
    public readonly status: number,
    public readonly body: string,
    retryAfterHeader?: string | null,
  ) {
    super(`Claude OAuth refresh failed: ${status} — ${body}`)
    this.name = 'ClaudeOAuthRefreshError'
    this.retryAfter = parseRetryAfterHeader(retryAfterHeader ?? undefined)
  }
}

export function isInvalidGrantResponse(
  status: number | undefined,
  body: string,
): boolean {
  if (status !== 400) return false
  try {
    return oauthErrorType(JSON.parse(body)) === 'invalid_grant'
  } catch {
    return /\binvalid_grant\b/.test(body)
  }
}

function oauthErrorType(body: unknown): unknown {
  if (!body || typeof body !== 'object' || !('error' in body)) return undefined
  const error = body.error
  return error && typeof error === 'object' && 'type' in error
    ? error.type
    : error
}

// An unknown error value can contain an authorization code or token.
const SAFE_TOKEN_ERROR_TYPES: ReadonlySet<string> = new Set([
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
  'invalid_request_error',
  'authentication_error',
  'rate_limit_error',
  'api_error',
  'overloaded_error',
])

export type ClaudeOAuthRefreshResult = {
  access: string
  refresh: string
  expires: number
  expiresIn: number
  authLineageId?: string
}

export async function refreshClaudeOAuthToken(input: {
  refreshToken: string
  authLineageId?: string
  fetchImpl?: typeof fetch
  now?: () => number
  maxRetries?: number
  baseDelayMs?: number
  setTimeoutImpl?: typeof globalThis.setTimeout
}): Promise<ClaudeOAuthRefreshResult> {
  assertNotCustodyTombstone(input.refreshToken, 'anthropic')
  if (typeof input.refreshToken !== 'string' || !input.refreshToken.trim()) {
    throw new Error('Local OAuth refresh credential is unavailable')
  }
  const fetchImpl = input.fetchImpl ?? fetch
  const maxRetries = input.maxRetries ?? 2
  const baseDelayMs = input.baseDelayMs ?? 500
  const setTimeoutImpl = input.setTimeoutImpl ?? globalThis.setTimeout

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (attempt > 0) {
        const delay = baseDelayMs * 2 ** (attempt - 1)
        await new Promise((resolve) => setTimeoutImpl(resolve, delay))
      }

      const signal = auxiliaryRequestSignal()
      const response = await raceWithSignal(signal, () =>
        fetchImpl(TOKEN_URL, {
          signal,
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/plain, */*',
            'User-Agent': AXIOS_USER_AGENT,
          },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: input.refreshToken,
            client_id: CLIENT_ID,
            scope: REFRESH_SCOPE,
          }),
        }),
      )

      if (!response.ok) {
        if (response.status >= 500 && attempt < maxRetries) {
          await raceWithSignal(signal, async () =>
            response.body?.cancel(),
          ).catch(() => {})
          continue
        }
        const body = await raceWithSignal(signal, () => response.text()).catch(
          () => '',
        )
        throw new ClaudeOAuthRefreshError(
          response.status,
          body,
          response.headers.get('retry-after'),
        )
      }

      const json = (await raceWithSignal(signal, () => response.json())) as {
        access_token: string
        refresh_token?: string
        expires_in: number
      }
      const refreshedAt = input.now?.() ?? Date.now()

      return {
        access: json.access_token,
        refresh: json.refresh_token ?? input.refreshToken,
        expires: refreshedAt + json.expires_in * 1000,
        expiresIn: json.expires_in,
        authLineageId: input.authLineageId,
      }
    } catch (error) {
      if (error instanceof ClaudeOAuthRefreshError) throw error
      if (attempt < maxRetries && isTransientNetworkError(error)) continue
      throw error
    }
  }

  throw new Error('Token refresh exhausted all retries')
}

export type AuthorizationResult = {
  url: string
  redirectUri: string
  state: string
  verifier: string
}

function generateState() {
  return crypto.randomUUID().replace(/-/g, '')
}

type PasteFailureReason =
  | 'missing-state'
  | 'empty-part'
  | 'invalid-format'
  | 'state-mismatch'

function parseCallbackInput(
  input: string,
): CallbackParams | PasteFailureReason {
  const trimmed = input.trim()
  let urlParams: URLSearchParams | undefined

  try {
    urlParams = new URL(trimmed).searchParams
    const code = urlParams.get('code')
    const state = urlParams.get('state')
    if (code && state) {
      return { code, state }
    }
  } catch {
    // Fall through to legacy/manual formats.
  }

  const hashSplits = trimmed.split('#')
  if (hashSplits.length === 2 && hashSplits[0] && hashSplits[1]) {
    return { code: hashSplits[0], state: hashSplits[1] }
  }

  const params = new URLSearchParams(trimmed)
  const code = params.get('code')
  const state = params.get('state')
  if (code && state) {
    return { code, state }
  }

  if (!trimmed || hashSplits.length === 2) return 'empty-part'
  if (hashSplits.length > 2) return 'invalid-format'
  const parsed = urlParams ?? params
  if (parsed.get('code') === '' || parsed.get('state') === '')
    return 'empty-part'
  return parsed.has('state') ? 'invalid-format' : 'missing-state'
}

async function exchangeCode(
  callback: CallbackParams,
  verifier: string,
  redirectUri: string,
): Promise<ExchangeResult> {
  // Give sign-in more time than a background refresh: the code is single-use.
  const signal = AbortSignal.timeout(60_000)
  try {
    const result = await raceWithSignal(signal, () =>
      fetch(TOKEN_URL, {
        signal,
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain, */*',
          'User-Agent': AXIOS_USER_AGENT,
        },
        body: JSON.stringify({
          code: callback.code,
          state: callback.state,
          grant_type: 'authorization_code',
          client_id: CLIENT_ID,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      }),
    )

    if (!result.ok) {
      const body: unknown = await raceWithSignal(signal, () =>
        result.json(),
      ).catch(() => undefined)
      const errorType = oauthErrorType(body)
      logger.warn('oauth', 'Claude token endpoint rejected sign-in', {
        status: result.status,
        errorType:
          typeof errorType === 'string' && SAFE_TOKEN_ERROR_TYPES.has(errorType)
            ? errorType
            : 'other',
      })
      return { type: 'failed' }
    }

    const json = (await raceWithSignal(signal, () => result.json())) as {
      refresh_token: string
      access_token: string
      expires_in: number
      account?: { uuid?: unknown }
      organization?: { uuid?: unknown }
    }

    const exchangeIdentity = readClaudeOAuthIdentity(json)
    return {
      type: 'success',
      refresh: json.refresh_token,
      access: json.access_token,
      expires: Date.now() + json.expires_in * 1000,
      ...(exchangeIdentity && { exchangeIdentity }),
    }
  } catch (error) {
    if (signal.aborted) return { type: 'failed' }
    throw error
  }
}

export async function authorize(
  mode: 'max' | 'console',
): Promise<AuthorizationResult> {
  const pkce = await generatePKCE()
  const state = generateState()

  const url = new URL(AUTHORIZE_URLS[mode], import.meta.url)
  url.searchParams.set('code', 'true')
  url.searchParams.set('client_id', CLIENT_ID)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', CODE_CALLBACK_URL)
  url.searchParams.set('scope', OAUTH_SCOPES.join(' '))
  url.searchParams.set('code_challenge', pkce.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', state)

  return {
    url: url.toString(),
    redirectUri: CODE_CALLBACK_URL,
    state,
    verifier: pkce.verifier,
  }
}

export type ClaudeOAuthLoginCredential = {
  refresh: string
  access: string
  expires: number
  exchangeIdentity?: ClaudeOAuthIdentity
}

export function verifiedClaudeOAuthAccountIdentity(
  bootstrap: string | undefined,
  credential: ClaudeOAuthLoginCredential,
): string {
  if (!bootstrap?.trim()) throw new Error('Missing account identity')
  const { exchangeIdentity } = credential
  if (
    exchangeIdentity &&
    bootstrap.toLowerCase() !== exchangeIdentity.accountUuid
  )
    throw new Error('Exchanged account identity does not match bootstrap')
  return exchangeIdentity?.organizationUuid
    ? `${exchangeIdentity.accountUuid}:${exchangeIdentity.organizationUuid}`
    : bootstrap
}

export type ExchangeResult =
  | ({ type: 'success' } & ClaudeOAuthLoginCredential)
  | { type: 'failed' }

function refusePaste(reason: PasteFailureReason): ExchangeResult {
  logger.warn('oauth', 'Claude sign-in refused the pasted code', { reason })
  return { type: 'failed' }
}

export async function exchange(
  input: string,
  verifier: string,
  redirectUri: string,
  expectedState?: string,
): Promise<ExchangeResult> {
  const callback = parseCallbackInput(input)
  if (typeof callback === 'string') return refusePaste(callback)

  if (expectedState && callback.state !== expectedState) {
    return refusePaste('state-mismatch')
  }

  return exchangeCode(callback, verifier, redirectUri)
}
