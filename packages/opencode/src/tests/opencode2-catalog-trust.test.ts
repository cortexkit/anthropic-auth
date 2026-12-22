import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  CatalogTrustRefusal,
  startCatalogTrust,
} from '@cortexkit/anthropic-auth-core'
import {
  type OpenCode2HookContext,
  placeholderSecret,
} from '@cortexkit/common-auth/opencode2'
import type { SessionHooks } from '@opencode/plugin/promise/session'
import {
  catalogTrustFixture,
  UNCHECKED,
  WITHDRAWN,
} from '../../../core/src/tests/catalog-trust-fixture.ts'
import type { NativeAnthropicSource } from '../v2/adapter'
import { installNativeAnthropic } from '../v2/install'
import { preparedAnthropicCredential } from '../v2/ownership'

// These tests drive common-auth's real OpenCode 2 hooks, as the host does.

type Source = NativeAnthropicSource<never, { readonly version: number }>
type Hook = (input: unknown) => Promise<void> | void

const scope = {
  sessionID:
    'ses_oc2_catalog_trust' as SessionHooks['http.request']['sessionID'],
  agent: 'build' as SessionHooks['http.request']['agent'],
  model: {
    providerID:
      'anthropic' as SessionHooks['http.request']['model']['providerID'],
    id: 'claude-sonnet-5' as SessionHooks['http.request']['model']['id'],
  },
}

let trust: Awaited<ReturnType<typeof catalogTrustFixture>>
let cleanup: (() => Promise<void>) | undefined
beforeEach(async () => {
  trust = await catalogTrustFixture(startCatalogTrust)
})
afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
  await trust.dispose()
})

async function install(overrides: Partial<Source> = {}) {
  const hooks = new Map<string, Hook>()
  const counts = { chosen: 0, authorized: 0 }
  const hook: OpenCode2HookContext['session']['hook'] = async (
    name,
    callback,
  ) => {
    hooks.set(name, callback as unknown as Hook)
    return {
      dispose: async () => {
        hooks.delete(name)
      },
    }
  }
  const native = await installNativeAnthropic(
    { session: { hook } },
    {
      source: {
        chooseAccount: () => {
          counts.chosen++
          return 'main'
        },
        authorizeAccount: () => {
          counts.authorized++
          return {
            route: 'oauth',
            accessToken: 'sk-ant-oat01-synthetic',
            credentialId: 'synthetic-row',
            provenance: { version: 1 },
          }
        },
        ...overrides,
      } satisfies Source,
    },
    { credential: preparedAnthropicCredential },
  )
  cleanup = () => native.dispose()
  const run = async (name: string, input: unknown) => {
    const callback = hooks.get(name)
    if (!callback) throw new Error(`hook ${name} is not installed`)
    await callback(input)
  }
  return {
    counts,
    run,
    /** The request the host would put on the wire. */
    async send(kind: 'primary' | 'title' = 'primary') {
      const draft = {
        ...scope,
        kind,
        request: new Request('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${placeholderSecret('anthropic')}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'claude-sonnet-5',
            max_tokens: 128,
            messages: [{ role: 'user', content: 'Hello' }],
          }),
        }),
      }
      await run('http.request', draft)
      return draft.request
    },
  }
}

test('OC2 refuses primary and title requests before any credential is read', async () => {
  const host = await install()
  await trust.publish('verified')
  expect((await host.send()).headers.get('authorization')).toBe(
    'Bearer sk-ant-oat01-synthetic',
  )
  const before = { ...host.counts }
  await trust.publish('withdrawn')
  await expect(host.send()).rejects.toThrow(WITHDRAWN)
  await expect(host.send('title')).rejects.toBeInstanceOf(CatalogTrustRefusal)
  await trust.publish('verified', 'b'.repeat(32))
  await expect(host.send()).rejects.toThrow(WITHDRAWN)
  await trust.publish('first_release_pending')
  await expect(host.send()).rejects.toThrow(WITHDRAWN)
  await trust.publish('missing')
  await expect(host.send()).rejects.toThrow(UNCHECKED)
  expect(host.counts).toEqual(before)
})

test('OC2 refuses when the catalog is withdrawn while the request is prepared', async () => {
  const host = await install({
    requestOptions: async () => {
      await trust.publish('withdrawn')
      return {}
    },
  })
  await trust.publish('verified')
  await expect(host.send()).rejects.toThrow(WITHDRAWN)
})

test('OC2 stops the host retry of a failed send once the catalog is withdrawn', async () => {
  const host = await install({
    limitFromResponse: () => ({
      status: 429,
      reason: 'synthetic-limit',
    }),
  })
  await trust.publish('verified')
  const request = await host.send()
  await host.run('http.response', {
    ...scope,
    kind: 'primary',
    request,
    response: Response.json(
      { type: 'error', error: { type: 'rate_limit_error', message: 'slow' } },
      { status: 429, headers: { 'request-id': 'req_catalog_trust' } },
    ),
  })
  await trust.publish('withdrawn')
  const retry = {
    ...scope,
    attempt: 2,
    error: { type: 'api_error', message: 'slow', status: 429 },
    decision: { retry: true, delay: 1_000 },
  }
  await expect(host.run('retry', retry)).rejects.toThrow(WITHDRAWN)
  expect(retry.decision.retry).toBe(false)
  await expect(host.send()).rejects.toThrow(WITHDRAWN)
})

test('OC2 sends the same bytes with a trusted catalog as without the variables', async () => {
  const wire = async () => {
    const host = await install()
    const request = await host.send()
    const headers = Object.fromEntries(request.headers)
    // A random id per request.
    delete headers['x-client-request-id']
    const sent = { url: request.url, headers, body: await request.text() }
    await cleanup?.()
    cleanup = undefined
    return sent
  }
  trust.launchWithout()
  const without = await wire()
  await trust.publish('verified')
  expect(await wire()).toEqual(without)
})
