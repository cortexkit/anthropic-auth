import { logger } from './logger.ts'
import {
  applyNativeMetadataPatch,
  type NativeAccountMetadataPatch,
} from './native-account-view.ts'
import type { NativeCustodyReceipt } from './native-custody.ts'
import {
  type NativeRuntimeEntry,
  NativeRuntimeError,
} from './native-runtime.ts'
import { reportUsageLockTimeout } from './native-usage-publication.ts'

const PENDING_LIMIT = 256
const RETRY_DELAYS = [2_000, 8_000, 30_000] as const

type Caller = {
  complete(kept: boolean): void
  fail(error: unknown): void
}

type Pending = {
  receipt: NativeCustodyReceipt
  patch: NativeAccountMetadataPatch
  caller?: Caller
}

type Writing = {
  receipt: NativeCustodyReceipt
  cancel: AbortController
  locked: boolean
  taken?: Pending[]
}

type Batch = {
  login: string
  pending: Pending[]
  writing?: Writing
  retry?: ReturnType<typeof setTimeout>
  timeouts: number
  overflow: number
}

export function createNativeVaultUsage(options: {
  sameAuthority(a: NativeCustodyReceipt, b: NativeCustodyReceipt): boolean
  write(
    receipt: NativeCustodyReceipt,
    apply: (old: NativeRuntimeEntry) => NativeRuntimeEntry,
    onSuperseded: () => 'skip' | 'keep',
    signal: AbortSignal,
    onLocked: () => void,
  ): Promise<boolean>
  recencyOnly(patch: NativeAccountMetadataPatch): boolean
  track(work: (shutdown: AbortSignal) => Promise<void>): Promise<void>
  dropped(count: number): void
  setTimeout?: typeof globalThis.setTimeout
  clearTimeout?: typeof globalThis.clearTimeout
}) {
  const batches = new Map<string, Batch>()
  const schedule = options.setTimeout ?? setTimeout
  const clear = options.clearTimeout ?? clearTimeout
  let closed = false

  function reportOverflow(batch: Batch) {
    if (!batch.overflow) return
    logger.debug('quota', 'Account usage publications dropped at queue limit', {
      count: batch.overflow,
    })
    batch.overflow = 0
  }

  function discard(batch: Batch) {
    reportOverflow(batch)
    options.dropped(batch.pending.length)
    for (const item of batch.pending) item.caller?.complete(false)
    batch.pending = []
  }

  function leading(batch: Batch, receipt: NativeCustodyReceipt) {
    const end = batch.pending.findIndex(
      (item) => !options.sameAuthority(receipt, item.receipt),
    )
    return end < 0 ? batch.pending.length : end
  }

  function limitPending(batch: Batch) {
    while (batch.pending.length > PENDING_LIMIT) {
      // Recency merges by maximum, and only within the same receipt authority.
      const superseded = batch.pending.findIndex((item, index, pending) => {
        const lastUsed = item.patch.lastUsed
        return (
          lastUsed !== undefined &&
          options.recencyOnly(item.patch) &&
          pending.some(
            (later, i) =>
              i > index &&
              (later.patch.lastUsed ?? -1) >= lastUsed &&
              options.sameAuthority(item.receipt, later.receipt),
          )
        )
      })
      const advisory =
        superseded >= 0
          ? superseded
          : batch.pending.findIndex(
              ({ patch }) =>
                patch.quota === undefined &&
                patch.lastQuotaRefreshError === undefined &&
                patch.quotaErrorClearedAt === undefined &&
                patch.quotaErrorGeneration === undefined,
            )
      const [dropped] = batch.pending.splice(Math.max(0, advisory), 1)
      dropped?.caller?.complete(false)
      batch.overflow++
    }
  }

  function run(key: string, batch: Batch) {
    if (closed || batch.writing || batch.retry !== undefined) return
    const first = batch.pending[0]
    if (!first) {
      batches.delete(key)
      return
    }
    const writing: Writing = {
      receipt: first.receipt,
      cancel: new AbortController(),
      locked: false,
    }
    batch.writing = writing
    const empty = new NativeRuntimeError('publication-refused')
    const take = () => {
      reportOverflow(batch)
      writing.taken ??= batch.pending.splice(0, leading(batch, writing.receipt))
      return writing.taken
    }

    void options.track(async (shutdown) => {
      try {
        const kept = await options.write(
          writing.receipt,
          (old) => {
            const carried = take()
            if (!carried.length) throw empty
            // Some saved quota fields share a clock, and equal-time errors
            // use arrival order. Apply each patch instead of merging them.
            return carried.reduce(
              (entry, item) => applyNativeMetadataPatch(entry, item.patch),
              old,
            )
          },
          () => {
            // Usage belongs to the account, so a newer credential version
            // doesn't end it. Only the time of last use isn't worth a write.
            const carried =
              writing.taken ??
              batch.pending.slice(0, leading(batch, writing.receipt))
            if (!carried.every((item) => options.recencyOnly(item.patch)))
              return 'keep'
            take()
            return 'skip'
          },
          AbortSignal.any([writing.cancel.signal, shutdown]),
          () => {
            writing.locked = true
          },
        )
        for (const item of take()) item.caller?.complete(kept)
        batch.timeouts = 0
      } catch (error) {
        // A new caller can arrive after the last waiter cancelled this attempt.
        // Leave that caller's patch in place for a fresh attempt.
        if (
          error === empty ||
          (writing.cancel.signal.aborted && !writing.locked)
        )
          return

        const carried = take()
        if (shutdown.aborted && error === shutdown.reason) {
          options.dropped(carried.filter((item) => !item.caller).length)
        }
        for (const item of carried) item.caller?.fail(error)
        if (
          error instanceof NativeRuntimeError &&
          error.code === 'runtime-busy'
        ) {
          reportUsageLockTimeout(error, batch.timeouts === 0)
          if (closed) options.dropped(carried.length)
          else {
            for (const item of carried) item.caller = undefined
            batch.pending = [...carried, ...batch.pending]
            limitPending(batch)
            const delay = RETRY_DELAYS[batch.timeouts] ?? 30_000
            batch.timeouts = Math.min(batch.timeouts + 1, RETRY_DELAYS.length)
            batch.retry = schedule(() => {
              batch.retry = undefined
              run(key, batch)
            }, delay)
            batch.retry.unref?.()
          }
        } else batch.timeouts = 0
      } finally {
        batch.writing = undefined
        if (closed) {
          discard(batch)
          batches.delete(key)
        } else run(key, batch)
      }
    })
  }

  const unsaved = () =>
    [...batches.values()].flatMap((batch) =>
      [...(batch.writing?.taken ?? []), ...batch.pending].map((item) => ({
        login: batch.login,
        item,
      })),
    )

  return {
    /**
     * Holds what is not saved yet. Take it before reading the runtime file: a
     * failed check that is saved after that read would otherwise be missing
     * from the file's older content and from the queue. The returned function
     * gives a login's last failed check, of any version, from what was held
     * and what has been queued since.
     */
    holdQuotaFailures() {
      const held = unsaved()
      return (
        login: string,
        isCurrent: (receipt: NativeCustodyReceipt) => boolean,
      ) => {
        let error: NativeAccountMetadataPatch['lastQuotaRefreshError']
        let clearedAt = -1
        for (const { login: owner, item } of [...held, ...unsaved()]) {
          if (owner !== login || !isCurrent(item.receipt)) continue
          const next = item.patch.lastQuotaRefreshError
          if (next && (!error || next.checkedAt >= error.checkedAt))
            error = next
          clearedAt = Math.max(clearedAt, item.patch.quotaErrorClearedAt ?? -1)
        }
        return error && error.checkedAt > clearedAt
          ? structuredClone(error)
          : undefined
      }
    },
    enqueue(
      login: string,
      receipt: NativeCustodyReceipt,
      patch: NativeAccountMetadataPatch,
      signal: AbortSignal,
    ): Promise<boolean> {
      if (closed) return Promise.resolve(false)
      if (signal.aborted) return Promise.reject(signal.reason)
      const key = JSON.stringify([login, receipt.recordVersion])
      let batch = batches.get(key)
      if (!batch) {
        batch = { login, pending: [], timeouts: 0, overflow: 0 }
        batches.set(key, batch)
      }
      const owner = batch
      const { promise, resolve, reject } = Promise.withResolvers<boolean>()
      const item: Pending = { receipt, patch }
      const onAbort = () => {
        const index = owner.pending.indexOf(item)
        if (index < 0) return
        const writing = owner.writing
        if (
          writing?.locked &&
          !writing.taken &&
          index < leading(owner, writing.receipt)
        )
          return
        owner.pending.splice(index, 1)
        item.caller?.fail(signal.reason)
        if (writing && !writing.locked && !leading(owner, writing.receipt))
          writing.cancel.abort()
      }
      item.caller = {
        complete(kept) {
          signal.removeEventListener('abort', onAbort)
          resolve(kept)
        },
        fail(error) {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      }
      signal.addEventListener('abort', onAbort, { once: true })
      batch.pending.push(item)
      if (batch.pending.length > PENDING_LIMIT) {
        limitPending(batch)
        const writing = batch.writing
        if (writing && !writing.locked && !leading(batch, writing.receipt))
          writing.cancel.abort()
      }
      run(key, batch)
      return promise
    },
    close() {
      closed = true
      for (const [key, batch] of batches) {
        if (batch.retry !== undefined) clear(batch.retry)
        if (!batch.writing) {
          discard(batch)
          batches.delete(key)
        }
      }
    },
  }
}
