import {
  type AccountStorage,
  getScopedQuotaWindowForModel,
  type OAuthQuotaSnapshot,
  quotaBackoffActive,
  quotaEnabled,
  quotaFieldSource,
} from './accounts.ts'
import {
  includedLimitCovers as covers,
  type IncludedLimitBlocker,
  IncludedLimits,
  type IncludedLimitWindow,
  includedLimitFamily as modelFamily,
  savedUsageCheckAt,
} from './included-limits.ts'
import { localMessageThreadCredential } from './message-threads.ts'
import { nativeAccountPolicy } from './native-account-runtime.ts'
import {
  type NativeAccountSnapshot,
  type NativeAccountView,
  nativeAccountCanServe,
} from './native-account-view.ts'
import { classifyQuotaExhaustionFromHeaders } from './quota-headers.ts'
import { parseQuotaResetTime } from './reset-time.ts'
import { getUseExtraUsage } from './routing.ts'
import {
  type StickyQuotaBlocker,
  type StickyQuotaExhaustion,
  stickyQuotaBlockerInForce,
} from './sticky-routing.ts'

const MAX_LOGINS = 256
const MAX_WINDOWS = 8
const WINDOW_STATUS =
  /^anthropic-ratelimit-unified-(5h|7d|7d[_-](fable|mythos|opus|sonnet|haiku))-status$/
const WINDOW_RESET =
  /^anthropic-ratelimit-unified-(5h|7d|7d[_-](fable|mythos|opus|sonnet|haiku))-reset$/

type WindowKind = IncludedLimitWindow
type Refusal = { resetAt: number; recordedAt: number }
type OverageWindow = WindowKind | 'login'
type UsageCheckInput = {
  snapshot: NativeAccountSnapshot
  fetchQuota: (accountId: string, signal: AbortSignal) => Promise<unknown>
  now?: () => number
}
type IncludedLimitOptions = {
  model: string | undefined
  storage: AccountStorage | null
  quota?: OAuthQuotaSnapshot
  /** Shared routing named this login for the request. */
  routingAdmitted?: boolean
  now?: number
}

function headerResets(headers: Headers, now: number) {
  const resets = new Map<WindowKind, number>()
  for (const [name, value] of headers) {
    const match = WINDOW_RESET.exec(name)
    if (!match || !value.trim()) continue
    const resetAt = new Date(Number(value) * 1000).getTime()
    if (resetAt > now) resets.set((match[2] ?? match[1]) as WindowKind, resetAt)
  }
  return resets
}

function trimOldest<K, V>(entries: Map<K, V>, limit: number) {
  if (entries.size <= limit) return
  const oldest = entries.keys().next()
  if (!oldest.done) entries.delete(oldest.value)
}

function checkableAccounts(snapshot: NativeAccountSnapshot, now: number) {
  return snapshot.accounts.filter(
    (account) =>
      account.type === 'oauth' &&
      nativeAccountCanServe(account) &&
      !quotaBackoffActive(account.lastQuotaRefreshError, now),
  )
}

function includedLimitLogin(account: NativeAccountView) {
  const credential = confirmedRefusalLogin(account)
  return credential === undefined
    ? undefined
    : { credential, accountIdentity: account.accountIdentity }
}

export function confirmedRefusalLogin(account: NativeAccountView) {
  if (account.type !== 'oauth') return undefined
  return account.source === 'vault'
    ? account.credentialId
    : account.binding && localMessageThreadCredential(account.binding)
}

/** For observations, the caller supplies the login that sent the authenticated request. */
export class ConfirmedRefusals {
  /**
   * `includedLimits` holds what replies and usage checks prove while extra
   * usage is off. Usage checks run in the account runtime, so hosts pass the
   * runtime's own record.
   */
  constructor(readonly includedLimits: IncludedLimits = new IncludedLimits()) {}

  private readonly logins = new Map<string, Map<WindowKind, Refusal>>()
  private readonly includedWindows = new Map<string, Map<WindowKind, Refusal>>()
  private readonly knownResets = new Map<string, Map<WindowKind, number>>()
  private readonly overage = new Map<string, Map<OverageWindow, Refusal>>()

