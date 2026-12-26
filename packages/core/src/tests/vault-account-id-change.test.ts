import { expect, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  mutateVaultRoster,
  vaultRouteId,
} from '@cortexkit/common-auth/claustrum'
import { acquireRefreshFileLock } from '@cortexkit/common-auth/fs'
import { savedAccountIs } from '../account-identity.ts'
import {
  getKillswitchConfig,
  getKillswitchThresholdsForAccount,
  type OAuthQuotaSnapshot,
  QUOTA_URL,
} from '../accounts.ts'
import { cacheKeepAccountMatches } from '../cachekeep.ts'
import { ConfirmedRefusals } from '../confirmed-refusals.ts'
import { executeKillswitchCommand } from '../killswitch.ts'
import {
  type NativeAccountRuntime,
  nativeAccountPolicy,
} from '../native-account-runtime.ts'
import { nativeVaultPrimaryPin } from '../native-account-view.ts'
import { nativeVaultQuotaLineage } from '../native-quota-observations.ts'
import { readNativeRuntime } from '../native-runtime.ts'
import { joinQuota, QuotaJoinIdentityError } from '../quota-join.ts'
import { QuotaManager } from '../quota-manager.ts'
import { peekRoutingAccount } from '../routing-peek.ts'
import {
  routingCandidates,
  routingChoiceMatches,
  routingHasHeldAccount,
  routingWarmCredential,
} from '../routing-relay.ts'
import { StickySessionRouter } from '../sticky-routing.ts'
import { withEarlierVaultLimits } from '../vault-account-limits.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'
import {
  mainCredential,
  org,
  org2,
  other,
  person,
  vaultAccountFixture,
  workCredential,
} from './vault-account-id-fixture.ts'

const { test, deferCleanup, gate } = createTestLifetimeSuite()
const short = { [mainCredential]: person, [workCredential]: other }
const long = {
  [mainCredential]: `${person}:${org}`,
  [workCredential]: `${other}:${org}`,
}
const reset = () => new Date(Date.now() + 3 * 3_600_000).toISOString()

type Fixture = Awaited<ReturnType<typeof vaultAccountFixture>>

async function account(runtime: NativeAccountRuntime, credentialId: string) {
  const view = await runtime.read()
  const row = view.accounts.find((item) => item.credentialId === credentialId)
  if (!row) throw new Error(`Missing account for ${credentialId}`)
  return row
}

/** Answers usage polls with the given used percentages, and counts them. */
function usage(
  five: number,
  week: number,
  extra: Record<string, unknown> = {},
) {
  const calls: string[] = []
  const send: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      if (String(input) !== QUOTA_URL) throw new Error('unexpected request')
      calls.push(String(input))
      return Response.json({
        five_hour: { utilization: five, resets_at: reset() },
        seven_day: { utilization: week, resets_at: reset() },
        ...extra,
      })
    },
    { preconnect: fetch.preconnect },
  )
  return { calls, send }
}

/** The vault updates its records one at a time, and each list is saved. */
async function changeOneByOne(
  f: Fixture,
  runtime: NativeAccountRuntime,
  accounts: Readonly<Record<string, string>>,
) {
  for (const [id, accountId] of Object.entries(accounts)) {
    if (f.vault.accounts[id] === accountId) continue
    f.vault.accounts = { ...f.vault.accounts, [id]: accountId }
    await runtime.vault.refresh()
  }
}

