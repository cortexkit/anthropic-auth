import { describe, expect, mock, spyOn } from 'bun:test'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  type AccountStorage,
  cacheKeepStoreDirectory,
  createNativeAccountRuntime,
  decideOpenCodeStateLayoutOnce,
  extractBillingHeaderCCH,
  getAccountStoragePath,
  getRequestGzipLatch,
  getRequestGzipLatchPath,
  hasValidRequestBodySignature,
  logger,
  MESSAGE_THREADS_BETA,
  nativePoolStoreLocks,
  type ProviderAccountUuid,
  RecoveryThinkingStore,
  resetBillingHeaderCCH,
  SERVER_FALLBACK_SIGNATURE_PREFIX,
  SERVER_SIDE_FALLBACK_BETA,
  signRequestBody,
  startCatalogTrust,
} from '@cortexkit/anthropic-auth-core'
import { acquireRefreshFileLock } from '@cortexkit/common-auth/fs'
import { catalogTrustFixture } from '../../../core/src/tests/catalog-trust-fixture.ts'
import { fixturePolicy } from '../../../e2e-tests/src/refusal-fixture-policy.ts'
import {
  RECOVERY_FAMILY,
  refusalThinkingReply,
  SOURCE_MODEL,
  TARGET_DIGEST,
  TARGET_MODEL,
  TARGET_SIGNATURE,
} from './fixtures/refusal-thinking'
import { getPluginTestHandles } from './plugin-test-handles'
import { createMockClient } from './support/opencode1-client.ts'
import {
  installLoaderSetup,
  setUserRefusalFallbackMode,
} from './support/opencode1-loader-setup.ts'
import {
  bindMainAccount,
  bindPoolAccounts,
  createFallbackStorage,
  getPlugin as getPluginWithCtx,
  replacePoolMainLogin,
  syntheticFallbackAccountUuid,
  syntheticMainAccountUuid,
  syntheticMainHostAuth,
  updatePoolRelay,
  useTempAccountFile as useTempAccountFileWithCtx,
  withNativeAdmission as withNativeAdmissionWithCtx,
} from './support/opencode1-pool-fixture.ts'
import type { PluginRuntimeOverrides } from './support/opencode1-test-context.ts'
import {
  createOpencode1Test,
  createOpencode1TestContext,
  getBodyLifetime,
  installOpencode1TestHooks,
} from './support/opencode1-test-context.ts'
import { extractUrl, MESSAGES_URL } from './test-fetch'

const testContext = createOpencode1TestContext()
installOpencode1TestHooks(testContext)
const test = createOpencode1Test(testContext)

function useTempAccountFile(
  storage: AccountStorage,
  mainHostAuth: {
    access: string
    refresh: string
    expires: number
  } = syntheticMainHostAuth(),
) {
  return useTempAccountFileWithCtx(testContext, storage, mainHostAuth)
}
function withNativeAdmission<Input, Init>(
  handler: (input: Input, init: Init) => unknown,
) {
  return withNativeAdmissionWithCtx(testContext, handler)
}
function getPlugin(
  client?: ReturnType<typeof createMockClient>,
  directory?: string,
  runtimeOverrides: PluginRuntimeOverrides = {},
): any {
  return getPluginWithCtx(testContext, client, directory, runtimeOverrides)
}

test('refusal quota fixture rejects a reading dropped while closing its writer', async () => {
  await useTempAccountFile(
    bindMainAccount(createFallbackStorage({ accounts: [] })),
  )
  const { paths, root } = testContext.migratedPool!
  const settingsFile = join(root, 'refusal-fixture-settings.jsonc')
  const runtime = createNativeAccountRuntime({
    paths,
    host: 'opencode',
    settingsFile,
    local: {
      async resolveIdentity() {
        return {
          accountUuid: syntheticMainAccountUuid,
          deviceId: 'fixture',
          sessionId: 'fixture',
        }
      },
    },
  })
  try {
    expect(
      (await runtime.authorizeLocal('main', { intent: 'serve' })).status,
    ).toBe('usable')
  } finally {
    await runtime.close()
  }

  const lock = await acquireRefreshFileLock({
    ...nativePoolStoreLocks(paths)[0]!,
    ttlMs: 60_000,
    renew: true,
  })
  if (!lock) throw new Error('Could not hold the fixture pool lock')
  try {
    const checkedAt = Date.now()
    const model = 'claude-opus-4-8'
    await expect(
      fixturePolicy(paths, 'opencode', settingsFile).quota({
        checkedAt,
        source: 'poll',
        scoped: [
          {
            id: `fixture-${model}`,
            modelName: model,
            title: model,
            modelId: model,
            usedPercent: 100,
            remainingPercent: 0,
            checkedAt,
          },
        ],
      }),
    ).rejects.toThrow(
      'Synthetic quota was not persisted for the fixture account',
    )
    await lock.assertOwned()
  } finally {
    await lock.release()
  }
})

