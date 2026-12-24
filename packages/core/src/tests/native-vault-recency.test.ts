import { expect, spyOn } from 'bun:test'
import * as filesystem from 'node:fs/promises'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  ClaustrumCredentialError,
  mutateVaultRoster,
  readVaultRoster,
} from '@cortexkit/common-auth/claustrum'
import { acquireRefreshFileLock, lockPathFor } from '@cortexkit/common-auth/fs'
import { logger } from '../logger.ts'
import {
  acquireNativeAccountRuntime,
  createNativeAccountRuntime,
} from '../native-account-runtime.ts'
import {
  applyNativeMetadataPatch,
  type NativeAccountMetadataPatch,
  nativeQuotaFailure,
} from '../native-account-view.ts'
import type {
  NativeCustodyClient,
  NativeCustodyReceipt,
} from '../native-custody.ts'
import { fromNativeQuotaMap, nativeQuotaCodec } from '../native-quota-codec.ts'
import {
  isNativeRuntimeStagingName,
  NativeRuntimeError,
  type NativeRuntimeState,
  readNativeRuntime,
  updateNativeRuntime,
  updateNativeRuntimeOptional,
} from '../native-runtime.ts'
import { createNativeUsagePublisher } from '../native-usage-publication.ts'
import { nativeVaultPaths } from '../native-vault-paths.ts'
import {
  createNativeVaultRuntime,
  type NativeVaultRuntime,
  publishNativeVaultRuntimeSeed,
} from '../native-vault-runtime.ts'
import { resolveNativePoolPaths } from '../pool-paths.ts'
import { createNativePoolStore } from '../pool-store.ts'
import { QuotaManager } from '../quota-manager.ts'
import { initializeNativeTestAuthority } from './native-authority-fixture.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'
import { vaultOutageClock } from './vault-outage-clock.ts'

const { test, deferCleanup, gate, trackDetached } = createTestLifetimeSuite()
const uuid = '11111111-2222-4333-8444-555555555555'
const uuid2 = '22222222-2222-4333-8444-555555555555'
const id = 'oauth:anthropic'
const now = 1_000_000
// Used to assert receipt publication leaves roster writers independent.
const rosterWriteLock = 'claustrum-roster-write'
type Row = Awaited<
  ReturnType<NativeCustodyClient['listScoped']>
>['rows'][number]

function listing(recordVersion: number): Row {
  return {
    id,
    accountId: uuid,
    credentialType: 'oauth',
    categories: ['anthropic-native'],
    refreshAdapter: 'anthropic',
    serves: ['anthropic'],
    providerIds: [],
    chargeBasis: 'unknown',
    chargeBasisSource: 'unknown',
    state: 'active',
    operations: ['read'],
    recordVersion,
    createdAtMs: null,
  }
}

async function readBytes(path: string): Promise<Buffer | undefined> {
  return readFile(path).catch((error: unknown) => {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return undefined
    throw error
  })
}

/**
 * A vault enrollment whose synthetic Claustrum client serves one credential.
 * `advance` moves both the scoped listing and the served credential to a new
 * record version and runs discovery, as a vault rotation would.
 */
async function fixture(extraRows: readonly Row[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'native-vault-recency-'))
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  const paths = await resolveNativePoolPaths(join(root, 'anthropic-auth.json'))
  await initializeNativeTestAuthority(paths)
  const vaultPaths = nativeVaultPaths(paths)
  const enrollmentFile = join(root, 'opencode-enrollment.json')
  const env = {
    OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: enrollmentFile,
  }
  await writeFile(
    enrollmentFile,
    JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
    { mode: 0o600 },
  )
  const store = createNativePoolStore({
    paths: vaultPaths,
    quota: nativeQuotaCodec,
  })
  await store.initialize()
  let version = 1
  let rows: readonly Row[] = [listing(version), ...extraRows]
  const client: NativeCustodyClient = {
    listScoped: async () => ({
      view: `view-${rows[0]?.recordVersion}`,
      rows,
      grants: undefined,
      grantTuples: undefined,
    }),
    getScoped: async (input) => ({
      credentialId: input.credentialId,
      accountId: rows.find((row) => row.id === input.credentialId)?.accountId,
      material: `synthetic-bearer-${version}`,
      recordVersion: version,
      expiresAtMs: now + 3_600_000,
    }),
    reportAuthFailureScoped: async () => {},
    close: () => {},
  }
  const options = {
    paths,
    host: 'opencode' as const,
    env,
    now: () => now,
    connect: async () => client,
    readToken: async () => ({ token: '01'.repeat(32), token_generation: 1 }),
  }
  const runtime = createNativeVaultRuntime(options)
  deferCleanup(() => runtime.close())
  return {
    vaultPaths,
    enrollmentFile,
    client,
    options,
    runtime,
    store,
    async advance(next: number, target: NativeVaultRuntime = runtime) {
      version = next
      rows = [listing(next)]
      const roster = await target.refresh()
      expect(roster?.rows.map((row) => row.credentialId)).toEqual([id])
    },
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

for (const lastLease of [false, true]) {
  test(`shared bookkeeping ${lastLease ? 'aborts only at final lease close' : 'survives another lease disposal'}`, async () => {
    const f = await fixture()
    const waiting = gate()
    let watching = false
    const options = {
      paths: f.options.paths,
      host: 'opencode' as const,
      vault: {
        ...f.options,
        onLockEvent: (event: { name: string; type: string }) => {
          if (
            watching &&
            event.name === 'native-runtime' &&
            event.type === 'acquiring'
          )
            waiting.open()
        },
      },
    }
    const a = acquireNativeAccountRuntime(options)
    const b = acquireNativeAccountRuntime(options)
    deferCleanup(() => a.close())
    deferCleanup(() => b.close())
    expect(a.quotaObservations).toBe(b.quotaObservations)
    await a.vault.refresh()
    const receipt = await b.vault.authorize('main')
    const accountIdentity = receipt.assertedAccountIdentity
    if (!accountIdentity)
      throw new Error('Fixture receipt has no account identity')
    await a.vault.publish(receipt, { lastUsed: now })
    const holder = await acquireRefreshFileLock({
      path: f.vaultPaths.runtime,
      name: 'native-runtime',
      ttlMs: 10_000,
    })
    if (!holder) throw new Error('Runtime fixture lock unavailable')
    deferCleanup(() => holder.release())
    watching = true
    const publish = (runtime: typeof a, usedPercent: number) => {
      const quota = {
        source: 'headers' as const,
        accountIdentity,
        checkedAt: now + usedPercent,
        five_hour: {
          usedPercent,
          remainingPercent: 100 - usedPercent,
          checkedAt: now + usedPercent,
        },
      }
      return runtime.quotaObservations.publish(
        'main',
        {
          lineage: 'shared-fixture',
          accountUuid: accountIdentity,
          generalExhausted: false,
          entry: {
            quota,
            checkedAt: now + usedPercent,
            refreshAfter: now + 60_000,
          },
        },
        (signal) =>
          runtime.vault.publish(
            receipt,
            { quota, lastUsed: now + usedPercent },
            signal,
          ),
      )
    }
    if (lastLease) await a.close()
    const pending = publish(lastLease ? b : a, 25)
    trackDetached(pending)
    await waiting.wait
    const closingAt = performance.now()
    if (!lastLease) await a.drainQuotaPublications()
    await (lastLease ? b : a).close()
    expect(performance.now() - closingAt).toBeLessThan(1_750)
    await holder.assertOwned()
    if (lastLease) {
      await pending
      expect((await runtimeEntry(f))?.lastUsed).toBe(now)
    } else {
      const next = publish(b, 50)
      trackDetached(next)
      await holder.release()
      await Promise.all([pending, next])
      await b.close()
      const entry = await runtimeEntry(f)
      expect(entry?.lastUsed).toBe(now + 50)
      expect(fromNativeQuotaMap(entry?.quota).five_hour?.remainingPercent).toBe(
        50,
      )
    }
  }, 15_000)
}

/**
 * Pause the next vault runtime write after it opens its staging file, which is
 * after the writer's in-lock change and before its final checks and rename.
 * Other files, including lock owner files, open normally.
 */
function holdNextRuntimeStage(runtimePath: string, restoreOnRelease = true) {
  const staged = gate()
  const release = gate()
  let holds = 0
  const original = filesystem.open
  const spy = spyOn(filesystem, 'open').mockImplementation(
    async (path, flags, mode) => {
      if (
        holds === 0 &&
        typeof path === 'string' &&
        dirname(path) === dirname(runtimePath) &&
        isNativeRuntimeStagingName(runtimePath, basename(path))
      ) {
        holds++
        staged.open()
        await release.wait
      }
      return original(path, flags, mode)
    },
  )
  deferCleanup(() => spy.mockRestore())
  return {
    staged: staged.wait,
    holds: () => holds,
    release() {
      if (restoreOnRelease) spy.mockRestore()
      release.open()
    },
  }
}

/**
 * Model a host that has already received an authorized 200 response and
 * records when the account was last used before returning it. The recency
 * write for receipt version 1 is held at its staged file while the same
 * runtime discovers and authorizes version 2; `interfere` then changes
 * something else before the write resumes.
 */
async function recencyOvertakenBeforeRename(
  f: Fixture,
  patch: Parameters<NativeVaultRuntime['publish']>[1],
  interfere: () => Promise<void> = async () => {},
) {
  const first = await f.runtime.authorize('main')
  expect(first.recordVersion).toBe(1)
  expect(first.accessToken).toBe('synthetic-bearer-1')
  expect(await f.runtime.publish(first, { lastUsed: now })).toBe(true)
  await f.advance(2)
  const runtimeBefore = await readBytes(f.vaultPaths.runtime)
  const rosterBefore = await readBytes(f.vaultPaths.roster)
  expect(runtimeBefore).toBeDefined()
  expect(rosterBefore).toBeDefined()
  const hold = holdNextRuntimeStage(f.vaultPaths.runtime)
  const response = (async () => {
    const response = new Response('authorized body', { status: 200 })
    const recorded = await f.runtime.publish(first, patch)
    return { response, recorded }
  })()
  const settled = Promise.allSettled([response])
  // Register the write with the test lifetime before anything below can
  // throw, so a body that fails or times out still waits for it before the
  // fixture's files are removed.
  trackDetached(settled)
  let successor: NativeCustodyReceipt
  try {
    // Wait for the hold or for the write to finish without reaching it; the
    // hold count below turns the second case into an assertion failure.
    await Promise.race([hold.staged, settled])
    expect(hold.holds()).toBe(1)
    successor = await f.runtime.authorize('main')
    await interfere()
  } finally {
    // Resume the held write and wait for it on every path, so a failed
    // assertion or interference never leaves it running past this helper.
    hold.release()
    await settled
  }
  const [outcome] = await settled
  expect(successor.recordVersion).toBe(2)
  expect(successor.accessToken).toBe('synthetic-bearer-2')
  expect(successor.credentialId).toBe(first.credentialId)
  expect(successor.assertedAccountIdentity).toBe(uuid)
  return { first, successor, outcome, runtimeBefore, rosterBefore }
}

async function runtimeEntry(f: Fixture) {
  const read = await readNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
  )
  if (read.status !== 'ready') throw new Error('Missing fixture runtime')
  const entries = Object.values(read.state.accounts)
  expect(entries).toHaveLength(1)
  return entries[0]
}

