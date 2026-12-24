import {
  type ReportRoutingInput,
  reportRouting,
} from '@cortexkit/common-auth/routing-accessor'
import {
  getScopedQuotaWindowForModel,
  type OAuthQuotaSnapshot,
  quotaFieldSource,
} from './accounts.ts'
import { logger } from './logger.ts'
import { resolveClaudeModelCapabilities } from './model-capabilities.ts'
import {
  classifyQuotaExhaustionFromHeaders,
  hasScopedQuotaExhaustionHeaders,
} from './quota-headers.ts'
import { parseQuotaResetTime } from './reset-time.ts'
import type { QuotaState, StickyQuotaBlocker } from './sticky-routing.ts'

export type RoutingReportSubject = {
  accountIdentity?: string
  credentialId?: string
}

/** One physical send to Anthropic, as its routing reports describe it. */
export type RoutingSend = {
  /**
   * The routing question whose answer chose the login. Absent when no question
   * did, or when the send used another model than the question named.
   */
  requestId?: string
  /** When the request left, in Unix milliseconds. */
  startedAtMs: number
}

export type RoutingReportSend = RoutingSend & {
  /** When the plugin saw the refusal: its headers, or the error in the stream. */
  observedAtMs?: number
}

// Shared routing's pool-name alphabet; it drops a report whose pool falls outside it.
const ROUTING_POOL_NAME = /^[a-z0-9._-]{1,64}$/
const FABLE_POOL = 'fable'
const QUOTA_STATUS = new Set([
  'accepted',
  'allowed',
  'allowed_warning',
  'rejected',
])
const QUOTA_NUMBER = /^[+-]?\d{1,24}(?:\.\d{1,16})?(?:e[+-]?\d{1,3})?$/i
const QUOTA_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

function safeRateLimitHeaders(headers: Headers) {
  const safe: Record<string, string | null> = {}
  for (const [name, value] of headers) {
    if (!/^anthropic-ratelimit-[a-z0-9_-]{1,96}$/.test(name)) continue
    safe[name] =
      QUOTA_NUMBER.test(value) ||
      QUOTA_TIMESTAMP.test(value) ||
      (name.endsWith('-status') && QUOTA_STATUS.has(value))
        ? value
        : null
  }
  return safe
}

/** The stored weekly scoped reading for the model, ignoring other scoped rows. */
function storedScopedWindow(
  stored: OAuthQuotaSnapshot | undefined,
  modelId: string | undefined,
) {
  return getScopedQuotaWindowForModel(
    {
      scoped: stored?.scoped?.filter((row) =>
        row.id.startsWith('claude-weekly-scoped-'),
      ),
    },
    modelId,
  )
}

/** The routing pool a stored scoped reading names, when routing accepts the name. */
function storedRoutingPool(
  scoped: ReturnType<typeof getScopedQuotaWindowForModel>,
) {
  const name = (scoped?.modelId ?? scoped?.modelName)?.trim().toLowerCase()
  return name && ROUTING_POOL_NAME.test(name) ? name : undefined
}

/** Claude names the Fable pool explicitly in its weekly scoped header id. */
function headerScopePool(id: string) {
  return id === '7d_fable' || id === '7d-fable' ? FABLE_POOL : undefined
}

/**
 * Pass serving or exhaustion evidence to routing without delaying or failing a
 * send. The report is prepared later, so `sent` carries times taken when the
 * request left and when its refusal was seen.
 */
