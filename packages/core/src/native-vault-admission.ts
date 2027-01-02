import type { NativeAccountRuntime } from './native-account-runtime.ts'
import type { NativeAccountSnapshot } from './native-account-view.ts'
import { nativeAccountCanServe } from './native-account-view.ts'
import { NATIVE_VAULT_REQUEST_DEADLINE_MS } from './native-vault-runtime.ts'

export const NATIVE_VAULT_NO_ACCOUNT_MESSAGE =
  'No vault account can serve this request. Open /claude to see which account needs signing in again.'
const NATIVE_VAULT_NO_ACCOUNT_UNKNOWN_MESSAGE =
  'No vault account can serve this request. Open /claude to see why.'

export class NativeVaultNoAccountError extends Error {
  /** `detail` adds why the accounts that are signed in can't serve either. */
  constructor(
    detail?: string,
    readonly needsSignIn = false,
  ) {
    const message = needsSignIn
      ? NATIVE_VAULT_NO_ACCOUNT_MESSAGE
      : NATIVE_VAULT_NO_ACCOUNT_UNKNOWN_MESSAGE
    super(detail ? `${message} ${detail}` : message)
    this.name = 'NativeVaultNoAccountError'
  }
}

const refreshing = new WeakMap<
  NativeAccountRuntime,
  Promise<NativeAccountSnapshot>
>()

function hasActiveVaultAccount(snapshot: NativeAccountSnapshot): boolean {
  return snapshot.accounts.some(
    (account) =>
      account.source === 'vault' &&
      account.type === 'oauth' &&
      nativeAccountCanServe(account),
  )
}

export function nativeVaultNeedsSignIn(
  snapshot: NativeAccountSnapshot,
): boolean {
  return snapshot.accounts.some(
    (account) =>
      account.source === 'vault' &&
      account.type === 'oauth' &&
      account.enabled &&
      account.state === 'needs_reauth',
  )
}

/** A missing roster may be discovery still in progress, not an empty pool. */
export async function readNativeAccountsForRequest(
  runtime: NativeAccountRuntime,
  signal?: AbortSignal,
): Promise<NativeAccountSnapshot> {
  signal?.throwIfAborted()
  const snapshot = await runtime.read()
  signal?.throwIfAborted()
  if (snapshot.mode !== 'claustrum') return snapshot
  const ready = Boolean((await runtime.vault.read())?.view)
  signal?.throwIfAborted()
  // A usable published roster is sufficient for routing. Its background watch
  // owns discovery; model requests must not contend on the roster write lock.
  if (
    ready &&
    (hasActiveVaultAccount(snapshot) || runtime.vault.hasCredentialRefusals())
  )
    return snapshot

  // Cold callers share discovery in the vault runtime, but each request owns
  // its deadline and can stop waiting without affecting any other request.
  if (!ready) return refreshForRequest(runtime, 'cold', signal)

  let pending = refreshing.get(runtime)
  if (!pending) {
    pending = refreshForRequest(
      runtime,
      'ready',
      undefined,
      nativeVaultNeedsSignIn(snapshot),
    ).finally(() => refreshing.delete(runtime))
    refreshing.set(runtime, pending)
  }
  return waitForRequest(pending, signal)
}

async function refreshForRequest(
  runtime: NativeAccountRuntime,
  admission: 'cold' | 'ready',
  signal?: AbortSignal,
  needsSignIn = false,
): Promise<NativeAccountSnapshot> {
  const deadline = new AbortController()
  const timer = setTimeout(
    () => deadline.abort(),
    NATIVE_VAULT_REQUEST_DEADLINE_MS,
  )
  const combined = signal
    ? AbortSignal.any([deadline.signal, signal])
    : deadline.signal
  try {
    const roster = await runtime.vault
      .refresh(combined, admission)
      .catch(() => undefined)
    signal?.throwIfAborted()
    if (roster?.view && !combined.aborted) {
      const snapshot = await waitForRequest(runtime.read(), combined).catch(
        (error) => {
          signal?.throwIfAborted()
          if (deadline.signal.aborted)
            throw new NativeVaultNoAccountError(undefined, needsSignIn)
          throw error
        },
      )
      if (snapshot.mode !== 'claustrum' || hasActiveVaultAccount(snapshot))
        return snapshot
      needsSignIn = nativeVaultNeedsSignIn(snapshot)
    }
    throw new NativeVaultNoAccountError(undefined, needsSignIn)
  } finally {
    clearTimeout(timer)
  }
}

function waitForRequest<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return pending
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    pending
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}