/** Both ways a user meets the change: during a run, and at the next start. */
for (const when of ['while the process runs', 'after a restart'] as const) {
  const change = async (
    f: Fixture,
    runtime: NativeAccountRuntime,
    accounts: Readonly<Record<string, string>> = long,
  ) => {
    await runtime.drainQuotaPublications()
    if (when === 'after a restart') await runtime.close()
    const next = when === 'after a restart' ? f.open() : runtime
    await changeOneByOne(f, next, accounts)
    return next
  }

  test(`the pinned main account stays main ${when}`, async () => {
    const f = await vaultAccountFixture(deferCleanup, short)
    const before = f.open()
    await before.vault.refresh()
    const pinned = (await before.read()).settings.mainAccountId
    expect(pinned).toEqual(expect.any(String))

    const after = await change(f, before)
    const view = await after.read()
    expect((await account(after, mainCredential)).id).toBe('main')
    expect(view.settings.mainAccountId).toBe(pinned)
    expect(view.settings.claustrum).toMatchObject({
      primaryAccount: {
        credentialId: mainCredential,
        accountId: `${person}:${org}`,
      },
    })
    expect((await after.vault.authorize('main')).assertedAccountIdentity).toBe(
      `${person}:${org}`,
    )
  })

  test(`account order and limits per account still apply ${when}`, async () => {
    const f = await vaultAccountFixture(deferCleanup, {
      ...short,
      'oauth:anthropic:third': '33333333-2222-4333-8444-555555555555',
    })
    const before = f.open()
    await before.vault.refresh()
    const work = (await account(before, workCredential)).id
    const third = (await account(before, 'oauth:anthropic:third')).id
    expect(
      await before.updateSettings((settings) => {
        settings.nativeAccountOrder = [third, 'main', work]
        settings.killswitch = {
          enabled: true,
          accounts: { [work]: { five_hour: 60, seven_day: 0, scoped: 0 } },
        }
        return settings
      }),
    ).toMatchObject({ outcome: 'updated' })
    await before.fetchQuota(work, usage(50, 10).send)
    await before.fetchQuota(third, usage(50, 10).send)

    const after = await change(f, before, {
      ...long,
      'oauth:anthropic:third': `33333333-2222-4333-8444-555555555555:${org}`,
    })
    const view = await after.read()
    expect(view.accounts.map((row) => row.id)).toEqual([third, 'main', work])
    const policy = (id: string) => {
      const row = view.accounts.find((item) => item.id === id)
      return row && nativeAccountPolicy(row, view)
    }
    expect(policy(work)).toMatchObject({
      status: 'blocked',
      quotaPolicyLimits: ['killswitch'],
    })
    expect(policy(third)).toEqual({ status: 'allowed' })
  })

  test(`a switched-off login stays off, and can be switched on again, ${when}`, async () => {
    const f = await vaultAccountFixture(deferCleanup, short)
    const before = f.open()
    await before.vault.refresh()
    const work = (await account(before, workCredential)).id
    await before.setEnabled(work, false)
    await before.setEnabled('main', false)

    const after = await change(f, before)
    for (const credential of [mainCredential, workCredential])
      expect(await account(after, credential)).toMatchObject({ enabled: false })
    await expect(after.vault.authorize(work)).rejects.toMatchObject({
      code: 'route-declined',
    })
    await after.setEnabled(work, true)
    await after.vault.refresh()
    expect(await account(after, workCredential)).toMatchObject({
      id: work,
      enabled: true,
    })
  })

  test(`saved usage and exhaustion still apply and new readings join ${when}`, async () => {
    const f = await vaultAccountFixture(deferCleanup, short)
    const before = f.open()
    await before.vault.refresh()
    const work = (await account(before, workCredential)).id
    for (const id of ['main', work])
      await before.fetchQuota(
        id,
        usage(100, 40, {
          extra_usage: {
            is_enabled: true,
            used_credits: 100,
            monthly_limit: 500,
            currency: 'USD',
          },
        }).send,
      )

    const after = await change(f, before)
    for (const [id, credential] of [
      ['main', mainCredential],
      [work, workCredential],
    ] as const) {
      const row = await account(after, credential)
      expect(row.id).toBe(id)
      expect(row.quota?.five_hour?.remainingPercent).toBe(0)
      expect(row.quota?.accountIdentity).toBe(long[credential])
      const extra = row.quota?.extraUsage
      // A header reading has no credits, so they can only come from the join.
      const checkedAt = Date.now() + 1000
      const receipt = await after.vault.authorize(id)
      expect(
        await after.vault.publish(receipt, {
          quota: {
            source: 'headers',
            fieldSources: { five_hour: 'headers' },
            accountIdentity: receipt.assertedAccountIdentity,
            checkedAt,
            five_hour: {
              usedPercent: 5,
              remainingPercent: 95,
              checkedAt,
              resetsAt: reset(),
            },
          },
        }),
      ).toBe(true)
      const joined = await account(after, credential)
      expect(joined.quota?.five_hour?.remainingPercent).toBe(95)
      expect(joined.quota?.seven_day?.remainingPercent).toBe(60)
      expect(joined.quota?.extraUsage).toEqual(extra)
      const saved = await readNativeRuntime(
        f.vaultPaths.runtime,
        f.vaultPaths.storageId,
      )
      expect(saved.status).toBe('ready')
      if (saved.status === 'ready')
        expect(Object.keys(saved.state.accounts)).toHaveLength(2)
    }
  })

  test(`a usage-check backoff is kept ${when}`, async () => {
    const f = await vaultAccountFixture(deferCleanup, short)
    const before = f.open()
    await before.vault.refresh()
    const limited: typeof fetch = Object.assign(
      async () =>
        new Response('{}', { status: 429, headers: { 'retry-after': '900' } }),
      { preconnect: fetch.preconnect },
    )
    await expect(before.fetchQuota('main', limited)).rejects.toThrow()

    const after = await change(f, before)
    const row = await account(after, mainCredential)
    expect(row.lastQuotaRefreshError?.nextRetryAt).toBeGreaterThan(Date.now())
    expect(row.lastQuotaRefreshError?.accountIdentity).toBe(`${person}:${org}`)
  })

  test(`a pinned session stays on its account ${when}`, async () => {
    const f = await vaultAccountFixture(deferCleanup, short)
    const before = f.open()
    await before.vault.refresh()
    const work = (await account(before, workCredential)).id
    for (const id of ['main', work])
      await before.fetchQuota(id, usage(10, 10).send)
    const view = await before.read()
    const path = view.routingPath
    if (!path) throw new Error('Missing routing path')
    const resolveOn = async (
      router: StickySessionRouter,
      runtime: NativeAccountRuntime,
      sessionId: string,
      preferredAccountId?: string,
    ) => {
      const { accounts, policyStorage } = await runtime.read()
      return router.resolve({
        sessionId,
        family: 'general',
        modelId: 'claude-sonnet-5',
        candidates: accounts.map((row, order) => ({
          accountId: row.id,
          quota: row.quota ?? {},
          order,
        })),
        retainAccountIds: new Set(accounts.map((row) => row.id)),
        accountIdentities: new Map(
          accounts.flatMap((row) =>
            row.accountIdentity ? [[row.id, row.accountIdentity] as const] : [],
          ),
        ),
        storage: policyStorage,
        inputBytes: 1000,
        preferredAccountId,
      })
    }
    const router = new StickySessionRouter({ path })
    for (const id of ['main', work])
      expect(
        await resolveOn(router, before, `session-${id}`, id),
      ).toMatchObject({
        accountId: id,
        created: true,
      })
    await router.drain()

    const after = await change(f, before)
    const live =
      when === 'after a restart' ? new StickySessionRouter({ path }) : router
    deferCleanup(() => live.close())
    const snapshot = await after.read()
    snapshot.policyStorage.routing = { mode: 'sticky-balanced' }
    for (const id of ['main', work]) {
      const sessionId = `session-${id}`
      expect(await resolveOn(live, after, sessionId)).toMatchObject({
        accountId: id,
        created: false,
        migrated: false,
      })
      expect(peekRoutingAccount({ snapshot, router: live, sessionId })).toBe(id)
      const pin = await live.readAssignment(sessionId)
      expect(
        routingHasHeldAccount(
          pin,
          routingCandidates(snapshot.accounts),
          'claustrum',
          'claude-sonnet-5',
        ),
      ).toBe(true)
      expect(routingWarmCredential(snapshot.accounts, pin)).toBe(
        id === 'main' ? mainCredential : workCredential,
      )
    }
  })
}

