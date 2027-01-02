import { expect, spyOn } from 'bun:test'
import * as filesystem from 'node:fs/promises'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as vaultRoster from '@cortexkit/common-auth/claustrum'
import {
  ClaustrumCredentialError,
  ClaustrumScopedCustody,
  ClaustrumUnreachableError,
  mutateVaultRoster,
  projectVaultRoster,
  readVaultRoster,
} from '@cortexkit/common-auth/claustrum'
import { PoolOperationError } from '@cortexkit/common-auth/store'
import { getHostClaustrumEnrollmentPaths } from '../claustrum-enrollment.ts'
import {
  __setLogTestSink,
  getLogLevel,
  type LogTestRecord,
  setLogLevel,
} from '../logger.ts'
import { createNativeAccountRuntime } from '../native-account-runtime.ts'
import { nativeVaultPrimaryPin } from '../native-account-view.ts'
import * as nativeCustody from '../native-custody.ts'
import {
  createNativeCustody,
  type NativeCustodyClient,
  NativeCustodyError,
} from '../native-custody.ts'
import { nativeQuotaCodec } from '../native-quota-codec.ts'
import {
  NativeRuntimeError,
  readNativeRuntime,
  updateNativeRuntime,
} from '../native-runtime.ts'
import { createNativeUsagePublisher } from '../native-usage-publication.ts'
import { readNativeAccountsForRequest } from '../native-vault-admission.ts'
import { disconnectNativeVaultForHost } from '../native-vault-connection.ts'
import { nativeVaultPaths } from '../native-vault-paths.ts'
import {
  acquireNativeVaultRuntime,
  createNativeVaultRuntime,
  discoverNativeVaultInventory,
  publishNativeVaultRosterSeed,
  publishNativeVaultRuntimeSeed,
} from '../native-vault-runtime.ts'
import { resolveNativePoolPaths } from '../pool-paths.ts'
import { createNativePoolStore } from '../pool-store.ts'
import { QuotaManager } from '../quota-manager.ts'
import { routingCandidates, routingWarmCredential } from '../routing-relay.ts'
import { initializeNativeTestAuthority } from './native-authority-fixture.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'
import { vaultOutageClock } from './vault-outage-clock.ts'
import { recordedTimers, watchableVaultClient } from './vault-watch-fixture.ts'

const { test, deferCleanup, gate, trackDetached } = createTestLifetimeSuite()
const uuid = '11111111-2222-4333-8444-555555555555'
const uuid2 = '22222222-2222-4333-8444-555555555555'
const id = 'oauth:anthropic'
const now = 1_000_000
type Row = Awaited<
  ReturnType<NativeCustodyClient['listScoped']>
>['rows'][number]
const listed: Row = {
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
  recordVersion: 7,
  createdAtMs: null,
}

async function fixture(outageWait = false) {
  const root = await mkdtemp(join(tmpdir(), 'native-vault-runtime-'))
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
          credentialId: id,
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
      primaryAccount: { credentialId: id, accountId: uuid, state: 'active' },
    }
  })
  let rows: readonly Row[] = [listed]
  let version = 7
  let assertion: string | undefined
  const clock = vaultOutageClock(now)
  let failure: unknown
  let token = '01'.repeat(32)
  const counts = { connects: 0, lists: 0, gets: 0, closes: 0 }
  const reports: Parameters<
    NativeCustodyClient['reportAuthFailureScoped']
  >[0][] = []
  const client: NativeCustodyClient = {
    listScoped: async () => {
      counts.lists++
      return {
        view: `view-${rows.length}-${rows[0]?.accountId}`,
        rows,
        grants: undefined,
        grantTuples: undefined,
      }
    },
    getScoped: async (input) => {
      counts.gets++
      if (failure) throw failure
      return {
        credentialId: input.credentialId,
        accountId:
          assertion ??
          rows.find((row) => row.id === input.credentialId)?.accountId,
        material: `synthetic-bearer-${version}`,
        recordVersion: version,
        expiresAtMs: now + 3_600_000,
      }
    },
    reportAuthFailureScoped: async (report) => {
      reports.push(report)
    },
    close: () => {
      counts.closes++
    },
  }
  const options = {
    paths,
    host: 'opencode' as const,
    env,
    now: clock.now,
    ...(outageWait
      ? { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout }
      : {}),
    connect: async () => {
      counts.connects++
      return client
    },
    readToken: async () => ({ token, token_generation: 1 }),
  }
  const runtime = createNativeVaultRuntime(options)
  deferCleanup(async () => {
    await runtime.drainQuotaPublications()
    runtime.close()
  })
  return {
    paths,
    vaultPaths,
    env,
    options,
    runtime,
    counts,
    reports,
    client,
    store,
    primaryRouteId,
    finish: clock.finish,
    runTimer: clock.run,
    rows: (value: readonly Row[]) => {
      rows = value
    },
    version: (value: number) => {
      version = value
    },
    assertion: (value: string) => {
      assertion = value
    },
    clock: (value: number) => {
      clock.set(value)
    },
    failure: (value: unknown) => {
      failure = value
    },
    token: (value: string) => {
      token = value
    },
  }
}

test('a definite vault refusal marks only that login while one detached list is pending', async () => {
  const f = await fixture()
  const work = { ...listed, id: 'oauth:anthropic:work', accountId: uuid2 }
  f.rows([listed, work])
  const roster = await f.runtime.refresh()
  const workRoute = roster?.rows.find((row) => row.credentialId === work.id)
  if (!workRoute) throw new Error('Missing second login')
  const listing = gate()
  const release = gate()
  const list = f.client.listScoped
  let newLists = 0
  f.client.listScoped = async () => {
    newLists++
    listing.open()
    await release.wait
    return list()
  }
  const get = f.client.getScoped
  f.client.getScoped = async (input) => {
    if (input.credentialId === id)
      throw new ClaustrumCredentialError(
        'needs_reauth',
        'auth_required',
        'reauth',
      )
    return get(input)
  }
  const results = await Promise.allSettled([
    f.runtime.authorize('main'),
    f.runtime.authorize('main'),
  ])
  expect(results).toMatchObject([
    { status: 'rejected', reason: { code: 'sign-in-required' } },
    { status: 'rejected', reason: { code: 'sign-in-required' } },
  ])
  await listing.wait
  const stateOfMain = async () =>
    (await f.runtime.read())?.rows.find((row) => row.credentialId === id)?.state
  expect(await stateOfMain()).toBe('needs_reauth')
  expect(
    (await readVaultRoster(f.vaultPaths.roster))?.rows.find(
      (row) => row.credentialId === id,
    )?.state,
  ).toBe('active')
  expect(await f.runtime.authorize(workRoute.routeId)).toMatchObject({
    credentialId: work.id,
  })
  expect(newLists).toBe(1)
  const discovery = f.runtime.refresh()
  trackDetached(discovery)
  release.open()
  await discovery
  expect(await stateOfMain()).toBe('active')
  expect(newLists).toBe(1)
})

test('a vault refusal expires after sixty seconds even if discovery failed', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  const listed = gate()
  let lists = 0
  f.client.listScoped = async () => {
    lists++
    listed.open()
    throw new Error('inventory unavailable')
  }
  f.failure(
    new ClaustrumCredentialError('needs_reauth', 'auth_required', 'reauth'),
  )
  await expect(f.runtime.authorize('main')).rejects.toMatchObject({
    code: 'sign-in-required',
  })
  await listed.wait
  f.failure(undefined)
  f.clock(now + 59_999)
  expect((await f.runtime.read())?.rows[0]?.state).toBe('needs_reauth')
  expect(f.runtime.hasCredentialRefusals()).toBe(true)
  f.clock(now + 60_000)
  expect(f.runtime.hasCredentialRefusals()).toBe(false)
  expect((await f.runtime.read())?.rows[0]?.state).toBe('active')
  expect(await f.runtime.authorize('main')).toMatchObject({ credentialId: id })
  expect(lists).toBe(1)
})

for (const code of [
  'home_unreachable',
  'home_unavailable',
  'credential_moving',
]) {
  test(`home away (${code}) hides a login only while another can serve`, async () => {
    const f = await fixture()
    const work = { ...listed, id: 'oauth:anthropic:work', accountId: uuid2 }
    f.rows([listed, work])
    const roster = await f.runtime.refresh()
    const workRoute = roster?.rows.find((row) => row.credentialId === work.id)
    if (!workRoute) throw new Error('Missing second login')
    const lists = f.counts.lists
    const get = f.client.getScoped
    let time = now
    let refused = id
    f.client.getScoped = async (input) => {
      if (input.credentialId === refused) {
        // The vault's final answer arrives at the end of the read budget.
        time += 10_000
        f.clock(time)
        throw new ClaustrumCredentialError(code, 'transient', 'retry')
      }
      return get(input)
    }
    const states = async () =>
      (await f.runtime.read())?.rows.map((row) => row.state)
    await expect(f.runtime.authorize('main')).rejects.toMatchObject({
      code: 'home-away',
      message:
        "The computer that holds this Claude login can't be reached right now.",
    })
    expect(await states()).toEqual(['cold', 'active'])
    expect(f.counts.lists).toBe(lists)
    await f.runtime.refresh()
    // The roster still says both logins are active. It cannot see either home.
    expect(await states()).toEqual(['cold', 'active'])
    refused = work.id
    await expect(f.runtime.authorize(workRoute.routeId)).rejects.toMatchObject({
      code: 'home-away',
    })
    expect(await states()).toEqual(['active', 'active'])
    f.clock(now + 70_000)
    expect(await states()).toEqual(['active', 'cold'])
    f.clock(now + 80_000)
    expect(await states()).toEqual(['active', 'active'])
    expect(await f.runtime.authorize('main')).toMatchObject({
      credentialId: id,
    })
    expect(f.counts.lists).toBe(lists + 1)
  })
}

test('a background home-away refusal leaves the kept token for the next message', async () => {
  const f = await fixture()
  const work = { ...listed, id: 'oauth:anthropic:work', accountId: uuid2 }
  f.rows([listed, work])
  await f.runtime.refresh()
  const kept = await f.runtime.authorize('main')
  f.failure(
    new ClaustrumCredentialError('home_unreachable', 'transient', 'retry'),
  )
  await expect(
    f.runtime.authorize('main', undefined, { refreshRetry: false }),
  ).rejects.toMatchObject({ code: 'unavailable' })
  expect(f.runtime.hasCredentialRefusals()).toBe(false)
  expect(
    (await f.runtime.read())?.rows.find((row) => row.credentialId === id)
      ?.state,
  ).toBe('active')
  const fresh = await f.runtime.authorize('main')
  expect(fresh.fromKeptReceipt).toBe(true)
  expect(fresh.accessToken).toBe(kept.accessToken)
})

test('a list begun before a refusal cannot clear its mark or replace its discovery', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  const oldList = gate()
  const oldDone = gate()
  const newList = gate()
  const newDone = gate()
  const list = f.client.listScoped
  let newLists = 0
  f.client.listScoped = async () => {
    if (++newLists === 1) {
      oldList.open()
      await oldDone.wait
    } else {
      newList.open()
      await newDone.wait
    }
    return list()
  }
  const old = f.runtime.refresh()
  trackDetached(old)
  await oldList.wait
  f.failure(new ClaustrumCredentialError('corrupt', 'permanent', 'gone'))
  await expect(f.runtime.authorize('main')).rejects.toMatchObject({
    code: 'not-active',
  })
  oldDone.open()
  await old
  expect((await f.runtime.read())?.rows[0]?.state).toBe('cold')
  await newList.wait
  const current = f.runtime.refresh()
  trackDetached(current)
  newDone.open()
  await current
  expect((await f.runtime.read())?.rows[0]?.state).toBe('active')
  expect(newLists).toBe(2)
})

test('vault 401 reauthorization passes on the definite sign-in refusal', async () => {
  const f = await fixture()
  const served = await f.runtime.authorize('main')
  f.failure(
    new ClaustrumCredentialError('needs_reauth', 'auth_required', 'reauth'),
  )
  expect(await f.runtime.prepareRetry(served)).toEqual({
    retry: false,
    reason: 'reauthorize-failed',
    code: 'sign-in-required',
  })
})

test('only an authorization started after the vault refusal can clear its mark', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  const oldRead = gate()
  const finishOld = gate()
  const listStarted = gate()
  const finishList = gate()
  const get = f.client.getScoped
  const list = f.client.listScoped
  f.client.listScoped = async () => {
    listStarted.open()
    await finishList.wait
    return list()
  }
  let reads = 0
  f.client.getScoped = async (input) => {
    if (++reads === 1) {
      oldRead.open()
      await finishOld.wait
    } else if (reads === 2) {
      throw new ClaustrumCredentialError(
        'needs_reauth',
        'auth_required',
        'reauth',
      )
    }
    return get(input)
  }
  const earlier = f.runtime.authorize('main').catch((error: unknown) => error)
  trackDetached(earlier)
  await oldRead.wait
  await expect(f.runtime.authorize('main')).rejects.toMatchObject({
    code: 'sign-in-required',
  })
  await listStarted.wait
  finishOld.open()
  expect(await earlier).toMatchObject({ code: 'sign-in-required' })
  expect((await f.runtime.read())?.rows[0]?.state).toBe('needs_reauth')
  expect(await f.runtime.authorize('main')).toMatchObject({ credentialId: id })
  expect((await f.runtime.read())?.rows[0]?.state).toBe('active')
  finishList.open()
})

test('ambiguous not-found vault refusals share a discovery but do not mark the login', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  const listing = gate()
  const release = gate()
  const list = f.client.listScoped
  let newLists = 0
  f.client.listScoped = async () => {
    newLists++
    listing.open()
    await release.wait
    return list()
  }
  f.failure(new ClaustrumCredentialError('not_found', 'permanent', 'gone'))
  for (let request = 0; request < 2; request++) {
    await expect(f.runtime.authorize('main')).rejects.toMatchObject({
      code: 'record-not-found',
      message: 'Native custody refused: unavailable',
    })
  }
  await listing.wait
  expect((await f.runtime.read())?.rows[0]?.state).toBe('active')
  const discovery = f.runtime.refresh()
  trackDetached(discovery)
  release.open()
  await discovery
  expect(f.counts.gets).toBe(2)
  expect(newLists).toBe(1)
})

test('refresh_failed: first vault authorization recovers on a fresh read', async () => {
  const f = await fixture(true)
  const get = f.client.getScoped
  let reads = 0
  f.client.getScoped = async (input) => {
    if (++reads === 1)
      throw new ClaustrumCredentialError('refresh_failed', 'transient', 'retry')
    return get(input)
  }
  const receipt = await f.finish(f.runtime.authorize('main'))
  expect(receipt.accessToken).toBe('synthetic-bearer-7')
  expect(receipt.fromKeptReceipt).toBeUndefined()
  expect(reads).toBe(2)
})

for (const purpose of ['quota', 'profile', '401'] as const) {
  test(`refresh_failed: vault ${purpose} authorization refuses a usable kept receipt`, async () => {
    const f = await fixture()
    const served = await f.runtime.authorize('main')
    const reads = f.counts.gets
    f.failure(
      new ClaustrumCredentialError('refresh_failed', 'transient', 'retry'),
    )
    const transport: typeof fetch = Object.assign(
      async () => {
        throw new Error(
          'A refused vault authorization must not reach Anthropic',
        )
      },
      { preconnect: fetch.preconnect },
    )
    if (purpose === '401')
      expect(await f.runtime.prepareRetry(served)).toEqual({
        retry: false,
        reason: 'reauthorize-failed',
        code: 'unavailable',
      })
    else {
      const fetchReading =
        purpose === 'quota' ? f.runtime.fetchQuota : f.runtime.fetchProfile
      await expect(fetchReading('main', transport)).rejects.toMatchObject({
        code: 'unavailable',
      })
    }
    expect(f.counts.gets - reads).toBe(1)
  })
}

