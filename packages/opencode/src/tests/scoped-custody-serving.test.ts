import { afterEach, describe, expect, spyOn } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import * as core from '@cortexkit/anthropic-auth-core'
import {
  createNativeAccountRuntime,
  custodyTombstoneOAuth,
  type NativeCustodyClient,
  QuotaManager,
} from '@cortexkit/anthropic-auth-core'
import {
  ClaustrumCredentialError,
  type ScopedInventoryRow,
} from '@cortexkit/claustrum-client'
import { acquireRefreshFileLock } from '@cortexkit/common-auth/fs'
import { nativeVaultPaths } from '../../../core/src/native-vault-paths.ts'
import { createTestLifetimeSuite } from '../../../core/src/tests/test-lifetime.ts'
import {
  recordedTimers,
  watchableVaultClient,
} from '../../../core/src/tests/vault-watch-fixture.ts'
import { AnthropicAuthPlugin } from '../index.ts'
import { LANE_START_REQUEST_HEADER } from '../lane-start'
import { drainSidebarWrites, getSidebarStateFile } from '../sidebar-state.ts'
import {
  migrateNativeOpencodeFixture,
  type NativeOpencodeFixture,
} from './native-fixture.ts'
import { getPluginTestHandles } from './plugin-test-handles'

type PluginHooks = Awaited<ReturnType<typeof AnthropicAuthPlugin>>

// Every environment variable a test body or the migration fixture may set.
// Each body saves and restores all of them, so no path leaks into the next
// test.
const bodyEnvKeys = [
  'OPENCODE_ANTHROPIC_AUTH_FILE',
  'OPENCODE_ANTHROPIC_AUTH_STATE_FILE',
  'OPENCODE_ANTHROPIC_AUTH_ROUTING_STATE_FILE',
  'OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE',
  'OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_CONNECTION_FILE',
  'OPENCODE_ANTHROPIC_AUTH_SIDEBAR_STATE_FILE',
  'OPENCODE_ANTHROPIC_AUTH_CACHEKEEP_REGISTRY_DIR',
  'OPENCODE_ANTHROPIC_AUTH_RPC_DIR',
  'CLAUDE_CONFIG_DIR',
  'OPENCODE_ANTHROPIC_AUTH_DISABLE_PROFILE_HYDRATION',
  'OPENCODE_ANTHROPIC_AUTH_DUMP_DIR',
  'OPENCODE_AUTH_CONTENT',
] as const

const livePlugins = new Set<Set<PluginHooks>>()
// Registered before the lifetime suite's own afterEach: dispose every plugin
// (its timers, vault client and RPC server) before that hook waits for a
// possibly still-running body and removes the body's files.
afterEach(async () => {
  const plugins = [...livePlugins].flatMap((owned) => {
    const current = [...owned]
    owned.clear()
    return current
  })
  await disposeAll(plugins, 'Scoped custody plugin cancellation failed')
})
const lifetimes = createTestLifetimeSuite()
const test = lifetimes.test

async function disposeAll(plugins: PluginHooks[], message: string) {
  const results = await Promise.allSettled(
    plugins.map((plugin) => Promise.resolve().then(() => plugin.dispose?.())),
  )
  const failed = results.filter((result) => result.status === 'rejected')
  if (failed.length)
    throw new AggregateError(
      failed.map((result) => result.reason),
      message,
    )
}

/**
 * Claim a fresh owner-only directory for this body. Teardown first disposes
 * the body's plugins and waits for sidebar writes, then restores fetch and
 * the environment, and only then removes the directory.
 */
async function startBody(prefix: string) {
  const savedFetch = globalThis.fetch
  const savedEnv = new Map(bodyEnvKeys.map((key) => [key, process.env[key]]))
  const plugins = new Set<PluginHooks>()
  livePlugins.add(plugins)
  lifetimes.deferCleanup(async () => {
    const remaining = [...plugins]
    plugins.clear()
    livePlugins.delete(plugins)
    try {
      await disposeAll(remaining, 'Scoped custody plugin cleanup failed')
    } finally {
      await drainSidebarWrites()
      globalThis.fetch = savedFetch
      for (const key of bodyEnvKeys) {
        const value = savedEnv.get(key)
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
  delete process.env.OPENCODE_AUTH_CONTENT
  const root = await mkdtemp(join(tmpdir(), prefix))
  // migrateNativeOpencodeFixture also removes the root once it accepts it;
  // this covers a body that fails before handing the root to it.
  lifetimes.deferCleanup(() => rm(root, { recursive: true, force: true }))
  return { root, plugins }
}

/**
 * Import a legacy scoped-custody seat through the real offline migration. The
 * discovery client lists the same synthetic vault rows the test later serves
 * from, and refuses any credential read, so every receipt a test observes was
 * issued while serving. The returned env is applied for the plugin.
 */
async function migrateScopedSeat(
  root: string,
  options: {
    rows: () => ScopedInventoryRow[]
    legacyConfig: Record<string, unknown>
    token: string
    expectedCredentials: string[]
  },
) {
  let listed = 0
  const discovery: NativeCustodyClient = {
    async listScoped() {
      listed++
      return {
        view: 'migration-discovery',
        rows: options.rows(),
        grants: undefined,
        grantTuples: undefined,
      }
    },
    async getScoped() {
      throw new Error('Migration discovery must not read credential material')
    },
    async reportAuthFailureScoped() {
      throw new Error('Migration discovery must not report credentials')
    },
    close() {},
  }
  const fixture = await migrateNativeOpencodeFixture({
    root,
    lifetime: lifetimes,
    legacyConfig: options.legacyConfig,
    hostAuth: { anthropic: custodyTombstoneOAuth('anthropic') },
    custody: {
      connect: async () => discovery,
      enrollment: { token: options.token, token_generation: 1 },
    },
  })
  expect(listed).toBeGreaterThan(0)
  for (const [key, value] of Object.entries(fixture.env))
    process.env[key] = value
  process.env.OPENCODE_ANTHROPIC_AUTH_DISABLE_PROFILE_HYDRATION = '1'
  // The migrated pool really serves the expected vault rows; a test cannot
  // pass against an empty roster.
  const snapshot = await readNativeAccounts(fixture)
  expect(snapshot.mode).toBe('claustrum')
  expect(
    snapshot.accounts
      .filter((account) => account.source === 'vault')
      .map((account) => account.credentialId)
      .sort(),
  ).toEqual([...options.expectedCredentials].sort())
  return fixture
}

async function readNativeAccounts(fixture: NativeOpencodeFixture) {
  const runtime = createNativeAccountRuntime({
    paths: fixture.paths,
    host: 'opencode',
  })
  try {
    return await runtime.read()
  } finally {
    runtime.close()
  }
}

/** Publish the inventory change independently of the next model request, as the background vault watch does. */
async function publishScopedRoster(
  fixture: NativeOpencodeFixture,
  client: NativeCustodyClient,
) {
  const runtime = createNativeAccountRuntime({
    paths: fixture.paths,
    host: 'opencode',
    vault: { connect: async () => client },
  })
  try {
    await runtime.vault.refresh()
  } finally {
    runtime.close()
  }
}

/** The OpenCode auth entry exactly as the migration left it in host auth. */
function migratedActivation(fixture: NativeOpencodeFixture) {
  return async () =>
    JSON.parse(await readFile(fixture.hostAuthPath, 'utf8')).anthropic
}

async function createPlugin(
  plugins: Set<PluginHooks>,
  fixture: { root: string },
  runtime: Record<string, unknown>,
) {
  const creation = AnthropicAuthPlugin(
    { directory: fixture.root } as never,
    runtime as never,
  )
  lifetimes.trackDetached(creation)
  const plugin = await creation
  plugins.add(plugin)
  return plugin
}

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
}

const MESSAGES_URL = 'https://api.anthropic.com/v1/messages'
const EMPTY_POST = {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-sonnet-5',
    max_tokens: 10,
    messages: [{ role: 'user', content: 'hello' }],
  }),
}

const mainRow: ScopedInventoryRow = {
  id: 'oauth:anthropic',
  accountId: 'provider-main-uuid',
  categories: ['anthropic-native'],
  serves: ['anthropic'],
  providerIds: [],
  chargeBasis: 'unknown',
  chargeBasisSource: 'unknown',
  credentialType: 'oauth',
  refreshAdapter: 'anthropic',
  operations: ['read'],
  state: 'active',
  recordVersion: 10,
  createdAtMs: null,
}

const workRow: ScopedInventoryRow = {
  id: 'oauth:anthropic:work',
  accountId: 'provider-work-uuid',
  categories: ['anthropic-native'],
  serves: ['anthropic'],
  providerIds: [],
  chargeBasis: 'unknown',
  chargeBasisSource: 'unknown',
  credentialType: 'oauth',
  refreshAdapter: 'anthropic',
  operations: ['read'],
  state: 'active',
  recordVersion: 5,
  createdAtMs: null,
}

/**
 * Legacy scoped-custody config for the vault inventory above, with mainRow as
 * the designated primary account, plus any extra legacy fields.
 */
function scopedLegacyConfig(extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    accounts: [],
    quota: { enabled: false },
    claustrum: {
      mode: 'claustrum',
      scopedRoster: true,
      primaryAccount: {
        credentialId: mainRow.id,
        accountId: mainRow.accountId,
        state: 'active',
      },
    },
    ...extra,
  }
}

async function vaultRefusalSeat(
  mode: string,
  shared: boolean,
  single: boolean,
  options: { fallback503?: boolean; afterAsk?: () => void } = {},
) {
  const { root, plugins } = await startBody('opencode-vault-refusal-')
  const rows = single ? [mainRow] : [mainRow, workRow]
  const fixture = await migrateScopedSeat(root, {
    rows: () => [mainRow],
    token: 'cd'.repeat(32),
    expectedCredentials: [mainRow.id],
    legacyConfig: scopedLegacyConfig({
      routing: { mode },
      ...(options.fallback503 && { fallbackOn: [503] }),
    }),
  })
  const listStarted = lifetimes.gate()
  const releaseList = lifetimes.gate()
  let pauseLists = false
  let lists = 0
  const gets: string[] = []
  const sends: string[] = []
  const asks: { offered: string[]; warm?: string }[] = []
  const questionIds: string[] = []
  let refuse: ClaustrumCredentialError | undefined
  let vaultTimeOffset = 0
  const vaultNow = () => Date.now() + vaultTimeOffset
  let refusalAfter401: ClaustrumCredentialError | undefined
  let status: number | undefined
  const client: NativeCustodyClient = {
    async listScoped() {
      if (pauseLists) {
        lists++
        listStarted.open()
        await releaseList.wait
      }
      return {
        view: 'vault-refusal-fixture',
        rows,
        grants: undefined,
        grantTuples: undefined,
      }
    },
    async getScoped({ credentialId }) {
      gets.push(credentialId)
      const row = rows.find(({ id }) => id === credentialId)
      if (!row) throw new Error('Unknown fixture login')
      if (row === mainRow && refuse) {
        if (refuse.code === 'home_unreachable') vaultTimeOffset += 10_000
        throw refuse
      }
      return {
        credentialId,
        material: `sk-ant-oat01-${row.accountId}`,
        accountId: row.accountId,
        recordVersion: row.recordVersion,
        expiresAtMs: vaultNow() + 3_600_000,
      }
    },
    async reportAuthFailureScoped() {},
    close() {},
  }
  if (!single) await publishScopedRoster(fixture, client)
  const key = Symbol.for('cortexkit.routing')
  const globals = globalThis as Record<symbol, unknown>
  const saved = globals[key]
  lifetimes.deferCleanup(() => {
    if (saved === undefined) delete globals[key]
    else globals[key] = saved
  })
  if (!shared) delete globals[key]
  else
    globals[key] = () => ({
      async accountFor(input: {
        request_id: string
        candidates: {
          accounts: { account_id: string; credential_id: string }[]
        }
        warm_credential?: string
      }) {
        const offered = input.candidates.accounts
        asks.push({
          offered: offered.map((account) => account.account_id),
          warm: input.warm_credential,
        })
        questionIds.push(input.request_id)
        options.afterAsk?.()
        return (
          offered.find((account) => account.account_id === mainRow.accountId) ??
          (options.fallback503 ? undefined : offered[0])
        )
      },
      report() {},
    })
  globalThis.fetch = Object.assign(
    async (input: unknown, init?: RequestInit) => {
      if (!String(input).includes('/v1/messages'))
        throw new Error('Unexpected non-message fetch')
      const token = new Headers(init?.headers).get('authorization')
      const row = rows.find(
        (item) => token === `Bearer sk-ant-oat01-${item.accountId}`,
      )
      if (!row) throw new Error('Unexpected credential used to send a message')
      sends.push(row.id)
      if (row === workRow && options.fallback503)
        return new Response('Work could not serve', { status: 503 })
      if (row === mainRow && status) {
        if (status === 401)
          refuse =
            refusalAfter401 ??
            new ClaustrumCredentialError(
              'needs_reauth',
              'auth_required',
              'reauth',
            )
        return Response.json(
          {
            type: 'error',
            error: { type: 'api_error', message: `Synthetic ${status}` },
          },
          { status },
        )
      }
      return Response.json({
        type: 'message',
        content: [{ type: 'text', text: `Answer from ${row.id}` }],
      })
    },
    { preconnect: fetch.preconnect },
  ) as typeof fetch

  const plugin = await createPlugin(plugins, fixture, {
    claustrumScopedConnect: async () => client,
    vaultClock: { now: vaultNow },
    scopedRosterPollIntervalMs: 0,
    cacheKeepAggregateRefreshIntervalMs: 0,
  })
  const loader = await (plugin as any).auth.loader(
    migratedActivation(fixture),
    { models: {} },
  )
  await getPluginTestHandles(plugin).drainDispatchWork()
  const send = async (session = 'ses_vault_refusal', laneStart = false) => {
    const response: Response = await loader.fetch(MESSAGES_URL, {
      ...EMPTY_POST,
      headers: {
        ...EMPTY_POST.headers,
        'x-session-affinity': session,
        ...(laneStart && { [LANE_START_REQUEST_HEADER]: '1' }),
      },
    })
    await response.text()
    return response.status
  }
  return {
    gets,
    sends,
    asks,
    questionIds,
    send,
    listStarted,
    releaseList,
    lists: () => lists,
    start() {
      pauseLists = true
      gets.length = sends.length = asks.length = 0
    },
    refuse(error: ClaustrumCredentialError) {
      refuse = error
    },
    homeAway() {
      // Let any receipt from the fixture's initial reads expire first.
      vaultTimeOffset += 3_600_000
      refuse = new ClaustrumCredentialError(
        'home_unreachable',
        'transient',
        'retry',
      )
    },
    rejectSend(code: number, vaultRefusal?: ClaustrumCredentialError) {
      status = code
      refusalAfter401 = vaultRefusal
    },
  }
}

