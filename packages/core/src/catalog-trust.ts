import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { logger } from './logger.ts'
import { readBoundedText } from './model-facts.ts'

/**
 * Answers one question before a model send: may this program still use the
 * model catalog it was launched with? CortexKit's Model Catalog publishes the
 * answer in a small file; its launcher passes the file's path and the trust
 * id the launch's model facts were read under.
 *
 * Send paths don't call this directly. They use requireCatalogTrust in
 * catalog-trust-guard.ts, so this reader can be replaced on its own.
 */
export type CatalogTrustResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly reason: 'withdrawn' | 'unchecked'
      readonly message: string
    }

export const CATALOG_WITHDRAWN_MESSAGE =
  'This model list is no longer trusted. Start a new turn after CortexKit restarts the program.'
export const CATALOG_UNCHECKED_MESSAGE =
  "The model list can't be checked right now, so no request was sent."

const FORMAT = 'cortexkit-catalog-trust/v1'
const REUSE_MS = 1_000
/** Windows can refuse a read while the file is being replaced. */
const RETRY_MS = 100
const RETRY_STEP_MS = 20

const OK: CatalogTrustResult = { ok: true }
const WITHDRAWN: CatalogTrustResult = {
  ok: false,
  reason: 'withdrawn',
  message: CATALOG_WITHDRAWN_MESSAGE,
}
const UNCHECKED: CatalogTrustResult = {
  ok: false,
  reason: 'unchecked',
  message: CATALOG_UNCHECKED_MESSAGE,
}

type TrustState = 'verified' | 'withdrawn' | 'first_release_pending'
type TrustFile = { state: TrustState | 'unchecked'; id?: string }

export type CatalogTrustOptions = {
  env?: NodeJS.ProcessEnv
  /** Milliseconds from a clock that never goes back. */
  now?: () => number
  readText?: (path: string) => Promise<string | undefined>
  sleep?: (ms: number) => Promise<unknown>
}

function parseTrustFile(text: string): TrustFile {
  const value: unknown = JSON.parse(text)
  const file = (
    value !== null && typeof value === 'object' ? value : {}
  ) as Record<string, unknown>
  if (file.format !== FORMAT) return { state: 'unchecked' }
  // A withdrawal stops every program, so it needs no usable id.
  if (file.state === 'withdrawn') return { state: 'withdrawn' }
  if (
    (file.state === 'verified' || file.state === 'first_release_pending') &&
    typeof file.id === 'string' &&
    file.id
  )
    return { state: file.state, id: file.id }
  return { state: 'unchecked' }
}

function decide(file: TrustFile, launchId: string | undefined) {
  if (file.state === 'withdrawn') return WITHDRAWN
  // A program launched without an id uses no catalog facts, so only a
  // withdrawal stops it.
  if (launchId === undefined) return OK
  if (file.state === 'unchecked') return UNCHECKED
  return file.id === launchId ? OK : WITHDRAWN
}

export function createCatalogTrustReader(options: CatalogTrustOptions = {}) {
  const env = options.env ?? process.env
  const path = env.CORTEXKIT_MODEL_FACTS_TRUST || undefined
  const launchId = env.CORTEXKIT_MODEL_FACTS_TRUST_ID || undefined
  const now = options.now ?? (() => performance.now())
  const readText = options.readText ?? readBoundedText
  const sleep = options.sleep ?? ((ms: number) => delay(ms))

  async function readFile(): Promise<TrustFile> {
    if (!path || !isAbsolute(path)) return { state: 'unchecked' }
    const deadline = now() + RETRY_MS
    for (;;) {
      try {
        const text = await readText(path)
        if (text !== undefined) return parseTrustFile(text)
      } catch {
        // The path, read error and parse error can all contain private data.
      }
      if (now() >= deadline) return { state: 'unchecked' }
      await sleep(RETRY_STEP_MS)
    }
  }

  let last: { at: number; result: CatalogTrustResult } | undefined
  let reading: Promise<CatalogTrustResult> | undefined
  let logged: string | undefined

  async function refresh() {
    const at = now()
    const file = await readFile()
    const result = decide(file, launchId)
    last = { at, result }
    const observed = `${file.state} ${result.ok}`
    if (observed !== logged) {
      logged = observed
      logger[result.ok ? 'info' : 'warn'](
        'catalog-trust',
        'model catalog trust changed',
        { state: file.state, sends: result.ok ? 'allowed' : 'refused' },
      )
    }
    return result
  }

  return {
    path,
    launchId,
    async check(): Promise<CatalogTrustResult> {
      if (path === undefined && launchId === undefined) return OK
      if (last && now() - last.at <= REUSE_MS) return last.result
      reading ??= refresh().finally(() => {
        reading = undefined
      })
      return reading
    },
  }
}

let reader: ReturnType<typeof createCatalogTrustReader> | undefined

/** Reads the launch's variables. Each host calls this once as its plugin starts. */
export function startCatalogTrust(options?: CatalogTrustOptions): void {
  const next = createCatalogTrustReader(options)
  // OpenCode starts the plugin once per project. The starts share one reader,
  // so they also share its last read and its log line.
  if (
    !options &&
    reader?.path === next.path &&
    reader?.launchId === next.launchId
  )
    return
  reader = next
}

export function checkCatalogTrust(): Promise<CatalogTrustResult> {
  reader ??= createCatalogTrustReader()
  return reader.check()
}
