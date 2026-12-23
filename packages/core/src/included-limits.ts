import { sameAccount } from './account-identity.ts'
import {
  type AccountQuotaWindow,
  type AccountScopedQuotaWindow,
  type AccountStorage,
  getQuotaCheckIntervalMs,
  getScopedQuotaWindowForModel,
  modelLimitsAreComplete,
  type OAuthQuotaSnapshot,
  quotaFieldSource,
  quotaPollCheckedAt,
  quotaSnapshotCheckedAt,
} from './accounts.ts'
import {
  type ClaudeModelFamily,
  normalizeAnthropicModelId,
} from './model-capabilities.ts'
import { usedUpWindowsFromReply } from './quota-headers.ts'
import {
  AUXILIARY_REQUEST_TIMEOUT_MS,
  raceWithSignal,
  runWithRequestSignal,
} from './request-abort.ts'
import { parseQuotaResetTime } from './reset-time.ts'
import { getUseExtraUsage } from './routing.ts'

const MAX_LOGINS = 256
const MODEL_FAMILY =
  /(?:^|[-_.\s])(fable|mythos|opus|sonnet|haiku)(?=$|[-_.\s])/
// The Fable and Mythos model families always share one limit per family.
const MODEL_VERSION =
  /(?:^|[-_.\s])(opus|sonnet|haiku)[-_.\s](\d{1,2}(?:[-_.]\d{1,2})?)(?=$|[-_.\s])/

/** An included limit: the 5-hour, the weekly, or one model family's weekly limit. */
export type IncludedLimitWindow = '5h' | '7d' | ClaudeModelFamily

/** A usage check can also name the weekly limit of one version, `opus-4-1`. */
type LimitWindow = IncludedLimitWindow | `${ClaudeModelFamily}-${string}`

/**
 * The login a record belongs to. A vault credential keeps its id when someone
 * signs in to another organization on it, so the account is compared as well:
 * it differs for two organizations, and agrees when only one of the two ids
 * names the organization. A plain string is a credential with no known account.
 */
export type IncludedLimitLogin =
  string | { readonly credential: string; readonly accountIdentity?: string }

type Proof = {
  resetAt: number
  /** When Claude sent the reply, or when the usage check read the limit. */
  recordedAt: number
  provedBy: 'reply' | 'check'
}

export type IncludedLimitBlocker = {
  readonly resetAt: number
  readonly reason: 'five-hour' | 'seven-day' | 'model-scoped'
  readonly limitName: string
  readonly provedBy: 'reply' | 'check'
}

export function includedLimitFamily(model: string | undefined) {
  return model === undefined
    ? undefined
    : (MODEL_FAMILY.exec(normalizeAnthropicModelId(model.toLowerCase()))?.[1] as
        | ClaudeModelFamily
        | undefined)
}

export function includedLimitCovers(
  window: IncludedLimitWindow,
  family: string | undefined,
) {
  return window === '5h' || window === '7d' || window === family
}

function modelVersion(model: string | undefined): LimitWindow | undefined {
  if (model === undefined) return undefined
  const [, family, version] =
    MODEL_VERSION.exec(normalizeAnthropicModelId(model.toLowerCase())) ?? []
  return family && version
    ? `${family as ClaudeModelFamily}-${version.replace(/[_.]/g, '-')}`
    : undefined
}

/** One version's limit only when every name of the row says which version. */
function modelLimitWindow(
  row: AccountScopedQuotaWindow,
): LimitWindow | undefined {
  const names = [row.modelId, row.modelName].filter(
    (name) => name !== undefined,
  )
  return names.every(modelVersion)
    ? modelVersion(names[0])
    : includedLimitFamily(names[0])
}

/** `sonnet` as "Sonnet", `opus-4-1` as "Opus 4.1". */
function modelLimitName(window: LimitWindow) {
  const [family = '', ...version] = window.split('-')
  const name = `${family[0]?.toUpperCase()}${family.slice(1)}`
  return version.length ? `${name} ${version.join('.')}` : name
}