for (const shared of [false, true]) {
  test(`OC1 moves before sending when the login's home is away (shared: ${shared})`, async () => {
    const f = await vaultRefusalSeat('main-first', shared, false)
    f.start()
    f.homeAway()
    expect(await f.send()).toBe(200)
    expect(f.sends).toEqual([workRow.id])
    expect(f.gets.filter((credential) => credential === mainRow.id)).toEqual([
      mainRow.id,
    ])
    if (shared) {
      expect(f.asks[0]?.offered).toEqual(
        workRow.accountId ? [workRow.accountId] : [],
      )
      expect(f.asks[0]?.warm).not.toBe(mainRow.id)
    }
    expect(await f.send('ses_other_vault_session')).toBe(200)
    expect(f.sends).toEqual([workRow.id, workRow.id])
    expect(f.gets.filter((credential) => credential === mainRow.id)).toEqual([
      mainRow.id,
    ])
    expect(f.lists()).toBe(0)
  })
}

test('OC1 asks a lone login again on the next message when its home is away', async () => {
  const f = await vaultRefusalSeat('main-first', false, true)
  f.start()
  f.homeAway()
  for (let message = 0; message < 2; message++)
    await expect(f.send()).rejects.toThrow(
      "The computer that holds this Claude login can't be reached right now.",
    )
  expect(f.sends).toEqual([])
  expect(f.gets).toEqual([mainRow.id, mainRow.id])
  expect(f.lists()).toBe(0)
})

test('OC1 lane start does not move when the login home is away', async () => {
  const f = await vaultRefusalSeat('main-first', false, false)
  f.start()
  f.homeAway()
  await expect(f.send('ses_vault_refusal', true)).rejects.toThrow(
    'Native custody refused: unavailable',
  )
  expect(f.sends).toEqual([])
  expect(f.gets).toEqual([mainRow.id])
  expect(f.lists()).toBe(0)
})

for (const mode of ['main-first', 'sticky-balanced']) {
  for (const shared of [false, true]) {
    const routing = `${mode}, ${shared ? 'shared' : 'local choice'}`
    test(`vault sign-in loss moves before the send (${routing})`, async () => {
      const f = await vaultRefusalSeat(mode, shared, false)
      expect(await f.send()).toBe(200)
      expect(f.sends).toEqual([mainRow.id])
      expect(f.gets).toEqual(
        mode === 'sticky-balanced'
          ? [
              mainRow.id,
              mainRow.id,
              workRow.id,
              mainRow.id,
              mainRow.id,
              mainRow.id,
            ]
          : [mainRow.id, mainRow.id, mainRow.id],
      )
      f.start()
      f.refuse(
        new ClaustrumCredentialError('needs_reauth', 'auth_required', 'reauth'),
      )
      expect(await f.send()).toBe(200)
      expect(f.sends).toEqual([workRow.id])
      expect(f.gets.filter((credential) => credential === mainRow.id)).toEqual([
        mainRow.id,
      ])
      await f.listStarted.wait
      if (shared) {
        expect(f.asks.at(-1)).toEqual({
          offered: workRow.accountId ? [workRow.accountId] : [],
          warm: undefined,
        })
      }
      expect(await f.send('ses_other_vault_session')).toBe(200)
      expect(f.gets.filter((credential) => credential === mainRow.id)).toEqual([
        mainRow.id,
      ])
      expect(f.lists()).toBe(1)
      f.releaseList.open()
    })

    test(`a proved sign-in loss after a vault 401 moves once (${routing})`, async () => {
      const f = await vaultRefusalSeat(mode, shared, false)
      expect(await f.send()).toBe(200)
      f.start()
      f.rejectSend(401)
      expect(await f.send()).toBe(200)
      expect(f.sends).toEqual([mainRow.id, workRow.id])
      expect(f.gets.at(-1)).toBe(workRow.id)
      f.releaseList.open()
    })

    test(`OC1 vault not_found after a 401 preserves the existing fallback (${routing})`, async () => {
      const f = await vaultRefusalSeat(mode, shared, false)
      expect(await f.send()).toBe(200)
      f.start()
      f.rejectSend(
        401,
        new ClaustrumCredentialError('not_found', 'permanent', 'gone'),
      )
      expect(await f.send()).toBe(200)
      expect(f.sends).toEqual([mainRow.id, workRow.id])
      await f.listStarted.wait
      expect(f.lists()).toBe(1)
    })

    test(`a lone signed-out vault login gives guidance without a list (${routing})`, async () => {
      const f = await vaultRefusalSeat(mode, shared, true)
      expect(await f.send()).toBe(200)
      f.start()
      f.refuse(
        new ClaustrumCredentialError('needs_reauth', 'auth_required', 'reauth'),
      )
      await expect(f.send()).rejects.toThrow(
        'No vault account can serve this request. Open /claude to see which account needs signing in again.',
      )
      expect(f.sends).toEqual([])
      expect(f.gets).toEqual([mainRow.id])
      await f.listStarted.wait
      await expect(f.send()).rejects.toThrow(
        'No vault account can serve this request. Open /claude to see which account needs signing in again.',
      )
      expect(f.gets).toEqual([mainRow.id])
      f.releaseList.open()
    })

    test(`OC1 ambiguous vault refusal does not mark the only login (${routing})`, async () => {
      const f = await vaultRefusalSeat(mode, shared, true)
      f.start()
      f.refuse(new ClaustrumCredentialError('not_found', 'permanent', 'gone'))
      await expect(f.send()).rejects.toThrow(
        'Native custody refused: unavailable',
      )
      expect(f.sends).toEqual([])
      await f.listStarted.wait
      f.gets.length = 0
      await expect(f.send()).rejects.toThrow(
        'Native custody refused: unavailable',
      )
      expect(new Set(f.gets)).toEqual(new Set([mainRow.id]))
      expect(f.lists()).toBe(1)
      f.releaseList.open()
    })
  }
}

