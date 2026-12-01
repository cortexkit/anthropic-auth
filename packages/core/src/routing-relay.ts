import { setTimeout as sleep } from 'node:timers/promises'
import {
  askRoutingUntilCapacity,
  type RoutingRefusal,
} from '@cortexkit/common-auth/routing-accessor'
import type { OAuthQuotaSnapshot } from './accounts.ts'
import { clampHostRetryMs, MAX_HOST_RETRY_MS } from './host-retry.ts'
import { logger } from './logger.ts'
import {
  type NativeAccountSnapshot,
  nativeAccountPolicy,
} from './native-account-runtime.ts'
import {
  type NativeAccountView,
  nativeAccountCanServe,
} from './native-account-view.ts'
import { reportRoutingResponse } from './routing-reports.ts'
import { sessionCacheActivity } from './session-cache-activity.ts'

export const ROUTING_HOLD_LIMIT_MS = MAX_HOST_RETRY_MS
const ROUTING_ASK_DEADLINE_MS = 2_000
// Leave room in the request budget for common-auth to wait up to 500 ms
// for the bridge to settle after the ask deadline.
const ROUTING_ASK_WINDOW_MS = ROUTING_ASK_DEADLINE_MS + 500
export type RoutingChoice = {
  account_id: string
  credential_id: string
  hold?: { retry_after_ms: number }
}
type RoutingSubject = { accountIdentity?: string; credentialId?: string }
type RoutingAskOptions = {
  requestId?: string
  capacityWait: 'wait' | { maxInRequestMs: number; stopWithinBudget?: true }
  maxNoAnswerWaitMs?: number
  signal?: AbortSignal
  warmCredentialId?: string
  onCapacityWait?: () => () => void
}

/** Routing owns quota reserves, including unknown readings and the minimum remaining quota set by the killswitch. Offer only subscription credentials the host may use. */
export function routingCandidates(accounts: readonly NativeAccountView[]) {
  return accounts.filter(
    (account) => account.type === 'oauth' && nativeAccountCanServe(account),
  )
}

/** Hint the credential that served the session, falling back to its pin. */
export function routingWarmCredential(
  accounts: readonly NativeAccountView[],
  assignment: { accountId: string; accountIdentity?: string } | undefined,
  sessionId?: string,
): string | undefined {
  const vault = routingCandidates(accounts).filter(
    (account) => account.source === 'vault' && account.credentialId,
  )
  const warm = sessionCacheActivity.warmRetryAccount(
    sessionId,
    vault,
    (account) => account.id,
  )
  if (warm) return warm.credentialId
  if (!assignment) return undefined
  return vault.find(
    (account) =>
      account.id === assignment.accountId &&
      (!assignment.accountIdentity ||
        account.accountIdentity === assignment.accountIdentity),
  )?.credentialId
}

export function routingChoiceMatches(
  choice: RoutingChoice,
  account: RoutingSubject,
) {
  return (
    account.accountIdentity === choice.account_id &&
    (account.credentialId ?? 'local') === choice.credential_id
  )
}

const CAPACITY_STOP_MESSAGE =
  'Every Claude account is at its concurrent-request limit. Send the message again in a few minutes.'

/** Fixed text avoids exposing router internals. */
export class RoutingRefusalError extends Error {
  readonly code: RoutingRefusal['refused']['code']
  readonly reason?: 'no_answer'
  readonly retryAfterSecs?: number
  readonly resetsAtMs?: number
  readonly status: number

  constructor(
    refusal: RoutingRefusal['refused'],
    now = Date.now(),
    manualCapacityRetry = false,
    reason?: RoutingRefusalError['reason'],
  ) {
    super(
      refusal.code === 'account_selection_final'
        ? 'Shared routing refused an account for this request.'
        : refusal.code === 'concurrency_full'
          ? manualCapacityRetry
            ? CAPACITY_STOP_MESSAGE
            : 'Every Claude account is at its concurrent-request limit. Retrying when a slot frees.'
          : 'Shared routing has no account for this request right now.',
    )
    this.name = 'RoutingRefusalError'
    this.code = refusal.code
    this.reason = reason
    this.resetsAtMs = refusal.resetsAtMs
    this.status = refusal.code === 'account_selection_final' ? 403 : 429
    this.retryAfterSecs =
      this.status === 429
        ? (refusal.retryAfterSecs ??
          (refusal.resetsAtMs === undefined
            ? undefined
            : Math.max(0, Math.ceil((refusal.resetsAtMs - now) / 1000))))
        : undefined
    if (this.retryAfterSecs !== undefined)
      this.retryAfterSecs = clampHostRetryMs(this.retryAfterSecs * 1000) / 1000
  }

