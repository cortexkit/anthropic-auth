import { expect, spyOn } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireInsulaQuotaSource,
  type InsulaQuotaLookup,
  type InsulaUsageEntry,
  type InsulaUsageTransport,
  projectVaultRoster,
} from '@cortexkit/common-auth/claustrum'
import {
  type AccountStorage,
  getScopedQuotaWindowForModel,
  killswitchPassesPolicy,
  type ProviderAccountUuid,
  QUOTA_URL,
  quotaSnapshotModelScopeIsExhausted,
  quotaSnapshotPassesPolicy,
} from '../accounts.ts'
import { normalizeInsulaClaudeQuota } from '../insula-quota.ts'
import {
  __setLogTestSink,
  getLogLevel,
  type LogTestRecord,
  setLogLevel,
} from '../logger.ts'
import { createNativeAccountRuntime } from '../native-account-runtime.ts'
import type { NativeCustodyClient } from '../native-custody.ts'
import { nativeQuotaCodec } from '../native-quota-codec.ts'
import { readNativeRuntime } from '../native-runtime.ts'
import { disconnectNativeVaultForHost } from '../native-vault-connection.ts'
import { nativeVaultPaths } from '../native-vault-paths.ts'
import {
  createNativeVaultRuntime,
  type NativeVaultRuntimeOptions,
} from '../native-vault-runtime.ts'
import { resolveNativePoolPaths } from '../pool-paths.ts'
import { createNativePoolStore } from '../pool-store.ts'
import { normalizeQuotaHeaders } from '../quota-headers.ts'
import { joinQuota } from '../quota-join.ts'
import { QuotaManager, QuotaRefreshDeferred } from '../quota-manager.ts'
import { insulaBackground } from './insula-watch-fixture.ts'
import { initializeNativeTestAuthority } from './native-authority-fixture.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'

const { test, deferCleanup } = createTestLifetimeSuite()
const uuid = '11111111-2222-4333-8444-555555555555'
const uuid2 = '22222222-2222-4333-8444-555555555555'
const uuid3 = '33333333-2222-4333-8444-555555555555'
const now = 1_000_000
const fetchedAt = now - 30_000
type Row = Awaited<
  ReturnType<NativeCustodyClient['listScoped']>
>['rows'][number]
const row = (credentialId: string, accountId: string): Row => ({
  id: credentialId,
  accountId,
  credentialType: 'oauth',
  categories: ['anthropic-native'],
  refreshAdapter: 'anthropic',
  serves: ['anthropic'],
  providerIds: [],
  chargeBasis: 'unknown',
  chargeBasisSource: 'unknown',
  state: 'active',
  operations: ['read'],
  recordVersion: 7,
  createdAtMs: null,
})
const mainRow = row('oauth:anthropic', uuid)
const workRow = row('oauth:anthropic:work', uuid2)

/** A claude entry in the shape insula's quota monitor publishes. */
function entry(
  account: string,
  overrides: Partial<InsulaUsageEntry> = {},
): InsulaUsageEntry {
  return {
    provider: 'claude',
    account: ` ${account} `,
    fetchedAt: new Date(fetchedAt).toISOString(),
    source: 'vault',
    usage: {
      primary: {
        usedPercent: 40,
        resetsAt: '1970-01-01T05:00:00.000Z',
        windowKind: 'five_hour',
        windowMinutes: 300,
      },
      secondary: {
        usedPercent: 55,
        resetsAt: '1970-01-08T00:00:00.000Z',
        windowKind: 'weekly',
        windowMinutes: 10_080,
        breakdown: [{ title: 'ignored' }],
      },
      extraRateWindows: [
        {
          id: 'Fable',
          title: 'Weekly · Opus only',
          window: {
            usedPercent: 97,
            resetsAt: '1970-01-08T00:00:00.000Z',
            windowKind: 'weekly',
            windowMinutes: 10_080,
            is_active: false,
          },
        },
      ],
    },
    ...overrides,
  }
}

const usageBody = {
  five_hour: { utilization: 10, resets_at: '1970-01-01T05:00:00.000Z' },
  seven_day: { utilization: 20, resets_at: '1970-01-08T00:00:00.000Z' },
}

