import { homedir } from 'node:os'
import { resolve } from 'node:path'
import {
  type AccountStorage,
  type AnthropicBillingRequest,
  acquireNativeAccountRuntime,
  backgroundExtraUsageBlocked,
  type ClaudeGateway,
  ConfirmedRefusals,
  confirmedRefusalLogin,
  createNativeUsagePublisher,
  decidePiStateLayout,
  foregroundExtraUsagePolicy,
  formatNativeValidationBackoffMessage,
  getAccountStatePath,
  getHostClaustrumEnrollmentPaths,
  getPersistedLogLevel,
  getSettingsFilePath,
  getUseExtraUsage,
  isKillswitchEnabled,
  isQuotaBearingHeaderFrame,
  isVaultHosted,
  killswitchPassesPolicy,
  LEGACY_STATE_LAYOUT,
  localMessageThreadCredential,
  logger,
  NativeAccountRefusal,
  type NativeAccountRuntime,
  type NativeAccountRuntimeOptions,
  type NativeAccountSnapshot,
  type NativeAccountView,
  type NativeCustodyAuthorizeOptions,
  type NativeCustodyClient,
  type NativeCustodyReceipt,
  type NativeCustodyReporterSource,
  type NativeHolderRegistration,
  type NativeLocalExternalPolicy,
  type NativePoolPaths,
  type NativeRefreshResult,
  type NativeVaultWatch,
  nativeAccountCanServe,
  nativeAccountRefusal,
  nativeLocalAccountRefusal,
  nativeMigrationAuthorityPhase,
  nativeRuntimeOptionIdentity,
  nativeValidationRetryAt,
  normalizeQuotaHeaders,
  type OAuthQuotaSnapshot,
  quotaSnapshotHasStandardWindows,
  quotaSnapshotModelScopeIsExhausted,
  quotaSnapshotPassesModelScope,
  quotaSnapshotPassesPolicy,
  type RoutingChoice,
  readNativeAccountsForRequest,
  readNativeMigrationJournal,
  resolveClaustrumConnectionPath,
  resolveLocalRoutingDestination,
  resolveNativePoolPaths,
  routingChoiceMatches,
  type SettingsService,
  type StickyQuotaBlocker,
  sameAccount,
  setLogLevel,
  vaultBillingSignIn,
} from '@cortexkit/anthropic-auth-core'
import {
  getPiAccountStoragePath,
  getPiClaustrumConnectionOptions,
  getPiConfigDir,
  requirePiNativeHostAuth,
} from './paths.ts'
import {
  acquirePiPrime,
  type PiPrimeLease,
  type PiPrimeOptions,
} from './prime.ts'
import { formatPiQuotaTime } from './quota-wait.ts'
import { openPiSettings, type PiSettingsOptions } from './settings.ts'
import { fetchPiOAuth } from './transport.ts'

export type PiNativeAttempt = (
  | {
      source: 'local'
      accountIdentity: string
      admission: Extract<NativeRefreshResult, { status: 'usable' }>
    }
  | {
      source: 'vault'
      accountIdentity: string
      receipt: NativeCustodyReceipt
      signIn?: AnthropicBillingRequest['signIn']
    }
) & {
  extraUsage?: StickyQuotaBlocker
  extraUsageEnabled?: boolean
  extraUsageQuota?: OAuthQuotaSnapshot
  background?: boolean
  assertBackgroundHandoff?: () => void
}

export class PiNativeQuotaPolicyRefusal extends Error {
  constructor(message = 'Pi native quota policy refused the OAuth route') {
    super(message)
    this.name = 'PiNativeQuotaPolicyRefusal'
  }
}

export class PiLocalSignInRequired extends Error {
  constructor(readonly routeId: string) {
    super('This Claude login needs a new sign-in.')
  }
}

export function piCredentialId(account: NativeAccountView | undefined) {
  return account?.source === 'vault'
    ? account.credentialId
    : account?.binding && localMessageThreadCredential(account.binding)
}

export function piAttemptAccessToken(attempt: PiNativeAttempt): string {
  return attempt.source === 'vault'
    ? attempt.receipt.accessToken
    : attempt.admission.access
}

function servingLogin(attempt: PiNativeAttempt) {
  return attempt.source === 'vault'
    ? attempt.receipt.credentialId
    : localMessageThreadCredential(attempt.admission.binding)
}

function foregroundQuota(
  confirmed: ConfirmedRefusals | undefined,
  account: NativeAccountSnapshot['accounts'][number],
  current: NativeAccountSnapshot,
  modelId?: string,
  routingChoice?: RoutingChoice,
  quota = account.quota,
) {
  if (
    !getUseExtraUsage(current.policyStorage) ||
    !nativeAccountCanServe(account)
  )
    return undefined
  return foregroundExtraUsagePolicy({
    quota,
    storage: current.policyStorage,
    accountId: account.id,
    modelId,
    confirmed,
    login: confirmedRefusalLogin(account),
    routingAdmission:
      !!routingChoice && routingChoiceMatches(routingChoice, account),
  })
}

function backgroundQuotaBlocked(
  confirmed: ConfirmedRefusals | undefined,
  account: NativeAccountSnapshot['accounts'][number],
  snapshot: NativeAccountSnapshot,
  modelId?: string,
  quota = account.quota,
) {
  return backgroundExtraUsageBlocked({
    accountIdentity: account.accountIdentity,
    quota,
    storage: snapshot.policyStorage,
    modelId,
    login: confirmedRefusalLogin(account),
    confirmed,
  })
}

function confirmedQuotaBlocked(
  confirmed: ConfirmedRefusals | undefined,
  account: NativeAccountView,
  modelId?: string,
  usage?: ReturnType<typeof foregroundQuota>,
) {
  return (
    !usage?.extra &&
    !!confirmed?.blocker(confirmedRefusalLogin(account), modelId, account.quota)
  )
}

/** An answer that ended a wait for an account, not a hold on one. */
const endedWait = (choice?: RoutingChoice) =>
  choice?.endedWait === true && !choice.hold

