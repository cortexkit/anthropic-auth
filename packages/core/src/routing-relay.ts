import { setTimeout as sleep } from 'node:timers/promises'
import {
  type AskRoutingInput,
  askRoutingUntilCapacity,
  type RoutingCandidate,
  type RoutingCapacityWaitReason,
  type RoutingRefusal,
  SELECTION_WAIT_ENDED_MESSAGE,
  SIGN_IN_REQUIRED_MESSAGE,
} from '@cortexkit/common-auth/routing-accessor'
import { sameAccount } from './account-identity.ts'
import type { OAuthQuotaSnapshot } from './accounts.ts'
import { clampHostRetryMs, MAX_HOST_RETRY_MS } from './host-retry.ts'
import { logger } from './logger.ts'
import { remapModelId } from './model-remap.ts'
import {
  type NativeAccountSnapshot,
  nativeAccountPolicy,
} from './native-account-runtime.ts'
import {
  type NativeAccountView,
  nativeAccountCanServe,
} from './native-account-view.ts'
import { describeEarliestReset } from './quota-refusal.ts'
import { raceWithSignal } from './request-abort.ts'
import {
  type ProvedLimitWindow,
  type ProvedLimitWindows,
  type RoutingReportSend,
  type RoutingSend,
  reportRoutingResponse,
} from './routing-reports.ts'
import { startRoutingWait } from './routing-wait.ts'
import { sessionCacheActivity } from './session-cache-activity.ts'
import {
  type StickyRouteAssignment,
  stickyRouteFamilyForModel,
  stickyRouteMatchesAffinity,
  stickyRouteMatchesIdentity,
} from './sticky-routing.ts'

export const ROUTING_HOLD_LIMIT_MS = MAX_HOST_RETRY_MS
const ROUTING_ASK_DEADLINE_MS = 2_000
// Leave room in the request budget for common-auth to wait up to 500 ms
// for the bridge to settle after the ask deadline.
const ROUTING_ASK_WINDOW_MS = ROUTING_ASK_DEADLINE_MS + 500
// Pause before asking again when routing goes quiet during a wait for it to
// select an account; common-auth uses the same one-second minimum.
const SELECTION_SILENCE_RETRY_MS = 1_000
/** A question routing answered: its id and the model it asked about. */
export type RoutingQuestion = { requestId: string; modelId: string }
export type RoutingChoice = {
  account_id: string
  credential_id: string
  /**
   * The question whose answer named this login. Keep it with the choice: one
   * session can have several requests, and so several questions, at once.
   */
  question: RoutingQuestion
  /** Routing marked this choice as paid, not the login itself. */
  paidCredits?: true
  hold?: { retry_after_ms: number }
  /**
   * Set when this answer ended a wait for an account. Routing knows when each
   * refused request started and when each limit was reset; this process knows
   * only when a refusal arrived. So refusals and readings recorded here before
   * the answer don't count against the login it names.
   */
  endedWait?: true
}
/** Why a wait inside a routing question goes on; nothing for a full pool. */
export type RoutingWaitNotice = 'selection' | 'saved_reset' | undefined
export const SAVED_RESET_WAIT_MESSAGE =
  'Every Claude account is at its limit. Waiting up to a minute for a saved reset.'
/** `cause` is the reason routing gave with its refusal, such as `saved_reset`. */
type RoutingPause = { reason: RoutingCapacityWaitReason; cause?: string }
type RoutingSubject = { accountIdentity?: string; credentialId?: string }
type RoutingOffer = {
  candidates: readonly RoutingSubject[]
  warmCredentialId?: string
}

/**
 * Describe one physical send for its routing reports. `question` is the one
 * whose answer chose the login, and `sentModelId` is the model in the body that
 * was sent. A send of another model, such as a refusal fallback, names no
 * question: routing reads the model from the question, so an accepted fallback
 * would otherwise clear a limit of the model the question named.
 */
