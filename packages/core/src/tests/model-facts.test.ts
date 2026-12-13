import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { logger, readModelFacts } from '../index.ts'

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