function requestPolicy(
  routeId: string,
  modelId?: string,
  routingChoice?: RoutingChoice,
  confirmedRefusals?: ConfirmedRefusals,
  heldChoice?: RoutingChoice,
  foreground = false,
  background = false,
) {
  return (
    account: NativeAccountSnapshot['accounts'][number],
    current: NativeAccountSnapshot,
  ): NativeLocalExternalPolicy => {
    if (!nativeAccountCanServe(account))
      return { status: 'blocked', reason: 'account-disabled' }
    if (account.source === 'local' && current.mode !== 'local')
      return { status: 'blocked', reason: 'local-mode-unavailable' }
    if (heldChoice && !routingChoiceMatches(heldChoice, account))
      return { status: 'blocked', reason: 'quota-ineligible' }
    if (
      background &&
      backgroundQuotaBlocked(confirmedRefusals, account, current, modelId)
    )
      return { status: 'blocked', reason: 'quota-ineligible' }
    // The answer that ended the wait outweighs an earlier refusal of the
    // login's extra usage too.
    const usage =
      foreground && !endedWait(heldChoice)
        ? foregroundQuota(
            confirmedRefusals,
            account,
            current,
            modelId,
            routingChoice,
          )
        : undefined
    if (usage?.blocked) return { status: 'blocked', reason: 'quota-ineligible' }
    if (usage?.extra) return { status: 'allowed' }
    if (
      !heldChoice &&
      (confirmedQuotaBlocked(confirmedRefusals, account, modelId, usage) ||
        confirmedRefusals?.includedLimitBlocker(account, {
          model: modelId,
          storage: current.policyStorage,
          routingAdmitted:
            !!routingChoice && routingChoiceMatches(routingChoice, account),
        }))
    )
      return { status: 'blocked', reason: 'quota-ineligible' }
    if (routingChoice && routingChoiceMatches(routingChoice, account))
      return { status: 'allowed' }
    const storage = current.policyStorage
    const needsQuotaPolicy =
      quotaSnapshotHasStandardWindows(account.quota) &&
      (account.source !== 'vault' ||
        Boolean(storage.quota?.minimumRemaining) ||
        isKillswitchEnabled(storage))
    const blocked =
      (isKillswitchEnabled(storage) &&
        !killswitchPassesPolicy(
          account.quota,
          storage,
          routeId === 'main' ? undefined : routeId,
          modelId,
        )) ||
      (routeId !== 'main' &&
        needsQuotaPolicy &&
        !quotaSnapshotPassesPolicy(account.quota, storage)) ||
      ((routeId !== 'main' ||
        !quotaSnapshotModelScopeIsExhausted(account.quota, modelId)) &&
        !quotaSnapshotPassesModelScope(account.quota, modelId, storage))
    return blocked
      ? { status: 'blocked', reason: 'quota-ineligible' }
      : { status: 'allowed' }
  }
}

/** Exercise request admission against an isolated policy snapshot in tests. */
export const __piRequestPolicyForTest = requestPolicy

const runtimes = new Map<
  string,
  { contextKey: string; storagePath: string; runtime: PiNativeRuntime }
>()
const RUNTIME_LIMIT = 16
const closingRuntimes = new Map<string, Set<Promise<void>>>()

function closeRuntime(entry: {
  storagePath: string
  runtime: PiNativeRuntime
}) {
  const closing = entry.runtime.close()
  const pending =
    closingRuntimes.get(entry.storagePath) ?? new Set<Promise<void>>()
  closingRuntimes.set(entry.storagePath, pending)
  pending.add(closing)
  void closing.then(
    () => {
      pending.delete(closing)
      if (!pending.size) closingRuntimes.delete(entry.storagePath)
    },
    () => {},
  )
}

function runtimeCacheKey(storagePath: string, home = homedir()) {
  const enrollment = getHostClaustrumEnrollmentPaths('pi')
  return JSON.stringify([
    resolve(storagePath),
    resolve(getAccountStatePath(storagePath)),
    resolve(getPiConfigDir(process.env, home)),
    resolve(getSettingsFilePath({ env: process.env, home })),
    enrollment.tokenPath,
    enrollment.statePath,
    getPiClaustrumConnectionOptions(storagePath).identity,
    resolve(
      resolveClaustrumConnectionPath(
        process.env.PI_ANTHROPIC_AUTH_CLAUSTRUM_CONNECTION_FILE,
        {
          ...process.env,
          OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_CONNECTION_FILE: undefined,
        },
      ),
    ),
  ])
}

/**
 * Core's refusal for an install that offline setup has never migrated, such
 * as a 1.x install upgraded in place. Core does not export the error class,
 * so it is matched by name and code; no other error matches.
 */
export function isNativeMigrationRequired(error: unknown): error is Error {
  return (
    error instanceof Error &&
    error.name === 'NativeAuthorityError' &&
    Reflect.get(error, 'code') === 'migration-required'
  )
}

/** Checks Pi host authentication and enrollment before delegating credential authorization and metadata writes to the shared account runtime. */
/** How often Pi asks the vault for account changes, matching OpenCode's default. Model requests no longer rediscover a healthy roster, so this poll is how Pi notices a re-login or a newly added account. */
export const PI_VAULT_POLL_INTERVAL_MS = 2000

export interface PiVaultPollOptions {
  /** 0 disables the poll. */
  intervalMs: number
  setInterval?: typeof globalThis.setInterval
  clearInterval?: typeof globalThis.clearInterval
}

export class PiNativeRuntime {
  private publishedRuntime?: NativeAccountRuntime
  private confirmedRefusals = new ConfirmedRefusals()
  private readonly pendingReports = new Set<Promise<void>>()
  private readonly profileShutdown = new AbortController()
  private readonly attemptedProfiles = new Set<string>()
  private readonly profileHydrations = new Set<Promise<void>>()

  /** Join started failure reports, never model sends waiting for headers. */
  async drainReports(): Promise<void> {
    while (this.pendingReports.size)
      await Promise.allSettled([...this.pendingReports])
  }

