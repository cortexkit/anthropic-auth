import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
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

const MAX_FILE_BYTES = 16 * 1024 * 1024
const READ_TIMEOUT_MS = 1_000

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

/** Reads a regular file of at most 16 MiB, or gives up after a second. */
export async function readBoundedText(
  path: string,
): Promise<string | undefined> {
  const deadline = new AbortController()
  const read = async () => {
    const info = await stat(path)
    if (deadline.signal.aborted || !info.isFile() || info.size > MAX_FILE_BYTES)
      return undefined

    // The path can be replaced after stat. Open without waiting on a pipe and
    // check the opened file before allocating or reading anything from it.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      if (deadline.signal.aborted) return undefined
      const actual = await file.stat()
      if (
        deadline.signal.aborted ||
        !actual.isFile() ||
        actual.size > MAX_FILE_BYTES
      )
        return undefined
      const bytes = Buffer.alloc(actual.size + 1)
      let offset = 0
      while (!deadline.signal.aborted && offset < bytes.length) {
        const { bytesRead } = await file.read(
          bytes,
          offset,
          bytes.length - offset,
        )
        if (bytesRead === 0) break
        offset += bytesRead
      }
      // Ignore a file that grew during the read instead of reading past the cap.
      if (!deadline.signal.aborted && offset <= actual.size)
        return bytes.toString('utf8', 0, offset)
    } finally {
      await file.close()
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // Some filesystems can stall even on a regular file. Do not hold up plugin
    // startup while the pending filesystem operation finishes.
    return await Promise.race([
      read(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          deadline.abort()
          resolve(undefined)
        }, READ_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function readModelFacts(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelFacts | undefined> {
  const path = env.CORTEXKIT_MODEL_FACTS
  if (path === undefined) return undefined

  try {
    if (isAbsolute(path)) {
      const text = await readBoundedText(path)
      const doc = text === undefined ? undefined : parseJsonRedacted(text)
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
        logger.debug('model-facts', 'Ignoring unsupported model effort')
      }
    }
    return efforts
  }
}
