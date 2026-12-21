import { describe, expect, spyOn, test } from 'bun:test'
import {
  CLAUDE_CODE_ENTRYPOINT,
  CLAUDE_CODE_IDENTITY,
  CLAUDE_CODE_VERSION,
  computeCcVersionSuffix,
  LANE_START_TEXT,
  MessageThreadTracker,
  type ProviderAccountUuid,
  signRequestBody,
  TrailingAssistantHistoryError,
} from '@cortexkit/anthropic-auth-core'
import type {
  Context,
  Message,
  Model,
  SimpleStreamOptions,
  ToolResultMessage,
} from '@earendil-works/pi-ai'
import { buildAnthropicRequest, piThreadCacheSlot } from '../convert'
import { collectPiEffortHistory } from '../effort-history.ts'
import { PiForkEffortSnapshots } from '../forks.ts'
import {
  forgetPiLaneStarts,
  isPiLaneStartMessage,
  queuePiLaneStart,
  stripPiLaneStartNonce,
  takePiLaneStart,
} from '../lane-start.ts'
import { normalizeContext } from '../transcript.ts'
import { captureNativeAnthropicCacheRequest } from './native-anthropic-cache.ts'

function userMsg(text: string): Message {
  return { role: 'user', content: text, timestamp: 0 }
}

function assistantMsg(text: string): Message {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    timestamp: 0,
  } as Message
}

function toolCallMsg(
  id: string,
  name: string,
  args: Record<string, unknown> = {},
): Message {
  return {
    role: 'assistant',
    content: [{ type: 'toolCall', id, name, arguments: args }],
    timestamp: 0,
  } as Message
}

function toolResultMsg(toolCallId: string, text: string): Message {
  return {
    role: 'toolResult',
    toolCallId,
    content: [{ type: 'text', text }],
    timestamp: 0,
  } as Message
}

const defaultCache = { enabled: false, mode: 'hybrid' as const }
const TEST_MODEL_ID = 'claude-sonnet-4-20250514'

describe('Pi request output limits', () => {
  const context: Context = { messages: [userMsg('Write the whole file.')] }

  test('defaults Opus 5.5 to the catalogue output limit over Pi metadata', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-opus-5-5',
      context,
      undefined,
      defaultCache,
      false,
      undefined,
      { modelLimits: { maxTokens: 32_000 } },
    )
    expect(body.max_tokens).toBe(128_000)
  })

  test('an explicit maxTokens wins over the catalogue output limit', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-opus-5-5',
      context,
      { maxTokens: 25_000 },
      defaultCache,
    )
    expect(body.max_tokens).toBe(25_000)
  })

  test('defaults an unlisted model to the output limit supplied by Pi', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-unlisted',
      context,
      undefined,
      defaultCache,
      false,
      undefined,
      { modelLimits: { maxTokens: 42_000 } },
    )
    expect(body.max_tokens).toBe(42_000)
  })

  test('fits the reply to a near-full context using the last reply usage', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-opus-5-5',
      {
        messages: [
          userMsg('Earlier question'),
          {
            ...assistantMsg('Earlier reply'),
            stopReason: 'stop',
            usage: {
              input: 989_900,
              output: 100,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 990_000,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
              },
            },
          } as Message,
          userMsg('Continue'),
        ],
      },
      undefined,
      defaultCache,
    )
    // Pi's near-full rule leaves 4,096 tokens of headroom after the 3-token follow-up.
    expect(body.max_tokens).toBe(5_901)
  })

  test('uses the host context window and fits manual thinking when the context clamp binds', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-unlisted',
      { messages: [userMsg('Continue')] },
      { maxTokens: 25_000, reasoning: 'high' },
      defaultCache,
      false,
      undefined,
      { modelLimits: { contextWindow: 10_000 } },
    )
    expect(body.max_tokens).toBe(5_901)
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 4_877 })
  })

  test.each([
    [4097, { type: 'enabled', budget_tokens: 4096 }],
    [4096, { type: 'enabled', budget_tokens: 3072 }],
    [1025, { type: 'enabled', budget_tokens: 1024 }],
    [1024, undefined],
  ])(
    'fits manual thinking with a standalone maxTokens of %i',
    async (maxTokens, thinking) => {
      const { bodyText } = await buildAnthropicRequest(
        'claude-sonnet-4-5',
        context,
        { maxTokens, reasoning: 'low' },
        defaultCache,
      )
      const sent = JSON.parse(bodyText)
      expect(sent.max_tokens).toBe(maxTokens)
      expect(sent.thinking).toEqual(thinking)
    },
  )

  test('fits manual thinking against the final output allowance after a payload hook', async () => {
    const { bodyText } = await buildAnthropicRequest(
      'claude-sonnet-4-5',
      context,
      { reasoning: 'low' },
      defaultCache,
      false,
      undefined,
      { onPayload: (body) => ({ ...body, max_tokens: 4096 }) },
    )
    expect(JSON.parse(bodyText)).toMatchObject({
      max_tokens: 4096,
      thinking: { type: 'enabled', budget_tokens: 3072 },
    })
  })

  test.each([
    ['lowers the initial allowance', 4097, 8192, undefined, 4097, 3073],
    ['lowers the hook allowance', 4097, 1024, 8192, 4097, 3073],
    ['is above the hook allowance', 4098, 8192, 4097, 4097, 4096],
    ['sets the default allowance', 4097, undefined, undefined, 4097, 4096],
  ] as const)(
    'fits manual thinking when the hosted limit %s',
    async (_, hostedOutputLimit, maxTokens, hookLimit, expectedLimit, budget) => {
      const { bodyText } = await buildAnthropicRequest(
        'claude-sonnet-4-5',
        context,
        { maxTokens, reasoning: 'low' },
        defaultCache,
        false,
        undefined,
        {
          hostedOutputLimit,
          onPayload:
            hookLimit === undefined
              ? undefined
              : (body) => ({ ...body, max_tokens: hookLimit }),
        },
      )
      expect(JSON.parse(bodyText)).toMatchObject({
        max_tokens: expectedLimit,
        thinking: { type: 'enabled', budget_tokens: budget },
      })
    },
  )

  test.each([
    { route: 'OAuth', apiKey: false },
    { route: 'paid API key', apiKey: true },
  ])(
    'keeps manual thinking when the $route payload hook raises max_tokens',
    async ({ apiKey }) => {
      const { bodyText } = await buildAnthropicRequest(
        'claude-sonnet-4-5',
        context,
        { maxTokens: 1024, reasoning: 'low' },
        defaultCache,
        false,
        apiKey
          ? undefined
          : {
              deviceId: 'd'.repeat(64),
              accountUuid:
                '00000000-0000-4000-8000-000000000001' as ProviderAccountUuid,
              sessionId: 'pi-output-limit',
            },
        { apiKey, onPayload: (body) => ({ ...body, max_tokens: 8192 }) },
      )
      expect(JSON.parse(bodyText)).toMatchObject({
        max_tokens: 8192,
        thinking: { type: 'enabled', budget_tokens: 4096 },
      })
    },
  )

  test('keeps the context clamp reply reserve when the payload hook raises max_tokens', async () => {
    const { bodyText } = await buildAnthropicRequest(
      'claude-sonnet-4-5',
      { messages: [userMsg('Continue')] },
      { maxTokens: 25_000, reasoning: 'low', thinkingBudgets: { low: 5000 } },
      defaultCache,
      false,
      undefined,
      {
        modelLimits: { contextWindow: 10_000 },
        onPayload: (body) => ({ ...body, max_tokens: 25_000 }),
      },
    )
    expect(JSON.parse(bodyText)).toMatchObject({
      max_tokens: 25_000,
      thinking: { type: 'enabled', budget_tokens: 4877 },
    })
  })
})

// Mirrors the shape of Pi's real prompt: instruction paragraphs followed by the
// documentation paragraph, which is the only part Anthropic rejects in system[].
const PI_PROMPT = [
  'KEEP ONE: you are an assistant.',
  'KEEP TWO: available tools.',
  'Pi documentation (read only when the user asks about pi itself):\n- MOVE THIS',
].join('\n\n')

test('conversion strips a lane delivery nonce when the host hook did not run', async () => {
  const sessionId = 'lane-converter-backstop'
  const user = userMsg(queuePiLaneStart(sessionId))
  try {
    const { bodyText } = await buildAnthropicRequest(
      TEST_MODEL_ID,
      { messages: [user] },
      { sessionId },
      defaultCache,
    )
    expect(user).toMatchObject({ role: 'user', content: LANE_START_TEXT })
    expect(bodyText).not.toContain('cortexkit lane start:')
    expect(bodyText).toContain(LANE_START_TEXT)
  } finally {
    forgetPiLaneStarts(sessionId)
  }
})

test('lane nonce stripping preserves pasted markers not pending in this session', async () => {
  const sessionId = 'lane-issued-here'
  const raw = queuePiLaneStart(sessionId)
  const invented = `${LANE_START_TEXT}\n[cortexkit lane start: 12345678-1234-1234-1234-123456789abc]`
  try {
    for (const [content, id] of [
      [invented, sessionId],
      [raw, 'lane-other-session'],
    ] as const) {
      const user = userMsg(content)
      stripPiLaneStartNonce(user, id)
      expect(user).toEqual(userMsg(content))
      const { body } = await buildAnthropicRequest(
        TEST_MODEL_ID,
        { messages: [user] },
        { sessionId: id },
        defaultCache,
      )
      expect(JSON.stringify(body.messages)).toContain(JSON.stringify(content))
    }
    const delivered = userMsg(raw)
    stripPiLaneStartNonce(delivered, sessionId)
    expect(delivered).toMatchObject({ content: LANE_START_TEXT })
    const replay = userMsg(raw)
    stripPiLaneStartNonce(replay, sessionId)
    expect(replay).toEqual(userMsg(raw))
  } finally {
    forgetPiLaneStarts(sessionId)
  }
})

test('conversion strips an issued delivery nonce from a later text block', async () => {
  const sessionId = 'lane-converter-multipart'
  const user: Message = {
    role: 'user',
    timestamp: 0,
    content: [
      { type: 'text', text: 'Other content' },
      { type: 'text', text: queuePiLaneStart(sessionId) },
    ],
  }
  try {
    const { bodyText } = await buildAnthropicRequest(
      TEST_MODEL_ID,
      { messages: [user] },
      { sessionId },
      defaultCache,
    )
    expect(bodyText).not.toContain('cortexkit lane start:')
    expect(bodyText).toContain('Other content')
    expect(bodyText).toContain(LANE_START_TEXT)
    expect({
      marked: isPiLaneStartMessage(user),
      ready: takePiLaneStart([user], sessionId),
    }).toEqual({ marked: false, ready: false })
  } finally {
    forgetPiLaneStarts(sessionId)
  }
})

