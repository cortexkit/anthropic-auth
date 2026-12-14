import { types as utilTypes } from 'node:util'
import { NativeCustodyError } from './native-custody.ts'
import {
  createNativeLocalRuntimeReaders,
  type NativeLocalExternalPolicy,
} from './native-local-runtime-readers.ts'
import type { NativeLockEvent } from './native-lock-observer.ts'
import { nativeQuotaCodec } from './native-quota-codec.ts'
import {
  createNativeRefreshCoordinator,
  type NativeRefreshCoordinatorOptions,
  type NativeRefreshObservation,
  type NativeRefreshRequest,
  type NativeRefreshResult,
  type NativeRefreshSubject,
} from './native-refresh-coordinator.ts'
import {
  classifyNativeLocalFailure,
  type NativeLocalFailureAttribution,
  type NativeLocalFailurePolicy,
  NativeRuntimeError,
  type NativeRuntimeWriteHooks,
  publishNativeLocalCredentialValidation,
  publishNativeLocalFirstIdentity,
  publishNativeLocalRefreshFailure,
} from './native-runtime.ts'
import {
  assertHostAuthorityStable,
  isVaultHosted,
} from './native-vault-host.ts'
import {
  NativeAuthorityError,
  requireNativePoolAuthority,
} from './pool-authority.ts'
import type { NativePoolPaths } from './pool-paths.ts'

/** A failure that can be recorded for a single credential. */
export type NativeLocalAttributedFailure = Exclude<
  NativeLocalFailureAttribution,
  { kind: 'none' }
>

/**
 * Everything the failure policy may use. Both values are frozen copies taken
 * from the coordinator's report before any lock wait. They describe the
 * credential version the failed operation used, not the pool row or runtime
 * entry as they are now.
 */
export interface NativeLocalFailurePolicyInput {
  readonly observation: NativeRefreshObservation
  readonly attribution: NativeLocalAttributedFailure
}

export interface NativeLocalCredentialServiceOptions {
  /** Storage resolved by resolveNativePoolPaths. The service keeps its own copy. */
  readonly paths: NativePoolPaths
  /** Recheck host custody for this observation. Already consumed successors may finish their durable reconciliation; unconsumed work must still have local authority. */
  readonly publicationGuard: (
    observation: NativeRefreshObservation,
  ) => Promise<boolean>
  /**
   * Decide without I/O whether local OAuth mode, the account and its quota
   * allow the operation. Credential-validation evidence is checked separately.
   */
  readonly externalPolicy: (
    subject: NativeRefreshSubject,
  ) => NativeLocalExternalPolicy
  /**
   * Choose when a recorded failure was observed and when its credential may
   * be retried. The service calls this once per attributable failure report,
   * including each failed attempt of the coordinator's bounded retry loop.
   *
   * The coordinator reads the stored retry deadline again before each further
   * attempt. A nextRetryAt later than the current clock therefore stops that
   * loop: the next attempt is refused as 'refresh-backoff' and the result no
   * longer carries the provider failure. Return nextRetryAt equal to checkedAt
   * to record the failure without delaying the coordinator's own retries.
   * For account-validation failures, omitting nextRetryAt uses the durable
   * validation schedule rather than the token-exchange retry policy.
   * The service never adds retries or a retry schedule of its own, and it does
   * not treat an attempt number as proof that the failure is final.
   */
  readonly failurePolicy: (
    input: NativeLocalFailurePolicyInput,
  ) => NativeLocalFailurePolicy
  /** Clock for expiry, stored retry deadlines and pool writes; defaults to Date.now. */
  readonly now?: () => number
  /** Token-exchange function; defaults to the Claude OAuth refresh endpoint. */
  readonly refreshToken?: NativeRefreshCoordinatorOptions['refreshToken']
  /** Account lookup for new access; defaults to the Claude Code identity lookup. */
  readonly resolveIdentity?: NativeRefreshCoordinatorOptions['resolveIdentity']
  readonly onRotated?: NativeRefreshCoordinatorOptions['onRotated']
  readonly onLockEvent?: (event: NativeLockEvent) => void
}

/**
 * Hosts receive an access token only after its Claude account has been checked.
 * That check can be reused while the refresh token, access token, expiry and
 * stored refresh timestamp have not changed.
 */
export interface NativeLocalCredentialService {
  authorize(request: NativeRefreshRequest): Promise<NativeRefreshResult>
}

