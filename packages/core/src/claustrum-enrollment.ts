import { constants as fsConstants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
} from 'node:path'
import type { EnrollmentTokenFile } from '@cortexkit/claustrum-client'
import {
  ClaustrumConsumerError,
  type ClaustrumEnrollmentResetResult as CommonAuthEnrollmentResetResult,
  resetClaustrumEnrollmentState as resetCommonAuthEnrollmentState,
} from '@cortexkit/common-auth/claustrum'
import { parseJsonRedacted } from './json.js'
import { isLockFolderRefusal } from './lock-folder.ts'
import { logger } from './logger.ts'
import {
  isSafeWindowsParent,
  type OwnerOnlyOptions,
  readWindowsOwnerOnly,
} from './owner-only.ts'
import { anthropicAuthStateRoot } from './state-layout-paths.ts'

export const CLAUSTRUM_OPENCODE_ENROLLMENT_NAME = 'anthropic-auth-opencode'
export const CLAUSTRUM_PI_ENROLLMENT_NAME = 'anthropic-auth-pi'
const ENROLLMENT_SCHEMA = 1
const ENROLLMENT_FILE_MAX_BYTES = 16 * 1024
const TOKEN_RE = /^[0-9a-f]{64}$/

interface PendingEnrollmentState {
  version: 1
  phase: 'pending'
  proposedName: string
  requestSecret: string
  requestId?: string
  createdAt: number
  updatedAt: number
}

interface ApprovedEnrollmentState {
  version: 1
  phase: 'approved'
  proposedName: string
  approvedName?: string
  tokenGeneration: number
  updatedAt: number
}

interface TerminalEnrollmentState {
  version: 1
  phase: 'denied' | 'blocked'
  proposedName: string
  errorCode?: string
  updatedAt: number
}

type EnrollmentState =
  PendingEnrollmentState | ApprovedEnrollmentState | TerminalEnrollmentState

export type ClaustrumEnrollmentStatus =
  | { state: 'idle' }
  | {
      state: 'pending'
      proposedName: string
      requestId?: string
      retryCode?: string
    }
  | {
      state: 'approved'
      proposedName: string
      approvedName?: string
      tokenGeneration: number
    }
  | { state: 'denied'; proposedName: string }
  | { state: 'blocked'; proposedName: string; code: string }
  | { state: 'unavailable'; proposedName: string; code: string }
  | { state: 'busy' }

export interface ClaustrumEnrollmentPaths {
  statePath: string
  tokenPath: string
}

export function getClaustrumEnrollmentPaths(
  tokenPath: string,
): ClaustrumEnrollmentPaths {
  const extension = extname(tokenPath) || '.json'
  const stem = basename(tokenPath, extname(tokenPath))
  return {
    statePath: join(dirname(tokenPath), `${stem}-state${extension}`),
    tokenPath,
  }
}

