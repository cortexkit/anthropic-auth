import { personUuidOf, sameAccount } from './account-identity.ts'
import {
  type AccountStorage,
  getQuotaNextRefreshAt,
  type OAuthQuotaSnapshot,
  quotaSnapshotCheckedAt,
} from './accounts.ts'
import { IncludedLimits } from './included-limits.ts'
import { logger } from './logger.ts'
import type { NativeCustodyReceipt } from './native-custody.ts'
import {
  createNativeUsagePublisher,
  usageLockTimeoutReported,
} from './native-usage-publication.ts'
import type { NativeLocalPoolBinding } from './pool-binding.ts'
import {
  joinQuota,
  QuotaJoinIdentityError,
  quotaDominates,
} from './quota-join.ts'
import type { QuotaEntry } from './quota-manager.ts'

/** Recent polls kept per account; dropping an older one only skips fewer writes. */
const POLLS_PER_ACCOUNT = 4
const ACCOUNT_LIMIT = 1000

function isPoll(observation: NativeQuotaObservation) {
  return observation.entry.quota.source !== 'headers'
}

/** Join readings of one login, or undefined if they belong to different accounts. */
function joinAll(
  readings: readonly OAuthQuotaSnapshot[],
  now: number,
): OAuthQuotaSnapshot | undefined {
  let result: OAuthQuotaSnapshot | undefined
  try {
    for (const reading of readings) result = joinQuota(result, reading, now)
  } catch (error) {
    if (error instanceof QuotaJoinIdentityError) return undefined
    throw error
  }
  return result
}

export type NativeQuotaObservation = {
  lineage: string
  accountUuid: string
  /** Set on usage checks: the login that the record of used-up limits keys on. */
  login?: string
  entry: QuotaEntry
  generalExhausted: boolean
  quotaErrorClearedAt?: number
  /**
   * Set on a response-header reading from a host that routes on native
   * snapshots (OpenCode 2). The snapshot overlay then applies it while its
   * detached save is still pending, as it does for poll readings. Header
   * readings without it stay host-owned: OpenCode 1 applies its own routing
   * and display rules to them.
   */
  routeBeforeSave?: boolean
}

export function nativePollQuotaGenerallyExhausted(
  quota: OAuthQuotaSnapshot,
): boolean {
  return (['five_hour', 'seven_day'] as const).some(
    (key) => (quota[key]?.remainingPercent ?? 1) <= 0,
  )
}

export function nativeLocalQuotaLineage(
  binding: NativeLocalPoolBinding & { readonly identity: string },
): string
export function nativeLocalQuotaLineage(
  binding: NativeLocalPoolBinding | undefined,
): string | undefined
export function nativeLocalQuotaLineage(
  binding: NativeLocalPoolBinding | undefined,
) {
  return binding?.identity
    ? JSON.stringify([
        binding.storageId,
        binding.rowId,
        binding.credentialEpoch,
        binding.identity,
      ])
    : undefined
}

/**
 * One vault login. The vault can name a login by its person or by its person
 * and organization, and it renews the login's token under a new record version.
 * Usage belongs to the account, so readings taken under either name and any
 * version belong together. Two organizations of one person share this key;
 * compare the accounts with `sameAccount` as well.
 */
export function nativeVaultQuotaLineage(
  receipt: Pick<NativeCustodyReceipt, 'credentialId' | 'accountIdentity'>,
): string {
  return JSON.stringify([
    receipt.credentialId,
    receipt.accountIdentity && personUuidOf(receipt.accountIdentity),
  ])
}

/** Shared by header receipt, poll completion, routing and display; contains no credentials. */
export class NativeQuotaObservations extends Map<
  string,
  NativeQuotaObservation
