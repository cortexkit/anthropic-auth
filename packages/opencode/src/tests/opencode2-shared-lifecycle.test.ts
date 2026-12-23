import { expect, spyOn } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireNativeAccountRuntime,
  createNativeAccountRuntime,
  createNativePoolStore,
  type NativeAccountRuntime,
  type NativeAccountView,
  type NativeCustodyClient,
  type OAuthQuotaSnapshot,
  type ProviderAccountUuid,
  QUOTA_URL,
  resolveNativePoolPaths,
} from '@cortexkit/anthropic-auth-core'
import { acquireRefreshFileLock } from '@cortexkit/common-auth/fs'
import {
  fromNativeQuotaMap,
  nativeQuotaCodec,
  toNativeQuotaMap,
} from '../../../core/src/native-quota-codec.ts'
import { nativeVaultPaths } from '../../../core/src/native-vault-paths.ts'
import { insulaBackground } from '../../../core/src/tests/insula-watch-fixture.ts'
import { initializeNativeTestAuthority } from '../../../core/src/tests/native-authority-fixture.ts'
import { createTestLifetimeSuite } from '../../../core/src/tests/test-lifetime.ts'
import {
  recordedTimers,
  watchableVaultClient,
} from '../../../core/src/tests/vault-watch-fixture.ts'
import { startNativeAnthropicLifecycle } from '../v2/lifecycle.ts'

const { test, deferCleanup, gate } = createTestLifetimeSuite()

/**
 * Pool paths kept entirely under `root`. Without an explicit state path,
 * resolveNativePoolPaths takes the state file (and the runtime file beside it)
 * from OPENCODE_ANTHROPIC_AUTH_STATE_FILE when that is set. An earlier file in
 * the same `bun test` process can leave it set, and every test here would then
 * share one runtime file: the second test reads the first test's runtime state,
 * rejects it as invalid, and its lifecycle never lists the vault.
 */
const ownPoolPaths = (root: string) =>
  resolveNativePoolPaths(
    join(root, 'anthropic-auth.json'),
    join(root, 'anthropic-auth-state.json'),
  )

const identity = '11111111-2222-4333-8444-555555555555'
const window = (checkedAt: number, usedPercent: number) => ({
  checkedAt,
  usedPercent,
  remainingPercent: 100 - usedPercent,
})

test('OpenCode 2 sweeps old local poll fields while the serving account receives fresh headers', async () => {
  const now = Date.now()
  const old = now - 60 * 60_000
  const poll: OAuthQuotaSnapshot = {
    source: 'poll',
    checkedAt: old,
    five_hour: window(old, 20),
    seven_day: window(old, 40),
    scoped: [
      {
        ...window(old, 100),
        id: 'claude-weekly-scoped-fable',
        title: 'Fable only',
        modelName: 'Fable',
      },
    ],
  }
  const headers: OAuthQuotaSnapshot = {
    source: 'headers',
    checkedAt: now,
    five_hour: window(now, 21),
    seven_day: window(now, 41),
  }
  const quota = fromNativeQuotaMap(
    nativeQuotaCodec.merge(toNativeQuotaMap(poll), toNativeQuotaMap(headers)),
  )
  const tick = Promise.withResolvers<() => unknown>()
  const calls: string[] = []
  const runtime = {
    async read() {
      return {
        mode: 'local',
        policyStorage: { quota: { enabled: true } },
        accounts: [{ id: 'main', type: 'oauth', enabled: true, quota }],
      }
    },
    vault: {
      watch(options: Parameters<NativeAccountRuntime['vault']['watch']>[0]) {
        tick.resolve(() => options.onRefresh?.())
        return { ready: Promise.resolve(), close() {} }
      },
    },
    async fetchQuota(id: string) {
      calls.push(id)
    },
    async fetchProfile() {},
  } as unknown as NativeAccountRuntime
  const lifecycle = startNativeAnthropicLifecycle(runtime)
  deferCleanup(() => lifecycle.dispose())
  await (await tick.promise)()
  expect(calls).toEqual(['main'])
})

