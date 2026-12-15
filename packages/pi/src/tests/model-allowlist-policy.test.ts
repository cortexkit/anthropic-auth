import { expect, test } from 'bun:test'
import type { NativeAccountSnapshot } from '@cortexkit/anthropic-auth-core'
import { __piRequestPolicyForTest } from '../native.ts'

const opus = 'claude-opus-4-6'
const sonnet = 'claude-sonnet-4-6'

function view(modelAllowlist: Record<string, string[]>): NativeAccountSnapshot {
  const checkedAt = Date.now()
  const quota = {
    accountIdentity: 'main',
    checkedAt,
    five_hour: { remainingPercent: 100, usedPercent: 0, checkedAt },
    seven_day: { remainingPercent: 100, usedPercent: 0, checkedAt },
  }
  return {
    mode: 'local',
    settings: {},
    accounts: [
      {
        id: 'main',
        type: 'oauth',
        source: 'local',
        enabled: true,
        state: 'active',
        accountIdentity: 'main',
        quota,
      },
    ],
    policyStorage: { version: 1, accounts: [], modelAllowlist },
  } as NativeAccountSnapshot
}

test('Pi request policy refuses a model the account allow-list excludes', () => {
  const snapshot = view({ main: ['claude-opus-*'] })
  const account = snapshot.accounts[0]!
  const policy = (model: string, ...rest: unknown[]) =>
    (__piRequestPolicyForTest as (...args: unknown[]) => any)(
      'main',
      model,
      ...rest,
    )(account, snapshot)
  expect(policy(opus)).toEqual({ status: 'allowed' })
  expect(policy(sonnet)).toEqual({
    status: 'blocked',
    reason: 'quota-ineligible',
  })
  // A retained pin or accepted routing choice cannot bypass the allow-list.
  const choice = { accountIdentity: 'main', hold: true }
  expect(policy(sonnet, choice)).toEqual({
    status: 'blocked',
    reason: 'quota-ineligible',
  })
  expect(policy(sonnet, choice, undefined, choice)).toEqual({
    status: 'blocked',
    reason: 'quota-ineligible',
  })
})
