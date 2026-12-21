import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  CLAUDE_MODEL_CAPABILITIES,
  logger,
  readModelFacts,
} from '@cortexkit/anthropic-auth-core'
import type { Model, Plugin } from '@opencode/plugin'
import { createNativeClaudeModelRules } from '../v2/models'

function hostModel(modelID = 'claude-fable-5-1'): Model.Info {
  // Metadata from models.dev's Fable 5.1 row via OC2's modelInfo conversion.
  return {
    id: modelID,
    modelID,
    providerID: 'anthropic',
    type: 'chat',
    family: 'claude-fable',
    name: 'Claude Fable 5.1',
    capabilities: {
      tools: true,
      input: ['text', 'image', 'pdf'],
      output: ['text'],
      temperature: false,
    },
    variants: [],
    time: { released: Date.parse('2026-09-01') },
    cost: [{ input: 10, output: 50, cache: { read: 0.25, write: 12.5 } }],
    status: 'active',
    enabled: true,
    limit: { context: 1_000_000, output: 128_000 },
  } as unknown as Model.Info
}

async function providerCatalogue(
  inventory: Record<string, Model.Info[]>,
  rules = createNativeClaudeModelRules(),
) {
  const writes: string[] = []
  const models = new Map(
    Object.entries(inventory).map(([provider, rows]) => [
      provider,
      new Map(rows.map((row) => [String(row.id), row])),
    ]),
  )
  await rules.installProviderModels({
    provider: {
      transform: async (
        apply: Parameters<Plugin.Context['provider']['transform']>[0],
      ) => {
        apply({
          get: (provider: string) => {
            const rows = models.get(provider)
            return rows ? { models: rows } : undefined
          },
          models: {
            set: (provider: string, rows: readonly Model.Info[]) => {
              writes.push(provider)
              models.set(
                provider,
                new Map(rows.map((row) => [String(row.id), row])),
              )
            },
          },
        } as never)
        return { dispose: async () => {} }
      },
    },
  } as never)
  return { models, writes }
}

function transformModels(
  rules: ReturnType<typeof createNativeClaudeModelRules>,
  rows: Model.Info[],
) {
  rules.install({
    model: {
      transform: (apply: (editor: unknown) => void) =>
        apply({
          list: () => rows,
          update: (
            _provider: string,
            id: string,
            mutate: (model: Model.Info) => void,
          ) => {
            const row = rows.find((candidate) => candidate.id === id)
            if (row) mutate(row)
          },
        }),
    },
  } as never)
}

test('OC2 adds Opus 5.6 and Sonnet 5.6 to the standalone catalogue', async () => {
  const { models } = await providerCatalogue({ anthropic: [] })
  const catalogue = models.get('anthropic')!
  for (const [family, name] of [
    ['opus', 'Claude Opus 5.6'],
    ['sonnet', 'Claude Sonnet 5.6'],
  ]) {
    const id = `claude-${family}-5-6`
    const row = catalogue.get(id)
    expect(row).toMatchObject({
      id,
      modelID: id,
      name,
      family: `claude-${family}`,
      time: { released: Date.parse('2026-12-21') },
      limit: { context: 1_000_000, output: 128_000 },
    })
    expect(row?.cost).toEqual(catalogue.get(`claude-${family}-5-5`)?.cost)
    expect(row?.variants.map(({ id }) => String(id))).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
  }
})

test('OC2 serializes the standalone Anthropic catalogue and variants byte for byte', async () => {
  const marker = process.env.CORTEXKIT_MODEL_FACTS
  delete process.env.CORTEXKIT_MODEL_FACTS
  try {
    const host = hostModel('claude-opus-5')
    const { models } = await providerCatalogue({ anthropic: [host] })
    // Keep the original byte comparison for the catalogue that predates 5.6.
    const rows = [...models.get('anthropic')!.values()].filter(
      ({ id }) => id !== 'claude-opus-5-6' && id !== 'claude-sonnet-5-6',
    )
    const catalogue = JSON.stringify(rows)
    transformModels(createNativeClaudeModelRules(), rows)
    const variants = JSON.stringify(
      rows.map(({ id, variants }) => [id, variants]),
    )
    expect(
      createHash('sha256')
        .update(catalogue)
        .update('\n')
        .update(variants)
        .digest('hex'),
    ).toBe('e1e4297af97072b8fc13cb5fb8ee01f70a477b0f51d89de87654f8766d55b468')
  } finally {
    if (marker !== undefined) process.env.CORTEXKIT_MODEL_FACTS = marker
  }
})

