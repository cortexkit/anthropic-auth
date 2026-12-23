import { randomUUID } from 'node:crypto'
import {
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import * as nodePath from 'node:path'
import { dirname, join } from 'node:path'

import {
  type HolderLiveness,
  holderEntryIsLive,
  type WriterStamp,
  writerStamp,
} from './holder-registry.ts'
import { getHostDataHome } from './host-paths.ts'
import {
  createWindowsOwnerOnly,
  ensureWindowsOwnerOnlyDirectory,
  isOwnerOnly,
  type OwnerOnlyOptions,
} from './owner-only.ts'
import { renameWithWindowsSharingRetry } from './publication-rename.ts'

export const CACHE_KEEP_REGISTRY_LEASE_MS = 3 * 60_000

export const CACHE_KEEP_STOP_REASONS = [
  'cost-cap',
  'schedule',
  'evicted',
  'policy-refused',
  'routing-moved',
  'retries-exhausted',
  'session-forgotten',
  'disabled',
] as const
export type CacheKeepStopReason = (typeof CACHE_KEEP_STOP_REASONS)[number]

export type CacheKeepTrackedSession = {
  id: string
  cacheExpiresAt: number
  nextPrewarmAt: number
  ttlMs?: number
  lastTouchAt?: number
  lastTouchKind?: 'response' | 'warm'
  warmStopped?: { at: number; reason: CacheKeepStopReason }
}

type CacheKeepRegistryRecord = {
  version: 1
  updatedAt: number
  sessions: CacheKeepTrackedSession[]
  /**
   * Written by 2.3.0 and later beside `version`, which must stay 1 because
   * older readers require it. Readers here and in older versions ignore it;
   * a later version uses it to tell these records from older ones.
   */
  writer?: WriterStamp
}

function normalizeSession(value: unknown): CacheKeepTrackedSession | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const record = value as Record<string, unknown>
  if (
    typeof record.id !== 'string' ||
    record.id.length === 0 ||
    typeof record.cacheExpiresAt !== 'number' ||
    !Number.isFinite(record.cacheExpiresAt) ||
    typeof record.nextPrewarmAt !== 'number' ||
    !Number.isFinite(record.nextPrewarmAt)
  ) {
    return
  }
  return {
    id: record.id,
    cacheExpiresAt: record.cacheExpiresAt,
    nextPrewarmAt: record.nextPrewarmAt,
    ...(typeof record.ttlMs === 'number' &&
      Number.isFinite(record.ttlMs) &&
      record.ttlMs > 0 && { ttlMs: record.ttlMs }),
    ...(typeof record.lastTouchAt === 'number' &&
      Number.isFinite(record.lastTouchAt) && {
        lastTouchAt: record.lastTouchAt,
      }),
    ...((record.lastTouchKind === 'response' ||
      record.lastTouchKind === 'warm') && {
      lastTouchKind: record.lastTouchKind,
    }),
    ...normalizeStopped(record.warmStopped),
  }
}

function normalizeStopped(
  value: unknown,
): Pick<CacheKeepTrackedSession, 'warmStopped'> {
  if (!value || typeof value !== 'object') return {}
  const stopped = value as { at?: unknown; reason?: unknown }
  if (
    typeof stopped.at !== 'number' ||
    !Number.isFinite(stopped.at) ||
    !CACHE_KEEP_STOP_REASONS.includes(stopped.reason as CacheKeepStopReason)
  )
    return {}
  return {
    warmStopped: {
      at: stopped.at,
      reason: stopped.reason as CacheKeepStopReason,
    },
  }
}

function normalizeRecord(value: unknown): CacheKeepRegistryRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const record = value as Record<string, unknown>
  if (
    record.version !== 1 ||
    typeof record.updatedAt !== 'number' ||
    !Number.isFinite(record.updatedAt) ||
    !Array.isArray(record.sessions)
  ) {
    return
  }
  return {
    version: 1,
    updatedAt: record.updatedAt,
    sessions: record.sessions.flatMap((session) => {
      const normalized = normalizeSession(session)
      return normalized ? [normalized] : []
    }),
  }
}

function isExpiredRecord(
  record: CacheKeepRegistryRecord,
  now: number,
  leaseMs: number,
): boolean {
  return record.updatedAt <= now && now - record.updatedAt > leaseMs
}

export function getDefaultCacheKeepRegistryDirectory(
  scope: 'opencode' | 'pi',
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  pathApi: Pick<typeof nodePath, 'join' | 'resolve'> = nodePath,
) {
  return pathApi.join(
    getHostDataHome(env, platform, pathApi),
    'cortexkit',
    'anthropic-auth',
    'cachekeep-sessions',
    scope,
  )
}

export function getCacheKeepRegistryDirectories(
  scope: 'opencode' | 'pi',
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const directory =
    override ||
    env[
      scope === 'pi'
        ? 'PI_ANTHROPIC_AUTH_CACHEKEEP_REGISTRY_DIR'
        : 'OPENCODE_ANTHROPIC_AUTH_CACHEKEEP_REGISTRY_DIR'
    ]
  return {
    directory: directory || getDefaultCacheKeepRegistryDirectory(scope, env),
  }
}

