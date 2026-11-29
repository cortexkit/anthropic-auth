import { afterEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as core from '@cortexkit/anthropic-auth-core'
import { placeholderSecret } from '@cortexkit/common-auth/opencode2'
import { openSettings } from '@cortexkit/common-auth/settings'
import type { Plugin } from '@opencode/plugin'
import { parse } from 'jsonc-parser'
import { nativeAccountSettings } from '../../../core/src/native-account-view'
import { nativeQuotaCodec } from '../../../core/src/native-quota-codec'
import { nativeVaultPaths } from '../../../core/src/native-vault-paths'
import { settingsTestPaths } from '../../../core/src/tests/settings-record-paths-fixture.ts'
import {
  CLAUDE_POOL_LOGIN_METHOD_ID,
  CLAUDE_VAULT_ACTIVATION_METHOD_ID,
} from '../v2/activation'
import { createNativeMenuCapabilities } from '../v2/menu'
import * as reloadFactory from '../v2/reload'
import { setupAnthropicAuth } from '../v2/setup'
import * as sourceFactory from '../v2/source'
import { settingsReaderOutputs } from './opencode2-settings-readers'
import { snapshotSettings } from './settings-snapshot-fixture'
import { observeSettings } from './settings-snapshot-observe'
import {
  cacheKeepWarmSnapshot,
  expectedReleaseSnapshot,
} from './settings-snapshot-parity'

const cleanups: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
})

type TestHook = (draft: any) => unknown

function context(
  onInstall?: () => void,
  hooks = new Map<string, TestHook[]>(),
) {
  const registration = { dispose: async () => {} }
  return {
    session: {
      get: async () => ({}),
      hook: async (name: string, callback: TestHook) => {
        hooks.set(name, [...(hooks.get(name) ?? []), callback])
        return registration
      },
    },
    model: { transform: async () => registration },
    provider: { transform: async () => registration },
    integration: {
      transform: async () => {
        onInstall?.()
        return registration
      },
    },
    rpc: {
      register: async () => ({
        ...registration,
        events: { emit: async () => {} },
      }),
    },
    command: { transform: async () => registration },
    event: { subscribe: async function* () {} },
  } as unknown as Plugin.Context
}

async function put(file: string, value: unknown) {
  await fs.mkdir(dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value), { mode: 0o600 })
}

async function fixture(
  mode: 'local' | 'claustrum' = 'local',
  separate = false,
  afterSettingsStartup?: (started: core.StartedSettings) => Promise<void>,
) {
  const root = await fs.realpath(
    await fs.mkdtemp(join(tmpdir(), 'opencode2-settings-')),
  )
  cleanups.push(() => fs.rm(root, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    XDG_STATE_HOME: join(root, 'state'),
    OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
      root,
      'oc-enrollment',
    ),
    PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(root, 'pi-enrollment'),
  }
  if (separate)
    env.OPENCODE_ANTHROPIC_AUTH_FILE = join(
      root,
      'private',
      'anthropic-auth.json',
    )
  const defaults = core.getSettingsStorePaths('opencode', { env })
  const paths = await core.resolveNativePoolPaths(
    defaults.account,
    defaults.state,
    { kind: 'legacy' },
  )
  await put(paths.legacyConfig, { version: 1, accounts: [] })
  await put(paths.legacyState, { version: 1, accounts: {} })
  await core.runNativeMigration({
    paths,
    host: 'opencode',
    env,
    hostAuthPath: join(root, 'auth.json'),
    routingSourcePath: join(root, 'old-routing.json'),
    routingDestinationPath: join(root, 'routing.json'),
    processFence: async () => {},
    removePiAnthropicAuth: false,
  })
  if (mode === 'claustrum')
    await put(env.OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE!, {
      token: '01'.repeat(32),
      token_generation: 1,
    })
  const store = core.createNativePoolStore({
    paths: mode === 'local' ? paths : nativeVaultPaths(paths),
    quota: nativeQuotaCodec,
  })
  await store.initialize()
  cleanups.push(() => store.close())
  const target = core.getSettingsFilePath({ env })
  const { setSettingsFsForTest } = await import(
    new URL('fs.js', import.meta.resolve('@cortexkit/common-auth/settings'))
      .href
  )
  const initialLevel = core.getLogLevel()
  const initialDump = core.isDumpEnabled()
  const override = process.env.OPENCODE_ANTHROPIC_AUTH_LOG_LEVEL
  delete process.env.OPENCODE_ANTHROPIC_AUTH_LOG_LEVEL
  cleanups.push(() => {
    core.__setLogTestSink(null)
    core.setLogLevel(initialLevel)
    core.setDumpEnabled(initialDump)
    if (override === undefined)
      delete process.env.OPENCODE_ANTHROPIC_AUTH_LOG_LEVEL
    else process.env.OPENCODE_ANTHROPIC_AUTH_LOG_LEVEL = override
  })
  const opened: core.SettingsService[] = []
  let watch: (() => void) | undefined
  let watchCloses = 0
  let settingsIO = 0
  const recordIO = (path: string) => {
    if (path.startsWith(target)) settingsIO++
  }
  setSettingsFsForTest({
    readFile: (path: string, encoding: 'utf8') => {
      recordIO(path)
      return fs.readFile(path, encoding)
    },
    lstat: (path: string) => {
      recordIO(path)
      return fs.lstat(path)
    },
    realpath: (path: string) => {
      recordIO(path)
      return fs.realpath(path)
    },
    open: (path: string, ...args: [string, number?]) => {
      recordIO(path)
      return fs.open(path, ...args)
    },
  })
  cleanups.push(() => setSettingsFsForTest())
  const open = core.openSettingsService
  const openService = async (options: core.SettingsServiceOptions) => {
    if (options.host !== 'opencode') return open(options)
    const service = await open({
      ...options,
      dependencies: {
        readFile: async (path) => {
          settingsIO++
          return fs.readFile(path)
        },
        writeAppliedCopy: async () => {},
        open: (options) => {
          const handle = openSettings<typeof core.settingsDefinition.settings>(
            core.settingsDefinition,
            options,
          )
          const get: typeof handle.get = (name, context) => {
            settingsIO++
            return handle.get(name, context)
          }
          return {
            ...handle,
            get,
            watch: (callback) => {
              watch = callback
              return () => {
                watchCloses++
                watch = undefined
              }
            },
          }
        },
      },
    })
    if (service) opened.push(service)
    return service
  }
  const serviceSpy = spyOn(core, 'openSettingsService').mockImplementation(
    openService,
  )
  const starts: core.StartedSettings[] = []
  const startSettings = core.startSettings
  const startupSpy = spyOn(core, 'startSettings').mockImplementation(
    async (options) => {
      const started = await startSettings({
        ...options,
        start: {
          move: (input) => core.runSettingsMoveAtStartup(input),
          open: (input) => core.openSettingsService(input),
        },
      })
      starts.push(started)
      await afterSettingsStartup?.(started)
      return started
    },
  )
  const sources: sourceFactory.NativeSource[] = []
  const runtimes: core.NativeAccountRuntime[] = []
  const create = sourceFactory.createNativeAnthropicSource
  const sourceSpy = spyOn(
    sourceFactory,
    'createNativeAnthropicSource',
  ).mockImplementation((options) => {
    runtimes.push(options.runtime)
    const source = create(options)
    sources.push(source)
    return source
  })
  cleanups.push(() => {
    serviceSpy.mockRestore()
    startupSpy.mockRestore()
    sourceSpy.mockRestore()
  })
  const start = async (
    onInstall?: () => void,
    host?: Partial<Plugin.Context>,
  ) => {
    const hooks = new Map<string, TestHook[]>()
    const ctx = { ...context(onInstall, hooks), ...host }
    const dispose = await setupAnthropicAuth(ctx, {
      paths,
      vault: { env },
      local: { resolveIdentity: legacyIdentity },
      fetch: Object.assign(async () => Response.json({}), {
        preconnect: fetch.preconnect,
      }),
      cacheKeep: {
        registryDirectory: join(root, 'registry'),
        persistence: { root },
      },
    })
    cleanups.push(dispose)
    const live = async () => {
      const draft = {
        sessionID: 'settings-availability',
        agent: 'build',
        kind: 'primary',
        model: { providerID: 'anthropic', id: 'claude-sonnet-5' },
        request: new Request('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${placeholderSecret('anthropic')}`,
          },
          body: JSON.stringify({
            model: 'claude-sonnet-5',
            max_tokens: 8,
            messages: [{ role: 'user', content: 'Hello' }],
          }),
        }),
      }
      for (const hook of hooks.get('context') ?? [])
        await hook({ ...draft, messages: [] })
      const model = { ...draft, headers: {} as Record<string, string> }
      for (const hook of hooks.get('model.request') ?? []) await hook(model)
      for (const [name, value] of Object.entries(model.headers))
        draft.request.headers.set(name, value)
      for (const hook of hooks.get('http.request') ?? []) await hook(draft)
      const answered = {
        ...draft,
        response: Response.json({ usage: { output_tokens: 1 } }),
      }
      for (const hook of hooks.get('http.response') ?? []) await hook(answered)
      await answered.response.text()
      return draft.request
    }
    return { dispose, live, source: sources.at(-1)!, runtime: runtimes.at(-1)! }
  }
  return {
    root,
    env,
    paths,
    store,
    target,
    start,
    opened,
    openSettings: open,
    openService,
    starts,
    io: () => settingsIO,
    watchCloses: () => watchCloses,
    async changed() {
      if (!watch) throw new Error('Settings watch is not open')
      watch()
      await opened.at(-1)!.refresh()
    },
  }
}

