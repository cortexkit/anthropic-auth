import { afterEach, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CATALOG_UNCHECKED_MESSAGE,
  CATALOG_WITHDRAWN_MESSAGE,
  createCatalogTrustReader,
} from '../catalog-trust.ts'
import { logger } from '../logger.ts'

const samples = join(import.meta.dir, 'fixtures/catalog-trust-v1')
const sample = (name: string) => fs.readFileSync(join(samples, name), 'utf8')
const parsed = (name: string) => JSON.parse(sample(name))
const idOf = (name: string): string => parsed(name).id

const ok = { ok: true } as const
const withdrawn = {
  ok: false,
  reason: 'withdrawn',
  message: CATALOG_WITHDRAWN_MESSAGE,
} as const
const unchecked = {
  ok: false,
  reason: 'unchecked',
  message: CATALOG_UNCHECKED_MESSAGE,
} as const

const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true })
})

/** A trust file on disk, read through the real file reader with a fake clock. */
async function trustFile(text?: string, launchId?: string) {
  const folder = await mkdtemp(join(tmpdir(), 'catalog-trust-'))
  folders.push(folder)
  const path = join(folder, 'catalog-trust.json')
  if (text !== undefined) await writeFile(path, text)
  const clock = { now: 0 }
  const reader = createCatalogTrustReader({
    env: {
      CORTEXKIT_MODEL_FACTS_TRUST: path,
      ...(launchId !== undefined && {
        CORTEXKIT_MODEL_FACTS_TRUST_ID: launchId,
      }),
    },
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms
    },
  })
  return { path, clock, check: () => reader.check() }
}

test('the catalog trust samples match their published checksums', () => {
  const sums = sample('SHA256SUMS').trim().split('\n')
  expect(sums).toHaveLength(16)
  for (const line of sums) {
    const [sum, name] = line.split(/\s+/) as [string, string]
    expect(
      createHash('sha256')
        .update(fs.readFileSync(join(samples, name)))
        .digest('hex'),
    ).toBe(sum)
  }
})

// Columns: this launch's own id, another launch's id, a launch without an id.
test.each([
  ['verified-file.json', ok, withdrawn, ok],
  ['recovered-file.json', ok, withdrawn, ok],
  ['restored-file-before.json', ok, withdrawn, ok],
  ['restored-file-after.json', ok, withdrawn, ok],
  ['upgraded-file.json', ok, withdrawn, ok],
  ['first-release-pending-file.json', ok, withdrawn, ok],
  ['withdrawn-file.json', withdrawn, withdrawn, withdrawn],
])('%s decides each kind of launch', async (name, own, other, none) => {
  const text = sample(name)
  expect(await (await trustFile(text, idOf(name))).check()).toEqual(own)
  expect(await (await trustFile(text, 'f'.repeat(32))).check()).toEqual(other)
  expect(await (await trustFile(text)).check()).toEqual(none)
})

// The tool replies are not trust files. Read as one, they can't be checked.
test.each([
  'catalog-get.json',
  'withdrawn-catalog-get.json',
  'first-release-pending-status.json',
  'proof-pending-status.json',
  'recovered-status.json',
  'restored-status.json',
  'upgraded-status.json',
  'verified-status.json',
  'withdrawn-status.json',
])('%s is not accepted as a trust file', async (name) => {
  const id = parsed(name).trust?.id ?? idOf('verified-file.json')
  expect(await (await trustFile(sample(name), id)).check()).toEqual(unchecked)
  expect(await (await trustFile(sample(name))).check()).toEqual(ok)
})

test.each([
  ['verified-status.json', 'verified-file.json', ok],
  ['recovered-status.json', 'recovered-file.json', ok],
  ['restored-status.json', 'restored-file-after.json', ok],
  ['proof-pending-status.json', 'restored-file-after.json', ok],
  ['upgraded-status.json', 'upgraded-file.json', ok],
  ['first-release-pending-status.json', 'first-release-pending-file.json', ok],
  ['withdrawn-status.json', 'withdrawn-file.json', withdrawn],
])('the id in %s belongs to %s', async (status, file, expected) => {
  const launch = parsed(status).trust.id
  expect(await (await trustFile(sample(file), launch)).check()).toEqual(
    expected,
  )
})

test('a launch keeps the id of the data reply it was built from', async () => {
  const launch = parsed('catalog-get.json').trust_id
  const file = await trustFile(sample('verified-file.json'), launch)
  expect(await file.check()).toEqual(ok)
})

