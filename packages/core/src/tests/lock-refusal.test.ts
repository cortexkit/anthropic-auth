import { expect, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  access,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as lockFs from '@cortexkit/common-auth/fs'
import type { OAuthQuotaSnapshot } from '../accounts.ts'
import {
  __setLogTestSink,
  getLogLevel,
  type LogTestRecord,
  setLogLevel,
} from '../logger.ts'
import { QuotaManager, type QuotaRequestDispatch } from '../quota-manager.ts'
import { StickySessionRouter } from '../sticky-routing.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'

const { test, deferCleanup, gate, trackDetached } = createTestLifetimeSuite()

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'lock-refusal-'))
  const path = join(directory, 'anthropic-auth.json')
  const previous = process.env.OPENCODE_ANTHROPIC_AUTH_FILE
  process.env.OPENCODE_ANTHROPIC_AUTH_FILE = path
  const logs: LogTestRecord[] = []
  const level = getLogLevel()
  setLogLevel('warn')
  __setLogTestSink((record) => logs.push(record))
  deferCleanup(async () => {
    __setLogTestSink(null)
    setLogLevel(level)
    if (previous === undefined) delete process.env.OPENCODE_ANTHROPIC_AUTH_FILE
    else process.env.OPENCODE_ANTHROPIC_AUTH_FILE = previous
    await rm(directory, { recursive: true, force: true })
  })
  return { directory, path, logs }
}

/** What common-auth throws on Windows for a folder other users can change. */
const unprivateFolder = (folder: string) =>
  new lockFs.PrivateFileError(folder, 'safe-parent', {
    reason: 'unsafe-ancestor',
    code: 'ERR_PRIVATE_FILES_SECURITY',
  })

function refuseLocks(error: Error) {
  const lock = spyOn(lockFs, 'acquireRefreshFileLock').mockRejectedValue(error)
  deferCleanup(() => lock.mockRestore())
  return lock
}

function poller(
  read: (dispatch: QuotaRequestDispatch) => Promise<OAuthQuotaSnapshot>,
) {
  const manager = new QuotaManager({
    storage: null,
    pauseBetweenQuotaCalls: async () => {},
    fetchQuotaSnapshot: (_request, dispatch) => read(dispatch),
  })
  deferCleanup(() => manager.close())
  return manager
}

const reading = (used: number, checkedAt: number): OAuthQuotaSnapshot => ({
  source: 'poll',
  checkedAt,
  five_hour: { usedPercent: used, remainingPercent: 100 - used, checkedAt },
})

/** Sends one GET through the manager's checks and returns `quota`. */
function sendsOne(quota: OAuthQuotaSnapshot, onSend: () => unknown = () => {}) {
  return async (dispatch: QuotaRequestDispatch) => {
    await dispatch(
      async () => {
        await onSend()
        return Response.json({})
      },
      async () => {},
    )
    return quota
  }
}

const refresh = (
  manager: QuotaManager,
  kind: 'main' | 'fallback',
  id = 'account',
) =>
  kind === 'main'
    ? manager.refreshMainWithMetadata(id, 'synthetic-token')
    : manager.refreshFallbackWithMetadata(id, 'synthetic-token', undefined)

// The warning appears once per process, so this test must run first.
test('usage polls run without a lock in a folder that is not private and log it once', async () => {
  const f = await fixture()
  const lock = refuseLocks(unprivateFolder(f.directory))
  let sent = 0
  for (const kind of ['main', 'fallback', 'fallback'] as const) {
    const manager = poller(sendsOne(reading(10, Date.now()), () => sent++))
    const result = await refresh(manager, kind)
    expect(result.fetched).toBe(true)
    expect(result.quota.five_hour?.usedPercent).toBe(10)
  }
  expect(sent).toBe(3)
  expect(lock).toHaveBeenCalledTimes(3)
  expect(f.logs).toEqual([
    {
      level: 'warn',
      channel: 'quota',
      message:
        'usage checks run without a lock because its folder is not private',
    },
  ])
})