async function fixture(
  entries: () => unknown[],
  completeProviders = ['claude'],
  background: Pick<NativeVaultRuntimeOptions, 'setTimeout' | 'clearTimeout'> & {
    watchUsage?: InsulaUsageTransport['watchUsage']
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'native-vault-insula-'))
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  const paths = await resolveNativePoolPaths(join(root, 'anthropic-auth.json'))
  await initializeNativeTestAuthority(paths)
  const vaultPaths = nativeVaultPaths(paths)
  const env = {
    OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
      root,
      'opencode-enrollment.json',
    ),
  }
  await writeFile(
    env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE,
    JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
    { mode: 0o600 },
  )
  const store = createNativePoolStore({
    paths: vaultPaths,
    quota: nativeQuotaCodec,
  })
  await store.initialize()
  const projected = projectVaultRoster(
    undefined,
    {
      view: 'initial',
      credentials: [
        {
          credentialId: mainRow.id,
          credentialType: 'oauth',
          accountIdentity: uuid,
          state: 'active',
        },
      ],
      skipped: [],
    },
    { now },
  )
  const primaryRouteId = projected.rows[0]?.routeId
  if (!primaryRouteId) throw new Error('Missing fixture primary route')
  await store.updateSettings((settings) => {
    settings.mainAccountId = primaryRouteId
    settings.claustrum = {
      primaryAccount: {
        credentialId: mainRow.id,
        accountId: uuid,
        state: 'active',
      },
    }
  })
  const rows: readonly Row[] = [mainRow, workRow]
  const clock = { now }
  const counts = { insula: 0, usage: [] as string[] }
  const client: NativeCustodyClient = {
    listScoped: async () => ({
      view: 'view-2',
      rows,
      grants: undefined,
      grantTuples: undefined,
    }),
    getScoped: async (input) => ({
      credentialId: input.credentialId,
      accountId: rows.find((entry) => entry.id === input.credentialId)
        ?.accountId,
      material: `synthetic-bearer-${input.credentialId}`,
      recordVersion: 7,
      expiresAtMs: now + 3_600_000,
    }),
    reportAuthFailureScoped: async () => {},
    close: () => {},
    insula: {
      // Unique per fixture, so common-auth's shared once-a-minute budget
      // never carries over between tests.
      connectionFile: join(root, 'daemon.json'),
      getUsage: async () => {
        counts.insula++
        return { result: entries(), completeProviders }
      },
      watchUsage: background.watchUsage,
    },
  }
  const usage: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input) !== QUOTA_URL) throw new Error('unexpected request')
      counts.usage.push(new Headers(init?.headers).get('authorization') ?? '')
      return Response.json(usageBody)
    },
    { preconnect: fetch.preconnect },
  )
  // Further runtimes share the paths, enrollment and daemon connection file.
  const make = () => {
    const runtime = createNativeVaultRuntime({
      paths,
      host: 'opencode',
      env,
      now: () => clock.now,
      connect: async () => client,
      readToken: async () => ({ token: '01'.repeat(32), token_generation: 1 }),
      setTimeout: background.setTimeout,
      clearTimeout: background.clearTimeout,
    })
    deferCleanup(async () => {
      await runtime.drainQuotaPublications()
      runtime.close()
    })
    return runtime
  }
  const runtime = make()
  await runtime.refresh()
  const roster = await runtime.read()
  const routeOf = (account: string) => {
    const id = roster?.rows.find((r) => r.accountIdentity === account)?.routeId
    if (!id) throw new Error('Missing fixture route')
    return id
  }
  const source = () => {
    if (!client.insula) throw new Error('Missing fixture insula transport')
    const lease = acquireInsulaQuotaSource(
      client.insula,
      env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE,
    )
    deferCleanup(() => lease.release())
    return lease.source
  }
  return {
    runtime,
    make,
    counts,
    usage,
    vaultPaths,
    routeOf,
    clock,
    source,
    env,
  }
}

test('watch notices keep admission on Insula 4.5 minutes after the last sweep', async () => {
  const background = insulaBackground()
  let readingAt = fetchedAt
  const f = await fixture(
    () => [entry(uuid2, { fetchedAt: new Date(readingAt).toISOString() })],
    ['claude'],
    background,
  )
  await f.runtime.fetchQuota(
    f.routeOf(uuid2),
    f.usage,
    undefined,
    undefined,
    'background',
  )
  f.clock.now = now + 180_000
  readingAt = f.clock.now - 30_000
  background.notice()
  // Join only a watch-driven read already in flight, never warm an unwatched source.
  if (f.source().watchMode() === 'watching')
    await f.source().refresh(f.clock.now)
  const reads = f.counts.insula
  f.clock.now = now + 270_000
  const quota = await f.runtime.fetchQuota(
    f.routeOf(uuid2),
    f.usage,
    undefined,
    undefined,
    'admission',
  )
  expect(f.counts.usage).toEqual([])
  expect(quota.five_hour?.checkedAt).toBe(readingAt)
  expect(f.counts.insula).toBe(reads)
  expect(background.counts.opens).toBe(1)
})

test('shared Insula watches stay open until the last runtime releases its source', async () => {
  const background = insulaBackground()
  const f = await fixture(() => [entry(uuid2)], ['claude'], background)
  const second = f.make()
  for (const runtime of [f.runtime, second]) {
    await runtime.fetchQuota(
      f.routeOf(uuid2),
      f.usage,
      undefined,
      undefined,
      'background',
    )
    await runtime.drainQuotaPublications()
  }
  expect(background.counts.opens).toBe(1)
  expect(
    [...background.timers].filter((timer) => timer.ms === 60_000),
  ).toHaveLength(2)
  await f.runtime.close()
  expect(background.counts.stops).toBe(0)
  expect(
    [...background.timers].filter((timer) => timer.ms === 60_000),
  ).toHaveLength(1)
  await second.fetchQuota(
    f.routeOf(uuid2),
    f.usage,
    undefined,
    undefined,
    'admission',
  )
  expect(f.counts.usage).toEqual([])
  await second.close()
  expect(background.counts.stops).toBe(1)
  expect(background.timers.size).toBe(0)
})

for (const refused of [false, true]) {
  test(`${refused ? 'refused' : 'not-yet-open'} watch keeps admission on Insula with its own minute timer`, async () => {
    const background = insulaBackground(refused)
    let readingAt = fetchedAt
    const f = await fixture(
      () => [entry(uuid2, { fetchedAt: new Date(readingAt).toISOString() })],
      ['claude'],
      background,
    )
    await f.runtime.fetchQuota(
      f.routeOf(uuid2),
      f.usage,
      undefined,
      undefined,
      'background',
    )
    for (let minute = 1; minute <= 4; minute++) {
      f.clock.now = now + minute * 60_000
      readingAt = f.clock.now - 30_000
      await background.tick()
    }
    f.clock.now = now + 270_000
    const quota = await f.runtime.fetchQuota(
      f.routeOf(uuid2),
      f.usage,
      undefined,
      undefined,
      'admission',
    )
    expect(f.counts.usage).toEqual([])
    expect(quota.five_hour?.checkedAt).toBe(now + 210_000)
    expect(f.counts.insula).toBe(5)
    expect([...background.timers].every((timer) => timer.unrefed)).toBe(true)
  })
}

