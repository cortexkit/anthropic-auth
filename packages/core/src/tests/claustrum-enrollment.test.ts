import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { writeEnrollmentTokenFile } from '@cortexkit/claustrum-client'
import {
  CLAUSTRUM_OPENCODE_ENROLLMENT_NAME,
  getClaustrumEnrollmentPaths,
  getHostClaustrumEnrollmentPaths,
  readClaustrumEnrollmentStatus,
  readClaustrumEnrollmentToken,
} from '../claustrum-enrollment.ts'

const tempDirs: string[] = []
const secret = '01'.repeat(32)

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'anthropic-auth-enrollment-'))
  tempDirs.push(dir)
  return getClaustrumEnrollmentPaths(join(dir, 'opencode-enrollment.json'))
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  )
})

describe('enrollment status', () => {
  test('reads a persisted approved status without exposing the enrollment token', async () => {
    const paths = await fixture()
    const token = 'aa'.repeat(32)
    await writeEnrollmentTokenFile(paths.tokenPath, {
      token,
      token_generation: 4,
    })
    const status = await readClaustrumEnrollmentStatus(paths)
    expect(status).toEqual({
      state: 'approved',
      proposedName: CLAUSTRUM_OPENCODE_ENROLLMENT_NAME,
      tokenGeneration: 4,
    })
    expect(JSON.stringify(status)).not.toContain(token)
  })

  test('reports an approved enrollment whose token file is missing as blocked', async () => {
    const paths = await fixture()
    await writeFile(
      paths.statePath,
      JSON.stringify({
        version: 1,
        phase: 'approved',
        proposedName: CLAUSTRUM_OPENCODE_ENROLLMENT_NAME,
        tokenGeneration: 2,
        updatedAt: 1,
      }),
      { mode: 0o600 },
    )
    expect(await readClaustrumEnrollmentStatus(paths)).toEqual({
      state: 'blocked',
      proposedName: CLAUSTRUM_OPENCODE_ENROLLMENT_NAME,
      code: 'missing_token',
    })
  })
})

describe('scoped enrollment token reads', () => {
  test.skipIf(process.platform === 'win32')(
    'refuses a writable ancestor even if realpath would report ENOENT for the token file',
    async () => {
      const paths = await fixture()
      const parent = join(dirname(paths.tokenPath), 'private')
      await mkdir(parent, { mode: 0o700 })
      const tokenPath = join(parent, 'enrollment.json')
      await writeEnrollmentTokenFile(tokenPath, {
        token: secret,
        token_generation: 1,
      })
      await chmod(dirname(parent), 0o777)
      const realpath = fs.realpath
      const resolvePath = spyOn(fs, 'realpath').mockImplementation(
        new Proxy(realpath, {
          async apply(target, receiver, args) {
            if (args[0] === tokenPath) {
              throw Object.assign(new Error('synthetic missing token'), {
                code: 'ENOENT',
              })
            }
            return Reflect.apply(target, receiver, args)
          },
        }),
      )
      try {
        await expect(readClaustrumEnrollmentToken(tokenPath)).rejects.toThrow(
          'Claustrum enrollment path has an unsafe writable ancestor',
        )
        expect(resolvePath).toHaveBeenCalledWith(parent)
        expect(resolvePath).not.toHaveBeenCalledWith(tokenPath)
      } finally {
        resolvePath.mockRestore()
      }
    },
  )

  test.skipIf(process.platform === 'win32')(
    'refuses when realpath reports EACCES for the enrollment path',
    async () => {
      const paths = await fixture()
      await writeEnrollmentTokenFile(paths.tokenPath, {
        token: secret,
        token_generation: 1,
      })
      const resolvePath = spyOn(fs, 'realpath').mockRejectedValue(
        Object.assign(new Error('synthetic path access failure'), {
          code: 'EACCES',
        }),
      )
      try {
        await expect(
          readClaustrumEnrollmentToken(paths.tokenPath),
        ).rejects.toThrow(
          'Claustrum enrollment path has an unsafe writable ancestor',
        )
      } finally {
        resolvePath.mockRestore()
      }
    },
  )

  test.skipIf(process.platform === 'win32')(
    'refuses when stat reports EACCES for an enrollment ancestor',
    async () => {
      const paths = await fixture()
      await writeEnrollmentTokenFile(paths.tokenPath, {
        token: secret,
        token_generation: 1,
      })
      const metadata = spyOn(fs, 'stat').mockRejectedValue(
        Object.assign(new Error('synthetic ancestor access failure'), {
          code: 'EACCES',
        }),
      )
      try {
        await expect(
          readClaustrumEnrollmentToken(paths.tokenPath),
        ).rejects.toThrow(
          'Claustrum enrollment path has an unsafe writable ancestor',
        )
      } finally {
        metadata.mockRestore()
      }
    },
  )

  test('a missing parent folder still reports enrollment is not configured', async () => {
    const paths = await fixture()
    const missing = join(dirname(paths.tokenPath), 'missing', 'enrollment.json')
    await expect(readClaustrumEnrollmentToken(missing)).rejects.toThrow(
      'Claustrum enrollment is not configured',
    )
  })

  test('reads each atomic replacement rather than retaining the previous token', async () => {
    const paths = await fixture()
    await writeEnrollmentTokenFile(paths.tokenPath, {
      token: secret,
      token_generation: 1,
    })
    expect(await readClaustrumEnrollmentToken(paths.tokenPath)).toEqual({
      token: secret,
      token_generation: 1,
    })
    await writeEnrollmentTokenFile(paths.tokenPath, {
      token: '02'.repeat(32),
      token_generation: 2,
    })
    expect(await readClaustrumEnrollmentToken(paths.tokenPath)).toEqual({
      token: '02'.repeat(32),
      token_generation: 2,
    })
    await rm(paths.tokenPath)
    await expect(readClaustrumEnrollmentToken(paths.tokenPath)).rejects.toThrow(
      'not configured',
    )
  })

  test.skipIf(process.platform === 'win32')(
    'refuses symlinks and world-readable token files',
    async () => {
      const paths = await fixture()
      await writeEnrollmentTokenFile(paths.tokenPath, {
        token: secret,
        token_generation: 1,
      })
      const link = join(dirname(paths.tokenPath), 'link.json')
      await symlink(paths.tokenPath, link)
      await expect(readClaustrumEnrollmentToken(link)).rejects.toThrow()
      await chmod(paths.tokenPath, 0o644)
      await expect(
        readClaustrumEnrollmentToken(paths.tokenPath),
      ).rejects.toThrow('owner-only')
    },
  )
})

