import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import * as core from '@cortexkit/anthropic-auth-core'
import {
  CacheKeepManager,
  logger,
  MessageThreadTracker,
  signRequestBody,
} from '@cortexkit/anthropic-auth-core'
import {
  type AssistantMessage,
  type Context,
  getSupportedThinkingLevels,
  type Provider,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { type AnthropicRequestBody, buildAnthropicRequest } from '../convert.ts'
import cortexKitPiAnthropicAuth from '../index'
import { closePiNativeRuntime, getPiNativeRuntime } from '../native.ts'
import { getPiAccountStoragePath } from '../paths.ts'
import {
  __sendPiAnthropicRequestForTest,
  getPiTrackedCacheKeepSessions,
  stopPiCacheKeep,
} from '../stream.ts'
import {
  fixtureAccountIdentity,
  saveNativePiFixture as provisionNativePiFixture,
} from './native-fixture.ts'

let tempDir: string | undefined
let fixtureWork: Promise<void> | undefined
const nativeEnv = [
  'CORTEXKIT_MODEL_FACTS',
  'PI_ANTHROPIC_AUTH_FILE',
  'PI_CODING_AGENT_DIR',
  'OPENCODE_ANTHROPIC_AUTH_STATE_FILE',
] as const
let previousNativeEnv: Array<string | undefined> = []
const originalFetch = globalThis.fetch

// Fable 5.1 is the family that carries mid-conversation effort markers, so it
// is the model that can observe what turn_start collected.
const fableModel = {
  id: 'claude-fable-5-1',
  name: 'Claude Fable 5.1',
  api: 'cortexkit-anthropic-messages',
  provider: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  reasoning: true,
  input: ['text'],
  cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
}
const messagesUrl = `${fableModel.baseUrl}/v1/messages`

function saveNativePiFixture(
  ...args: Parameters<typeof provisionNativePiFixture>
) {
  fixtureWork = provisionNativePiFixture(...args)
  return fixtureWork
}

beforeEach(async () => {
  previousNativeEnv = nativeEnv.map((key) => process.env[key])
  delete process.env.CORTEXKIT_MODEL_FACTS
  tempDir = await mkdtemp(join(tmpdir(), 'pi-native-index-'))
  const storagePath = join(tempDir, 'anthropic-auth.json')
  process.env.PI_ANTHROPIC_AUTH_FILE = storagePath
  process.env.PI_CODING_AGENT_DIR = tempDir
  process.env.OPENCODE_ANTHROPIC_AUTH_STATE_FILE = join(
    tempDir,
    'anthropic-auth-state.json',
  )
})

afterEach(async () => {
  const root = tempDir
  const storagePath = getPiAccountStoragePath()
  const pending = fixtureWork
  fixtureWork = undefined
  // A timed-out test may still be provisioning its disposable pool.
  await pending?.catch(() => {})
  await closePiNativeRuntime(storagePath)
  if (root) await rm(root, { recursive: true, force: true })
  if (tempDir !== root) return
  globalThis.fetch = originalFetch
  for (const [index, key] of nativeEnv.entries()) {
    const previous = previousNativeEnv[index]
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
  tempDir = undefined
})

function mockPi() {
  const providers = new Map<
    string,
    {
      models?: Array<Record<string, unknown>>
      getModels?: Provider['getModels']
      streamSimple?: (...args: any[]) => unknown
      stream?: (...args: any[]) => unknown
    }
  >()
  const events = new Map<string, (...args: any[]) => unknown>()
  const handlers = new Map<string, Array<(...args: any[]) => unknown>>()

  const pi = {
    registerCommand: () => {},
    registerProvider: (
      name: string | Provider,
      config?: {
        models?: Array<Record<string, unknown>>
        streamSimple?: (...args: any[]) => unknown
        stream?: (...args: any[]) => unknown
      },
    ) => {
      if (typeof name === 'string') {
        if (config) providers.set(name, config)
      } else {
        providers.set(name.id, {
          models: name.getModels().map((model) => ({ ...model })),
          getModels: name.getModels,
          streamSimple: name.streamSimple,
          stream: name.stream,
        })
      }
    },
    on: (name: string, handler: (...args: any[]) => unknown) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler])
      events.set(name, async (...args: any[]) => {
        let result: unknown
        for (const registered of handlers.get(name) ?? []) {
          result = await registered(...args)
          if (
            name === 'input' &&
            (result as { action?: string } | undefined)?.action === 'handled'
          )
            break
        }
        return result
      })
    },
  } as unknown as ExtensionAPI

  return { pi, providers, events, handlers }
}

test.each(['anthropic', 'other-provider'] as const)(
  'Pi turn start keeps the restored prefix until the %s request route is decided',
  async (route) => {
    await saveNativePiFixture({ version: 1, accounts: [] })
    const key = Symbol.for('cortexkit.routing')
    const globals = globalThis as Record<symbol, unknown>
    const original = globals[key]
    const reports: { kind: string; reason?: string }[] = []
    globals[key] = () => ({
      cache: () => null,
      report: (payload: (typeof reports)[number]) => reports.push(payload),
    })
    let manager: CacheKeepManager | undefined
    const tracked = CacheKeepManager.prototype.trackedSessions
    const capture = spyOn(
      CacheKeepManager.prototype,
      'trackedSessions',
    ).mockImplementation(function (this: CacheKeepManager) {
      manager = this
      return tracked.call(this)
    })
    try {
      await getPiTrackedCacheKeepSessions()
      capture.mockRestore()
      const { pi, events, handlers } = mockPi()
      await cortexKitPiAnthropicAuth(pi)
      const sessionId = `restored-${route}`
      const now = Date.now()
      expect(
        manager!.track({
          sessionId,
          url: messagesUrl,
          headers: new Headers(),
          bodyText: JSON.stringify({
            model: 'claude-opus-5-5',
            system: [
              {
                type: 'text',
                text: 'old prefix',
                cache_control: { type: 'ephemeral', ttl: '1h' },
              },
            ],
          }),
          storage: { version: 1, accounts: [], cacheKeep: { enabled: false } },
          cacheMode: 'hybrid',
          retained: {
            cacheExpiresAt: now + 3_600_000,
            nextPrewarmAt: now + 3_300_000,
            ttlMs: 3_600_000,
            lastTouchAt: now,
            lastTouchKind: 'response',
            policyState: {
              ownerSessionId: sessionId,
              planned: true,
              policy: { ttl: 'long', keep_warm: 'always' },
              lastRealRequestAt: now,
              warmsSinceLastRealRequest: 0,
              warmCostSoFar: 0,
              hasWarmed: false,
            },
          },
        }).tracked,
      ).toBe(true)
      await events.get('turn_start')?.(
        { type: 'turn_start' },
        {
          hasUI: false,
          model: {
            ...fableModel,
            provider: route === 'other-provider' ? 'openai' : 'anthropic',
          },
          sessionManager: {
            getSessionId: () => sessionId,
            getBranch: () => [],
            getEntries: () => [],
          },
        },
      )
      expect(manager!.trackedRequest(sessionId)).toBeDefined()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(
        reports.filter(({ kind }) => kind === 'cache_warm_stopped'),
      ).toEqual([])
      if (route === 'other-provider') {
        const inputHandlers = handlers.get('input') ?? []
        expect(inputHandlers.length).toBeGreaterThanOrEqual(1)
        for (const handler of inputHandlers)
          await handler(
            { type: 'input' },
            {
              hasUI: false,
              model: { ...fableModel, provider: 'openai' },
              sessionManager: { getSessionId: () => sessionId },
            },
          )
        expect(manager!.trackedRequest(sessionId)).toBeUndefined()
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(
          reports.filter(({ kind }) => kind === 'cache_warm_stopped'),
        ).toEqual([expect.objectContaining({ reason: 'session-ended' })])
      }
    } finally {
      capture.mockRestore()
      await stopPiCacheKeep()
      if (original === undefined) delete globals[key]
      else globals[key] = original
    }
  },
)