test('main is found between the roster update and the pin update', async () => {
  const f = await vaultAccountFixture(deferCleanup, short)
  const runtime = f.open()
  await runtime.vault.refresh()
  await runtime.fetchQuota('main', usage(100, 40).send)
  await runtime.drainQuotaPublications()
  // Another process can commit the roster and stop before it saves the pin.
  await mutateVaultRoster(f.vaultPaths.roster, (current) => ({
    next: current && {
      ...current,
      rows: current.rows.map((row) => ({
        ...row,
        accountIdentity: long[row.credentialId as keyof typeof long],
      })),
    },
    result: undefined,
  }))
  const view = await runtime.read()
  expect(nativeVaultPrimaryPin(view.settings)?.accountIdentity).toBe(person)
  const main = view.accounts.find((row) => row.id === 'main')
  expect(main).toMatchObject({ accountIdentity: `${person}:${org}` })
  expect(main?.quota?.five_hour?.remainingPercent).toBe(0)
  f.vault.accounts = long
  expect((await runtime.vault.authorize('main')).credentialId).toBe(
    mainCredential,
  )
})

test('a request that started before the change finishes and can retry its 401', async () => {
  const f = await vaultAccountFixture(deferCleanup, short)
  const runtime = f.open()
  await runtime.vault.refresh()
  const served = await runtime.vault.authorize('main')
  const { wait, open } = gate()
  const asked = gate()
  f.vault.beforeAnswer = async () => {
    asked.open()
    await wait
  }
  const racing = runtime.vault.authorize('main')
  await asked.wait
  f.vault.beforeAnswer = undefined
  f.vault.accounts = long
  await runtime.vault.refresh()
  open()
  // The answer still names the person only; the roster already has both.
  expect((await racing).assertedAccountIdentity).toBe(person)

  const retry = await runtime.vault.prepareRetry(served)
  expect(retry).toMatchObject({
    retry: true,
    receipt: { assertedAccountIdentity: `${person}:${org}` },
  })
  // Usage from the finished old request is saved unless a newer record exists.
  expect(await runtime.vault.publish(served, { lastUsed: 5 })).toBe(false)
  if (!retry.retry) throw new Error('Expected a retry')
  expect(await runtime.vault.publish(retry.receipt, { lastUsed: 6 })).toBe(true)
  expect((await account(runtime, mainCredential)).lastUsed).toBe(6)
})

test('a request whose account changes to another organization is refused', async () => {
  const f = await vaultAccountFixture(deferCleanup, short)
  const runtime = f.open()
  await runtime.vault.refresh()
  const { wait, open } = gate()
  const asked = gate()
  // This credential's answer is from one organization, and the roster names
  // the other one by the time it arrives.
  f.vault.accounts = { ...long, [mainCredential]: `${person}:${org2}` }
  f.vault.beforeAnswer = async () => {
    asked.open()
    await wait
  }
  const racing = runtime.vault.authorize('main')
  await asked.wait
  f.vault.beforeAnswer = undefined
  f.vault.accounts = long
  await runtime.vault.refresh()
  open()
  await expect(racing).rejects.toMatchObject({ code: 'identity-changed' })
})

test('a usage check works while the vault already names the organization', async () => {
  const f = await vaultAccountFixture(deferCleanup, short)
  const runtime = f.open()
  await runtime.vault.refresh()
  await runtime.fetchQuota('main', usage(100, 40).send)
  await runtime.drainQuotaPublications()
  f.vault.accounts = long
  let checks = 0
  const quota = await runtime.fetchQuota(
    'main',
    usage(20, 45).send,
    undefined,
    async (send, revalidate) => {
      checks++
      await revalidate()
      return send()
    },
  )
  expect(checks).toBe(1)
  expect(quota.five_hour?.remainingPercent).toBe(80)
  await runtime.drainQuotaPublications()
  // The roster still has the short id, and the reading is saved under it.
  expect(await account(runtime, mainCredential)).toMatchObject({
    accountIdentity: person,
    quota: { accountIdentity: person, five_hour: { remainingPercent: 80 } },
  })
})

test('a reading held in memory still counts after the change', async () => {
  const f = await vaultAccountFixture(deferCleanup, short)
  const runtime = f.open()
  await runtime.vault.refresh()
  const receipt = await runtime.vault.authorize('main')
  const checkedAt = Date.now()
  const quota: OAuthQuotaSnapshot = {
    accountIdentity: person,
    source: 'poll',
    checkedAt,
    five_hour: {
      usedPercent: 100,
      remainingPercent: 0,
      checkedAt,
      resetsAt: reset(),
    },
    seven_day: {
      usedPercent: 10,
      remainingPercent: 90,
      checkedAt,
      resetsAt: reset(),
    },
  }
  runtime.quotaObservations.set('main', {
    lineage: nativeVaultQuotaLineage(receipt),
    accountUuid: person,
    entry: { quota, checkedAt, refreshAfter: checkedAt + 60_000 },
    generalExhausted: true,
  })
  f.vault.accounts = long
  await runtime.vault.refresh()
  expect(
    (await account(runtime, mainCredential)).quota?.five_hour?.remainingPercent,
  ).toBe(0)
})