test('vault quota lineage looks up only the current primary binding', async () => {
  const f = await fixture()
  const departed: Array<{ routeId: string; identity: string }> = []
  for (let version = 1; version <= 8; version++) {
    const identity = `11111111-2222-4333-8444-${String(version).padStart(12, '0')}`
    f.rows([{ ...listed, accountId: identity, recordVersion: version }])
    f.version(version)
    const roster = await f.runtime.refresh(undefined, 'ready')
    const settings = await f.store.readSettings()
    if (!roster?.complete || settings.status !== 'ready')
      throw new Error(
        'Expected complete discovered roster and primary settings',
      )
    const pin = nativeVaultPrimaryPin(settings.settings)
    if (!pin) throw new Error('Expected primary pin')
    const receipt = await f.runtime.authorize('main')
    expect(receipt.assertedAccountIdentity).toBe(identity)

    if (version < 8) {
      departed.push({ routeId: pin.routeId, identity })
      continue
    }

    const iterator = spyOn(Map.prototype, Symbol.iterator)
    let departedLineages: Array<string | undefined>
    let currentLineage: string | undefined
    let iterations: number
    try {
      departedLineages = departed.flatMap((row) => [
        f.runtime.quotaLineage('main', id, row.identity, roster, pin),
        f.runtime.quotaLineage(row.routeId, id, row.identity, roster, pin),
      ])
      currentLineage = f.runtime.quotaLineage('main', id, identity, roster, pin)
      iterations = iterator.mock.calls.length
    } finally {
      iterator.mockRestore()
    }
    expect({
      iterations,
      departedLineages: departedLineages.filter(Boolean).length,
      currentLineage,
    }).toEqual({
      iterations: 0,
      departedLineages: 0,
      currentLineage: JSON.stringify([id, identity]),
    })

    f.version(version + 1)
    await f.runtime.authorize('main')
    expect(await f.runtime.publish(receipt, { lastUsed: now })).toBe(false)
  }
})

for (const [name, change] of [
  ['accepts a current credential alias', 'alias'],
  ['rejects an unbound credential for the same account', 'credential'],
  ['rejects an old identity on a reused route', 'identity'],
] as const) {
  test(`vault quota lineage ${name}`, async () => {
    const f = await fixture()
    const roster = await f.runtime.refresh(undefined, 'ready')
    const row = roster?.rows[0]
    if (!roster?.complete || !row) throw new Error('Missing fixture roster')
    const lineage = JSON.stringify([id, uuid])
    expect(
      f.runtime.quotaLineage(row.routeId, id, uuid, roster, undefined),
    ).toBe(lineage)

    const current = {
      ...roster,
      rows: [
        {
          ...row,
          credentialId:
            change === 'identity' ? id : 'oauth:anthropic:replacement',
          accountIdentity: change === 'identity' ? uuid2 : uuid,
          aliases: change === 'alias' ? [id] : [],
        },
      ],
    }
    const pin =
      change === 'alias'
        ? { routeId: row.routeId, credentialId: id, accountIdentity: uuid }
        : undefined
    const routeId = pin ? 'main' : row.routeId
    expect(f.runtime.quotaLineage(routeId, id, uuid, current, pin)).toBe(
      pin ? lineage : undefined,
    )
  })
}

test('cold vault admission shares foreground discovery cooldown across requests', async () => {
  const f = await fixture()
  let lists = 0
  const runtime = createNativeAccountRuntime({
    paths: f.paths,
    host: 'opencode',
    vault: {
      env: f.env,
      connect: async () => ({
        ...f.client,
        listScoped: async () => {
          lists++
          throw new Error('synthetic listing failure')
        },
      }),
    },
  })
  deferCleanup(() => runtime.close())
  const admit = () =>
    readNativeAccountsForRequest(runtime).catch((error) => error)
  const first = await Promise.all([admit(), admit()])
  for (const result of [...first, await admit()])
    expect(result).toMatchObject({
      name: 'NativeVaultNoAccountError',
    })
  // Each admission waits at most two seconds. The cooldown (250 ms doubling)
  // lets four attempts into the first admissions' two seconds (0, 250, 750,
  // 1750 ms), and only one more before the third admission's two seconds end.
  expect(lists).toBeGreaterThan(1)
  expect(lists).toBeLessThanOrEqual(5)
}, 8000)

test('successful vault discovery resets foreground cooldown to 250 ms', async () => {
  const f = await fixture()
  let failing = true
  let lists = 0
  const list = f.client.listScoped
  f.client.listScoped = async (...args) => {
    lists++
    if (failing) throw new Error('synthetic listing failure')
    return list(...args)
  }
  const fail = async () => {
    await expect(f.runtime.refresh(undefined, 'ready')).rejects.toThrow()
  }

  await fail()
  f.clock(now + 250)
  await fail()
  failing = false
  f.clock(now + 750)
  expect((await f.runtime.refresh())?.view).toBeDefined()

  failing = true
  await fail()
  expect(lists).toBe(4)
  f.clock(now + 999)
  const duringCooldown = await f.runtime
    .refresh(undefined, 'ready')
    .catch(() => undefined)
  expect(lists).toBe(4)
  expect(duringCooldown?.view).toBeDefined()
  f.clock(now + 1000)
  await fail()
  expect(lists).toBe(5)
})

test('an explicit vault refresh reuses the published roster during cooldown', async () => {
  const f = await fixture()
  const published = await f.runtime.refresh()
  expect(published?.view).toBeDefined()

  let failures = 0
  f.client.listScoped = async () => {
    failures++
    throw new Error('synthetic listing failure')
  }
  await expect(f.runtime.refresh(undefined, 'ready')).rejects.toThrow()
  expect(failures).toBe(1)

  f.clock(now + 249)
  const result = await f.runtime.refresh().catch((error: unknown) => error)
  expect(failures).toBe(1)
  expect(result).toMatchObject({ view: published?.view })
})

test('cold vault admission takes a published roster during cooldown without coupling cancellation', async () => {
  const f = await fixture()
  let failing = true
  let lists = 0
  const list = f.client.listScoped
  f.client.listScoped = async (...args) => {
    lists++
    if (failing) throw new Error('synthetic listing failure')
    return list(...args)
  }
  const runtime = createNativeAccountRuntime({
    paths: f.paths,
    host: 'opencode',
    vault: f.options,
  })
  deferCleanup(() => runtime.close())
  await expect(runtime.vault.refresh(undefined, 'ready')).rejects.toThrow()

  const refresh = runtime.vault.refresh
  const waiting = gate()
  let waits = 0
  runtime.vault.refresh = (signal, admission) => {
    if (admission === 'cold' && ++waits === 2) waiting.open()
    return refresh(signal, admission)
  }
  const caller = new AbortController()
  const stopped = new Error('caller cancelled')
  const abandoned = readNativeAccountsForRequest(runtime, caller.signal).catch(
    (error) => error,
  )
  const admission = readNativeAccountsForRequest(runtime)
  trackDetached(admission.catch(() => {}))
  await waiting.wait
  caller.abort(stopped)
  expect(await abandoned).toBe(stopped)

  failing = false
  // The fixture's separate runtime can publish while this runtime cools down.
  expect((await f.runtime.refresh())?.view).toBeDefined()
  expect((await admission).accounts).toContainEqual(
    expect.objectContaining({ source: 'vault', state: 'active' }),
  )
  expect(lists).toBe(2)
})

test('vault authorization does not restart failed discovery during admission cooldown', async () => {
  const f = await fixture()
  let lists = 0
  f.client.listScoped = async () => {
    lists++
    throw new Error('synthetic listing failure')
  }
  await expect(f.runtime.refresh(undefined, 'ready')).rejects.toThrow()

  const results = []
  for (let i = 0; i < 3; i++) {
    const signal = AbortSignal.timeout(150)
    const result = await f.runtime.authorize('main', signal).catch((e) => e)
    results.push({ result, signal })
  }
  expect(lists).toBe(1)
  for (const { result, signal } of results) expect(result).toBe(signal.reason)
})

test('cold vault authorization reports vault-unreachable when its discovery deadline expires', async () => {
  const f = await fixture()
  let lists = 0
  f.client.listScoped = async () => {
    lists++
    throw new Error('synthetic listing failure')
  }
  for (const elapsed of [0, 250, 750, 1750, 3750, 7750]) {
    f.clock(now + elapsed)
    await expect(f.runtime.refresh(undefined, 'ready')).rejects.toThrow()
  }

  await expect(f.runtime.authorize('main')).rejects.toMatchObject({
    code: 'vault-unreachable',
    message:
      'The vault could not be reached. Claude requests fail until it answers again.',
  })
  expect(lists).toBe(6)
})

test('vault polling does not restart failed discovery during a five-second admission cooldown', async () => {
  const f = await fixture()
  let lists = 0
  const list = f.client.listScoped
  f.client.listScoped = async (...args) => {
    if (++lists <= 6) throw new Error('synthetic listing failure')
    return list(...args)
  }
  for (const elapsed of [0, 250, 750, 1750, 3750, 7750]) {
    f.clock(now + elapsed)
    await expect(f.runtime.refresh(undefined, 'ready')).rejects.toThrow()
  }

  let tick: (() => void) | undefined
  const refreshed = gate()
  f.clock(now + 12_000)
  const watch = f.runtime.watch({
    intervalMs: 60_000,
    setInterval: ((fn: () => void, ms: number) => {
      tick = fn
      return setInterval(fn, ms)
    }) as typeof setInterval,
    onRefresh: refreshed.open,
  })
  deferCleanup(() => watch.close())
  await watch.ready
  expect(lists).toBe(6)

  f.clock(now + 12_750)
  if (!tick) throw new Error('Missing vault poll interval')
  tick()
  await refreshed.wait
  expect(lists).toBe(7)
  expect((await f.runtime.read())?.view).toBeDefined()
})

test('vault authorization fallback joins discovery through primary pin publication', async () => {
  const f = await fixture()
  f.rows([{ ...listed, accountId: uuid2 }])
  const listing = gate()
  const releaseList = gate()
  const list = f.client.listScoped
  f.client.listScoped = async (...args) => {
    listing.open()
    await releaseList.wait
    return list(...args)
  }
  const pinWriting = gate()
  const releasePin = gate()
  const originalRename = filesystem.rename
  const rename = spyOn(filesystem, 'rename').mockImplementation(
    async (from, to) => {
      if (to === f.vaultPaths.config) {
        pinWriting.open()
        await releasePin.wait
      }
      return originalRename(from, to)
    },
  )
  deferCleanup(() => rename.mockRestore())

  const discovery = f.runtime.refresh()
  trackDetached(discovery)
  await listing.wait
  const rosterMissing = gate()
  const releaseRead = gate()
  let reads = 0
  const originalRead = readVaultRoster
  const readRoster = spyOn(vaultRoster, 'readVaultRoster').mockImplementation(
    async (path) => {
      const roster = await originalRead(path)
      // Let both callers observe the missing file, but keep them from entering
      // the fallback until discovery has published the roster without its pin.
      if (path === f.vaultPaths.roster && !roster && ++reads <= 2) {
        if (reads === 2) rosterMissing.open()
        await releaseRead.wait
      }
      return roster
    },
  )
  deferCleanup(() => readRoster.mockRestore())

  const caller = new AbortController()
  const cancelled = f.runtime.authorize('main', caller.signal).catch((e) => e)
  const authorized = f.runtime.authorize('main').catch((e) => e)
  trackDetached(Promise.all([cancelled, authorized]))
  await rosterMissing.wait
  releaseList.open()
  await pinWriting.wait
  try {
    expect((await readVaultRoster(f.vaultPaths.roster))?.rows[0]).toMatchObject(
      {
        accountIdentity: uuid2,
      },
    )
    releaseRead.open()
    const stop = new Error('caller cancelled before the pin was ready')
    const timer = setTimeout(() => caller.abort(stop), 150)
    try {
      expect(await cancelled).toBe(stop)
      expect(f.counts.gets).toBe(0)
    } finally {
      clearTimeout(timer)
    }
  } finally {
    releasePin.open()
  }
  expect(await authorized).toMatchObject({ accountIdentity: uuid2 })
  expect(f.counts.lists).toBe(1)
  expect(f.counts.gets).toBe(1)
})

test('delayed vault fallback GET rejects a newly expired or revoked roster row before HTTP dispatch', async () => {
  for (const state of ['expired', 'revoked']) {
    const f = await fixture()
    const work = { ...listed, id: 'oauth:anthropic:work', accountId: uuid2 }
    f.rows([listed, work])
    const entered = gate(),
      release = gate()
    const backend = {
      ...f.client,
      getScoped: async (
        input: Parameters<NativeCustodyClient['getScoped']>[0],
      ) => {
        const material = await f.client.getScoped(input)
        entered.open()
        await release.wait
        return material
      },
    }
    const runtime = createNativeVaultRuntime({
      ...f.options,
      connect: async () => backend,
    })
    deferCleanup(async () => {
      await runtime.drainQuotaPublications()
      runtime.close()
    })
    const roster = await runtime.refresh()
    const route = roster?.rows.find(
      (row) => row.credentialId === work.id,
    )?.routeId
    if (!route) throw new Error('Missing fixture fallback route')
    let http = 0
    const pending = runtime.authorize(route).then((receipt) => {
      http++
      return receipt
    })
    await entered.wait
    f.rows([listed, { ...work, state }])
    await runtime.refresh()
    release.open()
    await expect(pending).rejects.toMatchObject({ code: 'not-active' })
    expect(f.counts.gets).toBe(1)
    expect(http).toBe(0)
  }
})

test('vault main follows the verified default but rejects a tampered current route binding', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  f.rows([{ ...listed, accountId: uuid2 }])
  await f.runtime.refresh()
  let http = 0
  const pending = f.runtime.authorize('main').then((receipt) => {
    http++
    return receipt
  })
  expect((await pending).accountIdentity).toBe(uuid2)
  expect(f.counts.gets).toBe(1)
  expect(http).toBe(1)
  // Once discovery pins the verified default, changing its route, UUID or
  // credential in the roster must not authorize a different account.
  await mutateVaultRoster(f.vaultPaths.roster, (roster) => {
    if (!roster?.rows[0]) throw new Error('Missing fixture roster')
    roster.rows[0].routeId = f.primaryRouteId
    return { next: roster, result: undefined }
  })
  await expect(f.runtime.authorize('main')).rejects.toMatchObject({
    code: 'route-unavailable',
  })
  await mutateVaultRoster(f.vaultPaths.roster, (roster) => {
    if (!roster?.rows[0]) throw new Error('Missing fixture roster')
    roster.rows[0].accountIdentity = uuid
    roster.rows[0].credentialId = 'oauth:anthropic:other'
    return { next: roster, result: undefined }
  })
  await expect(f.runtime.authorize('main')).rejects.toMatchObject({
    code: 'route-unavailable',
  })
  expect(f.counts.gets).toBe(1)
})

test('persisted vault read never connects while first authorization discovers and every attempt gets a fresh receipt', async () => {
  const f = await fixture()
  expect(await f.runtime.read()).toBeUndefined()
  expect(f.counts.connects).toBe(0)
  const first = await f.runtime.authorize('main')
  const second = await f.runtime.authorize('main')
  expect(first).not.toBe(second)
  expect(f.counts).toEqual({ connects: 1, lists: 1, gets: 2, closes: 0 })
  expect(JSON.stringify(first)).not.toContain('synthetic-bearer')
  expect(first.accessToken).toBe('synthetic-bearer-7')
  expect(JSON.stringify(await f.runtime.read())).not.toContain(
    'synthetic-bearer',
  )
})

test('shared canonical storage and host consumer closes only on final release', async () => {
  const f = await fixture()
  const a = acquireNativeVaultRuntime(f.options)
  const b = acquireNativeVaultRuntime({ ...f.options, paths: { ...f.paths } })
  deferCleanup(() => {
    a.close()
    b.close()
  })
  await a.authorize('main')
  a.close()
  expect(f.counts.closes).toBe(0)
  await b.authorize('main')
  expect(f.counts.connects).toBe(1)
  b.close()
  expect(f.counts.closes).toBe(1)
  expect(() => a.read()).toThrow('closed')
})

test('vault close interrupts a pending connection and closes its late client exactly once', async () => {
  const f = await fixture()
  const connected = gate()
  const entered = gate()
  const lateClosed = gate()
  const client = {
    ...f.client,
    close: () => {
      f.client.close()
      lateClosed.open()
    },
  }
  const runtime = createNativeVaultRuntime({
    ...f.options,
    connect: async () => {
      entered.open()
      await connected.wait
      return client
    },
  })
  deferCleanup(async () => {
    await runtime.drainQuotaPublications()
    runtime.close()
  })
  const pending = runtime.authorize('main')
  await entered.wait
  runtime.close()
  await expect(pending).rejects.toMatchObject({ code: 'closed' })
  connected.open()
  await lateClosed.wait
  expect(f.counts.closes).toBe(1)
})

