import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  CACHE_KEEP_PREWARM_LEAD_MS,
  CACHE_KEEP_TTL_MS,
  CacheKeepStore,
  type CacheKeepTarget,
  cacheKeepStoreDirectory,
  type KeptBody,
  StickySessionRouter,
  sessionCacheActivity,
} from '@cortexkit/anthropic-auth-core'
import { acquireRefreshFileLock } from '@cortexkit/common-auth/fs'
import { type Host, openKeeper, SESSION } from './fixtures/cachekeep-process.ts'

function spawnKeeper(
  host: Host,
  storageId: string,
  root: string,
  now: number,
  action = '',
) {
  const online = Promise.withResolvers<{ tracked: number; sent: number }>()
  let closedAfterMs: number | undefined
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'fixtures', 'cachekeep-process.ts'),
      host,
      storageId,
      root,
      String(now),
      action,
    ],
    {
      env: { ...process.env, XDG_DATA_HOME: root },
      stdin: 'pipe',
      stderr: 'inherit',
      ipc(message) {
        if ('closedAfterMs' in message) closedAfterMs = message.closedAfterMs
        else online.resolve(message as { tracked: number; sent: number })
      },
    },
  )
  void child.exited.then((code) =>
    online.reject(new Error(`Keeper exited before reporting: ${code}`)),
  )
  return {
    child,
    online: online.promise,
    async close(command = '') {
      if (command) child.stdin.write(command)
      await child.stdin.end()
      expect(await child.exited).toBe(0)
      return closedAfterMs
    },
  }
}

test('OpenCode 1 waits before dispatching a second restored session at the same time', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stagger-cachekeep-'))
  const dataHome = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = root
  const storageId = join(root, 'accounts.json')
  const secondId = `${SESSION}_second`
  let now = Date.now()
  const disposals: Array<() => Promise<void>> = []
  const start = async () => {
    const keeper = await openKeeper('opencode1', storageId, root, () => now)
    disposals.push(keeper.dispose)
    return keeper
  }
  try {
    const seed = await start()
    expect(await seed.prepare()).toEqual({ tracked: true })
    expect(await seed.prepare('Second prefix', secondId)).toEqual({
      tracked: true,
    })
    await seed.dispose()

    const restarted = await start()
    const targets = Reflect.get(restarted.manager, 'targets') as Map<
      string,
      CacheKeepTarget
    >
    expect([...targets.keys()].sort()).toEqual([SESSION, secondId])
    now = Math.max(
      ...[...targets.values()].map(({ nextPrewarmAt }) => nextPrewarmAt),
    )
    const cancelled = AbortSignal.abort()
    await restarted.stagger!(targets.get(SESSION)!, cancelled)
    const second = await restarted.stagger!(
      targets.get(secondId)!,
      cancelled,
    ).then(
      () => 'ready',
      (error: Error) => error.name,
    )
    expect(second).toBe('AbortError')
  } finally {
    for (const dispose of disposals.reverse()) await dispose()
    if (dataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = dataHome
    await rm(root, { recursive: true, force: true })
  }
})

const retryCases = (['opencode1', 'opencode2'] as const).flatMap((host) =>
  (['warm', 'expired', 'live response'] as const).map(
    (evidence) => [host, evidence] as const,
  ),
)