test('Pi token-only status uses its own consumer name', async () => {
  const paths = await fixture()
  await writeEnrollmentTokenFile(paths.tokenPath, {
    token: secret,
    token_generation: 1,
  })
  expect(
    await readClaustrumEnrollmentStatus(paths, 'anthropic-auth-pi'),
  ).toEqual({
    state: 'approved',
    proposedName: 'anthropic-auth-pi',
    tokenGeneration: 1,
  })
})

test('OpenCode and Pi resolve separate owner-only enrollment paths from the same state root', () => {
  const env = { XDG_STATE_HOME: join(tmpdir(), 'shared-state') }
  const opencode = getHostClaustrumEnrollmentPaths('opencode', env)
  const pi = getHostClaustrumEnrollmentPaths('pi', env)
  expect(opencode.tokenPath).toBe(
    join(
      env.XDG_STATE_HOME,
      'cortexkit',
      'anthropic-auth',
      'opencode-enrollment.json',
    ),
  )
  expect(opencode.statePath).toBe(
    join(
      env.XDG_STATE_HOME,
      'cortexkit',
      'anthropic-auth',
      'opencode-enrollment-state.json',
    ),
  )
  expect(pi.tokenPath).toBe(
    join(
      env.XDG_STATE_HOME,
      'cortexkit',
      'anthropic-auth',
      'pi-enrollment.json',
    ),
  )
  expect(pi.statePath).toBe(
    join(
      env.XDG_STATE_HOME,
      'cortexkit',
      'anthropic-auth',
      'pi-enrollment-state.json',
    ),
  )
  expect(pi.tokenPath).not.toBe(opencode.tokenPath)
})

test('host-specific overrides resolve absolute and project-relative enrollment paths without crossing hosts', () => {
  const project = join(tmpdir(), 'enrollment-project')
  const piToken = join(project, 'owner', 'pi.json')
  const env = {
    XDG_STATE_HOME: join(project, 'state'),
    PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: piToken,
    OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: 'owner/opencode.json',
  }
  expect(getHostClaustrumEnrollmentPaths('pi', env, project)).toEqual({
    tokenPath: piToken,
    statePath: join(project, 'owner', 'pi-state.json'),
  })
  expect(getHostClaustrumEnrollmentPaths('opencode', env, project)).toEqual({
    tokenPath: join(project, 'owner', 'opencode.json'),
    statePath: join(project, 'owner', 'opencode-state.json'),
  })
})