test('vault close gives up after one second when a roster refresh stays pending', async () => {
  const f = await fixture(true)
  const entered = gate()
  const stuck = new Promise<never>(() => {})
  const refresh = spyOn(vaultRoster, 'refreshVaultRoster').mockImplementation(
    () => {
      entered.open()
      return stuck
    },
  )
  deferCleanup(() => refresh.mockRestore())
  const pending = f.runtime.refresh()
  await entered.wait

  let closed = false
  const closing = Promise.resolve(f.runtime.close()).then(() => {
    closed = true
  })
  await expect(pending).rejects.toMatchObject({ code: 'closed' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(closed).toBe(false)
  f.runTimer(1_000)
  await f.finish(closing)
})

for (const alreadyPinned of [false, true])
  test(
    alreadyPinned
      ? 'shared discovery leaves an existing primary pin untouched for concurrent consumers'
      : 'shared discovery publishes the primary pin once for concurrent consumers',
    async () => {
      const f = await fixture()
      const expectedPin = {
        mainAccountId: f.primaryRouteId,
        claustrum: { primaryAccount: { credentialId: id, accountId: uuid } },
      }
      const readSettingsBytes = () => readFile(f.vaultPaths.config, 'utf8')
      expect(JSON.parse(await readSettingsBytes())).toMatchObject(expectedPin)
      // The fixture already persisted the pin. Remove it for the creation case
      // so the rename counter measures work these refreshes actually need to do.
      if (!alreadyPinned) {
        await f.store.updateSettings((settings) => {
          delete settings.mainAccountId
          delete settings.claustrum
        })
        const unpinned = JSON.parse(await readSettingsBytes())
        expect(unpinned).not.toHaveProperty('mainAccountId')
        expect(unpinned).not.toHaveProperty('claustrum')
      }
      const before = await readSettingsBytes()
      const a = acquireNativeVaultRuntime(f.options)
      const b = acquireNativeVaultRuntime(f.options)
      deferCleanup(() => {
        a.close()
        b.close()
      })
      const publish = spyOn(vaultRoster, 'mutateVaultRoster')
      deferCleanup(() => publish.mockRestore())
      let settingsWrites = 0
      const originalRename = filesystem.rename
      const rename = spyOn(filesystem, 'rename').mockImplementation(
        (from, to) => {
          if (to === f.vaultPaths.config) settingsWrites++
          return originalRename(from, to)
        },
      )
      deferCleanup(() => rename.mockRestore())
      await Promise.all([a.refresh(), b.refresh()])
      const after = await readSettingsBytes()
      expect(JSON.parse(after)).toMatchObject(expectedPin)
      expect(f.counts.lists).toBe(1)
      // Only discovery needs a roster transaction. Settings are written once
      // for a missing primary pin and left untouched for an already-matching pin.
      expect(publish).toHaveBeenCalledTimes(1)
      expect(settingsWrites).toBe(alreadyPinned ? 0 : 1)
      if (alreadyPinned) expect(after).toBe(before)
    },
  )

test('a stale default keeps its primary pin until the default is absent', async () => {
  const f = await fixture()
  const fresh = await f.runtime.refresh()
  expect(fresh).toMatchObject({ complete: true })
  const file = async (path: string) => ({
    bytes: await readFile(path, 'utf8'),
    inode: (await lstat(path, { bigint: true })).ino,
  })
  const config = await file(f.vaultPaths.config)
  expect(JSON.parse(config.bytes)).toMatchObject({
    mainAccountId: f.primaryRouteId,
    claustrum: { primaryAccount: { credentialId: id, accountId: uuid } },
  })

  f.rows([{ ...listed, state: '' }])
  const stale = await f.runtime.refresh()
  expect(stale).toMatchObject({
    complete: false,
    rows: [{ credentialId: id, routeId: f.primaryRouteId, stale: true }],
  })
  expect(await file(f.vaultPaths.config)).toEqual(config)
  const roster = await file(f.vaultPaths.roster)
  expect(JSON.parse(roster.bytes)).toEqual(stale)

  await f.runtime.refresh()
  expect(await file(f.vaultPaths.config)).toEqual(config)
  expect(await file(f.vaultPaths.roster)).toEqual(roster)

  f.rows([])
  expect(await f.runtime.refresh()).toMatchObject({ complete: true, rows: [] })
  const unpinned = JSON.parse((await file(f.vaultPaths.config)).bytes)
  expect(unpinned).not.toHaveProperty('mainAccountId')
  expect(unpinned).not.toHaveProperty('claustrum')
})

test('a stale default cannot install a primary pin over a different one', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  await f.store.updateSettings((settings) => {
    settings.mainAccountId = 'previous-primary'
    settings.claustrum = {
      primaryAccount: { credentialId: id, accountId: uuid2 },
    }
  })
  const before = await readFile(f.vaultPaths.config, 'utf8')
  f.rows([{ ...listed, state: '' }])
  expect(await f.runtime.refresh()).toMatchObject({
    complete: false,
    rows: [{ accountIdentity: uuid, stale: true }],
  })
  expect(await readFile(f.vaultPaths.config, 'utf8')).toBe(before)
})

test('a default that becomes stale before a pin write cannot install the pin', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  await f.store.updateSettings((settings) => {
    delete settings.mainAccountId
    delete settings.claustrum
  })
  const before = await readFile(f.vaultPaths.config, 'utf8')
  const waiting = gate()
  const publisher = createNativeVaultRuntime({
    ...f.options,
    onLockEvent: (event) => {
      if (event.name === 'pool-config' && event.type === 'contended')
        waiting.open()
    },
  })
  deferCleanup(() => publisher.close())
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
  const settleRefresh = () => Promise.allSettled([publisher.refresh()])
  let pending: ReturnType<typeof settleRefresh> | undefined
  try {
    expect(await Promise.race([locked.wait.then(() => 'locked'), held])).toBe(
      'locked',
    )
    pending = settleRefresh()
    expect(
      await Promise.race([waiting.wait.then(() => 'waiting'), pending]),
    ).toBe('waiting')
    f.rows([{ ...listed, state: '' }])
    expect(await f.runtime.refresh()).toMatchObject({
      complete: false,
      rows: [{ routeId: f.primaryRouteId, accountIdentity: uuid, stale: true }],
    })
    release.open()
    expect(await held).toMatchObject([{ status: 'fulfilled' }])
    const [result] = await pending
    if (result.status !== 'rejected') throw new Error('Expected pin refusal')
    const reason: unknown = result.reason
    if (!(reason instanceof PoolOperationError)) throw reason
    expect(reason.cause).toBeInstanceOf(NativeRuntimeError)
    expect(reason.cause).toHaveProperty('code', 'publication-refused')
    expect(await readFile(f.vaultPaths.config, 'utf8')).toBe(before)
  } finally {
    release.open()
    await Promise.all([held, pending])
  }
}, 20_000)

test('a released observer with a pending notification cannot stop the surviving vault poller', async () => {
  const f = await fixture()
  const a = acquireNativeVaultRuntime(f.options)
  const b = acquireNativeVaultRuntime(f.options)
  const entered = gate()
  const release = gate()
  const thirdTick = gate()
  const timers = new Set<ReturnType<typeof setInterval>>()
  let ticks = 0
  const timerOptions = {
    intervalMs: 200,
    setInterval: ((fn: () => void, ms: number) => {
      const timer = setInterval(() => {
        fn()
        if (++ticks === 3) thirdTick.open()
      }, ms)
      timers.add(timer)
      return timer
    }) as typeof setInterval,
    clearInterval: ((timer: ReturnType<typeof setInterval>) => {
      timers.delete(timer)
      clearInterval(timer)
    }) as typeof clearInterval,
  }
  deferCleanup(() => {
    a.close()
    b.close()
    for (const timer of timers) clearInterval(timer)
  })
  const old = a.watch({
    ...timerOptions,
    onRefresh: () => {
      entered.open()
      return release.wait
    },
  })
  trackDetached(old.ready)
  const current = b.watch(timerOptions)
  trackDetached(current.ready)
  await entered.wait
  a.close()
  await thirdTick.wait
  expect(timers.size).toBe(1)
  expect(f.counts.lists).toBeGreaterThan(1)
  await b.authorize('main')
  release.open()
  b.close()
  expect(timers.size).toBe(0)
  expect(f.counts.closes).toBe(1)
}, 10_000)

test('shared vault consumers isolate connection, enrollment and every store path', async () => {
  const f = await fixture()
  const a = acquireNativeVaultRuntime(f.options)
  deferCleanup(() => a.close())
  await a.authorize('main')
  for (const change of [
    { host: 'pi' as const },
    {
      identity: {
        harness: 'pi',
        project_root: '/other-project',
        session: 'other-session',
      },
    },
    { paths: { ...f.paths, storageId: 'other-store' } },
    { connect: async () => f.client },
    {
      readToken: async () => ({ token: '01'.repeat(32), token_generation: 1 }),
    },
    { now: () => now },
    { discover: async () => ({ view: 'other', credentials: [], skipped: [] }) },
    {
      env: {
        ...f.env,
        CLAUSTRUM_SUBC_CONNECTION: join(f.paths.config, 'other-connection'),
      },
    },
    {
      env: {
        ...f.env,
        OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: `${f.env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE}.other`,
      },
    },
    ...(
      [
        'legacyConfig',
        'legacyState',
        'config',
        'state',
        'runtime',
        'journal',
        'roster',
      ] as const
    ).map((field) => ({
      paths: { ...f.paths, [field]: `${f.paths[field]}.other` },
    })),
  ]) {
    const b = acquireNativeVaultRuntime({ ...f.options, ...change })
    deferCleanup(() => b.close())
    // Reporting a receipt from another consumer must never cross the key boundary.
    const receipt = await a.authorize('main')
    await expect(b.reportFailure(receipt, 401, 'direct')).rejects.toMatchObject(
      { code: 'no-receipt' },
    )
    b.close()
  }
})

test('vault runtime cannot report a receipt issued only by its custody', async () => {
  const owners: ReturnType<typeof createNativeCustody>[] = []
  const createCustody = nativeCustody.createNativeCustody
  const custody = spyOn(
    nativeCustody,
    'createNativeCustody',
  ).mockImplementation((options: Parameters<typeof createCustody>[0]) => {
    const owner = createCustody(options)
    owners.push(owner)
    return owner
  })
  const f = await fixture().finally(() => custody.mockRestore())
  const owner = owners.at(-1)
  expect(owner).toBeDefined()
  if (!owner) throw new Error('Missing runtime custody')

  const receipt = await owner.authorize({
    credentialId: id,
    accountIdentity: uuid,
  })
  const report = f.runtime.reportFailure(receipt, 401, 'direct')
  await expect(report).rejects.toThrow()
  await expect(report).rejects.toMatchObject({ code: 'no-receipt' })
  expect(f.reports).toHaveLength(0)

  await owner.reportFailure(receipt, 401, 'direct')
  expect(f.reports).toHaveLength(1)
})

test('incomplete and unasserted vault lists retain prior accounts and cannot silently delete them', async () => {
  const f = await fixture()
  const first = await f.runtime.refresh()
  const routeId = first?.rows[0]?.routeId
  f.rows([{ ...listed, accountId: undefined }])
  const unclaimed = await f.runtime.refresh()
  expect(unclaimed?.rows[0]?.routeId).toBe(routeId)
  expect(unclaimed?.rows[0]?.unclaimed).toBe(true)
  f.rows([{ ...listed, id: '', accountId: undefined }])
  const malformed = await f.runtime.refresh()
  expect(malformed?.complete).toBe(false)
  expect(malformed?.rows).toHaveLength(1)
  f.rows([])
  expect((await f.runtime.refresh())?.rows).toHaveLength(0)
})

test('setup discovery reports the grants an empty vault listing names, and leaves them unknown when the vault sends none', async () => {
  const f = await fixture()
  const listing = (
    grants: number | undefined,
    grantTuples:
      | { selectorKind: string; selector: string; operation: string }[]
      | undefined,
  ) =>
    discoverNativeVaultInventory({
      ...f.options,
      connect: async () => ({
        ...f.client,
        listScoped: async () => ({
          view: 'empty',
          rows: [],
          grants,
          grantTuples,
        }),
      }),
    })
  const tuple = {
    selectorKind: 'category',
    selector: 'anthropic-native',
    operation: 'read',
  }
  expect((await listing(0, [])).grantReach).toEqual({ grants: 0, tuples: [] })
  const reached = await listing(1, [tuple])
  expect(reached.credentials).toEqual([])
  expect(reached.grantReach).toEqual({ grants: 1, tuples: [tuple] })
  expect((await listing(undefined, undefined)).grantReach).toBeUndefined()
})

test('closing a pending vault list cannot publish its late result', async () => {
  const f = await fixture()
  const entered = gate(),
    release = gate(),
    settled = gate()
  const runtime = createNativeVaultRuntime({
    ...f.options,
    connect: async () => ({
      ...f.client,
      listScoped: async () => {
        entered.open()
        await release.wait
        settled.open()
        return {
          view: 'late',
          rows: [listed],
          grants: undefined,
          grantTuples: undefined,
        }
      },
    }),
  })
  deferCleanup(async () => {
    await runtime.drainQuotaPublications()
    runtime.close()
  })
  const pending = runtime.refresh()
  await entered.wait
  runtime.close()
  await expect(pending).rejects.toMatchObject({ code: 'closed' })
  release.open()
  await settled.wait
  expect(await readVaultRoster(f.vaultPaths.roster)).toBeUndefined()
})

test('vault background 401 reports only the final rejected receipt and retries only once on strict newer version', async () => {
  const f = await fixture()
  const headers: string[] = []
  const transport: typeof fetch = Object.assign(
    async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      headers.push(new Headers(init?.headers).get('authorization') ?? '')
      f.version(headers.length === 1 ? 8 : 9)
      return new Response('{}', { status: 401 })
    },
    { preconnect: fetch.preconnect },
  )
  await expect(f.runtime.fetchQuota('main', transport)).rejects.toThrow('401')
  expect(headers).toEqual([
    'Bearer synthetic-bearer-7',
    'Bearer synthetic-bearer-8',
  ])
  expect(f.reports.map((report) => report.recordVersion)).toEqual([8])
  expect(f.counts.gets).toBe(2)
  const served = await f.runtime.authorize('main')
  f.version(9)
  expect(await f.runtime.prepareRetry(served)).toMatchObject({
    retry: false,
    reason: 'version-not-newer',
  })
  expect(await f.runtime.prepareRetry(served)).toMatchObject({ retry: false })
})

const firstOrganization = `${uuid}:aaaaaaaa-2222-4333-8444-555555555555`
const secondOrganization = `${uuid}:bbbbbbbb-2222-4333-8444-555555555555`

for (const [label, roster, assertion, nextRoster, nextAssertion, retry] of [
  [
    'refuses a change of roster organization even when both assertions are bare',
    firstOrganization,
    uuid,
    secondOrganization,
    uuid,
    false,
  ],
  [
    'refuses a change of asserted organization even while the roster stays bare',
    uuid,
    firstOrganization,
    uuid,
    secondOrganization,
    false,
  ],
  [
    'retries when the assertion becomes qualified before the roster',
    uuid,
    uuid,
    uuid,
    firstOrganization,
    true,
  ],
  [
    'retries when the roster and assertion become qualified together',
    uuid,
    uuid,
    firstOrganization,
    firstOrganization,
    true,
  ],
  [
    'retries a newer version when roster and assertion are both unchanged and bare',
    uuid,
    uuid,
    uuid,
    uuid,
    true,
  ],
] as const)
  test(`vault runtime ${label}`, async () => {
    const f = await fixture()
    f.rows([{ ...listed, accountId: roster }])
    f.assertion(assertion)
    await f.runtime.refresh(undefined, 'ready')
    const served = await f.runtime.authorize('main')
    expect(served).toMatchObject({
      credentialId: id,
      accountIdentity: roster,
      assertedAccountIdentity: assertion,
      recordVersion: 7,
    })

    f.version(8)
    f.assertion(nextAssertion)
    if (nextRoster !== roster) {
      f.rows([{ ...listed, accountId: nextRoster, recordVersion: 8 }])
      await f.runtime.refresh(undefined, 'ready')
    }
    const result = await f.runtime.prepareRetry(served)
    if (retry) {
      expect(result).toMatchObject({
        retry: true,
        receipt: {
          credentialId: id,
          accountIdentity: nextRoster,
          assertedAccountIdentity: nextAssertion,
          recordVersion: 8,
        },
      })
    } else {
      expect(result).toEqual({ retry: false, reason: 'account-changed' })
    }
  })

