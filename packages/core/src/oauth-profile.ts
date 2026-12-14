import { readClaudeOAuthIdentity } from './account-identity.ts'
import type { OAuthAccountProfile, ProviderAccountUuid } from './accounts.ts'
import { assertNotCustodyTombstone } from './claustrum.ts'
import { auxiliaryRequestSignal, raceWithSignal } from './request-abort.ts'

const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile'

export const PROFILE_TTL_MS = 7 * 24 * 60 * 60 * 1000

type ProfileRequest = {
  accessToken: string
  accountIdentity?: string
  providerAccountUuid?: ProviderAccountUuid
  fetchImpl?: typeof fetch
  now?: () => number
  signal?: AbortSignal
}

export async function fetchOAuthAccountProfile(
  input: ProfileRequest,
): Promise<OAuthAccountProfile> {
  const { profile } = await fetchOAuthProfile(input)
  if (!profile)
    throw new Error('Claude profile response is missing account metadata')
  return profile
}

export async function fetchOAuthProfile(input: ProfileRequest) {
  // The bearer value is guarded where it becomes a header, like every other builder.
  assertNotCustodyTombstone(input.accessToken, 'anthropic')
  const signal = auxiliaryRequestSignal(input.signal)
  const response = await raceWithSignal(signal, () =>
    (input.fetchImpl ?? fetch)(PROFILE_URL, {
      method: 'GET',
      // The bearer is an OAuth token; never let a redirect carry it elsewhere.
      redirect: 'error',
      signal,
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        Accept: 'application/json',
        'anthropic-beta': 'oauth-2025-04-20',
      },
    }),
  )
  if (!response.ok) {
    throw new Error(`Claude profile check failed: ${response.status}`)
  }
  const value = (await raceWithSignal(signal, () => response.json())) as {
    account?: { uuid?: unknown }
    organization?: {
      uuid?: unknown
      organization_type?: unknown
      rate_limit_tier?: unknown
    }
  }
  const tier = value.organization?.rate_limit_tier
  const orgType = value.organization?.organization_type
  const identity = readClaudeOAuthIdentity(value)
  if (
    typeof tier !== 'string' ||
    tier.trim() === '' ||
    typeof orgType !== 'string' ||
    orgType.trim() === ''
  ) {
    return { identity, profile: undefined }
  }
  const profile: OAuthAccountProfile = {
    tier,
    orgType,
    checkedAt: input.now?.() ?? Date.now(),
    ...(input.accountIdentity !== undefined && {
      accountIdentity: input.accountIdentity,
    }),
    ...(input.providerAccountUuid !== undefined && {
      providerAccountUuid: input.providerAccountUuid,
    }),
  }
  return { identity, profile }
}

/** Identity checks after a refresh or at Pi startup do not own a display request. */
export const fetchDetachedOAuthProfile = fetchOAuthProfile

export function oauthProfileMatchesIdentity(
  profile: OAuthAccountProfile | undefined,
  accountIdentity: string | undefined,
) {
  if (!profile) return false
  if (accountIdentity === undefined) return true
  return (
    profile.accountIdentity === undefined ||
    profile.accountIdentity === accountIdentity
  )
}

export function oauthProfileIsFresh(
  profile: OAuthAccountProfile | undefined,
  now = Date.now(),
) {
  return Boolean(
    profile &&
      Number.isFinite(profile.checkedAt) &&
      now >= profile.checkedAt &&
      now - profile.checkedAt < PROFILE_TTL_MS,
  )
}

export function formatOAuthAccountTier(
  profile: OAuthAccountProfile | undefined,
): string | undefined {
  const match = profile?.tier.match(/^default_claude_max_(\d+)x$/)
  if (!match) return undefined
  const label = `Max ${match[1]}x`
  return profile?.orgType === 'claude_team' ? `Team · ${label}` : label
}
