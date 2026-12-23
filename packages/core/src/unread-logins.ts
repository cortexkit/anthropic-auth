import {
  getQuotaCheckIntervalMs,
  getScopedQuotaWindowForModel,
  quotaBackoffActive,
  quotaSnapshotCheckedAt,
  quotaSnapshotHasStandardWindows,
  quotaWindowHasReset,
} from './accounts.ts'
import { nativeAccountPolicy } from './native-account-runtime.ts'
import {
  type NativeAccountSnapshot,
  type NativeAccountView,
  nativeAccountCanServe,
} from './native-account-view.ts'
import { hasUnreadAccount } from './native-local-refusal.ts'
import type { QuotaManager } from './quota-manager.ts'
import { auxiliaryRequestSignal, raceWithSignal } from './request-abort.ts'
import { getRoutingMode } from './routing.ts'
import { stickyQuotaAdmissionIsFresh } from './sticky-routing.ts'

type UsedUpLogins = { readonly size: number; has(id: string): boolean }

/** Logins of a refused request whose usage is unknown; see `unreadUsage`. */
export type UnreadUsage = {
  /** Every other login that could serve has used up an included limit. */
  besideUsedUp: boolean
  /** When the first of these logins may be checked again, if that is known. */
  nextCheckAt?: number
}

function hasCurrentReading(
  { quota }: NativeAccountView,
  { policyStorage }: NativeAccountSnapshot,
  model: string | undefined,
  now: number,
) {
  // A Claude plan without limits has no windows, so only its age counts.
  return quotaSnapshotHasStandardWindows(quota)
    ? stickyQuotaAdmissionIsFresh(quota, policyStorage, now, model)
    : !quotaWindowHasReset(getScopedQuotaWindowForModel(quota, model), now) &&
        now - quotaSnapshotCheckedAt(quota) <
          getQuotaCheckIntervalMs(policyStorage)
}

/** Logins that can't serve only because there is no current usage reading. */
function unreadLogins(
  snapshot: NativeAccountSnapshot,
  usedUp: UsedUpLogins,
  model: string | undefined,
  now: number,
) {
  return snapshot.accounts.filter(
    (account) =>
      account.type === 'oauth' &&
      nativeAccountCanServe(account) &&
      account.state !== 'needs_reauth' &&
      !account.localAuthDecline &&
      (account.localRefreshBackoffUntil ?? 0) <= now &&
      !usedUp.has(account.id) &&
      !hasCurrentReading(account, snapshot, model, now) &&
      // Without the killswitch or a strict floor, an unread login may serve.
      // sticky-balanced places no chat on one in any case.
      (getRoutingMode(snapshot.policyStorage) === 'sticky-balanced' ||
        [account, { ...account, quota: undefined }].some(
          (row) =>
            nativeAccountPolicy(row, snapshot, model).status === 'blocked',
        )),
  )
}

/** For the text and the waiting time of a refusal: what is unknown, if anything. */
export function unreadUsage(
  snapshot: NativeAccountSnapshot,
  usedUp: UsedUpLogins,
  model?: string,
  now = Date.now(),
): UnreadUsage | undefined {
  const unread = unreadLogins(snapshot, usedUp, model, now)
  if (!unread.length && !hasUnreadAccount(snapshot, usedUp)) return undefined
  const checks = unread.flatMap(({ lastQuotaRefreshError: error }) =>
    error?.nextRetryAt !== undefined && quotaBackoffActive(error, now)
      ? [error.nextRetryAt]
      : [],
  )
  return {
    besideUsedUp: usedUp.size > 0,
    ...(checks.length > 0 && { nextCheckAt: Math.min(...checks) }),
  }
}

/**
 * Before a request is refused: get a reading of a login that can't serve only
 * because it has none; see `QuotaManager.checkForRefusedMessage` for when that
 * is allowed. True when a login may serve now, so that the host should choose
 * once more. The request waits no longer than one usage check may take; a
 * check that is still running then ends on its own and saves its reading.
 */
export async function readUnreadLogins(input: {
  read: () => Promise<NativeAccountSnapshot>
  usedUp: (snapshot: NativeAccountSnapshot) => UsedUpLogins
  quotaManager: QuotaManager
  model?: string
  signal?: AbortSignal | null
  now?: () => number
}): Promise<boolean> {
  const { read, usedUp, quotaManager, model, signal, now = Date.now } = input
  const deadline = auxiliaryRequestSignal(signal)
  const getReading = async () => {
    const snapshot = await read()
    const unread = unreadLogins(snapshot, usedUp(snapshot), model, now())
    if (getRoutingMode(snapshot.policyStorage) === 'fallback-first')
      unread.sort((a, b) => Number(a.id === 'main') - Number(b.id === 'main'))
    for (const account of unread) {
      if (deadline.aborted) return false
      const row = snapshot.policyStorage.accounts.find(
        ({ id }) => id === account.id,
      )
      const found = await quotaManager.checkForRefusedMessage(
        {
          id: account.id,
          accountIdentity: account.accountIdentity,
          authLineage: row?.type === 'oauth' ? row : undefined,
        },
        async () => {
          const current = await read()
          const view = current.accounts.find(({ id }) => id === account.id)
          return {
            hasReading:
              !!view && hasCurrentReading(view, current, model, now()),
            error: view?.lastQuotaRefreshError,
          }
        },
      )
      if (!found) continue
      const current = await read()
      const view = current.accounts.find(({ id }) => id === account.id)
      if (
        view &&
        !usedUp(current).has(view.id) &&
        nativeAccountPolicy(view, current, model).status === 'allowed'
      )
        return true
    }
    return false
  }
  try {
    return await raceWithSignal(deadline, getReading)
  } catch {
    signal?.throwIfAborted()
    return false
  }
}