const legacyIdentity = async () =>
  ({ accountUuid: '11111111-2222-4333-8444-555555555555' }) as never

test('OpenCode 2 shows zero prices only for active OAuth unless opted out', async () => {
  const f = await fixture()
  await put(f.target, {})
  type Connection = Awaited<
    ReturnType<Plugin.Context['integration']['connection']['active']>
  >
  const initial = Promise.withResolvers<Connection>()
  let active = initial.promise
  const registrations = new Map<string, 'oauth'>()
  let transform: Parameters<Plugin.Context['model']['transform']>[0] | undefined
  let publish: ((event: unknown) => void) | undefined
  let reloaded = Promise.withResolvers<void>()
  const registration = { dispose: async () => {} }
  const host = {
    model: {
      transform: async (apply: typeof transform) => {
        transform = apply
        return registration
      },
      reload: async () => reloaded.resolve(),
    },
    integration: {
      transform: async (
        apply: Parameters<Plugin.Context['integration']['transform']>[0],
      ) => {
        apply({
          method: {
            list: () => [],
            update: ({ method }: { method: { id: string; type: 'oauth' } }) => {
              registrations.set(method.id, method.type)
            },
          },
        } as never)
        return registration
      },
      connection: { active: () => active },
    },
    event: {
      subscribe: ({
        signal,
        types,
      }: {
        signal: AbortSignal
        types?: string[]
      }) =>
        types?.includes('credential.switched')
          ? new ReadableStream({
              start(controller) {
                publish = (event) => controller.enqueue(event)
                signal.addEventListener('abort', () => controller.close(), {
                  once: true,
                })
              },
            })
          : (async function* () {})(),
    },
  } as unknown as Partial<Plugin.Context>
  await f.start(undefined, host)

  const listPrice = [
    { input: 1, output: 4, cache: { read: 0.2, write: 1.25 } },
    {
      input: 2,
      output: 8,
      cache: { read: 0.4, write: 2.5 },
      tier: { type: 'context', size: 100_000 },
    },
  ]
  const zeroPrice = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }]
  const price = () => {
    // OpenCode runs each projection against the original catalogue, not the
    // result of the previous projection.
    const model = {
      id: 'claude-haiku-5-5',
      modelID: 'claude-haiku-5-5',
      variants: [],
      cost: structuredClone(listPrice),
    }
    transform!({
      list: () => [model],
      update: (
        _provider: string,
        _id: string,
        update: (value: typeof model) => void,
      ) => update(model),
    } as never)
    return model.cost
  }
  const connection = (id: string, method: 'oauth' | 'key' | undefined) =>
    ({ type: 'credential', id, label: id, method }) as Connection
  const select = async (next: Connection, event?: unknown) => {
    active = Promise.resolve(next)
    reloaded = Promise.withResolvers<void>()
    publish!(
      event ?? {
        type: 'credential.switched',
        data: { integrationID: 'anthropic' },
      },
    )
    await reloaded.promise
  }
  expect(price()).toEqual(listPrice)
  expect(registrations.get(CLAUDE_POOL_LOGIN_METHOD_ID)).toBe('oauth')
  expect(registrations.get(CLAUDE_VAULT_ACTIVATION_METHOD_ID)).toBe('oauth')
  initial.resolve(
    connection('pool', registrations.get(CLAUDE_POOL_LOGIN_METHOD_ID)),
  )
  await Bun.sleep(0)
  expect(price()).toEqual(zeroPrice)

  const failedRead = Promise.withResolvers<Connection>()
  active = failedRead.promise
  const failure = new Error('temporary connection lookup failure')
  const ignoredRejection = active.catch(() => {})
  publish!({
    type: 'credential.updated',
    data: { integrationID: 'anthropic' },
  })
  failedRead.reject(failure)
  await ignoredRejection
  await Bun.sleep(0)
  expect(price()).toEqual(zeroPrice)

  await select(connection('api-key', 'key'))
  expect(price()).toEqual(listPrice)
  await select(
    connection('vault', registrations.get(CLAUDE_VAULT_ACTIVATION_METHOD_ID)),
  )
  expect(price()).toEqual(zeroPrice)
  await select({ type: 'env', name: 'ANTHROPIC_API_KEY' } as Connection, {
    type: 'credential.updated',
    data: {},
  })
  expect(price()).toEqual(listPrice)

  await select(connection('pool', 'oauth'))
  reloaded = Promise.withResolvers<void>()
  await put(f.target, { cost_zeroing_enabled: false })
  await f.changed()
  await reloaded.promise
  expect(price()).toEqual(listPrice)
})

