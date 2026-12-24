import { expect, test } from 'bun:test'
import {
  buildRefreshOperationError,
  fetchOAuthQuotaSnapshot,
  formatRefreshBackoffMessage,
} from '../accounts.ts'
import { exchange, refreshClaudeOAuthToken } from '../auth.ts'
import { CODE_CALLBACK_URL } from '../constants.ts'
import { errorSummary } from '../error-summary.ts'
import { transientNetworkErrorCode } from '../network-errors.ts'
import { fetchOAuthAccountProfile } from '../oauth-profile.ts'

const code = 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
const reason = `a certificate error (${code})`
const leaf = () =>
  Object.assign(new Error('private destination in TLS error'), { code })
const node = () => new TypeError('fetch failed', { cause: leaf() })

test.each([
  ['Bun', leaf, 300],
  ['Node', node, 300],
] as const)(
  '%s refresh tries a certificate only once and keeps its usual pause',
  async (_runtime, failure, delay) => {
    let attempts = 0
    const fetchImpl = Object.assign(
      async () => {
        attempts++
        throw failure()
      },
      { preconnect: fetch.preconnect },
    )
    const error = await refreshClaudeOAuthToken({
      refreshToken: 'test-refresh',
      fetchImpl,
      baseDelayMs: 1,
    }).catch((error: unknown) => error)
    expect(attempts).toBe(1)
    expect(error).toHaveProperty('message', reason)
    expect(error).not.toHaveProperty('cause')
    expect(transientNetworkErrorCode(failure())).toBeUndefined()
    expect(errorSummary(failure()).code).toBe(code)
    const policy = buildRefreshOperationError({
      error,
      now: 0,
      accountIdentity: 'synthetic',
    })
    expect(policy.permanent).toBe(false)
    expect(formatRefreshBackoffMessage(policy, 0)).toBe(
      `Claude OAuth refresh is backed off for ${delay}s after: ${reason}`,
    )
  },
)

test('refresh still retries an ordinary Node lost connection', async () => {
  let attempts = 0
  const fetchImpl = Object.assign(
    async () => {
      if (++attempts < 3)
        throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') })
      return Response.json({ access_token: 'fresh', expires_in: 3600 })
    },
    { preconnect: fetch.preconnect },
  )
  const result = await refreshClaudeOAuthToken({
    refreshToken: 'test-refresh',
    fetchImpl,
    baseDelayMs: 1,
  })
  expect(attempts).toBe(3)
  expect(result.access).toBe('fresh')
})

test('sign-in, usage, and profile report a safe certificate reason without retrying', async () => {
  const originalFetch = globalThis.fetch
  let attempts = 0
  const fetchImpl = Object.assign(
    async () => {
      attempts++
      throw node()
    },
    { preconnect: originalFetch.preconnect },
  )
  try {
    globalThis.fetch = fetchImpl
    await expect(
      exchange('code#state', 'verifier', CODE_CALLBACK_URL, 'state'),
    ).rejects.toThrow(reason)
    expect(attempts).toBe(1)
    await expect(
      fetchOAuthQuotaSnapshot({ accessToken: 'test-access', fetchImpl }),
    ).rejects.toThrow(reason)
    expect(attempts).toBe(2)
    await expect(
      fetchOAuthAccountProfile({ accessToken: 'test-access', fetchImpl }),
    ).rejects.toThrow(reason)
    expect(attempts).toBe(3)
  } finally {
    globalThis.fetch = originalFetch
  }
})