  private includedInput(
    account: NativeAccountView,
    options: IncludedLimitOptions,
  ) {
    return {
      ...options,
      login: includedLimitLogin(account),
      quota: 'quota' in options ? options.quota : account.quota,
    }
  }

  /**
   * The one rule for logins without extra usage, called by every host: the
   * included limit, proven used up, that keeps `account` from serving `model`.
   * Pass `quota` when the host holds a newer reading than the account's.
   */
  includedLimitBlocker(
    account: NativeAccountView,
    options: IncludedLimitOptions,
  ) {
    return this.includedLimits.blocker(this.includedInput(account, options))
  }

  /** Every account of the pool that `includedLimitBlocker` keeps from serving. */
  usedUpAccounts(
    snapshot: NativeAccountSnapshot,
    model: string | undefined,
    now = Date.now(),
  ) {
    const usedUp = new Map<string, IncludedLimitBlocker>()
    for (const account of snapshot.accounts) {
      const blocker =
        account.type === 'oauth' && nativeAccountCanServe(account)
          ? this.includedLimitBlocker(account, {
              model,
              storage: snapshot.policyStorage,
              now,
            })
          : undefined
      if (blocker) usedUp.set(account.id, blocker)
    }
    return usedUp
  }

  /**
   * When the first login has room again, by the included resets that Claude
   * gave. A login counts from the last reset of the limits that hold it back,
   * and not at all while none is known. An old usage check still counts: its
   * reset is the time Claude gave. `refusalOf` gives the headers of a refusal
   * that the host keeps with the request.
   */
  earliestReset(
    snapshot: NativeAccountSnapshot,
    model: string | undefined,
    now = Date.now(),
    refusalOf?: (account: NativeAccountView) => Headers | undefined,
  ): number | undefined {
    const { accounts, policyStorage: storage } = snapshot
    let earliest: number | undefined
    for (const account of accounts) {
      if (account.type !== 'oauth' || !nativeAccountCanServe(account)) continue
      const { quota } = account
      const resetAt = Math.max(
        0,
        ...[
          this.includedLimitBlocker(account, { model, storage, now }),
          this.includedWindowBlocker(
            confirmedRefusalLogin(account),
            model,
            quota,
            now,
          ),
          stickyQuotaBlockerInForce({
            quota,
            responseHeaders: refusalOf?.(account),
            modelId: model,
            now,
          }),
        ].map((limit) => limit?.resetAt ?? 0),
      )
      if (resetAt > now) earliest = Math.min(earliest ?? Infinity, resetAt)
    }
    return earliest
  }

  /** The account's reading with used-up limits at 0%; see `decisionQuota`. */
  includedDecisionQuota(
    account: NativeAccountView,
    options: IncludedLimitOptions,
  ) {
    return this.includedLimits.decisionQuota({
      ...this.includedInput(account, options),
      accountIdentity: account.accountIdentity,
    })
  }

  /**
   * Check used-up logins that are due; see `IncludedLimits.recheck`. A host
   * that is about to run a login's usage check for another reason leaves that
   * login out with `skip`.
   */
  recheckIncludedLimits(
    input: UsageCheckInput & {
      model: string | undefined
      signal?: AbortSignal | null
      skip?: (account: NativeAccountView) => boolean
      wait?: boolean
    },
  ) {
    const { snapshot, fetchQuota, now = Date.now, skip, ...rest } = input
    return this.includedLimits.recheck({
      ...rest,
      now,
      storage: snapshot.policyStorage,
      accounts: checkableAccounts(snapshot, now())
        .filter((account) => !skip?.(account))
        .map((account) => ({
          login: includedLimitLogin(account),
          quota: account.quota,
          check: (signal) => fetchQuota(account.id, signal),
        })),
    })
  }

