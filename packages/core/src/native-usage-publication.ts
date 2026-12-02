import { types } from 'node:util'
import { logger } from './logger.ts'
import { transientNetworkErrorCode } from './network-errors.ts'

/**
 * Custody, ownership and integrity refusals need an ERROR diagnostic; ordinary
 * storage failures need a WARN. Neither may revoke an already-served reply.
 * The error classes are not public runtime exports, so match name and code.
 */
export function usagePublicationRefusalIsFatal(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'NativeCustodyError') return true
  if (error.name !== 'NativeRuntimeError') return false
  const code: unknown = Reflect.get(error, 'code')
  return (
    code === 'publication-refused' ||
    code === 'unsafe-runtime' ||
    code === 'invalid-runtime'
  )
}

const names = new Set([
  'Error',
  'TypeError',
  'AbortError',
  'NativeCustodyError',
  'NativeRuntimeError',
  'NativeAccountReadError',
  'LockContentionError',
])
const codes = new Set([
  'closed',
  'not-enrolled',
  'invalid-token',
  'unavailable',
  'vault-unreachable',
  'identity-changed',
  'identity-unasserted',
  'insufficient-validity',
  'invalid-material',
  'not-active',
  'route-unavailable',
  'route-declined',
  'no-receipt',
  'unsafe-file',
  'invalid-state',
  'wrong-consumer',
  'roster-busy',
  'host-slot-login',
  'host-slot-placeholder',
  'placeholder-refresh',
  'invalid-order',
  'publication-refused',
  'unsafe-runtime',
  'invalid-runtime',
  'runtime-io',
  'runtime-busy',
  'runtime-conflict',
  'EIO',
  'ENOENT',
  'EACCES',
  'EPERM',
  'ENOSPC',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
])

/** Return only allowlisted classes and codes, never the exception text. */
export function classifySafeErrorForLog(error: unknown) {
  let name = 'unknown'
  let code = 'unknown'
  try {
    if (error instanceof Error && names.has(error.name)) name = error.name
    if (!error || typeof error !== 'object' || types.isProxy(error))
      return { name, code }
    const field = (key: string) =>
      Object.getOwnPropertyDescriptor(error, key)?.value
    const value = field('code')
    if (typeof value === 'string' && codes.has(value)) code = value
    else {
      const status = field('status')
      if (
        typeof status === 'number' &&
        Number.isInteger(status) &&
        status >= 100 &&
        status <= 599
      )
        code = `HTTP_${status}`
      else {
        code =
          transientNetworkErrorCode({
            code: value,
            message: field('message'),
          }) ?? 'unknown'
      }
    }
  } catch {
    // Arbitrary thrown objects may have hostile getters; omit them entirely.
  }
  return { name, code }
}

const reportedBusy = new WeakSet<object>()

/** A shared vault write can fail many callers; report the wait only once. */
export function reportUsageLockTimeout(error: Error, first: boolean): void {
  reportedBusy.add(error)
  if (first)
    logger.warn(
      'quota',
      'Account usage publication unavailable: waiting for the account file lock',
      classifySafeErrorForLog(error),
    )
}

export function usageLockTimeoutReported(error: unknown): boolean {
  return typeof error === 'object' && error !== null && reportedBusy.has(error)
}

function logPublicationFailure(channel: string, error: unknown): void {
  if (usageLockTimeoutReported(error)) return
  let level: 'error' | 'warn' = 'warn'
  try {
    if (usagePublicationRefusalIsFatal(error)) level = 'error'
  } catch {
    // An arbitrary thrown object may have getters that throw. Do not inspect
    // it further or let diagnostic extraction reject the detached task.
  }
  const classification = classifySafeErrorForLog(error)
  logger[level](
    channel,
    classification.code === 'runtime-busy'
      ? 'Account usage publication unavailable: waiting for the account file lock'
      : 'Account usage publication unavailable',
    classification,
  )
}

// Bookkeeping must not hold shutdown behind another process's 10–15s lease.
// Only lock acquisition is cancelled; acquired writes and accepted store queues drain.
const ADVISORY_SHUTDOWN_GRACE_MS = 1_000

/** A retiring lease may stop waiting, but cannot cancel a shared runtime's writes. */
export async function waitForNativeUsageDrain(
  work: Promise<unknown>,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ADVISORY_SHUTDOWN_GRACE_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Own advisory writes; only terminal close may cancel pending lock acquisition. */
export function createNativeUsagePublisher(channel: string) {
  const pending = new Set<Promise<void>>()
  const shutdown = new AbortController()
  let draining: Promise<void> | undefined
  let dropped = 0
  const observe = (write: Promise<unknown>): Promise<void> => {
    const work = write.then(
      () => {},
      (error: unknown) => {
        if (shutdown.signal.aborted && error === shutdown.signal.reason)
          dropped++
        else logPublicationFailure(channel, error)
      },
    )
    pending.add(work)
    void work.then(
      () => pending.delete(work),
      () => pending.delete(work),
    )
    return work
  }
  const drain = async (): Promise<void> => {
    while (pending.size) await Promise.allSettled([...pending])
  }
  return {
    signal: shutdown.signal,
    hasPending: () => pending.size > 0 || dropped > 0,
    countDropped(count: number) {
      dropped += count
    },
    // Header writes start at receipt; disposal, not attempt end, joins them.
    observe,
    publish(write: (signal: AbortSignal) => Promise<unknown>): void {
      // A new event-loop turn gives the host its response before bookkeeping
      // starts, including when the writer does synchronous work before await.
      void observe(
        new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() =>
          write(shutdown.signal),
        ),
      )
    },
    drain,
    close(): Promise<void> {
      if (draining) return draining
      draining = (async () => {
        const timer = setTimeout(
          () => shutdown.abort(),
          ADVISORY_SHUTDOWN_GRACE_MS,
        )
        try {
          await drain()
        } finally {
          clearTimeout(timer)
          if (dropped) {
            logger.debug(
              channel,
              'Account usage publications dropped at shutdown',
              { count: dropped },
            )
            dropped = 0
          }
        }
      })().finally(() => {
        draining = undefined
      })
      return draining
    },
  }
}