/** A model limit read from reply headers keeps its header name as its id. */
const readFromReply = (row: { id: string }) => /^7d[_-]/.test(row.id)

/** When a saved reading's last usage check ran, or 0 when it shows none. */
export function savedUsageCheckAt(quota: OAuthQuotaSnapshot | undefined) {
  return (
    quotaPollCheckedAt(
      quota?.scoped?.some(readFromReply)
        ? {
            ...quota,
            scoped: quota.scoped.filter((row) => !readFromReply(row)),
          }
        : quota,
    ) ||
    // Readings from before sources were recorded came from usage checks.
    (quota?.source === undefined ? quotaSnapshotCheckedAt(quota) : 0)
  )
}

/** Windows of a reading that came from a usage check, never from a reply. */
function checkedWindows(quota: OAuthQuotaSnapshot) {
  const windows: [LimitWindow, AccountQuotaWindow][] = []
  if (quota.five_hour && quotaFieldSource(quota, 'five_hour') === 'poll')
    windows.push(['5h', quota.five_hour])
  if (quota.seven_day && quotaFieldSource(quota, 'seven_day') === 'poll')
    windows.push(['7d', quota.seven_day])
  if (quotaFieldSource(quota, 'scoped') === 'poll')
    for (const row of quota.scoped ?? []) {
      if (readFromReply(row)) continue
      const window = modelLimitWindow(row)
      if (window) windows.push([window, row])
    }
  return windows
}

function forgetOldest(entries: Map<string, unknown>) {
  if (entries.size <= MAX_LOGINS) return
  const oldest = entries.keys().next()
  if (!oldest.done) entries.delete(oldest.value)
}

/**
 * Included limits proven used up, per login, for people who don't use extra
 * usage. Proof is a successful reply whose own number is 100% or more, or a
 * usage check that says so. Display percentages from replies are rounded and
 * never count. An entry ends at its reset, or when a later usage check shows
 * room or no longer lists the limit. A later successful reply does not end it.
 *
 * The record lives in memory: the stored quota format has no field for it, and
 * the last published release must still read that format.
 */
export class IncludedLimits {
  private readonly proofs = new Map<string, Map<LimitWindow, Proof>>()
  /** The newest check that showed room, so an older saved reading can't undo it. */
  private readonly room = new Map<string, Map<LimitWindow, number>>()
  private readonly checkedAt = new Map<string, number>()
  /** Which accounts each credential has served, each with its own record key. */
  private readonly accounts = new Map<
    string,
    { accountIdentity?: string; key: string }[]
  >()
  private nextKey = 0
  private readonly attempts = new Map<
    string,
    { at: number; work?: Promise<void> }
  >()

  private key(login: IncludedLimitLogin): string {
    const { credential, accountIdentity } =
      typeof login === 'string'
        ? { credential: login, accountIdentity: undefined }
        : login
    const accounts = this.accounts.get(credential) ?? []
    let account = accounts.findLast(
      (known) =>
        known.accountIdentity === undefined ||
        accountIdentity === undefined ||
        sameAccount(known.accountIdentity, accountIdentity),
    )
    if (!account) {
      account = { accountIdentity, key: `${credential}#${++this.nextKey}` }
      this.accounts.set(credential, [...accounts, account].slice(-4))
      forgetOldest(this.accounts)
    } else if (
      (accountIdentity?.length ?? 0) > (account.accountIdentity?.length ?? 0)
    )
      // The account has learned its organization, and keeps its record.
      account.accountIdentity = accountIdentity
    return account.key
  }

  private record(login: string, window: LimitWindow, proof: Proof) {
    const windows = this.proofs.get(login) ?? new Map<LimitWindow, Proof>()
    const current = windows.get(window)
    if (current && current.recordedAt > proof.recordedAt) return
    windows.set(window, proof)
    this.proofs.delete(login)
    this.proofs.set(login, windows)
    forgetOldest(this.proofs)
  }