describe('OpenCode scoped custody serving', () => {
  test('OC1 fallback-first sends once to work after main signs out', async () => {
    const f = await vaultRefusalSeat('fallback-first', true, false, {
      fallback503: true,
    })
    f.start()
    f.refuse(
      new ClaustrumCredentialError('needs_reauth', 'auth_required', 'reauth'),
    )
    expect(await f.send()).toBe(503)
    expect(f.sends).toEqual([workRow.id])
  })

  test('OC1 sign-in recovery keeps the elapsed routing budget and makes a new question', async () => {
    const clock = Date.now.bind(Date)
    let elapsed = 0
    let recovering = false
    const now = spyOn(Date, 'now').mockImplementation(() => clock() + elapsed)
    lifetimes.deferCleanup(() => now.mockRestore())
    const budgets: number[] = []
    const createRelay = core.createRoutingRelay
    const relay = spyOn(core, 'createRoutingRelay').mockImplementation(
      (...args) => {
        const actual = createRelay(...args)
        const ask = actual.accountFor.bind(actual)
        actual.accountFor = (...input) => {
          const capacity = input[3]?.capacityWait
          if (typeof capacity === 'object')
            budgets.push(capacity.maxInRequestMs)
          return ask(...input)
        }
        return actual
      },
    )
    lifetimes.deferCleanup(() => relay.mockRestore())
    const f = await vaultRefusalSeat('sticky-balanced', true, false, {
      afterAsk: () => {
        if (recovering) elapsed = 210_000
      },
    })
    expect(await f.send()).toBe(200)
    budgets.length = f.questionIds.length = 0
    f.start()
    recovering = true
    f.rejectSend(401)
    expect(await f.send()).toBe(200)
    expect(budgets).toHaveLength(2)
    expect(budgets[0]).toBeGreaterThan(239_000)
    expect(budgets[1]).toBeLessThanOrEqual(30_000)
    expect(budgets[1]).toBeGreaterThan(0)
    expect(f.questionIds).toEqual([expect.any(String), expect.any(String)])
    expect(f.questionIds[1]).not.toBe(f.questionIds[0])
  })

  test('OC1 lane start stops on its signed-out vault login', async () => {
    const f = await vaultRefusalSeat('main-first', false, false)
    expect(await f.send()).toBe(200)
    f.start()
    f.refuse(
      new ClaustrumCredentialError('needs_reauth', 'auth_required', 'reauth'),
    )
    await expect(f.send('ses_vault_refusal', true)).rejects.toThrow(
      'This Claude login needs a new sign-in.',
    )
    expect(f.gets).toEqual([mainRow.id])
    expect(f.sends).toEqual([])
  })

  for (const status of [400, 402, 403]) {
    test(`OC1 vault routing keeps provider ${status} behavior`, async () => {
      const f = await vaultRefusalSeat('main-first', false, false)
      f.start()
      f.rejectSend(status)
      expect(await f.send()).toBe(status === 403 ? 200 : status)
      expect(f.sends).toEqual(
        status === 403 ? [mainRow.id, workRow.id] : [mainRow.id],
      )
      expect(f.lists()).toBe(0)
    })
  }

  test('OC1 a temporary vault refusal does not send on another login', async () => {
    const f = await vaultRefusalSeat('main-first', true, false)
    expect(await f.send()).toBe(200)
    f.start()
    f.refuse(
      new ClaustrumCredentialError(
        'credential_unavailable',
        'transient',
        'retry',
      ),
    )
    await expect(f.send()).rejects.toThrow(
      'Native custody refused: unavailable',
    )
    expect(new Set(f.gets)).toEqual(new Set([mainRow.id]))
    expect(f.sends).toEqual([])
    expect(f.lists()).toBe(0)
  })

  test('project leases share one real vault poller and survive a disposing predecessor', async () => {
    const { root, plugins } = await startBody('opencode-shared-consumer-')
    const fixture = await migrateScopedSeat(root, {
      rows: () => [mainRow],
      token: 'aa'.repeat(32),
      expectedCredentials: [mainRow.id],
      legacyConfig: scopedLegacyConfig(),
    })
    const counts = { connects: 0, lists: 0, gets: 0, closes: 0 }
    const nextList = () => {
      const arrived = lifetimes.gate()
      arrivals.push(arrived.open)
      return arrived.wait
    }
    const arrivals: Array<() => void> = []
    const client: NativeCustodyClient = {
      async listScoped() {
        counts.lists++
        arrivals.shift()?.()
        return {
          view: 'shared-consumer',
          rows: [mainRow],
          grants: undefined,
          grantTuples: undefined,
        }
      },
      async getScoped(input) {
        counts.gets++
        return {
          credentialId: input.credentialId,
          accountId: mainRow.accountId,
          material: `fresh-scoped-${counts.gets}`,
          recordVersion: mainRow.recordVersion,
          expiresAtMs: Date.now() + 3_600_000,
        }
      },
      async reportAuthFailureScoped() {},
      close() {
        counts.closes++
      },
    }
    const authorizations: string[] = []
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('/v1/messages')) {
        authorizations.push(
          new Headers(init?.headers).get('authorization') ?? '',
        )
        return Response.json({
          id: 'shared-message',
          type: 'message',
          content: [],
        })
      }
      return Response.json({})
    }) as typeof fetch
    const intervals = new Set<ReturnType<typeof setInterval>>()
    const polls = new Set<ReturnType<typeof setInterval>>()
    const pollMs = 1000
    const overrides = {
      claustrumScopedConnect: async () => {
        counts.connects++
        return client
      },
      scopedRosterPollIntervalMs: pollMs,
      cacheKeepAggregateRefreshIntervalMs: 0,
      setInterval: ((fn: () => void, ms: number) => {
        const timer = setInterval(fn, ms)
        intervals.add(timer)
        if (ms === pollMs) polls.add(timer)
        return timer
      }) as typeof setInterval,
      clearInterval: ((timer: ReturnType<typeof setInterval>) => {
        intervals.delete(timer)
        polls.delete(timer)
        clearInterval(timer)
      }) as typeof clearInterval,
    }
    // The injection wraps real timers; teardown also owns them if an assertion fails.
    lifetimes.deferCleanup(() => {
      for (const timer of intervals) clearInterval(timer)
      intervals.clear()
      polls.clear()
    })
    const instances: PluginHooks[] = []
    for (let index = 0; index < 3; index++) {
      const plugin = await createPlugin(
        plugins,
        { root: join(root, `project-${index}`) },
        overrides,
      )
      await getPluginTestHandles(plugin).fallbackRefreshReady
      instances.push(plugin)
    }
    expect(counts.connects).toBe(1)
    expect(counts.lists).toBe(1)
    expect(polls.size).toBe(1)
    for (let tick = 0; tick < 2; tick++) {
      const before = counts.lists
      await nextList()
      expect(counts.lists).toBe(before + 1)
    }
    for (const plugin of instances.slice(0, 2)) {
      await plugin.dispose?.()
      plugins.delete(plugin)
    }
    expect(counts.closes).toBe(0)
    expect(polls.size).toBe(1)
    await nextList()
    const predecessor = instances[2]!
    const transport = await (predecessor as any).auth.loader(
      migratedActivation(fixture),
      { models: {} },
    )
    const sent = await transport.fetch(MESSAGES_URL, EMPTY_POST)
    expect(sent.status).toBe(200)
    await sent.text()
    const entered = lifetimes.gate()
    const release = lifetimes.gate()
    const vault = getPluginTestHandles(predecessor).scopedRuntime
    const originalPublish = vault.publish.bind(vault)
    const publication = spyOn(vault, 'publish').mockImplementation(
      async (...args: Parameters<typeof vault.publish>) => {
        entered.open()
        await release.wait
        return originalPublish(...args)
      },
    )
    lifetimes.deferCleanup(() => publication.mockRestore())
    // A second served request owns a detached usage write that blocks only its disposer.
    const second = await transport.fetch(MESSAGES_URL, EMPTY_POST)
    await second.text()
    await entered.wait
    let disposed = false
    const disposing = Promise.resolve(predecessor.dispose?.()).then(() => {
      disposed = true
    })
    lifetimes.trackDetached(disposing)
    const successor = await createPlugin(
      plugins,
      { root: join(root, 'project-2') },
      overrides,
    )
    await getPluginTestHandles(successor).fallbackRefreshReady
    expect(disposed).toBe(false)
    release.open()
    await disposing
    plugins.delete(predecessor)
    expect(counts.closes).toBe(0)
    expect(polls.size).toBe(1)
    publication.mockRestore()
    const newTransport = await (successor as any).auth.loader(
      migratedActivation(fixture),
      { models: {} },
    )
    const third = await newTransport.fetch(MESSAGES_URL, EMPTY_POST)
    await third.text()
    expect(third.status).toBe(200)
    expect(new Set(authorizations).size).toBe(3)
    expect(
      authorizations.every((value) => /^Bearer fresh-scoped-\d+$/.test(value)),
    ).toBe(true)
    await nextList()
    await successor.dispose?.()
    plugins.delete(successor)
    expect(counts.closes).toBe(1)
    expect(polls.size).toBe(0)
    expect(intervals.size).toBe(0)
  }, 15_000)

  for (const outcome of ['watching', 'fallback'] as const)
    test(`OpenCode 1 lists the vault every five minutes only while a vault watch is open (${outcome})`, async () => {
      const { root, plugins } = await startBody('opencode-vault-watch-')
      const fixture = await migrateScopedSeat(root, {
        rows: () => [mainRow],
        token: 'ab'.repeat(32),
        expectedCredentials: [mainRow.id],
        legacyConfig: scopedLegacyConfig(),
      })
      const client: NativeCustodyClient = {
        listScoped: async () => ({
          view: 'oc1-watch',
          rows: [mainRow],
          grants: undefined,
          grantTuples: undefined,
        }),
        getScoped: async () => {
          throw new Error('no credential read expected')
        },
        reportAuthFailureScoped: async () => {},
        close: () => {},
      }
      const vault = watchableVaultClient(client, lifetimes.gate)
      const timers = recordedTimers(lifetimes.deferCleanup)
      // No poll override: the plugin's own 2 s roster poll.
      const plugin = await createPlugin(plugins, fixture, {
        claustrumScopedConnect: async () => client,
        cacheKeepAggregateRefreshIntervalMs: 0,
        setInterval: timers.setInterval,
        clearInterval: timers.clearInterval,
      })
      await getPluginTestHandles(plugin).fallbackRefreshReady
      const watch = await vault.nth(0)
      const poll = timers.created.find((timer) => timer.ms === 2_000)
      expect(poll && timers.live(poll.handle)).toBe(true)
      const before = timers.created.length
      if (outcome === 'watching') watch.notify('oc1-watch')
      else watch.finish({ kind: 'unsupported' })
      await new Promise((resolve) => setTimeout(resolve, 0))
      const added = timers.created
        .slice(before)
        .map((timer) => timer.ms)
        .filter((ms) => ms === 2_000 || ms === 5 * 60_000)
      if (outcome === 'watching') {
        expect(added).toEqual([5 * 60_000])
        expect(poll && timers.live(poll.handle)).toBe(false)
      } else {
        expect(added).toEqual([])
        expect(poll && timers.live(poll.handle)).toBe(true)
      }
    })

  test('native vault quota identity rejects an unbound receipt without a legacy roster flag', async () => {
    const { root, plugins } = await startBody('opencode-vault-identity-')
    const fixture = await migrateScopedSeat(root, {
      rows: () => [mainRow],
      token: 'fd'.repeat(32),
      expectedCredentials: [mainRow.id],
      legacyConfig: scopedLegacyConfig(),
    })
    expect(
      (await readNativeAccounts(fixture)).policyStorage.claustrum?.scopedRoster,
    ).toBeUndefined()
    const client: NativeCustodyClient = {
      listScoped: async () => ({
        view: 'identity',
        rows: [mainRow],
        grants: undefined,
        grantTuples: undefined,
      }),
      getScoped: async () => {
        throw new Error('no credential read expected')
      },
      reportAuthFailureScoped: async () => {},
      close: () => {},
    }
    const plugin = await createPlugin(plugins, fixture, {
      claustrumScopedConnect: async () => client,
      scopedRosterPollIntervalMs: 0,
    })
    const resolveIdentity =
      getPluginTestHandles(plugin).resolveMainQuotaIdentity
    if (typeof resolveIdentity !== 'function')
      throw new Error('missing identity test hook')
    expect(await resolveIdentity('unbound-access')).toMatchObject({
      stale: true,
      state: 'on-identity-mismatch',
    })
  })

  test('vault loader does not freeze a repairable host slot or enrollment refusal', async () => {
    const { root, plugins } = await startBody('opencode-vault-live-admission-')
    const fixture = await migrateScopedSeat(root, {
      rows: () => [mainRow],
      token: 'fb'.repeat(32),
      expectedCredentials: [mainRow.id],
      legacyConfig: scopedLegacyConfig(),
    })
    const client: NativeCustodyClient = {
      listScoped: async () => ({
        view: 'live',
        rows: [mainRow],
        grants: undefined,
        grantTuples: undefined,
      }),
      getScoped: async ({ credentialId }) => ({
        credentialId,
        accountId: mainRow.accountId!,
        material: 'live-access',
        recordVersion: 10,
        expiresAtMs: Date.now() + 3_600_000,
      }),
      reportAuthFailureScoped: async () => {},
      close: () => {},
    }
    globalThis.fetch = (async (_input: unknown, _init?: RequestInit) =>
      Response.json({ content: [] })) as typeof fetch
    const hostBytes = await readFile(fixture.hostAuthPath, 'utf8')
    const enrollmentBytes = await readFile(fixture.enrollmentPath, 'utf8')
    await writeFile(
      fixture.hostAuthPath,
      JSON.stringify({
        anthropic: { type: 'oauth', access: 'separate-login' },
      }),
    )
    await writeFile(fixture.enrollmentPath, '{broken')
    const plugin = await createPlugin(plugins, fixture, {
      claustrumScopedConnect: async () => client,
      scopedRosterPollIntervalMs: 0,
    })
    if (!plugin.auth?.loader) throw new Error('missing auth loader')
    const loader = await plugin.auth.loader(migratedActivation(fixture), {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'custom',
      env: [],
      options: {},
      models: {},
    })
    if (!loader.fetch) throw new Error('missing fetch')
    await expect(loader.fetch(MESSAGES_URL, EMPTY_POST)).rejects.toThrow()
    await writeFile(fixture.enrollmentPath, enrollmentBytes)
    await expect(loader.fetch(MESSAGES_URL, EMPTY_POST)).rejects.toThrow(
      'OpenCode holds a separate Anthropic login',
    )
    await writeFile(fixture.hostAuthPath, hostBytes)
    expect((await loader.fetch(MESSAGES_URL, EMPTY_POST)).status).toBe(200)
  })

  for (const recoverBeforeDeadline of [true, false]) {
    test(`vault request waits for a missing roster and ${recoverBeforeDeadline ? 'serves' : 'refuses within two seconds then recovers'}`, async () => {
      const { root, plugins } = await startBody('opencode-vault-roster-wait-')
      const fixture = await migrateScopedSeat(root, {
        rows: () => [mainRow],
        token: 'fc'.repeat(32),
        expectedCredentials: [mainRow.id],
        legacyConfig: scopedLegacyConfig(),
      })
      await rm(nativeVaultPaths(fixture.paths).roster)
      const discovery = lifetimes.gate()
      const entered = lifetimes.gate()
      const client: NativeCustodyClient = {
        listScoped: async () => {
          entered.open()
          await discovery.wait
          return {
            view: 'ready',
            rows: [mainRow],
            grants: undefined,
            grantTuples: undefined,
          }
        },
        getScoped: async ({ credentialId }) => ({
          credentialId,
          accountId: mainRow.accountId!,
          material: 'ready-access',
          recordVersion: 10,
          expiresAtMs: Date.now() + 3_600_000,
        }),
        reportAuthFailureScoped: async () => {},
        close: () => {},
      }
      let sends = 0
      globalThis.fetch = (async (_input: unknown, _init?: RequestInit) => {
        sends++
        return Response.json({ content: [] })
      }) as typeof fetch
      const plugin = await createPlugin(plugins, fixture, {
        claustrumScopedConnect: async () => client,
        scopedRosterPollIntervalMs: 0,
      })
      if (!plugin.auth?.loader) throw new Error('missing auth loader')
      const loader = await plugin.auth.loader(migratedActivation(fixture), {
        id: 'anthropic',
        name: 'Anthropic',
        source: 'custom',
        env: [],
        options: {},
        models: {},
      })
      if (!loader.fetch) throw new Error('missing fetch')
      await entered.wait
      const requestWaiting = lifetimes.gate()
      const vault = getPluginTestHandles(plugin).scopedRuntime
      const refresh = Reflect.get(vault, 'refresh')
      if (typeof refresh !== 'function')
        throw new Error('missing vault refresh')
      Reflect.set(vault, 'refresh', (...args: unknown[]) => {
        requestWaiting.open()
        return Reflect.apply(refresh, vault, args)
      })
      lifetimes.deferCleanup(() => {
        Reflect.set(vault, 'refresh', refresh)
      })
      const started = performance.now()
      const request = loader.fetch(MESSAGES_URL, EMPTY_POST)
      lifetimes.trackDetached(
        request.then(
          () => {},
          () => {},
        ),
      )
      try {
        if (recoverBeforeDeadline) {
          await requestWaiting.wait
          discovery.open()
          expect((await request).status).toBe(200)
        } else {
          await expect(request).rejects.toMatchObject({
            message:
              'No vault account can serve this request. Open /claude to see why.',
          })
          // Discovery stays closed through the refusal, so the full
          // two-second admission budget elapses first: removing or shortening
          // that production budget fails the wait below. There is
          // deliberately no upper bound — a loaded runner only makes a
          // correct wait longer.
          expect(performance.now() - started).toBeGreaterThanOrEqual(1900)
          expect(sends).toBe(0)
          discovery.open()
          await getPluginTestHandles(plugin).fallbackRefreshReady
          expect((await loader.fetch(MESSAGES_URL, EMPTY_POST)).status).toBe(
            200,
          )
        }
      } finally {
        discovery.open()
      }
    })
  }

  for (const mode of [
    'main-first',
    'fallback-first',
    'sticky-balanced',
  ] as const) {
    test(`vault admission recovers per request with an inactive main in ${mode}`, async () => {
      const { root, plugins } = await startBody('opencode-vault-admission-')
      let rows: ScopedInventoryRow[] = [
        { ...mainRow, state: 'needs_reauth' },
        workRow,
      ]
      const fixture = await migrateScopedSeat(root, {
        rows: () => rows,
        token: 'fa'.repeat(32),
        expectedCredentials: [mainRow.id, workRow.id],
        legacyConfig: scopedLegacyConfig({
          routing: { mode },
          accounts: [
            {
              id: 'work',
              label: 'work',
              type: 'oauth',
              enabled: true,
              refresh: '',
              claustrumScopedCredentialId: workRow.id,
              anthropicAccountUuid: workRow.accountId,
              claustrumScopedState: 'active',
            },
          ],
        }),
      })
      const client: NativeCustodyClient = {
        listScoped: async () => ({
          view: 'admission',
          rows,
          grants: undefined,
          grantTuples: undefined,
        }),
        getScoped: async ({ credentialId }) => {
          const row = rows.find((row) => row.id === credentialId)
          if (row?.state !== 'active') throw new Error('not-active')
          return {
            credentialId,
            accountId: row.accountId!,
            material: `admission-${credentialId}`,
            recordVersion: row.recordVersion,
            expiresAtMs: Date.now() + 3_600_000,
          }
        },
        reportAuthFailureScoped: async () => {},
        close: () => {},
      }
      const served: string[] = []
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        if (String(input).includes('/api/oauth/usage'))
          return Response.json({
            five_hour: { utilization: 0 },
            seven_day: { utilization: 0 },
          })
        served.push(new Headers(init?.headers).get('authorization') ?? '')
        return Response.json({ content: [] })
      }) as typeof fetch
      const plugin = await createPlugin(plugins, fixture, {
        claustrumScopedConnect: async () => client,
        scopedRosterPollIntervalMs: 0,
      })
      if (!plugin.auth?.loader) throw new Error('missing auth loader')
      const loader = await plugin.auth.loader(migratedActivation(fixture), {
        id: 'anthropic',
        name: 'Anthropic',
        source: 'custom',
        env: [],
        options: {},
        models: {},
      })
      if (!loader.fetch) throw new Error('missing provider fetch')
      expect((await loader.fetch(MESSAGES_URL, EMPTY_POST)).status).toBe(200)
      expect(served).toEqual([`Bearer admission-${workRow.id}`])

      // Re-login changes vault inventory, while the same Anthropic request
      // handler and OpenCode auth.json activation entry remain installed.
      rows = [
        { ...mainRow, recordVersion: 11 },
        { ...workRow, state: 'needs_reauth' },
      ]
      await publishScopedRoster(fixture, client)
      expect((await loader.fetch(MESSAGES_URL, EMPTY_POST)).status).toBe(200)
      expect(served.at(-1)).toBe(`Bearer admission-${mainRow.id}`)

      rows = rows.map((row) => ({ ...row, state: 'needs_reauth' }))
      await publishScopedRoster(fixture, client)
      for (let attempt = 0; attempt < 2; attempt++)
        await expect(
          loader.fetch(MESSAGES_URL, EMPTY_POST),
        ).rejects.toMatchObject({
          message:
            'No vault account can serve this request. Open /claude to see which account needs signing in again.',
        })
      expect(served).toHaveLength(2)
      rows = [
        { ...mainRow, recordVersion: 12 },
        { ...workRow, state: 'needs_reauth' },
      ]
      expect((await loader.fetch(MESSAGES_URL, EMPTY_POST)).status).toBe(200)
      expect(served.at(-1)).toBe(`Bearer admission-${mainRow.id}`)
    })
  }

  test('serves requests using scoped receipts and dynamically adopts newly logged-in accounts without restart', async () => {
    const { root, plugins } = await startBody('opencode-scoped-serving-')
    const rows = [mainRow, workRow]
    const fixture = await migrateScopedSeat(root, {
      rows: () => [...rows],
      token: 'aa'.repeat(32),
      expectedCredentials: [mainRow.id, workRow.id],
      legacyConfig: {
        version: 1,
        claustrum: {
          mode: 'claustrum',
          scopedRoster: true,
          primaryAccount: {
            credentialId: mainRow.id,
            accountId: mainRow.accountId,
            state: 'active',
          },
        },
        dump: { enabled: true },
        accounts: [
          {
            id: 'work',
            label: 'work',
            type: 'oauth',
            enabled: true,
            refresh: '',
            claustrumScopedCredentialId: workRow.id,
            anthropicAccountUuid: workRow.accountId,
            claustrumScopedState: 'active',
          },
        ],
      },
    })
    const dumpDir = join(fixture.root, 'dumps')
    process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir

    const gets: Array<{ credentialId: string }> = []
    const reports: Array<{
      credentialId: string
      recordVersion: number
      providerStatus: number
    }> = []

    const scopedClient: NativeCustodyClient = {
      listScoped: async () => ({
        view: `view-${rows.length}`,
        rows: [...rows],
        grants: undefined,
        grantTuples: undefined,
      }),
      getScoped: async (input) => {
        gets.push(input)
        const row = rows.find((r) => r.id === input.credentialId)
        return {
          credentialId: input.credentialId,
          accountId: row?.accountId ?? 'unknown',
          material: `scoped-access-${input.credentialId}`,
          recordVersion: row?.recordVersion ?? 1,
          expiresAtMs: Date.now() + 3_600_000,
        }
      },
      reportAuthFailureScoped: async (input) => {
        reports.push(input)
      },
      close: () => {},
    }

    const authorizations: string[] = []
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/oauth/usage')) {
        return Response.json({
          five_hour: { utilization: 10 },
          seven_day: { utilization: 10 },
        })
      }
      if (url.includes('/v1/messages')) {
        authorizations.push(
          new Headers(init?.headers).get('authorization') ?? '',
        )
        return new Response(
          '{"id":"msg_1","type":"message","content":[{"type":"text","text":"hello"}]}',
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const plugin = await createPlugin(plugins, fixture, {
      claustrumScopedConnect: async () => scopedClient,
    })

    const result = await (plugin as any).auth.loader(
      migratedActivation(fixture),
      { models: {} } as any,
    )

    // 1. Initial request uses the main account's vault credential
    const firstResponse = await result.fetch(MESSAGES_URL, EMPTY_POST)
    expect(firstResponse.status).toBe(200)
    expect(authorizations).toHaveLength(1)
    expect(authorizations[0]).toBe('Bearer scoped-access-oauth:anthropic')
    expect(gets.some((g) => g.credentialId === 'oauth:anthropic')).toBe(true)
    await firstResponse.text()
    await drainSidebarWrites()
    // Settle detached quota-observation saves before listing, so their
    // runtime staging files are already renamed away when the scan runs.
    await getPluginTestHandles(plugin).scopedRuntime.drainQuotaPublications()
    // Neither the served access token nor the enrollment token may reach any
    // file the plugin or the migration wrote: pool config, state, runtime,
    // roster, journal, host auth, sidebar or request dumps. Only the
    // enrollment file itself holds the enrollment token.
    const dumps = await readdir(dumpDir)
    expect(dumps.length).toBeGreaterThan(0)
    // The per-send lastUsed save runs detached (the host gets its response
    // first) in the plugin's usage publisher, which no test handle drains.
    // Its runtime staging file (`<leaf>.native-runtime.<uuid>.partial`) can
    // therefore be listed just before it is renamed away, making the read
    // throw ENOENT. Re-list and re-read until one listing reads completely
    // instead of racing that rename. A released lock file still reads as
    // empty (it held no persistent data); any other vanished file retries
    // the whole listing, and a directory that never settles fails the test.
    // The listing itself can race too: a lock's `.evicting` marker directory
    // can be removed while the recursive listing walks into it.
    // Staging files are never skipped: skipping them would let a first-time
    // write's content escape the leak check.
    async function scanWrittenFiles() {
      const maxScanPasses = 10
      let passes = 0
      for (;;) {
        passes++
        try {
          const written = (await filesUnder(fixture.root)).filter(
            (path) => path !== fixture.enrollmentPath,
          )
          const serialized = (
            await Promise.all(
              written.map((path) =>
                readFile(path, 'utf8').catch((error: unknown) => {
                  if (
                    path.endsWith('.lock') &&
                    (error as NodeJS.ErrnoException).code === 'ENOENT'
                  )
                    return ''
                  throw error
                }),
              ),
            )
          ).join('\n')
          return { written, serialized, passes }
        } catch (error) {
          if (
            passes >= maxScanPasses ||
            (error as NodeJS.ErrnoException)?.code !== 'ENOENT'
          )
            throw error
        }
      }
    }
    const clean = await scanWrittenFiles()
    for (const path of [
      fixture.paths.config,
      fixture.paths.runtime,
      fixture.paths.roster,
      fixture.paths.journal,
      fixture.hostAuthPath,
      getSidebarStateFile(),
      ...dumps.map((name) => join(dumpDir, name)),
    ])
      expect(clean.written).toContain(path)
    expect(clean.serialized).not.toContain('scoped-access-oauth:anthropic')
    expect(clean.serialized).not.toContain('aa'.repeat(32))
    // The scan above must actually read file contents: planting the served
    // access token in an already-written dump has to show up in a rescan.
    // The planted bytes are removed again so later steps see clean dumps.
    const plantedPath = join(dumpDir, dumps[0]!)
    const plantedOriginal = await readFile(plantedPath, 'utf8')
    await writeFile(
      plantedPath,
      `${plantedOriginal}scoped-access-oauth:anthropic`,
    )
    try {
      expect((await scanWrittenFiles()).serialized).toContain(
        'scoped-access-oauth:anthropic',
      )
    } finally {
      await writeFile(plantedPath, plantedOriginal)
    }

    // 2. Simulate user adding a 3rd account via `ck auth login`
    const personalRow: ScopedInventoryRow = {
      id: 'oauth:anthropic:personal',
      accountId: 'provider-personal-uuid',
      categories: ['anthropic-native'],
      serves: ['anthropic'],
      providerIds: [],
      chargeBasis: 'unknown',
      chargeBasisSource: 'unknown',
      credentialType: 'oauth',
      refreshAdapter: 'anthropic',
      operations: ['read'],
      state: 'active',
      recordVersion: 1,
      createdAtMs: null,
    }
    // Wait for startup discovery before adding the row; otherwise a refresh
    // could reuse the earlier results and miss the added account.
    await getPluginTestHandles(plugin).fallbackRefreshReady
    rows.push(personalRow)

    // Trigger discovery refresh (simulating background poll)
    const runtime = getPluginTestHandles(plugin).scopedRuntime
    expect(runtime).toBeDefined()
    await runtime.refresh()

    // 3. The native account view now serves the new vault account.
    const updated = await readNativeAccounts(fixture)
    const personalAccount = updated.accounts.find(
      (account) => account.accountIdentity === 'provider-personal-uuid',
    )
    expect(personalAccount).toBeDefined()
    expect(personalAccount?.source).toBe('vault')
    expect(personalAccount?.credentialId).toBe('oauth:anthropic:personal')
    expect(personalAccount?.state).toBe('active')
    expect(reports).toEqual([])
  })

  test('reports upstream 401 auth failure to Claustrum with exact served record version', async () => {
    const { root, plugins } = await startBody('opencode-scoped-401-')
    const fixture = await migrateScopedSeat(root, {
      rows: () => [mainRow],
      token: 'bb'.repeat(32),
      expectedCredentials: [mainRow.id],
      legacyConfig: {
        version: 1,
        claustrum: {
          mode: 'claustrum',
          scopedRoster: true,
          primaryAccount: {
            credentialId: mainRow.id,
            accountId: mainRow.accountId,
            state: 'active',
          },
        },
        accounts: [],
      },
    })

    const reports: Array<{
      credentialId: string
      recordVersion: number
      providerStatus: number
    }> = []
    const scopedClient: NativeCustodyClient = {
      listScoped: async () => ({
        view: 'v1',
        rows: [mainRow],
        grants: undefined,
        grantTuples: undefined,
      }),
      getScoped: async (input) => ({
        credentialId: input.credentialId,
        accountId: mainRow.accountId,
        material: 'revoked-token',
        recordVersion: 10,
        expiresAtMs: Date.now() + 3_600_000,
      }),
      reportAuthFailureScoped: async (input) => {
        reports.push(input)
      },
      close: () => {},
    }

    let modelSends = 0
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      if (url.includes('/api/oauth/usage')) {
        return Response.json({
          five_hour: { utilization: 10 },
          seven_day: { utilization: 10 },
        })
      }
      modelSends++
      return new Response(
        '{"type":"error","error":{"type":"authentication_error"}}',
        {
          status: 401,
          headers: { 'content-type': 'application/json' },
        },
      )
    }) as typeof fetch

    const plugin = await createPlugin(plugins, fixture, {
      claustrumScopedConnect: async () => scopedClient,
    })

    const result = await (plugin as any).auth.loader(
      migratedActivation(fixture),
      { models: {} } as any,
    )

    await result.fetch(MESSAGES_URL, EMPTY_POST).catch(() => {})

    expect(modelSends).toBe(1)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      credentialId: 'oauth:anthropic',
      recordVersion: 10,
      providerStatus: 401,
    })
  })
})

