import { createHash, randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getHostDataHome } from './host-paths.ts'
import {
  createWindowsOwnerOnly,
  ensureWindowsOwnerOnlyDirectory,
  isOwnerOnly,
  readWindowsOwnerOnly,
} from './owner-only.ts'
import { renameWithWindowsSharingRetry } from './publication-rename.ts'
import { refreshLockAttempt } from './refresh-lock-attempt.ts'

const FILE = /^[a-f0-9]{64}\.json$/
const TEMP = /^[a-f0-9]{64}\.json\.[a-f0-9-]+\.tmp$/
const HASH = /^[a-f0-9]{64}$/
const MAX_RECORD_BYTES = 4096
const MAX_SESSIONS = 1024
const READ_TIMEOUT_MS = 50
const WRITE_RETRY_MS = 100
const DRAIN_TIMEOUT_MS = 400
const WRITE_LEASE_MS = 10_000
const CHANGING_LOCK_RETRIES = 10
const CHANGING_LOCK_RETRY_MS = 50
const SWEEP_INTERVAL_MS = 60_000
const LONG_LIFETIME_MS = 3_600_000

export type MessageThreadTailHost = 'opencode1' | 'opencode2' | 'pi'

export interface FullCacheTail {
  identity: string
  messageIndex: number
  blockPath: number[]
  prefix: string
  control: { type: 'ephemeral'; ttl?: '1h' | '5m' }
  acceptedAt: number
  /** Read from a record of 2.31.0 or older, whose `prefix` includes the betas. */
  savedWithBetas?: true
}

interface Entry {
  continued: boolean
  tail: FullCacheTail
}

type AssertOwned = () => Promise<void>
type ActiveSave = { path: string; published?: Stats }
type DeleteBoundary = {
  queuedAt: number
  activeSave?: ActiveSave
  priorSave?: Stats
  priorRead?: Stats
  target?: { stat: Stats | undefined }
}
type Change = {
  run: (retry?: { previous: Stats | undefined }) => Promise<void>
  deletion?: DeleteBoundary
}
type ParkedRetry = { ready: Promise<void>; cancel: () => void }

function sameEntry(stat: Stats, other: Stats | undefined): boolean {
  return (
    stat.dev === other?.dev &&
    stat.ino === other.ino &&
    stat.ctimeMs === other.ctimeMs
  )
}

function rememberEntry(entries: Map<string, Stats>, path: string, stat: Stats) {
  entries.delete(path)
  entries.set(path, stat)
  const oldest = entries.keys().next().value
  if (entries.size > MAX_SESSIONS && oldest !== undefined) {
    entries.delete(oldest)
  }
}

export function fullCacheTailExpired(
  tail: FullCacheTail,
  now: number,
): boolean {
  return (
    now < tail.acceptedAt ||
    now >=
      tail.acceptedAt + (tail.control.ttl === '1h' ? LONG_LIFETIME_MS : 300_000)
  )
}

function entryFromBytes(bytes: Buffer): Entry | undefined {
  if (bytes.length > MAX_RECORD_BYTES) return undefined
  const value = JSON.parse(bytes.toString('utf8')) as Partial<Entry> & {
    v?: number
    withoutBetas?: boolean
  }
  const tail = value?.tail
  if (
    value?.v !== 1 ||
    typeof value.continued !== 'boolean' ||
    !tail ||
    typeof tail.identity !== 'string' ||
    !HASH.test(tail.identity) ||
    typeof tail.prefix !== 'string' ||
    !HASH.test(tail.prefix) ||
    !Number.isSafeInteger(tail.messageIndex) ||
    tail.messageIndex < 0 ||
    !Array.isArray(tail.blockPath) ||
    !tail.blockPath.length ||
    !tail.blockPath.every(
      (index) => Number.isSafeInteger(index) && index >= 0,
    ) ||
    tail.control?.type !== 'ephemeral' ||
    (tail.control.ttl !== undefined &&
      tail.control.ttl !== '1h' &&
      tail.control.ttl !== '5m') ||
    !Number.isSafeInteger(tail.acceptedAt) ||
    tail.acceptedAt < 0
  )
    return undefined
  return {
    continued: value.continued,
    tail: {
      identity: tail.identity,
      messageIndex: tail.messageIndex,
      blockPath: tail.blockPath,
      prefix: tail.prefix,
      control: {
        type: 'ephemeral',
        ...(tail.control.ttl && { ttl: tail.control.ttl }),
      },
      acceptedAt: tail.acceptedAt,
      ...(value.withoutBetas !== true && { savedWithBetas: true as const }),
    },
  }
}

