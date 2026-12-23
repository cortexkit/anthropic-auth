import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createNativePoolStore,
  getHostClaustrumEnrollmentPaths,
  logger,
  type NativeAccountRuntime,
  type NativeCustodyClient,
  resetVaultHostAuthorityForTests,
  resolveNativePoolPaths,
} from '@cortexkit/anthropic-auth-core'
import { nativeQuotaCodec } from '../../../core/src/native-quota-codec.ts'
import { nativeVaultPaths } from '../../../core/src/native-vault-paths.ts'
import { closePiNativeRuntime, getPiNativeRuntime } from '../native.ts'
import { createPiNativeCommands } from '../native-commands.ts'
import {
  fixtureAccountIdentity,
  saveNativePiFixture,
} from './native-fixture.ts'

const profileUrl = 'https://api.anthropic.com/api/oauth/profile'
const vaultKey = Symbol.for('cortexkit.vault')
const globals = globalThis as Record<symbol, unknown>
const originalVault = globals[vaultKey]
const profileResponse = () =>
  Response.json({
    organization: {
      rate_limit_tier: 'default_claude_max_5x',
      organization_type: 'claude_max',
    },
  })
const localAccount = (id: string) => ({
  id,
  type: 'oauth' as const,
  refresh: `synthetic-${id}-refresh`,
})

function captureProfileFetches(runtime: NativeAccountRuntime) {
  const fetchProfile = runtime.fetchProfileForDisplay.bind(runtime)
  const attempts: ReturnType<typeof fetchProfile>[] = []
  const profile = spyOn(runtime, 'fetchProfileForDisplay').mockImplementation(
    (...args) => {
      const attempt = fetchProfile(...args)
      attempts.push(attempt)
      return attempt
    },
  )
  return { profile, attempts }
}

let directory: string
let storagePath: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pi-account-profiles-'))
  storagePath = join(directory, 'anthropic-auth.json')
})

afterEach(async () => {
  await closePiNativeRuntime(storagePath)
  if (originalVault === undefined) delete globals[vaultKey]
  else globals[vaultKey] = originalVault
  delete process.env.CORTEXKIT_VAULT_HOST
  delete process.env.PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE
  await rm(directory, { recursive: true, force: true })
})

test('Pi Accounts reads a missing profile once in the background and skips stored, disabled and signed-out accounts', async () => {
  await saveNativePiFixture(
    {
      version: 1,
      accounts: [
        localAccount('fresh'),
        {
          ...localAccount('stored'),
          profile: {
            tier: 'default_claude_max_20x',
            orgType: 'claude_max',
            checkedAt: 1,
          },
        },
        { ...localAccount('disabled'), enabled: false },
      ],
      refresh: {
        mainLastRefreshError: {
          message: 'invalid_grant',
          checkedAt: Date.now(),
          permanent: true,
        },
      },
    },
    storagePath,
  )
  const runtime = await getPiNativeRuntime(storagePath).service()
  expect(
    (await runtime.read()).accounts.find(({ id }) => id === 'main'),
  ).toMatchObject({ localAuthDecline: 'invalid-grant' })
  const { profile, attempts } = captureProfileFetches(runtime)
  const response = Promise.withResolvers<Response>()
  const transport = spyOn(globalThis, 'fetch').mockReturnValue(response.promise)
  try {
    const backend = createPiNativeCommands(storagePath)
    const currentText = await backend.readStatus('account', {})
    expect(currentText).toContain('fresh: fresh (oauth, enabled, local);')
    expect(currentText).toContain(
      'stored: stored (oauth, enabled, local, Max 20x);',
    )
    expect(currentText).toContain(
      'disabled: disabled (oauth, disabled, local);',
    )
    expect(currentText).toContain('refresh: requires login')
    await backend.readStatus('account', {})
    expect(profile.mock.calls.map(([id]) => id)).toEqual(['fresh'])

    response.resolve(profileResponse())
    const result = await attempts[0]
    expect(await result?.persisted).toBe('saved')
    expect(
      transport.mock.calls.map(([url, init]) => [
        url,
        new Headers(init?.headers).get('authorization'),
      ]),
    ).toEqual([[profileUrl, 'Bearer sk-ant-oat01-synthetic-fresh-access']])
    expect(await backend.readStatus('account', {})).toContain(
      'fresh: fresh (oauth, enabled, local, Max 5x);',
    )
    expect(profile).toHaveBeenCalledTimes(1)
  } finally {
    response.resolve(profileResponse())
    await closePiNativeRuntime(storagePath)
    transport.mockRestore()
    profile.mockRestore()
  }
})

