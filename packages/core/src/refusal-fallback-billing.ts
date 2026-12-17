import { reportRouting } from '@cortexkit/common-auth/routing-accessor'
import type {
  AnthropicBillingReport,
  AnthropicBillingRequest,
} from './billing.ts'
import type { CacheChain } from './cache-chain.ts'
import { normalizeAnthropicModelId } from './model-capabilities.ts'

type Fallback = NonNullable<AnthropicBillingReport['fallback']>
type ReportContext = { hostRequestId: string; requestedModel: string }

export function refusalFallbackCacheChain(
  origin:
    | Pick<AnthropicBillingRequest, 'chargeBasis' | 'cacheChain'>
    | undefined,
  rewrite?: 'request_changed' | 'not_chained',
): CacheChain | undefined {
  if (!origin?.cacheChain || origin.chargeBasis === 'metered_api')
    return undefined
  return rewrite ? { continued: false, reason: rewrite } : origin.cacheChain
}

export function createRefusalBillingFacts(
  refusalOnly = false,
  routedAnswer?: () => Fallback | undefined,
) {
  const { promise, resolve } = Promise.withResolvers<Fallback | undefined>()
  return { promise, refusalOnly, resolve, routedAnswer }
}

export function reportClientFallbackAttempt(
  sessionId: string,
  requestId: string,
  cause: 'refused_here' | 'round',
) {
  reportRouting({
    sessionId,
    kind: 'fallback_attempt',
    requestId,
    by: 'client',
    cause,
  })
}

export function clientRefusalBilling(
  context: ReportContext,
  category: string | undefined,
): Fallback {
  return {
    ...context,
    role: 'refused',
    by: 'client',
    ...(category && { category }),
  }
}

export function clientRetryBilling(
  context: ReportContext,
  sentModel: string,
  category: string | undefined,
  credited: boolean,
) {
  return {
    ...context,
    answerModel: normalizeAnthropicModelId(sentModel),
    role: 'answer' as const,
    by: 'client' as const,
    ...(category && { category }),
    cause: 'refused_here' as const,
    credited,
  }
}