type RegistryWrite = {
  snapshot: CacheKeepTrackedSession[]
  completion: PromiseWithResolvers<void>
}

const TEMPORARY_RECORD_NAME = /^\d+-[^/\\]+\.json\.[0-9a-f-]{36}\.(tmp|sweep)$/

function recordPid(path: string): number | undefined {
  const pid = Number(
    /(?:^|[/\\])(\d+)-[^/\\]+\.json(?:\..+\.(?:tmp|sweep))?$/.exec(path)?.[1],
  )
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
}

export class CacheKeepSessionRegistry {
  private readonly filePath: string
  private inFlightWrite?: Promise<void>
  private pendingWrite?: RegistryWrite
  private lastSweepAt?: number

  constructor(
    private readonly options: {
      directory: string
      ownerOnly?: OwnerOnlyOptions
      liveness?: HolderLiveness
      now?: () => number
      leaseMs?: number
      instanceId?: string
    },
  ) {
    const instanceId = options.instanceId ?? `${process.pid}-${randomUUID()}`
    this.filePath = join(options.directory, `${instanceId}.json`)
  }

  publish(sessions: readonly CacheKeepTrackedSession[]): Promise<void> {
    const snapshot = sessions.map((session) => ({ ...session }))
    if (this.pendingWrite) {
      this.pendingWrite.snapshot = snapshot
      return this.pendingWrite.completion.promise
    }
    const write = { snapshot, completion: Promise.withResolvers<void>() }
    if (this.inFlightWrite) this.pendingWrite = write
    else void this.drainWrites(write)
    return write.completion.promise
  }

  private async drainWrites(first: RegistryWrite): Promise<void> {
    let write: RegistryWrite | undefined = first
    while (write) {
      this.inFlightWrite = write.completion.promise
      try {
        await this.writeSnapshot(write.snapshot)
        write.completion.resolve()
      } catch (error) {
        write.completion.reject(error)
      }
      write = this.pendingWrite
      this.pendingWrite = undefined
    }
    this.inFlightWrite = undefined
  }

  private async writeSnapshot(
    snapshot: CacheKeepTrackedSession[],
  ): Promise<void> {
    const now = this.options.now?.() ?? Date.now()
    const leaseMs = this.options.leaseMs ?? CACHE_KEEP_REGISTRY_LEASE_MS
    const record: CacheKeepRegistryRecord = {
      version: 1,
      updatedAt: now,
      sessions: snapshot,
      writer: writerStamp(),
    }
    if (snapshot.length === 0) {
      await rm(this.filePath, { force: true })
    } else {
      const directory = dirname(this.filePath)
      if (
        !(await ensureWindowsOwnerOnlyDirectory(
          directory,
          this.options.ownerOnly,
        ))
      ) {
        await mkdir(directory, { recursive: true, mode: 0o700 })
      }
      const stat = await lstat(directory)
      if (
        !stat.isDirectory() ||
        !(await isOwnerOnly(
          directory,
          () =>
            stat.uid === process.getuid?.() && (stat.mode & 0o777) === 0o700,
          this.options.ownerOnly,
        ))
      )
        throw new Error('Unsafe CacheKeep registry directory')
      const tempPath = `${this.filePath}.${randomUUID()}.tmp`
      try {
        const bytes = `${JSON.stringify(record)}\n`
        if (
          !(await createWindowsOwnerOnly(
            tempPath,
            bytes,
            this.options.ownerOnly,
          ))
        )
          await writeFile(tempPath, bytes, { flag: 'wx', mode: 0o600 })
        await renameWithWindowsSharingRetry(tempPath, this.filePath, {
          platform: this.options.ownerOnly?.platform,
        })
      } finally {
        await rm(tempPath, { force: true })
      }
    }
    await this.sweepExpiredRecords(now, leaseMs)
  }

  async list(
    localSessions: readonly CacheKeepTrackedSession[] = [],
  ): Promise<CacheKeepTrackedSession[]> {
    await (this.pendingWrite?.completion.promise ?? this.inFlightWrite)?.catch(
      () => {},
    )
    const now = this.options.now?.() ?? Date.now()
    const leaseMs = this.options.leaseMs ?? CACHE_KEEP_REGISTRY_LEASE_MS
    await this.sweepExpiredRecords(now, leaseMs)
    const records = await Promise.all(
      (await this.recordPaths()).map(async (path) => {
        try {
          const raw = await readFile(path, 'utf8')
          return normalizeRecord(JSON.parse(raw))
        } catch {
          return undefined
        }
      }),
    )
    const sessions = new Map<string, CacheKeepTrackedSession>()
    for (const record of records) {
      if (
        !record ||
        now - record.updatedAt > leaseMs ||
        record.updatedAt > now
      ) {
        continue
      }
      for (const session of record.sessions) {
        const existing = sessions.get(session.id)
        if (!existing || session.cacheExpiresAt > existing.cacheExpiresAt) {
          sessions.set(session.id, session)
        }
      }
    }
    for (const session of localSessions) {
      const existing = sessions.get(session.id)
      if (!existing || session.cacheExpiresAt > existing.cacheExpiresAt) {
        sessions.set(session.id, { ...session })
      }
    }
    return [...sessions.values()].sort((left, right) =>
      left.id.localeCompare(right.id),
    )
  }

