import { expect } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createEventSourceResponseHandler,
  jsonSchema,
} from '@ai-sdk/provider-utils'
import {
  createNativeAccountRuntime,
  custodyTombstoneOAuth,
  SERVER_SIDE_FALLBACK_BETA,
} from '@cortexkit/anthropic-auth-core'
import type { ScopedInventoryRow } from '@cortexkit/claustrum-client'
import type { Hooks, PluginInput } from '@opencode-ai/plugin'
import { createOpencodeClient } from '@opencode-ai/sdk'
import { $ } from 'bun'
import { createTestLifetimeSuite } from '../../../core/src/tests/test-lifetime.ts'
import { AnthropicAuthPlugin } from '../index'
import { drainSidebarWrites } from '../sidebar-state.ts'
import { migrateNativeOpencodeFixture } from './native-fixture.ts'
import { installDefaultFetchMock } from './test-fetch'

const lifetimes = createTestLifetimeSuite()
const test = lifetimes.test

const envKeys = [
  'OPENCODE_ANTHROPIC_AUTH_FILE',
  'OPENCODE_ANTHROPIC_AUTH_STATE_FILE',
  'OPENCODE_ANTHROPIC_AUTH_ROUTING_STATE_FILE',
  'OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE',
  'OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_CONNECTION_FILE',
  'OPENCODE_ANTHROPIC_AUTH_SIDEBAR_STATE_FILE',
  'OPENCODE_ANTHROPIC_AUTH_CACHEKEEP_REGISTRY_DIR',
  'OPENCODE_ANTHROPIC_AUTH_RPC_DIR',
  'CLAUDE_CONFIG_DIR',
  'OPENCODE_ANTHROPIC_AUTH_DISABLE_PROFILE_HYDRATION',
  'OPENCODE_AUTH_CONTENT',
] as const

const PRIMARY_ACCOUNT_ID = 'e84ca8b4-bd13-41e9-98e4-13f7b6690b7e'
const SLOT_ID = '874a76c0-309a-4ccb-9199-9106db83f521'
const SCOPED_ACCESS = 'sk-ant-oat01-scopedReadAccessToken0123456789'

const mainRow: ScopedInventoryRow = {
  id: 'oauth:anthropic',
  accountId: PRIMARY_ACCOUNT_ID,
  categories: ['anthropic-native'],
  serves: ['anthropic'],
  providerIds: [],
  chargeBasis: 'unknown',
  chargeBasisSource: 'unknown',
  credentialType: 'oauth',
  refreshAdapter: 'anthropic',
  operations: ['read'],
  state: 'active',
  recordVersion: 10,
  createdAtMs: null,
}

function hostContext(directory: string): PluginInput {
  const client = createOpencodeClient({
    baseUrl: 'http://opencode.invalid',
    fetch: async () => Response.json({ name: 'NotFound' }, { status: 404 }),
  })
  return {
    client,
    project: {
      id: 'oc1-fallback-credit-read',
      worktree: directory,
      time: { created: Date.now() },
    },
    directory,
    worktree: directory,
    serverUrl: new URL('http://opencode.invalid'),
    experimental_workspace: { register() {} },
    $,
  }
}

function failingStream(failure: unknown): ReadableStream<Uint8Array> {
  const prefix =
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_oc1_read","type":"message","role":"assistant","model":"claude-fable-5-2","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":1}}}\n\n' +
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n'
  let step = 0
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (step === 0) {
          step++
          controller.enqueue(new TextEncoder().encode(prefix))
          return
        }
        controller.error(failure)
      },
    },
    { highWaterMark: 0 },
  )
}

function sseResponse(body: ReadableStream<Uint8Array>) {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'request-id': 'req_oc1_read_fixture',
    },
  })
}

const eventStreamHandler = createEventSourceResponseHandler(jsonSchema({}))

async function readThroughAiSdk(response: Response) {
  const { value } = await eventStreamHandler({
    response,
    url: 'https://api.anthropic.com/v1/messages',
    requestBodyValues: {},
  })
  const reader = value.getReader()
  let items = 0
  let caught: unknown
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      items++
    }
  } catch (error) {
    caught = error
  }
  if (caught === undefined) throw new Error('Expected the body read to fail')
  return { items, error: caught as Error & { [key: string]: unknown } }
}

