import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createNativeAccountRuntime,
  type NativeAccountRuntime,
} from '../native-account-runtime.ts'
import type { NativeCustodyClient } from '../native-custody.ts'
import { nativeQuotaCodec } from '../native-quota-codec.ts'
import { nativeVaultPaths } from '../native-vault-paths.ts'
import { resolveNativePoolPaths } from '../pool-paths.ts'
import { createNativePoolStore } from '../pool-store.ts'
import { legacySettingsProtection } from '../settings-protection-legacy.ts'
import {
  openSettingsService,
  type SettingsService,
} from '../settings-service.ts'
import { initializeNativeTestAuthority } from './native-authority-fixture.ts'
import { settingsTestPaths } from './settings-record-paths-fixture.ts'

export const person = '11111111-2222-4333-8444-555555555555'
export const other = '22222222-2222-4333-8444-555555555555'
export const org = 'aaaaaaaa-2222-4333-8444-555555555555'
export const org2 = 'bbbbbbbb-2222-4333-8444-555555555555'
export const mainCredential = 'oauth:anthropic'
export const workCredential = 'oauth:anthropic:work'

type Row = Awaited<
  ReturnType<NativeCustodyClient['listScoped']>
>['rows'][number]

/** Vault rows by credential id, as `{ credentialId: accountId }`. */
export type VaultAccounts = Readonly<Record<string, string>>

/**
 * A vault whose account ids can change while a runtime uses it, and that
 * outlives the runtime, so a test can also reopen the saved files.
 */
export async function vaultAccountFixture(
  deferCleanup: (cleanup: () => void | Promise<void>) => void,
  initial: VaultAccounts,
) {
  const root = await mkdtemp(join(tmpdir(), 'vault-account-id-'))
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  const paths = await resolveNativePoolPaths(join(root, 'anthropic-auth.json'))
  await initializeNativeTestAuthority(paths)
  const vaultPaths = nativeVaultPaths(paths)
  const enrollment = join(root, 'enrollment.json')
  await writeFile(
    enrollment,
    JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
    { mode: 0o600 },
  )
  const store = createNativePoolStore({
    paths: vaultPaths,
    quota: nativeQuotaCodec,
  })
  await store.initialize()
  await store.close()

  let accounts = initial
  const versions = new Map<string, number>()
  const versionOf = (credentialId: string) => versions.get(credentialId) ?? 7
  const vault = {
    get accounts() {
      return accounts
    },
    /** A record that names another account is a newer record. */
    set accounts(next: VaultAccounts) {
      for (const [id, accountId] of Object.entries(next))
        if (accounts[id] !== undefined && accounts[id] !== accountId)
          versions.set(id, versionOf(id) + 1)
      accounts = next
    },
    /** The vault renews a credential's token: same account, newer record. */
    renew: (id: string) => versions.set(id, versionOf(id) + 1),
    /** Credentials whose sign-in lapsed, so the vault can't refresh them. */
    lapsed: new Set<string>(),
    /** Awaited before each credential answer. */
    beforeAnswer: undefined as (() => Promise<void>) | undefined,
  }
  const rows = (): Row[] =>
    Object.entries(accounts).map(([id, accountId]) => ({
      id,
      accountId,
      credentialType: 'oauth',
      categories: ['anthropic-native'],
      refreshAdapter: 'anthropic',
      serves: ['anthropic'],
      providerIds: [],
      chargeBasis: 'unknown',
      chargeBasisSource: 'unknown',
      state: vault.lapsed.has(id) ? 'needs_reauth' : 'active',
      operations: ['read'],
      recordVersion: versionOf(id),
      createdAtMs: null,
    }))
  const client: NativeCustodyClient = {
    listScoped: async () => ({
      view: JSON.stringify([accounts, [...vault.lapsed]]),
      rows: rows(),
      grants: undefined,
      grantTuples: undefined,
    }),
    getScoped: async (input) => {
      const accountId = accounts[input.credentialId]
      const version = versionOf(input.credentialId)
      await vault.beforeAnswer?.()
      return {
        credentialId: input.credentialId,
        accountId,
        material: `sk-ant-oat01-synthetic-${input.credentialId}-${version}`,
        recordVersion: version,
        expiresAtMs: Date.now() + 3_600_000,
      }
    },
    reportAuthFailureScoped: async () => {},
    close: () => {},
  }
  const settingsFile = join(root, 'settings.jsonc')
  /** Serve policy from this test's settings file, as hosts do by default. */
  const openSettings = async () => {
    const service = await openSettingsService({
      file: settingsFile,
      records: (await settingsTestPaths(settingsFile)).records,
      host: 'opencode',
      adopted: () => true,
      dependencies: { writeAppliedCopy: async () => {} },
      protection: {
        readLegacyProtection: async () =>
          legacySettingsProtection({}, 'opencode'),
        readPeerLegacyProtection: async (host) =>
          legacySettingsProtection({}, host),
      },
    })
    if (!service) throw new Error('Settings service did not open')
    deferCleanup(() => service.dispose())
    return service
  }
  const open = (settingsService?: SettingsService): NativeAccountRuntime => {
    const runtime = createNativeAccountRuntime({
      paths,
      host: 'opencode',
      settingsFile,
      ...(settingsService && {
        settingsService,
        settingsMode: () => 'user-file' as const,
      }),
      vault: {
        env: {
          OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: enrollment,
        },
        connect: async () => client,
        readToken: async () => ({
          token: '01'.repeat(32),
          token_generation: 1,
        }),
      },
    })
    let closing: Promise<void> | undefined
    const close = runtime.close.bind(runtime)
    runtime.close = () => {
      closing ??= Promise.resolve(close())
      return closing
    }
    deferCleanup(() => runtime.close())
    return runtime
  }
  return { root, paths, vaultPaths, settingsFile, vault, open, openSettings }
}