export function reportRoutingResponse(
  sessionId: string,
  subject: RoutingReportSubject,
  headers: Headers,
  status: number,
  modelId?: string,
  served = status < 400,
  quotaFor?: () => Promise<OAuthQuotaSnapshot | undefined>,
  upstreamHttp429 = true,
  sent?: RoutingReportSend,
): void {
  const handedOff: Array<{ window: '5h' | '7d'; pool?: string }> = []
  let noReportReason = 'no_confirmed_window'
  let unnamedScope: string | undefined
  const send = (
    report: Extract<ReportRoutingInput, { outcome: 'served' | 'exhausted' }>,
  ) => {
    reportRouting({
      ...report,
      ...(sent?.requestId !== undefined && { requestId: sent.requestId }),
      ...(sent && { startedAtMs: Math.floor(sent.startedAtMs) }),
      ...(report.outcome === 'exhausted' &&
        sent?.observedAtMs !== undefined && {
          observedAtMs: Math.floor(sent.observedAtMs),
        }),
    })
    if (report.outcome === 'exhausted')
      handedOff.push({
        window: report.window,
        ...(report.pool && { pool: report.pool }),
      })
  }
  void Promise.resolve()
    .then(async () => {
      if (!subject.accountIdentity) {
        noReportReason = 'missing_account_identity'
        return
      }
      if (
        typeof Reflect.get(globalThis, Symbol.for('cortexkit.routing')) !==
        'function'
      ) {
        noReportReason = 'no_routing_accessor'
        return
      }
      const identity = {
        sessionId,
        accountId: subject.accountIdentity,
        ...(subject.credentialId ? { credentialId: subject.credentialId } : {}),
      }
      if (served && status < 400) {
        const rateHeaders: Record<string, string> = {}
        headers.forEach((value, name) => {
          if (name.toLowerCase().startsWith('anthropic-ratelimit-'))
            rateHeaders[name.toLowerCase()] = value
        })
        send({ ...identity, outcome: 'served', headers: rateHeaders })
      }
      if (status !== 429) return
      const { quota, unnamed } = classifyQuotaExhaustionFromHeaders(
        headers,
        modelId,
      )
      for (const [window, reading] of [
        ['5h', quota.five_hour],
        ['7d', quota.seven_day],
      ] as const) {
        if (reading)
          send({
            ...identity,
            outcome: 'exhausted',
            window,
            ...(reading.resetsAt
              ? { resetsAt: parseQuotaResetTime(reading.resetsAt) }
              : {}),
          })
      }
      const scopedHeaders = unnamed?.pool ? [] : (quota.scoped ?? [])
      if (!scopedHeaders.length) {
        if (quota.five_hour || quota.seven_day || !upstreamHttp429 || !modelId)
          return
        if (unnamed) {
          if (!unnamed.pool) {
            noReportReason = 'unnamed_scope_no_pool'
            unnamedScope = unnamed.id
            return
          }
          send({
            ...identity,
            outcome: 'exhausted',
            window: '7d',
            pool: unnamed.pool,
            ...(unnamed.resetsAt !== undefined && {
              resetsAt: unnamed.resetsAt,
            }),
          })
          return
        }
        if (hasScopedQuotaExhaustionHeaders(headers)) {
          noReportReason = 'different_confirmed_scope'
          return
        }
      }
      let stored: OAuthQuotaSnapshot | undefined
      try {
        stored = await quotaFor?.()
      } catch {
        noReportReason = 'quota_read_failed'
      }
      const scoped = storedScopedWindow(stored, modelId)
      const storedPool = storedRoutingPool(scoped)
      if (!scopedHeaders.length) {
        // A refusal plus a stored full usage reading is evidence of a blocked
        // pool; neither an unclassified 429 nor a stored reading alone is enough.
        if (!scoped || quotaFieldSource(stored, 'scoped') !== 'poll') {
          if (noReportReason !== 'quota_read_failed')
            noReportReason = 'no_stored_scoped_usage'
          return
        }
        const resetsAt = scoped.resetsAt
          ? parseQuotaResetTime(scoped.resetsAt)
          : NaN
        if (scoped.remainingPercent !== 0 || !(resetsAt > Date.now())) {
          noReportReason = 'stored_scoped_usage_not_full_with_future_reset'
          return
        }
        if (!storedPool) {
          noReportReason = 'unknown_scoped_pool'
          return
        }
        // No resetsAt: the relay labels any reset as read from the refusal's
        // headers, and this one came from the stored reading. Routing reads the
        // same reset from the vault's quota service.
        send({
          ...identity,
          outcome: 'exhausted',
          window: '7d',
          pool: storedPool,
        })
        return
      }
      for (const reading of scopedHeaders) {
        // Claude names the Fable pool explicitly in this weekly header.
        // Never use an unknown suffix or omit the pool for a scoped limit.
        const pool = storedPool ?? headerScopePool(reading.id)
        if (!pool) {
          noReportReason = 'unknown_scoped_pool'
          continue
        }
        send({
          ...identity,
          outcome: 'exhausted',
          window: '7d',
          pool,
          ...(reading.resetsAt
            ? { resetsAt: parseQuotaResetTime(reading.resetsAt) }
            : {}),
        })
      }
    })
    .catch(() => {
      noReportReason = 'report_preparation_failed'
    })
    .finally(() => {
      if (status !== 429 || !upstreamHttp429) return
      const id = headers.get('request-id')
      logger.debug('routing-relay', 'Anthropic HTTP 429 routing report', {
        ...(/^req_[a-zA-Z0-9_-]{1,128}$/.test(id ?? '') && { requestId: id }),
        rateLimitHeaders: safeRateLimitHeaders(headers),
        exhaustedReports: handedOff,
        ...(!handedOff.length && { noReportReason }),
        ...(unnamedScope && { scope: unnamedScope }),
      })
    })
    .catch(() => {})
}

