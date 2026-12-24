/**
 * Unified quota cache and API gateway.
 *
 * Single source of truth for main + fallback quota state. All consumers
 * share one QuotaManager instance so they see the same in-memory cache.
 * Handles deduplication, rate-limiting (429 backoff), and staleness.
 */

import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  acquireRefreshFileLock,
  isChangingLockRecord,
  LockContentionError,
  LockOwnershipError,
  withLock,
} from '@cortexkit/common-auth/fs'
import { sameAccount } from './account-identity.ts'
import type {
  AccountOperationError,
  AccountStorage,
  OAuthAccount,
  OAuthQuotaSnapshot,
} from './accounts.ts'
import {
  buildQuotaOperationError,
  fetchOAuthQuotaSnapshot,
  getAccountStoragePath,
  getPersistedMainQuota,
  getQuotaCheckIntervalMs,
  getQuotaNextRefreshAt,
  getQuotaRefreshEveryNRequests,
  getScopedQuotaWindowForModel,
  isQuotaPolicyAuthError,
  mergeMainQuotaErrorClearedAt,
  quotaBackoffActive,
  quotaCheckFailedOnTheWay,
  quotaFieldSource,
  quotaSnapshotCheckedAt,
  quotaWindowHasReset,
} from './accounts.ts'
import { certificateErrorCode } from './error-summary.ts'
import { isLockFolderRefusal } from './lock-folder.ts'
import { logger } from './logger.ts'
import {
  type NativeAccountSnapshot,
  nativeAccountCanServe,
  sameAuthLineage,
} from './native-account-view.ts'
import {
  headerOnlyQuota,
  joinQuota,
  quotaAccountsConflict,
} from './quota-join.ts'
import { AUXILIARY_REQUEST_TIMEOUT_MS } from './request-abort.ts'
import { parseQuotaResetTime } from './reset-time.ts'

export { tokenFingerprint } from './token-fingerprint.ts'

import { tokenFingerprint } from './token-fingerprint.ts'

// Capture real setTimeout before tests can mock globalThis.setTimeout
const nativeSetTimeout = globalThis.setTimeout

/**
 * The default pause between physical quota calls: a real timer that does not
 * keep the process alive. It returns the timer's promise directly, without an
 * async wrapper, so awaiting it takes the same turns as an inline timer.
 */
function pauseOnRealTimer(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const id = nativeSetTimeout(resolve, ms)
    if (typeof id === 'object' && 'unref' in id) id.unref()
  })
}

const QUOTA_POLL_LOCK_TTL_MS = 30_000
const MAIN_QUOTA_LOCK = 'opencode-main-quota-refresh'
let warnedUnlockedPoll = false

type QuotaPollLock = {
  assertOwned(): Promise<void>
  release(): Promise<void>
}

/**
 * Both hosts lock polls beside OpenCode's account file. On a machine with only
 * Pi that folder doesn't exist, and creating it would make setup report
 * OpenCode as installed, so the lock goes beside the host's own pool file.
 */
async function quotaPollLockTarget(hostPoolPath?: () => Promise<string>) {
  const shared = getAccountStoragePath()
  if (!hostPoolPath) return shared
  try {
    await stat(dirname(shared))
    return shared
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return hostPoolPath()
  }
}

/**
 * Take the lock that keeps other processes from polling the same usage, or
 * return null while one of them holds it. The lock only prevents duplicate
 * requests: the account store saves readings under its own lock and joins them
 * by their timestamps. So when the folder isn't private and no lock can be
 * created there, the poll goes ahead without one. Any other failure throws.
 */
async function acquireQuotaPollLock(
  name: string,
  hostPoolPath?: () => Promise<string>,
): Promise<QuotaPollLock | null> {
  const path = await quotaPollLockTarget(hostPoolPath)
  try {
    const lock = await acquireRefreshFileLock({
      name,
      path,
      ttlMs: QUOTA_POLL_LOCK_TTL_MS,
    })
    if (!lock) return null
    return {
      assertOwned: () => assertPollLockOwned(lock),
      // A lock that can't be removed expires by itself. Reporting that would
      // turn a finished poll into a failed one.
      release: () => lock.release().catch(() => {}),
    }
  } catch (error) {
    if (isChangingLockRecord(error, path, name)) return null
    if (!isLockFolderRefusal(error)) throw error
    return unlockedPoll()
  }
}

function assertPollLockOwned(lock: { assertOwned(): Promise<void> }) {
  return lock.assertOwned().catch((cause) => {
    // A sign-in refresh before the poll can outlast the lease. That is
    // harmless until another process takes the lock over, and refusing
    // here would put the account into quota backoff.
    if (
      cause instanceof LockOwnershipError &&
      cause.details.expectedOwnerId !== undefined &&
      cause.details.expectedOwnerId === cause.details.observedOwnerId
    )
      return
    // common-auth's message names the file, and this error can be shown
    // as the account's quota error.
    throw new Error('Quota refresh lock ownership was lost', { cause })
  })
}

function unlockedPoll(): QuotaPollLock {
  if (!warnedUnlockedPoll) {
    warnedUnlockedPoll = true
    logger.warn(
      'quota',
      'usage checks run without a lock because its folder is not private',
    )
  }
  return { assertOwned: async () => {}, release: async () => {} }
}

/**
 * Run `check` with the same lock, after waiting for a check that holds it now.
 * A holder finishes within the time a usage check may take, so the wait ends
 * then too. Undefined when the lock is still held.
 */
async function withQuotaPollLock<T>(
  name: string,
  hostPoolPath: (() => Promise<string>) | undefined,
  check: (lock: QuotaPollLock) => Promise<T>,
): Promise<T | undefined> {
  let started = false
  try {
    return await withLock(
      await quotaPollLockTarget(hostPoolPath),
      {
        name,
        ttlMs: QUOTA_POLL_LOCK_TTL_MS,
        timeoutMs: AUXILIARY_REQUEST_TIMEOUT_MS,
      },
      (lock) => {
        started = true
        return check({
          assertOwned: () => assertPollLockOwned(lock),
          // withLock releases it.
          release: async () => {},
        })
      },
    )
  } catch (error) {
    if (started) throw error
    if (error instanceof LockContentionError) return undefined
    if (!isLockFolderRefusal(error)) throw error
    return check(unlockedPoll())
  }
}

/**
 * Until when messages leave a login's usage alone, because a check that one of
 * them made has failed. Shared by every manager in this process: each project
 * in an OpenCode server has its own.
 */
const failedMessageChecks = new Map<string, number>()

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type QuotaEntry = {
  quota: OAuthQuotaSnapshot
  refreshAfter: number // Unix ms — earliest next refresh
  // Receipt/observation time; current headers expose no authoritative server
  // ordering field, so cross-response ordering is intentionally last-write-wins.
  checkedAt: number
}

export type QuotaRefreshResult = {
  quota: OAuthQuotaSnapshot
  /** False when backoff or a cross-process lock served the existing cache. */
  fetched: boolean
}

/**
 * Why a quota reading is wanted, passed to fetchQuotaSnapshot unchanged.
 * Vault custody uses it to decide whether insula's background quota cache
 * may answer instead of a usage GET (see NativeVaultQuotaPurpose); omitted
 * means poll the provider directly.
 */
export type QuotaReadingPurpose = 'background' | 'admission'

type QuotaPollReply = (quota: OAuthQuotaSnapshot) => void