test('OpenCode 2 quota backoff leaves other sweep work eligible', async () => {
  const now = Date.now()
  const accounts: NativeAccountView[] = [
    {
      id: 'main',
      source: 'local',
      type: 'oauth',
      enabled: true,
      lastQuotaRefreshError: {
        message: 'Synthetic usage refusal',
        status: 429,
        checkedAt: now,
        nextRetryAt: now + 60_000,
      },
    },
    { id: 'fallback', source: 'local', type: 'oauth', enabled: true },
  ]
  const tick = Promise.withResolvers<() => unknown>()
  const quotaCalls: string[] = []
  const profileCalls: string[] = []
  const runtime = {
    async read() {
      return {
        mode: 'local',
        policyStorage: { quota: { enabled: true } },
        accounts,
      }
    },
    vault: {
      watch(options: Parameters<NativeAccountRuntime['vault']['watch']>[0]) {
        tick.resolve(() => options.onRefresh?.())
        return { ready: Promise.resolve(), close() {} }
      },
    },
    async fetchQuota(id: string) {
      quotaCalls.push(id)
    },
    async fetchProfile(id: string) {
      profileCalls.push(id)
    },
  } as unknown as NativeAccountRuntime
  const lifecycle = startNativeAnthropicLifecycle(runtime)
  deferCleanup(() => lifecycle.dispose())
  await (await tick.promise)()
  expect(quotaCalls).toEqual(['fallback'])
  expect(profileCalls).toEqual(['main', 'fallback'])
})

for (const mode of ['claustrum', 'local'] as const) {
  test(`OpenCode 2 quota sweeps honor 429 but not 403 backoff (${mode})`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'oc2-quota-backoff-'))
    let runtime: NativeAccountRuntime | undefined
    let lifecycle: ReturnType<typeof startNativeAnthropicLifecycle> | undefined
    deferCleanup(async () => {
      try {
        await lifecycle?.dispose()
        await runtime?.close()
      } finally {
        await rm(root, { force: true, recursive: true })
      }
    })
    const paths = await ownPoolPaths(root)
    await initializeNativeTestAuthority(paths)
    const enrollment = join(root, 'enrollment.json')
    const initial = Date.now()
    let now = initial
    const expires = initial + 3_600_000
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    deferCleanup(() => clock.mockRestore())
    const client: NativeCustodyClient = {
      async listScoped() {
        return {
          view: 'quota-backoff',
          grants: undefined,
          grantTuples: undefined,
          rows: [
            {
              id: 'oauth:anthropic',
              accountId: identity,
              credentialType: 'oauth',
              categories: ['anthropic-native'],
              serves: ['anthropic'],
              providerIds: [],
              chargeBasis: 'unknown',
              chargeBasisSource: 'unknown',
              refreshAdapter: 'anthropic',
              operations: ['read'],
              state: 'active',
              recordVersion: 1,
              createdAtMs: null,
            },
          ],
        }
      },
      async getScoped({ credentialId }) {
        return {
          credentialId,
          accountId: identity,
          material: 'synthetic-vault-access',
          recordVersion: 1,
          expiresAtMs: expires,
        }
      },
      async reportAuthFailureScoped() {},
      close() {},
    }
    if (mode === 'claustrum') {
      await writeFile(
        enrollment,
        JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
        { mode: 0o600 },
      )
    } else {
      const store = createNativePoolStore({ paths, quota: nativeQuotaCodec })
      try {
        await store.initialize()
        await store.add({
          id: 'fixture-primary',
          identity,
          credential: {
            type: 'oauth',
            access: 'sk-ant-oat01-synthetic-local-access',
            refresh: 'synthetic-refresh',
            expires,
          },
        })
        await store.updateSettings((settings) => {
          settings.mainAccountId = 'fixture-primary'
        })
      } finally {
        await store.close()
      }
    }
    runtime = createNativeAccountRuntime({
      paths,
      host: 'opencode',
      vault: {
        env: { OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: enrollment },
        connect: async () => client,
        now: () => now,
      },
      local: {
        now: () => now,
        resolveIdentity: async () => ({
          accountUuid: identity as ProviderAccountUuid,
          deviceId: 'synthetic-device',
          sessionId: 'synthetic-session',
        }),
      },
    })
    if (mode === 'claustrum') await runtime.vault.refresh()
    else expect((await runtime.authorizeLocal('main')).status).toBe('usable')
    expect((await runtime.read()).mode).toBe(mode)
    let tick: (() => void | Promise<void>) | undefined
    const watch = spyOn(runtime.vault, 'watch').mockImplementation(
      (options) => {
        tick = options.onRefresh
        return { ready: Promise.resolve(), close() {} }
      },
    )
    deferCleanup(() => watch.mockRestore())
    let quotaRequests = 0
    const transport: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0]) =>
        new Response('synthetic refusal', {
          status:
            String(input) === QUOTA_URL && ++quotaRequests === 1 ? 429 : 403,
        }),
      { preconnect: fetch.preconnect },
    )
    lifecycle = startNativeAnthropicLifecycle(runtime, transport)
    if (!tick) throw new Error('Missing lifecycle sweep')

    const publication =
      mode === 'local' ? spyOn(runtime, 'publishLocal') : undefined
    deferCleanup(() => publication?.mockRestore())
    // The sweep must honor backoff before the error publication can reach disk.
    const lease = await acquireRefreshFileLock({
      name: 'native-runtime',
      path:
        mode === 'claustrum' ? nativeVaultPaths(paths).runtime : paths.runtime,
      // Advancing the clock to the retry boundary must not expire the lease.
      ttlMs: 120_000,
    })
    if (!lease) throw new Error('Missing runtime lock')
    try {
      await expect(runtime.fetchQuota('main', transport)).rejects.toMatchObject(
        {
          status: 429,
        },
      )
      expect(
        (await runtime.read()).accounts.find((row) => row.id === 'main')
          ?.lastQuotaRefreshError,
      ).toMatchObject({
        status: 429,
        nextRetryAt: initial + 60_000,
      })
      await tick()
      expect(quotaRequests).toBe(1)

      now = initial + 59_999
      await tick()
      expect(quotaRequests).toBe(1)

      if (mode === 'local') {
        const foregroundCalls: string[] = []
        const foreground: typeof fetch = Object.assign(
          async (input: Parameters<typeof fetch>[0]) => {
            foregroundCalls.push(String(input))
            return new Response('synthetic refusal', { status: 403 })
          },
          { preconnect: fetch.preconnect },
        )
        const refusal = await runtime
          .fetchQuota('main', foreground)
          .catch((error: unknown) => error)
        expect(foregroundCalls).toEqual([QUOTA_URL])
        expect(refusal).toMatchObject({ status: 403 })
      }

      now = initial + 60_000
      await tick()
      expect(quotaRequests).toBe(2)
      await tick()
      expect(quotaRequests).toBe(3)
      if (publication) expect(publication).toHaveBeenCalledTimes(1)
      await lease.assertOwned()
    } finally {
      await lease.release()
      if (publication)
        await Promise.allSettled(
          publication.mock.results.map(({ value }) => value),
        )
      await runtime.vault.quotaObservations.drain()
    }
  })
}

