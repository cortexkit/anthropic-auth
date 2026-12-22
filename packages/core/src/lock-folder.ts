import { PrivateFileError } from '@cortexkit/common-auth/fs'

/**
 * True when common-auth refused a lock because other users can change the
 * folder it belongs in, or because the drive cannot restrict access. Only
 * Windows makes this check. A folder that merely could not be read
 * (`io-error`) may still be private, so it does not count.
 */
export function isLockFolderRefusal(error: unknown): boolean {
  return (
    error instanceof PrivateFileError &&
    error.stage === 'safe-parent' &&
    error.code === 'ERR_PRIVATE_FILES_SECURITY' &&
    error.reason !== 'io-error'
  )
}
