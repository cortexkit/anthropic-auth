import {
  type AccountStorage,
  CLAUDE_MODEL_CAPABILITIES,
  type ClaudeModelPricing,
  createModelFactsEffortFilter,
  isCostZeroingEnabled,
  type ModelFacts,
  type ModelFactsReader,
  normalizeAdaptiveEffort,
  resolveClaudeModelCapabilities,
  type SettingsService,
} from '@cortexkit/anthropic-auth-core'
import type { Model, Plugin } from '@opencode/plugin'

function effortVariants(
  efforts: readonly string[] = [],
): Model.Info['variants'] {
  return efforts.map((effort) => ({
    id: effort as Model.VariantID,
    settings: {
      effort,
      thinking: { type: 'adaptive', display: 'summarized' },
    },
  }))
}

function isEffortVariant(variant: Model.Info['variants'][number]): boolean {
  const outputConfig = variant.body?.output_config
  return (
    normalizeAdaptiveEffort(variant.id) !== undefined ||
    variant.settings?.effort !== undefined ||
    (typeof outputConfig === 'object' &&
      outputConfig !== null &&
      'effort' in outputConfig)
  )
}

function modelCost(
  pricing: Pick<
    ClaudeModelPricing,
    'input' | 'output' | 'cacheRead' | 'cacheWrite5m'
  >,
): Model.Info['cost'][number] {
  // OC2, like OC1, has one cache-write price; use the five-minute price.
  return {
    input: pricing.input,
    output: pricing.output,
    cache: { read: pricing.cacheRead, write: pricing.cacheWrite5m },
  } as Model.Info['cost'][number]
}

// Some hosts ignore the subscription filter and deliver every event, so the
// watcher drops anything that is not a credential event before checking the ID.
const pricingCredentialEventTypes = [
  'credential.updated',
  'credential.switched',
] as const

function nativeCatalogueModels(facts?: ModelFacts): Model.Info[] {
  return CLAUDE_MODEL_CAPABILITIES.flatMap((row): Model.Info[] => {
    const catalogue = row.catalogue
    if (!catalogue) return []
    const fact = facts?.get(`anthropic/${row.id}`)
    return [
      {
        id: row.id as Model.ID,
        modelID: row.id as Model.ID,
        providerID: 'anthropic' as Model.Info['providerID'],
        type: 'chat',
        family: `claude-${row.family}` as Model.Info['family'],
        name: fact?.name ?? row.name,
        // OC2 represents attachments as input modalities and reasoning as variants.
        capabilities: {
          tools: true,
          input: fact?.inputModalities
            ? [...fact.inputModalities]
            : ['text', 'image', 'pdf'],
          output: ['text'],
          temperature: false,
        },
        variants: effortVariants(row.efforts.variants),
        time: { released: Date.parse(catalogue.releaseDate) },
        cost: [
          modelCost(catalogue.pricing),
          ...(catalogue.longContext
            ? [
                {
                  ...modelCost(catalogue.longContext.pricing),
                  tier: {
                    type: 'context' as const,
                    size: catalogue.longContext.inputTokensAbove,
                  },
                },
              ]
            : []),
        ],
        status: 'active',
        enabled: true,
        limit: {
          context: fact?.context ?? catalogue.contextWindow,
          output: fact?.output ?? catalogue.maxOutputTokens,
        },
      },
    ]
  })
}

function sameClaudeFacts(before?: ModelFacts, after?: ModelFacts): boolean {
  if (before === after) return true
  for (const key of new Set([
    ...(before?.keys() ?? []),
    ...(after?.keys() ?? []),
  ])) {
    if (
      !key.startsWith('anthropic/') ||
      !resolveClaudeModelCapabilities(key.slice('anthropic/'.length))
    )
      continue
    if (
      JSON.stringify(before?.get(key) ?? {}) !==
      JSON.stringify(after?.get(key) ?? {})
    )
      return false
  }
  return true
}