test('Claustrum mode without a scoped roster refuses to serve even with legacy local fallback material', async () => {
  // Deliberately not migrated: legacy handle bindings have no native
  // authority, so serving must refuse before any upstream request and must
  // leave the legacy material untouched.
  const { root, plugins } = await startBody('opencode-legacy-refusal-')
  process.env.OPENCODE_ANTHROPIC_AUTH_DISABLE_PROFILE_HYDRATION = '1'
  const storagePath = join(root, 'anthropic-auth.json')
  process.env.OPENCODE_ANTHROPIC_AUTH_FILE = storagePath
  process.env.OPENCODE_ANTHROPIC_AUTH_STATE_FILE = join(
    root,
    'anthropic-auth-state.json',
  )
  process.env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE = join(
    root,
    'enrollment.json',
  )
  const legacyBytes = JSON.stringify({
    version: 1,
    claustrum: { mode: 'claustrum' },
    accounts: [
      {
        id: 'old',
        label: 'old',
        type: 'oauth',
        enabled: true,
        access: 'stale-local-access',
        refresh: 'stale-local-refresh',
        expires: Date.now() + 3600000,
      },
    ],
  })
  await writeFile(storagePath, legacyBytes, { mode: 0o600 })
  let sends = 0
  globalThis.fetch = (async () => {
    sends++
    throw new Error('request must not reach upstream')
  }) as unknown as typeof fetch
  const plugin = await createPlugin(
    plugins,
    { root },
    {
      scopedRosterPollIntervalMs: 0,
    },
  )
  const loader = await (plugin as any).auth.loader(
    async () => custodyTombstoneOAuth('anthropic'),
    { models: {} },
  )
  // Legacy storage used to answer this with a 503 asking for scoped-custody
  // setup. Natively, a pool without a migration journal has no authority to
  // serve at all, so the request is refused before any upstream call.
  await expect(loader.fetch(MESSAGES_URL, EMPTY_POST)).rejects.toThrow(
    'Anthropic account migration is required',
  )
  expect(sends).toBe(0)
  expect(await readFile(storagePath, 'utf8')).toBe(legacyBytes)
})

