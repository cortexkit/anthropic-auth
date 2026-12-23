import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fingerprintOf, type PoolRow } from '@cortexkit/common-auth/store'
import { nativeAccountPolicy } from '../native-account-runtime.ts'
import {
  applyNativeMetadataPatch,
  formatNativeAccountState,
  nativeAccountCanServe,
  nativeAccountReadError,
  nativeAccountSettings,
  nativeQuotaFailure,
  projectNativeAccountViews,
} from '../native-account-view.ts'
import { nativeQuotaCodec, toNativeQuotaMap } from '../native-quota-codec.ts'
import type { NativeRuntimeState } from '../native-runtime.ts'
import { type NativePoolPaths, resolveNativePoolPaths } from '../pool-paths.ts'
import { createNativePoolStore } from '../pool-store.ts'
import { QuotaManager } from '../quota-manager.ts'
import { getUseExtraUsage, getWaitForReset } from '../routing.ts'

const paths: NativePoolPaths = {
  storageId: 'a'.repeat(64),
  config: '/synthetic/config',
  state: '/synthetic/state',
  runtime: '/synthetic/runtime',
  roster: '/synthetic/roster',
  journal: '/synthetic/journal',
  legacyConfig: '/synthetic/legacy',
  legacyState: '/synthetic/legacy-state',
}
const uuid = '11111111-2222-4333-8444-555555555555'
const row: PoolRow = {
  id: 'primary-row',
  type: 'oauth',
  enabled: true,
  identity: uuid,
  credentialEpoch: 2,
  hasEntry: true,
  candidate: true,
  needsFirstReading: false,
  stamp: 'bound',
  credential: {
    type: 'oauth',
    access: 'synthetic-secret-access',
    refresh: 'synthetic-secret-refresh',
    expires: 1000,
  },
}
const runtime: NativeRuntimeState = {
  version: 1,
  storageId: paths.storageId,
  accounts: {
    'primary-row': {
      binding: {
        kind: 'local',
        storageId: paths.storageId,
        rowId: row.id,
        credentialEpoch: 1,
        identity: uuid,
      },
      lastUsed: 100,
      prime: { count: 7, inputTokens: 8, outputTokens: 9, since: 1 },
    },
  },
}

test('wait_for_reset reaches request policy without entering the legacy account settings', () => {
  const settings = { mainAccountId: row.id, routing: { waitForReset: true } }
  const snapshot = projectNativeAccountViews({ paths, rows: [row], settings })
  expect(getWaitForReset(snapshot.policyStorage)).toBe(true)
  expect(nativeAccountSettings(settings).routing).toEqual({})
  expect(snapshot.settings.routing).toEqual({})
})

test('use_extra_usage reaches request policy without entering the legacy account settings', () => {
  const settings = { mainAccountId: row.id, routing: { useExtraUsage: true } }
  const snapshot = projectNativeAccountViews({ paths, rows: [row], settings })
  expect(getUseExtraUsage(snapshot.policyStorage)).toBe(true)
  expect(nativeAccountSettings(settings).routing).toEqual({})
  expect(snapshot.settings.routing).toEqual({})
})

test('secret-free native policy projection preserves primary and fallback order without inheriting stale metadata', () => {
  const snapshot = projectNativeAccountViews({
    paths,
    rows: [
      row,
      { ...row, id: 'fallback-b', enabled: false },
      { ...row, id: 'fallback-a' },
    ],
    settings: {
      mainAccountId: row.id,
      relay: { enabled: true, token: 'synthetic-relay-secret' },
      refresh: { enabled: true, mainRefreshLeaseTokenHash: 'secret-old-state' },
      prime: { enabled: true, main: { count: 99 } },
      access: 'synthetic-secret-access',
    },
    runtime,
  })
  expect(snapshot.accounts.map((row) => row.id)).toEqual([
    'main',
    'fallback-b',
    'fallback-a',
  ])
  expect(snapshot.accounts[1]?.enabled).toBe(false)
  expect(snapshot.accounts[0]?.prime).toBeUndefined()
  expect(snapshot.policyStorage.accounts.map((row) => row.id)).toEqual([
    'fallback-b',
    'fallback-a',
  ])
  expect(JSON.stringify(snapshot)).not.toContain('synthetic-secret')
  expect(JSON.stringify(snapshot)).not.toContain('synthetic-relay-secret')
  expect(snapshot.settings.refresh).toEqual({ enabled: true })
  expect(snapshot.settings.prime).toEqual({ enabled: true })
  expect(snapshot.policyStorage.prime?.main).toBeUndefined()
})

