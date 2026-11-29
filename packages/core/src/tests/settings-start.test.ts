import { afterEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { openSettings } from '@cortexkit/common-auth/settings'
import { parse } from 'jsonc-parser'

import { getHostClaustrumEnrollmentPaths } from '../claustrum-enrollment.ts'
import {
  __setLogTestSink,
  getLogLevel,
  type LogTestRecord,
  setLogLevel,
} from '../logger.ts'
import { acquireNativeAccountRuntime } from '../native-account-runtime.ts'
import { nativeQuotaCodec } from '../native-quota-codec.ts'
import { createNativeRuntimeSettings } from '../native-runtime-settings.ts'
import { beginNativeEmptyInit } from '../pool-authority.ts'
import { resolveNativePoolPaths } from '../pool-paths.ts'
import { createNativePoolStore } from '../pool-store.ts'
import { settingsDefinition } from '../settings-definition.ts'
import {
  __waitForSettingsRecordMirrorsForTest,
  getSettingsFilePath,
  getSettingsStorePaths,
  prepareSettingsRecordPaths,
  resolveSettingsPaths,
} from '../settings-paths.ts'
import {
  readSettingsProtectionCopy,
  writeSettingsProtectionCopy,
} from '../settings-protection-copy.ts'
import { legacySettingsProtection } from '../settings-protection-legacy.ts'
import {
  mostRestrictiveSettingsProtection,
  openSettingsService,
  type SettingsProtectionValues,
} from '../settings-service.ts'
import {
  __resetSettingsStartWarningForTest,
  type StartSettingsOptions,
  startSettings,
} from '../settings-start.ts'
import { settingsTestPaths } from './settings-record-paths-fixture.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'

const { test: lifetimeTest, deferCleanup, gate } = createTestLifetimeSuite()

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  __setLogTestSink(null)
  for (const close of cleanup.splice(0).reverse()) await close()
})

const stricter: SettingsProtectionValues = {
  ...legacySettingsProtection({}, 'opencode'),
  killswitch_enabled: true,
  killswitch_default_five_hour: 61,
}

async function fixture(file: 'present' | 'absent' = 'present') {
  const root = await mkdtemp(join(tmpdir(), 'settings-start-'))
  cleanup.push(async () => {
    await __waitForSettingsRecordMirrorsForTest()
    await rm(root, { recursive: true, force: true })
  })
  const target = join(root, 'settings.jsonc')
  const ownPoolPaths = await resolveNativePoolPaths(
    join(root, 'anthropic-auth.json'),
    join(root, 'anthropic-auth-state.json'),
    { kind: 'legacy' },
  )
  await beginNativeEmptyInit(ownPoolPaths)
  if (file === 'present')
    await writeFile(target, '{"killswitch_enabled":false}')
  const paths = await resolveSettingsPaths('opencode', {
    home: root,
    env: { ANTHROPIC_AUTH_SETTINGS_FILE: target },
  })
  let opens = 0
  let failOpens = 1
  const options: StartSettingsOptions = {
    host: 'opencode',
    home: root,
    env: {
      OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
        root,
        'oc-enrollment.json',
      ),
      PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
        root,
        'pi-enrollment.json',
      ),
    },
    paths,
    ownPoolPaths,
    initializeVaultSettings: async () => {},
    fence: { registration: undefined },
    protection: {
      // The legacy store is looser than the applied copy.
      readLegacyProtection: async (host) => legacySettingsProtection({}, host),
    },
    start: {
      move: async (input) => ({
        paths: input.paths ?? paths,
        mode: 'user-file',
        mayOpenService: true,
        outcome: 'moved',
      }),
      open: async (serviceOptions) => {
        opens++
        if (failOpens-- > 0) throw new Error('synthetic open failure')
        return openSettingsService(serviceOptions)
      },
    },
  }
  return { root, target, paths, options, opens: () => opens }
}

for (const host of ['opencode', 'pi'] as const) {
  for (const refusal of [
    'enrollment',
    'missing-journal',
    'corrupt-journal',
  ] as const) {
    test(`${host} settings startup with ${refusal} refusal performs only native preflight reads`, async () => {
      const f = await fixture()
      const options = { ...f.options, host }
      const enrollment = getHostClaustrumEnrollmentPaths(host, options.env)
      const journal = options.ownPoolPaths!.journal
      if (refusal === 'enrollment')
        await writeFile(enrollment.tokenPath, '{bad enrollment', {
          mode: 0o600,
        })
      else if (refusal === 'missing-journal') await rm(journal)
      else await writeFile(journal, '{bad journal', { mode: 0o600 })

      __setLogTestSink(() => {})
      const calls: { operation: string; path: string }[] = []
      const operations = [
        'access',
        'lstat',
        'open',
        'readFile',
        'realpath',
        'stat',
        'mkdir',
        'rename',
        'writeFile',
        'unlink',
        'rm',
        'chmod',
        'appendFile',
        'readdir',
      ] as const
      const spies = operations.map((operation) => {
        // biome-ignore lint/performance/noDynamicNamespaceImportAccess: Enumerating filesystem calls lets the test reject writes and non-preflight reads.
        const original = fs[operation] as (...args: any[]) => any
        return spyOn(
          fs as unknown as Record<string, (...args: any[]) => any>,
          operation,
        ).mockImplementation((...args: any[]) => {
          calls.push({ operation, path: String(args[0]) })
          return original(...args)
        })
      })
      let started: Awaited<ReturnType<typeof startSettings>>
      try {
        started = await startSettings(options)
        // No settings I/O while the preflight refuses: plain legacy values
        // (requests are refused by credential checks meanwhile) under the
        // file's real path, never an empty one.
        expect(started).toMatchObject({ mode: 'legacy', file: f.target })
        expect(started.diagnostic).toEqual({ outcome: 'authority-refused' })
        expect(started.service).toBeUndefined()
        expect(started.fallback).toBeUndefined()
        expect(started.reopen?.retryDelaysMs?.[0]).toBeLessThan(10_000)
        const schedule = spyOn(globalThis, 'setTimeout')
        try {
          const reader = createNativeRuntimeSettings({
            host,
            settingsMode: () => started.mode,
            settingsService: started.service,
            settingsFallback: started.fallback,
            settingsReopen: started.reopen,
          })
          await reader.prepareAction()
          expect(reader.file()).toBeUndefined()
          await reader.close()
          // A quick check off the request path retries the preflight.
          expect(schedule).toHaveBeenCalledWith(
            expect.any(Function),
            started.reopen!.retryDelaysMs![0],
          )
        } finally {
          schedule.mockRestore()
        }
      } finally {
        for (const spy of spies) spy.mockRestore()
      }
      expect(f.opens()).toBe(0)
      expect(calls.length).toBeGreaterThan(0)
      const allowed = new Set([...Object.values(enrollment), journal])
      const reads = new Set([
        'access',
        'lstat',
        'open',
        'readFile',
        'realpath',
        'stat',
      ])
      expect(
        calls.filter(
          ({ operation, path }) => !reads.has(operation) || !allowed.has(path),
        ),
      ).toEqual([])
    })
  }
}