/** Use the raw reply: merging with older quota can retain an omitted zero. */
export function quotaPollProvesGeneralExhaustion(
  quota: OAuthQuotaSnapshot,
  now = Date.now(),
): boolean {
  return (['five_hour', 'seven_day'] as const).some((key) => {
    const window = quota[key]
    return (
      quotaFieldSource(quota, key) === 'poll' &&
      window !== undefined &&
      window.remainingPercent <= 0 &&
      typeof window.resetsAt === 'string' &&
      parseQuotaResetTime(window.resetsAt) > now
    )
  })
}

/** What is known now about the usage of a login that a message needs. */
export type QuotaLoginState = {
  hasReading: boolean
  error?: AccountOperationError
}

/** Insula is still fetching or its upstream failed; preserve quota without recording a poll. */
export class QuotaRefreshDeferred extends Error {}

/** Pace a physical usage GET and verify the selected credential is still eligible before sending. */
export type QuotaRequestDispatch = (
  send: () => Promise<Response>,
  revalidate: () => Promise<void>,
) => Promise<Response>

export type QuotaManagerOptions = {
  storage: AccountStorage | null
  fetchImpl?: typeof fetch
  /**
   * This callback checks or obtains credentials before its own HTTP request.
   * accessToken may be empty when the host uses a native pool or vault instead
   * of keeping a token in its quota settings snapshot. Pass dispatch into the
   * native quota operation so every physical GET, including a retry, is paced
   * only after admission and rechecks host custody and credential eligibility
   * after the spacing wait.
   */
  fetchQuotaSnapshot?: (
    request: {
      kind: 'main' | 'fallback'
      accountId: string | undefined
      accessToken: string
      purpose?: QuotaReadingPurpose
      onPollReply?: QuotaPollReply
    },
    dispatch: QuotaRequestDispatch,
  ) => Promise<OAuthQuotaSnapshot>
  /**
   * This host's own account pool file. Usage polls lock beside it when
   * OpenCode's config folder doesn't exist.
   */
  hostPoolPath?: () => Promise<string>
  now?: () => number
  /**
   * Waits before a physical usage GET until the minimum gap since the previous
   * one has passed. It receives the milliseconds still to wait, measured with
   * `now`, and is called only when that remainder is positive. Defaults to a
   * real timer that does not keep the process alive. Tests pass one that
   * records the requested wait and resolves at once.
   */
  pauseBetweenQuotaCalls?: (ms: number) => Promise<void>
  onMainQuotaFetched?: (
    quota: OAuthQuotaSnapshot,
    checkedAt: number,
    tokenFingerprint: string,
    fetchStartedAt: number,
    quotaErrorGeneration: number,
    quotaErrorClearedAt: number | undefined,
  ) => void
  onApiError?: (
    error: AccountOperationError,
    quotaErrorGeneration: number,
  ) => void
  onFallbackQuotaFetched?: (
    accountId: string,
    quota: OAuthQuotaSnapshot,
    checkedAt: number,
    fetchStartedAt: number,
  ) => void
  onFallbackApiError?: (accountId: string, error: AccountOperationError) => void
}

/**
 * Join a reading into what this manager already holds for the same account.
 * A held reading for a different account is replaced, not joined.
 */
function joinHeldQuota(
  held: OAuthQuotaSnapshot | undefined,
  incoming: OAuthQuotaSnapshot,
  now: number,
): OAuthQuotaSnapshot {
  return joinQuota(
    held && !quotaAccountsConflict(held, incoming) ? held : undefined,
    incoming,
    now,
  )
}

/** Whether two known or unknown main accounts are the same one. */
function sameMain(a: string | undefined, b: string | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && sameAccount(a, b))
}

/** Of two ids of one account, the one that also names its organization. */
function fullerId(a: string | undefined, b: string | undefined) {
  return (a?.length ?? 0) > (b?.length ?? 0) ? a : b
}

// ---------------------------------------------------------------------------
// Class
// ---------------------------------------------------------------------------

export class QuotaManager {
  // --- State ---
  private main: QuotaEntry | null = null
  private mainAccountId: string | undefined
  private mainQuotaIdentityKnown = false
  private mainQuotaIdentityStrict = false
  private mainGeneration = 0
  private mainQuotaErrorGeneration = 0
  private mainQuotaErrorClearedAt: number | undefined
  private fallbacks = new Map<string, QuotaEntry>()
  private fallbackAuthLineages = new Map<string, string | undefined>()
  private fallbackGenerations = new Map<string, number>()

  // --- Inflight deduplication ---
  private inflightMain: Promise<QuotaRefreshResult> | null = null
  // When this process last started a main usage poll, whatever its outcome.
  // Bounds the header-only staleness rule below: a usage 403 deliberately does
  // not arm quota backoff, so without this a failing poll would repeat on
  // every request that checks main staleness.
  // Bound to the account it polled for, so a poll for a previous main account
  // never delays the first poll of a new one.
  private lastMainPollAttempt:
    | { accountId: string | undefined; at: number }
    | undefined
  private inflightMainAccountId: string | undefined
  private inflightMainAccessToken: string | undefined
  private inflightMainToken = 0
  private inflightFallbacks = new Map<string, Promise<QuotaRefreshResult>>()
  /** When a check last found another one of the same login running. */
  private busyLogins = new Map<string, number>()
  /** Checks for messages that would be refused, by route id. */
  private refusedMessageChecks = new Map<string, Promise<boolean>>()

  // --- Rate-limiting (scoped per route so a fallback 429 never backs off the
  // main account or vice versa) ---
  private mainLastApiError: AccountOperationError | undefined = undefined
  private fallbackApiErrors = new Map<string, AccountOperationError>()

  // --- Serial API gate (prevents concurrent quota API calls) ---
  private apiGate: Promise<unknown> = Promise.resolve()
  private lastApiCallAt: number | undefined

  // --- Config ---
  private storage: AccountStorage | null
  private readonly fetchImpl: typeof fetch
  private readonly fetchQuotaSnapshot: QuotaManagerOptions['fetchQuotaSnapshot']
  private readonly hostPoolPath: QuotaManagerOptions['hostPoolPath']
  private readonly now: () => number
  private readonly pauseBetweenQuotaCalls: (ms: number) => Promise<void>
  private readonly onMainQuotaFetched: QuotaManagerOptions['onMainQuotaFetched']
  private readonly onApiError: QuotaManagerOptions['onApiError']
  private readonly onFallbackQuotaFetched: QuotaManagerOptions['onFallbackQuotaFetched']
  private readonly onFallbackApiError: QuotaManagerOptions['onFallbackApiError']

  constructor(opts: QuotaManagerOptions) {
    this.storage = opts.storage
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.fetchQuotaSnapshot = opts.fetchQuotaSnapshot
    this.hostPoolPath = opts.hostPoolPath
    this.now = opts.now ?? Date.now
    this.pauseBetweenQuotaCalls =
      opts.pauseBetweenQuotaCalls ?? pauseOnRealTimer
    this.onMainQuotaFetched = opts.onMainQuotaFetched
    this.onApiError = opts.onApiError
    this.onFallbackQuotaFetched = opts.onFallbackQuotaFetched
    this.onFallbackApiError = opts.onFallbackApiError

    this.seedMainFromStorage(opts.storage, opts.storage?.mainAccountId)
    this.seedMainBackoffFromStorage(opts.storage)
  }

  // =========================================================================
  // Get (synchronous, from cache)
  // =========================================================================

  /**
   * Cached main quota entry, scoped to the account behind the main credential.
   * An unresolved identity keeps a retained cache unverified rather than exposing it.
   */
  getMain(mainAccountId?: string): QuotaEntry | null {
    if (!sameMain(this.mainAccountId, mainAccountId)) return null
    if (
      this.mainQuotaIdentityKnown &&
      this.mainQuotaIdentityStrict &&
      (mainAccountId === undefined ||
        !sameMain(this.main?.quota.accountIdentity, mainAccountId))
    ) {
      return null
    }
    return this.main
  }