test('the minute watchdog makes no reads while watching and resumes when the stream ends', async () => {
  const background = insulaBackground()
  let readingAt = now
  const f = await fixture(
    () => [entry(uuid2, { fetchedAt: new Date(readingAt).toISOString() })],
    ['claude'],
    background,
  )
  await f.runtime.fetchQuota(
    f.routeOf(uuid2),
    f.usage,
    undefined,
    undefined,
    'background',
  )
  background.notice()
  await f.source().refresh(f.clock.now)
  expect(f.source().watchMode()).toBe('watching')
  const reads = f.counts.insula
  for (let minute = 1; minute <= 3; minute++) {
    f.clock.now = now + minute * 60_000
    await background.tick()
    expect(f.counts.insula).toBe(reads)
    await f.runtime.fetchQuota(
      f.routeOf(uuid2),
      f.usage,
      undefined,
      undefined,
      'admission',
    )
  }
  expect(f.counts.usage).toEqual([])
  background.end()
  await Promise.resolve()
  f.clock.now += 60_000
  readingAt = f.clock.now
  await background.tick()
  expect(f.counts.insula).toBe(reads + 1)
  await f.runtime.close()
  expect(background.timers.size).toBe(0)
})

for (const refused of [false, true]) {
  for (const stop of ['close', 'custody-change'] as const) {
    test(`${stop} releases the ${refused ? 'refused' : 'open'} Insula watch and minute timer`, async () => {
      const background = insulaBackground(refused)
      const f = await fixture(() => [entry(uuid2)], ['claude'], background)
      await f.runtime.fetchQuota(
        f.routeOf(uuid2),
        f.usage,
        undefined,
        undefined,
        'background',
      )
      if (!refused) {
        background.notice()
        await f.source().refresh(f.clock.now)
      }
      await f.runtime.drainQuotaPublications()
      expect(background.counts.opens).toBe(1)
      expect([...background.timers].some((timer) => timer.ms === 60_000)).toBe(
        true,
      )
      if (stop === 'close') await f.runtime.close()
      else await disconnectNativeVaultForHost({ host: 'opencode', env: f.env })
      expect(background.timers.size).toBe(0)
      if (!refused) expect(background.counts.stops).toBe(1)
      const reads = f.counts.insula
      background.notice()
      await background.tick()
      expect(f.counts.insula).toBe(reads)
      expect(f.counts.usage).toEqual([])
    })
  }
}

const bearer = (credentialId: string) =>
  `Bearer synthetic-bearer-${credentialId}`

function captureLogs() {
  const records: LogTestRecord[] = []
  const previous = getLogLevel()
  setLogLevel('debug')
  __setLogTestSink((record) => records.push(record))
  deferCleanup(() => {
    __setLogTestSink(null)
    setLogLevel(previous)
  })
  return records
}

test('background sweep takes a fresh insula reading and sends no usage GET', async () => {
  const f = await fixture(() => [entry(uuid), entry(uuid2)])
  const quota = await f.runtime.fetchQuota(
    f.routeOf(uuid2),
    f.usage,
    undefined,
    undefined,
    'background',
  )
  expect(f.counts.usage).toEqual([])
  expect(f.counts.insula).toBe(1)
  expect(quota.accountIdentity).toBe(uuid2)
  expect(quota.five_hour).toMatchObject({
    usedPercent: 40,
    remainingPercent: 60,
  })
  expect(quota.seven_day).toMatchObject({
    usedPercent: 55,
    remainingPercent: 45,
  })
  // Every window is dated by insula's fetch, never by the sweep's clock.
  expect(quota.checkedAt).toBe(fetchedAt)
  expect(
    [quota.five_hour, quota.seven_day, ...(quota.scoped ?? [])].map(
      (window) => window?.checkedAt,
    ),
  ).toEqual([fetchedAt, fetchedAt, fetchedAt])
  // Published through the native quota path, bound to the served credential.
  await f.runtime.drainQuotaPublications()
  const state = await readNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
  )
  const stored =
    state.status === 'ready'
      ? state.state.accounts[f.routeOf(uuid2)]
      : undefined
  expect(stored?.binding).toMatchObject({
    kind: 'custody',
    credentialId: workRow.id,
    accountIdentity: uuid2,
    recordVersion: 7,
  })
  expect(stored?.quotaCheckedAt).toBe(fetchedAt)
})

test('a cache-only background read uses the warmed Insula reading without refreshing it', async () => {
  let readingAt = fetchedAt
  const f = await fixture(() => [
    entry(uuid2, { fetchedAt: new Date(readingAt).toISOString() }),
  ])
  const route = f.routeOf(uuid2)
  await f.runtime.fetchQuota(route, f.usage, undefined, undefined, 'background')
  f.clock.now += 61_000
  readingAt = f.clock.now

  const quota = await f.runtime.fetchQuota(
    route,
    f.usage,
    undefined,
    undefined,
    'background-cache',
  )
  expect(f.counts.insula).toBe(1)
  expect(f.counts.usage).toEqual([])
  expect(quota.five_hour?.checkedAt).toBe(fetchedAt)
})

test('the primary account is looked up in insula by its roster row account id, not its logical id', async () => {
  const f = await fixture(() => [entry(uuid)])
  const quota = await f.runtime.fetchQuota(
    'main',
    f.usage,
    undefined,
    undefined,
    'background',
  )
  expect(f.counts.usage).toEqual([])
  expect(quota.accountIdentity).toBe(uuid)
  expect(quota.five_hour?.checkedAt).toBe(fetchedAt)
})