test('a lane delivery survives queuing more than 128 sessions', async () => {
  const sessionId = 'lane-oldest-pending'
  const user = userMsg(queuePiLaneStart(sessionId))
  const others = Array.from({ length: 128 }, (_, i) => `lane-pending-${i}`)
  try {
    for (const id of others) queuePiLaneStart(id)
    const { body } = await buildAnthropicRequest(
      TEST_MODEL_ID,
      { messages: [user] },
      { sessionId },
      defaultCache,
    )
    expect(user.content).toBe(LANE_START_TEXT)
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: LANE_START_TEXT,
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  } finally {
    for (const id of [sessionId, ...others]) forgetPiLaneStarts(id)
  }
})

test('a ready lane delivery survives queuing another session before dispatch', () => {
  const sessionId = 'lane-ready-under-pressure'
  const other = 'lane-queue-before-dispatch'
  const others = Array.from(
    { length: 128 },
    (_, i) => `lane-ready-pending-${i}`,
  )
  try {
    for (const id of others) queuePiLaneStart(id)
    const user: Message = {
      role: 'user',
      timestamp: 0,
      content: [{ type: 'text', text: queuePiLaneStart(sessionId) }],
    }
    stripPiLaneStartNonce(user, sessionId)
    expect(user.content).toEqual([{ type: 'text', text: LANE_START_TEXT }])
    expect(isPiLaneStartMessage(user)).toBe(true)

    queuePiLaneStart(other)
    expect(takePiLaneStart([user], sessionId)).toBe(true)
    expect(takePiLaneStart([user], sessionId)).toBe(false)
  } finally {
    for (const id of [sessionId, other, ...others]) forgetPiLaneStarts(id)
  }
})

test.each([false, true])(
  'a ready lane delivery expires after one day (another queue: %s)',
  (queueAnother) => {
    const sessionId = 'lane-expiring-ready'
    const other = 'lane-queue-after-ready-expiry'
    const day = 24 * 60 * 60 * 1000
    const clock = spyOn(Date, 'now').mockReturnValue(day)
    try {
      const user = userMsg(queuePiLaneStart(sessionId))
      stripPiLaneStartNonce(user, sessionId)
      expect(isPiLaneStartMessage(user)).toBe(true)

      clock.mockReturnValue(2 * day)
      if (queueAnother) queuePiLaneStart(other)
      expect(takePiLaneStart([user], sessionId)).toBe(false)
    } finally {
      clock.mockRestore()
      forgetPiLaneStarts(sessionId)
      forgetPiLaneStarts(other)
    }
  },
)

test('queuing a lane start expires old nonces without dropping newer ones in the same session', () => {
  const sessionId = 'lane-expiring-nonces'
  const other = 'lane-queue-after-expiry'
  const day = 24 * 60 * 60 * 1000
  const clock = spyOn(Date, 'now').mockReturnValue(day)
  try {
    const old = queuePiLaneStart(sessionId)
    clock.mockReturnValue(day + 1000)
    const fresh = queuePiLaneStart(sessionId)
    clock.mockReturnValue(2 * day + 1)
    queuePiLaneStart(other)

    const user = userMsg(`${old}\n${fresh}`)
    stripPiLaneStartNonce(user, sessionId)
    expect(user.content).toBe(`${old}\n${LANE_START_TEXT}`)
  } finally {
    clock.mockRestore()
    forgetPiLaneStarts(sessionId)
    forgetPiLaneStarts(other)
  }
})

test('a lane delivery scrubs embedded envelopes without changing surrounding text', async () => {
  const sessionId = 'lane-embedded-envelope'
  const raw = queuePiLaneStart(sessionId)
  const raw2 = queuePiLaneStart(sessionId)
  const pasted = `${LANE_START_TEXT}\n[cortexkit lane start: 12345678-1234-1234-1234-123456789abc]`
  const user = userMsg(`prefix\n${raw}\n${pasted}\n${raw2}\n${raw}\nsuffix`)
  const clean = `prefix\n${LANE_START_TEXT}\n${pasted}\n${LANE_START_TEXT}\n${LANE_START_TEXT}\nsuffix`
  try {
    const { body } = await buildAnthropicRequest(
      TEST_MODEL_ID,
      { messages: [user] },
      { sessionId },
      defaultCache,
    )
    expect(user.content).toBe(clean)
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: clean, cache_control: { type: 'ephemeral' } },
        ],
      },
    ])
    expect({
      marked: isPiLaneStartMessage(user),
      ready: takePiLaneStart([user], sessionId),
    }).toEqual({ marked: false, ready: false })
  } finally {
    forgetPiLaneStarts(sessionId)
  }
})

test.each([
  'default',
  'short',
  'long',
  'none',
  'env long',
  'env none',
  'compat short',
] as const)(
  'paid Pi cache markers match the native request (%s)',
  async (retention) => {
    const tools = ['read', 'write'].map((name) => ({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
    }))
    const context = {
      systemPrompt: PI_PROMPT,
      tools,
      messages: [userMsg('First'), assistantMsg('Reply'), userMsg('Latest')],
    }
    const model: Model<'anthropic-messages'> = {
      id: 'claude-sonnet-5',
      name: 'Sonnet',
      api: 'anthropic-messages',
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 4096,
      ...(retention === 'compat short' && {
        compat: {
          supportsLongCacheRetention: false,
          supportsCacheControlOnTools: false,
        },
      }),
    }
    const options: SimpleStreamOptions = {
      env: {
        PI_CACHE_RETENTION:
          retention === 'env long'
            ? 'long'
            : retention === 'env none'
              ? 'none'
              : 'short',
      },
      ...(retention === 'compat short'
        ? { cacheRetention: 'long' }
        : retention === 'short' || retention === 'long' || retention === 'none'
          ? { cacheRetention: retention }
          : {}),
    }
    const { body: native } = await captureNativeAnthropicCacheRequest(
      model,
      context,
      // Pi's resolveCacheRetention reads only "long" from the environment,
      // so an environment "none" gets Pi's short markers on both sides.
      options,
    )
    const { body, bodyText, cacheTtlMs } = await buildAnthropicRequest(
      model.id,
      context,
      options,
      { enabled: true, mode: 'automatic' },
      false,
      undefined,
      { apiKey: true, apiKeyModelCompat: model.compat },
    )
    const toolMarkers = (request: typeof body) =>
      request.tools?.map(({ name, cache_control }) => [name, cache_control])
    expect(body.system).toEqual(native.system)
    expect(toolMarkers(body)).toEqual(toolMarkers(native))
    expect(body.messages[0]?.content).toBe('First')
    expect(body.messages.at(-1)?.content).toEqual(
      native.messages.at(-1)?.content,
    )
    expect(body.cache_control).toBeUndefined()
    expect(bodyText).not.toContain('x-anthropic-billing-header')
    const control = native.system?.at(-1)?.cache_control
    expect(cacheTtlMs).toBe(
      control && typeof control === 'object'
        ? 'ttl' in control && control.ttl === '1h'
          ? 3_600_000
          : 300_000
        : 0,
    )
  },
)

test('Pi full-after-thread trades only its system slot for the accepted full tail', async () => {
  const messages = [
    userMsg('first'),
    assistantMsg('prior'),
    userMsg('old full tail'),
  ]
  const build = async (
    history: Message[],
    mode: 'hybrid' | 'automatic' = 'hybrid',
  ) =>
    (
      await buildAnthropicRequest(
        TEST_MODEL_ID,
        {
          messages: history,
          systemPrompt: PI_PROMPT,
          tools: [
            {
              name: 'read',
              description: 'Read',
              parameters: { properties: {}, required: [] },
            },
          ],
        },
        undefined,
        { enabled: true, mode },
      )
    ).body
  const first = await build(messages)
  const tracker = new MessageThreadTracker(10, () => 0)
  const input = {
    body: first,
    betas: [],
    account: 'pi-account',
    credential: 'pi-row',
    session: 'pi-tail',
    cacheSlot: piThreadCacheSlot,
  }
  tracker.prepare(input).complete({
    messageId: 'msg_pi_full',
    stopped: true,
    stopReason: 'end_turn',
    reply: { role: 'assistant', content: 'answer' },
  })
  const body = await build([
    ...messages,
    assistantMsg('answer'),
    userMsg('new tail'),
  ])
  const normal = new MessageThreadTracker().prepare({ ...input, body })
  expect(JSON.stringify(normal.body)).toBe(
    JSON.stringify({ ...body, thread: { type: 'create' } }),
  )
  const continuation = tracker.prepare({ ...input, body })
  expect(continuation.decision.type).toBe('continue')
  continuation.complete({
    messageId: 'msg_pi_continue',
    stopped: true,
    stopReason: 'end_turn',
    reply: { role: 'assistant', content: 'answer' },
  })
  const prepared = tracker.prepare({ ...input, body, stateless: true })
  const result = prepared.body as typeof body
  expect(
    (result.messages[2]!.content as Record<string, unknown>[])[0]
      ?.cache_control,
  ).toEqual({ type: 'ephemeral', ttl: '1h' })
  expect(result.system?.every((block) => !block.cache_control)).toBe(true)
  expect(result.tools).toEqual(body.tools)
  expect(result.messages[0]).toEqual(body.messages[0])
  expect(result.messages.at(-1)).toEqual(body.messages.at(-1))
  expect(JSON.stringify(result).match(/"cache_control"/g)).toHaveLength(4)
  expect(piThreadCacheSlot(await build(messages, 'automatic'))).toBeUndefined()
})

// systemPrompt is opt-in. buildAnthropicRequest splits a non-empty prompt between
// system[] and the first user message, so tests that assert raw conversion output
// pass no prompt and observe messages unchanged. The split itself is covered by
// the "Claude Code system[] shape" block below.
async function buildMessages(
  messages: Message[],
  systemPrompt?: string,
  modelId = TEST_MODEL_ID,
) {
  const context = {
    messages,
    systemPrompt,
    tools: [],
  }
  const { body } = await buildAnthropicRequest(
    modelId,
    context as any,
    undefined,
    defaultCache,
  )
  return body.messages
}

test('assistant responseId does not change serialized request bytes', async () => {
  const messages = [
    userMsg('Hello'),
    assistantMsg('I will use a tool.'),
    userMsg('Please continue.'),
    toolCallMsg('tool-1', 'read', { path: 'notes.txt' }),
    toolResultMsg('tool-1', 'Contents'),
    assistantMsg('Here is the result.'),
    userMsg('Thanks'),
  ]
  const build = async (history: Message[]) =>
    (
      await buildAnthropicRequest(
        TEST_MODEL_ID,
        { messages: history, tools: [] } as Context,
        undefined,
        defaultCache,
      )
    ).bodyText
  const withResponseIds = messages.map((message, index) =>
    message.role === 'assistant'
      ? { ...message, responseId: `msg_history_${index}` }
      : message,
  )
  const original = await build(messages)
  expect(original).toContain('Here is the result.')
  expect(await build(withResponseIds)).toBe(original)
})

describe('fast mode model eligibility', () => {
  test.each([
    ['claude-opus-4-6', false],
    ['claude-opus-4-7', false],
    ['claude-opus-4-8', true],
    ['claude-opus-5', true],
    ['claude-opus-5-5', true],
  ])('Pi sends speed only for eligible %s', async (model, enabled) => {
    const { body } = await buildAnthropicRequest(
      model,
      { messages: [userMsg('hello')], tools: [] } as Context,
      undefined,
      defaultCache,
      true,
    )
    expect(body.speed).toBe(enabled ? 'fast' : undefined)
  })
})

