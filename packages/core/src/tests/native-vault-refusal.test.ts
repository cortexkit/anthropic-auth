import { expect, test } from 'bun:test'
import { nativeAccountPolicy } from '../native-account-runtime.ts'
import type {
  NativeAccountSnapshot,
  NativeAccountView,
} from '../native-account-view.ts'
import {
  NATIVE_VAULT_NO_ACCOUNT_MESSAGE,
  NativeVaultNoAccountError,
} from '../native-vault-admission.ts'
import { createNativeVaultNoRouteResponse } from '../native-vault-refusal.ts'
import { quotaRefusalDetails } from '../quota-refusal.ts'

function account(id = 'main', state = 'active'): NativeAccountView {
  const checkedAt = Date.now()
  return {
    id,
    type: 'oauth',
    source: 'vault',
    enabled: true,
    state,
    accountIdentity: id,
    quota: {
      accountIdentity: id,
      checkedAt,
      five_hour: { remainingPercent: 100, usedPercent: 0, checkedAt },
      seven_day: { remainingPercent: 19, usedPercent: 81, checkedAt },
    },
  }
}

function snapshot(accounts = [account()]): NativeAccountSnapshot {
  return {
    mode: 'claustrum',
    settings: {},
    accounts,
    policyStorage: {
      version: 1,
      accounts: [],
      quota: {
        enabled: true,
        minimumRemaining: { five_hour: 0, seven_day: 20 },
      },
    },
  }
}

for (const state of ['needs_reauth', 'declined', 'disabled', 'cold']) {
  test(`vault no-route describes only what is known for ${state} accounts`, () => {
    expect(() =>
      createNativeVaultNoRouteResponse({
        snapshot: snapshot([account('main', state)]),
      }),
    ).toThrow(
      state === 'needs_reauth'
        ? NATIVE_VAULT_NO_ACCOUNT_MESSAGE
        : 'No vault account can serve this request. Open /claude to see why.',
    )
  })
}

test('vault no-route does not blame sign-in for empty and user-disabled vaults', () => {
  expect(() =>
    createNativeVaultNoRouteResponse({ snapshot: snapshot([]) }),
  ).toThrow(NativeVaultNoAccountError)
  expect(() =>
    createNativeVaultNoRouteResponse({
      snapshot: snapshot([{ ...account(), enabled: false }]),
    }),
  ).toThrow(NativeVaultNoAccountError)
})

test('vault mixed sign-in and quota exclusions preserve local authentication precedence', () => {
  expect(() =>
    createNativeVaultNoRouteResponse({
      snapshot: snapshot([account(), account('other', 'needs_reauth')]),
    }),
  ).toThrow(NativeVaultNoAccountError)
})

test('vault disabled and declined accounts do not hide an active account quota refusal', async () => {
  const view = snapshot([
    account(),
    { ...account('disabled'), enabled: false },
    account('declined', 'declined'),
  ])
  const response = createNativeVaultNoRouteResponse({ snapshot: view })
  expect(response.status).toBe(429)
  expect(await response.json()).toMatchObject({
    error: { message: expect.stringContaining('quota floor') },
  })
})

test('vault provider-only stop lists exhausted windows without hiding sign-in problems', async () => {
  const view = snapshot()
  view.policyStorage.quota = {
    minimumRemaining: { five_hour: 0, seven_day: 0 },
  }
  const resetAt = Date.now() + 120_000
  const input = {
    snapshot: view,
    providerBlockers: [
      { limitName: '5-hour', reason: 'five-hour' as const, resetAt },
      {
        limitName: 'weekly',
        reason: 'seven-day' as const,
        resetAt: resetAt + 1000,
      },
      { limitName: '5-hour', reason: 'five-hour' as const, resetAt },
    ],
    fallbackToProviderExhaustion: true,
  }
  const response = createNativeVaultNoRouteResponse(input)
  expect(response.status).toBe(429)
  const body = (await response.json()) as { error: { message: string } }
  expect(body.error.message).toContain(
    'last usage check found the included limit used up',
  )
  expect(body.error.message).not.toContain('Claude reports')
  expect(body.error.message).toContain(
    'Provider limits on other accounts (quota settings cannot raise these): 5-hour, weekly.',
  )
  expect(body.error.message).not.toContain('your quota floor')
  const mixed = () =>
    createNativeVaultNoRouteResponse({
      ...input,
      snapshot: {
        ...view,
        accounts: [...view.accounts, account('signed-out', 'needs_reauth')],
      },
    })
  expect(mixed).toThrow(NativeVaultNoAccountError)
  expect(mixed).toThrow(
    /needs signing in again\. .*earliest reset is \d\d:\d\d UTC/,
  )
})

