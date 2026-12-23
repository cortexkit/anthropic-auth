import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSettings } from '@cortexkit/common-auth/settings'
import { getLogLevel, setLogLevel } from '../logger.ts'
import { createNativeAccountRuntime } from '../native-account-runtime.ts'
import { nativeQuotaCodec } from '../native-quota-codec.ts'
import { settingsImportRestartText } from '../native-runtime-settings.ts'
import { resolveNativePoolPaths } from '../pool-paths.ts'
import { createNativePoolStore } from '../pool-store.ts'
import { settingsDefinition } from '../settings-definition.ts'
import {
  hasSettingsImportRecord,
  writeSettingsMoveMarker,
} from '../settings-mode.ts'
import { __waitForSettingsRecordMirrorsForTest } from '../settings-paths.ts'
import { openSettingsService } from '../settings-service.ts'
import {
  type StartedSettings,
  type StartSettingsOptions,
  startSettings,
} from '../settings-start.ts'
import { initializeNativeTestAuthority } from './native-authority-fixture.ts'
import { settingsTestPaths } from './settings-record-paths-fixture.ts'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'settings-import-refusal-'))
  cleanup.push(async () => {
    await __waitForSettingsRecordMirrorsForTest()
    await rm(root, { recursive: true, force: true })
  })
  const file = join(root, 'settings.jsonc')
  const env = {
    HOME: root,
    ANTHROPIC_AUTH_SETTINGS_FILE: file,
    OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
      root,
      'enrollment.json',
    ),
  }
  const paths = await settingsTestPaths(file, { env })
  const pool = await resolveNativePoolPaths(join(root, 'accounts.json'))
  await initializeNativeTestAuthority(pool)
  const store = createNativePoolStore({ paths: pool, quota: nativeQuotaCodec })
  cleanup.push(() => store.close())
  await store.initialize()
  await store.updateSettings(() => ({
    logging: { level: 'info' },
    killswitch: { enabled: true },
  }))

  async function interceptImport(beforeWrite: () => Promise<void> | void) {
    const service = await openSettingsService({
      file,
      records: paths.records,
      dependencies: {
        open: (options) => {
          const handle = openSettings(settingsDefinition, options)
          return {
            ...handle,
            watch: () => () => {},
            update: async (edits, context) => {
              await beforeWrite()
              return handle.update(edits, context)
            },
          }
        },
      },
    })
    if (!service) throw new Error('Expected settings service')
    cleanup.push(() => service.dispose())
    return service
  }
  return {
    file,
    pool,
    store,
    interceptImport,
    writeFile: () => writeFile(file, '{"log_level":"warn"}'),
    markMoved: () => writeSettingsMoveMarker(paths, { env, home: root }),
    hasImportRecord: () => hasSettingsImportRecord(paths, 'opencode'),
    start: async (start?: StartSettingsOptions['start']) => {
      const started = await startSettings({
        host: 'opencode',
        env,
        home: root,
        paths,
        ownPoolPaths: pool,
        initializeVaultSettings: async () => {},
        fence: { registration: undefined },
        log: { warn: () => {}, info: () => {} },
        start,
      })
      cleanup.push(() => started.service?.dispose())
      return started
    },
    runtime: (started: StartedSettings) => {
      const runtime = createNativeAccountRuntime({
        host: 'opencode',
        paths: pool,
        settingsFile: started.file,
        settingsMode: () => started.mode,
        settingsDiagnostic: started.diagnostic,
        settingsService: started.service,
        settingsFallback: started.fallback,
        settingsReopen: started.reopen,
        settingsAuthority: { schedule: () => () => {} },
        vault: { env },
      })
      cleanup.push(() => runtime.close())
      return runtime
    },
  }
}

const restart = { outcome: 'refused', reason: settingsImportRestartText }

test('a stale startup import refuses a file setting edit before the winning record', async () => {
  const f = await fixture()
  await f.writeFile()
  const winner = '{"log_level":"warn","killswitch_enabled":{"opencode":true}}'
  const interceptor = await f.interceptImport(() => writeFile(f.file, winner))
  const started = await f.start()
  expect(started).toMatchObject({
    mode: 'legacy',
    diagnostic: { outcome: 'import-refused' },
  })
  expect(await f.hasImportRecord()).toBe(false)
  const runtime = f.runtime(started)
  const previousLevel = getLogLevel()
  setLogLevel('info')
  try {
    expect(await runtime.setLoggingLevel('debug')).toMatchObject(restart)
    expect(getLogLevel()).toBe('info')
  } finally {
    setLogLevel(previousLevel)
  }
  expect(await f.store.readSettings()).toMatchObject({
    settings: { logging: { level: 'info' } },
  })
  expect(await readFile(f.file, 'utf8')).toBe(winner)
  await interceptor.dispose()
  expect((await f.start()).mode).toBe('user-file')
  expect(await f.hasImportRecord()).toBe(true)
})