test('the keep-warm provider observer never transforms or refuses input', async () => {
  const { pi, handlers } = mockPi()
  await cortexKitPiAnthropicAuth(pi)
  const observer = handlers.get('input')!.at(-1)!
  const input = { type: 'input', text: 'original input', source: 'interactive' }
  expect(
    await observer(input, {
      model: { provider: 'openai' },
      sessionManager: {
        getSessionId: () => {
          throw new Error('host unavailable')
        },
      },
    }),
  ).toEqual({ action: 'continue' })
  expect(input.text).toBe('original input')
})

test('a Pi API-key request ends a restored target inside the request path without a turn hook', async () => {
  const storagePath = getPiAccountStoragePath()
  // Initialize account storage before setting mainAccountId to the API account.
  await saveNativePiFixture({ version: 1, accounts: [] }, storagePath)
  await saveNativePiFixture(
    {
      version: 1,
      mainAccountId: 'api-route',
      accounts: [
        {
          id: 'api-route',
          type: 'api',
          apiKey: 'test-api-key',
          baseURL: 'https://provider.example/anthropic',
          authHeader: 'x-api-key',
        },
      ],
    },
    storagePath,
  )
  const key = Symbol.for('cortexkit.routing')
  const globals = globalThis as Record<symbol, unknown>
  const original = globals[key]
  const reports: { kind: string; reason?: string }[] = []
  globals[key] = () => ({
    cache: () => null,
    report: (payload: (typeof reports)[number]) => reports.push(payload),
  })
  let manager: CacheKeepManager | undefined
  const tracked = CacheKeepManager.prototype.trackedSessions
  const capture = spyOn(
    CacheKeepManager.prototype,
    'trackedSessions',
  ).mockImplementation(function (this: CacheKeepManager) {
    manager = this
    return tracked.call(this)
  })
  try {
    await getPiTrackedCacheKeepSessions()
    capture.mockRestore()
    const now = Date.now()
    const sessionId = 'restored-api-request'
    expect(
      manager!.track({
        sessionId,
        url: messagesUrl,
        headers: new Headers(),
        cacheMode: 'hybrid',
        storage: { version: 1, accounts: [] },
        bodyText: JSON.stringify({
          model: 'claude-opus-5-5',
          system: [
            {
              type: 'text',
              text: 'old prefix',
              cache_control: { type: 'ephemeral', ttl: '1h' },
            },
          ],
        }),
        retained: {
          cacheExpiresAt: now + 3_600_000,
          nextPrewarmAt: now + 3_300_000,
          ttlMs: 3_600_000,
          policyState: {
            ownerSessionId: sessionId,
            planned: true,
            policy: { ttl: 'long', keep_warm: 'always' },
            lastRealRequestAt: now,
            warmsSinceLastRealRequest: 0,
            warmCostSoFar: 0,
            hasWarmed: false,
          },
        },
      }).tracked,
    ).toBe(true)
    const native = getPiNativeRuntime(storagePath)
    const snapshot = await native.view()
    const apiAccount = snapshot.accounts.find(
      (account) => account.id === 'api-route',
    )
    expect(apiAccount?.type).toBe('api')
    const response = await __sendPiAnthropicRequestForTest(
      {
        model: { ...fableModel, input: ['text', 'image'] },
        context: {
          messages: [{ role: 'user', content: 'hello', timestamp: now }],
        },
        storagePath,
        apiAccount,
        streamOptions: { sessionId },
      },
      {
        native,
        fetch: Object.assign(async () => Response.json({}), {
          preconnect: originalFetch.preconnect,
        }) as typeof fetch,
      },
    )
    await response.text()
    expect(manager!.trackedRequest(sessionId)).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reports.filter(({ kind }) => kind === 'cache_warm_stopped')).toEqual(
      [expect.objectContaining({ reason: 'session-ended' })],
    )
  } finally {
    capture.mockRestore()
    await stopPiCacheKeep()
    if (original === undefined) delete globals[key]
    else globals[key] = original
  }
})

