import { expect, test } from 'bun:test'
import { accountServesModel } from '../model-allowlist.ts'
import { nativeAccountPolicy } from '../native-account-runtime.ts'
import type {
  NativeAccountSnapshot,
  NativeAccountView,
} from '../native-account-view.ts'
import { createNativeVaultNoRouteResponse } from '../native-vault-refusal.ts'
import { stickyRouteCandidateWeight } from '../sticky-routing.ts'

function account(id: string): NativeAccountView {
  const checkedAt = Date.now()
  return {
    id,
    type: 'oauth',
    source: 'vault',
    enabled: true,
    state: 'active',
    accountIdentity: id,
    quota: {
      accountIdentity: id,
      checkedAt,
      five_hour: { remainingPercent: 100, usedPercent: 0, checkedAt },
      seven_day: { remainingPercent: 100, usedPercent: 0, checkedAt },
    },
  }
}

function snapshot(
  modelAllowlist?: Record<string, string[]>,
  ids = ['main', 'fb-1'],
): NativeAccountSnapshot {
  return {
    mode: 'claustrum',
    settings: {},
    accounts: ids.map(account),
    policyStorage: {
      version: 1,
      accounts: [],
      quota: { enabled: true },
      ...(modelAllowlist ? { modelAllowlist } : {}),
    },
  }
}

const opus = 'claude-opus-4-6'
const sonnet = 'claude-sonnet-4-6'

test('an account with no entry serves every model', () => {
  const view = snapshot({ 'fb-1': ['claude-opus-*'] })
  expect(nativeAccountPolicy(view.accounts[0]!, view, sonnet)).toEqual({
    status: 'allowed',
  })
  expect(accountServesModel(view.policyStorage, 'main', 'anything')).toBe(true)
  expect(accountServesModel(null, 'main', sonnet)).toBe(true)
  expect(
    nativeAccountPolicy(snapshot().accounts[0]!, snapshot(), sonnet),
  ).toEqual({ status: 'allowed' })
})

test('an account with an entry serves only matching models', () => {
  const view = snapshot({ 'fb-1': ['claude-opus-4-6', 'claude-fable-5'] })
  const fb = view.accounts[1]!
  expect(nativeAccountPolicy(fb, view, opus)).toEqual({ status: 'allowed' })
  expect(nativeAccountPolicy(fb, view, sonnet)).toEqual({
    status: 'blocked',
    reason: 'quota-ineligible',
    quotaPolicyLimits: ['model-allowlist'],
  })
  // Exact patterns do not match longer ids.
  expect(
    accountServesModel(view.policyStorage, 'fb-1', 'claude-opus-4-6-x'),
  ).toBe(false)
  // An empty list serves no model.
  expect(
    accountServesModel(
      { version: 1, accounts: [], modelAllowlist: { main: [] } },
      'main',
      opus,
    ),
  ).toBe(false)
})

test('trailing * matches a prefix, case-insensitively', () => {
  const storage = snapshot({ main: ['Claude-Opus-*'] }).policyStorage
  expect(accountServesModel(storage, 'main', 'claude-opus-4-6')).toBe(true)
  expect(accountServesModel(storage, 'main', 'CLAUDE-OPUS-5')).toBe(true)
  expect(accountServesModel(storage, 'main', sonnet)).toBe(false)
})

test('the [1m] suffix is ignored when matching', () => {
  const storage = snapshot({ main: ['claude-opus-4-6'] }).policyStorage
  expect(accountServesModel(storage, 'main', 'claude-opus-4-6[1m]')).toBe(true)
  expect(accountServesModel(storage, 'main', 'claude-sonnet-4-6[1m]')).toBe(
    false,
  )
})

test('every account blocked for a model yields a clear refusal', async () => {
  const view = snapshot({ main: ['claude-opus-*'], 'fb-1': ['claude-opus-*'] })
  const policies = new Map(
    view.accounts.map((row) => [
      row.id,
      nativeAccountPolicy(row, view, sonnet),
    ]),
  )
  const response = createNativeVaultNoRouteResponse({
    snapshot: view,
    modelId: sonnet,
    policies,
  })
  const body = (await response.json()) as { error: { message: string } }
  expect(body.error.message).toContain('account_model_allowlist')
  expect(body.error.message).toContain(sonnet)
})

test('sticky weight is 0 for a disallowed account and reports the limit', () => {
  const view = snapshot({ 'fb-1': ['claude-opus-*'] })
  const limits: string[] = []
  const weight = (accountId: string, modelId: string) =>
    stickyRouteCandidateWeight({
      candidate: {
        accountId,
        order: 0,
        quota: view.accounts.find((row) => row.id === accountId)!.quota!,
      },
      family: 'general',
      modelId,
      storage: view.policyStorage,
      onPolicyBlock: (limit) => limits.push(limit),
    })
  expect(weight('fb-1', sonnet)).toBe(0)
  expect(limits).toEqual(['model-allowlist'])
  expect(weight('fb-1', opus)).toBeGreaterThan(0)
  expect(weight('main', sonnet)).toBeGreaterThan(0)
})
