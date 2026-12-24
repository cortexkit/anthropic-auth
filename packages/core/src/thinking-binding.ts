import type { AccountStorage } from './accounts.ts'
import { resolveClaudeModelCapabilities } from './model-capabilities.ts'

export const THINKING_BINDING_CONTROLS_BETA =
  'thinking-binding-controls-2026-08-01'

export type ThinkingPrefixMismatchBehavior =
  'account-default' | 'error' | 'drop_block'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function getThinkingPrefixMismatchBehavior(
  storage: Pick<AccountStorage, 'thinkingBinding'> | null | undefined,
): ThinkingPrefixMismatchBehavior {
  const behavior = storage?.thinkingBinding?.prefixMismatchBehavior
  return behavior === 'error' || behavior === 'drop_block'
    ? behavior
    : 'account-default'
}

/**
 * Set `thinking.block_binding` on every adaptive request that a setting or the
 * model's own rule asks for it, whether or not the history replays thinking.
 * `thinking` must stay the same for a message thread to continue, so a field
 * that appeared with the first thinking block would end the thread there and
 * upload the whole history again. Anthropic accepts the field on requests
 * without thinking blocks (checked live in December 2026).
 */
export function applyThinkingBindingControls(
  body: Record<string, unknown>,
  behavior: ThinkingPrefixMismatchBehavior = 'account-default',
) {
  const model = resolveClaudeModelCapabilities(body.model)
  if (!model?.thinkingBindingControls) return false
  const resolvedBehavior =
    behavior === 'account-default'
      ? model.defaultPrefixMismatchBehavior
      : behavior
  if (!resolvedBehavior) return false
  // block_binding is only defined for adaptive thinking. In particular,
  // Sonnet 5.5's between_tools mode rejects this field with HTTP 400.
  if (!isRecord(body.thinking) || body.thinking.type !== 'adaptive')
    return false

  body.thinking.block_binding = {
    prefix_mismatch_behavior: resolvedBehavior,
  }
  return true
}

export function hasThinkingBindingControls(body: Record<string, unknown>) {
  if (!isRecord(body.thinking)) return false
  if (!isRecord(body.thinking.block_binding)) return false
  const behavior = body.thinking.block_binding.prefix_mismatch_behavior
  return behavior === 'error' || behavior === 'drop_block'
}
