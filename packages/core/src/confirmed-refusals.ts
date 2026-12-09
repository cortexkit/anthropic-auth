import {
  getScopedQuotaWindowForModel,
  type OAuthQuotaSnapshot,
  quotaFieldSource,
} from './accounts.ts'
import { localMessageThreadCredential } from './message-threads.ts'
import {
  type ClaudeModelFamily,
  normalizeAnthropicModelId,
} from './model-capabilities.ts'
import type { NativeAccountView } from './native-account-view.ts'
import { classifyQuotaExhaustionFromHeaders } from './quota-headers.ts'
import { parseQuotaResetTime } from './reset-time.ts'
import {
  type StickyQuotaBlocker,
  type StickyQuotaExhaustion,
  stickyQuotaBlockerInForce,
} from './sticky-routing.ts'

const MAX_LOGINS = 256
const MAX_WINDOWS = 8
const WINDOW_STATUS =
  /^anthropic-ratelimit-unified-(5h|7d|7d[_-](fable|mythos|opus|sonnet|haiku))-status$/
const MODEL_FAMILY =
  /(?:^|[-_.\s])(fable|mythos|opus|sonnet|haiku)(?=$|[-_.\s])/

type WindowKind = '5h' | '7d' | ClaudeModelFamily
type Refusal = { resetAt: number; recordedAt: number }

function modelFamily(model: string | undefined) {
  return model === undefined
    ? undefined
    : MODEL_FAMILY.exec(normalizeAnthropicModelId(model.toLowerCase()))?.[1]
}

function covers(kind: WindowKind, family: string | undefined) {
  return kind === '5h' || kind === '7d' || kind === family
}

function trimOldest<K, V>(entries: Map<K, V>, limit: number) {
  if (entries.size <= limit) return
  const oldest = entries.keys().next()
  if (!oldest.done) entries.delete(oldest.value)
}

export function confirmedRefusalLogin(account: NativeAccountView) {
  if (account.type !== 'oauth') return undefined
  return account.source === 'vault'
    ? account.credentialId
    : account.binding && localMessageThreadCredential(account.binding)
}

/** For observations, the caller supplies the login that sent the authenticated request. */
export class ConfirmedRefusals {
  private readonly logins = new Map<string, Map<WindowKind, Refusal>>()
  private readonly includedWindows = new Map<string, Map<WindowKind, Refusal>>()
  private readonly overage = new Map<
    string,
    { resetAt: number; limitName: string }
  >()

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
    const { quota, model } = input
    const field =
      included?.reason === 'five-hour'
        ? 'five_hour'
        : included?.reason === 'seven-day'
          ? 'seven_day'
          : 'scoped'
    const window =
      field === 'scoped'
        ? getScopedQuotaWindowForModel(quota, model)
        : quota?.[field]
    const pollReset = !included
      ? stickyQuotaBlockerInForce({ quota, modelId: model, now })?.resetAt
      : quotaFieldSource(quota, field) === 'poll'
        ? parseQuotaResetTime(window?.resetsAt ?? '')
        : undefined
    // A poll can show budget even after an organization or model denied the
    // spend. Only the end of the included window clears that refusal.
    const resetAt =
      headerBlocker?.resetAt ??
      (pollReset !== undefined && pollReset > now ? pollReset : now + 3_600_000)
    for (const [login, denial] of this.overage)
      if (denial.resetAt <= now) this.overage.delete(login)
    this.overage.set(input.login, { resetAt, limitName: 'extra usage' })
  }

  extraUsageBlocker(login: string | undefined, now = Date.now()) {
    if (login === undefined) return undefined
    const denial = this.overage.get(login)
    if (!denial) return undefined
    if (denial.resetAt <= now) {
      this.overage.delete(login)
      return undefined
    }
    return denial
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
  ): void {
    if (status >= 200 && status < 300) {
      const windows = this.logins.get(login)
      if (!windows) return
      const family = modelFamily(model)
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