  /**
   * Cached fallback quota entry, scoped to the configured account id.
   */
  getFallback(
    accountId: string,
    account?: Pick<OAuthAccount, 'authLineageId'>,
  ): QuotaEntry | null {
    this.bindFallbackLineage(accountId, account)
    return this.fallbacks.get(accountId) ?? null
  }

  /** A configured transport obtains its own credentials; policy snapshots need no tokens. */
  canFetchWithoutAccessToken(): boolean {
    return Boolean(this.fetchQuotaSnapshot)
  }

  getAllFallbacks(): Map<string, QuotaEntry> {
    return this.fallbacks
  }

  // =========================================================================
  // Set (manual inject — seeding from persisted account.quota on boot)
  // =========================================================================

  setMain(mainAccountId: string | undefined, entry: QuotaEntry): void {
    this.mainAccountId = mainAccountId
    this.main = entry
  }

  clearMain(): void {
    this.mainAccountId = undefined
    this.main = null
  }

  /** Bind quota state to the account behind the current main credential. */
  setMainQuotaAccountIdentity(
    accountIdentity: string | undefined,
    strict = true,
    force = false,
  ): number | undefined {
    const previousIdentityKnown = this.mainQuotaIdentityKnown
    const previousAccountIdentity = this.mainAccountId
    // A late answer can still name only the person. That is no reason to forget
    // the organization.
    if (
      !force &&
      accountIdentity &&
      previousAccountIdentity &&
      sameAccount(previousAccountIdentity, accountIdentity)
    )
      accountIdentity = fullerId(previousAccountIdentity, accountIdentity)
    if (
      !force &&
      previousIdentityKnown &&
      this.mainQuotaIdentityStrict === strict &&
      accountIdentity !== undefined &&
      previousAccountIdentity !== undefined &&
      previousAccountIdentity !== accountIdentity &&
      sameAccount(previousAccountIdentity, accountIdentity)
    ) {
      // The same login under a longer id. Its usage, its backoff and
      // a poll already on its way all still belong to it.
      this.mainAccountId = accountIdentity
      if (this.main?.quota.accountIdentity !== undefined)
        this.main = {
          ...this.main,
          quota: { ...this.main.quota, accountIdentity },
        }
      if (this.mainLastApiError?.accountIdentity !== undefined)
        this.mainLastApiError = { ...this.mainLastApiError, accountIdentity }
      return undefined
    }
    const changed =
      force ||
      !previousIdentityKnown ||
      this.mainAccountId !== accountIdentity ||
      this.mainQuotaIdentityStrict !== strict
    this.mainQuotaIdentityKnown = true
    this.mainQuotaIdentityStrict = strict
    if (!changed) return undefined

    this.mainGeneration += 1
    this.mainAccountId = accountIdentity
    if (force) {
      this.main = null
      this.mainLastApiError = undefined
      this.mainQuotaErrorGeneration += 1
      this.mainQuotaErrorClearedAt = mergeMainQuotaErrorClearedAt(
        this.mainQuotaErrorClearedAt,
        this.now(),
      )
    } else if (
      accountIdentity !== undefined &&
      !sameMain(this.main?.quota.accountIdentity, accountIdentity)
    ) {
      this.main = null
    }
    if (
      accountIdentity !== undefined &&
      this.mainLastApiError &&
      (this.mainLastApiError.accountIdentity !== undefined
        ? !sameAccount(this.mainLastApiError.accountIdentity, accountIdentity)
        : previousIdentityKnown &&
          previousAccountIdentity !== undefined &&
          !sameAccount(previousAccountIdentity, accountIdentity))
    ) {
      this.mainLastApiError = undefined
      this.mainQuotaErrorGeneration += 1
      this.mainQuotaErrorClearedAt = mergeMainQuotaErrorClearedAt(
        this.mainQuotaErrorClearedAt,
        this.now(),
      )
      return this.mainQuotaErrorGeneration
    }
    return undefined
  }

  setFallback(
    accountId: string,
    entry: QuotaEntry,
    account: Pick<OAuthAccount, 'authLineageId'> | undefined,
  ): void {
    this.bindFallbackLineage(accountId, account)
    this.fallbacks.set(accountId, entry)
  }

  clearFallback(accountId: string): void {
    this.fallbackGenerations.set(
      accountId,
      (this.fallbackGenerations.get(accountId) ?? 0) + 1,
    )
    this.fallbacks.delete(accountId)
    this.fallbackApiErrors.delete(accountId)
    this.inflightFallbacks.delete(QuotaManager.fallbackInflightKey(accountId))
  }

  pushMainFromHeaders(
    mainAccountId: string | undefined,
    incoming: OAuthQuotaSnapshot,
  ): QuotaEntry {
    const checkedAt = incoming.checkedAt ?? this.now()
    const quota = joinHeldQuota(
      sameMain(this.mainAccountId, mainAccountId) &&
        (!this.mainQuotaIdentityKnown ||
          !this.mainQuotaIdentityStrict ||
          sameMain(this.main?.quota.accountIdentity, mainAccountId))
        ? this.main?.quota
        : undefined,
      headerOnlyQuota({
        ...incoming,
        ...(mainAccountId !== undefined && { accountIdentity: mainAccountId }),
      }),
      this.now(),
    )
    const entry = {
      quota,
      checkedAt,
      refreshAfter: getQuotaNextRefreshAt(quota, this.storage, checkedAt),
    }
    this.setMain(
      sameMain(this.mainAccountId, mainAccountId)
        ? fullerId(this.mainAccountId, mainAccountId)
        : mainAccountId,
      entry,
    )
    return entry
  }

  pushFallbackFromHeaders(
    accountId: string,
    incoming: OAuthQuotaSnapshot,
    account: Pick<OAuthAccount, 'authLineageId'> | undefined,
  ): QuotaEntry | null {
    if (!this.acceptFallbackQuotaObservation(accountId, account)) return null
    const checkedAt = incoming.checkedAt ?? this.now()
    const quota = joinHeldQuota(
      this.fallbacks.get(accountId)?.quota,
      headerOnlyQuota({
        ...incoming,
        accountIdentity: accountId,
      }),
      this.now(),
    )
    const entry = {
      quota,
      checkedAt,
      refreshAfter: getQuotaNextRefreshAt(quota, this.storage, checkedAt),
    }
    this.fallbacks.set(accountId, entry)
    return entry
  }

  // =========================================================================
  // Refresh (async, deduplicated, rate-limited)
  // =========================================================================

  async refreshMain(
    mainAccountIdOrAccessToken: string | undefined,
    accessToken?: string,
    expectedIdentityGeneration?: number,
    purpose?: QuotaReadingPurpose,
    onPollReply?: QuotaPollReply,
    forMessage = purpose === 'admission',
  ): Promise<OAuthQuotaSnapshot> {
    const mainAccountId = mainAccountIdOrAccessToken
    const credential = accessToken ?? mainAccountIdOrAccessToken
    if (!credential && !this.canFetchWithoutAccessToken())
      throw new Error('Main OAuth access token is unavailable')
    return (
      await this.refreshMainWithMetadata(
        mainAccountId,
        credential,
        expectedIdentityGeneration,
        purpose,
        onPollReply,
        forMessage,
      )
    ).quota
  }