test('profile retry refuses a receipt superseded during retry authorization', async () => {
  const f = await fixture()
  const retryIssued = gate()
  const resumeRetry = gate()
  const runtime = createNativeVaultRuntime({
    ...f.options,
    connect: async () => ({
      ...f.client,
      getScoped: async (input) => {
        const receipt = await f.client.getScoped(input)
        if (receipt.recordVersion === 8) {
          retryIssued.open()
          await resumeRetry.wait
        }
        return receipt
      },
    }),
  })
  deferCleanup(async () => {
    await runtime.drainQuotaPublications()
    runtime.close()
  })
  const headers: string[] = []
  const transport: typeof fetch = Object.assign(
    async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      headers.push(new Headers(init?.headers).get('authorization') ?? '')
      if (headers.length === 1) {
        f.version(8)
        return new Response('{}', { status: 401 })
      }
      return Response.json({
        organization: {
          organization_type: 'claude_pro',
          rate_limit_tier: 'default',
        },
      })
    },
    { preconnect: fetch.preconnect },
  )
  const pending = runtime
    .fetchProfile('main', transport)
    .catch((error: unknown) => error)
  await retryIssued.wait
  try {
    f.version(9)
    expect((await runtime.authorize('main')).recordVersion).toBe(9)
  } finally {
    resumeRetry.open()
  }
  const result = await pending
  expect(headers).toEqual(['Bearer synthetic-bearer-7'])
  expect(result).toBeInstanceOf(NativeCustodyError)
  expect(result).toMatchObject({ code: 'identity-changed' })
})

// A 401 is reported only for the receipt whose response is final. A strictly
// newer replay makes the served version obsolete whatever the replay's outcome.
const finalReportCases = [
  {
    outcome: 'replay succeeds',
    reports: [],
    http: 2,
    decision: { currentVersion: 8, retry: true, reason: 'rotated' },
  },
  {
    outcome: 'replay is also rejected',
    reports: [8],
    http: 2,
    decision: { currentVersion: 8, retry: true, reason: 'rotated' },
  },
  {
    outcome: 'replay has a network error',
    reports: [],
    http: 2,
    decision: { currentVersion: 8, retry: true, reason: 'rotated' },
  },
  {
    outcome: 'vault holds the same version',
    reports: [7],
    http: 1,
    decision: {
      currentVersion: 7,
      retry: false,
      reason: 'version-not-newer',
    },
  },
  {
    outcome: 're-authorization fails',
    reports: [7],
    http: 1,
    decision: {
      currentVersion: null,
      retry: false,
      reason: 'reauthorize-failed',
    },
  },
] as const

for (const scenario of finalReportCases) {
  test(`vault quota 401 reports only the final rejected record when the ${scenario.outcome}`, async () => {
    const f = await fixture()
    let failGets = false
    const runtime = createNativeVaultRuntime({
      ...f.options,
      connect: async () => ({
        ...f.client,
        getScoped: async (input) => {
          if (failGets) throw new Error('synthetic vault unavailable')
          return f.client.getScoped(input)
        },
      }),
    })
    deferCleanup(async () => {
      await runtime.drainQuotaPublications()
      runtime.close()
    })
    const headers: string[] = []
    const transport: typeof fetch = Object.assign(
      async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        headers.push(new Headers(init?.headers).get('authorization') ?? '')
        if (headers.length === 1) {
          if (scenario.outcome === 're-authorization fails') failGets = true
          else if (scenario.outcome !== 'vault holds the same version')
            f.version(8)
          return new Response('{}', { status: 401 })
        }
        if (scenario.outcome === 'replay has a network error')
          throw new TypeError('synthetic replay network failure')
        if (scenario.outcome === 'replay is also rejected')
          return new Response('{}', { status: 401 })
        return new Response('{}', { status: 200 })
      },
      { preconnect: fetch.preconnect },
    )
    const records: LogTestRecord[] = []
    const previousLevel = getLogLevel()
    setLogLevel('debug')
    __setLogTestSink((record) => records.push(record))
    let outcome: unknown
    try {
      outcome = await runtime.fetchQuota('main', transport).then(
        () => 'ok',
        (error: unknown) => error,
      )
    } finally {
      __setLogTestSink(null)
      setLogLevel(previousLevel)
    }
    if (scenario.outcome === 'replay succeeds') expect(outcome).toBe('ok')
    else expect(outcome).toBeInstanceOf(Error)
    expect(headers).toEqual(
      ['Bearer synthetic-bearer-7', 'Bearer synthetic-bearer-8'].slice(
        0,
        scenario.http,
      ),
    )
    expect(f.reports.map((report) => report.recordVersion)).toEqual([
      ...scenario.reports,
    ])
    const decisions = records.filter(
      (record) => record.message === 'scoped 401 re-authorized',
    )
    expect(decisions.map((record) => record.payload)).toEqual([
      {
        site: 'quota-profile',
        credentialId: id,
        servedVersion: 7,
        ...scenario.decision,
      },
    ])
    expect(JSON.stringify(decisions)).not.toContain('synthetic-bearer')
    expect(JSON.stringify(decisions)).not.toContain('synthetic vault')
  })
}

test('vault receipt ownership and version fences reject copied, replaced and delayed observations', async () => {
  const f = await fixture()
  const first = await f.runtime.authorize('main')
  f.version(8)
  const second = await f.runtime.authorize('main')
  expect(
    await f.runtime.publish(second, {
      quota: {
        scoped: [],
        checkedAt: now,
        source: 'poll',
        accountIdentity: uuid,
      },
    }),
  ).toBe(true)
  expect(await f.runtime.publish(first, { lastUsed: now + 1 })).toBe(false)
  await expect(
    f.runtime.publish({ ...second }, { lastUsed: now }),
  ).rejects.toMatchObject({ code: 'no-receipt' })
  const quota = await readNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
  )
  expect(
    quota.status === 'ready'
      ? quota.state.accounts[(await f.runtime.read())!.rows[0]!.routeId]
          ?.binding
      : undefined,
  ).toMatchObject({ recordVersion: 8 })
  f.rows([{ ...listed, accountId: uuid2 }])
  await f.runtime.refresh()
  expect(await f.runtime.publish(second, { lastUsed: now + 1 })).toBe(false)
})

test('vault quota/profile and atomic Prime lineage remain secret-free in durable runtime', async () => {
  const f = await fixture()
  const transport: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) =>
      Response.json(
        String(input).endsWith('/profile')
          ? {
              organization: {
                organization_type: 'claude_pro',
                rate_limit_tier: 'default',
              },
            }
          : {},
      ),
    { preconnect: fetch.preconnect },
  )
  expect((await f.runtime.fetchQuota('main', transport)).scoped).toEqual([])
  expect(
    (await f.runtime.fetchProfile('main', transport)).accountIdentity,
  ).toBe(uuid)
  const receipt = await f.runtime.authorize('main')
  const lineages = await Promise.all([
    f.runtime.getOrCreateAuthLineage(receipt),
    f.runtime.getOrCreateAuthLineage(receipt),
  ])
  expect(lineages[0]).toBe(lineages[1])
  expect(await f.runtime.incrementPrimeUsage(receipt, { inputTokens: 2 })).toBe(
    true,
  )
  expect(
    await f.runtime.incrementPrimeUsage(receipt, { outputTokens: 3 }),
  ).toBe(true)
  const state = await readNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
  )
  expect(
    state.status === 'ready'
      ? Object.values(state.state.accounts)[0]?.prime
      : undefined,
  ).toEqual({ count: 2, inputTokens: 2, outputTokens: 3, since: now })
  expect(await readFile(f.vaultPaths.runtime, 'utf8')).not.toContain(
    'synthetic-bearer',
  )
})

test('seed publication outer ownership is checked again at actual producer rename', async () => {
  const f = await fixture()
  const input = {
    inventory: {
      view: 'seed-view',
      credentials: [
        {
          credentialId: id,
          credentialType: 'oauth' as const,
          accountIdentity: uuid,
          state: 'active',
        },
      ],
      skipped: [],
    },
    primary: { credentialId: id, accountIdentity: uuid },
    primaryRouteId: 'imported-main',
    legacyRows: [],
    disabledAccountIdentities: [],
    reservedRouteIds: [],
  }
  let assertions = 0
  await expect(
    publishNativeVaultRosterSeed(f.vaultPaths, input, {
      assertOwned: async () => {
        if (++assertions === 2)
          throw new Error('synthetic outer lease lost at rename')
      },
    }),
  ).rejects.toThrow('synthetic outer lease lost at rename')
  expect(assertions).toBe(2)
  expect(await readVaultRoster(f.vaultPaths.roster)).toBeUndefined()
  const seed = await publishNativeVaultRosterSeed(f.vaultPaths, input)
  expect(seed.rows[0]?.routeId).toBe('imported-main')
})

test('custody runtime seed rejects unowned publication and descriptor callbacks before any write', async () => {
  const f = await fixture()
  const roster = await f.runtime.refresh()
  const routeId = roster!.rows[0]!.routeId
  await updateNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
    (current) => current,
  )
  const before = await readFile(f.vaultPaths.runtime)
  const state = {
    version: 1 as const,
    storageId: f.vaultPaths.storageId,
    accounts: {
      [routeId]: {
        binding: {
          kind: 'custody' as const,
          storageId: f.vaultPaths.storageId,
          routeId,
          credentialId: id,
          accountIdentity: uuid,
          recordVersion: 7,
        },
        lastUsed: now,
      },
    },
  }
  await expect(
    publishNativeVaultRuntimeSeed(f.vaultPaths, state, {
      assertOwned: async () => {
        throw new Error('lost outer lease')
      },
    }),
  ).rejects.toMatchObject({ code: 'publication-refused' })
  expect(await readFile(f.vaultPaths.runtime)).toEqual(before)
  let reads = 0
  Object.defineProperty(state.accounts[routeId], 'lastUsed', {
    get: () => {
      reads++
      return now
    },
    enumerable: true,
  })
  await expect(
    publishNativeVaultRuntimeSeed(f.vaultPaths, state),
  ).rejects.toMatchObject({ code: 'publication-refused' })
  expect(reads).toBe(0)
  expect(await readFile(f.vaultPaths.runtime)).toEqual(before)
})

test('vault route disable persists decline and a replaced account prevents runtime publication', async () => {
  const f = await fixture()
  const receipt = await f.runtime.authorize('main')
  await f.runtime.setEnabled('main', false)
  await f.runtime.refresh()
  await expect(f.runtime.authorize('main')).rejects.toMatchObject({
    code: 'route-declined',
  })
  await mutateVaultRoster(f.vaultPaths.roster, (current) => {
    if (!current) throw new Error('Missing fixture roster')
    current.rows[0]!.accountIdentity = uuid2
    return { next: current, result: undefined }
  })
  expect(await f.runtime.publish(receipt, { lastUsed: now })).toBe(false)
})

test('vault quota auth failures never arm quota backoff while 429 still does', async () => {
  for (const status of [401, 403, 429]) {
    const f = await fixture()
    const transport: typeof fetch = Object.assign(
      async () => new Response('synthetic-private-body', { status }),
      { preconnect: fetch.preconnect },
    )
    await expect(f.runtime.fetchQuota('main', transport)).rejects.toMatchObject(
      { status },
    )
    await f.runtime.drainQuotaPublications()
    const state = await readNativeRuntime(
      f.vaultPaths.runtime,
      f.vaultPaths.storageId,
    )
    const error =
      state.status === 'ready'
        ? state.state.accounts[f.primaryRouteId]?.lastQuotaRefreshError
        : undefined
    if (status === 429)
      expect(error).toMatchObject({ status: 429, nextRetryAt: now + 60_000 })
    else expect(error).toBeUndefined()
  }
})

test('vault quota retry admits only after deferred body cleanup so decline prevents a second HTTP', async () => {
  const f = await fixture()
  const entered = gate(),
    release = gate()
  let http = 0
  const transport: typeof fetch = Object.assign(
    async () => {
      if (++http === 1) {
        f.version(8)
        return new Response(
          new ReadableStream({
            cancel: async () => {
              entered.open()
              await release.wait
            },
          }),
          { status: 401 },
        )
      }
      return Response.json({})
    },
    { preconnect: fetch.preconnect },
  )
  const pending = f.runtime.fetchQuota('main', transport)
  await entered.wait
  await f.runtime.setEnabled('main', false)
  release.open()
  await expect(pending).rejects.toMatchObject({ status: 401 })
  expect(http).toBe(1)
  expect(f.counts.gets).toBe(1)
})

test('vault failed failure-report telemetry cannot block its one fresh retry or change rejected versions', async () => {
  const f = await fixture()
  const runtime = createNativeVaultRuntime({
    ...f.options,
    connect: async () => ({
      ...f.client,
      reportAuthFailureScoped: async (input) => {
        await f.client.reportAuthFailureScoped(input)
        throw new Error('synthetic telemetry unavailable')
      },
    }),
  })
  deferCleanup(async () => {
    await runtime.drainQuotaPublications()
    runtime.close()
  })
  let http = 0
  const transport: typeof fetch = Object.assign(
    async () => {
      http++
      f.version(http === 1 ? 8 : 9)
      return new Response('{}', { status: 401 })
    },
    { preconnect: fetch.preconnect },
  )
  await expect(runtime.fetchQuota('main', transport)).rejects.toMatchObject({
    status: 401,
  })
  expect(http).toBe(2)
  expect(f.reports.map((report) => report.recordVersion)).toEqual([8])
})

test('vault quota success and failure cannot inherit another account runtime clear floor', async () => {
  for (const status of [200, 429]) {
    const f = await fixture()
    await f.runtime.refresh()
    await updateNativeRuntime(
      f.vaultPaths.runtime,
      f.vaultPaths.storageId,
      (current) => {
        current.accounts[f.primaryRouteId] = {
          binding: {
            kind: 'custody',
            storageId: f.vaultPaths.storageId,
            routeId: f.primaryRouteId,
            credentialId: id,
            accountIdentity: uuid2,
            recordVersion: 7,
          },
          quotaErrorClearedAt: now + 1_000_000,
        }
        return current
      },
    )
    const transport: typeof fetch = Object.assign(
      async () => new Response('{}', { status }),
      { preconnect: fetch.preconnect },
    )
    if (status === 200) await f.runtime.fetchQuota('main', transport)
    else
      await expect(
        f.runtime.fetchQuota('main', transport),
      ).rejects.toMatchObject({ status: 429 })
    await f.runtime.drainQuotaPublications()
    const state = await readNativeRuntime(
      f.vaultPaths.runtime,
      f.vaultPaths.storageId,
    )
    const entry =
      state.status === 'ready'
        ? state.state.accounts[f.primaryRouteId]
        : undefined
    if (status === 200) expect(entry?.quotaErrorClearedAt).toBe(now)
    else expect(entry?.lastQuotaRefreshError?.checkedAt).toBe(now)
  }
})

/**
 * Capture the INFO records native runtimes emit on the `commands` channel,
 * starting from the info level, and restore the previous level and sink after
 * the test. Bun runs tests with NODE_ENV=test, under which the logger
 * delivers records only to this sink and writes no log file.
 */
function captureCommandLogs() {
  expect(process.env.NODE_ENV).toBe('test')
  const previousLevel = getLogLevel()
  const records: LogTestRecord[] = []
  setLogLevel('info')
  __setLogTestSink((record) => {
    if (record.channel === 'commands') records.push(record)
  })
  deferCleanup(() => {
    __setLogTestSink(null)
    setLogLevel(previousLevel)
  })
  return {
    /** Message and payload of each record captured since the previous call. */
    take() {
      const taken = records.map(({ message, payload }) => ({
        message,
        payload,
      }))
      records.length = 0
      return taken
    },
  }
}

/** A native account runtime over the fixture's pool and vault roster. */
function accountRuntime(f: Awaited<ReturnType<typeof fixture>>) {
  const runtime = createNativeAccountRuntime({
    paths: f.paths,
    host: 'opencode',
    vault: f.options,
  })
  deferCleanup(async () => {
    await runtime.drainQuotaPublications()
    runtime.close()
  })
  return runtime
}

