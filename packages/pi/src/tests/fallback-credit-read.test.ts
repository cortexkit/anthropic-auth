import { expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SERVER_SIDE_FALLBACK_BETA } from '@cortexkit/anthropic-auth-core'
import {
  type AgentLoopConfig,
  type AgentTool,
  runAgentLoop,
  runAgentLoopContinue,
  type StreamFn,
} from '@earendil-works/pi-agent-core'
import type { Api, Context, Message, Model } from '@earendil-works/pi-ai'
import { isRetryableAssistantError } from '@earendil-works/pi-ai/compat'
import { closePiNativeRuntime } from '../native.ts'
import { streamCortexKitAnthropic } from '../stream.ts'
import { saveNativePiFixture } from './native-fixture.ts'

const OAUTH_TOKEN = 'sk-ant-oat01-piReadFixtureToken123456789'
const SECRET_PATH = '/Users/pi-user/.pi/private/agent-auth.json'
const SECRET_BEARER = 'sk-ant-oat01-piSecretBearer0123456789abcdef'
const PROVIDER_PROSE =
  'provider account team says subscription payment failed and account suspended'

const model = {
  id: 'claude-fable-5-2',
  name: 'Claude Fable 5.2',
  api: 'anthropic-messages',
  provider: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  reasoning: true,
  input: ['text'],
  cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
} as unknown as Model<Api>

const sseEvent = (value: Record<string, unknown>) =>
  `event: ${String(value.type)}\ndata: ${JSON.stringify(value)}\n\n`

const messageStart = (id: string) =>
  sseEvent({
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model: model.id,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  })

function textTurn(id: string, text: string) {
  return (
    messageStart(id) +
    sseEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    }) +
    sseEvent({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    }) +
    sseEvent({ type: 'content_block_stop', index: 0 }) +
    sseEvent({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 8 },
    }) +
    sseEvent({ type: 'message_stop' })
  )
}

function toolUseTurn(id: string, toolCallId: string) {
  return (
    messageStart(id) +
    sseEvent({
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: toolCallId,
        name: 'count_writes',
        input: {},
      },
    }) +
    sseEvent({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{}' },
    }) +
    sseEvent({ type: 'content_block_stop', index: 0 }) +
    sseEvent({
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 12 },
    }) +
    sseEvent({ type: 'message_stop' })
  )
}