test('OpenCode 2 starts opted-in Prime before any model request', async () => {
  const f = await fixture()
  await put(f.target, { prime_enabled: true })
  const managers: core.PrimeManager[] = []
  const start = core.PrimeManager.prototype.start
  const spy = spyOn(core.PrimeManager.prototype, 'start').mockImplementation(
    function (this: core.PrimeManager) {
      managers.push(this)
      start.call(this)
    },
  )
  cleanups.push(() => spy.mockRestore())

  const plugin = await f.start()
  expect(managers).toHaveLength(1)
  expect((await managers[0]!.options.loadStorage())?.prime?.enabled).toBe(true)
  await plugin.dispose()
  expect(managers[0]!.isStopped()).toBe(true)
})

async function seedLegacyRequest(f: Awaited<ReturnType<typeof fixture>>) {
  await f.store.add({
    id: 'legacy',
    identity: '11111111-2222-4333-8444-555555555555',
    credential: {
      type: 'oauth',
      access: 'sk-ant-oat01-settings-legacy',
      refresh: 'synthetic-refresh',
      expires: Date.now() + 3_600_000,
    },
  })
  await f.store.updateSettings(() => ({
    mainAccountId: 'legacy',
    quota: { enabled: false },
    claudeFast: { enabled: true },
  }))
  await put(f.target, { quota_enabled: 'on', claude_fast_enabled: false })
}

type ImportWriter = ReturnType<
  typeof openSettings<typeof core.settingsDefinition.settings>
>['update']

async function interceptImport(
  f: Awaited<ReturnType<typeof fixture>>,
  intercept: (
    write: () => ReturnType<ImportWriter>,
  ) => ReturnType<ImportWriter>,
) {
  const paths = await settingsTestPaths(f.target, { env: f.env })
  const lease = await f.openSettings({
    file: f.target,
    records: paths.records,
    dependencies: {
      open: (options) => {
        const handle = openSettings<typeof core.settingsDefinition.settings>(
          core.settingsDefinition,
          options,
        )
        return {
          ...handle,
          watch: () => () => {},
          update: (plan, context) =>
            intercept(() => handle.update(plan, context)),
        }
      },
    },
  })
  cleanups.push(() => lease?.dispose())
  return { paths, dispose: () => lease?.dispose() }
}

test('OC2 settings import race preserves all menu edits and quota protection after restart', async () => {
  const firstPlanned = Promise.withResolvers<void>()
  const secondPlanned = Promise.withResolvers<void>()
  const winnerImported = Promise.withResolvers<void>()
  const loserStarted = Promise.withResolvers<void>()
  let starts = 0
  const f = await fixture('local', false, async () => {
    if (++starts !== 1) return
    // Let the losing start acquire the shared runtime first.
    winnerImported.resolve()
    await loserStarted.promise
  })
  await seedLegacyRequest(f)
  await f.store.updateSettings((settings) => ({
    ...settings,
    logging: { level: 'info' },
    quota: { enabled: false, minimumRemaining: { five_hour: 10 } },
  }))
  await put(f.target, { log_level: 'warn' })
  let attempts = 0
  const interceptor = await interceptImport(f, async (write) => {
    if (++attempts === 1) {
      firstPlanned.resolve()
      await secondPlanned.promise
    } else if (attempts === 2) {
      secondPlanned.resolve()
      await winnerImported.promise
    }
    return write()
  })
  const first = f.start()
  await firstPlanned.promise
  const second = f.start()
  const releaseWinner = () => loserStarted.resolve()
  void second.then(releaseWinner, releaseWinner)
  const [winner, loser] = await Promise.all([first, second])
  expect(attempts).toBe(2)

  const menu = createNativeMenuCapabilities({
    runtime: loser.runtime,
    source: loser.source,
    start: async () => {},
  })
  cleanups.push(() => menu.close())
  const responses = [
    await menu.dispatch(
      {
        action: 'logging-level',
        values: { level: 'debug' },
      },
      {},
    ),
    await menu.dispatch({ action: 'killswitch-on', values: {} }, {}),
    await menu.dispatch(
      {
        action: 'killswitch-set',
        values: { entries: [{ account: 'main', fh: 60, sd: 10 }] },
      },
      {},
    ),
  ]

  await menu.close()
  await winner.dispose()
  await loser.dispose()
  await interceptor.dispose()
  const fresh = await f.start()
  const snapshot = await fresh.runtime.read()
  const window = {
    remainingPercent: 30,
    usedPercent: 70,
    checkedAt: Date.now(),
  }
  const account = {
    ...snapshot.accounts[0]!,
    quota: { five_hour: window, seven_day: window },
  }
  expect({
    starts: f.starts
      .slice(0, 2)
      .map((started) => [started.mode, !!started.service]),
    menu: responses.map((response) => response.ok),
    level: snapshot.policyStorage.logging?.level,
    killswitch: core.isKillswitchEnabled(snapshot.policyStorage),
    floor: core.getKillswitchThresholdsForAccount(snapshot.policyStorage)
      .five_hour,
    policy: core.nativeAccountPolicy(account, snapshot),
  }).toEqual({
    starts: [
      ['user-file', true],
      ['user-file', true],
    ],
    menu: [true, true, true],
    level: 'debug',
    killswitch: true,
    floor: 60,
    policy: {
      status: 'blocked',
      reason: 'quota-ineligible',
      quotaPolicyLimits: ['killswitch'],
    },
  })
})

for (const [replacement, outcome, opensService] of [
  ['{"quota_minimum_remaining_five_hour":42}', 'import-pending', true],
  ['{malformed', 'import-refused', false],
] as const) {
  test(`OC2 settings startup handles ${outcome} without overwriting a concurrent file change`, async () => {
    const f = await fixture()
    await f.store.updateSettings(() => ({
      quota: { minimumRemaining: { five_hour: 10 } },
    }))
    await put(f.target, { log_level: 'warn' })
    let replaced = false
    await interceptImport(f, async (write) => {
      if (!replaced) {
        replaced = true
        await fs.writeFile(f.target, replacement)
      }
      return write()
    })
    await f.start()
    expect(replaced).toBe(true)
    expect(f.starts[0]?.mode).toBe('legacy')
    expect(f.starts[0]?.diagnostic?.outcome).toBe(outcome)
    expect(!!f.starts[0]?.service).toBe(opensService)
    expect(await fs.readFile(f.target, 'utf8')).toBe(replacement)
  })
}