describe('buildAnthropicRequest — trailing assistant boundary', () => {
  test('refuses a meaningful trailing assistant message', async () => {
    await expect(
      buildMessages([userMsg('hello'), assistantMsg('I will help')]),
    ).rejects.toBeInstanceOf(TrailingAssistantHistoryError)
  })

  test('refuses multiple meaningful trailing assistant messages', async () => {
    await expect(
      buildMessages([
        userMsg('hello'),
        assistantMsg('first'),
        assistantMsg('second'),
      ]),
    ).rejects.toBeInstanceOf(TrailingAssistantHistoryError)
  })

  test('preserves assistant message followed by user message', async () => {
    const messages = await buildMessages([
      userMsg('hello'),
      assistantMsg('response'),
      userMsg('follow up'),
    ])
    expect(messages.length).toBe(3)
    expect(messages[0]?.role).toBe('user')
    expect(messages[1]?.role).toBe('assistant')
    expect(messages[2]?.role).toBe('user')
  })

  test('preserves assistant with tool_use followed by tool_result', async () => {
    const messages = await buildMessages([
      userMsg('do something'),
      toolCallMsg('tool_1', 'Bash'),
      toolResultMsg('tool_1', 'output'),
    ])
    expect(messages.length).toBe(3)
    expect(messages[0]?.role).toBe('user')
    expect(messages[1]?.role).toBe('assistant')
    expect(messages[2]?.role).toBe('user') // tool_result maps to user role
  })

  test('refuses a meaningful trailing assistant after tool_result', async () => {
    await expect(
      buildMessages([
        userMsg('do something'),
        toolCallMsg('tool_1', 'Bash'),
        toolResultMsg('tool_1', 'output'),
        assistantMsg('based on that output...'),
      ]),
    ).rejects.toBeInstanceOf(TrailingAssistantHistoryError)
  })

  test('handles user-only conversation', async () => {
    const messages = await buildMessages([userMsg('hello')])
    expect(messages.length).toBe(1)
    expect(messages[0]?.role).toBe('user')
  })

  test('handles empty messages array', async () => {
    const messages = await buildMessages([])
    expect(messages.length).toBe(0)
  })

  test('refuses an all-assistant conversation with content', async () => {
    await expect(
      buildMessages([assistantMsg('first'), assistantMsg('second')]),
    ).rejects.toBeInstanceOf(TrailingAssistantHistoryError)
  })

  test('refuses opaque foreign thinking before lowering can erase the tail', async () => {
    const context: Context = {
      tools: [],
      messages: [
        userMsg('original question'),
        {
          role: 'assistant',
          content: [
            {
              type: 'thinking',
              thinking: '',
              thinkingSignature: 'opaque-foreign-signature',
            },
          ],
          api: 'anthropic-messages',
          provider: 'anthropic',
          model: 'claude-opus-4-8',
          stopReason: 'stop',
          timestamp: 1,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        },
      ],
    }
    const before = JSON.stringify(context)
    await expect(
      buildAnthropicRequest(
        'claude-opus-5-5',
        context,
        undefined,
        defaultCache,
      ),
    ).rejects.toBeInstanceOf(TrailingAssistantHistoryError)
    expect(JSON.stringify(context)).toBe(before)
  })

  test('removes a provably empty assistant trailer', async () => {
    const messages = await buildMessages([
      userMsg('hello'),
      assistantMsg(' \n\t'),
    ])
    expect(messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'hello',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  })
})

describe('convertMessages — basic transforms', () => {
  test('converts user text message', async () => {
    const messages = await buildMessages([userMsg('hello world')])
    expect(messages.length).toBe(1)
    expect(messages[0]).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'hello world',
          cache_control: { type: 'ephemeral' },
        },
      ],
    })
  })

  test('skips empty user messages', async () => {
    const messages = await buildMessages([userMsg(''), userMsg('real message')])
    expect(messages.length).toBe(1)
    expect(messages[0]).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'real message',
          cache_control: { type: 'ephemeral' },
        },
      ],
    })
  })

  test('converts assistant text blocks', async () => {
    const messages = await buildMessages([
      userMsg('hi'),
      assistantMsg('hello back'),
      userMsg('thanks'),
    ])
    expect(messages[1]?.role).toBe('assistant')
    const content = messages[1]?.content as Array<Record<string, unknown>>
    expect(content[0]).toEqual({ type: 'text', text: 'hello back' })
  })

  test('converts tool_use and tool_result round-trip', async () => {
    const messages = await buildMessages([
      userMsg('run ls'),
      toolCallMsg('call_1', 'Bash'),
      toolResultMsg('call_1', 'file1.txt'),
      userMsg('thanks'),
    ])
    expect(messages.length).toBe(4)

    // assistant with tool_use
    const assistantContent = messages[1]?.content as Array<
      Record<string, unknown>
    >
    expect(assistantContent[0]?.type).toBe('tool_use')
    expect(assistantContent[0]?.name).toBe('Bash')

    // tool_result mapped to user role
    const toolContent = messages[2]?.content as Array<Record<string, unknown>>
    expect(toolContent[0]?.type).toBe('tool_result')
    expect(toolContent[0]?.tool_use_id).toBe('call_1')
  })

  test('drops interrupted assistant tool_use without an immediate tool_result', async () => {
    const messages = await buildMessages([
      userMsg('run ls'),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will run a command.' },
          {
            type: 'toolCall',
            id: 'toolu_aborted',
            name: 'Bash',
            arguments: {},
          },
        ],
        stopReason: 'aborted',
        timestamp: 0,
      } as unknown as Message,
      userMsg('continue'),
    ])

    expect(messages).toHaveLength(2)
    expect(messages.map((message) => message.role)).toEqual(['user', 'user'])
    expect(JSON.stringify(messages)).not.toContain('tool_use')
    expect(JSON.stringify(messages)).not.toContain('toolu_aborted')
  })

  test('drops incomplete multi-tool assistant turns and their orphan result', async () => {
    const messages = await buildMessages([
      userMsg('run tools'),
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tool_a', name: 'Bash', arguments: {} },
          { type: 'toolCall', id: 'tool_b', name: 'Bash', arguments: {} },
        ],
        timestamp: 0,
      } as unknown as Message,
      toolResultMsg('tool_a', 'partial output'),
      userMsg('continue'),
    ])

    expect(messages).toHaveLength(2)
    expect(messages.map((message) => message.role)).toEqual(['user', 'user'])
    expect(JSON.stringify(messages)).not.toContain('tool_use')
    expect(JSON.stringify(messages)).not.toContain('tool_result')
  })

  test('drops orphan tool_result messages', async () => {
    const messages = await buildMessages([
      userMsg('hello'),
      toolResultMsg('tool_without_call', 'orphan output'),
      userMsg('continue'),
    ])

    expect(messages).toHaveLength(2)
    expect(messages.map((message) => message.role)).toEqual(['user', 'user'])
    expect(JSON.stringify(messages)).not.toContain('tool_result')
  })

  test('sanitizes surrogate pairs in text', async () => {
    const messages = await buildMessages([userMsg('hello \uD800 world')])
    expect(messages[0]).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'hello \uFFFD world',
          cache_control: { type: 'ephemeral' },
        },
      ],
    })
  })

  test('preserves valid surrogate pairs (astral characters) in text', async () => {
    // The /gu sanitize regex must only replace LONE surrogates — a valid
    // surrogate pair (😀 = \uD83D\uDE00) is a single astral code point and
    // must survive unmangled.
    const messages = await buildMessages([userMsg('hi \uD83D\uDE00 there')])
    expect(messages[0]).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'hi \uD83D\uDE00 there',
          cache_control: { type: 'ephemeral' },
        },
      ],
    })
  })

  test('sanitizes tool IDs with invalid characters', async () => {
    const messages = await buildMessages([
      userMsg('run it'),
      toolCallMsg('call_xxx|fc_yyy', 'Bash'),
      toolResultMsg('call_xxx|fc_yyy', 'output'),
      userMsg('done'),
    ])
    const assistantContent = messages[1]?.content as Array<
      Record<string, unknown>
    >
    expect(assistantContent[0]?.id).toBe('call_xxx_fc_yyy')
    const toolContent = messages[2]?.content as Array<Record<string, unknown>>
    expect(toolContent[0]?.tool_use_id).toBe('call_xxx_fc_yyy')
  })
})

describe('convertMessages — empty base64 image guard', () => {
  test('filters out image with empty data from user message', async () => {
    const messages = await buildMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'see image' },
          { type: 'image', mimeType: 'image/png', data: '' },
        ],
        timestamp: 0,
      } as Message,
    ])
    const content = messages[0]?.content as Array<Record<string, unknown>>
    expect(content.length).toBe(1)
    expect(content[0]?.type).toBe('text')
  })

  test('filters out image with null/undefined data', async () => {
    const messages = await buildMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'screenshot' },
          { type: 'image', mimeType: 'image/png', data: null },
        ],
        timestamp: 0,
      } as Message,
    ])
    const content = messages[0]?.content as Array<Record<string, unknown>>
    expect(content.length).toBe(1)
    expect(content[0]?.type).toBe('text')
  })

  test('adds placeholder text when all images filtered and no text remains', async () => {
    const messages = await buildMessages([
      {
        role: 'user',
        content: [{ type: 'image', mimeType: 'image/png', data: '' }],
        timestamp: 0,
      } as Message,
    ])
    const content = messages[0]?.content as Array<Record<string, unknown>>
    expect(content[0]?.type).toBe('text')
    expect(content[0]?.text).toBe('(see attached image)')
  })

  test('keeps valid image with actual data', async () => {
    const messages = await buildMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
        ],
        timestamp: 0,
      } as Message,
    ])
    const content = messages[0]?.content as Array<Record<string, unknown>>
    expect(content.length).toBe(2)
    expect(content[1]?.type).toBe('image')
  })
})