test('Ultra secondary-only insula reading is published by the vault runtime without a usage GET', async () => {
  const ultra = entry(uuid2)
  delete ultra.usage!.primary
  ultra.usage!.secondary!.usedPercent = 0
  const f = await fixture(() => [ultra])
  const quota = await f.runtime.fetchQuota(
    f.routeOf(uuid2),
    f.usage,
    undefined,
    undefined,
    'background',
  )
  expect(f.counts.usage).toEqual([])
  expect(quota.five_hour).toBeUndefined()
  expect(quota.seven_day).toMatchObject({
    remainingPercent: 100,
    checkedAt: fetchedAt,
  })
  expect(quota.source).toBe('poll')
  expect(quota.checkedAt).toBe(fetchedAt)
  // Use the fixture's reading clock when evaluating the live policy.
  const clock = spyOn(Date, 'now').mockReturnValue(now)
  try {
    expect(quotaSnapshotPassesPolicy(quota, { version: 1, accounts: [] })).toBe(
      true,
    )
  } finally {
    clock.mockRestore()
  }
  await f.runtime.drainQuotaPublications()
  const state = await readNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
  )
  const stored =
    state.status === 'ready'
      ? state.state.accounts[f.routeOf(uuid2)]?.quota
      : undefined
  expect(stored?.limits.map((limit) => limit.label)).not.toContain('five_hour')
  expect(stored?.limits.some((limit) => limit.label === 'seven_day')).toBe(true)
})

for (const [miss, entries] of [
  ['cold', () => []],
  ['upstream-failed', () => [entry(uuid2, { errorClass: 'upstream_failed' })]],
] as const) {
  test(`background ${miss} defers without a usage GET or poll bookkeeping`, async () => {
    const records = captureLogs()
    const f = await fixture(entries, miss === 'cold' ? [] : ['claude'])
    const route = f.routeOf(uuid2)
    const stored = {
      checkedAt: fetchedAt,
      five_hour: {
        usedPercent: 40,
        remainingPercent: 60,
        checkedAt: fetchedAt,
      },
    }
    await f.runtime.fetchQuota(route, f.usage)
    await f.runtime.drainQuotaPublications()
    const before = await readNativeRuntime(
      f.vaultPaths.runtime,
      f.vaultPaths.storageId,
    )
    f.counts.usage.length = 0
    const fetched: unknown[] = []
    const failed: unknown[] = []
    const manager = new QuotaManager({
      storage: null,
      now: () => f.clock.now,
      fetchQuotaSnapshot: (request, dispatch) =>
        f.runtime.fetchQuota(
          request.accountId ?? 'main',
          f.usage,
          undefined,
          dispatch,
          request.purpose,
        ),
      onMainQuotaFetched: (...args) => {
        fetched.push(args)
      },
      onFallbackQuotaFetched: (...args) => {
        fetched.push(args)
      },
      onApiError: (...args) => {
        failed.push(args)
      },
      onFallbackApiError: (...args) => {
        failed.push(args)
      },
    })
    deferCleanup(() => manager.close())
    const cached = {
      quota: stored,
      checkedAt: fetchedAt,
      refreshAfter: now - 1,
    }
    manager.setMain(route, cached)
    manager.setFallback(route, cached, undefined)
    for (let tick = 0; tick < 2; tick++) {
      expect(
        await manager.refreshMainWithMetadata(
          route,
          '',
          undefined,
          'background',
        ),
      ).toEqual({ quota: stored, fetched: false })
      expect(
        await manager.refreshFallbackWithMetadata(
          route,
          '',
          undefined,
          'background',
        ),
      ).toEqual({ quota: stored, fetched: false })
      expect(manager.getMain(route)).toEqual(cached)
      expect(manager.getFallback(route)).toEqual(cached)
      expect(manager.isBackedOff()).toBe(false)
      expect(manager.isFallbackBackedOff(route)).toBe(false)
      expect(manager.isMainStale()).toBe(true)
      expect(manager.isFallbackStale(route)).toBe(true)
    }
    await expect(
      f.runtime.fetchQuota(route, f.usage, undefined, undefined, 'background'),
    ).rejects.toThrow(QuotaRefreshDeferred)
    expect(f.counts.usage).toEqual([])
    expect(fetched).toEqual([])
    expect(failed).toEqual([])
    await f.runtime.drainQuotaPublications()
    expect(
      await readNativeRuntime(f.vaultPaths.runtime, f.vaultPaths.storageId),
    ).toEqual(before)
    expect(
      records
        .filter((record) => record.message === 'vault quota source changed')
        .map((record) => record.payload),
    ).toEqual([{ source: 'skipped', reason: miss }])
    if (miss === 'cold') {
      // Insula's cold miss becomes unreachable after two minutes, allowing a
      // fallback GET without a plugin-side backoff or a successful poll.
      f.clock.now += 120_000
      await f.runtime.fetchQuota(
        route,
        f.usage,
        undefined,
        undefined,
        'background',
      )
      expect(f.counts.usage).toEqual([bearer(workRow.id)])
    }
  })
}

test('background ten-minute upstream_failed stale entry defers without a usage GET', async () => {
  const f = await fixture(() => [
    entry(uuid),
    entry(uuid2, {
      stale: { class: 'upstream_failed' },
      fetchedAt: new Date(now - 10 * 60_000).toISOString(),
    }),
  ])
  await f.runtime.fetchQuota(
    f.routeOf(uuid),
    f.usage,
    undefined,
    undefined,
    'background',
  )
  await expect(
    f.runtime.fetchQuota(
      f.routeOf(uuid2),
      f.usage,
      undefined,
      undefined,
      'background',
    ),
  ).rejects.toThrow(QuotaRefreshDeferred)
  expect(f.counts.usage).toEqual([])
})

for (const [miss, entries] of [
  [
    'stale',
    () => [entry(uuid2, { stale: { class: 'local_source_unavailable' } })],
  ],
  ['credential', () => [entry(uuid2, { errorClass: 'credential_rejected' })]],
  ['absent', () => [entry(uuid)]],
  [
    'unreachable',
    () => {
      throw new Error('insula unavailable')
    },
  ],
] as const) {
  test(`background ${miss} falls back to one usage GET for that account only`, async () => {
    const f = await fixture(entries)
    const quota = await f.runtime.fetchQuota(
      f.routeOf(uuid2),
      f.usage,
      undefined,
      undefined,
      'background',
    )
    expect(f.counts.usage).toEqual([bearer(workRow.id)])
    expect(quota.five_hour).toMatchObject({ usedPercent: 10, checkedAt: now })
    expect(quota.scoped).toEqual([])
  })
}

