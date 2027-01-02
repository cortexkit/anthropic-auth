import { randomUUID } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ClaustrumClientOptions } from '@cortexkit/claustrum-client'
import {
  acceptAccount,
  acquireInsulaQuotaSource,
  ClaustrumConsumerError,
  connectClaustrumScopedClient,
  declineAccount,
  type InsulaQuotaMiss,
  type InsulaQuotaResult,
  type InsulaQuotaSource,
  mutateVaultRoster,
  readClaustrumEnrollmentToken,
  readVaultRoster,
  refreshVaultRoster,
  SAFETY_POLL_MS,
} from '@cortexkit/common-auth/claustrum'
import { SubcClient } from '@cortexkit/subc-client'
import { personUuidOf, sameAccount } from './account-identity.ts'
import {
  fetchOAuthQuotaSnapshot,
  type OAuthAccountProfile,
  type OAuthQuotaSnapshot,
  type PrimeUsageDelta,
} from './accounts.ts'
import { getHostClaustrumEnrollmentPaths } from './claustrum-enrollment.ts'
import {
  type InsulaClaudeQuota,
  normalizeInsulaClaudeQuota,
} from './insula-quota.ts'
import { logger } from './logger.ts'
import {
  applyNativeMetadataPatch,
  captureNativeMetadataPatch,
  captureNativePlainData,
  NATIVE_PRIMARY_CREDENTIAL_ID,
  type NativeAccountMetadataPatch,
  type NativeVaultPrimaryPin,
  nativeAccountCanServe,
  nativeAccountReadError,
  nativeQuotaFailure,
  nativeVaultPrimaryPin,
  nativeVaultPrimaryRow,
  rebindVaultEntry,
} from './native-account-view.ts'
import {
  createNativeCustody,
  type NativeCustody,
  type NativeCustodyAuthorizeOptions,
  type NativeCustodyClient,
  isNativeVaultLoginRefusal,
  NativeCustodyError,
  type NativeVaultLoginRefusalCode,
  type NativeCustodyInventory,
  type NativeCustodyReceipt,
  type NativeCustodyReporterSource,
  type NativeCustodyRetry,
  type NativeRosterWatch,
} from './native-custody.ts'
import { readNativeEnrollmentMode } from './native-enrollment-authority.ts'
import {
  type NativeLockEvent,
  nativeLockObserver,
  withDetachedNativeLocks,
} from './native-lock-observer.ts'
import { fromNativeQuotaMap, nativeQuotaCodec } from './native-quota-codec.ts'
import {
  NativeQuotaObservations,
  nativePollQuotaGenerallyExhausted,
  nativeVaultQuotaLineage,
} from './native-quota-observations.ts'
import {
  buildNativeVaultRosterSeed,
  type NativeRosterSeedInput,
  type NativeVaultRosterDocument,
  type NativeVaultRosterSeed,
  validateNativeVaultRosterSeed,
} from './native-roster-seed.ts'
import {
  decodeNativeRuntime,
  type NativeRuntimeEntry,
  NativeRuntimeError,
  type NativeRuntimeState,
  readNativeRuntime,
  updateNativeRuntime,
  updateNativeRuntimeOptional,
} from './native-runtime.ts'
import {
  NativeRuntimeRegistry,
  nativeRuntimeConnectionFile,
  nativeRuntimeOptionIdentity,
  nativeRuntimeStorageKey,
} from './native-runtime-registry.ts'
import { readNativePoolSettings } from './native-transient-account.ts'
import { waitForNativeUsageDrain } from './native-usage-publication.ts'
import {
  assertHostAuthorityStable,
  isVaultHosted,
  onHostAuthorityChanged,
} from './native-vault-host.ts'
import {
  retainNativeVaultRoster,
  watchNativeVaultAuthority,
} from './native-vault-invalidation.ts'
import type { NativeVaultPaths } from './native-vault-paths.ts'
import { nativeVaultPaths } from './native-vault-paths.ts'
import { nativeVaultFileAbsent } from './native-vault-seed.ts'
import { createNativeVaultUsage } from './native-vault-usage.ts'
import { fetchOAuthAccountProfile } from './oauth-profile.ts'
import { NativeAuthorityError } from './pool-authority.ts'
import type { NativePoolPaths } from './pool-paths.ts'
import { createNativePoolStore } from './pool-store.ts'
import { joinQuota, quotaAccountsConflict } from './quota-join.ts'
import {
  type QuotaReadingPurpose,
  QuotaRefreshDeferred,
  type QuotaRequestDispatch,
} from './quota-manager.ts'
import { nativeRelocationGuard } from './relocation-guard.ts'

export interface NativeVaultRuntimeOptions {
  paths: NativePoolPaths
  host: 'opencode' | 'pi'
  identity?: ClaustrumClientOptions['identity']
  connect?: () => Promise<NativeCustodyClient>
  /** Reuse the inventory verifier supplied by offline setup without changing per-send scoped authorization. */
  discover?: () => Promise<NativeCustodyInventory>
  readToken?: () => Promise<{ token: string; token_generation: number }>
  env?: NodeJS.ProcessEnv
  now?: () => number
  onLockEvent?: (event: NativeLockEvent) => void
  /**
   * Timer functions for custody probes, watch and usage retries, Insula's
   * minute watchdog and the roster shutdown grace. Defaults to the global ones.
   */
  setTimeout?: typeof globalThis.setTimeout
  clearTimeout?: typeof globalThis.clearTimeout
  /**
   * Called each time the runtime has finished handling a vault notice that
   * asked it to rediscover the roster, after the discovery that notice ran.
   * Common-auth asks when the notice's view differs from the roster held,
   * after a gap in the notices, and on a re-subscribed watch's first notice.
   * Tests use it to wait for that handling instead of for the clock.
   */
  onRosterNoticeHandled?: () => void
}

/**
 * Why a vault quota reading is wanted, which decides whether insula's
 * background quota cache may answer instead of Anthropic's usage endpoint.
 * - 'background': a periodic sweep. Refresh insula's cache (at most once a
 *   minute per daemon and enrollment), look the route's account up in it,
 *   and skip the usage GET for a current reading, a cold cache or an upstream
 *   failure. Skipped misses leave the account due for the next sweep.
 * - 'background-cache': apply a current reading from the already-warmed
 *   cache even if recent headers mean a provider poll is not due.
 * - 'admission': a request needs a reading. Look the served credential's
 *   account up in insula's cache only, never refreshing it, then poll on a
 *   miss except an upstream failure, which uses a dated reading if attached
 *   and otherwise leaves quota unknown.
 * Omitted: poll Anthropic directly (explicit user refreshes and other
 *   callers that must see the provider's own reading).
 */
export type NativeVaultQuotaPurpose = QuotaReadingPurpose | 'background-cache'

const RUNTIME_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
const DEPARTED_RUNTIME_RETENTION_MS = 30 * RUNTIME_PRUNE_INTERVAL_MS

function rosterAllowsRuntimePrune(
  roster: NativeVaultRosterDocument | undefined,
): roster is NativeVaultRosterDocument {
  return roster?.complete === true && !roster.rows.some((row) => row.stale)
}

function departedRuntimeEntryIsOld(entry: NativeRuntimeEntry, cutoff: number) {
  return (
    entry.binding.kind === 'custody' &&
    [
      entry.lastUsed,
      entry.quota?.anthropic.checkedAt,
      entry.quotaErrorClearedAt,
      entry.prime?.since,
    ].every((timestamp) => timestamp === undefined || timestamp < cutoff)
  )
}

export interface NativeVaultWatchOptions {
  intervalMs: number
  onRefresh?: () => void | Promise<void>
  shouldRefresh?: () => boolean | Promise<boolean>
  setInterval?: typeof globalThis.setInterval
  clearInterval?: typeof globalThis.clearInterval
}
export interface NativeVaultWatch {
  readonly ready: Promise<void>
  close(): void
}

/** Send classes that may replay once after a vault credential's 401, named in diagnostics. */
export type NativeScoped401Site =
  'model' | 'model-relay' | 'cachekeep' | 'prime' | 'quota-profile'

export type NativeProfilePersistence = 'saved' | 'refused' | 'failed'

/** The profile fields a display may receive; never the legacy token fingerprint. */
export type NativeDisplayProfileMetadata = Pick<
  OAuthAccountProfile,
  'tier' | 'orgType' | 'checkedAt' | 'accountIdentity' | 'providerAccountUuid'
>

/**
 * A fetched account tier for immediate display. `profile` contains metadata
 * only, never tokens or authorization receipts. `persisted` reports whether
 * the write succeeded, was refused because credentials or lock ownership
 * changed, or failed because storage was unavailable. It never rejects.
 * Call isCurrent before displaying the tier, including after a storage failure.
 */
export interface NativeDisplayProfile {
  profile: NativeDisplayProfileMetadata
  persisted: Promise<NativeProfilePersistence>
  /** Check the same account and token or vault record version, without fetching credentials. */
  isCurrent(): Promise<boolean>
}

/** Build a NativeDisplayProfile from a validated profile and its publication. */
export function nativeDisplayProfile(
  profile: OAuthAccountProfile,
  publish: () => Promise<boolean>,
  isCurrent: () => Promise<boolean>,
): NativeDisplayProfile {
  return {
    // Copy named fields rather than spreading, so legacy token fingerprints
    // and any future credential fields never reach the display metadata.
    profile: {
      tier: profile.tier,
      orgType: profile.orgType,
      checkedAt: profile.checkedAt,
      ...(profile.accountIdentity !== undefined && {
        accountIdentity: profile.accountIdentity,
      }),
      ...(profile.providerAccountUuid !== undefined && {
        providerAccountUuid: profile.providerAccountUuid,
      }),
    },
    // Changed credentials or lost write-lock ownership invalidate the tier.
    // A storage error alone does not, but display still checks the credentials.
    persisted: Promise.resolve()
      .then(publish)
      .then(
        (saved): NativeProfilePersistence => (saved ? 'saved' : 'refused'),
        (error: unknown): NativeProfilePersistence =>
          error instanceof NativeCustodyError ||
          error instanceof NativeAuthorityError ||
          (error instanceof NativeRuntimeError &&
            error.code !== 'runtime-io' &&
            error.code !== 'runtime-busy')
            ? 'refused'
            : 'failed',
      ),
    isCurrent: () =>
      Promise.resolve()
        .then(isCurrent)
        .then(
          (current) => current,
          () => false,
        ),
  }
}

