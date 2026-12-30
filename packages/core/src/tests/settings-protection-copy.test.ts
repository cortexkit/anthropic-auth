import { afterEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSettings } from '@cortexkit/common-auth/settings'
import { __setLogTestSink, type LogTestRecord } from '../logger.ts'
import { createNativePoolStore } from '../pool-store.ts'
import { settingsDefinition } from '../settings-definition.ts'
import {
  __waitForSettingsRecordMirrorsForTest,
  type SettingsHost,
  withSettingsRecordMirrors,
} from '../settings-paths.ts'
import {
  readSettingsProtectionCopy,
  UnknownSettingsStateCopyError,
  writeSettingsProtectionCopy,
} from '../settings-protection-copy.ts'
import { readLegacySettingsProtection } from '../settings-protection-legacy.ts'
import {
  openSettingsService,
  SETTINGS_PROTECTION_KEYS,
  type SettingsProtectionValues,
  type SettingsServiceOptions,
} from '../settings-service.ts'
import { settingsTestPaths } from './settings-record-paths-fixture.ts'

const cleanup: (() => undefined | Promise<unknown>)[] = []
afterEach(async () => {
  __setLogTestSink(null)
  for (const close of cleanup.splice(0).reverse()) await close()
})

function gate() {
  let open = () => {}
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, promise }
}

const complete: SettingsProtectionValues = {
  refusal_fallback: 'off',
  killswitch_enabled: true,
  killswitch_default_five_hour: 21,
  killswitch_default_seven_day: 32,
  killswitch_default_scoped: 43,
  killswitch_account_floors: [
    {
      account: 'local-id',
      host: 'pi',
      five_hour: 54,
      seven_day: 65,
      scoped: 76,
    },
  ],
  quota_minimum_remaining_five_hour: 17,
  quota_minimum_remaining_seven_day: 28,
  quota_minimum_remaining_scoped: 39,
  quota_fail_closed_on_unknown_quota: 'off',
  max_same_account_wait: 'cache',
}

async function fixture(source: unknown = complete, name = 'settings.jsonc') {
  const root = await mkdtemp(join(tmpdir(), 'protection-copy-'))
  cleanup.push(async () => {
    await __waitForSettingsRecordMirrorsForTest()
    await rm(root, { recursive: true, force: true })
  })
  const file = join(root, name)
  await writeFile(
    file,
    typeof source === 'string' ? source : JSON.stringify(source),
  )
  const { records } = await settingsTestPaths(file)
  const dependencies: SettingsServiceOptions['dependencies'] = {
    open: (options) => ({
      ...openSettings(settingsDefinition, options),
      watch: () => () => {},
    }),
  }
  const open = async (
    host: SettingsHost = 'pi',
    options: Partial<SettingsServiceOptions> = {},
  ) => {
    const service = await openSettingsService({
      file,
      records,
      host,
      // These tests are about a host that uses the file.
      adopted: () => true,
      ...options,
      dependencies: { ...dependencies, ...options.dependencies },
    })
    if (!service) throw new Error('Expected service')
    cleanup.push(() => service.dispose())
    return service
  }
  return { file, root, open, records }
}

test('a copy from before refusal fallback was configurable recovers the client default', async () => {
  const f = await fixture('{broken')
  const { refusal_fallback: _mode, ...values } = complete
  await writeFile(
    `${f.file}.applied.json`,
    JSON.stringify({
      pi: { readAt: 1, values },
    }),
  )
  const service = await f.open('pi')
  expect(service.snapshot().protection.pi.rung).toBe(1)
  expect(service.resolve('pi').refusal_fallback).toBe('client')
  expect(service.resolve('pi').killswitch_default_five_hour).toBe(21)
})

test('applied records use state only when the whole beside copy is missing', async () => {
  const f = await fixture()
  const { beside, state } = f.records
  if (!state) throw new Error('Missing state layout')
  const { refusal_fallback, ...values } = complete
  const entry = (readAt: number, floor: number) => ({
    readAt,
    refusal_fallback,
    values: { ...values, killswitch_default_five_hour: floor },
  })
  const floor = async (host: SettingsHost) =>
    (await readSettingsProtectionCopy(f.records, host))
      ?.killswitch_default_five_hour
  expect(await floor('pi')).toBeUndefined()
  await writeFile(
    state.applied,
    JSON.stringify({ opencode: entry(4, 80), pi: entry(1, 15) }),
  )
  expect(await floor('opencode')).toBe(80)
  await writeFile(beside.applied, JSON.stringify({ pi: entry(2, 70) }))
  expect(await floor('opencode')).toBeUndefined()
  expect(await floor('pi')).toBe(70)
  await writeFile(
    beside.applied,
    JSON.stringify({ opencode: entry(4, 50), pi: entry(2, 70) }),
  )
  expect(await floor('opencode')).toBe(50)
  await rm(state.applied)
  expect(await floor('pi')).toBe(70)
  await mkdir(state.applied)
  expect(await floor('pi')).toBe(70)
  await rm(beside.applied)
  await expect(floor('pi')).rejects.toThrow('state protection copy')
  await rm(state.applied, { recursive: true })
  await writeFile(state.applied, JSON.stringify({ pi: entry(3, 90) }))
  await mkdir(beside.applied)
  await expect(floor('pi')).rejects.toThrow()
})