export function routingSend(
  question: RoutingQuestion | undefined,
  sentModelId: string | undefined,
  startedAtMs: number,
): RoutingSend {
  const sameModel =
    question !== undefined &&
    (sentModelId === question.modelId ||
      sentModelId === remapModelId(question.modelId))
  return {
    ...(sameModel && { requestId: question.requestId }),
    startedAtMs,
  }
}

function routingOffer({ candidates, warmCredentialId }: RoutingOffer) {
  const offered = candidates.flatMap((row) =>
    row.accountIdentity
      ? [
          {
            accountId: row.accountIdentity,
            credentialId: row.credentialId ?? 'local',
          },
        ]
      : [],
  )
  return {
    candidates: offered,
    warmCredentialId: offered.some(
      (row) => row.credentialId === warmCredentialId,
    )
      ? warmCredentialId
      : undefined,
  }
}

type RoutingAskOptions = {
  requestId?: string
  step?: 'main'
  paidCredits?: true
  capacityWait: 'wait' | { maxInRequestMs: number; stopWithinBudget?: true }
  maxNoAnswerWaitMs?: number
  signal?: AbortSignal
  warmCredentialId?: string
  /** Called when a wait starts, and again when its reason changes. */
  onCapacityWait?: (reason?: RoutingWaitNotice) => () => void
  /**
   * Set only on the first placement ask of a request whose run holds no
   * account yet. Routing may then answer that no account can be selected right
   * now; the ask waits and asks again instead of returning, and once that has
   * happened it never hands the request back to the plugin's own login choice.
   * The wait stops at the `capacityWait` bound, or at the `maxNoAnswerWaitMs`
   * limit if routing goes silent.
   */
  waitsForSelection?: boolean
  /**
   * Rebuild the offer after a pause so a newly usable login can be chosen. This
   * is for a selection wait, and for a wait on a full pool in an ask after a
   * refusal (`afterRefusal`).
   */
  refreshSelectionOffer?: () => Promise<RoutingOffer>
  /** The request was already refused on an account. */
  afterRefusal?: boolean
  /**
   * The earliest reset that Claude gave for the used-up logins, in Unix
   * milliseconds. Read only for the text of a refusal, when routing's last
   * answer was that every login is used up.
   */
  earliestReset?: () => number | undefined
}
type ContinueAsk = Extract<AskRoutingInput, { mode: 'continue' }>
type AskForm =
  | { mode?: undefined; requestId?: string }
  | Pick<ContinueAsk, 'mode' | 'requestId' | 'exhausted'>

/** The window a `continue` ask names as the reason the failed login stopped. */
export type ExhaustedWindow = {
  limitWindow: 'five_hour' | 'seven_day'
  /** Set for a scoped window, which routing knows as a pool of the weekly window. */
  pool?: string
  resetsAtMs?: number
  retryAfterS?: number
}

/** The failed login and the window that stopped it. */
export type ContinueExhausted = ExhaustedWindow & {
  accountIdentity: string
  credentialId?: string
  /** When the 429 arrived; defaults to the time of the ask. */
  observedAtMs?: number
  /** When the send that got the 429 left. */
  startedAtMs?: number
  /** Id of the question whose answer chose the failed login for that send. */
  after?: string
}

// Windows with the same reset are ordered: a scoped pool, then the weekly
// window, then the five-hour window.
const EXHAUSTED_WINDOW_RANK: Record<ProvedLimitWindow['window'], number> = {
  scoped: 0,
  seven_day: 1,
  five_hour: 2,
}

/**
 * Pick the one window a `continue` ask reports from a 429's blocking windows.
 * The login is usable again only after every window resets, so a window with an
 * unknown reset wins, then the latest reset. A reset at or before `now` is no
 * longer a usable time, so it counts as unknown.
 */