/** Saves where each accepted full request marked its prefix, without saving the request. */
export class MessageThreadTailStore {
  readonly directory: string
  private writes: Promise<void> = Promise.resolve()
  private readonly pending = new Set<string>()
  private readonly changes = new Map<string, Change>()
  private readonly retries = new Map<string, ParkedRetry>()
  private readonly published = new Map<string, Stats>()
  private readonly observed = new Map<string, Stats>()
  private activeSave?: ActiveSave
  private writeGeneration = 0
  private closed = false
  private nextSweep = 0

  constructor(
    host: MessageThreadTailHost,
    root = getHostDataHome(),
    private readonly now = Date.now,
  ) {
    this.directory = join(
      root,
      'cortexkit',
      'anthropic-auth',
      'thread-tails',
      host,
    )
  }

  private pathFor(session: string): string {
    const key = createHash('sha256').update(session).digest('hex')
    return join(this.directory, `${key}.json`)
  }

  private async directoryReady(create: boolean): Promise<boolean> {
    if (create && !(await ensureWindowsOwnerOnlyDirectory(this.directory)))
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const stat = await lstat(this.directory)
    return (
      stat.isDirectory() &&
      (await isOwnerOnly(
        this.directory,
        () => stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700,
      ))
    )
  }

  private async read(path: string, stat: Stats): Promise<Entry | undefined> {
    if (
      !stat.isFile() ||
      stat.size > MAX_RECORD_BYTES ||
      !(await isOwnerOnly(
        path,
        () => stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o600,
      ))
    )
      return undefined
    try {
      const windows = await readWindowsOwnerOnly(path)
      if (windows) return entryFromBytes(windows)
      const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      try {
        const actual = await file.stat()
        if (
          !actual.isFile() ||
          actual.uid !== process.getuid?.() ||
          (actual.mode & 0o777) !== 0o600 ||
          actual.size > MAX_RECORD_BYTES
        )
          return undefined
        const bytes = Buffer.alloc(MAX_RECORD_BYTES + 1)
        const { bytesRead } = await file.read(bytes)
        return entryFromBytes(bytes.subarray(0, bytesRead))
      } finally {
        await file.close()
      }
    } catch {
      return undefined
    }
  }

  async load(session: string): Promise<Entry | undefined> {
    const path = this.pathFor(session)
    const generation = this.writeGeneration
    const read = async () => {
      if (!(await this.directoryReady(false))) return undefined
      const stat = await lstat(path)
      const entry = await this.read(path, stat)
      if (entry && this.isLive(generation))
        rememberEntry(this.observed, path, stat)
      // Return expired records so request preparation still logs `expired`.
      if (entry && fullCacheTailExpired(entry.tail, this.now()))
        this.enqueue(generation, async () => {
          await this.withWriteLock(generation, (assertOwned) =>
            this.removeUnchanged(path, stat, assertOwned),
          )
        })
      return entry
    }
    let cancelTimeout: (() => void) | undefined
    try {
      return await Promise.race([
        read().catch(() => undefined),
        new Promise<undefined>((resolve) => {
          const timeout = setTimeout(resolve, READ_TIMEOUT_MS)
          timeout.unref()
          cancelTimeout = () => clearTimeout(timeout)
        }),
      ])
    } finally {
      cancelTimeout?.()
    }
  }

  private isLive(generation: number): boolean {
    return !this.closed && generation === this.writeGeneration
  }

  private assertLive(generation: number): void {
    if (!this.isLive(generation))
      throw new Error('Thread tail work was retired')
  }

  private enqueue(generation: number, action: () => Promise<void>): void {
    this.writes = this.writes
      .then(() => (this.isLive(generation) ? action() : undefined))
      .catch(() => {})
  }

  private async withWriteLock(
    generation: number,
    action: (assertOwned: AssertOwned) => Promise<void>,
  ) {
    // Serialize background saves and cleanup across cooperating hosts. Older
    // hosts ignore the lease, and a process paused past expiry can lose it.
    this.assertLive(generation)
    const attempt = refreshLockAttempt({
      path: join(this.directory, 'tails'),
      name: 'write',
      ttlMs: WRITE_LEASE_MS,
      renew: true,
    })
    let lock = await attempt.acquire()
    for (
      let retry = 0;
      lock === undefined && retry < CHANGING_LOCK_RETRIES;
      retry++
    ) {
      await new Promise<void>((resolve) =>
        setTimeout(resolve, CHANGING_LOCK_RETRY_MS),
      )
      this.assertLive(generation)
      lock = await attempt.acquire()
    }
    attempt.throwIfChanging()
    if (!lock) return false
    try {
      this.assertLive(generation)
      await action(async () => {
        await lock.assertOwned()
        this.assertLive(generation)
      })
      return true
    } finally {
      await lock.release()
    }
  }