describe('cortexKitPiAnthropicAuth provider registration', () => {
  test('Pi serializes the standalone Anthropic model list byte for byte', async () => {
    const { pi, providers } = mockPi()
    await cortexKitPiAnthropicAuth(pi)
    const bytes = JSON.stringify(
      providers
        .get('anthropic')
        ?.models?.filter(
          ({ id }) => id !== 'claude-opus-5-6' && id !== 'claude-sonnet-5-6',
        ),
    )
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      'cffc240b86f8be065c6f6d3dc79e0d75c93e2f266ec72c60df74389f34ee92fb',
    )
  })

  test('Pi applies hosted facts without changing the offered IDs, prices or missing models', async () => {
    const standalone = mockPi()
    await cortexKitPiAnthropicAuth(standalone.pi)
    const before = standalone.providers.get('anthropic')!.models!

    process.env.CORTEXKIT_MODEL_FACTS = fileURLToPath(
      new URL(
        '../../../core/src/tests/fixtures/model-facts.json',
        import.meta.url,
      ),
    )
    const { pi, providers } = mockPi()
    const debug = spyOn(logger, 'debug')
    try {
      await cortexKitPiAnthropicAuth(pi)
      const after = providers.get('anthropic')!.models!
      const find = (id: string) => after.find((model) => model.id === id)
      const levels = (id: string, models = after) =>
        getSupportedThinkingLevels(
          models.find((model) => model.id === id) as unknown as Parameters<
            typeof getSupportedThinkingLevels
          >[0],
        )
      const unchanged = ({
        id,
        cost,
        reasoning,
        api,
        baseUrl,
      }: Record<string, unknown>) => ({ id, cost, reasoning, api, baseUrl })
      expect(after.map(unchanged)).toEqual(before.map(unchanged))
      expect(find('claude-fable-5-1')).toMatchObject({
        name: 'Catalog Fable Existing',
        contextWindow: 654_321,
        maxTokens: 54_321,
        input: ['text'],
      })
      expect(levels('claude-fable-5-1')).toEqual(['medium'])
      expect(find('claude-fable-5-2')).toMatchObject({
        name: 'Catalog Fable Added',
        contextWindow: 1_000_000,
        maxTokens: 42_000,
        input: ['text', 'image'],
      })
      expect(levels('claude-fable-5-2')).toEqual(['low', 'max'])
      expect(levels('claude-opus-4-8')).toEqual(
        levels('claude-opus-4-8', before),
      )
      expect(levels('claude-haiku-5-5')).toEqual([])
      for (const id of ['claude-mythos-5-2', 'claude-opus-4-5']) {
        expect(find(id)).toEqual(before.find((model) => model.id === id))
      }
      expect(
        debug.mock.calls.filter(([channel]) => channel === 'model-facts'),
      ).toEqual([
        ['model-facts', 'Ignoring unsupported model effort'],
        ['model-facts', 'Ignoring unsupported model effort'],
      ])
    } finally {
      debug.mockRestore()
    }
  })

  test('Pi keeps its bundled thinking levels on rows without adaptive effort variants', async () => {
    const ids = [
      'claude-fable-5',
      'claude-sonnet-5',
      'claude-opus-4-8',
      'claude-opus-4-5',
      'claude-sonnet-4-5',
    ]
    const standalone = mockPi()
    await cortexKitPiAnthropicAuth(standalone.pi)
    const path = join(tempDir!, 'model-facts.json')
    await writeFile(
      path,
      JSON.stringify({
        schema: 1,
        models: Object.fromEntries(
          ids.map((id) => [
            `anthropic/${id}`,
            { reasoning_options: ['low', 'xhigh', 'max'] },
          ]),
        ),
      }),
    )
    process.env.CORTEXKIT_MODEL_FACTS = path
    const hosted = mockPi()
    await cortexKitPiAnthropicAuth(hosted.pi)
    const levels = ({ providers }: ReturnType<typeof mockPi>) =>
      Object.fromEntries(
        providers
          .get('anthropic')!
          .models!.filter((model) => ids.includes(String(model.id)))
          .map((model) => [
            model.id,
            getSupportedThinkingLevels(
              model as unknown as Parameters<
                typeof getSupportedThinkingLevels
              >[0],
            ),
          ]),
      )
    expect(Object.keys(levels(standalone))).toHaveLength(ids.length)
    expect(levels(hosted)).toEqual(levels(standalone))
  })

  test.each([
    [
      'Haiku 5.5 default',
      'claude-haiku-5-5',
      {},
      4096,
      { type: 'adaptive', display: 'summarized' },
      false,
    ],
    [
      'Haiku 5.5 above cap',
      'claude-haiku-5-5',
      { maxTokens: 8192 },
      4096,
      { type: 'adaptive', display: 'summarized' },
      false,
    ],
    [
      'Haiku 5.5 below cap',
      'claude-haiku-5-5',
      { maxTokens: 2048 },
      2048,
      { type: 'adaptive', display: 'summarized' },
      false,
    ],
    [
      'Haiku 5.5 live replacement',
      'claude-haiku-5-5',
      { maxTokens: 8192 },
      6144,
      { type: 'adaptive', display: 'summarized' },
      true,
    ],
    [
      'Sonnet 4.5 low',
      'claude-sonnet-4-5',
      { reasoning: 'low' },
      4096,
      { type: 'enabled', budget_tokens: 3072 },
      false,
    ],
    [
      'Opus 4.8 low',
      'claude-opus-4-8',
      { reasoning: 'low' },
      128_000,
      { type: 'enabled', budget_tokens: 4096 },
      false,
    ],
  ] as const)(
    'Pi sends the hosted output and thinking budget for %s',
    async (_label, id, options, maxTokens, thinking, replaceFacts) => {
      await saveNativePiFixture({
        version: 1,
        main: { type: 'opencode', provider: 'anthropic' },
        accounts: [],
      })
      const path = join(tempDir!, 'model-facts.json')
      await writeFile(
        path,
        JSON.stringify({
          schema: 1,
          models: {
            'anthropic/claude-haiku-5-5': { limit: { output: 4096 } },
            'anthropic/claude-sonnet-4-5': {
              limit: { output: 4096 },
              reasoning_options: ['low'],
            },
            'anthropic/claude-opus-4-8': { reasoning_options: ['low'] },
          },
        }),
      )
      process.env.CORTEXKIT_MODEL_FACTS = path
      const { pi, providers } = mockPi()
      let checked: Promise<void> | undefined
      const createReader = core.createModelFactsReader
      const captureCheck = replaceFacts
        ? spyOn(core, 'createModelFactsReader').mockImplementation(async () => {
            const reader = await createReader()
            return {
              get current() {
                return reader.current
              },
              check: () => (checked = reader.check()),
            }
          })
        : undefined
      try {
        await cortexKitPiAnthropicAuth(pi)
        await checked
      } finally {
        captureCheck?.mockRestore()
      }
      let sent: AnthropicRequestBody | undefined
      globalThis.fetch = mock(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = input.toString()
          if (url.includes('/api/claude_cli/bootstrap')) {
            return Response.json({
              oauth_account: { account_uuid: 'pi-facts-account' },
            })
          }
          if (init?.method !== 'POST' || !url.startsWith(messagesUrl))
            throw new Error(`unexpected request: ${init?.method} ${url}`)
          sent = JSON.parse(String(init.body))
          return new Response(
            [
              'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
              'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
              'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ].join(''),
          )
        },
      ) as unknown as typeof fetch

      const provider = providers.get('anthropic')!
      const model = provider.models!.find((candidate) => candidate.id === id)!
      if (replaceFacts) {
        const replacement = `${path}.next`
        await writeFile(
          replacement,
          JSON.stringify({
            schema: 1,
            models: {
              [`anthropic/${id}`]: {
                name: 'Updated Haiku',
                limit: { output: 6144 },
              },
            },
          }),
        )
        await rename(replacement, path)
        const readModel = () =>
          provider.getModels?.().find((row) => row.id === id)
        expect(readModel()?.maxTokens).toBe(4096)
        await checked
        expect(readModel()).toMatchObject({
          name: 'Updated Haiku',
          maxTokens: 6144,
        })
        await checked
        expect(model.maxTokens).toBe(4096)
      }
      const stream = provider.streamSimple!(
        model,
        { messages: [{ role: 'user', content: 'Test', timestamp: 0 }] },
        { apiKey: 'sk-ant-oat-test', ...options },
      ) as AsyncIterable<unknown>
      for await (const _event of stream) {
        // Drain the provider stream.
      }
      expect(sent).toBeDefined()
      expect({
        max_tokens: sent?.max_tokens,
        thinking: sent?.thinking,
      }).toEqual({
        max_tokens: maxTokens,
        thinking,
      })
    },
  )

  test('exposes Claude Sonnet 5 in the Pi Anthropic catalog', async () => {
    const { pi, providers } = mockPi()

    await cortexKitPiAnthropicAuth(pi)

    const anthropic = providers.get('anthropic')
    expect(anthropic).toBeDefined()

    const sonnet5 = anthropic?.models?.find(
      (model) => model.id === 'claude-sonnet-5',
    )
    expect(sonnet5).toMatchObject({
      id: 'claude-sonnet-5',
      name: 'Claude Sonnet 5',
      reasoning: true,
      input: ['text', 'image'],
      cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    })
  })

  test('exposes Claude Haiku 5.5 with adaptive efforts and the exact 100K price tier', async () => {
    const { pi, providers } = mockPi()
    await cortexKitPiAnthropicAuth(pi)
    const haiku55 = providers
      .get('anthropic')
      ?.models?.find((model) => model.id === 'claude-haiku-5-5')
    expect(haiku55).toMatchObject({
      id: 'claude-haiku-5-5',
      name: 'Claude Haiku 5.5',
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        xhigh: 'xhigh',
        max: 'max',
      },
      input: ['text', 'image'],
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      cost: {
        input: 0.1,
        output: 0.5,
        cacheRead: 0.01,
        cacheWrite: 0.125,
        tiers: [
          {
            inputTokensAbove: 100_000,
            input: 0.5,
            output: 2.5,
            cacheRead: 0.05,
            cacheWrite: 0.625,
          },
        ],
      },
    })
  })

  test('exposes Claude Sonnet 5.5 with native limits and prices', async () => {
    const { pi, providers } = mockPi()
    await cortexKitPiAnthropicAuth(pi)

    const sonnet55 = providers
      .get('anthropic')
      ?.models?.find((model) => model.id === 'claude-sonnet-5-5')
    expect(sonnet55).toMatchObject({
      id: 'claude-sonnet-5-5',
      name: 'Claude Sonnet 5.5',
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        xhigh: 'xhigh',
        max: 'max',
      },
      input: ['text', 'image'],
      cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    })
  })

  test('exposes Claude Fable 5.2 with its own price and limits in Pi', async () => {
    const { pi, providers } = mockPi()
    await cortexKitPiAnthropicAuth(pi)
    expect(providers.get('anthropic')?.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'claude-fable-5-2',
          name: 'Claude Fable 5.2',
          reasoning: true,
          cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
          contextWindow: 1_000_000,
          maxTokens: 128_000,
        }),
      ]),
    )
  })

  test('exposes Claude Fable and Mythos 5.1 in the Pi Anthropic catalog', async () => {
    const { pi, providers } = mockPi()

    await cortexKitPiAnthropicAuth(pi)

    const models = providers.get('anthropic')?.models ?? []
    expect(models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'claude-fable-5-1',
          name: 'Claude Fable 5.1',
          reasoning: true,
          cost: { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
          contextWindow: 1_000_000,
          maxTokens: 128_000,
        }),
        expect.objectContaining({
          id: 'claude-mythos-5-1',
          name: 'Claude Mythos 5.1',
          reasoning: true,
          cost: { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
          contextWindow: 1_000_000,
          maxTokens: 128_000,
        }),
      ]),
    )
  })

  test.each([
    [
      'claude-opus-5-6',
      'Claude Opus 5.6',
      { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    ],
    [
      'claude-sonnet-5-6',
      'Claude Sonnet 5.6',
      { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    ],
  ])(
    'exposes %s with adaptive-only thinking levels in Pi',
    async (id, name, cost) => {
      const { pi, providers } = mockPi()
      await cortexKitPiAnthropicAuth(pi)
      const model = providers
        .get('anthropic')
        ?.models?.find((row) => row.id === id)
      expect(model).toMatchObject({
        id,
        name,
        cost,
        reasoning: true,
        contextWindow: 1_000_000,
        maxTokens: 128_000,
      })
      expect(
        getSupportedThinkingLevels(
          model as unknown as Parameters<typeof getSupportedThinkingLevels>[0],
        ),
      ).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    },
  )

  test('exposes Claude Opus 5.5 in the Pi Anthropic catalog', async () => {
    const { pi, providers } = mockPi()

    await cortexKitPiAnthropicAuth(pi)

    const opus55 = providers
      .get('anthropic')
      ?.models?.find((model) => model.id === 'claude-opus-5-5')
    expect(opus55).toMatchObject({
      id: 'claude-opus-5-5',
      name: 'Claude Opus 5.5',
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        xhigh: 'xhigh',
        max: 'max',
      },
      input: ['text', 'image'],
      cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    })
    // Opus 5.5 is adaptive-only: every offered level is an API effort.
    expect(
      getSupportedThinkingLevels(
        opus55 as unknown as Parameters<typeof getSupportedThinkingLevels>[0],
      ),
    ).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      const { body } = await buildAnthropicRequest(
        'claude-opus-5-5',
        { messages: [], systemPrompt: '', tools: [] } as any,
        { reasoning: effort } as any,
        { enabled: false, mode: 'explicit' },
      )
      expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
      expect(body.output_config).toEqual({ effort })
    }
  })

  test('exposes Claude Opus 5 in the Pi Anthropic catalog', async () => {
    const { pi, providers } = mockPi()

    await cortexKitPiAnthropicAuth(pi)

    const opus5 = providers
      .get('anthropic')
      ?.models?.find((model) => model.id === 'claude-opus-5')
    expect(opus5).toMatchObject({
      id: 'claude-opus-5',
      name: 'Claude Opus 5',
      reasoning: true,
      input: ['text', 'image'],
      cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    })
  })
})