function quotaFailure(status: number, checkedAt = now + 100) {
  return nativeQuotaFailure(
    Object.assign(new Error('synthetic quota failure'), { status }),
    uuid,
    checkedAt,
  )
}

test('a held vault rename publishes twenty ordered mixed usage patches in two writes', async () => {
  const f = await fixture()
  const receipt = await f.runtime.authorize('main')
  await f.runtime.publish(receipt, { lastUsed: now - 1 })
  const initial = await runtimeEntry(f)
  if (!initial) throw new Error('Missing fixture runtime entry')
  const patches = Array.from(
    { length: 20 },
    (_, i): NativeAccountMetadataPatch => {
      const window = {
        checkedAt: now + i,
        usedPercent: i,
        remainingPercent: 100 - i,
      }
      return {
        lastUsed: now + i,
        quota: {
          accountIdentity: uuid,
          source: 'headers',
          checkedAt: now + i,
          ...(i % 2 === 0 ? { five_hour: window } : { seven_day: window }),
        },
        quotaErrorClearedAt: now + i,
        quotaErrorGeneration: i,
        lastQuotaRefreshError: quotaFailure(i % 2 === 0 ? 429 : 503),
      }
    },
  )
  const expected = patches.reduce(applyNativeMetadataPatch, initial)
  const entered = gate()
  const release = gate()
  let renames = 0
  const rename = filesystem.rename
  const spy = spyOn(filesystem, 'rename').mockImplementation(
    async (src, dest) => {
      if (dest === f.vaultPaths.runtime && ++renames === 1) {
        entered.open()
        await release.wait
      }
      return rename(src, dest)
    },
  )
  deferCleanup(() => spy.mockRestore())
  const first = f.runtime.publish(receipt, patches[0]!)
  trackDetached(first)
  try {
    await Promise.race([entered.wait, first])
    expect(renames).toBe(1)
    const burst = Promise.all(
      patches.slice(1).map((patch) => f.runtime.publish(receipt, patch)),
    )
    trackDetached(burst)
    release.open()
    expect(await first).toBe(true)
    expect(await burst).toEqual(Array(19).fill(true))
    expect(await runtimeEntry(f)).toEqual(expected)
    expect(renames).toBe(2)
  } finally {
    release.open()
  }
}, 15_000)

async function fixtureWithRuntimeDeadline(extraRows: readonly Row[] = []) {
  const f = await fixture(extraRows)
  const clock = vaultOutageClock(now)
  let jump = false
  let restore = () => {}
  let attempts = 0
  const runtime = createNativeVaultRuntime({
    ...f.options,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onLockEvent(event) {
      if (event.name !== 'native-runtime' || event.type !== 'acquiring') return
      attempts++
      if (!jump) return
      jump = false
      let first = true
      const currentTime = performance.now.bind(performance)
      const clockSpy = spyOn(performance, 'now').mockImplementation(() => {
        if (!first) return currentTime() + 16_000
        first = false
        return currentTime()
      })
      restore = () => clockSpy.mockRestore()
    },
  })
  deferCleanup(() => runtime.close())
  deferCleanup(() => restore())
  const receipt = await runtime.authorize('main')
  await runtime.publish(receipt, { lastUsed: now - 1 })
  const lock = await acquireRefreshFileLock({
    path: f.vaultPaths.runtime,
    name: 'native-runtime',
    ttlMs: 60_000,
  })
  if (!lock) throw new Error('Fixture lock not acquired')
  deferCleanup(() => lock.release())
  return {
    f,
    receipt,
    runtime,
    clock,
    lock,
    attempts: () => attempts,
    async retryTimeout(ms: number) {
      jump = true
      try {
        clock.run(ms)
        await runtime.drainQuotaPublications()
      } finally {
        restore()
      }
    },
    async timeout(
      patch: NativeAccountMetadataPatch = {
        lastUsed: now + 5,
        lastQuotaRefreshError: quotaFailure(429),
      },
    ): Promise<unknown> {
      jump = true
      try {
        return await runtime.publish(receipt, patch).then(
          () => undefined,
          (error: unknown) => error,
        )
      } finally {
        restore()
      }
    },
  }
}