test('loader and model request remain usable when a peer holds the scoped roster lease', async () => {
  const { root, plugins } = await startBody('opencode-scoped-lease-')
  const fixture = await migrateScopedSeat(root, {
    rows: () => [mainRow],
    token: 'cc'.repeat(32),
    expectedCredentials: [mainRow.id],
    legacyConfig: scopedLegacyConfig(),
  })
  // A peer process holds the vault roster's discovery lease, the lease every
  // native roster refresh must take before listing the vault.
  const lease = await acquireRefreshFileLock({
    name: 'claustrum-roster',
    path: nativeVaultPaths(fixture.paths).roster,
    ttlMs: 30_000,
    renew: true,
  })
  if (!lease) throw new Error('test could not acquire roster lease')
  try {
    await serveWhileLeaseHeld(fixture, plugins)
  } finally {
    await lease.release()
  }
})

async function serveWhileLeaseHeld(
  fixture: NativeOpencodeFixture,
  plugins: Set<PluginHooks>,
) {
  let lists = 0,
    gets = 0,
    sends = 0
  const scopedClient: NativeCustodyClient = {
    listScoped: async () => {
      lists++
      throw new Error('peer owns discovery')
    },
    getScoped: async ({ credentialId }) => {
      gets++
      return {
        credentialId,
        accountId: mainRow.accountId,
        material: 'lease-scoped-access',
        recordVersion: 42,
        expiresAtMs: Date.now() + 3_600_000,
      }
    },
    reportAuthFailureScoped: async () => {},
    close: () => {},
  }
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (!String(input).includes('/v1/messages'))
      throw new Error('unexpected upstream call')
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer lease-scoped-access',
    )
    sends++
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  const plugin = await createPlugin(plugins, fixture, {
    claustrumScopedConnect: async () => scopedClient,
    scopedRosterPollIntervalMs: 0,
  })
  // OpenCode initializes plugins for all providers. A contested roster
  // must not make an unrelated model's provider initialization fail.
  const loader = await (plugin as any).auth.loader(
    migratedActivation(fixture),
    { models: {} },
  )
  // The startup discovery found the lease held and kept the committed roster.
  await getPluginTestHandles(plugin).fallbackRefreshReady
  expect(lists).toBe(0)
  expect(gets).toBe(0)
  expect((await loader.fetch(MESSAGES_URL, EMPTY_POST)).status).toBe(200)
  expect(gets).toBeGreaterThan(0)
  expect(sends).toBe(1)
  expect(lists).toBe(0)
}

test('provider initialization does not wait for a stalled scoped discovery connection', async () => {
  const { root, plugins } = await startBody('opencode-scoped-loader-')
  const fixture = await migrateScopedSeat(root, {
    rows: () => [mainRow],
    token: 'dd'.repeat(32),
    expectedCredentials: [mainRow.id],
    legacyConfig: scopedLegacyConfig(),
  })
  let connectStarted!: () => void
  let releaseConnect!: (value: NativeCustodyClient) => void
  const entered = new Promise<void>((resolve) => {
    connectStarted = resolve
  })
  const blocked = new Promise<NativeCustodyClient>((resolve) => {
    releaseConnect = resolve
  })
  const client: NativeCustodyClient = {
    listScoped: async () => ({
      rows: [mainRow],
      view: 'v',
      grants: undefined,
      grantTuples: undefined,
    }),
    getScoped: async () => {
      throw new Error('no dispatch expected')
    },
    reportAuthFailureScoped: async () => {},
    close: () => {},
  }
  const plugin = await createPlugin(plugins, fixture, {
    claustrumScopedConnect: () => {
      connectStarted()
      return blocked
    },
    scopedRosterPollIntervalMs: 0,
  })
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    await entered
    const loader = await Promise.race([
      (plugin as any).auth.loader(migratedActivation(fixture), {
        models: {},
      }),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () =>
            reject(
              new Error('provider initialization waited for scoped discovery'),
            ),
          1000,
        )
        deadline.unref?.()
      }),
    ])
    expect(loader.fetch).toBeFunction()
  } finally {
    if (deadline) clearTimeout(deadline)
    releaseConnect(client)
  }
})

for (const { outcome, finalStatus } of [
  { outcome: '200', finalStatus: 200 },
  { outcome: '401', finalStatus: 401 },
  { outcome: 'network-error', finalStatus: 'network-error' },
] as const) {
  test(`a scoped main rotated during HTTP dispatch retries once, final outcome ${outcome}`, async () => {
    const { root, plugins } = await startBody('opencode-scoped-rotation-')
    const fixture = await migrateScopedSeat(root, {
      rows: () => [mainRow],
      token: 'ab'.repeat(32),
      expectedCredentials: [mainRow.id],
      legacyConfig: scopedLegacyConfig(),
    })
    let version = 1
    const reports: number[] = []
    const wireTokens: string[] = []
    const rejected = new Response('old token rejected', { status: 401 })
    const pendingCancel = lifetimes.gate()
    const cancelBody = spyOn(rejected.body!, 'cancel').mockReturnValue(
      pendingCancel.wait,
    )
    const scopedClient: NativeCustodyClient = {
      listScoped: async () => ({
        view: 'main-only',
        rows: [mainRow],
        grants: undefined,
        grantTuples: undefined,
      }),
      getScoped: async ({ credentialId }) => ({
        credentialId,
        accountId: mainRow.accountId,
        material: `scoped-version-${version}`,
        recordVersion: version,
        expiresAtMs: Date.now() + 3_600_000,
      }),
      reportAuthFailureScoped: async ({ recordVersion }) => {
        reports.push(recordVersion)
      },
      close: () => {},
    }
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (!String(input).includes('/v1/messages'))
        throw new Error('unexpected upstream call')
      const token = new Headers(init?.headers).get('authorization') ?? ''
      wireTokens.push(token)
      if (token === 'Bearer scoped-version-1') {
        version = 2 // The vault rotates after getScoped, before Anthropic responds.
        return rejected
      }
      if (finalStatus === 'network-error')
        throw new Error('new record transport failed')
      return new Response('rotated token response', { status: finalStatus })
    }) as typeof fetch
    const plugin = await createPlugin(plugins, fixture, {
      claustrumScopedConnect: async () => scopedClient,
      scopedRosterPollIntervalMs: 0,
    })
    const loader = await (plugin as any).auth.loader(
      migratedActivation(fixture),
      { models: {} },
    )
    const request: Promise<Response> = loader.fetch(MESSAGES_URL, EMPTY_POST)
    try {
      if (finalStatus === 'network-error') {
        await expect(request).rejects.toThrow('new record transport failed')
      } else {
        const response = await request
        expect(response.status).toBe(finalStatus)
        expect(await response.text()).toBe('rotated token response')
      }
      expect(cancelBody).toHaveBeenCalledTimes(1)
    } finally {
      pendingCancel.open()
      await Promise.allSettled([request])
      cancelBody.mockRestore()
    }
    expect(wireTokens).toEqual([
      'Bearer scoped-version-1',
      'Bearer scoped-version-2',
    ])
    expect(reports).toEqual(finalStatus === 401 ? [2] : [])
  })
}