/** Resolve the independently enrolled host's owner-only token and state paths. */
export function getHostClaustrumEnrollmentPaths(
  host: 'opencode' | 'pi',
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): ClaustrumEnrollmentPaths {
  const configured =
    env[
      `${host.toUpperCase()}_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE`
    ]?.trim()
  const tokenPath = configured
    ? isAbsolute(configured)
      ? configured
      : resolve(cwd, configured)
    : join(
        anthropicAuthStateRoot({
          xdgStateHome: env.XDG_STATE_HOME,
          home: homedir(),
          acceptRelative: true,
        }),
        `${host}-enrollment.json`,
      )
  return getClaustrumEnrollmentPaths(tokenPath)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function validGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function decodeEnrollmentState(value: unknown): EnrollmentState {
  if (
    !isRecord(value) ||
    value.version !== ENROLLMENT_SCHEMA ||
    typeof value.proposedName !== 'string' ||
    value.proposedName.length === 0
  ) {
    throw new Error('invalid Claustrum enrollment state')
  }
  if (value.phase === 'pending') {
    if (
      !TOKEN_RE.test(String(value.requestSecret ?? '')) ||
      (value.requestId !== undefined &&
        (typeof value.requestId !== 'string' ||
          value.requestId.length === 0)) ||
      !validTimestamp(value.createdAt) ||
      !validTimestamp(value.updatedAt)
    ) {
      throw new Error('invalid Claustrum enrollment state')
    }
    return {
      version: 1,
      phase: 'pending',
      proposedName: value.proposedName,
      requestSecret: value.requestSecret as string,
      ...(value.requestId !== undefined && {
        requestId: value.requestId as string,
      }),
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
    }
  }
  if (value.phase === 'approved') {
    if (
      (value.approvedName !== undefined &&
        (typeof value.approvedName !== 'string' ||
          value.approvedName.length === 0)) ||
      !validGeneration(value.tokenGeneration) ||
      !validTimestamp(value.updatedAt)
    ) {
      throw new Error('invalid Claustrum enrollment state')
    }
    return {
      version: 1,
      phase: 'approved',
      proposedName: value.proposedName,
      ...(value.approvedName !== undefined && {
        approvedName: value.approvedName as string,
      }),
      tokenGeneration: value.tokenGeneration,
      updatedAt: value.updatedAt,
    }
  }
  if (value.phase === 'denied' || value.phase === 'blocked') {
    if (
      (value.errorCode !== undefined && typeof value.errorCode !== 'string') ||
      !validTimestamp(value.updatedAt)
    ) {
      throw new Error('invalid Claustrum enrollment state')
    }
    return {
      version: 1,
      phase: value.phase,
      proposedName: value.proposedName,
      ...(value.errorCode !== undefined && {
        errorCode: value.errorCode as string,
      }),
      updatedAt: value.updatedAt,
    }
  }
  throw new Error('invalid Claustrum enrollment state')
}

function decodeTokenFile(value: unknown): EnrollmentTokenFile {
  if (
    !isRecord(value) ||
    !TOKEN_RE.test(String(value.token ?? '')) ||
    !validGeneration(value.token_generation)
  ) {
    throw new Error('invalid Claustrum enrollment token file')
  }
  return {
    token: value.token as string,
    token_generation: value.token_generation,
  }
}

function validateReadableSecretFile(metadata: {
  isFile(): boolean
  mode: number
  uid: number
}): void {
  if (!metadata.isFile()) {
    throw new Error('Claustrum enrollment file must be a regular file')
  }
  if ((metadata.mode & 0o077) !== 0) {
    throw new Error('Claustrum enrollment file must be owner-only')
  }
  const expectedUid = process.getuid?.()
  if (expectedUid !== undefined && metadata.uid !== expectedUid) {
    throw new Error(
      'Claustrum enrollment file must be owned by the current user',
    )
  }
}

async function readBoundedJson(
  path: string,
  ownership: OwnerOnlyOptions = {},
): Promise<unknown | undefined> {
  let descriptor: Awaited<ReturnType<typeof open>> | undefined
  try {
    const bytes = await readWindowsOwnerOnly(path, ownership)
    if (bytes !== undefined) {
      if (bytes.length > ENROLLMENT_FILE_MAX_BYTES)
        throw new Error('Claustrum enrollment file is too large')
      return parseJsonRedacted(bytes.toString('utf8'))
    }
    descriptor = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('Claustrum enrollment file could not be opened safely')
  }
  try {
    validateReadableSecretFile(await descriptor.stat())
    const source = Buffer.alloc(ENROLLMENT_FILE_MAX_BYTES + 1)
    const { bytesRead } = await descriptor.read(source, 0, source.byteLength, 0)
    if (bytesRead > ENROLLMENT_FILE_MAX_BYTES) {
      throw new Error('Claustrum enrollment file is too large')
    }
    return parseJsonRedacted(source.subarray(0, bytesRead).toString('utf8'))
  } finally {
    await descriptor.close()
  }
}

export async function refuseWritableAncestor(
  parent: string,
  ownership: OwnerOnlyOptions = {},
  metadataAt: (path: string) => Promise<{ mode: number } | undefined> = (
    path,
  ) => stat(path),
): Promise<void> {
  const safe = await isSafeWindowsParent(parent, ownership)
  if (safe === true) return
  if (safe === false)
    throw new Error('Claustrum enrollment path has an unsafe writable ancestor')
  let component: string
  try {
    component = await realpath(parent)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error('Claustrum enrollment path has an unsafe writable ancestor')
  }
  for (;;) {
    let metadata: { mode: number } | undefined
    try {
      metadata = await metadataAt(component)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(
          'Claustrum enrollment path has an unsafe writable ancestor',
        )
      }
    }
    if (
      metadata &&
      (metadata.mode & 0o022) !== 0 &&
      (metadata.mode & 0o1000) === 0
    ) {
      throw new Error(
        'Claustrum enrollment path has an unsafe writable ancestor',
      )
    }
    const next = dirname(component)
    if (next === component) return
    component = next
  }
}