export interface NativeVaultRuntime {
  hasCredentialRefusals(): boolean
  readonly quotaObservations: NativeQuotaObservations
  drainQuotaPublications(): Promise<void>
  quotaLineage(
    routeId: string,
    credentialId: string | undefined,
    accountIdentity: string | undefined,
    roster: NativeVaultRosterDocument | undefined,
    pin: NativeVaultPrimaryPin | undefined,
  ): string | undefined
  /** Take it before reading the runtime file, then ask it for a login's failure. */
  holdQuotaFailures(): (
    routeId: string,
    credentialId: string | undefined,
    accountIdentity: string | undefined,
  ) => NativeAccountMetadataPatch['lastQuotaRefreshError']
  /** Subscribe to one discovery loop; notifications contain no credential material. */
  watch(options: NativeVaultWatchOptions): NativeVaultWatch
  initializeSettings(): Promise<void>
  read(): Promise<NativeVaultRosterDocument | undefined>
  refresh(
    signal?: AbortSignal,
    admission?: 'cold' | 'ready',
  ): Promise<NativeVaultRosterDocument | undefined>
  authorize(
    routeId: string,
    signal?: AbortSignal,
    options?: NativeCustodyAuthorizeOptions,
  ): Promise<NativeCustodyReceipt>
  reportFailure(
    receipt: NativeCustodyReceipt,
    status: number,
    source: NativeCustodyReporterSource,
  ): Promise<void>
  /**
   * After a 401, acquire a fresh receipt for the same credential and account.
   * Permit one replay only if its recordVersion exceeds the rejected receipt's
   * version. The optional site is a diagnostic call-site label: model requests,
   * quota, profile or cache warming. Logs contain versions, never credentials.
   * The caller reports only the receipt rejected by its final HTTP attempt.
   */
  prepareRetry(
    receipt: NativeCustodyReceipt,
    signal?: AbortSignal,
    site?: NativeScoped401Site,
  ): Promise<NativeCustodyRetry>
  publish(
    receipt: NativeCustodyReceipt,
    patch: NativeAccountMetadataPatch,
    signal?: AbortSignal,
  ): Promise<boolean>
  /** `onPollReply` sees only this call's usage reading, not the joined view. */
  fetchQuota(
    routeId: string,
    fetchImpl?: typeof fetch,
    signal?: AbortSignal,
    dispatch?: QuotaRequestDispatch,
    purpose?: NativeVaultQuotaPurpose,
    onPollReply?: (reply: OAuthQuotaSnapshot) => void,
  ): Promise<OAuthQuotaSnapshot>
  fetchProfile(
    routeId: string,
    fetchImpl?: typeof fetch,
    signal?: AbortSignal,
  ): Promise<OAuthAccountProfile>
  /** Return the fetched account profile without waiting for its metadata write. NativeDisplayProfile.persisted reports whether that asynchronous write succeeded, failed or was refused. */
  fetchProfileForDisplay(
    routeId: string,
    fetchImpl?: typeof fetch,
    signal?: AbortSignal,
  ): Promise<NativeDisplayProfile>
  /**
   * Accept or decline a vault route for the user. Resolves to whether the
   * route's enabled flag changed, judged on the roster under its write lock.
   */
  setEnabled(routeId: string, enabled: boolean): Promise<boolean>
  resetBackoff(
    receipt: NativeCustodyReceipt,
    kind?: 'refresh' | 'quota' | 'all',
  ): Promise<boolean>
  getOrCreateAuthLineage(
    receipt: NativeCustodyReceipt,
  ): Promise<string | undefined>
  incrementPrimeUsage(
    receipt: NativeCustodyReceipt,
    delta?: PrimeUsageDelta,
  ): Promise<boolean>
  close(): void | Promise<void>
}

/** Publish the initial roster from validated account inventory. A caller importing captured state must fence that state through assertOwned, which runs again at the roster's actual publication. */
export async function publishNativeVaultRosterSeed(
  paths: Pick<NativeVaultPaths, 'roster'>,
  input: NativeRosterSeedInput,
  options: { assertOwned?: () => Promise<void> } = {},
): Promise<NativeVaultRosterSeed> {
  const seed = buildNativeVaultRosterSeed(input)
  const published = await mutateVaultRoster(
    paths.roster,
    async (current, lease) => {
      if (current) {
        validateNativeVaultRosterSeed(current, input)
        await options.assertOwned?.()
        return { result: seed }
      }
      await options.assertOwned?.()
      await lease.assertOwned()
      return { next: seed, result: seed }
    },
    { beforePublish: options.assertOwned },
  )
  retainNativeVaultRoster(paths.roster, await readVaultRoster(paths.roster))
  return published
}

/** Match imported custody metadata to the current roster without blocking roster writers. The optional assertOwned callback separately rechecks the caller's captured input before rename. */
export async function publishNativeVaultRuntimeSeed(
  paths: Pick<NativeVaultPaths, 'roster' | 'runtime' | 'storageId'>,
  state: NativeRuntimeState,
  options: { assertOwned?: () => Promise<void> } = {},
): Promise<void> {
  const imported = decodeNativeRuntime(
    captureNativePlainData(state),
    paths.storageId,
  )
  const assertPinned = async () => {
    const roster = await readVaultRoster(paths.roster)
    for (const [id, entry] of Object.entries(imported.accounts)) {
      if (entry.binding.kind !== 'custody') continue
      const binding = entry.binding
      const row = roster?.rows.find((row) => row.routeId === id)
      if (
        !row?.accountIdentity ||
        row.accountIdentity !== binding.accountIdentity ||
        (row.credentialId !== binding.credentialId &&
          !row.aliases?.includes(binding.credentialId))
      )
        throw new NativeRuntimeError('publication-refused')
    }
  }
  await assertPinned()
  await updateNativeRuntime(paths.runtime, paths.storageId, () => imported, {
    beforeRename: async () => {
      await options.assertOwned?.()
      await assertPinned()
    },
  })
}

const NATIVE_VAULT_CONNECT_TIMEOUT_MS = 2_000
export const NATIVE_VAULT_REQUEST_DEADLINE_MS = 2_000
const ROSTER_SHUTDOWN_GRACE_MS = 1_000

/**
 * The vault list timer's period. Without an open vault watch it is the
 * host's own interval. While a watch is open, notices announce changes and
 * the timer is only a safety net for a lost notice or a silently dead watch,
 * so it runs every five minutes (never faster than the host asked for).
 */
function nativeVaultListIntervalMs(
  hostIntervalMs: number,
  watching: boolean,
): number {
  return watching ? Math.max(hostIntervalMs, SAFETY_POLL_MS) : hostIntervalMs
}

/** Connect through the same short deadline used when requests wait for a vault roster. */
export function connectNativeVaultScopedClient(
  connectionFile: string,
  identity?: ClaustrumClientOptions['identity'],
) {
  return connectClaustrumScopedClient({
    connectionFile,
    identity,
    handshakeTimeoutMs: NATIVE_VAULT_CONNECT_TIMEOUT_MS,
    connector: ({ connectionFile: file, handshakeTimeoutMs }) =>
      SubcClient.connect({
        connectionFile: file,
        handshakeTimeoutMs,
        routeOpenRetryDeadlineMs: NATIVE_VAULT_CONNECT_TIMEOUT_MS,
      }),
  })
}

/** List accounts readable by this host's enrollment for offline setup. An inventory grants no bearer authority; every outbound request still needs a fresh scoped receipt. */
export async function discoverNativeVaultInventory(
  options: NativeVaultRuntimeOptions,
  signal?: AbortSignal,
): Promise<NativeCustodyInventory> {
  const env = { ...(options.env ?? process.env) }
  const connectionFile = nativeRuntimeConnectionFile(options.host, env)
  const custody = createNativeCustody({
    host: options.host,
    readToken: options.readToken,
    now: options.now,
    env,
    logger: {
      warn: (message, data) => logger.warn('claustrum', message, data),
      debug: () => {},
    },
    connect:
      options.connect ??
      (() => connectNativeVaultScopedClient(connectionFile, options.identity)),
  })
  try {
    return await custody.discover(signal)
  } finally {
    custody.close()
  }
}