describe('auth.loader', () => {
  installLoaderSetup(testContext)

  test('normalizes a server fallback response without session affinity, ignoring the removed OpenCode 1 switch', async () => {
    await useTempAccountFile(createFallbackStorage({ accounts: [] }))
    await setUserRefusalFallbackMode(testContext, 'server')
    const previous = process.env.OPENCODE_ANTHROPIC_AUTH_FALLBACK_MODE
    process.env.OPENCODE_ANTHROPIC_AUTH_FALLBACK_MODE = 'legacy'
    getBodyLifetime(testContext).deferCleanup(() => {
      if (previous === undefined)
        delete process.env.OPENCODE_ANTHROPIC_AUTH_FALLBACK_MODE
      else process.env.OPENCODE_ANTHROPIC_AUTH_FALLBACK_MODE = previous
    })
    const frame = (event: string, data: unknown) =>
      `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    const fallbackSse = [
      frame('message_start', {
        type: 'message_start',
        message: { id: 'msg_fallback', model: 'claude-opus-5' },
      }),
      frame('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'fallback',
          from: { model: 'claude-fable-5' },
          to: { model: 'claude-opus-5' },
        },
      }),
      frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
      frame('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: {
          output_tokens: 1,
          iterations: [
            {
              type: 'message',
              model: 'claude-fable-5',
              input_tokens: 1,
              output_tokens: 0,
            },
            {
              type: 'fallback_message',
              model: 'claude-opus-5',
              input_tokens: 1,
              output_tokens: 1,
            },
          ],
        },
      }),
      frame('message_stop', { type: 'message_stop' }),
    ].join('')
    let sentBody: Record<string, unknown> | undefined
    globalThis.fetch = mock(
      withNativeAdmission(
        (input: string | URL | Request, init?: RequestInit) => {
          if (!extractUrl(input).includes('/v1/messages')) {
            return Promise.resolve(new Response('{}', { status: 200 }))
          }
          sentBody = JSON.parse(String(init?.body))
          return Promise.resolve(new Response(fallbackSse, { status: 200 }))
        },
      ),
    ) as unknown as typeof fetch

    const plugin = await getPlugin()
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )
    const info = spyOn(logger, 'info').mockImplementation(() => {})
    try {
      const response = await result.fetch(MESSAGES_URL, {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-fable-5',
          stream: true,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      })
      const responseText = await response.text()

      expect(sentBody?.fallbacks).toBe('default')
      expect(responseText).not.toContain('"type":"fallback","from"')
      expect(responseText).toContain(SERVER_FALLBACK_SIGNATURE_PREFIX)
      const records = info.mock.calls.filter(
        ([channel]) => channel === 'server-fallback',
      )
      expect(records.map(([, , payload]) => payload)).toEqual([
        expect.objectContaining({
          session: null,
          servedModel: 'claude-opus-5',
        }),
      ])
    } finally {
      info.mockRestore()
    }
  })

  const assertServerFallbackTransitions = async (modelId: string) => {
    await useTempAccountFile(
      createFallbackStorage({
        accounts: [],
        quota: { enabled: false } as AccountStorage['quota'],
      }),
    )
    await setUserRefusalFallbackMode(testContext, 'server')
    const requestBodies: Array<Record<string, unknown>> = []
    const requestBetas: string[] = []
    let modelRequest = 0
    const frame = (event: string, data: unknown) =>
      `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    const fallbackSse = [
      frame('message_start', {
        type: 'message_start',
        message: { id: 'msg_fallback', model: 'claude-opus-5' },
      }),
      frame('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'fallback',
          from: { model: modelId },
          to: { model: 'claude-opus-5' },
        },
      }),
      frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
      frame('content_block_start', {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'text', text: '' },
      }),
      frame('content_block_delta', {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'fallback answer' },
      }),
      frame('content_block_stop', { type: 'content_block_stop', index: 1 }),
      frame('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: {
          output_tokens: 2,
          iterations: [
            {
              type: 'message',
              model: modelId,
              input_tokens: 100,
              output_tokens: 0,
            },
            {
              type: 'fallback_message',
              model: 'claude-opus-5',
              input_tokens: 100,
              output_tokens: 2,
            },
          ],
        },
      }),
      frame('message_stop', { type: 'message_stop' }),
    ].join('')
    const restoredSse = [
      frame('message_start', {
        type: 'message_start',
        message: { id: 'msg_restored', model: modelId },
      }),
      frame('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      }),
      frame('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'source answer' },
      }),
      frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
      frame('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: {
          output_tokens: 2,
          iterations: [
            {
              type: 'message',
              model: modelId,
              input_tokens: 100,
              output_tokens: 2,
            },
          ],
        },
      }),
      frame('message_stop', { type: 'message_stop' }),
    ].join('')

    globalThis.fetch = mock(
      withNativeAdmission(
        (input: string | URL | Request, init?: RequestInit) => {
          if (!extractUrl(input).includes('/v1/messages')) {
            return Promise.resolve(new Response('{}', { status: 200 }))
          }
          requestBodies.push(JSON.parse(String(init?.body)))
          requestBetas.push(
            new Headers(init?.headers).get('anthropic-beta') ?? '',
          )
          modelRequest++
          return Promise.resolve(
            new Response(modelRequest === 1 ? fallbackSse : restoredSse, {
              status: 200,
            }),
          )
        },
      ),
    ) as unknown as typeof fetch

    const mockClient = createMockClient([])
    const plugin = await getPlugin(mockClient)
    const result = await plugin.auth.loader(
      () =>
        Promise.resolve({
          type: 'oauth',
          access: 'sk-ant-oat01-main-access',
          refresh: 'main-refresh',
          expires: Date.now() + 100000,
        }),
      { models: {} },
    )
    const request = {
      method: 'POST',
      headers: { 'x-session-affinity': 'ses_server_fallback' },
      body: JSON.stringify({
        model: modelId,
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    }

    const info = spyOn(logger, 'info').mockImplementation(() => {})
    try {
      const fallbackResponse = await result.fetch(MESSAGES_URL, request)
      const fallbackResponseText = await fallbackResponse.text()
      expect(fallbackResponseText).toContain('fallback answer')
      expect(fallbackResponseText).not.toContain('"type":"fallback","from"')
      expect(fallbackResponseText).toContain(SERVER_FALLBACK_SIGNATURE_PREFIX)
      expect(requestBodies).toHaveLength(1)
      expect(requestBodies[0]?.fallbacks).toBe('default')
      expect(requestBetas[0]?.split(',')).toContain(SERVER_SIDE_FALLBACK_BETA)

      const nextResponse = await result.fetch(MESSAGES_URL, request)
      await expect(nextResponse.text()).resolves.toContain('source answer')
      expect(requestBodies.map((body) => body.model)).toEqual([
        modelId,
        modelId,
      ])
      expect(requestBodies[1]?.fallbacks).toBe('default')
      expect(
        info.mock.calls.filter(([channel]) => channel === 'server-fallback'),
      ).toHaveLength(1)
      await plugin.event?.({
        event: {
          type: 'session.idle',
          properties: { sessionID: 'ses_server_fallback' },
        },
      })
      expect(mockClient.session.promptAsync).not.toHaveBeenCalled()
    } finally {
      info.mockRestore()
    }
  }
  test.each(['claude-fable-5-1', 'claude-fable-5-2'])(
    'uses server-side fallback for %s without creating a recovery round or notice',
    assertServerFallbackTransitions,
  )

  test.each(['server', 'off', 'client'] as const)(
    '%s mode passes an unabsorbed refusal through without an OpenCode recovery round',
    async (mode) => {
      await useTempAccountFile(
        createFallbackStorage({
          accounts: [],
          claudeCache: { enabled: false },
          cacheKeep: { enabled: false },
        }),
      )
      await setUserRefusalFallbackMode(testContext, mode)
      const bodies: Record<string, unknown>[] = []
      const models: string[] = []
      let firstFable = true
      const refusalSse = [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_filtered"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal"},"usage":{"output_tokens":0}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join('')
      const successSse = [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ok"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join('')

      globalThis.fetch = mock(
        withNativeAdmission((input: any, init: any) => {
          const url = extractUrl(input)
          if (url.includes('/api/oauth/usage')) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  five_hour: { utilization: 0 },
                  seven_day: { utilization: 0 },
                }),
                { status: 200 },
              ),
            )
          }
          if (!url.includes('/v1/messages')) {
            return Promise.resolve(new Response('{}', { status: 200 }))
          }
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>
          if (body.max_tokens === 0) {
            return Promise.resolve(new Response('{}', { status: 200 }))
          }
          bodies.push(body)
          models.push(String(body.model))
          if (body.model === 'claude-fable-5' && firstFable) {
            firstFable = false
            return Promise.resolve(new Response(refusalSse, { status: 200 }))
          }
          return Promise.resolve(new Response(successSse, { status: 200 }))
        }),
      ) as unknown as typeof fetch

      const plugin = await getPlugin()
      const result = await plugin.auth.loader(
        () =>
          Promise.resolve({
            type: 'oauth',
            access: 'sk-ant-oat01-main-access',
            refresh: 'main-refresh',
            expires: Date.now() + 100000,
          }),
        { models: {} },
      )
      const request = {
        method: 'POST',
        headers: { 'x-session-affinity': 'ses_wedge' },
        body: JSON.stringify({
          model: 'claude-fable-5',
          max_tokens: 128_000,
          stream: true,
          system: [{ type: 'text', text: 'stable system' }],
          messages: [{ role: 'user', content: 'hello' }],
        }),
      }

      const filtered = await result.fetch(MESSAGES_URL, request)
      await expect(filtered.text()).resolves.toContain(
        '"stop_reason":"refusal"',
      )
      expect(models).toEqual(['claude-fable-5'])
      const second = await result.fetch(MESSAGES_URL, request)
      await second.text()
      expect(models).toEqual(['claude-fable-5', 'claude-fable-5'])
      expect(bodies.map((body) => body.fallbacks)).toEqual(
        mode === 'server' ? ['default', 'default'] : [undefined, undefined],
      )
    },
  )

  test('OpenCode 1 saves pending recovery thinking before plugin disposal returns', async () => {
    await useTempAccountFile(
      createFallbackStorage({ accounts: [], quota: { enabled: false } }),
    )
    await setUserRefusalFallbackMode(testContext, 'client')
    globalThis.fetch = mock(
      withNativeAdmission(
        (input: string | URL | Request, init?: RequestInit) =>
          extractUrl(input).includes('/v1/messages')
            ? refusalThinkingReply(JSON.parse(String(init?.body)).model)
            : Response.json({}),
      ),
    ) as unknown as typeof fetch
    const plugin = await getPlugin()
    const host = await plugin.auth.loader(
      () => Promise.resolve({ type: 'oauth', ...syntheticMainHostAuth() }),
      { models: {} },
    )
    const sessionID = 'ses_oc1_thinking_shutdown'
    const joined = await host.fetch(MESSAGES_URL, {
      method: 'POST',
      headers: { 'x-session-affinity': sessionID },
      body: JSON.stringify({
        model: SOURCE_MODEL,
        max_tokens: 256,
        stream: true,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })
    expect(await joined.text()).toBe(
      [
        `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_${SOURCE_MODEL}","model":"${SOURCE_MODEL}","usage":{"input_tokens":12}}}\n\n`,
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"synthetic","signature":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"synthetic-source-signature"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"thinking","thinking":"synthetic","signature":""}}\n\n',
        `event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"signature_delta","signature":"${TARGET_SIGNATURE}"}}\n\n`,
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":12,"output_tokens":2,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"cache_creation":{"ephemeral_5m_input_tokens":0,"ephemeral_1h_input_tokens":0}}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join(''),
    )
    await plugin.dispose()
    testContext.livePlugins.delete(plugin)

    const restarted = new RecoveryThinkingStore()
    await restarted.loadSession(sessionID)
    expect(restarted.peek(sessionID, RECOVERY_FAMILY)?.has(TARGET_DIGEST)).toBe(
      true,
    )
  })

  // A retry copies the refused body, so Opus 5 and Opus 4.8 receive a field the
  // plugin doesn't add for them. Anthropic accepts it there, but only with its
  // beta (checked live in December 2026).
  test('a refused first turn sends the retry the same binding control and beta as a signed history', async () => {
    await useTempAccountFile(
      createFallbackStorage({
        accounts: [],
        quota: { enabled: false },
      }),
    )
    await setUserRefusalFallbackMode(testContext, 'client')
    await writeFile(
      process.env.ANTHROPIC_AUTH_SETTINGS_FILE!,
      JSON.stringify({
        refusal_fallback: 'client',
        thinking_binding_prefix_mismatch_behavior: 'drop_block',
      }),
    )
    const sends: Array<{
      body: Record<string, unknown>
      headers: Headers
    }> = []
    globalThis.fetch = mock(
      withNativeAdmission(
        (input: string | URL | Request, init?: RequestInit) => {
          if (!extractUrl(input).includes('/v1/messages'))
            return Response.json({})
          const body = JSON.parse(String(init?.body))
          sends.push({ body, headers: new Headers(init?.headers) })
          return refusalThinkingReply(body.model)
        },
      ),
    ) as unknown as typeof fetch
    const plugin = await getPlugin()
    const host = await plugin.auth.loader(
      () => Promise.resolve({ type: 'oauth', ...syntheticMainHostAuth() }),
      { models: {} },
    )
    const retryFor = async (sessionID: string, messages: unknown[]) => {
      const before = sends.length
      const response = await host.fetch(MESSAGES_URL, {
        method: 'POST',
        headers: { 'x-session-affinity': sessionID },
        body: JSON.stringify({
          model: SOURCE_MODEL,
          max_tokens: 256,
          stream: true,
          messages,
        }),
      })
      await response.text()
      const [source, retry] = sends.slice(before)
      expect(source?.body.model).toBe(SOURCE_MODEL)
      expect(retry?.body).toMatchObject({
        model: TARGET_MODEL,
        thinking: {
          type: 'adaptive',
          block_binding: { prefix_mismatch_behavior: 'drop_block' },
        },
      })
      return retry?.headers.get('anthropic-beta')
    }
    const question = { role: 'user', content: 'Hello' }
    const firstTurn = await retryFor('ses_binding_first', [question])
    expect(firstTurn?.split(',')).toContain(
      'thinking-binding-controls-2026-08-01',
    )
    expect(
      await retryFor('ses_binding_signed', [
        question,
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'plan', signature: 'signed-plan' },
            { type: 'text', text: 'Answer' },
          ],
        },
        { role: 'user', content: 'Next' },
      ]),
    ).toBe(firstTurn)
  })

  test.each([
    'first',
    'selection roster changes',
    'stateless',
    'auxiliary',
    'auxiliary with cache',
  ] as const)(
    'client refusal retry bills each cache chain: %s',
    async (scenario) => {
      const stateless = scenario === 'stateless'
      const auxiliary = scenario.startsWith('auxiliary')
      const cachedExtra = scenario === 'auxiliary with cache'
      const rosterChanges = scenario === 'selection roster changes'
      const pool = createFallbackStorage({
        ...(stateless && {
          main: {
            type: 'opencode',
            provider: 'anthropic',
            profile: {
              tier: 'default_claude_max_20x',
              orgType: 'claude_max',
              checkedAt: Date.now(),
              providerAccountUuid:
                '9e28294f-fff0-4b08-88ad-a189812c7c40' as ProviderAccountUuid,
            },
          },
        }),
        ...(!rosterChanges && { accounts: [] }),
        quota: { enabled: false },
      })
      await useTempAccountFile(rosterChanges ? bindPoolAccounts(pool) : pool)
      await setUserRefusalFallbackMode(testContext, 'client')
      const credit = 'credit_only_for_this_retry_987'
      const sends: Array<{ body: string; headers: Headers }> = []
      const reports: Record<string, unknown>[] = []
      const asks: Record<string, unknown>[] = []
      const routingKey = Symbol.for('cortexkit.routing')
      const globals = globalThis as Record<symbol, unknown>
      const previousRouting = globals[routingKey]
      globals[routingKey] = () => ({
        ...(rosterChanges && {
          accountFor: async (request: Record<string, unknown>) => {
            asks.push(request)
            if (asks.length === 1)
              return {
                refused: {
                  code: 'account_selection_refused',
                  routing_code: 'account_selection_unavailable',
                  retry_after_secs: 1,
                },
              }
            return {
              account_id: syntheticMainAccountUuid,
              credential_id: 'local',
            }
          },
        }),
        report: (row: Record<string, unknown>) => {
          if (row.kind === 'billing') reports.push(row)
        },
      })
      getBodyLifetime(testContext).deferCleanup(() => {
        if (previousRouting === undefined) delete globals[routingKey]
        else globals[routingKey] = previousRouting
      })
      const refusal = [
        {
          type: 'message_start',
          message: {
            id: 'msg_source',
            model: 'claude-fable-5-2',
            usage: { input_tokens: 12 },
          },
        },
        {
          type: 'message_delta',
          delta: {
            stop_reason: 'refusal',
            stop_details: {
              type: 'refusal',
              category: 'cyber',
              fallback_credit_token: credit,
            },
          },
          usage: { output_tokens: 1 },
        },
        { type: 'message_stop' },
      ]
        .map(
          (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join('')
      globalThis.fetch = mock(
        withNativeAdmission(
          (input: string | URL | Request, init?: RequestInit) => {
            const url = extractUrl(input)
            if (url.includes('/api/oauth/usage'))
              return Response.json({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
              })
            if (!url.includes('/v1/messages')) return Response.json({})
            const body = String(init?.body)
            if (JSON.parse(body).max_tokens === 0) return Response.json({})
            sends.push({ body, headers: new Headers(init?.headers) })
            if (stateless && sends.length === 1)
              return Response.json(
                {
                  error: {
                    type: 'invalid_request_error',
                    details: { error_code: 'thread_unsupported_request' },
                  },
                },
                { status: 400 },
              )
            return sends.length === (stateless ? 2 : 1)
              ? new Response(refusal, {
                  headers: {
                    'content-type': 'text/event-stream',
                    'anthropic-ratelimit-unified-5h-utilization': '0',
                    'anthropic-ratelimit-unified-7d-utilization': '0',
                  },
                })
              : cachedExtra
                ? refusalThinkingReply('claude-opus-4-8')
                : Response.json(
                    {
                      type: 'error',
                      error: {
                        type: 'rate_limit_error',
                        message: `Rejected ${credit}`,
                      },
                    },
                    { status: 429 },
                  )
          },
        ),
      ) as unknown as typeof fetch

      const plugin = await getPlugin(undefined, undefined, {
        now: () => Date.now(),
      })
      if (rosterChanges) {
        const { nativeAccounts } = getPluginTestHandles(plugin)
        const read = nativeAccounts.read.bind(nativeAccounts)
        const spy = spyOn(nativeAccounts, 'read').mockImplementation(
          async (...args) => {
            const snapshot = await read(...args)
            return asks.length > 0
              ? snapshot
              : {
                  ...snapshot,
                  accounts: snapshot.accounts.filter(
                    (account) => account.id !== 'fallback-1',
                  ),
                }
          },
        )
        getBodyLifetime(testContext).deferCleanup(() => {
          spy.mockRestore()
        })
      }
      const host = await plugin.auth.loader(
        () => Promise.resolve({ type: 'oauth', ...syntheticMainHostAuth() }),
        { models: {} },
      )
      const response: Response = await host.fetch(MESSAGES_URL, {
        method: 'POST',
        headers: {
          'x-session-affinity': `ses_client_retry_429_${scenario}`,
          ...(auxiliary && {
            'x-parent-session-id': 'ses_parent',
          }),
        },
        body: JSON.stringify({
          model: 'claude-fable-5-2',
          max_tokens: 128_000,
          stream: true,
          messages: [
            {
              role: 'user',
              content: cachedExtra
                ? [
                    {
                      type: 'text',
                      text: 'hello',
                      cache_control: { type: 'ephemeral' },
                    },
                  ]
                : 'hello',
            },
          ],
        }),
      })
      expect(response.status).toBe(200)
      const text = await response.text()
      if (cachedExtra) expect(text).toContain(TARGET_SIGNATURE)
      else expect(text.match(/"stop_reason":"refusal"/g)).toHaveLength(1)
      expect(text.match(/"type":"message_stop"/g)).toHaveLength(1)
      expect(text).not.toContain('event: error')
      expect(text).not.toContain(credit)
      expect(sends).toHaveLength(stateless ? 3 : 2)
      const [source, retry] = sends.slice(-2)
      expect(JSON.parse(source!.body)).not.toHaveProperty(
        'fallback_credit_token',
      )
      expect(JSON.parse(retry!.body)).toMatchObject({
        model: 'claude-opus-4-8',
        fallback_credit_token: credit,
      })
      expect(await hasValidRequestBodySignature(retry!.body)).toBe(true)
      const sourceHeaders = new Headers(source!.headers)
      sourceHeaders.delete('authorization')
      const retryHeaders = new Headers(retry!.headers)
      retryHeaders.delete('authorization')
      expect([...retryHeaders]).toEqual([...sourceHeaders])
      await Bun.sleep(10)
      const first = { continued: false, reason: 'first' }
      const rejected = { continued: false, reason: 'rejected' }
      const notChained = { continued: false, reason: 'not_chained' }
      expect(sends.map(({ body }) => JSON.parse(body).thread?.type)).toEqual(
        stateless
          ? ['create', undefined, undefined]
          : auxiliary
            ? [undefined, undefined]
            : ['create', 'create'],
      )
      expect(
        reports.map(({ status, cache }) => [
          status,
          (cache as { chain?: unknown } | undefined)?.chain,
        ]),
      ).toEqual(
        stateless
          ? [
              [400, first],
              [200, rejected],
              [429, rejected],
            ]
          : auxiliary
            ? cachedExtra
              ? [
                  [200, notChained],
                  [200, notChained],
                ]
              : [
                  [200, undefined],
                  [429, undefined],
                ]
            : [
                [200, first],
                [429, first],
              ],
      )
      const [refused, failed] = reports.slice(-2)
      const billingId = (
        refused?.fallback as { host_request_id?: string } | undefined
      )?.host_request_id
      if (!cachedExtra) {
        expect(typeof billingId).toBe('string')
        expect(refused?.fallback).toMatchObject({ role: 'refused' })
        expect(failed).toMatchObject({ outcome: 'failed' })
        expect(failed).not.toHaveProperty('fallback')
        expect(JSON.stringify(reports)).not.toContain(credit)
      }
      if (rosterChanges) {
        const [first, second] = asks
        const firstId = first?.request_id
        const secondId = second?.request_id
        const main = {
          account_id: syntheticMainAccountUuid,
          credential_id: 'local',
        }
        const fallback = {
          account_id: syntheticFallbackAccountUuid(0),
          credential_id: 'local',
        }
        expect(first).toMatchObject({
          waits_for_selection: true,
          candidates: { accounts: [main] },
        })
        expect(second).toMatchObject({
          waits_for_selection: true,
          candidates: { accounts: expect.arrayContaining([main, fallback]) },
        })
        if (typeof firstId !== 'string' || typeof secondId !== 'string')
          throw new Error('Both selection asks must carry a request id')
        expect(secondId).not.toBe(firstId)
        expect(billingId).toBe(firstId)
      }
      for (const row of reports) expect(row).not.toHaveProperty('cacheChain')
    },
  )

  // The verified case shows that this reply does get a fallback send.
  test.each(['verified', 'withdrawn'] as const)(
    'a refused reply is retried only while the catalog is trusted: %s',
    async (state) => {
      const trust = await catalogTrustFixture(startCatalogTrust)
      getBodyLifetime(testContext).deferCleanup(() => trust.dispose())
      await trust.publish('verified')
      await useTempAccountFile(
        createFallbackStorage({ accounts: [], quota: { enabled: false } }),
      )
      await setUserRefusalFallbackMode(testContext, 'client')
      const sends: string[] = []
      globalThis.fetch = mock(
        withNativeAdmission(
          async (input: string | URL | Request, init?: RequestInit) => {
            const url = extractUrl(input)
            if (url.includes('/api/oauth/usage'))
              return Response.json({
                five_hour: { utilization: 0 },
                seven_day: { utilization: 0 },
              })
            if (!url.includes('/v1/messages')) return Response.json({})
            const { model } = JSON.parse(String(init?.body))
            sends.push(model)
            await trust.publish(state)
            return new Response(
              [
                {
                  type: 'message_start',
                  message: {
                    id: 'msg_refused',
                    model,
                    usage: { input_tokens: 12 },
                  },
                },
                {
                  type: 'message_delta',
                  delta: {
                    stop_reason: 'refusal',
                    stop_details: {
                      type: 'refusal',
                      category: 'cyber',
                      fallback_credit_token: 'catalog_refusal_credit',
                    },
                  },
                  usage: { output_tokens: 1 },
                },
                { type: 'message_stop' },
              ]
                .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                .join(''),
              {
                headers: {
                  'content-type': 'text/event-stream',
                  'anthropic-ratelimit-unified-5h-utilization': '0',
                  'anthropic-ratelimit-unified-7d-utilization': '0',
                },
              },
            )
          },
        ),
      ) as unknown as typeof fetch
      const plugin = await getPlugin(undefined, undefined, {
        now: () => Date.now(),
      })
      const host = await plugin.auth.loader(
        () => Promise.resolve({ type: 'oauth', ...syntheticMainHostAuth() }),
        { models: {} },
      )
      const response: Response = await host.fetch(MESSAGES_URL, {
        method: 'POST',
        headers: { 'x-session-affinity': `ses_catalog_refusal_${state}` },
        body: JSON.stringify({
          model: 'claude-fable-5-2',
          max_tokens: 128_000,
          stream: true,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      })
      expect(await response.text()).toContain('"stop_reason":"refusal"')
      expect(sends).toEqual(
        state === 'withdrawn'
          ? ['claude-fable-5-2']
          : ['claude-fable-5-2', 'claude-opus-4-8'],
      )
    },
  )

  test('a newer primary makes the older refusal stand without a retry', async () => {
    await useTempAccountFile(createFallbackStorage({ accounts: [] }))
    await setUserRefusalFallbackMode(testContext, 'client')
    const older =
      Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const encoder = new TextEncoder()
    const frame = (type: string, fields = {}) =>
      encoder.encode(`data: ${JSON.stringify({ type, ...fields })}\n\n`)
    const sends: string[] = []
    const headers = {
      'content-type': 'text/event-stream',
      'anthropic-ratelimit-unified-5h-utilization': '0',
      'anthropic-ratelimit-unified-7d-utilization': '0',
    }
    globalThis.fetch = mock(
      withNativeAdmission(
        (input: string | URL | Request, init?: RequestInit) => {
          const url = extractUrl(input)
          if (url.includes('/api/oauth/usage'))
            return Response.json({
              five_hour: { utilization: 0 },
              seven_day: { utilization: 0 },
            })
          if (!url.includes('/v1/messages')) return Response.json({})
          const { model, max_tokens } = JSON.parse(String(init?.body))
          if (max_tokens === 0) return Response.json({})
          sends.push(model)
          const deferred = sends.length === 1
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  frame('message_start', {
                    message: {
                      id: deferred ? 'msg_older' : 'msg_newer',
                      model,
                      usage: { input_tokens: 3 },
                    },
                  }),
                )
                if (deferred) older.resolve(controller)
                else {
                  controller.enqueue(
                    frame('message_delta', {
                      delta: { stop_reason: 'end_turn' },
                    }),
                  )
                  controller.enqueue(frame('message_stop'))
                  controller.close()
                }
              },
            }),
            { headers },
          )
        },
      ),
    ) as unknown as typeof fetch
    const plugin = await getPlugin()
    const host = await plugin.auth.loader(
      () => Promise.resolve({ type: 'oauth', ...syntheticMainHostAuth() }),
      { models: {} },
    )
    const send = (text: string): Promise<Response> =>
      host.fetch(MESSAGES_URL, {
        method: 'POST',
        headers: { 'x-session-affinity': 'ses_client_stale' },
        body: JSON.stringify({
          model: 'claude-fable-5-2',
          max_tokens: 100,
          stream: true,
          messages: [{ role: 'user', content: text }],
        }),
      })
    const previous = await send('older')
    const controller = await older.promise
    let newer: string
    try {
      newer = await (await send('newer')).text()
    } finally {
      controller.enqueue(
        frame('message_delta', {
          delta: {
            stop_reason: 'refusal',
            stop_details: {
              type: 'refusal',
              category: 'cyber',
              fallback_credit_token: 'older_refusal_credit_951',
            },
          },
        }),
      )
      controller.enqueue(frame('message_stop'))
      controller.close()
    }
    expect(newer).toContain('"stop_reason":"end_turn"')
    expect(await previous.text()).toContain('"stop_reason":"refusal"')
    expect(sends).toEqual(['claude-fable-5-2', 'claude-fable-5-2'])
  })

  test.each([
    'relay denied',
    'relay allowed',
    'late mandatory relay',
    'late killswitch',
    'killswitch changes during relay read',
    'mandatory relay enabled during account read',
  ] as const)('OC1 refusal retry: %s', async (scenario) => {
    const relay = 'https://relay.example.test/'
    await useTempAccountFile(
      createFallbackStorage({
        accounts: [],
        quota: { enabled: false },
      }),
    )
    const sent: Array<[string, string]> = []
    globalThis.fetch = mock(
      withNativeAdmission(
        (input: string | URL | Request, init?: RequestInit) => {
          const url = extractUrl(input)
          if (url !== relay && !url.includes('/v1/messages'))
            return Response.json({})
          const wire = JSON.parse(String(init?.body))
          const body = url === relay ? JSON.parse(wire.body) : wire
          sent.push([url.split('?')[0]!, body.model])
          return refusalThinkingReply(body.model)
        },
      ),
    ) as unknown as typeof fetch
    const plugin = await getPlugin()
    const runtime = getPluginTestHandles(plugin).nativeAccounts
    const read = runtime.read.bind(runtime)
    let retryReads = 0
    let armed = false
    let killswitch = false
    let relayRead = false
    let relayBecameMandatory = false
    const readSpy = spyOn(runtime, 'read').mockImplementation(
      async (...args) => {
        if (
          scenario === 'mandatory relay enabled during account read' &&
          relayRead &&
          args[0] === 'claude-opus-5' &&
          !relayBecameMandatory
        ) {
          relayBecameMandatory = true
          await updatePoolRelay(testContext, {
            enabled: true,
            url: relay,
            token: 'fixture-relay-token',
            transport: 'http',
            fallbackToDirect: false,
          })
        }
        const snapshot = await read(...args)
        if (!killswitch) return snapshot
        const checkedAt = Date.now()
        return {
          ...snapshot,
          policyStorage: {
            ...snapshot.policyStorage,
            killswitch: { enabled: true, main: { five_hour: 20 } },
          },
          accounts: snapshot.accounts.map((account) =>
            account.id === 'main'
              ? {
                  ...account,
                  quota: {
                    ...account.quota,
                    checkedAt,
                    five_hour: {
                      checkedAt,
                      usedPercent: 90,
                      remainingPercent: 10,
                    },
                  },
                }
              : account,
          ),
        }
      },
    )
    getBodyLifetime(testContext).deferCleanup(() => readSpy.mockRestore())
    if (
      scenario === 'killswitch changes during relay read' ||
      scenario === 'mandatory relay enabled during account read'
    ) {
      const getRelayConfig = runtime.getRelayConfig.bind(runtime)
      const relaySpy = spyOn(runtime, 'getRelayConfig').mockImplementation(
        async () => {
          const config = await getRelayConfig()
          if (armed) {
            relayRead = true
            if (scenario === 'killswitch changes during relay read')
              killswitch = true
          }
          return config
        },
      )
      getBodyLifetime(testContext).deferCleanup(() => relaySpy.mockRestore())
    }
    const host = await plugin.auth.loader(
      async () => {
        if (scenario === 'late killswitch' && armed && ++retryReads === 2)
          killswitch = true
        return { type: 'oauth', ...syntheticMainHostAuth() }
      },
      { models: {} },
    )
    const relayed = scenario.startsWith('relay')
    if (relayed)
      await updatePoolRelay(testContext, {
        enabled: true,
        url: relay,
        token: 'fixture-relay-token',
        transport: 'http',
        fallbackToDirect: scenario === 'relay allowed',
      })
    const response = await host.fetch(MESSAGES_URL, {
      method: 'POST',
      headers: {
        'x-session-affinity': `ses_refusal_admission_${scenario.replaceAll(' ', '_')}`,
      },
      body: JSON.stringify({
        model: SOURCE_MODEL,
        stream: true,
        max_tokens: 256,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    })
    expect(sent[0]).toEqual([relayed ? relay : MESSAGES_URL, SOURCE_MODEL])
    if (scenario === 'late mandatory relay')
      await updatePoolRelay(testContext, {
        enabled: true,
        url: relay,
        token: 'fixture-relay-token',
        transport: 'http',
        fallbackToDirect: false,
      })
    armed = true
    const text = await response.text()
    if (scenario.includes('killswitch')) expect(killswitch).toBe(true)
    if (scenario === 'mandatory relay enabled during account read')
      expect(relayBecameMandatory).toBe(true)
    const permitted = scenario === 'relay allowed'
    expect(sent).toEqual([
      [relayed ? relay : MESSAGES_URL, SOURCE_MODEL],
      ...(permitted
        ? [[MESSAGES_URL, 'claude-opus-5'] as [string, string]]
        : []),
    ])
    expect(text).toContain(
      permitted ? TARGET_SIGNATURE : '"stop_reason":"refusal"',
    )
  })

  test('OC1 refusal retries decide gzip from their own body and environment', async () => {
    await useTempAccountFile(
      createFallbackStorage({ accounts: [], quota: { enabled: false } }),
    )
    await setUserRefusalFallbackMode(testContext, 'client')
    const envKeys = [
      'NODE_EXTRA_CA_CERTS',
      'CLAUDE_CODE_GZIP_REQUEST_BODIES',
      'HTTPS_PROXY',
      'https_proxy',
      'HTTP_PROXY',
      'http_proxy',
      'NO_PROXY',
      'no_proxy',
    ]
    const saved = envKeys.map((key) => [key, process.env[key]] as const)
    const sent: Array<{
      model: string
      headers: Headers
      wireBody: unknown
      plain: string
    }> = []
    let afterOrigin: (() => void) | undefined
    const originalFetch = globalThis.fetch
    globalThis.fetch = mock(
      withNativeAdmission(
        (input: string | URL | Request, init?: RequestInit) => {
          const url = extractUrl(input)
          if (url.includes('/api/oauth/usage'))
            return Response.json({
              five_hour: { utilization: 0 },
              seven_day: { utilization: 0 },
            })
          if (!url.includes('/v1/messages')) return Response.json({})
          const headers = new Headers(init?.headers)
          const gzipped = headers.get('content-encoding') === 'gzip'
          const bytes =
            typeof init?.body === 'string'
              ? new TextEncoder().encode(init.body)
              : new Uint8Array(init?.body as Uint8Array)
          const decoded = new TextDecoder().decode(
            gzipped ? gunzipSync(bytes) : bytes,
          )
          const body = JSON.parse(decoded)
          if (body.max_tokens !== 0) {
            sent.push({
              model: body.model,
              headers,
              wireBody: init?.body,
              plain: decoded,
            })
            if (body.model === SOURCE_MODEL) afterOrigin?.()
          }
          return refusalThinkingReply(body.model)
        },
      ),
    ) as unknown as typeof fetch
    const largePayload = () => ({
      model: SOURCE_MODEL,
      max_tokens: 128_000,
      stream: true,
      system: [{ type: 'text', text: 'context '.repeat(2000) }],
      messages: [{ role: 'user', content: 'hello' }],
    })
    try {
      for (const key of envKeys) delete process.env[key]
      const plugin = await getPlugin()
      const host = await plugin.auth.loader(
        () => Promise.resolve({ type: 'oauth', ...syntheticMainHostAuth() }),
        { models: {} },
      )
      const sendOnce = async (session: string, payload: unknown) => {
        sent.length = 0
        const response: Response = await host.fetch(MESSAGES_URL, {
          method: 'POST',
          headers: { 'x-session-affinity': session },
          body: JSON.stringify(payload),
        })
        return response.text()
      }

      // A large retry to Anthropic goes out gzipped. Unpacking it gives the plain
      // request with its body signature reset to zeros; signing that plain text
      // yields the real signature.
      const text1 = await sendOnce('ses_oc1_gzip_retry_1', largePayload())
      expect(text1).toContain(TARGET_SIGNATURE)
      expect(sent.map((entry) => entry.model)).toEqual([
        SOURCE_MODEL,
        'claude-opus-5',
      ])
      expect(sent[0]!.headers.get('content-encoding')).toBe('gzip')
      expect(sent[1]!.headers.get('content-encoding')).toBe('gzip')
      expect(sent[1]!.headers.get('content-length')).toBeNull()
      const unsigned = sent[1]!.plain.trimEnd()
      expect(extractBillingHeaderCCH(unsigned)).toBe('00000')
      const signed = await signRequestBody(unsigned)
      expect(extractBillingHeaderCCH(signed)).not.toBe('00000')
      expect(resetBillingHeaderCCH(signed)).toBe(unsigned)

      // Origin went out gzipped; NODE_EXTRA_CA_CERTS turns gzip off for the retry.
      afterOrigin = () => {
        process.env.NODE_EXTRA_CA_CERTS = '/tmp/oc1-company-ca.pem'
      }
      await sendOnce('ses_oc1_gzip_retry_2', largePayload())
      expect(sent[0]!.headers.get('content-encoding')).toBe('gzip')
      expect(sent[1]!.headers.get('content-encoding')).toBeNull()
      expect(sent[1]!.headers.get('content-length')).toBeNull()
      expect(typeof sent[1]!.wireBody).toBe('string')
      expect(sent[1]!.wireBody).toBe(sent[1]!.plain)
      expect(await signRequestBody(sent[1]!.plain)).toBe(sent[1]!.plain)

      // Small plain follow-up and its small retry both go out plain.
      delete process.env.NODE_EXTRA_CA_CERTS
      afterOrigin = undefined
      await sendOnce('ses_oc1_gzip_retry_3', {
        model: SOURCE_MODEL,
        max_tokens: 128_000,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      })
      expect(sent[0]!.headers.get('content-encoding')).toBeNull()
      expect(sent[1]!.headers.get('content-encoding')).toBeNull()
      expect(sent[1]!.plain.length).toBeLessThan(4096)
      expect(await signRequestBody(sent[1]!.plain)).toBe(sent[1]!.plain)

      // Origin went out gzipped; OpenCode 1's ordinary-send latch was switched
      // off before the retry: the large retry goes out plain.
      const accountStoragePath = getAccountStoragePath()
      const { layout } = await decideOpenCodeStateLayoutOnce({
        role: 'opencode1',
      })
      const latch = getRequestGzipLatch(
        getRequestGzipLatchPath(accountStoragePath, layout),
      )
      afterOrigin = () => latch.latchProcess()
      await sendOnce('ses_oc1_gzip_retry_4', largePayload())
      expect(sent[0]!.headers.get('content-encoding')).toBe('gzip')
      expect(sent[1]!.headers.get('content-encoding')).toBeNull()
      expect(sent[1]!.plain.length).toBeGreaterThan(4096)
      expect(await signRequestBody(sent[1]!.plain)).toBe(sent[1]!.plain)
    } finally {
      globalThis.fetch = originalFetch
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test.each(['killswitch', 'model scope'] as const)(
    'OC1 final read blocks the target-400 source resend on a late %s change',
    async (policy) => {
      await useTempAccountFile(
        createFallbackStorage({ accounts: [], quota: { enabled: false } }),
      )
      const sent: string[] = []
      let rejectedTarget = false
      globalThis.fetch = mock(
        withNativeAdmission(
          (input: string | URL | Request, init?: RequestInit) => {
            if (!extractUrl(input).includes('/v1/messages'))
              return Response.json({})
            const { model } = JSON.parse(String(init?.body))
            sent.push(model)
            if (sent.length === 3) {
              expect(model).toBe('claude-opus-5')
              rejectedTarget = true
              return Response.json(
                { error: { message: 'rejected target' } },
                { status: 400 },
              )
            }
            return refusalThinkingReply(model)
          },
        ),
      ) as unknown as typeof fetch
      const plugin = await getPlugin()
      const runtime = getPluginTestHandles(plugin).nativeAccounts
      const read = runtime.read.bind(runtime)
      let finalReads = 0
      const readSpy = spyOn(runtime, 'read').mockImplementation(
        async (...args) => {
          const snapshot = await read(...args)
          if (!rejectedTarget || args[0] !== SOURCE_MODEL) return snapshot
          finalReads++
          const checkedAt = Date.now()
          return {
            ...snapshot,
            policyStorage: {
              ...snapshot.policyStorage,
              killswitch: {
                enabled: policy === 'killswitch',
                main: { five_hour: 20 },
              },
            },
            accounts: snapshot.accounts.map((account) => ({
              ...account,
              quota: {
                ...account.quota,
                checkedAt,
                five_hour: { checkedAt, usedPercent: 90, remainingPercent: 10 },
                ...(policy === 'model scope' && {
                  scoped: [
                    {
                      id: 'fable',
                      title: 'Fable',
                      modelId: SOURCE_MODEL,
                      modelName: SOURCE_MODEL,
                      usedPercent: 100,
                      remainingPercent: 0,
                      checkedAt,
                    },
                  ],
                }),
              },
            })),
          }
        },
      )
      getBodyLifetime(testContext).deferCleanup(() => readSpy.mockRestore())
      const host = await plugin.auth.loader(
        async () => ({ type: 'oauth', ...syntheticMainHostAuth() }),
        { models: {} },
      )
      const first = [{ role: 'user', content: 'hello' }]
      const send = (messages: Array<{ role: string; content: unknown }>) =>
        host.fetch(MESSAGES_URL, {
          method: 'POST',
          headers: {
            'x-session-affinity': `ses_refusal_resend_final_${policy.replace(' ', '_')}`,
          },
          body: JSON.stringify({
            model: SOURCE_MODEL,
            stream: true,
            max_tokens: 256,
            messages,
          }),
        })
      expect(await (await send(first)).text()).toContain(TARGET_SIGNATURE)
      const response = await send([
        ...first,
        {
          role: 'assistant',
          content: ['synthetic-source-signature', TARGET_SIGNATURE].map(
            (signature) => ({
              type: 'thinking',
              thinking: 'synthetic',
              signature,
            }),
          ),
        },
        { role: 'user', content: 'again' },
      ])
      expect(finalReads).toBe(1)
      expect(sent).toEqual([SOURCE_MODEL, 'claude-opus-5', 'claude-opus-5'])
      expect(response.status).toBe(400)
      expect(await response.text()).toContain('rejected target')
    },
  )

  const exerciseRoundWarm = async (
    restart: boolean,
    loseResend = false,
    idle = false,
    replaceAccount = false,
  ) => {
    await useTempAccountFile(
      createFallbackStorage({
        accounts: [],
        quota: { enabled: false },
        claudeCache: { enabled: true, mode: 'hybrid' },
        cacheKeep: { enabled: true, always: true },
        dump: { enabled: true },
      }),
    )
    const dumpDir = join(testContext.tempConfigDir!, 'round-dumps')
    const previousDumpDir = process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
    process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
    getBodyLifetime(testContext).deferCleanup(() => {
      if (previousDumpDir === undefined)
        delete process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
      else process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = previousDumpDir
    })
    const source = 'claude-fable-5-2'
    const target = 'claude-opus-5'
    const credit = 'round-test-credit-never-replayed'
    const sends: Array<{
      text: string
      body: Record<string, unknown>
      headers: Headers
    }> = []
    let now = Date.now()
    const originalExpiry = now + 60 * 60_000
    let refuse = false
    let rejectTarget = false
    let rejectIndependent = false
    const routingKey = Symbol.for('cortexkit.routing')
    const globals = globalThis as Record<symbol, unknown>
    const previousRouting = globals[routingKey]
    const reports: Record<string, unknown>[] = []
    if (loseResend || idle) {
      globals[routingKey] = () => ({
        report: (row: Record<string, unknown>) => {
          reports.push(row)
        },
      })
      getBodyLifetime(testContext).deferCleanup(() => {
        if (previousRouting === undefined) delete globals[routingKey]
        else globals[routingKey] = previousRouting
      })
    }
    globalThis.fetch = mock(
      withNativeAdmission(
        (input: string | URL | Request, init?: RequestInit) => {
          const url = extractUrl(input)
          if (
            url.includes('/api/claude_cli/bootstrap') &&
            new Headers(init?.headers).get('authorization') ===
              'Bearer sk-ant-oat01-round-replacement'
          )
            return Response.json({
              oauth_account: {
                account_uuid: '00000000-0000-4000-8000-000000000099',
              },
            })
          if (!url.includes('/v1/messages')) return Response.json({})
          const text = String(init?.body)
          const body = JSON.parse(text)
          sends.push({ text, body, headers: new Headers(init?.headers) })
          const usage = { input_tokens: 12, cache_read_input_tokens: 300 }
          if (body.max_tokens === 0)
            return Response.json({
              id: 'msg_warm',
              model: body.model,
              usage,
              content: [],
              stop_reason: 'end_turn',
            })
          if (body.model === target && rejectTarget)
            return Response.json(
              { error: { message: 'rejected target' } },
              { status: 400 },
            )
          if (rejectIndependent)
            return Response.json(
              { error: { message: 'unaccepted probe' } },
              { status: 400 },
            )
          if (rejectTarget && loseResend && body.model === source)
            throw new Error('source socket closed before headers')
          const refused = body.model === source && refuse
          if (refused) refuse = false
          const events = [
            {
              type: 'message_start',
              message: { id: `msg_${sends.length}`, model: body.model, usage },
            },
            ...(!refused
              ? [
                  {
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'text', text: 'answer' },
                  },
                  { type: 'content_block_stop', index: 0 },
                ]
              : []),
            {
              type: 'message_delta',
              delta: refused
                ? {
                    stop_reason: 'refusal',
                    stop_details: {
                      type: 'refusal',
                      category: 'bio',
                      fallback_credit_token: credit,
                    },
                  }
                : { stop_reason: 'end_turn' },
              usage: { output_tokens: 2 },
            },
            { type: 'message_stop' },
          ]
          return new Response(
            events
              .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
              .join(''),
            {
              headers: {
                'content-type': 'text/event-stream',
                'anthropic-ratelimit-unified-5h-utilization': '0',
                'anthropic-ratelimit-unified-7d-utilization': '0',
              },
            },
          )
        },
      ),
    ) as unknown as typeof fetch
    const plugin = await getPlugin(undefined, undefined, { now: () => now })
    const independent = await getPlugin()
    const auth = () =>
      Promise.resolve({ type: 'oauth', ...syntheticMainHostAuth() })
    const host = await plugin.auth.loader(auth, { models: {} })
    const other = await independent.auth.loader(auth, { models: {} })
    const sessionId = 'ses_round_source_warm'
    const first = [{ role: 'user', content: 'the clean cached prefix' }]
    const append = (history: typeof first, content: string) => [
      ...history,
      { role: 'assistant', content: 'answer' },
      { role: 'user', content },
    ]
    const request = async (which: typeof host, messages: typeof first) =>
      (
        await which.fetch(MESSAGES_URL, {
          method: 'POST',
          headers: { 'x-session-affinity': sessionId },
          body: JSON.stringify({
            model: source,
            stream: true,
            max_tokens: 256,
            messages,
          }),
        })
      ).text() as Promise<string>
    await request(host, first)
    const second = append(first, 'the refused turn, not kept')
    refuse = true
    expect(await request(host, second)).not.toContain('"stop_reason":"refusal"')
    expect(sends.slice(0, 3).map(({ body }) => body.model)).toEqual([
      source,
      source,
      target,
    ])
    const third = append(second, 'the next primary')
    if (!restart && !idle && !replaceAccount) {
      // Probe the other instance's routing without accepting a newer source
      // prefix and transferring the shared session's warm ownership to it.
      rejectIndependent = true
      await request(other, third)
      rejectIndependent = false
      expect(sends.at(-1)?.body.model).toBe(source)
    }
    await request(host, third)
    const round = sends.at(-1)!
    expect(round.body.model).toBe(target)
    expect(round.body.thread).toEqual({ type: 'create' })
    const stableHeaders = (headers: Headers) =>
      [...headers].filter(([name]) => name !== 'x-client-request-id')
    expect(stableHeaders(round.headers)).toEqual(
      stableHeaders(sends[1]!.headers),
    )
    expect(round.text).not.toContain(credit)

    const keeper = getPluginTestHandles(plugin).cacheKeepManager
    await Promise.resolve()
    const kept = keeper.trackedRequest(sessionId)
    expect(kept?.bodyText).toContain('the clean cached prefix')
    expect(kept?.bodyText).not.toContain('the refused turn')
    now += 55 * 60_000
    await keeper.tick()
    const warm = sends.find(
      ({ body }) => body.max_tokens === 0 && body.model === source,
    )
    expect(warm?.body).toMatchObject({ max_tokens: 0 })
    expect(warm?.body).not.toHaveProperty('thread')
    expect(warm?.body).not.toHaveProperty('fallbacks')
    expect(warm?.text).not.toContain(credit)
    expect(sends.filter(({ body }) => body.max_tokens === 0)).toEqual([warm!])

    if (replaceAccount) {
      const before = sends.length
      await replacePoolMainLogin(
        testContext,
        {
          access: 'sk-ant-oat01-round-replacement',
          refresh: 'round-replacement-refresh',
          expires: now + 8 * 60 * 60_000,
        },
        {
          sameAccount: false,
          accountIdentity: '00000000-0000-4000-8000-000000000099',
        },
      )
      now += 55 * 60_000
      await keeper.tick()
      expect(sends).toHaveLength(before)
      expect(keeper.trackedRequest(sessionId)).toBeUndefined()
      return
    }

    if (idle) {
      const state = keeper.trackedPolicyState(sessionId)!
      expect(state.warmsSinceLastRealRequest).toBe(1)
      now += 60_000
      const lastStep = append(third, 'shorter than a round step lifetime')
      await request(host, lastStep)
      expect(sends.at(-1)?.body.model).toBe(target)
      expect(keeper.trackedRequest(sessionId)?.bodyText).toBe(kept?.bodyText)
      expect(keeper.trackedPolicyState(sessionId)).toMatchObject({
        warmsSinceLastRealRequest: 0,
        warmCostSoFar: 0,
        lastRealRequestAt: state.lastRealRequestAt,
      })
      await Bun.sleep(0)
      expect(reports).toContainEqual(
        expect.objectContaining({ kind: 'cache_touch', source: 'warm' }),
      )
      expect(
        reports
          .filter((row) => row.kind === 'billing' && row.model === target)
          .at(-1),
      ).toMatchObject({
        cache: { warming: { on: true } },
      })
      const acceptedAt = now
      now += 54 * 60_000
      await keeper.tick()
      expect(
        sends
          .filter(({ body }) => body.max_tokens === 0)
          .map(({ body }) => body.model),
      ).toEqual([source, source])
      now = acceptedAt + 60 * 60_000 + 1
      const returned = append(lastStep, 'longer than a round step lifetime')
      await request(host, returned)
      expect(sends.at(-1)?.body.model).toBe(source)
      const wire = JSON.parse(sends.at(-1)!.text)
      expect(wire.messages[0].content).toContainEqual(
        expect.objectContaining({
          text: 'the clean cached prefix',
          cache_control: { type: 'ephemeral', ttl: '1h' },
        }),
      )
      const observed = spyOn(logger, 'info')
      try {
        refuse = true
        await request(host, append(returned, 'the next refusal'))
        expect(observed.mock.calls).toContainEqual([
          'refusal-fallback',
          'round_started',
          expect.objectContaining({ stepsLeft: 19 }),
        ])
      } finally {
        observed.mockRestore()
      }
      return
    }

    if (restart) {
      const modelBetas = (headers: Headers) =>
        headers
          .get('anthropic-beta')!
          .split(',')
          .filter((beta) => beta !== MESSAGE_THREADS_BETA)
      await plugin.dispose()
      testContext.livePlugins.delete(plugin)
      await independent.dispose()
      testContext.livePlugins.delete(independent)
      const disk = cacheKeepStoreDirectory(
        process.env.OPENCODE_ANTHROPIC_AUTH_FILE!,
        undefined,
        'opencode1',
      )
      const entries = (await readdir(disk)).filter((name) =>
        name.endsWith('.json.gz'),
      )
      expect(entries).toHaveLength(1)
      const path = join(disk, entries[0]!)
      const saved = JSON.parse(gunzipSync(await readFile(path)).toString())
      const restarted = await getPlugin(undefined, undefined, {
        now: () => now,
      })
      await restarted.auth.loader(auth, { models: {} })
      const handles = getPluginTestHandles(restarted)
      await handles.drainDispatchWork()
      now = saved.nextPrewarmAt + 1
      const before = sends.length
      await handles.cacheKeepManager.tick()
      const restored = sends.slice(before)
      expect(restored).toHaveLength(1)
      expect(restored[0]!.body).toMatchObject({
        model: source,
        max_tokens: 0,
        messages: sends[0]!.body.messages,
      })
      expect(modelBetas(restored[0]!.headers)).toEqual(
        modelBetas(warm!.headers),
      )
      expect(await hasValidRequestBodySignature(restored[0]!.text)).toBe(true)
      expect(saved).not.toHaveProperty('refusalSourceModel')
      expect(saved).not.toHaveProperty('headers')
      expect(saved.policyState.warmsSinceLastRealRequest).toBe(1)
      expect(saved.nextPrewarmAt).toBeGreaterThan(originalExpiry)
      return
    }

    rejectTarget = true
    const before400 = sends.length
    expect(
      await request(host, append(third, 'upstream rejects the round target')),
    ).toContain(loseResend ? 'rejected target' : 'answer')
    expect(sends.slice(before400).map(({ body }) => body.model)).toEqual([
      target,
      source,
    ])
    expect(sends.at(-1)?.body).not.toHaveProperty('thread')
    if (loseResend) {
      await Bun.sleep(10)
      expect(
        reports.filter(
          (row) =>
            row.model === source &&
            row.kind === 'billing' &&
            row.status === undefined &&
            row.outcome === 'failed',
        ),
      ).toHaveLength(1)
      return
    }
    await request(host, append(third, 'source after the round'))
    expect(sends.at(-1)?.body).toMatchObject({
      model: source,
      thread: { type: 'create' },
    })
    const dumpBodies = await Promise.all(
      (await readdir(dumpDir))
        .filter((name) => name.endsWith('.body.json'))
        .map((name) => readFile(join(dumpDir, name), 'utf8')),
    )
    expect(dumpBodies).toContain(round.text)
    expect(dumpBodies.join('\n')).not.toContain(credit)
    for (const { text } of sends)
      expect(await hasValidRequestBodySignature(text)).toBe(true)
  }

  test('OpenCode 1 warms the last clean source and serves a signed round only in its own plugin instance', () =>
    exerciseRoundWarm(false))
  test('OpenCode 1 bills a round source resend that loses its socket before headers', () =>
    exerciseRoundWarm(false, true))
  test('OpenCode 1 restart warms the last accepted requested-model prefix', () =>
    exerciseRoundWarm(true))
  test('OpenCode 1 round activity renews the warm budget and an idle end advances backoff', () =>
    exerciseRoundWarm(false, false, true))
  test('OpenCode 1 stops warming when the OAuth account changes mid-round', () =>
    exerciseRoundWarm(false, false, false, true))
})