test('vault usage retains a timed-out patch and retries it ahead of new usage', async () => {
  const t = await fixtureWithRuntimeDeadline()
  expect(await t.timeout()).toBeInstanceOf(NativeRuntimeError)
  await t.lock.release()
  const next = t.runtime.publish(t.receipt, {
    lastQuotaRefreshError: quotaFailure(503),
  })
  trackDetached(next)
  t.clock.run(2_000)
  expect(await next).toBe(true)
  expect(await runtimeEntry(t.f)).toMatchObject({
    lastUsed: now + 5,
    lastQuotaRefreshError: { status: 503 },
  })
})

test('vault publication batch isolates the held failure and retry by account', async () => {
  const work = { ...listing(1), id: 'oauth:anthropic:work', accountId: uuid2 }
  const t = await fixtureWithRuntimeDeadline([work])
  const roster = await readVaultRoster(t.f.vaultPaths.roster)
  const main = roster?.rows.find((row) => row.accountIdentity === uuid)
  const other = roster?.rows.find((row) => row.accountIdentity === uuid2)
  if (!main || !other) throw new Error('Missing fixture accounts')
  const receipt = await t.runtime.authorize(other.routeId)
  expect(receipt.recordVersion).toBe(t.receipt.recordVersion)
  expect(await t.timeout()).toMatchObject({ code: 'runtime-busy' })
  expect(
    t.runtime.holdQuotaFailures()(main.routeId, t.receipt.credentialId, uuid),
  ).toMatchObject({ status: 429 })
  expect(
    t.runtime.holdQuotaFailures()(other.routeId, receipt.credentialId, uuid2),
  ).toBeUndefined()

  await t.lock.release()
  expect(await t.runtime.publish(receipt, { lastUsed: now + 25 })).toBe(true)
  t.clock.run(2_000)
  await t.runtime.quotaObservations.drain()
  const read = await readNativeRuntime(
    t.f.vaultPaths.runtime,
    t.f.vaultPaths.storageId,
  )
  expect(read).toMatchObject({ status: 'ready' })
  if (read.status !== 'ready') return
  expect(read.state.accounts[main.routeId]).toMatchObject({
    lastUsed: now + 5,
    lastQuotaRefreshError: { status: 429 },
  })
  const otherEntry = read.state.accounts[other.routeId]
  expect(otherEntry).toMatchObject({ lastUsed: now + 25 })
  expect(otherEntry?.lastQuotaRefreshError).toBeUndefined()
})

test('vault publication batch holds a fresh quota window until the retry timer fires', async () => {
  const t = await fixtureWithRuntimeDeadline()
  expect(await t.timeout()).toMatchObject({ code: 'runtime-busy' })
  await t.lock.release()
  const attempts = t.attempts()
  const caller = new AbortController()
  const pending = t.runtime.publish(
    t.receipt,
    {
      quota: {
        accountIdentity: uuid,
        source: 'headers',
        checkedAt: now + 110,
        five_hour: {
          checkedAt: now + 110,
          usedPercent: 20,
          remainingPercent: 80,
        },
      },
    },
    caller.signal,
  )
  const settled = Promise.allSettled([pending])
  try {
    await t.runtime.quotaObservations.drain()
    expect(t.attempts()).toBe(attempts)
    t.clock.run(2_000)
    expect(await pending).toBe(true)
    expect(t.attempts()).toBe(attempts + 1)
  } finally {
    caller.abort()
    await settled
    await t.runtime.drainQuotaPublications()
  }
})

test('vault publication batch keeps newer windows when an older header arrives last', async () => {
  const f = await fixture()
  const receipt = await f.runtime.authorize('main')
  await f.runtime.publish(receipt, { lastUsed: now - 1 })
  const held = holdNextRuntimeStage(f.vaultPaths.runtime, false)
  const inFlight = f.runtime.publish(receipt, { lastUsed: now })
  trackDetached(inFlight)
  let publications: Array<Promise<boolean>> = []
  try {
    await Promise.race([held.staged, inFlight])
    expect(held.holds()).toBe(1)
    publications = [10, 30, 20].map((usedPercent) => {
      const checkedAt = now + usedPercent
      const window = {
        checkedAt,
        usedPercent,
        remainingPercent: 100 - usedPercent,
      }
      return f.runtime.publish(receipt, {
        quota: {
          accountIdentity: uuid,
          source: 'headers',
          checkedAt,
          five_hour: window,
          ...(usedPercent === 30 ? { seven_day: window } : {}),
        },
      })
    })
    const queued = Promise.all(publications)
    trackDetached(queued)
    held.release()
    expect(await inFlight).toBe(true)
    expect(await queued).toEqual([true, true, true])
    const quota = fromNativeQuotaMap((await runtimeEntry(f))?.quota)
    const newest = {
      checkedAt: now + 30,
      usedPercent: 30,
      remainingPercent: 70,
    }
    expect(quota.five_hour).toEqual(newest)
    expect(quota.seven_day).toEqual(newest)
  } finally {
    held.release()
    await Promise.allSettled([inFlight, ...publications])
  }
})

test('vault publication batch exposes the newest held quota failure before writing', async () => {
  const f = await fixture()
  const receipt = await f.runtime.authorize('main')
  await f.runtime.publish(receipt, { lastUsed: now - 1 })
  const roster = await readVaultRoster(f.vaultPaths.roster)
  const routeId = roster?.rows[0]?.routeId
  if (!routeId) throw new Error('Missing fixture route')
  const held = holdNextRuntimeStage(f.vaultPaths.runtime, false)
  const inFlight = f.runtime.publish(receipt, { lastUsed: now })
  trackDetached(inFlight)
  let publications: Array<Promise<boolean>> = []
  try {
    await Promise.race([held.staged, inFlight])
    expect(held.holds()).toBe(1)
    publications = [
      f.runtime.publish(receipt, { lastQuotaRefreshError: quotaFailure(429) }),
      f.runtime.publish(receipt, {
        lastQuotaRefreshError: quotaFailure(503, now + 50),
      }),
    ]
    const queued = Promise.all(publications)
    trackDetached(queued)
    expect(
      f.runtime.holdQuotaFailures()(routeId, receipt.credentialId, uuid),
    ).toMatchObject({ checkedAt: now + 100, status: 429 })
    held.release()
    expect(await inFlight).toBe(true)
    expect(await queued).toEqual([true, true])
    expect(await runtimeEntry(f)).toMatchObject({
      lastQuotaRefreshError: { checkedAt: now + 100, status: 429 },
    })
  } finally {
    held.release()
    await Promise.allSettled([inFlight, ...publications])
  }
})

test('a vault usage lock deadline reports runtime-busy and does not report an I/O failure', async () => {
  const t = await fixtureWithRuntimeDeadline()
  const warn = spyOn(logger, 'warn')
  deferCleanup(() => warn.mockRestore())
  expect(await t.timeout()).toMatchObject({ code: 'runtime-busy' })
  expect(warn.mock.calls).toContainEqual([
    'quota',
    'Account usage publication unavailable: waiting for the account file lock',
    { name: 'NativeRuntimeError', code: 'runtime-busy' },
  ])
})

test('a superseded vault usage retry still saves a failed check', async () => {
  const t = await fixtureWithRuntimeDeadline()
  expect(await t.timeout()).toBeInstanceOf(NativeRuntimeError)
  await t.f.advance(2, t.runtime)
  expect((await t.runtime.authorize('main')).recordVersion).toBe(2)
  await t.lock.release()
  t.clock.run(2_000)
  await t.runtime.quotaObservations.drain()
  expect(await runtimeEntry(t.f)).toMatchObject({
    lastUsed: now + 5,
    lastQuotaRefreshError: { status: 429 },
  })
})