// Oh My Pi 18.x dropped SessionManager.buildContextEntries(); calling it threw
// on every turn, so no effort history was ever collected (issue #200). Only
// getSessionId/getBranch are assumed here — the accessors both hosts expose.
describe('cortexKitPiAnthropicAuth turn_start effort history', () => {
  test('carries transitions from a getBranch-only host into the request', async () => {
    if (!tempDir) throw new Error('Native index fixture is missing')
    const storagePath = join(tempDir, 'anthropic-auth.json')
    process.env.PI_ANTHROPIC_AUTH_FILE = storagePath
    await saveNativePiFixture(
      {
        version: 1,
        main: { type: 'opencode', provider: 'anthropic' },
        accounts: [],
      },
      storagePath,
    )

    const { pi, providers, events } = mockPi()
    await cortexKitPiAnthropicAuth(pi)

    // minimal -> low, then xhigh, with one assistant message between them.
    const branch = [
      { id: 't0', type: 'thinking_level_change', thinkingLevel: 'minimal' },
      { id: 'u1', type: 'message', message: { role: 'user' } },
      {
        id: 'a1',
        type: 'message',
        message: { role: 'assistant', timestamp: 0 },
      },
      { id: 't1', type: 'thinking_level_change', thinkingLevel: 'xhigh' },
      { id: 'u2', type: 'message', message: { role: 'user' } },
    ]
    const handler = events.get('turn_start')
    expect(handler).toBeDefined()
    await handler?.(
      { type: 'turn_start' },
      {
        sessionManager: {
          getSessionId: () => 'session-omp',
          getBranch: () => branch,
          getEntries: () => branch,
        },
      },
    )

    // Only the messages POST may be captured: if the stream path ever adds
    // another request (relay, quota, retry), this must fail loudly rather than
    // let the assertions below inspect that body instead.
    let requestBody: Record<string, unknown> | undefined
    globalThis.fetch = mock(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = input.toString()
        if (url.includes('/api/claude_cli/bootstrap')) {
          return new Response(
            JSON.stringify({
              oauth_account: { account_uuid: 'pi-turn-start-account' },
            }),
          )
        }
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method !== 'POST' || !url.startsWith(messagesUrl)) {
          throw new Error(`unexpected request: ${method} ${url}`)
        }
        expect(requestBody).toBeUndefined()
        requestBody = JSON.parse(String(init?.body))
        return new Response(
          [
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join(''),
          { status: 200 },
        )
      },
    ) as unknown as typeof fetch

    const stream = providers.get('anthropic')?.streamSimple?.(
      fableModel,
      {
        systemPrompt: 'test',
        tools: [],
        messages: [
          { role: 'user', content: 'first', timestamp: 0 },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'answer' }],
            timestamp: 0,
          },
          { role: 'user', content: 'second', timestamp: 0 },
        ],
      },
      { apiKey: 'sk-ant-oat-turn-start', sessionId: 'session-omp' },
    )
    for await (const _event of stream as AsyncIterable<unknown>) {
      // Drain the provider stream.
    }

    // The transitions the handler collected, as the request carries them: the
    // opening effort on the body and the later change as its own marker turn.
    expect(requestBody).toBeDefined()
    const sent = requestBody as { output_config: unknown; messages: unknown[] }
    expect(sent.output_config).toEqual({ effort: 'low' })
    expect(sent.messages[2]).toEqual({
      role: 'system',
      content: [],
      output_config: { effort: 'xhigh' },
    })
  })

  test('degrades to no transitions when the host session shape is unreadable', async () => {
    const { pi, events } = mockPi()
    await cortexKitPiAnthropicAuth(pi)

    const handler = events.get('turn_start')
    expect(handler).toBeDefined()
    const ctx = {
      sessionManager: {
        getSessionId: () => 'session-broken',
        getBranch: () => {
          throw new TypeError('getBranch is not a function')
        },
      },
    }

    expect(await handler?.({ type: 'turn_start' }, ctx)).toBeUndefined()
  })
})