test('a service open that throws after a move applies the stricter applied copy, never the legacy store', async () => {
  const records: LogTestRecord[] = []
  __setLogTestSink((record) => records.push(record))
  __resetSettingsStartWarningForTest()
  const f = await fixture()
  await writeSettingsProtectionCopy(
    (await prepareSettingsRecordPaths(f.paths, f.options)).records,
    'opencode',
    {
      readAt: Date.now(),
      values: stricter,
    },
  )
  const started = await startSettings(f.options)
  expect(started).toMatchObject({ mode: 'user-file', file: f.target })
  expect(started.service).toBeUndefined()
  expect(started.fallback).toMatchObject({ rung: 1, values: stricter })
  const warnings = () =>
    records.filter((record) =>
      record.message.includes('Settings startup failed'),
    )
  // Exactly one warning, naming no path.
  expect(warnings()).toHaveLength(1)
  expect(warnings()[0]!.message).not.toContain(f.root)
  // A second failed start in the same process does not warn again.
  await startSettings({
    ...f.options,
    start: {
      ...f.options.start,
      open: async () => {
        throw new Error('synthetic open failure')
      },
    },
  })
  expect(warnings()).toHaveLength(1)

  const ticks: (() => Promise<void>)[] = []
  const reader = createNativeRuntimeSettings({
    host: 'opencode',
    settingsMode: () => started.mode,
    settingsFallback: started.fallback,
    settingsAuthority: {
      schedule: (callback) => {
        ticks.push(callback)
        return () => {}
      },
    },
    env: {},
  })
  cleanup.push(reader.close)
  const stored = {
    killswitch: { enabled: false, main: { five_hour: 5 } },
    dump: { enabled: true },
  }
  const resolved = reader.resolve(stored) as {
    killswitch: { enabled: boolean; main: { five_hour: number } }
    dump: { enabled: boolean }
  }
  expect(resolved.killswitch.enabled).toBe(true)
  expect(resolved.killswitch.main.five_hour).toBe(61)
  // Everything else still comes from the legacy store.
  expect(resolved.dump.enabled).toBe(true)
  expect(reader.fallbackFile()).toBe(f.target)

  // The 60 s timer opens the service off the request path and replaces the fallback.
  expect(ticks).toHaveLength(1)
  await ticks[0]!()
  expect(reader.fallbackFile()).toBeUndefined()
  expect(
    (reader.resolve(stored) as { killswitch: { enabled: boolean } }).killswitch
      .enabled,
  ).toBe(false)
})

test('release A: unreadable state copy leaves startup recovery on beside rung 1', async () => {
  const f = await fixture()
  const { beside, state } = f.paths.records
  await writeSettingsProtectionCopy({ beside }, 'opencode', {
    readAt: 1,
    values: stricter,
  })
  await mkdir(state!.applied, { recursive: true, mode: 0o700 })
  const started = await startSettings(f.options)
  expect(started.fallback).toMatchObject({ rung: 1, values: stricter })
})

test('release A: a mirror-key realpath failure keeps the custom file in service', async () => {
  const f = await fixture()
  await writeFile(f.target, '{"killswitch_enabled":true}')
  const warnings: string[] = []
  const started = await startSettings({
    ...f.options,
    env: { ...f.options.env, ANTHROPIC_AUTH_SETTINGS_FILE: f.target },
    paths: undefined,
    start: undefined,
    log: { warn: (message) => warnings.push(message) },
    realpath: async (path) => {
      if (path === f.root)
        throw Object.assign(new Error('unreadable mirror key'), { code: 'EIO' })
      return realpath(path)
    },
  })
  if (started.service) cleanup.push(() => started.service?.dispose())
  expect(started.mode).toBe('user-file')
  expect(started.service?.resolve('opencode').killswitch_enabled).toBe(true)
  expect(started.fallback).toBeUndefined()
  expect(started.service?.records.state).toBeUndefined()
  expect(warnings.filter((message) => message.includes('record'))).toHaveLength(
    1,
  )
})

test('unresolvable source paths do not hide a readable beside-file protection copy', async () => {
  const f = await fixture('absent')
  const options = { ...f.options, paths: undefined, start: undefined }
  const paths = await resolveSettingsPaths('opencode', options)
  await mkdir(dirname(paths.target), { recursive: true })
  await writeSettingsProtectionCopy(
    { beside: paths.records.beside },
    'opencode',
    {
      readAt: 1,
      values: stricter,
    },
  )
  const started = await startSettings({
    ...options,
    realpath: async (path) => {
      if (path === dirname(paths.own.account) || path === paths.own.account)
        throw Object.assign(new Error('unreadable source'), { code: 'EACCES' })
      return realpath(path)
    },
  })
  expect(started.file).toBe(paths.target)
  expect(started.fallback).toMatchObject({ rung: 1, values: stricter })
  expect(started.fallback?.resolveAuthority).toBeDefined()
})

test('without an applied copy the fallback uses the legacy store, then the strictest set', async () => {
  const f = await fixture()
  const legacy = await startSettings(f.options)
  expect(legacy.fallback).toMatchObject({
    rung: 2,
    values: legacySettingsProtection({}, 'opencode'),
  })
  const strict = await startSettings({
    ...f.options,
    start: {
      ...f.options.start,
      open: async () => {
        throw new Error('synthetic open failure')
      },
    },
    protection: { readLegacyProtection: async () => undefined },
  })
  expect(strict.fallback).toMatchObject({
    rung: 3,
    values: mostRestrictiveSettingsProtection(),
  })
})

