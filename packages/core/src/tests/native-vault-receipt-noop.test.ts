import { expect, spyOn } from 'bun:test'
import * as filesystem from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import * as claustrum from '@cortexkit/common-auth/claustrum'
import { lockPathFor } from '@cortexkit/common-auth/fs'
import type { NativeLockEvent } from '../native-lock-observer.ts'
import * as runtimeFile from '../native-runtime.ts'
import {
  isNativeRuntimeStagingName,
  readNativeRuntime,
  updateNativeRuntime,
  updateNativeRuntimeOptional,
} from '../native-runtime.ts'
import {
  createVaultReceiptFixture,
  receiptRuntimeFileId,
  receiptTime,
} from './native-vault-receipt-fixture.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'

const { test, deferCleanup, gate, trackDetached } = createTestLifetimeSuite()

async function seededFixture(observe?: (event: NativeLockEvent) => void) {
  const root = await mkdtemp(join(tmpdir(), 'native-vault-receipt-noop-'))
  let lockAcquisitions = 0
  let fixture: Awaited<ReturnType<typeof createVaultReceiptFixture>> | undefined
  deferCleanup(async () => {
    try {
      await fixture?.runtime.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  fixture = await createVaultReceiptFixture(root, (event) => {
    if (event.name !== 'native-runtime') return
    if (event.type === 'acquired') lockAcquisitions++
    observe?.(event)
  })
  const { runtime, vaultPaths } = fixture
  const receipt = await runtime.authorize('main')
  expect(await runtime.publish(receipt, { lastUsed: receiptTime })).toBe(true)
  expect(lockAcquisitions).toBe(1)
  const path = vaultPaths.runtime
  const storageId = vaultPaths.storageId
  const initialFile = await receiptRuntimeFileId(path)
  lockAcquisitions = 0
  return {
    ...fixture,
    receipt,
    path,
    storageId,
    initialFile,
    lockAcquisitions: () => lockAcquisitions,
  }
}

async function publishAcrossLateRosterRead(
  f: Awaited<ReturnType<typeof seededFixture>>,
  whilePaused: () => Promise<void>,
) {
  const entered = gate()
  const release = gate()
  const read = claustrum.readVaultRoster
  let reads = 0
  const spy = spyOn(claustrum, 'readVaultRoster').mockImplementation((async (
    ...args: Parameters<typeof read>
  ) => {
    const roster = await read(...args)
    if (String(args[0]) === f.vaultPaths.roster && ++reads === 2) {
      entered.open()
      await release.wait
    }
    return roster
  }) as typeof read)
  const pending = Promise.allSettled([
    f.runtime.publish(f.receipt, { lastUsed: receiptTime }),
  ])
  trackDetached(pending)
  try {
    await Promise.race([
      entered.wait,
      pending.then(() => {
        throw new Error(
          'Receipt publication did not reach the late roster read',
        )
      }),
    ])
    await whilePaused()
  } finally {
    release.open()
    await pending
    spy.mockRestore()
  }
  return (await pending)[0]
}

test('identical vault receipts take zero runtime locks and publish zero files', async () => {
  const f = await seededFixture()
  let file = f.initialFile
  let writes = 0
  for (let i = 0; i < 10; i++) {
    expect(await f.runtime.publish(f.receipt, { lastUsed: receiptTime })).toBe(
      true,
    )
    const nextFile = await receiptRuntimeFileId(f.path)
    if (nextFile !== file) writes++
    file = nextFile
  }
  expect({ lockAcquisitions: f.lockAcquisitions(), writes }).toEqual({
    lockAcquisitions: 0,
    writes: 0,
  })
})

for (const change of [
  'enrollment removal',
  'primary pin replacement',
] as const) {
  test(`a vault receipt no-op refuses ${change} during its unlocked runtime read`, async () => {
    const f = await seededFixture()
    const entered = gate()
    const release = gate()
    const read = runtimeFile.readNativeRuntime
    let held = false
    const spy = spyOn(runtimeFile, 'readNativeRuntime').mockImplementation(
      async (...args) => {
        if (!held && args[0] === f.path) {
          held = true
          entered.open()
          await release.wait
        }
        return read(...args)
      },
    )
    const pending = Promise.allSettled([
      f.runtime.publish(f.receipt, { lastUsed: receiptTime }),
    ])
    trackDetached(pending)
    try {
      await Promise.race([entered.wait, pending])
      expect(held).toBe(true)
      expect(f.lockAcquisitions()).toBe(0)
      if (change === 'enrollment removal') await filesystem.rm(f.enrollmentFile)
      else {
        const result = await f.store.updateSettings((settings) => {
          settings.claustrum = {
            primaryAccount: {
              credentialId: f.receipt.credentialId,
              accountId: '22222222-2222-4333-8444-555555555555',
            },
          }
        })
        expect(result.outcome).toBe('updated')
      }
    } finally {
      release.open()
      await pending
      spy.mockRestore()
    }
    expect((await pending)[0]).toMatchObject({
      status: 'rejected',
      reason: { code: 'publication-refused' },
    })
    expect(await receiptRuntimeFileId(f.path)).toBe(f.initialFile)
  })
}

for (const path of ['unlocked', 'locked'] as const) {
  test(`a ${path} vault receipt no-op refuses enrollment removal during its late roster read`, async () => {
    const f = await seededFixture()
    const read = runtimeFile.readNativeRuntime
    let forceMiss = path === 'locked'
    const spy = spyOn(runtimeFile, 'readNativeRuntime').mockImplementation(
      async (...args) => {
        if (forceMiss && args[0] === f.path) {
          forceMiss = false
          return { status: 'missing' }
        }
        return read(...args)
      },
    )
    try {
      const result = await publishAcrossLateRosterRead(f, async () => {
        expect(f.lockAcquisitions()).toBe(path === 'locked' ? 1 : 0)
        await filesystem.rm(f.enrollmentFile)
      })
      expect(result).toMatchObject({
        status: 'rejected',
        reason: { code: 'publication-refused' },
      })
      expect(await receiptRuntimeFileId(f.path)).toBe(f.initialFile)
    } finally {
      spy.mockRestore()
    }
  })
}

test('an unlocked vault receipt no-op refuses a newer durable version published during its late roster read', async () => {
  const f = await seededFixture()
  let peerFile: string | undefined
  const result = await publishAcrossLateRosterRead(f, async () => {
    expect(f.lockAcquisitions()).toBe(0)
    await updateNativeRuntime(f.path, f.storageId, (current) => {
      const binding = Object.values(current.accounts)[0]?.binding
      if (binding?.kind !== 'custody')
        throw new Error('Missing custody binding')
      binding.recordVersion = 2
      return current
    })
    peerFile = await receiptRuntimeFileId(f.path)
    expect(peerFile).not.toBe(f.initialFile)
  })
  expect(result).toEqual({ status: 'fulfilled', value: false })
  if (peerFile === undefined) throw new Error('The peer write did not run')
  expect(await receiptRuntimeFileId(f.path)).toBe(peerFile)
  const read = await readNativeRuntime(f.path, f.storageId)
  expect(
    read.status === 'ready' && Object.values(read.state.accounts)[0]?.binding,
  ).toMatchObject({ recordVersion: 2 })
})

test('a locked runtime no-op refuses a peer write during its final enrollment check', async () => {
  const f = await seededFixture()
  const entered = gate()
  const release = gate()
  const pending = Promise.allSettled([
    updateNativeRuntimeOptional(
      f.path,
      f.storageId,
      () => {
        throw new Error('The no-op must not enter the write path')
      },
      {
        isUnchanged: () => true,
        beforeRename: async () => 'publish',
        beforeUnchanged: async () => {
          entered.open()
          await release.wait
          return 'publish'
        },
      },
    ),
  ])
  trackDetached(pending)
  let peerFile: string | undefined
  try {
    await Promise.race([
      entered.wait,
      pending.then(() => {
        throw new Error('The no-op did not reach the final enrollment check')
      }),
    ])
    await rm(lockPathFor(f.path, 'native-runtime'))
    await updateNativeRuntime(f.path, f.storageId, (current) => {
      const binding = Object.values(current.accounts)[0]?.binding
      if (binding?.kind !== 'custody')
        throw new Error('Missing custody binding')
      binding.recordVersion = 2
      return current
    })
    peerFile = await receiptRuntimeFileId(f.path)
    expect(peerFile).not.toBe(f.initialFile)
  } finally {
    release.open()
    await pending
  }
  expect((await pending)[0]).toMatchObject({
    status: 'rejected',
    reason: { code: 'publication-refused' },
  })
  expect(await receiptRuntimeFileId(f.path)).toBe(peerFile)
  const read = await readNativeRuntime(f.path, f.storageId)
  expect(
    read.status === 'ready' && Object.values(read.state.accounts)[0]?.binding,
  ).toMatchObject({ recordVersion: 2 })
})

test('a locked runtime no-op accepts an unchanged file after cache eviction during enrollment', async () => {
  const f = await seededFixture()
  const entered = gate()
  const release = gate()
  const pending = Promise.allSettled([
    updateNativeRuntimeOptional(
      f.path,
      f.storageId,
      () => {
        throw new Error('The no-op must not enter the write path')
      },
      {
        isUnchanged: () => true,
        beforeRename: async () => 'publish',
        beforeUnchanged: async () => {
          entered.open()
          await release.wait
          return 'publish'
        },
      },
    ),
  ])
  trackDetached(pending)
  try {
    await Promise.race([
      entered.wait,
      pending.then(() => {
        throw new Error('The no-op did not reach the final enrollment check')
      }),
    ])
    for (let i = 0; i < 5; i++) {
      const path = join(dirname(f.path), `other-runtime-${i}.json`)
      await updateNativeRuntime(path, f.storageId, (state) => state)
      expect((await readNativeRuntime(path, f.storageId)).status).toBe('ready')
    }
  } finally {
    release.open()
    await pending
  }
  expect((await pending)[0]).toEqual({
    status: 'fulfilled',
    value: { status: 'unchanged' },
  })
  expect(await receiptRuntimeFileId(f.path)).toBe(f.initialFile)
})

test('vault recency coalesces advances below one second and writes at one second', async () => {
  const f = await seededFixture()
  expect(
    await f.runtime.publish(f.receipt, { lastUsed: receiptTime + 999 }),
  ).toBe(true)
  expect({
    lockAcquisitions: f.lockAcquisitions(),
    file: await receiptRuntimeFileId(f.path),
  }).toEqual({
    lockAcquisitions: 0,
    file: f.initialFile,
  })
  expect(
    await f.runtime.publish(f.receipt, { lastUsed: receiptTime + 1_000 }),
  ).toBe(true)
  expect(f.lockAcquisitions()).toBe(1)
  expect(await receiptRuntimeFileId(f.path)).not.toBe(f.initialFile)
  const read = await readNativeRuntime(f.path, f.storageId)
  expect(
    read.status === 'ready' && Object.values(read.state.accounts)[0]?.lastUsed,
  ).toBe(receiptTime + 1_000)
})

test('contended vault recency rechecks the published timestamp before staging', async () => {
  const staged = gate()
  const release = gate()
  const waiting = gate()
  let observeSecond = false
  const f = await seededFixture((event) => {
    if (observeSecond && event.type === 'acquiring') waiting.open()
  })
  const open = filesystem.open
  let stages = 0
  const spy = spyOn(filesystem, 'open').mockImplementation(
    async (path, flags, mode) => {
      if (
        typeof path === 'string' &&
        dirname(path) === dirname(f.path) &&
        isNativeRuntimeStagingName(f.path, basename(path)) &&
        ++stages === 1
      ) {
        staged.open()
        await release.wait
      }
      return open(path, flags, mode)
    },
  )
  const first = f.runtime.publish(f.receipt, { lastUsed: receiptTime + 1_000 })
  const firstSettled = Promise.allSettled([first])
  trackDetached(firstSettled)
  let secondSettled: Promise<PromiseSettledResult<boolean>[]> | undefined
  try {
    await Promise.race([staged.wait, firstSettled])
    expect(stages).toBe(1)
    observeSecond = true
    const second = f.runtime.publish(f.receipt, {
      lastUsed: receiptTime + 1_001,
    })
    secondSettled = Promise.allSettled([second])
    trackDetached(secondSettled)
    await Promise.race([
      waiting.wait,
      second.then(() => {
        throw new Error('Second receipt did not enter the lock path')
      }),
    ])
    release.open()
    expect(await first).toBe(true)
    expect(await second).toBe(true)
  } finally {
    release.open()
    await firstSettled
    await secondSettled
    spy.mockRestore()
  }
  const read = await readNativeRuntime(f.path, f.storageId)
  expect({
    lockAcquisitions: f.lockAcquisitions(),
    stages,
    lastUsed:
      read.status === 'ready'
        ? Object.values(read.state.accounts)[0]?.lastUsed
        : undefined,
  }).toEqual({ lockAcquisitions: 2, stages: 1, lastUsed: receiptTime + 1_000 })
})

test('identical mixed vault metadata is a no-op but a new timestamp in a mixed patch writes', async () => {
  const f = await seededFixture()
  const profile = { tier: 'max', orgType: 'team', checkedAt: receiptTime }
  const patch = { profile, lastUsed: receiptTime }
  expect(await f.runtime.publish(f.receipt, patch)).toBe(true)
  const file = await receiptRuntimeFileId(f.path)
  expect(await f.runtime.publish(f.receipt, patch)).toBe(true)
  expect({
    lockAcquisitions: f.lockAcquisitions(),
    file: await receiptRuntimeFileId(f.path),
  }).toEqual({
    lockAcquisitions: 1,
    file,
  })
  expect(
    await f.runtime.publish(f.receipt, { profile, lastUsed: receiptTime + 1 }),
  ).toBe(true)
  expect(f.lockAcquisitions()).toBe(2)
  expect(await receiptRuntimeFileId(f.path)).not.toBe(file)
})

test('vault recency still writes for a new record version or a different credential binding', async () => {
  const f = await seededFixture()
  await f.advance(2)
  const newer = await f.runtime.authorize('main')
  expect(newer.recordVersion).toBe(2)
  expect(await f.runtime.publish(newer, { lastUsed: receiptTime })).toBe(true)
  expect(f.lockAcquisitions()).toBe(1)
  expect(await receiptRuntimeFileId(f.path)).not.toBe(f.initialFile)
  await readNativeRuntime(f.path, f.storageId)
  await updateNativeRuntime(f.path, f.storageId, (current) => {
    const binding = Object.values(current.accounts)[0]?.binding
    if (binding?.kind !== 'custody') throw new Error('Missing custody binding')
    binding.credentialId = 'different-credential'
    return current
  })
  const changed = await receiptRuntimeFileId(f.path)
  expect(await f.runtime.publish(newer, { lastUsed: receiptTime })).toBe(true)
  expect(f.lockAcquisitions()).toBe(2)
  expect(await receiptRuntimeFileId(f.path)).not.toBe(changed)
  const read = await readNativeRuntime(f.path, f.storageId)
  expect(
    read.status === 'ready' && Object.values(read.state.accounts)[0]?.binding,
  ).toMatchObject({
    credentialId: newer.credentialId,
    recordVersion: 2,
  })
})

test('a vault receipt that needs the lock cannot overwrite a newer external version', async () => {
  const locked = gate()
  const release = gate()
  const waiting = gate()
  let observing = false
  const f = await seededFixture((event) => {
    if (observing && event.type === 'acquiring') waiting.open()
  })
  const peer = updateNativeRuntime(f.path, f.storageId, async (current) => {
    const entry = Object.values(current.accounts)[0]
    if (entry?.binding.kind !== 'custody')
      throw new Error('Missing custody binding')
    entry.binding.recordVersion = 2
    entry.lastUsed = receiptTime + 5_000
    locked.open()
    await release.wait
    return current
  })
  const peerSettled = Promise.allSettled([peer])
  trackDetached(peerSettled)
  try {
    await Promise.race([
      locked.wait,
      peer.then(() => {
        throw new Error('Peer did not hold the lock')
      }),
    ])
    observing = true
    const pending = f.runtime.publish(f.receipt, {
      lastUsed: receiptTime + 2_000,
    })
    const settled = Promise.allSettled([pending])
    trackDetached(settled)
    await Promise.race([
      waiting.wait,
      pending.then(() => {
        throw new Error('Receipt did not try the lock')
      }),
    ])
    release.open()
    await peer
    expect(await pending).toBe(false)
  } finally {
    release.open()
  }
  const read = await readNativeRuntime(f.path, f.storageId)
  expect(
    read.status === 'ready' && Object.values(read.state.accounts)[0],
  ).toMatchObject({
    binding: { recordVersion: 2 },
    lastUsed: receiptTime + 5_000,
  })
})