test('admission upstream-failed without a reading uses unknown quota without a usage GET', async () => {
  const f = await fixture(() => [
    entry(uuid),
    entry(uuid2, { errorClass: 'upstream_failed' }),
  ])
  await f.runtime.fetchQuota(
    f.routeOf(uuid),
    f.usage,
    undefined,
    undefined,
    'background',
  )
  const manager = new QuotaManager({
    storage: null,
    now: () => f.clock.now,
    fetchQuotaSnapshot: (request, dispatch) =>
      f.runtime.fetchQuota(
        request.accountId ?? 'main',
        f.usage,
        undefined,
        dispatch,
        request.purpose,
      ),
  })
  deferCleanup(() => manager.close())
  const result = await manager.refreshFallbackWithMetadata(
    f.routeOf(uuid2),
    '',
    undefined,
    'admission',
  )
  expect(f.counts.usage).toEqual([])
  expect(result.fetched).toBe(false)
  expect(result.quota.five_hour).toBeUndefined()
  expect(
    killswitchPassesPolicy(result.quota, {
      version: 1,
      accounts: [],
      killswitch: { enabled: true, main: { five_hour: 5, seven_day: 0 } },
    }),
  ).toBe(false)
  expect(manager.isFallbackBackedOff(f.routeOf(uuid2))).toBe(false)
})

test('admission upstream-failed uses an attached dated reading without a usage GET', async () => {
  const f = await fixture(() => [entry(uuid)])
  await f.runtime.fetchQuota(
    f.routeOf(uuid),
    f.usage,
    undefined,
    undefined,
    'background',
  )
  const lookup = spyOn(f.source(), 'lookup').mockReturnValue({
    miss: 'upstream-failed',
    reading: { entry: entry(uuid2), context: { fetchedAt } },
  })
  deferCleanup(() => lookup.mockRestore())
  const quota = await f.runtime.fetchQuota(
    f.routeOf(uuid2),
    f.usage,
    undefined,
    undefined,
    'admission',
  )
  expect(f.counts.usage).toEqual([])
  expect(quota.five_hour).toMatchObject({
    remainingPercent: 60,
    checkedAt: fetchedAt,
  })
  const policy: AccountStorage = {
    version: 1,
    accounts: [],
    killswitch: { enabled: true, main: { five_hour: 5, seven_day: 0 } },
  }
  expect(killswitchPassesPolicy(quota, policy)).toBe(true)
  expect(
    killswitchPassesPolicy(quota, {
      ...policy,
      killswitch: { enabled: true, main: { five_hour: 65, seven_day: 0 } },
    }),
  ).toBe(false)
})

for (const miss of [
  'cold',
  'stale',
  'credential',
  'absent',
  'unreachable',
] as const) {
  test(`admission ${miss} retains one usage GET fallback`, async () => {
    const f = await fixture(() => [entry(uuid)])
    await f.runtime.fetchQuota(
      f.routeOf(uuid),
      f.usage,
      undefined,
      undefined,
      'background',
    )
    const lookup = spyOn(f.source(), 'lookup').mockReturnValue({
      miss,
      reading: { entry: entry(uuid2), context: { fetchedAt } },
    })
    deferCleanup(() => lookup.mockRestore())
    const quota = await f.runtime.fetchQuota(
      f.routeOf(uuid2),
      f.usage,
      undefined,
      undefined,
      'admission',
    )
    expect(f.counts.usage).toEqual([bearer(workRow.id)])
    expect(quota.five_hour).toMatchObject({ usedPercent: 10, checkedAt: now })
    expect(quota.scoped).toEqual([])
  })
}

test('an insula entry for a different account never applies', async () => {
  const f = await fixture(() => [
    entry(uuid3),
    // Same account, wrong provider.
    { ...entry(uuid2), provider: 'codex' },
  ])
  const quota = await f.runtime.fetchQuota(
    f.routeOf(uuid2),
    f.usage,
    undefined,
    undefined,
    'background',
  )
  expect(f.counts.insula).toBe(1)
  expect(f.counts.usage).toEqual([bearer(workRow.id)])
  expect(quota.five_hour?.usedPercent).toBe(10)
})

test('admission reads only the insula cache: never refreshes it, polls on a miss', async () => {
  const f = await fixture(() => [entry(uuid2)])
  // Cold cache: no insula fetch on the request path, so the usage poll runs.
  await f.runtime.fetchQuota(
    f.routeOf(uuid2),
    f.usage,
    undefined,
    undefined,
    'admission',
  )
  expect(f.counts.insula).toBe(0)
  expect(f.counts.usage).toEqual([bearer(workRow.id)])
  // Let the poll's reading reach stored quota before insula's is merged in.
  await f.runtime.drainQuotaPublications()
  // A background tick warms the cache; admission then answers from it.
  await f.runtime.fetchQuota(
    f.routeOf(uuid),
    f.usage,
    undefined,
    undefined,
    'background',
  )
  expect(f.counts.insula).toBe(1)
  // Past the one-minute refresh budget, admission still only reads the cache:
  // a refresh here would fetch again.
  f.clock.now = now + 61_000
  const quota = await f.runtime.fetchQuota(
    f.routeOf(uuid2),
    f.usage,
    undefined,
    undefined,
    'admission',
  )
  expect(f.counts.insula).toBe(1)
  expect(f.counts.usage).toEqual([bearer(workRow.id), bearer(mainRow.id)])
  // The cold poll above is newer than Insula's fetch. Its empty scoped list
  // is authoritative, so an older cached poll cannot restore the Fable limit.
  expect(quota.five_hour).toMatchObject({ usedPercent: 10, checkedAt: now })
  expect(quota.scoped).toEqual([])
})