/** Retain the vault client's original per-attempt receipts and version provenance; access tokens never persist in roster or runtime metadata. */
export function createNativeVaultRuntime(
  options: NativeVaultRuntimeOptions,
): NativeVaultRuntime {
  const paths = Object.freeze(nativeVaultPaths(options.paths))
  const env = { ...(options.env ?? process.env) }
  const connectionFile = nativeRuntimeConnectionFile(options.host, env)
  const identity = options.identity ? { ...options.identity } : undefined
  const shutdown = new AbortController()
  let closing: Promise<void> | undefined
  const store = createNativePoolStore({
    paths,
    quota: nativeQuotaCodec,
    onLockEvent: options.onLockEvent,
  })
  const observeLock = nativeLockObserver(options.onLockEvent)
  // Refuses once a newer version has moved this dataset. Each use below runs
  // where a mover can't install its tombstones in between: under the lock
  // that guards the file written, or just before a receipt is returned.
  const relocation = nativeRelocationGuard(options.paths)
  // The vault watch for the current custody, opened while a host watches the
  // roster. While it reports `watching`, the list timer below runs only as a
  // slow safety net; in any other mode it keeps the host's own pace.
  let rosterWatch: { watch: NativeRosterWatch; live: boolean } | undefined
  let rosterWatching = false
  // The view of the roster this runtime last committed or adopted, so a
  // notice that carries it runs no discovery. Tracked here rather than left
  // to custody, because a refresh can adopt a roster a peer process listed.
  let rosterView: string | undefined
  let foregroundDelay = 0
  let foregroundRetryAt = 0
  let foregroundEpoch = 0
  let foregroundWake = new AbortController()
  let enrollmentStamp: string | undefined
  type RosterRow = NativeVaultRosterDocument['rows'][number]
  const refusalTime = options.now ?? Date.now
  const refusalLifetimeMs = 60_000
  const refusals = new Map<
    string,
    {
      credentialId: string
      accountIdentity: string | undefined
      recordVersion: number | undefined
      generation: number
      sequence: number
      code: NativeVaultLoginRefusalCode
      expiresAt: number
    }
  >()
  let refusalSequence = 0
  let refusalDiscoverySequence = 0
  let refusalDiscovery: Promise<void> | undefined
  function resetForegroundRetry() {
    foregroundEpoch++
    foregroundDelay = 0
    foregroundRetryAt = 0
    foregroundWake.abort()
    foregroundWake = new AbortController()
  }
  let custodyTransportEpoch = 0
  const newCustody = (hosted: boolean) =>
    createNativeCustody({
      host: options.host,
      readToken: options.readToken,
      now: options.now,
      connect:
        options.connect ??
        // The scoped client carries insula's transport over the same connection.
        (() => connectNativeVaultScopedClient(connectionFile, identity)),
      env,
      setTimeout: options.setTimeout,
      clearTimeout: options.clearTimeout,
      logger: {
        warn: (message, data) => logger.warn('claustrum', message, data),
        info: (message, data) => logger.info('claustrum', message, data),
        debug: (message) => {
          if (hosted) logger.debug('claustrum', message)
        },
      },
      onConnectionChanged: () => {
        refusals.clear()
        resetForegroundRetry()
        custodyTransportEpoch++
        insula?.release()
        insula = undefined
      },
    })
  let custodyHosted = isVaultHosted()
  let custody = newCustody(custodyHosted)
  function closeCustody() {
    refusals.clear()
    resetForegroundRetry()
    // Closing the custody also stops its roster watch.
    closeRosterWatch()
    try {
      custody.close()
    } finally {
      insula?.release()
      insula = undefined
    }
  }
  function retainRoster(
    roster: NativeVaultRosterDocument | undefined,
    published = false,
  ) {
    for (const routeId of refusals.keys()) {
      const row = roster?.rows.find((item) => item.routeId === routeId)
      if (row) refusalOf(row)
      else refusals.delete(routeId)
    }
    if (roster?.view && (published || roster.view !== rosterView))
      resetForegroundRetry()
    rosterView = roster?.view
    custody.retain(
      (roster?.rows ?? []).map((row) => ({
        credentialId: row.credentialId,
        accountIdentity: row.accountIdentity ?? '',
        enabled: row.enabled,
        state:
          row.credentialType === 'oauth' && nativeAccountCanServe(row)
            ? 'active'
            : 'not-active',
      })),
    )
  }
  // Insula's background quota cache, shared by common-auth across runtimes
  // with the same resolved connection file and enrollment token path (one
  // fetch a minute between them). Acquired on the first background tick that
  // finds vault custody, released when this runtime closes.
  const tokenPath = getHostClaustrumEnrollmentPaths(options.host, env).tokenPath
  // Insula keys sources by token path and connection file; a relay may name
  // the same connection file as native custody but must never reuse its source.
  const hostedInsulaCacheKey = `${tokenPath}.host-anthropic-auth`
  const clock = options.now ?? Date.now
  type HeldInsula = {
    source: InsulaQuotaSource
    release(): void
    owner: NativeCustody
    generation: number
    transportEpoch: number
  }
  let insula: HeldInsula | undefined
  const unwatchAuthority = watchNativeVaultAuthority({
    roster: paths.roster,
    tokenPath,
    retain: (roster) => retainRoster(roster, true),
    close: closeCustody,
    isHosted: () => isVaultHosted(),
  })
  const unwatchHostAuthority = onHostAuthorityChanged(closeCustody)
  /**
   * Refresh insula's cache for one background tick. Enrollment is read fresh
   * each time: outside vault custody, or with a missing or unreadable token,
   * insula is not used at all. An optional source never fails the tick.
   */
  async function refreshInsula(): Promise<void> {
    try {
      if (!(await active())) return
      const owner = custody
      const hosted = custodyHosted
      const generation = owner.generation ?? 0
      const transportEpoch = custodyTransportEpoch
      const assertTransport = () => {
        if (closing || shutdown.signal.aborted)
          throw new NativeCustodyError('closed')
        assertCustodyOwner(owner, generation)
        if (transportEpoch !== custodyTransportEpoch)
          throw new NativeCustodyError('route-unavailable')
      }
      if (!hosted) await readClaustrumEnrollmentToken(tokenPath)
      assertTransport()
      if (
        insula &&
        (insula.owner !== owner ||
          insula.generation !== generation ||
          insula.transportEpoch !== transportEpoch)
      ) {
        insula.release()
        insula = undefined
      }
      if (!insula) {
        const transport = await owner.insulaTransport()
        assertTransport()
        if (!transport) return
        const acquired = acquireInsulaQuotaSource(
          transport,
          hosted ? hostedInsulaCacheKey : tokenPath,
        )
        let held: HeldInsula | undefined
        try {
          assertTransport()
          if (!insula) {
            let released = false
            let timer: ReturnType<typeof setTimeout> | undefined
            let unwatch = () => {}
            held = {
              source: acquired.source,
              owner,
              generation,
              transportEpoch,
              release() {
                if (released) return
                released = true
                if (timer !== undefined)
                  (options.clearTimeout ?? clearTimeout)(timer)
                timer = undefined
                try {
                  unwatch()
                } finally {
                  acquired.release()
                }
              },
            }
            insula = held
            const current = held
            unwatch = held.source.watch({
              provider: 'claude',
              setTimeoutImpl: options.setTimeout,
              clearTimeoutImpl: options.clearTimeout,
            })
            // watch() has no mode callback. Keep a cheap watchdog so a pending,
            // refused or ended stream resumes polling without waiting for the
            // five-minute roster sweep. An accepted watch needs no reads.
            const schedule = () => {
              if (released || closing || shutdown.signal.aborted) return
              timer = (options.setTimeout ?? setTimeout)(
                () =>
                  withDetachedNativeLocks(async () => {
                    timer = undefined
                    if (released || insula !== current) return
                    try {
                      assertTransport()
                    } catch {
                      current.release()
                      if (insula === current) insula = undefined
                      return
                    }
                    if (current.source.watchMode() !== 'watching')
                      await refreshInsula()
                  })
                    .finally(schedule)
                    .catch(() => {}),
                60_000,
              )
              timer.unref?.()
            }
            schedule()
          } else acquired.release()
        } catch (error) {
          if (held) {
            held.release()
            if (insula === held) insula = undefined
          } else acquired.release()
          throw error
        }
      }
      assertTransport()
      await insula?.source.refresh(clock())
    } catch {
      // Insula is optional: without it every account keeps its own poll.
    }
  }
  /**
   * Cache-only lookup by the vault's account id for this account (the
   * list_scoped or get_scoped account_id), never an email or label.
   * Preserve insula's miss reason, even when the lookup also contains a dated reading.
   */
  function insulaLookup(
    accountId: string | undefined,
  ): InsulaQuotaResult<InsulaClaudeQuota> {
    assertHostAuthorityStable()
    if (
      insula &&
      (insula.owner !== custody ||
        insula.generation !== (custody.generation ?? 0) ||
        insula.transportEpoch !== custodyTransportEpoch)
    ) {
      insula.release()
      insula = undefined
    }
    if (!insula || !accountId || shutdown.signal.aborted)
      return { miss: 'unreachable' }
    const result = insula.source.lookup('claude', accountId, clock())
    const reading =
      result.reading &&
      normalizeInsulaClaudeQuota(result.reading.entry, result.reading.context)
    if (result.miss) return { miss: result.miss, ...(reading && { reading }) }
    return reading ? { reading } : { miss: 'unreachable' }
  }
  // The last source each route's guided quota reading came from, so a change
  // is logged once rather than on every sweep.
  const quotaSources = new Map<string, string>()
  function noteQuotaSource(
    routeId: string,
    source: 'insula' | 'fallback' | 'skipped',
    reason: 'insula-reading' | 'account-changed' | InsulaQuotaMiss,
  ) {
    const transition = `${source}:${reason}`
    if (quotaSources.get(routeId) === transition) return
    quotaSources.set(routeId, transition)
    if (quotaSources.size > 1000) {
      const oldest = quotaSources.keys().next().value
      if (oldest !== undefined) quotaSources.delete(oldest)
    }
    // Fixed codes only: no route, credential or account identity.
    logger.info('quota', 'vault quota source changed', { source, reason })
  }
  const issued = new WeakMap<
    NativeCustodyReceipt,
    {
      routeId: string
      logicalId: string
      owner: NativeCustody
      generation: number
    }
  >()
  const retryUsed = new WeakSet<NativeCustodyReceipt>()
  const versions = new Map<string, number>()
  // Record versions count per credential, and one login can be named by its
  // person id or by its person and organization, so both share one key.
  const versionKey = (
    routeId: string,
    credentialId: string | undefined,
    accountIdentity: string | undefined,
  ) =>
    JSON.stringify([
      routeId,
      credentialId,
      accountIdentity && personUuidOf(accountIdentity),
    ])

  const observedRecordVersion = (row: RosterRow) =>
    versions.get(versionKey(row.routeId, row.credentialId, row.accountIdentity))

  function refusalOf(row: RosterRow): NativeVaultLoginRefusalCode | undefined {
    const mark = refusals.get(row.routeId)
    if (!mark) return
    if (
      custody.closed ||
      mark.expiresAt <= refusalTime() ||
      mark.generation !== (custody.generation ?? 0) ||
      mark.credentialId !== row.credentialId ||
      mark.accountIdentity !== row.accountIdentity
    ) {
      refusals.delete(row.routeId)
      return
    }
    return mark.code
  }

  function projectRefusals(roster: NativeVaultRosterDocument | undefined) {
    if (!roster || !refusals.size) return roster
    // An absent home can come back any time. Prefer an unmarked login, but
    // keep the marked ones on offer if there's no unaffected login to ask.
    const hasUnmarkedLogin = roster.rows.some(
      (row) =>
        row.credentialType === 'oauth' &&
        nativeAccountCanServe(row) &&
        !refusalOf(row),
    )
    return {
      ...roster,
      rows: roster.rows.map((row) => {
        if (!nativeAccountCanServe(row)) return row
        const code = refusalOf(row)
        return code && (code !== 'home-away' || hasUnmarkedLogin)
          ? {
              ...row,
              state: code === 'sign-in-required' ? 'needs_reauth' : 'cold',
            }
          : row
      }),
    }
  }

  function markRefusal(
    row: RosterRow,
    generation: number,
    code: NativeVaultLoginRefusalCode,
    readSequence: number,
  ) {
    const previous = refusalOf(row)
    // A temporary preference cannot replace a definite refusal. Reads already
    // in flight when the first refusal arrived share its mark.
    if (
      (code === 'home-away' && previous && previous !== 'home-away') ||
      (previous === code &&
        (refusals.get(row.routeId)?.sequence ?? 0) > readSequence)
    )
      return
    refusals.set(row.routeId, {
      credentialId: row.credentialId,
      accountIdentity: row.accountIdentity,
      recordVersion: observedRecordVersion(row),
      generation,
      sequence: ++refusalSequence,
      code,
      expiresAt: refusalTime() + refusalLifetimeMs,
    })
    if (code !== 'home-away') discoverAfterRefusal()
  }

  function discoverAfterRefusal() {
    refusalDiscoverySequence = refusalSequence
    // The failed caller never owns a discovery lock or waits for the list.
    // Reuse the normal discovery lifecycle so close can drain its publication.
    refusalDiscovery ??= withDetachedNativeLocks(async () => {
      let requested: number
      do {
        requested = refusalDiscoverySequence
        await refreshDiscovery('refusal').catch(() => {})
      } while (
        !shutdown.signal.aborted &&
        requested !== refusalDiscoverySequence &&
        refusals.size
      )
    }).finally(() => {
      refusalDiscovery = undefined
    })
  }

  const reservedRouteIds = new Set<string>(['main'])
  let refreshing:
    | {
        foreground: boolean
        listSequence?: number
        work: Promise<NativeVaultRosterDocument | undefined>
      }
    | undefined
  const watchers = new Set<NativeVaultWatchOptions>()
  let pollReady: Promise<void> | undefined
  let polling: Promise<void> | undefined
  let pollTimer:
    | {
        handle: ReturnType<typeof setInterval>
        clear: typeof clearInterval
        ms: number
      }
    | undefined

  function schedulePoll() {
    const owner = [...watchers]
      .filter((watch) => watch.intervalMs > 0)
      .sort((a, b) => a.intervalMs - b.intervalMs)[0]
    const ms =
      owner && nativeVaultListIntervalMs(owner.intervalMs, rosterWatching)
    if (pollTimer?.ms === ms) return
    if (pollTimer) pollTimer.clear(pollTimer.handle)
    pollTimer = undefined
    if (!owner || ms === undefined) return
    const handle = (owner.setInterval ?? setInterval)(() => {
      void poll().catch(() => {})
    }, ms)
    handle.unref?.()
    pollTimer = {
      handle,
      clear: owner.clearInterval ?? clearInterval,
      ms,
    }
  }
  /**
   * Open the roster watch once a host watches the roster and vault custody is
   * active. One watch per runtime: the runtime is already shared per process.
   */
  function openRosterWatch() {
    if (rosterWatch || custody.closed || shutdown.signal.aborted) return
    if (!watchers.size) return
    const held = {
      live: true,
      watch: undefined as unknown as NativeRosterWatch,
    }
    rosterWatch = held
    try {
      held.watch = custody.watchRoster({
        view: () => rosterView,
        // Our existing discovery and roster publication, with the hosts'
        // refresh callbacks. A poll already running may have listed before the
        // change was announced, so wait for it and run one of our own.
        onView: async () => {
          try {
            while (polling) await polling.catch(() => {})
            if (held.live) await poll()
          } finally {
            options.onRosterNoticeHandled?.()
          }
        },
        onMode: (mode) => {
          if (!held.live) return
          rosterWatching = mode === 'watching'
          schedulePoll()
        },
        // The vault refused the watch and the account listing that confirmed
        // it. Custody has already dropped every kept receipt (the same thing it
        // does when discovery's own listing is refused) and, for a revoked
        // enrollment, closed itself. The watch is now in fallback, so the list
        // timer is back at the host's pace and the next discovery reports the
        // refusal through the usual refresh path.
        onRefused: () => {
          logger.warn('claustrum', 'vault refused the account watch')
        },
        onError: () => {
          logger.debug('claustrum', 'vault account watch failed')
        },
      })
    } catch {
      // A custody closed under us opens nothing; the next poll tries again.
      held.live = false
      if (rosterWatch === held) rosterWatch = undefined
    }
  }
  function closeRosterWatch() {
    const held = rosterWatch
    rosterWatch = undefined
    if (held) {
      held.live = false
      held.watch?.close()
    }
    if (!rosterWatching) return
    rosterWatching = false
    schedulePoll()
  }
  function poll(): Promise<void> {
    if (polling) return polling
    polling = withDetachedNativeLocks(async () => {
      const allowed = await Promise.all(
        [...watchers].map(
          async (watch) =>
            !watch.shouldRefresh || (await watch.shouldRefresh()),
        ),
      )
      if (shutdown.signal.aborted || !allowed.some(Boolean)) return
      const roster = await refreshDiscovery('poll')
      if (shutdown.signal.aborted) return store.close()
      if (roster === null) return
      // Watch while vault custody is active; a refresh outside it (the host
      // left the vault) returns no roster, and the watch is closed.
      if (roster) openRosterWatch()
      else closeRosterWatch()
      // Keep insula's cache warm for admission lookups, which only read it.
      // It refreshes at most once a minute and never throws.
      await refreshInsula()
      if (shutdown.signal.aborted) return
      // Notifications belong to their observers. A slow or disposing host must
      // not hold discovery for the other leases; hosts drain their own writes.
      for (const watch of watchers) {
        void Promise.resolve()
          .then(() => {
            if (watchers.has(watch)) return watch.onRefresh?.()
          })
          .catch(() => {})
      }
    }).finally(() => {
      polling = undefined
    })
    return polling
  }

  function check(signal?: AbortSignal) {
    assertHostAuthorityStable()
    if (shutdown.signal.aborted) throw new NativeCustodyError('closed')
    signal?.throwIfAborted()
  }
  function assertCustodyOwner(owner: NativeCustody, generation: number) {
    assertHostAuthorityStable()
    if (
      custody.closed ||
      custody !== owner ||
      (owner.generation ?? 0) !== generation
    )
      throw new NativeCustodyError('route-unavailable')
  }
  async function observeEnrollment(signal: AbortSignal) {
    if (custodyHosted) return
    // Enrollment replaces the token file atomically. Observe its identity
    // without keeping a copy of the bearer or treating metadata as authority.
    const stamp = await lstat(tokenPath, { bigint: true }).then(
      (stat) => `${stat.dev}:${stat.ino}:${stat.ctimeNs}`,
      () => undefined,
    )
    check(signal)
    if (stamp !== enrollmentStamp) {
      enrollmentStamp = stamp
      resetForegroundRetry()
    }
  }

  let lastPruneAt: number | undefined

  function scheduleRuntimePrune(roster: NativeVaultRosterDocument | undefined) {
    const now = clock()
    if (
      shutdown.signal.aborted ||
      (lastPruneAt !== undefined &&
        now - lastPruneAt < RUNTIME_PRUNE_INTERVAL_MS) ||
      !rosterAllowsRuntimePrune(roster)
    )
      return

    lastPruneAt = now
    const present = new Set(roster.rows.map((row) => row.routeId))
    const owner = custody
    const generation = owner.generation ?? 0
    const cutoff = now - DEPARTED_RUNTIME_RETENTION_MS
    const mayRemove = (id: string, entry: NativeRuntimeEntry) =>
      !present.has(id) && departedRuntimeEntryIsOld(entry, cutoff)
    void quotaObservations.trackPublication((signal) =>
      withDetachedNativeLocks(async () => {
        // Avoid taking the runtime lock or staging a file if there is no work.
        // Recompute the candidates from the locked document before any deletion.
        const read = await readNativeRuntime(paths.runtime, paths.storageId)
        if (
          read.status !== 'ready' ||
          !Object.entries(read.state.accounts).some(([id, entry]) =>
            mayRemove(id, entry),
          )
        )
          return
        const removed = new Set<string>()
        await updateNativeRuntimeOptional(
          paths.runtime,
          paths.storageId,
          (current) => {
            for (const [id, entry] of Object.entries(current.accounts)) {
              if (!mayRemove(id, entry)) continue
              removed.add(id)
              delete current.accounts[id]
            }
            return current
          },
          {
            onLockEvent: options.onLockEvent,
            signal,
            beforeCommit: () => assertCustodyOwner(owner, generation),
            beforeRename: async () => {
              if (removed.size === 0) return 'skip'
              await requireActive()
              await relocation.assertNotRelocated()
              // Discovery can publish independently of runtime writers. A
              // route that rejoined must keep its row, along with all others
              // in this staged prune.
              const current = await readVaultRoster(paths.roster)
              return rosterAllowsRuntimePrune(current) &&
                !current.rows.some((row) => removed.has(row.routeId))
                ? 'publish'
                : 'skip'
            },
          },
        )
      }),
    )
  }

  function startDiscovery(foreground: boolean) {
    const epoch = foregroundEpoch
    const owner = custody
    const transportEpoch = custodyTransportEpoch
    const discover = options.discover ?? owner.discover
    let listed = false
    let listSequence: number | undefined
    observeLock?.({
      type: 'acquiring',
      name: 'claustrum-roster',
      path: paths.roster,
    })
    const work = refreshVaultRoster({
      path: paths.roster,
      custody: {
        discover(signal) {
          listSequence = refusalSequence
          return discover(signal)
        },
      },
      signal: shutdown.signal,
      onInventory: () => {
        listed = true
      },
      // Recheck custody under the roster write lock before staging a new
      // roster; returning false publishes nothing.
      isActive: async () => {
        const allowed = (await active()) && !(await relocation.isRelocated())
        assertHostAuthorityStable()
        return allowed
      },
      // The vault can start to list a login under a longer account id. Without
      // this comparison it would lose its route id, order and off switch.
      projection: () => ({ reservedRouteIds, sameAccount }),
    })
      .then(async (roster) => {
        retainNativeVaultRoster(paths.roster, roster)
        if (
          listed &&
          roster &&
          custody === owner &&
          transportEpoch === custodyTransportEpoch &&
          listSequence !== undefined
        ) {
          for (const [routeId, mark] of refusals)
            if (mark.code !== 'home-away' && mark.sequence <= listSequence)
              refusals.delete(routeId)
        }
        // Save the primary account selection once per discovery, not once per
        // caller waiting for it.
        await publishPrimaryPin(shutdown.signal)
        if (listed) scheduleRuntimePrune(roster)
        return roster
      })
      .catch((error) => {
        if (
          attempt.foreground &&
          foregroundEpoch === epoch &&
          !shutdown.signal.aborted
        ) {
          foregroundDelay = Math.min(
            foregroundDelay ? foregroundDelay * 2 : 250,
            5000,
          )
          foregroundRetryAt = clock() + foregroundDelay
        }
        throw error
      })
      .finally(() => {
        refreshing = undefined
      })
    const attempt = {
      foreground,
      work,
      get listSequence() {
        return listSequence
      },
    }
    return attempt
  }

  async function refreshDiscovery(
    caller: 'cold' | 'ready' | 'authorize' | 'explicit' | 'poll' | 'refusal',
    signal?: AbortSignal,
  ) {
    const combined = signalFor(signal)
    if (!(await waitFor(active(), combined))) return undefined
    const foreground =
      caller !== 'explicit' && caller !== 'poll' && caller !== 'refusal'
    for (;;) {
      await waitFor(observeEnrollment(combined), combined)
      check(combined)
      let attempt = refreshing
      if (caller === 'refusal') {
        // A list already in flight could only describe the old state. A
        // discovery still waiting to start its list can cover the new refusal.
        if (
          attempt?.listSequence !== undefined &&
          attempt.listSequence < refusalSequence
        ) {
          await waitFor(attempt.work, combined).catch(() => {})
          continue
        }
      }
      const coolingDown = foregroundRetryAt > clock()
      // A skipped tick must leave the current watch and observers alone.
      if (!attempt && caller === 'poll' && coolingDown) return null
      if (
        !attempt &&
        (caller === 'cold' ||
          caller === 'authorize' ||
          (caller !== 'refusal' && coolingDown))
      ) {
        const wake = foregroundWake.signal
        const roster = await waitFor(readVaultRoster(paths.roster), combined)
        check(combined)
        // A discovery that started during the read may already have written
        // the roster, but it still needs to publish the primary pin.
        attempt = refreshing
        if (!attempt) {
          retainRoster(roster)
          if (roster?.view) return roster
          // In-process publication wakes us immediately. Re-read occasionally
          // for a peer process's publication or an enrollment replacement.
          const ms = Math.min(100, foregroundRetryAt - clock())
          if (ms > 0) {
            await sleep(ms, undefined, {
              signal: AbortSignal.any([wake, combined]),
            }).catch(() => check(combined))
            continue
          }
        }
      }
      // Abort only this caller's wait; shared discovery may still be needed by
      // another request or the background watcher.
      if (!attempt) {
        attempt = startDiscovery(foreground)
        refreshing = attempt
      }
      if (foreground) attempt.foreground = true
      try {
        return await waitFor(attempt.work, combined)
      } catch (error) {
        if (caller !== 'cold' || combined.aborted || !foregroundDelay)
          throw error
      }
    }
  }

  function signalFor(signal?: AbortSignal) {
    check(signal)
    return AbortSignal.any([shutdown.signal, ...(signal ? [signal] : [])])
  }
  async function active() {
    check()
    const mode = await readNativeEnrollmentMode(options.host, env)
    check()
    const hosted = isVaultHosted()
    // Revocation can close custody without shutting down the runtime.
    // Release the closed custody's watch and transport before replacing it.
    if (hosted !== custodyHosted || custody.closed) {
      closeCustody()
      custodyHosted = hosted
      if (mode === 'claustrum') custody = newCustody(hosted)
    }
    return mode === 'claustrum'
  }
  async function requireActive(signal?: AbortSignal) {
    check(signal)
    if (!(await active())) throw new NativeCustodyError('route-unavailable')
    check(signal)
  }
  async function publishPrimaryPin(signal?: AbortSignal, absentOnly = false) {
    await requireActive(signal)
    const owner = custody
    const generation = owner.generation ?? 0
    // Existing settings need no initialization. Avoid the shared roster write
    // lock so concurrent plugin starts cannot delay reads of that complete file.
    if (absentOnly && !(await nativeVaultFileAbsent(paths.config))) return
    const roster = await readVaultRoster(paths.roster)
    if (absentOnly && !(await nativeVaultFileAbsent(paths.config))) return
    // A default whose sign-in lapsed (needs_reauth, expired, revoked) stays
    // pinned as main so it is shown once, as main, with its state. Serving
    // is still refused separately for any vault row that is not active.
    const primaryFor = (roster: NativeVaultRosterDocument | undefined) =>
      roster?.rows.find(
        (row) =>
          (row.credentialId === NATIVE_PRIMARY_CREDENTIAL_ID ||
            row.aliases?.includes(NATIVE_PRIMARY_CREDENTIAL_ID)) &&
          row.credentialType === 'oauth' &&
          !row.unclaimed &&
          typeof row.accountIdentity === 'string' &&
          row.accountIdentity.length > 0,
      )
    const primary = primaryFor(roster)
    // A retained default is not evidence that the primary left or changed.
    if (primary?.stale) return
    const read = await store.readSettings()
    if (read.status !== 'ready') throw new NativeCustodyError('invalid-state')
    const previous = nativeVaultPrimaryPin(read.settings)
    if (
      !absentOnly &&
      ((!primary && !previous) ||
        (primary &&
          previous?.routeId === primary.routeId &&
          previous.credentialId === NATIVE_PRIMARY_CREDENTIAL_ID &&
          previous.accountIdentity === primary.accountIdentity))
    )
      return
    const assertPrimary = async () => {
      await requireActive(signal)
      const pinned = primaryFor(await readVaultRoster(paths.roster))
      if (
        pinned?.stale ||
        pinned?.routeId !== primary?.routeId ||
        pinned?.accountIdentity !== primary?.accountIdentity
      )
        throw new NativeRuntimeError('publication-refused')
      assertCustodyOwner(owner, generation)
    }
    const writer = createNativePoolStore({
      paths,
      quota: nativeQuotaCodec,
      onLockEvent: options.onLockEvent,
      onStep: async (point) => {
        if (point === 'before-config-write' || point === 'before-state-write') {
          await relocation.assertNotRelocated()
          await assertPrimary()
        }
      },
    })
    await writer.updateSettings(async (settings) => {
      // Another writer may have created settings before this writer acquired
      // the settings-file lock. Initialization must leave that file untouched.
      if (absentOnly && !(await nativeVaultFileAbsent(paths.config)))
        return settings
      if (primary) {
        settings.mainAccountId = primary.routeId
        settings.claustrum = {
          primaryAccount: {
            credentialId: NATIVE_PRIMARY_CREDENTIAL_ID,
            accountId: primary.accountIdentity,
          },
        }
      } else {
        delete settings.mainAccountId
        delete settings.claustrum
      }
      return settings
    })
  }

  function resolveRow(
    roster: NativeVaultRosterDocument | undefined,
    routeId: string,
    pin: NativeVaultPrimaryPin | undefined,
  ) {
    return routeId === 'main' || routeId === pin?.routeId
      ? nativeVaultPrimaryRow(roster, pin)
      : roster?.rows.find((row) => row.routeId === routeId)
  }

  async function rowFor(
    roster: NativeVaultRosterDocument | undefined,
    routeId: string,
  ) {
    const settings = await readNativePoolSettings(store.readSettings())
    if (settings.status !== 'ready')
      throw new NativeCustodyError('invalid-state')
    return resolveRow(roster, routeId, nativeVaultPrimaryPin(settings.settings))
  }
  function requireIssued(receipt: NativeCustodyReceipt) {
    check()
    const route = issued.get(receipt)
    if (!route) throw new NativeCustodyError('no-receipt')
    assertCustodyOwner(route.owner, route.generation)
    return route
  }
  const quotaObservations = new NativeQuotaObservations()
  const usage = createNativeVaultUsage({
    setTimeout: options.setTimeout,
    clearTimeout: options.clearTimeout,
    recencyOnly,
    write: mutateReceipt,
    sameAuthority(a, b) {
      const left = issued.get(a)
      const right = issued.get(b)
      return (
        !!left &&
        !!right &&
        left.logicalId === right.logicalId &&
        sameAccount(
          a.assertedAccountIdentity ?? '',
          b.assertedAccountIdentity ?? '',
        ) &&
        left.owner === right.owner &&
        left.generation === right.generation
      )
    },
    track: (work) => quotaObservations.trackPublication(work),
    dropped: (count) => quotaObservations.countDroppedPublications(count),
  })
  const runtime: NativeVaultRuntime = {
    hasCredentialRefusals: () => {
      if (!refusals.size) return false
      const now = refusalTime()
      for (const [route, mark] of refusals)
        if (mark.expiresAt <= now) refusals.delete(route)
      return refusals.size > 0
    },
    quotaObservations,
    drainQuotaPublications: () =>
      waitForNativeUsageDrain(quotaObservations.drain()),
    quotaLineage(routeId, credentialId, accountIdentity, roster, pin) {
      if (!credentialId || !accountIdentity) return undefined
      const row = resolveRow(roster, routeId, pin)
      if (
        !row?.accountIdentity ||
        !sameAccount(row.accountIdentity, accountIdentity) ||
        (row.credentialId !== credentialId &&
          !row.aliases?.includes(credentialId))
      )
        return undefined
      return nativeVaultQuotaLineage({ credentialId, accountIdentity })
    },
    holdQuotaFailures() {
      const failureOf = usage.holdQuotaFailures()
      return (routeId, credentialId, accountIdentity) =>
        failureOf(
          versionKey(routeId, credentialId, accountIdentity),
          (receipt) => {
            const route = issued.get(receipt)
            return (
              !!route &&
              // The key names only the person, who can have two organizations.
              !!accountIdentity &&
              !!receipt.assertedAccountIdentity &&
              sameAccount(receipt.assertedAccountIdentity, accountIdentity) &&
              route.owner === custody &&
              !custody.closed &&
              route.generation === (custody.generation ?? 0)
            )
          },
        )
    },
    watch(options) {
      check()
      if (!Number.isFinite(options.intervalMs) || options.intervalMs < 0)
        throw new RangeError('Invalid native vault poll interval')
      const watch = { ...options }
      watchers.add(watch)
      schedulePoll()
      pollReady ??= poll()
      let closed = false
      return {
        ready: pollReady,
        close() {
          if (closed) return
          closed = true
          watchers.delete(watch)
          schedulePoll()
          if (!watchers.size) {
            pollReady = undefined
            // Nothing listens for roster changes any more.
            closeRosterWatch()
          }
        },
      }
    },
    initializeSettings: () => publishPrimaryPin(undefined, true),
    async read() {
      await requireActive()
      const roster = await readVaultRoster(paths.roster)
      retainRoster(roster)
      check()
      return projectRefusals(roster)
    },
    async refresh(signal, admission) {
      return (
        (await refreshDiscovery(admission ?? 'explicit', signal)) ?? undefined
      )
    },
    async authorize(logicalId, signal, authorizeOptions) {
      const combined = signalFor(signal)
      await requireActive(combined)
      let roster: NativeVaultRosterDocument | undefined =
        (await readVaultRoster(paths.roster)) ?? undefined
      if (!roster) {
        const deadline = AbortSignal.timeout(NATIVE_VAULT_REQUEST_DEADLINE_MS)
        try {
          roster =
            (await refreshDiscovery(
              'authorize',
              AbortSignal.any([combined, deadline]),
            )) ?? undefined
        } catch (error) {
          check(combined)
          if (deadline.aborted && error === deadline.reason)
            throw new NativeCustodyError('vault-unreachable')
          throw error
        }
      }
      retainRoster(roster)
      const row = await rowFor(roster, logicalId)
      if (row?.credentialType !== 'oauth' || !row.accountIdentity)
        throw new NativeCustodyError('route-unavailable')
      if (!row.enabled) throw new NativeCustodyError('route-declined')
      if (!nativeAccountCanServe(row))
        throw new NativeCustodyError(
          row.state === 'needs_reauth' ? 'sign-in-required' : 'not-active',
        )
      const owner = custody
      const generation = owner.generation ?? 0
      const readSequence = refusalSequence
      const transportEpoch = custodyTransportEpoch
      const receipt = await owner
        .authorize(
          {
            credentialId: row.credentialId,
            accountIdentity: row.accountIdentity,
          },
          combined,
          authorizeOptions,
        )
        .catch((error: unknown) => {
          if (
            error instanceof NativeCustodyError &&
            (isNativeVaultLoginRefusal(error.code) ||
              error.code === 'record-not-found')
          ) {
            check(combined)
            // A late answer from the replaced connection is not evidence
            // about the login on the connection that now serves the host.
            if (
              custody !== owner ||
              owner.closed ||
              (owner.generation ?? 0) !== generation ||
              transportEpoch !== custodyTransportEpoch
            )
              throw new NativeCustodyError('unavailable')
            if (error.code !== 'record-not-found') {
              markRefusal(row, generation, error.code, readSequence)
            } else if (!refusalDiscovery) {
              refusalSequence++
              discoverAfterRefusal()
            }
          }
          throw error
        })
      await requireActive(combined)
      const currentRoster = await readVaultRoster(paths.roster)
      retainRoster(currentRoster)
      const current = await rowFor(currentRoster, logicalId)
      if (
        !current?.enabled ||
        current.routeId !== row.routeId ||
        !current.accountIdentity ||
        !sameAccount(row.accountIdentity, current.accountIdentity) ||
        // The row can gain its organization while the vault answers. Then the
        // answer has to fit that organization too, not only the person.
        (receipt.assertedAccountIdentity !== undefined &&
          !sameAccount(
            current.accountIdentity,
            receipt.assertedAccountIdentity,
          )) ||
        (current.credentialId !== receipt.credentialId &&
          !current.aliases?.includes(receipt.credentialId))
      )
        throw new NativeCustodyError('identity-changed')
      // A fresh GET does not override a roster revocation observed while it was
      // pending. The selected row must still be active before its receipt exits.
      if (!nativeAccountCanServe(current))
        throw new NativeCustodyError(
          current.state === 'needs_reauth' ? 'sign-in-required' : 'not-active',
        )
      // No receipt leaves once the dataset has moved. A credential issued
      // just before the move is harmless: the vault keeps the token and
      // reissues it per send, and nothing is written here.
      await relocation.assertNotRelocated()
      check(combined)
      assertCustodyOwner(owner, generation)
      const key = versionKey(
        row.routeId,
        receipt.credentialId,
        receipt.assertedAccountIdentity,
      )
      versions.set(key, Math.max(versions.get(key) ?? 0, receipt.recordVersion))
      const currentRefusal = refusalOf(current)
      if (currentRefusal) {
        const mark = refusals.get(current.routeId)
        // A read already in flight cannot disprove a newer refusal. A home
        // preference does not invalidate an otherwise usable receipt.
        if (mark && mark.sequence > readSequence) {
          if (currentRefusal !== 'home-away')
            throw new NativeCustodyError(currentRefusal)
        } else {
          refusals.delete(current.routeId)
        }
      }
      issued.set(receipt, {
        routeId: row.routeId,
        logicalId,
        owner,
        generation,
      })
      return receipt
    },
    async reportFailure(receipt, status, source) {
      requireIssued(receipt)
      await custody.reportFailure(receipt, status, source)
    },
    async prepareRetry(served, signal, site) {
      const route = requireIssued(served)
      if (served.fromKeptReceipt) {
        // Handle rejection of a receipt reused during an outage even if the
        // caller has not reported it yet. Do not reauthorize or replay the send.
        await custody.reportFailure(served, 401, 'direct')
        return { retry: false, reason: 'reauthorize-failed' }
      }
      // Return the retry decision with any fresh receipt, including a refused
      // one, so diagnostics can record the newly observed recordVersion.
      const decide = async (): Promise<
        [NativeCustodyRetry, NativeCustodyReceipt | undefined]
      > => {
        if (retryUsed.has(served))
          return [{ retry: false, reason: 'version-not-newer' }, undefined]
        retryUsed.add(served)
        let next: NativeCustodyReceipt
        try {
          next = await runtime.authorize(route.logicalId, signal, {
            refreshRetry: false,
          })
        } catch (error) {
          check(signal)
          const code =
            error instanceof NativeCustodyError ? error.code : 'unavailable'
          return [
            { retry: false, reason: 'reauthorize-failed', code },
            undefined,
          ]
        }
        if (next.credentialId !== served.credentialId)
          return [{ retry: false, reason: 'credential-changed' }, next]
        // A bare assertion alone cannot distinguish two organizations, and
        // neither can a bare roster row. Check both records of the account.
        if (
          !served.accountIdentity ||
          !next.accountIdentity ||
          !sameAccount(served.accountIdentity, next.accountIdentity) ||
          !served.assertedAccountIdentity ||
          !next.assertedAccountIdentity ||
          !sameAccount(
            served.assertedAccountIdentity,
            next.assertedAccountIdentity,
          )
        )
          return [{ retry: false, reason: 'account-changed' }, next]
        if (
          next.fromKeptReceipt ||
          !(next.recordVersion > served.recordVersion)
        )
          return [{ retry: false, reason: 'version-not-newer' }, next]
        // Mark the retry-issued receipt too, so handing it back cannot restart
        // the request's one permitted strict-newer-version 401 retry.
        retryUsed.add(next)
        return [{ retry: true, receipt: next }, next]
      }
      const [result, current] = await decide()
      // Record each retry decision so a 401 reported against an old version
      // can be matched with the vault refresh that replaced it. The credential
      // id and versions identify the record; no token or raw error is logged.
      if (site)
        logger.debug('claustrum', 'scoped 401 re-authorized', {
          site,
          credentialId: served.credentialId,
          servedVersion: served.recordVersion,
          currentVersion: current?.recordVersion ?? null,
          retry: result.retry,
          reason: result.retry ? 'rotated' : result.reason,
        })
      requireIssued(served)
      if (current) requireIssued(current)
      return result
    },
    publish(receipt, rawPatch, signal) {
      const patch = captureNativeMetadataPatch(rawPatch)
      const route = issued.get(receipt)
      if (route && usageOnly(patch)) {
        const login = versionKey(
          route.routeId,
          receipt.credentialId,
          receipt.assertedAccountIdentity,
        )
        const enqueue = (publicationSignal: AbortSignal) =>
          usage.enqueue(login, receipt, patch, publicationSignal)
        return signal
          ? enqueue(signal)
          : quotaObservations.trackPublication(enqueue)
      }
      const write = (publicationSignal: AbortSignal) =>
        mutateReceipt(
          receipt,
          // The quota in the patch joins the saved quota field by field, so
          // an older reading can no longer replace newer ones and needs no
          // refusal of its own. prime and authLineageId are applied as sent,
          // with no order check; they rely on their callers never sending
          // them with quota (incrementPrimeUsage and getOrCreateAuthLineage
          // write them on their own).
          (old) => applyNativeMetadataPatch(old, patch),
          recencyOnly(patch) ? 'skip' : 'refuse',
          publicationSignal,
        )
      return signal ? write(signal) : quotaObservations.trackPublication(write)
    },
    resetBackoff(receipt, kind = 'all') {
      return mutateReceipt(receipt, (old) => {
        const clear = Math.max(
          options.now?.() ?? Date.now(),
          old.refreshErrorClearedAt ?? 0,
          old.quotaErrorClearedAt ?? 0,
          old.lastRefreshError?.checkedAt ?? 0,
          old.lastQuotaRefreshError?.checkedAt ?? 0,
        )
        const next = { ...old }
        if (kind !== 'quota') {
          delete next.lastRefreshError
          next.refreshErrorClearedAt = clear
        }
        if (kind !== 'refresh') {
          delete next.lastQuotaRefreshError
          next.quotaErrorClearedAt = clear
          next.quotaErrorGeneration = (old.quotaErrorGeneration ?? 0) + 1
        }
        return next
      })
    },
    async getOrCreateAuthLineage(receipt) {
      let lineage: string | undefined
      const kept = await mutateReceipt(receipt, (old) => {
        lineage = old.authLineageId ?? randomUUID()
        return { ...old, authLineageId: lineage }
      })
      return kept ? lineage : undefined
    },
    incrementPrimeUsage(receipt, delta = {}) {
      const inputTokens = delta.inputTokens ?? 0
      const outputTokens = delta.outputTokens ?? 0
      if (
        ![inputTokens, outputTokens].every(
          (value) => Number.isSafeInteger(value) && value >= 0,
        )
      )
        throw new NativeRuntimeError('publication-refused')
      return mutateReceipt(receipt, (old) => ({
        ...old,
        prime: {
          count: (old.prime?.count ?? 0) + 1,
          inputTokens: (old.prime?.inputTokens ?? 0) + inputTokens,
          outputTokens: (old.prime?.outputTokens ?? 0) + outputTokens,
          since: old.prime?.since ?? options.now?.() ?? Date.now(),
        },
      }))
    },
    async fetchQuota(
      routeId,
      fetchImpl = fetch,
      signal,
      dispatch,
      purpose,
      onPollReply,
    ) {
      const row = await rowFor(await runtime.read(), routeId)
      const cacheOnly = purpose === 'background-cache'
      // A background sweep asks insula about the roster row's account (its
      // list_scoped account_id) before any credential is fetched.
      let swept: InsulaQuotaResult<InsulaClaudeQuota> | undefined
      if ((purpose === 'background' || cacheOnly) && row) {
        // The background sweep already warmed the cache. Leave provider polling
        // to the due-gated background path when there is no current reading.
        if (!cacheOnly) await refreshInsula()
        check(signal)
        swept = insulaLookup(row.accountIdentity)
        if (swept.miss === 'cold' || swept.miss === 'upstream-failed') {
          noteQuotaSource(row.routeId, 'skipped', swept.miss)
          throw new QuotaRefreshDeferred()
        }
      }
      if (cacheOnly && (swept?.miss || !swept?.reading))
        throw new QuotaRefreshDeferred()
      // The last failed check can still be waiting to be saved. Take it before
      // reading the file, so that it can't be missing from both.
      const unsaved =
        row?.credentialId && row.accountIdentity
          ? runtime.holdQuotaFailures()(
              row.routeId,
              row.credentialId,
              row.accountIdentity,
            )
          : undefined
      const state = await readNativeRuntime(paths.runtime, paths.storageId)
      const before =
        state.status === 'ready'
          ? state.state.accounts[row?.routeId ?? '']
          : undefined
      const matchingBefore = (receipt: NativeCustodyReceipt) => {
        const route = issued.get(receipt)
        const binding = before?.binding
        return route &&
          binding?.kind === 'custody' &&
          binding.storageId === paths.storageId &&
          binding.routeId === route.routeId &&
          binding.credentialId === receipt.credentialId &&
          receipt.assertedAccountIdentity &&
          sameAccount(binding.accountIdentity, receipt.assertedAccountIdentity)
          ? before && rebindVaultEntry(before, receipt.assertedAccountIdentity)
          : undefined
      }
      const result = await fetchReading(
        routeId,
        fetchImpl,
        signal,
        async (receipt, transport) => {
          // A served receipt is still needed with an insula reading: the
          // reading is published bound to this login and account.
          let lookup: InsulaQuotaResult<InsulaClaudeQuota> = {
            miss: 'unreachable',
          }
          let accountChanged = false
          if (purpose === 'background' || cacheOnly) {
            // The sweep joined the roster row's account; publish it only for
            // a credential served for that same account.
            if (
              swept &&
              row?.accountIdentity &&
              receipt.assertedAccountIdentity &&
              sameAccount(row.accountIdentity, receipt.assertedAccountIdentity)
            )
              lookup = swept
            else if (swept) accountChanged = true
          } else if (purpose === 'admission') {
            // Only the account id the vault asserted for this credential.
            lookup = insulaLookup(receipt.assertedAccountIdentity)
          }
          // Admission polls on every miss except an upstream failure. A dated
          // reading attached to that failure avoids another GET to a refusing account.
          const reading: InsulaClaudeQuota | undefined =
            !lookup.miss ||
            (purpose === 'admission' && lookup.miss === 'upstream-failed')
              ? lookup.reading
              : undefined
          if (purpose)
            noteQuotaSource(
              row?.routeId ?? routeId,
              reading
                ? 'insula'
                : lookup.miss === 'upstream-failed'
                  ? 'skipped'
                  : 'fallback',
              accountChanged
                ? 'account-changed'
                : (lookup.miss ?? 'insula-reading'),
            )
          // The raw reading is published; the store joins it under its lock.
          if (reading) return reading
          if (
            cacheOnly ||
            (purpose === 'admission' && lookup.miss === 'upstream-failed')
          )
            return undefined
          return fetchOAuthQuotaSnapshot({
            accessToken: receipt.accessToken,
            fetchImpl: transport,
            now: options.now,
          })
        },
        (error, receipt) => {
          const matched = matchingBefore(receipt)
          const saved = matched?.lastQuotaRefreshError
          const accountIdentity = receipt.assertedAccountIdentity
          // Failures in a row lengthen the pause, saved or not. The vault may
          // have added the organization to the account id since the last one.
          const previous =
            unsaved &&
            accountIdentity &&
            sameAccount(unsaved.accountIdentity ?? '', accountIdentity) &&
            unsaved.checkedAt >= (saved?.checkedAt ?? 0) &&
            unsaved.checkedAt > (matched?.quotaErrorClearedAt ?? -1)
              ? { ...unsaved, accountIdentity }
              : saved
          const failure = nativeQuotaFailure(
            error,
            accountIdentity,
            Math.max(
              options.now?.() ?? Date.now(),
              (matched?.quotaErrorClearedAt ?? -1) + 1,
            ),
            previous,
          )
          if (failure)
            void quotaObservations.trackPublication((publicationSignal) =>
              runtime.publish(
                receipt,
                { lastQuotaRefreshError: failure },
                publicationSignal,
              ),
            )
        },
        dispatch,
      )
      if (!result.value) throw new QuotaRefreshDeferred()
      const quota = {
        ...result.value,
        accountIdentity: result.receipt.assertedAccountIdentity,
      }
      const accountUuid = result.receipt.assertedAccountIdentity
      if (!accountUuid) throw new NativeCustodyError('identity-unasserted')
      const matched = matchingBefore(result.receipt)
      const now = options.now?.() ?? Date.now()
      const checkedAt = quota.checkedAt ?? now
      // A success clears only failures up to the reading's own clock, so a
      // cached insula reading never clears a newer failure.
      const quotaErrorClearedAt = Math.max(
        checkedAt,
        matched?.quotaErrorClearedAt ?? 0,
      )
      // Callers get the reading joined with saved quota, but exhaustion proof
      // must come from this reply alone. A saved header may round up to 100%.
      const stored = matched?.quota
        ? fromNativeQuotaMap(matched.quota)
        : undefined
      const view =
        stored && !quotaAccountsConflict(stored, quota)
          ? joinQuota(stored, quota, now)
          : quota
      void quotaObservations.publish(
        routeId,
        {
          lineage: nativeVaultQuotaLineage(result.receipt),
          login: result.receipt.credentialId,
          accountUuid,
          entry: { quota, checkedAt, refreshAfter: checkedAt },
          generalExhausted: nativePollQuotaGenerallyExhausted(quota),
          quotaErrorClearedAt,
        },
        (publicationSignal) =>
          runtime.publish(
            result.receipt,
            { quota, quotaErrorClearedAt },
            publicationSignal,
          ),
      )
      onPollReply?.(quota)
      return view
    },
    async fetchProfile(routeId, fetchImpl = fetch, signal) {
      const result = await readProfile(routeId, fetchImpl, signal)
      await runtime.publish(result.receipt, { profile: result.value })
      return result.value
    },
    async fetchProfileForDisplay(routeId, fetchImpl = fetch, signal) {
      const result = await readProfile(routeId, fetchImpl, signal)
      return nativeDisplayProfile(
        result.value,
        () => runtime.publish(result.receipt, { profile: result.value }),
        currentDisplaySubject(result.receipt),
      )
    },
    async setEnabled(routeId, enabled) {
      await requireActive()
      const owner = custody
      const generation = owner.generation ?? 0
      const roster = await readVaultRoster(paths.roster)
      const row = await rowFor(roster, routeId)
      if (!row) throw new NativeCustodyError('route-unavailable')
      // Update acceptance and the enabled flag together under the roster write
      // lock. Compare that held flag before changing it so repeated enable or
      // disable calls report no change. Enabling removes this credential/account
      // pair from declined entries; disabling adds it so discovery cannot enable
      // it again.
      const changed = await mutateVaultRoster(
        paths.roster,
        async (current) => {
          // Runs under the roster write lock, which a mover holds while it
          // replaces the runtime files with tombstones.
          await relocation.assertNotRelocated()
          assertCustodyOwner(owner, generation)
          const held = current?.rows.find(
            (entry) => entry.routeId === row.routeId,
          )
          if (!current || !held)
            throw new ClaustrumConsumerError(
              'route-unavailable',
              'Claustrum route is not in the roster',
            )
          if (!enabled) custody.forget(held.credentialId)
          return {
            next: {
              ...current,
              declined: enabled
                ? acceptAccount(
                    current.declined,
                    [held.credentialId, ...(held.aliases ?? [])],
                    held.accountIdentity,
                  )
                : declineAccount(
                    current.declined,
                    held.credentialId,
                    held.accountIdentity,
                  ),
              rows: current.rows.map((entry) =>
                entry === held ? { ...entry, enabled } : entry,
              ),
            },
            result: held.enabled !== enabled,
          }
        },
        {
          beforePublish: () => {
            assertCustodyOwner(owner, generation)
            return Promise.resolve()
          },
        },
      )
      retainNativeVaultRoster(paths.roster, await readVaultRoster(paths.roster))
      assertCustodyOwner(owner, generation)
      return changed
    },
    close() {
      if (closing) return closing
      insula?.release()
      insula = undefined
      watchers.clear()
      closeRosterWatch()
      schedulePoll()
      if (shutdown.signal.aborted) return
      usage.close()
      const finish = () => {
        shutdown.abort(new NativeCustodyError('closed'))
        unwatchAuthority()
        unwatchHostAuthority()
        closeCustody()
        return store.close()
      }
      const drainRoster = async () => {
        if (!refreshing && !refusalDiscovery) return
        // Abort releases the refresh's callers, not its roster or settings
        // lock wait. Give the refresh a chance to finish without holding up close.
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            Promise.allSettled([refreshing?.work, refusalDiscovery]),
            new Promise<void>((resolve) => {
              timer = (options.setTimeout ?? setTimeout)(
                resolve,
                ROSTER_SHUTDOWN_GRACE_MS,
              )
            }),
          ])
        } finally {
          ;(options.clearTimeout ?? clearTimeout)(timer)
        }
      }
      // Metadata writes recheck active custody before renaming. Leave custody
      // active until those writes finish, but close idle custody synchronously.
      closing = (
        quotaObservations.hasPendingPublications()
          ? quotaObservations.close().finally(finish)
          : Promise.resolve(finish())
      ).finally(drainRoster)
      return closing
    },
  }
  function currentDisplaySubject(receipt: NativeCustodyReceipt) {
    const { routeId, logicalId } = requireIssued(receipt)
    // Keep only route, account ID, credential ID and version for later checks.
    // Checking a display must not acquire or retain an access token.
    const subject = {
      routeId,
      logicalId,
      credentialId: receipt.credentialId,
      accountIdentity: receipt.assertedAccountIdentity,
      recordVersion: receipt.recordVersion,
    }
    const key = versionKey(
      routeId,
      subject.credentialId,
      subject.accountIdentity,
    )
    return async () => {
      await requireActive()
      const row = await rowFor(
        await readVaultRoster(paths.roster),
        subject.logicalId,
      )
      if (
        !row ||
        !nativeAccountCanServe(row) ||
        row.routeId !== subject.routeId ||
        !row.accountIdentity ||
        !subject.accountIdentity ||
        !sameAccount(row.accountIdentity, subject.accountIdentity) ||
        (row.credentialId !== subject.credentialId &&
          !row.aliases?.includes(subject.credentialId)) ||
        (versions.get(key) ?? 0) > subject.recordVersion
      )
        return false
      const read = await readNativeRuntime(paths.runtime, paths.storageId)
      if (read.status === 'missing') return true
      if (read.status !== 'ready') return false
      const binding = read.state.accounts[subject.routeId]?.binding
      return (
        !binding ||
        (binding.kind === 'custody' &&
          sameAccount(binding.accountIdentity, subject.accountIdentity) &&
          binding.credentialId === subject.credentialId &&
          binding.recordVersion <= subject.recordVersion)
      )
    }
  }

  /**
   * `onSuperseded` chooses what happens when this process issues a newer
   * version of the receipt's credential, or finds one saved: 'refuse' fails
   * the write, 'skip' resolves false without writing, and 'keep' writes all the
   * same. 'keep' is only for fields that merge by their own clock. Account,
   * custody and lease checks refuse the write in every case.
   */
  async function mutateReceipt(
    receipt: NativeCustodyReceipt,
    change: (old: NativeRuntimeEntry) => NativeRuntimeEntry,
    onSuperseded: 'refuse' | 'skip' | (() => 'keep' | 'skip') = 'refuse',
    signal?: AbortSignal,
    onLocked?: () => void,
  ): Promise<boolean> {
    const route = requireIssued(receipt)
    await requireActive()
    const asserted = receipt.assertedAccountIdentity
    if (!asserted) return false
    const key = versionKey(route.routeId, receipt.credentialId, asserted)
    const superseded = () => (versions.get(key) ?? 0) > receipt.recordVersion
    const supersededWrite = () =>
      typeof onSuperseded === 'function' ? onSuperseded() : onSuperseded
    if (superseded() && supersededWrite() !== 'keep') return false
    const row = await rowFor(
      await readVaultRoster(paths.roster),
      route.logicalId,
    )
    if (
      !row?.accountIdentity ||
      row.routeId !== route.routeId ||
      !sameAccount(row.accountIdentity, asserted) ||
      (row.credentialId !== receipt.credentialId &&
        !row.aliases?.includes(receipt.credentialId))
    )
      return false
    const accountIdentity = row.accountIdentity
    let kept = false
    try {
      const outcome = await updateNativeRuntimeOptional(
        paths.runtime,
        paths.storageId,
        (current) => {
          const old = current.accounts[route.routeId]
          const binding = old?.binding
          if (
            binding?.kind === 'custody' &&
            binding.credentialId === receipt.credentialId &&
            sameAccount(binding.accountIdentity, asserted) &&
            binding.recordVersion > receipt.recordVersion &&
            supersededWrite() !== 'keep'
          )
            throw new NativeRuntimeError('runtime-conflict')
          const same =
            binding?.kind === 'custody' &&
            sameAccount(binding.accountIdentity, accountIdentity) &&
            (binding.credentialId === row.credentialId ||
              row.aliases?.includes(binding.credentialId))
          // The saved entry, this receipt and the roster row can each spell the
          // account differently around a vault update. Save the row's spelling.
          current.accounts[route.routeId] = rebindVaultEntry(
            change({
              ...(same && old ? rebindVaultEntry(old, accountIdentity) : {}),
              binding: {
                kind: 'custody',
                storageId: paths.storageId,
                routeId: route.routeId,
                credentialId: receipt.credentialId,
                accountIdentity,
                // A late reading must not take the saved version back.
                recordVersion: Math.max(
                  receipt.recordVersion,
                  same && binding.credentialId === receipt.credentialId
                    ? binding.recordVersion
                    : 0,
                ),
              },
            }),
            accountIdentity,
          )
          kept = true
          return current
        },
        {
          onLockEvent: onLocked
            ? (event) => {
                if (event.type === 'acquired') onLocked()
                return options.onLockEvent?.(event)
              }
            : options.onLockEvent,
          signal,
          beforeCommit: () => assertCustodyOwner(route.owner, route.generation),
          beforeRename: async () => {
            await requireActive()
            const pinned = await rowFor(
              await readVaultRoster(paths.roster),
              route.logicalId,
            )
            if (
              !pinned?.accountIdentity ||
              pinned.routeId !== route.routeId ||
              !sameAccount(pinned.accountIdentity, accountIdentity) ||
              !sameAccount(pinned.accountIdentity, asserted) ||
              (pinned.credentialId !== receipt.credentialId &&
                !pinned.aliases?.includes(receipt.credentialId))
            )
              throw new NativeRuntimeError('publication-refused')
            const late = superseded() ? supersededWrite() : 'keep'
            if (late === 'refuse')
              throw new NativeRuntimeError('runtime-conflict')
            assertCustodyOwner(route.owner, route.generation)
            return late === 'skip' ? 'skip' : 'publish'
          },
        },
      )
      if (outcome.status === 'skipped') return false
    } catch (error) {
      if (
        error instanceof NativeRuntimeError &&
        error.code === 'runtime-conflict'
      )
        return false
      throw error
    }
    return kept
  }
  async function fetchReading<T>(
    routeId: string,
    fetchImpl: typeof fetch,
    signal: AbortSignal | undefined,
    read: (
      receipt: NativeCustodyReceipt,
      transport: typeof fetch,
    ) => Promise<T>,
    onFailure?: (error: unknown, receipt: NativeCustodyReceipt) => void,
    dispatch?: QuotaRequestDispatch,
  ) {
    const combined = signalFor(signal)
    let served = await runtime.authorize(routeId, combined, {
      refreshRetry: false,
    })
    const isSuperseded = (servedRouteId: string) => {
      const key = versionKey(
        servedRouteId,
        served.credentialId,
        served.assertedAccountIdentity,
      )
      return (versions.get(key) ?? served.recordVersion) > served.recordVersion
    }
    const send = (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const physical = () => {
        const route = requireIssued(served)
        if (!dispatch && isSuperseded(route.routeId))
          throw new NativeCustodyError('identity-changed')
        return fetchImpl(input, {
          ...init,
          signal: init?.signal
            ? AbortSignal.any([combined, init.signal])
            : combined,
        })
      }
      if (!dispatch) return physical()
      return dispatch(physical, async () => {
        await requireActive(combined)
        const route = requireIssued(served)
        const current = await rowFor(
          await readVaultRoster(paths.roster),
          route.logicalId,
        )
        if (
          !current ||
          !nativeAccountCanServe(current) ||
          current.routeId !== route.routeId ||
          !current.accountIdentity ||
          !served.assertedAccountIdentity ||
          !sameAccount(
            current.accountIdentity,
            served.assertedAccountIdentity,
          ) ||
          (current.credentialId !== served.credentialId &&
            !current.aliases?.includes(served.credentialId)) ||
          isSuperseded(route.routeId)
        )
          throw new NativeCustodyError('identity-changed')
        await requireActive(combined)
      })
    }
    let responseStatus: number | undefined
    const transport: typeof fetch = Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        responseStatus = undefined
        let response = await send(input, init)
        responseStatus = response.status
        if (response.status === 401 && !combined.aborted) {
          // Body cleanup can await. Complete it before final retry admission
          // so a decline or revocation during it wins.
          await response.body?.cancel().catch(() => {})
          const report = (receipt: NativeCustodyReceipt) =>
            runtime.reportFailure(receipt, 401, 'direct').catch(() => {
              check(combined)
            })
          // Ask for a strictly newer version before reporting anything. When
          // one exists the served version is already obsolete, so only the
          // receipt whose response is final may be reported as rejected.
          const rejected = served
          let retry: NativeCustodyRetry
          try {
            retry = await runtime.prepareRetry(
              rejected,
              combined,
              'quota-profile',
            )
          } catch (error) {
            await report(rejected)
            throw error
          }
          if (!retry.retry) {
            await report(rejected)
            return response
          }
          served = retry.receipt
          const headers = new Headers(init?.headers)
          headers.set('authorization', `Bearer ${served.accessToken}`)
          responseStatus = undefined
          // A transport failure here propagates unreported: it is not evidence
          // that the newer version was rejected.
          response = await send(input, { ...init, headers })
          responseStatus = response.status
          if (response.status === 401) await report(served)
        }
        return response
      },
      { preconnect: fetchImpl.preconnect },
    )
    let value: T
    try {
      value = await read(served, transport)
    } catch (error) {
      check(combined)
      const safe =
        error instanceof NativeCustodyError ||
        error instanceof NativeRuntimeError
          ? error
          : nativeAccountReadError(error, responseStatus)
      onFailure?.(safe, served)
      throw safe
    }
    check(combined)
    return { value, receipt: served }
  }
  function readProfile(
    routeId: string,
    fetchImpl: typeof fetch,
    signal: AbortSignal | undefined,
  ) {
    return fetchReading(routeId, fetchImpl, signal, (receipt, transport) =>
      fetchOAuthAccountProfile({
        accessToken: receipt.accessToken,
        accountIdentity: receipt.assertedAccountIdentity,
        fetchImpl: transport,
        now: options.now,
        signal,
      }),
    )
  }
  return runtime
}

