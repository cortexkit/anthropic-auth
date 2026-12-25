import { describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import * as filesystem from 'node:fs/promises'
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as lockFs from '@cortexkit/common-auth/fs'
import { logger } from '../logger.ts'
import {
  type FullCacheTail,
  MessageThreadTailStore,
} from '../message-thread-tail-store.ts'
import {
  type MessageThreadInput,
  MessageThreadTracker,
  messageThreadBetas,
  messageThreadCachePrefix,
  prepareMessageThreadRequest,
} from '../message-threads.ts'
import * as ownerOnly from '../owner-only.ts'

const boundaryTail: FullCacheTail = {
  identity: 'a'.repeat(64),
  messageIndex: 0,
  blockPath: [0],
  prefix: 'b'.repeat(64),
  control: { type: 'ephemeral' },
  acceptedAt: 1_000,
}
const boundaryName = `${createHash('sha256').update('session').digest('hex')}.json`
const replacementTail = { ...boundaryTail, acceptedAt: 1_001 }

function isTailStage(path: string, target: string) {
  return target.startsWith(`${path}.`) && target.endsWith('.tmp')
}

function failTailStage(path: string, message: string) {
  const create = ownerOnly.createWindowsOwnerOnly
  let attempts = 0
  // Both writers call this before staging, including the fallback to writeFile.
  const spy = spyOn(ownerOnly, 'createWindowsOwnerOnly').mockImplementation(
    async (target, bytes, options) => {
      if (isTailStage(path, target)) {
        attempts++
        throw new Error(message)
      }
      return create(target, bytes, options)
    },
  )
  return {
    spy,
    get attempts() {
      return attempts
    },
  }
}

function observeLeaseRelease(
  lease: NonNullable<Awaited<ReturnType<typeof lockFs.acquireRefreshFileLock>>>,
  completed: () => void,
) {
  return {
    ...lease,
    async release() {
      try {
        await lease.release()
      } finally {
        completed()
      }
    },
  }
}

test.each(['observed', 'unobserved'] as const)(
  'a plain delete respects a same-millisecond peer tail that was %s before submission',
  async (order) => {
    const root = await mkdtemp(join(tmpdir(), 'thread-tail-plain-delete-'))
    const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
    const peer = new MessageThreadTailStore('opencode2', root, () => 1_010)
    const path = join(store.directory, boundaryName)
    try {
      peer.changed('session', boundaryTail, false)
      await peer.drain()
      if (order === 'observed')
        expect(await store.load('session')).toEqual({
          continued: false,
          tail: boundaryTail,
        })
      const { ctimeMs } = await stat(path)

      const clock = spyOn(Date, 'now').mockReturnValue(Math.floor(ctimeMs))
      try {
        store.changed('session', undefined, false)
      } finally {
        clock.mockRestore()
      }
      await store.drain()

      expect(await readdir(store.directory)).toEqual(
        order === 'observed' ? [] : [boundaryName],
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

test('a plain delete leaves a same-millisecond peer replacement published after submission', async () => {
  const root = await mkdtemp(join(tmpdir(), 'thread-tail-plain-delete-peer-'))
  const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
  const peer = new MessageThreadTailStore('opencode2', root, () => 1_010)
  const path = join(store.directory, boundaryName)
  const staged = `${path}.peer`
  try {
    peer.changed('session', boundaryTail, false)
    await peer.drain()
    expect(await store.load('session')).toEqual({
      continued: false,
      tail: boundaryTail,
    })
    await writeFile(
      staged,
      JSON.stringify({
        v: 1,
        continued: true,
        withoutBetas: true,
        tail: replacementTail,
      }),
      { mode: 0o600 },
    )

    const submittedAt = Date.now()
    const lstat = filesystem.lstat
    let replaced = false
    const statAfterPublish = async (...args: Parameters<typeof lstat>) => {
      if (args[0] !== path) return lstat(...args)
      // Simulate a writer without the lease publishing after submission
      // but before the delete observes the path.
      if (!replaced) {
        await filesystem.rename(staged, path)
        replaced = true
      }
      const current = await lstat(...args)
      if (typeof current.ctimeMs === 'number')
        current.ctimeMs = submittedAt + 0.5
      return current
    }
    const inspect = spyOn(filesystem, 'lstat').mockImplementation(
      statAfterPublish as typeof lstat,
    )
    try {
      const clock = spyOn(Date, 'now').mockReturnValue(submittedAt)
      try {
        store.changed('session', undefined, false)
      } finally {
        clock.mockRestore()
      }
      await store.drain()
    } finally {
      inspect.mockRestore()
    }

    expect(await store.load('session')).toEqual({
      continued: true,
      tail: replacementTail,
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.each(['in flight', 'parked'] as const)(
  'a failed replacing save honors a delete that is %s',
  async (state) => {
    const root = await mkdtemp(join(tmpdir(), 'thread-tail-delete-boundary-'))
    const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
    const path = join(store.directory, boundaryName)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const acquire = lockFs.acquireRefreshFileLock
    const write = filesystem.writeFile
    let attempts = 0
    let failed = false
    try {
      store.changed('session', boundaryTail, false)
      await store.drain()
      const { ctimeMs } = await stat(path)
      while (Date.now() <= ctimeMs) await Bun.sleep(1)

      const lock = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
        async (options) => {
          if (
            options.path === join(store.directory, 'tails') &&
            ++attempts === 1
          ) {
            entered.resolve()
            if (state === 'in flight') await release.promise
            return null
          }
          return acquire(options)
        },
      )
      const stage = spyOn(filesystem, 'writeFile').mockImplementation(
        async (target, data, options) => {
          if (typeof target === 'string' && target.startsWith(`${path}.`)) {
            failed = true
            throw new Error('Cannot stage the replacing tail')
          }
          return write(target, data, options)
        },
      )
      try {
        store.changed('session', undefined, false)
        await entered.promise
        // Let the denied lease settle and schedule its retry before replacing it.
        if (state === 'parked')
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
        expect(attempts).toBe(1)
        store.changed('session', replacementTail, true)
        release.resolve()
        await store.drain()

        expect(failed).toBe(true)
        expect(await store.load('session')).toBeUndefined()
      } finally {
        release.resolve()
        await store.drain()
        stage.mockRestore()
        lock.mockRestore()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

test.each(['this store', 'a peer store'] as const)(
  'a failed replacing save distinguishes a same-millisecond publication by %s',
  async (publisher) => {
    const root = await mkdtemp(join(tmpdir(), 'thread-tail-same-millisecond-'))
    const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
    const prior =
      publisher === 'this store'
        ? store
        : new MessageThreadTailStore('opencode2', root, () => 1_010)
    const path = join(store.directory, boundaryName)
    const write = filesystem.writeFile
    let failed = false
    try {
      prior.changed('session', boundaryTail, false)
      await prior.drain()
      const { ctimeMs } = await stat(path)
      const stage = spyOn(filesystem, 'writeFile').mockImplementation(
        async (target, data, options) => {
          if (typeof target === 'string' && target.startsWith(`${path}.`)) {
            failed = true
            throw new Error('Cannot stage the replacing tail')
          }
          return write(target, data, options)
        },
      )
      try {
        const clock = spyOn(Date, 'now').mockReturnValue(Math.floor(ctimeMs))
        try {
          store.changed('session', undefined, false)
          store.changed('session', replacementTail, true)
        } finally {
          clock.mockRestore()
        }
        await store.drain()

        expect(failed).toBe(true)
        expect(await store.load('session')).toEqual(
          publisher === 'this store'
            ? undefined
            : { continued: false, tail: boundaryTail },
        )
      } finally {
        stage.mockRestore()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

test('a retried replacement that cannot stage still removes the queued delete target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'thread-tail-retried-replacement-'))
  const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
  const path = join(store.directory, boundaryName)
  const leasePath = join(store.directory, 'tails')
  const completed = Promise.withResolvers<void>()
  const acquire = lockFs.acquireRefreshFileLock
  let attempts = 0
  try {
    store.changed('session', boundaryTail, false)
    await store.drain()
    const { ctimeMs } = await stat(path)
    const lock = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
      async (options) => {
        if (options.path !== leasePath) return acquire(options)
        if (++attempts === 1) return null
        const lease = await acquire(options)
        return lease && observeLeaseRelease(lease, completed.resolve)
      },
    )
    const stage = failTailStage(path, 'Cannot stage the retried tail')
    try {
      const clock = spyOn(Date, 'now').mockReturnValue(Math.ceil(ctimeMs) + 1)
      try {
        store.changed('session', undefined, false)
        store.changed('session', replacementTail, true)
      } finally {
        clock.mockRestore()
      }
      await completed.promise

      expect(attempts).toBe(2)
      expect(stage.attempts).toBe(1)
      expect(await readdir(store.directory)).toEqual([])
    } finally {
      await completed.promise
      stage.spy.mockRestore()
      lock.mockRestore()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.each([
  [
    'a plain delete preserves an equal-ctime peer published while it waits for the lease',
    false,
  ],
  ['a replacement after a denied delete preserves an equal-ctime peer', true],
] as const)('%s', async (_name, replace) => {
  const root = await mkdtemp(join(tmpdir(), 'thread-tail-equal-ctime-'))
  const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
  const path = join(store.directory, boundaryName)
  const staged = `${path}.peer`
  const leasePath = join(store.directory, 'tails')
  const peer = {
    v: 1,
    continued: true,
    withoutBetas: true,
    tail: replacementTail,
  }
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const completed = Promise.withResolvers<void>()
  const acquire = lockFs.acquireRefreshFileLock
  const inspect = filesystem.lstat
  let attempts = 0
  try {
    store.changed('session', boundaryTail, false)
    await store.drain()
    await writeFile(staged, JSON.stringify(peer), { mode: 0o600 })
    const original = await stat(path)
    const incoming = await stat(staged)
    expect(incoming.dev).toBe(original.dev)
    expect(incoming.ino).not.toBe(original.ino)
    const queuedAt = Math.ceil(original.ctimeMs) + 1
    const simulateCtimeLag = async (...args: Parameters<typeof inspect>) => {
      const current = await inspect(...args)
      if (args[0] === path && typeof current.ctimeMs === 'number')
        current.ctimeMs = queuedAt - 1
      return current
    }
    const metadata = spyOn(filesystem, 'lstat').mockImplementation(
      simulateCtimeLag as typeof inspect,
    )
    const lock = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
      async (options) => {
        if (options.path !== leasePath) return acquire(options)
        if (++attempts === 1) {
          entered.resolve()
          await release.promise
          if (replace) return null
        }
        const lease = await acquire(options)
        return lease && observeLeaseRelease(lease, completed.resolve)
      },
    )
    const stage = failTailStage(path, 'Cannot stage the replacing tail')
    try {
      const clock = spyOn(Date, 'now').mockReturnValue(queuedAt)
      try {
        store.changed('session', undefined, false)
      } finally {
        clock.mockRestore()
      }
      await entered.promise
      await filesystem.rename(staged, path)
      if (replace) store.changed('session', boundaryTail, false)
      release.resolve()
      await completed.promise

      expect(attempts).toBe(replace ? 2 : 1)
      expect(stage.attempts).toBe(replace ? 1 : 0)
      expect(await readdir(store.directory)).toEqual([boundaryName])
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(peer)
    } finally {
      release.resolve()
      await completed.promise
      stage.spy.mockRestore()
      lock.mockRestore()
      metadata.mockRestore()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.each(['failed', 'successful'] as const)(
  'a %s replacing save preserves the queued delete boundary for a settled tail',
  async (replacement) => {
    const root = await mkdtemp(join(tmpdir(), 'thread-tail-replacing-save-'))
    const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
    const path = join(store.directory, boundaryName)
    const write = filesystem.writeFile
    let stagingAttempts = 0
    const stage = spyOn(filesystem, 'writeFile').mockImplementation(
      async (target, data, options) => {
        if (
          typeof target === 'string' &&
          target.startsWith(`${path}.`) &&
          target.endsWith('.tmp')
        ) {
          stagingAttempts++
          if (stagingAttempts === 2 && replacement === 'failed')
            throw new Error('Cannot stage the replacing tail')
        }
        return write(target, data, options)
      },
    )
    const remove = spyOn(filesystem, 'rm')
    const rename = spyOn(filesystem, 'rename')
    try {
      store.changed('session', boundaryTail, false)
      await store.drain()
      expect(await store.load('session')).toEqual({
        continued: false,
        tail: boundaryTail,
      })
      const { ctimeMs } = await stat(path)
      // The store treats a file from the same millisecond as ambiguous.
      while (Date.now() <= ctimeMs) await Bun.sleep(1)

      store.changed('session', undefined, false)
      store.changed('session', replacementTail, true)
      await store.drain()

      expect(stagingAttempts).toBe(2)
      if (replacement === 'failed') {
        expect(await store.load('session')).toBeUndefined()
        expect(await readdir(store.directory)).toEqual([])
      } else {
        expect(await store.load('session')).toEqual({
          continued: true,
          tail: replacementTail,
        })
        expect(await readdir(store.directory)).toEqual([boundaryName])
        expect(rename.mock.calls.filter(([, to]) => to === path)).toHaveLength(
          2,
        )
        expect(remove.mock.calls.some(([target]) => target === path)).toBe(
          false,
        )
      }
    } finally {
      await store.drain()
      rename.mockRestore()
      remove.mockRestore()
      stage.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  },
)

test.each(['the active local save', 'a newer peer save'] as const)(
  'a failed replacing rename honors the queued delete boundary for %s',
  async (lastWriter) => {
    const root = await mkdtemp(join(tmpdir(), 'thread-tail-replacing-rename-'))
    const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
    const peer = new MessageThreadTailStore(
      'opencode2',
      join(root, 'peer'),
      () => 1_010,
    )
    const path = join(store.directory, boundaryName)
    const peerTail = { ...boundaryTail, acceptedAt: 1_002 }
    const entered = Promise.withResolvers<boolean>()
    const release = Promise.withResolvers<void>()
    const rename = filesystem.rename
    const peerWrites = lastWriter === 'a newer peer save'
    let attempts = 0
    let published = false
    const move = spyOn(filesystem, 'rename').mockImplementation(
      async (src, dest) => {
        if (dest !== path) return rename(src, dest)
        if (++attempts !== 1)
          throw new Error('Cannot rename the replacing tail')
        entered.resolve(true)
        await release.promise
        await rename(src, dest)
        published = true
        // An older host can replace the file without taking the write lease.
        if (peerWrites) await rename(join(peer.directory, boundaryName), path)
      },
    )
    try {
      if (peerWrites) {
        peer.changed('session', peerTail, true)
        await peer.drain()
      }
      store.changed('session', boundaryTail, false)
      expect(
        await Promise.race([entered.promise, store.drain().then(() => false)]),
      ).toBe(true)

      store.changed('session', undefined, false)
      store.changed('session', replacementTail, true)
      const submittedAt = Date.now()
      while (Date.now() <= submittedAt + 1) await Bun.sleep(1)
      release.resolve()
      await store.drain()

      expect(published).toBe(true)
      expect(attempts).toBe(2)
      if (peerWrites) {
        expect(await readdir(store.directory)).toEqual([boundaryName])
        expect((await stat(path)).ctimeMs).toBeGreaterThan(submittedAt)
        expect(await store.load('session')).toEqual({
          continued: true,
          tail: peerTail,
        })
      } else {
        expect(await store.load('session')).toBeUndefined()
        expect(await readdir(store.directory)).toEqual([])
      }
    } finally {
      release.resolve()
      await Promise.all([store.drain(), peer.drain()])
      move.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  },
)

test('a held tail rename writes only the first and newest tails in a burst', async () => {
  const root = await mkdtemp(join(tmpdir(), 'thread-tail-coalescing-'))
  const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const renamed: number[] = []
  const rename = filesystem.rename
  const spy = spyOn(filesystem, 'rename').mockImplementation(
    async (src, dest) => {
      if (typeof dest === 'string' && dest.startsWith(`${store.directory}/`)) {
        const { tail } = JSON.parse(await readFile(src, 'utf8'))
        renamed.push(tail.acceptedAt)
        if (renamed.length === 1) {
          entered.resolve()
          await release.promise
        }
      }
      return rename(src, dest)
    },
  )
  const tail = (acceptedAt: number): FullCacheTail => ({
    identity: 'a'.repeat(64),
    messageIndex: 0,
    blockPath: [0],
    prefix: 'b'.repeat(64),
    control: { type: 'ephemeral' },
    acceptedAt,
  })
  try {
    store.changed('session', tail(1_000), false)
    await Promise.race([entered.promise, store.drain()])
    expect(renamed).toEqual([1_000])
    for (let i = 1; i < 10; i++) store.changed('session', tail(1_000 + i), true)
    release.resolve()
    await store.drain()
    expect(await store.load('session')).toEqual({
      continued: true,
      tail: tail(1_009),
    })
    expect(renamed).toEqual([1_000, 1_009])
  } finally {
    release.resolve()
    await store.drain()
    spy.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('tail queue keeps the newest queued save for each path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'thread-tail-per-path-'))
  const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
  const pathFor = (session: string) =>
    join(
      store.directory,
      `${createHash('sha256').update(session).digest('hex')}.json`,
    )
  const firstPath = pathFor('first')
  const secondPath = pathFor('second')
  const markerPath = pathFor('marker')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const initialWrite = Promise.withResolvers<void>()
  const markerWrite = Promise.withResolvers<void>()
  let joined = initialWrite.promise
  let initialLease = true
  let markerRenamed = false
  const acquire = lockFs.acquireRefreshFileLock
  const lock = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
    async (options) => {
      const lease = await acquire(options)
      if (options.path !== join(store.directory, 'tails') || !lease)
        return lease
      const initial = initialLease
      initialLease = false
      return observeLeaseRelease(lease, () => {
        if (initial) initialWrite.resolve()
        if (markerRenamed) markerWrite.resolve()
      })
    },
  )
  const rename = filesystem.rename
  let held = false
  const move = spyOn(filesystem, 'rename').mockImplementation(
    async (src, dest) => {
      if (!held && dest === firstPath) {
        held = true
        entered.resolve()
        await release.promise
      }
      if (dest === markerPath) markerRenamed = true
      await rename(src, dest)
    },
  )
  try {
    store.changed('first', boundaryTail, false)
    expect(
      await Promise.race([
        entered.promise.then(() => 'held'),
        initialWrite.promise.then(() => 'finished'),
      ]),
    ).toBe('held')
    const first = { ...boundaryTail, acceptedAt: 1_004 }
    const second = { ...boundaryTail, acceptedAt: 1_003 }
    store.changed('first', replacementTail, true)
    store.changed('second', boundaryTail, false)
    store.changed('second', second, true)
    store.changed('first', first, true)
    // The marker runs after both queued paths. Waiting for its lease to be
    // released lets us check both files even if one save did not publish.
    store.changed('marker', boundaryTail, false)
    joined = markerWrite.promise
    release.resolve()
    await joined

    expect(JSON.parse(await readFile(firstPath, 'utf8'))).toEqual({
      v: 1,
      continued: true,
      withoutBetas: true,
      tail: first,
    })
    expect(JSON.parse(await readFile(secondPath, 'utf8'))).toEqual({
      v: 1,
      continued: true,
      withoutBetas: true,
      tail: second,
    })
  } finally {
    release.resolve()
    await joined
    move.mockRestore()
    lock.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test.each(['save', 'delete'] as const)(
  'a contended tail %s retry leaves a newer peer boundary intact',
  async (change) => {
    const root = await mkdtemp(join(tmpdir(), 'thread-tail-retry-recency-'))
    const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
    const peer = new MessageThreadTailStore('opencode2', root, () => 1_010)
    const original: FullCacheTail = {
      identity: 'a'.repeat(64),
      messageIndex: 0,
      blockPath: [0],
      prefix: 'b'.repeat(64),
      control: { type: 'ephemeral' },
      acceptedAt: 1_000,
    }
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const retried = Promise.withResolvers<void>()
    const acquire = lockFs.acquireRefreshFileLock
    let attempts = 0
    store.changed('session', original, false)
    await store.drain()
    const spy = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
      async (options) => {
        if (options.path === join(store.directory, 'tails')) {
          attempts++
          if (attempts === 1) {
            entered.resolve()
            await release.promise
            return null
          }
          if (attempts === 3) retried.resolve()
        }
        return acquire(options)
      },
    )
    try {
      const old = { ...original, acceptedAt: 1_001 }
      store.changed('session', change === 'save' ? old : undefined, false)
      await entered.promise
      const fresh = { ...original, acceptedAt: 1_002 }
      peer.changed('session', fresh, true)
      await peer.drain()
      release.resolve()
      await retried.promise
      await store.drain()
      const path = join(store.directory, boundaryName)
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
        v: 1,
        continued: true,
        withoutBetas: true,
        tail: fresh,
      })
    } finally {
      release.resolve()
      await Promise.all([store.drain(), peer.drain()])
      spy.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  },
)

test.each([
  'peer publishes during staging',
  'file has the same ctime',
] as const)(
  'a contended tail save retry keeps the file when the %s',
  async (condition) => {
    const root = await mkdtemp(join(tmpdir(), 'thread-tail-retry-publication-'))
    const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
    const path = join(store.directory, boundaryName)
    const leasePath = join(store.directory, 'tails')
    const peerPath = `${path}.peer`
    const peerRecord = JSON.stringify({
      v: 1,
      continued: true,
      withoutBetas: true,
      tail: { ...boundaryTail, acceptedAt: 1_002 },
    })
    const initialRecord = JSON.stringify({
      v: 1,
      continued: false,
      withoutBetas: true,
      tail: boundaryTail,
    })
    const staged = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const completed = Promise.withResolvers<void>()
    const acquire = lockFs.acquireRefreshFileLock
    const inspect = filesystem.lstat
    const peerPublishes = condition === 'peer publishes during staging'
    let attempts = 0
    try {
      store.changed('session', boundaryTail, false)
      await store.drain()
      expect(await readFile(path, 'utf8')).toBe(initialRecord)
      const stamp = (await stat(path)).ctimeMs
      if (peerPublishes) await writeFile(peerPath, peerRecord, { mode: 0o600 })
      const lock = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
        async (options) => {
          if (options.path !== leasePath) return acquire(options)
          if (++attempts === 1) return null
          const lease = await acquire(options)
          return lease && observeLeaseRelease(lease, completed.resolve)
        },
      )
      const pauseAfterStaging = async (...args: Parameters<typeof inspect>) => {
        const stat = await inspect(...args)
        const [target] = args
        // The store creates its staging file one of two ways: on Windows
        // through the owner-only file helper, elsewhere with an exclusive
        // writeFile. Both stat the staged file before the retry checks
        // whether a peer replaced its destination, so pausing here covers both.
        if (
          peerPublishes &&
          typeof target === 'string' &&
          isTailStage(path, target)
        ) {
          staged.resolve()
          await release.promise
        }
        return stat
      }
      const stage = spyOn(filesystem, 'lstat').mockImplementation(
        pauseAfterStaging as typeof inspect,
      )
      const now = spyOn(Date, 'now').mockReturnValueOnce(
        peerPublishes ? stamp + 1 : stamp,
      )
      try {
        try {
          store.changed('session', replacementTail, false)
          if (peerPublishes) {
            expect(
              await Promise.race([
                staged.promise.then(() => 'staged'),
                completed.promise.then(() => 'finished'),
              ]),
            ).toBe('staged')
            await filesystem.rename(peerPath, path)
          }
        } finally {
          release.resolve()
          // Drain can retire an active retry. Lease release follows its
          // publication check and staging cleanup.
          await completed.promise
        }
        expect(attempts).toBe(2)
        expect(await readFile(path, 'utf8')).toBe(
          peerPublishes ? peerRecord : initialRecord,
        )
      } finally {
        store.close()
        try {
          await store.drain()
        } finally {
          now.mockRestore()
          stage.mockRestore()
          lock.mockRestore()
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)

test('tail store close rejects a new save', async () => {
  const root = await mkdtemp(join(tmpdir(), 'thread-tail-save-after-close-'))
  const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
  try {
    store.close()
    store.changed('session', boundaryTail, false)
    await store.drain()
    expect(await readdir(root)).toEqual([])
  } finally {
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test.each(['drain', 'close'] as const)(
  'tail store %s stops retrying after its completion',
  async (stop) => {
    const root = await mkdtemp(join(tmpdir(), 'thread-tail-retry-stop-'))
    const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
    const first = Promise.withResolvers<void>()
    const acquire = lockFs.acquireRefreshFileLock
    let attempts = 0
    const spy = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
      async (options) => {
        if (options.path === join(store.directory, 'tails')) {
          attempts++
          first.resolve()
          return null
        }
        return acquire(options)
      },
    )
    try {
      store.changed(
        'session',
        {
          identity: 'a'.repeat(64),
          messageIndex: 0,
          blockPath: [0],
          prefix: 'b'.repeat(64),
          control: { type: 'ephemeral' },
          acceptedAt: 1_000,
        },
        false,
      )
      await first.promise
      await store[stop]()
      const attemptsAtStop = attempts
      await Bun.sleep(200)
      expect(attempts).toBe(attemptsAtStop)
    } finally {
      spy.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  },
)

test('a first save waiting for its lease cannot publish after drain times out', async () => {
  const root = await mkdtemp(join(tmpdir(), 'thread-tail-first-save-drain-'))
  const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
  const peer = new MessageThreadTailStore('opencode2', root, () => 1_010)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const acquire = lockFs.acquireRefreshFileLock
  let hold = true
  const lock = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
    async (options) => {
      if (options.path === join(store.directory, 'tails') && hold) {
        hold = false
        entered.resolve()
        await resume.promise
      }
      return acquire(options)
    },
  )
  try {
    store.changed('session', boundaryTail, false)
    await entered.promise
    await store.drain()
    peer.changed('session', replacementTail, true)
    await peer.drain()
    resume.resolve()
    await store.drain()

    expect(await store.load('session')).toEqual({
      continued: true,
      tail: replacementTail,
    })
  } finally {
    resume.resolve()
    await Promise.all([store.drain(), peer.drain()])
    lock.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('a staged first save does not start a rename after drain times out and a delete is queued', async () => {
  const root = await mkdtemp(join(tmpdir(), 'thread-tail-staged-save-drain-'))
  const store = new MessageThreadTailStore('opencode2', root, () => 1_010)
  const path = join(store.directory, boundaryName)
  const leasePath = join(store.directory, 'tails')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const saved = Promise.withResolvers<void>()
  const deleted = Promise.withResolvers<void>()
  let deleteQueued = false
  const acquire = lockFs.acquireRefreshFileLock
  const lock = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
    async (options) => {
      const lease = await acquire(options)
      if (options.path !== leasePath || !lease) return lease
      return observeLeaseRelease(
        lease,
        (deleteQueued ? deleted : saved).resolve,
      )
    },
  )
  const inspect = filesystem.lstat
  const pauseAfterStaging = async (...args: Parameters<typeof inspect>) => {
    const stat = await inspect(...args)
    const [target] = args
    // Both writers stat the stage after creating it but before checking that
    // the save still owns the lease and has not been retired.
    if (typeof target === 'string' && isTailStage(path, target)) {
      entered.resolve()
      await release.promise
    }
    return stat
  }
  const stage = spyOn(filesystem, 'lstat').mockImplementation(
    pauseAfterStaging as typeof inspect,
  )
  const move = spyOn(filesystem, 'rename')
  try {
    try {
      store.changed('session', boundaryTail, false)
      expect(
        await Promise.race([
          entered.promise.then(() => 'staged'),
          saved.promise.then(() => 'finished'),
        ]),
      ).toBe('staged')
      await store.drain()
      store.changed('session', undefined, false)
      deleteQueued = true
    } finally {
      release.resolve()
      // Drain can retire work without finishing it. Lease release follows
      // stage cleanup for the save and filesystem work for the queued delete.
      await saved.promise
      if (deleteQueued) await deleted.promise
    }

    expect(move.mock.calls.filter(([, to]) => to === path)).toHaveLength(0)
    expect(await readdir(store.directory)).toEqual([])
  } finally {
    move.mockRestore()
    stage.mockRestore()
    lock.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('a retry already sweeping cannot prune after drain times out', async () => {
  const root = await mkdtemp(join(tmpdir(), 'thread-tail-sweep-drain-'))
  const now = 301_010
  const store = new MessageThreadTailStore('opencode2', root, () => now)
  const peer = new MessageThreadTailStore(
    'opencode2',
    join(root, 'peer'),
    () => 1_010,
  )
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const acquire = lockFs.acquireRefreshFileLock
  const list = filesystem.readdir
  const path = join(store.directory, boundaryName)
  let attempts = 0
  const lock = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
    async (options) => {
      if (options.path === join(store.directory, 'tails') && ++attempts === 1)
        return null
      return acquire(options)
    },
  )
  const scan = spyOn(filesystem, 'readdir').mockImplementation(
    async (target, options) => {
      if (target === store.directory) {
        entered.resolve()
        await resume.promise
      }
      return Reflect.apply(list, filesystem, [target, options])
    },
  )
  try {
    peer.changed('session', boundaryTail, true)
    await peer.drain()
    store.changed('other', { ...replacementTail, acceptedAt: now }, false)
    await entered.promise
    expect(attempts).toBe(2)
    await store.drain()

    // Older hosts can publish while another process still holds the lease.
    await filesystem.rename(join(peer.directory, boundaryName), path)
    resume.resolve()
    await store.drain()
    expect(await readdir(store.directory)).toContain(boundaryName)
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
      continued: true,
      tail: boundaryTail,
    })
  } finally {
    resume.resolve()
    await Promise.all([store.drain(), peer.drain()])
    scan.mockRestore()
    lock.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

test('expired tail cleanup cannot delete a peer save at the same path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'thread-tail-cleanup-race-'))
  let now = 1_010
  const store = new MessageThreadTailStore('opencode2', root, () => now)
  const peer = new MessageThreadTailStore('opencode2', root, () => now)
  const tail: FullCacheTail = {
    identity: 'a'.repeat(64),
    messageIndex: 0,
    blockPath: [0],
    prefix: 'b'.repeat(64),
    control: { type: 'ephemeral' },
    acceptedAt: 1_000,
  }
  const deleting = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const published = Promise.withResolvers<boolean>()
  const contended = Promise.withResolvers<void>()
  const acquire = lockFs.acquireRefreshFileLock
  const remove = filesystem.rm
  const rename = filesystem.rename
  let path: string | undefined
  let saved = false
  const unlinkSpy = spyOn(filesystem, 'rm').mockImplementation(
    async (target, options) => {
      if (target === path) {
        deleting.resolve()
        await release.promise
      }
      return remove(target, options)
    },
  )
  const renameSpy = spyOn(filesystem, 'rename').mockImplementation(
    async (src, dest) => {
      await rename(src, dest)
      if (dest === path) {
        saved = true
        published.resolve(true)
      }
    },
  )
  const lockSpy = spyOn(lockFs, 'acquireRefreshFileLock').mockImplementation(
    async (options) => {
      const lock = await acquire(options)
      if (options.path === join(peer.directory, 'tails') && !lock)
        contended.resolve()
      return lock
    },
  )
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    store.changed('session', tail, false)
    await store.drain()
    path = join(store.directory, (await readdir(store.directory))[0]!)
    now += 3_600_000
    expect(await store.load('session')).toEqual({ continued: false, tail })
    await Promise.race([deleting.promise, store.drain()])
    const fresh = { ...tail, acceptedAt: now }
    peer.changed('session', fresh, true)
    await contended.promise
    expect(saved).toBe(false)
    release.resolve()
    await store.drain()
    timeout = setTimeout(() => published.resolve(false), 2_000)
    expect(await published.promise).toBe(true)
    expect(await peer.load('session')).toEqual({ continued: true, tail: fresh })
  } finally {
    clearTimeout(timeout)
    release.resolve()
    await Promise.all([store.drain(), peer.drain()])
    unlinkSpy.mockRestore()
    renameSpy.mockRestore()
    lockSpy.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

type Block = Record<string, unknown>
type Message = { role: string; content: Block[] }
const long = { type: 'ephemeral', ttl: '1h' }
const short = { type: 'ephemeral' }
const reply = { role: 'assistant', content: 'answer' }
const text = (value: string, control?: Block): Block => ({
  type: 'text',
  text: value,
  ...(control ? { cache_control: { ...control } } : {}),
})
const complete = (prepared: ReturnType<MessageThreadTracker['prepare']>) =>
  prepared.complete({
    messageId: 'msg_accepted',
    stopped: true,
    stopReason: 'end_turn',
    reply,
  })

function initial(): MessageThreadInput {
  return {
    session: 'audit-tail',
    account: 'account',
    credential: 'credential',
    betas: ['base'],
    cacheSlot: (body) => (body.system as Block[])[0],
    body: {
      model: 'claude-opus-4-8',
      system: [text('instructions', long)],
      tools: [{ name: 'read' }],
      messages: [
        {
          role: 'user',
          content: [text('prefix', long), text('history', long)],
        },
        { role: 'assistant', content: [text('prior')] },
        { role: 'user', content: [text('old full tail', long)] },
      ],
    },
  }
}

function clearMarkers(content: unknown): void {
  if (!Array.isArray(content)) return
  for (const block of content as Block[]) {
    delete block.cache_control
    if (block.type === 'tool_result') clearMarkers(block.content)
  }
}

function next(
  request: MessageThreadInput,
  control: Block = long,
): MessageThreadInput {
  const body = structuredClone(request.body)
  const messages = body.messages as Message[]
  for (const message of messages.slice(1)) clearMarkers(message.content)
  messages.push(
    { role: 'assistant', content: [text('answer')] },
    { role: 'user', content: [text(`turn ${messages.length}`, control)] },
  )
  return { ...request, body }
}

function seeded(first = initial()) {
  const tracker = new MessageThreadTracker(20, () => 0)
  complete(tracker.prepare(first))
  const continued = next(first)
  const prepared = tracker.prepare(continued)
  expect(prepared.decision.type).toBe('continue')
  complete(prepared)
  return { tracker, first, continued }
}

function fullBody(input: MessageThreadInput): unknown {
  return input.stateless
    ? input.body
    : { ...input.body, thread: { type: 'create' } }
}

function expectSkip(
  tracker: MessageThreadTracker,
  request: MessageThreadInput,
  reason: string,
) {
  const log = spyOn(logger, 'debug')
  try {
    const prepared = tracker.prepare(request)
    expect(prepared.decision.type).toBe('create')
    expect(prepared.tailMarkerAdded).toBe(false)
    expect(JSON.stringify(prepared.body)).toBe(
      JSON.stringify(fullBody(request)),
    )
    expect(
      log.mock.calls
        .filter((call) => call[1] === 'message_thread_tail_marker')
        .at(-1)?.[2],
    ).toMatchObject({ reason })
    return prepared
  } finally {
    log.mockRestore()
  }
}

async function restartFixture(acceptContinuation = true) {
  const root = await mkdtemp(join(tmpdir(), 'thread-tail-restart-'))
  let now = 1_000
  const clock = () => now
  const first = initial()
  first.betas = messageThreadBetas(new Headers({ 'anthropic-beta': 'base' }))
  const continued = next(first)
  const originalStore = new MessageThreadTailStore('opencode2', root, clock)
  const original = new MessageThreadTracker(20, clock, undefined, originalStore)
  const create = original.prepare(first)
  expect(create.decision.type).toBe('create')
  complete(create)
  const prepared = original.prepare(continued)
  expect(prepared.decision.type).toBe('continue')
  now += 100
  if (acceptContinuation) complete(prepared)
  original.forget(first.session, 'session_closed')
  await originalStore.drain()
  const store = new MessageThreadTailStore('opencode2', root, clock)
  const tracker = new MessageThreadTracker(20, clock, undefined, store)
  return {
    close: () => rm(root, { recursive: true, force: true }),
    expire: () => {
      now = 3_601_000
    },
    path: async () =>
      join(store.directory, (await readdir(store.directory))[0]!),
    store,
    first,
    request: next(continued),
    render: (request: MessageThreadInput, betas = 'base') =>
      prepareMessageThreadRequest(tracker, {
        ...request,
        headers: new Headers({ 'anthropic-beta': betas }),
        bodyText: JSON.stringify(request.body),
      }),
  }
}

// The main list that 2.30.0 sent for Claude Haiku 5.5 with the server-side
// fallback on, and the one that 2.31.0 sends.
const betas2300 =
  'oauth-2025-04-20,interleaved-thinking-2025-05-14,thinking-token-count-2026-05-13,context-management-2025-06-27,prompt-caching-scope-2026-01-05,claude-code-20250219,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,advanced-tool-use-2025-11-20,mid-conversation-system-clear-at-2026-08-21,effort-2025-11-24,thinking-binding-controls-2026-08-01,thinking-display-updates-2026-08-18,extended-cache-ttl-2025-04-11,cache-diagnosis-2026-04-07,server-side-fallback-2026-07-01'
const betas2310 =
  'oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05,claude-code-20250219,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,tool-provenance-2026-10-26,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,mid-conversation-system-clear-at-2026-08-21,effort-2025-11-24,server-side-fallback-2026-07-01,thinking-binding-controls-2026-08-01,thinking-display-updates-2026-08-18,extended-cache-ttl-2025-04-11,cache-diagnosis-2026-04-07'

describe('full tails across a host restart', () => {
  test.each([
    ['2.30.0', betas2300, true],
    ['2.31.0', betas2310, true],
    ['another list', 'base', false],
  ] as const)(
    'a record saved with the betas of %s',
    async (_name, saved, kept) => {
      const f = await restartFixture()
      try {
        const path = await f.path()
        const { withoutBetas, ...record } = JSON.parse(
          await readFile(path, 'utf8'),
        )
        expect(withoutBetas).toBe(true)
        record.tail.prefix = messageThreadCachePrefix(
          {
            ...f.first.body,
            ...(saved === betas2300 && { thinking: { type: 'adaptive' } }),
          },
          2,
          [0],
          messageThreadBetas(new Headers({ 'anthropic-beta': saved })),
        )
        await writeFile(path, JSON.stringify(record))
        // 2.31.0 and newer add `block_binding` before a chat's first thinking.
        if (saved === betas2300)
          f.request.body.thinking = {
            type: 'adaptive',
            block_binding: { prefix_mismatch_behavior: 'drop_block' },
          }
        const outgoing = JSON.parse(
          (await f.render(f.request, betas2310)).bodyText,
        )
        expect(outgoing.messages[2].content[0].cache_control).toEqual(
          kept ? long : undefined,
        )
      } finally {
        await f.close()
      }
    },
  )

  test('the first create reuses the accepted full prefix without storing message text', async () => {
    const f = await restartFixture()
    try {
      const outgoing = JSON.parse((await f.render(f.request)).bodyText)
      expect(outgoing.thread).toEqual({ type: 'create' })
      expect(outgoing.messages[2].content[0].cache_control).toEqual(long)
      expect(outgoing.system[0].cache_control).toBeUndefined()
      const prefix = messageThreadCachePrefix(f.first.body, 2, [0])
      expect(messageThreadCachePrefix(outgoing, 2, [0])).toBe(prefix)
      const path = await f.path()
      expect(await readdir(f.store.directory)).toHaveLength(1)
      const raw = await readFile(path, 'utf8')
      expect(JSON.parse(raw)).toMatchObject({
        continued: true,
        tail: { prefix, messageIndex: 2, blockPath: [0], acceptedAt: 1_000 },
      })
      for (const secret of [
        'old full tail',
        'audit-tail',
        'account',
        'credential',
      ])
        expect(raw).not.toContain(secret)
      if (process.platform !== 'win32') {
        expect((await stat(path)).mode & 0o777).toBe(0o600)
        expect((await stat(f.store.directory)).mode & 0o777).toBe(0o700)
      }
    } finally {
      await f.close()
    }
  })

  test('an accepted create alone does not make a stored tail reusable', async () => {
    const f = await restartFixture(false)
    try {
      const raw = JSON.parse(await readFile(await f.path(), 'utf8'))
      expect(raw.continued).toBe(false)
      const prepared = await f.render(f.request)
      expect(prepared.bodyText).toBe(JSON.stringify(fullBody(f.request)))
    } finally {
      await f.close()
    }
  })

  test('the restart directory retains only the newest 1,024 sessions', async () => {
    const f = await restartFixture()
    try {
      const path = await f.path()
      const raw = await readFile(path, 'utf8')
      for (let i = 0; i < 1024; i += 32) {
        await Promise.all(
          Array.from({ length: 32 }, async (_, offset) => {
            const n = i + offset
            const copy = join(
              f.store.directory,
              `${n.toString(16).padStart(64, '0')}.json`,
            )
            await writeFile(copy, raw, { mode: 0o600 })
            await utimes(copy, n + 1, n + 1)
          }),
        )
      }
      f.store.changed(f.first.session, JSON.parse(raw).tail, true)
      await f.store.drain()
      const remaining = await readdir(f.store.directory)
      expect(remaining).toHaveLength(1024)
      expect(remaining).not.toContain(`${'0'.repeat(64)}.json`)
      expect(await readFile(path, 'utf8')).toBe(raw)
    } finally {
      await f.close()
    }
  })

  test.each([
    ['prefix', 'prefix_changed'],
    ['account', 'account_changed'],
    ['credential', 'account_changed'],
    ['lifetime', 'expired'],
    ['corrupt', 'no_anchor'],
    ['missing', 'no_anchor'],
  ] as const)(
    'ignores a persisted tail on %s failure',
    async (variant, reason) => {
      const f = await restartFixture()
      const log = spyOn(logger, 'debug')
      try {
        const { request } = f
        if (variant === 'prefix')
          (request.body.messages as Message[])[0]!.content[0]!.text = 'changed'
        if (variant === 'account' || variant === 'credential')
          request[variant] = 'changed'
        if (variant === 'lifetime') f.expire()
        if (variant === 'corrupt')
          await writeFile(await f.path(), 'invalid json')
        if (variant === 'missing') await rm(await f.path())
        const prepared = await f.render(request)
        expect(prepared.bodyText).toBe(JSON.stringify(fullBody(request)))
        const event =
          reason === 'no_anchor'
            ? 'message_thread_create'
            : 'message_thread_tail_marker'
        expect(
          log.mock.calls.find((call) => call[1] === event)?.[2],
        ).toMatchObject({ reason })
        if (variant === 'lifetime') {
          await f.store.drain()
          expect(await readdir(f.store.directory)).toEqual([])
        }
      } finally {
        log.mockRestore()
        await f.close()
      }
    },
  )
})

describe('full-tail state and wire invariants', () => {
  test.each(['same lifetime', 'different lifetime'] as const)(
    'create snapshot follows actual wire after an earlier edit: %s',
    (variant) => {
      const first = initial()
      delete (first.body.system as Block[])[0]!.cache_control
      const { tracker, continued } = seeded(first)
      const rewritten = next(continued)
      ;(rewritten.body.system as Block[])[0]!.cache_control = { ...long }
      ;(rewritten.body.messages as Message[])[0]!.content[0]!.text =
        'edited before old tail'
      const full = tracker.prepare(rewritten)
      expect(full.decision.type).toBe('create')
      expect(full.tailMarkerAdded).toBe(false)
      expect(JSON.stringify(full.body)).toBe(
        JSON.stringify(fullBody(rewritten)),
      )
      complete(full)
      const following = next(
        rewritten,
        variant === 'same lifetime' ? long : short,
      )
      if (variant === 'different lifetime') {
        delete (following.body.system as Block[])[0]!.cache_control
        for (const block of (following.body.messages as Message[])[0]!.content)
          block.cache_control = { ...short }
      }
      const prepared = tracker.prepare(following)
      expect(prepared.decision.type).toBe(
        variant === 'same lifetime' ? 'continue' : 'create',
      )
      if (prepared.decision.type === 'continue')
        expect(prepared.body).not.toHaveProperty('system')
    },
  )

  test('mixed-lifetime continuation falls back to the untouched full create', () => {
    const first = initial()
    first.body.tools = [{ name: 'read', cache_control: { ...long } }]
    ;(first.body.system as Block[])[0]!.cache_control = { ...short }
    for (const message of first.body.messages as Message[])
      clearMarkers(message.content)
    ;(first.body.messages as Message[])[2]!.content[0]!.cache_control = {
      ...short,
    }
    const tracker = new MessageThreadTracker(20, () => 0)
    complete(tracker.prepare(first))
    const request = next(first)
    ;(request.body.system as Block[])[0]!.cache_control = { ...long }
    ;(request.body.messages as Message[]).at(-1)!.content = [
      text('one hour', long),
      text('five minutes', short),
    ]
    const before = JSON.stringify(request.body)
    const prepared = tracker.prepare(request)
    expect(prepared.decision.type).toBe('create')
    expect(prepared.tailMarkerAdded).toBe(false)
    expect(JSON.stringify(prepared.body)).toBe(
      JSON.stringify(fullBody(request)),
    )
    expect(JSON.stringify(request.body)).toBe(before)
  })

  test.each(['block keys', 'control keys', 'restored control keys'] as const)(
    'accepted fixed layout is restored for the comparison with %s',
    (variant) => {
      const first = initial()
      first.body.system = [
        variant === 'block keys'
          ? { type: 'text', cache_control: { ...long }, text: 'instructions' }
          : {
              type: 'text',
              text: 'instructions',
              cache_control: { ttl: '1h', type: 'ephemeral' },
            },
      ]
      const tracker = new MessageThreadTracker(20, () => 0)
      complete(tracker.prepare(first))
      const request = next(first)
      if (variant === 'restored control keys')
        delete (request.body.system as Block[])[0]!.cache_control
      const prepared = tracker.prepare(request)
      expect(prepared.decision.type).toBe('continue')
      expect(prepared.body).not.toHaveProperty('system')
    },
  )

  test('records the last marker from the actual replacement body', () => {
    const { tracker, continued } = seeded()
    const replacement = next(next(continued))
    clearMarkers((replacement.body.messages as Message[]).at(-1)!.content)
    ;(replacement.body.messages as Message[])[4]!.content[0]!.cache_control = {
      ...long,
    }
    replacement.cacheSlot = (body) =>
      (body.messages as Message[])[4]!.content[0]
    const full = tracker.prepare(replacement)
    expect(full.tailMarkerAdded).toBe(true)
    expect(
      (full.body.messages as Message[])[4]!.content[0]!.cache_control,
    ).toBeUndefined()
    complete(full)
    const continuedAgain = next(replacement)
    continuedAgain.cacheSlot = initial().cacheSlot
    const prepared = tracker.prepare(continuedAgain)
    expect(prepared.decision.type).toBe('continue')
    complete(prepared)
    const last = tracker.prepare(next(next(continuedAgain)))
    expect(last.tailMarkerAdded).toBe(true)
    expect(
      (last.body.messages as Message[])[2]!.content[0]!.cache_control,
    ).toEqual(long)
    expect(
      (last.body.messages as Message[])[4]!.content[0]!.cache_control,
    ).toBeUndefined()
  })

  test('records and restores a nested tool-result message marker', () => {
    const first = initial()
    ;(first.body.messages as Message[])[2]!.content = [
      {
        type: 'tool_result',
        tool_use_id: 'tool',
        content: [text('nested old tail', long), text('after nested tail')],
      },
    ]
    const { tracker, continued } = seeded(first)
    const prepared = tracker.prepare(next(next(continued)))
    expect(prepared.tailMarkerAdded).toBe(true)
    const result = (prepared.body.messages as Message[])[2]!.content[0]!
    expect((result.content as Block[])[0]!.cache_control).toEqual(long)
    expect(result.cache_control).toBeUndefined()
  })

  test('four stateless-only requests never manufacture thread history', () => {
    const tracker = new MessageThreadTracker(20, () => 0)
    let request = { ...initial(), stateless: true }
    for (let index = 0; index < 4; index++) {
      if (index > 0) request = { ...next(request), stateless: true }
      if (index === 1)
        for (const message of request.body.messages as Message[])
          clearMarkers(message.content)
      const before = JSON.stringify(request.body)
      const prepared = tracker.prepare(request)
      expect(prepared.tailMarkerAdded).toBe(false)
      expect(JSON.stringify(prepared.body)).toBe(before)
      complete(prepared)
    }
  })

  test('an unrecordable resulting layout leaves the full body untouched', () => {
    const first = initial()
    delete (first.body.messages as Message[])[0]!.content[0]!.cache_control
    first.body.tools = [
      { name: 'read', cache_control: { ...long, scope: 'global' } },
    ]
    const { tracker, continued } = seeded(first)
    expectSkip(
      tracker,
      { ...next(continued), stateless: true },
      'layout_unrecordable',
    )
  })

  test('create after create keeps the ordinary full body byte-identical', () => {
    let now = 0
    const tracker = new MessageThreadTracker(20, () => now)
    const first = initial()
    complete(tracker.prepare(first))
    now = 301_000
    expectSkip(tracker, next(first), 'no_continuation')
  })

  test('a changed speed fails the tail prefix check closed', () => {
    const { tracker, continued } = seeded()
    const request = { ...next(continued), stateless: true }
    request.body.speed = 'fast'
    expectSkip(tracker, request, 'prefix_changed')
  })

  test('another beta list keeps the tail marker', () => {
    const { tracker, continued } = seeded()
    const prepared = tracker.prepare({
      ...next(continued),
      stateless: true,
      betas: ['base', 'different'],
    })
    expect(prepared.tailMarkerAdded).toBe(true)
  })

  test('unavailable slot reads no message prefix and clones nothing', () => {
    const { tracker, continued } = seeded()
    const body = { ...continued.body }
    Object.defineProperty(body, 'messages', {
      enumerable: true,
      get() {
        throw new Error('message prefix was read')
      },
    })
    const clone = spyOn(globalThis, 'structuredClone')
    try {
      expect(() =>
        tracker.prepare({
          ...continued,
          body,
          stateless: true,
          cacheSlot: () => undefined,
        }),
      ).not.toThrow()
      expect(clone).not.toHaveBeenCalled()
    } finally {
      clone.mockRestore()
    }
  })
})

describe('full-tail skip guard coverage', () => {
  test('no_full_tail keeps a markerless accepted full request unchanged', () => {
    const first = initial()
    for (const message of first.body.messages as Message[])
      clearMarkers(message.content)
    const { tracker, continued } = seeded(first)
    expectSkip(tracker, { ...next(continued), stateless: true }, 'no_full_tail')
  })

  test('already_marked preserves the existing exact full-tail marker', () => {
    const { tracker, continued } = seeded()
    const request = { ...next(continued), stateless: true }
    delete (request.body.messages as Message[])[0]!.content[0]!.cache_control
    ;(request.body.messages as Message[])[2]!.content[0]!.cache_control = {
      ...long,
    }
    expectSkip(tracker, request, 'already_marked')
  })

  test.each(['non-holder', 'automatic', 'over budget'] as const)(
    '%s slot guard preserves the full body',
    (variant) => {
      const { tracker, continued } = seeded()
      const request = { ...next(continued), stateless: true }
      if (variant === 'non-holder')
        request.cacheSlot = () => text('not in the body', long)
      if (variant === 'automatic') {
        for (const message of request.body.messages as Message[])
          clearMarkers(message.content)
        request.body.cache_control = { ...long }
      }
      if (variant === 'over budget')
        request.body.tools = [{ name: 'read', cache_control: { ...long } }]
      expectSkip(tracker, request, 'slot_taken')
    },
  )

  test.each(['no slot', 'non-holder', 'automatic', 'over budget'] as const)(
    'serialized %s skip preserves noncompact input bytes',
    async (variant) => {
      const headers = new Headers({ 'anthropic-beta': 'base' })
      const first = initial()
      first.betas = messageThreadBetas(headers)
      const { tracker, continued } = seeded(first)
      const request = next(next(continued))
      if (variant === 'no slot') request.cacheSlot = () => undefined
      if (variant === 'non-holder')
        request.cacheSlot = () => text('not a holder', long)
      if (variant === 'automatic') request.body.cache_control = { ...long }
      if (variant === 'over budget')
        request.body.tools = [{ name: 'read', cache_control: { ...long } }]
      const bodyText = ` \n${JSON.stringify(request.body, null, 2)}\n `
      const expected = bodyText.replace(
        /}(\s*)$/,
        ',"thread":{"type":"create"}}$1',
      )
      const prepared = await prepareMessageThreadRequest(tracker, {
        ...request,
        headers,
        bodyText,
      })
      expect(prepared.bodyText).toBe(expected)
    },
  )
})