test('OpenCode 2 applies cached Insula poll fields on the next vault sweep despite fresh headers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'oc2-vault-quota-sweep-'))
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  const paths = await ownPoolPaths(root)
  await initializeNativeTestAuthority(paths)
  const tokenPath = join(root, 'enrollment.json')
  await writeFile(
    tokenPath,
    JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
    { mode: 0o600 },
  )
  const now = Date.now()
  let clock = now - 120_000
  let checkedAt = clock
  let used = 100
  let insulaReads = 0
  let usageGets = 0
  const background = insulaBackground()
  const insula = {
    connectionFile: join(root, 'daemon.json'),
    watchUsage: background.watchUsage,
    async getUsage() {
      insulaReads++
      return {
        completeProviders: ['claude'],
        result: [
          {
            provider: 'claude',
            source: 'vault',
            account: identity,
            fetchedAt: new Date(checkedAt).toISOString(),
            usage: {
              secondary: { usedPercent: 50 },
              extraRateWindows: [
                { id: 'Fable', window: { usedPercent: used } },
              ],
            },
            pools: [
              {
                title: 'Extra usage',
                total: { minor: 100 },
                used: { minor: used },
              },
            ],
          },
        ],
      }
    },
  }
  const client: NativeCustodyClient = {
    insula,
    async listScoped() {
      return {
        view: 'quota-sweep',
        grants: undefined,
        grantTuples: undefined,
        rows: [
          {
            id: 'oauth:anthropic',
            accountId: identity,
            credentialType: 'oauth',
            categories: ['anthropic-native'],
            serves: ['anthropic'],
            providerIds: [],
            chargeBasis: 'unknown',
            chargeBasisSource: 'unknown',
            refreshAdapter: 'anthropic',
            operations: ['read'],
            state: 'active',
            recordVersion: 1,
            createdAtMs: null,
          },
        ],
      }
    },
    async getScoped({ credentialId }) {
      return {
        credentialId,
        accountId: identity,
        material: 'synthetic-sweep-access',
        recordVersion: 1,
        expiresAtMs: now + 3_600_000,
      }
    },
    async reportAuthFailureScoped() {},
    close() {},
  }
  const runtime = acquireNativeAccountRuntime({
    host: 'opencode',
    paths,
    vault: {
      env: { OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: tokenPath },
      connect: async () => client,
      now: () => clock,
      setTimeout: background.setTimeout,
      clearTimeout: background.clearTimeout,
    },
  })
  deferCleanup(() => runtime.close())
  const transport = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      if (String(input) === QUOTA_URL) usageGets++
      return Response.json({})
    },
    { preconnect: fetch.preconnect },
  )
  await runtime.vault.refresh()
  const snapshot = await runtime.read()
  expect(snapshot.mode).toBe('claustrum')
  const account = snapshot.accounts.find((account) => account.type === 'oauth')
  if (!account) throw new Error('Missing vault OAuth account')
  await runtime.fetchQuota(
    account.id,
    transport,
    undefined,
    undefined,
    'background',
  )
  await runtime.drainQuotaPublications()
  const publishHeaders = async (at: number) => {
    const receipt = await runtime.authorizeVault(account.id)
    expect(
      await runtime.vault.publish(receipt, {
        quota: {
          accountIdentity: identity,
          source: 'headers',
          checkedAt: at,
          seven_day: window(at, 30),
        },
      }),
    ).toBe(true)
  }
  const accountQuota = async () =>
    (await runtime.read()).accounts.find((row) => row.id === account.id)?.quota
  await publishHeaders(now - 30_000)
  expect((await accountQuota())?.scoped?.[0]?.usedPercent).toBe(100)

  clock = now - 1000
  checkedAt = clock
  used = 10
  const readsBeforeNotice = insulaReads
  background.notice()
  await publishHeaders(now)
  expect(insulaReads).toBe(readsBeforeNotice + 1)

  const swept = Promise.withResolvers<void>()
  const watch = runtime.vault.watch.bind(runtime.vault)
  const spy = spyOn(runtime.vault, 'watch').mockImplementation((options) =>
    watch({
      ...options,
      async onRefresh() {
        await options.onRefresh?.()
        swept.resolve()
      },
    }),
  )
  const readsBeforeSweep = insulaReads
  const lifecycle = startNativeAnthropicLifecycle(runtime, transport)
  deferCleanup(async () => {
    await lifecycle.dispose()
    spy.mockRestore()
  })
  await swept.promise
  await runtime.drainQuotaPublications()
  expect(insulaReads).toBe(readsBeforeSweep)
  expect(usageGets).toBe(0)
  expect(await accountQuota()).toMatchObject({
    scoped: [{ checkedAt, usedPercent: 10 }],
    extraUsage: { used: { amountMinor: 10 } },
    seven_day: window(now, 30),
  })
})