/** Readings and failed checks stay unsaved until this is released. */
async function holdSaves(f: Fixture) {
  const lock = await acquireRefreshFileLock({
    name: 'native-runtime',
    path: f.vaultPaths.runtime,
    ttlMs: 60_000,
  })
  if (!lock) throw new Error('Fixture lock not acquired')
  deferCleanup(() => lock.release())
  return () => lock.release()
}

const failedUsage: typeof fetch = Object.assign(
  async () => new Response('{}', { status: 500 }),
  { preconnect: fetch.preconnect },
)

async function savedEntry(f: Fixture, credentialId: string) {
  const saved = await readNativeRuntime(
    f.vaultPaths.runtime,
    f.vaultPaths.storageId,
  )
  return saved.status === 'ready'
    ? Object.values(saved.state.accounts).find(
        ({ binding }) =>
          binding.kind === 'custody' && binding.credentialId === credentialId,
      )
    : undefined
}

for (const change of ['a renewed token', 'an added organization'] as const)
  test(`an unsaved reading and an unsaved failed check outlive ${change}`, async () => {
    const f = await vaultAccountFixture(deferCleanup, short)
    const runtime = f.open()
    await runtime.vault.refresh()
    const work = (await account(runtime, workCredential)).id
    const release = await holdSaves(f)
    await runtime.fetchQuota('main', usage(20, 45).send)
    await expect(runtime.fetchQuota(work, failedUsage)).rejects.toThrow()

    if (change === 'a renewed token')
      for (const id of [mainCredential, workCredential]) f.vault.renew(id)
    else await changeOneByOne(f, runtime, long)
    for (const id of ['main', work])
      expect((await runtime.vault.authorize(id)).recordVersion).toBe(8)

    const reading = { five_hour: { remainingPercent: 80 } }
    expect((await account(runtime, mainCredential)).quota).toMatchObject(
      reading,
    )
    expect(
      (await account(runtime, workCredential)).lastQuotaRefreshError,
    ).toMatchObject({
      status: 500,
      retryCount: 1,
      accountIdentity:
        change === 'a renewed token' ? other : long[workCredential],
    })
    // The next failure in a row counts as the second one.
    await expect(runtime.fetchQuota(work, failedUsage)).rejects.toThrow()

    await release()
    await runtime.drainQuotaPublications()
    await runtime.close()
    const restarted = f.open()
    expect((await account(restarted, mainCredential)).quota).toMatchObject(
      reading,
    )
    expect(
      (await account(restarted, workCredential)).lastQuotaRefreshError,
    ).toMatchObject({ status: 500, retryCount: 2 })
    expect((await savedEntry(f, workCredential))?.binding).toMatchObject({
      recordVersion: 8,
    })
  })

test('a failed check that is saved while the accounts are being read still counts', async () => {
  const f = await vaultAccountFixture(deferCleanup, short)
  const runtime = f.open()
  await runtime.vault.refresh()
  const work = (await account(runtime, workCredential)).id
  const release = await holdSaves(f)
  await expect(runtime.fetchQuota(work, failedUsage)).rejects.toThrow()

  // The roster is read after the runtime file, so the save lands in between.
  const readRoster = runtime.vault.read
  const roster = spyOn(runtime.vault, 'read').mockImplementationOnce(
    async () => {
      expect(await savedEntry(f, workCredential)).not.toHaveProperty(
        'lastQuotaRefreshError',
      )
      await release()
      await runtime.drainQuotaPublications()
      expect(await savedEntry(f, workCredential)).toHaveProperty(
        'lastQuotaRefreshError',
      )
      return readRoster()
    },
  )
  deferCleanup(() => roster.mockRestore())
  expect(
    (await account(runtime, workCredential)).lastQuotaRefreshError,
  ).toMatchObject({ status: 500, retryCount: 1 })
  expect(roster).toHaveBeenCalled()
})

for (const change of [
  'another account',
  'another organization',
  'a removed login',
] as const)
  test(`an unsaved reading and an unsaved failed check end with ${change}`, async () => {
    const f = await vaultAccountFixture(deferCleanup, long)
    const runtime = f.open()
    await runtime.vault.refresh()
    const work = (await account(runtime, workCredential)).id
    const release = await holdSaves(f)
    await runtime.fetchQuota(work, usage(20, 45).send)
    await expect(runtime.fetchQuota(work, failedUsage)).rejects.toThrow()

    const { [workCredential]: _, ...rest } = long
    f.vault.accounts =
      change === 'a removed login'
        ? rest
        : {
            ...rest,
            [workCredential]:
              change === 'another account'
                ? `33333333-2222-4333-8444-555555555555:${org}`
                : `${other}:${org2}`,
          }
    await runtime.vault.refresh()
    const now = async () =>
      (await runtime.read()).accounts.find(
        ({ credentialId }) => credentialId === workCredential,
      )
    const expectNothing = async () => {
      const row = await now()
      if (change === 'a removed login')
        expect(row?.enabled && row.state === 'active').toBeFalsy()
      else {
        expect(row).toBeDefined()
        expect(row?.quota).toBeUndefined()
        expect(row?.lastQuotaRefreshError).toBeUndefined()
      }
    }
    await expectNothing()
    await release()
    await runtime.drainQuotaPublications()
    await expectNothing()
    expect((await savedEntry(f, workCredential))?.quota).toBeUndefined()
  })

