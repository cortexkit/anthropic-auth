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

/**
 * A failed send whose reason says the history, request or account moved
 * must keep saying so on its retry. Reasons that read as `first` or
 * `not_chained` already describe a retry that finds no anchor.
 */
export function chainReasonOutlivesFailedSend(
  reason: MessageThreadCreateReason,
): boolean {
  const chain = createChainReason(reason)
  return chain !== 'first' && chain !== 'not_chained'
}

/**
 * Describe the initial body; recovery sends supply their own chain.
 * `chainReason`, when present, is the create reason measured against the
 * last accepted request, which can differ from `createReason` after a failed
 * send consumed the anchor.
 */
export function messageThreadCacheChain(prepared: {
  createReason: MessageThreadCreateReason | undefined
  chainReason?: MessageThreadCreateReason | undefined
}): CacheChain {
  if (prepared.createReason === undefined) return { continued: true }
  return {
    continued: false,
    reason: createChainReason(prepared.chainReason ?? prepared.createReason),
  }
}