test('a failed start with no file and no marker stays in legacy mode with a way to open the service later', async () => {
  const f = await fixture('absent')
  for (const failure of ['move', 'open'] as const) {
    const started = await startSettings({
      ...f.options,
      start: {
        move:
          failure === 'move'
            ? async () => {
                throw new Error('synthetic move failure')
              }
            : async () => ({
                paths: f.paths,
                mode: 'legacy',
                mayOpenService: true,
                outcome: 'fence-closed',
                blockers: [
                  { kind: 'artifact-scan', path: '/old/rpc/port-123.json' },
                ],
              }),
        open: async () => {
          throw new Error('synthetic open failure')
        },
      },
    })
    expect(started).toMatchObject({ mode: 'legacy', file: f.target })
    expect(started.diagnostic).toMatchObject(
      failure === 'move'
        ? { outcome: 'startup-failed' }
        : {
            outcome: 'fence-closed',
            blockers: [
              { kind: 'artifact-scan', path: '/old/rpc/port-123.json' },
            ],
          },
    )
    expect(started.service).toBeUndefined()
    expect(started.fallback).toBeUndefined()
    expect(started.reopen).toBeDefined()
  }
})

test('a legacy runtime whose service failed to open notices a later move by another host', async () => {
  const f = await fixture('absent')
  const started = await startSettings({
    ...f.options,
    start: {
      move: async () => ({
        paths: f.paths,
        mode: 'legacy',
        mayOpenService: true,
        outcome: 'fence-closed',
      }),
      open: f.options.start!.open,
    },
  })
  expect(started).toMatchObject({ mode: 'legacy', file: f.target })
  expect(started.service).toBeUndefined()
  const ticks: (() => Promise<void>)[] = []
  const reader = createNativeRuntimeSettings({
    host: 'opencode',
    settingsMode: () => started.mode,
    settingsReopen: started.reopen,
    settingsAuthority: {
      schedule: (callback) => {
        ticks.push(callback)
        return () => {}
      },
    },
    env: {},
  })
  cleanup.push(reader.close)
  const stored = { dump: { enabled: true } }
  const dump = () =>
    (reader.resolve(stored) as { dump: { enabled: boolean } }).dump.enabled
  expect(dump()).toBe(true)
  // The first timer tick opens the service; the file is still absent.
  expect(ticks).toHaveLength(1)
  await ticks.at(-1)!()
  expect(f.opens()).toBe(2)
  expect(dump()).toBe(true)
  expect(reader.file()).toBeUndefined()
  // Another host publishes the file; the next tick adopts it.
  await writeFile(f.target, '{"dump_enabled":false}')
  await ticks.at(-1)!()
  expect(reader.file()).toBe(f.target)
  expect(dump()).toBe(false)
})

for (const truth of ['legacy', 'user-file'] as const) {
  test(`an unknown authority at start is asked again off the request path and settles on ${truth}`, async () => {
    const f = await fixture('absent')
    let probeFails = true
    const started = await startSettings({
      ...f.options,
      start: {
        move: async () => {
          throw new Error('synthetic move failure')
        },
        open: openSettingsService,
      },
      authority: {
        fs: {
          exists: async (path) => {
            if (probeFails)
              throw Object.assign(new Error('probe failed'), {
                code: 'EACCES',
              })
            return Bun.file(path).exists()
          },
        },
      },
    })
    expect(started.mode).toBe('user-file')
    expect(started.fallback?.resolveAuthority).toBeDefined()
    const ticks: (() => Promise<void>)[] = []
    const reader = createNativeRuntimeSettings({
      host: 'opencode',
      settingsMode: () => started.mode,
      settingsFallback: started.fallback,
      settingsAuthority: {
        schedule: (callback) => {
          ticks.push(callback)
          return () => {}
        },
      },
      env: {},
    })
    cleanup.push(reader.close)
    const stored = {
      killswitch: { enabled: true, main: { five_hour: 5 } },
      dump: { enabled: true },
    }
    const resolved = () =>
      reader.resolve(stored) as {
        killswitch: { enabled: boolean; main: { five_hour: number } }
        dump: { enabled: boolean }
      }
    // While the check fails, the fallback's protection applies.
    await ticks.at(-1)!()
    expect(reader.fallbackFile()).toBe(f.target)
    expect(resolved().killswitch.enabled).toBe(false)
    if (truth === 'user-file')
      await writeFile(
        f.target,
        '{"killswitch_enabled":true,"dump_enabled":false}',
      )
    probeFails = false
    await ticks.at(-1)!()
    expect(reader.fallbackFile()).toBeUndefined()
    if (truth === 'legacy') {
      // No move happened: the legacy store is right, not schema defaults.
      expect(resolved().killswitch).toMatchObject({
        enabled: true,
        main: { five_hour: 5 },
      })
      expect(resolved().dump.enabled).toBe(true)
      expect(reader.file()).toBeUndefined()
      // The service opened anyway, so a later move is still noticed.
      await writeFile(f.target, '{"dump_enabled":false}')
      await ticks.at(-1)!()
      expect(reader.file()).toBe(f.target)
      expect(resolved().dump.enabled).toBe(false)
    } else {
      expect(reader.file()).toBe(f.target)
      expect(resolved().killswitch.enabled).toBe(true)
      expect(resolved().dump.enabled).toBe(false)
    }
  })
}

test('a marker, or an authority check that fails, keeps the file in charge', async () => {
  const f = await fixture('absent')
  const failing = {
    ...f.options,
    start: {
      move: async () => {
        throw new Error('synthetic move failure')
      },
    },
  }
  await writeFile(f.paths.records.beside.moved, '{}')
  expect((await startSettings(failing)).fallback?.rung).toBe(2)
  await rm(f.paths.records.beside.moved)
  const unknown = await startSettings({
    ...failing,
    authority: {
      fs: {
        exists: async () => {
          throw Object.assign(new Error('probe failed'), { code: 'EACCES' })
        },
      },
    },
  })
  expect(unknown.mode).toBe('user-file')
  expect(unknown.fallback?.rung).toBe(2)
})

test('the normal path returns the opened service', async () => {
  const f = await fixture()
  const started = await startSettings({
    ...f.options,
    start: { ...f.options.start, open: openSettingsService },
  })
  cleanup.push(() => started.service?.dispose())
  expect(started.mode).toBe('user-file')
  expect(started.fallback).toBeUndefined()
  expect(started.service?.resolve('opencode').killswitch_enabled).toBe(false)
})