export function chooseExhaustedWindow(
  proved: ProvedLimitWindows,
  now = Date.now(),
): ExhaustedWindow | undefined {
  type Choice = { window: ProvedLimitWindow; reset?: number }
  const beats = (
    reset: number | undefined,
    window: ProvedLimitWindow,
    best: Choice,
  ) => {
    if ((reset === undefined) !== (best.reset === undefined))
      return reset === undefined
    if (reset !== undefined && best.reset !== undefined && reset !== best.reset)
      return reset > best.reset
    return (
      EXHAUSTED_WINDOW_RANK[window.window] <
      EXHAUSTED_WINDOW_RANK[best.window.window]
    )
  }
  let best: Choice | undefined
  for (const window of proved.windows) {
    const reset =
      window.resetsAtMs !== undefined &&
      Number.isFinite(window.resetsAtMs) &&
      window.resetsAtMs > now
        ? window.resetsAtMs
        : undefined
    if (!best || beats(reset, window, best)) best = { window, reset }
  }
  if (!best) return undefined
  const { window, reset } = best
  return {
    limitWindow: window.window === 'scoped' ? 'seven_day' : window.window,
    ...(window.window === 'scoped' && { pool: window.pool }),
    ...(reset !== undefined && { resetsAtMs: reset }),
    ...(proved.retryAfterS !== undefined && {
      retryAfterS: proved.retryAfterS,
    }),
  }
}

/** Whether a runner such as Thalamus provides shared routing to this process. */
export function hasSharedRouting(): boolean {
  try {
    return (
      typeof Reflect.get(globalThis, Symbol.for('cortexkit.routing')) ===
      'function'
    )
  } catch {
    return false
  }
}

/** Routing owns quota reserves, including unknown readings and the minimum remaining quota set by the killswitch. Offer only subscription credentials the host may use. */
export function routingCandidates(accounts: readonly NativeAccountView[]) {
  return accounts.filter(
    (account) => account.type === 'oauth' && nativeAccountCanServe(account),
  )
}

/**
 * The login a session's stored assignment names, if it is among `accounts`.
 * The model doesn't matter: a session stays on its login when its model changes
 * and routing gives no answer.
 */
export function assignedRoutingAccount<Account extends NativeAccountView>(
  assignment: StickyRouteAssignment | undefined,
  accounts: readonly Account[],
  mode: NativeAccountSnapshot['mode'],
  present: readonly NativeAccountView[] = accounts,
): Account | undefined {
  return (
    assignment &&
    accounts.find(
      (account) =>
        account.id === assignment.accountId &&
        (mode !== 'claustrum' ||
          stickyRouteMatchesIdentity(
            assignment,
            account.accountIdentity,
            present.map((row) => row.accountIdentity),
          )),
    )
  )
}

/** A pin holds a login only if the request can still offer it to routing. */
export function routingHasHeldAccount(
  assignment: StickyRouteAssignment | undefined,
  candidates: ReturnType<typeof routingCandidates>,
  mode: NativeAccountSnapshot['mode'],
  modelId?: string,
  affinityModelId = modelId,
) {
  return (
    assignment !== undefined &&
    stickyRouteMatchesAffinity(
      assignment,
      stickyRouteFamilyForModel(modelId),
      affinityModelId,
    ) &&
    Boolean(
      assignedRoutingAccount(assignment, candidates, mode)?.accountIdentity,
    )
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
        stickyRouteMatchesIdentity(
          assignment,
          account.accountIdentity,
          accounts.map((row) => row.accountIdentity),
        )),
  )?.credentialId
}

export function routingChoiceMatches(
  choice: Pick<RoutingChoice, 'account_id' | 'credential_id'>,
  account: RoutingSubject,
) {
  return (
    account.accountIdentity !== undefined &&
    sameAccount(account.accountIdentity, choice.account_id) &&
    (account.credentialId ?? 'local') === choice.credential_id
  )
}