  async dispose(): Promise<void> {
    await (this.pendingWrite?.completion.promise ?? this.inFlightWrite)?.catch(
      () => {},
    )
    await rm(this.filePath, { force: true })
  }

  private async recordPaths(includeTemporary = false): Promise<string[]> {
    const { directory } = this.options
    try {
      return (await readdir(directory))
        .filter(
          (name) =>
            name.endsWith('.json') ||
            (includeTemporary && TEMPORARY_RECORD_NAME.test(name)),
        )
        .map((name) => join(directory, name))
    } catch {
      return []
    }
  }

  private async mayRemove(
    recordPath: string,
    record: CacheKeepRegistryRecord,
    now: number,
    leaseMs: number,
  ) {
    if (!isExpiredRecord(record, now, leaseMs)) return false
    const pid = recordPid(recordPath)
    if (pid === undefined) return false
    return !(await holderEntryIsLive(
      { pid, incarnation: null, registeredAt: record.updatedAt },
      this.options.liveness,
    ))
  }

  private async sweepTemporaryRecord(
    path: string,
    now: number,
    leaseMs: number,
  ) {
    const pid = recordPid(path)
    if (pid === undefined) return
    try {
      const stat = await lstat(path)
      if (!stat.isFile() || now - stat.mtimeMs <= leaseMs) return
      if (
        await holderEntryIsLive(
          { pid, incarnation: null },
          this.options.liveness,
        )
      )
        return
      await rm(path, { force: true })
    } catch {
      // Temporary files can disappear while a publisher or sweeper finishes.
    }
  }

  private async sweepExpiredRecords(
    now: number,
    leaseMs: number,
  ): Promise<void> {
    if (this.lastSweepAt !== undefined && now - this.lastSweepAt < leaseMs) {
      return
    }
    this.lastSweepAt = now

    await Promise.all(
      (await this.recordPaths(true)).map(async (recordPath) => {
        if (!recordPath.endsWith('.json')) {
          await this.sweepTemporaryRecord(recordPath, now, leaseMs)
          return
        }
        if (this.filePath === recordPath) return

        let initialRecord: CacheKeepRegistryRecord | undefined
        try {
          initialRecord = normalizeRecord(
            JSON.parse(await readFile(recordPath, 'utf8')),
          )
        } catch {
          return
        }
        if (
          !initialRecord ||
          !(await this.mayRemove(recordPath, initialRecord, now, leaseMs))
        ) {
          return
        }

        const sweptPath = `${recordPath}.${randomUUID()}.sweep`
        try {
          await rename(recordPath, sweptPath)
        } catch {
          // Another publisher or sweeper may have moved the record first.
          return
        }

        let raw: string | undefined
        let record: CacheKeepRegistryRecord | undefined
        try {
          raw = await readFile(sweptPath, 'utf8')
          record = normalizeRecord(JSON.parse(raw))
        } catch {
          // Unreadable records are not safe to classify as expired.
        }

        if (
          record &&
          (await this.mayRemove(recordPath, record, now, leaseMs))
        ) {
          try {
            await rm(sweptPath, { force: true })
          } catch {
            // Cleanup is best-effort and must not change CacheKeep behavior.
          }
          return
        }

        await this.restoreSweptRecord(recordPath, sweptPath, raw)
      }),
    )
  }

  private async restoreSweptRecord(
    recordPath: string,
    sweptPath: string,
    raw: string | undefined,
  ): Promise<void> {
    try {
      await link(sweptPath, recordPath)
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? error.code
          : undefined
      if (code === 'EEXIST') {
        // A newer atomic publication already occupies the original path.
        try {
          await rm(sweptPath, { force: true })
        } catch {
          // Cleanup is best-effort and must not change CacheKeep behavior.
        }
        return
      }
      if (raw === undefined) return

      try {
        if (
          !(await createWindowsOwnerOnly(
            recordPath,
            raw,
            this.options.ownerOnly,
          ))
        )
          await writeFile(recordPath, raw, {
            encoding: 'utf8',
            flag: 'wx',
            mode: 0o600,
          })
      } catch (writeError) {
        const writeCode =
          writeError && typeof writeError === 'object' && 'code' in writeError
            ? writeError.code
            : undefined
        if (writeCode !== 'EEXIST') return
      }
    }

    try {
      await rm(sweptPath, { force: true })
    } catch {
      // Cleanup is best-effort and must not change CacheKeep behavior.
    }
  }
}