test('runtimes on one connection file and token path share one insula source until all release it', async () => {
  const f = await fixture(() => [entry(uuid2)])
  const second = f.make()
  const sweep = (runtime: typeof f.runtime) =>
    runtime.fetchQuota(
      f.routeOf(uuid2),
      f.usage,
      undefined,
      undefined,
      'background',
    )
  await sweep(f.runtime)
  // The second runtime's tick falls within the shared minute: no new fetch,
  // and it still sees the first runtime's entries.
  expect((await sweep(second)).five_hour?.checkedAt).toBe(fetchedAt)
  expect(f.counts.insula).toBe(1)
  expect(f.counts.usage).toEqual([])
  // Closing one runtime releases only its reference.
  await f.runtime.drainQuotaPublications()
  f.runtime.close()
  const third = f.make()
  expect((await sweep(third)).five_hour?.checkedAt).toBe(fetchedAt)
  expect(f.counts.usage).toEqual([])
  // Once every holder has closed, the source is dropped. A new runtime gets an
  // empty source, and the minute budget, which outlives it, blocks a fetch,
  // so its account falls back to the usage poll.
  for (const runtime of [second, third]) {
    await runtime.drainQuotaPublications()
    runtime.close()
  }
  const fresh = f.make()
  expect((await sweep(fresh)).five_hour?.checkedAt).toBe(now)
  expect(f.counts.insula).toBe(1)
  expect(f.counts.usage).toEqual([bearer(workRow.id)])
})

test('a quota read without a purpose polls Anthropic and leaves insula alone', async () => {
  const f = await fixture(() => [entry(uuid2)])
  await f.runtime.fetchQuota(f.routeOf(uuid2), f.usage)
  expect(f.counts.insula).toBe(0)
  expect(f.counts.usage).toEqual([bearer(workRow.id)])
})

test('local mode never touches insula', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-local-insula-'))
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  const paths = await resolveNativePoolPaths(join(root, 'anthropic-auth.json'))
  await initializeNativeTestAuthority(paths)
  const store = createNativePoolStore({
    paths,
    quota: nativeQuotaCodec,
    now: () => now,
  })
  await store.initialize()
  await store.add({
    id: 'imported-main',
    identity: uuid,
    credential: {
      type: 'oauth',
      access: 'sk-ant-oat01-synthetic-access',
      refresh: 'synthetic-refresh',
      expires: now + 3_600_000,
    },
  })
  await store.updateSettings((settings) => {
    settings.mainAccountId = 'imported-main'
  })
  const counts = { connects: 0, usage: 0 }
  const runtime = createNativeAccountRuntime({
    paths,
    host: 'opencode',
    vault: {
      env: {
        OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
          root,
          'none.json',
        ),
      },
      connect: async () => {
        counts.connects++
        throw new Error('local mode must not connect')
      },
    },
    local: {
      now: () => now,
      resolveIdentity: async () => ({
        deviceId: 'synthetic-device',
        sessionId: 'synthetic-session',
        accountUuid: uuid as ProviderAccountUuid,
      }),
      refreshToken: async () => {
        throw new Error('no refresh expected')
      },
    },
  })
  deferCleanup(async () => {
    await runtime.drainQuotaPublications()
    runtime.close()
  })
  const usage: typeof fetch = Object.assign(
    async () => {
      counts.usage++
      return Response.json(usageBody)
    },
    { preconnect: fetch.preconnect },
  )
  for (const purpose of ['background', 'admission'] as const) {
    await runtime.fetchQuota('main', usage, undefined, undefined, purpose)
  }
  expect(counts.usage).toBe(2)
  // No vault connection, so no insula transport was ever obtained.
  expect(counts.connects).toBe(0)
})

test('the Fable window from extraRateWindows drives scoped routing and the scoped killswitch floor', async () => {
  const f = await fixture(() => [entry(uuid2)])
  const quota = await f.runtime.fetchQuota(
    f.routeOf(uuid2),
    f.usage,
    undefined,
    undefined,
    'background',
  )
  expect(f.counts.usage).toEqual([])
  // Keyed exactly as the usage poll keys Anthropic's model-scoped limit.
  expect(quota.scoped).toEqual([
    {
      id: 'claude-weekly-scoped-fable',
      title: 'Fable only',
      modelName: 'Fable',
      usedPercent: 97,
      remainingPercent: 3,
      resetsAt: '1970-01-08T00:00:00.000Z',
      checkedAt: fetchedAt,
    },
  ])
  expect(getScopedQuotaWindowForModel(quota, 'claude-fable-5-1')?.id).toBe(
    'claude-weekly-scoped-fable',
  )
  expect(
    getScopedQuotaWindowForModel(quota, 'claude-sonnet-4-5'),
  ).toBeUndefined()
  const storage: AccountStorage = {
    version: 1,
    main: { type: 'opencode', provider: 'anthropic' },
    accounts: [],
    killswitch: {
      enabled: true,
      main: { five_hour: 5, seven_day: 5, scoped: 10 },
    },
  }
  expect(
    killswitchPassesPolicy(quota, storage, undefined, 'claude-fable-5-1'),
  ).toBe(false)
  expect(
    killswitchPassesPolicy(quota, storage, undefined, 'claude-sonnet-4-5'),
  ).toBe(true)
  // An exhausted Fable reading blocks that model's route only.
  const exhausted = normalizeInsulaClaudeQuota(
    entry(uuid2, {
      usage: {
        ...entry(uuid2).usage,
        extraRateWindows: [{ id: 'Fable', window: { usedPercent: 100 } }],
      },
    }),
    { fetchedAt },
  )
  expect(
    quotaSnapshotModelScopeIsExhausted(exhausted, 'claude-fable-5-1'),
  ).toBe(true)
  expect(quotaSnapshotModelScopeIsExhausted(exhausted, 'claude-opus-4-8')).toBe(
    false,
  )
})