/** The limit that routing's answer says every login is at. */
const atLimit = (kind: 'usage' | 'concurrent-request') =>
  `Every Claude account is at its ${kind} limit.`

/** Every login is used up; `reset` is the earliest one that Claude gave. */
const usedUpMessage = (reset: number, now: number) =>
  `${atLimit('usage')} ${describeEarliestReset(reset, now)}`

/** What a wait ran out on: every login busy, or every login used up. */
function capacityMessage(
  savedReset: boolean,
  manual: boolean,
  reset: number | undefined,
  now: number,
) {
  const next = manual
    ? 'Send the message again in a few minutes.'
    : savedReset
      ? 'Retrying when a saved reset is done.'
      : 'Retrying when a slot frees.'
  const reason = !savedReset
    ? atLimit('concurrent-request')
    : reset === undefined
      ? atLimit('usage')
      : usedUpMessage(reset, now)
  return `${reason} ${next}`
}

/** Fixed text avoids exposing router internals. */
export class RoutingRefusalError extends Error {
  readonly code: RoutingRefusal['refused']['code']
  /**
   * `no_answer`: a wait ended because routing stopped answering.
   * `selection_wait_ended`: the request's own time bound ended a wait for
   * routing to select an account.
   */
  readonly reason?: 'no_answer' | 'selection_wait_ended'
  readonly routingCode?: string
  /**
   * Routing's reason why no login is free. `saved_reset` means that all are used
   * up and that a saved limit reset is under way.
   */
  readonly capacityCause?: string
  readonly retryAfterSecs?: number
  readonly resetsAtMs?: number
  /** The earliest reset that Claude gave, for a refusal over used-up logins. */
  readonly limitResetsAtMs?: number
  readonly status: number

