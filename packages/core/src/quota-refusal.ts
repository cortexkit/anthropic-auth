import type { quotaRefusalTiming } from './accounts.ts'
import { clampHostRetryMs, markResetWaitResponse } from './host-retry.ts'

const details = new WeakMap<
  Response,
  {
    reason: string
    timing: ReturnType<typeof quotaRefusalTiming>
    providerLimitNames?: readonly string[]
  }
>()

export const quotaRefusalDetails = (response: Response) => details.get(response)

// Whole minutes only: a capped wait can be a few seconds short of a minute boundary.
function retryMinutes(seconds: number) {
  const minutes = Math.max(1, Math.ceil(seconds / 60))
  return minutes === 1 ? '1 minute' : `${minutes} minutes`
}

function formatReset(resetAt: number, now: number) {
  const remaining = Math.max(0, resetAt - now)
  return {
    time: new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'UTC',
      hour12: false,
    }).format(resetAt),
    duration:
      remaining >= 3_600_000
        ? `${Math.ceil(remaining / 3_600_000)} h`
        : `${Math.ceil(remaining / 60_000)} min`,
  }
}

/** The sentence a refusal uses to say when the first login has room again. */
export function describeEarliestReset(resetAt: number, now: number) {
  const { time, duration } = formatReset(resetAt, now)
  return `The earliest reset is ${time} UTC (in ${duration}).`
}

/** For a refusal beside used-up logins that can't name the earliest reset. */
export const UNREAD_ACCOUNT_NOTE =
  'The usage of another account could not be read, so it is not known when that one can serve.'

const UNCHECKED_ACCOUNT =
  'The usage of a Claude account could not be checked, so it cannot serve this request yet.'

/** For a refusal about another login's sign-in: why the rest can't serve either. */
export function describeUsedUpAccounts(
  exhausted: readonly { resetAt?: number; limitName: string }[],
  unreadAccount = false,
  now = Date.now(),
): string | undefined {
  const [first] = [...exhausted].sort(
    (a, b) => (a.resetAt ?? Infinity) - (b.resetAt ?? Infinity),
  )
  if (!first) return undefined
  if (unreadAccount)
    return `No other Claude account can serve this request now: the ${first.limitName} limit is used up on one, and the usage of another could not be read.`
  const used = `No other Claude account has room for this request: the ${first.limitName} limit is used up`
  if (first.resetAt === undefined) return `${used}.`
  const { time, duration } = formatReset(first.resetAt, now)
  return `${used}, and the earliest reset is ${time} UTC (in ${duration}).`
}

export function createQuotaRefusalResponse(
  reason: string,
  timing: ReturnType<typeof quotaRefusalTiming>,
  now = Date.now(),
  options: {
    retry?: 'automatic' | 'manual'
    providerLimitNames?: readonly string[]
    /**
     * Only the login that started a cut reply is used up, and another one can
     * take the message when the person sends it again. For manual retries.
     */
    anotherLoginIsFree?: boolean
  } = {},
): Response {
  const resetWaitMs =
    options.retry !== 'manual' ? timing.resetWaitMs : undefined
  timing = {
    ...timing,
    retryAfterSeconds:
      resetWaitMs !== undefined
        ? resetWaitMs / 1000
        : timing.retryAfterSeconds === undefined
          ? undefined
          : clampHostRetryMs(timing.retryAfterSeconds * 1000) / 1000,
  }
  const shownReset = timing.unread ? undefined : timing.resetAt
  const reset =
    shownReset === undefined
      ? 'Reset time is unknown.'
      : `Reset at ${new Intl.DateTimeFormat('en-US', {
          month: 'long',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          timeZoneName: 'short',
          timeZone: 'UTC',
        }).format(shownReset)}.`
  const seconds = timing.retryAfterSeconds
  const retry =
    seconds === undefined || (timing.unread && resetWaitMs !== undefined)
      ? ''
      : ` Retry in ${Math.floor(seconds / 60)}m ${seconds % 60}s.`
  const { time: resetTime, duration } =
    shownReset === undefined
      ? { time: undefined, duration: undefined }
      : formatReset(shownReset, now)
  const providerLimits = [...new Set(options.providerLimitNames)]
  const room = timing.limitName
    ? providerLimits.includes(timing.limitName)
      ? 'No Claude account has room for this request. '
      : `No Claude account has room for this request (${timing.limitName} limit or your quota floor). `
    : ''
  const manualAction = resetTime
    ? `The earliest reset is ${resetTime} UTC (in ${duration}). Send the message again after ${resetTime} UTC.`
    : 'Reset time is unknown. Check account availability before sending the message again.'
  const manual = options.retry === 'manual' || seconds === undefined
  // Whether an account has room is unknown here, so the text doesn't deny it.
  const unchecked = timing.unread && !timing.unread.besideUsedUp
  const message = unchecked
    ? manual
      ? `${UNCHECKED_ACCOUNT} This turn has stopped. Send the message again later. ${reason}`
      : `${UNCHECKED_ACCOUNT} Checking again in ${retryMinutes(seconds)}. ${reason}`
    : manual
      ? options.anotherLoginIsFree
        ? `The Claude login that started this reply has no room to finish it${timing.limitName ? ` (${timing.limitName} limit)` : ''}. This turn has stopped. ${resetTime ? `That login resets at ${resetTime} UTC (in ${duration}). ` : ''}Send the message again to continue on another login. ${reason}`
        : `${room}This turn has stopped. ${manualAction} ${reason}`
      : resetWaitMs !== undefined && resetTime
        ? `${room}The earliest reset is ${resetTime} UTC (in ${duration}). Waiting until the reset before retrying. ${reason}`
        : timing.limitName && resetTime
          ? `${room}The earliest reset is ${resetTime} UTC (in ${duration}). Retrying every ${retryMinutes(seconds)}. ${reason}`
          : `${reason}${retry} ${reset}`
  const providerNote = providerLimits.length
    ? ` Provider limits on other accounts (quota settings cannot raise these): ${providerLimits.join(', ')}.`
    : ''
  const response = new Response(
    JSON.stringify({
      type: 'error',
      error: {
        type:
          timing.retryAfterSeconds === undefined
            ? 'FAILED_PRECONDITION'
            : 'rate_limit_error',
        message: message + providerNote,
      },
    }),
    {
      status: timing.retryAfterSeconds === undefined ? 412 : 429,
      headers: {
        'content-type': 'application/json',
        ...(timing.retryAfterSeconds === undefined
          ? {}
          : { 'retry-after': String(timing.retryAfterSeconds) }),
      },
    },
  )
  details.set(response, {
    reason,
    timing,
    providerLimitNames: options.providerLimitNames,
  })
  return resetWaitMs === undefined
    ? response
    : markResetWaitResponse(response, resetWaitMs)
}
