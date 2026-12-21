import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockRelayServer } from '../../../e2e-tests/src/mock-relay.ts'
import type { AccountStorage } from '../accounts.ts'
import { CacheKeepManager } from '../cachekeep.ts'
import {
  CatalogTrustRefusal,
  requireCatalogTrust,
  startCatalogTrust,
  withCatalogTrustRefusal,
} from '../catalog-trust-guard.ts'
import { logger } from '../logger.ts'
import { createClaudeModelFetch } from '../oauth-origin.ts'
import { type RelayConfig, sendViaRelay } from '../relay.ts'
import { RequestGzipLatch } from '../request-gzip.ts'
import {
  catalogTrustFixture,
  UNCHECKED,
  WITHDRAWN,
} from './catalog-trust-fixture.ts'

const MESSAGES = 'https://api.anthropic.com/v1/messages'
const originalFetch = globalThis.fetch
let trust: Awaited<ReturnType<typeof catalogTrustFixture>>

function stubFetch(respond: () => Response | Promise<Response>) {
  const sent: RequestInit[] = []
  globalThis.fetch = Object.assign(
    async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      sent.push(init ?? {})
      return respond()
    },
    { preconnect: originalFetch.preconnect },
  )
  return sent
}

beforeEach(async () => {
  trust = await catalogTrustFixture(startCatalogTrust)
})
afterEach(async () => {
  globalThis.fetch = originalFetch
  await trust.dispose()
})

test('a direct model fetch checks each send, including the gzip resend', async () => {
  await trust.publish('verified')
  let withdraw = false
  const sent = stubFetch(async () => {
    if (withdraw) await trust.publish('withdrawn')
    return new Response('proxy refused the body', { status: 415 })
  })
  const fetch = createClaudeModelFetch({
    requestGzipLatch: new RequestGzipLatch(join(tmpdir(), randomUUID())),
  })
  // Claude Code compresses bodies this large.
  const init = { method: 'POST', body: 'x'.repeat(4 * 1024 * 1024) }

  withdraw = true
  await expect(fetch(MESSAGES, init)).rejects.toThrow(WITHDRAWN)
  expect(sent).toHaveLength(1)
  expect(new Headers(sent[0]?.headers).get('content-encoding')).toBe('gzip')

  await expect(fetch(MESSAGES, init)).rejects.toThrow(WITHDRAWN)
  expect(sent).toHaveLength(1)

  await trust.publish('missing')
  await expect(
    createClaudeModelFetch()(MESSAGES, { method: 'POST', body: '{}' }),
  ).rejects.toThrow(UNCHECKED)
  expect(sent).toHaveLength(1)
})

const relayConfig = (
  url: string,
  transport: 'http' | 'websocket',
): RelayConfig => ({
  enabled: true,
  url,
  transport,
  token: 'relay-token',
  fallbackToDirect: true,
})

test.each(['http', 'websocket'] as const)(
  'a later request over the same %s relay session is refused without a direct fallback',
  async (transport) => {
    const upstream: string[] = []
    const provider = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (request) => {
        upstream.push(await request.text())
        return new Response('data: {"type":"message_stop"}\n\n', {
          headers: {
            'content-type': 'text/event-stream',
            'request-id': 'req_catalog_trust',
          },
        })
      },
    })
    const relay = new MockRelayServer()
    try {
      const { url } = await relay.start()
      const affinity = randomUUID()
      let authorizations = 0
      let fallbacks = 0
      const send = () =>
        sendViaRelay({
          config: relayConfig(url, transport),
          // The relay forwards to this loopback provider, never to Anthropic.
          input: new URL('/v1/messages', provider.url),
          init: { method: 'POST' },
          headers: new Headers(),
          body: JSON.stringify({
            model: 'claude-sonnet-5',
            stream: true,
            messages: [],
          }),
          affinity,
          optimisticResponse: true,
          fallback: async () => {
            fallbacks++
            return new Response('direct')
          },
          authorizeAttempt: async () => {
            authorizations++
            return {
              headers: new Headers({ authorization: 'Bearer synthetic' }),
            }
          },
        })
      await trust.publish('verified')
      expect(await (await send()).text()).toContain('message_stop')
      const before = { upstream: upstream.length, authorizations }

      await trust.publish('withdrawn')
      await expect(send()).rejects.toBeInstanceOf(CatalogTrustRefusal)
      await trust.publish('missing')
      await expect(send()).rejects.toThrow(UNCHECKED)
      expect({ upstream: upstream.length, authorizations }).toEqual(before)
      expect(fallbacks).toBe(0)
    } finally {
      await relay.stop()
      await provider.stop(true)
    }
  },
)