async function seedStrictLegacyRequest(f: Awaited<ReturnType<typeof fixture>>) {
  await seedLegacyRequest(f)
  const legacy = core.createNativeAccountRuntime({
    paths: f.paths,
    host: 'opencode',
    local: { resolveIdentity: legacyIdentity },
    vault: { env: f.env },
  })
  cleanups.push(() => legacy.close())
  const credential = await legacy.authorizeLocal('main')
  if (credential.status !== 'usable')
    throw new Error('Legacy credential unavailable')
  const window = { remainingPercent: 95, usedPercent: 5, checkedAt: Date.now() }
  await legacy.publishLocal(credential.subject, {
    quota: {
      five_hour: window,
      seven_day: window,
      accountIdentity: '11111111-2222-4333-8444-555555555555',
    },
  })
  await legacy.close()
  await f.store.updateSettings((settings) => ({
    ...settings,
    killswitch: {
      enabled: true,
      main: { five_hour: 80, seven_day: 0, scoped: 0 },
    },
  }))
}

function captureAuthorityTimers() {
  const ticks: (() => Promise<void>)[] = []
  const acquire = core.acquireNativeAccountRuntime
  const acquisition = spyOn(
    core,
    'acquireNativeAccountRuntime',
  ).mockImplementation((options) =>
    acquire({
      ...options,
      settingsAuthority: {
        ...options.settingsAuthority,
        schedule: (callback) => {
          ticks.push(callback)
          return () => {}
        },
      },
    }),
  )
  cleanups.push(() => acquisition.mockRestore())
  return ticks
}

test('OC2 legacy startup with a failed service open joins a later move on the authority timer without moving again', async () => {
  const f = await fixture()
  await seedLegacyRequest(f)
  await fs.rm(f.target)
  const run = core.runSettingsMoveAtStartup
  let moves = 0
  const move = spyOn(core, 'runSettingsMoveAtStartup').mockImplementation(
    (options) => {
      moves++
      return run({ ...options, fence: { registration: undefined } })
    },
  )
  let unavailable = true
  let opens = 0
  const opening = spyOn(core, 'openSettingsService').mockImplementation(
    (options) => {
      if (options.host !== 'opencode') return f.openSettings(options)
      opens++
      if (unavailable)
        return Promise.reject(new Error('synthetic legacy open failure'))
      return f.openService(options)
    },
  )
  cleanups.push(() => {
    move.mockRestore()
    opening.mockRestore()
  })
  const ticks = captureAuthorityTimers()
  const instance = await f.start()
  expect(f.starts[0]?.mode).toBe('legacy')
  expect(f.starts[0]?.reopen).toBeDefined()
  expect(f.opened).toHaveLength(0)
  expect(ticks).toHaveLength(1)
  const beforeRequest = opens
  expect((await instance.live()).headers.get('authorization')).toBe(
    'Bearer sk-ant-oat01-settings-legacy',
  )
  expect(opens).toBe(beforeRequest)
  await put(f.target, { quota_enabled: 'off', claude_fast_enabled: false })
  await core.writeSettingsMoveMarker(
    await settingsTestPaths(f.target, { env: f.env }),
    { env: f.env },
  )
  unavailable = false
  await ticks[0]!()
  expect(instance.runtime.getSettingsStatus?.()).toBeDefined()
  expect(
    (await instance.source.requestOptions!({ ...request(), accountId: 'main' }))
      .fastModeEnabled,
  ).toBe(false)
  expect((await instance.live()).headers.get('authorization')).toBe(
    'Bearer sk-ant-oat01-settings-legacy',
  )
  const menu = createNativeMenuCapabilities({
    runtime: instance.runtime,
    source: instance.source,
    start: async () => {},
  })
  cleanups.push(() => menu.close())
  await menu.readStatus('dump')
  expect(moves).toBe(1)
  await instance.dispose()
  expect(f.watchCloses()).toBe(1)
})

test('OC2 imports stricter legacy protection at its own level and adopts the file in the same start', async () => {
  const f = await fixture()
  await seedStrictLegacyRequest(f)
  const instance = await f.start()
  expect(f.starts[0]?.mode).toBe('user-file')
  expect(f.starts[0]?.service).toBeDefined()
  expect(f.opened).toHaveLength(1)
  expect(JSON.parse(await fs.readFile(f.target, 'utf8'))).toMatchObject({
    quota_enabled: 'on',
    claude_fast_enabled: false,
    killswitch_enabled: { opencode: true },
    killswitch_default_five_hour: { opencode: 80 },
  })
  expect(
    JSON.parse(await fs.readFile(`${f.target}.moved.opencode`, 'utf8')),
  ).toMatchObject({ version: 1, host: 'opencode' })
  const service = f.opened[0]
  if (!service) throw new Error('Adopted settings service unavailable')
  expect(service.resolve('opencode')).toMatchObject({
    killswitch_enabled: true,
    killswitch_default_five_hour: 80,
  })
  expect(service.resolve('pi')).toMatchObject({
    killswitch_enabled: false,
    killswitch_default_five_hour: 5,
  })
  expect(
    (await instance.source.requestOptions!({ ...request(), accountId: 'main' }))
      .fastModeEnabled,
  ).toBe(false)
})