/** Legacy HTTP relay settings; the migration moves the token into private runtime state. */
const legacyHttpRelay = {
  enabled: true,
  transport: 'http',
  url: 'https://relay.example.test/forward',
  token: 'relay-test',
  fallbackToDirect: true,
}

for (const mode of ['transport-error', 'relay-auth-401'] as const) {
  test(`relay-to-direct after ${mode} reauthorizes and reports only the direct credential`, async () => {
    const { root, plugins } = await startBody('opencode-scoped-relay-direct-')
    let version = 1
    const listed: ScopedInventoryRow = {
      ...mainRow,
      recordVersion: version,
      providerIds: ['other', 'anthropic'],
      authMethod: 'oauth',
    }
    const fixture = await migrateScopedSeat(root, {
      rows: () => [listed],
      token: 'ab'.repeat(32),
      expectedCredentials: [mainRow.id],
      legacyConfig: scopedLegacyConfig({ relay: legacyHttpRelay }),
    })
    const key = Symbol.for('cortexkit.routing')
    const globals = globalThis as Record<symbol, unknown>
    const previousRouting = globals[key]
    const directBill = Promise.withResolvers<Record<string, unknown>>()
    globals[key] = () => ({
      report: (payload: Record<string, unknown>) => {
        if (
          payload.kind === 'billing' &&
          payload.provider_request_id === 'req_direct'
        )
          directBill.resolve(payload)
      },
    })
    lifetimes.deferCleanup(() => {
      if (previousRouting === undefined) delete globals[key]
      else globals[key] = previousRouting
    })
    // Vault reads and wire sends in the order they happen, so each receipt
    // can be matched to the send (if any) that used it.
    const events: string[] = []
    const reports: number[] = [],
      direct: string[] = []
    const scopedClient: NativeCustodyClient = {
      listScoped: async () => ({
        view: 'main-only',
        rows: [listed],
        grants: undefined,
        grantTuples: undefined,
      }),
      getScoped: async ({ credentialId }) => {
        events.push(`vault read v${version}`)
        return {
          credentialId,
          accountId: mainRow.accountId,
          material: `scoped-version-${version}`,
          recordVersion: version,
          expiresAtMs: Date.now() + 3_600_000,
        }
      },
      reportAuthFailureScoped: async ({ recordVersion }) => {
        reports.push(recordVersion)
      },
      close: () => {},
    }
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('relay.example.test')) {
        const payload = JSON.parse(String(init?.body)) as {
          upstream: { headers: Record<string, string> }
        }
        events.push(`relay send ${payload.upstream.headers.authorization}`)
        version = 2
        Object.assign(listed, {
          recordVersion: version,
          providerIds: [],
          authMethod: mode === 'relay-auth-401' ? undefined : 'antigravity',
        })
        if (mode === 'relay-auth-401')
          return new Response('relay secret rejected', { status: 401 })
        throw new Error('relay transport unavailable before Anthropic response')
      }
      if (!String(input).includes('/v1/messages'))
        throw new Error('unexpected upstream call')
      direct.push(new Headers(init?.headers).get('authorization') ?? '')
      events.push(`direct send ${direct.at(-1)}`)
      return new Response('rejected latest record', {
        status: 401,
        headers: { 'request-id': 'req_direct' },
      })
    }) as typeof fetch
    const plugin = await createPlugin(plugins, fixture, {
      claustrumScopedConnect: async () => scopedClient,
      scopedRosterPollIntervalMs: 0,
    })
    const loader = await (plugin as any).auth.loader(
      migratedActivation(fixture),
      { models: {} },
    )
    const response = await loader.fetch(MESSAGES_URL, {
      ...EMPTY_POST,
      headers: { 'x-session-affinity': 'relay-direct-rotation' },
    })
    expect(response.status).toBe(401)
    await response.text()
    const bill = await directBill.promise
    if (mode === 'relay-auth-401') expect(bill).not.toHaveProperty('sign_in')
    else expect(bill.sign_in).toEqual({ auth_method: 'antigravity' })
    expect(direct).toEqual(['Bearer scoped-version-2'])
    // Every vault credential read, in order and by purpose, interleaved with
    // the physical sends. A read is not a send: only the relay and direct
    // sends carry a credential, and each uses the read just before it.
    expect(events).toEqual([
      // Routing picks main and checks its model policy for this request.
      'vault read v1',
      // After routing, the selected route is authorized again to verify it
      // (enabled state, source, identity, binding, model policy) and to supply
      // the request-signing identity. Its access token is not dispatched: the
      // next transport attempt authorizes again.
      'vault read v1',
      // Fresh access token and record version for the relay attempt.
      'vault read v1',
      'relay send Bearer scoped-version-1',
      // Fresh access token and record version for the direct fallback,
      // issued after the vault rotated.
      'vault read v2',
      'direct send Bearer scoped-version-2',
      // After the direct 401 the vault is asked for a newer record; v2 is
      // still current, so there is no retry, and reportAuthFailure records
      // exactly version 2 as the final rejected record.
      'vault read v2',
    ])
    expect(reports).toEqual([2])
  })
}

for (const finalStatus of [200, 401]) {
  test(`HTTP relay retries once after scoped rotation; final upstream status ${finalStatus}`, async () => {
    const { root, plugins } = await startBody('opencode-scoped-relay-rotation-')
    const fixture = await migrateScopedSeat(root, {
      rows: () => [mainRow],
      token: 'ab'.repeat(32),
      expectedCredentials: [mainRow.id],
      legacyConfig: scopedLegacyConfig({ relay: legacyHttpRelay }),
    })
    let version = 1
    const reports: number[] = [],
      relayTokens: string[] = []
    const rejected = new Response('old relay token rejected', {
      status: 401,
      headers: { 'request-id': 'req_upstream_rotated' },
    })
    const pendingCancel = lifetimes.gate()
    const cancelBody = spyOn(rejected.body!, 'cancel').mockReturnValue(
      pendingCancel.wait,
    )
    const scopedClient: NativeCustodyClient = {
      listScoped: async () => ({
        view: 'main-only',
        rows: [mainRow],
        grants: undefined,
        grantTuples: undefined,
      }),
      getScoped: async ({ credentialId }) => ({
        credentialId,
        accountId: mainRow.accountId,
        material: `scoped-version-${version}`,
        recordVersion: version,
        expiresAtMs: Date.now() + 3_600_000,
      }),
      reportAuthFailureScoped: async ({ recordVersion }) => {
        reports.push(recordVersion)
      },
      close: () => {},
    }
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (!String(input).includes('relay.example.test'))
        throw new Error('unexpected direct fetch')
      const payload = JSON.parse(String(init?.body)) as {
        upstream: { headers: Record<string, string> }
      }
      const token = payload.upstream.headers.authorization
      if (!token) throw new Error('relay omitted upstream bearer')
      relayTokens.push(token)
      if (token === 'Bearer scoped-version-1') {
        version = 2
        return rejected
      }
      return new Response('new relay token response', {
        status: finalStatus,
        headers: { 'request-id': 'req_upstream_success' },
      })
    }) as typeof fetch
    const plugin = await createPlugin(plugins, fixture, {
      claustrumScopedConnect: async () => scopedClient,
      scopedRosterPollIntervalMs: 0,
    })
    const loader = await (plugin as any).auth.loader(
      migratedActivation(fixture),
      { models: {} },
    )
    const request: Promise<Response> = loader.fetch(MESSAGES_URL, {
      ...EMPTY_POST,
      headers: { 'x-session-affinity': 'relay-rotation' },
    })
    try {
      const response = await request
      expect(response.status).toBe(finalStatus)
      expect(await response.text()).toBe('new relay token response')
      expect(cancelBody).toHaveBeenCalledTimes(1)
    } finally {
      pendingCancel.open()
      await Promise.allSettled([request])
      cancelBody.mockRestore()
    }
    expect(relayTokens).toEqual([
      'Bearer scoped-version-1',
      'Bearer scoped-version-2',
    ])
    expect(reports).toEqual(finalStatus === 401 ? [2] : [])
  })
}

test('optimistic WebSocket reports only the scoped version used by its real upstream 401', async () => {
  const { root, plugins } = await startBody('opencode-scoped-ws-401-')
  const relayTokens: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, server) =>
      server.upgrade(request)
        ? undefined
        : new Response('unexpected HTTP relay', { status: 500 }),
    websocket: {
      open: (socket) => {
        socket.send(JSON.stringify({ protocol: 2, type: 'ready', state: null }))
      },
      message: (socket, data) => {
        const payload = JSON.parse(String(data)) as {
          id: string
          next_hash: string
          revision: number
          upstream: { headers: Record<string, string> }
        }
        relayTokens.push(payload.upstream.headers.authorization ?? '')
        socket.send(
          JSON.stringify({
            protocol: 2,
            type: 'accepted',
            id: payload.id,
            hash: payload.next_hash,
            revision: payload.revision,
          }),
        )
        socket.send(
          JSON.stringify({
            protocol: 2,
            type: 'response_start',
            id: payload.id,
            status: 401,
            headers: { 'content-type': 'text/event-stream' },
          }),
        )
        socket.send(
          JSON.stringify({ protocol: 2, type: 'done', id: payload.id }),
        )
      },
    },
  })
  try {
    const fixture = await migrateScopedSeat(root, {
      rows: () => [mainRow],
      token: 'ab'.repeat(32),
      expectedCredentials: [mainRow.id],
      legacyConfig: scopedLegacyConfig({
        relay: {
          enabled: true,
          transport: 'websocket',
          url: server.url.href,
          token: 'relay-test',
          fallbackToDirect: false,
        },
      }),
    })
    let gets = 0
    const reports: number[] = []
    const reported = lifetimes.gate()
    const scopedClient: NativeCustodyClient = {
      listScoped: async () => ({
        view: 'main-only',
        rows: [mainRow],
        grants: undefined,
        grantTuples: undefined,
      }),
      getScoped: async ({ credentialId }) => {
        const version = Math.min(++gets, 2)
        return {
          credentialId,
          accountId: mainRow.accountId,
          material: `scoped-version-${version}`,
          recordVersion: version,
          expiresAtMs: Date.now() + 3_600_000,
        }
      },
      reportAuthFailureScoped: async ({ recordVersion }) => {
        reports.push(recordVersion)
        reported.open()
      },
      close: () => {},
    }
    globalThis.fetch = (async () => {
      throw new Error('unexpected direct send')
    }) as unknown as typeof fetch
    const plugin = await createPlugin(plugins, fixture, {
      claustrumScopedConnect: async () => scopedClient,
      scopedRosterPollIntervalMs: 0,
    })
    const loader = await (plugin as any).auth.loader(
      migratedActivation(fixture),
      { models: {} },
    )
    const response = await loader.fetch(MESSAGES_URL, {
      ...EMPTY_POST,
      body: JSON.stringify({ ...JSON.parse(EMPTY_POST.body), stream: true }),
      headers: { 'x-session-affinity': `ws-scoped-401-${root}` },
    })
    expect(response.status).toBe(200) // local optimistic status, not Anthropic's 401
    await response.text().catch(() => {})
    // Anthropic's late 401 is reported asynchronously, after the optimistic
    // response. Wait for that report; if it never arrives, teardown resolves
    // this wait so the test fails instead of hanging.
    await reported.wait
    expect(relayTokens).toEqual(['Bearer scoped-version-2'])
    expect(reports).toEqual([2])
  } finally {
    await disposeAll([...plugins], 'Scoped custody plugin cleanup failed')
    plugins.clear()
    await server.stop(true)
  }
})

