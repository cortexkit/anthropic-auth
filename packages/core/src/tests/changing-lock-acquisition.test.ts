import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as lockFs from '@cortexkit/common-auth/fs'
import { MessageThreadTailStore } from '../message-thread-tail-store.ts'
import { joinNativePoolWrite } from '../native-transient-account.ts'
import { resolveNativePoolPaths } from '../pool-paths.ts'
import { StateLayoutLockStack } from '../state-layout-io.ts'
import {
  changingLockError,
  lockPermissionError,
} from './changing-lock-fixture.ts'

const cases = ['transient', 'persistent', 'permission'] as const

test.each(cases)('state layout handles a %s lock error', async (kind) => {
  const root = await mkdtemp(join(tmpdir(), 'changing-layout-lock-'))
  const prior = { path: join(root, 'a'), name: 'write' }
  const target = { path: join(root, 'b'), name: 'write', timeoutMs: 1_000 }
  const first =
    kind === 'permission'
      ? lockPermissionError(target.path, target.name)
      : changingLockError(target.path, target.name)
  const acquire = lockFs.acquireRefreshFileLock
  const stack = new StateLayoutLockStack()
  let time = 0
  let attempts = 0
  const asserted: string[] = []
  const clock = spyOn(performance, 'now').mockImplementation(() => time)
  const spy = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
    async (options) => {
      if (options.path === target.path) {
        attempts++
        if (attempts === 1) throw first
        if (kind === 'persistent') {
          time = target.timeoutMs
          throw changingLockError(target.path, target.name)
        }
      }
      const lock = await acquire(options)
      return (
        lock && {
          ...lock,
          async assertOwned() {
            await lock.assertOwned()
            asserted.push(options.path)
          },
        }
      )
    },
  )
  try {
    await stack.acquire(prior)
    if (kind === 'transient') {
      await stack.acquire(target)
      expect(asserted).toEqual([prior.path, prior.path, target.path])
      expect(stack.heldLocks()).toEqual([
        prior,
        { path: target.path, name: target.name },
      ])
    } else {
      await expect(stack.acquire(target)).rejects.toBe(first)
      expect(stack.heldLocks()).toEqual([prior])
    }
    expect(attempts).toBe(kind === 'permission' ? 1 : 2)
  } finally {
    spy.mockRestore()
    clock.mockRestore()
    await stack.releaseAll()
    await rm(root, { recursive: true, force: true })
  }
})

test.each([...cases, 'cancelled'] as const)(
  'pool write join handles a %s lock error',
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'changing-join-lock-'))
    const paths = await resolveNativePoolPaths(
      join(root, 'config.json'),
      join(root, 'state.json'),
    )
    const name = 'pool-state'
    const first =
      kind === 'permission'
        ? lockPermissionError(paths.state, name)
        : changingLockError(paths.state, name)
    const acquire = lockFs.acquireRefreshFileLock
    const controller = new AbortController()
    const cancelled = new Error('test join cancelled')
    let time = 0
    let attempts = 0
    const released: string[] = []
    const clock = spyOn(performance, 'now').mockImplementation(() => time)
    const spy = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
      async (options) => {
        if (options.path === paths.state) {
          attempts++
          if (attempts === 1) {
            if (kind === 'cancelled') controller.abort(cancelled)
            throw first
          }
          if (kind === 'persistent') {
            time = 2_000
            throw changingLockError(paths.state, name)
          }
        }
        const lock = await acquire(options)
        return (
          lock && {
            ...lock,
            async release() {
              await lock.release()
              released.push(options.path)
            },
          }
        )
      },
    )
    try {
      const joined = joinNativePoolWrite(paths, [controller.signal], () =>
        controller.signal.throwIfAborted(),
      )
      if (kind === 'transient') await expect(joined).resolves.toBe('joined')
      else
        await expect(joined).rejects.toBe(
          kind === 'cancelled' ? cancelled : first,
        )
      expect(attempts).toBe(
        kind === 'permission' || kind === 'cancelled' ? 1 : 2,
      )
      expect(released).toEqual(
        kind === 'transient' ? [paths.state, paths.config] : [paths.config],
      )
    } finally {
      spy.mockRestore()
      clock.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  },
)

test.each([...cases, 'closed'] as const)(
  'thread tails handle a %s lock error',
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'changing-tail-lock-'))
    const store = new MessageThreadTailStore('opencode2', root)
    // Call withWriteLock directly: the background queue intentionally
    // swallows errors, and drain can retire work before the full retry budget.
    await store['directoryReady'](true)
    const path = join(store.directory, 'tails')
    const first =
      kind === 'permission'
        ? lockPermissionError(path, 'write')
        : changingLockError(path, 'write')
    const acquire = lockFs.acquireRefreshFileLock
    let attempts = 0
    let writes = 0
    const spy = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
      async (options) => {
        expect(options).toMatchObject({ path, name: 'write', renew: true })
        attempts++
        if (attempts === 1) {
          if (kind === 'closed') store.close()
          throw first
        }
        if (kind === 'persistent') throw changingLockError(path, 'write')
        return acquire(options)
      },
    )
    try {
      const writing = store['withWriteLock'](
        store['writeGeneration'],
        async (assertOwned) => {
          await assertOwned()
          writes++
        },
      )
      if (kind === 'transient') {
        await expect(writing).resolves.toBe(true)
        expect(writes).toBe(1)
      } else {
        if (kind === 'closed')
          await expect(writing).rejects.toThrow('Thread tail work was retired')
        else await expect(writing).rejects.toBe(first)
        expect(writes).toBe(0)
      }
      expect(attempts).toBe(
        kind === 'persistent' ? 11 : kind === 'transient' ? 2 : 1,
      )
    } finally {
      spy.mockRestore()
      store.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)
