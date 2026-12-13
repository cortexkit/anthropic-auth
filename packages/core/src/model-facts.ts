import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { parseJsonRedacted } from './json.ts'
import { logger } from './logger.ts'
import {
  type AdaptiveEffort,
  normalizeAdaptiveEffort,
} from './mid-conversation-output-config.ts'

export type ModelFact = {
  name?: string
  context?: number
  output?: number
  inputModalities?: readonly string[]
  reasoningOptions?: readonly string[]
}

export type ModelFacts = ReadonlyMap<string, ModelFact>

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function limit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value
    : undefined
}

export async function readModelFacts(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelFacts | undefined> {
  const path = env.CORTEXKIT_MODEL_FACTS
  if (path === undefined) return undefined

  try {
    if (isAbsolute(path)) {
      const doc = parseJsonRedacted(await readFile(path, 'utf8'))
      if (isRecord(doc) && doc.schema === 1 && isRecord(doc.models)) {
        const facts = new Map<string, ModelFact>()
        for (const [id, entry] of Object.entries(doc.models)) {
          if (!id.startsWith('anthropic/') || !isRecord(entry)) continue
          const limits = isRecord(entry.limit) ? entry.limit : undefined
          facts.set(id, {
            name: typeof entry.name === 'string' ? entry.name : undefined,
            context: limit(limits?.context),
            output: limit(limits?.output),
            inputModalities: strings(entry.input_modalities),
            reasoningOptions: strings(entry.reasoning_options),
          })
        }
        return facts
      }
    }
  } catch {
    // The path, read error and parse error can all contain private data.
  }
  logger.warn('model-facts', 'Could not load CortexKit model facts')
  return undefined
}

/** Deduplicate debug messages over the lifetime of a host's model rules. */
export function createModelFactsEffortFilter() {
  const logged = new Set<string>()
  return (
    options: readonly string[],
    supports?: (effort: AdaptiveEffort) => boolean,
  ): AdaptiveEffort[] => {
    const efforts: AdaptiveEffort[] = []
    for (const name of new Set(options)) {
      const effort = normalizeAdaptiveEffort(name)
      // Catalog entries are wire names, not aliases for host thinking levels.
      if (effort === name && (!supports || supports(effort))) {
        efforts.push(effort)
      } else if (!logged.has(name)) {
        logged.add(name)
        logger.debug('model-facts', 'Ignoring unsupported model effort', {
          effort: name,
        })
      }
    }
    return efforts
  }
}