  async refreshMainWithMetadata(
    mainAccountIdOrAccessToken: string | undefined,
    accessToken?: string,
    expectedIdentityGeneration?: number,
    purpose?: QuotaReadingPurpose,
    // Called only for a raw reply from a poll dispatched for this caller.
    onPollReply?: QuotaPollReply,
    // A message made this check; see `checkForRefusedMessage`.
    forMessage = purpose === 'admission',
  ): Promise<QuotaRefreshResult> {
    const effectiveAccountId = mainAccountIdOrAccessToken
    const credential = accessToken ?? mainAccountIdOrAccessToken
    if (!credential && !this.canFetchWithoutAccessToken())
      throw new Error('Main OAuth access token is unavailable')
    if (
      expectedIdentityGeneration !== undefined &&
      (this.mainGeneration !== expectedIdentityGeneration ||
        !sameMain(this.mainAccountId, effectiveAccountId))
    ) {
      throw new Error('Main quota identity changed before refresh')
    }
    if (!sameMain(this.mainAccountId, effectiveAccountId)) {
      this.main = null
      this.mainAccountId = effectiveAccountId
      if (this.mainQuotaIdentityKnown) this.mainGeneration += 1
    }

    const generation = this.mainGeneration
    if (
      this.inflightMain &&
      sameMain(this.inflightMainAccountId, effectiveAccountId) &&
      this.inflightMainAccessToken === credential
    ) {
      if (!onPollReply) return this.inflightMain
      // The joined reply is not proof for this caller. Queue one of its own
      // after the shared work settles so any backoff it set still applies.
      await this.inflightMain.catch(() => {})
      if (
        this.mainGeneration !== generation ||
        !sameMain(this.mainAccountId, effectiveAccountId)
      )
        throw new Error('Main quota identity changed before refresh')
    }

    // Rate-limit — if API recently 429'd, return stale or throw
    if (this.isBackedOff()) {
      if (this.main && sameMain(this.mainAccountId, effectiveAccountId)) {
        return { quota: this.main.quota, fetched: false }
      }
      throw new Error('Quota API rate-limited — try again later')
    }

    return this._startMain(
      effectiveAccountId,
      credential,
      generation,
      purpose,
      onPollReply,
      forMessage,
    )
  }

  private _startMain(
    accountId: string | undefined,
    accessToken: string | undefined,
    generation: number,
    purpose: QuotaReadingPurpose | undefined,
    onPollReply: QuotaPollReply | undefined,
    forMessage: boolean,
    heldLock?: QuotaPollLock,
  ): Promise<QuotaRefreshResult> {
    this.inflightMainAccountId = accountId
    this.inflightMainAccessToken = accessToken
    const inflightToken = ++this.inflightMainToken
    this.inflightMain = this._fetchMain(
      accountId,
      accessToken ?? '',
      generation,
      inflightToken,
      purpose,
      onPollReply,
      forMessage,
      heldLock,
    )
    return this.inflightMain
  }

  async refreshFallback(
    accountId: string,
    accessToken: string,
    account: Pick<OAuthAccount, 'authLineageId'> | undefined,
    purpose?: QuotaReadingPurpose,
    forMessage = purpose === 'admission',
  ): Promise<OAuthQuotaSnapshot> {
    return (
      await this.refreshFallbackWithMetadata(
        accountId,
        accessToken,
        account,
        purpose,
        forMessage,
      )
    ).quota
  }

  async refreshFallbackWithMetadata(
    accountId: string,
    accessToken: string,
    account: Pick<OAuthAccount, 'authLineageId'> | undefined,
    purpose?: QuotaReadingPurpose,
    // A message made this check; see `checkForRefusedMessage`.
    forMessage = purpose === 'admission',
  ): Promise<QuotaRefreshResult> {
    if (!accessToken && !this.canFetchWithoutAccessToken()) {
      throw new Error('Fallback OAuth access token is unavailable')
    }
    this.bindFallbackLineage(accountId, account)
    const inflightKey = QuotaManager.fallbackInflightKey(accountId)
    const inflight = this.inflightFallbacks.get(inflightKey)
    if (inflight) return inflight

    // Rate-limit — scoped to THIS fallback account only
    if (this.isFallbackBackedOff(accountId)) {
      const cached = this.getFallback(accountId)
      if (cached) return { quota: cached.quota, fetched: false }
      throw new Error('Quota API rate-limited — try again later')
    }

    return this._startFallback(
      accountId,
      accessToken,
      account,
      purpose,
      forMessage,
    )
  }

  private _startFallback(
    accountId: string,
    accessToken: string,
    account: Pick<OAuthAccount, 'authLineageId'> | undefined,
    purpose: QuotaReadingPurpose | undefined,
    forMessage: boolean,
    heldLock?: QuotaPollLock,
  ): Promise<QuotaRefreshResult> {
    const inflightKey = QuotaManager.fallbackInflightKey(accountId)
    const generation = this.fallbackGenerations.get(accountId) ?? 0
    const promise = this._fetchFallback(
      accountId,
      accessToken,
      generation,
      account,
      purpose,
      forMessage,
      heldLock,
    )
    this.inflightFallbacks.set(inflightKey, promise)
    void promise.then(
      () => {
        if (this.inflightFallbacks.get(inflightKey) === promise) {
          this.inflightFallbacks.delete(inflightKey)
        }
      },
      () => {
        if (this.inflightFallbacks.get(inflightKey) === promise) {
          this.inflightFallbacks.delete(inflightKey)
        }
      },
    )
    return promise
  }

  /**
   * The last chance of a message that is about to be refused, for a login that
   * can't serve only because its usage is unknown. If another check of the
   * login is running, in any project or process, wait for it. If that brought
   * no reading, check the login once more, although it is in backoff.
   *
   * A failed check of a message ends this until its own backoff is over. So a
   * failing server gets at most one extra request per login and backoff,
   * however many messages arrive. A 429 or a refused login keeps its backoff.
   *
   * `state` must read the stored accounts anew. True means that there is a
   * reading now.
   */
  checkForRefusedMessage(
    login: {
      /** 'main', or the id of another login. */
      id: string
      accountIdentity?: string
      authLineage?: Pick<OAuthAccount, 'authLineageId'>
    },
    state: () => Promise<QuotaLoginState>,
  ): Promise<boolean> {
    const running = this.refusedMessageChecks.get(login.id)
    if (running) return running
    const check = this._checkForRefusedMessage(login, state)
      .catch(() => false)
      .finally(() => this.refusedMessageChecks.delete(login.id))
    this.refusedMessageChecks.set(login.id, check)
    return check
  }

  private async _checkForRefusedMessage(
    login: Parameters<QuotaManager['checkForRefusedMessage']>[0],
    state: () => Promise<QuotaLoginState>,
  ): Promise<boolean> {
    if (!this.canFetchWithoutAccessToken()) return false
    const main = login.id === 'main'
    const key = await this._messageCheckKey(login.id)
    // A lock's holder is gone once its lease has run out.
    const busy =
      this.now() - (this.busyLogins.get(login.id) ?? -Infinity) <
      QUOTA_POLL_LOCK_TTL_MS
    this.busyLogins.delete(login.id)
    const mayCheck = (current: QuotaLoginState) => {
      if ((failedMessageChecks.get(key) ?? 0) > this.now()) return false
      const error = this._laterError(login.id, current.error)
      return error && quotaBackoffActive(error, this.now())
        ? quotaCheckFailedOnTheWay(error)
        : busy
    }
    const before = await state()
    if (before.hasReading) return true
    if (!mayCheck(before)) return false
    const checked = await withQuotaPollLock(
      main ? MAIN_QUOTA_LOCK : QuotaManager.quotaLockName(login.id),
      this.hostPoolPath,
      async (lock) => {
        const current = await state()
        if (current.hasReading) return true
        if (!mayCheck(current)) return false
        if (!main)
          return (
            await this._startFallback(
              login.id,
              '',
              login.authLineage,
              'admission',
              true,
              lock,
            )
          ).fetched
        if (!sameMain(this.mainAccountId, login.accountIdentity)) return false
        return (
          await this._startMain(
            this.mainAccountId,
            '',
            this.mainGeneration,
            'admission',
            undefined,
            true,
            lock,
          )
        ).fetched
      },
    )
    return checked ?? false
  }