  private readonly paths: Promise<NativePoolPaths>
  private readonly holderRegistration: Promise<NativeHolderRegistration>
  private readonly initialization: Promise<NativeAccountRuntime>
  private readonly env: NodeJS.ProcessEnv
  private vaultWatch: NativeVaultWatch | undefined
  private settings: SettingsService | undefined
  private closed = false
  private closing: Promise<void> | undefined
  prime: PiPrimeLease | undefined
  readonly usagePublications = createNativeUsagePublisher('native-auth')
  private readonly routingPublications = new Map<
    { drain(): Promise<void> },
    () => Promise<void>
  >()

  ownRoutingPublications(
    router: { drain(): Promise<void> },
    release: () => Promise<void>,
  ) {
    if (this.closed) return false
    this.routingPublications.set(router, release)
    return true
  }

  async drainRoutingPublications() {
    await Promise.all([
      ...[...this.routingPublications.keys()].map((router) => router.drain()),
      this.initialization.then(
        (runtime) => runtime.drainRoutingPublications(),
        () => {},
      ),
    ])
  }

  constructor(
    storagePath: string,
    options: {
      connect?: () => Promise<NativeCustodyClient>
      local?: NativeAccountRuntimeOptions['local']
      vaultPoll?: PiVaultPollOptions
      prime?: PiPrimeOptions
      settings?: PiSettingsOptions
    } = {},
  ) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PI_ANTHROPIC_AUTH_FILE: storagePath,
    }
    const home = options.settings?.home ?? homedir()
    this.env = env
    const poll = options.vaultPoll ?? { intervalMs: PI_VAULT_POLL_INTERVAL_MS }
    const identity = getPiClaustrumConnectionOptions(storagePath).identity
    // Pi's files never move, so they are always resolved in the legacy
    // layout, whatever an OpenCode start in this process decided.
    this.paths = resolveNativePoolPaths(
      storagePath,
      undefined,
      LEGACY_STATE_LAYOUT,
    )
    // Pi's part of the layout decision records that this process uses these
    // files before any pool I/O, so a later version never moves them while
    // it runs. A refusal (the files were moved, an override points into a
    // managed folder, or the record could not be written) fails
    // initialization, which every request then reports.
    this.holderRegistration = this.paths.then(async (paths) => {
      const decision = await decidePiStateLayout({
        paths,
        role: 'pi',
        env,
        requireExistingAuthority: true,
        onLockEvent: options.local?.onLockEvent,
      })
      return decision.registration
    })
    void this.holderRegistration.catch(() => {})
    this.initialization = this.holderRegistration.then(async (registration) => {
      const paths = await this.paths
      const runtimeOptions: NativeAccountRuntimeOptions = {
        paths,
        host: 'pi',
        local: options.local,
        vault: {
          // Core checks Pi enrollment and reads a fresh scoped receipt on every send.
          // Keep the injected connector's identity rather than wrapping it per instance.
          connect: options.connect,
          env,
          identity,
        },
      }
      const settings = await openPiSettings(
        runtimeOptions,
        env,
        home,
        registration,
        options.settings,
      )
      this.settings = settings.service
      const runtime = acquireNativeAccountRuntime({
        ...runtimeOptions,
        settingsFile: settings.file,
        settingsService: settings.service,
        settingsFallback: settings.fallback,
        settingsReopen: settings.reopen,
        settingsMode: () => settings.mode,
        settingsDiagnostic: settings.diagnostic,
        settingsAuthority: options.settings?.authority,
      })
      try {
        await runtime.prepareSettingsAction?.()
      } catch {
        // A failed settings check must not stop authentication requests.
        logger.warn(
          'settings',
          'Pi settings initialization failed; continuing with available settings.',
        )
      }
      // Apply local or vault preferences before the watcher can log. Match
      // OpenCode's startup precedence without blocking migration refusals.
      try {
        const initial = await runtime.read()
        if (!env.OPENCODE_ANTHROPIC_AUTH_LOG_LEVEL)
          setLogLevel(getPersistedLogLevel(initial.policyStorage) ?? 'info')
      } catch {}
      runtime.applySettingsEffects?.()
      // Usage checks run in the account runtime, which keeps the record of
      // used-up limits. Nothing is recorded before the runtime is ready.
      this.confirmedRefusals = new ConfirmedRefusals(
        runtime.quotaObservations.includedLimits,
      )
      this.publishedRuntime = runtime
      if (this.closed) runtime.close()
      // Refresh returns at once while this host uses local accounts, so the
      // poll costs one enrollment read per tick outside vault custody.
      else {
        if (!this.closed)
          this.prime = acquirePiPrime(
            { native: this, storagePath: paths.legacyConfig },
            options.prime,
          )
        if (this.closed || poll.intervalMs <= 0) return runtime
        this.vaultWatch = runtime.vault.watch({
          shouldRefresh: async () => {
            if (isVaultHosted()) await requirePiNativeHostAuth()
            return true
          },
          intervalMs: poll.intervalMs,
          setInterval: poll.setInterval,
          clearInterval: poll.clearInterval,
        })
        // A failed first discovery must not surface as an unhandled rejection;
        // the next poll or a request's bounded refresh retries it.
        void this.vaultWatch.ready.catch(() => {})
      }
      return runtime
    })
    // Initialization is lazy from the host's perspective; a path failure is
    // surfaced by service(), not as an unhandled background rejection.
    void this.initialization.catch(() => {})
  }

  async service(): Promise<NativeAccountRuntime> {
    if (this.closed) throw new Error('Pi native authentication is closed')
    await requirePiNativeHostAuth()
    const runtime = await this.initialization
    if (this.closed) throw new Error('Pi native authentication is closed')
    return runtime
  }

  /** Accounts displays stored tiers while missing profiles load in the background. */
  hydrateMissingAccountProfiles(
    runtime: NativeAccountRuntime,
    snapshot: NativeAccountSnapshot,
  ): void {
    const { signal } = this.profileShutdown
    if (signal.aborted) return
    const failed = () => {
      if (!signal.aborted)
        logger.debug('quota', 'failed to hydrate account profile')
    }
    for (const account of snapshot.accounts) {
      if (
        account.type !== 'oauth' ||
        account.profile ||
        !nativeAccountCanServe(account) ||
        account.localAuthDecline ||
        account.state === 'unsupported-access' ||
        (account.localRefreshBackoffUntil ?? 0) > Date.now()
      )
        continue
      const identity = account.accountIdentity
      const binding = account.binding
      if (account.source === 'local' ? !binding : identity === undefined)
        continue
      const keys =
        identity === undefined
          ? []
          : [JSON.stringify(['account', account.id, identity])]
      // The local credential binding prevents a second fetch after the first
      // attempt learns the account identity.
      if (account.source === 'local' && binding)
        keys.push(localMessageThreadCredential(binding))
      if (keys.some((key) => this.attemptedProfiles.has(key))) continue
      for (const key of keys) this.attemptedProfiles.add(key)
      const work = runtime
        .fetchProfileForDisplay(account.id, fetchPiOAuth, signal)
        .then(({ persisted }) => persisted)
        .then((outcome) => {
          if (outcome === 'failed') failed()
        }, failed)
      this.profileHydrations.add(work)
      void work.then(() => this.profileHydrations.delete(work))
    }
  }

  /** Inspect only a completed runtime read; initialization is never awaited. */
  peek(): NativeAccountSnapshot | undefined {
    return this.closed ? undefined : this.publishedRuntime?.peek?.()
  }

  /** Resolve target settings from the initialized service without request I/O. */
  resolveSettings(stored: AccountStorage, model?: string): AccountStorage {
    return this.publishedRuntime?.resolveSettings?.(stored, model) ?? stored
  }

  /** The user's gateway for OAuth model requests, from memory only. */
  claudeGateway(): ClaudeGateway | undefined {
    return this.closed ? undefined : this.publishedRuntime?.getClaudeGateway?.()
  }

  refusalFallbackMode() {
    return this.closed
      ? undefined
      : this.publishedRuntime?.getRefusalFallbackMode?.()
  }

  /** Pi's own account pool file. */
  async poolPath(): Promise<string> {
    return (await this.paths).config
  }

  async routingPath(): Promise<string> {
    return (await this.routingStorage()).path
  }

  async routingStorage(): Promise<{
    path: string
    vaultSeed?: NativeAccountSnapshot['routingSeed']
  }> {
    const runtime = await this.service()
    const snapshot = await runtime.read()
    if (snapshot.mode === 'claustrum') {
      if (!snapshot.routingPath)
        throw new Error('Vault routing storage is unavailable')
      return { path: snapshot.routingPath, vaultSeed: snapshot.routingSeed }
    }
    // Keep local session-to-account assignments at the exact file destination
    // recorded by migration; guessing a new path would lose those assignments.
    const paths = await this.paths
    const journal = await readNativeMigrationJournal(paths)
    if (!journal || !nativeMigrationAuthorityPhase(journal))
      throw new Error('Pi native routing requires committed offline migration')
    if (journal.kind === 'empty-init')
      return { path: resolveLocalRoutingDestination('pi', paths, this.env) }
    if (!journal.routingPaths.destination)
      throw new Error('Pi native routing requires committed offline migration')
    return { path: journal.routingPaths.destination }
  }

  /**
   * Return the account runtime's migration-refusal error when local credentials
   * have not been migrated by offline setup, or undefined when no such refusal
   * occurs. Bypass the Pi login check in service() so older installations with
   * a stored Pi login are recognized too. An enrolled vault may initialize its
   * public settings on this read; local storage is never changed.
   */
  async migrationRefusal(): Promise<Error | undefined> {
    if (this.closed) return undefined
    try {
      await (await this.initialization).read()
      return undefined
    } catch (error) {
      return isNativeMigrationRequired(error) ? error : undefined
    }
  }

  /** Read the published inventory even when no account can serve, so /claude can show its sign-in remedy. */
  async view(
    signal?: AbortSignal,
    model?: string,
  ): Promise<NativeAccountSnapshot> {
    const runtime = await this.service()
    signal?.throwIfAborted()
    return runtime.read(model)
  }

  /** Admit a model request without rediscovering a healthy roster. */
  async requestView(
    signal?: AbortSignal,
    model?: string,
  ): Promise<NativeAccountSnapshot> {
    const runtime = await this.service()
    const snapshot = await readNativeAccountsForRequest(runtime, signal)
    return {
      ...snapshot,
      policyStorage:
        runtime.resolveSettings?.(snapshot.policyStorage, model) ??
        snapshot.policyStorage,
    }
  }

  async authorize(
    routeId: string,
    signal?: AbortSignal,
    modelId?: string,
    intent: 'serve' | 'foreground' | 'cachekeep' | 'background' = 'serve',
    routingChoice?: RoutingChoice,
    resumeRoutingHold = false,
    vaultOptions?: NativeCustodyAuthorizeOptions,
  ): Promise<PiNativeAttempt> {
    const background = intent === 'cachekeep'
    const heldChoice =
      !background && resumeRoutingHold ? routingChoice : undefined
    const runtime = await this.service()
    const snapshot = await runtime.read()
    const account = snapshot.accounts.find(
      (candidate) => candidate.id === routeId,
    )
    if (!nativeAccountCanServe(account) || account?.type !== 'oauth')
      throw background
        ? new NativeAccountRefusal('account-unavailable')
        : new Error('Pi native OAuth route is unavailable')
    const policy = requestPolicy(
      routeId,
      modelId,
      routingChoice,
      this.confirmedRefusals,
      heldChoice,
      intent === 'foreground',
      background || intent === 'background',
    )
    const extraUsageMetadata = (
      row: NativeAccountSnapshot['accounts'][number],
      view: NativeAccountSnapshot,
      login: string,
    ) => {
      if (intent === 'serve') return {}
      const useExtraUsage = getUseExtraUsage(view.policyStorage)
      const sameLogin = confirmedRefusalLogin(row) === login
      return {
        ...(useExtraUsage && {
          extraUsageEnabled: true,
          extraUsageQuota: sameLogin ? row.quota : undefined,
        }),
        ...(useExtraUsage &&
          intent === 'foreground' &&
          sameLogin &&
          !endedWait(heldChoice) && {
            extraUsage: this.foregroundQuota(row, view, modelId, routingChoice)
              ?.extra,
          }),
        ...((background || intent === 'background') && {
          assertBackgroundHandoff: () => {
            // Proof can arrive between authorization and this send.
            if (!useExtraUsage) {
              if (sameLogin && this.includedLimitBlocker(row, view, modelId))
                throw new NativeAccountRefusal('account-policy')
              return
            }
            if (
              backgroundExtraUsageBlocked({
                quota: sameLogin ? row.quota : undefined,
                storage: view.policyStorage,
                modelId,
                login,
                confirmed: this.confirmedRefusals,
              })
            )
              throw new NativeAccountRefusal('account-policy')
          },
        }),
      }
    }
    const admissionPolicy = policy(account, snapshot)
    if (admissionPolicy.status === 'blocked')
      throw background
        ? new NativeAccountRefusal('account-policy')
        : admissionPolicy.reason === 'quota-ineligible'
          ? new PiNativeQuotaPolicyRefusal()
          : new Error('Pi native quota policy refused the OAuth route')
    if (snapshot.mode === 'claustrum') {
      const receipt = await runtime
        .authorizeVault(
          routeId,
          signal,
          background || intent === 'background'
            ? { refreshRetry: false }
            : vaultOptions,
        )
        .catch((error) => {
          const refusal = background && nativeAccountRefusal(error)
          throw refusal || error
        })
      const { accountIdentity, assertedAccountIdentity } = receipt
      if (!accountIdentity || !assertedAccountIdentity)
        throw background
          ? new NativeAccountRefusal('account-unavailable')
          : new Error('Pi native OAuth identity is unasserted')
      const current = await runtime.read()
      const admitted = current.accounts.find(
        (candidate) => candidate.id === routeId,
      )
      // After the vault lookup, recheck quota limits for this request’s model.
      // A policy refusal must not report the OAuth token as invalid.
      const sameLogin =
        !!admitted?.accountIdentity &&
        admitted.credentialId === receipt.credentialId &&
        sameAccount(admitted.accountIdentity, accountIdentity) &&
        sameAccount(admitted.accountIdentity, assertedAccountIdentity)
      if (
        !admitted ||
        current.mode !== 'claustrum' ||
        !sameLogin ||
        (heldChoice &&
          !routingChoiceMatches(heldChoice, {
            accountIdentity,
            credentialId: receipt.credentialId,
          }))
      )
        throw background
          ? new NativeAccountRefusal(
              !admitted || current.mode !== 'claustrum'
                ? 'account-unavailable'
                : !sameLogin
                  ? 'credential-changed'
                  : 'account-policy',
            )
          : new Error('Pi native quota policy refused the OAuth route')
      const currentPolicy = policy(admitted, current)
      if (currentPolicy.status === 'blocked')
        throw background
          ? new NativeAccountRefusal('account-policy')
          : currentPolicy.reason === 'quota-ineligible'
            ? new PiNativeQuotaPolicyRefusal()
            : new Error('Pi native quota policy refused the OAuth route')
      return {
        source: 'vault',
        accountIdentity,
        receipt,
        signIn: vaultBillingSignIn(receipt),
        ...extraUsageMetadata(admitted, current, receipt.credentialId),
        ...((background || intent === 'background') && { background: true }),
      }
    }
    let quotaRefused = false
    const admission = await runtime.authorizeLocal(routeId, {
      signal,
      policy(row, current) {
        const decision = policy(row, current)
        // Local custody can refuse a row without consulting the request's
        // policy. Only a veto from the quota policy lets the walk skip it.
        quotaRefused =
          decision.status === 'blocked' &&
          decision.reason === 'quota-ineligible'
        return decision
      },
    })
    if (admission.status !== 'usable') {
      if (admission.status === 'failed' && admission.failure.certificateCode)
        throw Object.assign(new Error('Claude OAuth certificate error'), {
          code: admission.failure.certificateCode,
        })
      const refusal = background && nativeLocalAccountRefusal(admission)
      if (refusal) throw refusal
      if (
        !background &&
        intent === 'foreground' &&
        ((admission.status === 'refused' &&
          admission.reason === 'invalid-grant') ||
          (admission.status === 'failed' &&
            admission.failure.classification === 'invalid-grant'))
      )
        throw new PiLocalSignInRequired(routeId)
      if (admission.status === 'refused' && quotaRefused)
        throw new PiNativeQuotaPolicyRefusal(
          'Pi native OAuth admission refused',
        )
      const retryAt = nativeValidationRetryAt(admission)
      if (retryAt !== undefined)
        throw new Error(
          formatNativeValidationBackoffMessage(
            `${formatPiQuotaTime(retryAt)} UTC`,
          ),
        )
      throw new Error('Pi native OAuth admission refused')
    }
    if (!admission.binding.identity)
      throw background
        ? new NativeAccountRefusal('account-unavailable')
        : new Error('Pi native OAuth admission refused')
    if (heldChoice && admission.binding.identity !== heldChoice.account_id)
      throw new Error('Pi native OAuth admission refused')
    return {
      source: 'local',
      accountIdentity: admission.binding.identity,
      admission,
      ...extraUsageMetadata(
        account,
        snapshot,
        localMessageThreadCredential(admission.binding),
      ),
      ...((background || intent === 'background') && { background: true }),
    }
  }

  /**
   * Whether `authorize` would accept this login for a request that shared
   * routing did not place. Uses the same policy and current account reading,
   * without asking for a token.
   */
  async admits(
    routeId: string,
    modelId: string,
    intent: 'foreground' | 'background',
  ): Promise<boolean> {
    const runtime = await this.service()
    const snapshot = await runtime.read()
    const account = snapshot.accounts.find(
      (candidate) => candidate.id === routeId,
    )
    const policy = requestPolicy(
      routeId,
      modelId,
      undefined,
      this.confirmedRefusals,
      undefined,
      intent === 'foreground',
      intent === 'background',
    )
    return (
      account?.type === 'oauth' &&
      policy(account, snapshot).status === 'allowed'
    )
  }

  async retry(
    routeId: string,
    served: PiNativeAttempt,
    signal?: AbortSignal,
    modelId?: string,
    routingChoice?: RoutingChoice,
    resumeRoutingHold = false,
    onVaultRefusal?: (
      code: 'sign-in-required' | 'not-active' | 'record-not-found',
    ) => void,
  ): Promise<PiNativeAttempt | undefined> {
    // A rotated credential for a send under an accepted routing hold is still
    // that send's login, so it is admitted under the hold like authorize().
    const heldChoice = resumeRoutingHold ? routingChoice : undefined
    const runtime = await this.service()
    const policy = requestPolicy(
      routeId,
      modelId,
      routingChoice,
      this.confirmedRefusals,
      heldChoice,
      !!served.extraUsageEnabled && !served.background,
      served.background,
    )
    // Rotation changes the token, not the quota evidence for the login.
    const extraUsageMetadata = served.extraUsageEnabled
      ? {
          extraUsage: served.extraUsage,
          extraUsageEnabled: true,
          extraUsageQuota: served.extraUsageQuota,
          assertBackgroundHandoff: served.assertBackgroundHandoff,
        }
      : { assertBackgroundHandoff: served.assertBackgroundHandoff }
    if (served.source === 'vault') {
      const current = await runtime.read()
      const account = current.accounts.find(
        (candidate) => candidate.id === routeId,
      )
      if (
        !account ||
        current.mode !== 'claustrum' ||
        policy(account, current).status === 'blocked'
      )
        return undefined
      const decision = await runtime.vault.prepareRetry(served.receipt, signal)
      logger.debug('native-auth', 'Pi 401 retry decision', {
        source: 'vault',
        servedVersion: served.receipt.recordVersion,
        currentVersion: decision.retry
          ? decision.receipt.recordVersion
          : undefined,
        retry: decision.retry,
        reason: decision.retry ? 'rotated' : decision.reason,
      })
      if (!decision.retry) {
        if (
          decision.code === 'sign-in-required' ||
          decision.code === 'not-active' ||
          decision.code === 'record-not-found'
        )
          onVaultRefusal?.(decision.code)
        return undefined
      }
      const { receipt } = decision
      const { accountIdentity, assertedAccountIdentity } = receipt
      if (!accountIdentity || !assertedAccountIdentity) return undefined
      const after = await runtime.read()
      const admitted = after.accounts.find(
        (candidate) => candidate.id === routeId,
      )
      if (
        !admitted ||
        after.mode !== 'claustrum' ||
        !admitted.accountIdentity ||
        admitted.credentialId !== receipt.credentialId ||
        !sameAccount(admitted.accountIdentity, accountIdentity) ||
        !sameAccount(admitted.accountIdentity, assertedAccountIdentity) ||
        (heldChoice
          ? !routingChoiceMatches(heldChoice, {
              accountIdentity,
              credentialId: decision.receipt.credentialId,
            })
          : !(
              !served.background &&
              served.extraUsageEnabled &&
              admitted.credentialId === decision.receipt.credentialId &&
              this.foregroundQuota(admitted, after, modelId, routingChoice)
                ?.extra
            ) &&
            this.confirmedRefusals.blocker(
              decision.receipt.credentialId,
              modelId,
              admitted.credentialId === decision.receipt.credentialId
                ? admitted.quota
                : undefined,
            )) ||
        policy(admitted, after).status === 'blocked'
      )
        return undefined
      return {
        source: 'vault',
        accountIdentity,
        receipt,
        signIn: vaultBillingSignIn(receipt),
        ...extraUsageMetadata,
        ...(served.background && { background: true }),
      }
    }
    const admission = await runtime.authorizeLocal(routeId, {
      intent: 'refresh',
      rejectedAccessToken: served.admission.access,
      signal,
      policy,
    })
    if (admission.status === 'failed' && admission.failure.certificateCode)
      throw Object.assign(new Error('Claude OAuth certificate error'), {
        code: admission.failure.certificateCode,
      })
    if (
      admission.status !== 'usable' ||
      !admission.binding.identity ||
      !sameAccount(served.accountIdentity, admission.binding.identity) ||
      localMessageThreadCredential(admission.binding) !==
        localMessageThreadCredential(served.admission.binding) ||
      (heldChoice && admission.binding.identity !== heldChoice.account_id) ||
      admission.access === served.admission.access
    )
      return undefined
    return {
      source: 'local',
      accountIdentity: admission.binding.identity,
      admission,
      ...extraUsageMetadata,
      ...(served.background && { background: true }),
    }
  }

  async report(
    served: PiNativeAttempt,
    status: number,
    source: NativeCustodyReporterSource,
  ): Promise<void> {
    if (served.source === 'vault' && status === 401) {
      // An already-served receipt can be reported while shutdown drains it.
      // Do not re-enter service admission after close has blocked new sends.
      const pending = this.initialization.then((runtime) =>
        runtime.vault.reportFailure(served.receipt, status, source),
      )
      this.pendingReports.add(pending)
      try {
        await pending
      } finally {
        this.pendingReports.delete(pending)
      }
    }
  }

  async markUsed(
    served: PiNativeAttempt,
    servingRuntime?: NativeAccountRuntime,
  ): Promise<void> {
    const runtime = servingRuntime ?? (await this.service())
    const patch = { lastUsed: Date.now() }
    if (served.source === 'vault')
      await runtime.vault.publish(
        served.receipt,
        patch,
        this.usagePublications.signal,
      )
    else
      await runtime.publishLocal(
        served.admission.subject,
        patch,
        this.usagePublications.signal,
      )
  }

  observeConfirmedResponse(
    attempt: PiNativeAttempt,
    model: string,
    status: number,
    headers: Headers,
    /** When the request left. */
    startedAt?: number,
  ): void {
    this.confirmedRefusals.observeSend({
      login: servingLogin(attempt),
      accountIdentity: attempt.accountIdentity,
      model,
      status,
      headers,
      extraUsageEnabled: attempt.extraUsageEnabled,
      quota: attempt.extraUsageQuota,
      attemptedOverage: attempt.extraUsage,
      startedAt,
    })
    const runtime = this.closed ? undefined : this.publishedRuntime
    const snapshot =
      !attempt.background && status >= 200 && status < 300
        ? runtime?.peek?.()
        : undefined
    if (runtime && snapshot)
      this.confirmedRefusals.startDueUsageCheck({
        snapshot,
        login: servingLogin(attempt),
        fetchQuota: (accountId, signal) =>
          runtime.fetchQuota(
            accountId,
            fetchPiOAuth,
            signal,
            undefined,
            'admission',
          ),
      })
  }

  /** What a cache warm-up's reply proves about its login. */
  observeWarmReply(
    attempt: PiNativeAttempt,
    model: string,
    status: number,
    headers: Headers,
  ) {
    if (attempt.extraUsageEnabled)
      this.observeConfirmedResponse(attempt, model, status, headers)
    else
      this.confirmedRefusals.includedLimits.observeReply({
        login: {
          credential: servingLogin(attempt),
          accountIdentity: attempt.accountIdentity,
        },
        model,
        status,
        headers,
      })
  }

  /**
   * Check used-up logins that are due before this request chooses a login.
   * True when one of them can serve again.
   */
  async recheckIncludedLimits(
    snapshot: NativeAccountSnapshot,
    model: string,
    signal?: AbortSignal,
  ) {
    return this.confirmedRefusals.recheckBeforeChoice(
      await this.usageCheck(snapshot, model, signal),
    )
  }

  /** Before a refusal: whether a login that was used up can serve now. */
  async freedSince(
    usedUp: ReadonlyMap<string, unknown>,
    snapshot: NativeAccountSnapshot,
    model: string,
    signal?: AbortSignal,
  ) {
    return this.confirmedRefusals.freedSince(
      usedUp,
      await this.usageCheck(snapshot, model, signal),
    )
  }

  private async usageCheck(
    snapshot: NativeAccountSnapshot,
    model: string,
    signal?: AbortSignal,
  ) {
    const runtime = await this.service()
    return {
      snapshot,
      model,
      signal,
      fetchQuota: (accountId: string, checkSignal: AbortSignal) =>
        runtime.fetchQuota(
          accountId,
          fetchPiOAuth,
          checkSignal,
          undefined,
          'admission',
        ),
    }
  }

  /** The included limit, proven used up, that keeps a login from serving. */
  includedLimitBlocker(
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    model: string | undefined,
    quota = account.quota,
  ) {
    return this.confirmedRefusals.includedLimitBlocker(account, {
      model,
      storage: snapshot.policyStorage,
      quota,
    })
  }

  /** Readings for choosing and refusing: used-up limits stand at 0%. */
  decisionQuota(
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    model: string,
    quota = account.quota,
  ) {
    return this.confirmedRefusals.includedDecisionQuota(account, {
      model,
      storage: snapshot.policyStorage,
      quota,
    })
  }

  usedUpAccounts(snapshot: NativeAccountSnapshot, model: string | undefined) {
    return this.confirmedRefusals.usedUpAccounts(snapshot, model)
  }

  foregroundQuota(
    account: NativeAccountSnapshot['accounts'][number],
    snapshot: NativeAccountSnapshot,
    modelId?: string,
    routingChoice?: RoutingChoice,
    quota?: OAuthQuotaSnapshot,
  ) {
    return foregroundQuota(
      this.confirmedRefusals,
      account,
      snapshot,
      modelId,
      routingChoice,
      quota,
    )
  }

  /** When the first login has room again, by the resets that Claude gave. */
  earliestReset(snapshot: NativeAccountSnapshot, model: string | undefined) {
    return this.confirmedRefusals.earliestReset(snapshot, model)
  }

  /** The included limit that Claude's own refusal of this login named. */
  confirmedLimit(account: NativeAccountView, model: string | undefined) {
    return this.confirmedRefusals.blocker(
      confirmedRefusalLogin(account),
      model,
      account.quota,
    )
  }

  /**
   * Every login that an included limit keeps from serving, for a refusal that
   * names the reset: `usedUpAccounts` and, with extra usage off, the logins
   * that Claude refused earlier in this process.
   */
  limitedAccounts(snapshot: NativeAccountSnapshot, model: string | undefined) {
    const limited = new Map<string, StickyQuotaBlocker>(
      this.usedUpAccounts(snapshot, model),
    )
    if (getUseExtraUsage(snapshot.policyStorage)) return limited
    for (const account of snapshot.accounts) {
      if (account.type !== 'oauth' || !nativeAccountCanServe(account)) continue
      const limit = this.confirmedLimit(account, model)
      const known = limited.get(account.id)
      // The login can serve only after the later reset.
      if (limit && !(known?.resetAt && known.resetAt >= limit.resetAt))
        limited.set(account.id, { ...limit, provedBy: 'refusal' })
    }
    return limited
  }

  /**
   * Every login that a limit of Claude keeps from serving a message now. With
   * extra usage on, these are the logins that extra usage can't serve either.
   */
  heldAccounts(snapshot: NativeAccountSnapshot, model: string) {
    const held = new Set(this.usedUpAccounts(snapshot, model).keys())
    for (const account of snapshot.accounts)
      if (
        account.type === 'oauth' &&
        nativeAccountCanServe(account) &&
        (this.foregroundQuota(account, snapshot, model)?.blocked ||
          this.confirmedQuotaBlocked(account, snapshot, model, true))
      )
        held.add(account.id)
    return held
  }

  confirmedQuotaBlocked(
    account: NativeAccountView,
    snapshot: NativeAccountSnapshot,
    modelId: string,
    foreground: boolean,
  ) {
    return confirmedQuotaBlocked(
      this.confirmedRefusals,
      account,
      modelId,
      foreground ? this.foregroundQuota(account, snapshot, modelId) : undefined,
    )
  }

  backgroundQuotaBlocked(
    account: NativeAccountSnapshot['accounts'][number],
    snapshot: NativeAccountSnapshot,
    modelId?: string,
    quota?: OAuthQuotaSnapshot,
  ) {
    return backgroundQuotaBlocked(
      this.confirmedRefusals,
      account,
      snapshot,
      modelId,
      quota,
    )
  }

  observeQuotaHeaders(
    served: PiNativeAttempt,
    headers: Headers,
    runtime: NativeAccountRuntime,
  ): void {
    if (!isQuotaBearingHeaderFrame(headers)) return
    const quota = {
      ...normalizeQuotaHeaders(headers),
      accountIdentity: served.accountIdentity,
    }
    // The store accepts updates only for the account that served the request.
    // It merges against the latest quota so poll-owned windows and credits stay.
    this.usagePublications.publish(async (signal) => {
      const kept =
        served.source === 'vault'
          ? await runtime.vault.publish(served.receipt, { quota }, signal)
          : await runtime.publishLocal(
              served.admission.subject,
              { quota },
              signal,
            )
      if (!kept)
        logger.debug('quota', 'Native header quota publication refused')
    })
  }

  close(): Promise<void> {
    this.prime?.stop()
    this.closed = true
    this.vaultWatch?.close()
    this.profileShutdown.abort()
    void this.holderRegistration.then(
      (registration) => registration.close(),
      () => {},
    )
    this.closing ??= (async () => {
      await Promise.all([
        this.usagePublications.close(),
        ...this.profileHydrations,
        this.initialization.then(
          (runtime) => runtime.drainQuotaPublications(),
          () => {},
        ),
      ])
      await Promise.all(
        [...this.routingPublications.values()].map((release) => release()),
      )
      this.routingPublications.clear()
      await this.initialization.then(
        async (runtime) => {
          await this.prime?.release()
          await runtime.drainRoutingPublications()
          await this.drainReports()
          await runtime.close()
        },
        () => {},
      )
      await this.settings?.dispose()
    })()
    return this.closing
  }
}