test('startSettings runs the real move: the legacy store is published and the service opens on it', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'settings-start-')))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const options: StartSettingsOptions = {
    host: 'opencode',
    home: root,
    platform: 'linux',
    env: { HOME: root, XDG_STATE_HOME: join(root, 'state') },
    readMode: async () => 'local',
    initializeVaultSettings: async () => {},
    log: { warn: () => {} },
    fence: {
      registration: { status: 'registered' },
      floor: '2.12.0',
      liveness: { pidAlive: () => false, incarnation: async () => null },
      artifacts: { rpcRoots: [], rpcDirs: [], cacheKeepDirs: [] },
      readHolders: async () => undefined,
    },
  }
  const paths = await resolveSettingsPaths('opencode', options)
  const store = await resolveNativePoolPaths(paths.own.account, paths.own.state)
  await mkdir(dirname(store.journal), { recursive: true })
  await beginNativeEmptyInit(store)
  options.ownPoolPaths = store
  await mkdir(dirname(store.config), { recursive: true })
  await writeFile(
    store.config,
    JSON.stringify({ killswitch: { enabled: true }, dump: { enabled: true } }),
  )
  const started = await startSettings(options)
  cleanup.push(() => started.service?.dispose())
  expect(started).toMatchObject({ mode: 'user-file', file: paths.target })
  expect(started.fallback).toBeUndefined()
  expect(started.service?.resolve('opencode')).toMatchObject({
    killswitch_enabled: true,
    dump_enabled: true,
  })
  await lstat(paths.records.beside.moved)
  await lstat(paths.records.beside.imports.opencode)
})

lifetimeTest(
  'an OpenCode startup that loses the settings import race still saves edits to the shared file',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'settings-race-')))
    deferCleanup(async () => {
      await __waitForSettingsRecordMirrorsForTest()
      await rm(root, { recursive: true, force: true })
    })
    const target = join(root, 'settings.jsonc')
    const env = {
      HOME: root,
      XDG_STATE_HOME: join(root, 'state'),
      OPENCODE_ANTHROPIC_AUTH_FILE: join(root, 'separate', 'accounts.json'),
      OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
        root,
        'enrollment.json',
      ),
    }
    const separate = await resolveSettingsPaths('opencode', { home: root, env })
    expect(separate.separate).toBe(true)
    const settingsEnv = { ...env, ANTHROPIC_AUTH_SETTINGS_FILE: target }
    const paths = await resolveSettingsPaths('opencode', {
      home: root,
      env: settingsEnv,
    })
    expect(paths).toMatchObject({ separate: false, sourceRule: 'own' })
    const ownPoolPaths = await resolveNativePoolPaths(
      paths.own.account,
      paths.own.state,
      { kind: 'legacy' },
    )
    await mkdir(dirname(ownPoolPaths.journal), { recursive: true })
    await beginNativeEmptyInit(ownPoolPaths)
    const store = createNativePoolStore({
      paths: ownPoolPaths,
      quota: nativeQuotaCodec,
    })
    try {
      await store.initialize()
      await store.updateSettings((settings) => {
        settings.killswitch = { enabled: true }
        settings.logging = { level: 'info' }
      })
    } finally {
      await store.close()
    }
    await writeFile(
      target,
      '{"schema_version":1,"log_level":{"opencode":"warn"}}',
    )
    expect(await exists(paths.records.beside.imports.opencode)).toBe(false)

    const winnerPlanned = gate()
    const loserPlanned = gate()
    const writeWinner = gate()
    const writeLoser = gate()
    const winnerWrote = gate()
    const finishWinner = gate()
    let writes = 0
    const interceptor = await openSettingsService({
      file: target,
      records: paths.records,
      dependencies: {
        open: (config) => {
          const handle = openSettings(settingsDefinition, config)
          return {
            ...handle,
            update: async (plan, context) => {
              switch (++writes) {
                case 1: {
                  winnerPlanned.open()
                  await writeWinner.wait
                  const result = await handle.update(plan, context)
                  winnerWrote.open()
                  await finishWinner.wait
                  return result
                }
                case 2:
                  loserPlanned.open()
                  await writeLoser.wait
                  break
              }
              return handle.update(plan, context)
            },
          }
        },
      },
    })
    const options: StartSettingsOptions = {
      host: 'opencode',
      home: root,
      env: settingsEnv,
      paths,
      ownPoolPaths,
      initializeVaultSettings: async () => {},
      fence: { registration: undefined },
    }
    const instances: (() => Promise<void>)[] = []
    const start = async () => {
      const settings = await startSettings(options)
      const runtime = acquireNativeAccountRuntime({
        host: 'opencode',
        paths: ownPoolPaths,
        vault: { env },
        settingsService: settings.service,
        settingsFile: settings.file,
        settingsMode: () => settings.mode,
        settingsDiagnostic: settings.diagnostic,
        settingsFallback: settings.fallback,
        settingsReopen: settings.reopen,
        settingsAuthority: { options: { env: settingsEnv } },
      })
      instances.push(async () => {
        await runtime.close()
        await settings.service?.dispose()
      })
      await runtime.prepareSettingsAction?.()
      return runtime
    }
    const logLevel = getLogLevel()
    const pending: ReturnType<typeof start>[] = []
    try {
      const winner = start()
      pending.push(winner)
      await Promise.race([winnerPlanned.wait, winner])
      const loser = start()
      pending.push(loser)
      // The losing plan uses the old snapshot. Let it read the winner's new disk bytes.
      await Promise.race([loserPlanned.wait, loser])
      writeWinner.open()
      await Promise.race([winnerWrote.wait, winner])
      writeLoser.open()
      const losingRuntime = await loser
      const peer = start()
      pending.push(peer)
      finishWinner.open()
      await Promise.all([winner, peer])
      await lstat(paths.records.beside.imports.opencode)
      expect(parse(await readFile(target, 'utf8')).killswitch_enabled).toEqual({
        opencode: true,
      })
      await losingRuntime.setLoggingLevel('debug')
      const shared = parse(await readFile(target, 'utf8')).log_level.opencode
      const legacy = JSON.parse(await readFile(ownPoolPaths.config, 'utf8'))
        .logging.level

      for (const close of instances.splice(0)) await close()
      await interceptor?.dispose()
      const restarted = await start()
      expect({
        shared,
        legacy,
        afterRestart: restarted.getSettingsStatus?.()?.values.log_level,
      }).toEqual({
        shared: 'debug',
        legacy: 'info',
        afterRestart: 'debug',
      })
    } finally {
      writeWinner.open()
      writeLoser.open()
      finishWinner.open()
      await Promise.allSettled(pending)
      try {
        for (const close of instances.splice(0)) await close()
        await interceptor?.dispose()
      } finally {
        setLogLevel(logLevel)
      }
    }
  },
)

function timer() {
  const ticks: (() => Promise<void>)[] = []
  const delays: number[] = []
  return {
    ticks,
    delays,
    tick: () => ticks.at(-1)!(),
    schedule: (callback: () => Promise<void>, delayMs: number) => {
      ticks.push(callback)
      delays.push(delayMs)
      return () => {}
    },
  }
}