test('a program launched before a withdrawal stays refused after recovery', async () => {
  const file = await trustFile(
    sample('verified-file.json'),
    idOf('verified-file.json'),
  )
  expect(await file.check()).toEqual(ok)
  for (const name of ['withdrawn-file.json', 'recovered-file.json']) {
    await writeFile(file.path, sample(name))
    file.clock.now += 1_001
    expect(await file.check()).toEqual(withdrawn)
  }
})

test.each([
  ['unknown state', { state: 'suspended' }],
  ['unknown format', { format: 'cortexkit-catalog-trust/v2' }],
  ['missing id', { id: undefined }],
])('%s counts as a file that cannot be checked', async (_label, change) => {
  const text = JSON.stringify({ ...parsed('verified-file.json'), ...change })
  const launch = idOf('verified-file.json')
  expect(await (await trustFile(text, launch)).check()).toEqual(unchecked)
  expect(await (await trustFile(text)).check()).toEqual(ok)
})

test('a missing, damaged or unreadable file refuses after about 100 ms', async () => {
  const launch = idOf('verified-file.json')
  const missing = await trustFile(undefined, launch)
  expect(await missing.check()).toEqual(unchecked)
  expect(missing.clock.now).toBe(100)

  const damaged = await trustFile('{"format":', launch)
  expect(await damaged.check()).toEqual(unchecked)
  expect(damaged.clock.now).toBe(100)

  const unreadable = await trustFile(undefined, launch)
  await mkdir(unreadable.path)
  expect(await unreadable.check()).toEqual(unchecked)
  expect(unreadable.clock.now).toBe(100)

  expect(await (await trustFile()).check()).toEqual(ok)
})

test('a file that is readable again within 100 ms is used', async () => {
  let reads = 0
  const reader = createCatalogTrustReader({
    env: {
      CORTEXKIT_MODEL_FACTS_TRUST: join(tmpdir(), 'trust.json'),
      CORTEXKIT_MODEL_FACTS_TRUST_ID: idOf('verified-file.json'),
    },
    readText: async () => {
      if (++reads < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return sample('verified-file.json')
    },
    now: () => 0,
    sleep: async () => {},
  })
  expect(await reader.check()).toEqual(ok)
  expect(reads).toBe(3)
})

test('a launch id without a usable path cannot be checked', async () => {
  for (const path of [undefined, 'relative/trust.json']) {
    const reader = createCatalogTrustReader({
      env: {
        CORTEXKIT_MODEL_FACTS_TRUST: path,
        CORTEXKIT_MODEL_FACTS_TRUST_ID: 'a'.repeat(32),
      },
    })
    expect(await reader.check()).toEqual(unchecked)
  }
})

test('one read serves every send for a second, then the file is read again', async () => {
  let reads = 0
  let now = 0
  const reader = createCatalogTrustReader({
    env: { CORTEXKIT_MODEL_FACTS_TRUST: join(tmpdir(), 'trust.json') },
    readText: async () => {
      reads++
      return sample(reads === 1 ? 'verified-file.json' : 'withdrawn-file.json')
    },
    now: () => now,
  })
  expect(await Promise.all([reader.check(), reader.check()])).toEqual([ok, ok])
  now = 1_000
  expect(await reader.check()).toEqual(ok)
  expect(reads).toBe(1)
  now = 1_001
  expect(await reader.check()).toEqual(withdrawn)
  expect(reads).toBe(2)
})

test('nothing is read when neither variable is set', async () => {
  let reads = 0
  const reader = createCatalogTrustReader({
    env: {},
    readText: async () => {
      reads++
      return undefined
    },
  })
  expect(await reader.check()).toEqual(ok)
  expect(reads).toBe(0)
})

test('one line is logged per change, without the path, ids or reason', async () => {
  const lines: unknown[][] = []
  const spies = (['info', 'warn'] as const).map((level) =>
    spyOn(logger, level).mockImplementation((...args) => {
      lines.push([level, ...args])
    }),
  )
  try {
    const file = await trustFile(
      sample('verified-file.json'),
      idOf('verified-file.json'),
    )
    for (const name of [
      'verified-file.json',
      'verified-file.json',
      'withdrawn-file.json',
      'withdrawn-file.json',
    ]) {
      await writeFile(file.path, sample(name))
      await file.check()
      file.clock.now += 1_001
    }
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
  expect(lines).toEqual([
    [
      'info',
      'catalog-trust',
      'model catalog trust changed',
      { state: 'verified', sends: 'allowed' },
    ],
    [
      'warn',
      'catalog-trust',
      'model catalog trust changed',
      { state: 'withdrawn', sends: 'refused' },
    ],
  ])
})