/** Supply missing catalogue rows and adaptive-thinking effort variants. */
export function createNativeClaudeModelRules(
  readPricingSettings: () => Pick<AccountStorage, 'costZeroing'> = () => ({}),
  facts?: ModelFactsReader,
) {
  const ids = new Map<string, string>()
  const filterEfforts = createModelFactsEffortFilter()
  let disposed = false
  let applied = facts?.current
  let checking: Promise<void> | undefined
  let oauth = false
  const zeroCosts = () => oauth && isCostZeroingEnabled(readPricingSettings())
  const watchPricing = (
    ctx: Pick<Plugin.Context, 'model' | 'integration' | 'event'>,
    settings?: Pick<SettingsService, 'watch'>,
  ) => {
    const connection = ctx.integration.connection
    if (!connection) return { dispose: async () => {} }
    const abort = new AbortController()
    let read = 0
    let lastZeroing = zeroCosts()
    const reloadIfChanged = () => {
      if (abort.signal.aborted) return
      const zeroing = zeroCosts()
      if (zeroing === lastZeroing) return
      lastZeroing = zeroing
      void ctx.model.reload().catch(() => {})
    }
    const refresh = async () => {
      const generation = ++read
      // Only the connection kind is needed. Never resolve its secret.
      try {
        const active = await connection.active('anthropic')
        if (abort.signal.aborted || generation !== read) return
        oauth = active?.type === 'credential' && active.method === 'oauth'
      } catch {
        // Keep the last confirmed pricing until a credential event prompts another read.
        return
      }
      reloadIfChanged()
    }
    const unwatch = settings?.watch(reloadIfChanged)
    const events = (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: pricingCredentialEventTypes,
          signal: abort.signal,
        })) {
          if (!pricingCredentialEventTypes.includes(event.type)) continue
          // Older OpenCode versions publish credential.updated without an ID.
          const id = event.data.integrationID
          if (id === undefined || id === 'anthropic') void refresh()
        }
      } catch {
        // The host closes the event stream on unload.
      }
    })()
    void refresh()
    return {
      async dispose() {
        abort.abort()
        unwatch?.()
        await events
      },
    }
  }
  const checkFacts = (ctx: Pick<Plugin.Context, 'provider'>) => {
    if (!facts || disposed) return
    const pending = facts.check()
    if (pending === checking) return
    checking = pending
    void pending
      .then(async () => {
        if (disposed) return
        const next = facts.current
        const previous = applied
        applied = next
        // The model editor runs on the refreshed provider records. Reload the
        // provider so both transforms see the new facts, not just the model one.
        if (!sameClaudeFacts(previous, next)) await ctx.provider.reload()
      })
      .catch(() => {})
  }
  const installProviderModels = (ctx: Pick<Plugin.Context, 'provider'>) =>
    ctx.provider.transform((editor) => {
      applied = facts?.current
      checkFacts(ctx)
      const provider = editor.get('anthropic')
      if (!provider) return
      const additions = nativeCatalogueModels(applied).filter(
        (model) => !provider.models.has(String(model.id)),
      )
      if (!additions.length) return
      // Adding a catalogue row does not take over requests: a stock API key or
      // OpenCode's own Anthropic login still sends through OpenCode's
      // transport. Only the plugin's placeholder login (the non-secret
      // connection the plugin's sign-in methods write) routes requests to this
      // plugin's accounts.
      editor.models.set('anthropic', [
        ...provider.models.values(),
        ...additions,
      ])
    })
  const install = (ctx: Pick<Plugin.Context, 'model'>) =>
    ctx.model.transform((editor) => {
      ids.clear()
      const zeroing = zeroCosts()
      for (const candidate of editor.list('anthropic')) {
        ids.set(String(candidate.id), String(candidate.modelID))
        const catalogOptions = facts?.current?.get(
          `anthropic/${candidate.modelID}`,
        )?.reasoningOptions
        const tableEfforts = resolveClaudeModelCapabilities(candidate.modelID)
          ?.efforts.variants
        const catalogEfforts = catalogOptions
          ? filterEfforts(
              catalogOptions,
              (effort) => tableEfforts?.includes(effort) ?? false,
            )
          : undefined
        // The catalogue can narrow adaptive variants, but cannot enable
        // adaptive thinking on models for which we do not already offer it.
        const hostedEfforts = tableEfforts?.length ? catalogEfforts : undefined
        const efforts = hostedEfforts ?? tableEfforts
        if (!efforts && !zeroing) continue
        editor.update('anthropic', String(candidate.id), (model) => {
          if (zeroing)
            model.cost = [
              modelCost({ input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0 }),
            ]
          if (!efforts) return
          if (hostedEfforts) {
            model.variants = [
              ...model.variants.filter((variant) => !isEffortVariant(variant)),
              ...effortVariants(hostedEfforts),
            ]
            return
          }
          const retained = model.variants.filter(
            (variant) =>
              !efforts.some((effort) => effort === String(variant.id)),
          )
          model.variants = [...retained, ...effortVariants(efforts)]
        })
      }
    })
  return {
    install,
    installProviderModels,
    watchPricing,
    dispose: () => {
      disposed = true
    },
    modelId: (id: string) => ids.get(id) ?? id,
  }
}