type Resolved = {
  killswitch?: { enabled?: boolean; main?: { five_hour?: number } }
  dump?: { enabled?: boolean }
}

async function appliedCopy(file: string, ready: (values: unknown) => boolean) {
  const { records } = await settingsTestPaths(file)
  // Copies are written in the background after a generation is applied.
  for (let attempt = 0; attempt < 100; attempt++) {
    const values = await readSettingsProtectionCopy(records, 'opencode')
    if (ready(values)) return values
    await Bun.sleep(20)
  }
  return readSettingsProtectionCopy(records, 'opencode')
}

for (const outcome of ['passes', 'still refused'] as const) {
  for (const file of ['present', 'absent'] as const) {
    test(`a refused preflight that later ${outcome} with the file ${file} ${outcome === 'passes' ? 'opens the service off the request path' : 'keeps serving legacy values'}`, async () => {
      const f = await fixture(file)
      const journal = f.options.ownPoolPaths!.journal
      await rm(journal)
      __setLogTestSink(() => {})
      const started = await startSettings({
        ...f.options,
        start: { open: openSettingsService },
      })
      expect(started).toMatchObject({ mode: 'legacy', file: f.target })
      const clock = timer()
      const reader = createNativeRuntimeSettings({
        host: 'opencode',
        settingsMode: () => started.mode,
        settingsReopen: started.reopen,
        settingsAuthority: { schedule: clock.schedule },
        env: {},
      })
      cleanup.push(reader.close)
      // Requests resolve the legacy store from memory: nothing blocks them,
      // and no protection fallback is overlaid.
      const stored = { dump: { enabled: true } }
      const served = () => reader.resolve(stored) as Resolved
      expect(served()).toEqual(stored)
      await clock.tick()
      expect(reader.file()).toBeUndefined()
      expect(served()).toEqual(stored)
      // Quick retries first, then the normal interval.
      expect(clock.delays).toEqual([2_000, 5_000])
      if (outcome === 'still refused') {
        await clock.tick()
        await clock.tick()
        expect(clock.delays).toEqual([2_000, 5_000, 15_000, 60_000])
        expect(served()).toEqual(stored)
        return
      }
      // The repaired preflight serves legacy values at once, before any check.
      await beginNativeEmptyInit(f.options.ownPoolPaths!)
      expect(served()).toEqual(stored)
      await clock.tick()
      if (file === 'present') {
        // The file is in charge and this host's (empty) store owes it nothing.
        expect(reader.file()).toBe(f.target)
        expect(served().killswitch?.enabled).toBe(false)
        await lstat(f.paths.records.beside.imports.opencode)
      } else {
        // No move happened: legacy values apply, and a later file is noticed.
        expect(reader.file()).toBeUndefined()
        expect(served()).toEqual(stored)
        await writeFile(f.target, '{"dump_enabled":false}')
        await clock.tick()
        expect(reader.file()).toBe(f.target)
        expect(served().dump?.enabled).toBe(false)
      }
    })
  }
}

test('a running legacy host adopts a hand-made file only after importing its stricter legacy protection', async () => {
  const f = await fixture('absent')
  const stored = {
    killswitch: { enabled: true, main: { five_hour: 61 } },
    dump: { enabled: true },
  }
  await writeFile(f.options.ownPoolPaths!.config, JSON.stringify(stored))
  const started = await startSettings({
    ...f.options,
    start: {
      move: async () => ({
        paths: f.paths,
        mode: 'legacy',
        mayOpenService: true,
        outcome: 'fence-closed',
      }),
    },
  })
  cleanup.push(() => started.service?.dispose())
  expect(started).toMatchObject({ mode: 'legacy', file: f.target })
  const clock = timer()
  const reader = createNativeRuntimeSettings({
    host: 'opencode',
    settingsMode: () => started.mode,
    settingsService: started.service,
    settingsAuthority: { schedule: clock.schedule },
    env: {},
  })
  cleanup.push(reader.close)
  // The user writes a settings file by hand while this host runs.
  await writeFile(f.target, '{"dump_enabled":false}')
  // A tick can join a startup check that still saw no file. Advance checks
  // until the runtime has finished importing protection and adopted the file.
  const adoptionDeadline = Date.now() + 4_000
  do {
    await clock.tick()
  } while (reader.file() !== f.target && Date.now() < adoptionDeadline)
  expect(reader.file()).toBe(f.target)
  const resolved = reader.resolve(stored) as Resolved
  expect(resolved.killswitch).toMatchObject({
    enabled: true,
    main: { five_hour: 61 },
  })
  expect(resolved.dump?.enabled).toBe(false)
  const document = parse(await readFile(f.target, 'utf8'))
  expect(document.killswitch_enabled).toEqual({ opencode: true })
  expect(document.killswitch_default_five_hour).toEqual({ opencode: 61 })
  await lstat(f.paths.records.beside.imports.opencode)
})

test("a running legacy host adopts another host's own-store-only move only after importing its own protection", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'settings-start-')))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const shared = join(root, 'shared.jsonc')
  const host = async (
    name: 'opencode' | 'pi',
    open: boolean,
    settings: Record<string, unknown>,
  ) => {
    const options: StartSettingsOptions = {
      host: name,
      home: root,
      platform: 'linux',
      env: {
        HOME: root,
        XDG_STATE_HOME: join(root, 'state'),
        // An explicit target moves only the mover's own store.
        ANTHROPIC_AUTH_SETTINGS_FILE: shared,
      },
      readMode: async () => 'local',
      initializeVaultSettings: async () => {},
      log: { warn: () => {} },
      fence: open
        ? {
            registration: { status: 'registered' },
            floor: '2.12.0',
            liveness: { pidAlive: () => false, incarnation: async () => null },
            artifacts: { rpcRoots: [], rpcDirs: [], cacheKeepDirs: [] },
            readHolders: async () => undefined,
          }
        : // No holder registration keeps the move fence closed.
          { registration: undefined },
    }
    const paths = await resolveSettingsPaths(name, options)
    const store = await resolveNativePoolPaths(
      paths.own.account,
      paths.own.state,
    )
    await mkdir(dirname(store.journal), { recursive: true })
    await beginNativeEmptyInit(store)
    options.ownPoolPaths = store
    await mkdir(dirname(store.config), { recursive: true })
    await writeFile(store.config, JSON.stringify(settings))
    return options
  }
  const piStore = { killswitch: { enabled: true, main: { five_hour: 61 } } }
  // Pi starts while the move fence is closed and keeps its legacy settings.
  const pi = await startSettings(await host('pi', false, piStore))
  cleanup.push(() => pi.service?.dispose())
  expect(pi).toMatchObject({ mode: 'legacy', file: shared })
  const clock = timer()
  const reader = createNativeRuntimeSettings({
    host: 'pi',
    settingsMode: () => pi.mode,
    settingsService: pi.service,
    settingsAuthority: { schedule: clock.schedule },
    env: {},
  })
  cleanup.push(reader.close)
  // OpenCode then moves only its own, weaker store.
  const opencode = await startSettings(
    await host('opencode', true, { dump: { enabled: true } }),
  )
  cleanup.push(() => opencode.service?.dispose())
  expect(opencode).toMatchObject({ mode: 'user-file', file: shared })
  await clock.tick()
  expect(reader.file()).toBe(shared)
  expect((reader.resolve(piStore) as Resolved).killswitch).toMatchObject({
    enabled: true,
    main: { five_hour: 61 },
  })
  expect((reader.resolve(piStore) as Resolved).dump?.enabled).toBe(true)
  expect(opencode.service?.resolve('opencode').killswitch_enabled).toBe(false)
  // Pi's protection sits at its own level; OpenCode's moved values stay.
  expect(parse(await readFile(shared, 'utf8')).killswitch_enabled).toEqual({
    pi: true,
  })
})