  changed(
    session: string,
    tail: FullCacheTail | undefined,
    continued: boolean,
  ) {
    if (this.closed) return
    const path = this.pathFor(session)
    const queuedAt = Date.now()
    const generation = this.writeGeneration
    const deletion: DeleteBoundary | undefined = tail
      ? this.changes.get(path)?.deletion
      : {
          queuedAt,
          activeSave:
            this.activeSave?.path === path ? this.activeSave : undefined,
          priorSave: this.published.get(path),
          priorRead: this.observed.get(path),
        }
    this.retries.get(path)?.cancel()
    const run: Change['run'] = async (retry) => {
      const canRetry = () =>
        this.isLive(generation) && this.changes.get(path) === change
      if (retry && !canRetry()) return
      const activeSave: ActiveSave | undefined = tail ? { path } : undefined
      this.activeSave = activeSave
      let parked = false
      try {
        if (!(await this.directoryReady(Boolean(tail)))) return
        const previous = retry ? retry.previous : await this.entryStat(path)
        // Keep the first observation even if acquiring the lease fails. A
        // replacing save must not rebind the delete to a different file.
        if (deletion && !deletion.target) {
          // Filesystem ctime can lag the wall clock across milliseconds.
          // Don't use a finer clock to guess at order within the same tick;
          // keep a same-tick peer file unless we already saw its identity.
          deletion.target = {
            stat:
              previous &&
              (previous.ctimeMs < deletion.queuedAt ||
                sameEntry(previous, deletion.activeSave?.published) ||
                sameEntry(previous, deletion.priorSave) ||
                sameEntry(previous, deletion.priorRead))
                ? previous
                : undefined,
          }
        }
        const target = deletion?.target?.stat
        const acquired = await this.withWriteLock(
          generation,
          async (assertOwned) => {
            const assertLive = async () => {
              await assertOwned()
              if (retry && !canRetry())
                throw new Error('Thread tail retry was canceled')
            }
            const assertCurrent = async () => {
              if (retry) {
                // A delayed save must not replace a peer's file. The delete
                // boundary has its own identity check instead of this time test.
                const current = await this.entryStat(path)
                if (
                  current &&
                  (current.ctimeMs >= queuedAt || !sameEntry(current, previous))
                )
                  throw new Error('Thread tail retry was superseded')
              }
              await assertLive()
            }
            const now = this.now()
            let published = false
            try {
              if (!tail) {
                if (target) await this.removeUnchanged(path, target, assertLive)
              } else {
                if (retry) await assertCurrent()
                if (!fullCacheTailExpired(tail, now)) {
                  const { savedWithBetas, ...saved } = tail
                  const data = JSON.stringify({
                    v: 1,
                    continued,
                    withoutBetas: !savedWithBetas,
                    tail: saved,
                  })
                  if (
                    activeSave &&
                    Buffer.byteLength(data) <= MAX_RECORD_BYTES
                  ) {
                    await this.publish(path, data, assertCurrent, activeSave)
                    published = true
                  } else if (!deletion) await this.remove(path, assertCurrent)
                }
              }
            } finally {
              // A save only supersedes a delete boundary once it publishes.
              if (tail && target && !published)
                await this.removeUnchanged(path, target, assertLive)
            }
            if (!retry || canRetry()) await this.prune(now, assertLive)
          },
        )
        if (!acquired && canRetry()) {
          this.parkRetry(path, generation, () => run({ previous }))
          parked = true
        }
      } finally {
        this.activeSave = undefined
        if (!parked && this.changes.get(path) === change)
          this.changes.delete(path)
      }
    }
    const change: Change = { run, deletion }
    // Keep the latest change visible while its queue slot runs or retries.
    this.changes.set(path, change)
    if (!this.pending.has(path)) {
      this.pending.add(path)
      this.enqueue(generation, async () => {
        // Once the job starts, a new change gets its own place in the queue.
        const latest = this.changes.get(path)
        this.pending.delete(path)
        await latest?.run()
      })
    }
  }