test('vault refusal names and waits for the known reset of a used-up login without a complete reading', async () => {
  const resetAt = Date.now() + 90 * 60_000
  const refuse = (quota: NativeAccountView['quota']) => {
    const other = account('other')
    other.quota!.seven_day!.remainingPercent = 100
    const view = snapshot([{ ...account(), quota }, other])
    view.policyStorage.routing = { waitForReset: true }
    return createNativeVaultNoRouteResponse({
      snapshot: view,
      providerBlockers: [
        { limitName: '5-hour', provedBy: 'refusal', resetAt },
        { limitName: '5-hour', provedBy: 'refusal', resetAt: resetAt + 1 },
      ],
      exhaustedIds: new Set(['main', 'other']),
      fallbackToProviderExhaustion: true,
      waitForReset: true,
    })
  }
  const checkedAt = Date.now()
  const partial = {
    source: 'headers' as const,
    accountIdentity: 'main',
    checkedAt,
    five_hour: { remainingPercent: 0, usedPercent: 100, checkedAt },
  }
  for (const quota of [undefined, partial]) {
    const response = refuse(quota)
    const timing = quotaRefusalDetails(response)?.timing
    expect(timing?.resetAt).toBe(resetAt)
    expect(timing?.resetWaitMs).toBeGreaterThan(80 * 60_000)
    const { error } = (await response.json()) as { error: { message: string } }
    expect(error.message).toMatch(/earliest reset is \d\d:\d\d UTC/)
    expect(error.message).not.toContain('quota floor')
  }
  // A complete reading below the person's own floor still counts.
  const { error } = (await refuse(account().quota).json()) as {
    error: { message: string }
  }
  expect(error.message).toContain('quota floor')
})

test('vault model-scoped refusal names the model limit and uses its reset retry hint', async () => {
  const view = snapshot()
  const checkedAt = Date.now()
  view.policyStorage.quota = {
    enabled: true,
    minimumRemaining: { five_hour: 0, seven_day: 0 },
  }
  view.accounts[0]!.quota!.scoped = [
    {
      id: 'seven_day_opus',
      title: 'Opus weekly',
      modelId: 'claude-opus-4-6',
      modelName: 'Opus',
      remainingPercent: 0,
      usedPercent: 100,
      checkedAt,
      resetsAt: new Date(checkedAt + 120_000).toISOString(),
    },
  ]
  const policy = nativeAccountPolicy(view.accounts[0]!, view, 'claude-opus-4-6')
  expect(policy).toMatchObject({
    status: 'blocked',
    reason: 'quota-ineligible',
    quotaPolicyLimits: ['model-scoped'],
  })
  const response = createNativeVaultNoRouteResponse({
    snapshot: view,
    modelId: 'claude-opus-4-6',
    policies: new Map([['main', policy]]),
  })
  expect(response.status).toBe(429)
  expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0)
  expect(Number(response.headers.get('retry-after'))).toBeLessThanOrEqual(180)
  expect(Number(response.headers.get('retry-after'))).toBeLessThanOrEqual(120)
  const body = (await response.json()) as { error: { message: string } }
  expect(body.error.message).toContain('Opus scoped limit')
  expect(body.error.message).toContain('/claude → Killswitch / Quota')
  expect(body.error.message).toContain('Retrying every 2 minutes.')
})