test('a late reading of an older version neither replaces a newer one nor takes the saved version back', async () => {
  const f = await vaultAccountFixture(deferCleanup, short)
  const runtime = f.open()
  await runtime.vault.refresh()
  const older = await runtime.vault.authorize('main')
  f.vault.renew(mainCredential)
  const newer = await runtime.vault.authorize('main')
  const checkedAt = Date.now()
  const reading = (usedPercent: number, at: number): OAuthQuotaSnapshot => ({
    accountIdentity: person,
    source: 'poll',
    checkedAt: at,
    five_hour: {
      usedPercent,
      remainingPercent: 100 - usedPercent,
      checkedAt: at,
    },
  })
  const publish = (
    receipt: typeof older,
    patch: Parameters<typeof runtime.vault.publish>[1],
  ) => runtime.vault.publish(receipt, patch)
  expect(await publish(newer, { quota: reading(30, checkedAt) })).toBe(true)
  expect(await publish(older, { quota: reading(10, checkedAt - 1) })).toBe(true)
  // The profile has no clock of its own, so the older version may not write it.
  expect(
    await publish(older, { profile: { tier: 'late', checkedAt } as never }),
  ).toBe(false)
  const entry = await savedEntry(f, mainCredential)
  expect(entry?.binding).toMatchObject({ recordVersion: 8 })
  expect(entry?.profile).toBeUndefined()
  expect(
    (await account(runtime, mainCredential)).quota?.five_hour,
  ).toMatchObject({ remainingPercent: 70 })
})

test('the usage manager keeps usage and backoff for the same main account', async () => {
  let now = 1_000_000
  let failing = false
  const manager = new QuotaManager({
    storage: null,
    now: () => now,
    pauseBetweenQuotaCalls: async () => {},
    fetchQuotaSnapshot: async () => {
      if (failing)
        throw Object.assign(new Error('limited'), {
          status: 429,
          retryAfter: 900,
        })
      return {
        source: 'poll',
        checkedAt: now,
        five_hour: { usedPercent: 100, remainingPercent: 0, checkedAt: now },
        seven_day: { usedPercent: 10, remainingPercent: 90, checkedAt: now },
      }
    },
  })
  manager.setMainQuotaAccountIdentity(person)
  await manager.refreshMain(person)
  failing = true
  now += 1000
  await expect(manager.refreshMain(person)).rejects.toThrow()
  expect(manager.isBackedOff()).toBe(true)

  manager.setMainQuotaAccountIdentity(`${person}:${org}`)
  expect(manager.isBackedOff()).toBe(true)
  for (const id of [person, `${person}:${org}`])
    expect(manager.getMain(id)?.quota.five_hour?.remainingPercent).toBe(0)
  expect(manager.getMain(`${person}:${org2}`)).toBeNull()

  // A late answer that names only the person doesn't take the organization back.
  manager.setMainQuotaAccountIdentity(person)
  expect(manager.isBackedOff()).toBe(true)

  // Another organization of the same person starts from nothing.
  manager.setMainQuotaAccountIdentity(`${person}:${org2}`)
  expect(manager.isBackedOff()).toBe(false)
  expect(manager.getMain(`${person}:${org2}`)).toBeNull()
})

test('the usage manager keeps a fallback account through the change', () => {
  const manager = new QuotaManager({ storage: null })
  const lineage = (credential: string, id: string) => ({
    authLineageId: JSON.stringify([credential, id]),
  })
  const checkedAt = Date.now()
  const quota: OAuthQuotaSnapshot = {
    source: 'headers',
    checkedAt,
    five_hour: { usedPercent: 100, remainingPercent: 0, checkedAt },
  }
  manager.pushFallbackFromHeaders('work', quota, lineage(workCredential, other))
  const now = lineage(workCredential, `${other}:${org}`)
  expect(
    manager.getFallback('work', now)?.quota.five_hour?.remainingPercent,
  ).toBe(0)
  // A response to a request sent before the change is still this account's.
  expect(
    manager.pushFallbackFromHeaders(
      'work',
      quota,
      lineage(workCredential, other),
    ),
  ).not.toBeNull()
  expect(
    manager.getFallback('work', lineage(workCredential, `${other}:${org2}`)),
  ).toBeNull()
  manager.pushFallbackFromHeaders('work', quota, undefined)
  expect(
    manager.getFallback('work', lineage(mainCredential, `${other}:${org2}`)),
  ).toBeNull()
})

test('a routing answer may name the account in either form', () => {
  const choice = (account_id: string, credential_id = mainCredential) => ({
    account_id,
    credential_id,
  })
  const row = (accountIdentity: string) => ({
    accountIdentity,
    credentialId: mainCredential,
  })
  const full = `${person}:${org}`
  expect(routingChoiceMatches(choice(person), row(full))).toBe(true)
  expect(routingChoiceMatches(choice(full), row(person))).toBe(true)
  expect(routingChoiceMatches(choice(`${person}:${org2}`), row(full))).toBe(
    false,
  )
  expect(routingChoiceMatches(choice(person, workCredential), row(full))).toBe(
    false,
  )
})

test('two readings join only when no organization contradicts', () => {
  const reading = (accountIdentity: string, checkedAt: number) => ({
    accountIdentity,
    checkedAt,
    source: 'poll' as const,
    five_hour: { usedPercent: 10, remainingPercent: 90, checkedAt },
  })
  const joined = joinQuota(
    reading(person, 2),
    reading(`${person}:${org}`, 1),
    3,
  )
  expect(joined.accountIdentity).toBe(`${person}:${org}`)
  expect(() => joinQuota(joined, reading(`${person}:${org2}`, 3), 4)).toThrow(
    QuotaJoinIdentityError,
  )
})