async function setupPlugin() {
  const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]))
  const savedFetch = globalThis.fetch
  const plugins = new Set<Hooks>()
  lifetimes.deferCleanup(async () => {
    await Promise.allSettled(
      [...plugins].map((plugin) =>
        Promise.resolve().then(() => plugin.dispose?.()),
      ),
    )
    plugins.clear()
    try {
      await drainSidebarWrites()
    } finally {
      globalThis.fetch = savedFetch
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
  installDefaultFetchMock()
  const root = await mkdtemp(join(tmpdir(), 'oc1-fallback-read-'))
  lifetimes.deferCleanup(() => rm(root, { recursive: true, force: true }))

  // Import a scoped-custody seat through the real offline migration so main
  // serves an OAuth token from getScoped with no token refresh in the test.
  const discovery = {
    listScoped: async () => ({
      view: 'migration-discovery',
      rows: [mainRow],
      grants: undefined,
      grantTuples: undefined,
    }),
    getScoped: async () => {
      throw new Error('Migration discovery must not read credential material')
    },
    reportAuthFailureScoped: async () => {
      throw new Error('Migration discovery must not report credentials')
    },
    close: () => {},
  }
  const fixture = await migrateNativeOpencodeFixture({
    root,
    lifetime: lifetimes,
    legacyConfig: {
      version: 1,
      mainAccountId: SLOT_ID,
      claustrum: {
        mode: 'claustrum',
        scopedRoster: true,
        primaryAccount: {
          credentialId: mainRow.id,
          accountId: PRIMARY_ACCOUNT_ID,
          state: 'active',
        },
      },
      accounts: [],
      quota: { enabled: false },
    },
    hostAuth: { anthropic: custodyTombstoneOAuth('anthropic') },
    custody: {
      connect: async () => discovery,
      enrollment: { token: 'aa'.repeat(32), token_generation: 1 },
    },
  })
  for (const [key, value] of Object.entries(fixture.env))
    process.env[key] = value
  process.env.OPENCODE_ANTHROPIC_AUTH_DISABLE_PROFILE_HYDRATION = '1'
  delete process.env.OPENCODE_AUTH_CONTENT

  const scopedClient = {
    listScoped: discovery.listScoped,
    getScoped: async (input: { credentialId: string }) => ({
      credentialId: input.credentialId,
      accountId: PRIMARY_ACCOUNT_ID,
      material: SCOPED_ACCESS,
      recordVersion: 10,
      expiresAtMs: Date.now() + 3_600_000,
    }),
    reportAuthFailureScoped: async () => {},
    close: () => {},
  }

  const creation = AnthropicAuthPlugin(hostContext(fixture.root), {
    scopedRosterPollIntervalMs: 0,
    cacheKeepAggregateRefreshIntervalMs: 0,
    tuiPickupTimeoutMs: 0,
    claustrumScopedConnect: async () => scopedClient as never,
  } as never)
  lifetimes.trackDetached(creation)
  const plugin = await creation
  plugins.add(plugin)
  const activation = JSON.parse(
    await readFile(fixture.hostAuthPath, 'utf8'),
  ).anthropic
  const loaded = (await plugin.auth?.loader?.(
    () => Promise.resolve(activation),
    {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'custom',
      env: [],
      options: {},
      models: {},
    } as never,
  )) as { fetch?: typeof fetch } | undefined
  if (!loaded?.fetch) throw new Error('Plugin did not install an auth fetch')

  let messageSends = 0
  return {
    fetch: loaded.fetch,
    setUpstreamFailure(failure: unknown) {
      globalThis.fetch = (async (input: unknown) => {
        const url = input instanceof Request ? input.url : String(input)
        if (url.includes('/v1/messages')) {
          messageSends++
          return sseResponse(failingStream(failure))
        }
        return Response.json({})
      }) as typeof fetch
    },
    messageSends: () => messageSends,
    async mainState() {
      const runtime = createNativeAccountRuntime({
        paths: fixture.paths,
        host: 'opencode',
      })
      try {
        const snapshot = await runtime.read()
        return snapshot.accounts.find((a) => a.id === 'main')
      } finally {
        runtime.close()
      }
    },
  }
}

function requestInit(afterToolResult: boolean) {
  const messages = afterToolResult
    ? [
        { role: 'user', content: 'run a step' },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_finished_1',
              name: 'noop',
              input: {},
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_finished_1',
              content: 'already done',
            },
          ],
        },
      ]
    : [{ role: 'user', content: 'hello' }]
  const body = {
    model: 'claude-fable-5-2',
    max_tokens: 64,
    stream: true,
    messages,
  }
  return {
    url: 'https://api.anthropic.com/v1/messages',
    init: {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-beta': SERVER_SIDE_FALLBACK_BETA,
      },
      body: JSON.stringify(body),
    },
  }
}

