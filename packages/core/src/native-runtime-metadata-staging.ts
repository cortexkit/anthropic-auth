import { lstat, readdir, realpath, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { canonicalFilePath } from '@cortexkit/common-auth/fs'

export const MIN_STAGE_AGE_MS = 10 * 60_000
const STAGE_SWEEP_LIMIT = 256

// Throttle staging sweeps: orphaned copies come only from a process that was
// killed mid-write, and a copy cannot be old enough to remove until it is
// MIN_STAGE_AGE_MS old. Re-reading the state folder on every write would cost
// a readdir for no new result, so each folder and name rule sweeps at most
// once per interval within this process. The locked runtime writer and the
// runtime metadata writer have separate rules, as does each state file.
let stageSweepNow: () => number = () => Date.now()

export function __setStageSweepClockForTest(clock: () => number): void {
  stageSweepNow = clock
}

export function __resetStageSweepsForTest(): void {
  lastStageSweepAtByKey.clear()
  stageSweepNow = () => Date.now()
}

const lastStageSweepAtByKey = new Map<string, number>()

export function canonicalRuntimeMetadataPath(
  path: string,
  unsafe: () => Error,
) {
  return canonicalFilePath(path, {
    realpath,
    lstat,
    readlink: async () => {
      // Resolve directory aliases without following runtime leaf symlinks,
      // which the normal owner-only runtime reader would refuse.
      throw unsafe()
    },
  })
}

export function runtimeMetadataStagePrefix(path: string) {
  return `${basename(path)}.native-runtime-metadata.`
}

export function sweepNativeRuntimeMetadataStages(dir: string, prefix: string) {
  return sweepNativeRuntimeStages(
    dir,
    (name) =>
      name.startsWith(prefix) &&
      /^\d+\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.partial$/.test(
        name.slice(prefix.length),
      ),
    `metadata:${dir}\0${prefix}`,
  )
}

export async function sweepNativeRuntimeStages(
  dir: string,
  matches: (name: string) => boolean,
  sweepKey?: string,
) {
  let sweepNow: number | undefined
  if (sweepKey !== undefined) {
    sweepNow = stageSweepNow()
    const last = lastStageSweepAtByKey.get(sweepKey)
    if (last !== undefined && sweepNow - last < MIN_STAGE_AGE_MS) return
    // Record when the sweep starts so concurrent writers do not both sweep.
    lastStageSweepAtByKey.set(sweepKey, sweepNow)
  }
  const names = await readdir(dir).catch(() => [])
  const candidates = names.filter(matches).slice(0, STAGE_SWEEP_LIMIT)
  const cutoff = (sweepNow ?? stageSweepNow()) - MIN_STAGE_AGE_MS
  for (const name of candidates) {
    const stage = join(dir, name)
    try {
      // Staging names are never reused. Check only the file's metadata, since
      // the staged contents can contain private account data.
      const info = await lstat(stage)
      if (info.isFile() && info.mtimeMs < cutoff) await unlink(stage)
    } catch {
      // A writer or another sweep may already have removed this copy.
    }
  }
}