test('message threads keep vault refreshes but isolate credential and account replacements', async () => {
  const { root, plugins } = await startBody('opencode-vault-threads-')
  let rows = [{ ...mainRow }]
  let version = 10
  const fixture = await migrateScopedSeat(root, {
    rows: () => rows,
    token: 'bc'.repeat(32),
    expectedCredentials: [mainRow.id],
    legacyConfig: scopedLegacyConfig(),
  })
  const client: NativeCustodyClient = {
    listScoped: async () => ({
      view: `thread-${version}`,
      rows,
      grants: undefined,
      grantTuples: undefined,
    }),
    getScoped: async ({ credentialId }) => ({
      credentialId,
      accountId: rows.find((row) => row.id === credentialId)?.accountId,
      material: `thread-vault-access-${version}`,
      recordVersion: version,
      expiresAtMs: Date.now() + 3_600_000,
    }),
    reportAuthFailureScoped: async () => {},
    close: () => {},
  }
  const sent: Array<{ body: any; authorization: string | null }> = []
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (String(input).includes('/api/oauth/usage'))
      return Response.json({
        five_hour: { utilization: 0 },
        seven_day: { utilization: 0 },
      })
    const text =
      init?.body instanceof Uint8Array
        ? gunzipSync(init.body).toString()
        : String(init?.body)
    sent.push({
      body: JSON.parse(text),
      authorization: new Headers(init?.headers).get('authorization'),
    })
    return new Response(
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_vault_thread","content":[{"type":"text","text":"Answer"}]}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )
  }) as typeof fetch
  const plugin = await createPlugin(plugins, fixture, {
    claustrumScopedConnect: async () => client,
    scopedRosterPollIntervalMs: 0,
  })
  const loader = await (plugin as any).auth.loader(
    migratedActivation(fixture),
    { models: {} },
  )
  const question = { role: 'user', content: 'Question' }
  const history = [
    question,
    { role: 'assistant', content: 'Answer' },
    { role: 'user', content: 'Next' },
  ]
  const send = async (messages: unknown[], session: string) => {
    const response = await loader.fetch(MESSAGES_URL, {
      method: 'POST',
      headers: { 'x-session-affinity': session },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 32,
        stream: true,
        system: 'Stable',
        messages,
      }),
    })
    await response.text()
  }
  for (const change of ['refresh', 'credential', 'account'] as const) {
    const session = `vault-thread-${change}`
    await send([question], session)
    const previous = sent.at(-1)
    version++
    rows = [
      {
        ...rows[0]!,
        recordVersion: version,
        ...(change === 'credential'
          ? { id: 'oauth:anthropic:replacement' }
          : {}),
        ...(change === 'account'
          ? { accountId: 'provider-replacement-uuid' }
          : {}),
      },
    ]
    await publishScopedRoster(fixture, client)
    await send(history, session)
    expect(sent.at(-1)?.authorization).not.toBe(previous?.authorization)
    expect(sent.at(-1)?.body.thread).toEqual(
      change === 'refresh'
        ? { type: 'continue', previous_message_id: 'msg_vault_thread' }
        : { type: 'create' },
    )
  }
})

const addedOrganization = 'aaaaaaaa-2222-4333-8444-555555555555'
/** The same logins, as a vault lists them once it also names organizations. */
const withOrganization = (row: ScopedInventoryRow): ScopedInventoryRow => ({
  ...row,
  accountId: `${row.accountId}:${addedOrganization}`,
  recordVersion: row.recordVersion + 1,
})
const bearerOf = (row: ScopedInventoryRow) =>
  `Bearer ${row.id}-v${row.recordVersion}`

/** A vault with two logins whose listed account ids can change during a run. */
async function accountIdSeat(prefix: string, routing: string, floor = false) {
  const { root, plugins } = await startBody(prefix)
  const vault = {
    rows: [mainRow, workRow],
    /** Runs after the vault has read a credential, before it answers. */
    beforeAnswer: undefined as
      | ((credentialId: string) => Promise<void>)
      | undefined,
  }
  let now = Date.now()
  const fixture = await migrateScopedSeat(root, {
    rows: () => [mainRow],
    token: 'cd'.repeat(32),
    expectedCredentials: [mainRow.id],
    legacyConfig: scopedLegacyConfig({
      routing: { mode: routing },
      ...(floor && {
        quota: { enabled: true },
        killswitch: { enabled: true, main: { five_hour: 5, seven_day: 5 } },
      }),
      claudeCache: { enabled: true, mode: 'hybrid' },
      cacheKeep: { enabled: true, always: true },
    }),
  })
  const client: NativeCustodyClient = {
    listScoped: async () => ({
      view: JSON.stringify(vault.rows.map((row) => row.accountId)),
      rows: vault.rows,
      grants: undefined,
      grantTuples: undefined,
    }),
    getScoped: async ({ credentialId }) => {
      const row = vault.rows.find(({ id }) => id === credentialId)
      if (!row) throw new Error('Unknown credential')
      const answer = {
        credentialId,
        accountId: row.accountId,
        material: `${credentialId}-v${row.recordVersion}`,
        recordVersion: row.recordVersion,
        expiresAtMs: now + 3_600_000,
      }
      await vault.beforeAnswer?.(credentialId)
      return answer
    },
    reportAuthFailureScoped: async () => {},
    close: () => {},
  }
  await publishScopedRoster(fixture, client)
  type Sent = { bearer: string | null; warm: boolean }
  const sent: Sent[] = []
  const net = {
    reply: undefined as
      | ((bearer: string | null) => Response | undefined | Promise<Response>)
      | undefined,
    usage: undefined as
      | ((bearer: string | null) => Response | Promise<Response>)
      | undefined,
  }
  const answer =
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ok","content":[{"type":"text","text":"Answer"}],"usage":{"input_tokens":1,"cache_creation_input_tokens":1000}}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const bearer = new Headers(init?.headers).get('authorization')
    if (!String(input).includes('/v1/messages'))
      return net.usage?.(bearer) ?? new Response('{}', { status: 500 })
    const text =
      init?.body instanceof Uint8Array
        ? gunzipSync(init.body).toString()
        : String(init?.body)
    const warm = JSON.parse(text).max_tokens === 0
    sent.push({ bearer, warm })
    if (warm) return Response.json({})
    return (
      (await net.reply?.(bearer)) ??
      new Response(answer, { headers: { 'content-type': 'text/event-stream' } })
    )
  }) as typeof fetch
  // Instances of the plugin share one account runtime, as in one OpenCode
  // server, only when they are given the same functions.
  const shared = { connect: async () => client, now: () => now }
  const open = async () => {
    const plugin = await createPlugin(plugins, fixture, {
      claustrumScopedConnect: shared.connect,
      scopedRosterPollIntervalMs: 0,
      now: shared.now,
    })
    const loader = await (plugin as any).auth.loader(
      migratedActivation(fixture),
      { models: {} },
    )
    // Saved warm-ups are restored in the background after the plugin starts.
    await getPluginTestHandles(plugin).drainDispatchWork()
    let lastText = ''
    return {
      plugin,
      /** The body of the last reply that arrived. */
      lastText: () => lastText,
      async send(session: string) {
        const response: Response = await loader.fetch(MESSAGES_URL, {
          method: 'POST',
          headers: { 'x-session-affinity': session },
          body: JSON.stringify({
            model: 'claude-sonnet-5',
            max_tokens: 32,
            stream: true,
            system: [{ type: 'text', text: 'Stable' }],
            messages: [{ role: 'user', content: 'Question' }],
          }),
        })
        lastText = await response.text()
        return response
      },
      async warmAfter(minutes: number) {
        now += minutes * 60_000
        await getPluginTestHandles(plugin).cacheKeepManager.tick()
      },
      async dispose() {
        plugins.delete(plugin)
        await plugin.dispose?.()
      },
    }
  }
  return {
    fixture,
    vault,
    sent,
    net,
    open,
    /** The vault updates one record at a time, and a poll saves each list. */
    async addOrganizations() {
      for (const changed of vault.rows) {
        vault.rows = vault.rows.map((row) =>
          row === changed ? withOrganization(row) : row,
        )
        await publishScopedRoster(fixture, client)
      }
    },
  }
}

test('OC1 keep-warm stops on its signed-out vault login', async () => {
  const f = await accountIdSeat('opencode-signed-out-warm-', 'main-first')
  const host = await f.open()
  const sessionId = 'ses_signed_out_warm'
  expect((await host.send(sessionId)).status).toBe(200)
  expect(f.sent).toEqual([{ bearer: bearerOf(mainRow), warm: false }])
  const { cacheKeepManager } = getPluginTestHandles(host.plugin)
  expect(cacheKeepManager.trackedSessions().map(({ id }) => id)).toContain(
    sessionId,
  )
  f.sent.length = 0
  const gets: string[] = []
  f.vault.beforeAnswer = async (credentialId) => {
    gets.push(credentialId)
    if (credentialId === mainRow.id)
      throw new ClaustrumCredentialError(
        'needs_reauth',
        'auth_required',
        'reauth',
      )
  }
  await host.warmAfter(56)
  expect(gets).toEqual([mainRow.id])
  expect(f.sent).toEqual([])
  expect(cacheKeepManager.trackedSessions().map(({ id }) => id)).not.toContain(
    sessionId,
  )
})

for (const when of ['while OpenCode 1 runs', 'after a restart'] as const) {
  test(`pins and a saved warm-up survive the vault adding organizations ${when}`, async () => {
    const f = await accountIdSeat('opencode-account-id-', 'sticky-balanced')
    let host = await f.open()
    // Main refuses this session once, so its pin is on the other login.
    f.net.reply = (bearer) =>
      bearer?.includes(`${mainRow.id}-v`)
        ? Response.json(
            { type: 'error', error: { type: 'permission_error' } },
            { status: 403 },
          )
        : undefined
    await host.send('ses_account_id_work')
    f.net.reply = undefined
    await host.send('ses_account_id_work')
    expect(f.sent.at(-1)?.bearer).toBe(bearerOf(workRow))

    if (when === 'after a restart') await host.dispose()
    await f.addOrganizations()
    if (when === 'after a restart') host = await f.open()
    f.sent.length = 0
    await host.warmAfter(56)
    await host.warmAfter(0)
    const work = bearerOf(withOrganization(workRow))
    expect(f.sent).toEqual([{ bearer: work, warm: true }])
    expect((await host.send('ses_account_id_work')).status).toBe(200)
    expect(f.sent.at(-1)).toEqual({ bearer: work, warm: false })
  })

  test(`saved usage still keeps main under its limit after the vault adds organizations ${when}`, async () => {
    const f = await accountIdSeat('opencode-account-id-', 'main-first', true)
    let host = await f.open()
    const reset = new Date(Date.now() + 7_200_000).toISOString()
    f.net.usage = (bearer) => {
      const utilization = bearer?.includes(`${mainRow.id}-v`) ? 98 : 10
      return Response.json({
        five_hour: { utilization, resets_at: reset },
        seven_day: { utilization: 10, resets_at: reset },
      })
    }
    expect((await host.send('ses_account_id_limit')).status).toBe(200)
    expect(f.sent.map(({ bearer }) => bearer)).toEqual([bearerOf(workRow)])
    // Readings are saved in the background, and this test is about saved ones.
    await getPluginTestHandles(
      host.plugin,
    ).nativeAccounts.drainQuotaPublications()

    if (when === 'after a restart') await host.dispose()
    await f.addOrganizations()
    // From here every usage check fails, so only saved readings can decide.
    f.net.usage = undefined
    if (when === 'after a restart') host = await f.open()
    f.sent.length = 0
    expect((await host.send('ses_account_id_limit')).status).toBe(200)
    expect(f.sent.map(({ bearer }) => bearer)).toEqual([
      bearerOf(withOrganization(workRow)),
    ])
  })
}

