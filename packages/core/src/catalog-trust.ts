import { readFile as readText } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * Tells whether a program may still use the model catalog it was launched
 * with. CortexKit's Model Catalog publishes that in a small file; the
 * launcher passes the file's path and the trust id its model facts had.
 *
 * This is the same API and behaviour as `@cortexkit/common-auth/catalog-trust`,
 * which replaces this file once Core depends on a release that has it. Only
 * catalog-trust-guard.ts imports it, so nothing else changes then.
 */
type CatalogTrustReason = 'withdrawn' | 'changed' | 'unchecked'

export type CatalogTrustResult =
  { ok: true } | { ok: false; reason: CatalogTrustReason; message: string }

export const CATALOG_TRUST_REFUSED_MESSAGE =
  'The model list this agent was started with is no longer trusted, so nothing was sent. Start the agent again to use the current list.'
export const CATALOG_TRUST_UNCHECKED_MESSAGE =
  "The model list for this agent can't be checked, so nothing was sent."

function refusalMessage(reason: CatalogTrustReason) {
  return reason === 'unchecked'
    ? CATALOG_TRUST_UNCHECKED_MESSAGE
    : CATALOG_TRUST_REFUSED_MESSAGE
}

/** A model send refused before anything was sent. Its message is fixed text. */
export class CatalogTrustRefusal extends Error {
  override readonly name = 'CatalogTrustRefusal'

  constructor(readonly reason: CatalogTrustReason) {
    super(refusalMessage(reason))
  }
}

type TrustFile = {
  state: 'verified' | 'first_release_pending' | 'withdrawn'
  id: string
}

function parseTrustFile(text: string): TrustFile | undefined {
  const file = JSON.parse(text) as Record<string, unknown> | null
  if (
    file?.format !== 'cortexkit-catalog-trust/v1' ||
    (file.state !== 'verified' &&
      file.state !== 'first_release_pending' &&
      file.state !== 'withdrawn') ||
    typeof file.id !== 'string' ||
    !file.id
  )
    return undefined
  return { state: file.state, id: file.id }
}

/** The environment is read once, here. Without a path there is no check. */
export function createCatalogTrustCheck(options?: {
  env?: Record<string, string | undefined>
  readFile?: (path: string) => Promise<string>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}): { enabled: boolean; check(): Promise<CatalogTrustResult> } {
  const env = options?.env ?? process.env
  const path = env.CORTEXKIT_MODEL_FACTS_TRUST
  const launchId = env.CORTEXKIT_MODEL_FACTS_TRUST_ID
  if (!path?.trim())
    return { enabled: false, check: async () => ({ ok: true }) }

  const readFile =
    options?.readFile ?? ((path: string) => readText(path, 'utf8'))
  const now = options?.now ?? (() => performance.now())
  const sleep = options?.sleep ?? ((ms: number) => delay(ms))
  let cached: { trust: TrustFile; readAt: number } | undefined
  let inFlight: Promise<TrustFile | undefined> | undefined
  // A withdrawal holds until a readable file says otherwise, so deleting or
  // damaging the file can't undo it.
  let withdrawn = false

  async function readOnce(path: string) {
    try {
      return parseTrustFile(await readFile(path))
    } catch {
      return undefined
    }
  }

  async function refresh(path: string) {
    let trust = await readOnce(path)
    if (!trust && launchId) {
      // Windows can refuse a read while the file is being replaced.
      await sleep(100)
      trust = await readOnce(path)
    }
    if (trust) withdrawn = trust.state === 'withdrawn'
    cached = trust && { trust, readAt: now() }
    return trust
  }

  return {
    enabled: true,
    async check() {
      let trust =
        cached && now() - cached.readAt < 1_000 ? cached.trust : undefined
      if (!trust) {
        inFlight ??= refresh(path).finally(() => {
          inFlight = undefined
        })
        trust = await inFlight
      }
      let reason: CatalogTrustReason | undefined
      if (withdrawn) reason = 'withdrawn'
      // A launch without an id uses no catalog data, so an unreadable file
      // doesn't stop it.
      else if (!trust) reason = launchId ? 'unchecked' : undefined
      // A computer without a catalog gives launches no id. An id seen there is
      // from another catalog, even if it matches.
      else if (
        launchId &&
        (trust.state !== 'verified' || launchId !== trust.id)
      )
        reason = 'changed'
      return reason
        ? { ok: false, reason, message: refusalMessage(reason) }
        : { ok: true }
    },
  }
}
