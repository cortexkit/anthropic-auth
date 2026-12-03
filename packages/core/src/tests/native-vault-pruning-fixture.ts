import { spyOn } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectVaultRoster } from '@cortexkit/common-auth/claustrum'
import type { NativeCustodyInventory } from '../native-custody.ts'
import type { NativeLockEvent } from '../native-lock-observer.ts'
import { nativeQuotaCodec } from '../native-quota-codec.ts'
import {
  type NativeRuntimeEntry,
  updateNativeRuntime,
} from '../native-runtime.ts'
import { nativeVaultPaths } from '../native-vault-paths.ts'
import { createNativeVaultRuntime } from '../native-vault-runtime.ts'
import { resolveNativePoolPaths } from '../pool-paths.ts'
import { createNativePoolStore } from '../pool-store.ts'
import { initializeNativeTestAuthority } from './native-authority-fixture.ts'

export const day = 24 * 60 * 60 * 1000
export const pruneNow = Date.UTC(2026, 0, 1)

export function pruneInventory(...ids: number[]): NativeCustodyInventory {
  return {
    view: `list-${ids.join('-')}`,
    credentials: ids.map((id) => ({
      credentialId: `oauth:anthropic:fixture-${id}`,
      credentialType: 'oauth',
      accountIdentity: `11111111-2222-4333-8444-${String(id).padStart(12, '0')}`,
      state: 'active',
    })),
    skipped: [],
  }
}

export async function createVaultPruningFixture(
  root: string,
  onLockEvent?: (event: NativeLockEvent) => void,
) {
  const paths = await resolveNativePoolPaths(
    join(root, 'anthropic-auth.json'),
    join(root, 'anthropic-auth-state.json'),
  )
  await initializeNativeTestAuthority(paths)
  const vaultPaths = nativeVaultPaths(paths)
  const enrollment = join(root, 'enrollment.json')
  await writeFile(
    enrollment,
    JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
    { mode: 0o600 },
  )
  const store = createNativePoolStore({
    paths: vaultPaths,
    quota: nativeQuotaCodec,
  })
  try {
    await store.initialize()
  } finally {
    await store.close()
  }
  let inventory = pruneInventory(9)
  let now = pruneNow
  const runtime = createNativeVaultRuntime({
    paths,
    host: 'opencode',
    env: { OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: enrollment },
    discover: async () => inventory,
    now: () => now,
    onLockEvent,
  })
  let prune: Promise<void> | undefined
  const tracker = runtime.quotaObservations
  const track = tracker.trackPublication.bind(tracker)
  const spy = spyOn(tracker, 'trackPublication').mockImplementation(
    <T>(write: (signal: AbortSignal) => Promise<T>) => {
      const work = track(write)
      prune = work.then(
        () => {},
        () => {},
      )
      return work
    },
  )
  const rowFor = (id: number) => {
    const row = projectVaultRoster(undefined, pruneInventory(id), { now })
      .rows[0]
    if (!row?.accountIdentity) throw new Error('Missing fixture roster binding')
    return { ...row, accountIdentity: row.accountIdentity }
  }
  return {
    vaultPaths,
    rowFor,
    advance(ms: number) {
      now += ms
    },
    refresh(next = inventory) {
      inventory = next
      return runtime.refresh(undefined, 'ready')
    },
    hasScheduledPrune: () => prune !== undefined,
    async waitForPrune() {
      const work = prune
      prune = undefined
      await work
    },
    async close() {
      try {
        await runtime.close()
      } finally {
        spy.mockRestore()
      }
    },
    async seed(entries: Record<number, Omit<NativeRuntimeEntry, 'binding'>>) {
      await updateNativeRuntime(
        vaultPaths.runtime,
        vaultPaths.storageId,
        (current) => {
          for (const [id, metadata] of Object.entries(entries)) {
            const row = rowFor(Number(id))
            current.accounts[row.routeId] = {
              binding: {
                kind: 'custody',
                storageId: vaultPaths.storageId,
                routeId: row.routeId,
                credentialId: row.credentialId,
                accountIdentity: row.accountIdentity,
                recordVersion: 1,
              },
              ...metadata,
            }
          }
          return current
        },
      )
    },
  }
}
