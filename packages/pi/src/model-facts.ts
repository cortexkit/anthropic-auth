import {
  createModelFactsEffortFilter,
  type ModelFacts,
} from '@cortexkit/anthropic-auth-core'
import type { Api, Model, ThinkingLevelMap } from '@earendil-works/pi-ai'

type PiModelFactsFields = Pick<
  Model<Api>,
  'id' | 'name' | 'contextWindow' | 'maxTokens' | 'input' | 'thinkingLevelMap'
>

// Pi's manual budget path has no distinct budget for max; it falls back to
// medium. Do not advertise a level that would send the wrong budget.
const manualBudgetModels = new Set([
  'claude-opus-4-8',
  'claude-opus-4-5',
  'claude-sonnet-4-5',
])

export function applyPiModelFacts<T extends PiModelFactsFields>(
  models: T[],
  facts: ModelFacts | undefined,
): T[] {
  if (!facts) return models
  const filterEfforts = createModelFactsEffortFilter()
  return models.map((model) => {
    const fact = facts.get(`anthropic/${model.id}`)
    if (!fact) return model
    const updated = { ...model }
    if (fact.name !== undefined) updated.name = fact.name
    if (fact.context !== undefined) updated.contextWindow = fact.context
    if (fact.output !== undefined) updated.maxTokens = fact.output
    if (fact.inputModalities !== undefined) {
      updated.input = fact.inputModalities.includes('image')
        ? ['text', 'image']
        : ['text']
    }
    if (fact.reasoningOptions !== undefined) {
      const levels: ThinkingLevelMap = {
        off: null,
        minimal: null,
        low: null,
        medium: null,
        high: null,
        xhigh: null,
        max: null,
      }
      for (const effort of filterEfforts(
        fact.reasoningOptions,
        (name) => name !== 'max' || !manualBudgetModels.has(model.id),
      )) {
        levels[effort] = effort
      }
      updated.thinkingLevelMap = levels
    }
    return updated
  })
}
