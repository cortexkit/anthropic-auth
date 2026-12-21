import { AsyncLocalStorage } from 'node:async_hooks'
import { checkCatalogTrust } from './catalog-trust.ts'

/**
 * A model send was refused locally because the model catalog this program was
 * launched with was withdrawn, or can't be checked. Nothing was sent, and
 * neither a retry nor another account can help. The message is fixed text.
 */
export class CatalogTrustRefusal extends Error {
  readonly kind = 'catalog-trust'

  constructor(
    readonly reason: 'withdrawn' | 'unchecked',
    message: string,
  ) {
    super(message)
    this.name = 'CatalogTrustRefusal'
  }
}

const requests = new AsyncLocalStorage<{ refusal?: CatalogTrustRefusal }>()

/**
 * Throws CatalogTrustRefusal unless a model request may be sent now. Every
 * plugin-owned model send awaits this as its last wait before the wire.
 */
export async function requireCatalogTrust(): Promise<void> {
  const trust = await checkCatalogTrust()
  if (trust.ok) return
  const refusal = new CatalogTrustRefusal(trust.reason, trust.message)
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