/**
 * One window that blocks a refused request. A scoped window always carries the
 * routing pool it belongs to; `resetsAtMs` is absent when no reset is known.
 */
export type ProvedLimitWindow =
  | { window: 'five_hour' | 'seven_day'; resetsAtMs?: number }
  | { window: 'scoped'; pool: string; resetsAtMs?: number }

export type ProvedLimitWindows = {
  windows: ProvedLimitWindow[]
  /** The 429's retry-after, in whole seconds, when it carried one. */
  retryAfterS?: number
}

function retryAfterSeconds(headers: Headers, now: number) {
  const value = headers.get('retry-after')?.trim()
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds))
    return seconds < 0 ? undefined : Math.floor(seconds)
  const date = Date.parse(value)
  return Number.isFinite(date)
    ? Math.max(0, Math.floor((date - now) / 1000))
    : undefined
}

function resetMs(window: { resetsAt?: string } | undefined) {
  const reset = window?.resetsAt ? parseQuotaResetTime(window.resetsAt) : NaN
  return Number.isFinite(reset) ? { resetsAtMs: reset } : {}
}

/**
 * The windows that block a 429's request, read from the same evidence as
 * `decideStickyQuotaFailure`: the refusal's headers plus the stored quota the
 * local decision used, with stored header readings dropped because their
 * percentages are display-rounded. Scoped pools are named as the exhausted
 * reports name them, so a later routing question about the same limit names the
 * same pool. A blocking scoped window without a pool routing accepts is left
 * out rather than sent as the account's whole weekly window, which would block
 * every model on the account.
 */
export function provedLimitWindows(
  headers: Headers,
  quota: OAuthQuotaSnapshot | QuotaState | undefined,
  modelId?: string,
  now = Date.now(),
): ProvedLimitWindows {
  const stored =
    quota && 'kind' in quota
      ? quota.kind === 'known'
        ? quota.quota
        : undefined
      : quota
  const { quota: confirmed, unnamed } = classifyQuotaExhaustionFromHeaders(
    headers,
    modelId,
    now,
  )
  const reading: OAuthQuotaSnapshot = { ...stored }
  for (const key of ['five_hour', 'seven_day', 'scoped'] as const) {
    if (quotaFieldSource(stored, key) === 'headers') delete reading[key]
  }
  const evidence: OAuthQuotaSnapshot = { ...reading, ...confirmed }
  const blocks = (window: { remainingPercent: number } | undefined) =>
    !!window &&
    Number.isFinite(window.remainingPercent) &&
    window.remainingPercent <= 0
  const windows: ProvedLimitWindow[] = []
  for (const key of ['five_hour', 'seven_day'] as const) {
    if (blocks(evidence[key]))
      windows.push({ window: key, ...resetMs(evidence[key]) })
  }
  const scoped = getScopedQuotaWindowForModel(evidence, modelId)
  if (unnamed?.pool) {
    windows.push({
      window: 'scoped',
      pool: unnamed.pool,
      ...(unnamed.resetsAt !== undefined && { resetsAtMs: unnamed.resetsAt }),
    })
  } else if (scoped && blocks(scoped)) {
    const pool =
      storedRoutingPool(storedScopedWindow(stored, modelId)) ??
      headerScopePool(scoped.id)
    if (pool) windows.push({ window: 'scoped', pool, ...resetMs(scoped) })
  }
  const retryAfterS = retryAfterSeconds(headers, now)
  return { windows, ...(retryAfterS !== undefined && { retryAfterS }) }
}

/**
 * The used-up included limit that a send on extra usage went past, as a window
 * for a routing question. Claude's refusal of extra usage need not name that
 * limit again. Undefined for a scoped limit that routing has no pool name for.
 */
export function passedLimitWindow(
  limit: StickyQuotaBlocker,
  quota: OAuthQuotaSnapshot | undefined,
  modelId: string | undefined,
): ProvedLimitWindow | undefined {
  const reset = limit.resetAt === undefined ? {} : { resetsAtMs: limit.resetAt }
  if (limit.reason === 'five-hour') return { window: 'five_hour', ...reset }
  if (limit.reason === 'seven-day') return { window: 'seven_day', ...reset }
  const pool =
    storedRoutingPool(storedScopedWindow(quota, modelId)) ??
    (resolveClaudeModelCapabilities(modelId)?.family === 'fable'
      ? FABLE_POOL
      : undefined)
  return pool ? { window: 'scoped', pool, ...reset } : undefined
}