test('OC2 import-refused after a failed write serves legacy settings without reopening or retrying until a new instance starts', async () => {
  const f = await fixture()
  await seedStrictLegacyRequest(f)
  let attempts = 0
  const failing = await f.openSettings({
    file: f.target,
    records: (await settingsTestPaths(f.target, { env: f.env })).records,
    dependencies: {
      open: (options) => {
        const handle = openSettings<typeof core.settingsDefinition.settings>(
          core.settingsDefinition,
          options,
        )
        return {
          ...handle,
          update: async () => {
            attempts++
            throw new Error('synthetic settings write failure')
          },
        }
      },
    },
  })
  cleanups.push(() => failing?.dispose())
  const run = core.runSettingsMoveAtStartup
  const outcomes: string[] = []
  const move = spyOn(core, 'runSettingsMoveAtStartup').mockImplementation(
    async (options) => {
      const result = await run(options)
      outcomes.push(result.outcome)
      return result
    },
  )
  cleanups.push(() => move.mockRestore())
  const records: core.LogTestRecord[] = []
  core.setLogLevel('info')
  core.__setLogTestSink((record) => records.push(record))
  const ticks = captureAuthorityTimers()
  const instance = await f.start()
  expect(outcomes).toEqual(['import-refused'])
  expect(attempts).toBe(1)
  await failing?.dispose()
  expect(f.starts[0]?.mode).toBe('legacy')
  expect(f.starts[0]?.service).toBeUndefined()
  expect(f.starts[0]?.fallback).toBeUndefined()
  expect(f.starts[0]?.reopen).toBeUndefined()
  expect(f.opened).toHaveLength(0)
  expect(ticks).toHaveLength(0)
  await expect(fs.stat(`${f.target}.moved.opencode`)).rejects.toMatchObject({
    code: 'ENOENT',
  })
  expect(
    (await instance.source.requestOptions!({ ...request(), accountId: 'main' }))
      .fastModeEnabled,
  ).toBe(true)
  expect((await instance.live()).headers.get('authorization')).toBe(
    'Bearer sk-ant-oat01-settings-legacy',
  )
  expect(
    records.filter((record) =>
      record.message.includes('Settings startup failed'),
    ),
  ).toHaveLength(0)
  await put(f.target, {
    quota_enabled: 'off',
    claude_fast_enabled: false,
    killswitch_enabled: true,
    killswitch_default_five_hour: 80,
  })
  const file = await fs.readFile(f.target, 'utf8')
  const menu = createNativeMenuCapabilities({
    runtime: instance.runtime,
    source: instance.source,
    start: async () => {},
  })
  cleanups.push(() => menu.close())
  await menu.readStatus('dump')
  await menu.dispatch({ action: 'dump-on', values: {} }, {})
  expect(outcomes).toEqual(['import-refused'])
  expect(
    (await instance.runtime.read()).policyStorage.claudeFast?.enabled,
  ).toBe(true)
  expect(await fs.readFile(f.target, 'utf8')).toBe(file)
  expect(attempts).toBe(1)
  expect(f.opened).toHaveLength(0)
  expect(ticks).toHaveLength(0)
  await expect(fs.stat(`${f.target}.moved.opencode`)).rejects.toMatchObject({
    code: 'ENOENT',
  })
  await instance.dispose()
  const restarted = await f.start()
  expect(outcomes).toHaveLength(2)
  expect(outcomes.at(-1)).not.toBe('import-refused')
  expect(f.starts.at(-1)?.mode).toBe('user-file')
  expect(
    (
      await restarted.source.requestOptions!({
        ...request(),
        accountId: 'main',
      })
    ).fastModeEnabled,
  ).toBe(false)
  expect(await fs.stat(`${f.target}.moved.opencode`)).toBeDefined()
})

for (const stage of ['move', 'service open'] as const) {
  test(`OC2 settings ${stage} failure still installs and serves a legacy-store request`, async () => {
    const f = await fixture()
    await seedLegacyRequest(f)
    if (stage === 'move') await fs.rm(f.target)
    const records: core.LogTestRecord[] = []
    core.setLogLevel('info')
    core.__setLogTestSink((record) => records.push(record))
    const failure =
      stage === 'move'
        ? spyOn(core, 'runSettingsMoveAtStartup').mockRejectedValue(
            new Error(`private settings failure at ${f.target}`),
          )
        : spyOn(core, 'openSettingsService').mockImplementation((options) =>
            options.host === 'opencode'
              ? Promise.reject(
                  new Error(`private settings failure at ${f.target}`),
                )
              : f.openSettings(options),
          )
    cleanups.push(() => failure.mockRestore())
    let installed = false
    const instance = await f.start(() => {
      installed = true
    })
    expect(installed).toBe(true)
    expect(instance.runtime.getSettingsStatus?.()).toBeUndefined()
    expect(
      (await instance.runtime.read()).policyStorage.claudeFast?.enabled,
    ).toBe(true)
    expect((await instance.live()).headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-settings-legacy',
    )
    const warnings = records.filter((record) =>
      record.message.includes('Settings startup failed'),
    )
    expect(warnings.length).toBeLessThanOrEqual(1)
    expect(
      warnings.every(
        (record) =>
          record.level === 'warn' &&
          record.payload === undefined &&
          record.message ===
            'Settings startup failed; protection settings use their last applied values until the settings file can be opened.',
      ),
    ).toBe(true)
    expect(JSON.stringify(records)).not.toContain('private settings failure')
    expect(JSON.stringify(warnings)).not.toContain(f.target)
  })
}

test('OC2 service open failure after a move enforces the stricter applied copy until the authority timer reopens it', async () => {
  const f = await fixture()
  await seedLegacyRequest(f)
  await fs.rm(f.target)
  const legacy = core.createNativeAccountRuntime({
    paths: f.paths,
    host: 'opencode',
    local: { resolveIdentity: legacyIdentity },
    vault: { env: f.env },
  })
  cleanups.push(() => legacy.close())
  const credential = await legacy.authorizeLocal('main')
  if (credential.status !== 'usable')
    throw new Error('Legacy credential unavailable')
  const now = Date.now()
  const window = { remainingPercent: 50, usedPercent: 50, checkedAt: now }
  await legacy.publishLocal(credential.subject, {
    quota: {
      five_hour: window,
      seven_day: window,
      accountIdentity: '11111111-2222-4333-8444-555555555555',
    },
  })
  await f.store.updateSettings((settings) => ({
    ...settings,
    quota: { enabled: true, failClosedOnUnknownQuota: true },
    killswitch: {
      enabled: true,
      main: { five_hour: 5, seven_day: 0, scoped: 0 },
    },
  }))
  const before = await legacy.read()
  expect(
    core.quotaSnapshotPassesPolicy(
      before.accounts[0]!.quota,
      before.policyStorage,
    ),
  ).toBe(true)
  await legacy.close()
  const stricter = {
    ...core.legacySettingsProtection(before.settings, 'opencode'),
    killswitch_default_five_hour: 80,
  }
  await core.writeSettingsProtectionCopy(
    (await settingsTestPaths(f.target, { env: f.env })).records,
    'opencode',
    {
      readAt: now,
      values: stricter,
    },
  )
  let unavailable = true
  let opens = 0
  const openFailure = spyOn(core, 'openSettingsService').mockImplementation(
    (options) => {
      if (options.host !== 'opencode') return f.openSettings(options)
      opens++
      if (unavailable)
        return Promise.reject(new Error('synthetic settings open failure'))
      return f.openService(options)
    },
  )
  const ticks: (() => Promise<void>)[] = []
  const acquire = core.acquireNativeAccountRuntime
  const acquisition = spyOn(
    core,
    'acquireNativeAccountRuntime',
  ).mockImplementation((options) =>
    acquire({
      ...options,
      settingsAuthority: {
        ...options.settingsAuthority,
        schedule: (callback) => {
          ticks.push(callback)
          return () => {}
        },
      },
    }),
  )
  cleanups.push(() => {
    openFailure.mockRestore()
    acquisition.mockRestore()
  })
  const instance = await f.start()
  expect(await fs.stat(`${f.target}.moved`)).toBeDefined()
  expect(f.starts[0]?.fallback?.rung).toBe(1)
  const policy = (await instance.runtime.read()).policyStorage
  expect(core.getKillswitchThresholdsForAccount(policy).five_hour).toBe(80)
  expect(policy.claudeFast?.enabled).toBe(true)
  const beforeRequest = opens
  await expect(instance.live()).rejects.toThrow()
  expect(opens).toBe(beforeRequest)
  expect(ticks).toHaveLength(1)
  unavailable = false
  await ticks[0]!()
  expect(instance.runtime.getSettingsStatus?.()).toBeDefined()
  expect(
    core.getKillswitchThresholdsForAccount(
      (await instance.runtime.read()).policyStorage,
    ).five_hour,
  ).toBe(5)
  expect((await instance.live()).headers.get('authorization')).toBe(
    'Bearer sk-ant-oat01-settings-legacy',
  )
  await instance.dispose()
  expect(f.watchCloses()).toBe(1)
})