test('vault setEnabled reports whether the route flag changed, judged on the roster under its lock', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  const row = async () => (await readVaultRoster(f.vaultPaths.roster))?.rows[0]

  expect(await f.runtime.setEnabled('main', false)).toBe(true)
  expect(await f.runtime.setEnabled('main', false)).toBe(false)
  expect((await row())?.enabled).toBe(false)
  expect((await readVaultRoster(f.vaultPaths.roster))?.declined).toEqual([
    { credentialId: id, accountIdentity: uuid },
  ])

  expect(await f.runtime.setEnabled('main', true)).toBe(true)
  expect(await f.runtime.setEnabled('main', true)).toBe(false)
  expect((await row())?.enabled).toBe(true)
  expect((await readVaultRoster(f.vaultPaths.roster))?.declined).toEqual([])

  await expect(
    f.runtime.setEnabled('missing-route', false),
  ).rejects.toMatchObject({ code: 'route-unavailable' })
})

test('two native runtimes disabling the same vault account log one change, judged under the roster lock', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  const a = accountRuntime(f)
  const b = accountRuntime(f)
  const logs = captureCommandLogs()

  // Two operations disable the same account. The first reads it enabled; the
  // second completes the decline before the first writes, so the first
  // changes no enabled flag.
  const read = a.read.bind(a)
  let interleaved = false
  const readSpy = spyOn(a, 'read').mockImplementation(async () => {
    const snapshot = await read()
    if (!interleaved) {
      interleaved = true
      expect(snapshot.accounts.find((row) => row.id === 'main')?.enabled).toBe(
        true,
      )
      await b.setEnabled('main', false)
    }
    return snapshot
  })
  deferCleanup(() => readSpy.mockRestore())
  await a.setEnabled('main', false)
  readSpy.mockRestore()
  expect(interleaved).toBe(true)
  expect(logs.take()).toEqual([
    {
      message: 'account disabled',
      payload: expect.objectContaining({ id: 'main', enabled: false }),
    },
  ])

  // Explicit enable/disable changes only this plugin's use of the vault account.
  // Removing credentials is not a substitute for declining their use.
  await a.setEnabled('main', true)
  await expect(a.remove('main')).rejects.toMatchObject({
    code: 'route-unavailable',
  })
  await a.setEnabled('main', false)
  await a.setEnabled('main', false)
  expect(logs.take()).toEqual([
    {
      message: 'account enabled',
      payload: expect.objectContaining({ id: 'main', enabled: true }),
    },
    {
      message: 'account disabled',
      payload: expect.objectContaining({ id: 'main', enabled: false }),
    },
  ])
})

test('vault account reorder refuses without changing roster, settings, or local state', async () => {
  const f = await fixture()
  f.rows([
    listed,
    { ...listed, id: 'oauth:anthropic:work', accountId: uuid2 },
    {
      ...listed,
      id: 'oauth:anthropic:personal',
      accountId: '33333333-2222-4333-8444-555555555555',
    },
  ])
  await f.runtime.refresh()
  const a = accountRuntime(f)
  const fallbacks = async () =>
    (await a.read()).accounts
      .filter((row) => row.id !== 'main')
      .map((row) => row.id)
  const [first, second] = await fallbacks()
  if (!first || !second) throw new Error('Missing fixture fallback routes')
  const logs = captureCommandLogs()

  const files = [
    f.vaultPaths.roster,
    f.vaultPaths.config,
    f.paths.config,
    f.paths.state,
    f.paths.journal,
  ]
  const readBytes = async (path: string) =>
    readFile(path).catch((error: unknown) => {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      )
        return undefined
      throw error
    })
  const before = await Promise.all(files.map(readBytes))
  await expect(a.reorder([second, first], second)).rejects.toMatchObject({
    code: 'route-unavailable',
  })
  expect(await fallbacks()).toEqual([first, second])
  await expect(a.reorder([first, second], first)).rejects.toMatchObject({
    code: 'route-unavailable',
  })
  expect(await Promise.all(files.map(readBytes))).toEqual(before)
  expect(logs.take()).toEqual([])
})

test('vault profile I/O failure rechecks non-secret provenance without another GET', async () => {
  const f = await fixture()
  const initial = await f.runtime.authorize('main')
  expect(await f.runtime.publish(initial, { lastUsed: now })).toBe(true)
  const before = await readFile(f.vaultPaths.runtime)
  const originalRename = filesystem.rename
  let failedWrites = 0
  const writer = spyOn(filesystem, 'rename').mockImplementation(
    async (from, to) => {
      if (to === f.vaultPaths.runtime) {
        failedWrites++
        throw Object.assign(
          new Error('Synthetic vault profile rename failure'),
          { code: 'EIO' },
        )
      }
      await originalRename(from, to)
    },
  )
  deferCleanup(() => writer.mockRestore())
  const transport = Object.assign(
    async () =>
      Response.json({
        organization: {
          organization_type: 'claude_max',
          rate_limit_tier: 'default_claude_max_20x',
        },
      }),
    { preconnect() {} },
  )
  const result = await f.runtime.fetchProfileForDisplay('main', transport)
  expect(await result.persisted).toBe('failed')
  expect(failedWrites).toBe(1)
  expect(await readFile(f.vaultPaths.runtime)).toEqual(before)
  const gets = f.counts.gets
  expect(await result.isCurrent()).toBe(true)
  expect(f.counts.gets).toBe(gets)
  writer.mockRestore()
  f.version(8)
  const peer = createNativeVaultRuntime(f.options)
  deferCleanup(() => peer.close())
  const successor = await peer.authorize('main')
  expect(await peer.publish(successor, { lastUsed: now + 1 })).toBe(true)
  const successorGets = f.counts.gets
  expect(await result.isCurrent()).toBe(false)
  expect(f.counts.gets).toBe(successorGets)
})

test('disabled vault route cannot validate a fetched profile for display', async () => {
  const f = await fixture()
  const transport = Object.assign(
    async () => {
      await f.runtime.setEnabled('main', false)
      return Response.json({
        organization: {
          organization_type: 'claude_max',
          rate_limit_tier: 'default_claude_max_20x',
        },
      })
    },
    { preconnect() {} },
  )
  const result = await f.runtime.fetchProfileForDisplay('main', transport)
  expect(await result.isCurrent()).toBe(false)
})

test('a newer vault receipt refuses stale profile publication and display', async () => {
  const f = await fixture()
  const transport = Object.assign(
    async () => {
      f.version(8)
      await f.runtime.authorize('main')
      return Response.json({
        organization: {
          organization_type: 'claude_max',
          rate_limit_tier: 'default_claude_max_20x',
        },
      })
    },
    { preconnect() {} },
  )
  const result = await f.runtime.fetchProfileForDisplay('main', transport)
  expect(await result.persisted).toBe('refused')
  expect(await result.isCurrent()).toBe(false)
})

async function preservedLocalFiles(f: Awaited<ReturnType<typeof fixture>>) {
  const files = [
    f.paths.legacyConfig,
    f.paths.legacyState,
    f.paths.config,
    f.paths.state,
    f.paths.runtime,
    f.paths.journal,
    f.paths.roster,
  ]
  for (const file of files)
    await writeFile(file, 'synthetic-unreadable-local-state', { mode: 0o600 })
  const before = await Promise.all(files.map((file) => readFile(file)))
  return async () =>
    expect(await Promise.all(files.map((file) => readFile(file)))).toEqual(
      before,
    )
}

test('approved vault recovery discovers its own main without reading local credentials or migration authority', async () => {
  const f = await fixture()
  const unchanged = await preservedLocalFiles(f)
  await f.store.updateSettings((settings) => {
    delete settings.mainAccountId
    delete settings.claustrum
  })
  const facade = accountRuntime(f)
  await facade.vault.refresh()
  const snapshot = await facade.read()
  expect(snapshot.mode).toBe('claustrum')
  expect(snapshot.routingPath).toBe(f.vaultPaths.routing)
  expect(snapshot.accounts).toHaveLength(1)
  expect(snapshot.accounts[0]).toMatchObject({
    id: 'main',
    source: 'vault',
    accountIdentity: uuid,
  })
  const saved = await f.store.readSettings()
  if (saved.status !== 'ready') throw new Error('Vault settings are missing')
  expect(saved.settings.mainAccountId).toBe(f.primaryRouteId)
  expect(saved.settings.claustrum).toEqual({
    primaryAccount: { credentialId: id, accountId: uuid },
  })
  expect(f.counts.gets).toBe(0)
  await unchanged()
})

test('vault-only settings, relay and account controls preserve every local file', async () => {
  const f = await fixture()
  const unchanged = await preservedLocalFiles(f)
  const facade = accountRuntime(f)
  await facade.vault.refresh()
  await facade.updateSettings((settings) => {
    settings.routing = { mode: 'fallback-first' }
  })
  await facade.updateRelay({
    enabled: true,
    url: 'https://relay.example.invalid',
    token: 'synthetic-private-relay',
    transport: 'http',
  })
  expect(await facade.getRelayConfig()).toMatchObject({
    enabled: true,
    token: 'synthetic-private-relay',
  })
  const receipt = await facade.authorizeVault('main')
  expect(
    await facade.vault.publish(receipt, {
      lastQuotaRefreshError: {
        message: 'synthetic quota failure',
        checkedAt: now,
        accountIdentity: uuid,
      },
    }),
  ).toBe(true)
  expect(await facade.resetBackoff('main', receipt, 'quota')).toBe(true)
  await facade.setEnabled('main', false)
  expect((await facade.read()).accounts[0]?.enabled).toBe(false)
  await facade.setEnabled('main', true)
  expect((await facade.read()).accounts[0]?.enabled).toBe(true)
  const saved = await f.store.readSettings()
  if (saved.status !== 'ready') throw new Error('Vault settings are missing')
  expect(saved.settings.routing).toEqual({ mode: 'fallback-first' })
  expect(JSON.stringify(saved.settings)).not.toContain(
    'synthetic-private-relay',
  )
  const metadata = await readNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
  )
  if (metadata.status !== 'ready') throw new Error('Vault metadata is missing')
  expect(metadata.state.relay?.token).toBe('synthetic-private-relay')
  expect(
    metadata.state.accounts[f.primaryRouteId]?.lastQuotaRefreshError,
  ).toBeUndefined()
  await unchanged()
})

test('stale local account actions refuse in vault mode before reading or writing the local pool', async () => {
  const f = await fixture()
  const unchanged = await preservedLocalFiles(f)
  const facade = accountRuntime(f)
  await expect(
    facade.addApi({
      routeId: 'stale',
      apiKey: 'synthetic-private-key',
      baseURL: 'https://api.example.invalid',
    }),
  ).rejects.toMatchObject({ code: 'route-unavailable' })
  await expect(facade.remove('stale')).rejects.toMatchObject({
    code: 'route-unavailable',
  })
  await expect(facade.reorder(['stale'])).rejects.toMatchObject({
    code: 'route-unavailable',
  })
  await expect(facade.captureLocalSubject('main')).rejects.toMatchObject({
    code: 'route-unavailable',
  })
  await expect(
    facade.loginOAuth({
      routeId: 'stale',
      credential: {
        access: 'sk-ant-oat01-synthetic-local',
        refresh: 'synthetic-local-refresh',
        expires: now + 3_600_000,
      },
    }),
  ).rejects.toMatchObject({ code: 'route-unavailable' })
  expect(f.counts.gets).toBe(0)
  await unchanged()
})

test('replacing the verified vault default re-pins a new account without quota or Prime inheritance', async () => {
  const f = await fixture()
  const unchanged = await preservedLocalFiles(f)
  const facade = accountRuntime(f)
  await facade.vault.refresh()
  const old = await facade.authorizeVault('main')
  expect(
    await facade.vault.publish(old, {
      quota: {
        accountIdentity: uuid,
        checkedAt: now,
        five_hour: { usedPercent: 99, remainingPercent: 1, checkedAt: now },
      },
    }),
  ).toBe(true)
  const oldLineage = await facade.getOrCreateAuthLineage('main', old)
  expect(oldLineage).toMatch(/^[a-f0-9-]{36}$/)
  expect(
    await facade.incrementPrimeUsage('main', old, { inputTokens: 2 }),
  ).toBe(true)
  f.rows([{ ...listed, accountId: uuid2 }])
  await facade.vault.refresh()
  const snapshot = await facade.read()
  const main = snapshot.accounts.find((row) => row.id === 'main')
  expect(main?.accountIdentity).toBe(uuid2)
  expect(main?.quota).toBeUndefined()
  expect(main?.prime).toBeUndefined()
  expect(snapshot.settings.mainAccountId).not.toBe(f.primaryRouteId)
  expect(await facade.vault.publish(old, { lastUsed: now })).toBe(false)
  const current = await facade.authorizeVault('main')
  expect(current.accountIdentity).toBe(uuid2)
  expect(await facade.getOrCreateAuthLineage('main', current)).not.toBe(
    oldLineage,
  )
  await unchanged()
})

test('approved enrollment missing its token refuses vault credentials and never opens local recovery files', async () => {
  const f = await fixture()
  const unchanged = await preservedLocalFiles(f)
  const enrollment = getHostClaustrumEnrollmentPaths('opencode', f.env)
  await writeFile(
    enrollment.statePath,
    JSON.stringify({
      version: 1,
      phase: 'approved',
      proposedName: 'anthropic-auth-opencode',
      tokenGeneration: 1,
      updatedAt: now,
    }),
    { mode: 0o600 },
  )
  await rm(enrollment.tokenPath)
  const facade = createNativeAccountRuntime({
    paths: f.paths,
    host: 'opencode',
    vault: { ...f.options, readToken: undefined },
  })
  deferCleanup(() => facade.close())
  expect((await facade.read()).mode).toBe('claustrum')
  await expect(facade.authorizeVault('main')).rejects.toBeInstanceOf(Error)
  expect(f.counts.gets).toBe(0)
  await unchanged()
})

test('unverified default discovery removes main admission without inheriting a local account identity', async () => {
  const f = await fixture()
  const unchanged = await preservedLocalFiles(f)
  const facade = accountRuntime(f)
  await facade.vault.refresh()
  f.rows([{ ...listed, accountId: undefined }])
  await facade.vault.refresh()
  const snapshot = await facade.read()
  expect(snapshot.mode).toBe('claustrum')
  expect(snapshot.accounts.find((row) => row.id === 'main')).toBeUndefined()
  await expect(facade.authorizeVault('main')).rejects.toMatchObject({
    code: 'route-unavailable',
  })
  expect(f.counts.gets).toBe(0)
  await unchanged()
})

test('a vault default that needs sign-in keeps its main pin and one row', async () => {
  const f = await fixture()
  const facade = accountRuntime(f)
  await facade.vault.refresh()
  f.rows([{ ...listed, state: 'needs_reauth', recordVersion: 8 }])
  await facade.vault.refresh()
  const snapshot = await facade.read()
  // An expired sign-in is still the same verified default account: it stays
  // the one `main` row instead of reappearing as a separate vault fallback.
  const rows = snapshot.accounts.filter((row) => row.credentialId === id)
  expect(rows.map((row) => ({ id: row.id, state: row.state }))).toEqual([
    { id: 'main', state: 'needs_reauth' },
  ])
  expect(snapshot.settings.mainAccountId).toBe(f.primaryRouteId)
  await expect(facade.authorizeVault('main')).rejects.toBeInstanceOf(
    NativeCustodyError,
  )
  expect(f.counts.gets).toBe(0)
})

test('offline setup inventory populates only vault files and cannot replace per-send scoped authorization', async () => {
  const f = await fixture()
  const unchanged = await preservedLocalFiles(f)
  let discoveries = 0
  const runtime = createNativeVaultRuntime({
    ...f.options,
    discover: async () => {
      discoveries++
      return {
        view: 'offline-verified-inventory',
        credentials: [
          {
            credentialId: id,
            credentialType: 'oauth',
            accountIdentity: uuid,
            state: 'active',
          },
        ],
        skipped: [],
      }
    },
  })
  deferCleanup(async () => {
    await runtime.drainQuotaPublications()
    runtime.close()
  })
  await runtime.refresh()
  expect(discoveries).toBe(1)
  expect(f.counts.connects).toBe(0)
  expect(f.counts.gets).toBe(0)
  const receipt = await runtime.authorize('main')
  expect(receipt.accountIdentity).toBe(uuid)
  expect(f.counts.connects).toBe(1)
  expect(f.counts.gets).toBe(1)
  await unchanged()
})