  private async _messageCheckKey(id: string) {
    return JSON.stringify([
      (await this.hostPoolPath?.()) ?? getAccountStoragePath(),
      id,
    ])
  }

  private async _noteFailedMessageCheck(id: string) {
    const until = this._quotaError(id)?.nextRetryAt
    const now = this.now()
    if (until === undefined || until <= now) return
    for (const [key, end] of failedMessageChecks)
      if (end <= now) failedMessageChecks.delete(key)
    failedMessageChecks.set(await this._messageCheckKey(id), until)
  }

  private _quotaError(id: string) {
    return id === 'main'
      ? this.mainLastApiError
      : this.fallbackApiErrors.get(id)
  }

  private _laterError(id: string, saved: AccountOperationError | undefined) {
    const held = this._quotaError(id)
    return saved && (!held || saved.checkedAt > held.checkedAt) ? saved : held
  }

  /**
   * The snapshot with the failed checks that only this manager knows, such as
   * one that found another check running. A refusal needs them to say when the
   * next check may run.
   */
  withQuotaErrors(snapshot: NativeAccountSnapshot): NativeAccountSnapshot {
    return {
      ...snapshot,
      accounts: snapshot.accounts.map((account) => {
        const error = this._laterError(
          account.id,
          account.lastQuotaRefreshError,
        )
        if (
          !error ||
          error === account.lastQuotaRefreshError ||
          error.checkedAt <= (account.quotaErrorClearedAt ?? -1)
        )
          return account
        // A plain copy would lose the hidden refresh deadline.
        const copy: typeof account = Object.create(
          Object.prototype,
          Object.getOwnPropertyDescriptors(account),
        )
        return Object.assign(copy, { lastQuotaRefreshError: error })
      }),
    }
  }

  async refreshAllFallbacks(
    accounts: OAuthAccount[],
    resolveAccessToken?: (account: OAuthAccount) => string | undefined,
  ): Promise<void> {
    const now = this.now()

    for (const account of accounts) {
      if (!nativeAccountCanServe(account)) continue
      const accessToken =
        resolveAccessToken !== undefined
          ? resolveAccessToken(account)
          : account.access &&
              account.expires !== undefined &&
              account.expires > now
            ? account.access
            : undefined
      if (!accessToken) continue

      this.bindFallbackLineage(account.id, account)
      const cached = this.getFallback(account.id)
      if (cached && now < cached.refreshAfter) continue

      try {
        await this.refreshFallback(account.id, accessToken, account)
      } catch {
        // Best-effort — keep stale cache entry if fetch fails
      }
    }
  }

  /**
   * Fire-and-forget refresh. Does not await, swallows errors.
   */
  refreshMainInBackground(accessToken: string): void {
    if (this.inflightMain) return
    if (this.isBackedOff()) return
    void this.refreshMain(this.mainAccountId, accessToken).catch(() => {})
  }

  // =========================================================================
  // Staleness queries
  // =========================================================================

  private scopedWindowIsStale(entry: QuotaEntry, modelId?: string) {
    const scoped = getScopedQuotaWindowForModel(entry.quota, modelId)
    const now = this.now()
    return Boolean(
      scoped &&
        (quotaWindowHasReset(scoped, now) ||
          now - scoped.checkedAt >= getQuotaCheckIntervalMs(this.storage)),
    )
  }

  isMainStale(modelId?: string): boolean {
    if (!this.main) return true
    if (
      this.mainQuotaIdentityKnown &&
      this.mainQuotaIdentityStrict &&
      (this.mainAccountId === undefined ||
        !sameMain(this.main.quota.accountIdentity, this.mainAccountId))
    ) {
      return true
    }
    return (
      this.now() >= this.main.refreshAfter ||
      this.scopedWindowIsStale(this.main, modelId) ||
      // Model-scoped windows come only from the usage poll, and main has no
      // background poll: header harvests keep five_hour/seven_day fresh and
      // carry a polled `scoped` forward, so a main entry that has only ever
      // seen headers would never learn its scoped (e.g. Fable weekly) limits.
      // An empty array is a real poll result and does not qualify.
      (this.main.quota.source === 'headers' &&
        this.main.quota.scoped === undefined &&
        (this.lastMainPollAttempt === undefined ||
          !sameMain(this.lastMainPollAttempt.accountId, this.mainAccountId) ||
          this.now() - this.lastMainPollAttempt.at >=
            getQuotaCheckIntervalMs(this.storage)))
    )
  }

  isFallbackStale(
    accountId: string,
    _accessToken?: string,
    modelId?: string,
    account?: Pick<OAuthAccount, 'authLineageId'>,
  ): boolean {
    // Keep the unused slot to avoid breaking internal callers that pass modelId
    // third; cached quota is scoped to stable account identity.
    const entry = this.getFallback(accountId, account)
    if (!entry) return true
    return (
      this.now() >= entry.refreshAfter ||
      this.scopedWindowIsStale(entry, modelId)
    )
  }

  shouldRefreshOnRequestCount(requestCount: number): boolean {
    const everyN = getQuotaRefreshEveryNRequests(this.storage)
    if (everyN <= 0) return false
    return requestCount > 0 && requestCount % everyN === 0
  }

  /**
   * Combined check: should a refresh happen right now?
   * True if main is stale by time OR triggered by request count.
   */
  needsRefresh(requestCount: number, modelId?: string): boolean {
    return (
      this.isMainStale(modelId) ||
      this.shouldRefreshOnRequestCount(requestCount)
    )
  }

  // =========================================================================
  // Config
  // =========================================================================

  updateStorage(storage: AccountStorage | null): void {
    this.storage = storage
    this.seedMainFromStorage(
      storage,
      this.mainQuotaIdentityKnown ? this.mainAccountId : storage?.mainAccountId,
    )
    this.seedMainBackoffFromStorage(storage)
  }

  /**
   * Seed/update the main quota cache from persisted state. This is deliberately
   * callable after every disk load so another plugin process's fresh quota write
   * can stop this process from showing "checking…" or making a redundant quota
   * API call.
   */
  seedMainFromStorage(
    storage: AccountStorage | null,
    mainAccountId?: string,
  ): void {
    const persisted = getPersistedMainQuota(storage)
    if (!persisted) return

    const entry: QuotaEntry = {
      quota: {
        ...persisted.quota,
        ...((!this.mainQuotaIdentityKnown || !this.mainQuotaIdentityStrict) &&
          mainAccountId !== undefined &&
          persisted.accountIdentity === undefined && {
            accountIdentity: mainAccountId,
          }),
      },
      refreshAfter: getQuotaNextRefreshAt(
        persisted.quota,
        storage,
        persisted.checkedAt,
      ),
      checkedAt: persisted.checkedAt,
    }
    const current =
      this.main &&
      sameMain(this.mainAccountId, mainAccountId) &&
      (!this.mainQuotaIdentityKnown ||
        !this.mainQuotaIdentityStrict ||
        sameMain(this.main.quota.accountIdentity, mainAccountId))
        ? this.main
        : undefined
    if (current) {
      // Another process's saved reading and this process's held one join
      // field by field; neither replaces the other whole.
      const quota = joinHeldQuota(current.quota, entry.quota, this.now())
      const checkedAt = Math.max(current.checkedAt, entry.checkedAt)
      this.main = {
        quota,
        refreshAfter: getQuotaNextRefreshAt(quota, storage, checkedAt),
        checkedAt,
      }
      return
    }
    if (
      this.main &&
      this.mainAccountId === mainAccountId &&
      this.main.checkedAt >= entry.checkedAt
    ) {
      return
    }

    this.main = entry
    if (mainAccountId !== undefined) this.mainAccountId = mainAccountId
  }

