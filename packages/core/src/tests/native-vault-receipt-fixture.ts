import { lstat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { NativeCustodyClient } from '../native-custody.ts'
import type { NativeLockEvent } from '../native-lock-observer.ts'
import { nativeQuotaCodec } from '../native-quota-codec.ts'
import { nativeVaultPaths } from '../native-vault-paths.ts'
import { createNativeVaultRuntime } from '../native-vault-runtime.ts'
import { resolveNativePoolPaths } from '../pool-paths.ts'
import { createNativePoolStore } from '../pool-store.ts'
import { initializeNativeTestAuthority } from './native-authority-fixture.ts'

export const receiptTime = 1_000_000
const credentialId = 'oauth:anthropic'
const accountId = '11111111-2222-4333-8444-555555555555'

export async function createVaultReceiptFixture(
  root: string,
  onLockEvent: (event: NativeLockEvent) => void,
) {
  const paths = await resolveNativePoolPaths(join(root, 'anthropic-auth.json'))
  await initializeNativeTestAuthority(paths)
  const vaultPaths = nativeVaultPaths(paths)
  const enrollmentFile = join(root, 'opencode-enrollment.json')
  const token = { token: '01'.repeat(32), token_generation: 1 }
  await writeFile(enrollmentFile, JSON.stringify(token), { mode: 0o600 })
  const store = createNativePoolStore({
    paths: vaultPaths,
    quota: nativeQuotaCodec,
  })
  await store.initialize()
  let recordVersion = 1
  const client: NativeCustodyClient = {
    listScoped: async () => ({
      view: `view-${recordVersion}`,
      rows: [
        {
          id: credentialId,
          accountId,
          credentialType: 'oauth',
          categories: ['anthropic-native'],
          refreshAdapter: 'anthropic',
          serves: ['anthropic'],
          providerIds: [],
          state: 'active',
          operations: ['read'],
          recordVersion,
          createdAtMs: null,
        },
      ],
      grants: undefined,
      grantTuples: undefined,
    }),
    getScoped: async () => ({
      credentialId,
      accountId,
      material: `synthetic-bearer-${recordVersion}`,
      recordVersion,
      expiresAtMs: receiptTime + 3_600_000,
    }),
    reportAuthFailureScoped: async () => {},
    close: () => {},
  }
  const runtime = createNativeVaultRuntime({
    paths,
    host: 'opencode',
    env: { OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: enrollmentFile },
    now: () => receiptTime,
    connect: async () => client,
    readToken: async () => token,
    onLockEvent,
  })
  return {
    runtime,
    vaultPaths,
    enrollmentFile,
    store,
    async advance(next: number) {
      recordVersion = next
      await runtime.refresh()
    },
  }
}

export async function receiptRuntimeFileId(path: string) {
  const stat = await lstat(path, { bigint: true })
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`
}
