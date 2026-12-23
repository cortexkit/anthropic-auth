import { expect, spyOn } from 'bun:test'
import * as filesystem from 'node:fs/promises'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  mutateVaultRoster,
  projectVaultRoster,
} from '@cortexkit/common-auth/claustrum'
import type { NativeLockEvent } from '../native-lock-observer.ts'
import { toNativeQuotaMap } from '../native-quota-codec.ts'
import {
  isNativeRuntimeStagingName,
  readNativeRuntime,
} from '../native-runtime.ts'
import {
  createVaultPruningFixture,
  day,
  pruneInventory,
  pruneNow,
} from './native-vault-pruning-fixture.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'

const { test, deferCleanup, gate, trackDetached } = createTestLifetimeSuite()
const old = pruneNow - 31 * day
const recent = pruneNow - 10 * day

async function fixture(onLockEvent?: (event: NativeLockEvent) => void) {
  const root = await mkdtemp(join(tmpdir(), 'native-vault-pruning-'))
  const f = await createVaultPruningFixture(root, onLockEvent).catch(
    async (error) => {
      await rm(root, { force: true, recursive: true })
      throw error
    },
  )
  deferCleanup(() => f.close())
  deferCleanup(() => rm(root, { force: true, recursive: true }))
  return {
    ...f,
    async accounts() {
      const read = await readNativeRuntime(
        f.vaultPaths.runtime,
        f.vaultPaths.storageId,
      )
      if (read.status !== 'ready') throw new Error('Expected runtime metadata')
      return read.state.accounts
    },
  }
}

test('vault prune removes eight old departed routes and leaves the current row intact', async () => {
  const acquired: NativeLockEvent[] = []
  const f = await fixture((event) => {
    if (event.name === 'native-runtime' && event.type === 'acquired')
      acquired.push(event)
  })
  await f.seed({
    1: {},
    2: { lastUsed: old },
    3: { lastUsed: old },
    4: { lastUsed: old },
    5: { lastUsed: old },
    6: { lastUsed: old },
    7: { lastUsed: old },
    8: { lastUsed: old },
    9: { lastUsed: old, quotaErrorClearedAt: old + 1 },
    10: { lastUsed: old },
  })
  const before = await f.accounts()
  expect(Object.keys(before)).toHaveLength(10)
  const inventory = pruneInventory(9, 10)
  const roster = await f.refresh({
    ...inventory,
    credentials: inventory.credentials.map((row, i) =>
      i === 1 ? { ...row, state: 'revoked' } : row,
    ),
  })
  expect(roster?.rows.map((row) => row.state)).toContain('revoked')
  await f.waitForPrune()
  const current = f.rowFor(9).routeId
  const revoked = f.rowFor(10).routeId
  const after = await f.accounts()
  expect(Object.keys(after).sort()).toEqual([current, revoked].sort())
  expect(after[current]).toEqual(before[current])
  expect(after[revoked]).toEqual(before[revoked])
  expect(acquired).toEqual([
    expect.objectContaining({ detached: true, path: f.vaultPaths.runtime }),
  ])
})

test('vault prune keeps recent departed activity and the exact 30-day boundary', async () => {
  const f = await fixture()
  await f.seed({
    1: { lastUsed: recent },
    2: {
      lastUsed: old,
      quota: toNativeQuotaMap({
        accountIdentity: f.rowFor(2).accountIdentity,
        checkedAt: recent,
        source: 'poll',
        seven_day: { checkedAt: recent, usedPercent: 20, remainingPercent: 80 },
      }),
    },
    3: { lastUsed: old, quotaErrorClearedAt: recent },
    4: {
      lastUsed: old,
      prime: { count: 1, inputTokens: 2, outputTokens: 3, since: recent },
    },
    5: { lastUsed: pruneNow - 30 * day },
    6: { lastUsed: old },
  })
  const before = { ...(await f.accounts()) }
  delete before[f.rowFor(6).routeId]
  await f.refresh()
  await f.waitForPrune()
  expect(await f.accounts()).toEqual(before)
})