test('OC2 failed first settings authority check does not abort requests or later menu probes', async () => {
  const f = await fixture()
  await seedLegacyRequest(f)
  const acquire = core.acquireNativeAccountRuntime
  let probes = 0
  const acquisition = spyOn(
    core,
    'acquireNativeAccountRuntime',
  ).mockImplementation((options) => {
    const runtime = acquire(options)
    return {
      ...runtime,
      prepareSettingsAction: async () => {
        if (++probes === 1)
          throw new Error(`private authority failure at ${f.target}`)
        await runtime.prepareSettingsAction?.()
      },
    }
  })
  cleanups.push(() => acquisition.mockRestore())
  const records: core.LogTestRecord[] = []
  core.setLogLevel('info')
  core.__setLogTestSink((record) => records.push(record))
  // Keep the user-file policy permissive so this test isolates startup's probe.
  await put(f.target, { quota_enabled: 'off' })
  const instance = await f.start()
  expect((await instance.live()).headers.get('authorization')).toBe(
    'Bearer sk-ant-oat01-settings-legacy',
  )
  const menu = createNativeMenuCapabilities({
    runtime: instance.runtime,
    source: instance.source,
    start: async () => {},
  })
  cleanups.push(() => menu.close())
  await menu.readStatus('dump')
  expect(probes).toBe(2)
  const warnings = records.filter(
    (record) =>
      record.message ===
      'Settings authority check failed; continuing with current settings.',
  )
  expect(warnings).toHaveLength(1)
  expect(warnings[0]?.level).toBe('warn')
  expect(warnings[0]?.message).toBe(
    'Settings authority check failed; continuing with current settings.',
  )
  expect(warnings[0]?.payload).toBeUndefined()
  expect(JSON.stringify(records)).not.toContain('private authority failure')
})

function request(modelID = 'claude-sonnet-5') {
  return {
    attemptId: 'settings-attempt',
    sessionID: 'settings-session',
    accountId: 'api',
    route: 'oauth' as const,
    agent: 'build',
    modelID,
    transport: undefined,
    dispatch: 'direct' as const,
    providerID: 'anthropic',
    kind: 'primary' as const,
    correlation: {},
    provenance: {} as sourceFactory.NativeSourceProvenance,
  }
}

test('OC2 startup moves and resolves before installation; request settings use memory and watch changes are live', async () => {
  const f = await fixture()
  await f.store.updateSettings(() => ({
    dump: { enabled: true },
    quota: { enabled: false },
  }))
  const instance = await f.start(() => {
    expect(f.opened).toHaveLength(1)
    expect(f.opened[0]!.resolve('opencode').dump_enabled).toBe(true)
  })
  expect(await fs.stat(`${f.target}.moved`)).toBeDefined()
  expect(core.isDumpEnabled()).toBe(true)
  // Settings authority is independent of account availability.
  const before = f.io()
  await instance.source.isDumpEnabled?.()
  await instance.runtime.read('claude-sonnet-5')
  expect(f.io()).toBe(before)
  await put(f.target, { dump_enabled: false, prime_enabled: true })
  await f.changed()
  expect(await instance.source.isDumpEnabled?.()).toBe(false)
  expect(core.isDumpEnabled()).toBe(false)
  expect((await instance.runtime.read()).policyStorage.prime?.enabled).toBe(
    true,
  )
})

test('each OC2 instance holds a settings lease and reload closes the last watch', async () => {
  const f = await fixture()
  const first = await f.start()
  const second = await f.start()
  expect(f.opened).toHaveLength(2)
  await first.dispose()
  expect(f.watchCloses()).toBe(0)
  await put(f.target, { dump_enabled: true })
  await f.changed()
  expect((await second.runtime.read()).policyStorage.dump?.enabled).toBe(true)
  await second.dispose()
  expect(f.watchCloses()).toBe(1)
  const reloaded = await f.start()
  expect(await reloaded.source.isDumpEnabled?.()).toBe(true)
  await reloaded.dispose()
  expect(f.watchCloses()).toBe(2)
})

test('OC2 user-file logging changes live once, while startup preserves an environment override', async () => {
  const f = await fixture()
  await put(f.target, { log_level: 'debug' })
  process.env.OPENCODE_ANTHROPIC_AUTH_LOG_LEVEL = 'info'
  core.setLogLevel('info')
  const records: core.LogTestRecord[] = []
  core.__setLogTestSink((record) => records.push(record))
  await f.start()
  expect(core.getLogLevel()).toBe('info')
  expect(records.filter((r) => r.message === 'log level changed')).toHaveLength(
    0,
  )
  await put(f.target, { log_level: 'trace' })
  await f.changed()
  expect(core.getLogLevel()).toBe('trace')
  expect(records.filter((r) => r.message === 'log level changed')).toHaveLength(
    1,
  )
})

test('OC2 separate pool neither opens the default user file nor receives its defaults', async () => {
  const f = await fixture('local', true)
  await put(f.target, { dump_enabled: false, routing_mode: 'main-first' })
  await f.store.updateSettings(() => ({
    dump: { enabled: true },
    routing: { mode: 'fallback-first' },
  }))
  const instance = await f.start()
  expect(f.opened).toHaveLength(0)
  expect(f.io()).toBe(0)
  expect((await instance.runtime.read()).policyStorage.routing?.mode).toBe(
    'fallback-first',
  )
  expect(await instance.source.isDumpEnabled?.()).toBe(true)
})