  /**
   * For hosts that choose and refuse in several places: check used-up logins
   * that are due before choosing. The request waits only when no login could
   * serve it. Otherwise the check runs beside the request, and not at all with
   * periodic checks off.
   */
  async recheckBeforeChoice(
    input: Parameters<ConfirmedRefusals['recheckIncludedLimits']>[0],
  ) {
    const { snapshot, model, now = Date.now } = input
    const storage = snapshot.policyStorage
    if (getUseExtraUsage(storage)) return false
    const at = now()
    const canServe = snapshot.accounts.some(
      (account) =>
        account.type === 'oauth' &&
        nativeAccountCanServe(account) &&
        account.state !== 'needs_reauth' &&
        !account.localAuthDecline &&
        (account.localRefreshBackoffUntil ?? 0) <= at &&
        !this.includedLimitBlocker(account, { model, storage, now: at }) &&
        !this.blocker(
          confirmedRefusalLogin(account),
          model,
          account.quota,
          at,
        ) &&
        nativeAccountPolicy(account, snapshot, model).status === 'allowed',
    )
    if (canServe && !quotaEnabled(storage)) return false
    return this.recheckIncludedLimits({ ...input, wait: !canServe })
  }

  /**
   * Before a refusal: wait for the checks that run beside this request, and
   * start those that are due. True when a login that was used up when the
   * request chose can serve now, so the host should choose once more.
   */
  async freedSince(
    usedUp: ReadonlyMap<string, unknown>,
    input: Parameters<ConfirmedRefusals['recheckIncludedLimits']>[0],
  ) {
    if (!usedUp.size) return false
    await this.recheckIncludedLimits(input)
    const { snapshot, model, now = Date.now } = input
    const still = this.usedUpAccounts(snapshot, model, now())
    return [...usedUp.keys()].some((id) => !still.has(id))
  }

  /**
   * Start the periodic usage check of the login that just replied, if it is
   * due. Replies keep the login's reading young, so the host's own refresh
   * would never check it, yet they are too rounded to show a used-up limit.
   * Nothing waits for this check. A login without a reading is left to the
   * host's refresh.
   */
  startDueUsageCheck(input: UsageCheckInput & { login: string }) {
    const { snapshot, login, fetchQuota, now = Date.now } = input
    const storage = snapshot.policyStorage
    if (getUseExtraUsage(storage) || !quotaEnabled(storage)) return
    const at = now()
    const account = checkableAccounts(snapshot, at).find(
      (row) => confirmedRefusalLogin(row) === login,
    )
    const checked = account && includedLimitLogin(account)
    if (!checked || !account.quota) return
    const savedCheckAt = savedUsageCheckAt(account.quota)
    if (this.includedLimits.checkDue(checked, storage, at, savedCheckAt))
      void this.includedLimits.check(
        checked,
        (signal) => fetchQuota(account.id, signal),
        { now: at },
      )
  }

  observeExtraUsageRefusal(input: {
    login: string
    model?: string
    headers: Headers
    quota?: OAuthQuotaSnapshot
    attemptedOverage?: StickyQuotaBlocker
    now?: number
  }) {
    const now = input.now ?? Date.now()
    if (
      !input.attemptedOverage &&
      input.headers.get('anthropic-ratelimit-unified-overage-status') !==
        'rejected'
    )
      return
    const headerBlocker = stickyQuotaBlockerInForce({
      quota: undefined,
      responseHeaders: input.headers,
      modelId: input.model,
      now,
    })
    const included = headerBlocker ?? input.attemptedOverage
    const { login, quota, model } = input
    const kind =
      included?.reason === 'five-hour'
        ? '5h'
        : included?.reason === 'seven-day'
          ? '7d'
          : included?.reason === 'model-scoped'
            ? modelFamily(model)
            : undefined
    const window =
      kind === '5h'
        ? quota?.five_hour
        : kind === '7d'
          ? quota?.seven_day
          : getScopedQuotaWindowForModel(quota, model)
    // A reset for a different included limit cannot date this denial.
    const resetAt =
      (kind &&
        [
          headerBlocker?.resetAt,
          headerResets(input.headers, now).get(kind),
          input.attemptedOverage?.reason === included?.reason
            ? input.attemptedOverage?.resetAt
            : undefined,
          this.knownResets.get(login)?.get(kind),
          this.includedWindows.get(login)?.get(kind)?.resetAt,
          this.logins.get(login)?.get(kind)?.resetAt,
          parseQuotaResetTime(window?.resetsAt ?? ''),
        ].find((reset) => reset !== undefined && reset > now)) ||
      now + 3_600_000
    const windows = this.overage.get(login) ?? new Map<OverageWindow, Refusal>()
    windows.set(kind ?? 'login', { resetAt, recordedAt: now })
    this.overage.delete(login)
    this.overage.set(login, windows)
    trimOldest(this.overage, MAX_LOGINS)
  }