  response() {
    return new Response(
      JSON.stringify({
        type: 'error',
        error: {
          type: this.status === 429 ? 'rate_limit_error' : 'permission_error',
          code: this.code,
          message: this.message,
        },
      }),
      {
        status: this.status,
        headers: {
          'content-type': 'application/json',
          ...(this.retryAfterSecs === undefined
            ? {}
            : { 'retry-after': String(this.retryAfterSecs) }),
        },
      },
    )
  }
}

async function waitForCapacity(ms: number, signal?: AbortSignal) {
  // A delay above the platform timer limit would fire almost immediately.
  do {
    const delay = Math.min(ms, 2_147_483_647)
    await sleep(delay, undefined, { signal, ref: false })
    ms -= delay
  } while (ms > 0)
}

export type RoutingWaitClock = {
  now: () => number
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
}

const routingWaitClock: RoutingWaitClock = {
  now: () => Date.now(),
  sleep: waitForCapacity,
}

export function createRoutingRelay(
  quotaFor?: (
    subject: RoutingSubject,
  ) => Promise<OAuthQuotaSnapshot | undefined>,
  clock: RoutingWaitClock = routingWaitClock,
) {
  const overridden = new Set<string>()
  // Two choices in one session can replace each other's admission. An earlier
  // pick then faces the local quota floor again; no different account gains an exemption.
  const admissions = new Map<string, RoutingChoice>()
  const silenced = new Set<string>()
  const override = (sessionId: string, reason: string) => {
    if (admissions.delete(sessionId)) {
      if (silenced.size >= 512) {
        const first = silenced.values().next()
        if (!first.done) silenced.delete(first.value)
      }
      silenced.add(sessionId)
    }
    if (overridden.has(sessionId)) return
    if (overridden.size >= 512) {
      const first = overridden.values().next()
      if (!first.done) overridden.delete(first.value)
    }
    overridden.add(sessionId)
    logger.debug('routing-relay', 'Using local account choice', {
      sessionId,
      reason,
    })
  }
  return {
    override,
    shouldReport(sessionId: string) {
      return !silenced.has(sessionId)
    },
    admitted(sessionId: string, subject: RoutingSubject) {
      const choice = admissions.get(sessionId)
      return !!choice && routingChoiceMatches(choice, subject)
    },
    policy(
      sessionId: string,
      account: NativeAccountView,
      snapshot: NativeAccountSnapshot,
      modelId?: string,
    ) {
      const choice = admissions.get(sessionId)
      return choice &&
        routingChoiceMatches(choice, account) &&
        nativeAccountCanServe(account)
        ? { status: 'allowed' as const }
        : nativeAccountPolicy(account, snapshot, modelId)
    },
    async accountFor(
      sessionId: string,
      modelId: string,
      candidates: readonly RoutingSubject[],
      {
        requestId,
        capacityWait,
        maxNoAnswerWaitMs,
        signal,
        warmCredentialId,
        onCapacityWait,
      }: RoutingAskOptions,
    ): Promise<RoutingChoice | undefined> {
      admissions.delete(sessionId)
      silenced.delete(sessionId)
      const waitUntil =
        capacityWait === 'wait'
          ? undefined
          : clock.now() + capacityWait.maxInRequestMs
      const stopWithinBudget =
        capacityWait !== 'wait' && capacityWait.stopWithinBudget === true
      const hasAskWindow = (time: number) =>
        waitUntil === undefined || time + ROUTING_ASK_WINDOW_MS <= waitUntil
      const capacityRefusal = (
        resetsAtMs: number | undefined,
        now: number,
        reason?: RoutingRefusalError['reason'],
      ) =>
        new RoutingRefusalError(
          {
            code: 'concurrency_full',
            ...(resetsAtMs === undefined ? {} : { resetsAtMs }),
          },
          now,
          stopWithinBudget || reason === 'no_answer',
          reason,
        )
      let lastCapacityReset: number | undefined
      let noAnswerUntil: number | undefined
      let clearWait: (() => void) | undefined
      signal?.throwIfAborted()
      const result = await askRoutingUntilCapacity(
        {
          sessionId,
          provider: 'anthropic',
          modelId,
          deadlineMs: ROUTING_ASK_DEADLINE_MS,
          refusals: true,
          requestId,
          ...(warmCredentialId ? { warmCredentialId } : {}),
          candidates: candidates.flatMap((row) =>
            row.accountIdentity
              ? [
                  {
                    accountId: row.accountIdentity,
                    credentialId: row.credentialId ?? 'local',
                  },
                ]
              : [],
          ),
        },
        {
          signal,
          now: clock.now,
          sleep:
            waitUntil === undefined &&
            maxNoAnswerWaitMs === undefined &&
            !onCapacityWait &&
            clock === routingWaitClock
              ? undefined
              : async (ms, _, { reason }) => {
                  signal?.throwIfAborted()
                  const now = clock.now()
                  if (noAnswerUntil !== undefined && now >= noAnswerUntil)
                    throw capacityRefusal(lastCapacityReset, now, 'no_answer')
                  const sleepUntil = now + ms
                  if (reason === 'capacity') {
                    lastCapacityReset = sleepUntil
                    noAnswerUntil = undefined
                  } else if (
                    reason === 'no_answer' &&
                    maxNoAnswerWaitMs !== undefined
                  ) {
                    noAnswerUntil ??= now + maxNoAnswerWaitMs
                  }
                  if (
                    (waitUntil !== undefined &&
                      (now >= waitUntil || sleepUntil > waitUntil)) ||
                    (stopWithinBudget && !hasAskWindow(sleepUntil))
                  )
                    throw capacityRefusal(lastCapacityReset, now)
                  clearWait ??= onCapacityWait?.()
                  // If a retry can't finish by the deadline, wait out the
                  // remaining budget without starting another routing ask.
                  const wakeAt =
                    noAnswerUntil !== undefined &&
                    sleepUntil + ROUTING_ASK_WINDOW_MS > noAnswerUntil
                      ? noAnswerUntil
                      : sleepUntil
                  await clock.sleep(wakeAt - now, signal)
                  signal?.throwIfAborted()
                  const wokeAt = clock.now()
                  if (
                    noAnswerUntil !== undefined &&
                    wokeAt + ROUTING_ASK_WINDOW_MS > noAnswerUntil
                  ) {
                    if (wokeAt < noAnswerUntil)
                      await clock.sleep(noAnswerUntil - wokeAt, signal)
                    signal?.throwIfAborted()
                    throw capacityRefusal(
                      lastCapacityReset,
                      clock.now(),
                      'no_answer',
                    )
                  }
                  if (stopWithinBudget && !hasAskWindow(wokeAt))
                    throw capacityRefusal(lastCapacityReset, wokeAt)
                },
        },
      ).finally(() => clearWait?.())
      signal?.throwIfAborted()
      const now = clock.now()
      if (noAnswerUntil !== undefined && now >= noAnswerUntil)
        throw capacityRefusal(lastCapacityReset, now, 'no_answer')
      if (
        stopWithinBudget &&
        waitUntil !== undefined &&
        now >= waitUntil &&
        lastCapacityReset !== undefined
      )
        throw capacityRefusal(lastCapacityReset, now)
      if (!result) {
        override(sessionId, 'no valid answer within routing deadline')
        return undefined
      }
      if ('refused' in result) throw new RoutingRefusalError(result.refused)
      const choice = {
        account_id: result.candidate.accountId,
        credential_id: result.candidate.credentialId,
        ...(result.hold && result.hold.retry_after_ms > 0
          ? {
              hold: {
                retry_after_ms: Math.min(
                  result.hold.retry_after_ms,
                  ROUTING_HOLD_LIMIT_MS,
                ),
              },
            }
          : {}),
      }
      if (admissions.size >= 512) {
        const first = admissions.keys().next()
        if (!first.done) admissions.delete(first.value)
      }
      admissions.set(sessionId, choice)
      return choice
    },
    report(
      sessionId: string,
      subject: RoutingSubject,
      headers: Headers,
      status: number,
      modelId?: string,
      served = status < 400,
      upstreamHttp429 = true,
    ) {
      if (silenced.has(sessionId)) return
      reportRoutingResponse(
        sessionId,
        subject,
        headers,
        status,
        modelId,
        served,
        quotaFor ? () => quotaFor(subject) : undefined,
        upstreamHttp429,
      )
    },
  }
}