test('vault prune leaves incomplete and stale discovery alone', async () => {
  const f = await fixture()
  await f.seed({ 1: { lastUsed: old } })
  await mutateVaultRoster(f.vaultPaths.roster, () => ({
    next: projectVaultRoster(undefined, pruneInventory(9, 1)),
    result: undefined,
  }))
  const before = await f.accounts()
  const roster = await f.refresh({
    ...pruneInventory(9),
    skipped: [
      { credentialId: f.rowFor(1).credentialId, reason: 'empty state' },
    ],
  })
  expect(roster?.complete).toBe(false)
  expect(roster?.rows.some((row) => row.stale)).toBe(true)
  expect(f.hasScheduledPrune()).toBe(false)
  expect(await f.accounts()).toEqual(before)

  expect((await f.refresh(pruneInventory(9)))?.complete).toBe(true)
  await f.waitForPrune()
  expect(await f.accounts()).toEqual({})
})

test('vault prune skips an incomplete roster with no stale rows', async () => {
  const f = await fixture()
  await f.seed({ 1: { lastUsed: old } })
  const before = await f.accounts()
  const roster = await f.refresh({
    ...pruneInventory(9),
    skipped: [
      { credentialId: f.rowFor(2).credentialId, reason: 'empty state' },
    ],
  })
  expect(roster?.complete).toBe(false)
  expect(roster?.rows.map((row) => [row.routeId, Boolean(row.stale)])).toEqual([
    [f.rowFor(9).routeId, false],
  ])
  await f.waitForPrune()
  expect(await f.accounts()).toEqual(before)

  expect((await f.refresh(pruneInventory(9)))?.complete).toBe(true)
  await f.waitForPrune()
  expect(await f.accounts()).toEqual({})
})

for (const interference of [
  'rejoining route',
  'stale roster',
  'failed roster read',
] as const) {
  test(`vault prune abandons the whole staged removal for a ${interference}`, async () => {
    const f = await fixture()
    await f.seed({ 1: { lastUsed: old }, 2: { lastUsed: old } })
    const before = await readFile(f.vaultPaths.runtime, 'utf8')

    const entered = gate()
    const release = gate()
    const original = filesystem.open
    let staged = false
    const hold = spyOn(filesystem, 'open').mockImplementation(
      async (path, flags, mode) => {
        if (
          !staged &&
          typeof path === 'string' &&
          dirname(path) === dirname(f.vaultPaths.runtime) &&
          isNativeRuntimeStagingName(f.vaultPaths.runtime, basename(path))
        ) {
          staged = true
          entered.open()
          await release.wait
        }
        return original(path, flags, mode)
      },
    )
    try {
      await f.refresh()
      expect(f.hasScheduledPrune()).toBe(true)
      const prune = f.waitForPrune()
      trackDetached(prune)
      await Promise.race([entered.wait, prune])
      expect(staged).toBe(true)
      if (interference === 'rejoining route') {
        // Discovery must be able to publish while the runtime writer is held.
        const roster = await f.refresh(pruneInventory(9, 1))
        expect(roster?.rows.map((row) => row.routeId)).toContain(
          f.rowFor(1).routeId,
        )
      } else if (interference === 'stale roster') {
        await mutateVaultRoster(f.vaultPaths.roster, (current) => {
          if (!current?.rows[0]) throw new Error('Missing fixture roster')
          current.rows[0].stale = true
          return { next: current, result: undefined }
        })
      } else {
        await filesystem.writeFile(f.vaultPaths.roster, '{bad json')
      }
      release.open()
      await prune
    } finally {
      hold.mockRestore()
      release.open()
    }
    expect(await readFile(f.vaultPaths.runtime, 'utf8')).toBe(before)
  })
}

test('vault prune runs at most once per 24 hours even when discovery confirms the same roster', async () => {
  const f = await fixture()
  await f.seed({ 1: { lastUsed: old } })
  await f.refresh()
  await f.waitForPrune()
  expect(await f.accounts()).toEqual({})

  await f.seed({ 2: { lastUsed: old } })
  f.advance(day - 1)
  await f.refresh()
  expect(f.hasScheduledPrune()).toBe(false)
  expect(Object.keys(await f.accounts())).toEqual([f.rowFor(2).routeId])

  f.advance(1)
  await f.refresh()
  await f.waitForPrune()
  expect(await f.accounts()).toEqual({})
})