describe('buildAnthropicRequest — Claude Code system[] shape', () => {
  // Anthropic rejects Pi's documentation paragraph inside the top-level
  // system[] array — see the note in convert.ts. These cases pin the resulting
  // shape: the remaining paragraphs stay in system[], and the documentation
  // paragraph is carried as its own marked content block ahead of the user's
  // text inside the first user message.
  async function buildBody(messages: Message[], systemPrompt?: string) {
    const { body } = await buildAnthropicRequest(
      'claude-sonnet-4-20250514',
      { messages, systemPrompt, tools: [] } as any,
      undefined,
      defaultCache,
    )
    return body
  }

  test('keeps the non-documentation paragraphs in system[]', async () => {
    const body = await buildBody([userMsg('hello')], PI_PROMPT)
    expect(body.system).toHaveLength(3)
    const text = String(body.system?.[2]?.text)
    expect(text).toContain('KEEP ONE')
    expect(text).toContain('KEEP TWO')
    expect(text).not.toContain('MOVE THIS')
  })

  test('carries the documentation paragraph as its own block ahead of the user text', async () => {
    const body = await buildBody([userMsg('hello')], PI_PROMPT)
    const content = body.messages[0]?.content as Array<Record<string, unknown>>
    expect(content).toHaveLength(2)
    expect(String(content[0]?.text)).toContain('MOVE THIS')
    expect(content[1]).toMatchObject({ type: 'text', text: 'hello' })
  })

  test('marks the documentation block so the cached prefix ends before the user text', async () => {
    // Without this marker the prefix would extend into the user's own words,
    // and a new conversation with a different first message would have to
    // re-cache the paragraph.
    const body = await buildBody([userMsg('hello')], PI_PROMPT)
    const content = body.messages[0]?.content as Array<Record<string, unknown>>
    expect(content[0]?.cache_control).toEqual({ type: 'ephemeral' })
  })

  test('unshifts the documentation block onto a structured first user message', async () => {
    const body = await buildBody(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'see image' },
            { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
          ],
          timestamp: 0,
        } as Message,
      ],
      PI_PROMPT,
    )
    const content = body.messages[0]?.content as Array<Record<string, unknown>>
    expect(content).toHaveLength(3)
    expect(String(content[0]?.text)).toContain('MOVE THIS')
    expect(content[1]).toMatchObject({ type: 'text', text: 'see image' })
  })

  test('drops the documentation paragraph when there is no user message to carry it', async () => {
    await expect(
      buildBody([assistantMsg('only assistant')], PI_PROMPT),
    ).rejects.toBeInstanceOf(TrailingAssistantHistoryError)
    // No user exists to carry the documentation block in an empty history.
    // The instruction paragraphs still remain in system[].
    const body = await buildBody([], PI_PROMPT)
    expect(body.messages).toHaveLength(0)
    expect(body.system).toHaveLength(3)
    expect(JSON.stringify(body.system)).not.toContain('MOVE THIS')
  })

  test('moves the complete prompt ahead of user text when the documentation heading is unknown', async () => {
    const renamedPrompt = [
      'KEEP ONE: you are an assistant.',
      'Reference material for Pi (read only when asked):\n- MOVE THIS',
    ].join('\n\n')
    const body = await buildBody([userMsg('hello')], renamedPrompt)

    expect(body.system).toHaveLength(2)
    expect(JSON.stringify(body.system)).not.toContain('KEEP ONE')
    expect(JSON.stringify(body.system)).not.toContain('MOVE THIS')
    const content = body.messages[0]?.content as Array<Record<string, unknown>>
    expect(content).toHaveLength(2)
    expect(content[0]).toEqual({
      type: 'text',
      text: renamedPrompt,
      cache_control: { type: 'ephemeral' },
    })
    expect(content[1]).toMatchObject({ type: 'text', text: 'hello' })
  })

  test('leaves system[] and messages untouched when no prompt is set', async () => {
    const body = await buildBody([userMsg('hello')])
    expect(body.system).toHaveLength(2)
    expect(body.messages[0]).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'hello',
          cache_control: { type: 'ephemeral' },
        },
      ],
    })
  })

  test('pins the Claude Code suffix by Pi session across compacted history', async () => {
    const buildForSession = async (text: string, sessionId: string) =>
      (
        await buildAnthropicRequest(
          TEST_MODEL_ID,
          { messages: [userMsg(text)], systemPrompt: '', tools: [] } as any,
          { sessionId } as any,
          defaultCache,
        )
      ).body

    const first = await buildForSession('messCage', 'pi-suffix-session')
    const compacted = await buildForSession(
      'replacement compaction summary',
      'pi-suffix-session',
    )
    const other = await buildForSession(
      'replacement compaction summary',
      'pi-suffix-other-session',
    )

    const firstHeader = String(first.system?.[0]?.text)
    expect(String(compacted.system?.[0]?.text)).toContain(
      `cc_version=${CLAUDE_CODE_VERSION}.${computeCcVersionSuffix('messCage', CLAUDE_CODE_VERSION)};`,
    )
    expect(String(compacted.system?.[0]?.text)).toBe(firstHeader)
    expect(String(other.system?.[0]?.text)).not.toBe(firstHeader)
  })

  test('recomputes the Claude Code suffix from changing first-user text without a session id', async () => {
    const first = await buildBody([userMsg('messCage')])
    const changed = await buildBody([userMsg('messDage')])
    const firstHeader = String(first.system?.[0]?.text)
    const changedHeader = String(changed.system?.[0]?.text)

    expect(firstHeader).toContain(
      `cc_version=${CLAUDE_CODE_VERSION}.${computeCcVersionSuffix('messCage', CLAUDE_CODE_VERSION)};`,
    )
    expect(changedHeader).toContain(
      `cc_version=${CLAUDE_CODE_VERSION}.${computeCcVersionSuffix('messDage', CLAUDE_CODE_VERSION)};`,
    )
    expect(changedHeader).not.toBe(firstHeader)
  })
})

describe('buildAnthropicRequest — Fable/Mythos thinking', () => {
  test('maps Pi reasoning to output_config effort for Claude Fable 5', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-fable-5',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      { reasoning: 'high' } as any,
      defaultCache,
    )

    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config).toEqual({ effort: 'high' })
  })

  test('requests summarized adaptive thinking for Claude Fable 5 without explicit reasoning', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-fable-5',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      {} as any,
      defaultCache,
    )

    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config).toBeUndefined()
  })

  test('adds Fable 5.1 binding controls when compacted history replays signed thinking', async () => {
    const identity = {
      deviceId: 'd'.repeat(64),
      accountIdentity: 'main',
      accountUuid: 'account-uuid' as ProviderAccountUuid,
      sessionId: 'identity-session',
    }
    const { body } = await buildAnthropicRequest(
      'claude-fable-5-1',
      {
        messages: [
          userMsg('compaction summary'),
          thinkingToolMsg('reason', 'signature', 'tool_1', {
            model: 'claude-fable-5-1',
          }),
          toolResultMsg('tool_1', 'result'),
          userMsg('continue'),
        ],
        systemPrompt: 'test',
        tools: [],
      } as any,
      { sessionId: 'pi-fable-5-1-binding' } as any,
      defaultCache,
      false,
      identity,
      { thinkingPrefixMismatchBehavior: 'drop_block' },
    )

    expect(body.thinking as Record<string, unknown>).toEqual({
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    })
  })

  test('injects Pi effort changes before their user turns', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-fable-5-1',
      {
        messages: [
          userMsg('first'),
          assistantMsg('first answer'),
          userMsg('second'),
        ],
        systemPrompt: 'test',
        tools: [],
      } as any,
      { sessionId: 'pi-fable-5-1-effort', reasoning: 'high' } as any,
      defaultCache,
      false,
      undefined,
      {
        effortTransitions: [
          { afterAssistantMessages: 0, effort: 'low' },
          { afterAssistantMessages: 1, effort: 'high' },
        ],
      },
    )

    expect(body.output_config).toEqual({ effort: 'low' })
    expect(body.messages[2]).toEqual({
      role: 'system',
      content: [],
      output_config: { effort: 'high' },
    })
  })

  for (const model of [
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
    'claude-mythos-5-2',
    'claude-opus-5',
    'claude-mythos-5-1',
  ]) {
    test(`injects Pi effort changes before their user turns for ${model}`, async () => {
      const context = {
        messages: [
          userMsg('first'),
          assistantMsg('first answer'),
          userMsg('second'),
        ],
        systemPrompt: 'test',
        tools: [],
      } as any
      const build = (
        effortTransitions: {
          afterAssistantMessages: number
          effort: 'low' | 'high'
        }[],
      ) =>
        buildAnthropicRequest(
          model,
          context,
          { sessionId: `pi-${model}-effort`, reasoning: 'high' } as any,
          defaultCache,
          false,
          undefined,
          { effortTransitions },
        )

      const { body } = await build([
        { afterAssistantMessages: 0, effort: 'low' },
        { afterAssistantMessages: 1, effort: 'high' },
      ])
      expect(body.output_config).toEqual({ effort: 'low' })
      expect(body.messages[2]).toEqual({
        role: 'system',
        content: [],
        output_config: { effort: 'high' },
      })

      // The requested effort is already the baseline, so a steady effort
      // leaves the request byte-identical to a request with no history.
      const untouched = (await build([])).bodyText
      expect(
        (await build([{ afterAssistantMessages: 0, effort: 'high' }])).bodyText,
      ).toBe(untouched)
      expect(JSON.parse(untouched).output_config).toEqual({ effort: 'high' })
    })
  }

  test('leaves Fable 5 and Mythos 5 requests unchanged by effort history', async () => {
    for (const model of ['claude-fable-5', 'claude-mythos-5']) {
      const build = (
        effortTransitions: {
          afterAssistantMessages: number
          effort: 'low' | 'high'
        }[],
      ) =>
        buildAnthropicRequest(
          model,
          {
            messages: [
              userMsg('first'),
              assistantMsg('first answer'),
              userMsg('second'),
            ],
            systemPrompt: 'test',
            tools: [],
          } as any,
          { sessionId: `pi-${model}-steady`, reasoning: 'high' } as any,
          defaultCache,
          false,
          undefined,
          { effortTransitions },
        )
      const withoutHistory = (await build([])).bodyText
      expect(
        (
          await build([
            { afterAssistantMessages: 0, effort: 'low' },
            { afterAssistantMessages: 1, effort: 'high' },
          ])
        ).bodyText,
      ).toBe(withoutHistory)
      expect(JSON.parse(withoutHistory).output_config).toEqual({
        effort: 'high',
      })
    }
  })

  test('does not add Fable 5.1 binding controls to an API-key request', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-fable-5-1',
      {
        messages: [
          userMsg('compaction summary'),
          thinkingToolMsg('reason', 'signature', 'tool_1', {
            model: 'claude-fable-5-1',
          }),
          toolResultMsg('tool_1', 'result'),
          userMsg('continue'),
        ],
        systemPrompt: 'test',
        tools: [],
      } as any,
      { sessionId: 'pi-fable-5-1-api-route' } as any,
      defaultCache,
    )

    expect(
      (body.thinking as Record<string, unknown>).block_binding,
    ).toBeUndefined()
  })

  test('does not add Fable 5.1 binding controls on a first turn', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-fable-5-1',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      { sessionId: 'pi-fable-5-1-first-turn' } as any,
      defaultCache,
      false,
      {
        deviceId: 'd'.repeat(64),
        accountIdentity: 'main',
        accountUuid: 'account-uuid' as ProviderAccountUuid,
        sessionId: 'identity-session',
      },
    )

    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
  })

  test('keeps manual thinking budgets for non-Fable models', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-opus-4-8',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      { reasoning: 'high', maxTokens: 25_000 },
      defaultCache,
    )

    expect(body.output_config).toBeUndefined()
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 20_480 })
  })
})