for (const change of ['mode', 'subject'] as const) {
  test(`vault ${change} lost during quota spacing drops the attempt without a GET, spacing stamp or 401 report`, async () => {
    const f = await fixture()
    await f.runtime.refresh()
    let gets = 0
    let dispatches = 0
    let entered!: () => void
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    const transport: typeof fetch = Object.assign(
      async () => {
        gets++
        return Response.json({
          five_hour: { utilization: 4 },
          seven_day: { utilization: 13 },
        })
      },
      { preconnect: fetch.preconnect },
    )
    const manager = new QuotaManager({
      storage: null,
      fetchQuotaSnapshot: (_request, dispatch) =>
        f.runtime.fetchQuota(
          'main',
          transport,
          undefined,
          (send, revalidate) => {
            dispatches++
            if (dispatches === 2) entered()
            return dispatch(send, revalidate)
          },
        ),
    })
    deferCleanup(() => manager.close())
    await manager.refreshMainWithMetadata(uuid, '')
    const firstStamp: unknown = Object.getOwnPropertyDescriptor(
      manager,
      'lastApiCallAt',
    )?.value
    expect(typeof firstStamp).toBe('number')
    const pending = manager.refreshMainWithMetadata(uuid, '').then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    await waiting
    if (change === 'mode')
      await rm(f.env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE)
    else await f.runtime.setEnabled('main', false)
    const result = await pending
    expect(result.ok).toBe(false)
    if (result.ok)
      throw new Error('An unavailable vault quota attempt was admitted')
    expect(result.error).toMatchObject({
      code: change === 'mode' ? 'route-unavailable' : 'identity-changed',
    })
    expect(gets).toBe(1)
    expect(f.counts.gets).toBe(2)
    expect(f.reports).toEqual([])
    expect(
      Object.getOwnPropertyDescriptor(manager, 'lastApiCallAt')?.value,
    ).toBe(firstStamp)
  })
}

test('vault poll does not prove exhaustion from a saved header zero', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  const receipt = await f.runtime.authorize('main')
  expect(
    await f.runtime.publish(receipt, {
      quota: {
        accountIdentity: uuid,
        source: 'headers',
        checkedAt: now - 1,
        seven_day: {
          usedPercent: 100,
          remainingPercent: 0,
          checkedAt: now - 1,
        },
      },
    }),
  ).toBe(true)
  const native = accountRuntime(f)
  const replies: Array<number | undefined> = []
  const view = await native.fetchQuota(
    'main',
    Object.assign(
      async () => Response.json({ five_hour: { utilization: 50 } }),
      { preconnect: fetch.preconnect },
    ),
    undefined,
    undefined,
    undefined,
    (reply) => replies.push(reply.seven_day?.remainingPercent),
  )
  expect(view.five_hour?.remainingPercent).toBe(50)
  expect(view.seven_day?.remainingPercent).toBe(0)
  expect(native.quotaObservations.get('main')?.generalExhausted).toBe(false)
  expect(replies).toEqual([undefined])
})

test('vault poll returns and native views use its reading before runtime sync while drain waits', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  const native = accountRuntime(f)
  const held = gate()
  const arrived = gate()
  const realOpen = filesystem.open
  let intercepted = false
  const openSpy = spyOn(filesystem, 'open').mockImplementation(
    async (path, flags, mode) => {
      const file = await realOpen(path, flags, mode)
      if (String(path).startsWith(`${f.vaultPaths.runtime}.native-runtime.`)) {
        const sync = file.sync.bind(file)
        file.sync = async () => {
          if (!intercepted) {
            intercepted = true
            arrived.open()
            await held.wait
          }
          return sync()
        }
      }
      return file
    },
  )
  deferCleanup(() => openSpy.mockRestore())
  const polled = await native.fetchQuota(
    'main',
    Object.assign(
      async () =>
        Response.json({
          five_hour: {
            utilization: 98,
            resets_at: new Date(now + 3_600_000).toISOString(),
          },
          seven_day: { utilization: 100 },
        }),
      { preconnect: fetch.preconnect },
    ),
  )
  await arrived.wait
  expect(native.quotaObservations.get('main')?.generalExhausted).toBe(true)
  expect(polled.five_hour?.remainingPercent).toBe(2)
  expect(
    (await native.read()).accounts.find((row) => row.id === 'main')?.quota
      ?.five_hour?.remainingPercent,
  ).toBe(2)
  let drained = false
  const draining = native.drainQuotaPublications().then(() => {
    drained = true
  })
  trackDetached(draining)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(drained).toBe(false)
  held.open()
  await draining
  expect(drained).toBe(true)
  const durable = await readNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
  )
  expect(
    durable.status === 'ready' &&
      durable.state.accounts[f.primaryRouteId]?.quota?.anthropic,
  ).toMatchObject({ remainingPercent: { five_hour: 2 } })
})

test('vault outage serves the last validated receipt without local fallback', async () => {
  const f = await fixture()
  await f.runtime.refresh()
  const first = await f.runtime.authorize('main')
  f.failure(
    Object.assign(new Error('synthetic outage'), { code: 'ECONNREFUSED' }),
  )
  const pending = f.runtime.authorize('main')
  await expect(pending).resolves.toMatchObject({ fromKeptReceipt: true })
  const kept = await pending
  expect(kept).toMatchObject({
    fromKeptReceipt: true,
    credentialId: first.credentialId,
    assertedAccountIdentity: first.assertedAccountIdentity,
    recordVersion: first.recordVersion,
    expiresAtMs: first.expiresAtMs,
  })
  expect(kept.accessToken).toBe(first.accessToken)
  expect(f.counts.gets).toBe(2)
  expect(JSON.stringify(kept)).not.toContain(first.accessToken)
})

test('direct vault logs one notice per outage and recovers through the idle probe', async () => {
  const f = await fixture(true)
  const previousLevel = getLogLevel()
  const records: LogTestRecord[] = []
  const recoveries = [gate(), gate()]
  let recoveryCount = 0
  setLogLevel('info')
  __setLogTestSink((record) => {
    if (record.channel !== 'claustrum') return
    records.push(record)
    if (record.level === 'info') recoveries[recoveryCount++]?.open()
  })
  deferCleanup(() => {
    __setLogTestSink(null)
    setLogLevel(previousLevel)
  })
  const outage: LogTestRecord = {
    level: 'warn',
    channel: 'claustrum',
    message: 'vault unreachable; Claude requests fail until it answers',
    payload: { class: 'vault-unreachable' },
  }
  const recovery: LogTestRecord = {
    level: 'info',
    channel: 'claustrum',
    message: 'vault reachable again',
    payload: { downMs: 2_000 },
  }
  const failure = Object.assign(new Error('synthetic private vault detail'), {
    code: 'ECONNREFUSED',
  })
  const listScoped = f.client.listScoped
  let offline = false
  f.client.listScoped = async (...args) => {
    if (offline) throw failure
    return listScoped(...args)
  }

  await f.runtime.refresh()
  await f.runtime.authorize('main')
  const expected: LogTestRecord[] = []
  for (const [episode, recovered] of recoveries.entries()) {
    offline = true
    f.failure(failure)
    for (let send = 0; send < 3; send++) {
      const receipt = await f.runtime.authorize('main')
      expect(receipt.fromKeptReceipt).toBe(true)
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    expected.push(outage)
    expect(records).toEqual(expected)

    offline = false
    f.failure(undefined)
    const listsBeforeProbe = f.counts.lists
    f.runTimer(2_000)
    await recovered.wait
    expected.push(recovery)
    expect(records).toEqual(expected)
    expect(f.counts.lists).toBe(listsBeforeProbe + 1)
    expect(f.counts.gets).toBe(episode + 2)
  }
})

for (const remaining of [59_999, 60_000]) {
  test(`vault kept receipt refuses with ${remaining} ms remaining`, async () => {
    const f = await fixture(true)
    await f.runtime.refresh()
    await f.runtime.authorize('main')
    f.clock(now + 3_600_000 - remaining)
    f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
    await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
      code: 'vault-unreachable',
    })
  })
}

test('vault explicit refusal and unknown failure discard the kept receipt', async () => {
  for (const code of ['grant_denied', 'future_failure', 'closed']) {
    const f = await fixture(true)
    await f.runtime.refresh()
    await f.runtime.authorize('main')
    f.failure(Object.assign(new Error('refused'), { code }))
    await expect(f.runtime.authorize('main')).rejects.toMatchObject({
      code: 'unavailable',
    })
    f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
    await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
      code: 'vault-unreachable',
    })
  }
})

test('vault roster removal forgets a receipt even if the same binding returns', async () => {
  const f = await fixture(true)
  await f.runtime.refresh()
  await f.runtime.authorize('main')
  f.rows([])
  await f.runtime.refresh()
  f.rows([listed])
  await f.runtime.refresh()
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
  await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
    code: 'vault-unreachable',
  })
})

test('vault decline forgets a receipt even if reenabled before the next send', async () => {
  const f = await fixture(true)
  await f.runtime.refresh()
  await f.runtime.authorize('main')
  await f.runtime.setEnabled('main', false)
  await f.runtime.setEnabled('main', true)
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
  await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
    code: 'vault-unreachable',
  })
})

test('vault rebinding forgets a receipt even if the original account returns', async () => {
  const f = await fixture(true)
  await f.runtime.refresh()
  await f.runtime.authorize('main')
  f.rows([{ ...listed, accountId: uuid2 }])
  await f.runtime.refresh()
  f.rows([listed])
  await f.runtime.refresh()
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
  await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
    code: 'vault-unreachable',
  })
})

test('vault kept receipt 401 neither retries nor reports and drops the receipt', async () => {
  const f = await fixture(true)
  await f.runtime.refresh()
  await f.runtime.authorize('main')
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
  const kept = await f.runtime.authorize('main')
  expect(kept.fromKeptReceipt).toBe(true)
  const gets = f.counts.gets
  expect(await f.runtime.prepareRetry(kept)).toEqual({
    retry: false,
    reason: 'reauthorize-failed',
  })
  await f.runtime.reportFailure(kept, 401, 'direct')
  expect(f.counts.gets).toBe(gets)
  expect(f.reports).toHaveLength(0)
  await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
    code: 'vault-unreachable',
  })
})

for (const order of ['prepare then report', 'report then prepare'] as const) {
  test(`late kept v1 401 preserves kept v2 (${order})`, async () => {
    const f = await fixture(true)
    let primitive: ClaustrumScopedCustody | undefined
    const authorize = ClaustrumScopedCustody.prototype.authorize
    const spy = spyOn(
      ClaustrumScopedCustody.prototype,
      'authorize',
    ).mockImplementation(function (this: ClaustrumScopedCustody, ...args) {
      primitive = this
      return authorize.apply(this, args)
    })
    deferCleanup(() => spy.mockRestore())
    await f.runtime.refresh()
    f.version(1)
    expect(await f.runtime.authorize('main')).toMatchObject({
      recordVersion: 1,
    })
    f.failure(new ClaustrumUnreachableError())
    const served = await f.runtime.authorize('main')
    expect(served).toMatchObject({ recordVersion: 1, fromKeptReceipt: true })
    if (!primitive) throw new Error('Missing custody primitive')

    // Install the replacement directly, with no runtime-issued receipt for it.
    primitive.reachable()
    f.failure(undefined)
    f.version(2)
    expect(
      await primitive.authorize({
        credentialId: id,
        accountIdentity: uuid,
        credentialType: 'oauth',
      }),
    ).toMatchObject({ recordVersion: 2 })
    f.failure(new ClaustrumUnreachableError())
    primitive.transportLost()
    const forget = spyOn(primitive, 'forget')
    deferCleanup(() => forget.mockRestore())
    const gets = f.counts.gets
    const result = { retry: false, reason: 'reauthorize-failed' } as const
    if (order === 'report then prepare')
      await f.runtime.reportFailure(served, 401, 'direct')
    expect(await f.runtime.prepareRetry(served)).toEqual(result)
    expect(forget).not.toHaveBeenCalled()
    if (order === 'prepare then report')
      await f.runtime.reportFailure(served, 401, 'direct')
    expect(await f.runtime.prepareRetry(served)).toEqual(result)
    expect(forget).not.toHaveBeenCalled()
    expect(f.counts.gets).toBe(gets)
    expect(f.reports).toEqual([])

    expect(await f.runtime.authorize('main')).toMatchObject({
      recordVersion: 2,
      fromKeptReceipt: true,
    })
    expect(f.counts.gets).toBe(gets)
  })
}

test('late kept v1 401 evicts v1 after a fresh v0 was not kept', async () => {
  const f = await fixture(true)
  let primitive: ClaustrumScopedCustody | undefined
  const authorize = ClaustrumScopedCustody.prototype.authorize
  const spy = spyOn(
    ClaustrumScopedCustody.prototype,
    'authorize',
  ).mockImplementation(function (this: ClaustrumScopedCustody, ...args) {
    primitive = this
    return authorize.apply(this, args)
  })
  deferCleanup(() => spy.mockRestore())
  await f.runtime.refresh()
  f.version(1)
  expect(await f.runtime.authorize('main')).toMatchObject({
    recordVersion: 1,
  })
  f.failure(new ClaustrumUnreachableError())
  const served = await f.runtime.authorize('main')
  expect(served).toMatchObject({ recordVersion: 1, fromKeptReceipt: true })
  if (!primitive) throw new Error('Missing custody primitive')

  // A fresh read of an older version serves its own caller but never replaces
  // the newer kept entry, so the outage below still reuses v1.
  primitive.reachable()
  f.failure(undefined)
  f.version(0)
  expect(
    await primitive.authorize({
      credentialId: id,
      accountIdentity: uuid,
      credentialType: 'oauth',
    }),
  ).toMatchObject({ recordVersion: 0 })
  f.failure(new ClaustrumUnreachableError())
  primitive.transportLost()
  expect(await f.runtime.authorize('main')).toMatchObject({
    recordVersion: 1,
    fromKeptReceipt: true,
  })
  const forget = spyOn(primitive, 'forget')
  deferCleanup(() => forget.mockRestore())
  const gets = f.counts.gets
  const result = { retry: false, reason: 'reauthorize-failed' } as const
  expect(await f.runtime.prepareRetry(served)).toEqual(result)
  await f.runtime.reportFailure(served, 401, 'direct')
  expect(await f.runtime.prepareRetry(served)).toEqual(result)
  // The kept-receipt 401 evicts only the exact served version, exactly once.
  expect(forget).toHaveBeenCalledTimes(1)
  expect(f.counts.gets).toBe(gets)
  expect(f.reports).toEqual([])

  // The rejected v1 is never reused: the next authorization during the ongoing
  // outage fails instead of serving the evicted receipt.
  await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
    code: 'vault-unreachable',
  })
  // After recovery, the next authorization fetches fresh.
  primitive.reachable()
  f.failure(undefined)
  f.version(2)
  const getsBeforeRecovery = f.counts.gets
  expect(await f.runtime.authorize('main')).toMatchObject({
    recordVersion: 2,
  })
  expect(f.counts.gets).toBe(getsBeforeRecovery + 1)
})

for (const failedReport of [false, true]) {
  test(`vault reported fresh 401 cannot be kept after outage (report fails=${failedReport})`, async () => {
    const f = await fixture(true)
    await f.runtime.refresh()
    const served = await f.runtime.authorize('main')
    if (failedReport)
      f.client.reportAuthFailureScoped = async () => {
        throw new Error('report failed')
      }
    await f.runtime.reportFailure(served, 401, 'direct').catch(() => {})
    expect(f.reports).toHaveLength(failedReport ? 0 : 1)
    f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
    await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
      code: 'vault-unreachable',
    })
  })
}

test('fresh vault runtime has no kept receipt after host restart', async () => {
  const f = await fixture(true)
  await f.runtime.refresh()
  await f.runtime.authorize('main')
  f.runtime.close()
  const restarted = createNativeVaultRuntime(f.options)
  deferCleanup(() => restarted.close())
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
  await expect(f.finish(restarted.authorize('main'))).rejects.toMatchObject({
    code: 'vault-unreachable',
  })
})

test('adapter shutdown closed is not a vault outage', async () => {
  const f = await fixture(true)
  await f.runtime.refresh()
  await f.runtime.authorize('main')
  f.failure(new NativeCustodyError('closed'))
  await expect(f.runtime.authorize('main')).rejects.toMatchObject({
    code: 'unavailable',
  })
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNREFUSED' }))
  await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
    code: 'vault-unreachable',
  })
})