test('OpenCode 2 lifecycles share discovery and retain the surviving account lease', async () => {
  const root = await mkdtemp(join(tmpdir(), 'oc2-shared-lifecycle-'))
  const paths = await ownPoolPaths(root)
  const env = {
    OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
      root,
      'enrollment.json',
    ),
  }
  await writeFile(
    env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE,
    JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
    { mode: 0o600 },
  )
  const counts = { lists: 0, connects: 0, gets: 0, closes: 0 }
  const nextPoll = gate()
  const client: NativeCustodyClient = {
    async listScoped() {
      if (++counts.lists > 1) nextPoll.open()
      return {
        view: 'shared',
        rows: [
          {
            id: 'oauth:anthropic',
            accountId: '11111111-2222-4333-8444-555555555555',
            credentialType: 'oauth',
            categories: ['anthropic-native'],
            serves: ['anthropic'],
            providerIds: [],
            chargeBasis: 'unknown',
            chargeBasisSource: 'unknown',
            refreshAdapter: 'anthropic',
            operations: ['read'],
            state: 'active',
            recordVersion: 1,
            createdAtMs: null,
          },
        ],
        grants: undefined,
        grantTuples: undefined,
      }
    },
    async getScoped(input) {
      return {
        credentialId: input.credentialId,
        accountId: '11111111-2222-4333-8444-555555555555',
        material: `fresh-${++counts.gets}`,
        recordVersion: 1,
        expiresAtMs: Date.now() + 3_600_000,
      }
    },
    async reportAuthFailureScoped() {},
    close() {
      counts.closes++
    },
  }
  const options = {
    paths,
    host: 'opencode' as const,
    vault: {
      env,
      connect: async () => {
        counts.connects++
        return client
      },
    },
  }
  const a = acquireNativeAccountRuntime(options)
  const b = acquireNativeAccountRuntime(options)
  const timers = new Set<ReturnType<typeof setInterval>>()
  const ready: Promise<void>[] = []
  const watches = [a, b].map((runtime) => {
    const watch = runtime.vault.watch.bind(runtime.vault)
    return spyOn(runtime.vault, 'watch').mockImplementation((options) => {
      const subscription = watch({
        ...options,
        intervalMs: 1000,
        setInterval: ((fn: () => void, ms: number) => {
          const timer = setInterval(fn, ms)
          timers.add(timer)
          return timer
        }) as typeof setInterval,
        clearInterval: ((timer: ReturnType<typeof setInterval>) => {
          timers.delete(timer)
          clearInterval(timer)
        }) as typeof clearInterval,
      })
      ready.push(subscription.ready)
      return subscription
    })
  })
  const transport = Object.assign(async () => Response.json({}), {
    preconnect: fetch.preconnect,
  }) as typeof fetch
  const first = startNativeAnthropicLifecycle(a, transport)
  const second = startNativeAnthropicLifecycle(b, transport)
  deferCleanup(async () => {
    await Promise.all([first.dispose(), second.dispose()])
    a.close()
    b.close()
    for (const watch of watches) watch.mockRestore()
    for (const timer of timers) clearInterval(timer)
    await rm(root, { recursive: true, force: true })
  })
  await Promise.all(ready)
  expect(counts.connects).toBe(1)
  expect(counts.lists).toBe(1)
  expect(timers.size).toBe(1)
  await first.dispose()
  a.close()
  a.close()
  expect(counts.closes).toBe(0)
  await nextPoll.wait
  expect(counts.lists).toBe(2)
  const one = await b.authorizeVault('main')
  const two = await b.authorizeVault('main')
  expect(two).not.toBe(one)
  expect(two.accessToken).not.toBe(one.accessToken)
  await second.dispose()
  b.close()
  expect(counts.closes).toBe(1)
  expect(timers.size).toBe(0)
}, 10_000)