test('OpenCode 1 sees the ECONNRESET code on the response error and retries it as without the plugin', async () => {
  const p = await setupPlugin()
  const main = await p.mainState()
  if (main?.type !== 'oauth')
    throw new Error('Scoped seat did not create OAuth main')

  const secretPath = '/Users/ada/.local/share/opencode/pool.json'
  const bearer = 'sk-ant-oat01-oc1SecretBearerTokenABCDEF123456'
  const sentence = 'provider billing says account is delinquent today'

  for (const afterToolResult of [false, true]) {
    const req = requestInit(afterToolResult)
    p.setUpstreamFailure(
      Object.assign(new Error(`${secretPath} Bearer ${bearer}: ${sentence}`), {
        code: 'ECONNRESET',
      }),
    )
    const response = await p.fetch(req.url, req.init)
    expect(response.status).toBe(200)
    const wrapped = await readThroughAiSdk(response)
    const sendsAfterWrapped = p.messageSends()
    expect(wrapped.items).toBeGreaterThanOrEqual(1)

    // The same socket reset reaching OpenCode 1 without the plugin's body wrapper.
    const raw = sseResponse(
      failingStream(
        Object.assign(
          new Error('The socket connection was closed unexpectedly'),
          { code: 'ECONNRESET' },
        ),
      ),
    )
    const unwrapped = await readThroughAiSdk(raw)

    // Every field OpenCode 1's retry decision reads (isRetryable, statusCode,
    // message, responseBody, responseHeaders) matches an unwrapped ECONNRESET
    // break, and the plugin itself never re-sent the request body (so a tool
    // result already in the request is never replayed by the plugin).
    expect(wrapped.error.name).toBe(unwrapped.error.name)
    expect(wrapped.error.isRetryable).toBe(true)
    expect(wrapped.error.isRetryable).toBe(unwrapped.error.isRetryable)
    expect(wrapped.error.message).toBe(unwrapped.error.message)
    expect(wrapped.error.statusCode).toBe(unwrapped.error.statusCode)
    expect(wrapped.error.responseBody).toBe(unwrapped.error.responseBody)
    expect(wrapped.error.responseHeaders).toEqual(
      unwrapped.error.responseHeaders,
    )
    expect(p.messageSends()).toBe(sendsAfterWrapped)

    // The plugin's own body error carries the fixed text and the closed code,
    // with no original message, path, bearer token or provider sentence.
    const inner = wrapped.error.cause as
      | (Error & { code?: unknown })
      | undefined
    expect(inner).toBeInstanceOf(Error)
    expect(inner?.message).toBe('Could not read the response (ECONNRESET)')
    expect(inner?.code).toBe('ECONNRESET')
    expect(inner && Object.hasOwn(inner, 'cause')).toBe(false)
    for (const text of [
      inner?.message,
      inner?.stack ?? '',
      wrapped.error.message,
    ]) {
      expect(text).not.toContain(secretPath)
      expect(text).not.toContain(bearer)
      expect(text).not.toContain(sentence)
    }
  }
})

test('OpenCode 1 does not treat an unallowlisted read code as a retryable network error', async () => {
  const p = await setupPlugin()
  const req = requestInit(false)
  p.setUpstreamFailure(
    Object.assign(new Error("ENOENT: open '/Users/ada/private/pool.json'"), {
      code: 'ENOENT',
    }),
  )
  const response = await p.fetch(req.url, req.init)
  expect(response.status).toBe(200)
  const wrapped = await readThroughAiSdk(response)
  const unwrapped = await readThroughAiSdk(
    sseResponse(failingStream(new Error('body stream closed without code'))),
  )

  expect(wrapped.error.isRetryable).toBe(false)
  expect(wrapped.error.isRetryable).toBe(unwrapped.error.isRetryable)
  const inner = wrapped.error.cause as (Error & { code?: unknown }) | undefined
  expect(inner).toBeInstanceOf(Error)
  expect(inner?.message).toBe('Could not read the response')
  expect(inner && Object.hasOwn(inner, 'code')).toBe(false)
})