test('vault disconnect closes retained custody before reenrollment', async () => {
  const f = await fixture(true)
  await f.runtime.refresh()
  await f.runtime.authorize('main')
  const tokenPath = f.env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE
  const token = await readFile(tokenPath)
  expect(
    await disconnectNativeVaultForHost({ host: 'opencode', env: f.env }),
  ).toBe('disconnected')
  expect(f.counts.closes).toBe(1)
  await writeFile(tokenPath, token, { mode: 0o600 })
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNREFUSED' }))
  await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
    code: 'vault-unreachable',
  })
})

test('roster publication invalidates other live vault runtimes', async () => {
  const f = await fixture(true)
  await f.runtime.refresh()
  await f.runtime.authorize('main')
  const publisher = createNativeVaultRuntime(f.options)
  deferCleanup(() => publisher.close())
  f.rows([])
  await publisher.refresh()
  f.rows([listed])
  await publisher.refresh()
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
  await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
    code: 'vault-unreachable',
  })
})

test('kept receipt retry admission forgets before any later 401 reporting', async () => {
  const f = await fixture(true)
  await f.runtime.refresh()
  await f.runtime.authorize('main')
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
  const kept = await f.runtime.authorize('main')
  expect(await f.runtime.prepareRetry(kept)).toMatchObject({ retry: false })
  expect(f.reports).toHaveLength(0)
  await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
    code: 'vault-unreachable',
  })
})

test('kept receipt retry admission retires the receipt with an aborted signal', async () => {
  const f = await fixture(true)
  await f.runtime.refresh()
  await f.runtime.authorize('main')
  f.failure(new ClaustrumUnreachableError())
  const kept = await f.runtime.authorize('main')
  expect(kept.fromKeptReceipt).toBe(true)
  const gets = f.counts.gets

  const retry = await f.runtime.prepareRetry(kept, AbortSignal.abort())
  expect(retry).toEqual({ retry: false, reason: 'reauthorize-failed' })
  expect(f.counts.gets).toBe(gets)
  expect(f.reports).toHaveLength(0)
  const next = f.finish(f.runtime.authorize('main'))
  await expect(next).rejects.toThrow()
  await expect(next).rejects.toMatchObject({ code: 'vault-unreachable' })
})

test('vault enrollment revocation closes custody and forgets its receipt', async () => {
  const f = await fixture(true)
  await f.runtime.refresh()
  await f.runtime.authorize('main')
  f.failure(
    new ClaustrumCredentialError('enrollment_revoked', 'permanent', 'gone'),
  )
  await expect(f.runtime.authorize('main')).rejects.toMatchObject({
    code: 'unavailable',
  })
  expect(f.counts.closes).toBe(1)
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
  await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
    code: 'vault-unreachable',
  })
})

test('the same vault runtime reads credentials after enrollment replacement', async () => {
  const f = await fixture()
  const runtime = createNativeVaultRuntime({
    ...f.options,
    readToken: undefined,
  })
  deferCleanup(() => runtime.close())
  let validToken = '01'.repeat(32)
  const getScoped = f.client.getScoped
  f.client.getScoped = async (input) => {
    if (input.enrollmentToken !== validToken)
      throw new ClaustrumCredentialError(
        'enrollment_revoked',
        'permanent',
        'gone',
      )
    return getScoped(input)
  }
  await runtime.refresh()
  expect(await runtime.authorize('main')).toMatchObject({
    accessToken: 'synthetic-bearer-7',
  })

  validToken = '02'.repeat(32)
  await expect(runtime.authorize('main')).rejects.toMatchObject({
    code: 'unavailable',
  })
  expect(f.counts.closes).toBe(1)
  await expect(runtime.authorize('main')).rejects.toBeInstanceOf(
    NativeCustodyError,
  )

  await writeFile(
    f.env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE,
    JSON.stringify({ token: validToken, token_generation: 2 }),
    { mode: 0o600 },
  )
  f.version(8)
  const connects = f.counts.connects
  expect(await runtime.authorize('main')).toMatchObject({
    accessToken: 'synthetic-bearer-8',
  })
  expect(f.counts.connects).toBe(connects + 1)
})

test('adapter kept receipt state is nonsecret and clears on forget and close', async () => {
  const f = await fixture()
  const custody = createNativeCustody(f.options)
  deferCleanup(() => custody.close())
  const identity = { credentialId: id, accountIdentity: uuid }
  await custody.authorize(identity)
  expect(custody.keptReceiptState()).toEqual({ active: false, since: null })
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
  await custody.authorize(identity)
  expect(custody.keptReceiptState()).toEqual({ active: true, since: now })
  custody.forget(id)
  expect(custody.keptReceiptState()).toEqual({ active: false, since: null })
  f.failure(undefined)
  await custody.authorize(identity)
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
  await custody.authorize(identity)
  custody.close()
  expect(custody.keptReceiptState()).toEqual({ active: false, since: null })
  await expect(custody.authorize(identity)).rejects.toMatchObject({
    code: 'closed',
  })
})

test('observed roster credential type change forgets the OAuth receipt', async () => {
  const f = await fixture(true)
  await f.runtime.refresh()
  await f.runtime.authorize('main')
  await mutateVaultRoster(f.vaultPaths.roster, (roster) => {
    if (!roster?.rows[0]) throw new Error('Missing roster')
    roster.rows[0].credentialType = 'api_key'
    return { next: roster, result: undefined }
  })
  await f.runtime.read()
  await mutateVaultRoster(f.vaultPaths.roster, (roster) => {
    if (!roster?.rows[0]) throw new Error('Missing roster')
    roster.rows[0].credentialType = 'oauth'
    return { next: roster, result: undefined }
  })
  f.failure(Object.assign(new Error('outage'), { code: 'ECONNRESET' }))
  await expect(f.finish(f.runtime.authorize('main'))).rejects.toMatchObject({
    code: 'vault-unreachable',
  })
})

// Outage mode, as common-auth's scoped custody runs it through our adapter:
// once a vault call is classified unreachable, a send for an account with a
// kept receipt is served from memory without a vault read, and one background
// list_scoped probe (at most one at a time, at most one a second) looks for
// the vault's return. Any vault answer ends outage mode.
const unreachable = () =>
  Object.assign(new Error('synthetic outage'), { code: 'ECONNREFUSED' })

/** Let the settled vault call's continuations run (all microtasks drain before a timer). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

type OutageFixture = Awaited<ReturnType<typeof fixture>>

function outageAccountRuntime(f: OutageFixture, onBackoff: () => void) {
  const runtime = createNativeAccountRuntime({
    paths: f.paths,
    host: 'opencode',
    vault: {
      ...f.options,
      setTimeout: ((fn: () => void, ms = 0) => {
        const timer = f.options.setTimeout!(fn, ms)
        if (ms === 250) onBackoff()
        return timer
      }) as typeof setTimeout,
    },
  })
  deferCleanup(() => runtime.close())
  return runtime
}

const authorizationResult = <T>(pending: Promise<T>) =>
  pending.then(
    (receipt) => ({ receipt }),
    (error: unknown) => ({
      code: error instanceof NativeCustodyError ? error.code : String(error),
    }),
  )

for (const snapshot of ['absent', 'v1'] as const) {
  test(`a timed-out ${snapshot} custody snapshot cannot forget v2`, async () => {
    const f = await fixture(true)
    const cold = gate()
    const runtime = outageAccountRuntime(f, cold.open)
    await runtime.vault.refresh()
    if (snapshot === 'v1') {
      f.version(1)
      expect((await runtime.authorizeVault('main')).recordVersion).toBe(1)
    }
    f.version(2)
    const entered = gate()
    const release = gate()
    const get = f.client.getScoped
    let gets = 0
    f.client.getScoped = async (input) => {
      if (++gets === 1) {
        entered.open()
        await release.wait
        throw new ClaustrumUnreachableError()
      }
      if (gets === 2) return get(input)
      throw new ClaustrumUnreachableError()
    }
    f.client.listScoped = async () => {
      throw new ClaustrumUnreachableError()
    }

    const stale = authorizationResult(runtime.authorizeVault('main'))
    await entered.wait
    f.clock(now + 100)
    const v2 = await runtime.authorizeVault('main')
    expect(v2.recordVersion).toBe(2)
    expect(v2.fromKeptReceipt).toBeUndefined()

    const publishGate = gate()
    const usage = createNativeUsagePublisher('timeout-snapshot')
    const publication = publishGate.wait.then(() =>
      runtime.vault.publish(v2, { lastUsed: now + 100 }),
    )
    usage.observe(publication)
    expect(usage.hasPending()).toBe(true)

    f.runTimer(9_900)
    expect(await stale).toEqual({ code: 'vault-unreachable' })
    release.open()
    publishGate.open()
    await usage.drain()
    expect(await publication).toBe(true)
    const written = await readNativeRuntime(
      f.vaultPaths.runtime,
      f.vaultPaths.storageId,
    )
    expect(written.status).toBe('ready')
    if (written.status !== 'ready') throw new Error('Missing published binding')
    expect(written.state.accounts[f.primaryRouteId]).toMatchObject({
      lastUsed: now + 100,
      binding: { recordVersion: 2 },
    })

    const next = authorizationResult(runtime.authorizeVault('main'))
    if (
      await Promise.race([cold.wait.then(() => true), next.then(() => false)])
    )
      f.runTimer(10_000)
    expect(gets).toBe(3)
    expect(await next).toMatchObject({
      receipt: { recordVersion: 2, fromKeptReceipt: true },
    })
  })
}

test('a second custody outage owns its one attempt despite the first deadline', async () => {
  const f = await fixture(true)
  const records: LogTestRecord[] = []
  const previousLevel = getLogLevel()
  setLogLevel('info')
  __setLogTestSink((record) => {
    if (record.channel === 'claustrum') records.push(record)
  })
  deferCleanup(() => {
    __setLogTestSink(null)
    setLogLevel(previousLevel)
  })
  const loss: LogTestRecord = {
    level: 'warn',
    channel: 'claustrum',
    message: 'vault unreachable; Claude requests fail until it answers',
    payload: { class: 'vault-unreachable' },
  }
  const recovery = (downMs: number): LogTestRecord => ({
    level: 'info',
    channel: 'claustrum',
    message: 'vault reachable again',
    payload: { downMs },
  })
  const firstBackoff = gate()
  const secondBackoff = gate()
  const extraBackoff = gate()
  const backoffs = [firstBackoff, secondBackoff, extraBackoff]
  const runtime = outageAccountRuntime(f, () => backoffs.shift()?.open())
  await runtime.vault.refresh()
  const firstRead = gate()
  const releaseFirst = gate()
  const secondRead = gate()
  const releaseSecond = gate()
  const recovered = gate()
  const list = f.client.listScoped
  const get = f.client.getScoped
  let gets = 0
  let idleLists = 0
  f.version(2)
  f.client.listScoped = async (token) => {
    if (++idleLists !== 1) throw new ClaustrumUnreachableError()
    const result = await list(token)
    recovered.open()
    return result
  }
  f.client.getScoped = async (input) => {
    switch (++gets) {
      case 2:
        firstRead.open()
        await releaseFirst.wait
        throw new ClaustrumUnreachableError()
      case 4:
        secondRead.open()
        await releaseSecond.wait
        return get(input)
      default:
        throw new ClaustrumUnreachableError()
    }
  }

  const first = authorizationResult(runtime.authorizeVault('main'))
  expect(
    await Promise.race([firstBackoff.wait.then(() => 'backoff'), first]),
  ).toBe('backoff')
  f.runTimer(250)
  expect(await Promise.race([firstRead.wait.then(() => 'read'), first])).toBe(
    'read',
  )
  f.runTimer(1_750)
  await recovered.wait
  await settle()

  const second = authorizationResult(runtime.authorizeVault('main'))
  const scheduled = await Promise.race([
    secondBackoff.wait.then(() => true),
    second.then(() => false),
  ])
  if (scheduled) {
    f.runTimer(250)
    expect(
      await Promise.race([secondRead.wait.then(() => 'read'), second]),
    ).toBe('read')
  }
  f.runTimer(scheduled ? 7_750 : 8_000)
  expect(await first).toEqual({ code: 'vault-unreachable' })
  releaseFirst.open()
  expect(scheduled).toBe(true)

  const controller = new AbortController()
  const follower = authorizationResult(
    runtime.authorizeVault('main', controller.signal),
  )
  const followerResult = await Promise.race([
    extraBackoff.wait.then(() => 'backoff'),
    follower,
  ])
  if (followerResult === 'backoff') controller.abort()
  releaseSecond.open()
  expect(await second).toMatchObject({ receipt: { recordVersion: 2 } })
  expect(followerResult).toEqual({ code: 'vault-unreachable' })
  expect(gets).toBe(4)
  await new Promise<void>((resolve) => setImmediate(resolve))
  // The old request's deadline falls during the second outage. It must not
  // warn again or change that outage's original timestamp.
  expect(records).toEqual([loss, recovery(2_000), loss, recovery(8_000)])
})

test('during a vault outage a second request serves the kept receipt without a vault read', async () => {
  const f = await fixture()
  const records: LogTestRecord[] = []
  const previousLevel = getLogLevel()
  setLogLevel('debug')
  __setLogTestSink((record) => {
    if (record.channel === 'claustrum') records.push(record)
  })
  deferCleanup(() => {
    __setLogTestSink(null)
    setLogLevel(previousLevel)
  })
  f.rows([listed, { ...listed, id: 'private-skipped-record', accountId: '' }])
  await f.runtime.refresh()
  f.rows([listed])
  const first = await f.runtime.authorize('main')
  f.failure(unreachable())
  // Hold the background probe's listing open, so the sends below can be seen
  // to complete without waiting for it.
  const probeEntered = gate()
  const probeRelease = gate()
  const probeAnswered = gate()
  const listScoped = f.client.listScoped
  f.client.listScoped = async (token) => {
    const answer = await listScoped(token)
    probeEntered.open()
    await probeRelease.wait
    probeAnswered.open()
    return answer
  }
  // The send that finds the vault unreachable asks it once, then serves the kept receipt.
  const discovered = await f.runtime.authorize('main')
  expect(discovered.fromKeptReceipt).toBe(true)
  expect(f.counts.gets).toBe(2)
  const lists = f.counts.lists

  const second = await f.runtime.authorize('main')
  expect(second).toMatchObject({
    fromKeptReceipt: true,
    credentialId: first.credentialId,
    recordVersion: first.recordVersion,
  })
  expect(second.accessToken).toBe(first.accessToken)
  expect(f.counts.gets).toBe(2)
  // Serving `second` started one probe, which is still held: the send did
  // not wait for it.
  await probeEntered.wait
  expect(f.counts.lists).toBe(lists + 1)

  // While that probe runs (and within a second of it) no other probe starts.
  const third = await f.runtime.authorize('main')
  expect(third.fromKeptReceipt).toBe(true)
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(f.counts.gets).toBe(2)
  expect(f.counts.lists).toBe(lists + 1)
  const beforeRecovery: LogTestRecord[] = [
    {
      level: 'warn',
      channel: 'claustrum',
      message: 'Native custody inventory record skipped',
      payload: undefined,
    },
    {
      level: 'warn',
      channel: 'claustrum',
      message: 'vault unreachable; Claude requests fail until it answers',
      payload: { class: 'vault-unreachable' },
    },
  ]
  expect(records).toEqual(beforeRecovery)
  f.clock(now + 4_500)
  probeRelease.open()
  await probeAnswered.wait
  await settle()
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(f.counts.lists).toBe(lists + 1)
  expect(records).toEqual([
    ...beforeRecovery,
    {
      level: 'info',
      channel: 'claustrum',
      message: 'vault reachable again',
      payload: { downMs: 4_500 },
    },
  ])
})

test('our own closed refusal is not a vault outage, so another account still reads the vault', async () => {
  const f = await fixture()
  const work = { ...listed, id: 'oauth:anthropic:work', accountId: uuid2 }
  f.rows([listed, work])
  const custody = createNativeCustody(f.options)
  deferCleanup(() => custody.close())
  const main = { credentialId: id, accountIdentity: uuid }
  const other = { credentialId: work.id, accountIdentity: uuid2 }
  await custody.authorize(main)
  await custody.authorize(other)
  expect(f.counts.gets).toBe(2)

  // An outage would serve main's kept receipt here. A closed refusal is an
  // answer: the send fails (common-auth reports any non-vault error as
  // `unavailable`) and main's receipt is dropped.
  f.failure(new NativeCustodyError('closed'))
  await expect(custody.authorize(main)).rejects.toMatchObject({
    code: 'unavailable',
  })
  expect(custody.keptReceiptState()).toEqual({ active: false, since: null })
  await settle()
  const lists = f.counts.lists

  // Outside outage mode the other account's kept receipt is not served: its
  // next send asks the vault again, and no probe was started.
  f.failure(undefined)
  const fresh = await custody.authorize(other)
  expect(fresh.fromKeptReceipt).toBeUndefined()
  expect(f.counts.gets).toBe(4)
  await settle()
  expect(f.counts.lists).toBe(lists)
})

test("a recovered vault ends outage mode at the next send's probe, and the send after reads it fresh", async () => {
  const f = await fixture()
  const custody = createNativeCustody(f.options)
  deferCleanup(() => custody.close())
  const identity = { credentialId: id, accountIdentity: uuid }
  const answered = gate()
  let down = false
  const listScoped = f.client.listScoped
  f.client.listScoped = async (token) => {
    if (down) throw unreachable()
    const result = await listScoped(token)
    answered.open()
    return result
  }
  await custody.authorize(identity)
  f.failure(unreachable())
  down = true
  expect((await custody.authorize(identity)).fromKeptReceipt).toBe(true)
  expect(custody.keptReceiptState()).toEqual({ active: true, since: now })
  expect(f.counts.gets).toBe(2)

  // The vault is back. The next send still serves the kept receipt at once,
  // and its probe gets the vault's answer, which ends outage mode.
  f.failure(undefined)
  down = false
  const kept = await custody.authorize(identity)
  expect(kept.fromKeptReceipt).toBe(true)
  expect(f.counts.gets).toBe(2)
  await answered.wait
  await settle()
  expect(custody.keptReceiptState()).toEqual({ active: false, since: null })

  const fresh = await custody.authorize(identity)
  expect(fresh.fromKeptReceipt).toBeUndefined()
  expect(f.counts.gets).toBe(3)
})

test('closing the runtime stops the outage probe and leaves no pending timer', async () => {
  const f = await fixture()
  // Common-auth's custody keeps the global timer functions it finds when it
  // is constructed, so record them only while the runtime (and with it the
  // custody) is being created. Everything else keeps the real timers.
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  type TimerHandle = Parameters<typeof clearTimeout>[0] & {
    hasRef(): boolean
  }
  const timers: {
    handle: TimerHandle
    ms: number | undefined
    cleared: boolean
  }[] = []
  globalThis.setTimeout = ((
    handler: () => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    const handle = realSetTimeout(handler, ms, ...args) as TimerHandle
    timers.push({ handle, ms, cleared: false })
    return handle
  }) as unknown as typeof setTimeout
  globalThis.clearTimeout = ((handle: TimerHandle) => {
    for (const timer of timers)
      if (timer.handle === handle) timer.cleared = true
    realClearTimeout(handle)
  }) as unknown as typeof clearTimeout
  let runtime: ReturnType<typeof createNativeVaultRuntime>
  try {
    runtime = createNativeVaultRuntime(f.options)
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  }
  deferCleanup(() => runtime.close())
  await runtime.refresh()
  await runtime.authorize('main')
  f.failure(unreachable())
  f.client.listScoped = async () => {
    f.counts.lists++
    throw unreachable()
  }
  const before = timers.length
  expect((await runtime.authorize('main')).fromKeptReceipt).toBe(true)

  const outageTimers = timers.slice(before)
  const cutoffs = outageTimers.filter((timer) => timer.ms === 10_000)
  expect(cutoffs).toHaveLength(1)
  expect(cutoffs[0]?.cleared).toBe(true)
  // Only the idle probe is still pending. It is unref'd so it never keeps
  // the process alive on its own.
  const probes = outageTimers.filter((timer) => timer.ms !== 10_000)
  expect(probes).toHaveLength(1)
  expect(probes[0]?.ms).toBe(2_000)
  expect(probes[0]?.handle.hasRef()).toBe(false)
  expect(probes[0]?.cleared).toBe(false)
  const lists = f.counts.lists

  runtime.close()
  // Closing cancelled the probe, and nothing else is left scheduled.
  expect(timers.slice(before).every((timer) => timer.cleared)).toBe(true)
  await settle()
  expect(f.counts.lists).toBe(lists)
})

// The vault account watch (claustrum-client 0.12.0 `watchScoped`), as
// common-auth's custody runs it through our adapter and the shared runtime:
// a notice whose view differs from the roster we hold runs our discovery,
// and while the watch is open the list timer only runs every five minutes.
const FIVE_MINUTES_MS = 5 * 60_000

/**
 * A runtime with recorded timers, watched by one host at a 2 s pace (OpenCode
 * 1 and Pi's default). Resolves once the first discovery has run.
 */