  /** Record what a successful reply's own numbers prove. */
  observeReply(input: {
    login: IncludedLimitLogin
    model?: string
    status: number
    headers: Headers
    now?: number
  }) {
    if (input.status < 200 || input.status >= 300) return
    const now = input.now ?? Date.now()
    for (const { window, resetAt } of usedUpWindowsFromReply(
      input.headers,
      input.model,
    ))
      if (resetAt > now)
        this.record(this.key(input.login), window, {
          resetAt,
          recordedAt: now,
          provedBy: 'reply',
        })
  }

  /** Record a completed usage check, whichever part of the host ran it. */
  observeCheck(
    checked: IncludedLimitLogin,
    quota: OAuthQuotaSnapshot,
    now = Date.now(),
  ) {
    const login = this.key(checked)
    const at = quotaSnapshotCheckedAt(quota) || now
    const last = this.checkedAt.get(login) ?? 0
    this.checkedAt.delete(login)
    this.checkedAt.set(login, Math.max(last, at))
    forgetOldest(this.checkedAt)
    this.readWindows(login, quota, now, true)
    // A check lists every limit the account has. One that it leaves out no
    // longer exists, for example after a change of plan. A model limit counts
    // as left out only when the check's whole list could be read.
    const listed = new Set(checkedWindows(quota).map(([window]) => window))
    for (const window of this.proofs.get(login)?.keys() ?? [])
      if (
        !listed.has(window) &&
        (window === '5h' ||
          window === '7d' ||
          modelLimitsAreComplete(quota.scoped))
      )
        this.showRoom(login, window, at)
  }

  private showRoom(login: string, window: LimitWindow, at: number) {
    const room = this.room.get(login) ?? new Map<LimitWindow, number>()
    room.set(window, Math.max(room.get(window) ?? 0, at))
    this.room.delete(login)
    this.room.set(login, room)
    forgetOldest(this.room)
    const windows = this.proofs.get(login)
    const proof = windows?.get(window)
    if (windows && proof && at > proof.recordedAt) windows.delete(window)
    if (windows?.size === 0) this.proofs.delete(login)
  }

  private readWindows(
    login: string,
    quota: OAuthQuotaSnapshot | undefined,
    now: number,
    fresh = false,
  ) {
    if (!quota) return
    for (const [window, reading] of checkedWindows(quota)) {
      if (!Number.isFinite(reading.remainingPercent)) continue
      if (reading.remainingPercent > 0) {
        // Remember room from saved readings only while there's proof to end.
        if (fresh || this.proofs.get(login)?.has(window))
          this.showRoom(login, window, reading.checkedAt)
        continue
      }
      const resetAt = parseQuotaResetTime(reading.resetsAt ?? '')
      if (
        resetAt > now &&
        reading.checkedAt > (this.room.get(login)?.get(window) ?? 0)
      )
        this.record(login, window, {
          resetAt,
          recordedAt: reading.checkedAt,
          provedBy: 'check',
        })
    }
  }

  private inForce(
    login: string,
    model: string | undefined,
    now: number,
  ): [LimitWindow, Proof][] {
    const windows = this.proofs.get(login)
    if (!windows) return []
    const covering = new Set<LimitWindow | undefined>([
      '5h',
      '7d',
      includedLimitFamily(model),
      modelVersion(model),
    ])
    const found: [LimitWindow, Proof][] = []
    for (const [window, proof] of windows)
      if (proof.resetAt <= now) windows.delete(window)
      else if (covering.has(window)) found.push([window, proof])
    if (!windows.size) this.proofs.delete(login)
    return found
  }