  constructor(
    refusal: RoutingRefusal['refused'] & { limitResetsAtMs?: number },
    now = Date.now(),
    manualCapacityRetry = false,
    reason?: RoutingRefusalError['reason'],
    selectionWaited = false,
  ) {
    // Thalamus recognises the two common-auth messages only as exact whole
    // messages, so they are passed on unchanged.
    super(
      reason === 'selection_wait_ended' ||
        (reason === 'no_answer' && selectionWaited)
        ? SELECTION_WAIT_ENDED_MESSAGE
        : refusal.code === 'account_selection_final'
          ? refusal.routingCode === 'auth_required'
            ? SIGN_IN_REQUIRED_MESSAGE
            : 'Shared routing refused an account for this request.'
          : refusal.code === 'concurrency_full'
            ? capacityMessage(
                refusal.reason === 'saved_reset',
                manualCapacityRetry,
                refusal.limitResetsAtMs,
                now,
              )
            : refusal.code === 'account_limit_exhausted' &&
                refusal.limitResetsAtMs !== undefined
              ? usedUpMessage(refusal.limitResetsAtMs, now)
              : 'Shared routing has no account for this request right now.',
    )
    this.name = 'RoutingRefusalError'
    this.code = refusal.code
    this.reason = reason
    this.routingCode = refusal.routingCode
    this.capacityCause = refusal.reason
    this.resetsAtMs = refusal.resetsAtMs
    this.limitResetsAtMs = refusal.limitResetsAtMs
    // An ended selection wait ends the turn: the user sends the message again
    // to keep waiting, so it must not invite an automatic host retry.
    this.status =
      refusal.code === 'account_selection_final' ||
      reason === 'selection_wait_ended'
        ? 403
        : 429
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
  // The timer keeps the process alive: without a screen, a waiting Pi has
  // nothing else to run and would exit before routing answers.
  do {
    const delay = Math.min(ms, 2_147_483_647)
    await sleep(delay, undefined, { signal })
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
  const ask = async (
    sessionId: string,
    modelId: string,
    candidates: readonly RoutingSubject[],
    {
      capacityWait,
      step,
      paidCredits,
      maxNoAnswerWaitMs,
      signal,
      warmCredentialId,
      onCapacityWait,
      waitsForSelection = false,
      refreshSelectionOffer,
      afterRefusal = false,
      earliestReset,
    }: Omit<RoutingAskOptions, 'requestId'>,
    form: AskForm,
  ): Promise<RoutingChoice | undefined> => {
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
    /** For an answer that every login is used up: the reset Claude gave. */
    const limitReset = (usedUp: boolean, now: number) => {
      const reset = usedUp ? earliestReset?.() : undefined
      return reset !== undefined && reset > now
        ? { limitResetsAtMs: reset }
        : {}
    }
    const capacityRefusal = (
      resetsAtMs: number | undefined,
      now: number,
      reason?: RoutingRefusalError['reason'],
    ) =>
      new RoutingRefusalError(
        {
          code: 'concurrency_full',
          reason: capacityCause,
          ...(resetsAtMs === undefined ? {} : { resetsAtMs }),
          ...limitReset(capacityCause === 'saved_reset', now),
        },
        now,
        stopWithinBudget || reason === 'no_answer',
        reason,
        selectionWaited,
      )
    let lastCapacityReset: number | undefined
    let noAnswerUntil: number | undefined
    let selectionAskAt: number | undefined
    // Set once routing has refused because every account was busy or used up.
    // From then on, silence no longer means a local choice.
    let capacityWaited = false
    let capacityCause: string | undefined
    let shownWait: { notice: RoutingWaitNotice; clear?: () => void } | undefined
    let endWaitReport: ReturnType<typeof startRoutingWait>
    const showWait = (notice: RoutingWaitNotice) => {
      if (shownWait && shownWait.notice === notice) return
      shownWait?.clear?.()
      shownWait = { notice, clear: onCapacityWait?.(notice) }
    }
    // Set once routing has said no account can be selected yet. From then on
    // this ask ends only with routing's choice, a refusal or cancellation.
    let selectionWaited = false
    const selectionWaitEnded = (now: number) =>
      new RoutingRefusalError(
        { code: 'account_selection_refused' },
        now,
        false,
        'selection_wait_ended',
      )
    const selectionBudgetExpired = (now: number) =>
      waitUntil !== undefined && now >= waitUntil
    const checkSelectionAskWindow = (now: number) => {
      if (selectionBudgetExpired(now) || !hasAskWindow(now))
        throw selectionWaitEnded(now)
    }
    const endNoAnswerWait = async (now: number, deadline: number) => {
      if (now < deadline) await clock.sleep(deadline - now, signal)
      signal?.throwIfAborted()
      throw capacityRefusal(lastCapacityReset, clock.now(), 'no_answer')
    }
    const refreshOfferWithinWait = async (now: number) => {
      if (!refreshSelectionOffer) return undefined
      const noAnswerFirst =
        noAnswerUntil !== undefined &&
        (waitUntil === undefined || noAnswerUntil < waitUntil)
      const deadline = noAnswerFirst ? noAnswerUntil : waitUntil
      if (deadline === undefined)
        return routingOffer(await raceWithSignal(signal, refreshSelectionOffer))
      const stopTimer = new AbortController()
      try {
        // A host can stall while rebuilding the offer, even after the
        // pause has ended. Do not let that read hold up the request.
        const offer = await raceWithSignal(signal, () =>
          Promise.race([
            refreshSelectionOffer(),
            clock.sleep(deadline - now, stopTimer.signal).then(() => {
              throw noAnswerFirst
                ? capacityRefusal(lastCapacityReset, clock.now(), 'no_answer')
                : selectionWaited
                  ? selectionWaitEnded(clock.now())
                  : capacityRefusal(lastCapacityReset, clock.now())
            }),
          ]),
        )
        return routingOffer(offer)
      } finally {
        stopTimer.abort()
      }
    }
    signal?.throwIfAborted()
    const question = {
      sessionId,
      provider: 'anthropic',
      modelId,
      deadlineMs: ROUTING_ASK_DEADLINE_MS,
      refusals: true,
      ...(step !== undefined && { step }),
      ...(paidCredits === true && { paidCredits: true }),
      ...routingOffer({ candidates, warmCredentialId }),
    }
    let requestId = form.requestId ?? crypto.randomUUID()
    let input: AskRoutingInput<RoutingCandidate, boolean> =
      form.mode === 'continue'
        ? { ...question, ...form }
        : {
            ...question,
            requestId,
            ...(waitsForSelection && { waitsForSelection: true }),
          }
    const reask = Symbol('changed routing offer')
    const waitFor = async (ms: number, { reason, cause }: RoutingPause) => {
      signal?.throwIfAborted()
      const now = clock.now()
      const sleepUntil = now + ms
      if (reason === 'no_answer' && maxNoAnswerWaitMs !== undefined)
        noAnswerUntil ??= (selectionAskAt ?? now) + maxNoAnswerWaitMs
      if (noAnswerUntil !== undefined && now >= noAnswerUntil)
        throw capacityRefusal(lastCapacityReset, now, 'no_answer')
      if (reason === 'selection') {
        // Routing answered, so silence before this does not count towards
        // the no-answer limit, and no capacity reset is known.
        selectionWaited = true
        noAnswerUntil = undefined
        lastCapacityReset = undefined
      } else if (reason === 'capacity') {
        lastCapacityReset = sleepUntil
        noAnswerUntil = undefined
        capacityWaited = true
        capacityCause = cause
      }
      if (
        (waitUntil !== undefined &&
          (now >= waitUntil || sleepUntil > waitUntil)) ||
        ((selectionWaited || stopWithinBudget) && !hasAskWindow(sleepUntil))
      )
        throw selectionWaited
          ? selectionWaitEnded(now)
          : capacityRefusal(lastCapacityReset, now)
      if (reason !== 'no_answer') {
        const savedReset = reason === 'capacity' && cause === 'saved_reset'
        showWait(
          savedReset
            ? 'saved_reset'
            : selectionWaited
              ? 'selection'
              : undefined,
        )
        if (savedReset)
          endWaitReport ??= startRoutingWait({
            sessionId,
            reason: 'account_limit',
            delayMs: ms,
            nextMs: sleepUntil,
            message: SAVED_RESET_WAIT_MESSAGE,
          })
      }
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
      )
        await endNoAnswerWait(wokeAt, noAnswerUntil)
      const checkAskWindow = (now: number) => {
        if (selectionWaited) checkSelectionAskWindow(now)
        else if (stopWithinBudget && !hasAskWindow(now))
          throw capacityRefusal(lastCapacityReset, now)
      }
      checkAskWindow(wokeAt)
      if (!selectionWaited && !afterRefusal) return
      const offer = await refreshOfferWithinWait(wokeAt)
      signal?.throwIfAborted()
      const askAt = clock.now()
      if (selectionWaited) selectionAskAt = askAt
      checkAskWindow(askAt)
      if (
        noAnswerUntil !== undefined &&
        askAt + ROUTING_ASK_WINDOW_MS > noAnswerUntil
      )
        await endNoAnswerWait(askAt, noAnswerUntil)
      if (
        offer &&
        (offer.warmCredentialId !== input.warmCredentialId ||
          offer.candidates.length !== input.candidates.length ||
          offer.candidates.some((login, index) => {
            const previous = input.candidates[index]
            return (
              login.accountId !== previous?.accountId ||
              login.credentialId !== previous.credentialId
            )
          }))
      ) {
        // The retry helper would resend the original offer after the sleep.
        // Restart with a new request id so routing uses the updated offer.
        requestId = crypto.randomUUID()
        input = { ...input, ...offer, requestId }
        throw reask
      }
    }
    const sleep = (
      ms: number,
      _signal: AbortSignal | undefined,
      pause: RoutingPause,
    ) => waitFor(ms, pause)
    let result: Awaited<ReturnType<typeof askRoutingUntilCapacity>>
    let answered = false
    try {
      for (;;) {
        try {
          result = await askRoutingUntilCapacity(input, {
            signal,
            now: clock.now,
            sleep,
          })
          if (result || (!selectionWaited && !capacityWaited)) break
          // Silence does not give the plugin permission to pick a login
          // once routing has started a wait for one.
          await waitFor(SELECTION_SILENCE_RETRY_MS, { reason: 'no_answer' })
        } catch (error) {
          if (error !== reask) throw error
        }
      }
      answered = !!result && !('refused' in result)
    } finally {
      shownWait?.clear?.()
      endWaitReport?.(
        signal?.aborted ? 'cancelled' : answered ? 'resumed' : 'abandoned',
      )
    }
    signal?.throwIfAborted()
    const now = clock.now()
    if (selectionWaited && selectionBudgetExpired(now))
      throw selectionWaitEnded(now)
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
    if ('refused' in result)
      throw new RoutingRefusalError(
        {
          ...result.refused,
          ...limitReset(
            result.refused.code === 'account_limit_exhausted' ||
              result.refused.reason === 'saved_reset',
            now,
          ),
        },
        now,
      )
    const choice: RoutingChoice = {
      account_id: result.candidate.accountId,
      credential_id: result.candidate.credentialId,
      question: { requestId, modelId },
      ...(paidCredits === true &&
        result.paidCredits === true && {
          paidCredits: true,
        }),
      ...(capacityWaited ? { endedWait: true as const } : {}),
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
    accountFor(
      sessionId: string,
      modelId: string,
      candidates: readonly RoutingSubject[],
      options: RoutingAskOptions,
    ): Promise<RoutingChoice | undefined> {
      return ask(sessionId, modelId, candidates, options, {
        requestId: options.requestId,
      })
    },
    /**
     * Ask routing whether the session should leave a login that a 429 proved
     * exhausted. Offer the failed login among the candidates so routing can
     * advise holding on it. Every call is a new question, so it gets its own
     * request id and names the question behind the failed send in `after`.
     * Outcomes match `accountFor`.
     */
    continueAfterLimit(
      sessionId: string,
      modelId: string,
      candidates: readonly RoutingSubject[],
      exhausted: ContinueExhausted,
      // A continue ask comes from a run that already holds an account.
      options: Omit<
        RoutingAskOptions,
        'requestId' | 'waitsForSelection' | 'afterRefusal'
      >,
    ): Promise<RoutingChoice | undefined> {
      const {
        accountIdentity,
        credentialId,
        observedAtMs,
        startedAtMs,
        after,
        limitWindow,
        pool,
        resetsAtMs,
        retryAfterS,
      } = exhausted
      return ask(
        sessionId,
        modelId,
        candidates,
        { ...options, waitsForSelection: false, afterRefusal: true },
        {
          mode: 'continue',
          requestId: crypto.randomUUID(),
          ...(after !== undefined && { after }),
          exhausted: {
            accountId: accountIdentity,
            credentialId: credentialId ?? 'local',
            // Routing accepts only a whole positive millisecond time.
            observedAtMs: Math.floor(observedAtMs ?? clock.now()),
            ...(startedAtMs !== undefined && {
              startedAtMs: Math.floor(startedAtMs),
            }),
            limitWindow,
            ...(pool !== undefined && { pool }),
            ...(resetsAtMs !== undefined && { resetsAtMs }),
            ...(retryAfterS !== undefined && { retryAfterS }),
          },
        },
      )
    },
    report(
      sessionId: string,
      subject: RoutingSubject,
      headers: Headers,
      status: number,
      modelId?: string,
      served = status < 400,
      upstreamHttp429 = true,
      send?: RoutingReportSend,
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
        send,
      )
    },
  }
}