const optionKeys = [
  'paths',
  'publicationGuard',
  'externalPolicy',
  'failurePolicy',
  'now',
  'refreshToken',
  'resolveIdentity',
  'onRotated',
  'onLockEvent',
] as const
const pathKeys = [
  'legacyConfig',
  'legacyState',
  'config',
  'state',
  'runtime',
  'journal',
  'roster',
  'storageId',
] as const
const policyKeys = ['checkedAt', 'nextRetryAt', 'retryCount'] as const

function invalidOption(key: string): TypeError {
  return new TypeError(
    `Native local credential service option ${key} is invalid`,
  )
}

function plainDescriptors(
  value: unknown,
  allowed: readonly string[],
): Record<string, PropertyDescriptor> | undefined {
  if (
    value === null ||
    typeof value !== 'object' ||
    utilTypes.isProxy(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  )
    return undefined
  const descriptors = Object.getOwnPropertyDescriptors(value)
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = descriptors[key as string]
    // Getters would run caller code each time the value is read, so a later
    // read could return a different callback or path than the one checked.
    if (
      typeof key !== 'string' ||
      !allowed.includes(key) ||
      !descriptor ||
      !Object.hasOwn(descriptor, 'value')
    )
      return undefined
  }
  return descriptors
}

function requiredFunction<T>(
  descriptors: Record<string, PropertyDescriptor>,
  key: string,
): T {
  const value = descriptors[key]?.value
  if (typeof value !== 'function') throw invalidOption(key)
  return value as T
}

function optionalFunction<T>(
  descriptors: Record<string, PropertyDescriptor>,
  key: string,
): T | undefined {
  const value = descriptors[key]?.value
  if (value === undefined) return undefined
  if (typeof value !== 'function') throw invalidOption(key)
  return value as T
}

function capturePaths(value: unknown): NativePoolPaths {
  const descriptors = plainDescriptors(value, pathKeys)
  if (!descriptors) throw invalidOption('paths')
  const copy: Record<string, string> = {}
  for (const key of pathKeys) {
    const item = descriptors[key]?.value
    if (typeof item !== 'string' || item.length === 0)
      throw invalidOption('paths')
    copy[key] = item
  }
  return Object.freeze(copy as unknown as NativePoolPaths)
}

function frozenCopy<T>(value: T): T {
  const copy = structuredClone(value)
  const freeze = (item: unknown) => {
    if (item === null || typeof item !== 'object') return
    for (const child of Object.values(item)) freeze(child)
    Object.freeze(item)
  }
  freeze(copy)
  return copy
}

// The publisher checks the numeric values. This copy only makes sure that the
// values it checks are the values it writes, without getters or extra fields.
function capturePolicy(value: unknown): NativeLocalFailurePolicy {
  const descriptors = plainDescriptors(value, policyKeys)
  if (!descriptors || !Object.hasOwn(descriptors, 'checkedAt'))
    throw new TypeError('Native local failure policy result is invalid')
  const field = (key: (typeof policyKeys)[number]) =>
    descriptors[key]?.value as number | undefined
  const nextRetryAt = field('nextRetryAt')
  const retryCount = field('retryCount')
  return Object.freeze({
    checkedAt: field('checkedAt') as number,
    ...(nextRetryAt !== undefined ? { nextRetryAt } : {}),
    ...(retryCount !== undefined ? { retryCount } : {}),
  })
}

/**
 * Authorize local OAuth only after offline migration commits the pool as the
 * credential authority. Creating this service neither imports credentials nor
 * completes migration. Authority is checked before the coordinator starts and
 * again before any access token is returned. The coordinator owns exchange,
 * account lookup, bounded retries and the final validation check; it refuses
 * API-key rows.
 *
 * Successful account checks record validation for the exact credential version.
 * An existing runtime entry with no account UUID loses its unproven metadata,
 * but keeps the clear timestamps that prevent older errors from returning.
 * Known-account entries keep their metadata; a missing entry can be created
 * only when the observation captured that absence before the provider call.
 * Attributed failures record their credential version and caller retry policy.
 * Writers recheck credential versions, bindings and clear timestamps under
 * pool/runtime locks. A write fault prevents credentials from being returned,
 * but cannot undo a token exchange or file replacement already committed.
 */