test('release A: rebuilding a missing beside copy preserves the peer floor', async () => {
  const f = await fixture('{broken')
  const { beside, state } = f.records
  if (!state) throw new Error('Missing state layout')
  const { refusal_fallback, ...values } = complete
  const pi = {
    readAt: 1,
    values: { ...values, killswitch_default_five_hour: 80 },
    refusal_fallback,
  }
  await writeFile(state.applied, JSON.stringify({ pi }))

  await writeSettingsProtectionCopy(f.records, 'opencode', {
    readAt: 2,
    values: complete,
  })

  const copy = JSON.parse(await readFile(beside.applied, 'utf8'))
  expect(copy.opencode).toEqual({ readAt: 2, values, refusal_fallback })
  const peer = await f.open('pi', {
    protection: {
      readLegacyProtection: async () => ({
        ...complete,
        killswitch_default_five_hour: 0,
      }),
    },
  })
  expect(peer.resolve('pi').killswitch_default_five_hour).toBe(80)
  expect(peer.snapshot().protection.pi.rung).toBe(1)
  expect(copy.pi).toEqual(pi)
})

test('protection mirror uses the same host order when writes reach it in reverse', async () => {
  const { records } = await fixture()
  const { beside, state } = records
  if (!state) throw new Error('Missing state layout')

  await withSettingsRecordMirrors(records, async (held) => {
    await writeSettingsProtectionCopy(held, 'opencode', {
      readAt: 1,
      values: complete,
    })
    await writeSettingsProtectionCopy(records, 'pi', {
      readAt: 2,
      values: { ...complete, killswitch_default_five_hour: 73 },
    })
    await __waitForSettingsRecordMirrorsForTest()
    const mirrored = JSON.parse(await readFile(state.applied, 'utf8'))
    expect(Object.keys(mirrored)).toEqual(['pi'])
  })

  await __waitForSettingsRecordMirrorsForTest()
  const bytes = await readFile(beside.applied, 'utf8')
  expect(Object.keys(JSON.parse(bytes))).toEqual(['opencode', 'pi'])
  expect(await readFile(state.applied, 'utf8')).toBe(bytes)
})

test.each([
  ['equal-time', 2],
  ['older', 1],
] as const)(
  'protection mirror gets the beside winner when an %s write mirrors first',
  async (_kind, readAt) => {
    const { records } = await fixture()
    const { beside, state } = records
    if (!state) throw new Error('Missing state layout')

    await withSettingsRecordMirrors(records, async (held) => {
      await writeSettingsProtectionCopy(held, 'pi', {
        readAt: 2,
        values: complete,
      })
      const bytes = await readFile(beside.applied, 'utf8')
      await writeSettingsProtectionCopy(records, 'pi', {
        readAt,
        values: { ...complete, killswitch_default_five_hour: 73 },
      })
      await __waitForSettingsRecordMirrorsForTest()
      expect(await readFile(beside.applied, 'utf8')).toBe(bytes)
      // Check before the original winner's mirror can fix an older entry.
      expect(await readFile(state.applied, 'utf8')).toBe(bytes)
    })

    await __waitForSettingsRecordMirrorsForTest()
    expect(await readFile(state.applied, 'utf8')).toBe(
      await readFile(beside.applied, 'utf8'),
    )
  },
)

test.each([
  ['the same', 2],
  ['a newer', 3],
] as const)(
  'protection mirror keeps an existing state entry with %s timestamp',
  async (_kind, readAt) => {
    const { records } = await fixture()
    const { beside, state } = records
    if (!state) throw new Error('Missing state layout')
    await writeSettingsProtectionCopy({ beside }, 'pi', {
      readAt: 2,
      values: complete,
    })
    const { refusal_fallback, ...values } = complete
    const bytes = JSON.stringify({
      pi: {
        readAt,
        values: { ...values, killswitch_default_five_hour: 73 },
        refusal_fallback,
      },
    })
    await writeFile(state.applied, bytes)

    await writeSettingsProtectionCopy(records, 'pi', {
      readAt: 1,
      values: complete,
    })
    await __waitForSettingsRecordMirrorsForTest()
    expect(await readFile(state.applied, 'utf8')).toBe(bytes)
  },
)

test.skipIf(process.platform === 'win32').each(['read', 'seed'] as const)(
  'a state folder made writable by others after preparation refuses a %s from state',
  async (operation) => {
    const f = await fixture()
    // Prepare with the state directory the fixture created already in place.
    const { records } = await settingsTestPaths(f.file)
    const { beside, state } = records
    if (!state) throw new Error('Missing state layout')
    await fs.chmod(state.directory, 0o777)
    const { refusal_fallback, ...values } = complete
    await writeFile(
      state.applied,
      JSON.stringify({
        pi: {
          readAt: 1,
          values: { ...values, killswitch_default_five_hour: 0 },
          refusal_fallback,
        },
      }),
    )

    const copy =
      operation === 'read'
        ? readSettingsProtectionCopy(records, 'pi')
        : writeSettingsProtectionCopy(records, 'opencode', {
            readAt: 2,
            values: complete,
          })
    await expect(copy).rejects.toBeInstanceOf(UnknownSettingsStateCopyError)
    expect(await Bun.file(beside.applied).exists()).toBe(false)
  },
)