  extraUsageBlocker(
    login: string | undefined,
    now = Date.now(),
    model?: string,
  ) {
    if (login === undefined) return undefined
    const windows = this.overage.get(login)
    if (!windows) return undefined
    const family = modelFamily(model)
    let resetAt = 0
    for (const [kind, refusal] of windows) {
      if (refusal.resetAt <= now) windows.delete(kind)
      else if (kind === 'login' || covers(kind, family))
        resetAt = Math.max(resetAt, refusal.resetAt)
    }
    if (!windows.size) this.overage.delete(login)
    return resetAt > 0 ? { resetAt, limitName: 'extra usage' } : undefined
  }

  observeIncludedWindows(
    login: string,
    model: string | undefined,
    headers: Headers,
    now = Date.now(),
  ) {
    // Keep raw proof separate from the display-rounded header snapshot. A
    // successful response can also show that it used the last included quota.
    const { quota } = classifyQuotaExhaustionFromHeaders(headers, model, now)
    const resets = headerResets(headers, now)
    if (resets.size) {
      const known = this.knownResets.get(login) ?? new Map<WindowKind, number>()
      for (const [kind, resetAt] of resets) known.set(kind, resetAt)
      this.knownResets.delete(login)
      this.knownResets.set(login, known)
      trimOldest(this.knownResets, MAX_LOGINS)
    }
    const scoped = quota.scoped?.[0]
    const windows =
      this.includedWindows.get(login) ?? new Map<WindowKind, Refusal>()
    let updated = false
    for (const [kind, window] of [
      ['5h', quota.five_hour],
      ['7d', quota.seven_day],
      [modelFamily(scoped?.modelId ?? scoped?.modelName), scoped],
    ] as const) {
      const resetAt = parseQuotaResetTime(window?.resetsAt ?? '')
      if (!kind || !(resetAt > now)) continue
      windows.delete(kind as WindowKind)
      windows.set(kind as WindowKind, { resetAt, recordedAt: now })
      trimOldest(windows, MAX_WINDOWS)
      updated = true
    }
    if (!updated) return
    this.includedWindows.delete(login)
    this.includedWindows.set(login, windows)
    trimOldest(this.includedWindows, MAX_LOGINS)
  }

  observeSend(input: {
    login: string
    /** The account that sent the request, as its credential named it. */
    accountIdentity?: string
    model?: string
    status: number
    headers: Headers
    extraUsageEnabled?: boolean
    quota?: OAuthQuotaSnapshot
    attemptedOverage?: StickyQuotaBlocker
    /** When the request left. Without it a reply clears no overage refusal. */
    startedAt?: number
    now?: number
  }) {
    const { login, model, status, headers, now = Date.now() } = input
    if (input.extraUsageEnabled || input.attemptedOverage) {
      if ((status >= 200 && status < 300) || status === 429)
        this.observeIncludedWindows(login, model, headers, now)
      if (status === 429) this.observeExtraUsageRefusal({ ...input, now })
    }
    this.includedLimits.observeReply({
      login: { credential: login, accountIdentity: input.accountIdentity },
      model,
      status,
      headers,
      now,
    })
    this.observeResponse(login, model, status, headers, now, input.startedAt)
  }

  includedWindowBlocker(
    login: string | undefined,
    model: string | undefined,
    quota?: OAuthQuotaSnapshot,
    now = Date.now(),
    confirmedReasons?: Set<StickyQuotaBlocker['reason']>,
  ) {
    const raw = this.blockerIn(
      this.includedWindows,
      login,
      model,
      quota,
      now,
      confirmedReasons,
    )
    const refused = this.blockerIn(
      this.logins,
      login,
      model,
      quota,
      now,
      confirmedReasons,
    )
    return raw && (!refused || raw.resetAt >= refused.resetAt) ? raw : refused
  }

