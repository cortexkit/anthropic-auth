import * as lockFs from '@cortexkit/common-auth/fs'

export function changingLockError(path: string, name: string) {
  return new lockFs.PrivateFileError(lockFs.lockPathFor(path, name), 'read', {
    reason: 'io-error',
    win32Code: 5,
  })
}

export function sharingViolationLockError(path: string, name: string) {
  return new lockFs.PrivateFileError(lockFs.lockPathFor(path, name), 'read', {
    reason: 'io-error',
    win32Code: 32,
    code: 'ERR_PRIVATE_FILES_SECURITY',
  })
}

export function lockPermissionError(path: string, name: string) {
  return new lockFs.PrivateFileError(lockFs.lockPathFor(path, name), 'verify', {
    reason: 'extra-ace',
    code: 'ERR_PRIVATE_FILES_SECURITY',
  })
}