function breakingStream(prefix: string, failure: unknown) {
  let step = 0
  return new Response(
    new ReadableStream<Uint8Array>(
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
    ),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

function fullResponse(body: string) {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

let runCounter = 0

async function withFixtureEnv<T>(
  mode: 'server' | 'off',
  body: (ctx: { setFetch: (fn: typeof fetch) => void }) => Promise<T>,
): Promise<T> {
  const label = `pi-fc-read-${++runCounter}`
  const home = process.env.HOME
  if (!home) throw new Error('Missing fixture HOME')
  const dir = join(home, label)
  await mkdir(dir, { recursive: true })
  const poolPath = join(dir, 'pool.json')
  const settingsPath = join(dir, 'settings.jsonc')
  await writeFile(settingsPath, JSON.stringify({ refusal_fallback: mode }))
  const savedSettings = process.env.ANTHROPIC_AUTH_SETTINGS_FILE
  const savedPool = process.env.PI_ANTHROPIC_AUTH_FILE
  const savedCodingDir = process.env.PI_CODING_AGENT_DIR
  const savedStateFile = process.env.OPENCODE_ANTHROPIC_AUTH_STATE_FILE
  const savedFetch = globalThis.fetch
  process.env.ANTHROPIC_AUTH_SETTINGS_FILE = settingsPath
  process.env.PI_ANTHROPIC_AUTH_FILE = poolPath
  await saveNativePiFixture(
    {
      version: 1,
      accounts: [],
      cacheKeep: { enabled: false },
      quota: {
        enabled: false,
        checkIntervalMinutes: 5,
        minimumRemaining: {},
        failClosedOnUnknownQuota: false,
      },
    },
    poolPath,
    { mainAccess: OAUTH_TOKEN },
  )
  try {
    return await body({
      setFetch(fn) {
        globalThis.fetch = fn
      },
    })
  } finally {
    globalThis.fetch = savedFetch
    await closePiNativeRuntime(poolPath).catch(() => {})
    const restoreEnv = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    restoreEnv('ANTHROPIC_AUTH_SETTINGS_FILE', savedSettings)
    restoreEnv('PI_ANTHROPIC_AUTH_FILE', savedPool)
    restoreEnv('PI_CODING_AGENT_DIR', savedCodingDir)
    restoreEnv('OPENCODE_ANTHROPIC_AUTH_STATE_FILE', savedStateFile)
  }
}

const plainContext = (message: string): Context =>
  ({
    systemPrompt: 'test',
    messages: [{ role: 'user', content: message, timestamp: 1 }],
    tools: [],
  }) as unknown as Context

const requestHeadersOf = (input: unknown, init?: RequestInit) => {
  const headers = new Headers(
    input instanceof Request ? input.headers : undefined,
  )
  for (const [key, value] of new Headers(init?.headers)) headers.set(key, value)
  return headers
}

test('Pi shows the ECONNRESET code on a broken protected reply and treats it as retryable like an unwrapped reset', async () => {
  const wrapped = await withFixtureEnv('server', async ({ setFetch }) => {
    let sends = 0
    let sawBeta = false
    setFetch((async (input: unknown, init?: RequestInit) => {
      sends++
      sawBeta = (
        requestHeadersOf(input, init).get('anthropic-beta') ?? ''
      ).includes(SERVER_SIDE_FALLBACK_BETA)
      return breakingStream(
        textTurn('msg_wrapped_prefix', 'partial text'),
        Object.assign(
          new Error(
            `${SECRET_PATH} Bearer ${SECRET_BEARER}: ${PROVIDER_PROSE}`,
          ),
          { code: 'ECONNRESET' },
        ),
      )
    }) as unknown as typeof fetch)
    const result = await streamCortexKitAnthropic(
      model,
      plainContext('hello'),
      { sessionId: `pi-read-wrapped-${runCounter}` },
    ).result()
    return { result, sends, sawBeta }
  })

  expect(wrapped.sawBeta).toBe(true)
  expect(wrapped.sends).toBe(1)
  expect(wrapped.result.stopReason).toBe('error')
  expect(wrapped.result.errorMessage).toBe(
    'Could not read the response (ECONNRESET)',
  )
  expect(isRetryableAssistantError(wrapped.result)).toBe(true)

  // The same socket reset on a model without server-side fallback beta, so
  // protectFallbackCreditResponse leaves the body stream unwrapped.
  const unwrappedModel = {
    ...model,
    id: 'claude-sonnet-5',
    name: 'Claude Sonnet 5',
  } as Model<Api>
  const unwrapped = await withFixtureEnv('off', async ({ setFetch }) => {
    let sends = 0
    let sawBeta = false
    setFetch((async (input: unknown, init?: RequestInit) => {
      sends++
      sawBeta = (
        requestHeadersOf(input, init).get('anthropic-beta') ?? ''
      ).includes(SERVER_SIDE_FALLBACK_BETA)
      return breakingStream(
        textTurn('msg_unwrapped_prefix', 'partial text'),
        Object.assign(
          new Error('The socket connection was closed unexpectedly'),
          { code: 'ECONNRESET' },
        ),
      )
    }) as unknown as typeof fetch)
    const result = await streamCortexKitAnthropic(
      unwrappedModel,
      plainContext('hello'),
      { sessionId: `pi-read-unwrapped-${runCounter}` },
    ).result()
    return { result, sends, sawBeta }
  })

  expect(unwrapped.sawBeta).toBe(false)
  expect(unwrapped.sends).toBe(1)
  expect(unwrapped.result.stopReason).toBe('error')
  expect(unwrapped.result.errorMessage).toBe(
    'The socket connection was closed unexpectedly',
  )
  expect(isRetryableAssistantError(unwrapped.result)).toBe(true)
  expect(isRetryableAssistantError(wrapped.result)).toBe(
    isRetryableAssistantError(unwrapped.result),
  )

  // A code from a non-read failure (and no code at all) gets the bare fixed text.
  for (const failure of [
    Object.assign(new Error(`${SECRET_PATH} Bearer ${SECRET_BEARER}`), {
      code: 'EACCES',
    }),
    new Error(`${SECRET_PATH} ${SECRET_BEARER}: ${PROVIDER_PROSE}`),
  ]) {
    const other = await withFixtureEnv('server', async ({ setFetch }) => {
      setFetch((async () =>
        breakingStream(
          textTurn('msg_other_prefix', 'partial'),
          failure,
        )) as unknown as typeof fetch)
      return streamCortexKitAnthropic(model, plainContext('hello'), {
        sessionId: `pi-read-other-${++runCounter}`,
      }).result()
    })
    expect(other.stopReason).toBe('error')
    expect(other.errorMessage).toBe('Could not read the response')
    expect(isRetryableAssistantError(other)).toBe(false)
    expect(other.errorMessage).not.toContain(SECRET_PATH)
    expect(other.errorMessage).not.toContain(SECRET_BEARER)
    expect(other.errorMessage).not.toContain(PROVIDER_PROSE)
  }
})

test('a reset after a finished tool call never runs tools twice on Pi, wrapped or unwrapped', async () => {
  const runScenario = async (wrapped: boolean) =>
    withFixtureEnv(wrapped ? 'server' : 'off', async ({ setFetch }) => {
      const scenarioModel = (
        wrapped
          ? model
          : { ...model, id: 'claude-sonnet-5', name: 'Claude Sonnet 5' }
      ) as Model<Api>
      let executions = 0
      let sends = 0
      let betaOnBrokenSend = false
      const completedToolResults: string[] = []

      const countingTool: AgentTool = {
        name: 'count_writes',
        label: 'Count writes',
        description: 'Counts side-effecting writes',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          executions++
          return {
            content: [{ type: 'text', text: `write ${executions}` }],
            details: {},
          }
        },
      } as unknown as AgentTool

      const breakError = wrapped
        ? Object.assign(
            new Error(
              `${SECRET_PATH} Bearer ${SECRET_BEARER}: ${PROVIDER_PROSE}`,
            ),
            { code: 'ECONNRESET' },
          )
        : Object.assign(
            new Error(
              'ECONNRESET: The socket connection was closed unexpectedly',
            ),
            { code: 'ECONNRESET' },
          )

      setFetch((async (input: unknown, init?: RequestInit) => {
        sends++
        if (sends === 2)
          betaOnBrokenSend = (
            requestHeadersOf(input, init).get('anthropic-beta') ?? ''
          ).includes(SERVER_SIDE_FALLBACK_BETA)
        if (sends === 1)
          return fullResponse(toolUseTurn('msg_t1', 'toolu_turn1'))
        if (sends === 2) {
          // Turn 2 streams a complete tool call block into the partial message
          // and then drops the connection before message_stop.
          const partialToolPrefix =
            messageStart('msg_t2') +
            sseEvent({
              type: 'content_block_start',
              index: 0,
              content_block: {
                type: 'tool_use',
                id: 'toolu_turn2',
                name: 'count_writes',
                input: {},
              },
            }) +
            sseEvent({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: '{}' },
            }) +
            sseEvent({ type: 'content_block_stop', index: 0 })
          return breakingStream(partialToolPrefix, breakError)
        }
        return fullResponse(textTurn('msg_t3', 'finished after retry'))
      }) as unknown as typeof fetch)

      const streamFn: StreamFn = (_model, ctx, opts) =>
        streamCortexKitAnthropic(
          scenarioModel,
          {
            systemPrompt: 'test',
            messages: ctx.messages as Context['messages'],
            tools: [countingTool],
          } as unknown as Context,
          { ...opts },
        )

      const agentContext = {
        messages: [{ role: 'user', content: 'write once', timestamp: 1 }],
        tools: [countingTool],
      } as Parameters<typeof runAgentLoop>[1]
      const config: AgentLoopConfig = {
        model: scenarioModel,
        convertToLlm: async (messages) =>
          messages.filter(
            (m) =>
              m.role === 'user' ||
              m.role === 'assistant' ||
              m.role === 'toolResult',
          ) as Message[],
      }

      const firstRun = await runAgentLoop(
        [],
        agentContext,
        config,
        () => {},
        undefined,
        streamFn,
      )
      const failedMessage = firstRun.at(-1)
      if (failedMessage?.role !== 'assistant')
        throw new Error('Expected an assistant message at the end of the run')
      expect(failedMessage.stopReason).toBe('error')

      // Pi's host retry check (_isRetryableError -> isRetryableAssistantError).
      const shouldRetry = isRetryableAssistantError(failedMessage)

      // Mirror Pi's recovery context projection: omit the failed attempt and
      // its tool results, keeping earlier turns' finished tool results.
      const failedToolIds = new Set(
        failedMessage.content
          .filter((block) => block.type === 'toolCall')
          .map((block) => block.id),
      )
      const projected = firstRun.filter(
        (message) =>
          message !== failedMessage &&
          !(
            message.role === 'toolResult' &&
            failedToolIds.has(message.toolCallId)
          ),
      )
      for (const message of projected)
        if (message.role === 'toolResult')
          completedToolResults.push(message.toolCallId)

      if (shouldRetry)
        await runAgentLoopContinue(
          { messages: projected, tools: [countingTool] },
          config,
          () => {},
          undefined,
          streamFn,
        )

      return {
        executions,
        sends,
        betaOnBrokenSend,
        shouldRetry,
        brokenErrorMessage: failedMessage.errorMessage,
        completedToolResults,
      }
    })

  const unwrapped = await runScenario(false)
  const wrapped = await runScenario(true)

  // One reply really went through protectFallbackCreditResponse and the other
  // did not.
  expect(wrapped.betaOnBrokenSend).toBe(true)
  expect(unwrapped.betaOnBrokenSend).toBe(false)

  // Both are retryable by Pi's own rule, so Pi's host auto-retries in both.
  expect(unwrapped.shouldRetry).toBe(true)
  expect(wrapped.shouldRetry).toBe(true)
  expect(wrapped.shouldRetry).toBe(unwrapped.shouldRetry)

  // Turn 1's tool ran once and its result survived; turn 2's tool call (streamed
  // before the reset) never ran on the errored turn; the retry turn wrote no
  // extra tool runs. Identical counts with and without the plugin's wrapper.
  expect(unwrapped.executions).toBe(1)
  expect(wrapped.executions).toBe(1)
  expect(wrapped.executions).toBe(unwrapped.executions)
  expect(wrapped.completedToolResults).toEqual(unwrapped.completedToolResults)
  expect(wrapped.completedToolResults).toHaveLength(1)
  expect(wrapped.sends).toBe(unwrapped.sends)
  expect(wrapped.brokenErrorMessage).toBe(
    'Could not read the response (ECONNRESET)',
  )
  expect(unwrapped.brokenErrorMessage).toContain('ECONNRESET')
})
