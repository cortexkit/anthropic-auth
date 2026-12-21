import { AsyncLocalStorage } from 'node:async_hooks'
import {
  CatalogTrustRefusal,
  createCatalogTrustCheck,
} from './catalog-trust.ts'
import { logger } from './logger.ts'

export { CatalogTrustRefusal } from './catalog-trust.ts'

let trust: ReturnType<typeof createCatalogTrustCheck> | undefined
let logged: string | undefined

/**
 * Creates the process's one catalog check from the launch environment. Every
 * host calls this as its plugin starts; later calls keep the first check, and
 * all send paths share it. Tests pass options to replace it.
 */
export function startCatalogTrust(
  options?: Parameters<typeof createCatalogTrustCheck>[0],
): void {
  if (trust && !options) return
  trust = createCatalogTrustCheck(options)
  logged = undefined
}

const requests = new AsyncLocalStorage<{ refusal?: CatalogTrustRefusal }>()

/**
 * Throws CatalogTrustRefusal unless a model request may be sent now. Every
 * plugin-owned model send awaits this as its last wait before the wire.
 */
export async function requireCatalogTrust(): Promise<void> {
  trust ??= createCatalogTrustCheck()
  if (!trust.enabled) return
  const result = await trust.check()
  const observed = result.ok ? 'allowed' : result.reason
  if (observed !== logged) {
    logged = observed
    logger[result.ok ? 'info' : 'warn'](
      'catalog-trust',
      'model catalog trust changed',
      result.ok
        ? { sends: 'allowed' }
        : { sends: 'refused', reason: result.reason },
    )
  }
  if (result.ok) return
  const refusal = new CatalogTrustRefusal(result.reason)
  const request = requests.getStore()
  if (request) request.refusal = refusal
  throw refusal
}

/**
 * Runs one host request and makes a refusal inside it the request's result.
 * Account fallback, retry and stream code between the send and the host can
 * catch an error, relabel it as a network failure the host retries, or answer
 * with an earlier provider error. None of those may hide the refusal.
 */
export async function withCatalogTrustRefusal<T>(
  work: () => Promise<T>,
): Promise<T> {
  const request: { refusal?: CatalogTrustRefusal } = {}
  let result: T
  try {
    result = await requests.run(request, work)
  } catch (error) {
    throw request.refusal ?? error
  }
  if (request.refusal && result instanceof Response && !result.ok) {
    void result.body?.cancel().catch(() => {})
    throw request.refusal
  }
  return result
}

/** The final 400 for hosts that expect a response instead of an error. */
export function catalogTrustRefusalResponse(
  refusal: CatalogTrustRefusal,
): Response {
  return Response.json(
    {
      type: 'error',
      error: { type: 'invalid_request_error', message: refusal.message },
    },
    { status: 400 },
  )
}