test('a superseded retry of only a last use stops without acquiring the runtime lock', async () => {
  const t = await fixtureWithRuntimeDeadline()
  expect(await t.timeout({ lastUsed: now + 5 })).toBeInstanceOf(
    NativeRuntimeError,
  )
  const pending = t.runtime.publish(t.receipt, { lastUsed: now + 10 })
  trackDetached(pending)
  await t.f.advance(2, t.runtime)
  const newer = await t.runtime.authorize('main')
  expect(newer.recordVersion).toBe(2)
  const attempts = t.attempts()
  try {
    t.clock.run(2_000)
    expect(await pending).toBe(false)
  } finally {
    await t.lock.release()
  }
  expect(t.attempts()).toBe(attempts)
  expect(await runtimeEntry(t.f)).toMatchObject({ lastUsed: now - 1 })
  expect(() => t.clock.run(8_000)).toThrow('No vault timer')
})

test('vault usage retries at 2, 8, and 30 seconds, warns once, and counts retained data on close', async () => {
  const t = await fixtureWithRuntimeDeadline()
  const warn = spyOn(logger, 'warn')
  const debug = spyOn(logger, 'debug')
  deferCleanup(() => warn.mockRestore())
  deferCleanup(() => debug.mockRestore())
  expect(await t.timeout()).toMatchObject({ code: 'runtime-busy' })
  const attempts = t.attempts()
  for (const delay of [2_000, 8_000, 30_000, 30_000])
    await t.retryTimeout(delay)
  expect(t.attempts() - attempts).toBe(4)
  expect(
    warn.mock.calls.filter((call) =>
      call[1].includes('waiting for the account file lock'),
    ),
  ).toHaveLength(1)
  await t.runtime.close()
  expect(
    debug.mock.calls.filter(
      (call) => call[1] === 'Account usage publications dropped at shutdown',
    ),
  ).toEqual([
    ['quota', 'Account usage publications dropped at shutdown', { count: 1 }],
  ])
  expect(() => t.clock.run(30_000)).toThrow('No vault timer')
})

test('vault usage overflow drops a superseded recency patch and logs its count', async () => {
  const f = await fixture()
  const receipt = await f.runtime.authorize('main')
  await f.runtime.publish(receipt, { lastUsed: now - 1 })
  const held = holdNextRuntimeStage(f.vaultPaths.runtime)
  const debug = spyOn(logger, 'debug')
  deferCleanup(() => debug.mockRestore())
  const inFlight = f.runtime.publish(receipt, { lastUsed: now })
  trackDetached(inFlight)
  try {
    await Promise.race([held.staged, inFlight])
    expect(held.holds()).toBe(1)
    const oldest = f.runtime.publish(receipt, { lastUsed: now + 999 })
    const pending = Promise.all(
      Array.from({ length: 256 }, (_, i) =>
        f.runtime.publish(receipt, { lastUsed: now + i }),
      ),
    )
    trackDetached(oldest)
    trackDetached(pending)
    held.release()
    expect(await oldest).toBe(true)
    expect(await pending).toEqual([false, ...Array(255).fill(true)])
    expect(await runtimeEntry(f)).toMatchObject({ lastUsed: now + 999 })
    expect(
      debug.mock.calls.filter(
        (call) =>
          call[1] === 'Account usage publications dropped at queue limit',
      ),
    ).toEqual([
      [
        'quota',
        'Account usage publications dropped at queue limit',
        { count: 1 },
      ],
    ])
  } finally {
    held.release()
  }
}, 25_000)

test('vault usage overflow keeps pending quota and backoff ahead of recency patches', async () => {
  const f = await fixture()
  const receipt = await f.runtime.authorize('main')
  await f.runtime.publish(receipt, { lastUsed: now - 1 })
  const roster = await readVaultRoster(f.vaultPaths.roster)
  const routeId = roster?.rows[0]?.routeId
  if (!routeId) throw new Error('Missing fixture route')
  const held = holdNextRuntimeStage(f.vaultPaths.runtime)
  const inFlight = f.runtime.publish(receipt, { lastUsed: now })
  trackDetached(inFlight)
  try {
    await Promise.race([held.staged, inFlight])
    expect(held.holds()).toBe(1)
    const error = quotaFailure(429)
    const quota = f.runtime.publish(receipt, {
      quota: { scoped: [], checkedAt: now, accountIdentity: uuid },
      lastQuotaRefreshError: error,
    })
    const pending = Promise.all(
      Array.from({ length: 256 }, (_, i) =>
        f.runtime.publish(receipt, { lastUsed: now + i }),
      ),
    )
    trackDetached(quota)
    trackDetached(pending)
    expect(
      f.runtime.holdQuotaFailures()(routeId, receipt.credentialId, uuid),
    ).toEqual(error)
  } finally {
    held.release()
  }
})

test('closing one usage publisher preserves the other lease’s queued patch', async () => {
  const f = await fixture()
  const waiting = gate()
  let watch = false
  let acquisitions = 0
  const options = {
    paths: f.options.paths,
    host: 'opencode' as const,
    vault: {
      ...f.options,
      onLockEvent(event: { name: string; type: string }) {
        if (
          watch &&
          event.name === 'native-runtime' &&
          event.type === 'acquiring'
        ) {
          acquisitions++
          waiting.open()
        }
      },
    },
  }
  const a = acquireNativeAccountRuntime(options)
  const b = acquireNativeAccountRuntime(options)
  deferCleanup(() => a.close())
  deferCleanup(() => b.close())
  const receipt = await a.vault.authorize('main')
  await a.vault.publish(receipt, { lastUsed: now - 1 })
  const lock = await acquireRefreshFileLock({
    name: 'native-runtime',
    path: f.vaultPaths.runtime,
    ttlMs: 60_000,
  })
  if (!lock) throw new Error('Fixture lock not acquired')
  const firstPublisher = createNativeUsagePublisher('quota')
  const otherPublisher = createNativeUsagePublisher('quota')
  watch = true
  const first = a.vault.publish(
    receipt,
    { lastUsed: now + 999 },
    firstPublisher.signal,
  )
  void firstPublisher.observe(first)
  const other = b.vault.publish(
    receipt,
    { lastUsed: now + 5 },
    otherPublisher.signal,
  )
  void otherPublisher.observe(other)
  try {
    await waiting.wait
    await firstPublisher.close()
    await expect(first).rejects.toBe(firstPublisher.signal.reason)
    await a.close()
  } finally {
    await lock.release()
  }
  expect(await other).toBe(true)
  await otherPublisher.close()
  expect(acquisitions).toBe(1)
  expect(await runtimeEntry(f)).toMatchObject({ lastUsed: now + 5 })
})

test('ordered usage keeps primary, explicit route and reconnected custody authorities separate', async () => {
  const f = await fixture()
  const roster = await f.runtime.refresh()
  const routeId = roster?.rows[0]?.routeId
  if (!routeId || routeId === 'main')
    throw new Error('Missing explicit fixture route')
  const primary = await f.runtime.authorize('main')
  const explicit = await f.runtime.authorize(routeId)
  expect(primary.recordVersion).toBe(explicit.recordVersion)
  await f.runtime.publish(primary, { lastUsed: now - 1 })
  const held = holdNextRuntimeStage(f.vaultPaths.runtime)
  const inFlight = f.runtime.publish(primary, { lastUsed: now })
  trackDetached(Promise.allSettled([inFlight]))
  try {
    await Promise.race([held.staged, inFlight])
    expect(held.holds()).toBe(1)
    const queuedPrimary = f.runtime.publish(primary, { lastUsed: now + 999 })
    const queuedExplicit = f.runtime.publish(explicit, { lastUsed: now + 998 })
    const queued = Promise.allSettled([queuedPrimary, queuedExplicit])
    trackDetached(queued)
    const getScoped = f.client.getScoped
    f.client.getScoped = async (input) => {
      f.client.getScoped = getScoped
      throw new ClaustrumCredentialError(
        'enrollment_revoked',
        'permanent',
        'gone',
      )
    }
    await expect(f.runtime.authorize('main')).rejects.toMatchObject({
      code: 'unavailable',
    })
    const reconnected = await f.runtime.authorize('main')
    expect(reconnected.recordVersion).toBe(primary.recordVersion)
    const successor = f.runtime.publish(reconnected, { lastUsed: now + 5 })
    trackDetached(successor)
    held.release()
    await expect(inFlight).rejects.toMatchObject({
      code: 'publication-refused',
    })
    for (const result of await queued)
      expect(result).toMatchObject({
        status: 'rejected',
        reason: { code: 'route-unavailable' },
      })
    expect(await successor).toBe(true)
    expect(await runtimeEntry(f)).toMatchObject({ lastUsed: now + 5 })
  } finally {
    held.release()
  }
})