  /**
   * The used-up limit that keeps a login from serving this model, or undefined.
   * With extra usage on it never applies. A login that shared routing named for
   * the request is used as routing asked. When several limits apply, the one
   * that resets last is returned, because the login can serve only after that.
   */
  blocker(input: {
    login: IncludedLimitLogin | undefined
    model: string | undefined
    quota: OAuthQuotaSnapshot | undefined
    storage: AccountStorage | null
    routingAdmitted?: boolean
    now?: number
  }): IncludedLimitBlocker | undefined {
    const { model, quota, storage, now = Date.now() } = input
    if (!input.login || input.routingAdmitted || getUseExtraUsage(storage))
      return undefined
    const login = this.key(input.login)
    this.readWindows(login, quota, now)
    let latest: [LimitWindow, Proof] | undefined
    for (const entry of this.inForce(login, model, now))
      if (!latest || entry[1].resetAt > latest[1].resetAt) latest = entry
    if (!latest) return undefined
    const [window, { resetAt, provedBy }] = latest
    return {
      resetAt,
      provedBy,
      reason:
        window === '5h'
          ? 'five-hour'
          : window === '7d'
            ? 'seven-day'
            : 'model-scoped',
      limitName:
        window === '5h'
          ? '5-hour'
          : window === '7d'
            ? 'weekly'
            : `${modelLimitName(window)} weekly`,
    }
  }

  /**
   * The reading to choose a login and to explain a refusal by: the given one,
   * with every used-up limit at 0%. It counts as current even when the last
   * check is old, because the proof stands until its reset. Never save it.
   */
  decisionQuota(
    input: Parameters<IncludedLimits['blocker']>[0] & {
      accountIdentity?: string
    },
  ): OAuthQuotaSnapshot | undefined {
    const { model, quota, now = Date.now() } = input
    if (!input.login || !this.blocker(input)) return quota
    const login = this.key(input.login)
    const current = <T extends AccountQuotaWindow>(window: T): T => ({
      ...window,
      checkedAt: now,
    })
    const result: OAuthQuotaSnapshot = {
      ...quota,
      ...(input.accountIdentity !== undefined && {
        accountIdentity: input.accountIdentity,
      }),
      source: 'poll',
      checkedAt: now,
      five_hour: quota?.five_hour && current(quota.five_hour),
      // Without a weekly reading, only the proven limit is known to block.
      seven_day: current(
        quota?.seven_day ?? {
          usedPercent: 0,
          remainingPercent: 100,
          checkedAt: now,
        },
      ),
      scoped: quota?.scoped?.map(current),
      fieldSources: {
        ...quota?.fieldSources,
        five_hour: 'poll',
        seven_day: 'poll',
        scoped: 'poll',
      },
    }
    for (const [window, proof] of this.inForce(login, model, now)) {
      const usedUp = {
        usedPercent: 100,
        remainingPercent: 0,
        resetsAt: new Date(proof.resetAt).toISOString(),
        checkedAt: now,
      }
      if (window === '5h') result.five_hour = usedUp
      else if (window === '7d') result.seven_day = usedUp
      else {
        const known =
          getScopedQuotaWindowForModel(quota, model) ??
          quota?.scoped?.find((row) => modelLimitWindow(row) === window)
        const name = modelLimitName(window)
        result.scoped = [
          ...(result.scoped ?? []).filter((row) => row.id !== known?.id),
          {
            id: known?.id ?? `claude-weekly-scoped-${window}`,
            title: known?.title ?? `${name} only`,
            modelName: known?.modelName ?? name,
            // Routing finds a row by the full model id, which a check that
            // says only "Sonnet" lacks.
            modelId: model,
            ...usedUp,
          },
        ]
      }
    }
    return result
  }

  /** When this process last saw or tried a usage check of the login. */
  private lastCheck(login: string) {
    let last = Math.max(
      this.checkedAt.get(login) ?? 0,
      this.attempts.get(login)?.at ?? 0,
    )
    for (const proof of this.proofs.get(login)?.values() ?? [])
      if (proof.provedBy === 'check') last = Math.max(last, proof.recordedAt)
    return last
  }