test.each(['unreadable', 'malformed', 'invalid peer'])(
  'release A: a %s state copy prevents rebuilding the beside copy',
  async (kind) => {
    const f = await fixture()
    const { beside, state } = f.records
    if (!state) throw new Error('Missing state layout')
    if (kind === 'unreadable') await mkdir(state.applied)
    else
      await writeFile(
        state.applied,
        kind === 'malformed' ? '{broken' : '{"pi":{"readAt":1,"values":{}}}',
      )

    await expect(
      writeSettingsProtectionCopy(f.records, 'opencode', {
        readAt: 2,
        values: complete,
      }),
    ).rejects.toThrow('state protection copy')
    expect(await Bun.file(beside.applied).exists()).toBe(false)
  },
)

test('release A: unknown state fallback stops at rung 3 and refuses recreation', async () => {
  const f = await fixture()
  const { refusal_fallback, ...values } = complete
  await writeFile(
    f.records.state!.applied,
    JSON.stringify({
      pi: { readAt: 1, values: { invalid: true } },
      opencode: { readAt: 1, values, refusal_fallback },
    }),
  )
  await rm(f.file)
  const service = await f.open('pi', {
    protection: { readLegacyProtection: async () => complete },
  })
  await expect(
    service.update([{ setting: 'dump_enabled', value: true }], 'pi', {
      createMissing: true,
    }),
  ).rejects.toThrow('recreate')
  expect(service.snapshot().protection.pi.rung).toBe(3)
  expect(await Bun.file(f.file).exists()).toBe(false)
})

test('release A: newer state from a different target cannot replace a beside copy', async () => {
  const f = await fixture()
  const { beside, state } = f.records
  await writeSettingsProtectionCopy({ beside }, 'pi', {
    readAt: 1,
    values: complete,
  })
  const { refusal_fallback, ...values } = complete
  await writeFile(
    state!.applied,
    JSON.stringify({
      pi: { readAt: 2, values: { ...values, killswitch_enabled: false } },
      opencode: { readAt: 2, values, refusal_fallback },
    }),
  )
  const reads = spyOn(fs, 'readFile')
  try {
    expect(await readSettingsProtectionCopy(f.records, 'pi')).toEqual(complete)
    expect(
      await readSettingsProtectionCopy(f.records, 'opencode'),
    ).toBeUndefined()
    expect(reads.mock.calls.map(([path]) => path)).toEqual([
      beside.applied,
      beside.applied,
    ])
  } finally {
    reads.mockRestore()
  }
})

test('a missing settings file is not recreated from two conflicting applied fallback modes', async () => {
  const f = await fixture()
  await rm(f.file)
  await writeSettingsProtectionCopy(f.records, 'pi', {
    readAt: 1,
    values: complete,
  })
  await writeSettingsProtectionCopy(f.records, 'opencode', {
    readAt: 2,
    values: { ...complete, refusal_fallback: 'server' },
  })
  const service = await f.open('pi')
  expect(service.resolve('pi').refusal_fallback).toBe('off')
  await expect(
    service.update([{ setting: 'dump_enabled', value: true }], 'pi', {
      createMissing: true,
    }),
  ).rejects.toThrow('recreate')
  expect(await Bun.file(f.file).exists()).toBe(false)
})