test('keep-warm stops the session before it asks for a credential', async () => {
  const storage: AccountStorage = {
    version: 1,
    accounts: [],
    claudeCache: { enabled: true, mode: 'hybrid' },
    cacheKeep: { enabled: true, always: true },
  }
  const target = {
    sessionId: 'catalog-trust-warm',
    url: MESSAGES,
    headers: new Headers(),
    bodyText: JSON.stringify({
      model: 'claude-haiku-4-5',
      max_tokens: 128,
      system: [
        { type: 'text', text: 'stable', cache_control: { type: 'ephemeral' } },
      ],
      messages: [{ role: 'user', content: 'warm' }],
    }),
  }
  let sends = 0
  let credentials = 0
  const manager = new CacheKeepManager({
    loadStorage: async () => storage,
    prepareHeaders: async (headers) => {
      credentials++
      return headers
    },
    fetchImpl: (async () => {
      sends++
      return Response.json({})
    }) as unknown as typeof fetch,
  })
  try {
    await trust.publish('verified')
    manager.track({ ...target, storage, cacheMode: 'hybrid' })
    expect(await manager.prewarmNow(target)).toMatchObject({ ok: true })
    await trust.publish('withdrawn')
    expect(await manager.prewarmNow(target)).toEqual({
      ok: false,
      refused: true,
      reason: 'catalog-withdrawn',
    })
    expect({ sends, credentials }).toEqual({ sends: 1, credentials: 1 })
  } finally {
    manager.stop()
  }
})

test('a refusal inside a request survives code that hides or relabels it', async () => {
  await trust.publish('withdrawn')
  const relabelled = withCatalogTrustRefusal(async () => {
    try {
      await requireCatalogTrust()
    } catch {
      throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })
    }
  })
  await expect(relabelled).rejects.toBeInstanceOf(CatalogTrustRefusal)
  const answeredEarlier = withCatalogTrustRefusal(async () => {
    await requireCatalogTrust().catch(() => {})
    return new Response('limited', { status: 429 })
  })
  await expect(answeredEarlier).rejects.toThrow(WITHDRAWN)
})

test('one line is logged per change, without the path or ids', async () => {
  const lines: unknown[][] = []
  const spies = (['info', 'warn'] as const).map((level) =>
    spyOn(logger, level).mockImplementation((...args) => {
      lines.push([level, ...args])
    }),
  )
  let state = 'verified'
  let now = 0
  startCatalogTrust({
    env: { CORTEXKIT_MODEL_FACTS_TRUST: '/private/trust.json' },
    now: () => now,
    readFile: async () =>
      JSON.stringify({ format: 'cortexkit-catalog-trust/v1', state, id: 'x' }),
  })
  try {
    for (state of ['verified', 'verified', 'withdrawn', 'withdrawn']) {
      await requireCatalogTrust().catch(() => {})
      now += 1_000
    }
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
  const message = ['catalog-trust', 'model catalog trust changed']
  expect(lines).toEqual([
    ['info', ...message, { sends: 'allowed' }],
    ['warn', ...message, { sends: 'refused', reason: 'withdrawn' }],
  ])
})

test('a plugin starting again keeps the check the process already has', async () => {
  await trust.publish('withdrawn')
  startCatalogTrust()
  await expect(requireCatalogTrust()).rejects.toThrow(WITHDRAWN)
})