describe('buildAnthropicRequest — Sonnet 5 thinking', () => {
  test('requests summarized adaptive thinking for Sonnet 5 without reasoning', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-sonnet-5',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      {} as any,
      defaultCache,
    )

    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
  })

  test('replaces manual reasoning budget with adaptive summarized for Sonnet 5', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-sonnet-5-20260630',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      { reasoning: 'high' } as any,
      defaultCache,
    )

    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config).toEqual({ effort: 'high' })
  })

  test('sets display summarized (not omitted) so Sonnet 5 thinking is visible', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-sonnet-5',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      {} as any,
      defaultCache,
    )

    expect((body.thinking as { display?: string }).display).toBe('summarized')
  })
})

describe('buildAnthropicRequest — Sonnet 5.5 thinking', () => {
  test('sends adaptive summaries and native effort for Sonnet 5.5', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-sonnet-5-5',
      { messages: [userMsg('hello')], tools: [] } as Context,
      { reasoning: 'high' },
      defaultCache,
    )
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config).toEqual({ effort: 'high' })
    expect(body.speed).toBeUndefined()
  })

  test('refuses unsupported minimal effort rather than sending an invalid Sonnet 5.5 request', async () => {
    await expect(
      buildAnthropicRequest(
        'claude-sonnet-5-5',
        { messages: [userMsg('hello')], tools: [] } as Context,
        { reasoning: 'minimal' },
        defaultCache,
      ),
    ).rejects.toThrow('Claude Sonnet 5.5 does not support minimal effort')
  })

  test('honors explicit prefix-mismatch behavior on a signed Sonnet 5.5 continuation', async () => {
    const identity = {
      deviceId: 'd'.repeat(64),
      accountIdentity: 'main',
      accountUuid: 'account-uuid' as ProviderAccountUuid,
      sessionId: 'sonnet-5-5-binding',
    }
    const context = {
      messages: [
        userMsg('original'),
        thinkingToolMsg('reason', 'signature', 'tool_1', {
          model: 'claude-sonnet-5-5',
        }),
        toolResultMsg('tool_1', 'result'),
        userMsg('continue'),
      ],
      tools: [],
    } as Context
    const { body, bodyText } = await buildAnthropicRequest(
      'claude-sonnet-5-5',
      context,
      { sessionId: 'sonnet-5-5-binding' },
      defaultCache,
      false,
      identity,
      { thinkingPrefixMismatchBehavior: 'drop_block' },
    )
    expect(body.thinking).toMatchObject({
      type: 'adaptive',
      display: 'summarized',
    })
    expect(bodyText).toContain(
      '"block_binding":{"prefix_mismatch_behavior":"drop_block"}',
    )
  })
})

describe('buildAnthropicRequest — Opus 5 thinking', () => {
  test('requests summarized adaptive thinking for Opus 5 without reasoning', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-opus-5',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      {} as any,
      defaultCache,
    )

    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config).toBeUndefined()
  })

  test('maps reasoning to output_config effort for Opus 5', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-opus-5-20260701',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      { reasoning: 'high' } as any,
      defaultCache,
    )

    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config).toEqual({ effort: 'high' })
  })

  test('sets display summarized (not omitted) so Opus 5 thinking is visible', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-opus-5',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      {} as any,
      defaultCache,
    )

    expect((body.thinking as { display?: string }).display).toBe('summarized')
  })

  test('keeps manual thinking budgets for non-Opus5 models', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-opus-4-8',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      { reasoning: 'high', maxTokens: 25_000 },
      defaultCache,
    )

    expect(body.output_config).toBeUndefined()
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 20_480 })
  })
})

describe('convertMessages — tool_result content', () => {
  test('injects Error placeholder when is_error=true and content is empty', async () => {
    const messages = await buildMessages([
      userMsg('run it'),
      toolCallMsg('tool_1', 'Bash'),
      {
        role: 'toolResult',
        toolCallId: 'tool_1',
        content: [],
        isError: true,
        timestamp: 0,
      } as unknown as Message,
      userMsg('ok'),
    ])
    const toolContent = messages[2]?.content as Array<Record<string, unknown>>
    expect(toolContent[0]?.is_error).toBe(true)
    const innerContent = toolContent[0]?.content as Array<
      Record<string, unknown>
    >
    expect(innerContent).toEqual([{ type: 'text', text: 'Error' }])
  })

  const image = {
    type: 'image',
    mimeType: 'image/png',
    data: 'aGVsbG8=',
  } as const
  const firstText = { type: 'text', text: 'command failed: exit 1' } as const
  const lastText = { type: 'text', text: 'see log for details' } as const
  const omission = {
    type: 'text',
    text: '[non-text content omitted from error result]',
  }

  test.each([
    {
      name: 'replaces images in a mixed error result with one trailing notice',
      content: [firstText, image, lastText, image],
      isError: true,
      expected: [firstText, lastText, omission],
    },
    {
      name: 'sends only the notice for an image-only error result',
      content: [image],
      isError: true,
      expected: [omission],
    },
    {
      name: 'keeps text-only error content unchanged',
      content: [firstText, lastText],
      isError: true,
      expected: 'command failed: exit 1\nsee log for details',
    },
    {
      name: 'keeps the image in a successful result',
      content: [image],
      isError: false,
      expected: [
        { type: 'text', text: '(see attached image)' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' },
        },
      ],
    },
  ])('$name', async ({ content, isError, expected }) => {
    const result: ToolResultMessage = {
      role: 'toolResult',
      toolCallId: 'tool_1',
      toolName: 'Bash',
      content: [...content],
      isError,
      timestamp: 0,
    }
    const context: Context = {
      messages: [userMsg('run it'), toolCallMsg('tool_1', 'Bash'), result],
      tools: [],
    }
    for (const apiKey of [false, true]) {
      const build = () =>
        buildAnthropicRequest(
          TEST_MODEL_ID,
          context,
          undefined,
          defaultCache,
          false,
          undefined,
          { apiKey },
        )
      const { body, bodyText } = await build()
      const toolContent = body.messages[2]?.content as Array<
        Record<string, unknown>
      >
      expect(toolContent[0]).toMatchObject({
        type: 'tool_result',
        tool_use_id: 'tool_1',
        is_error: isError,
      })
      expect(toolContent[0]?.content).toEqual(expected)
      expect((await build()).bodyText).toBe(bodyText)
    }
  })

  test('injects Error placeholder for consecutive error tool_results', async () => {
    const messages = await buildMessages([
      userMsg('run both'),
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tool_1', name: 'Bash', arguments: {} },
          { type: 'toolCall', id: 'tool_2', name: 'Bash', arguments: {} },
        ],
        timestamp: 0,
      } as Message,
      {
        role: 'toolResult',
        toolCallId: 'tool_1',
        content: [],
        isError: true,
        timestamp: 0,
      } as unknown as Message,
      {
        role: 'toolResult',
        toolCallId: 'tool_2',
        content: [],
        isError: true,
        timestamp: 0,
      } as unknown as Message,
      userMsg('ok'),
    ])
    // Both tool_results should be in same user message (batched)
    const toolContent = messages[2]?.content as Array<Record<string, unknown>>
    expect(toolContent.length).toBe(2)
    for (const tr of toolContent) {
      expect(tr.is_error).toBe(true)
      expect(tr.content).toEqual([{ type: 'text', text: 'Error' }])
    }
  })
})

function thinkingToolMsg(
  thinking: string,
  signature: string,
  toolId: string,
  options: {
    provider?: string
    api?: string
    model?: string
    redacted?: boolean
  } = {},
): Message {
  return {
    role: 'assistant',
    provider: options.provider ?? 'anthropic',
    api: options.api ?? 'cortexkit-anthropic-messages',
    model: options.model ?? TEST_MODEL_ID,
    content: [
      {
        type: 'thinking',
        thinking,
        thinkingSignature: signature,
        redacted: options.redacted,
      },
      { type: 'toolCall', id: toolId, name: 'Bash', arguments: {} },
    ],
    timestamp: 0,
  } as Message
}