test('OC2 uses hosted facts only for added rows and replaces effort variants, not other modes', async () => {
  const facts = await readModelFacts({
    CORTEXKIT_MODEL_FACTS: fileURLToPath(
      new URL(
        '../../../core/src/tests/fixtures/model-facts.json',
        import.meta.url,
      ),
    ),
  })
  const rules = createNativeClaudeModelRules(undefined, facts)
  const host = hostModel()
  const speed = { id: 'fast', settings: { speed: 'fast' } }
  const existing = {
    ...host,
    variants: [
      speed,
      { id: 'max' },
      { id: 'custom', settings: { effort: 'low' } },
      { id: 'raw', body: { output_config: { effort: 'high' } } },
    ],
  } as unknown as Model.Info
  const before = structuredClone(existing)
  const { models } = await providerCatalogue({ anthropic: [existing] }, rules)
  const catalogue = models.get('anthropic')!
  expect(catalogue.get(host.id)).toBe(existing)
  expect(existing).toEqual(before)
  expect(catalogue.get('claude-fable-5-2')).toMatchObject({
    name: 'Catalog Fable Added',
    limit: { context: 1_000_000, output: 42_000 },
    capabilities: { input: ['image', 'pdf'] },
    cost: [{ input: 8, output: 40, cache: { read: 0.2, write: 10 } }],
  })

  transformModels(rules, [...catalogue.values()])
  expect<unknown>(existing.variants).toEqual([
    speed,
    {
      id: 'medium',
      settings: {
        effort: 'medium',
        thinking: { type: 'adaptive', display: 'summarized' },
      },
    },
  ])
  expect(
    catalogue.get('claude-fable-5-2')?.variants.map(({ id }) => id),
  ).toEqual(['max', 'low'] as unknown as Model.VariantID[])
  expect(catalogue.get('claude-haiku-5-5')?.variants).toEqual([])
  expect(
    catalogue.get('claude-mythos-5-2')?.variants.map(({ id }) => String(id)),
  ).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
})

test('OC2 leaves host variants intact without a table-defined adaptive effort', () => {
  const ids = [
    'claude-fable-5',
    'claude-opus-4-8',
    'claude-opus-4-5',
    'claude-sonnet-5',
    'claude-sonnet-4-5',
  ]
  const variants = [
    {
      id: 'low',
      settings: { thinking: { type: 'enabled', budget_tokens: 4096 } },
    },
    { id: 'fast', settings: { speed: 'fast' } },
  ] as unknown as Model.Info['variants']
  const rows = ids.map((id) => ({ ...hostModel(id), variants }))
  const facts = new Map(
    ids.map((id) => [
      `anthropic/${id}`,
      { reasoningOptions: ['low', 'xhigh'] },
    ]),
  )
  const rules = createNativeClaudeModelRules(undefined, facts)
  const debug = spyOn(logger, 'debug')
  try {
    transformModels(rules, rows)
    transformModels(rules, rows)
    for (const row of rows) expect(row.variants).toBe(variants)
    expect(
      debug.mock.calls.filter(([channel]) => channel === 'model-facts'),
    ).toEqual([
      ['model-facts', 'Ignoring unsupported model effort'],
      ['model-facts', 'Ignoring unsupported model effort'],
    ])
  } finally {
    debug.mockRestore()
  }
})

test('OC2 fills missing Anthropic catalogue rows with table limits, prices and effort variants', async () => {
  const host = hostModel()
  const { models, writes } = await providerCatalogue({ anthropic: [host] })
  expect(writes).toEqual(['anthropic'])
  expect(models.get('anthropic')?.get(host.id)).toBe(host)
  expect(models.get('anthropic')?.get('claude-fable-5-2')).toMatchObject({
    id: 'claude-fable-5-2',
    modelID: 'claude-fable-5-2',
    providerID: 'anthropic',
    type: 'chat',
    family: 'claude-fable',
    name: 'Claude Fable 5.2',
    limit: { context: 1_000_000, output: 128_000 },
    cost: [{ input: 8, output: 40, cache: { read: 0.2, write: 10 } }],
    time: { released: Date.parse('2026-11-09') },
    capabilities: {
      tools: true,
      input: ['text', 'image', 'pdf'],
      output: ['text'],
      temperature: false,
    },
    variants: ['low', 'medium', 'high', 'xhigh', 'max'].map((effort) => ({
      id: effort,
      settings: {
        effort,
        thinking: { type: 'adaptive', display: 'summarized' },
      },
    })),
  })
})