test('OC2 source resolves all five model settings per request, including suffixed and unknown models', async () => {
  const f = await fixture()
  await put(f.target, {
    claude_cache_enabled: { default: 'off', 'claude-opus-5-5': 'on' },
    claude_cache_mode: { default: 'explicit', 'claude-opus-5-5': 'hybrid' },
    claude_fast_enabled: { default: false, 'claude-opus-5-5': true },
    cache_keep_enabled: { default: false, 'claude-opus-5-5': true },
    cache_keep_always: true,
    thinking_binding_prefix_mismatch_behavior: {
      default: 'error',
      'claude-opus-5-5': 'drop_block',
    },
  })
  const instance = await f.start()
  await instance.runtime.addApi({
    routeId: 'api',
    label: 'API',
    apiKey: 'synthetic-key',
  })
  const reads: (string | undefined)[] = []
  const read = instance.runtime.read.bind(instance.runtime)
  const readSpy = spyOn(instance.runtime, 'read').mockImplementation(
    (model) => {
      reads.push(model)
      return read(model)
    },
  )
  cleanups.push(() => readSpy.mockRestore())
  const before = f.io()
  for (const model of [
    'claude-opus-5-5',
    'claude-opus-5-5-20260101[1m]',
    'claude-sonnet-5',
    'unknown',
  ]) {
    const options = await instance.source.requestOptions!(request(model))
    const opus = model.startsWith('claude-opus-5-5')
    expect(options.cache1hEnabled).toBe(opus)
    expect(options.cache1hMode).toBe(opus ? 'hybrid' : 'explicit')
    expect(options.fastModeEnabled).toBe(opus)
    expect(options.thinkingPrefixMismatchBehavior).toBe(
      opus ? 'drop_block' : 'error',
    )
    const policy = (await instance.runtime.read(model)).policyStorage
    expect(core.isCacheKeepPersistentlyEnabled(policy)).toBe(opus)
    expect(reads).toContain(model)
  }
  expect(f.io()).toBe(before)
  await put(f.target, { claude_fast_enabled: true })
  await f.changed()
  const afterWatch = f.io()
  expect(
    (await instance.source.requestOptions!(request('unknown'))).fastModeEnabled,
  ).toBe(true)
  expect(f.io()).toBe(afterWatch)
})

test('OC2 rechecks legacy authority at instance start and on read and write menu actions', async () => {
  const f = await fixture()
  await f.store.updateSettings(() => ({ dump: { enabled: true } }))
  const run = core.runSettingsMoveAtStartup
  let publishAtInstanceStart = false
  const move = spyOn(core, 'runSettingsMoveAtStartup').mockImplementation(
    async (options) => {
      const result = await run({
        ...options,
        fence: { registration: undefined },
      })
      expect(result.mode).toBe('legacy')
      if (publishAtInstanceStart) {
        await put(f.target, { dump_enabled: false })
        await core.writeSettingsMoveMarker(
          await settingsTestPaths(f.target, { env: f.env }),
          { env: f.env },
        )
      }
      return result
    },
  )
  cleanups.push(() => move.mockRestore())
  const first = await f.start()
  expect(await first.source.isDumpEnabled?.()).toBe(true)
  expect(first.runtime.getSettingsStatus?.()).toBeUndefined()
  await put(f.target, { dump_enabled: false })
  await core.writeSettingsMoveMarker(
    await settingsTestPaths(f.target, { env: f.env }),
    { env: f.env },
  )
  const menu = createNativeMenuCapabilities({
    runtime: first.runtime,
    source: first.source,
    start: async () => {},
  })
  cleanups.push(() => menu.close())
  const prepare = first.runtime.prepareSettingsAction!.bind(first.runtime)
  let checks = 0
  const actions = spyOn(
    first.runtime,
    'prepareSettingsAction',
  ).mockImplementation(async () => {
    checks++
    await prepare()
  })
  cleanups.push(() => actions.mockRestore())
  await menu.readStatus('dump')
  expect(await first.source.isDumpEnabled?.()).toBe(false)
  await menu.dispatch({ action: 'dump-on', values: {} }, {})
  expect(checks).toBe(2)
  expect((await first.runtime.read()).policyStorage.dump?.enabled).toBe(true)
  const stored = await f.store.readSettings()
  if (stored.status !== 'ready') throw new Error('Legacy settings unavailable')
  expect(stored.settings.dump).toEqual({ enabled: true })
  await first.dispose()
  await fs.rm(f.target)
  await fs.rm(`${f.target}.moved`)
  publishAtInstanceStart = true
  const restarted = await f.start()
  expect(await restarted.source.isDumpEnabled?.()).toBe(false)
  expect(restarted.runtime.getSettingsStatus?.()).toBeDefined()
})

test.each(['local', 'claustrum'] as const)(
  'OC2 %s legacy writes never receive a user-file projected record',
  async (mode) => {
    const f = await fixture(mode)
    const original = {
      claudeCache: { enabled: false },
      quota: { enabled: true, failClosedOnUnknownQuota: false },
      nativeAccountOrder: ['old'],
    }
    await f.store.updateSettings(() => original)
    const instance = await f.start()
    await put(f.target, {
      claude_cache_enabled: 'on',
      quota_enabled: 'off',
      quota_fail_closed_on_unknown_quota: 'on',
    })
    await f.changed()
    expect((await instance.runtime.read()).policyStorage.quota?.enabled).toBe(
      'off',
    )
    const outcome = await instance.runtime.updateSettings((settings) => ({
      ...settings,
      nativeAccountOrder: ['new'],
    }))
    expect(outcome.outcome).toBe('saved')
    const stored = await f.store.readSettings()
    if (stored.status !== 'ready')
      throw new Error('Legacy settings unavailable')
    expect(stored.settings).toEqual({
      ...original,
      nativeAccountOrder: ['new'],
    })
    expect(
      typeof (stored.settings.claudeCache as { enabled: unknown }).enabled,
    ).toBe('boolean')
    expect(typeof (stored.settings.quota as { enabled: unknown }).enabled).toBe(
      'boolean',
    )
  },
)