test('Pi Accounts logs a failed profile fetch once without details and still renders', async () => {
  await saveNativePiFixture({ version: 1, accounts: [] }, storagePath)
  const runtime = await getPiNativeRuntime(storagePath).service()
  const { profile, attempts } = captureProfileFetches(runtime)
  const failure = 'private profile transport error'
  const transport = spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error(failure),
  )
  const log = spyOn(logger, 'debug')
  try {
    const backend = createPiNativeCommands(storagePath)
    const first = await backend.readStatus('account', {})
    expect(first).toContain('main: main (oauth, enabled, local);')
    expect(profile).toHaveBeenCalledTimes(1)
    await expect(attempts[0]).rejects.toThrow()
    expect(await backend.readStatus('account', {})).toBe(first)
    expect(profile).toHaveBeenCalledTimes(1)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(
      log.mock.calls.filter(
        ([, message]) => message === 'failed to hydrate account profile',
      ),
    ).toEqual([['quota', 'failed to hydrate account profile']])
    expect(JSON.stringify(log.mock.calls)).not.toContain(failure)
  } finally {
    await closePiNativeRuntime(storagePath)
    log.mockRestore()
    transport.mockRestore()
    profile.mockRestore()
  }
})

for (const hosted of [false, true]) {
  test(`Pi Accounts uses the scoped profile credential in ${hosted ? 'Thalamus' : 'enrolled vault'} mode`, async () => {
    await saveNativePiFixture({ version: 1, accounts: [] }, storagePath)
    if (hosted) {
      // Start the hosted authority after seeding the leftover local login.
      resetVaultHostAuthorityForTests()
      process.env.CORTEXKIT_VAULT_HOST = 'thalamus'
    } else {
      process.env.PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE = join(
        directory,
        'pi-enrollment.json',
      )
      const { statePath, tokenPath } = getHostClaustrumEnrollmentPaths('pi')
      await writeFile(
        statePath,
        JSON.stringify({
          version: 1,
          phase: 'approved',
          proposedName: 'anthropic-auth-pi',
          tokenGeneration: 1,
          updatedAt: 1,
        }),
        { mode: 0o600 },
      )
      await writeFile(
        tokenPath,
        JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
        { mode: 0o600 },
      )
    }
    const vaultPaths = nativeVaultPaths(
      await resolveNativePoolPaths(storagePath),
    )
    await createNativePoolStore({
      paths: vaultPaths,
      quota: nativeQuotaCodec,
    }).initialize()
    const row = {
      id: 'oauth:anthropic',
      accountId: fixtureAccountIdentity('vault'),
      credentialType: 'oauth',
      categories: ['anthropic-native'],
      refreshAdapter: 'anthropic',
      serves: ['anthropic'],
      providerIds: [],
      chargeBasis: 'unknown',
      chargeBasisSource: 'unknown',
      state: 'active',
      operations: ['read'],
      recordVersion: 7,
      createdAtMs: null,
    } as const
    const scopedIds: string[] = []
    const client: NativeCustodyClient = {
      listScoped: async () => ({
        view: 'synthetic',
        rows: [row],
        grants: undefined,
        grantTuples: undefined,
      }),
      getScoped: async ({ credentialId }) => {
        scopedIds.push(credentialId)
        return {
          credentialId,
          accountId: row.accountId,
          material: 'synthetic-vault-bearer',
          recordVersion: row.recordVersion,
          expiresAtMs: Date.now() + 3_600_000,
        }
      },
      reportAuthFailureScoped: async () => {},
      close: () => {},
    }
    if (hosted) globals[vaultKey] = () => client
    const runtime = await getPiNativeRuntime(
      storagePath,
      hosted ? {} : { connect: async () => client },
    ).service()
    await runtime.vault.refresh()
    const { profile, attempts } = captureProfileFetches(runtime)
    const transport = spyOn(globalThis, 'fetch').mockResolvedValue(
      profileResponse(),
    )
    try {
      const backend = createPiNativeCommands(storagePath)
      const before = await backend.readStatus('account', {})
      expect(before).toContain('Custody: claustrum')
      expect(profile.mock.calls.map(([id]) => id)).toEqual(['main'])
      const result = await attempts[0]
      expect(await result?.persisted).toBe('saved')
      expect(scopedIds).toEqual([row.id])
      expect(
        transport.mock.calls.map(([url, init]) => [
          url,
          new Headers(init?.headers).get('authorization'),
        ]),
      ).toEqual([[profileUrl, 'Bearer synthetic-vault-bearer']])
      expect(await backend.readStatus('account', {})).toContain(
        'vault, active, Max 5x',
      )
    } finally {
      await closePiNativeRuntime(storagePath)
      transport.mockRestore()
      profile.mockRestore()
    }
  })
}