test('OC2 preserves an existing exact host row including its different price', async () => {
  const host = {
    ...hostModel('claude-fable-5-2'),
    name: 'Host-owned Fable',
    cost: [{ input: 123, output: 456, cache: { read: 7, write: 8 } }],
    variants: [{ id: 'host', settings: { effort: 'low' } }],
  } as unknown as Model.Info
  const before = structuredClone(host)
  const { models } = await providerCatalogue({ anthropic: [host] })
  expect(models.get('anthropic')?.get('claude-fable-5-2')).toBe(host)
  expect(host).toEqual(before)
})

test('OC2 leaves other providers untouched and never creates an absent Anthropic provider', async () => {
  const other = hostModel('other-model')
  const { models, writes } = await providerCatalogue({ other: [other] })
  expect(writes).toEqual([])
  expect(models.get('other')?.get('other-model')).toBe(other)
  expect(models.has('anthropic')).toBe(false)
  const both = await providerCatalogue({ anthropic: [], other: [other] })
  expect(both.writes).toEqual(['anthropic'])
  expect([...both.models.get('other')!.values()]).toEqual([other])
  expect(both.models.get('other')!.get('other-model')).toBe(other)
})

test('OC2 adds only rows with catalogues, including limited Mythos rows as on OC1', async () => {
  const { models } = await providerCatalogue({ anthropic: [] })
  expect([...models.get('anthropic')!.keys()]).toEqual(
    CLAUDE_MODEL_CAPABILITIES.filter((row) => row.catalogue).map(
      (row) => row.id,
    ),
  )
  expect(models.get('anthropic')!.has('claude-mythos-5')).toBe(true)
  expect(models.get('anthropic')!.has('claude-mythos-5-1')).toBe(true)
  expect(models.get('anthropic')!.has('claude-opus-5')).toBe(false)
})

test('OC2 matches existing models by exact id rather than a dated alias', async () => {
  const host = hostModel('claude-fable-5-2-20261109')
  const { models } = await providerCatalogue({ anthropic: [host] })
  expect(models.get('anthropic')?.get(host.id)).toBe(host)
  expect(models.get('anthropic')!.has('claude-fable-5-2')).toBe(true)
})

test('OC2 does not replace an already complete host inventory', async () => {
  const rows = CLAUDE_MODEL_CAPABILITIES.filter((row) => row.catalogue).map(
    (row) => hostModel(row.id),
  )
  const { models, writes } = await providerCatalogue({ anthropic: rows })
  expect(writes).toEqual([])
  expect([...models.get('anthropic')!.values()]).toEqual(rows)
})

test.each([
  'claude-fable-5-2',
  'claude-fable-5-2-20261109',
  'claude-mythos-5-1',
  'claude-mythos-5-1-20260901',
  'claude-mythos-5-2',
  'claude-mythos-5-2-20261109',
])(
  'OC2 adds adaptive effort variants to host catalogue model %s',
  (modelID) => {
    const candidate = {
      id: `anthropic/${modelID}`,
      modelID,
      variants: [{ id: 'custom', settings: { effort: 'low' } }],
    }
    const rules = createNativeClaudeModelRules()
    rules.install({
      model: {
        transform: (apply: (editor: unknown) => void) =>
          apply({
            list: () => [candidate],
            update: (
              _provider: string,
              _id: string,
              mutate: (model: typeof candidate) => void,
            ) => mutate(candidate),
          }),
      },
    } as never)
    expect(rules.modelId(candidate.id)).toBe(modelID)
    expect(candidate.variants).toEqual([
      { id: 'custom', settings: { effort: 'low' } },
      ...['low', 'medium', 'high', 'xhigh', 'max'].map((effort) => ({
        id: effort,
        settings: {
          effort,
          thinking: { type: 'adaptive', display: 'summarized' },
        },
      })),
    ])
  },
)

test('OC2 registers missing Mythos 5.1 and 5.2 rows with adaptive effort variants', async () => {
  const { models } = await providerCatalogue({ anthropic: [] })
  for (const id of ['claude-mythos-5-1', 'claude-mythos-5-2']) {
    const row = models.get('anthropic')?.get(id)
    expect<unknown>(row?.variants).toEqual(
      ['low', 'medium', 'high', 'xhigh', 'max'].map((effort) => ({
        id: effort,
        settings: {
          effort,
          thinking: { type: 'adaptive', display: 'summarized' },
        },
      })),
    )
  }
  expect(models.get('anthropic')?.get('claude-mythos-5-2')).toMatchObject({
    name: 'Claude Mythos 5.2',
    family: 'claude-mythos',
    limit: { context: 1_000_000, output: 128_000 },
    cost: [{ input: 8, output: 40, cache: { read: 0.2, write: 10 } }],
    time: { released: Date.parse('2026-11-09') },
  })
})