/**
 * True when a metadata patch records only when the account was last used.
 * That time is advisory: if a newer credential version is issued while the
 * write is staged, dropping the write loses nothing a later write needs, so
 * such a write is skipped rather than failed. Combined with a reading or a
 * failed check, which such a version doesn't end, it is saved with them.
 */
function recencyOnly(patch: NativeAccountMetadataPatch): boolean {
  const keys = Object.keys(patch)
  return (
    keys.length === 1 &&
    keys[0] === 'lastUsed' &&
    typeof patch.lastUsed === 'number'
  )
}

function usageOnly(patch: NativeAccountMetadataPatch): boolean {
  return Object.keys(patch).every(
    (key) =>
      key === 'quota' ||
      key === 'lastUsed' ||
      key === 'lastQuotaRefreshError' ||
      key === 'quotaErrorClearedAt' ||
      key === 'quotaErrorGeneration',
  )
}

function waitFor<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup()
      reject(signal.reason)
    }
    const cleanup = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })
    pending.then(
      (value) => {
        cleanup()
        signal.aborted ? reject(signal.reason) : resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
    if (signal.aborted) abort()
  })
}

const shared = new NativeRuntimeRegistry<NativeVaultRuntime>()

export function nativeVaultRuntimeKey(
  options: NativeVaultRuntimeOptions,
): string {
  return JSON.stringify([
    nativeRuntimeStorageKey(options),
    options.identity
      ? Object.entries(options.identity).sort(([a], [b]) => a.localeCompare(b))
      : undefined,
    ...[
      options.connect,
      options.discover,
      options.readToken,
      options.now,
      options.onLockEvent,
      options.setTimeout,
      options.clearTimeout,
      options.onRosterNoticeHandled,
    ].map(nativeRuntimeOptionIdentity),
  ])
}