for (const outcome of ['watching', 'fallback'] as const)
  test(`OpenCode 2 lists the vault every five minutes only while a vault watch is open (${outcome})`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'oc2-vault-watch-'))
    deferCleanup(() => rm(root, { recursive: true, force: true }))
    const paths = await ownPoolPaths(root)
    const env = {
      OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
        root,
        'enrollment.json',
      ),
    }
    await writeFile(
      env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE,
      JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
      { mode: 0o600 },
    )
    const client: NativeCustodyClient = {
      async listScoped() {
        return {
          view: 'oc2-watch',
          rows: [
            {
              id: 'oauth:anthropic',
              accountId: '11111111-2222-4333-8444-555555555555',
              credentialType: 'oauth',
              categories: ['anthropic-native'],
              serves: ['anthropic'],
              providerIds: [],
              chargeBasis: 'unknown',
              chargeBasisSource: 'unknown',
              refreshAdapter: 'anthropic',
              operations: ['read'],
              state: 'active',
              recordVersion: 1,
              createdAtMs: null,
            },
          ],
          grants: undefined,
          grantTuples: undefined,
        }
      },
      async getScoped(input) {
        return {
          credentialId: input.credentialId,
          accountId: '11111111-2222-4333-8444-555555555555',
          material: 'fresh-watch',
          recordVersion: 1,
          expiresAtMs: Date.now() + 3_600_000,
        }
      },
      async reportAuthFailureScoped() {},
      close() {},
    }
    const vault = watchableVaultClient(client, gate)
    const timers = recordedTimers(deferCleanup)
    const runtime = acquireNativeAccountRuntime({
      paths,
      host: 'opencode',
      vault: { env, connect: async () => client },
    })
    // Keep the lifecycle's own 60 s pace; only the timer functions are ours.
    const watch = runtime.vault.watch.bind(runtime.vault)
    const spy = spyOn(runtime.vault, 'watch').mockImplementation((options) =>
      watch({
        ...options,
        setInterval: timers.setInterval,
        clearInterval: timers.clearInterval,
      }),
    )
    const transport = Object.assign(async () => Response.json({}), {
      preconnect: fetch.preconnect,
    }) as typeof fetch
    const lifecycle = startNativeAnthropicLifecycle(runtime, transport)
    deferCleanup(async () => {
      await lifecycle.dispose()
      runtime.close()
      spy.mockRestore()
    })
    const opened = await vault.nth(0)
    const poll = timers.created.find((timer) => timer.ms === 60_000)
    expect(poll && timers.live(poll.handle)).toBe(true)
    const before = timers.created.length
    if (outcome === 'watching') opened.notify('oc2-watch')
    else opened.finish({ kind: 'unsupported' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const added = timers.created.slice(before).map((timer) => timer.ms)
    if (outcome === 'watching') {
      expect(added).toEqual([5 * 60_000])
      expect(poll && timers.live(poll.handle)).toBe(false)
    } else {
      expect(added).toEqual([])
      expect(poll && timers.live(poll.handle)).toBe(true)
    }
  })