test('two organizations of one person keep separate limits, usage, pins and switches', async () => {
  const f = await vaultAccountFixture(deferCleanup, {
    [mainCredential]: `${person}:${org}`,
    [workCredential]: `${person}:${org2}`,
  })
  const runtime = f.open()
  await runtime.vault.refresh()
  const second = (await account(runtime, workCredential)).id
  expect(second).not.toBe('main')
  await runtime.updateSettings((settings) => {
    settings.killswitch = {
      enabled: true,
      main: { five_hour: 0, seven_day: 0, scoped: 0 },
      accounts: { [second]: { five_hour: 60, seven_day: 0, scoped: 0 } },
    }
    return settings
  })
  await runtime.fetchQuota('main', usage(50, 10).send)
  await runtime.fetchQuota(second, usage(100, 20).send)
  await runtime.drainQuotaPublications()
  const view = await runtime.read()
  const [first, fallback] = ['main', second].map((id) =>
    view.accounts.find((row) => row.id === id),
  )
  if (!first || !fallback) throw new Error('Missing accounts')
  expect(first.quota?.five_hour?.remainingPercent).toBe(50)
  expect(fallback.quota?.five_hour?.remainingPercent).toBe(0)
  expect(nativeAccountPolicy(first, view)).toEqual({ status: 'allowed' })
  expect(nativeAccountPolicy(fallback, view).status).toBe('blocked')
  await runtime.setEnabled(second, false)
  await runtime.vault.refresh()
  expect(await account(runtime, mainCredential)).toMatchObject({
    id: 'main',
    enabled: true,
  })
  expect(await account(runtime, workCredential)).toMatchObject({
    id: second,
    enabled: false,
  })
})

test('one short row that becomes two organizations gives its state to one', async () => {
  const f = await vaultAccountFixture(deferCleanup, {
    [mainCredential]: person,
    [workCredential]: person,
  })
  const runtime = f.open()
  await runtime.vault.refresh()
  expect((await runtime.read()).accounts).toHaveLength(1)
  await runtime.fetchQuota('main', usage(100, 40).send)
  await runtime.drainQuotaPublications()
  f.vault.accounts = {
    [mainCredential]: `${person}:${org}`,
    [workCredential]: `${person}:${org2}`,
  }
  await runtime.vault.refresh()
  expect(await account(runtime, mainCredential)).toMatchObject({
    id: 'main',
    quota: { accountIdentity: `${person}:${org}` },
  })
  expect((await account(runtime, workCredential)).quota).toBeUndefined()
})

const [inOrg, inOrg2] = [`${person}:${org}`, `${person}:${org2}`]

// One person's two records start as one account. The vault then names their
// organizations one record at a time, so one list can name an organization for
// one record and only the person for the other.
for (const [name, steps] of [
  [
    'the serving record changes first',
    [
      { [mainCredential]: inOrg, [workCredential]: person },
      { [mainCredential]: inOrg, [workCredential]: inOrg2 },
    ],
  ],
  [
    'the serving record changes second',
    [
      { [mainCredential]: person, [workCredential]: inOrg2 },
      { [mainCredential]: inOrg, [workCredential]: inOrg2 },
    ],
  ],
] as const)
  test(`main keeps its state while one person's two records change one at a time: ${name}`, async () => {
    const f = await vaultAccountFixture(deferCleanup, {
      [mainCredential]: person,
      [workCredential]: person,
    })
    const runtime = f.open()
    await runtime.vault.refresh()
    const pinned = (await runtime.read()).settings.mainAccountId
    await runtime.fetchQuota('main', usage(100, 40).send)
    await runtime.drainQuotaPublications()
    for (const accounts of steps) {
      f.vault.accounts = accounts
      await runtime.vault.refresh()
      const view = await runtime.read()
      expect(view.settings.mainAccountId).toBe(pinned)
      expect(await account(runtime, mainCredential)).toMatchObject({
        id: 'main',
        accountIdentity: accounts[mainCredential],
        quota: {
          accountIdentity: accounts[mainCredential],
          five_hour: { remainingPercent: 0 },
        },
      })
    }
    const second = await account(runtime, workCredential)
    expect(second.id).not.toBe(pinned)
    expect(second).toMatchObject({ accountIdentity: inOrg2, enabled: true })
    expect(second.quota).toBeUndefined()
  })

for (const [name, serving, lapsed] of [
  ['the serving record is listed first', mainCredential, workCredential],
  ['the serving record is listed second', workCredential, mainCredential],
] as const)
  test(`a login keeps its state when a lapsed record of the same person never changes: ${name}`, async () => {
    const f = await vaultAccountFixture(deferCleanup, {
      [mainCredential]: person,
      [workCredential]: person,
    })
    f.vault.lapsed.add(lapsed)
    const runtime = f.open()
    await runtime.vault.refresh()
    const row = async () =>
      (await runtime.vault.read())?.rows.find(
        (item) => item.credentialId === serving,
      )
    const before = await row()
    expect(before?.aliases).toEqual([lapsed])
    await runtime.fetchQuota('main', usage(100, 40).send)
    await runtime.drainQuotaPublications()

    f.vault.accounts = { ...f.vault.accounts, [serving]: inOrg }
    await runtime.vault.refresh()
    expect(await row()).toMatchObject({
      routeId: before?.routeId,
      addedAt: before?.addedAt,
      accountIdentity: inOrg,
    })
    expect(await account(runtime, serving)).toMatchObject({
      quota: { accountIdentity: inOrg, five_hour: { remainingPercent: 0 } },
    })
  })