test('every other lock failure still skips the usage poll', async () => {
  const f = await fixture()
  const lockFile = `${f.path}.opencode-main-quota-refresh.lock`
  const failures: Record<string, Error> = {
    'a folder that could not be read': new lockFs.PrivateFileError(
      f.directory,
      'safe-parent',
      { reason: 'io-error', code: 'ERR_PRIVATE_FILES_SECURITY' },
    ),
    'a missing Windows addon': new lockFs.PrivateFileError(
      f.directory,
      'directory',
      { code: 'ERR_PRIVATE_FILES_UNAVAILABLE' },
    ),
    'a lock file others can read': new lockFs.PrivateFileError(
      lockFile,
      'verify',
      { reason: 'extra-ace', code: 'ERR_PRIVATE_FILES_SECURITY' },
    ),
    'a full disk': Object.assign(new Error('synthetic'), { code: 'ENOSPC' }),
  }
  for (const [name, failure] of Object.entries(failures)) {
    const lock = refuseLocks(failure)
    let sent = 0
    for (const kind of ['main', 'fallback'] as const) {
      const manager = poller(sendsOne(reading(10, Date.now()), () => sent++))
      await expect(refresh(manager, kind), name).rejects.toBe(failure)
    }
    expect(sent, name).toBe(0)
    lock.mockRestore()
  }
})

test('a poll lock another process is replacing counts as busy', async () => {
  const f = await fixture()
  refuseLocks(
    new lockFs.PrivateFileError(
      `${f.path}.opencode-main-quota-refresh.lock`,
      'read',
      { reason: 'io-error', win32Code: 5 },
    ),
  )
  let sent = 0
  const manager = poller(sendsOne(reading(10, Date.now()), () => sent++))
  await expect(refresh(manager, 'main')).rejects.toThrow(
    'Quota refresh is already in progress',
  )
  expect(sent).toBe(0)
})

test('an unlocked poll keeps a newer reading and never sends for a changed account', async () => {
  const f = await fixture()
  refuseLocks(unprivateFolder(f.directory))
  const now = Date.now()
  const entered = gate()
  const resume = gate()
  const slow = poller(
    sendsOne(reading(10, now - 60_000), async () => {
      entered.open()
      await resume.wait
    }),
  )
  const running = refresh(slow, 'main')
  trackDetached(running)
  await entered.wait
  slow.setMain('account', {
    quota: { ...reading(90, now), accountIdentity: 'account' },
    refreshAfter: now,
    checkedAt: now,
  })
  resume.open()
  expect((await running).quota.five_hour?.usedPercent).toBe(90)
  expect(slow.getMain('account')?.quota.five_hour?.usedPercent).toBe(90)

  let sent = 0
  const retargeted: QuotaManager = poller(async (dispatch) => {
    retargeted.setMainQuotaAccountIdentity('other')
    return sendsOne(reading(10, now), () => sent++)(dispatch)
  })
  retargeted.setMainQuotaAccountIdentity('account')
  await expect(refresh(retargeted, 'main')).rejects.toThrow(
    'Main quota identity changed',
  )
  expect(sent).toBe(0)
})

// Older releases on the same machine must see this lock and be able to read it.
test('a poll keeps the established lock file name, record format and 30 second lease', async () => {
  const f = await fixture()
  const held: Array<{ name: string; keys: string[]; lease: number }> = []
  const inspect = async () => {
    for (const name of await readdir(f.directory)) {
      if (!name.endsWith('.lock')) continue
      const record = JSON.parse(await readFile(join(f.directory, name), 'utf8'))
      held.push({
        name,
        keys: Object.keys(record).sort(),
        lease: record.expiresAt - Date.now(),
      })
    }
  }
  const manager = poller(sendsOne(reading(10, Date.now()), inspect))
  await refresh(manager, 'main')
  await refresh(manager, 'fallback', 'work/account')
  expect(held.map(({ name, keys }) => ({ name, keys }))).toEqual(
    [
      'anthropic-auth.json.opencode-main-quota-refresh.lock',
      'anthropic-auth.json.opencode-fallback-quota-refresh-work-account.lock',
    ].map((name) => ({ name, keys: ['expiresAt', 'ownerId'] })),
  )
  for (const { lease } of held) {
    expect(lease).toBeGreaterThan(0)
    expect(lease).toBeLessThanOrEqual(30_000)
  }
  expect(await readdir(f.directory)).toEqual([])
})