  observeResponse(
    login: string,
    model: string | undefined,
    status: number,
    headers: Headers,
    now = Date.now(),
    startedAt?: number,
  ): void {
    if (status >= 200 && status < 300) {
      const family = modelFamily(model)
      // The login serves this model again. A request that left before the
      // refusal says nothing about the time after it.
      const overage = this.overage.get(login)
      if (overage && startedAt !== undefined) {
        for (const [kind, { recordedAt }] of overage)
          if (
            recordedAt <= startedAt &&
            (kind === 'login' || covers(kind, family))
          )
            overage.delete(kind)
        if (!overage.size) this.overage.delete(login)
      }
      const windows = this.logins.get(login)
      if (!windows) return
      for (const kind of windows.keys())
        if (covers(kind, family)) windows.delete(kind)
      if (!windows.size) this.logins.delete(login)
      return
    }
    if (status !== 429) return

    let windows = this.logins.get(login)
    let recorded = false
    const record = (kind: WindowKind, resetAt: number) => {
      if (!(resetAt > now)) return
      windows ??= new Map()
      windows.delete(kind)
      windows.set(kind, { resetAt, recordedAt: now })
      trimOldest(windows, MAX_WINDOWS)
      recorded = true
    }
    for (const [name, value] of headers) {
      if (value !== 'rejected') continue
      const match = WINDOW_STATUS.exec(name)
      if (!match) continue
      const kind = (match[2] ?? match[1]) as WindowKind
      const rawReset = headers.get(name.replace(/-status$/, '-reset'))
      if (rawReset?.trim())
        record(kind, new Date(Number(rawReset) * 1000).getTime())
    }
    const { unnamed } = classifyQuotaExhaustionFromHeaders(headers, model, now)
    if (unnamed?.pool && unnamed.resetsAt !== undefined)
      record(unnamed.pool, unnamed.resetsAt)
    if (!recorded || !windows) return
    this.logins.delete(login)
    this.logins.set(login, windows)
    trimOldest(this.logins, MAX_LOGINS)
  }

  blocker(
    login: string | undefined,
    model: string | undefined,
    quota?: OAuthQuotaSnapshot,
    now = Date.now(),
  ): StickyQuotaExhaustion | undefined {
    return this.blockerIn(this.logins, login, model, quota, now)
  }

  private blockerIn(
    logins: Map<string, Map<WindowKind, Refusal>>,
    login: string | undefined,
    model: string | undefined,
    quota: OAuthQuotaSnapshot | undefined,
    now: number,
    confirmedReasons?: Set<StickyQuotaBlocker['reason']>,
  ): StickyQuotaExhaustion | undefined {
    if (login === undefined) return undefined
    const windows = logins.get(login)
    if (!windows) return undefined
    const family = modelFamily(model)
    let blocker: StickyQuotaExhaustion | undefined
    for (const [kind, refusal] of windows) {
      const field =
        kind === '5h' ? 'five_hour' : kind === '7d' ? 'seven_day' : 'scoped'
      const readings =
        field === 'scoped'
          ? quota?.scoped?.filter(
              (row) => modelFamily(row.modelId ?? row.modelName) === kind,
            )
          : [quota?.[field]]
      if (
        refusal.resetAt <= now ||
        (quotaFieldSource(quota, field) === 'poll' &&
          readings?.some(
            (row) =>
              row &&
              row.checkedAt > refusal.recordedAt &&
              Number.isFinite(row.remainingPercent) &&
              row.remainingPercent > 0,
          ))
      ) {
        windows.delete(kind)
        continue
      }
      if (!covers(kind, family)) continue
      const reason =
        kind === '5h'
          ? 'five-hour'
          : kind === '7d'
            ? 'seven-day'
            : 'model-scoped'
      confirmedReasons?.add(reason)
      if (!blocker || refusal.resetAt > blocker.resetAt)
        blocker = {
          resetAt: refusal.resetAt,
          reason,
          limitName:
            kind === '5h'
              ? '5-hour'
              : kind === '7d'
                ? 'weekly'
                : `${kind} weekly`,
        }
    }
    if (!windows.size) logins.delete(login)
    return blocker
  }
}