test('an unreadable own store keeps a host legacy, writes no applied copy from the file, and retries at the next check', async () => {
  const f = await fixture()
  await writeFile(f.target, '{"dump_enabled":false}')
  const config = f.options.ownPoolPaths!.config
  await writeFile(config, '{unreadable')
  const warnings: string[] = []
  const started = await startSettings({
    ...f.options,
    log: { warn: (message) => warnings.push(message) },
    // The real move, and the default open with its applied-copy gate.
    start: {},
  })
  cleanup.push(() => started.service?.dispose())
  // The file is in charge, but this host's protection is unknown.
  expect(started).toMatchObject({ mode: 'legacy', file: f.target })
  expect(started.service).toBeDefined()
  expect(
    warnings.some((message) => message.includes('could not be read')),
  ).toBe(true)
  const clock = timer()
  const reader = createNativeRuntimeSettings({
    host: 'opencode',
    settingsMode: () => started.mode,
    settingsService: started.service,
    settingsAuthority: { schedule: clock.schedule },
    env: {},
  })
  cleanup.push(reader.close)
  const stored = {
    killswitch: { enabled: true, main: { five_hour: 61 } },
    dump: { enabled: true },
  }
  await clock.tick()
  expect(reader.file()).toBeUndefined()
  expect((reader.resolve(stored) as Resolved).dump?.enabled).toBe(true)
  // The file's looser protection never became this host's applied copy.
  await Bun.sleep(100)
  expect(
    await readSettingsProtectionCopy(f.paths.records, 'opencode'),
  ).toBeUndefined()
  // The store becomes readable; the next check imports it and adopts the file.
  await writeFile(config, JSON.stringify(stored))
  await clock.tick()
  expect(reader.file()).toBe(f.target)
  expect((reader.resolve(stored) as Resolved).killswitch).toMatchObject({
    enabled: true,
    main: { five_hour: 61 },
  })
  expect((reader.resolve(stored) as Resolved).dump?.enabled).toBe(false)
  const copy = await appliedCopy(
    f.target,
    (values) =>
      (values as SettingsProtectionValues | undefined)
        ?.killswitch_default_five_hour === 61,
  )
  expect(copy).toMatchObject({
    killswitch_enabled: true,
    killswitch_default_five_hour: 61,
  })
})

/** Run timer checks until `done` holds; file events may run a check meanwhile. */
async function checkUntil(
  clock: ReturnType<typeof timer>,
  done: () => boolean | Promise<boolean>,
  each: () => void = () => {},
) {
  for (let attempt = 0; attempt < 50; attempt++) {
    await clock.tick()
    each()
    if (await done()) return
    await Bun.sleep(20)
  }
}

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  )

const strictStore = {
  killswitch: { enabled: true, main: { five_hour: 61 } },
  dump: { enabled: true },
}

for (const unusable of ['empty', 'invalid protection'] as const) {
  test(`a running legacy host does not adopt ${unusable === 'empty' ? 'an empty file' : 'a file with invalid protection'}, and imports its stricter protection once the file is fixed`, async () => {
    const f = await fixture('absent')
    await writeFile(f.options.ownPoolPaths!.config, JSON.stringify(strictStore))
    const started = await startSettings({
      ...f.options,
      start: {
        move: async () => ({
          paths: f.paths,
          mode: 'legacy',
          mayOpenService: true,
          outcome: 'fence-closed',
        }),
      },
    })
    cleanup.push(() => started.service?.dispose())
    const clock = timer()
    const reader = createNativeRuntimeSettings({
      host: 'opencode',
      settingsMode: () => started.mode,
      settingsService: started.service,
      settingsAuthority: { schedule: clock.schedule },
      env: {},
    })
    cleanup.push(reader.close)
    const served = () => reader.resolve(strictStore) as Resolved
    const strict = () =>
      expect(served().killswitch).toMatchObject({
        enabled: true,
        main: { five_hour: 61 },
      })
    // The user creates the file (`touch`, or a save with a typo) while the
    // host runs.
    await writeFile(
      f.target,
      unusable === 'empty' ? '' : '{"killswitch_default_five_hour":101}',
    )
    await clock.tick()
    await clock.tick()
    expect(reader.file()).toBeUndefined()
    strict()
    expect(await exists(f.paths.records.beside.imports.opencode)).toBe(false)
    // The user then fills the file in with weaker protection.
    await writeFile(
      f.target,
      '{"killswitch_enabled":false,"dump_enabled":false}',
    )
    await checkUntil(
      clock,
      () => exists(f.paths.records.beside.imports.opencode),
      strict,
    )
    expect(reader.file()).toBe(f.target)
    strict()
    expect(served().dump?.enabled).toBe(false)
    expect(started.service!.resolve('opencode')).toMatchObject({
      killswitch_enabled: true,
      killswitch_default_five_hour: 61,
    })
    // The applied copy holds the imported protection, never the file's
    // weaker values.
    const copy = await appliedCopy(
      f.target,
      (values) =>
        (values as SettingsProtectionValues | undefined)
          ?.killswitch_default_five_hour === 61,
    )
    expect(copy).toMatchObject({
      killswitch_enabled: true,
      killswitch_default_five_hour: 61,
    })
  })
}