/** A chat pinned to main by a version that saved only the person. */
async function personPin(f: Fixture) {
  const now = Date.now()
  const path = join(f.root, 'routing.json')
  const key = createHash('sha256').update('session').digest('hex')
  const text = JSON.stringify({
    version: 1,
    updatedAt: now,
    assignments: {
      [key]: {
        accountId: 'main',
        accountIdentity: person,
        family: 'general',
        affinityModelId: 'claude-sonnet-5',
        assignedAt: now,
        lastSeenAt: now,
        initialInputBytes: 1,
        quotaCheckedAt: 0,
      },
    },
  })
  await writeFile(path, text, { mode: 0o600 })
  const open = () => {
    const router = new StickySessionRouter({ path })
    deferCleanup(() => router.close())
    return router
  }
  const resolve = (
    router: StickySessionRouter,
    identities: Readonly<Record<string, string>>,
    options: { sessionId?: string; place?: boolean } = {},
  ) =>
    router.resolve({
      sessionId: options.sessionId ?? 'session',
      family: 'general',
      modelId: 'claude-sonnet-5',
      candidates: options.place
        ? [
            {
              accountId: 'main',
              order: 0,
              quota: {
                source: 'poll',
                checkedAt: now,
                five_hour: {
                  usedPercent: 10,
                  remainingPercent: 90,
                  checkedAt: now,
                },
                seven_day: {
                  usedPercent: 10,
                  remainingPercent: 90,
                  checkedAt: now,
                },
              },
            },
          ]
        : [],
      retainAccountIds: new Set(Object.keys(identities)),
      accountIdentities: new Map(Object.entries(identities)),
      storage: null,
      inputBytes: 1,
      preserveOnNoCandidate: true,
    })
  const saved = async () =>
    JSON.parse(await readFile(path, 'utf8')).assignments[key].accountIdentity
  return { path, text, open, resolve, saved }
}

test('a main pin that saved only the person is not given to another organization', async () => {
  const pin = await personPin(await vaultAccountFixture(deferCleanup, short))
  const router = pin.open()
  expect(await pin.resolve(router, { main: inOrg2, second: inOrg })).toBeNull()
  expect(await pin.resolve(router, { main: inOrg })).toMatchObject({
    accountId: 'main',
    migrated: false,
  })
})

test('a used pin learns the organization before a second one is added', async () => {
  const pin = await personPin(await vaultAccountFixture(deferCleanup, short))
  const router = pin.open()
  expect(await pin.resolve(router, { main: inOrg })).toMatchObject({
    accountId: 'main',
    assignment: { accountIdentity: inOrg },
  })
  await router.drain()
  // Learning alone doesn't write the file.
  expect(await readFile(pin.path, 'utf8')).toBe(pin.text)
  const both = { main: inOrg, second: inOrg2 }
  expect(await pin.resolve(router, both)).toMatchObject({
    accountId: 'main',
    migrated: false,
  })

  // The next chat's ordinary write saves it, also for a later start.
  await pin.resolve(router, both, { sessionId: 'other chat', place: true })
  await router.drain()
  expect(await pin.saved()).toBe(inOrg)
  expect(await pin.resolve(router, both)).toMatchObject({ accountId: 'main' })
  expect(await pin.resolve(pin.open(), both)).toMatchObject({
    accountId: 'main',
    migrated: false,
  })
  expect(
    await pin.resolve(pin.open(), { main: inOrg2, second: inOrg }),
  ).toBeNull()
})

test('a saved person id names no account while two organizations are present', () => {
  const [a, b] = [`${person}:${org}`, `${person}:${org2}`]
  expect(savedAccountIs(person, a, [a, other])).toBe(true)
  expect(savedAccountIs(person, a, [a, b])).toBe(false)
  expect(savedAccountIs(a, a, [a, b])).toBe(true)
  expect(savedAccountIs(a, b, [a, b])).toBe(false)
  expect(savedAccountIs(a, person, [person])).toBe(true)
})

test('a saved warm-up matches its login by credential and account', () => {
  const key = (identity: string, credential = mainCredential) =>
    JSON.stringify(['vault', identity, credential])
  expect(cacheKeepAccountMatches(key(person), key(`${person}:${org}`))).toBe(
    true,
  )
  expect(
    cacheKeepAccountMatches(
      key(person),
      key(`${person}:${org}`, workCredential),
    ),
  ).toBe(false)
  expect(
    cacheKeepAccountMatches(key(`${person}:${org2}`), key(`${person}:${org}`)),
  ).toBe(false)
  const local = (identity: string) => JSON.stringify(['local', identity, 'row'])
  expect(cacheKeepAccountMatches(local(person), local(other))).toBe(false)
  expect(cacheKeepAccountMatches(key(person), person)).toBe(false)
  expect(cacheKeepAccountMatches(person, `${person}:${org}`)).toBe(true)
  expect(cacheKeepAccountMatches(undefined, undefined)).toBe(true)
  expect(cacheKeepAccountMatches(person, undefined)).toBe(false)
})

/** Limits an older plugin saved before the vault named the organization. */
async function earlierLimits(
  runtime: NativeAccountRuntime,
  accounts: Readonly<Record<string, number>>,
) {
  const written = await runtime.updateSettings((settings) => {
    settings.killswitch = {
      enabled: true,
      main: { five_hour: 5, seven_day: 0, scoped: 0 },
      accounts: Object.fromEntries(
        Object.entries(accounts).map(([id, five_hour]) => [
          id,
          { five_hour, seven_day: 0, scoped: 0 },
        ]),
      ),
    }
    return settings
  })
  expect(written.outcome).toBe('updated')
}