test('a non-stale startup import refusal blocks file setting edits even after another start imports', async () => {
  const f = await fixture()
  await f.writeFile()
  const interceptor = await f.interceptImport(() => {
    throw new Error('Settings writer unavailable')
  })
  const loser = await f.start()
  expect(loser).toMatchObject({
    mode: 'legacy',
    diagnostic: { outcome: 'import-refused' },
  })
  const runtime = f.runtime(loser)
  expect(await f.hasImportRecord()).toBe(false)
  await interceptor.dispose()
  expect((await f.start()).mode).toBe('user-file')
  expect(await f.hasImportRecord()).toBe(true)
  const before = await readFile(f.file, 'utf8')
  expect(await runtime.setLoggingLevel('debug')).toMatchObject(restart)
  expect(await f.store.readSettings()).toMatchObject({
    settings: { logging: { level: 'info' } },
  })
  expect(await readFile(f.file, 'utf8')).toBe(before)
})

async function refuseFollowUpImport() {
  const f = await fixture()
  let failWrite = true
  const interceptor = await f.interceptImport(() => {
    if (failWrite) throw new Error('Settings writer unavailable')
  })
  const started = await f.start()
  expect(started).toMatchObject({
    mode: 'legacy',
    diagnostic: { outcome: 'fence-closed' },
  })
  const runtime = f.runtime(started)
  await runtime.prepareSettingsAction?.()
  await f.writeFile()
  await interceptor.refresh()
  await runtime.prepareSettingsAction?.()
  expect(started.diagnostic?.outcome).toBe('import-refused')
  expect(await f.hasImportRecord()).toBe(false)
  expect((await runtime.read()).policyStorage.logging?.level).toBe('info')
  return {
    ...f,
    runtime,
    allowImport: () => {
      failWrite = false
    },
  }
}

test('a follow-up import refusal blocks file setting edits until this runtime adopts the file', async () => {
  const f = await refuseFollowUpImport()
  const before = await readFile(f.file, 'utf8')
  expect(await f.runtime.setLoggingLevel('debug')).toMatchObject(restart)
  expect(await readFile(f.file, 'utf8')).toBe(before)

  f.allowImport()
  await f.runtime.prepareSettingsAction?.()
  expect(await f.hasImportRecord()).toBe(true)
  expect((await f.runtime.read()).policyStorage.logging?.level).toBe('warn')
  expect((await f.runtime.setLoggingLevel('debug')).outcome).toBe('saved')
  expect(JSON.parse(await readFile(f.file, 'utf8')).log_level).toBe('debug')
  expect(await f.store.readSettings()).toMatchObject({
    settings: { logging: { level: 'info' } },
  })
})

test('an account-store-only edit saves while this runtime keeps legacy settings after a refused import', async () => {
  const f = await refuseFollowUpImport()
  const before = await readFile(f.file, 'utf8')
  const result = await f.runtime.updateSettings((settings) => {
    settings.nativeAccountOrder = ['legacy']
  })
  expect(result.outcome).toBe('updated')
  expect(await f.store.readSettings()).toMatchObject({
    settings: { nativeAccountOrder: ['legacy'] },
  })
  expect(await readFile(f.file, 'utf8')).toBe(before)
})

test('a refused import during fallback blocks only file-managed edits', async () => {
  const f = await fixture()
  await f.markMoved()
  let canOpen = false
  const started = await f.start({
    open: async (options) => {
      if (!canOpen) throw new Error('Settings service unavailable at start')
      return openSettingsService(options)
    },
  })
  expect(started.mode).toBe('user-file')
  expect(started.fallback?.file).toBe(f.file)
  expect(started.service).toBeUndefined()

  await f.writeFile()
  await f.interceptImport(() => {
    throw new Error('Settings writer unavailable')
  })
  canOpen = true
  const runtime = f.runtime(started)
  await runtime.prepareSettingsAction?.()
  expect(started.diagnostic?.outcome).toBe('import-refused')
  expect(await f.hasImportRecord()).toBe(false)

  const before = await readFile(f.file, 'utf8')
  expect(await runtime.setLoggingLevel('debug')).toMatchObject(restart)
  const order = await runtime.updateSettings((settings) => {
    settings.nativeAccountOrder = ['legacy']
  })
  expect(order.outcome).toBe('updated')
  expect(await f.store.readSettings()).toMatchObject({
    settings: { logging: { level: 'info' }, nativeAccountOrder: ['legacy'] },
  })
  expect(await readFile(f.file, 'utf8')).toBe(before)
})