/** Each handle owns one reference; disposing it cannot close another host session. */
export function acquireNativeVaultRuntime(
  options: NativeVaultRuntimeOptions,
): NativeVaultRuntime {
  const { use, close } = shared.acquire(nativeVaultRuntimeKey(options), () =>
    createNativeVaultRuntime(options),
  )
  return leaseNativeVaultRuntime(use, close)
}

/** Each account lease wraps the shared vault runtime and tracks its own subscriptions, so releasing the lease removes those subscriptions. */
export function leaseNativeVaultRuntime(
  use: () => NativeVaultRuntime,
  close: () => void | Promise<void>,
): NativeVaultRuntime {
  const watches = new Set<NativeVaultWatch>()
  const quotaObservations = use().quotaObservations
  return {
    hasCredentialRefusals: () => use().hasCredentialRefusals(),
    quotaObservations,
    drainQuotaPublications: () =>
      waitForNativeUsageDrain(quotaObservations.drain()),
    quotaLineage: (...args) => use().quotaLineage(...args),
    holdQuotaFailures: () => use().holdQuotaFailures(),
    watch: (options) => {
      const watch = use().watch(options)
      watches.add(watch)
      return {
        ready: watch.ready,
        close() {
          watches.delete(watch)
          watch.close()
        },
      }
    },
    initializeSettings: () => use().initializeSettings(),
    read: () => use().read(),
    refresh: (signal, admission) => use().refresh(signal, admission),
    authorize: (id, signal, options) => use().authorize(id, signal, options),
    reportFailure: (receipt, status, source) =>
      use().reportFailure(receipt, status, source),
    prepareRetry: (receipt, signal, site) =>
      use().prepareRetry(receipt, signal, site),
    publish: (receipt, patch, signal) => use().publish(receipt, patch, signal),
    fetchQuota: (id, transport, signal, dispatch, purpose, onPollReply) =>
      use().fetchQuota(id, transport, signal, dispatch, purpose, onPollReply),
    fetchProfile: (id, transport, signal) =>
      use().fetchProfile(id, transport, signal),
    fetchProfileForDisplay: (id, transport, signal) =>
      use().fetchProfileForDisplay(id, transport, signal),
    setEnabled: (id, enabled) => use().setEnabled(id, enabled),
    resetBackoff: (receipt, kind) => use().resetBackoff(receipt, kind),
    getOrCreateAuthLineage: (receipt) => use().getOrCreateAuthLineage(receipt),
    incrementPrimeUsage: (receipt, delta) =>
      use().incrementPrimeUsage(receipt, delta),
    close() {
      for (const watch of watches) watch.close()
      watches.clear()
      return close()
    },
  }
}