test('the source switch is logged once per change with fixed codes and no identity', async () => {
  const records = captureLogs()
  let entries = [entry(uuid2)]
  const f = await fixture(() => entries)
  const sweep = () =>
    f.runtime.fetchQuota(
      f.routeOf(uuid2),
      f.usage,
      undefined,
      undefined,
      'background',
    )
  await sweep()
  await sweep()
  const switches = () =>
    records
      .filter((record) => record.message === 'vault quota source changed')
      .map((record) => record.payload)
  expect(switches()).toEqual([{ source: 'insula', reason: 'insula-reading' }])
  // A minute later insula no longer lists the account: one fallback line.
  entries = []
  f.clock.now = now + 61_000
  await sweep()
  await sweep()
  expect(f.counts.insula).toBe(2)
  expect(f.counts.usage).toEqual([bearer(workRow.id), bearer(workRow.id)])
  expect(switches()).toEqual([
    { source: 'insula', reason: 'insula-reading' },
    { source: 'fallback', reason: 'absent' },
  ])
  const after = records.filter(
    (record) => record.message === 'vault quota source changed',
  )
  const text = JSON.stringify(after)
  for (const secret of [
    uuid,
    uuid2,
    mainRow.id,
    workRow.id,
    f.routeOf(uuid),
    f.routeOf(uuid2),
  ])
    expect(text).not.toContain(secret)
})

test('the next fresh Insula reading ends unreachable fallback', async () => {
  const records = captureLogs()
  const recoveredAt = now + 61_000
  let reachable = false
  const f = await fixture(() => {
    if (!reachable) throw new Error('insula unavailable')
    return [entry(uuid2, { fetchedAt: new Date(recoveredAt).toISOString() })]
  })
  const route = f.routeOf(uuid2)
  const sweep = () =>
    f.runtime.fetchQuota(route, f.usage, undefined, undefined, 'background')

  expect((await sweep()).five_hour?.usedPercent).toBe(10)
  await f.runtime.drainQuotaPublications()
  reachable = true
  f.clock.now = recoveredAt

  const quota = await sweep()
  await sweep()
  expect(f.counts.insula).toBe(2)
  expect(f.counts.usage).toEqual([bearer(workRow.id)])
  expect(quota.five_hour).toMatchObject({
    usedPercent: 40,
    checkedAt: recoveredAt,
  })
  expect(
    records
      .filter((record) => record.message === 'vault quota source changed')
      .map((record) => record.payload),
  ).toEqual([
    { source: 'fallback', reason: 'unreachable' },
    { source: 'insula', reason: 'insula-reading' },
  ])
})

test('admission logs one source change when its cached Insula reading becomes unreachable', async () => {
  const f = await fixture(() => [entry(uuid), entry(uuid2)])
  await f.runtime.fetchQuota(
    f.routeOf(uuid),
    f.usage,
    undefined,
    undefined,
    'background',
  )
  const records = captureLogs()
  const route = f.routeOf(uuid2)
  const admit = () =>
    f.runtime.fetchQuota(route, f.usage, undefined, undefined, 'admission')

  expect((await admit()).five_hour?.usedPercent).toBe(40)
  const lookup = spyOn(f.source(), 'lookup').mockReturnValue({
    miss: 'unreachable',
  })
  deferCleanup(() => lookup.mockRestore())
  await admit()
  await admit()

  expect(f.counts.usage).toEqual([bearer(workRow.id), bearer(workRow.id)])
  expect(
    records
      .filter((record) => record.message === 'vault quota source changed')
      .map((record) => record.payload),
  ).toEqual([
    { source: 'insula', reason: 'insula-reading' },
    { source: 'fallback', reason: 'unreachable' },
  ])
})

test('miss reason transitions each log one source-change line per account', async () => {
  const records = captureLogs()
  const f = await fixture(() => [entry(uuid)])
  let result: InsulaQuotaLookup = { miss: 'stale' }
  const lookup = spyOn(f.source(), 'lookup').mockImplementation(() => result)
  deferCleanup(() => lookup.mockRestore())
  for (const miss of [
    'stale',
    'credential',
    'absent',
    'unreachable',
  ] as const) {
    result = { miss, reading: { entry: entry(uuid2), context: { fetchedAt } } }
    for (const account of [uuid, uuid2]) {
      for (let repeat = 0; repeat < 2; repeat++) {
        await f.runtime.fetchQuota(
          f.routeOf(account),
          f.usage,
          undefined,
          undefined,
          'background',
        )
      }
    }
  }
  expect(
    records
      .filter((record) => record.message === 'vault quota source changed')
      .map((record) => record.payload),
  ).toEqual(
    ['stale', 'credential', 'absent', 'unreachable'].flatMap((reason) =>
      Array.from({ length: 2 }, () => ({
        source: 'fallback',
        reason,
      })),
    ),
  )
})

test('normalizer: unknown shapes return undefined so the poll stays in charge', () => {
  expect(
    normalizeInsulaClaudeQuota(
      entry(uuid, { usage: { primary: entry(uuid).usage?.primary } }),
      { fetchedAt },
    ),
  ).toBeUndefined()
  expect(
    normalizeInsulaClaudeQuota(
      entry(uuid, {
        usage: {
          ...entry(uuid).usage,
          primary: { usedPercent: 40, windowKind: 'weekly' },
        },
      }),
      { fetchedAt },
    ),
  ).toBeUndefined()
})

test('normalizer maps the Extra usage pool only when present', () => {
  const plain = normalizeInsulaClaudeQuota(entry(uuid), { fetchedAt })
  expect(plain?.extraUsage).toBeUndefined()
  const pooled = normalizeInsulaClaudeQuota(
    entry(uuid, {
      pools: [
        {
          title: 'Extra usage',
          total: { minor: 5_000, exponent: 2, unit: 'USD' },
          remaining: { minor: 1_250, exponent: 2, unit: 'USD' },
          spendable: true,
        },
      ],
    }),
    { fetchedAt },
  )
  expect(pooled?.extraUsage).toEqual({
    used: { amountMinor: 3_750, currency: 'USD', exponent: 2 },
    limit: { amountMinor: 5_000, currency: 'USD', exponent: 2 },
    utilizationPercent: 75,
    exhausted: false,
  })
})

