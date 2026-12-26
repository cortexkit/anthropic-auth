import { expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import { mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createModelFactsEffortFilter,
  createModelFactsReader,
  logger,
  readModelFacts,
} from '../index.ts'

const fixture = fileURLToPath(
  new URL('./fixtures/model-facts.json', import.meta.url),
)

test('model facts validate each field independently and ignore sign-in overrides', async () => {
  const facts = await readModelFacts({ CORTEXKIT_MODEL_FACTS: fixture })
  expect(facts?.get('anthropic/claude-fable-5-1')).toEqual({
    name: 'Catalog Fable Existing',
    context: 654_321,
    output: 54_321,
    inputModalities: ['pdf'],
    reasoningOptions: ['medium', 'minimal', 'infinite'],
  })
  expect(facts?.get('anthropic/claude-fable-5-2')).toEqual({
    name: 'Catalog Fable Added',
    output: 42_000,
    inputModalities: ['image', 'pdf'],
    reasoningOptions: ['max', 'infinite', 'low'],
  })
  expect(facts?.get('anthropic/claude-opus-4-5')).toEqual({})
  expect(facts?.has('anthropic/claude-mythos-5-2')).toBe(false)
})

test('model facts skip entries from other providers', async () => {
  const facts = await readModelFacts({ CORTEXKIT_MODEL_FACTS: fixture })
  expect(facts?.has('anthropic/claude-fable-5-1')).toBe(true)
  expect(facts?.has('other/claude-mythos-5-2')).toBe(false)
})

test('model facts do not warn when the marker is unset', async () => {
  const warn = spyOn(logger, 'warn')
  try {
    expect(await readModelFacts({})).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
  }
})

test.each([
  ['missing file', undefined],
  ['invalid JSON', '{"private document text"'],
  ['wrong schema', '{"schema":2,"models":{}}'],
  ['wrong models type', '{"schema":1,"models":[]}'],
])('model facts warn once without exposing the %s', async (_label, data) => {
  const dir = await mkdtemp(join(tmpdir(), 'model-facts-'))
  const path = join(dir, 'private-path.json')
  const warn = spyOn(logger, 'warn')
  try {
    if (data !== undefined) await writeFile(path, data)
    expect(
      await readModelFacts({ CORTEXKIT_MODEL_FACTS: path }),
    ).toBeUndefined()
    expect(warn.mock.calls).toEqual([
      ['model-facts', 'Could not load CortexKit model facts'],
    ])
  } finally {
    warn.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

test('model facts reject oversized files before reading', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'model-facts-'))
  const path = join(dir, 'oversized.json')
  const warn = spyOn(logger, 'warn')
  const open = spyOn(fs, 'open')
  const readFile = spyOn(fs, 'readFile')
  try {
    const bytes = Buffer.alloc(16 * 1024 * 1024 + 1, ' ')
    bytes.write('{"schema":1,"models":{}}')
    await writeFile(path, bytes)
    expect(
      await readModelFacts({ CORTEXKIT_MODEL_FACTS: path }),
    ).toBeUndefined()
    expect(open).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
    expect(warn.mock.calls).toEqual([
      ['model-facts', 'Could not load CortexKit model facts'],
    ])
  } finally {
    open.mockRestore()
    readFile.mockRestore()
    warn.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

test.skipIf(process.platform === 'win32')(
  'model facts reject a FIFO before opening it',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'model-facts-'))
    const path = join(dir, 'pipe')
    const warn = spyOn(logger, 'warn')
    const open = spyOn(fs, 'open')
    // A regression must fail without leaving a reader stuck waiting for a writer.
    const readFile = spyOn(fs, 'readFile').mockResolvedValue(
      '{"schema":1,"models":{}}',
    )
    try {
      expect(
        Bun.spawnSync(['mkfifo', path], { env: process.env }).exitCode,
      ).toBe(0)
      expect(
        await readModelFacts({ CORTEXKIT_MODEL_FACTS: path }),
      ).toBeUndefined()
      expect(open).not.toHaveBeenCalled()
      expect(readFile).not.toHaveBeenCalled()
      expect(warn.mock.calls).toEqual([
        ['model-facts', 'Could not load CortexKit model facts'],
      ])
    } finally {
      open.mockRestore()
      readFile.mockRestore()
      warn.mockRestore()
      await rm(dir, { recursive: true, force: true })
    }
  },
)

test('model facts fall back even if reading a regular file stalls', async () => {
  const handle = await fs.open(fixture)
  const stalled = Promise.withResolvers<never>()
  const read = spyOn(handle, 'read').mockImplementation(() => stalled.promise)
  const open = spyOn(fs, 'open').mockResolvedValue(handle)
  const warn = spyOn(logger, 'warn')
  const deadline = Promise.withResolvers<string>()
  const watchdog = setTimeout(() => deadline.resolve('Read stalled'), 3_000)
  try {
    expect(
      await Promise.race([
        readModelFacts({ CORTEXKIT_MODEL_FACTS: fixture }),
        deadline.promise,
      ]),
    ).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls).toEqual([
      ['model-facts', 'Could not load CortexKit model facts'],
    ])
  } finally {
    clearTimeout(watchdog)
    read.mockRestore()
    open.mockRestore()
    warn.mockRestore()
    // Release the fake read after restoring the real file operations.
    stalled.promise.catch(() => {})
    stalled.reject(new Error('Test finished'))
    await handle.close()
  }
})