export function createNativeLocalCredentialService(
  options: NativeLocalCredentialServiceOptions,
): NativeLocalCredentialService {
  const descriptors = plainDescriptors(options, optionKeys)
  if (!descriptors)
    throw new TypeError('Native local credential service options are invalid')
  const paths = capturePaths(descriptors.paths?.value)
  const publicationGuard = requiredFunction<
    NativeLocalCredentialServiceOptions['publicationGuard']
  >(descriptors, 'publicationGuard')
  const externalPolicy = requiredFunction<
    NativeLocalCredentialServiceOptions['externalPolicy']
  >(descriptors, 'externalPolicy')
  const failurePolicy = requiredFunction<
    NativeLocalCredentialServiceOptions['failurePolicy']
  >(descriptors, 'failurePolicy')
  const onLockEvent = optionalFunction<
    NonNullable<NativeLocalCredentialServiceOptions['onLockEvent']>
  >(descriptors, 'onLockEvent')
  const now = optionalFunction<() => number>(descriptors, 'now')
  const refreshToken = optionalFunction<
    NativeLocalCredentialServiceOptions['refreshToken']
  >(descriptors, 'refreshToken')
  const resolveIdentity = optionalFunction<
    NativeLocalCredentialServiceOptions['resolveIdentity']
  >(descriptors, 'resolveIdentity')
  const onRotated = optionalFunction<
    NativeLocalCredentialServiceOptions['onRotated']
  >(descriptors, 'onRotated')

  async function publish(
    event: NativeRefreshObservation,
    operation: (
      hooks: Pick<NativeRuntimeWriteHooks, 'beforePublish' | 'onLockEvent'>,
    ) => Promise<unknown>,
  ) {
    if ((await publicationGuard(event)) !== true) return
    const hooks = {
      onLockEvent,
      beforePublish: async () => {
        if ((await publicationGuard(event)) !== true)
          throw new NativeRuntimeError('publication-refused')
      },
    }
    try {
      await operation(hooks)
    } catch (error) {
      // Losing host authority drops the observation, not an account failure.
      if (
        error instanceof NativeRuntimeError &&
        error.code === 'publication-refused' &&
        (await publicationGuard(event)) !== true
      )
        return
      throw error
    }
  }

  async function reconcile(observation: NativeRefreshObservation) {
    // This result identifies the account and credential version to update.
    // A later storage read may already refer to a replacement credential.
    // Writers verify the captured version, account binding and error-clear
    // timestamps while holding the account and runtime locks.
    const event = frozenCopy(observation)
    if (
      (event.status === 'persisted' ||
        event.status === 'validation-observed') &&
      event.bootstrap === 'resolved'
    ) {
      const predecessor = event.context?.runtimeBinding
      await publish(event, (hooks) =>
        predecessor && predecessor.identity === undefined
          ? publishNativeLocalFirstIdentity(paths, event, hooks)
          : publishNativeLocalCredentialValidation(paths, event, hooks),
      )
      return
    }
    if (event.status !== 'failed' && event.status !== 'persisted') return
    const attribution = classifyNativeLocalFailure(event)
    if (attribution.kind === 'none') return
    const policy = capturePolicy(
      failurePolicy(
        Object.freeze({
          observation: event,
          attribution: frozenCopy(attribution),
        }),
      ),
    )
    // Recording a failure, skipping an inapplicable update or rejecting a stale
    // update cannot validate credentials. Leave the authorization result to the
    // coordinator's separate admission check.
    await publish(event, (hooks) =>
      publishNativeLocalRefreshFailure(paths, event, policy, hooks),
    )
  }

  const coordinator = createNativeRefreshCoordinator({
    paths,
    quota: nativeQuotaCodec,
    onLockEvent,
    ...(now ? { now } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(resolveIdentity ? { resolveIdentity } : {}),
    ...(onRotated ? { onRotated } : {}),
    ...createNativeLocalRuntimeReaders({
      paths,
      externalPolicy,
      ...(now ? { now } : {}),
    }),
    reconcile,
  })

  function authorityRefusal(
    error: unknown,
    persisted: boolean,
  ): NativeRefreshResult {
    return {
      status: 'refused',
      reason:
        error instanceof NativeAuthorityError
          ? error.code
          : 'authority-unavailable',
      persisted,
    }
  }

  async function authorize(
    request: NativeRefreshRequest,
  ): Promise<NativeRefreshResult> {
    assertHostAuthorityStable()
    if (isVaultHosted()) throw new NativeCustodyError('route-unavailable')
    try {
      await requireNativePoolAuthority(paths)
    } catch (error) {
      return authorityRefusal(error, false)
    }
    const result = await coordinator.authorize(request)
    if (result.status !== 'usable') return result
    // Authority can change while the coordinator awaits storage or admission
    // policy. Recheck before returning an access token. A 'rotated' result
    // means the successor is already durable; refusal must report that fact
    // without returning the credential or undoing its saved state.
    return requireNativePoolAuthority(paths).then(
      () => {
        assertHostAuthorityStable()
        return result
      },
      (error: unknown) => authorityRefusal(error, result.source === 'rotated'),
    )
  }

  return Object.freeze({ authorize })
}
