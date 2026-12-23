import { expect, test } from 'bun:test'
import { exchange } from '../auth.ts'
import { CODE_CALLBACK_URL, TOKEN_URL } from '../constants.ts'
import {
  __setLogTestSink,
  getLogLevel,
  type LogTestRecord,
  setLogLevel,
} from '../logger.ts'

const code = 'synthetic-sign-in-code'
const state = 'synthetic-sign-in-state'
const verifier = 'synthetic-sign-in-verifier'
const bodyText = 'synthetic-private-response-text'

for (const [label, body, errorType] of [
  ['OAuth error', { error: 'invalid_grant' }, 'invalid_grant'],
  [
    'nested provider error type',
    { error: { type: 'authentication_error' } },
    'authentication_error',
  ],
  ['unrecognized OAuth error', { error: code }, 'other'],
  ['unrecognized nested type', { error: { type: verifier } }, 'other'],
  ['non-JSON error', `<html>${bodyText}</html>`, 'other'],
] as const) {
  test(`token refusal logs only the HTTP status and safe type with ${label}`, async () => {
    const records: LogTestRecord[] = []
    const level = getLogLevel()
    const originalFetch = globalThis.fetch
    const status = typeof body === 'string' ? 502 : 400
    const response =
      typeof body === 'string'
        ? new Response(body, { status })
        : Response.json(
            {
              ...body,
              error_description: `${bodyText} ${code} ${state} ${verifier}`,
              access_token: 'synthetic-access-value',
              refresh_token: 'synthetic-refresh-value',
            },
            { status },
          )
    setLogLevel('warn')
    __setLogTestSink((record) => records.push(record))
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        expect(String(input)).toBe(TOKEN_URL)
        return response
      },
      { preconnect: originalFetch.preconnect },
    )
    try {
      expect(
        await exchange(`${code}#${state}`, verifier, CODE_CALLBACK_URL, state),
      ).toEqual({ type: 'failed' })
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ level: 'warn', channel: 'oauth' })
      expect(records[0]?.payload).toEqual({ status, errorType })
      for (const secret of [
        code,
        state,
        verifier,
        bodyText,
        'synthetic-access-value',
        'synthetic-refresh-value',
      ]) {
        expect(JSON.stringify(records)).not.toContain(secret)
      }
    } finally {
      globalThis.fetch = originalFetch
      __setLogTestSink(null)
      setLogLevel(level)
    }
  })
}

for (const [label, paste, reason] of [
  ['missing state', code, 'missing-state'],
  ['mismatched state', `${code}#old-state`, 'state-mismatch'],
  ['empty state', `${code}#`, 'empty-part'],
  ['empty code', `#${state}`, 'empty-part'],
  ['extra separator', `${code}#${state}#extra`, 'invalid-format'],
] as const) {
  test(`refuses a paste with ${label} before fetch`, async () => {
    const records: LogTestRecord[] = []
    const level = getLogLevel()
    const originalFetch = globalThis.fetch
    globalThis.fetch = Object.assign(
      async () => {
        throw new Error('Invalid paste must not call fetch')
      },
      { preconnect: originalFetch.preconnect },
    )
    setLogLevel('warn')
    __setLogTestSink((record) => records.push(record))
    try {
      expect(await exchange(paste, verifier, CODE_CALLBACK_URL, state)).toEqual(
        {
          type: 'failed',
        },
      )
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ level: 'warn', channel: 'oauth' })
      expect(records[0]?.payload).toEqual({ reason })
      expect(JSON.stringify(records)).not.toContain(paste)
    } finally {
      globalThis.fetch = originalFetch
      __setLogTestSink(null)
      setLogLevel(level)
    }
  })
}
