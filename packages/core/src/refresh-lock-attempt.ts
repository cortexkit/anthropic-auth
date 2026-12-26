import {
  acquireRefreshFileLock,
  isChangingLockRecord,
  type RefreshFileLock,
} from '@cortexkit/common-auth/fs'

/** One lock's acquisition attempts. The caller owns the wait and its budget. */
export function refreshLockAttempt(
  options: Parameters<typeof acquireRefreshFileLock>[0] & { name: string },
) {
  let firstChanging: { error: unknown } | undefined
  return {
    // undefined means the record may be changing; it is not a lock refusal.
    async acquire(): Promise<RefreshFileLock | null | undefined> {
      try {
        const lock = await acquireRefreshFileLock(options)
        // A lease or a normal refusal ends this run of changing-record errors.
        firstChanging = undefined
        return lock
      } catch (error) {
        if (!isChangingLockRecord(error, options.path, options.name))
          throw error
        firstChanging ??= { error }
        return undefined
      }
    },
    throwIfChanging(): void {
      if (firstChanging) throw firstChanging.error
    },
  }
}