async function watchedRuntime(
  f: Awaited<ReturnType<typeof fixture>>,
  intervalMs = 2_000,
  outageWait = false,
) {
  const timers = recordedTimers(deferCleanup)
  let handled = 0
  const handledWaiters: { count: number; open: () => void }[] = []
  const runtime = createNativeVaultRuntime({
    ...f.options,
    setTimeout: outageWait ? f.options.setTimeout : timers.setTimeout,
    clearTimeout: outageWait ? f.options.clearTimeout : timers.clearTimeout,
    onRosterNoticeHandled: () => {
      handled++
      for (const waiter of [...handledWaiters])
        if (waiter.count <= handled) {
          handledWaiters.splice(handledWaiters.indexOf(waiter), 1)
          waiter.open()
        }
    },
  })
  deferCleanup(() => runtime.close())
  let refreshes = 0
  const refreshWaiters: { count: number; open: () => void }[] = []
  const watch = runtime.watch({
    intervalMs,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    onRefresh: () => {
      refreshes++
      for (const waiter of [...refreshWaiters])
        if (waiter.count <= refreshes) {
          refreshWaiters.splice(refreshWaiters.indexOf(waiter), 1)
          waiter.open()
        }
    },
  })
  await watch.ready
  return {
    runtime,
    timers,
    watch,
    refreshes: () => refreshes,
    /**
     * Wait until the hosts have been told about `count` discoveries in all.
     * Teardown releases the wait, which then fails the test.
     */
    async refreshed(count: number) {
      if (refreshes >= count) return
      const told = gate()
      refreshWaiters.push({ count, open: told.open })
      await told.wait
      expect(refreshes).toBeGreaterThanOrEqual(count)
    },
    /**
     * Wait until the runtime has finished handling `count` vault notices that
     * asked it to rediscover the roster, including the discovery they ran.
     */
    async noticesHandled(count: number) {
      if (handled >= count) return
      const done = gate()
      handledWaiters.push({ count, open: done.open })
      await done.wait
    },
    listPace: () => [...timers.intervals.values()],
  }
}

test('a vault notice with a new view runs discovery once and publishes the roster', async () => {
  const f = await fixture()
  const vault = watchableVaultClient(f.client, gate)
  const w = await watchedRuntime(f)
  expect(f.counts.lists).toBe(1)
  const notices = await vault.nth(0)
  expect(notices.options).toEqual({ enrollmentToken: '01'.repeat(32) })
  await w.refreshed(1)

  const work = { ...listed, id: 'oauth:anthropic:work', accountId: uuid2 }
  f.rows([listed, work])
  notices.notify('changed-view')
  // Once the runtime has handled the notice, the discovery it ran has listed
  // the vault accounts a second time.
  await w.noticesHandled(1)
  expect(f.counts.lists).toBe(2)
  await w.refreshed(2)
  await settle()
  expect(f.counts.lists).toBe(2)
  expect(w.refreshes()).toBe(2)
  const roster = await readVaultRoster(f.vaultPaths.roster)
  expect(roster?.view).toBe(`view-2-${uuid}`)
  expect(roster?.rows.map((row) => row.credentialId).sort()).toEqual(
    [id, work.id].sort(),
  )
})

test('a burst of vault notices runs at most one more discovery', async () => {
  const f = await fixture()
  const vault = watchableVaultClient(f.client, gate)
  const w = await watchedRuntime(f)
  const notices = await vault.nth(0)
  await w.refreshed(1)
  const listScoped = f.client.listScoped
  const entered = gate()
  const release = gate()
  f.client.listScoped = async (token) => {
    entered.open()
    await release.wait
    return listScoped(token)
  }
  notices.notify('burst-1')
  await entered.wait
  // Arrive while that discovery is listing: they share one follow-up.
  for (const view of ['burst-2', 'burst-3', 'burst-4', 'burst-5'])
    notices.notify(view)
  release.open()
  await w.refreshed(3)
  await settle()
  await settle()
  expect(f.counts.lists).toBe(3)
  expect(w.refreshes()).toBe(3)
})

test('a vault notice carrying the roster view runs no discovery', async () => {
  const f = await fixture()
  const vault = watchableVaultClient(f.client, gate)
  const w = await watchedRuntime(f)
  const notices = await vault.nth(0)
  await w.refreshed(1)
  const view = (await readVaultRoster(f.vaultPaths.roster))?.view
  expect(view).toBe(`view-1-${uuid}`)
  notices.notify(view as string)
  notices.notify(view as string)
  await settle()
  await settle()
  expect(f.counts.lists).toBe(1)
  expect(w.refreshes()).toBe(1)
})

test('an open vault watch slows the list timer to five minutes, and fallback keeps the host pace', async () => {
  const f = await fixture()
  const vault = watchableVaultClient(f.client, gate)
  const w = await watchedRuntime(f)
  const first = await vault.nth(0)
  // Opened but not yet accepted: the host's own pace.
  expect(w.listPace()).toEqual([2_000])
  first.notify(`view-1-${uuid}`)
  expect(w.listPace()).toEqual([FIVE_MINUTES_MS])

  // The accepted watch closes (the vault restarted): no watch is open while
  // it re-subscribes, so the host pace returns at once.
  first.finish({ kind: 'ended' })
  await settle()
  expect(w.listPace()).toEqual([2_000])
  expect([...w.timers.timeouts.values()]).toEqual([1_000])

  // A host with a slower pace than five minutes is never sped up.
  const slow = await fixture()
  const slowVault = watchableVaultClient(slow.client, gate)
  const s = await watchedRuntime(slow, 10 * 60_000)
  ;(await slowVault.nth(0)).notify(`view-1-${uuid}`)
  expect(s.listPace()).toEqual([10 * 60_000])
})

test('a vault without the watch method falls back and keeps the host pace', async () => {
  const f = await fixture()
  const vault = watchableVaultClient(f.client, gate)
  const w = await watchedRuntime(f)
  ;(await vault.nth(0)).finish({ kind: 'unsupported' })
  await settle()
  expect(w.listPace()).toEqual([2_000])
  // An older vault is not asked again: no retry is scheduled.
  expect([...w.timers.timeouts.values()]).toEqual([])
  expect(vault.opened).toHaveLength(1)

  // A claustrum-client without watchScoped (before 0.12.0) opens nothing.
  const old = await fixture()
  const o = await watchedRuntime(old)
  await settle()
  expect(old.client.watchScoped).toBeUndefined()
  expect(o.listPace()).toEqual([2_000])
  expect([...o.timers.timeouts.values()]).toEqual([])
})

for (const code of ['not_found', 'enrollment_revoked'] as const) {
  test(`a ${code} watch refusal drops kept receipts and refuses as a refused listing does`, async () => {
    const f = await fixture(true)
    const vault = watchableVaultClient(f.client, gate)
    const w = await watchedRuntime(f, 2_000, true)
    const notices = await vault.nth(0)
    await w.runtime.authorize('main')
    // Closed before any notice: the client's confirming listing was refused.
    notices.finish({
      kind: 'refused',
      error: new ClaustrumCredentialError(code, 'permanent', 'gone'),
    })
    await settle()
    expect(w.listPace()).toEqual([2_000])
    // An outage would now serve the kept receipt; it was dropped instead.
    f.failure(unreachable())
    expect(f.counts.closes).toBe(code === 'enrollment_revoked' ? 1 : 0)
    await expect(f.finish(w.runtime.authorize('main'))).rejects.toMatchObject({
      code: 'vault-unreachable',
    })
  })
}

test('closing the runtime closes the vault watch and leaves no pending timer', async () => {
  const f = await fixture()
  const vault = watchableVaultClient(f.client, gate)
  const w = await watchedRuntime(f)
  const first = await vault.nth(0)
  // A watch that was never accepted schedules one retry five minutes out.
  first.finish({ kind: 'not_accepting' })
  await settle()
  expect([...w.timers.timeouts.values()]).toEqual([FIVE_MINUTES_MS])
  expect(w.listPace()).toEqual([2_000])

  w.runtime.close()
  expect(w.timers.timeouts.size).toBe(0)
  expect(w.timers.intervals.size).toBe(0)

  // And an open, accepted watch is stopped by close.
  const g = await fixture()
  const gVault = watchableVaultClient(g.client, gate)
  const x = await watchedRuntime(g)
  const open = await gVault.nth(0)
  open.notify(`view-1-${uuid}`)
  expect(x.listPace()).toEqual([FIVE_MINUTES_MS])
  x.runtime.close()
  expect(open.stopped).toBe(true)
  expect(x.timers.timeouts.size).toBe(0)
  expect(x.timers.intervals.size).toBe(0)
  await settle()
  expect(g.counts.lists).toBe(1)
})

test('a host leaving vault custody closes the vault watch', async () => {
  const f = await fixture()
  const vault = watchableVaultClient(f.client, gate)
  const w = await watchedRuntime(f)
  const open = await vault.nth(0)
  open.notify(`view-1-${uuid}`)
  expect(w.listPace()).toEqual([FIVE_MINUTES_MS])
  expect(
    await disconnectNativeVaultForHost({ host: 'opencode', env: f.env }),
  ).toBe('disconnected')
  expect(open.stopped).toBe(true)
  expect(w.listPace()).toEqual([2_000])
  expect(w.timers.timeouts.size).toBe(0)
})

test('the last host to stop watching the roster closes the vault watch', async () => {
  const f = await fixture()
  const vault = watchableVaultClient(f.client, gate)
  const w = await watchedRuntime(f)
  const open = await vault.nth(0)
  open.notify(`view-1-${uuid}`)
  expect(w.listPace()).toEqual([FIVE_MINUTES_MS])
  // The runtime and its custody stay open; only the host's watch ends.
  w.watch.close()
  expect(open.stopped).toBe(true)
  expect(w.listPace()).toEqual([])
  expect(w.timers.timeouts.size).toBe(0)
  await settle()
  expect(f.counts.lists).toBe(1)
  expect(f.counts.closes).toBe(0)
})

for (const [authMethod, servable] of [
  ['gateway', false],
  ['future-method', false],
  [undefined, true],
  ['oauth', true],
] as const) {
  test(`Claude custody category: ${authMethod ?? 'missing auth method'}`, async () => {
    const f = await fixture()
    f.rows([authMethod === undefined ? listed : { ...listed, authMethod }])
    const inventory = await discoverNativeVaultInventory(f.options)
    const facade = accountRuntime(f)
    await facade.vault.refresh()
    const { mode, accounts } = await facade.read()
    const authorization = await facade.authorizeVault('main').then(
      ({ accessToken }) => ({ accessToken }),
      (error: unknown) => {
        if (!(error instanceof NativeCustodyError)) throw error
        return { code: error.code }
      },
    )

    const expectedIds = servable ? [id] : []
    expect({
      mode,
      inventory: inventory.credentials.map((row) => row.credentialId),
      displayed: accounts.map((row) => row.credentialId),
      candidates: routingCandidates(accounts).map((row) => row.credentialId),
      warmHint: routingWarmCredential(accounts, {
        accountId: 'main',
        accountIdentity: uuid,
      }),
      authorization,
      scopedGets: f.counts.gets,
    }).toEqual({
      mode: 'claustrum',
      inventory: expectedIds,
      displayed: expectedIds,
      candidates: expectedIds,
      warmHint: servable ? id : undefined,
      authorization: servable
        ? { accessToken: 'synthetic-bearer-7' }
        : { code: 'route-unavailable' },
      scopedGets: servable ? 1 : 0,
    })
  })
}