test('a running legacy host whose file turns unusable while its import check reads the legacy store does not adopt the file', async () => {
  const f = await fixture('absent')
  await writeFile(f.options.ownPoolPaths!.config, JSON.stringify(strictStore))
  let armed = false
  let published = false
  const started = await startSettings({
    ...f.options,
    // While the file is unusable, this host's lease recovers its own legacy
    // set, as the runtime wires it.
    protection: {
      readLegacyProtection: async (host) =>
        legacySettingsProtection(strictStore, host),
    },
    readMode: async () => {
      if (armed) {
        armed = false
        // An editor truncates the file mid-save while the check reads the
        // legacy store, and the lease publishes that unusable reading.
        await writeFile(f.target, '{broken')
        await started.service!.refresh()
        expect(started.service!.snapshot().status).toBe('unparseable')
        published = true
      }
      return 'local'
    },
    start: {
      move: async () => ({
        paths: f.paths,
        mode: 'legacy',
        mayOpenService: true,
        outcome: 'fence-closed',
      }),
    },
  })
  cleanup.push(() => started.service?.dispose())
  const clock = timer()
  const reader = createNativeRuntimeSettings({
    host: 'opencode',
    settingsMode: () => started.mode,
    settingsService: started.service,
    settingsAuthority: { schedule: clock.schedule },
    env: {},
  })
  cleanup.push(reader.close)
  const served = () => reader.resolve(strictStore) as Resolved
  const strict = () =>
    expect(served().killswitch).toMatchObject({
      enabled: true,
      main: { five_hour: 61 },
    })
  const weaker = '{"killswitch_enabled":false,"dump_enabled":false}'
  await writeFile(f.target, weaker)
  await started.service!.refresh()
  armed = true
  await checkUntil(clock, () => published, strict)
  await clock.tick()
  expect(published).toBe(true)
  expect(reader.file()).toBeUndefined()
  strict()
  expect(await exists(f.paths.records.beside.imports.opencode)).toBe(false)
  // The save finishes: the next check imports the stricter legacy set.
  await writeFile(f.target, weaker)
  await checkUntil(
    clock,
    () => exists(f.paths.records.beside.imports.opencode),
    strict,
  )
  expect(reader.file()).toBe(f.target)
  strict()
  expect(parse(await readFile(f.target, 'utf8')).killswitch_enabled).toEqual({
    default: false,
    opencode: true,
  })
})

test('a start on an empty file writes no marker or import record, and imports once the file is filled', async () => {
  const f = await fixture()
  await writeFile(f.target, '  \n')
  await writeFile(f.options.ownPoolPaths!.config, JSON.stringify(strictStore))
  const started = await startSettings({ ...f.options, start: {} })
  cleanup.push(() => started.service?.dispose())
  expect(started).toMatchObject({ mode: 'legacy', file: f.target })
  expect(started.service).toBeDefined()
  expect(await exists(f.paths.records.beside.moved)).toBe(false)
  expect(await exists(f.paths.records.beside.imports.opencode)).toBe(false)
  const clock = timer()
  const reader = createNativeRuntimeSettings({
    host: 'opencode',
    settingsMode: () => started.mode,
    settingsService: started.service,
    settingsAuthority: { schedule: clock.schedule },
    env: {},
  })
  cleanup.push(reader.close)
  const served = () => reader.resolve(strictStore) as Resolved
  await clock.tick()
  expect(reader.file()).toBeUndefined()
  await writeFile(f.target, '{"killswitch_enabled":false,"dump_enabled":false}')
  await checkUntil(clock, () => exists(f.paths.records.beside.imports.opencode))
  expect(reader.file()).toBe(f.target)
  expect(served().killswitch).toMatchObject({
    enabled: true,
    main: { five_hour: 61 },
  })
  expect(served().dump?.enabled).toBe(false)
})

test('a host using a missing file it never imported checks a file that reappears before using its values', async () => {
  const f = await fixture('absent')
  await writeFile(f.options.ownPoolPaths!.config, JSON.stringify(strictStore))
  // The file was moved by another host and then deleted.
  await writeFile(f.paths.records.beside.moved, '{}')
  const started = await startSettings({
    ...f.options,
    protection: {
      readLegacyProtection: async (host) =>
        legacySettingsProtection(strictStore, host),
    },
    start: {},
  })
  cleanup.push(() => started.service?.dispose())
  const clock = timer()
  const reader = createNativeRuntimeSettings({
    host: 'opencode',
    settingsMode: () => started.mode,
    settingsService: started.service,
    settingsAuthority: { schedule: clock.schedule },
    env: {},
  })
  cleanup.push(reader.close)
  const served = () => reader.resolve(strictStore) as Resolved
  const strict = () =>
    expect(served().killswitch).toMatchObject({
      enabled: true,
      main: { five_hour: 61 },
    })
  await reader.prepareAction()
  // The missing file is in use, with this host's own recovered protection.
  expect(started.mode).toBe('user-file')
  expect(reader.file()).toBe(f.target)
  strict()
  // The user recreates the file by hand with weaker protection.
  await writeFile(f.target, '{"killswitch_enabled":false,"dump_enabled":false}')
  await started.service!.refresh()
  // Requests never see the new file's protection before the import.
  strict()
  await checkUntil(
    clock,
    () => exists(f.paths.records.beside.imports.opencode),
    strict,
  )
  strict()
  expect(served().dump?.enabled).toBe(false)
  expect(started.service!.resolve('opencode')).toMatchObject({
    killswitch_enabled: true,
    killswitch_default_five_hour: 61,
  })
})

