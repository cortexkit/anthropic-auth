import type { AccountSettingsReaderInput } from './accounts.ts'
import type { NativeQuotaPolicyLimit } from './native-account-runtime.ts'

/**
 * Per-account model allow-list (`account_model_allowlist`). An account with no
 * entry serves every model; an account with an entry serves only the models
 * its patterns match. A pattern is an exact model id or ends in `*` to match a
 * prefix. Matching ignores case and the `[1m]` context-window qualifier.
 */
export type AccountModelAllowlist = Readonly<Record<string, readonly string[]>>

function normalizedModelId(modelId: string): string {
  const id = modelId.trim().toLowerCase()
  return id.endsWith('[1m]') ? id.slice(0, -4) : id
}

function patternMatches(pattern: string, modelId: string): boolean {
  const lowered = pattern.trim().toLowerCase()
  if (lowered.endsWith('*')) return modelId.startsWith(lowered.slice(0, -1))
  return modelId === lowered
}

/** The account's patterns, or undefined when the account has no entry. */
export function accountModelPatterns(
  storage: AccountSettingsReaderInput | null | undefined,
  accountId: string,
): readonly string[] | undefined {
  const allowlist = storage?.modelAllowlist
  if (!allowlist || !Object.hasOwn(allowlist, accountId)) return undefined
  const patterns = allowlist[accountId]
  return Array.isArray(patterns) ? patterns : undefined
}

/** True when the account may serve this model. A request without a model id is never restricted. */
export function accountServesModel(
  storage: AccountSettingsReaderInput | null | undefined,
  accountId: string,
  modelId: string | undefined,
): boolean {
  const patterns = accountModelPatterns(storage, accountId)
  if (!patterns || modelId === undefined) return true
  const id = normalizedModelId(modelId)
  return patterns.some((pattern) => patternMatches(pattern, id))
}

/** The `model-allowlist` limit when any listed account cannot serve this model, so a refusal can name the setting. */
export function modelAllowlistLimits(
  storage: AccountSettingsReaderInput | null | undefined,
  accountIds: readonly string[],
  modelId: string | undefined,
): NativeQuotaPolicyLimit[] {
  return accountIds.some((id) => !accountServesModel(storage, id, modelId))
    ? ['model-allowlist']
    : []
}