test('a held quota failure backoff reaches new QuotaManagers before its save', async () => {
  const f = await fixture()
  const waiting = gate()
  let watch = false
  const accountRuntime = createNativeAccountRuntime({
    paths: f.options.paths,
    host: 'opencode',
    vault: {
      ...f.options,
      onLockEvent(event) {
        if (
          watch &&
          event.name === 'native-runtime' &&
          event.type === 'acquiring'
        )
          waiting.open()
      },
    },
  })
  deferCleanup(() => accountRuntime.close())
  await accountRuntime.vault.refresh()
  const holder = await acquireRefreshFileLock({
    name: 'native-runtime',
    path: f.vaultPaths.runtime,
    ttlMs: 60_000,
  })
  if (!holder) throw new Error('Fixture lock not acquired')
  let requests = 0
  const transport: typeof fetch = Object.assign(
    async () => {
      requests++
      return new Response('quota refused', { status: 429 })
    },
    { preconnect: fetch.preconnect },
  )
  watch = true
  const first = accountRuntime.vault
    .fetchQuota('main', transport)
    .catch((error: unknown) => error)
  trackDetached(first)
  try {
    expect(await Promise.race([first, waiting.wait])).toMatchObject({
      status: 429,
    })
    await waiting.wait
    const snapshot = await accountRuntime.read()
    expect(
      snapshot.accounts.find((account) => account.id === 'main')
        ?.lastQuotaRefreshError,
    ).toMatchObject({ status: 429, nextRetryAt: now + 60_000 })
    const manager = new QuotaManager({
      now: () => now,
      storage: snapshot.policyStorage,
      fetchQuotaSnapshot: () =>
        accountRuntime.vault.fetchQuota('main', transport),
    })
    await expect(manager.refreshMainWithMetadata('main')).rejects.toThrow(
      'rate-limited',
    )
    expect(requests).toBe(1)
    await holder.assertOwned()
  } finally {
    await holder.release()
  }
  await accountRuntime.drainQuotaPublications()
  expect(await runtimeEntry(f)).toMatchObject({
    lastQuotaRefreshError: { status: 429 },
  })
})

for (const cleared of [false, true])
  test(`a second failed usage check ${cleared ? 'starts the pause anew after a good one' : 'doubles the pause'} while the results wait to be saved`, async () => {
    const f = await fixture()
    let status = 500
    let at = now
    const runtime = createNativeAccountRuntime({
      paths: f.options.paths,
      host: 'opencode',
      vault: { ...f.options, now: () => at },
    })
    deferCleanup(() => runtime.close())
    await runtime.vault.refresh()
    const transport: typeof fetch = Object.assign(
      async () =>
        status === 200
          ? Response.json({
              five_hour: { utilization: 1 },
              seven_day: { utilization: 1 },
            })
          : new Response('{}', { status }),
      { preconnect: fetch.preconnect },
    )
    const check = (next: number) => {
      status = next
      at++
      return runtime.vault
        .fetchQuota('main', transport)
        .catch((error: unknown) => error)
    }
    const failure = async () =>
      (await runtime.read()).accounts.find(({ id }) => id === 'main')
        ?.lastQuotaRefreshError
    const holder = await acquireRefreshFileLock({
      name: 'native-runtime',
      path: f.vaultPaths.runtime,
      ttlMs: 60_000,
    })
    if (!holder) throw new Error('Fixture lock not acquired')
    try {
      await check(500)
      expect(await failure()).toMatchObject({ status: 500, retryCount: 1 })
      if (cleared) {
        await check(200)
        expect(await failure()).toBeUndefined()
      }
      await check(503)
      const expected = cleared
        ? { status: 503, retryCount: 1, nextRetryAt: at + 60_000 }
        : { status: 503, retryCount: 2, nextRetryAt: at + 120_000 }
      expect(await failure()).toMatchObject(expected)
      await holder.assertOwned()
      await holder.release()
      await runtime.drainQuotaPublications()
      expect(await runtimeEntry(f)).toMatchObject({
        lastQuotaRefreshError: expected,
      })
    } finally {
      await holder.release()
    }
  })

function expectRefused(outcome: PromiseSettledResult<unknown>) {
  expect(outcome.status).toBe('rejected')
  const reason = outcome.status === 'rejected' ? outcome.reason : undefined
  expect(reason).toBeInstanceOf(NativeRuntimeError)
  expect(reason).toMatchObject({ code: 'publication-refused' })
}

async function stagingLeftovers(runtimePath: string) {
  return (await filesystem.readdir(dirname(runtimePath))).filter((name) =>
    isNativeRuntimeStagingName(runtimePath, name),
  )
}

test('a lastUsed write overtaken by a newer vault receipt before its final rename resolves false and keeps the response', async () => {
  const f = await fixture()
  const held = await recencyOvertakenBeforeRename(f, { lastUsed: now + 5 })
  expect(held.outcome.status).toBe('fulfilled')
  const delivered =
    held.outcome.status === 'fulfilled' ? held.outcome.value : undefined
  expect(delivered?.recorded).toBe(false)
  expect(delivered?.response.status).toBe(200)
  expect(await delivered?.response.text()).toBe('authorized body')
  expect(await readBytes(f.vaultPaths.runtime)).toEqual(held.runtimeBefore)
  expect(await readBytes(f.vaultPaths.roster)).toEqual(held.rosterBefore)
  expect(await stagingLeftovers(f.vaultPaths.runtime)).toEqual([])
  expect(await runtimeEntry(f)).toMatchObject({
    binding: { recordVersion: 1 },
    lastUsed: now,
  })
  // The successor records its own use. A later version 1 write is then
  // dropped by the early version check and leaves the successor untouched.
  expect(await f.runtime.publish(held.successor, { lastUsed: now + 6 })).toBe(
    true,
  )
  const successorBytes = await readBytes(f.vaultPaths.runtime)
  expect(await runtimeEntry(f)).toMatchObject({
    binding: { recordVersion: 2 },
    lastUsed: now + 6,
  })
  expect(await f.runtime.publish(held.first, { lastUsed: now + 7 })).toBe(false)
  expect(await readBytes(f.vaultPaths.runtime)).toEqual(successorBytes)
})

test('a lastUsed write behind a newer persisted vault entry resolves false without changing it', async () => {
  const f = await fixture()
  const first = await f.runtime.authorize('main')
  expect(first.recordVersion).toBe(1)
  // Another process discovers and records version 2. This runtime has issued
  // only version 1, so its write passes the early check and meets the newer
  // entry inside the runtime lock instead.
  const peer = createNativeVaultRuntime(f.options)
  deferCleanup(() => peer.close())
  await f.advance(2, peer)
  const successor = await peer.authorize('main')
  expect(successor.recordVersion).toBe(2)
  expect(successor.accessToken).toBe('synthetic-bearer-2')
  expect(await peer.publish(successor, { lastUsed: now + 6 })).toBe(true)
  const before = await readBytes(f.vaultPaths.runtime)
  const [outcome] = await Promise.allSettled([
    f.runtime.publish(first, { lastUsed: now + 7 }),
  ])
  expect(outcome).toEqual({ status: 'fulfilled', value: false })
  expect(await readBytes(f.vaultPaths.runtime)).toEqual(before)
  expect(await runtimeEntry(f)).toMatchObject({
    binding: { recordVersion: 2 },
    lastUsed: now + 6,
  })
})