for (const mode of ['local', 'claustrum'] as const) {
  for (const peer of ['absent', 'same'] as const) {
    for (const sample of ['explicit', 'absent'] as const) {
      test(`OC2 release byte snapshots in ${mode} with Pi ${peer}, three-way ${sample}`, async () => {
        const f = await fixture(mode)
        const legacy = nativeAccountSettings(
          snapshotSettings(sample === 'absent'),
        )
        await f.store.updateSettings(() => legacy)
        if (peer === 'same') {
          const peerPaths = core.getDefaultSettingsStorePaths('pi', {
            env: f.env,
          })
          const paths = await core.resolveNativePoolPaths(
            peerPaths.account,
            peerPaths.state,
            { kind: 'legacy' },
          )
          const store = core.createNativePoolStore({
            paths: mode === 'local' ? paths : nativeVaultPaths(paths),
            quota: nativeQuotaCodec,
          })
          cleanups.push(() => store.close())
          await store.initialize()
          await store.updateSettings(() => legacy)
          if (mode === 'claustrum')
            await put(f.env.PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE!, {
              token: '02'.repeat(32),
              token_generation: 1,
            })
        }
        const raw = core.createNativeAccountRuntime({
          paths: f.paths,
          host: 'opencode',
          vault: { env: f.env },
        })
        const before = (await raw.read()).policyStorage
        await raw.close()
        const bytes = await fs.readFile(
          mode === 'local' ? f.paths.config : nativeVaultPaths(f.paths).config,
          'utf8',
        )
        const instance = await f.start()
        const after = (await instance.runtime.read()).policyStorage
        for (const [phase, storage] of [
          ['before', before],
          ['after', after],
        ] as const) {
          settingsReaderOutputs(storage)
          const observed = await observeSettings(storage, 2)
          // Per-warm timings are tested separately and were absent in 2.11.2;
          // keep every older diagnostic and request byte in the release oracle.
          const compatible = {
            ...observed,
            warms: observed.warms.map((warm) =>
              cacheKeepWarmSnapshot(warm, 'current'),
            ),
            logs: observed.logs.filter(
              (record) =>
                !(
                  record.channel === 'cachekeep' &&
                  record.message === 'prewarm timing'
                ),
            ),
          }
          expect(JSON.stringify(compatible), phase).toBe(
            JSON.stringify(expectedReleaseSnapshot(2, sample)),
          )
          expect(observed.logs.length).toBeGreaterThan(0)
          expect(observed.track.tracked).toBe(true)
          expect(observed.warms).toHaveLength(sample === 'explicit' ? 1 : 0)
        }
        expect(
          await fs.readFile(
            mode === 'local'
              ? f.paths.config
              : nativeVaultPaths(f.paths).config,
            'utf8',
          ),
        ).toBe(bytes)
        expect(f.opened[0]!.snapshot().report).toEqual([])
      })
    }
  }
}

test.each(['local', 'claustrum'] as const)(
  'OC2 %s move preserves all readers when three-way fields were absent',
  async (mode) => {
    const f = await fixture(mode)
    const raw = core.createNativeAccountRuntime({
      paths: f.paths,
      host: 'opencode',
      vault: { env: f.env },
    })
    const before = settingsReaderOutputs((await raw.read()).policyStorage)
    await raw.close()
    const instance = await f.start()
    expect(
      settingsReaderOutputs((await instance.runtime.read()).policyStorage),
    ).toBe(before)
  },
)

for (const pi of ['never ran', 'stricter', 'unreadable'] as const) {
  test(`OC2 recreating a missing settings file when Pi's store is ${pi} ${pi === 'unreadable' ? 'is refused' : 'succeeds'}`, async () => {
    const f = await fixture()
    await core.writeSettingsMoveMarker(
      await settingsTestPaths(f.target, { env: f.env }),
      { env: f.env },
    )
    // Pi's own settings store (its account pool) under the same home.
    const store = join(
      dirname(core.getDefaultSettingsStorePaths('pi', { env: f.env }).account),
      'anthropic-auth-pool.json',
    )
    if (pi === 'stricter')
      await put(store, {
        version: 1,
        accounts: [],
        killswitch: { enabled: true, main: { five_hour: 55 } },
      })
    if (pi === 'unreadable') {
      await fs.mkdir(dirname(store), { recursive: true })
      await fs.writeFile(store, '{broken')
    }
    const started = await f.start()
    const result = await started.runtime.updateSettings((settings) => ({
      ...settings,
      dump: { enabled: true },
    }))
    if (pi === 'unreadable') {
      expect(result.outcome).toBe('refused')
      await expect(fs.readFile(f.target)).rejects.toThrow()
      return
    }
    expect(result.outcome).toBe('saved')
    const file = parse(await fs.readFile(f.target, 'utf8'))
    expect(file.dump_enabled).toBe(true)
    if (pi === 'stricter')
      expect(file.killswitch_default_five_hour).toMatchObject({ pi: 55 })
  })
}

test('OC2 starts when resolving the settings paths throws, logging only fixed text', async () => {
  const f = await fixture()
  const records: core.LogTestRecord[] = []
  core.__setLogTestSink((record) => records.push(record))
  const failure = spyOn(core, 'resolveSettingsPaths').mockImplementation(
    async () => {
      throw new Error(`private path ${f.root}`)
    },
  )
  cleanups.push(() => failure.mockRestore())
  const started = await f.start()
  expect(failure).toHaveBeenCalled()
  expect(started.runtime).toBeDefined()
  expect(await started.source.isDumpEnabled?.()).toBe(false)
  const warnings = records.filter((record) =>
    record.message.includes('Settings file paths could not be resolved'),
  )
  expect(warnings).toHaveLength(1)
  expect(
    records.some((record) => JSON.stringify(record).includes('private path')),
  ).toBe(false)
})

test('OC2 passes no empty settings path when both path lookups throw; startSettings resolves its own', async () => {
  const f = await fixture()
  // Only OpenCode 2's own lookups throw (each is its first call); the
  // settings startup that follows resolves the path itself.
  const failures = [
    spyOn(core, 'resolveSettingsPaths').mockImplementationOnce(async () => {
      throw new Error('private path')
    }),
    spyOn(core, 'getSettingsFilePath').mockImplementationOnce(() => {
      throw new Error('private path')
    }),
  ]
  const keys: string[] = []
  const create = reloadFactory.createReloadableRequestHooks
  const reload = spyOn(
    reloadFactory,
    'createReloadableRequestHooks',
  ).mockImplementation((ctx, key, version) => {
    keys.push(key)
    return create(ctx, key, version)
  })
  // The fixture already wraps startSettings in a spy.
  const startup = core.startSettings as unknown as ReturnType<
    typeof spyOn<typeof core, 'startSettings'>
  >
  cleanups.push(() => {
    for (const failure of failures) failure.mockRestore()
    reload.mockRestore()
  })
  const started = await f.start()
  for (const failure of failures) expect(failure).toHaveBeenCalled()
  expect(started.runtime).toBeDefined()
  // The reload key records no settings path rather than an empty one.
  expect(keys).toHaveLength(1)
  expect(JSON.parse(keys[0]!)[1]).toBeNull()
  // startSettings got no paths, so it resolved the target on its own.
  expect(startup.mock.calls.at(-1)?.[0].paths).toBeUndefined()
  expect(f.starts.at(-1)?.file).toBe(f.target)
})