> {
  /** Shared by every host session that uses this account runtime. */
  readonly includedLimits = new IncludedLimits()
  private readonly publications = createNativeUsagePublisher('quota')
  /**
   * The per-login poll record: recent polls for each account, oldest first,
   * all for one credential lineage. A header reading held in the map above
   * can take a poll's place there, so this record keeps the poll's model
   * limits and credits visible to routing and to the write-skip decision.
   */
  private readonly polls = new Map<string, NativeQuotaObservation[]>()
  /** Observations whose write the store accepted. */
  private readonly landed = new WeakSet<NativeQuotaObservation>()

  constructor(private readonly clock: () => number = Date.now) {
    super()
  }

  override set(accountId: string, observation: NativeQuotaObservation): this {
    this.delete(accountId)
    if (this.size >= ACCOUNT_LIMIT) {
      const oldest = this.keys().next().value
      if (oldest !== undefined) this.delete(oldest)
    }
    return super.set(accountId, observation)
  }

  private recordPoll(accountId: string, observation: NativeQuotaObservation) {
    const kept = (this.polls.get(accountId) ?? []).filter(
      (entry) => entry.lineage === observation.lineage,
    )
    this.polls.delete(accountId)
    if (this.polls.size >= ACCOUNT_LIMIT) {
      const oldest = this.polls.keys().next().value
      if (oldest !== undefined) this.polls.delete(oldest)
    }
    this.polls.set(accountId, [...kept, observation].slice(-POLLS_PER_ACCOUNT))
  }

  private forgetPoll(accountId: string, observation: NativeQuotaObservation) {
    const remaining = (this.polls.get(accountId) ?? []).filter(
      (entry) => entry !== observation,
    )
    if (remaining.length > 0) this.polls.set(accountId, remaining)
    else this.polls.delete(accountId)
  }

  /**
   * True when the given readings already carry every field of the
   * observation. Only readings whose write has landed, or that are strictly
   * newer, can cover it: an equal reading whose write is still pending may
   * yet fail, and the observation would then be lost.
   */
  private covered(
    others: readonly NativeQuotaObservation[],
    observation: NativeQuotaObservation,
  ) {
    const clock = quotaSnapshotCheckedAt(observation.entry.quota)
    const held = joinAll(
      others
        .filter(
          (entry) =>
            entry.lineage === observation.lineage &&
            (this.landed.has(entry) ||
              quotaSnapshotCheckedAt(entry.entry.quota) > clock),
        )
        .map((entry) => entry.entry.quota),
      this.clock(),
    )
    return quotaDominates(held, observation.entry.quota, this.clock())
  }

  quota(
    lineage: string | undefined,
    accountUuid: string | undefined,
    committed: OAuthQuotaSnapshot | undefined,
    storage: AccountStorage,
    now = Date.now(),
  ): { quota: OAuthQuotaSnapshot; clearAt?: number } | undefined {
    if (!lineage || !accountUuid) return undefined
    let result = committed
    let clearAt: number | undefined
    let matched = false
    // Committed quota, then recorded polls, then held readings: one join, so
    // the order only decides which readings are visible, not which win.
    const candidates = [...[...this.polls.values()].flat(), ...this.values()]
    for (const observation of candidates) {
      // Headers retain host-owned admission and display rules unless the
      // host asked for them to route before their save lands; otherwise
      // only polls replace the quota exposed by native snapshots before
      // publication.
      if (
        observation.entry.quota.source === 'headers' &&
        observation.routeBeforeSave !== true
      )
        continue
      if (
        observation.lineage !== lineage ||
        !sameAccount(observation.accountUuid, accountUuid) ||
        getQuotaNextRefreshAt(
          observation.entry.quota,
          storage,
          observation.entry.checkedAt,
        ) <= now
      )
        continue
      const joined = joinAll(
        result ? [result, observation.entry.quota] : [observation.entry.quota],
        now,
      )
      if (!joined) continue
      matched = true
      result = joined
      clearAt = Math.max(clearAt ?? 0, observation.quotaErrorClearedAt ?? 0)
    }
    if (!matched || !result) return undefined
    // The snapshot names this account one way; its quota has to agree, even if
    // the reading came with the vault's other form of the id.
    return {
      quota: { ...result, accountIdentity: accountUuid },
      clearAt,
    }
  }

  publish(
    accountId: string,
    observation: NativeQuotaObservation,
    write: (signal: AbortSignal) => Promise<boolean>,
  ): Promise<void> {
    const previous = this.get(accountId)
    const poll = isPoll(observation)
    if (poll && observation.login !== undefined)
      this.includedLimits.observeCheck(
        {
          credential: observation.login,
          accountIdentity: observation.accountUuid,
        },
        observation.entry.quota,
        this.clock(),
      )
    // Skip a write only when readings already on their way to the store
    // carry every field of this one. A newer clock alone is not enough: a
    // newer header reading still lacks a poll's model limits and credits.
    const recorded = poll ? (this.polls.get(accountId) ?? []) : []
    const skip = this.covered(
      poll ? recorded : previous ? [previous] : [],
      observation,
    )
    if (!skip) {
      // A poll never hides a held header reading; the poll record shows it.
      if (
        !previous ||
        previous.lineage !== observation.lineage ||
        (isPoll(previous) === poll &&
          !quotaDominates(
            previous.entry.quota,
            observation.entry.quota,
            this.clock(),
          ))
      )
        this.set(accountId, observation)
      if (poll) this.recordPoll(accountId, observation)
    }
    return this.publications.observe(
      Promise.resolve().then(async () => {
        if (skip) return
        let kept = false
        let cancelled = false
        let reported = false
        try {
          // Readings published after this one may already carry all of it.
          const later = poll
            ? (this.polls.get(accountId) ?? []).slice(
                (this.polls.get(accountId) ?? []).indexOf(observation) + 1,
              )
            : []
          if (later.length > 0 && this.covered(later, observation)) {
            kept = true
            return
          }
          kept = await write(this.publications.signal)
          if (kept) this.landed.add(observation)
        } catch (error) {
          if (
            this.publications.signal.aborted &&
            error === this.publications.signal.reason
          ) {
            cancelled = true
            throw error
          }
          reported = usageLockTimeoutReported(error)
          // A quota bookkeeping failure must not reject a successful poll.
        } finally {
          if (!kept) {
            if (this.get(accountId) === observation) this.delete(accountId)
            this.forgetPoll(accountId, observation)
            if (!cancelled && !reported)
              logger.warn('quota', 'Quota publication discarded')
          }
        }
      }),
    )
  }

  /**
   * Registers a response-header reading before its detached save starts, so
   * routing in this process sees it while the save waits on file locks. A
   * reading already covered by a held reading from the same credential record
   * and version is not registered, but it can confirm exhaustion for an
   * equivalent header reading from the same millisecond without taking over
   * its save.
   */
  hold(accountId: string, observation: NativeQuotaObservation): boolean {
    const current = this.get(accountId)
    const now = this.clock()
    if (
      current &&
      current.lineage === observation.lineage &&
      quotaDominates(current.entry.quota, observation.entry.quota, now)
    ) {
      // Display rounding can make two header readings identical even when
      // only one raw reply confirms exhaustion. Upgrade the proof only when
      // the held reading covers the same windows and has the same routing scope.
      if (
        !current.generalExhausted &&
        observation.generalExhausted &&
        !isPoll(current) &&
        !isPoll(observation) &&
        sameAccount(current.accountUuid, observation.accountUuid) &&
        (current.routeBeforeSave === true) ===
          (observation.routeBeforeSave === true) &&
        quotaSnapshotCheckedAt(current.entry.quota) ===
          quotaSnapshotCheckedAt(observation.entry.quota) &&
        quotaDominates(observation.entry.quota, current.entry.quota, now)
      )
        current.generalExhausted = true
      return false
    }
    this.set(accountId, observation)
    return true
  }

  /** Forgets a held reading whose save was refused, unless a later reading already replaced it. */
  forget(accountId: string, observation: NativeQuotaObservation): void {
    if (this.get(accountId) === observation) this.delete(accountId)
  }

  /** Preserve the writer's result while tracking its lock wait for terminal shutdown. */
  trackPublication<T>(write: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const pending = write(this.publications.signal)
    void this.publications.observe(pending)
    return pending
  }

  drain(): Promise<void> {
    return this.publications.drain()
  }

  close(): Promise<void> {
    return this.publications.close()
  }

  hasPendingPublications(): boolean {
    return this.publications.hasPending()
  }

  countDroppedPublications(count: number): void {
    this.publications.countDropped(count)
  }
}