test('a vault publication waiting for the runtime lock does not delay another runtime roster writer', async () => {
  const f = await fixture()
  const waiting = gate()
  let acquiring = false
  const publisher = createNativeVaultRuntime({
    ...f.options,
    onLockEvent: (event) => {
      if (event.name === 'native-runtime' && event.type === 'acquiring') {
        acquiring = true
        waiting.open()
      }
    },
  })
  deferCleanup(() => publisher.close())
  const peer = createNativeVaultRuntime(f.options)
  deferCleanup(() => peer.close())
  const receipt = await publisher.authorize('main')
  const locked = gate()
  const release = gate()
  // This is the real runtime file lock, with its normal renewal and timeout.
  const holder = updateNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
    async (current) => {
      locked.open()
      await release.wait
      return current
    },
  )
  const held = Promise.allSettled([holder])
  trackDetached(held)
  let publication: PromiseSettledResult<boolean>[] = []
  let writer: PromiseSettledResult<boolean>[] = []
  try {
    await Promise.race([locked.wait, held])
    expect(
      await readBytes(lockPathFor(f.vaultPaths.runtime, 'native-runtime')),
    ).toBeDefined()
    const pending = Promise.allSettled([
      publisher.publish(receipt, { lastUsed: now + 5 }),
    ])
    trackDetached(pending)
    await Promise.race([waiting.wait, pending])
    expect(acquiring).toBe(true)
    // Await the roster writer with its normal five-second acquisition wait,
    // while the runtime lock remains held. Releasing it first hides nesting.
    writer = await Promise.allSettled([peer.setEnabled('main', false)])
    release.open()
    publication = await pending
  } finally {
    release.open()
    await held
  }
  expect(writer[0]?.status).toBe('fulfilled')
  expect(writer[0]?.status === 'fulfilled' && writer[0].value).toBe(true)
  expect(publication).toEqual([{ status: 'fulfilled', value: true }])
  expect(await runtimeEntry(f)).toMatchObject({ lastUsed: now + 5 })
}, 20_000)

test('a roster account replacement before the runtime rename refuses publication', async () => {
  const f = await fixture()
  const receipt = await f.runtime.authorize('main')
  expect(await f.runtime.publish(receipt, { lastUsed: now })).toBe(true)
  const before = await readBytes(f.vaultPaths.runtime)
  const hold = holdNextRuntimeStage(f.vaultPaths.runtime)
  const pending = Promise.allSettled([
    f.runtime.publish(receipt, { lastUsed: now + 5 }),
  ])
  trackDetached(pending)
  try {
    await Promise.race([hold.staged, pending])
    expect(hold.holds()).toBe(1)
    // Model another process's atomic roster publication, independently of the
    // current process's in-memory receipt and settings.
    const roster = JSON.parse(
      (await readBytes(f.vaultPaths.roster))!.toString(),
    )
    roster.rows[0].accountIdentity = uuid2
    const stage = `${f.vaultPaths.roster}.replacement`
    await writeFile(stage, JSON.stringify(roster), { mode: 0o600 })
    await filesystem.rename(stage, f.vaultPaths.roster)
  } finally {
    hold.release()
    await pending
  }
  const [outcome] = await pending
  expectRefused(outcome!)
  expect(await readBytes(f.vaultPaths.runtime)).toEqual(before)
  expect(await stagingLeftovers(f.vaultPaths.runtime)).toEqual([])
})

test('a staged runtime seed does not delay another runtime roster writer', async () => {
  const f = await fixture()
  const receipt = await f.runtime.authorize('main')
  await f.runtime.publish(receipt, { lastUsed: now })
  const state = await readNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
  )
  if (state.status !== 'ready') throw new Error('Missing fixture runtime')
  const hold = holdNextRuntimeStage(f.vaultPaths.runtime)
  const seed = Promise.allSettled([
    publishNativeVaultRuntimeSeed(f.vaultPaths, state.state),
  ])
  trackDetached(seed)
  const peer = createNativeVaultRuntime(f.options)
  deferCleanup(() => peer.close())
  let writer: PromiseSettledResult<boolean>[] = []
  try {
    await Promise.race([hold.staged, seed])
    expect(hold.holds()).toBe(1)
    writer = await Promise.allSettled([peer.setEnabled('main', false)])
  } finally {
    hold.release()
    await seed
  }
  expect(writer).toEqual([{ status: 'fulfilled', value: true }])
  expect(await seed).toEqual([{ status: 'fulfilled', value: undefined }])
}, 20_000)

test('a runtime seed refuses an account replacement before rename', async () => {
  const f = await fixture()
  const receipt = await f.runtime.authorize('main')
  await f.runtime.publish(receipt, { lastUsed: now })
  const state = await readNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
  )
  if (state.status !== 'ready') throw new Error('Missing fixture runtime')
  const before = await readBytes(f.vaultPaths.runtime)
  const hold = holdNextRuntimeStage(f.vaultPaths.runtime)
  const seed = Promise.allSettled([
    publishNativeVaultRuntimeSeed(f.vaultPaths, state.state),
  ])
  trackDetached(seed)
  try {
    await Promise.race([hold.staged, seed])
    expect(hold.holds()).toBe(1)
    const roster = (await readVaultRoster(f.vaultPaths.roster))!
    roster.rows[0]!.accountIdentity = uuid2
    const stage = `${f.vaultPaths.roster}.replacement`
    await writeFile(stage, JSON.stringify(roster), { mode: 0o600 })
    await filesystem.rename(stage, f.vaultPaths.roster)
  } finally {
    hold.release()
    await seed
  }
  expectRefused((await seed)[0]!)
  expect(await readBytes(f.vaultPaths.runtime)).toEqual(before)
  expect(await stagingLeftovers(f.vaultPaths.runtime)).toEqual([])
})

test('receipt mutation cannot retain lineage or Prime from an unrelated credential for the same account', async () => {
  const f = await fixture()
  const receipt = await f.runtime.authorize('main')
  const previousLineage = await f.runtime.getOrCreateAuthLineage(receipt)
  await f.runtime.incrementPrimeUsage(receipt, { inputTokens: 123 })
  await updateNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
    (current) => {
      const entry = Object.values(current.accounts)[0]!
      if (entry.binding.kind !== 'custody')
        throw new Error('Missing fixture custody binding')
      entry.binding.credentialId = 'unrelated-credential'
      return current
    },
  )
  expect(await f.runtime.getOrCreateAuthLineage(receipt)).not.toBe(
    previousLineage,
  )
  expect((await runtimeEntry(f))?.prime).toBeUndefined()
  expect(await f.runtime.incrementPrimeUsage(receipt)).toBe(true)
  expect((await runtimeEntry(f))?.prime?.count).toBe(1)
})