test('a newer stored window survives an older insula reading', () => {
  const reading = normalizeInsulaClaudeQuota(entry(uuid), { fetchedAt })
  if (!reading) throw new Error('expected a reading')
  const merged = joinQuota(
    reading,
    {
      five_hour: { usedPercent: 80, remainingPercent: 20, checkedAt: now },
      source: 'headers',
      checkedAt: now,
    },
    Date.now(),
  )
  expect(merged.five_hour).toMatchObject({ usedPercent: 80, checkedAt: now })
  expect(merged.seven_day).toMatchObject({
    usedPercent: 55,
    checkedAt: fetchedAt,
  })
  expect(merged.scoped?.[0]?.checkedAt).toBe(fetchedAt)
  expect(merged.checkedAt).toBe(fetchedAt)
})

test('an Insula poll removes unreported scoped limits and credits without reviving them from an older poll', () => {
  const earlier = normalizeInsulaClaudeQuota(
    entry(uuid, {
      pools: [
        { title: 'Extra usage', total: { minor: 100 }, used: { minor: 40 } },
      ],
    }),
    { fetchedAt },
  )
  const latest = normalizeInsulaClaudeQuota(
    entry(uuid, { usage: { secondary: { usedPercent: 15 } } }),
    { fetchedAt: fetchedAt + 1000 },
  )
  if (!earlier || !latest) throw new Error('expected readings')
  const stored = joinQuota(
    earlier,
    {
      source: 'headers',
      checkedAt: now,
      seven_day: { checkedAt: now, usedPercent: 22, remainingPercent: 78 },
    },
    Date.now(),
  )
  expect(stored.scoped).toHaveLength(1)
  expect(stored.extraUsage?.used.amountMinor).toBe(40)
  const merged = joinQuota(latest, stored, Date.now())
  expect(merged.seven_day).toEqual(stored.seven_day)
  expect(merged.scoped).toEqual([])
  expect(merged.extraUsage).toBeUndefined()
  expect(joinQuota(earlier, merged, Date.now())).toEqual(merged)
})

test('admission returns the cached insula reading joined with newer saved quota', async () => {
  const f = await fixture(() => [entry(uuid2)])
  const route = f.routeOf(uuid2)
  await f.runtime.fetchQuota(route, f.usage, undefined, undefined, 'background')
  await f.runtime.drainQuotaPublications()
  f.clock.now = now + 1_000
  await f.runtime.fetchQuota(route, f.usage)
  await f.runtime.drainQuotaPublications()
  const usageGets = f.counts.usage.length
  const quota = await f.runtime.fetchQuota(
    route,
    f.usage,
    undefined,
    undefined,
    'admission',
  )
  expect(f.counts.usage).toHaveLength(usageGets)
  // The saved poll is newer than insula's cached reading on both windows.
  expect(quota.five_hour).toMatchObject({
    usedPercent: 10,
    checkedAt: now + 1_000,
  })
  expect(quota.seven_day).toMatchObject({
    usedPercent: 20,
    checkedAt: now + 1_000,
  })
  expect(quota.checkedAt).toBe(now + 1_000)
})

test('a vault poll does not confirm exhaustion from newer saved headers', async () => {
  const f = await fixture(() => [
    entry(uuid2, { usage: { secondary: { usedPercent: 50 } } }),
  ])
  const route = f.routeOf(uuid2)
  const receipt = await f.runtime.authorize(route)
  const headers = normalizeQuotaHeaders(
    new Headers({ 'anthropic-ratelimit-unified-7d-utilization': '0.996' }),
    now,
  )
  expect(
    await f.runtime.publish(receipt, {
      quota: { ...headers, accountIdentity: uuid2 },
    }),
  ).toBe(true)

  const view = await f.runtime.fetchQuota(
    route,
    f.usage,
    undefined,
    undefined,
    'background',
  )
  const observation = f.runtime.quotaObservations.get(route)
  expect(observation?.entry.quota.seven_day).toMatchObject({
    remainingPercent: 50,
    checkedAt: fetchedAt,
  })
  expect(view.seven_day).toMatchObject({
    remainingPercent: 0,
    checkedAt: now,
  })
  expect(observation?.generalExhausted).toBe(false)
})

test('a cached insula reading does not clear a newer quota failure', async () => {
  const f = await fixture(() => [entry(uuid), entry(uuid2)])
  const route = f.routeOf(uuid2)
  f.clock.now = now + 1_000
  const failing: typeof fetch = Object.assign(
    async () => new Response('unavailable', { status: 500 }),
    { preconnect: fetch.preconnect },
  )
  await expect(f.runtime.fetchQuota(route, failing)).rejects.toThrow()
  await f.runtime.drainQuotaPublications()
  const stored = async () => {
    const state = await readNativeRuntime(
      f.vaultPaths.runtime,
      f.vaultPaths.storageId,
    )
    return state.status === 'ready' ? state.state.accounts[route] : undefined
  }
  const failure = (await stored())?.lastQuotaRefreshError
  expect(failure?.checkedAt).toBeGreaterThan(fetchedAt)
  f.clock.now = now + 2_000
  await f.runtime.fetchQuota(
    f.routeOf(uuid),
    f.usage,
    undefined,
    undefined,
    'background',
  )
  expect(f.runtime.quotaObservations.has(route)).toBe(false)
  await f.runtime.fetchQuota(route, f.usage, undefined, undefined, 'admission')
  expect(f.counts.usage).toEqual([])
  expect(f.runtime.quotaObservations.get(route)).toMatchObject({
    entry: { checkedAt: fetchedAt },
    quotaErrorClearedAt: fetchedAt,
  })
  await f.runtime.drainQuotaPublications()
  expect((await stored())?.lastQuotaRefreshError).toEqual(failure)
})