test('a poll that outlasts its lease keeps its reading while nobody else took the lock', async () => {
  const f = await fixture()
  const lockFile = `${f.path}.opencode-main-quota-refresh.lock`
  const manager = poller(
    sendsOne(reading(10, Date.now()), async () => {
      const record = JSON.parse(await readFile(lockFile, 'utf8'))
      await writeFile(lockFile, JSON.stringify({ ...record, expiresAt: 1 }))
    }),
  )
  expect(await refresh(manager, 'main')).toMatchObject({ fetched: true })
  await expect(access(lockFile)).rejects.toMatchObject({ code: 'ENOENT' })
})

const route = (accountId: string) => ({
  sessionId: 'session',
  family: 'general' as const,
  candidates: [{ accountId, order: 0, quota: { kind: 'unknown' as const } }],
  retainAccountIds: new Set(['first', 'second']),
  storage: null,
  inputBytes: 1,
})
const sessionKey = createHash('sha256').update('session').digest('hex')

test('session routing keeps a pin in memory while its folder is refused and saves it at the next write', async () => {
  const f = await fixture()
  const path = join(f.directory, 'routing.json')
  const lock = refuseLocks(unprivateFolder(f.directory))
  const router = new StickySessionRouter({ path })
  deferCleanup(() => router.close())
  expect((await router.resolve(route('first')))?.accountId).toBe('first')
  await router.drain()
  expect(lock).toHaveBeenCalled()
  expect(await readdir(f.directory)).toEqual([])
  // Only the pin explains this answer: the one candidate is another account.
  expect((await router.resolve(route('second')))?.accountId).toBe('first')
  await router.drain()
  expect(await readdir(f.directory)).toEqual([])

  lock.mockRestore()
  expect((await router.resolve(route('second')))?.accountId).toBe('first')
  await router.drain()
  const saved = JSON.parse(await readFile(path, 'utf8'))
  // Older releases on the same machine read this file, so its fields can't change.
  expect(saved).toEqual({
    version: 1,
    updatedAt: expect.any(Number),
    assignments: {
      [sessionKey]: {
        accountId: 'first',
        family: 'general',
        assignedAt: expect.any(Number),
        lastSeenAt: expect.any(Number),
        initialInputBytes: 1,
        quotaCheckedAt: 0,
      },
    },
  })
})

test('session routing waits for a lock another process is replacing', async () => {
  const f = await fixture()
  const path = join(f.directory, 'routing.json')
  const acquire = lockFs.acquireRefreshFileLock
  let calls = 0
  const lock = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
    async (options) => {
      if (calls++ === 0)
        throw new lockFs.PrivateFileError(`${path}.write.lock`, 'read', {
          reason: 'io-error',
          win32Code: 5,
        })
      expect(options).toMatchObject({
        name: 'write',
        path,
        ttlMs: 10_000,
        renew: true,
      })
      return acquire(options)
    },
  )
  deferCleanup(() => lock.mockRestore())
  const router = new StickySessionRouter({ path })
  deferCleanup(() => router.close())
  await router.resolve(route('first'))
  await router.drain()
  expect(calls).toBe(2)
  expect(f.logs).toEqual([])
  expect(
    JSON.parse(await readFile(path, 'utf8')).assignments[sessionKey].accountId,
  ).toBe('first')
})
