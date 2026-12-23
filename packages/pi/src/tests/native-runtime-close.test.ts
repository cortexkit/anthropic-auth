import { expect, spyOn } from 'bun:test'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { StickySessionRouter } from '@cortexkit/anthropic-auth-core'
import { acquireRefreshFileLock } from '@cortexkit/common-auth/fs'
import { createTestLifetimeSuite } from '../../../core/src/tests/test-lifetime.ts'
import { closePiNativeRuntime, getPiNativeRuntime } from '../native.ts'
import { clearPiStickyRoutingSession } from '../stream.ts'
import { saveNativePiFixture } from './native-fixture.ts'

const { test, gate, deferCleanup, trackDetached } = createTestLifetimeSuite()

test('Pi shutdown joins a quota drain from an evicted runtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-evicted-runtime-'))
  const paths = Array.from({ length: 17 }, (_, index) =>
    join(root, `${index}.json`),
  )
  const drain = gate()
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  deferCleanup(async () => {
    drain.open()
    await Promise.all(paths.map((path) => closePiNativeRuntime(path)))
  })
  const first = getPiNativeRuntime(paths[0]!)
  const close = first.close.bind(first)
  const closing = drain.wait.then(close)
  const spy = spyOn(first, 'close').mockReturnValue(closing)
  deferCleanup(() => spy.mockRestore())
  trackDetached(closing)
  for (const path of paths.slice(1)) getPiNativeRuntime(path)
  expect(spy).toHaveBeenCalledTimes(1)
  let finished = false
  const shutdown = closePiNativeRuntime(paths[0]!).then(() => {
    finished = true
  })
  trackDetached(shutdown)
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(finished).toBe(false)
  } finally {
    drain.open()
  }
  await shutdown
  expect(finished).toBe(true)
})

test('Pi closes and evicts a shared sticky router only after its last owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-shared-sticky-router-'))
  const path = join(root, 'routing.json')
  const firstPath = join(root, 'first', 'accounts.json')
  const secondPath = join(root, 'second', 'accounts.json')
  const env = [
    'PI_CODING_AGENT_DIR',
    'OPENCODE_ANTHROPIC_AUTH_STATE_FILE',
  ] as const
  const previous = env.map((key) => process.env[key])
  deferCleanup(() => {
    for (const [i, key] of env.entries()) {
      const value = previous[i]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  deferCleanup(async () => {
    await Promise.all([
      closePiNativeRuntime(firstPath),
      closePiNativeRuntime(secondPath),
    ])
  })
  for (const storagePath of [firstPath, secondPath])
    await saveNativePiFixture({ version: 1, accounts: [] }, storagePath)
  function select(storagePath: string) {
    process.env.PI_CODING_AGENT_DIR = dirname(storagePath)
    process.env.OPENCODE_ANTHROPIC_AUTH_STATE_FILE = join(
      dirname(storagePath),
      'anthropic-auth-state.json',
    )
  }
  const clock = performance.now.bind(performance)
  let expireAtCall = false
  let afterDeadline = false
  const now = spyOn(performance, 'now').mockImplementation(
    () => clock() + (afterDeadline ? 5_001 : 0),
  )
  deferCleanup(() => now.mockRestore())
  const register = (storagePath: string) => {
    select(storagePath)
    const native = getPiNativeRuntime(storagePath)
    const store = spyOn(native, 'routingStorage').mockResolvedValue({ path })
    deferCleanup(() => store.mockRestore())
    return native.service().then((runtime) => {
      const service = spyOn(native, 'service').mockResolvedValue({
        ...runtime,
        onLockEvent(event) {
          if (
            expireAtCall &&
            event.name === 'write' &&
            event.type === 'contended'
          )
            afterDeadline = true
        },
      })
      deferCleanup(() => service.mockRestore())
    })
  }
  const seen: StickySessionRouter[] = []
  const clear = StickySessionRouter.prototype.clear
  const observe = spyOn(
    StickySessionRouter.prototype,
    'clear',
  ).mockImplementation(function (this: StickySessionRouter, id) {
    seen.push(this)
    return clear.call(this, id)
  })
  deferCleanup(() => observe.mockRestore())
  const timers: (() => void)[] = []
  const handles: ReturnType<typeof setTimeout>[] = []
  const schedule = globalThis.setTimeout
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((
    run: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms !== 2_000) return schedule(run, ms, ...args)
    const handle = schedule(() => {}, 60_000)
    handles.push(handle)
    timers.push(() => run(...args))
    return handle
  }) as unknown as typeof globalThis.setTimeout)
  deferCleanup(() => {
    timer.mockRestore()
    for (const handle of handles) clearTimeout(handle)
  })
  await register(firstPath)
  await register(secondPath)
  select(firstPath)
  await clearPiStickyRoutingSession(firstPath, 'owned-by-first')
  select(secondPath)
  await clearPiStickyRoutingSession(secondPath, 'owned-by-second')
  const shared = seen[0]!
  expect(seen).toEqual([shared, shared])
  await shared.drain()
  const close = spyOn(shared, 'close')
  deferCleanup(() => close.mockRestore())

  async function refuse(session: string) {
    const lock = await acquireRefreshFileLock({
      name: 'write',
      path,
      ttlMs: 60_000,
    })
    if (!lock) throw new Error('Fixture lock not acquired')
    try {
      expireAtCall = true
      await clearPiStickyRoutingSession(secondPath, session)
      await shared.drain()
      expect(afterDeadline).toBe(true)
    } finally {
      expireAtCall = false
      afterDeadline = false
      await lock.release()
    }
  }

  await refuse('retry-after-first-close')
  expect(timers).toHaveLength(1)
  const before = await stat(path, { bigint: true })
  await closePiNativeRuntime(firstPath)
  expect(close).not.toHaveBeenCalled()
  timers[0]?.()
  await shared.drain()
  const retried = await stat(path, { bigint: true })
  expect(retried.ino).not.toBe(before.ino)

  await refuse('cancel-at-final-close')
  expect(timers).toHaveLength(2)
  await closePiNativeRuntime(secondPath)
  expect(close).toHaveBeenCalledTimes(1)
  timers[1]?.()
  await shared.drain()
  expect((await stat(path, { bigint: true })).ino).toBe(retried.ino)

  await register(secondPath)
  await clearPiStickyRoutingSession(secondPath, 'after-reload')
  const fresh = seen.at(-1)!
  expect(fresh).not.toBe(shared)
  await fresh.drain()
  expect((await stat(path, { bigint: true })).ino).not.toBe(retried.ino)
})