for (const mode of ['user-file', 'legacy'] as const)
  test(`limits saved under the route id from before the organization still apply (${mode} settings)`, async () => {
    const f = await vaultAccountFixture(deferCleanup, long)
    const earlier = vaultRouteId(workCredential, other)
    const text = JSON.stringify({
      killswitch_enabled: true,
      killswitch_account_floors: [
        {
          account: earlier,
          host: 'both',
          five_hour: 60,
          seven_day: 0,
          scoped: 0,
        },
      ],
    })
    if (mode === 'user-file') await writeFile(f.settingsFile, text)
    const runtime = f.open(
      mode === 'user-file' ? await f.openSettings() : undefined,
    )
    await runtime.vault.refresh()
    const work = (await account(runtime, workCredential)).id
    expect(work).not.toBe(earlier)
    await runtime.fetchQuota(work, usage(50, 10).send)
    await runtime.drainQuotaPublications()
    if (mode === 'legacy') await earlierLimits(runtime, { [earlier]: 60 })

    const view = await runtime.read()
    const row = view.accounts.find((item) => item.id === work)
    if (!row) throw new Error('Missing account')
    expect(nativeAccountPolicy(row, view)).toMatchObject({
      quotaPolicyLimits: ['killswitch'],
    })
    // Every reader sees one answer: the request policy, the policy resolved for
    // one model, and the status table.
    const resolved = runtime.resolveSettings?.(
      view.policyStorage,
      'claude-sonnet-5',
    )
    for (const storage of [view.policyStorage, resolved ?? null])
      expect(getKillswitchThresholdsForAccount(storage, work).five_hour).toBe(
        60,
      )
    expect(
      executeKillswitchCommand({
        argumentsText: '',
        config: getKillswitchConfig(view.policyStorage),
        accountIds: [work],
      }).text,
    ).toContain(`| ${work} | ≥ 60%`)
    if (mode === 'user-file')
      expect(await readFile(f.settingsFile, 'utf8')).toBe(text)

    // Limits saved from the menu go under the current route id and win.
    await runtime.updateSettings((settings) => {
      const killswitch = settings.killswitch as {
        accounts: Record<string, unknown>
      }
      expect(Object.keys(killswitch.accounts)).toEqual([earlier])
      return {
        ...settings,
        killswitch: {
          ...killswitch,
          accounts: {
            ...killswitch.accounts,
            [work]: { five_hour: 20, seven_day: 0, scoped: 0 },
          },
        },
      }
    })
    const after = (await runtime.read()).policyStorage
    expect(getKillswitchThresholdsForAccount(after, work).five_hour).toBe(20)
  })

test('earlier limits belong only to the credential they were saved for', async () => {
  const f = await vaultAccountFixture(deferCleanup, {
    [mainCredential]: `${other}:${org}`,
    [workCredential]: `${person}:${org}`,
    'oauth:anthropic:second': `${person}:${org2}`,
  })
  const runtime = f.open()
  await runtime.vault.refresh()
  const first = (await account(runtime, workCredential)).id
  const second = (await account(runtime, 'oauth:anthropic:second')).id
  await earlierLimits(runtime, {
    [vaultRouteId(workCredential, person)]: 60,
    [vaultRouteId('oauth:anthropic:gone', person)]: 70,
  })
  const { policyStorage } = await runtime.read()
  const floor = (id: string) =>
    getKillswitchThresholdsForAccount(policyStorage, id).five_hour
  expect(floor(first)).toBe(60)
  expect(floor(second)).toBe(5)
})

test('an entry that is another account’s own route id is not borrowed', () => {
  const route = vaultRouteId(workCredential, person)
  const vaultRow = (id: string, credentialId: string, uuid: string) => ({
    id,
    type: 'oauth' as const,
    refresh: '',
    claustrumScopedCredentialId: credentialId,
    anthropicAccountUuid: uuid,
  })
  const storage = {
    version: 1 as const,
    killswitch: { enabled: true, accounts: { [route]: { five_hour: 60 } } },
    accounts: [
      vaultRow(route, 'oauth:anthropic:third', `${person}:${org}`),
      vaultRow('new', workCredential, `${person}:${org2}`),
    ],
  }
  expect(withEarlierVaultLimits(storage)).toBe(storage)
})

/** A login whose reply showed the weekly limit used up. */
async function usedUpLogin(accountIdentity: string) {
  const f = await vaultAccountFixture(deferCleanup, {
    ...short,
    [workCredential]: accountIdentity,
  })
  const runtime = f.open()
  await runtime.vault.refresh()
  const confirmed = new ConfirmedRefusals(
    runtime.quotaObservations.includedLimits,
  )
  const receipt = await runtime.vault.authorize(
    (await account(runtime, workCredential)).id,
  )
  confirmed.observeSend({
    login: receipt.credentialId,
    accountIdentity: receipt.accountIdentity,
    model: 'claude-opus-5-5',
    status: 200,
    headers: new Headers({
      'anthropic-ratelimit-unified-7d-utilization': '1.0',
      'anthropic-ratelimit-unified-7d-reset': String(
        Math.ceil(Date.now() / 1000) + 3600,
      ),
    }),
  })
  const blocked = async () => {
    const view = await runtime.read()
    return confirmed.includedLimitBlocker(
      await account(runtime, workCredential),
      { model: 'claude-opus-5-5', storage: view.policyStorage },
    )
  }
  expect(await blocked()).toMatchObject({ limitName: 'weekly' })
  return { f, runtime, blocked }
}

test('a used-up limit stays with a login that only gains its organization', async () => {
  const { f, runtime, blocked } = await usedUpLogin(other)
  await changeOneByOne(f, runtime, { [workCredential]: `${other}:${org}` })
  expect(await blocked()).toMatchObject({ limitName: 'weekly' })
})

test('a sign-in to another organization does not inherit a used-up limit', async () => {
  const { f, runtime, blocked } = await usedUpLogin(`${other}:${org}`)
  await changeOneByOne(f, runtime, { [workCredential]: `${other}:${org2}` })
  expect(await blocked()).toBeUndefined()
  // The first organization's limit is still used up.
  await changeOneByOne(f, runtime, { [workCredential]: `${other}:${org}` })
  expect(await blocked()).toMatchObject({ limitName: 'weekly' })
})