for (const name of ['settings.jsonc', 'custom-target.jsonc']) {
  test(`published rung 0 writes only the acting host beside ${name}, owner-only and without credentials`, async () => {
    const f = await fixture(
      { ...complete, unknownCredential: 'must-not-copy' },
      name,
    )
    const entered = gate()
    const release = gate()
    const service = await f.open('pi', {
      dependencies: {
        writeAppliedCopy: async (...args) => {
          entered.open()
          await release.promise
          await writeSettingsProtectionCopy(...args)
        },
      },
    })
    await entered.promise
    // Startup and publication complete while persistence is still detached.
    expect(service.snapshot().protection.pi.rung).toBe(0)
    expect(await Bun.file(`${f.file}.applied.json`).exists()).toBe(false)
    const spies = [spyOn(fs, 'readFile'), spyOn(fs, 'stat'), spyOn(fs, 'lstat')]
    try {
      expect(service.resolve('pi').killswitch_default_five_hour).toBe(21)
      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
    release.open()
    const readAt = service.snapshot().readAt
    await service.dispose()
    const raw = await readFile(`${f.file}.applied.json`, 'utf8')
    const copy = JSON.parse(raw)
    expect(Object.keys(copy)).toEqual(['pi'])
    const { refusal_fallback, ...previousFormat } = complete
    expect(copy.pi.values).toEqual(previousFormat)
    expect(copy.pi.refusal_fallback).toBe(refusal_fallback)
    expect(copy.pi.readAt).toBe(readAt)
    expect(copy.pi.readAt).toBeGreaterThan(0)
    expect(Object.keys(copy.pi.values).sort()).toEqual(
      SETTINGS_PROTECTION_KEYS.filter(
        (key) => key !== 'refusal_fallback',
      ).sort(),
    )
    expect(raw).not.toContain('must-not-copy')
    expect((await stat(`${f.file}.applied.json`)).mode & 0o777).toBe(0o600)
  })
}

test('every newer rung-0 reading schedules a copy, including unchanged protection values', async () => {
  const f = await fixture()
  const entries: number[] = []
  const service = await f.open('pi', {
    dependencies: {
      writeAppliedCopy: async (...args) => {
        entries.push(args[2].readAt)
        await writeSettingsProtectionCopy(...args)
      },
    },
  })
  await writeFile(f.file, JSON.stringify({ ...complete, dump_enabled: true }))
  await service.refresh()
  await writeFile(
    f.file,
    JSON.stringify({ ...complete, killswitch_default_five_hour: 61 }),
  )
  await service.refresh()
  await writeFile(f.file, '{broken')
  await service.refresh()
  await service.dispose()
  // The unrelated dump change is a newer reading of the same protection; it
  // is submitted so a late, older reading from another process can't win.
  expect(entries).toHaveLength(3)
  expect(entries[1]!).toBeGreaterThan(entries[0]!)
  expect(entries[2]!).toBeGreaterThan(entries[1]!)
  expect(
    (await readSettingsProtectionCopy(f.records, 'pi'))
      ?.killswitch_default_five_hour,
  ).toBe(61)
})

test('two detached writes delayed out of order in one process keep the later read after restart', async () => {
  const f = await fixture()
  const entered = gate(),
    release = gate(),
    newerWritten = gate()
  let writes = 0
  const service = await f.open('pi', {
    dependencies: {
      writeAppliedCopy: async (...args) => {
        if (++writes === 1) {
          entered.open()
          await release.promise
        }
        await writeSettingsProtectionCopy(...args)
        if (writes === 2) newerWritten.open()
      },
    },
  })
  await entered.promise
  await writeFile(
    f.file,
    JSON.stringify({ ...complete, killswitch_default_five_hour: 73 }),
  )
  await service.refresh()
  await newerWritten.promise
  expect(service.resolve('pi').killswitch_default_five_hour).toBe(73)
  release.open()
  await service.dispose()
  await writeFile(f.file, '{broken')
  const restart = await f.open()
  expect(restart.snapshot().protection.pi.rung).toBe(1)
  expect(restart.resolve('pi').killswitch_default_five_hour).toBe(73)
})

function child(
  file: string,
  records: Awaited<ReturnType<typeof settingsTestPaths>>['records'],
  host: SettingsHost,
  delay = false,
) {
  const serviceModule = new URL('../settings-service.ts', import.meta.url).href
  const copyModule = new URL('../settings-protection-copy.ts', import.meta.url)
    .href
  const definitionModule = new URL('../settings-definition.ts', import.meta.url)
    .href
  const code = `
    import { openSettingsService } from ${JSON.stringify(serviceModule)};
    import { writeSettingsProtectionCopy } from ${JSON.stringify(copyModule)};
    import { settingsDefinition } from ${JSON.stringify(definitionModule)};
    import { openSettings } from '@cortexkit/common-auth/settings';
    const service = await openSettingsService({file:${JSON.stringify(file)},records:${JSON.stringify(records)},host:${JSON.stringify(host)},adopted:()=>true,dependencies:{
      open: options => ({...openSettings(settingsDefinition, options),watch:()=>()=>{}}),
      writeAppliedCopy: async (...args) => {
        ${delay ? "console.log('read'); await new Promise(resolve => process.stdin.once('data',resolve)); process.stdin.pause();" : ''}
        await writeSettingsProtectionCopy(...args);
      }
    }});
    await service.dispose();
  `
  const process = Bun.spawn([globalThis.process.execPath, '--eval', code], {
    env: globalThis.process.env,
    cwd: import.meta.dir,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  cleanup.push(async () => {
    if (process.exitCode === null) process.kill()
    await process.exited
  })
  return process
}

async function finished(process: ReturnType<typeof child>) {
  const error = await new Response(process.stderr).text()
  expect(await process.exited, error).toBe(0)
}

test('two same-host processes committing delayed writes out of read order keep the newer values after restart', async () => {
  const f = await fixture()
  const older = child(f.file, f.records, 'pi', true)
  const reader = older.stdout.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(
    'read',
  )
  reader.releaseLock()
  await writeFile(
    f.file,
    JSON.stringify({ ...complete, killswitch_default_five_hour: 84 }),
  )
  const newer = child(f.file, f.records, 'pi')
  await finished(newer)
  older.stdin.write('continue\n')
  older.stdin.end()
  await finished(older)
  await writeFile(f.file, '{broken')
  const restart = await f.open()
  expect(restart.resolve('pi').killswitch_default_five_hour).toBe(84)
  expect(restart.snapshot().protection.pi.rung).toBe(1)
})

for (const reread of ['unrelated-change', 'same-bytes'] as const) {
  test(`a delayed weaker copy from another process loses to a newer reading of stricter values: ${reread}`, async () => {
    const weaker = {
      ...complete,
      killswitch_enabled: false,
      killswitch_default_five_hour: 2,
    }
    const f = await fixture()
    let written = gate()
    const a = await f.open('pi', {
      dependencies: {
        writeAppliedCopy: async (...args) => {
          await writeSettingsProtectionCopy(...args)
          written.open()
        },
      },
    })
    await written.promise
    // Process B reads the weaker file and stalls before saving its copy.
    await writeFile(f.file, JSON.stringify(weaker))
    const b = child(f.file, f.records, 'pi', true)
    const reader = b.stdout.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      'read',
    )
    reader.releaseLock()
    // A never sees the weaker version; it reads the stricter values again.
    written = gate()
    await writeFile(
      f.file,
      JSON.stringify(
        reread === 'unrelated-change'
          ? { ...complete, dump_enabled: true }
          : complete,
      ),
    )
    await a.refresh()
    // A submits the newer reading; give it a bounded wait so a missing write
    // fails on the recovered values below rather than on a timeout.
    await Promise.race([
      written.promise,
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ])
    b.stdin.write('continue\n')
    b.stdin.end()
    await finished(b)
    await a.dispose()
    await writeFile(f.file, '{broken')
    const restart = await f.open()
    expect(restart.snapshot().protection.pi.rung).toBe(1)
    expect(restart.resolve('pi')).toMatchObject({
      killswitch_enabled: true,
      killswitch_default_five_hour: 21,
    })
  })
}

test('a failed copy write is retried off the request path and logged once', async () => {
  const records: LogTestRecord[] = []
  __setLogTestSink((record) => {
    if (record.channel === 'settings') records.push(record)
  })
  const f = await fixture()
  const retries: {
    callback: () => void
    delayMs: number
    cancelled: boolean
  }[] = []
  const pending = () => retries.filter((retry) => !retry.cancelled)
  let failing = true
  let attempts = 0
  const service = await f.open('pi', {
    dependencies: {
      schedule: (callback, delayMs) => {
        const retry = { callback, delayMs, cancelled: false }
        retries.push(retry)
        return () => {
          retry.cancelled = true
        }
      },
      writeAppliedCopy: async (...args) => {
        attempts++
        if (failing) throw new Error('transient copy failure')
        await writeSettingsProtectionCopy(...args)
      },
    },
  })
  const settle = async (count: number) => {
    for (let i = 0; i < 100 && attempts < count; i++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const retry = async () => {
    const [next, ...rest] = pending()
    expect(rest).toEqual([])
    expect(next?.delayMs).toBe(60_000)
    next!.cancelled = true
    const before = attempts
    next!.callback()
    await settle(before + 1)
  }
  await settle(1)
  await retry()
  expect(await Bun.file(`${f.file}.applied.json`).exists()).toBe(false)
  failing = false
  await retry()
  expect(pending()).toEqual([])
  await service.dispose()
  expect(await readSettingsProtectionCopy(f.records, 'pi')).toEqual(complete)
  expect(
    records.filter((record) =>
      record.message.includes('Could not save applied protection'),
    ),
  ).toHaveLength(1)
})

test('a failed copy of a stricter reading is retried after the file turns corrupt, and a restart recovers it', async () => {
  const f = await fixture()
  const retries: (() => void)[] = []
  let failing = false
  let attempts = 0
  let settled = 0
  const service = await f.open('pi', {
    dependencies: {
      schedule: (callback, delayMs) => {
        if (delayMs === 60_000) retries.push(callback)
        return () => {}
      },
      writeAppliedCopy: async (...args) => {
        attempts++
        try {
          if (failing) throw new Error('transient copy failure')
          await writeSettingsProtectionCopy(...args)
        } finally {
          settled++
        }
      },
    },
  })
  // Wait until the given number of copy writes have finished, then let the
  // failure handler run.
  const settle = async (count: number) => {
    for (let i = 0; i < 400 && settled < count; i++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  await settle(1)
  expect(
    (await readSettingsProtectionCopy(f.records, 'pi'))
      ?.killswitch_default_five_hour,
  ).toBe(21)
  // The stricter reading's copy write fails.
  failing = true
  await writeFile(
    f.file,
    JSON.stringify({ ...complete, killswitch_default_five_hour: 61 }),
  )
  await service.refresh()
  await settle(2)
  expect(retries).toHaveLength(1)
  // The file then turns corrupt before the retry runs.
  await writeFile(f.file, '{broken')
  await service.refresh()
  expect(service.snapshot().protection.pi.rung).toBe(1)
  expect(service.resolve('pi').killswitch_default_five_hour).toBe(61)
  failing = false
  retries[0]!()
  await settle(3)
  expect(attempts).toBe(3)
  await service.dispose()
  const restart = await f.open()
  expect(restart.snapshot().protection.pi.rung).toBe(1)
  expect(restart.resolve('pi').killswitch_default_five_hour).toBe(61)
})

for (const order of ['opencode-first', 'pi-first', 'concurrent'] as const) {
  test(`both hosts preserve distinct whole sets across processes: ${order}`, async () => {
    const f = await fixture({
      killswitch_enabled: { opencode: true, pi: false },
      killswitch_default_five_hour: { opencode: 23, pi: 67 },
      quota_minimum_remaining_seven_day: { opencode: 34, pi: 78 },
      max_same_account_wait: { opencode: 'off', pi: 'cache' },
    })
    if (order === 'concurrent')
      await Promise.all([
        finished(child(f.file, f.records, 'opencode')),
        finished(child(f.file, f.records, 'pi')),
      ])
    else
      for (const host of order === 'opencode-first'
        ? (['opencode', 'pi'] as const)
        : (['pi', 'opencode'] as const))
        await finished(child(f.file, f.records, host))
    await writeFile(f.file, '{broken')
    const [oc, pi] = await Promise.all([f.open('opencode'), f.open('pi')])
    expect(oc.snapshot().protection.opencode.rung).toBe(1)
    expect(pi.snapshot().protection.pi.rung).toBe(1)
    expect(oc.resolve('opencode').killswitch_enabled).toBe(true)
    expect(pi.resolve('pi').killswitch_enabled).toBe(false)
    expect(oc.resolve('opencode').killswitch_default_five_hour).toBe(23)
    expect(pi.resolve('pi').killswitch_default_five_hour).toBe(67)
    expect(oc.resolve('opencode').quota_minimum_remaining_seven_day).toBe(34)
    expect(pi.resolve('pi').quota_minimum_remaining_seven_day).toBe(78)
    expect(oc.resolve('opencode').max_same_account_wait).toBe('off')
    expect(pi.resolve('pi').max_same_account_wait).toBe('cache')
  })
}

for (const missing of [false, true]) {
  for (const copy of [
    'valid',
    'missing',
    'corrupt',
    'other-host-only',
  ] as const) {
    for (const storeState of [
      'full',
      'empty',
      'missing',
      'unparseable',
    ] as const) {
      test(`${missing ? 'missing-after-move' : 'unusable'} file, ${copy} copy, ${storeState} store uses one complete rung`, async () => {
        const f = await fixture('{broken')
        if (missing) {
          await rm(f.file)
          await writeFile(`${f.file}.moved`, '{}')
        }
        const path = `${f.file}.applied.json`
        if (copy === 'valid')
          await writeSettingsProtectionCopy(f.records, 'pi', {
            readAt: 1,
            values: complete,
          })
        if (copy === 'other-host-only')
          await writeSettingsProtectionCopy(f.records, 'opencode', {
            readAt: 1,
            values: complete,
          })
        if (copy === 'corrupt') await writeFile(path, '{bad-copy')
        const before = await readFile(path, 'utf8').catch(() => undefined)
        const paths = {
          config: join(f.root, 'legacy.json'),
          state: join(f.root, 'legacy-state.json'),
        }
        const store = createNativePoolStore({
          paths,
          quota: { validate: () => true, merge: (_, value) => value },
        })
        if (storeState === 'full')
          await store.updateSettings(() => ({
            killswitch: {
              enabled: true,
              main: { five_hour: 81, seven_day: 82, scoped: 83 },
              accounts: {
                legacy: { five_hour: 84, seven_day: 85, scoped: 86 },
              },
            },
            quota: {
              minimumRemaining: { five_hour: 87, seven_day: 88, scoped: 89 },
              failClosedOnUnknownQuota: true,
            },
            routing: { maxSameAccountWait: '0' },
          }))
        if (storeState === 'empty')
          await store.updateSettings(() => ({ dump: { enabled: true } }))
        if (storeState === 'unparseable')
          await writeFile(paths.config, '{bad-store')
        const legacyReads: SettingsHost[] = []
        const service = await f.open('pi', {
          protection: {
            readLegacyProtection: async (host) => {
              legacyReads.push(host)
              return readLegacySettingsProtection({
                host,
                localStore: store,
                vaultStore: store,
                readMode: async () => 'local',
                initializeVaultSettings: async () => {},
              })
            },
          },
        })
        const actual = service.snapshot().protection.pi
        if (copy === 'valid') {
          expect(actual.rung).toBe(1)
          expect(actual.values).toEqual(complete)
        } else if (storeState === 'unparseable') {
          expect(actual.rung).toBe(3)
          expect(actual.values).toEqual({
            refusal_fallback: 'client',
            killswitch_enabled: true,
            killswitch_default_five_hour: 5,
            killswitch_default_seven_day: 10,
            killswitch_default_scoped: 0,
            killswitch_account_floors: [],
            quota_minimum_remaining_five_hour: 0,
            quota_minimum_remaining_seven_day: 0,
            quota_minimum_remaining_scoped: 0,
            quota_fail_closed_on_unknown_quota: 'on',
            max_same_account_wait: 'off',
          })
        } else {
          expect(actual.rung).toBe(2)
          expect(actual.values).toEqual(
            storeState === 'full'
              ? {
                  refusal_fallback: 'client',
                  killswitch_enabled: true,
                  killswitch_default_five_hour: 81,
                  killswitch_default_seven_day: 82,
                  killswitch_default_scoped: 83,
                  killswitch_account_floors: [
                    {
                      account: 'legacy',
                      host: 'pi',
                      five_hour: 84,
                      seven_day: 85,
                      scoped: 86,
                    },
                  ],
                  quota_minimum_remaining_five_hour: 87,
                  quota_minimum_remaining_seven_day: 88,
                  quota_minimum_remaining_scoped: 89,
                  quota_fail_closed_on_unknown_quota: 'on',
                  max_same_account_wait: 'off',
                }
              : {
                  refusal_fallback: 'client',
                  killswitch_enabled: false,
                  killswitch_default_five_hour: 5,
                  killswitch_default_seven_day: 10,
                  killswitch_default_scoped: 0,
                  killswitch_account_floors: [],
                  quota_minimum_remaining_five_hour: 0,
                  quota_minimum_remaining_seven_day: 0,
                  quota_minimum_remaining_scoped: 0,
                  quota_fail_closed_on_unknown_quota: 'default',
                  max_same_account_wait: '15m',
                },
          )
        }
        // Only Pi reads Pi's copy, and reads its store only without a valid
        // one. OpenCode never adopted the file through this Pi lease, so its
        // set always comes from its own ladder, never from an earlier reading.
        expect(legacyReads.filter((host) => host === 'pi')).toHaveLength(
          copy === 'valid' ? 0 : 1,
        )
        expect(legacyReads.filter((host) => host === 'opencode')).not.toEqual(
          [],
        )
        await service.dispose()
        expect(await readFile(path, 'utf8').catch(() => undefined)).toBe(before)
      })
    }
  }
}

for (const contents of ['{bad-copy', 'null', '[]', '"invalid"', '17']) {
  for (const host of ['opencode', 'pi'] as const) {
    test(`${host} repairs a corrupt copy ${contents} without inventing the other host's set`, async () => {
      const f = await fixture()
      await writeFile(`${f.file}.applied.json`, contents)
      // A corrupt copy is unknown, not absent: the reader throws.
      await expect(
        readSettingsProtectionCopy(f.records, host),
      ).rejects.toThrow()
      await writeSettingsProtectionCopy(f.records, host, {
        readAt: 1,
        values: complete,
      })
      expect(await readSettingsProtectionCopy(f.records, host)).toEqual(
        complete,
      )
      const other = host === 'pi' ? 'opencode' : 'pi'
      expect(await readSettingsProtectionCopy(f.records, other)).toBeUndefined()
      expect(
        Object.keys(
          JSON.parse(await readFile(`${f.file}.applied.json`, 'utf8')),
        ),
      ).toEqual([host])
    })
  }
}

test('copy publication retries a transient Windows sharing violation before replacing the old set', async () => {
  const f = await fixture()
  await writeSettingsProtectionCopy(f.records, 'pi', {
    readAt: 1,
    values: complete,
  })
  const before = await readFile(`${f.file}.applied.json`, 'utf8')
  const next = { ...complete, killswitch_default_five_hour: 91 }
  let attempts = 0
  let now = 0
  const sleeps: number[] = []
  await writeSettingsProtectionCopy(
    f.records,
    'pi',
    { readAt: 2, values: next },
    undefined,
    {
      platform: 'win32',
      now: () => now,
      sleep: async (ms) => {
        expect(await readFile(`${f.file}.applied.json`, 'utf8')).toBe(before)
        sleeps.push(ms)
        now += ms
      },
      rename: async (from, to) => {
        if (++attempts === 1)
          throw Object.assign(new Error('file is open'), { code: 'EPERM' })
        await fs.rename(from, to)
      },
    },
  )
  await __waitForSettingsRecordMirrorsForTest()
  expect(attempts).toBe(3)
  expect(sleeps).toEqual([10])
  expect(await readSettingsProtectionCopy(f.records, 'pi')).toEqual(next)
})

test('copy publication keeps the old set when Windows sharing violations exhaust retries', async () => {
  const f = await fixture()
  await writeSettingsProtectionCopy(f.records, 'pi', {
    readAt: 1,
    values: complete,
  })
  const before = await readFile(`${f.file}.applied.json`, 'utf8')
  const failure = Object.assign(new Error('file remains open'), {
    code: 'EPERM',
  })
  let attempts = 0
  let now = 0
  await expect(
    writeSettingsProtectionCopy(
      f.records,
      'pi',
      { readAt: 2, values: complete },
      undefined,
      {
        platform: 'win32',
        now: () => now,
        sleep: async (ms) => {
          now += ms
        },
        rename: async () => {
          attempts++
          throw failure
        },
      },
    ),
  ).rejects.toBe(failure)
  expect(attempts).toBe(6)
  expect(await readFile(`${f.file}.applied.json`, 'utf8')).toBe(before)
})

test('a Windows retry rechecks copy lock ownership before attempting replacement again', async () => {
  const f = await fixture()
  await writeSettingsProtectionCopy(f.records, 'pi', {
    readAt: 1,
    values: complete,
  })
  const before = await readFile(`${f.file}.applied.json`, 'utf8')
  const failure = Object.assign(new Error('file is open'), { code: 'EPERM' })
  let attempts = 0
  let now = 0
  const result = await writeSettingsProtectionCopy(
    f.records,
    'pi',
    { readAt: 2, values: complete },
    undefined,
    {
      platform: 'win32',
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
      rename: async () => {
        attempts++
        const path = `${f.file}.applied.json.protection.lock`
        const lock = JSON.parse(await readFile(path, 'utf8'))
        await writeFile(
          path,
          JSON.stringify({ ...lock, ownerId: 'successor-owner' }),
        )
        throw failure
      },
    },
  ).then(
    () => ({ ok: true as const }),
    (error) => ({ ok: false as const, error }),
  )
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error).not.toBe(failure)
  expect(attempts).toBe(1)
  expect(now).toBe(10)
  expect(await readFile(`${f.file}.applied.json`, 'utf8')).toBe(before)
})

test('whole-set copy validation rejects missing fields, bad scalars, bad entries and overlaps', async () => {
  const f = await fixture('{broken')
  const incomplete = { ...complete } as Partial<SettingsProtectionValues>
  delete incomplete.max_same_account_wait
  for (const values of [
    incomplete,
    { ...complete, killswitch_enabled: 'true' },
    { ...complete, quota_minimum_remaining_five_hour: 101 },
    { ...complete, max_same_account_wait: 'max' },
    { ...complete, quota_fail_closed_on_unknown_quota: true },
    { ...complete, credentials: 'not-settings' },
    {
      ...complete,
      killswitch_account_floors: [
        { account: 'a', host: 'pi', '5h': 5, seven_day: 10, scoped: 0 },
      ],
    },
    {
      ...complete,
      killswitch_account_floors: [
        { account: 'a', host: 'pi', five_hour: 5, seven_day: 10 },
      ],
    },
    {
      ...complete,
      killswitch_account_floors: [
        { account: 'a', host: 'other', five_hour: 5, seven_day: 10, scoped: 0 },
      ],
    },
    {
      ...complete,
      killswitch_account_floors: [
        { account: 'a', host: 'both', five_hour: 5, seven_day: 10, scoped: 0 },
        { account: 'a', host: 'pi', five_hour: 5, seven_day: 10, scoped: 0 },
      ],
    },
  ]) {
    await writeFile(
      `${f.file}.applied.json`,
      JSON.stringify({ pi: { readAt: 1, values } }),
    )
    await expect(readSettingsProtectionCopy(f.records, 'pi')).rejects.toThrow()
  }
  for (const readAt of [undefined, 'yesterday', -1]) {
    await writeFile(
      `${f.file}.applied.json`,
      JSON.stringify({ pi: { readAt, values: complete } }),
    )
    await expect(readSettingsProtectionCopy(f.records, 'pi')).rejects.toThrow()
  }
  // Only a copy file that doesn't exist, or has no entry for the host, is absent.
  await writeFile(
    `${f.file}.applied.json`,
    JSON.stringify({ opencode: { readAt: 1, values: complete } }),
  )
  expect(await readSettingsProtectionCopy(f.records, 'pi')).toBeUndefined()
  await rm(`${f.file}.applied.json`)
  expect(await readSettingsProtectionCopy(f.records, 'pi')).toBeUndefined()
  // A copy path that exists but can't be read is unknown, not absent.
  await mkdir(`${f.file}.applied.json`)
  await expect(readSettingsProtectionCopy(f.records, 'pi')).rejects.toThrow()
  await expect(
    writeSettingsProtectionCopy(f.records, 'pi', {
      readAt: 1,
      values: complete,
    }),
  ).rejects.toBeInstanceOf(Error)
  expect((await stat(`${f.file}.applied.json`)).isDirectory()).toBe(true)
})

test('a writer preserves even an invalid other-host entry without reading it as its own', async () => {
  const f = await fixture('{broken')
  const other = { readAt: 123, values: { unknown: 'keep-this' } }
  await writeFile(`${f.file}.applied.json`, JSON.stringify({ opencode: other }))
  await writeSettingsProtectionCopy(f.records, 'pi', {
    readAt: 2,
    values: complete,
  })
  expect(
    JSON.parse(await readFile(`${f.file}.applied.json`, 'utf8')).opencode,
  ).toEqual(other)
  await expect(
    readSettingsProtectionCopy(f.records, 'opencode'),
  ).rejects.toThrow()
  expect(await readSettingsProtectionCopy(f.records, 'pi')).toEqual(complete)
})

test('both copies preserve an invalid Pi entry when OpenCode writes first in key order', async () => {
  const { records } = await fixture('{broken')
  const { beside, state } = records
  if (!state) throw new Error('Missing state layout')
  const pi = { readAt: 123, values: { unknown: 'keep-this', other: null } }
  const seeded = JSON.stringify({ pi, unknownHost: {} })
  await writeFile(beside.applied, seeded)
  await writeFile(state.applied, seeded)
  await writeSettingsProtectionCopy(records, 'opencode', {
    readAt: 2,
    values: complete,
  })
  await __waitForSettingsRecordMirrorsForTest()
  const { refusal_fallback, ...values } = complete
  const opencode = { readAt: 2, values, refusal_fallback }
  const bytes = `${JSON.stringify({ opencode, pi }, null, 2)}\n`
  expect(await readFile(beside.applied, 'utf8')).toBe(bytes)
  expect(await readFile(state.applied, 'utf8')).toBe(bytes)
  await expect(readSettingsProtectionCopy(records, 'pi')).rejects.toThrow()
  expect(await readSettingsProtectionCopy(records, 'opencode')).toEqual(
    complete,
  )
})

test('an atomic copy write failure logs once and keeps the previous copy byte-identical', async () => {
  const f = await fixture()
  const service = await f.open()
  await service.dispose()
  const before = await readFile(`${f.file}.applied.json`, 'utf8')
  const records: LogTestRecord[] = []
  __setLogTestSink((record) => {
    if (record.channel === 'settings') records.push(record)
  })
  const original = fs.rename
  const rename = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(to) === `${f.file}.applied.json`)
      throw new Error('injected commit failure')
    return original(from, to)
  })
  try {
    const running = await f.open()
    await writeFile(
      f.file,
      JSON.stringify({ ...complete, killswitch_default_five_hour: 93 }),
    )
    await running.refresh()
    await running.dispose()
    expect(await readFile(`${f.file}.applied.json`, 'utf8')).toBe(before)
    expect(records.map((record) => record.message)).toEqual([
      `Could not save applied protection settings for pi beside the settings file in "${f.root}" and in "${f.records.state!.directory}"; the save will be retried.`,
    ])
  } finally {
    rename.mockRestore()
  }
})

for (const bad of [
  { killswitch_default_five_hour: 101 },
  {
    killswitch_account_floors: [
      { account: 'a', host: 'both', five_hour: 1, seven_day: 2, scoped: 3 },
      { account: 'a', host: 'pi', five_hour: 1, seven_day: 2, scoped: 3 },
    ],
  },
]) {
  test(`an unusable protection set writes no disk copy: ${JSON.stringify(bad)}`, async () => {
    const f = await fixture(bad)
    const service = await f.open()
    expect(service.snapshot().protection.pi.rung).toBe(3)
    await service.dispose()
    expect(await Bun.file(`${f.file}.applied.json`).exists()).toBe(false)
  })
}