test('a primary pin waiting for settings locks does not delay another runtime roster writer', async () => {
  const f = await fixture()
  const initial = await f.runtime.refresh()
  const routeId = initial!.rows[0]!.routeId
  await f.store.updateSettings((settings) => {
    delete settings.mainAccountId
    delete settings.claustrum
  })
  const waiting = gate()
  let contended = false
  const publisher = createNativeVaultRuntime({
    ...f.options,
    onLockEvent: (event) => {
      if (event.name === 'pool-config' && event.type === 'contended') {
        contended = true
        waiting.open()
      }
    },
  })
  deferCleanup(() => publisher.close())
  const peer = createNativeVaultRuntime(f.options)
  deferCleanup(() => peer.close())
  const locked = gate()
  const release = gate()
  const held = Promise.allSettled([
    f.store.updateSettings(async (settings) => {
      locked.open()
      await release.wait
      return settings
    }),
  ])
  trackDetached(held)
  let writer: PromiseSettledResult<boolean>[] = []
  let pin: PromiseSettledResult<unknown>[] = []
  try {
    await Promise.race([locked.wait, held])
    const pending = Promise.allSettled([publisher.refresh()])
    trackDetached(pending)
    await Promise.race([waiting.wait, pending])
    expect(contended).toBe(true)
    writer = await Promise.allSettled([peer.setEnabled(routeId, false)])
    release.open()
    pin = await pending
  } finally {
    release.open()
    await held
  }
  expect(writer).toEqual([{ status: 'fulfilled', value: true }])
  expect(pin[0]?.status).toBe('fulfilled')
  const roster = await readVaultRoster(f.vaultPaths.roster)
  const settings = await f.store.readSettings()
  expect(settings.status === 'ready' && settings.settings.mainAccountId).toBe(
    roster?.rows[0]?.routeId,
  )
}, 20_000)

for (const replacement of ['account', 'credential', 'removed'] as const)
  test(`a roster pin ${replacement} after the final recheck cannot lend stale runtime metadata to its successor`, async () => {
    const f = await fixture()
    const receipt = await f.runtime.authorize('main')
    const lineage = await f.runtime.getOrCreateAuthLineage(receipt)
    await f.runtime.incrementPrimeUsage(receipt, { inputTokens: 123 })
    const error = {
      message: 'synthetic failure',
      checkedAt: now,
      nextRetryAt: now + 60_000,
      retryCount: 2,
      status: 429,
      accountIdentity: uuid,
    }
    await updateNativeRuntime(
      f.vaultPaths.runtime,
      f.vaultPaths.storageId,
      (current) => {
        const entry = Object.values(current.accounts)[0]!
        entry.lastRefreshedAt = now
        entry.lastRefreshError = error
        entry.refreshErrorClearedAt = now - 1
        return current
      },
    )
    const original = filesystem.rename
    let changed = false
    const spy = spyOn(filesystem, 'rename').mockImplementation(
      async (from, to) => {
        if (to === f.vaultPaths.runtime && !changed) {
          changed = true
          // The roster changes after the pre-rename check, so the old entry may
          // still be written. Reads check current roster identity and credential
          // before using any of its quota, recency, errors/backoff, lineage,
          // Prime or binding. A mismatch costs an inert write, not inherited state.
          await mutateVaultRoster(f.vaultPaths.roster, (roster) => {
            if (!roster) throw new Error('Missing fixture roster')
            if (replacement === 'removed') roster.rows = []
            else if (replacement === 'account')
              roster.rows[0]!.accountIdentity = uuid2
            else {
              roster.rows[0]!.credentialId = 'replacement-credential'
              roster.rows[0]!.aliases = []
            }
            return { next: roster, result: undefined }
          })
        }
        return original(from, to)
      },
    )
    deferCleanup(() => spy.mockRestore())
    expect(
      await f.runtime.publish(receipt, {
        lastUsed: now + 5,
        quota: { scoped: [], checkedAt: now, accountIdentity: uuid },
        lastQuotaRefreshError: error,
        quotaErrorClearedAt: now - 1,
        quotaErrorGeneration: 3,
        profile: {
          tier: 'max',
          orgType: 'team',
          checkedAt: now,
          accountIdentity: uuid,
        },
      }),
    ).toBe(true)
    spy.mockRestore()
    expect(changed).toBe(true)
    // Confirm the stale entry reached disk; an early refusal would not test
    // whether reads reject metadata that no longer matches the current roster.
    expect(await runtimeEntry(f)).toMatchObject({
      binding: { accountIdentity: uuid, credentialId: id },
      lastUsed: now + 5,
      authLineageId: lineage,
      prime: { count: 1, inputTokens: 123 },
      lastQuotaRefreshError: error,
    })
    if (replacement === 'account')
      await f.store.updateSettings((settings) => {
        settings.claustrum = {
          primaryAccount: { credentialId: id, accountId: uuid2 },
        }
      })
    const facade = createNativeAccountRuntime({
      paths: f.options.paths,
      host: 'opencode',
      vault: f.options,
    })
    deferCleanup(async () => {
      await facade.drainQuotaPublications()
      await facade.close()
    })
    const snapshot = await facade.read()
    if (replacement === 'removed') expect(snapshot.accounts).toHaveLength(0)
    else {
      const account = snapshot.accounts[0]!
      expect(account.accountIdentity).toBe(
        replacement === 'account' ? uuid2 : uuid,
      )
      for (const field of [
        'quota',
        'lastUsed',
        'lastRefreshedAt',
        'lastQuotaRefreshError',
        'lastRefreshError',
        'profile',
        'prime',
        'binding',
      ] as const)
        expect(account[field]).toBeUndefined()
    }
    expect(snapshot.policyStorage.prime?.mainAuthLineageId).toBeUndefined()
    expect(
      snapshot.policyStorage.quota?.mainQuotaErrorClearedAt,
    ).toBeUndefined()
    expect(
      snapshot.policyStorage.quota?.mainQuotaErrorGeneration,
    ).toBeUndefined()
    expect(
      snapshot.policyStorage.refresh?.mainRefreshErrorClearedAt,
    ).toBeUndefined()
  })

test('a usage change overtaken before its final rename is still saved', async () => {
  const f = await fixture()
  const held = await recencyOvertakenBeforeRename(f, {
    lastUsed: now + 5,
    quotaErrorClearedAt: now,
  })
  expect(held.outcome).toMatchObject({
    status: 'fulfilled',
    value: { recorded: true },
  })
  expect(await runtimeEntry(f)).toMatchObject({
    lastUsed: now + 5,
    quotaErrorClearedAt: now,
  })
  expect(await stagingLeftovers(f.vaultPaths.runtime)).toEqual([])
})

test('other metadata overtaken before its final rename still refuses publication', async () => {
  const f = await fixture()
  const held = await recencyOvertakenBeforeRename(f, {
    lastUsed: now + 5,
    authLineageId: 'late-lineage',
  })
  expectRefused(held.outcome)
  expect(await readBytes(f.vaultPaths.runtime)).toEqual(held.runtimeBefore)
  expect(await stagingLeftovers(f.vaultPaths.runtime)).toEqual([])
})

const fatalDuringHold: ReadonlyArray<
  readonly [string, (f: Fixture) => Promise<void>]
> = [
  [
    'account replacement',
    async (f) => {
      const replaced = await f.store.updateSettings((settings) => {
        settings.claustrum = {
          primaryAccount: { credentialId: id, accountId: uuid2 },
        }
      })
      expect(replaced.outcome).toBe('updated')
    },
  ],
  ['custody loss', (f) => rm(f.enrollmentFile)],
  [
    'runtime lease refusal',
    async (f) => {
      const lock = lockPathFor(f.vaultPaths.runtime, 'native-runtime')
      const owner: unknown = JSON.parse(await readFile(lock, 'utf8'))
      expect(owner).toMatchObject({ ownerId: expect.any(String) })
      await writeFile(
        lock,
        `${JSON.stringify({ ownerId: 'synthetic-other-owner', expiresAt: 0 })}\n`,
      )
    },
  ],
]

for (const [name, interfere] of fatalDuringHold)
  test(`${name} while an overtaken lastUsed write is staged still refuses publication`, async () => {
    const f = await fixture()
    const held = await recencyOvertakenBeforeRename(
      f,
      { lastUsed: now + 5 },
      () => interfere(f),
    )
    expectRefused(held.outcome)
    expect(await readBytes(f.vaultPaths.runtime)).toEqual(held.runtimeBefore)
    expect(await stagingLeftovers(f.vaultPaths.runtime)).toEqual([])
  })