// A file that appeared and was deleted again before this host imported its
// legacy store must not become the host's protection once it is missing.
test('a host using a missing file it never imported keeps its own protection after a file it could not import is deleted', async () => {
  const f = await fixture('absent')
  await writeFile(f.options.ownPoolPaths!.config, JSON.stringify(strictStore))
  // The file was moved by another host and then deleted.
  await writeFile(f.paths.records.beside.moved, '{}')
  // Every lease of one file shares a reader, opened here with seams: the
  // import's write into the file fails, and a deletion is confirmed at once
  // instead of after two seconds.
  const interceptor = await openSettingsService({
    file: f.target,
    records: f.paths.records,
    dependencies: {
      open: (config) => {
        const handle = openSettings(settingsDefinition, config)
        return {
          ...handle,
          update: async () => {
            throw new Error('synthetic write failure')
          },
        }
      },
      schedule: (callback) => {
        const timer = setTimeout(callback, 10)
        return () => clearTimeout(timer)
      },
    },
  })
  cleanup.push(() => interceptor?.dispose())
  const warnings: string[] = []
  const started = await startSettings({
    ...f.options,
    log: { warn: (message) => warnings.push(message) },
    protection: {
      readLegacyProtection: async (host) =>
        legacySettingsProtection(strictStore, host),
    },
    start: {},
  })
  cleanup.push(() => started.service?.dispose())
  const clock = timer()
  const reader = createNativeRuntimeSettings({
    host: 'opencode',
    settingsMode: () => started.mode,
    settingsService: started.service,
    settingsAuthority: { schedule: clock.schedule },
    env: {},
  })
  cleanup.push(reader.close)
  const served = () => reader.resolve(strictStore) as Resolved
  const strict = () =>
    expect(served().killswitch).toMatchObject({
      enabled: true,
      main: { five_hour: 61 },
    })
  await reader.prepareAction()
  expect(reader.file()).toBe(f.target)
  strict()
  // A weaker file appears, and writing this host's import into it fails.
  await writeFile(f.target, '{"killswitch_enabled":false,"dump_enabled":false}')
  await checkUntil(clock, () =>
    warnings.some((message) =>
      message.includes('writing its legacy protection'),
    ),
  )
  expect(
    warnings.some((message) =>
      message.includes('writing its legacy protection'),
    ),
  ).toBe(true)
  expect(await exists(f.paths.records.beside.imports.opencode)).toBe(false)
  strict()
  // The user deletes it again.
  await rm(f.target)
  for (let attempt = 0; attempt < 100; attempt++) {
    await started.service!.refresh()
    if (started.service!.snapshot().status === 'missing') break
    await Bun.sleep(20)
  }
  expect(started.service!.snapshot().status).toBe('missing')
  await clock.tick()
  // The missing file recovers this host's own legacy protection, not the
  // deleted file's weaker set.
  strict()
  expect(started.service!.resolve('opencode')).toMatchObject({
    killswitch_enabled: true,
    killswitch_default_five_hour: 61,
  })
})

test('a host using a missing file it never imported can recreate it from the menu, and then uses the file it wrote', async () => {
  const f = await fixture('absent')
  await writeFile(f.options.ownPoolPaths!.config, JSON.stringify(strictStore))
  await writeFile(f.paths.records.beside.moved, '{}')
  const started = await startSettings({
    ...f.options,
    protection: {
      readLegacyProtection: async (host) =>
        legacySettingsProtection(strictStore, host),
      // The other host never ran, so the recreation carries only this host's set.
      readPeerLegacyProtection: async () => undefined,
    },
    start: {},
  })
  cleanup.push(() => started.service?.dispose())
  const reader = createNativeRuntimeSettings({
    host: 'opencode',
    settingsMode: () => started.mode,
    settingsService: started.service,
    settingsAuthority: { schedule: timer().schedule },
    env: {},
  })
  cleanup.push(reader.close)
  expect(await reader.prepareWrite()).toBeDefined()
  await reader.update([{ setting: 'dump_enabled', value: false }], strictStore)
  expect(await exists(f.target)).toBe(true)
  expect(await exists(f.paths.records.beside.imports.opencode)).toBe(true)
  const served = reader.resolve(strictStore) as Resolved
  expect(served.killswitch).toMatchObject({
    enabled: true,
    main: { five_hour: 61 },
  })
  expect(served.dump?.enabled).toBe(false)
})

for (const install of ['injected paths', 'a non-default Pi store'] as const) {
  test(`a separate install with ${install} whose refused preflight later passes never opens or writes the user's file`, async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'settings-start-')),
    )
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const host = install === 'injected paths' ? 'opencode' : 'pi'
    const env: NodeJS.ProcessEnv = {
      HOME: root,
      XDG_STATE_HOME: join(root, 'state'),
      OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
        root,
        'oc-enrollment.json',
      ),
      PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
        root,
        'pi-enrollment.json',
      ),
      ...(host === 'pi'
        ? { PI_ANTHROPIC_AUTH_FILE: join(root, 'private', 'auth.json') }
        : {}),
    }
    const pathOptions = { home: root, env, platform: 'linux' as const }
    const target = getSettingsFilePath(pathOptions)
    const own =
      host === 'pi'
        ? getSettingsStorePaths('pi', pathOptions)
        : {
            account: join(root, 'embedded', 'auth.json'),
            state: join(root, 'embedded', 'auth-state.json'),
          }
    const pool = await resolveNativePoolPaths(own.account, own.state, {
      kind: 'legacy',
    })
    await mkdir(dirname(pool.config), { recursive: true })
    // The private store protects more than the user's file.
    await writeFile(pool.config, JSON.stringify(strictStore))
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, '{"killswitch_enabled":false}')
    const userFile = await readFile(target, 'utf8')
    const options: StartSettingsOptions = {
      host,
      ...pathOptions,
      ownPoolPaths: pool,
      initializeVaultSettings: async () => {},
      log: { warn: () => {} },
      fence: { registration: undefined },
      ...(host === 'opencode'
        ? {
            paths: {
              ...(await resolveSettingsPaths('opencode', pathOptions)),
              separate: true,
              own,
            },
          }
        : {}),
    }
    // The private pool has no migration journal yet, so the native pool
    // authority preflight refuses.
    __setLogTestSink(() => {})
    const started = await startSettings(options)
    expect(started.service).toBeUndefined()
    const clock = timer()
    const reader = createNativeRuntimeSettings({
      host,
      settingsMode: () => started.mode,
      settingsReopen: started.reopen,
      settingsAuthority: { schedule: clock.schedule },
      env: {},
    })
    cleanup.push(reader.close)
    // The preflight is repaired while the host runs.
    await beginNativeEmptyInit(pool)
    for (let attempt = 0; attempt < 5 && clock.ticks.length; attempt++)
      await clock.tick()
    await reader.prepareAction()
    expect(reader.file()).toBeUndefined()
    expect(await readFile(target, 'utf8')).toBe(userFile)
    expect(
      await exists(
        (await settingsTestPaths(target)).records.beside.imports[host],
      ),
    ).toBe(false)
    expect(await exists(`${target}.moved`)).toBe(false)
    // Its own legacy settings still apply.
    expect((reader.resolve(strictStore) as Resolved).killswitch).toMatchObject({
      enabled: true,
      main: { five_hour: 61 },
    })
    // It stops checking once it knows it is separate.
    const scheduled = clock.ticks.length
    await reader.prepareAction()
    expect(clock.ticks.length).toBe(scheduled)
  })
}