test('model facts log ignored efforts without logging the rejected string', () => {
  const debug = spyOn(logger, 'debug')
  try {
    const filter = createModelFactsEffortFilter()
    expect(filter(['low', 'private-catalog-sentinel'])).toEqual(['low'])
    expect(filter(['private-catalog-sentinel'])).toEqual([])
    expect(debug.mock.calls).toEqual([
      ['model-facts', 'Ignoring unsupported model effort'],
    ])
  } finally {
    debug.mockRestore()
  }
})

const modelID = 'anthropic/claude-fable-5-2'
const catalog = (name: string) =>
  JSON.stringify({ schema: 1, models: { [modelID]: { name } } })

async function replace(path: string, text: string) {
  const replacement = `${path}.next`
  await writeFile(replacement, text)
  await rename(replacement, path)
}

test('model facts do not reopen an unchanged file, keep the old facts on failure, and recover', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'model-facts-'))
  const path = join(dir, 'facts.json')
  const open = spyOn(fs, 'open')
  const warn = spyOn(logger, 'warn')
  try {
    await replace(path, catalog('Initial'))
    const reader = await createModelFactsReader({ CORTEXKIT_MODEL_FACTS: path })
    await reader.check()
    expect(open).toHaveBeenCalledTimes(1)

    await replace(path, '{invalid')
    await reader.check()
    await reader.check()
    expect(reader.current?.get(modelID)?.name).toBe('Initial')
    expect(open).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls).toEqual([
      ['model-facts', 'Could not load CortexKit model facts'],
    ])

    await replace(path, catalog('Recovered'))
    await reader.check()
    expect(reader.current?.get(modelID)?.name).toBe('Recovered')
    expect(open).toHaveBeenCalledTimes(3)
    expect(warn).toHaveBeenCalledTimes(1)
  } finally {
    warn.mockRestore()
    open.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

test('model facts follow a replacement made during a read without overlapping reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'model-facts-'))
  const path = join(dir, 'facts.json')
  const realOpen = fs.open
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let open: ReturnType<typeof spyOn<typeof fs, 'open'>> | undefined
  let pending: Promise<void> | undefined
  try {
    await replace(path, catalog('Initial'))
    const reader = await createModelFactsReader({ CORTEXKIT_MODEL_FACTS: path })
    await replace(path, catalog('Intermediate'))
    const handle = await realOpen(path)
    const read = handle.read.bind(handle)
    handle.read = (async (...args: Parameters<typeof read>) => {
      started.resolve()
      await release.promise
      return read(...args)
    }) as typeof read
    open = spyOn(fs, 'open').mockResolvedValueOnce(handle)
    pending = reader.check()
    await started.promise
    await replace(path, catalog('Newest'))
    expect(reader.check()).toBe(pending)
    expect(open).toHaveBeenCalledTimes(1)
    expect(reader.current?.get(modelID)?.name).toBe('Initial')
    release.resolve()
    await pending
    expect(reader.current?.get(modelID)?.name).toBe('Newest')
    expect(open).toHaveBeenCalledTimes(2)
  } finally {
    release.resolve()
    await pending
    open?.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

test('model facts try a file again after a read that ran out of time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'model-facts-'))
  const path = join(dir, 'facts.json')
  const realOpen = fs.open
  let open: ReturnType<typeof spyOn<typeof fs, 'open'>> | undefined
  try {
    await replace(path, catalog('Initial'))
    const reader = await createModelFactsReader({ CORTEXKIT_MODEL_FACTS: path })
    await replace(path, catalog('Slow'))
    const handle = await realOpen(path)
    const read = handle.read.bind(handle)
    handle.read = (async (...args: Parameters<typeof read>) => {
      await Bun.sleep(1_100)
      return read(...args)
    }) as typeof read
    open = spyOn(fs, 'open').mockResolvedValueOnce(handle)
    await reader.check()
    expect(reader.current?.get(modelID)?.name).toBe('Initial')
    await reader.check()
    expect(reader.current?.get(modelID)?.name).toBe('Slow')
    expect(open).toHaveBeenCalledTimes(2)
  } finally {
    open?.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

test('model facts remember the identity of the opened file, not the pre-open stat', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'model-facts-'))
  const path = join(dir, 'facts.json')
  const realOpen = fs.open
  const open = spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
    await replace(path, catalog('After stat'))
    return realOpen(...args)
  })
  try {
    await replace(path, catalog('Before'))
    const reader = await createModelFactsReader({ CORTEXKIT_MODEL_FACTS: path })
    expect(reader.current?.get(modelID)?.name).toBe('After stat')
    await reader.check()
    expect(open).toHaveBeenCalledTimes(1)
  } finally {
    open.mockRestore()
    await rm(dir, { recursive: true, force: true })
  }
})

test.skipIf(process.platform === 'win32')(
  'model facts notice a replacement with the same size and mtime but a different inode',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'model-facts-'))
    const path = join(dir, 'facts.json')
    const replacement = `${path}.next`
    const time = new Date('2026-03-01T00:00:00Z')
    try {
      await writeFile(path, catalog('Alpha'))
      await utimes(path, time, time)
      const before = await fs.stat(path, { bigint: true })
      const reader = await createModelFactsReader({
        CORTEXKIT_MODEL_FACTS: path,
      })
      await writeFile(replacement, catalog('Bravo'))
      await utimes(replacement, time, time)
      await rename(replacement, path)
      const after = await fs.stat(path, { bigint: true })
      expect(after.size).toBe(before.size)
      expect(after.mtimeNs).toBe(before.mtimeNs)
      expect(after.ino).not.toBe(before.ino)
      await reader.check()
      expect(reader.current?.get(modelID)?.name).toBe('Bravo')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)