  /**
   * Whether the login's usage check is older than the check interval. Replies
   * don't count: a busy login would otherwise never be checked. `savedCheckAt`
   * is the time of a check saved by another process, when the caller knows it.
   */
  checkDue(
    checked: IncludedLimitLogin | undefined,
    storage: AccountStorage | null,
    now = Date.now(),
    savedCheckAt = 0,
  ) {
    if (checked === undefined) return false
    const login = this.key(checked)
    return (
      !this.attempts.get(login)?.work &&
      now - Math.max(this.lastCheck(login), savedCheckAt) >=
        getQuotaCheckIntervalMs(storage)
    )
  }

  /**
   * Run one login's usage check, or join the one already running. It stops
   * after 30 seconds. A caller's own signal ends only that caller's wait,
   * because other requests share the check. A failed check counts as the
   * interval's attempt and leaves the proof in place.
   */
  check(
    checked: IncludedLimitLogin,
    run: (signal: AbortSignal) => Promise<unknown>,
    options: { now?: number; signal?: AbortSignal | null } = {},
  ): Promise<void> {
    const login = this.key(checked)
    let attempt = this.attempts.get(login)
    if (!attempt?.work) {
      const started: { at: number; work?: Promise<void> } = {
        at: options.now ?? Date.now(),
      }
      const deadline = AbortSignal.timeout(AUXILIARY_REQUEST_TIMEOUT_MS)
      started.work = runWithRequestSignal(deadline, () => run(deadline))
        .then(
          () => {},
          () => {},
        )
        .finally(() => {
          started.work = undefined
        })
      attempt = started
      this.attempts.delete(login)
      this.attempts.set(login, started)
      forgetOldest(this.attempts)
    }
    const { work } = attempt
    return raceWithSignal(options.signal, async () => work)
  }

  /**
   * Before a host refuses or holds a request because of used-up limits, check
   * the logins whose last check is older than the interval. True when a login
   * can serve again, so the host should choose once more. This runs even when
   * periodic checks are off; otherwise a reset the person used at Claude could
   * stay unnoticed until the limit's own reset. With `wait: false` the checks
   * only start, for a request that another login can serve meanwhile.
   */
  async recheck(input: {
    accounts: readonly {
      login: IncludedLimitLogin | undefined
      quota: OAuthQuotaSnapshot | undefined
      check: (signal: AbortSignal) => Promise<unknown>
    }[]
    model: string | undefined
    storage: AccountStorage | null
    now?: () => number
    signal?: AbortSignal | null
    wait?: boolean
  }): Promise<boolean> {
    const clock = input.now ?? Date.now
    const { model, storage, signal } = input
    const blocked = (login: IncludedLimitLogin, quota?: OAuthQuotaSnapshot) =>
      this.blocker({ login, model, quota, storage, now: clock() }) !== undefined
    // A saved check from before the proof was the last one. A newer saved check
    // has read the limit too, but a reply's reading can have replaced its
    // result, so only a check of our own can tell.
    const savedCheckAt = (
      login: IncludedLimitLogin,
      quota?: OAuthQuotaSnapshot,
    ) => {
      const at = savedUsageCheckAt(quota)
      const proven = this.inForce(this.key(login), model, clock())
      return proven.every(([, proof]) => at <= proof.recordedAt) ? at : 0
    }
    const due = new Map<
      IncludedLimitLogin,
      (signal: AbortSignal) => Promise<unknown>
    >()
    for (const { login, quota, check } of input.accounts)
      if (
        login !== undefined &&
        blocked(login, quota) &&
        (this.attempts.get(this.key(login))?.work ||
          this.checkDue(login, storage, clock(), savedCheckAt(login, quota)))
      )
        due.set(login, check)
    if (!due.size) return false
    const wait = input.wait !== false
    const checks = [...due].map(([login, check]) =>
      this.check(login, check, { now: clock(), ...(wait && { signal }) }),
    )
    if (!wait) return false
    await Promise.all(checks)
    return [...due.keys()].some((login) => !blocked(login))
  }
}
