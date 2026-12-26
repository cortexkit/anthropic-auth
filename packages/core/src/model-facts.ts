import { type BigIntStats, constants } from 'node:fs'
import { type FileHandle, open, stat } from 'node:fs/promises'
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

export interface ModelFactsReader {
  readonly current: ModelFacts | undefined
  check(): Promise<void>
}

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

function identity(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`
}

function readable(info: BigIntStats): boolean {
  return info.isFile() && info.size <= MAX_FILE_BYTES
}

async function readFactsText(
  file: FileHandle,
  size: number,
  signal: AbortSignal,
): Promise<string | undefined> {
  const bytes = Buffer.alloc(size + 1)
  let offset = 0
  while (!signal.aborted && offset < bytes.length) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset)
    if (bytesRead === 0) break
    offset += bytesRead
  }
  // Ignore a file that grew during the read instead of reading past the cap.
  if (!signal.aborted && offset <= size)
    return bytes.toString('utf8', 0, offset)
}

function parseFacts(text: string | undefined): ModelFacts | undefined {
  const doc = text === undefined ? undefined : parseJsonRedacted(text)
  if (!isRecord(doc) || doc.schema !== 1 || !isRecord(doc.models)) return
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

function warnLoadFailure(): void {
  // The path, read error and parse error can all contain private data.
  logger.warn('model-facts', 'Could not load CortexKit model facts')
}

export async function createModelFactsReader(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelFactsReader> {
  const path = env.CORTEXKIT_MODEL_FACTS
  if (path === undefined || !isAbsolute(path)) {
    if (path !== undefined) warnLoadFailure()
    return { current: undefined, check: async () => {} }
  }

  let current: ModelFacts | undefined
  let last: string | undefined
  let running: Promise<void> | undefined
  let again = false
  const warned = new Set<string | undefined>()
  const checkOnce = async (): Promise<boolean> => {
    let seen: string | undefined
    let opened = false
    const fail = () => {
      if (warned.has(seen)) return
      warned.add(seen)
      warnLoadFailure()
    }
    const deadline = new AbortController()
    const timer = setTimeout(() => {
      deadline.abort()
      fail()
    }, READ_TIMEOUT_MS)
    try {
      const info = await stat(path, { bigint: true })
      if (deadline.signal.aborted) return false
      seen = identity(info)
      if (seen === last) return false
      if (!readable(info)) {
        fail()
        return false
      }

      // The path may now name a different file or even a pipe. Use the opened
      // file's metadata both to bound its read and to identify the contents.
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
      let text: string | undefined
      try {
        if (deadline.signal.aborted) return false
        const actual = await file.stat({ bigint: true })
        if (deadline.signal.aborted) return false
        opened = true
        seen = identity(actual)
        if (seen === last) return true
        if (readable(actual))
          text = await readFactsText(file, Number(actual.size), deadline.signal)
        // A read that ran out of time says nothing about the contents, so the
        // next check tries this file again.
        if (deadline.signal.aborted) return false
        last = seen
      } finally {
        await file.close()
      }
      const facts = parseFacts(text)
      if (facts) current = facts
      else fail()
    } catch {
      if (!deadline.signal.aborted) fail()
    } finally {
      clearTimeout(timer)
    }
    return opened
  }

  const check = () => {
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      // Recheck the path after closing the handle in case a replacement
      // arrived during the read. Keep the slot even if an OS call times out.
      let opened: boolean
      do {
        again = false
        opened = await checkOnce()
      } while (opened || again)
    })().finally(() => {
      running = undefined
    })
    return running
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // A stalled filesystem must not hold up plugin startup. Checks after
    // startup still share the same read until the pending OS call finishes.
    await Promise.race([
      check(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, READ_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  return {
    get current() {
      return current
    },
    check,
  }
}

export async function readModelFacts(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelFacts | undefined> {
  return (await createModelFactsReader(env)).current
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
