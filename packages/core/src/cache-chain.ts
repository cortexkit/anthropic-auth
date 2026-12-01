import type { ReportRoutingInput } from '@cortexkit/common-auth/routing-accessor'
import type { MessageThreadCreateReason } from './message-threads.ts'

// Older routing readers drop all cache facts when they see an unknown field.
export const CACHE_CHAIN_PUBLISHED = false

type BillingReport = Extract<ReportRoutingInput, { kind: 'billing' }>
type ReportChain = NonNullable<NonNullable<BillingReport['cache']>['chain']>
type CheckReportChain<T extends ReportChain> = T

type CreateChainReason =
  | 'first'
  | 'expired'
  | 'account_changed'
  | 'request_changed'
  | 'history_changed'
  | 'not_chained'

export type CacheChain = CheckReportChain<
  | { continued: true; reason?: never }
  | { continued: false; reason: CreateChainReason | 'rejected' }
>

function createChainReason(
  reason: MessageThreadCreateReason,
): CreateChainReason {
  switch (reason) {
    case 'no_anchor':
    case 'clock_rollback':
      return 'first'
    case 'expired':
      return 'expired'
    case 'identity_changed':
      return 'account_changed'
    case 'fixed_changed':
    case 'ttl_order':
      return 'request_changed'
    case 'reply_invalid':
    case 'reply_changed':
    case 'prefix_changed':
    case 'assistant_missing':
    case 'extra_assistant':
    case 'too_few_messages':
      return 'history_changed'
    case 'stateless':
      return 'not_chained'
    default: {
      const unhandled: never = reason
      throw new Error(`Unknown message thread create reason: ${unhandled}`)
    }
  }
}

/** Describe the initial body; recovery sends supply their own chain. */
export function messageThreadCacheChain(prepared: {
  createReason: MessageThreadCreateReason | undefined
}): CacheChain {
  return prepared.createReason === undefined
    ? { continued: true }
    : { continued: false, reason: createChainReason(prepared.createReason) }
}
