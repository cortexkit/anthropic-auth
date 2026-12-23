import { expect, spyOn } from 'bun:test'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeEnrollmentTokenFile } from '@cortexkit/claustrum-client'
import * as lockFs from '@cortexkit/common-auth/fs'
import {
  CLAUSTRUM_OPENCODE_ENROLLMENT_NAME,
  getClaustrumEnrollmentPaths,
  resetClaustrumEnrollmentState,
} from '../claustrum-enrollment.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'

const { test, deferCleanup } = createTestLifetimeSuite()

async function fixture(proposedName = CLAUSTRUM_OPENCODE_ENROLLMENT_NAME) {
  const directory = await mkdtemp(join(tmpdir(), 'enrollment-reset-lock-'))
  deferCleanup(() => rm(directory, { recursive: true, force: true }))
  const paths = getClaustrumEnrollmentPaths(join(directory, 'token.json'))
  // What an enrollment saves after the vault refused its request.
  const state = `${JSON.stringify({
    version: 1,
    phase: 'blocked',
    proposedName,
    errorCode: 'superseded',
    updatedAt: 1,
  })}\n`
  await writeFile(paths.statePath, state, { mode: 0o600 })
  return { directory, paths, state }
}

const reset = (f: Awaited<ReturnType<typeof fixture>>) =>
  resetClaustrumEnrollmentState(f.paths, CLAUSTRUM_OPENCODE_ENROLLMENT_NAME)

test('enrollment reset removes a finished state and frees the lock', async () => {
  const f = await fixture()
  expect(await reset(f)).toBe('reset')
  await expect(access(f.paths.statePath)).rejects.toMatchObject({
    code: 'ENOENT',
  })
  await expect(
    access(lockFs.lockPathFor(f.paths.statePath, 'ceremony')),
  ).rejects.toMatchObject({ code: 'ENOENT' })
})

test('enrollment reset keeps an approved enrollment', async () => {
  const f = await fixture()
  await writeEnrollmentTokenFile(f.paths.tokenPath, {
    token: '01'.repeat(32),
    token_generation: 1,
  })
  const token = await readFile(f.paths.tokenPath, 'utf8')
  expect(await reset(f)).toBe('refused-approved')
  expect(await readFile(f.paths.statePath, 'utf8')).toBe(f.state)
  expect(await readFile(f.paths.tokenPath, 'utf8')).toBe(token)
})

test('enrollment reset changes nothing while an enrollment holds the lock', async () => {
  const f = await fixture()
  const ceremony = await lockFs.acquireRefreshFileLock({
    path: f.paths.statePath,
    name: 'ceremony',
    ttlMs: 30_000,
    renew: true,
  })
  if (!ceremony) throw new Error('Fixture could not hold the ceremony lock')
  deferCleanup(() => ceremony.release())
  expect(await reset(f)).toBe('busy')
  expect(await readFile(f.paths.statePath, 'utf8')).toBe(f.state)
  await ceremony.assertOwned()
})

test('enrollment reset changes nothing when its folder is not private', async () => {
  const f = await fixture()
  const lock = spyOn(lockFs, 'acquireRefreshFileLock').mockRejectedValue(
    new lockFs.PrivateFileError(f.directory, 'safe-parent', {
      reason: 'unsafe-ancestor',
      code: 'ERR_PRIVATE_FILES_SECURITY',
    }),
  )
  deferCleanup(() => lock.mockRestore())
  expect(await reset(f)).toBe('refused')
  expect(lock).toHaveBeenCalledTimes(1)
  expect(await readFile(f.paths.statePath, 'utf8')).toBe(f.state)
})

test('enrollment reset leaves another host its own state', async () => {
  const f = await fixture('anthropic-auth-pi')
  expect(await reset(f)).toBe('refused')
  expect(await readFile(f.paths.statePath, 'utf8')).toBe(f.state)
})

test('an enrollment reset that fails after removal is not reported as unchanged', async () => {
  const f = await fixture()
  const acquire = lockFs.acquireRefreshFileLock
  const failure = new lockFs.PrivateFileError(
    lockFs.lockPathFor(f.paths.statePath, 'ceremony'),
    'release-not-confirmed',
    { code: 'ETIMEDOUT' },
  )
  const lock = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
    async (options) => {
      const held = await acquire(options)
      if (!held) return held
      return {
        ...held,
        release: async () => {
          await held.release()
          throw failure
        },
      }
    },
  )
  deferCleanup(() => lock.mockRestore())
  await expect(reset(f)).rejects.toBe(failure)
})