for (const change of ['a renewed token', 'an added organization'] as const)
  test(`OpenCode 1 serves by an unsaved reading after ${change}`, async () => {
    const f = await accountIdSeat('opencode-unsaved-', 'main-first', true)
    f.vault.rows = [mainRow]
    f.net.usage = () => usageReply(null)
    const host = await f.open()
    const { nativeAccounts } = getPluginTestHandles(host.plugin)
    await nativeAccounts.vault.refresh()
    const lock = await acquireRefreshFileLock({
      name: 'native-runtime',
      path: nativeVaultPaths(f.fixture.paths).runtime,
      ttlMs: 60_000,
    })
    if (!lock) throw new Error('Fixture lock not acquired')
    try {
      await nativeAccounts.fetchQuota('main')
      // From here every usage check fails, so only that reading can decide.
      f.net.usage = undefined
      if (change === 'an added organization') await f.addOrganizations()
      else
        f.vault.rows = f.vault.rows.map((row) => ({
          ...row,
          recordVersion: row.recordVersion + 1,
        }))
      await nativeAccounts.authorizeVault('main')
      expect((await host.send('ses_unsaved_reading')).status).toBe(200)
      expect(f.sent.map(({ bearer }) => bearer)).toEqual([
        bearerOf(f.vault.rows[0]!),
      ])
    } finally {
      await lock.release()
    }
  })

/** Main at 98% of its 5-hour limit, the other login at 10%. */
function usageReply(bearer: string | null) {
  const resets_at = new Date(Date.now() + 7_200_000).toISOString()
  return Response.json({
    five_hour: {
      utilization: bearer?.includes(`${mainRow.id}-v`) ? 98 : 10,
      resets_at,
    },
    seven_day: { utilization: 10, resets_at },
  })
}

/**
 * A seat whose start-up check of the other login is under the test's control.
 * `checks` lists every usage check of that login.
 */
async function firstMessageSeat(
  routing: 'main-first' | 'fallback-first' | 'sticky-balanced',
  startUpReply: () => Response | Promise<Response>,
  onSeat?: (fixture: NativeOpencodeFixture) => void,
) {
  const f = await accountIdSeat('opencode-first-message-', routing, true)
  onSeat?.(f.fixture)
  const started = Promise.withResolvers<void>()
  const checks: string[] = []
  const later = { reply: usageReply as (bearer: string | null) => Response }
  f.net.usage = (bearer) => {
    if (!bearer?.includes(`${workRow.id}-v`)) return usageReply(bearer)
    checks.push(bearer)
    if (checks.length > 1) return later.reply(bearer)
    started.resolve()
    return startUpReply()
  }
  const host = await f.open()
  await started.promise
  return { ...f, host, checks, later }
}

/** Resolves when a request that found no login begins its last check. */
function lastCheckBegins() {
  const begins = Promise.withResolvers<void>()
  const check = QuotaManager.prototype.checkForRefusedMessage
  const spy = spyOn(
    QuotaManager.prototype,
    'checkForRefusedMessage',
  ).mockImplementation(function (this: QuotaManager, ...args) {
    begins.resolve()
    return check.apply(this, args)
  })
  lifetimes.deferCleanup(() => spy.mockRestore())
  return begins.promise
}

async function startUpCheckFailed(host: { plugin: PluginHooks }) {
  // The failed check is in the account view once its result has arrived.
  const { nativeAccounts } = getPluginTestHandles(host.plugin)
  for (;;) {
    const failed = (await nativeAccounts.read()).accounts.some(
      ({ id, lastQuotaRefreshError }) => id !== 'main' && lastQuotaRefreshError,
    )
    if (failed) return
    await new Promise((resolve) => setImmediate(resolve))
  }
}

for (const routing of [
  'main-first',
  'fallback-first',
  'sticky-balanced',
] as const) {
  test(`OpenCode 1 checks the other login itself when its start-up check failed (${routing})`, async () => {
    const f = await firstMessageSeat(
      routing,
      () => new Response('{}', { status: 500 }),
    )
    await startUpCheckFailed(f.host)
    expect((await f.host.send('ses_first_message')).status).toBe(200)
    expect(f.sent.map(({ bearer }) => bearer)).toEqual([bearerOf(workRow)])
    expect(f.checks).toHaveLength(2)
  })

  test(`OpenCode 1 waits for the check that another project is running (${routing})`, async () => {
    const reply = Promise.withResolvers<Response>()
    const f = await firstMessageSeat(routing, () => reply.promise)
    const other = await f.open()
    const waits = lastCheckBegins()
    const response = other.send('ses_first_message')
    await Promise.race([waits, response])
    reply.resolve(usageReply(bearerOf(workRow)))
    expect((await response).status).toBe(200)
    expect(f.sent.map(({ bearer }) => bearer)).toEqual([bearerOf(workRow)])
    expect(f.checks).toHaveLength(1)
  })
}

test('OpenCode 1 does not wait for a running check when a login can serve', async () => {
  const reply = Promise.withResolvers<Response>()
  const f = await firstMessageSeat('main-first', () => reply.promise)
  const usage = f.net.usage
  // Main has room here.
  f.net.usage = (bearer) =>
    bearer?.includes(`${mainRow.id}-v`)
      ? usageReply(null)
      : (usage?.(bearer) ?? usageReply(bearer))
  const other = await f.open()
  expect((await other.send('ses_first_message')).status).toBe(200)
  expect(f.sent.map(({ bearer }) => bearer)).toEqual([bearerOf(mainRow)])
  reply.resolve(usageReply(bearerOf(workRow)))
})

for (const saved of [true, false])
  test(`OpenCode 1 messages share one check during a backoff, and its failure ends that (first failure ${saved ? 'saved' : 'still unsaved'})`, async () => {
    let release = async () => {}
    const seat = Promise.withResolvers<NativeOpencodeFixture>()
    const f = await firstMessageSeat(
      'main-first',
      async () => {
        if (!saved) {
          const { paths } = await seat.promise
          const lock = await acquireRefreshFileLock({
            name: 'native-runtime',
            path: nativeVaultPaths(paths).runtime,
            ttlMs: 60_000,
          })
          if (!lock) throw new Error('Fixture lock not acquired')
          release = () => lock.release()
        }
        return new Response('{}', { status: 500 })
      },
      seat.resolve,
    )
    try {
      await startUpCheckFailed(f.host)
      f.later.reply = () => new Response('{}', { status: 503 })
      const refusals = await Promise.all([
        f.host.send('ses_first_message_a'),
        f.host.send('ses_first_message_b'),
      ])
      const waitSeconds = (refusal: Response) =>
        Number(refusal.headers.get('retry-after'))
      // These two can read the accounts just while the second failure is being
      // saved, and then still name the first backoff of one minute.
      for (const refusal of refusals) {
        expect(waitSeconds(refusal)).toBeGreaterThan(40)
        expect(waitSeconds(refusal)).toBeLessThanOrEqual(120)
      }
      await release()
      const { nativeAccounts } = getPluginTestHandles(f.host.plugin)
      await nativeAccounts.drainQuotaPublications()
      // Once it is saved, every refusal names the second one, two minutes, and
      // no further message checks again.
      const last = await f.host.send('ses_first_message_c')
      expect(waitSeconds(last)).toBeGreaterThan(100)
      expect(waitSeconds(last)).toBeLessThanOrEqual(120)
      expect([...refusals, last].map(({ status }) => status)).toEqual([
        429, 429, 429,
      ])
      expect(f.checks).toHaveLength(2)
      expect(f.sent).toEqual([])
    } finally {
      await release()
    }
  })

test('OpenCode 1 leaves a rate-limited usage check alone and says when it checks again', async () => {
  const f = await firstMessageSeat(
    'main-first',
    () => new Response('{}', { status: 429 }),
  )
  await startUpCheckFailed(f.host)
  const refusal = await f.host.send('ses_first_message')
  expect(refusal.status).toBe(429)
  expect(f.checks).toHaveLength(1)
  const seconds = Number(refusal.headers.get('retry-after'))
  expect(seconds).toBeGreaterThan(40)
  expect(seconds).toBeLessThanOrEqual(60)
  const { error } = JSON.parse(f.host.lastText())
  expect(error.message).toBe(
    'The usage of a Claude account could not be checked, so it cannot serve this request yet. Checking again in 1 minute. Killswitch: no routable accounts.',
  )
})

test('OpenCode 1 does not recheck a rate-limited main when the vault adds its organization', async () => {
  const f = await accountIdSeat('opencode-account-id-', 'main-first', true)
  const checks: string[] = []
  f.net.usage = (bearer) => {
    if (!bearer?.includes(`${mainRow.id}-v`))
      return Response.json({
        five_hour: { utilization: 10 },
        seven_day: { utilization: 10 },
      })
    checks.push(bearer)
    return new Response('{}', {
      status: 429,
      headers: { 'retry-after': '900' },
    })
  }
  const host = await f.open()
  // Keep the 429 in memory while the roster changes. A saved error already
  // takes the roster's new account id when it is read back.
  const lock = await acquireRefreshFileLock({
    name: 'native-runtime',
    path: nativeVaultPaths(f.fixture.paths).runtime,
    ttlMs: 60_000,
  })
  if (!lock) throw new Error('Fixture lock not acquired')
  try {
    await host.send('ses_account_id_backoff')
    await host.send('ses_account_id_backoff')
    expect(checks).toHaveLength(1)
    await f.addOrganizations()
    await host.send('ses_account_id_backoff')
    await host.send('ses_account_id_backoff')
    expect(checks).toHaveLength(1)
    await lock.assertOwned()
  } finally {
    await lock.release()
  }
})

for (const warmed of [false, true])
  test(`a request authorized while the vault adds its organization is served and counted${warmed ? ' in a warmed session' : ''}`, async () => {
    const f = await accountIdSeat('opencode-account-id-', 'main-first')
    const host = await f.open()
    if (warmed) await host.send('ses_account_id_race')
    f.sent.length = 0
    f.vault.beforeAnswer = async () => {
      f.vault.beforeAnswer = undefined
      await f.addOrganizations()
    }
    const reset = String(Math.floor(Date.now() / 1000) + 7200)
    f.net.reply = async () => {
      const response = new Response(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_race","content":[],"usage":{"input_tokens":1,"cache_creation_input_tokens":1000}}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        {
          headers: {
            'content-type': 'text/event-stream',
            'anthropic-ratelimit-unified-5h-utilization': '0.4',
            'anthropic-ratelimit-unified-5h-reset': reset,
            'anthropic-ratelimit-unified-7d-utilization': '0.1',
            'anthropic-ratelimit-unified-7d-reset': reset,
          },
        },
      )
      return response
    }
    expect((await host.send('ses_account_id_race')).status).toBe(200)
    const main = bearerOf(withOrganization(mainRow))
    expect(f.sent).toEqual([{ bearer: main, warm: false }])
    await getPluginTestHandles(host.plugin).drainDispatchWork()
    await host.warmAfter(56)
    expect(f.sent.at(-1)).toEqual({ bearer: main, warm: true })
    await host.dispose()
    expect(
      (await readNativeAccounts(f.fixture)).accounts.find(
        ({ id }) => id === 'main',
      ),
    ).toMatchObject({
      accountIdentity: withOrganization(mainRow).accountId,
      quota: { five_hour: { remainingPercent: 60 } },
    })
  })

test('a request in flight while the vault adds its organization retries its 401', async () => {
  const f = await accountIdSeat('opencode-account-id-', 'main-first')
  const host = await f.open()
  f.net.reply = async (bearer) => {
    if (bearer !== bearerOf(mainRow)) return undefined as never
    await f.addOrganizations()
    return new Response('expired', { status: 401 })
  }
  expect((await host.send('ses_account_id_401')).status).toBe(200)
  expect(f.sent.map(({ bearer }) => bearer)).toEqual([
    bearerOf(mainRow),
    bearerOf(withOrganization(mainRow)),
  ])
  expect((await host.send('ses_account_id_401')).status).toBe(200)
  expect(f.sent.at(-1)?.bearer).toBe(bearerOf(withOrganization(mainRow)))
})