test.each(retryCases)(
  '%s first retry after restore uses %s cache evidence',
  async (host, evidence) => {
    const root = await mkdtemp(join(tmpdir(), 'cachekeep-retry-'))
    const dataHome = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = root
    const storageId = join(root, 'accounts.json')
    const disposals: Array<() => Promise<void>> = []
    const acceptedAt = Date.now()
    let now = acceptedAt
    const start = async () => {
      const keeper = await openKeeper(host, storageId, root, () => now)
      disposals.push(keeper.dispose)
      return keeper
    }
    const router = new StickySessionRouter({
      path: join(root, 'sticky.json'),
      now: () => now,
    })
    try {
      const initial = await start()
      expect(await initial.prepare()).toEqual({ tracked: true })
      await initial.dispose()
      sessionCacheActivity.forget(SESSION)
      now += evidence === 'expired' ? CACHE_KEEP_TTL_MS : 60_000

      const starting = start()
      if (evidence === 'live response')
        sessionCacheActivity.record(SESSION, 'cold', 300_000, now)
      const restored = await starting
      expect(restored.manager.trackedCount()).toBe(
        evidence === 'expired' ? 0 : 1,
      )
      expect(restored.sent()).toBe(0)

      const candidates = ['refused', 'cold', 'main'].map(
        (accountId, order) => ({
          accountId,
          order,
          quota: { kind: 'unknown' } as const,
        }),
      )
      const retry = await router.resolve({
        sessionId: SESSION,
        family: 'general',
        candidates,
        retainAccountIds: new Set(candidates.map(({ accountId }) => accountId)),
        excludeAccountIds: new Set(['refused']),
        preferWarmRetryAccount: true,
        storage: null,
        inputBytes: 1024,
      })
      expect(retry?.accountId).toBe(evidence === 'warm' ? 'main' : 'cold')
      expect(sessionCacheActivity.holdUntil(SESSION, 'main', now, 'max')).toBe(
        evidence === 'warm' ? acceptedAt + CACHE_KEEP_TTL_MS : undefined,
      )
      if (evidence === 'live response')
        expect(
          sessionCacheActivity.holdUntil(SESSION, 'cold', now, 'max'),
        ).toBe(now + 300_000)
    } finally {
      sessionCacheActivity.forget(SESSION)
      await router.drain()
      for (const dispose of disposals.reverse()) await dispose()
      if (dataHome === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = dataHome
      await rm(root, { recursive: true, force: true })
    }
  },
)

test.each(['opencode1', 'opencode2'] as const)(
  '%s restores and warms a shared session only in the owning process',
  async (host) => {
    const root = await mkdtemp(join(tmpdir(), 'shared-cachekeep-'))
    const dataHome = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = root
    const storageId = join(root, 'accounts.json')
    const directory = cacheKeepStoreDirectory(
      storageId,
      root,
      host === 'opencode1' ? host : undefined,
    )
    const readSaved = async () => {
      const [name] = (await readdir(directory)).filter((entry) =>
        entry.endsWith('.json.gz'),
      )
      expect(name).toBeDefined()
      return JSON.parse(
        gunzipSync(await readFile(join(directory, name!))).toString(),
      )
    }
    const children = new Set<ReturnType<typeof spawnKeeper>>()
    const disposals: Array<() => Promise<void>> = []
    let now = Date.now()
    const start = async () => {
      const keeper = await openKeeper(host, storageId, root, () => now)
      disposals.push(keeper.dispose)
      return keeper
    }
    const child = () => {
      const running = spawnKeeper(host, storageId, root, now)
      children.add(running)
      return running
    }
    try {
      const initial = await start()
      expect(await initial.prepare()).toEqual({ tracked: true })
      await initial.dispose()
      const saved = await readSaved()
      const owner = await start()
      expect(owner.manager.trackedCount()).toBe(1)
      now = saved.cacheExpiresAt - CACHE_KEEP_PREWARM_LEAD_MS + 1

      const duplicate = child()
      expect(await duplicate.online).toEqual({ tracked: 0, sent: 0 })
      await duplicate.close()
      expect(await readSaved()).toEqual(saved)
      await owner.dispose()

      const successor = child()
      expect(await successor.online).toEqual({ tracked: 1, sent: 1 })
      const warmed = await readSaved()
      expect(warmed.policyState.warmsSinceLastRealRequest).toBe(1)

      const returning = await start()
      expect(returning.manager.trackedCount()).toBe(0)
      await returning.manager.tick()
      expect(returning.sent()).toBe(0)
      const sweep = new CacheKeepStore({
        storageId,
        root,
        host: host === 'opencode1' ? host : undefined,
        pluginVersion: 'test',
        sessionClaims: true,
      })
      await sweep.load(now, () => 'invalid', undefined, undefined, 'sweep')
      sweep.clear()
      await sweep.drain()
      expect(await readSaved()).toEqual(warmed)

      await successor.close('delete')
      await returning.dispose()
      const afterDelete = await start()
      expect(afterDelete.manager.trackedCount()).toBe(0)
      expect(
        (await readdir(directory)).filter((name) => name.endsWith('.json.gz')),
      ).toEqual([])
    } finally {
      for (const { child } of children) {
        if (child.exitCode === null) child.kill()
        await child.exited
      }
      for (const dispose of disposals.reverse()) await dispose()
      if (dataHome === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = dataHome
      await rm(root, { recursive: true, force: true })
    }
  },
)

async function withRestoredOwner(
  host: Host,
  check: (input: {
    owner: Awaited<ReturnType<typeof openKeeper>>
    start: () => Promise<Awaited<ReturnType<typeof openKeeper>>>
    child: (action?: string) => ReturnType<typeof spawnKeeper>
    due: () => void
    saved: () => Promise<string[]>
    directory: string
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'shared-cachekeep-'))
  const dataHome = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = root
  const storageId = join(root, 'accounts.json')
  const directory = cacheKeepStoreDirectory(
    storageId,
    root,
    host === 'opencode1' ? host : undefined,
  )
  const children: ReturnType<typeof spawnKeeper>[] = []
  const disposals: Array<() => Promise<void>> = []
  let now = Date.now()
  const start = async () => {
    const keeper = await openKeeper(host, storageId, root, () => now)
    disposals.push(keeper.dispose)
    return keeper
  }
  try {
    const seed = await start()
    expect(await seed.prepare()).toEqual({ tracked: true })
    await seed.dispose()
    const owner = await start()
    expect(owner.manager.trackedCount()).toBe(1)
    await check({
      directory,
      owner,
      start,
      child(action) {
        const running = spawnKeeper(host, storageId, root, now, action)
        children.push(running)
        return running
      },
      due() {
        now += 60 * 60_000 - CACHE_KEEP_PREWARM_LEAD_MS + 1
      },
      saved: () =>
        readdir(directory).then(async (files) => {
          return Promise.all(
            files
              .filter((name) => name.endsWith('.json.gz'))
              .map(async (name) => {
                const record = JSON.parse(
                  gunzipSync(await readFile(join(directory, name))).toString(),
                )
                return record.bodyText as string
              }),
          )
        }),
    })
  } finally {
    for (const { child } of children) {
      if (child.exitCode === null) child.kill()
      await child.exited
    }
    for (const dispose of disposals.reverse()) await dispose()
    if (dataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = dataHome
    await rm(root, { recursive: true, force: true })
  }
}

test.each(['opencode1', 'opencode2'] as const)(
  '%s yields a restore-only claim to a real turn in another process',
  (host) =>
    withRestoredOwner(host, async ({ owner, child, due, saved }) => {
      const working = child('turn')
      expect(await working.online).toEqual({ tracked: 1, sent: 1 })
      expect((await saved())[0]).toContain('A new real turn')
      due()
      const routing = Symbol.for('cortexkit.routing')
      const globals = globalThis as Record<symbol, unknown>
      const previous = globals[routing]
      const reports: { kind: string }[] = []
      globals[routing] = () => ({
        cache: () => null,
        report: (report: { kind: string }) => reports.push(report),
      })
      try {
        await owner.manager.tick()
        await Bun.sleep(0)
        expect(
          reports.filter(({ kind }) => kind === 'cache_warm_stopped'),
        ).toEqual([])
      } finally {
        if (previous === undefined) delete globals[routing]
        else globals[routing] = previous
      }
      expect(owner.sent()).toBe(0)
      expect(owner.manager.trackedCount()).toBe(0)
      await working.close()
    }),
)

test.each(['opencode1', 'opencode2'] as const)(
  '%s keeps the claim when its restoring process accepts a real turn',
  (host) =>
    withRestoredOwner(host, async ({ owner, child, due, saved }) => {
      expect(await owner.prepare('Real turn in the owner')).toEqual({
        tracked: true,
      })
      due()
      await owner.manager.tick()
      expect(owner.sent()).toBe(1)
      expect((await saved())[0]).toContain('Real turn in the owner')
      const contender = child('turn')
      expect(await contender.online).toEqual({ tracked: 1, sent: 0 })
      expect((await saved())[0]).toContain('Real turn in the owner')
      await contender.close()
    }),
)

test('OpenCode 1 replaces an older in-process lease on a new accepted turn', () =>
  withRestoredOwner('opencode1', async ({ owner, start, saved }) => {
    const successor = await start()
    expect(await successor.prepare('New plugin turn')).toEqual({
      tracked: true,
    })
    expect(owner.manager.trackedCount()).toBe(0)
    expect(successor.manager.trackedCount()).toBe(1)
    await successor.dispose()
    expect((await saved())[0]).toContain('New plugin turn')
  }))

test.each(['opencode1', 'opencode2'] as const)(
  '%s forgets a saved session from a non-owner after its startup scan',
  (host) =>
    withRestoredOwner(host, async ({ owner, child, start, saved }) => {
      const deleting = child()
      expect(await deleting.online).toEqual({ tracked: 0, sent: 0 })
      await owner.dispose()
      expect(await saved()).toHaveLength(1)
      await deleting.close('delete')
      expect(await saved()).toEqual([])
      expect((await start()).manager.trackedCount()).toBe(0)
    }),
)

test.each(['opencode1', 'opencode2'] as const)(
  '%s removes its own saved record on bare manager untrack',
  (host) =>
    withRestoredOwner(host, async ({ owner, child, start, saved }) => {
      await owner.dispose()
      const successor = child()
      expect(await successor.online).toEqual({ tracked: 1, sent: 0 })
      expect(await saved()).toHaveLength(1)
      await successor.close('untrack')
      expect(await saved()).toEqual([])
      expect((await start()).manager.trackedCount()).toBe(0)
    }),
)

test.each(['opencode1', 'opencode2'] as const)(
  '%s honors deletion from another process before warming',
  (host) =>
    withRestoredOwner(host, async ({ owner, child, due, saved }) => {
      const deleting = child()
      expect(await deleting.online).toEqual({ tracked: 0, sent: 0 })
      await deleting.close('delete')
      due()
      await owner.manager.tick()
      expect(owner.sent()).toBe(0)
      expect(owner.manager.trackedCount()).toBe(0)
      expect(await saved()).toEqual([])
    }),
)

test.each(['opencode1', 'opencode2'] as const)(
  '%s closes within its grace while another process holds the session lock',
  (host) =>
    withRestoredOwner(
      host,
      async ({ owner, child, start, saved, directory }) => {
        await owner.dispose()
        const closing = child()
        expect(await closing.online).toEqual({ tracked: 1, sent: 0 })
        const session = createHash('sha256').update(SESSION).digest('hex')
        const lock = await acquireRefreshFileLock({
          path: join(`${directory}.claims`, `${session}.claim.json`),
          name: 'cachekeep-session',
          ttlMs: 10_000,
          renew: true,
        })
        if (!lock) throw new Error('The session lock was not free')
        try {
          // Without a common limit, the save and the claim release each wait
          // two seconds for this lock.
          expect(await closing.close('unsaved turn')).toBeLessThan(1_500)
        } finally {
          await lock.release()
        }
        // Only the unsaved turn is lost. The claim of the ended process does not
        // keep the next start from restoring what was saved before.
        expect((await start()).manager.trackedCount()).toBe(1)
        expect(await saved()).toHaveLength(1)
        expect((await saved())[0]).not.toContain('Unsaved turn')
      },
    ),
)

test('OpenCode 1 gives up its claim and stops saving after a close that ran out of time', () =>
  withRestoredOwner('opencode1', async ({ owner, child, saved, directory }) => {
    const session = createHash('sha256').update(SESSION).digest('hex')
    const claim = join(`${directory}.claims`, `${session}.claim.json`)
    const lock = await acquireRefreshFileLock({
      path: claim,
      name: 'cachekeep-session',
      ttlMs: 10_000,
      renew: true,
    })
    if (!lock) throw new Error('The session lock was not free')
    await owner.prepare('Unsaved turn')
    await owner.dispose()
    await lock.release()
    // This process goes on running, so its claim must go away by itself.
    while (await Bun.file(claim).exists()) await Bun.sleep(20)
    expect((await saved())[0]).not.toContain('Unsaved turn')
    expect(await child().online).toEqual({ tracked: 1, sent: 0 })
  }))

const heldBodies = ({ store }: Awaited<ReturnType<typeof openKeeper>>) =>
  (['latest', 'committed'] as const).flatMap((name) =>
    [...(Reflect.get(store, name) as Map<string, { body?: KeptBody }>)].flatMap(
      ([, { body }]) => (body ? [body] : []),
    ),
  )

test.each(['opencode1', 'opencode2'] as const)(
  '%s keeps no request text of a closed session and restores it from disk',
  (host) =>
    withRestoredOwner(host, async ({ owner, start, saved }) => {
      await owner.prepare('Last turn')
      await owner.store.drain()
      const body = owner.manager.trackedRequest(SESSION)!.body
      expect(heldBodies(owner)).toContain(body)
      expect(body.unsealedText()).toBeUndefined()
      await owner.dispose()
      expect(heldBodies(owner)).toEqual([])

      const next = await start()
      expect(await next.manager.trackedRequest(SESSION)?.body.text()).toContain(
        'Last turn',
      )
      expect((await saved())[0]).toContain('Last turn')
      // The same OpenCode 2 keeper takes the session back without saving again.
      if (host === 'opencode2')
        expect(next.store.isCommitted(SESSION)).toBe(true)
    }),
)