async function auditPiPrimaryHarness(
  suffix: string,
  { modelId = fableModel.id, getBranch = (): unknown[] => [] } = {},
) {
  await saveNativePiFixture({ version: 1, accounts: [] })
  const runtime = await getPiNativeRuntime(getPiAccountStoragePath()).service()
  await runtime.updateSettings((settings) => ({
    ...settings,
    quota: { enabled: false },
    claudeCache: { enabled: false, mode: 'explicit' },
    cacheKeep: { enabled: false },
  }))
  const { pi, providers, events } = mockPi()
  await cortexKitPiAnthropicAuth(pi)
  const provider = providers.get('anthropic')
  if (!provider?.streamSimple) throw new Error('Missing registered Pi provider')
  const model = provider.models?.find((candidate) => candidate.id === modelId)
  if (!model) throw new Error(`Missing Pi model ${modelId}`)
  const sessionId = `audit-pi-${suffix}`
  const context: Context = {
    systemPrompt: 'test',
    tools: [
      {
        name: 'read',
        description: 'Read a file',
        parameters: {
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    ],
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Inspect the file' }],
        timestamp: 0,
      },
    ],
  }
  const turnContext = {
    hasUI: false,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch,
      getEntries: () => [],
    },
  }
  const options: SimpleStreamOptions = {
    sessionId,
    onPayload: (payload) => payload,
    onResponse: () => {},
    onProviderStreamEvent: () => {},
  }
  const sent: Array<{ body: Record<string, any>; betas: string }> = []
  let reply: 'call_1' | 'call_2' | 'answer' = 'answer'
  let toolPath = 'file'
  const frame = (type: string, data: unknown) =>
    `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.includes('/api/claude_cli/bootstrap'))
        return Response.json({
          oauth_account: { account_uuid: fixtureAccountIdentity('main') },
        })
      if (!url.includes('/v1/messages'))
        throw new Error('Unexpected primary-gate request')
      const text =
        init?.body instanceof Uint8Array
          ? gunzipSync(init.body).toString().trim()
          : String(init?.body)
      sent.push({
        body: JSON.parse(text),
        betas: new Headers(init?.headers).get('anthropic-beta') ?? '',
      })
      let output = frame('message_start', {
        type: 'message_start',
        message: {
          id: `msg_gate_${sent.length}`,
          model: model.id,
          content: [],
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      })
      if (reply === 'answer') {
        output += frame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        })
        output += frame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'answer' },
        })
      } else {
        output += frame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'tool_use',
            id: reply,
            name: 'Read',
            input: {},
          },
        })
        output += frame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: {
            type: 'input_json_delta',
            partial_json: JSON.stringify({ path: toolPath }),
          },
        })
      }
      output += frame('content_block_stop', {
        type: 'content_block_stop',
        index: 0,
      })
      output += frame('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: reply === 'answer' ? 'end_turn' : 'tool_use' },
        usage: { output_tokens: 1 },
      })
      output += frame('message_stop', { type: 'message_stop' })
      return new Response(output, {
        headers: {
          'content-type': 'text/event-stream',
          'request-id': `req_gate_${sent.length}`,
        },
      })
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch
  const contextFor = (sessionId: string) => ({
    ...turnContext,
    sessionManager: {
      ...turnContext.sessionManager,
      getSessionId: () => sessionId,
    },
  })
  const startFor = (id: string) =>
    events.get('turn_start')?.({ type: 'turn_start' }, contextFor(id))
  const settleFor = (id: string) =>
    events.get('agent_settled')?.({ type: 'agent_settled' }, contextFor(id))
  const start = () => startFor(sessionId)
  const settle = () => settleFor(sessionId)
  const send = async (
    history: Context,
    overrides: SimpleStreamOptions = options,
    raw = false,
  ) => {
    const call = raw ? provider.stream : provider.streamSimple
    if (!call) throw new Error('Missing Pi stream entry point')
    const stream = call(model, history, overrides) as {
      result(): Promise<AssistantMessage>
    }
    const result = await stream.result()
    expect(result.stopReason).not.toBe('error')
    return result
  }
  return {
    context,
    options,
    sent,
    start,
    settle,
    startFor,
    settleFor,
    send,
    setReply: (value: typeof reply) => {
      reply = value
    },
    setToolPath: (value: string) => {
      toolPath = value
    },
  }
}

type EffortBranchEntry = {
  id: string
  type: string
  message?: Context['messages'][number]
  thinkingLevel?: string
  firstKeptEntryId?: string
}

async function piEffortHarness(suffix: string, modelId = 'claude-opus-5-5') {
  const branch: EffortBranchEntry[] = []
  const reply = (text: string, timestamp: number): AssistantMessage => ({
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'cortexkit-anthropic-messages',
    provider: 'anthropic',
    model: modelId,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp,
  })
  const user = (
    content: string,
    timestamp: number,
  ): Context['messages'][number] => ({ role: 'user', content, timestamp })
  const append = (message: Context['messages'][number]) =>
    branch.push({ id: String(branch.length), type: 'message', message })
  const changeLevel = (thinkingLevel: string) =>
    branch.push({
      id: String(branch.length),
      type: 'thinking_level_change',
      thinkingLevel,
    })
  const h = await auditPiPrimaryHarness(suffix, {
    modelId,
    getBranch: () => branch,
  })
  const send = async (
    messages: Context['messages'],
    reasoning: 'medium' | 'high' | 'xhigh' = 'xhigh',
    onPayload?: SimpleStreamOptions['onPayload'],
  ) => {
    // The full request (not a thread delta) exposes the marker's absolute index.
    const answer = await h.send(
      { ...h.context, messages },
      { sessionId: h.options.sessionId, reasoning, onPayload },
    )
    const body = h.sent.at(-1)?.body
    if (!body) throw new Error('Pi did not send a request')
    return { body, answer }
  }
  changeLevel('high')
  return { ...h, branch, append, changeLevel, send, reply, user }
}

const xhighMarker = {
  role: 'system',
  content: [],
  output_config: { effort: 'xhigh' },
}

test('Pi Opus 5.5 pins a mid-turn effort change at the same boundary after turn_start', async () => {
  const h = await piEffortHarness('effort-tool-loop')
  const first = h.user('Please read a file', 1)
  h.append(first)
  await h.start()
  h.setReply('call_1')
  const opening = await h.send([first], 'high')
  expect(opening.body.output_config).toEqual({ effort: 'high' })
  expect(opening.answer.stopReason).toBe('toolUse')
  h.append(opening.answer)
  const result: Context['messages'][number] = {
    role: 'toolResult',
    toolCallId: 'call_1',
    toolName: 'read',
    content: [{ type: 'text', text: 'file contents' }],
    isError: false,
    timestamp: 2,
  }
  h.append(result)
  h.changeLevel('xhigh')
  h.setReply('answer')
  const history = [first, opening.answer, result]
  const midTurn = await h.send(history)
  h.append(midTurn.answer)
  await h.settle()
  const next = h.user('next user turn', 3)
  h.append(next)
  await h.start()
  const afterTurnStart = await h.send([...history, midTurn.answer, next])

  expect(midTurn.body.output_config).toEqual({ effort: 'high' })
  expect(afterTurnStart.body.output_config).toEqual(midTurn.body.output_config)
  for (const body of [midTurn.body, afterTurnStart.body]) {
    expect(body.messages[2]).toEqual(xhighMarker)
    expect(
      body.messages.filter((m: { role: string }) => m.role === 'system'),
    ).toEqual([xhighMarker])
  }
})

test('Pi Opus 5.5 puts the effort marker after the surviving reply in a summarized context', async () => {
  const h = await piEffortHarness('effort-summary')
  const retained = h.reply('last high answer', 4)
  for (const message of [
    h.user('earlier user message', 1),
    h.reply('summarized away', 2),
    h.user('user message summarized into message zero', 3),
    retained,
  ]) {
    h.append(message)
  }
  h.changeLevel('xhigh')
  const changedTurn = h.user('first xhigh question', 5)
  h.append(changedTurn)
  const xhighAnswer = h.reply('answer at xhigh', 6)
  h.append(xhighAnswer)
  const next = h.user('newest question', 7)
  h.append(next)
  await h.start()
  const { body } = await h.send([
    h.user('summary of the older messages', 3),
    { ...retained },
    changedTurn,
    xhighAnswer,
    next,
  ])

  expect(body.output_config).toEqual({ effort: 'high' })
  expect(body.messages[1]).toMatchObject({
    role: 'assistant',
    content: [{ text: 'last high answer' }],
  })
  expect(body.messages[2]).toEqual(xhighMarker)
  expect(body.messages[3]).toEqual({
    role: 'user',
    content: 'first xhigh question',
  })
})

test('Pi Opus 5.5 can rebase top-level effort after compaction', async () => {
  const h = await piEffortHarness('effort-compaction')
  const first = h.user('first question', 1)
  const firstAnswer = h.reply('answer at high', 2)
  h.append(first)
  h.append(firstAnswer)
  h.changeLevel('xhigh')
  const second = h.user('second question', 3)
  h.append(second)
  await h.start()
  const before = await h.send([first, firstAnswer, second])
  expect(before.body.output_config).toEqual({ effort: 'high' })
  expect(before.body.messages[2]).toEqual(xhighMarker)

  h.append(before.answer)
  h.branch.push({
    id: 'compaction',
    type: 'compaction',
    firstKeptEntryId: h.branch.find((entry) => entry.message === second)?.id,
  })
  const third = h.user('question after compaction', 4)
  h.append(third)
  await h.start()
  const compacted = await h.send([
    h.user('compaction summary', 3),
    second,
    before.answer,
    third,
  ])
  expect(compacted.body.output_config).toEqual({ effort: 'xhigh' })
  expect(compacted.body.messages[0]).toMatchObject({ role: 'user' })
  expect(
    compacted.body.messages.some((m: { role: string }) => m.role === 'system'),
  ).toBe(false)
})

/** Everything Anthropic caches, without the breakpoints that move each request. */
function cachedPrefix(body: Record<string, any>, messages?: number) {
  return JSON.parse(
    JSON.stringify(
      {
        tools: body.tools,
        system: body.system.slice(1),
        effort: body.output_config,
        messages: body.messages.slice(0, messages).map((message: any) => ({
          ...message,
          // A string and a lone text block are the same prompt.
          content:
            typeof message.content === 'string'
              ? [{ type: 'text', text: message.content }]
              : message.content,
        })),
      },
      (key, value) => (key === 'cache_control' ? undefined : value),
    ),
  )
}

test.each([
  { model: 'claude-opus-5-6', markers: true },
  { model: 'claude-opus-5', markers: true },
  { model: 'claude-sonnet-5', markers: false },
])(
  'Pi keeps the cached prefix when a compaction is recorded between two requests of a turn on $model',
  async ({ model, markers }) => {
    const h = await piEffortHarness('effort-mid-turn-compaction', model)
    const second = h.user('second question', 3)
    const secondAnswer = h.reply('answer at xhigh', 4)
    const third = h.user('question at medium', 5)
    h.changeLevel('xhigh')
    for (const message of [
      h.user('first question', 1),
      h.reply('summarized away', 2),
      second,
      secondAnswer,
    ])
      h.append(message)
    h.changeLevel('medium')
    h.append(third)
    await h.start()

    // Magic Context replaces the old messages in the request first and records
    // the compaction entry in the session afterwards.
    const history = [h.user('summary', 3), second, { ...secondAnswer }, third]
    h.setReply('call_1')
    const before = await h.send(history, 'medium')
    h.append(before.answer)
    h.branch.push({
      id: 'compaction',
      type: 'compaction',
      firstKeptEntryId: h.branch.find((entry) => entry.message === second)?.id,
    })
    const result: Context['messages'][number] = {
      role: 'toolResult',
      toolCallId: 'call_1',
      toolName: 'read',
      content: [{ type: 'text', text: 'file contents' }],
      isError: false,
      timestamp: 6,
    }
    h.append(result)
    history.push(before.answer, result)
    h.setReply('answer')
    const after = await h.send(history, 'medium')

    expect(cachedPrefix(after.body, before.body.messages.length)).toEqual(
      cachedPrefix(before.body),
    )
    const marks = (body: Record<string, any>) =>
      body.messages.flatMap((message: any, index: number) =>
        message.role === 'system'
          ? [[index, message.output_config.effort]]
          : [],
      )
    expect(before.body.output_config).toEqual({
      effort: markers ? 'xhigh' : 'medium',
    })
    expect(marks(before.body)).toEqual(markers ? [[3, 'medium']] : [])

    // A later level change adds its own marker and keeps everything before it.
    h.append(after.answer)
    await h.settle()
    h.changeLevel('high')
    const fourth = h.user('question at high', 7)
    h.append(fourth)
    history.push(after.answer, fourth)
    await h.start()
    const changed = await h.send(history, 'high')
    if (markers)
      expect(cachedPrefix(changed.body, after.body.messages.length)).toEqual(
        cachedPrefix(after.body),
      )
    expect(changed.body.output_config).toEqual({
      effort: markers ? 'xhigh' : 'high',
    })
    expect(marks(changed.body)).toEqual(
      markers
        ? [
            [3, 'medium'],
            [changed.body.messages.length - 2, 'high'],
          ]
        : [],
    )
  },
)

test('Pi sends the marker when onPayload removes an older assistant', async () => {
  const h = await piEffortHarness('effort-on-payload')
  const beforeChange = [
    h.user('first question', 1),
    h.reply('older answer', 2),
    h.user('second question', 3),
    h.reply('last high answer', 4),
  ]
  for (const message of beforeChange) h.append(message)
  h.changeLevel('xhigh')
  const newest = h.user('newest question', 5)
  h.append(newest)
  await h.start()
  const { body } = await h.send(
    [...beforeChange, newest],
    'xhigh',
    (payload) => {
      const body = payload as AnthropicRequestBody
      return {
        ...body,
        messages: body.messages.filter((_, index) => index !== 1),
      }
    },
  )
  expect(h.sent).toHaveLength(1)
  expect(body.output_config).toEqual({ effort: 'high' })
  expect(body.messages.map((m: { role: string }) => m.role)).toEqual([
    'user',
    'user',
    'assistant',
    'system',
    'user',
  ])
  expect(body.messages[3]).toEqual(xhighMarker)
})

test.each(['unknown', 'reordered'] as const)(
  'Pi Opus 5.5 pins effort and marks the newest user message when an assistant is %s',
  async (kind) => {
    const h = await piEffortHarness(`effort-fallback-${kind}`)
    const first = h.user('first question', 1)
    const firstAnswer = h.reply('first answer', 2)
    const second = h.user('second question', 3)
    const secondAnswer = h.reply('second answer', 4)
    for (const message of [first, firstAnswer, second, secondAnswer])
      h.append(message)
    h.changeLevel('xhigh')
    const queued = h.user('an earlier queued user message', 5)
    const newest = h.user('newest user message', 6)
    h.append(queued)
    h.append(newest)
    const history = [
      first,
      kind === 'unknown' ? { ...firstAnswer, timestamp: 9 } : secondAnswer,
      second,
      kind === 'unknown' ? secondAnswer : firstAnswer,
      queued,
      newest,
    ]
    const debug = spyOn(logger, 'debug')
    try {
      for (let request = 0; request < 2; request++) {
        await h.start()
        const { body } = await h.send(history)
        expect(body.output_config).toEqual({ effort: 'high' })
        expect(body.messages.at(-3)).toEqual({
          role: 'user',
          content: 'an earlier queued user message',
        })
        expect(body.messages.at(-2)).toEqual(xhighMarker)
        expect(body.messages.at(-1)).toMatchObject({ role: 'user' })
      }
      expect(
        debug.mock.calls.filter(([channel]) => channel === 'pi-effort'),
      ).toEqual([
        [
          'pi-effort',
          'Could not align Pi effort history',
          { sessionId: h.options.sessionId },
        ],
      ])
    } finally {
      debug.mockRestore()
    }
  },
)

test('audit primary gates: stock Pi three-step tool loop reuses the whole-turn lease', async () => {
  const h = await auditPiPrimaryHarness('tool-loop')
  await h.start()
  let history = h.context
  for (const id of ['call_1', 'call_2'] as const) {
    h.setReply(id)
    const reply = await h.send(history)
    expect(reply.stopReason).toBe('toolUse')
    history = {
      ...history,
      messages: [
        ...history.messages,
        reply,
        {
          role: 'toolResult',
          toolCallId: id,
          toolName: 'read',
          content: [{ type: 'text', text: `result ${id}` }],
          isError: false,
          timestamp: 1,
        },
      ],
    }
  }
  h.setReply('answer')
  await h.send(history)
  expect(h.sent.map((request) => request.body.thread?.type)).toEqual([
    'create',
    'continue',
    'continue',
  ])
  expect(h.sent[1]?.body.messages).toHaveLength(1)
  expect(h.sent[2]?.body.messages).toHaveLength(1)
})

test.each([
  'summary',
  'SDK warm',
  'missing callbacks',
  'raw call',
  'after settled',
])(
  'audit primary gates: Pi %s is stateless without disturbing the reply',
  async (kind) => {
    const h = await auditPiPrimaryHarness(kind)
    await h.start()
    const reply = await h.send(h.context)
    if (kind === 'after settled') await h.settle()
    const sideOptions: SimpleStreamOptions =
      kind === 'summary'
        ? { ...h.options, cacheRetention: 'none' }
        : kind === 'SDK warm'
          ? { ...h.options, maxTokens: 1 }
          : kind === 'missing callbacks'
            ? { sessionId: h.options.sessionId }
            : h.options
    await h.send(h.context, sideOptions, kind === 'raw call')
    expect(h.sent.at(-1)?.body.thread).toBeUndefined()
    expect(h.sent.at(-1)?.betas).not.toContain('message-threads-2026-08-12')
    if (kind === 'after settled') await h.start()
    await h.send({
      ...h.context,
      messages: [
        ...h.context.messages,
        reply,
        {
          role: 'user',
          content: [{ type: 'text', text: 'Next prompt' }],
          timestamp: 2,
        },
      ],
    })
    expect(h.sent.at(-1)?.body.thread).toEqual({
      type: 'continue',
      previous_message_id: 'msg_gate_1',
    })
  },
)

test('audit downstream refusal: Pi revokes a response aborted after raw EOF', async () => {
  const h = await auditPiPrimaryHarness('post-eof-abort')
  await h.start()
  const abort = new AbortController()
  const prepare = MessageThreadTracker.prototype.prepare
  let injected = false
  const spy = spyOn(
    MessageThreadTracker.prototype,
    'prepare',
  ).mockImplementation(function (this: MessageThreadTracker, input) {
    const prepared = prepare.call(this, input)
    if (input.session !== h.options.sessionId || injected) return prepared
    return {
      ...prepared,
      complete: (facts) => {
        prepared.complete(facts)
        injected = true
        abort.abort()
      },
    }
  })
  try {
    const aborted = await h.send(h.context, {
      ...h.options,
      signal: abort.signal,
    })
    expect(injected).toBe(true)
    expect(aborted.stopReason).toBe('aborted')
    const kept: AssistantMessage = {
      ...aborted,
      stopReason: 'stop',
      errorMessage: undefined,
    }
    await h.send({
      ...h.context,
      messages: [
        ...h.context.messages,
        kept,
        {
          role: 'user',
          content: [{ type: 'text', text: 'Next prompt' }],
          timestamp: 2,
        },
      ],
    })
    expect(h.sent.at(-1)?.body.thread).toEqual({ type: 'create' })
  } finally {
    spy.mockRestore()
  }
})

test('Pi signs the full round-engine template separately from the threaded wire body', async () => {
  // Tracking runs detached after the reply, once the session's keep-warm
  // claim is confirmed for this real turn, so wait for the call itself.
  let sessionId: string | undefined
  let markTracked!: () => void
  const tracked = new Promise<void>((resolve) => {
    markTracked = resolve
  })
  const original = CacheKeepManager.prototype.track
  const track = spyOn(CacheKeepManager.prototype, 'track').mockImplementation(
    function (this: CacheKeepManager, ...args: Parameters<typeof original>) {
      const result = original.apply(this, args)
      if (args[0].sessionId === sessionId) markTracked()
      return result
    },
  )
  try {
    const h = await auditPiPrimaryHarness('sign-once')
    sessionId = h.options.sessionId
    await h.start()
    await h.send(h.context)
    await tracked
    const template =
      track.mock.calls.findLast(
        ([request]) => request.sessionId === h.options.sessionId,
      )?.[0].bodyText ?? ''
    expect(template).not.toContain('cch=00000;')
    expect(await signRequestBody(template)).toBe(template)
    expect(JSON.parse(template).thread).toBeUndefined()
    const wire = JSON.stringify(h.sent[0]?.body ?? {})
    expect(JSON.parse(wire).thread).toEqual({ type: 'create' })
    expect(await signRequestBody(wire)).toBe(wire)
  } finally {
    track.mockRestore()
  }
})

test('recheck user text: stock Pi string prompts keep three consecutive requests reusable', async () => {
  const h = await auditPiPrimaryHarness('user-string-history')
  let history: Context = {
    ...h.context,
    messages: [{ role: 'user', content: 'First prompt', timestamp: 0 }],
  }
  for (let turn = 0; turn < 3; turn++) {
    await h.start()
    const reply = await h.send(history)
    await h.settle()
    history = {
      ...history,
      messages: [
        ...history.messages,
        reply,
        { role: 'user', content: `Prompt ${turn + 2}`, timestamp: turn + 1 },
      ],
    }
  }
  expect(h.sent.map((request) => request.body.thread?.type)).toEqual([
    'create',
    'continue',
    'continue',
  ])
})

test('recheck Pi leases: an unleased session cannot borrow another session turn', async () => {
  const h = await auditPiPrimaryHarness('unleased-session')
  await h.start()
  await h.send(h.context, {
    ...h.options,
    sessionId: `${h.options.sessionId}-other`,
  })
  expect(h.sent.at(-1)?.body.thread).toBeUndefined()
  await h.send(h.context)
  expect(h.sent.at(-1)?.body.thread).toEqual({ type: 'create' })
})

test.each(['another turn starts', 'another session settles'])(
  'recheck Pi leases: %s leaves the first session active',
  async (kind) => {
    const h = await auditPiPrimaryHarness(`concurrent-${kind}`)
    const firstId = h.options.sessionId
    if (!firstId) throw new Error('Missing session fixture')
    const secondId = `${firstId}-other`
    const secondOptions = { ...h.options, sessionId: secondId }
    let kept: AssistantMessage
    let previousId: string
    if (kind === 'another turn starts') {
      await h.startFor(firstId)
      kept = await h.send(h.context)
      previousId = 'msg_gate_1'
      await h.startFor(secondId)
      await h.send(h.context, secondOptions)
    } else {
      await h.startFor(secondId)
      await h.send(h.context, secondOptions)
      await h.startFor(firstId)
      kept = await h.send(h.context)
      previousId = 'msg_gate_2'
      await h.settleFor(secondId)
    }
    await h.send({
      ...h.context,
      messages: [
        ...h.context.messages,
        kept,
        { role: 'user', content: 'First session next', timestamp: 2 },
      ],
    })
    expect(h.sent.at(-1)?.body.thread).toEqual({
      type: 'continue',
      previous_message_id: previousId,
    })
    if (kind === 'another session settles') {
      await h.send(h.context, secondOptions)
      expect(h.sent.at(-1)?.body.thread).toBeUndefined()
    }
  },
)

test('recheck Pi ancestry: a callback-copying side anchor cannot continue primary history', async () => {
  const h = await auditPiPrimaryHarness('callback-copying-side-call')
  await h.start()
  h.setReply('call_1')
  const kept = await h.send(h.context)

  // Reusing a tool ID cannot disguise a side reply with different arguments.
  h.setToolPath('side-file')
  const side = await h.send(h.context, { ...h.options })
  expect(side.content).not.toEqual(kept.content)
  expect(h.sent.at(-1)?.body.thread).toEqual({ type: 'create' })
  expect(h.sent.at(-1)?.betas).toContain('message-threads-2026-08-12')

  h.setReply('answer')
  await h.send({
    ...h.context,
    messages: [
      ...h.context.messages,
      kept,
      {
        role: 'toolResult',
        toolCallId: 'call_1',
        toolName: 'read',
        content: [{ type: 'text', text: 'Primary file contents' }],
        isError: false,
        timestamp: 2,
      },
    ],
  })
  expect(h.sent.map((request) => request.body.thread?.type)).toEqual([
    'create',
    'create',
    'create',
  ])
  expect(h.sent.at(-1)?.body.messages).toHaveLength(3)
})
