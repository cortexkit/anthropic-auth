import type {
  AccountQuotaWindow,
  OAuthQuotaSnapshot,
  QuotaFieldSources,
  QuotaWindowName,
} from './accounts.ts'
import {
  CLAUDE_MODEL_CAPABILITIES,
  type ClaudeModelFamily,
  resolveClaudeModelCapabilities,
} from './model-capabilities.ts'
import { parseQuotaResetTime } from './reset-time.ts'

const PREFIX = 'anthropic-ratelimit-unified-'
const WINDOW_KEYS: Record<string, QuotaWindowName> = {
  '5h': 'five_hour',
  '7d': 'seven_day',
}
const SCOPED_WINDOW_HEADER =
  /^anthropic-ratelimit-unified-(7d[_-]([a-z0-9]+))-(?:status|utilization)$/
const NAMED_SCOPES = new Set<string>(
  CLAUDE_MODEL_CAPABILITIES.map(({ family }) => family),
)

export function isQuotaBearingHeaderFrame(headers: Headers): boolean {
  return Object.keys(WINDOW_KEYS).some((suffix) =>
    Number.isFinite(
      finiteHeaderNumber(headers, `${PREFIX}${suffix}-utilization`),
    ),
  )
}

function finiteHeaderNumber(headers: Headers, name: string) {
  const value = headers.get(name)
  if (value == null || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function headerResetAt(headers: Headers, suffix: string) {
  const seconds = finiteHeaderNumber(headers, `${PREFIX}${suffix}-reset`)
  if (seconds == null) return undefined
  const reset = new Date(seconds * 1000)
  return Number.isFinite(reset.getTime()) ? reset.toISOString() : undefined
}

function normalizeWindow(
  headers: Headers,
  suffix: string,
  checkedAt: number,
): AccountQuotaWindow | undefined {
  const utilization = finiteHeaderNumber(
    headers,
    `${PREFIX}${suffix}-utilization`,
  )
  if (utilization == null) return undefined
  const usedPercent = Math.min(100, Math.max(0, Math.round(utilization * 100)))
  const resetsAt = headerResetAt(headers, suffix)
  return {
    usedPercent,
    remainingPercent: 100 - usedPercent,
    ...(resetsAt && { resetsAt }),
    checkedAt,
  }
}

function windowConfirmedExhausted(headers: Headers, suffix: string) {
  const utilization = finiteHeaderNumber(
    headers,
    `${PREFIX}${suffix}-utilization`,
  )
  return (
    headers.get(`${PREFIX}${suffix}-status`) === 'rejected' ||
    (utilization !== undefined && utilization >= 1)
  )
}

/** Even an unrelated scoped window rules out inferring a limit from stored quota. */
export function hasScopedQuotaExhaustionHeaders(headers: Headers) {
  for (const name of headers.keys()) {
    const suffix = SCOPED_WINDOW_HEADER.exec(name)?.[1]
    if (suffix && windowConfirmedExhausted(headers, suffix)) return true
  }
  return false
}

export function latestRejectedScopedQuotaWindow(
  headers: Headers,
  acceptsScope: (scope: string) => boolean = () => true,
) {
  let latest: { id: string; resetsAt?: number } | undefined
  for (const name of headers.keys()) {
    if (!name.endsWith('-status')) continue
    const [, id, scope] = SCOPED_WINDOW_HEADER.exec(name) ?? []
    if (
      !id ||
      !scope ||
      !acceptsScope(scope) ||
      headers.get(name) !== 'rejected'
    )
      continue
    const reset = headerResetAt(headers, id)
    const resetsAt =
      reset === undefined ? undefined : parseQuotaResetTime(reset)
    if (
      !latest ||
      (resetsAt !== undefined &&
        (latest.resetsAt === undefined || resetsAt > latest.resetsAt))
    )
      latest = { id, resetsAt }
  }
  return latest
}

/** The model whose own weekly limit a window without a known model name can be. */
function unnamedWindowFamily(modelId: string | undefined) {
  return resolveClaudeModelCapabilities(modelId)?.family === 'fable'
    ? ('fable' as const)
    : undefined
}

/**
 * The included limits that a successful reply's own numbers show used up. Only
 * a raw utilization of at least 1 counts: not a status, which can say rejected
 * on a reply that was served, and not the rounded percentage that is stored.
 * A window named after a model belongs to that model. One without a known name
 * belongs to the requested model, if that model has a weekly limit of its own
 * that the reply doesn't also name.
 */
export function usedUpWindowsFromReply(headers: Headers, modelId?: string) {
  const windows = new Map<'5h' | '7d' | ClaudeModelFamily, number>()
  const add = (window: '5h' | '7d' | ClaudeModelFamily, suffix: string) => {
    const used = finiteHeaderNumber(headers, `${PREFIX}${suffix}-utilization`)
    const resetAt = parseQuotaResetTime(headerResetAt(headers, suffix) ?? '')
    if (used !== undefined && used >= 1 && Number.isFinite(resetAt))
      windows.set(window, Math.max(windows.get(window) ?? 0, resetAt))
  }
  add('5h', '5h')
  add('7d', '7d')
  const scopes = [...headers.keys()].flatMap((name) => {
    const [, id, scope] = SCOPED_WINDOW_HEADER.exec(name) ?? []
    return id && scope && name.endsWith('-utilization') ? [{ id, scope }] : []
  })
  const unnamed = unnamedWindowFamily(modelId)
  for (const { id, scope } of scopes)
    if (NAMED_SCOPES.has(scope)) add(scope as ClaudeModelFamily, id)
    else if (unnamed && !scopes.some((row) => row.scope === unnamed))
      add(unnamed, id)
  return [...windows].map(([window, resetAt]) => ({ window, resetAt }))
}

/** Without a general or model-named rejection, an unnamed weekly rejection can identify Fable's pool. */
export function unnamedRejectedScopedQuotaWindow(
  headers: Headers,
  modelId: string | undefined,
  confirmed: OAuthQuotaSnapshot,
) {
  if (
    !modelId ||
    confirmed.five_hour ||
    confirmed.seven_day ||
    confirmed.scoped?.length ||
    headers.get(`${PREFIX}status`) !== 'rejected'
  )
    return undefined
  // Claude can rename the opaque Fable window. A known family name, unlike
  // an opaque token such as "oi", explicitly identifies a different pool.
  const rejected = latestRejectedScopedQuotaWindow(
    headers,
    (scope) => !NAMED_SCOPES.has(scope),
  )
  if (!rejected) return undefined
  return {
    ...rejected,
    pool: unnamedWindowFamily(modelId),
  }
}

/** Only a rejected status or raw utilization at least one confirms a 429's limit. */
export function quotaExhaustionFromHeaders(
  headers: Headers,
  modelId?: string,
  now = Date.now(),
): OAuthQuotaSnapshot {
  const snapshot: OAuthQuotaSnapshot = {}
  const exhausted = (suffix: string): AccountQuotaWindow | undefined => {
    if (!windowConfirmedExhausted(headers, suffix)) return undefined
    return {
      usedPercent: 100,
      remainingPercent: 0,
      checkedAt: now,
      resetsAt: headerResetAt(headers, suffix),
    }
  }
  for (const [suffix, key] of Object.entries(WINDOW_KEYS)) {
    const window = exhausted(suffix)
    if (window) snapshot[key] = window
  }
  const modelTokens = modelId?.toLowerCase().split(/[-_.]/)
  const family = resolveClaudeModelCapabilities(modelId?.toLowerCase())?.family
  for (const name of headers.keys()) {
    const [, id, scope] = SCOPED_WINDOW_HEADER.exec(name) ?? []
    if (!id || !scope || !modelTokens?.includes(scope)) continue
    if (family === 'fable' && NAMED_SCOPES.has(scope) && scope !== family)
      continue
    const window = exhausted(id)
    if (window)
      snapshot.scoped = [
        {
          ...window,
          id,
          title: scope,
          modelName: scope,
          modelId,
        },
      ]
  }
  return snapshot
}

/** Classify refused-request headers, including an opaque weekly window proved for Fable. */
export function classifyQuotaExhaustionFromHeaders(
  headers: Headers,
  modelId?: string,
  now = Date.now(),
) {
  const quota = quotaExhaustionFromHeaders(headers, modelId, now)
  const unnamed = unnamedRejectedScopedQuotaWindow(headers, modelId, quota)
  if (unnamed?.pool)
    quota.scoped = [
      {
        id: unnamed.id,
        title: 'Fable',
        modelName: 'Fable',
        modelId,
        usedPercent: 100,
        remainingPercent: 0,
        checkedAt: now,
        ...(unnamed.resetsAt !== undefined && {
          resetsAt: new Date(unnamed.resetsAt).toISOString(),
        }),
      },
    ]
  return { quota, unnamed }
}

export function normalizeQuotaHeaders(
  headers: Headers,
  now = Date.now(),
): OAuthQuotaSnapshot {
  const fieldSources: QuotaFieldSources = {}
  const fallbackHeader = headers.get(`${PREFIX}fallback`)
  const snapshot: OAuthQuotaSnapshot = {
    fallbackAdvised: fallbackHeader === 'available',
    source: 'headers',
    checkedAt: now,
  }
  for (const [suffix, key] of Object.entries(WINDOW_KEYS)) {
    const window = normalizeWindow(headers, suffix, now)
    if (window) {
      snapshot[key] = window
      fieldSources[key] = 'headers'
    }
  }
  const representativeClaim = headers.get(`${PREFIX}representative-claim`)
  if (representativeClaim) {
    snapshot.bindingWindow = representativeClaim
    snapshot.bindingWindowSource = 'headers'
    fieldSources.bindingWindow = 'headers'
  }
  if (fallbackHeader !== null) fieldSources.fallbackAdvised = 'headers'
  return {
    ...snapshot,
    fieldSources,
  }
}