test('an optional runtime write publishes, withdraws without writing, or refuses by its final check', async () => {
  const f = await fixture()
  const { runtime: path, storageId } = f.vaultPaths
  const used = (lastUsed: number) => (current: NativeRuntimeState) => {
    current.accounts.route = {
      binding: {
        kind: 'custody',
        storageId,
        routeId: 'route',
        credentialId: id,
        accountIdentity: uuid,
        recordVersion: 1,
      },
      lastUsed,
    }
    return current
  }
  await updateNativeRuntime(path, storageId, used(now))
  const before = await readBytes(path)
  expect(
    await updateNativeRuntimeOptional(path, storageId, used(now + 1), {
      beforeRename: async () => 'skip',
    }),
  ).toEqual({ status: 'skipped' })
  expect(await readBytes(path)).toEqual(before)
  expect(await stagingLeftovers(path)).toEqual([])
  const [refused] = await Promise.allSettled([
    updateNativeRuntimeOptional(path, storageId, used(now + 2), {
      beforeRename: async () => {
        throw new Error('synthetic final check failure')
      },
    }),
  ])
  expectRefused(refused)
  expect(await readBytes(path)).toEqual(before)
  expect(await stagingLeftovers(path)).toEqual([])
  const published = await updateNativeRuntimeOptional(
    path,
    storageId,
    used(now + 3),
    { beforeRename: async () => 'publish' },
  )
  expect(published.status).toBe('published')
  expect(await runtimeEntry(f)).toMatchObject({ lastUsed: now + 3 })
})

test('a failure while a lastUsed write is held still waits for that write before the helper returns', async () => {
  const f = await fixture()
  const failure = new Error('synthetic interference failure')
  const [helper] = await Promise.allSettled([
    recencyOvertakenBeforeRename(f, { lastUsed: now + 5 }, async () => {
      // The staged write owns only the runtime lock. Prove that lock exists
      // before checking its release, rather than checking an unused path.
      expect(
        await readBytes(lockPathFor(f.vaultPaths.roster, rosterWriteLock)),
      ).toBeUndefined()
      expect(
        await readBytes(lockPathFor(f.vaultPaths.runtime, 'native-runtime')),
      ).toBeDefined()
      throw failure
    }),
  ])
  expect(helper).toEqual({ status: 'rejected', reason: failure })
  // The runtime lock and staging file are gone only if the helper waited for
  // the held write. Receipt publication must never own the roster lock.
  expect(
    await readBytes(lockPathFor(f.vaultPaths.roster, rosterWriteLock)),
  ).toBeUndefined()
  expect(
    await readBytes(lockPathFor(f.vaultPaths.runtime, 'native-runtime')),
  ).toBeUndefined()
  expect(await stagingLeftovers(f.vaultPaths.runtime)).toEqual([])
  // The write resumed after version 2 was issued, so it was skipped.
  expect(await runtimeEntry(f)).toMatchObject({
    binding: { recordVersion: 1 },
    lastUsed: now,
  })
})

function pollQuota(
  accountIdentity: string,
  at: number,
  parts: { fable?: number; credit?: boolean } = {},
) {
  return {
    accountIdentity,
    source: 'poll' as const,
    checkedAt: now + at,
    five_hour: { usedPercent: 10, remainingPercent: 90, checkedAt: now + at },
    seven_day: { usedPercent: 20, remainingPercent: 80, checkedAt: now + at },
    scoped:
      parts.fable === undefined
        ? []
        : [
            {
              id: 'claude-weekly-scoped-fable',
              title: 'Fable only',
              modelName: 'Fable',
              usedPercent: parts.fable,
              remainingPercent: 100 - parts.fable,
              checkedAt: now + at,
            },
          ],
    ...(parts.credit && {
      extraUsage: {
        used: { amountMinor: 10, currency: 'USD', exponent: 2 },
        limit: { amountMinor: 100, currency: 'USD', exponent: 2 },
        exhausted: false,
      },
    }),
    fieldSources: {
      five_hour: 'poll' as const,
      seven_day: 'poll' as const,
      scoped: 'poll' as const,
      ...(parts.credit && { extraUsage: 'poll' as const }),
    },
  }
}

test('a vault poll newer than the saved poll commits under newer saved headers, and a delayed older poll changes nothing', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  const receipt = await f.runtime.authorize('main')
  const accountIdentity = receipt.assertedAccountIdentity
  if (!accountIdentity)
    throw new Error('Fixture receipt has no account identity')
  expect(
    await f.runtime.publish(receipt, {
      quota: pollQuota(accountIdentity, 200, { fable: 100 }),
    }),
  ).toBe(true)
  expect(
    await f.runtime.publish(receipt, {
      quota: {
        accountIdentity,
        source: 'headers',
        checkedAt: now + 300,
        five_hour: {
          usedPercent: 30,
          remainingPercent: 70,
          checkedAt: now + 300,
        },
        seven_day: {
          usedPercent: 40,
          remainingPercent: 60,
          checkedAt: now + 300,
        },
        fieldSources: { five_hour: 'headers', seven_day: 'headers' },
      },
    }),
  ).toBe(true)
  // The publish gate used to refuse this poll: its clock is older than the
  // saved headers, though newer than the saved poll.
  expect(
    await f.runtime.publish(receipt, {
      quota: pollQuota(accountIdentity, 250, { credit: true }),
    }),
  ).toBe(true)
  const committed = await runtimeEntry(f)
  const quota = fromNativeQuotaMap(committed?.quota)
  expect(quota.five_hour?.checkedAt).toBe(now + 300)
  expect(quota.seven_day?.checkedAt).toBe(now + 300)
  expect(quota.scoped).toEqual([])
  expect(quota.extraUsage?.used.amountMinor).toBe(10)
  expect(quota.checkedAt).toBe(now + 250)
  expect(committed?.quotaCheckedAt).toBe(now + 250)

  // A delayed older poll joins without effect and can't rewind the entry's
  // quota clock.
  expect(
    await f.runtime.publish(receipt, {
      quota: pollQuota(accountIdentity, 100, { fable: 100 }),
    }),
  ).toBe(true)
  const after = await runtimeEntry(f)
  expect(fromNativeQuotaMap(after?.quota)).toEqual(quota)
  expect(after?.quotaCheckedAt).toBe(now + 250)
})

test('a first vault poll commits under a header row whose top clock is newer than its windows', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  const receipt = await f.runtime.authorize('main')
  const accountIdentity = receipt.assertedAccountIdentity
  if (!accountIdentity)
    throw new Error('Fixture receipt has no account identity')
  // 2.17.1's OpenCode 1 could sample two clocks for one response: a
  // confirmed five-hour window at 300 under a frame stamped 301.
  expect(
    await f.runtime.publish(receipt, {
      quota: {
        accountIdentity,
        source: 'headers',
        checkedAt: now + 301,
        five_hour: {
          usedPercent: 100,
          remainingPercent: 0,
          checkedAt: now + 300,
        },
        fieldSources: { five_hour: 'headers' },
      },
    }),
  ).toBe(true)
  expect(
    await f.runtime.publish(receipt, {
      quota: pollQuota(accountIdentity, 250, { fable: 100 }),
    }),
  ).toBe(true)
  const quota = fromNativeQuotaMap((await runtimeEntry(f))?.quota)
  expect(quota.five_hour).toEqual({
    usedPercent: 100,
    remainingPercent: 0,
    checkedAt: now + 300,
  })
  expect(quota.seven_day?.checkedAt).toBe(now + 250)
  expect(quota.scoped?.[0]?.remainingPercent).toBe(0)
})
