import {
  CatalogTrustRefusal,
  certificateFailure,
  clampHostRetryMs,
  createQuotaRefusalResponse,
  hostRetryResponse,
  MAX_HOST_RETRY_MS,
  quotaRefusalDetails,
  type RoutingChoice,
  resetWaitDelayMs,
  startRoutingWait,
} from '@cortexkit/anthropic-auth-core'

export type PiQuotaWaitOptions = {
  now?: () => number
  setTimeout?: typeof globalThis.setTimeout
  clearTimeout?: typeof globalThis.clearTimeout
  setWorkingMessage?: (message?: string) => void
}

export type PiAccountHold = {
  accountId: string
  accountIdentity?: string
  credentialId?: string
  resetAt: number
  reason?: 'account_limit' | 'routing_hold'
  refusedLoginChoice?: RoutingChoice
}

const holds = new WeakMap<Response, PiAccountHold>()

export function markPiAccountHold(response: Response, hold: PiAccountHold) {
  holds.set(response, hold)
  return response
}

// Errors from a physical send that was actually attempted (a fetch or relay
// post that failed in transport), as opposed to a local refusal before any
// send. Only these belong to the host's retry path after a routing hold.
const sendFailures = new WeakSet<object>()

export function markPiSendFailure(error: unknown) {
  // The last check before a relay post can still refuse it: nothing was sent.
  if (error instanceof CatalogTrustRefusal) return
  if (typeof error === 'object' && error !== null) sendFailures.add(error)
}

export function isPiSendFailure(error: unknown) {
  return typeof error === 'object' && error !== null && sendFailures.has(error)
}

export function formatPiQuotaTime(when: number): string {
  return new Date(when).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  })
}

async function waitForReset(
  delayMs: number,
  resetAt: number | undefined,
  signal: AbortSignal | undefined,
  options: PiQuotaWaitOptions,
  showReset: boolean,
) {
  signal?.throwIfAborted()
  const set = options.setTimeout ?? globalThis.setTimeout
  const clear = options.clearTimeout ?? globalThis.clearTimeout
  const when = resetAt ?? (options.now?.() ?? Date.now()) + delayMs
  const time = formatPiQuotaTime(when)
  try {
    options.setWorkingMessage?.(
      `Checking account availability in ${Math.max(1, Math.ceil(delayMs / 60_000))} min${showReset ? ` (reset at ${time} UTC)` : ''} · Esc to cancel`,
    )
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clear(timer)
        reject(new DOMException('Aborted', 'AbortError'))
      }
      const timer = set(() => {
        signal?.removeEventListener('abort', abort)
        resolve()
      }, delayMs)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
    })
  } finally {
    options.setWorkingMessage?.()
  }
}

/**
 * A refusal whose earliest reset lies beyond the longest ordinary wait: stop
 * the turn at once, because checking again after that wait can't help. It can
 * when the usage of a login is unknown and may be checked again before.
 */
export function refuseDistantReset(response: Response, now = Date.now()) {
  const refusal = quotaRefusalDetails(response)
  const resetAt = refusal?.timing.resetAt
  if (
    !refusal ||
    resetAt === undefined ||
    Math.min(resetAt, refusal.timing.unread?.nextCheckAt ?? Infinity) - now <=
      MAX_HOST_RETRY_MS
  )
    return response
  return createQuotaRefusalResponse(
    refusal.reason,
    { ...refusal.timing, retryAfterSeconds: undefined },
    now,
    { retry: 'manual', providerLimitNames: refusal.providerLimitNames },
  )
}

/**
 * Own one wait inside a Pi stream. Pi's own retry loop decides from an
 * error's message text, with its own short delays, so it can't wait for a
 * quota reset; this waits here, then resends once.
 */
export async function withPiQuotaWait(input: {
  run: () => Promise<Response>
  resume: (hold: PiAccountHold | undefined) => Promise<Response>
  isCredentialRefusal?: (error: unknown) => boolean
  signal?: AbortSignal
  wait?: PiQuotaWaitOptions
  sessionId?: string
}) {
  const original = await input.run()
  const hold = holds.get(original)
  const refusal = quotaRefusalDetails(original)
  const response = hostRetryResponse(
    original,
    input.wait?.now?.() ?? Date.now(),
  )
  const delay = Number(response.headers.get('retry-after')) * 1000
  if (
    (!hold && !refusal) ||
    !response.headers.has('retry-after') ||
    !Number.isFinite(delay) ||
    delay <= 0
  )
    return response
  const options = input.wait ?? {}
  const now = options.now?.() ?? Date.now()
  // A routing hold waits exactly the duration it granted. Deriving it again
  // from the hold's reset time would read the clock twice and drop the
  // milliseconds that passed between the two reads.
  const routingHoldMs = hold?.refusedLoginChoice?.hold?.retry_after_ms
  const waitMs = hold?.refusedLoginChoice
    ? Math.max(0, routingHoldMs ?? hold.resetAt - now)
    : (resetWaitDelayMs(original) ?? clampHostRetryMs(delay))
  void response.body?.cancel().catch(() => {})
  input.signal?.throwIfAborted()
  // An unknown reset's retry hint is not evidence that waiting can help this request.
  if (!hold && refusal && refusal.timing.resetAt === undefined)
    return createQuotaRefusalResponse(refusal.reason, {
      resetAt: undefined,
      unread: refusal.timing.unread,
      retryAfterSeconds: undefined,
    })
  const endWait = startRoutingWait({
    sessionId: input.sessionId,
    reason: hold?.reason ?? (hold ? 'account_limit' : 'account_free'),
    delayMs: waitMs,
    nextMs: now + waitMs,
  })
  let outcome: 'resumed' | 'cancelled' | 'abandoned' = 'abandoned'
  try {
    if (waitMs > 0)
      await waitForReset(
        waitMs,
        hold?.resetAt ?? refusal?.timing.resetAt,
        input.signal,
        options,
        !refusal?.timing.unread,
      )
    input.signal?.throwIfAborted()
    let next: Response | undefined
    try {
      next = await input.resume(hold)
      // The reserved send has its own outcome, independent of the hold that
      // preceded it. Let the host handle it as it would any other send.
      if (hold?.refusedLoginChoice || next.ok || next.status === 401) {
        outcome = 'resumed'
        return hostRetryResponse(next, options.now?.() ?? Date.now())
      }
    } catch (error) {
      if (input.signal?.aborted) throw error
      // A reserved send that failed in transport goes to the host's retry
      // path. A local refusal before any send keeps the manual refusal below.
      if (
        certificateFailure(error, 'Pi') ||
        input.isCredentialRefusal?.(error) ||
        (hold?.refusedLoginChoice && isPiSendFailure(error))
      ) {
        outcome = 'resumed'
        throw error
      }
    }
    const latest = next && quotaRefusalDetails(next)
    void next?.body?.cancel().catch(() => {})
    // Do not leak a rate-limit code or retry guidance into Pi's final error classifier.
    return createQuotaRefusalResponse(
      latest?.reason ??
        refusal?.reason ??
        'The selected OAuth account cannot serve this request. Open /claude to review account availability.',
      {
        resetAt:
          latest?.timing.resetAt ?? refusal?.timing.resetAt ?? hold?.resetAt,
        unread: (latest ?? refusal)?.timing.unread,
        limitName: latest?.timing.limitName ?? refusal?.timing.limitName,
        retryAfterSeconds: undefined,
      },
      options.now?.() ?? Date.now(),
      { retry: 'manual' },
    )
  } catch (error) {
    if (input.signal?.aborted) outcome = 'cancelled'
    throw error
  } finally {
    endWait?.(outcome)
  }
}
