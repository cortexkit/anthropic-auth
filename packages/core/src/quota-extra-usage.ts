import {
  type AccountStorage,
  getQuotaCheckIntervalMs,
  getScopedQuotaWindowForModel,
  isKillswitchEnabled,
  killswitchPassesPolicy,
  type OAuthQuotaSnapshot,
  quotaEnabled,
  quotaSnapshotHasStandardWindows,
  quotaSnapshotPassesPolicy,
  quotaWindowHasReset,
} from './accounts.ts'
import type { ConfirmedRefusals } from './confirmed-refusals.ts'
import { extraUsagePollCheckedAt } from './quota-join.ts'
import { getUseExtraUsage } from './routing.ts'
import {
  type StickyQuotaBlocker,
  stickyQuotaAdmissionIsFresh,
  stickyQuotaBlockerInForce,
} from './sticky-routing.ts'

export function extraUsagePollIsFresh(
  quota: OAuthQuotaSnapshot | undefined,
  storage: AccountStorage | null,
  now = Date.now(),
) {
  const pollAt = extraUsagePollCheckedAt(quota, now)
  return (
    pollAt > 0 &&
    pollAt <= now &&
    now - pollAt < getQuotaCheckIntervalMs(storage)
  )
}

type ForegroundQuotaInput = {
  quota: OAuthQuotaSnapshot | undefined
  storage: AccountStorage | null
  accountId: string
  modelId?: string
  routingAdmission?: boolean
  now?: number
}

/** A missing or stale budget leaves foreground admission to the usual quota policy. */
export function foregroundExtraUsagePolicy(
  input: ForegroundQuotaInput & {
    confirmed?: ConfirmedRefusals
    login?: string
    requestIncluded?: StickyQuotaBlocker
  },
) {
  const { quota, storage, modelId, confirmed, login, now = Date.now() } = input
  if (!getUseExtraUsage(storage) || !extraUsagePollIsFresh(quota, storage, now))
    return undefined
  const confirmedReasons = new Set<StickyQuotaBlocker['reason']>()
  const raw = confirmed?.includedWindowBlocker(
    login,
    modelId,
    quota,
    now,
    confirmedReasons,
  )
  const included =
    input.requestIncluded ??
    raw ??
    stickyQuotaBlockerInForce({ quota, modelId, now })
  const overage = confirmed?.extraUsageBlocker(login, now, modelId)
  const extra =
    included &&
    grantExtraUsage({
      ...input,
      now,
      confirmedIncluded: included,
      confirmedReasons,
      overageRefused: !!overage,
    })
  return {
    included,
    extra,
    overage,
    blocked:
      !!overage ||
      (!!included && quota?.extraUsage?.exhausted === false && !extra),
  }
}

/**
 * Requests the plugin sends by itself, such as cache warm-ups, stop when the
 * included quota is exhausted: with extra usage on they must not charge it, and
 * with it off nothing more may be sent.
 */
export function backgroundExtraUsageBlocked(input: {
  quota: OAuthQuotaSnapshot | undefined
  storage: AccountStorage | null
  modelId?: string
  confirmed?: ConfirmedRefusals
  login?: string
  accountIdentity?: string
  now?: number
}) {
  const { quota, storage, modelId, confirmed, login, now = Date.now() } = input
  if (!getUseExtraUsage(storage))
    return Boolean(
      confirmed?.includedLimits.blocker({
        login: login && {
          credential: login,
          accountIdentity: input.accountIdentity,
        },
        model: modelId,
        quota,
        storage,
        now,
      }) ||
        confirmed?.blocker(login, modelId, quota, now) ||
        stickyQuotaBlockerInForce({ quota, modelId, now }),
    )
  return Boolean(
    confirmed?.extraUsageBlocker(login, now, modelId) ||
      confirmed?.includedWindowBlocker(login, modelId, quota, now) ||
      stickyQuotaBlockerInForce({ quota, modelId, now }),
  )
}

type ExtraUsageGrantInput = ForegroundQuotaInput & {
  confirmedIncluded?: StickyQuotaBlocker
  confirmedReasons?: ReadonlySet<StickyQuotaBlocker['reason']>
  overageRefused?: boolean
}

/** Foreground only: returns the included limit the login can serve beyond. */
export function foregroundExtraUsage(input: ExtraUsageGrantInput) {
  const now = input.now ?? Date.now()
  if (
    !getUseExtraUsage(input.storage) ||
    !extraUsagePollIsFresh(input.quota, input.storage, now)
  )
    return undefined
  return grantExtraUsage({ ...input, now })
}

function grantExtraUsage(
  input: ExtraUsageGrantInput,
): StickyQuotaBlocker | undefined {
  const { quota, storage, accountId, modelId } = input
  const now = input.now ?? Date.now()
  if (
    input.overageRefused ||
    quota?.extraUsage?.exhausted !== false ||
    (quotaSnapshotHasStandardWindows(quota)
      ? !stickyQuotaAdmissionIsFresh(quota, storage, now, modelId)
      : quotaWindowHasReset(getScopedQuotaWindowForModel(quota, modelId), now))
  )
    return undefined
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