  private async entryStat(path: string): Promise<Stats | undefined> {
    return lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
  }

  private parkRetry(
    path: string,
    generation: number,
    run: () => Promise<void>,
  ) {
    const { promise: ready, resolve } = Promise.withResolvers<void>()
    const finish = () => {
      this.retries.delete(path)
      resolve()
    }
    const timer = setTimeout(() => {
      this.enqueue(generation, run)
      finish()
    }, WRITE_RETRY_MS)
    timer.unref()
    this.retries.set(path, {
      ready,
      cancel: () => {
        clearTimeout(timer)
        finish()
      },
    })
  }

  private async publish(
    path: string,
    data: string,
    assertOwned: AssertOwned,
    activeSave: ActiveSave,
  ): Promise<void> {
    const temp = `${path}.${randomUUID()}.tmp`
    try {
      if (!(await createWindowsOwnerOnly(temp, data)))
        await writeFile(temp, data, { flag: 'wx', mode: 0o600 })
      const staged = await lstat(temp).catch(() => undefined)
      await assertOwned()
      await renameWithWindowsSharingRetry(temp, path, {}, async () => {
        await assertOwned()
        return 'publish'
      })
      // Older peers can publish without the lease. Only record a file that
      // matches our staging inode, not just whatever is now at the destination.
      if (staged) {
        const current = await lstat(path).catch(() => undefined)
        if (current?.dev === staged.dev && current.ino === staged.ino) {
          activeSave.published = current
          // A local publication can precede a delete in the same clock tick.
          rememberEntry(this.published, path, current)
        }
      }
    } finally {
      await rm(temp, { force: true })
    }
  }

  private async remove(path: string, assertOwned: AssertOwned): Promise<void> {
    await assertOwned()
    await rm(path, { force: true })
    this.published.delete(path)
    this.observed.delete(path)
  }

  private async removeUnchanged(
    path: string,
    stat: Stats,
    assertOwned: AssertOwned,
  ): Promise<void> {
    const current = await lstat(path).catch(() => undefined)
    // Another host process may have published a newer file since the scan.
    if (sameEntry(stat, current)) await this.remove(path, assertOwned)
  }

  private async prune(now: number, assertOwned: AssertOwned): Promise<void> {
    const names = await readdir(this.directory)
    const files = names.filter((name) => FILE.test(name))
    const sweep = now >= this.nextSweep
    if (!sweep && files.length <= MAX_SESSIONS) return
    if (sweep) this.nextSweep = now + SWEEP_INTERVAL_MS
    const candidates = sweep
      ? [...files, ...names.filter((name) => TEMP.test(name))]
      : files
    const live: { path: string; stat: Stats }[] = []
    for (let i = 0; i < candidates.length; i += 32) {
      await Promise.all(
        candidates.slice(i, i + 32).map(async (name) => {
          const path = join(this.directory, name)
          const stat = await lstat(path).catch(() => undefined)
          if (!stat?.isFile()) return
          if (TEMP.test(name)) {
            if (stat.mtimeMs <= Date.now() - LONG_LIFETIME_MS)
              await this.removeUnchanged(path, stat, assertOwned)
            return
          }
          if (sweep) {
            const entry = await this.read(path, stat)
            if (!entry || fullCacheTailExpired(entry.tail, now)) {
              await this.removeUnchanged(path, stat, assertOwned)
              return
            }
          }
          live.push({ path, stat })
        }),
      )
    }
    live.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
    for (const { path, stat } of live.slice(MAX_SESSIONS))
      await this.removeUnchanged(path, stat, assertOwned)
  }

  private retireWrites() {
    this.writeGeneration++
    this.pending.clear()
    this.changes.clear()
    for (const retry of this.retries.values()) retry.cancel()
  }

  close(): void {
    this.closed = true
    this.retireWrites()
  }

  async drain(): Promise<void> {
    let done = false
    const settled = async () => {
      while (!done) {
        const writes = this.writes
        await writes
        if (done) return
        if (writes !== this.writes) continue
        if (!this.retries.size) return
        await Promise.race(
          [...this.retries.values()].map((retry) => retry.ready),
        )
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        settled(),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            // Timed-out work must not start a new rename or removal,
            // even if it already holds the lease.
            this.retireWrites()
            resolve()
          }, DRAIN_TIMEOUT_MS)
        }),
      ])
    } finally {
      done = true
      clearTimeout(timer)
    }
  }
}
