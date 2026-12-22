import { vaultRouteId } from '@cortexkit/common-auth/claustrum'
import { personUuidOf } from './account-identity.ts'
import type { AccountStorage } from './accounts.ts'

/**
 * Give vault accounts the limits a user saved before the vault named their
 * organization. An older plugin gave such a login a new route id, so its limits
 * stayed under the id built from its credential and person. Limits saved under
 * an account's current route id win. The result is for reading only: the user's
 * settings still hold the earlier entry.
 */
export function withEarlierVaultLimits(
  storage: AccountStorage,
): AccountStorage {
  const saved = storage.killswitch?.accounts
  if (!saved || !storage.accounts?.length) return storage
  const present = new Set(storage.accounts.map((account) => account.id))
  let limits: typeof saved | undefined
  for (const account of storage.accounts) {
    if (
      account.type !== 'oauth' ||
      !account.claustrumScopedCredentialId ||
      !account.anthropicAccountUuid ||
      saved[account.id]
    )
      continue
    // The earlier id names the credential too, so a second organization that
    // was added beside this one can't take these limits. A sign-in to another
    // organization that replaced the login keeps its credential and does take
    // them. That is accepted: a limit can only hold requests back.
    const earlier = vaultRouteId(
      account.claustrumScopedCredentialId,
      personUuidOf(account.anthropicAccountUuid),
    )
    if (present.has(earlier) || !saved[earlier]) continue
    limits ??= { ...saved }
    limits[account.id] = saved[earlier]
    delete limits[earlier]
  }
  return limits
    ? { ...storage, killswitch: { ...storage.killswitch, accounts: limits } }
    : storage
}
