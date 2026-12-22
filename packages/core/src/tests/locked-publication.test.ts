import { expect } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireRefreshFileLock, lockPathFor } from '@cortexkit/common-auth/fs'
import {
  __setLogTestSink,
  getLogLevel,
  type LogTestRecord,
  setLogLevel,
} from '../logger.ts'
import { updateNativeRuntime } from '../native-runtime.ts'
import { QuotaManager } from '../quota-manager.ts'
import { StickySessionRouter } from '../sticky-routing.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'

const lifetime = createTestLifetimeSuite()
const { test } = lifetime

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'locked-publication-'))
  lifetime.deferCleanup(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function replaceLease(path: string, name: string) {
  // Replace the lock file to simulate another process taking over the lease,
  // without mocking the original holder's ownership check. Keep the successor's
  // lease held until the original operation has settled.
  await rm(lockPathFor(path, name))
  const successor = await acquireRefreshFileLock({
    path,
    name,
    ttlMs: 30_000,
    renew: true,
  })
  if (!successor)
    throw new Error('Successor did not acquire the replaced lease')
  lifetime.deferCleanup(() => successor.release())
  return successor
}

test('sticky queued touch refuses a replaced lease and preserves successor assignments', async () => {
  const path = join(await fixture(), 'routing.json')
  let now = Date.now()
  const router = new StickySessionRouter({ path, now: () => now })
  const input = {
    sessionId: 'original-session',
    family: 'general' as const,
    candidates: [
      {
        accountId: 'original-account',
        order: 0,
        quota: { kind: 'unknown' as const },
      },
    ],
    retainAccountIds: new Set(['original-account']),
    storage: null,
    inputBytes: 1,
  }
  await router.resolve(input)
  await router.drain()
  lifetime.deferCleanup(() => router.drain())
  const entered = lifetime.gate()
  const resume = lifetime.gate()
  // Pause staging while the background publication owns the lease.
  const seam = router as unknown as {
    writeState(...args: unknown[]): Promise<void>
  }
  const writeState = seam.writeState.bind(router)
  seam.writeState = async (...args) => {
    entered.open()
    await resume.wait
    return writeState(...args)
  }
  now += 60 * 60_000
  await router.resolve(input)
  lifetime.trackDetached(router.drain())
  await entered.wait
  const successor = await replaceLease(path, 'write')
  const state = JSON.parse(await readFile(path, 'utf8'))
  const originalKey = createHash('sha256').update(input.sessionId).digest('hex')
  const successorKey = createHash('sha256')
    .update('successor-session')
    .digest('hex')
  state.assignments[successorKey] = {
    ...state.assignments[originalKey],
    accountId: 'successor-account',
  }
  const published = `${JSON.stringify(state)}\n`
  await successor.assertOwned()
  await writeFile(path, published, { mode: 0o600 })
  resume.open()
  await router.drain()
  expect(await readFile(path, 'utf8')).toBe(published)
  await successor.assertOwned()
})

test('sticky writes publish normally while their lease remains owned', async () => {
  const path = join(await fixture(), 'routing.json')
  const router = new StickySessionRouter({ path })
  expect(
    await router.resolve({
      sessionId: 'session',
      family: 'general',
      candidates: [
        { accountId: 'account', order: 0, quota: { kind: 'unknown' as const } },
      ],
      retainAccountIds: new Set(['account']),
      storage: null,
      inputBytes: 1,
    }),
  ).toMatchObject({ accountId: 'account', created: true })
  await router.clear('session')
  await router.drain()
  expect(JSON.parse(await readFile(path, 'utf8')).assignments).toEqual({})
})

for (const operation of ['touch', 'delete', 'assign'] as const) {
  test(`sticky resolve ${operation} keeps its decision on lease loss and logs one refusal`, async () => {
    const directory = await fixture()
    const now = Date.now()
    const input = {
      sessionId: 'sensitive-session',
      family: 'general' as const,
      candidates:
        operation === 'delete'
          ? []
          : [
              {
                accountId: 'sensitive-account',
                order: 0,
                quota: { kind: 'unknown' as const },
              },
            ],
      retainAccountIds: new Set(['sensitive-account']),
      storage: null,
      inputBytes: 1,
    }
    const key = createHash('sha256').update(input.sessionId).digest('hex')
    const seed = JSON.stringify({
      version: 1,
      updatedAt: now,
      assignments: {
        [key]: {
          accountId: 'sensitive-account',
          family: operation === 'delete' ? 'fable' : 'general',
          assignedAt: now,
          lastSeenAt: operation === 'touch' ? now - 61 * 60_000 : now,
          initialInputBytes: 1,
          quotaCheckedAt: 0,
        },
      },
    })
    async function routerAt(path: string) {
      if (operation !== 'assign') await writeFile(path, seed, { mode: 0o600 })
      const router = new StickySessionRouter({ path, now: () => now })
      const seam = router as unknown as {
        refreshStateIfChanged(): Promise<void>
        writeState(
          state: unknown,
          beforeRename: () => Promise<void>,
          prune?: boolean,
        ): Promise<void>
      }

      return { router, seam }
    }
    const healthy = await routerAt(join(directory, 'healthy.json'))
    const expected = await healthy.router.resolve(input)
    await healthy.router.drain()
    if (operation === 'delete') expect(expected).toBeNull()
    else
      expect(expected).toMatchObject({
        accountId: 'sensitive-account',
        created: operation === 'assign',
      })
    const path = join(directory, 'displaced.json')
    const { router, seam } = await routerAt(path)
    const entered = lifetime.gate()
    const resume = lifetime.gate()
    const writeState = seam.writeState.bind(router)
    seam.writeState = async (...args) => {
      entered.open()
      await resume.wait
      await writeState(...args)
    }
    const logs: LogTestRecord[] = []
    const previousLevel = getLogLevel()
    setLogLevel('warn')
    __setLogTestSink((record) => logs.push(record))
    lifetime.deferCleanup(() => {
      __setLogTestSink(null)
      setLogLevel(previousLevel)
    })
    const running = router.resolve(input).catch((error: unknown) => error)
    lifetime.trackDetached(running)
    await entered.wait
    const successor = await replaceLease(path, 'write')
    const published = `${JSON.stringify({
      version: 1,
      updatedAt: now,
      assignments: {
        [key]: {
          ...JSON.parse(seed).assignments[key],
          accountId: 'successor-account',
        },
      },
    })}\n`
    await successor.assertOwned()
    await writeFile(path, published, { mode: 0o600 })
    resume.open()
    expect(await running).toEqual(expected)
    await router.drain()
    expect(await readFile(path, 'utf8')).toBe(published)
    expect(logs).toEqual([
      {
        level: 'warn',
        channel: 'sticky-routing',
        message: 'assignment write refused',
        payload: { operation, reason: 'ownership-lost' },
      },
    ])
    await successor.assertOwned()
  })
}

for (const kind of ['main', 'fallback'] as const) {
  test(`${kind} quota completion drops a replaced lease without cache, error or failed-poll bookkeeping`, async () => {
    const path = join(await fixture(), 'accounts.json')
    const previous = process.env.OPENCODE_ANTHROPIC_AUTH_FILE
    process.env.OPENCODE_ANTHROPIC_AUTH_FILE = path
    lifetime.deferCleanup(() => {
      if (previous === undefined)
        delete process.env.OPENCODE_ANTHROPIC_AUTH_FILE
      else process.env.OPENCODE_ANTHROPIC_AUTH_FILE = previous
    })
    const entered = lifetime.gate()
    const resume = lifetime.gate()
    let callbacks = 0
    let errors = 0
    let now = 1_000
    const manager = new QuotaManager({
      storage: null,
      now: () => now,
      fetchQuotaSnapshot: async (_request, dispatch) => {
        await dispatch(
          async () => {
            entered.open()
            await resume.wait
            return Response.json({})
          },
          async () => {},
        )
        return { checkedAt: now }
      },
      onMainQuotaFetched: () => {
        callbacks++
      },
      onFallbackQuotaFetched: () => {
        callbacks++
      },
      onApiError: () => {
        errors++
      },
      onFallbackApiError: () => {
        errors++
      },
    })
    lifetime.deferCleanup(() => manager.close())
    const cached = {
      quota: { accountIdentity: 'account', source: 'headers' as const },
      refreshAfter: 100_000,
      checkedAt: 1,
    }
    if (kind === 'main') manager.setMain('account', cached)
    else manager.setFallback('account', cached, undefined)
    const spacing = manager as unknown as {
      lastApiCallAt?: number
      lastMainPollAttempt?: unknown
    }
    const previousPoll = spacing.lastMainPollAttempt
    const running = (
      kind === 'main'
        ? manager.refreshMainWithMetadata('account', 'synthetic-token')
        : manager.refreshFallbackWithMetadata(
            'account',
            'synthetic-token',
            undefined,
          )
    ).catch((error: unknown) => error)
    lifetime.trackDetached(running)
    await entered.wait
    const successor = await replaceLease(
      path,
      kind === 'main'
        ? 'opencode-main-quota-refresh'
        : 'opencode-fallback-quota-refresh-account',
    )
    const physicalSpacing = spacing.lastApiCallAt
    now = 2_000
    resume.open()
    const outcome = await running
    expect(errors).toBe(0)
    expect(callbacks).toBe(0)
    expect(
      kind === 'main'
        ? manager.getMain('account')
        : manager.getFallback('account'),
    ).toBe(cached)
    expect(outcome).toEqual({ quota: cached.quota, fetched: false })
    expect(manager.getLastApiError()).toBeUndefined()
    expect(manager.getMainQuotaErrorGeneration()).toBe(0)
    expect(manager.isBackedOff()).toBe(false)
    expect(manager.isFallbackBackedOff('account')).toBe(false)
    expect(spacing.lastMainPollAttempt).toBe(previousPoll)
    expect(spacing.lastApiCallAt).toBe(physicalSpacing)
    if (kind === 'main') expect(manager.isMainStale()).toBe(true)
    await successor.assertOwned()
  })
}

test('runtime publication rechecks its lease after the asynchronous publication hook', async () => {
  const path = join(await fixture(), 'runtime.json')
  const storageId = 'a'.repeat(64)
  const entered = lifetime.gate()
  const resume = lifetime.gate()
  const running = updateNativeRuntime(path, storageId, (state) => state, {
    beforePublish: async () => {
      entered.open()
      await resume.wait
    },
  }).catch((error: unknown) => error)
  lifetime.trackDetached(running)
  await entered.wait
  const successor = await replaceLease(path, 'native-runtime')
  const published = `${JSON.stringify({
    version: 1,
    storageId,
    accounts: {
      successor: {
        binding: {
          kind: 'local',
          storageId,
          rowId: 'successor',
          credentialEpoch: 1,
        },
      },
    },
  })}\n`
  await successor.assertOwned()
  await writeFile(path, published, { mode: 0o600 })
  resume.open()
  const outcome = await running
  expect(await readFile(path, 'utf8')).toBe(published)
  expect(outcome).toMatchObject({ code: 'publication-refused' })
  await successor.assertOwned()
})
