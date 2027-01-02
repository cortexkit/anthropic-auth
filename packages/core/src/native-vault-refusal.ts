import { quotaSnapshotHasStandardWindows } from './accounts.ts'
import {
  type NativeAccountPolicy,
  type NativeQuotaPolicyLimit,
  nativeAccountPolicy,
} from './native-account-runtime.ts'
import {
  type NativeAccountSnapshot,
  nativeAccountCanServe,
} from './native-account-view.ts'
import { NativeVaultNoAccountError } from './native-vault-admission.ts'
import { NativeCustodyError } from './native-custody.ts'
import { describeUsedUpAccounts } from './quota-refusal.ts'
import {
  createExhaustedNoRouteResponse,
  createStickyNoRouteResponse,
  type StickyQuotaBlocker,
  stickyRouteCandidateWeight,
  stickyRouteFamilyForModel,
} from './sticky-routing.ts'
import { unreadUsage } from './unread-logins.ts'

/** Explain why none of the vault accounts can serve. */
export function createNativeVaultNoRouteResponse(input: {
  snapshot: NativeAccountSnapshot
  modelId?: string
  policies?: ReadonlyMap<string, NativeAccountPolicy>
  providerBlockers?: readonly Pick<
    StickyQuotaBlocker,
    'resetAt' | 'limitName' | 'provedBy'
  >[]
  /** Accounts whose provider limit is used up, whatever floor the user set. */
  exhaustedIds?: ReadonlySet<string>
  /** Use the provider-exhaustion response when the caller has ruled out every route. */
  fallbackToProviderExhaustion?: boolean
  /** This request tried a login whose computer did not answer. */
  homeAway?: boolean
  sticky?: boolean
  sessionId?: string | null
  waitForReset?: boolean
}): Response {
  const { snapshot, modelId } = input
  // Refusals by Claude alone keep naming the reset that they came with.
  const unread =
    !input.providerBlockers?.length ||
    input.providerBlockers.some(
      ({ provedBy }) => provedBy && provedBy !== 'refusal',
    )
      ? unreadUsage(snapshot, input.exhaustedIds ?? new Set(), modelId)
      : undefined
  const accounts = snapshot.accounts.filter(
    (account) => account.type === 'oauth',
  )
  const needsSignIn = accounts.some(
    (account) => account.enabled && account.state === 'needs_reauth',
  )
  // Keep the existing reset explanation when another login is proved used up.
  if (
    input.homeAway &&
    !input.providerBlockers?.some(({ resetAt }) => resetAt !== undefined)
  )
    throw new NativeCustodyError('home-away')
  if (needsSignIn && !input.homeAway)
    throw new NativeVaultNoAccountError(
      describeUsedUpAccounts(input.providerBlockers ?? [], !!unread),
      true,
    )
  const active = accounts.filter(nativeAccountCanServe)
  const limits = new Set<NativeQuotaPolicyLimit>()
  for (const account of active) {
    const policy =
      input.policies?.get(account.id) ??
      nativeAccountPolicy(account, snapshot, modelId)
    // A login that is proven used up and has no complete reading is refused
    // for that limit, whose reset is known, and not for the unknown rest.
    if (
      input.exhaustedIds?.has(account.id) &&
      !quotaSnapshotHasStandardWindows(account.quota)
    )
      continue
    for (const limit of policy.quotaPolicyLimits ?? []) limits.add(limit)
    if (input.sticky && !input.exhaustedIds?.has(account.id)) {
      // New sticky placements need quota above the floor; a retained pin may
      // still serve at equality. Ask the router's weighting policy, not a copy.
      stickyRouteCandidateWeight({
        candidate: {
          accountId: account.id,
          order: 0,
          quota: account.quota ?? { kind: 'unknown' },
        },
        family: stickyRouteFamilyForModel(modelId),
        modelId,
        storage: snapshot.policyStorage,
        onPolicyBlock: (limit) => limits.add(limit),
      })
    }
  }
  const providerLimitNames = input.providerBlockers?.map(
    (blocker) => blocker.limitName,
  )
  if (!limits.size) {
    if (input.fallbackToProviderExhaustion && input.providerBlockers?.length)
      return createExhaustedNoRouteResponse({
        exhausted: input.providerBlockers,
        providerLimitNames,
        storage: snapshot.policyStorage,
        sessionId: input.sessionId,
        unread,
        // Only a pool whose every account is proven used up has a time to wait for.
        waitForReset:
          input.waitForReset &&
          input.providerBlockers.length >= active.length &&
          input.providerBlockers.every((blocker) => blocker.provedBy),
      })
    throw new NativeVaultNoAccountError()
  }
  return createStickyNoRouteResponse({
    routeQuotas: active.flatMap((account) =>
      account.quota ? [account.quota] : [],
    ),
    modelId,
    routeIdentities: active
      .filter((account) => account.quota)
      .map((account) => account.accountIdentity),
    routeAccountIds: active
      .filter((account) => account.quota)
      .map((account) => account.id),
    storage: snapshot.policyStorage,
    sessionId: input.sessionId,
    vaultPolicyLimits: [...limits],
    unread,
    providerLimitNames,
    waitForReset:
      input.waitForReset && active.every((account) => account.quota),
  })
}

type QuotaPolicyBody = {
  type: 'error'
  error: { type: 'rate_limit_error' | 'FAILED_PRECONDITION'; message: string }
}

/** OpenCode 2 selection refuses before sending; its chooser cannot return a Response. */
export class NativeVaultQuotaPolicyError extends Error {
  readonly kind = 'quota-policy'
  readonly status: number
  readonly headers: Headers
  readonly retryAfter: number

  private constructor(
    readonly response: Response,
    readonly body: QuotaPolicyBody,
  ) {
    super(body.error.message)
    this.name = 'NativeVaultQuotaPolicyError'
    this.status = response.status
    this.headers = new Headers(response.headers)
    this.retryAfter = Number(this.headers.get('retry-after'))
  }

  static async fromResponse(
    response: Response,
  ): Promise<NativeVaultQuotaPolicyError> {
    return new NativeVaultQuotaPolicyError(
      response,
      (await response.clone().json()) as QuotaPolicyBody,
    )
  }
}