describe('convertMessages — signed thinking blocks', () => {
  test('preserves signed thinking with signature in the last assistant turn', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg('reason A', 'sig-A', 'tool_1'),
      toolResultMsg('tool_1', 'out1'),
      thinkingToolMsg('reason B', 'sig-B', 'tool_2'),
      toolResultMsg('tool_2', 'out2'),
    ])

    // Last assistant turn (index 3): thinking preserved verbatim with signature.
    const current = messages[3]?.content as Array<Record<string, unknown>>
    expect(current[0]).toEqual({
      type: 'thinking',
      thinking: 'reason B',
      signature: 'sig-B',
    })
    expect(current[1]?.type).toBe('tool_use')
  })

  test('drops OpenAI encrypted reasoning before sending to Anthropic', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg(
        'gpt reasoning summary',
        JSON.stringify({
          id: 'rs_0020061038ec397b016a2aa86b9e9881968a52480521e392de',
          type: 'reasoning',
          content: [],
          encrypted_content: 'gAAAAABqKqhtOpenAIEncryptedReasoningState',
          summary: [{ type: 'summary_text', text: 'gpt reasoning summary' }],
        }),
        'tool_1',
        { provider: 'openai-codex', model: 'gpt-5.6-sol' },
      ),
      toolResultMsg('tool_1', 'out1'),
    ])

    const block = messages[1]?.content as Array<Record<string, unknown>>
    expect(block[0]).toEqual({
      type: 'tool_use',
      id: 'tool_1',
      name: 'Bash',
      input: {},
    })
    expect(JSON.stringify(messages)).not.toContain('gAAAAABqKqht')
    expect(JSON.stringify(messages)).not.toContain('gpt reasoning summary')
  })

  test('drops another provider thinking without replaying it as text', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg('deepseek reasoning', 'reasoning_content', 'tool_1', {
        provider: 'opencode-go',
        model: 'deepseek-v4-flash',
      }),
      toolResultMsg('tool_1', 'out1'),
    ])

    const block = messages[1]?.content as Array<Record<string, unknown>>
    expect(block).toEqual([
      {
        type: 'tool_use',
        id: 'tool_1',
        name: 'Bash',
        input: {},
      },
    ])
  })

  test('drops a different Anthropic model thinking without replaying it as text', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg('old model reasoning', 'sig-old', 'tool_1', {
        model: 'claude-opus-4-8',
      }),
      toolResultMsg('tool_1', 'out1'),
    ])

    const block = messages[1]?.content as Array<Record<string, unknown>>
    expect(block).toEqual([
      {
        type: 'tool_use',
        id: 'tool_1',
        name: 'Bash',
        input: {},
      },
    ])
  })

  test('drops a different API signature even when provider and model match', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg('Bedrock reasoning', 'sig-bedrock', 'tool_1', {
        api: 'bedrock-converse-stream',
      }),
      toolResultMsg('tool_1', 'out1'),
    ])

    const block = messages[1]?.content as Array<Record<string, unknown>>
    expect(block).toEqual([
      { type: 'tool_use', id: 'tool_1', name: 'Bash', input: {} },
    ])
  })

  test('accepts same-model signatures from Pi native Anthropic history', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg('native reasoning', 'sig-native', 'tool_1', {
        api: 'anthropic-messages',
      }),
      toolResultMsg('tool_1', 'out1'),
    ])

    const block = messages[1]?.content as Array<Record<string, unknown>>
    expect(block[0]).toEqual({
      type: 'thinking',
      thinking: 'native reasoning',
      signature: 'sig-native',
    })
  })

  test('drops foreign redacted thinking because its payload is opaque', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg(
        '[Reasoning redacted]',
        'foreign-redacted-data',
        'tool_1',
        { model: 'claude-opus-4-8', redacted: true },
      ),
      toolResultMsg('tool_1', 'out1'),
    ])

    const block = messages[1]?.content as Array<Record<string, unknown>>
    expect(block).toEqual([
      {
        type: 'tool_use',
        id: 'tool_1',
        name: 'Bash',
        input: {},
      },
    ])
  })

  test('round-trips same-model redacted thinking as an opaque redacted block', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg(
        '[Reasoning redacted]',
        'encrypted-redacted-data',
        'tool_1',
        { redacted: true },
      ),
      toolResultMsg('tool_1', 'out1'),
    ])

    const block = messages[1]?.content as Array<Record<string, unknown>>
    expect(block[0]).toEqual({
      type: 'redacted_thinking',
      data: 'encrypted-redacted-data',
    })
  })

  test('preserves same-model omitted thinking when only its signature is visible', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg('', 'sig-omitted', 'tool_1'),
      toolResultMsg('tool_1', 'out1'),
    ])

    const block = messages[1]?.content as Array<Record<string, unknown>>
    expect(block[0]).toEqual({
      type: 'thinking',
      thinking: '',
      signature: 'sig-omitted',
    })
  })

  test('drops signed thinking with a lone surrogate without replaying it as text', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg('bad\uD800text', 'sig-A', 'tool_1'),
      toolResultMsg('tool_1', 'out1'),
      thinkingToolMsg('reason B', 'sig-B', 'tool_2'),
      toolResultMsg('tool_2', 'out2'),
    ])

    const block = messages[1]?.content as Array<Record<string, unknown>>
    expect(block).toEqual([
      { type: 'tool_use', id: 'tool_1', name: 'Bash', input: {} },
    ])
  })

  test('drops signed last-turn thinking if it has a lone surrogate', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg('safe reason', 'sig-A', 'tool_1'),
      toolResultMsg('tool_1', 'out1'),
      thinkingToolMsg('bad\uD800reason', 'sig-B', 'tool_2'),
      toolResultMsg('tool_2', 'out2'),
    ])

    const current = messages[3]?.content as Array<Record<string, unknown>>
    expect(current).toEqual([
      { type: 'tool_use', id: 'tool_2', name: 'Bash', input: {} },
    ])
  })

  test('drops unsigned thinking without replaying interrupted reasoning as text', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg('interrupted private reasoning', '', 'tool_1'),
      toolResultMsg('tool_1', 'out1'),
    ])
    expect(messages[1]?.content).toEqual([
      { type: 'tool_use', id: 'tool_1', name: 'Bash', input: {} },
    ])
  })

  test.each([
    {
      thinking: 'foreign private reasoning',
      signature: 'sig-old',
      model: 'old-model',
    },
    {
      thinking: 'interrupted private reasoning',
      signature: '',
      model: TEST_MODEL_ID,
    },
    {
      thinking: 'malformed\uD800private reasoning',
      signature: 'sig-bad',
      model: TEST_MODEL_ID,
    },
  ])(
    'omits a thinking-only assistant turn: $thinking',
    async ({ thinking, signature, model }) => {
      const assistant = thinkingToolMsg(thinking, signature, 'unused', {
        model,
      })
      if (assistant.role === 'assistant') assistant.content.pop()
      expect(
        await buildMessages([userMsg('first'), assistant, userMsg('next')]),
      ).toEqual([
        { role: 'user', content: 'first' },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'next',
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
      ])
    },
  )

  test('dropped thinking keeps source effort boundaries and stable final wire bytes', async () => {
    const dropped = thinkingToolMsg(
      'old private reasoning',
      'sig-old',
      'unused',
      { model: 'old-model' },
    )
    if (dropped.role === 'assistant') dropped.content.pop()
    const history = [userMsg('first'), dropped, userMsg('next')]
    const entries = [
      { id: '0', type: 'thinking_level_change', thinkingLevel: 'high' },
      { id: '1', type: 'message', message: history[0] },
      { id: '2', type: 'message', message: history[1] },
      { id: '3', type: 'thinking_level_change', thinkingLevel: 'low' },
      { id: '4', type: 'message', message: history[2] },
    ]
    const effortTransitions = collectPiEffortHistory(entries, entries)
    expect(effortTransitions).toEqual([
      { afterAssistantMessages: 0, effort: 'high' },
      { afterAssistantMessages: 1, effort: 'low' },
    ])
    const build = () =>
      buildAnthropicRequest(
        'claude-opus-5-5',
        { messages: history, tools: [] },
        { reasoning: 'low' },
        { enabled: true, mode: 'explicit' },
        false,
        undefined,
        {
          effortTransitions,
          onPayload: (body) => {
            expect(
              body.messages.some((message) => message.role === 'assistant'),
            ).toBe(false)
          },
        },
      )
    const first = await build()
    const second = await build()
    expect(first.bodyText).toBe(second.bodyText)
    const wire = JSON.parse(first.bodyText)
    expect(wire.output_config).toEqual({ effort: 'high' })
    expect(wire.messages).toEqual([
      { role: 'user', content: 'first' },
      { role: 'system', content: [], output_config: { effort: 'low' } },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'next',
            cache_control: { type: 'ephemeral', ttl: '1h' },
          },
        ],
      },
    ])
    expect(first.bodyText).not.toContain('old private reasoning')
  })

  test('dropped thinking preserves thread continuation and fork base cache placement', async () => {
    const dropped = thinkingToolMsg(
      'old private reasoning',
      'sig-old',
      'unused',
      { model: 'old-model' },
    )
    if (dropped.role === 'assistant') dropped.content.pop()
    const history = [userMsg('first'), dropped, userMsg('base tail')]
    const context = { messages: history, tools: [] }
    const transitions = [
      { afterAssistantMessages: 0, effort: 'high' as const },
      { afterAssistantMessages: 1, effort: 'low' as const },
    ]
    const snapshots = new PiForkEffortSnapshots()
    snapshots.record('head', context, transitions)
    const build = (messages: Message[], forkBaseMessageCount?: number) =>
      buildAnthropicRequest(
        'claude-opus-5-5',
        { messages, tools: [] },
        { reasoning: 'low' },
        { enabled: true, mode: 'explicit' },
        false,
        undefined,
        { effortTransitions: transitions, forkBaseMessageCount },
      )
    const first = await build(history)
    expect(snapshots.match('head', context).messageCount).toBe(3)
    const tracker = new MessageThreadTracker(10, () => 0)
    const input = {
      body: first.body,
      betas: [],
      account: 'pi-account',
      credential: 'pi-row',
      session: 'dropped-thinking-thread',
    }
    tracker.prepare(input).complete({
      messageId: 'msg_before_followup',
      stopped: true,
      stopReason: 'end_turn',
      reply: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
    })
    const laterHistory = [
      ...history,
      assistantMsg('answer'),
      userMsg('followup'),
    ]
    const later = await build(laterHistory)
    const continuation = tracker.prepare({ ...input, body: later.body })
    expect(continuation.decision.type).toBe('continue')
    expect(continuation.body.messages).toEqual([later.body.messages.at(-1)])

    const forkHistory = [
      ...history,
      assistantMsg('answer'),
      {
        role: 'user' as const,
        content: Array.from({ length: 22 }, (_, index) => ({
          type: 'text' as const,
          text: `fork block ${index}`,
        })),
        timestamp: 0,
      },
    ]
    const base = snapshots.match('head', { ...context, messages: forkHistory })
    const fork = await build(forkHistory, base.messageCount)
    expect(fork.body.messages.slice(0, first.body.messages.length)).toEqual(
      first.body.messages,
    )
    expect(
      fork.body.messages.filter((message) => message.role === 'assistant'),
    ).toHaveLength(1)
    expect(fork.bodyText).not.toContain('old private reasoning')
  })

  test('preserves clean signed last-turn thinking verbatim (no surrogate)', async () => {
    const messages = await buildMessages([
      userMsg('q1'),
      thinkingToolMsg('clean reason', 'sig-B', 'tool_2'),
      toolResultMsg('tool_2', 'out2'),
    ])
    const current = messages[1]?.content as Array<Record<string, unknown>>
    expect(current[0]).toEqual({
      type: 'thinking',
      thinking: 'clean reason',
      signature: 'sig-B',
    })
  })
})

describe('buildAnthropicRequest — host system prompt shapes', () => {
  // Oh My Pi types Context.systemPrompt as ordered prompt blocks and hands the
  // array straight to the provider, where `.trim()` threw and no request was
  // ever built (issue #201). Blocks must classify exactly like the joined text.
  // The cast is the point of these cases: the host contradicts the `string`
  // declaration in Pi's Context type at runtime.
  async function buildBody(systemPrompt: unknown) {
    const { body } = await buildAnthropicRequest(
      TEST_MODEL_ID,
      {
        messages: [userMsg('hello')],
        systemPrompt,
        tools: [],
      } as unknown as Context,
      undefined,
      defaultCache,
    )
    return body
  }

  test('splits an ordered block array exactly like the joined prompt', async () => {
    const blocks = PI_PROMPT.split('\n\n')
    expect(blocks).toHaveLength(3)

    const fromBlocks = await buildBody(blocks)
    const fromString = await buildBody(PI_PROMPT)

    expect(fromBlocks.system).toEqual(fromString.system)
    expect(fromBlocks.messages).toEqual(fromString.messages)
    expect(String(fromBlocks.system?.[2]?.text)).toContain('KEEP TWO')
    const content = fromBlocks.messages[0]?.content as Array<
      Record<string, unknown>
    >
    expect(String(content[0]?.text)).toContain('MOVE THIS')
  })

  test('reads structured text blocks for their text', async () => {
    const body = await buildBody(
      PI_PROMPT.split('\n\n').map((text) => ({ type: 'text', text })),
    )
    expect(String(body.system?.[2]?.text)).toContain('KEEP ONE')
    const content = body.messages[0]?.content as Array<Record<string, unknown>>
    expect(String(content[0]?.text)).toContain('MOVE THIS')
  })

  test('drops non-text blocks instead of flattening their metadata', async () => {
    const paragraphs = PI_PROMPT.split('\n\n')
    const body = await buildBody([
      { type: 'text', text: paragraphs[0] },
      { type: 'image', text: 'IMAGE METADATA' },
      { type: 'tool_use', name: 'read', text: 'TOOL METADATA' },
      paragraphs[1],
      { type: 'text', text: paragraphs[2] },
    ])

    const sent = JSON.stringify(body)
    expect(sent).toContain('KEEP ONE')
    expect(sent).toContain('KEEP TWO')
    expect(sent).toContain('MOVE THIS')
    expect(sent).not.toContain('IMAGE METADATA')
    expect(sent).not.toContain('TOOL METADATA')
  })

  test('treats an empty block list as no prompt', async () => {
    const body = await buildBody([])
    expect(body.system).toHaveLength(2)
    expect(body.messages[0]).toEqual({
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'hello',
          cache_control: { type: 'ephemeral' },
        },
      ],
    })
  })
})