export async function readClaustrumEnrollmentStatus(
  paths: ClaustrumEnrollmentPaths,
  proposedName = CLAUSTRUM_OPENCODE_ENROLLMENT_NAME,
  ownership: OwnerOnlyOptions = {},
): Promise<ClaustrumEnrollmentStatus> {
  const tokenValue = await readBoundedJson(paths.tokenPath, ownership)
  const token =
    tokenValue === undefined ? undefined : decodeTokenFile(tokenValue)
  const stateValue = await readBoundedJson(paths.statePath, ownership)
  const state =
    stateValue === undefined ? undefined : decodeEnrollmentState(stateValue)
  if (token) {
    return {
      state: 'approved',
      proposedName: state?.proposedName ?? proposedName,
      ...(state?.phase === 'approved' &&
        state.approvedName !== undefined && {
          approvedName: state.approvedName,
        }),
      tokenGeneration: token.token_generation,
    }
  }
  if (!state) return { state: 'idle' }
  if (state.phase === 'pending') {
    return {
      state: 'pending',
      proposedName: state.proposedName,
      ...(state.requestId !== undefined && { requestId: state.requestId }),
    }
  }
  if (state.phase === 'approved') {
    return {
      state: 'blocked',
      proposedName: state.proposedName,
      code: 'missing_token',
    }
  }
  if (state.phase === 'denied')
    return { state: 'denied', proposedName: state.proposedName }
  return {
    state: 'blocked',
    proposedName: state.proposedName,
    code: state.errorCode ?? 'unknown',
  }
}

/** Read fresh bearer material for a scoped operation; never publish this value. */
export async function readClaustrumEnrollmentToken(
  tokenPath: string,
): Promise<EnrollmentTokenFile> {
  // The token is replaced atomically; only its stable parent needs resolving.
  await refuseWritableAncestor(dirname(tokenPath))
  const value = await readBoundedJson(tokenPath)
  if (value === undefined)
    throw new Error('Claustrum enrollment is not configured')
  return decodeTokenFile(value)
}

/** `refused`: a safety check on the folder or files failed; nothing changed. */
export type ClaustrumEnrollmentResetResult =
  CommonAuthEnrollmentResetResult | 'refused'

/**
 * Reset local terminal metadata without connecting to the credential daemon.
 * common-auth's enrollment takes the same lock, so both sides must use its
 * implementation. Without the lock nothing is read or removed.
 */
export async function resetClaustrumEnrollmentState(
  paths: ClaustrumEnrollmentPaths,
  proposedName: string,
): Promise<ClaustrumEnrollmentResetResult> {
  try {
    return await resetCommonAuthEnrollmentState(paths, proposedName)
  } catch (error) {
    // These checks all run before the state file is removed. Any other error
    // can come from releasing the lock afterwards, so it must not be reported
    // as a reset that changed nothing.
    if (
      !(error instanceof ClaustrumConsumerError) &&
      !isLockFolderRefusal(error)
    )
      throw error
    logger.warn('claustrum', 'enrollment reset refused', {
      reason:
        error instanceof ClaustrumConsumerError ? error.kind : 'unsafe-folder',
    })
    return 'refused'
  }
}