  private seedMainBackoffFromStorage(storage: AccountStorage | null): void {
    const persistedError = storage?.quota?.mainLastQuotaApiError
    const persistedIdentity = persistedError?.accountIdentity
    const persistedGeneration =
      typeof storage?.quota?.mainQuotaErrorGeneration === 'number' &&
      Number.isSafeInteger(storage.quota.mainQuotaErrorGeneration) &&
      storage.quota.mainQuotaErrorGeneration >= 0
        ? storage.quota.mainQuotaErrorGeneration
        : undefined
    const persistedClearedAt =
      typeof storage?.quota?.mainQuotaErrorClearedAt === 'number' &&
      Number.isFinite(storage.quota.mainQuotaErrorClearedAt) &&
      storage.quota.mainQuotaErrorClearedAt >= 0
        ? storage.quota.mainQuotaErrorClearedAt
        : undefined
    if (
      persistedClearedAt !== undefined &&
      (this.mainQuotaErrorClearedAt === undefined ||
        persistedClearedAt > this.mainQuotaErrorClearedAt)
    ) {
      this.mainQuotaErrorClearedAt = mergeMainQuotaErrorClearedAt(
        this.mainQuotaErrorClearedAt,
        persistedClearedAt,
      )
      if (
        (!persistedError ||
          (typeof persistedError.checkedAt === 'number' &&
            persistedError.checkedAt <= persistedClearedAt)) &&
        (this.mainLastApiError?.checkedAt === undefined ||
          this.mainLastApiError.checkedAt <= persistedClearedAt)
      ) {
        this.mainLastApiError = undefined
      }
    }
    if (
      persistedGeneration !== undefined &&
      persistedGeneration > this.mainQuotaErrorGeneration
    ) {
      this.mainQuotaErrorGeneration = persistedGeneration
      if (
        !persistedError &&
        (this.mainLastApiError?.checkedAt === undefined ||
          this.mainQuotaErrorClearedAt === undefined ||
          this.mainLastApiError.checkedAt <= this.mainQuotaErrorClearedAt)
      ) {
        this.mainLastApiError = undefined
      }
    }
    if (
      persistedError &&
      (!this.mainQuotaIdentityKnown ||
        persistedIdentity === undefined ||
        sameMain(persistedIdentity, this.mainAccountId)) &&
      (this.mainQuotaErrorClearedAt === undefined ||
        typeof persistedError.checkedAt !== 'number' ||
        persistedError.checkedAt > this.mainQuotaErrorClearedAt) &&
      (this.mainLastApiError?.checkedAt === undefined ||
        persistedError.checkedAt >= this.mainLastApiError.checkedAt) &&
      quotaBackoffActive(persistedError, this.now())
    ) {
      this.mainLastApiError = persistedError
      if (persistedGeneration !== undefined) {
        this.mainQuotaErrorGeneration = persistedGeneration
      }
      return
    }
    if (
      this.mainAccountId !== undefined &&
      this.mainLastApiError?.accountIdentity !== undefined &&
      !sameAccount(this.mainLastApiError.accountIdentity, this.mainAccountId)
    ) {
      this.mainLastApiError = undefined
    }
  }

  /**
   * Seed fallback cache entries from persisted account.quota data.
   * Updates older in-memory entries so a fresh quota write from another plugin
   * process prevents redundant checks and stale sidebar writes.
   */
  seedFallbacksFromAccounts(accounts: OAuthAccount[]): void {
    const checkInterval = getQuotaCheckIntervalMs(this.storage)
    const configuredIds = new Set(accounts.map((account) => account.id))
    for (const accountId of this.fallbackAuthLineages.keys()) {
      if (!configuredIds.has(accountId)) {
        this.clearFallback(accountId)
        this.fallbackAuthLineages.delete(accountId)
      }
    }
    for (const account of accounts) {
      const lineageChanged = this.bindFallbackLineage(account.id, account)
      if (lineageChanged) continue
      if (!nativeAccountCanServe(account)) continue
      const persistedError = account.lastQuotaRefreshError
      const persistedClearAt = quotaSnapshotCheckedAt(account.quota)
      const currentError = this.fallbackApiErrors.get(account.id)
      if (
        persistedError &&
        quotaBackoffActive(persistedError, this.now()) &&
        persistedClearAt <= (persistedError.checkedAt ?? 0) &&
        (!currentError || persistedError.checkedAt >= currentError.checkedAt)
      ) {
        this.fallbackApiErrors.set(account.id, persistedError)
      } else if (currentError && persistedClearAt >= currentError.checkedAt) {
        this.fallbackApiErrors.delete(account.id)
      }
      if (!account.quota) continue
      const checkedAt = quotaSnapshotCheckedAt(account.quota)
      if (checkedAt <= 0) continue
      const existing = this.getFallback(account.id)
      if (existing && existing.checkedAt >= checkedAt) continue
      this.setFallback(
        account.id,
        {
          quota: { ...account.quota, accountIdentity: account.id },
          refreshAfter: checkedAt + checkInterval,
          checkedAt,
        },
        account,
      )
    }
  }

  /**
   * Whether the MAIN quota API is currently in backoff. Scoped to the main
   * account — a fallback account's 429 never reports here.
   */
  isBackedOff(): boolean {
    // Unlike cached numbers above, restrictions stay active while identity is
    // ambiguous; only a confirmed account change may release an inherited guard.
    return quotaBackoffActive(this.mainLastApiError, this.now())
  }

  /**
   * Whether a specific fallback account's quota API is in backoff.
   */
  isFallbackBackedOff(accountId: string): boolean {
    return quotaBackoffActive(this.fallbackApiErrors.get(accountId), this.now())
  }

  getLastApiError(): AccountOperationError | undefined {
    return this.mainLastApiError
  }

  getMainQuotaErrorGeneration(): number {
    return this.mainQuotaErrorGeneration
  }

  getMainQuotaIdentityGeneration(): number {
    return this.mainGeneration
  }

  getMainQuotaErrorClearedAt(): number | undefined {
    return this.mainQuotaErrorClearedAt
  }

  clearMainBackoff(): number | undefined {
    if (!this.mainLastApiError) return undefined
    this.mainLastApiError = undefined
    this.mainQuotaErrorGeneration += 1
    this.mainQuotaErrorClearedAt = mergeMainQuotaErrorClearedAt(
      this.mainQuotaErrorClearedAt,
      this.now(),
    )
    return this.mainQuotaErrorGeneration
  }

  // =========================================================================
  // Private
  // =========================================================================

  /** Minimum gap between consecutive quota API calls (ms). */
  private static readonly API_CALL_GAP_MS = 1_000

  private static fallbackInflightKey(accountId: string): string {
    return accountId
  }

  private static quotaLockName(accountId: string): string {
    const safeId = accountId.replace(/[^a-zA-Z0-9._-]+/g, '-')
    return `opencode-fallback-quota-refresh-${safeId || 'account'}`
  }