describe('buildAnthropicRequest — cache breakpoint budget', () => {
  // Anthropic accepts at most four cache breakpoints per request, and this
  // converter places four itself: the last tool, the last system block, the
  // cached prompt block on the first user message, and the last user block.
  // Adding the top-level control on top of them made five and Anthropic
  // rejected the request before it reached the model (issue #201).
  async function buildBody(cache: {
    enabled: boolean
    mode: 'explicit' | 'automatic' | 'hybrid'
  }) {
    const { body } = await buildAnthropicRequest(
      TEST_MODEL_ID,
      {
        messages: [userMsg('hello')],
        systemPrompt: PI_PROMPT,
        tools: [
          {
            name: 'read',
            description: 'read a file',
            parameters: { properties: {}, required: [] },
          },
        ],
      } satisfies Context,
      undefined,
      cache,
    )
    return body
  }

  const countBreakpoints = (body: unknown) =>
    JSON.stringify(body).split('"cache_control"').length - 1

  async function buildLatestTextOnlyBody(cache: {
    enabled: boolean
    mode: 'explicit' | 'automatic' | 'hybrid'
  }) {
    const { body } = await buildAnthropicRequest(
      TEST_MODEL_ID,
      {
        messages: [
          userMsg('first user message'),
          assistantMsg('previous response'),
          userMsg('newest user message'),
        ],
        systemPrompt: PI_PROMPT,
        tools: [
          {
            name: 'read',
            description: 'read a file',
            parameters: { properties: {}, required: [] },
          },
        ],
      } satisfies Context,
      undefined,
      cache,
    )
    return body
  }

  test('text-only newest user gets the fourth explicit cache marker', async () => {
    const body = await buildLatestTextOnlyBody({
      enabled: true,
      mode: 'explicit',
    })
    expect(countBreakpoints(body)).toBe(4)
    expect(body.messages.at(-1)?.content).toEqual([
      {
        type: 'text',
        text: 'newest user message',
        cache_control: { type: 'ephemeral', ttl: '1h' },
      },
    ])
  })

  test('only wraps the newest text-only user and leaves earlier history unchanged', async () => {
    const { body } = await buildAnthropicRequest(
      TEST_MODEL_ID,
      {
        messages: [
          userMsg('earlier user message'),
          assistantMsg('previous response'),
          userMsg('newest user message'),
        ],
        tools: [],
      } satisfies Context,
      undefined,
      defaultCache,
    )

    expect(body.messages).toEqual([
      { role: 'user', content: 'earlier user message' },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'previous response' }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'newest user message',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ])
  })

  test('automatic cache mode replaces the text-only request markers with one 1h control', async () => {
    const body = await buildLatestTextOnlyBody({
      enabled: true,
      mode: 'automatic',
    })
    expect(countBreakpoints(body)).toBe(1)
    expect(body.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    expect(body.system?.some((block) => block.cache_control)).toBe(false)
    expect(body.tools?.some((tool) => tool.cache_control)).toBe(false)
    expect(
      body.messages.some(
        (message) =>
          Array.isArray(message.content) &&
          message.content.some((block) => block.cache_control),
      ),
    ).toBe(false)
    expect(body.messages.at(-1)?.content).toEqual([
      { type: 'text', text: 'newest user message' },
    ])
  })

  test('hybrid cache mode keeps the four text-only request holders at 1h', async () => {
    const body = await buildLatestTextOnlyBody({
      enabled: true,
      mode: 'hybrid',
    })
    const firstUserBlocks = body.messages[0]?.content as Array<
      Record<string, unknown>
    >
    const newestUserBlocks = body.messages.at(-1)?.content as Array<
      Record<string, unknown>
    >
    const oneHourControl = { type: 'ephemeral', ttl: '1h' }

    expect(countBreakpoints(body)).toBe(4)
    expect(body.cache_control).toBeUndefined()
    expect(firstUserBlocks[0]?.cache_control).toEqual(oneHourControl)
    expect(body.system?.at(-1)?.cache_control).toEqual(oneHourControl)
    expect(body.tools?.at(-1)?.cache_control).toEqual(oneHourControl)
    expect(newestUserBlocks[0]?.cache_control).toEqual(oneHourControl)
  })

  test('Pi hybrid replaces the system slot at the 20-block lookback with a tool-result bridge', async () => {
    const build = async (
      blocks: number,
      mode: 'hybrid' | 'explicit' = 'hybrid',
    ) =>
      (
        await buildAnthropicRequest(
          TEST_MODEL_ID,
          {
            messages: [
              userMsg('first prompt'),
              toolCallMsg('call_1', 'read'),
              toolResultMsg('call_1', 'earlier boundary'),
              {
                ...assistantMsg('response'),
                content: Array.from({ length: blocks }, (_, index) => ({
                  type: 'text' as const,
                  text: `response block ${index}`,
                })),
              },
              userMsg('latest prompt'),
            ],
            systemPrompt: PI_PROMPT,
            tools: [{ name: 'read', description: 'Read', parameters: {} }],
          },
          undefined,
          { enabled: true, mode },
        )
      ).body

    const nearby = await build(18)
    const distant = await build(19)
    const explicit = await build(19, 'explicit')
    const control = { type: 'ephemeral', ttl: '1h' }
    const bridgeBlock = (body: typeof distant) =>
      (body.messages[2]?.content as Record<string, unknown>[] | undefined)?.at(
        -1,
      )
    const bridge = bridgeBlock(distant)
    expect(bridge).toMatchObject({
      type: 'tool_result',
      cache_control: control,
    })
    expect(piThreadCacheSlot(distant)).toBe(bridge)
    expect(distant.system?.some((block) => block.cache_control)).toBe(false)
    expect(distant.messages[0]).toEqual(nearby.messages[0])
    expect(distant.messages.at(-1)).toEqual(nearby.messages.at(-1))
    expect(distant.tools).toEqual(nearby.tools)
    expect(countBreakpoints(distant)).toBe(4)
    for (const body of [nearby, explicit]) {
      expect(body.system?.at(-1)?.cache_control).toEqual(control)
      expect(bridgeBlock(body)).not.toHaveProperty('cache_control')
      expect(countBreakpoints(body)).toBe(4)
    }
  })

  test('Pi hybrid anchors the tail of the first user message beyond the lookback', async () => {
    const { body } = await buildAnthropicRequest(
      TEST_MODEL_ID,
      {
        systemPrompt: PI_PROMPT,
        tools: [{ name: 'read', description: 'Read', parameters: {} }],
        messages: [
          userMsg('Long first prompt'),
          {
            ...assistantMsg('response'),
            content: Array.from({ length: 20 }, (_, index) => ({
              type: 'text' as const,
              text: `response block ${index}`,
            })),
          },
          userMsg('second prompt'),
        ],
      },
      undefined,
      { enabled: true, mode: 'hybrid' },
    )
    expect(piThreadCacheSlot(body)).toEqual({
      type: 'text',
      text: 'Long first prompt',
      cache_control: { type: 'ephemeral', ttl: '1h' },
    })
    expect(body.system?.some((block) => block.cache_control)).toBe(false)
    expect(countBreakpoints(body)).toBe(4)
  })

  test('leaves the full body for an image-bearing array user message unchanged', async () => {
    const firstUserText = 'earlier user message'
    const text = 'look at this'
    const imageData = 'aGVsbG8='
    const { body } = await buildAnthropicRequest(
      TEST_MODEL_ID,
      {
        messages: [
          userMsg(firstUserText),
          assistantMsg('previous response'),
          {
            role: 'user',
            content: [
              { type: 'text', text },
              { type: 'image', mimeType: 'image/png', data: imageData },
            ],
            timestamp: 0,
          } as Message,
        ],
        tools: [],
      } satisfies Context,
      undefined,
      defaultCache,
      false,
      undefined,
      { modelLimits: { maxTokens: 64_000 } },
    )
    const billingHeader =
      `x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION}.` +
      `${computeCcVersionSuffix(firstUserText)}; cc_entrypoint=${CLAUDE_CODE_ENTRYPOINT}; cch=00000;`
    const expected = {
      model: TEST_MODEL_ID,
      max_tokens: 64_000,
      stream: true,
      system: [
        {
          type: 'text',
          text: billingHeader,
        },
        {
          type: 'text',
          text: CLAUDE_CODE_IDENTITY,
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: [
        { role: 'user', content: firstUserText },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'previous response' }],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: imageData,
              },
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
      ],
    }

    expect(JSON.stringify(body)).toBe(JSON.stringify(expected))
  })

  test('places four breakpoints and no top-level control by default', async () => {
    const body = await buildBody({ enabled: false, mode: 'hybrid' })
    expect(countBreakpoints(body)).toBe(4)
    expect(body.cache_control).toBeUndefined()
  })

  test('keeps hybrid within the budget by extending those four to 1h', async () => {
    const body = await buildBody({ enabled: true, mode: 'hybrid' })
    expect(countBreakpoints(body)).toBe(4)
    expect(body.cache_control).toBeUndefined()
    expect(body.system?.at(-1)?.cache_control).toEqual({
      type: 'ephemeral',
      ttl: '1h',
    })
    expect(body.tools?.at(-1)?.cache_control).toEqual({
      type: 'ephemeral',
      ttl: '1h',
    })
  })

  test('spends the whole budget on the top-level control in automatic', async () => {
    const body = await buildBody({ enabled: true, mode: 'automatic' })
    expect(countBreakpoints(body)).toBe(1)
    expect(body.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    expect(body.system?.at(-1)?.cache_control).toBeUndefined()
    expect(body.tools?.at(-1)?.cache_control).toBeUndefined()
  })

  // A tool parameter or tool argument that happens to be named cache_control is
  // caller data, not a breakpoint. A deep walk would delete it in automatic and
  // write ttl into it in hybrid/explicit, silently corrupting the tool contract.
  test.each(['explicit', 'automatic', 'hybrid'] as const)(
    'leaves a tool parameter named cache_control untouched in %s',
    async (mode) => {
      const { body } = await buildAnthropicRequest(
        TEST_MODEL_ID,
        {
          messages: [
            userMsg('hello'),
            toolCallMsg('tool_1', 'store', {
              cache_control: { type: 'ephemeral' },
            }),
            toolResultMsg('tool_1', 'stored'),
          ],
          systemPrompt: PI_PROMPT,
          tools: [
            {
              name: 'store',
              description: 'store a value',
              parameters: {
                properties: {
                  cache_control: { type: 'string', description: 'a header' },
                },
                required: [],
              },
            },
          ],
        } satisfies Context,
        undefined,
        { enabled: true, mode },
      )

      const schema = body.tools?.[0]?.input_schema as {
        properties: Record<string, unknown>
      }
      expect(schema.properties.cache_control).toEqual({
        type: 'string',
        description: 'a header',
      })

      const assistant = body.messages[1] as {
        content: Array<Record<string, unknown>>
      }
      expect(assistant.content[0]?.input).toEqual({
        cache_control: { type: 'ephemeral' },
      })
    },
  )
})

