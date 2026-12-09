import {
  type AccountStorage,
  getScopedQuotaWindowForModel,
  isKillswitchEnabled,
  killswitchPassesPolicy,
  type OAuthQuotaSnapshot,
  quotaEnabled,
  quotaFieldSource,
  quotaPollCheckedAt,
  quotaSnapshotHasStandardWindows,
  quotaSnapshotPassesPolicy,
  quotaWindowHasReset,
} from './accounts.ts'
import { getUseExtraUsage } from './routing.ts'
import {
  type StickyQuotaBlocker,
  stickyQuotaBlockerInForce,
} from './sticky-routing.ts'

export function extraUsagePollHasRoom(quota: OAuthQuotaSnapshot | undefined) {
  // Only a usage check supplies the budget; response headers cannot reopen it.
  return (
    quota?.extraUsage?.exhausted === false &&
    quotaFieldSource(quota, 'extraUsage') === 'poll' &&
    quotaPollCheckedAt(quota) > 0
  )
}

/** Foreground only: returns the included limit the login can serve beyond. */
export function foregroundExtraUsage(input: {
  quota: OAuthQuotaSnapshot | undefined
  storage: AccountStorage | null
  accountId: string
  modelId?: string
  confirmedIncluded?: StickyQuotaBlocker
  confirmedReasons?: ReadonlySet<StickyQuotaBlocker['reason']>
  overageRefused?: boolean
  routingAdmission?: boolean
  now?: number
}): StickyQuotaBlocker | undefined {
  const { quota, storage, accountId, modelId } = input
  if (
    !getUseExtraUsage(storage) ||
    input.overageRefused ||
    !extraUsagePollHasRoom(quota)
  )
    return undefined
  const now = input.now ?? Date.now()
  const included =
    input.confirmedIncluded ??
    stickyQuotaBlockerInForce({ quota, modelId, now })
  if (!included) return undefined
  // When Thalamus names a login, it owns quota policy. The local overage
  // refusal check still applies so the same denied request is not sent again.
  if (input.routingAdmission) return included
  if (!quotaSnapshotHasStandardWindows(quota)) return undefined
  const scoped = getScopedQuotaWindowForModel(quota, modelId)
  for (const window of [quota.five_hour, quota.seven_day, scoped]) {
    if (
      window &&
      (!Number.isFinite(window.remainingPercent) ||
        quotaWindowHasReset(window, now))
    )
      return undefined
  }
  // A real refusal can prove a window is empty before the poll catches up.
  // Use that evidence for the user's floor instead of the older percentage.
  const effective = { ...quota }
  const confirmed = (reason: StickyQuotaBlocker['reason']) =>
    reason === included.reason || input.confirmedReasons?.has(reason)
  for (const [field, reason] of [
    ['five_hour', 'five-hour'],
    ['seven_day', 'seven-day'],
  ] as const) {
    if (confirmed(reason))
      effective[field] = {
        checkedAt: now,
        ...quota[field],
        usedPercent: 100,
        remainingPercent: 0,
      }
  }
  // The scoped killswitch uses an inclusive threshold. A confirmed zero
  // cannot pass even when the last poll didn't know about the scoped window.
  if (confirmed('model-scoped') && isKillswitchEnabled(storage))
    return undefined
  if (
    !quotaSnapshotPassesPolicy(effective, storage) ||
    !killswitchPassesPolicy(
      effective,
      storage,
      accountId === 'main' ? undefined : accountId,
      modelId,
      now,
    )
  )
    return undefined
  if (quotaEnabled(storage)) {
    const floor = storage?.quota?.minimumRemaining?.scoped ?? 0
    if (
      floor > 0 &&
      (confirmed('model-scoped') || (scoped && scoped.remainingPercent < floor))
    )
      return undefined
  }
  return included
}