  private bindFallbackLineage(
    accountId: string,
    account: Pick<OAuthAccount, 'authLineageId'> | undefined,
  ): boolean {
    if (!account) return false

    const hadLineage = this.fallbackAuthLineages.has(accountId)
    const previousLineage = this.fallbackAuthLineages.get(accountId)
    const lineageChanged =
      hadLineage &&
      account.authLineageId !== undefined &&
      !sameAuthLineage(previousLineage, account.authLineageId)
    if (lineageChanged) this.clearFallback(accountId)
    this.fallbackAuthLineages.set(accountId, account.authLineageId)
    return lineageChanged
  }

  private acceptFallbackQuotaObservation(
    accountId: string,
    account: Pick<OAuthAccount, 'authLineageId'> | undefined,
  ): boolean {
    const hasLineage = this.fallbackAuthLineages.has(accountId)
    const currentLineage = this.fallbackAuthLineages.get(accountId)
    const observedLineage = account?.authLineageId
    if (hasLineage && !sameAuthLineage(currentLineage, observedLineage)) {
      logger.trace(
        'quota',
        'skipped stale fallback quota observation after lineage change',
        {
          accountId,
          storedLineage: currentLineage,
          servedLineage: observedLineage,
        },
      )
      return false
    }
    if (!hasLineage) this.fallbackAuthLineages.set(accountId, observedLineage)
    return true
  }

  private isClosed = false

  close(): void {
    this.isClosed = true
    this.inflightFallbacks.clear()
    this.inflightMain = null
  }

  /**
   * Serialize quota refresh work, including credential admission and locks.
   * The transport separately paces physical GETs. A refresh refused before
   * HTTP dispatch must not postpone the next usable account's poll.
   */
  private _enqueueApiFetch<T>(fn: () => Promise<T>): Promise<T> {
    const gatedFn = async (): Promise<T> => {
      if (this.isClosed) throw new Error('QuotaManager is closed')
      return fn()
    }
    const queued = this.apiGate.then(gatedFn, gatedFn)
    this.apiGate = queued.catch(() => {})
    return queued
  }

  private _quotaDispatch(
    onStart?: (at: number) => void,
    requireOwnership?: () => Promise<void>,
  ): QuotaRequestDispatch {
    return async (send, revalidate) => {
      if (this.lastApiCallAt !== undefined) {
        const remaining =
          QuotaManager.API_CALL_GAP_MS - (this.now() - this.lastApiCallAt)
        if (remaining > 0) await this.pauseBetweenQuotaCalls(remaining)
      }
      if (this.isClosed) throw new Error('QuotaManager is closed')
      // Authorization can precede the pacing wait. If custody changed or the
      // captured credential is no longer eligible, send nothing and record
      // neither spacing nor a poll timestamp.
      await revalidate()
      await requireOwnership?.()
      if (this.isClosed) throw new Error('QuotaManager is closed')
      const at = this.now()
      onStart?.(at)
      try {
        return send()
      } finally {
        // Capture the start after invoking the transport, not before its
        // synchronous setup. A failed physical attempt still consumes spacing.
        this.lastApiCallAt = this.now()
      }
    }
  }

  private _quotaFetch(dispatch: QuotaRequestDispatch): typeof fetch {
    return Object.assign(
      (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) =>
        dispatch(
          () => this.fetchImpl(input, init),
          async () => init?.signal?.throwIfAborted(),
        ),
      { preconnect: this.fetchImpl.preconnect },
    )
  }

  private async _fetchMain(
    mainAccountId: string | undefined,
    accessToken: string,
    generation: number,
    inflightToken: number,
    purpose?: QuotaReadingPurpose,
    onPollReply?: QuotaPollReply,
    forMessage = false,
    // The caller holds the lock and has decided to check during a backoff.
    heldLock?: QuotaPollLock,
  ): Promise<QuotaRefreshResult> {
    return this._enqueueApiFetch(async () => {
      try {
        // Re-check backoff inside gate — may have been set by
        // a preceding queued call while we waited
        if (!heldLock && this.isBackedOff()) {
          if (this.main && sameMain(this.mainAccountId, mainAccountId)) {
            return { quota: this.main.quota, fetched: false }
          }
          throw new Error('Quota API rate-limited — try again later')
        }
        if (
          this.mainQuotaIdentityKnown &&
          this.mainQuotaIdentityStrict &&
          this.mainGeneration !== generation
        ) {
          return {
            quota: { accountIdentity: mainAccountId },
            fetched: false,
          }
        }
        const fileLock =
          heldLock ??
          (await acquireQuotaPollLock(MAIN_QUOTA_LOCK, this.hostPoolPath))
        if (!fileLock) {
          const cached = this.main
          if (
            cached &&
            sameMain(this.mainAccountId, mainAccountId) &&
            this.now() < cached.refreshAfter
          ) {
            return { quota: cached.quota, fetched: false }
          }
          this.busyLogins.set('main', this.now())
          throw new Error('Quota refresh is already in progress')
        }
        try {
          const previousPollAttempt = this.lastMainPollAttempt
          let pollAttempt: typeof this.lastMainPollAttempt
          let fetchStartedAt = this.now()
          let dispatched = false
          const dispatch = this._quotaDispatch(
            (at) => {
              if (!dispatched) fetchStartedAt = at
              dispatched = true
              pollAttempt = { accountId: mainAccountId, at }
              this.lastMainPollAttempt = pollAttempt
            },
            async () => {
              await fileLock.assertOwned()
              if (this.mainGeneration !== generation)
                throw new Error('Main quota identity changed before dispatch')
            },
          )
          let rawReply: OAuthQuotaSnapshot | undefined
          const quota = this.fetchQuotaSnapshot
            ? await this.fetchQuotaSnapshot(
                {
                  kind: 'main',
                  accountId: mainAccountId,
                  accessToken,
                  ...(purpose && { purpose }),
                  ...(onPollReply && {
                    onPollReply: (reply) => {
                      rawReply = reply
                    },
                  }),
                },
                dispatch,
              )
            : await fetchOAuthQuotaSnapshot({
                accessToken,
                fetchImpl: this._quotaFetch(dispatch),
                now: this.now,
              })
          if (!this.fetchQuotaSnapshot) rawReply = quota
          try {
            await fileLock.assertOwned()
          } catch {
            // The GET succeeded but its completion no longer belongs to this
            // writer. Preserve physical GET spacing, not a failed-poll throttle.
            if (pollAttempt && this.lastMainPollAttempt === pollAttempt)
              this.lastMainPollAttempt = previousPollAttempt
            return {
              quota: this.getMain(mainAccountId)?.quota ?? {
                accountIdentity: mainAccountId,
              },
              fetched: false,
            }
          }
          const now = this.now()
          if (
            this.mainQuotaIdentityKnown &&
            this.mainQuotaIdentityStrict &&
            this.mainGeneration !== generation
          ) {
            return {
              quota: {
                ...quota,
                ...(mainAccountId !== undefined && {
                  accountIdentity: mainAccountId,
                }),
              },
              fetched: true,
            }
          }
          const completedQuota = joinHeldQuota(
            sameMain(this.mainAccountId, mainAccountId) &&
              (!this.mainQuotaIdentityKnown ||
                !this.mainQuotaIdentityStrict ||
                sameMain(this.main?.quota.accountIdentity, mainAccountId))
              ? this.main?.quota
              : undefined,
            {
              ...quota,
              ...(mainAccountId !== undefined && {
                accountIdentity: mainAccountId,
              }),
            },
            now,
          )
          this.mainAccountId = sameMain(this.mainAccountId, mainAccountId)
            ? fullerId(this.mainAccountId, mainAccountId)
            : mainAccountId
          this.main = {
            quota: completedQuota,
            refreshAfter: getQuotaNextRefreshAt(
              completedQuota,
              this.storage,
              now,
            ),
            checkedAt: completedQuota.checkedAt ?? now,
          }
          if (this.mainLastApiError) {
            this.mainLastApiError = undefined
            this.mainQuotaErrorGeneration += 1
            this.mainQuotaErrorClearedAt = mergeMainQuotaErrorClearedAt(
              this.mainQuotaErrorClearedAt,
              now,
            )
          }
          this.onMainQuotaFetched?.(
            completedQuota,
            now,
            tokenFingerprint(accessToken),
            fetchStartedAt,
            this.mainQuotaErrorGeneration,
            this.mainQuotaErrorClearedAt,
          )
          // A native fetch can answer from cache or merge its reply with past
          // readings. Paid fallback needs the reply from a GET we dispatched.
          if (dispatched && rawReply && this.mainGeneration === generation)
            onPollReply?.(rawReply)
          return { quota: completedQuota, fetched: true }
        } catch (error) {
          if (error instanceof QuotaRefreshDeferred) {
            return {
              quota: this.getMain(mainAccountId)?.quota ?? {
                accountIdentity: mainAccountId,
              },
              fetched: false,
            }
          }
          this._handleMainFetchError(error, generation)
          if (forMessage) await this._noteFailedMessageCheck('main')
          throw error
        } finally {
          await fileLock.release()
        }
      } finally {
        if (this.inflightMainToken === inflightToken) {
          this.inflightMain = null
          this.inflightMainAccountId = undefined
        }
      }
    })
  }