describe('Pi normalized transcripts', () => {
  test('preserves the same prompt, tools and cache boundaries as raw host context', async () => {
    const raw: Context = {
      systemPrompt: 'PRESERVE_SYSTEM_INSTRUCTION_8642',
      tools: [
        {
          name: 'preserve_tool',
          description: 'Keep this tool',
          parameters: { type: 'object', properties: {} },
        },
      ],
      messages: [userMsg('Hello')],
    }
    const cache = { enabled: false, mode: 'explicit' as const }
    const direct = await buildAnthropicRequest(
      'claude-fable-5-1',
      raw,
      undefined,
      cache,
    )
    const normalized = await buildAnthropicRequest(
      'claude-fable-5-1',
      normalizeContext(raw),
      undefined,
      cache,
    )
    expect(normalized.bodyText).toContain('PRESERVE_SYSTEM_INSTRUCTION_8642')
    expect(normalized.body.tools?.map((tool) => tool.name)).toEqual([
      'preserve_tool',
    ])
    expect(normalized.body.messages).toEqual(direct.body.messages)
    expect(normalized.body.tools).toEqual(direct.body.tools)
    expect(normalized.body.system).toEqual(direct.body.system)
  })

  test('replays named prompt replacements and tool additions/removals without losing instructions', async () => {
    const transcript = normalizeContext({
      messages: [
        {
          role: 'system',
          content: 'BASE_INSTRUCTION',
          sections: { rules: 'RETIRED_SECTION_8642', stable: 'STABLE_SECTION' },
          toolsAdded: [
            {
              name: 'old_tool',
              description: 'Old',
              parameters: { type: 'object', properties: {} },
            },
          ],
          timestamp: 0,
        },
        userMsg('Hello'),
        {
          role: 'system',
          content: 'LATER_INSTRUCTION',
          sections: { rules: 'REPLACED_SECTION_8642' },
          toolsRemoved: [{ name: 'old_tool' }],
          toolsAdded: [
            {
              name: 'new_tool',
              description: 'New',
              parameters: { type: 'object', properties: {} },
            },
          ],
          timestamp: 1,
        },
      ],
    })
    const result = await buildAnthropicRequest(
      'claude-fable-5-1',
      transcript,
      undefined,
      { enabled: false, mode: 'explicit' },
    )
    for (const instruction of [
      'BASE_INSTRUCTION',
      'STABLE_SECTION',
      'LATER_INSTRUCTION',
      'REPLACED_SECTION_8642',
    ])
      expect(result.bodyText).toContain(instruction)
    expect(result.bodyText).not.toContain('RETIRED_SECTION_8642')
    expect(result.body.tools?.map((tool) => tool.name)).toEqual(['new_tool'])
    expect(
      result.body.messages.every((message) => message.role !== 'system'),
    ).toBe(true)
  })
})

test.each(['claude-opus-5-6', 'claude-sonnet-5-6'])(
  'keeps %s thinking adaptive when reasoning is off or given a manual budget',
  async (model) => {
    const context = normalizeContext({ messages: [userMsg('hello')] })
    const off = await buildAnthropicRequest(model, context, {}, defaultCache)
    expect(off.body.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
    })
    expect(off.body.output_config).toBeUndefined()
    const manual = await buildAnthropicRequest(
      model,
      context,
      { reasoning: 'medium', thinkingBudgets: { medium: 4096 } },
      defaultCache,
    )
    expect(manual.body.thinking).toEqual({
      type: 'adaptive',
      display: 'summarized',
    })
    expect(manual.body.output_config).toEqual({ effort: 'medium' })
  },
)

test.each(['claude-opus-5-6', 'claude-sonnet-5-6'])(
  'removes unsupported %s wire settings supplied by a Pi payload hook',
  async (model) => {
    const { bodyText } = await buildAnthropicRequest(
      model,
      normalizeContext({ messages: [userMsg('hello')] }),
      {},
      defaultCache,
      false,
      undefined,
      {
        onPayload: (body) => ({
          ...body,
          temperature: 0.3,
          top_p: 0.8,
          top_k: 25,
          tool_choice: { type: 'tool', name: 'example' },
          thinking: { type: 'between_tools' },
        }),
      },
    )
    const sent = JSON.parse(bodyText)
    expect(sent.temperature).toBeUndefined()
    expect(sent.top_p).toBeUndefined()
    expect(sent.top_k).toBeUndefined()
    expect(sent.tool_choice).toBeUndefined()
    expect(sent.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
  },
)

describe('buildAnthropicRequest — Opus 5.5 thinking', () => {
  test('requests summarized adaptive thinking for Opus 5.5 without reasoning', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-opus-5-5',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      {} as any,
      defaultCache,
    )

    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config).toBeUndefined()
  })

  test('maps reasoning to output_config effort for Opus 5.5', async () => {
    const { body } = await buildAnthropicRequest(
      'claude-opus-5-5',
      { messages: [userMsg('hello')], systemPrompt: 'test', tools: [] } as any,
      { reasoning: 'medium' } as any,
      defaultCache,
    )

    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config).toEqual({ effort: 'medium' })
  })
})

describe('Anthropic tool-name snapshots', () => {
  test('rejects wire-name collisions instead of dispatching ambiguously', async () => {
    const context = normalizeContext({
      messages: [userMsg('inspect')],
      tools: [
        {
          name: 'bash',
          description: 'lower',
          parameters: { type: 'object', properties: {} },
        },
        {
          name: 'Bash',
          description: 'upper',
          parameters: { type: 'object', properties: {} },
        },
      ],
    })
    await expect(
      buildAnthropicRequest(TEST_MODEL_ID, context, undefined, defaultCache),
    ).rejects.toThrow(/tool name collision/u)
  })
})

test('response aliases leave main serialized messages, wire names and signed history unchanged', async () => {
  const context = {
    messages: [
      userMsg('inspect'),
      {
        ...thinkingToolMsg('signed reasoning', 'opaque-signature', 'call_1'),
        content: [
          {
            type: 'thinking',
            thinking: 'signed reasoning',
            thinkingSignature: 'opaque-signature',
          },
          {
            type: 'toolCall',
            id: 'call_1',
            name: 'bash',
            arguments: { command: 'pwd' },
          },
        ],
      },
      toolResultMsg('call_1', '/work'),
      userMsg('continue'),
    ],
    tools: ['bash', 'myCustomHTTPTool'].map((name) => ({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
    })),
  } as Context
  const { bodyText } = await buildAnthropicRequest(
    TEST_MODEL_ID,
    context,
    undefined,
    defaultCache,
  )
  const sent = JSON.parse(bodyText)
  // Literal wire fixtures: alias decoding must not rewrite history
  // or the signed thinking bytes while tightening response-name translation.
  expect(JSON.stringify(sent.messages)).toBe(
    JSON.stringify([
      { role: 'user', content: 'inspect' },
      {
        role: 'assistant',
        content: [
          {
            type: 'thinking',
            thinking: 'signed reasoning',
            signature: 'opaque-signature',
          },
          {
            type: 'tool_use',
            id: 'call_1',
            name: 'Bash',
            input: { command: 'pwd' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: '/work' },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'continue',
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ]),
  )
  expect(JSON.stringify(sent.tools)).toBe(
    JSON.stringify([
      {
        name: 'Bash',
        description: 'bash',
        input_schema: { type: 'object', properties: {}, required: [] },
      },
      {
        name: 'myCustomHTTPTool',
        description: 'myCustomHTTPTool',
        input_schema: { type: 'object', properties: {}, required: [] },
        cache_control: { type: 'ephemeral' },
      },
    ]),
  )
})

test('snapshots response aliases from serialized declarations after the hook', async () => {
  const { bodyText, toolNames } = await buildAnthropicRequest(
    TEST_MODEL_ID,
    {
      messages: [userMsg('inspect')],
      tools: [
        {
          name: 'bash',
          description: 'bash',
          parameters: { type: 'object', properties: {} },
        },
      ],
    } as Context,
    undefined,
    defaultCache,
    false,
    undefined,
    {
      onPayload: (body) => {
        const tool = body.tools![0]!
        tool.toJSON = () => ({ ...tool, name: 'hookTool' })
      },
    },
  )
  expect(JSON.parse(bodyText).tools[0].name).toBe('hookTool')
  expect([...toolNames]).toEqual([])
})

test.each([
  {
    parts: ['host view', 'host input', ''],
    selected: 'host input',
    sessionId: 'pi-multipart-visible',
  },
  {
    parts: [
      'reminder\n<command-name>/audit</command-name> payload',
      'later visible text',
    ],
    selected: '<command-name>/audit</command-name> payload',
    sessionId: 'pi-multipart-command',
  },
])(
  'pins the selected multi-part first-user suffix across later turns: $sessionId',
  async ({ parts, selected, sessionId }) => {
    const firstUser: Message = {
      role: 'user',
      content: parts.map((text) => ({ type: 'text' as const, text })),
      timestamp: 0,
    }
    const build = async (messages: Message[]) =>
      (
        await buildAnthropicRequest(
          TEST_MODEL_ID,
          { messages, tools: [] } as Context,
          { sessionId },
          defaultCache,
        )
      ).body
    const first = await build([firstUser])
    // The extractor prefers the command block, otherwise the last nonempty text
    // block, not a newline-joined view of every part of the first user message.
    const expectedSuffix = `cc_version=${CLAUDE_CODE_VERSION}.${computeCcVersionSuffix(selected, CLAUDE_CODE_VERSION)};`
    expect(String(first.system?.[0]?.text)).toContain(expectedSuffix)
    const later = await build([
      firstUser,
      assistantMsg('reply'),
      userMsg('new turn'),
    ])
    const compacted = await build([
      userMsg('compacted summary with different text'),
    ])
    expect(later.system?.[0]?.text).toBe(first.system?.[0]?.text)
    expect(compacted.system?.[0]?.text).toBe(first.system?.[0]?.text)
  },
)

test('audit hot path: Pi defers signing until the final thread shape', async () => {
  const context = {
    messages: [userMsg('Prepare one signed request')],
    tools: [],
  }
  const cache = { enabled: false, mode: 'explicit' as const }
  const unsigned = await buildAnthropicRequest(
    TEST_MODEL_ID,
    context,
    undefined,
    cache,
    false,
    undefined,
    { deferSigning: true },
  )
  expect(unsigned.bodyText).toContain('cch=00000;')
  const signed = await buildAnthropicRequest(
    TEST_MODEL_ID,
    context,
    undefined,
    cache,
  )
  expect(signed.bodyText).toBe(await signRequestBody(unsigned.bodyText))
})