test('fallback quota lineage changes on replacement but survives ordinary token rotation without exposing secrets', () => {
  const lineage = (candidate: PoolRow) => {
    const account = projectNativeAccountViews({
      paths,
      rows: [row, candidate],
      settings: { mainAccountId: row.id },
    }).policyStorage.accounts[0]
    return account?.type === 'oauth' ? account.authLineageId : undefined
  }
  const fallback = { ...row, id: 'fallback' }
  const first = lineage(fallback)
  expect(typeof first).toBe('string')
  if (!first) throw new Error('Fallback has no credential lineage')
  expect(first).not.toContain('synthetic-secret')
  const rotated = lineage({
    ...fallback,
    credential: {
      type: 'oauth',
      access: 'rotated-access-secret',
      refresh: 'rotated-refresh-secret',
      expires: 2000,
    },
  })
  expect(rotated).toBe(first)
  expect(rotated).not.toContain('rotated-access-secret')
  expect(rotated).not.toContain('rotated-refresh-secret')
  expect(lineage({ ...fallback, identity: undefined })).toBe(first)
  expect(lineage({ ...fallback, credentialEpoch: 3 })).not.toBe(first)
  expect(lineage({ ...fallback, id: 'another-fallback' })).not.toBe(first)
})

test('a usage check and its reading survive the first account UUID and are dropped when the login is replaced', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-account-view-'))
  const pool = await resolveNativePoolPaths(join(root, 'anthropic-auth.json'))
  const store = createNativePoolStore({ paths: pool, quota: nativeQuotaCodec })
  const login = (name: string) => ({
    type: 'oauth' as const,
    access: `sk-ant-oat01-${name}`,
    refresh: `refresh-${name}`,
    expires: Date.now() + 3_600_000,
  })
  const fallback = async () => {
    const read = await store.read()
    if (read.status !== 'ready') throw new Error('Expected a ready pool')
    const account = projectNativeAccountViews({
      paths: pool,
      rows: read.rows,
      settings: {},
    }).policyStorage.accounts[0]
    if (account?.type !== 'oauth') throw new Error('Expected an OAuth fallback')
    return account
  }
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const manager = new QuotaManager({
    storage: null,
    fetchQuotaSnapshot: async (_request, dispatch) => {
      started.resolve()
      await release.promise
      await dispatch(
        async () => new Response('{}'),
        async () => {},
      )
      const checkedAt = Date.now()
      return {
        checkedAt,
        five_hour: { usedPercent: 25, remainingPercent: 75, checkedAt },
      }
    },
  })
  try {
    await store.initialize()
    await store.add({ id: 'fallback', credential: login('first') })
    const unidentified = await fallback()
    expect(unidentified.anthropicAccountUuid).toBeUndefined()
    const check = manager.refreshFallback('fallback', '', unidentified)
    await started.promise

    // A sidebar redraw seeds the cache from the row after it learns its UUID.
    await store.recordIdentity('fallback', uuid, { credentialEpoch: 1 })
    const identified = await fallback()
    expect(identified.anthropicAccountUuid).toBe(uuid)
    manager.seedFallbacksFromAccounts([identified])
    release.resolve()
    expect((await check).five_hour?.usedPercent).toBe(25)
    expect(
      manager.getFallback('fallback', identified)?.quota.five_hour?.usedPercent,
    ).toBe(25)

    await store.replace('fallback', login('second'), {
      identity: '22222222-2222-4333-8444-555555555555',
    })
    expect(manager.getFallback('fallback', await fallback())).toBeNull()
  } finally {
    release.resolve()
    manager.close()
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('vault primary alias maps to main while runtime scopes and windowless freshness survive', () => {
  const state: NativeRuntimeState = {
    version: 1,
    storageId: paths.storageId,
    accounts: {
      'seeded-primary': {
        binding: {
          kind: 'custody',
          storageId: paths.storageId,
          routeId: 'seeded-primary',
          credentialId: 'oauth:alias',
          accountIdentity: uuid,
          recordVersion: 7,
        },
        quota: {
          limits: [],
          anthropic: {
            version: 1,
            remainingPercent: {},
            scoped: [],
            accountIdentity: uuid,
            source: 'poll',
            checkedAt: 900,
          },
        },
        prime: { count: 3, inputTokens: 4, outputTokens: 5, since: 1 },
      },
    },
  }
  const snapshot = projectNativeAccountViews({
    paths,
    rows: [],
    settings: {
      mainAccountId: 'seeded-primary',
      claustrum: {
        mode: 'claustrum',
        primaryAccount: {
          credentialId: 'oauth:anthropic',
          accountId: uuid,
          state: 'active',
        },
      },
    },
    runtime: state,
    roster: {
      version: 1,
      complete: true,
      rows: [
        {
          routeId: 'seeded-primary',
          credentialId: 'oauth:alias',
          aliases: ['oauth:anthropic'],
          credentialType: 'oauth',
          accountIdentity: uuid,
          state: 'active',
          enabled: true,
          label: 'main',
          addedAt: 0,
        },
      ],
      declined: [],
    },
  })
  expect(snapshot.accounts[0]?.id).toBe('main')
  expect(snapshot.accounts[0]?.quota?.scoped).toEqual([])
  expect(snapshot.policyStorage.quota?.mainQuotaCheckedAt).toBe(900)
  expect(snapshot.policyStorage.prime?.main?.count).toBe(3)
})

test('safe quota error classification excludes 401 and 403 and keeps healthy 429 retry policy', () => {
  for (const status of [401, 403]) {
    const safe = nativeAccountReadError(
      Object.assign(new Error('synthetic-sensitive-body'), { status }),
    )
    expect(safe.status).toBe(status)
    expect(safe.message).not.toContain('synthetic-sensitive-body')
    expect(nativeQuotaFailure(safe, uuid, 100)).toBeUndefined()
  }
  expect(
    nativeQuotaFailure(
      Object.assign(new Error('limited'), { status: 429 }),
      uuid,
      100,
    )?.nextRetryAt,
  ).toBe(60_100)
})

test('native lastUsed publication is monotonic for older asynchronous observations', () => {
  const entry = runtime.accounts['primary-row']
  if (!entry) throw new Error('Missing fixture entry')
  expect(
    applyNativeMetadataPatch({ ...entry, lastUsed: 200 }, { lastUsed: 100 })
      .lastUsed,
  ).toBe(200)
})

for (const lineage of ['current', 'previous', 'unbound'] as const) {
  test(`local account projection keeps only current or unbound refresh errors (${lineage})`, () => {
    if (!row.credential) throw new Error('Expected an OAuth fixture')
    const credentialEpoch = row.credentialEpoch
    if (credentialEpoch === undefined)
      throw new Error('Expected a bound fixture')
    const currentFingerprint = fingerprintOf(row.credential)
    const state: NativeRuntimeState = {
      version: 1,
      storageId: paths.storageId,
      accounts: {
        [row.id]: {
          binding: {
            kind: 'local',
            storageId: paths.storageId,
            rowId: row.id,
            credentialEpoch,
            identity: uuid,
          },
          lastRefreshError: {
            message: 'Synthetic refresh rejection',
            checkedAt: 200,
            nextRetryAt: 10000,
            retryCount: 1,
            accountIdentity: uuid,
            permanent: true,
            ...(lineage === 'unbound'
              ? {}
              : {
                  credentialFingerprint:
                    lineage === 'current' ? currentFingerprint : 'b'.repeat(64),
                }),
          },
          lastUsed: 100,
        },
      },
    }
    const snapshot = projectNativeAccountViews({
      paths,
      rows: [row],
      settings: { mainAccountId: row.id },
      runtime: state,
    })
    expect(snapshot.accounts[0]?.lastUsed).toBe(100)
    if (lineage === 'previous')
      expect(snapshot.accounts[0]?.lastRefreshError).toBeUndefined()
    else expect(snapshot.accounts[0]?.lastRefreshError?.permanent).toBe(true)
    expect(snapshot.accounts[0]?.localAuthDecline).toBe(
      lineage === 'current' ? 'invalid-grant' : undefined,
    )
    expect(JSON.stringify(snapshot)).not.toContain(currentFingerprint)
  })
}

for (const quotaIdentity of [
  uuid,
  undefined,
  '99999999-2222-4333-8444-555555555555',
]) {
  test(`local quota projection rejects readings from another or unknown account (${quotaIdentity ?? 'unbound'})`, () => {
    const quota = toNativeQuotaMap({
      ...(quotaIdentity === undefined
        ? {}
        : { accountIdentity: quotaIdentity }),
      checkedAt: 200,
      five_hour: { usedPercent: 25, remainingPercent: 75, checkedAt: 200 },
      seven_day: { usedPercent: 30, remainingPercent: 70, checkedAt: 200 },
    })
    const snapshot = projectNativeAccountViews({
      paths,
      rows: [{ ...row, quota }],
      settings: { mainAccountId: row.id },
    })
    if (quotaIdentity === uuid) {
      expect(snapshot.accounts[0]?.quota?.five_hour?.usedPercent).toBe(25)
      expect(snapshot.policyStorage.quota?.mainQuota?.accountIdentity).toBe(
        uuid,
      )
    } else {
      expect(snapshot.accounts[0]?.quota).toBeUndefined()
      expect(snapshot.policyStorage.quota?.mainQuota).toBeUndefined()
    }
  })
}

for (const access of ['sk-ant-oat01-synthetic', 'synthetic-api-key', '']) {
  test(`local projection classifies unsupported access without exposing it (${access ? (access.startsWith('sk-ant-oat') ? 'oauth' : 'unsupported') : 'missing'})`, () => {
    const credential = {
      type: 'oauth' as const,
      access,
      refresh: 'synthetic-refresh',
      expires: 1000,
    }
    const snapshot = projectNativeAccountViews({
      paths,
      rows: [{ ...row, credential }],
      settings: { mainAccountId: row.id },
    })
    expect(snapshot.accounts[0]?.state).toBe(
      access && !access.startsWith('sk-ant-oat')
        ? 'unsupported-access'
        : undefined,
    )
    expect(JSON.stringify(snapshot)).not.toContain('synthetic-api-key')
    expect(JSON.stringify(snapshot)).not.toContain('synthetic-refresh')
  })
}

test('account state text explains unsupported access and its remedy and keeps other states', () => {
  const unsupported = projectNativeAccountViews({
    paths,
    rows: [
      {
        ...row,
        credential: {
          type: 'oauth',
          access: 'claustrum-tombstone:v1:anthropic',
          refresh: 'synthetic-refresh',
          expires: 1000,
        },
      },
    ],
    settings: { mainAccountId: row.id },
  }).accounts[0]
  if (!unsupported) throw new Error('Missing projected account')
  const text = formatNativeAccountState(unsupported)
  expect(text).toBe(
    'unsupported credential: the saved access token is not a Claude OAuth token; sign in to this account again',
  )
  expect(text).not.toContain('claustrum-tombstone')
  expect(text).not.toContain('synthetic-refresh')
  expect(formatNativeAccountState({})).toBe('')
  expect(formatNativeAccountState({ state: '' })).toBe('')
  expect(formatNativeAccountState({ state: 'active' })).toBe('active')
  expect(formatNativeAccountState({ state: 'revoked' })).toBe('revoked')
})

for (const roster of [
  undefined,
  { version: 1 as const, complete: false, rows: [], declined: [] },
  { version: 1 as const, complete: true, rows: [], declined: [] },
]) {
  test(`vault projection excludes every local account with ${roster === undefined ? 'missing' : roster.complete ? 'empty' : 'incomplete'} roster and restores them in local mode`, () => {
    const rows: PoolRow[] = [
      row,
      {
        ...row,
        id: 'local-api',
        type: 'api',
        credential: {
          type: 'api',
          apiKey: 'synthetic-local-api-secret',
          baseURL: 'https://example.test',
        },
      },
    ]
    const before = JSON.stringify(rows)
    const settings = { mainAccountId: row.id, claustrum: { mode: 'claustrum' } }
    const snapshot = projectNativeAccountViews({
      paths,
      rows,
      settings,
      runtime,
      roster,
    })
    expect(snapshot.accounts).toEqual([])
    expect(snapshot.policyStorage.accounts).toEqual([])
    expect(JSON.stringify(snapshot)).not.toContain('local-api')
    expect(JSON.stringify(rows)).toBe(before)
    const disconnected = projectNativeAccountViews({
      paths,
      rows,
      settings: { ...settings, claustrum: { mode: 'local' } },
      runtime,
    })
    expect(disconnected.accounts.map((account) => account.id)).toEqual([
      'main',
      'local-api',
    ])
    expect(JSON.stringify(rows)).toBe(before)
  })
}

test('native metadata ignores quota failures at or before the successful observation floor', () => {
  const entry = {
    ...runtime.accounts['primary-row']!,
    quotaErrorClearedAt: 200,
  }
  for (const checkedAt of [199, 200]) {
    const next = applyNativeMetadataPatch(entry, {
      lastQuotaRefreshError: {
        message: 'late failure',
        checkedAt,
        accountIdentity: uuid,
      },
    })
    expect(next.lastQuotaRefreshError).toBeUndefined()
    expect(next.quotaErrorClearedAt).toBe(200)
  }
  expect(
    applyNativeMetadataPatch(entry, {
      lastQuotaRefreshError: {
        message: 'new failure',
        checkedAt: 201,
        accountIdentity: uuid,
      },
    }).lastQuotaRefreshError?.checkedAt,
  ).toBe(201)
})

test('native metadata retains newer quota failures against delayed writers', () => {
  const failure = {
    message: 'new failure',
    checkedAt: 300,
    accountIdentity: uuid,
  }
  const next = applyNativeMetadataPatch(
    { ...runtime.accounts['primary-row']!, lastQuotaRefreshError: failure },
    {
      lastQuotaRefreshError: {
        message: 'old failure',
        checkedAt: 250,
        accountIdentity: uuid,
      },
    },
  )
  expect(next.lastQuotaRefreshError).toEqual(failure)
})

test('native quota clear floors and generations cannot move backward or clear a newer failure', () => {
  const entry = {
    ...runtime.accounts['primary-row']!,
    quotaErrorClearedAt: 250,
    quotaErrorGeneration: 3,
    lastQuotaRefreshError: {
      message: 'new failure',
      checkedAt: 300,
      accountIdentity: uuid,
    },
  }
  const stale = applyNativeMetadataPatch(entry, {
    quotaErrorClearedAt: 200,
    quotaErrorGeneration: 1,
  })
  expect(stale.quotaErrorClearedAt).toBe(250)
  expect(stale.quotaErrorGeneration).toBe(3)
  expect(stale.lastQuotaRefreshError).toEqual(entry.lastQuotaRefreshError)
  const cleared = applyNativeMetadataPatch(entry, { quotaErrorClearedAt: 350 })
  expect(cleared.quotaErrorClearedAt).toBe(350)
  expect(cleared.lastQuotaRefreshError).toBeUndefined()
})

for (const state of ['active', 'needs_reauth', 'revoked', 'expired'] as const) {
  for (const enabled of [true, false]) {
    test(`vault ${state} user-enabled=${enabled} preserves inventory separately from serving eligibility`, () => {
      const snapshot = projectNativeAccountViews({
        paths: { ...paths },
        rows: [],
        settings: {
          claustrum: { mode: 'claustrum' },
          quota: { enabled: false },
        },
        roster: {
          version: 1,
          complete: true,
          declined: [],
          rows: [
            {
              routeId: 'fallback',
              label: 'fallback',
              credentialId: 'oauth:anthropic:fallback',
              credentialType: 'oauth',
              accountIdentity: uuid,
              state,
              enabled,
              addedAt: 0,
            },
          ],
        },
      })
      expect(snapshot.accounts).toHaveLength(1)
      const account = snapshot.accounts[0]!
      expect(account.enabled).toBe(enabled)
      expect(snapshot.policyStorage.accounts[0]?.enabled).toBe(enabled)
      expect(nativeAccountPolicy(account, snapshot).status).toBe(
        enabled && state === 'active' ? 'allowed' : 'blocked',
      )
      expect(formatNativeAccountState(account)).toBe(
        !enabled
          ? 'turned off'
          : state === 'needs_reauth'
            ? 'needs sign-in in the vault'
            : state === 'active'
              ? 'active'
              : 'unavailable in the vault',
      )
    })
  }
}

test('serving predicate separates user permission from vault state for native and policy views', () => {
  for (const state of [
    'active',
    'needs_reauth',
    'expired',
    'revoked',
    undefined,
  ]) {
    for (const enabled of [true, false]) {
      const expected = enabled && state === 'active'
      expect(
        nativeAccountCanServe({ credentialId: 'oauth:roster', enabled, state }),
      ).toBe(expected)
      expect(nativeAccountCanServe({ source: 'vault', enabled, state })).toBe(
        expected,
      )
      expect(
        nativeAccountCanServe({
          enabled,
          claustrumScopedCredentialId: 'oauth:vault',
          claustrumScopedState: state,
        }),
      ).toBe(expected)
    }
  }
  expect(nativeAccountCanServe({ source: 'local', enabled: true })).toBe(true)
  expect(nativeAccountCanServe({ source: 'local', enabled: false })).toBe(false)
  expect(nativeAccountCanServe({})).toBe(true)
  expect(nativeAccountCanServe(undefined)).toBe(false)
})