  private async _fetchFallback(
    accountId: string,
    accessToken: string,
    generation: number,
    account: Pick<OAuthAccount, 'authLineageId'> | undefined,
    purpose?: QuotaReadingPurpose,
    forMessage = false,
    // The caller holds the lock and has decided to check during a backoff.
    heldLock?: QuotaPollLock,
  ): Promise<QuotaRefreshResult> {
    // Finding another check running is not a check of its own.
    let checked = heldLock !== undefined
    return this._enqueueApiFetch(async () => {
      try {
        if ((this.fallbackGenerations.get(accountId) ?? 0) !== generation) {
          return { quota: { accountIdentity: accountId }, fetched: false }
        }
        // Re-check backoff inside gate — scoped to this fallback account
        if (!heldLock && this.isFallbackBackedOff(accountId)) {
          const cached = this.getFallback(accountId, account)
          if (cached) return { quota: cached.quota, fetched: false }
          throw new Error('Quota API rate-limited — try again later')
        }
        const fileLock =
          heldLock ??
          (await acquireQuotaPollLock(
            QuotaManager.quotaLockName(accountId),
            this.hostPoolPath,
          ))
        if (!fileLock) {
          const cached = this.getFallback(accountId, account)
          if (cached && this.now() < cached.refreshAfter) {
            return { quota: cached.quota, fetched: false }
          }
          this.busyLogins.set(accountId, this.now())
          throw new Error('Quota refresh is already in progress')
        }
        checked = true
        try {
          let fetchStartedAt = this.now()
          let dispatched = false
          const dispatch = this._quotaDispatch(
            (at) => {
              if (!dispatched) fetchStartedAt = at
              dispatched = true
            },
            async () => {
              await fileLock.assertOwned()
              if ((this.fallbackGenerations.get(accountId) ?? 0) !== generation)
                throw new Error(
                  'Fallback quota identity changed before dispatch',
                )
            },
          )
          const quota = this.fetchQuotaSnapshot
            ? await this.fetchQuotaSnapshot(
                {
                  kind: 'fallback',
                  accountId,
                  accessToken,
                  ...(purpose && { purpose }),
                },
                dispatch,
              )
            : await fetchOAuthQuotaSnapshot({
                accessToken,
                fetchImpl: this._quotaFetch(dispatch),
                now: this.now,
              })
          try {
            await fileLock.assertOwned()
          } catch {
            // Ownership loss is not a provider failure and must not arm backoff.
            return {
              quota: this.getFallback(accountId, account)?.quota ?? {
                accountIdentity: accountId,
              },
              fetched: false,
            }
          }
          const now = this.now()
          if ((this.fallbackGenerations.get(accountId) ?? 0) !== generation) {
            return {
              quota: { ...quota, accountIdentity: accountId },
              fetched: true,
            }
          }
          const completedQuota = joinHeldQuota(
            this.getFallback(accountId, account)?.quota,
            { ...quota, accountIdentity: accountId },
            now,
          )
          this.setFallback(
            accountId,
            {
              quota: completedQuota,
              refreshAfter: getQuotaNextRefreshAt(
                completedQuota,
                this.storage,
                now,
              ),
              checkedAt: completedQuota.checkedAt ?? now,
            },
            account,
          )
          this.fallbackApiErrors.delete(accountId)
          this.onFallbackQuotaFetched?.(
            accountId,
            completedQuota,
            now,
            fetchStartedAt,
          )
          return { quota: completedQuota, fetched: true }
        } finally {
          await fileLock.release()
        }
      } catch (error) {
        if (error instanceof QuotaRefreshDeferred) {
          return {
            quota: this.getFallback(accountId, account)?.quota ?? {
              accountIdentity: accountId,
            },
            fetched: false,
          }
        }
        this._handleFallbackFetchError(accountId, error, generation)
        if (forMessage && checked) await this._noteFailedMessageCheck(accountId)
        throw error
      }
    })
  }

  // A 401 is an auth/token problem and a 403 is an account/org policy problem,
  // not quota endpoint saturation. Surface both without recording quota backoff
  // so callers can refresh, re-auth, or try another account immediately.
  private static isAuthError(error: unknown): boolean {
    const status = (error as { status?: unknown }).status
    if (status === 401 || isQuotaPolicyAuthError(error)) return true
    const message = error instanceof Error ? error.message : String(error)
    return /quota check failed: 401\b/.test(message)
  }

  /** Main quota failure: arms main-only backoff and persists via onApiError. */
  private _handleMainFetchError(error: unknown, generation: number): void {
    if (this.mainGeneration !== generation) return
    if (
      this.mainQuotaIdentityKnown &&
      this.mainQuotaIdentityStrict &&
      this.mainAccountId === undefined
    ) {
      return
    }
    if (certificateErrorCode(error) || QuotaManager.isAuthError(error)) return
    this.mainLastApiError = buildQuotaOperationError({
      error,
      now: this.now(),
      accountIdentity: this.mainAccountId,
      previous: this.mainLastApiError,
    })
    this.mainQuotaErrorGeneration += 1
    this.onApiError?.(this.mainLastApiError, this.mainQuotaErrorGeneration)
  }

  /**
   * Fallback quota failure: arms backoff for THIS account only. Never touches
   * main backoff state and never calls onApiError (which persists the main
   * quota error) — the per-account error is recorded by the caller via the
   * account's lastQuotaRefreshError.
   */
  private _handleFallbackFetchError(
    accountId: string,
    error: unknown,
    generation: number,
  ): void {
    if ((this.fallbackGenerations.get(accountId) ?? 0) !== generation) return
    if (certificateErrorCode(error) || QuotaManager.isAuthError(error)) return
    const previous = this.fallbackApiErrors.get(accountId)
    const quotaError = buildQuotaOperationError({
      error,
      now: this.now(),
      previous,
      accountIdentity: accountId,
    })
    this.fallbackApiErrors.set(accountId, quotaError)
    this.onFallbackApiError?.(accountId, quotaError)
  }
}