function cachedPiNativeRuntime(
  storagePath: string,
): PiNativeRuntime | undefined {
  const contextKey = runtimeCacheKey(storagePath)
  return [...runtimes.values()].find((entry) => entry.contextKey === contextKey)
    ?.runtime
}

/** Inspect an existing context without creating a runtime or starting its I/O. */
export function peekPiNativeSnapshot(
  storagePath = getPiAccountStoragePath(),
): NativeAccountSnapshot | undefined {
  return cachedPiNativeRuntime(storagePath)?.peek()
}

/** When no live runtime exists, resolving settings must not start account I/O. */
export function resolvePiSettingsFromMemory(
  stored: AccountStorage,
  model?: string,
  storagePath = getPiAccountStoragePath(),
): AccountStorage {
  const runtime = cachedPiNativeRuntime(storagePath)
  return runtime?.peek() ? runtime.resolveSettings(stored, model) : stored
}

export function getPiNativeRuntime(
  storagePath = getPiAccountStoragePath(),
  options: {
    connect?: () => Promise<NativeCustodyClient>
    local?: NativeAccountRuntimeOptions['local']
    vaultPoll?: PiVaultPollOptions
    prime?: PiPrimeOptions
    settings?: PiSettingsOptions
  } = {},
): PiNativeRuntime {
  const contextKey = runtimeCacheKey(storagePath, options.settings?.home)
  const key = JSON.stringify([
    contextKey,
    nativeRuntimeOptionIdentity(options.connect),
    nativeRuntimeOptionIdentity(options.local?.onLockEvent),
    nativeRuntimeOptionIdentity(options.local?.refreshToken),
    nativeRuntimeOptionIdentity(options.local?.resolveIdentity),
    nativeRuntimeOptionIdentity(options.local?.now),
  ])
  const existing = runtimes.get(key)
  if (existing) return existing.runtime
  if (!options.connect && !options.local) {
    // A supplied connector installs the context's test transport. Ordinary host
    // lookups reuse it, but an explicitly different connector owns another key.
    const configured = [...runtimes.values()].find(
      (entry) => entry.contextKey === contextKey,
    )
    if (configured) return configured.runtime
  }
  const runtime = new PiNativeRuntime(storagePath, options)
  while (runtimes.size >= RUNTIME_LIMIT) {
    const oldest = runtimes.keys().next().value
    if (oldest === undefined) break
    const evicted = runtimes.get(oldest)
    if (evicted) closeRuntime(evicted)
    runtimes.delete(oldest)
  }
  runtimes.set(key, { contextKey, storagePath: resolve(storagePath), runtime })
  return runtime
}

export function closePiNativeRuntime(
  storagePath = getPiAccountStoragePath(),
): Promise<void> {
  for (const [key, entry] of runtimes) {
    if (entry.storagePath !== resolve(storagePath)) continue
    runtimes.delete(key)
    closeRuntime(entry)
  }
  // Eviction removes cache entries before their quota drain finishes. Shutdown
  // must also join those closes, not only the runtimes still in the cache.
  return Promise.all(closingRuntimes.get(resolve(storagePath)) ?? []).then(
    () => {},
  )
}

/** The gateway for a context's model requests, without starting account I/O. */
export function piClaudeGatewayFromMemory(
  storagePath = getPiAccountStoragePath(),
): ClaudeGateway | undefined {
  return cachedPiNativeRuntime(storagePath)?.claudeGateway()
}
