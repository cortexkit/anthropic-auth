import { afterEach, expect, test } from 'bun:test'
import {
  type AnthropicBillingReport,
  type AnthropicBillingRequest,
  observeAnthropicBillingResponse,
  reportAnthropicBillingFailure,
  withAnthropicBilling,
} from '../billing.ts'
import type { CacheChain } from '../cache-chain.ts'
import { CacheKeepManager } from '../cachekeep.ts'
import { protectFallbackCreditResponse } from '../fallback-credit.ts'
import {
  __setLogTestSink,
  getLogLevel,
  type LogTestRecord,
  setLogLevel,
} from '../logger.ts'
import {
  createServerFallbackBilling,
  createServerSideFallbackStreamRewriter,
  logServedServerFallback,
} from '../server-fallback.ts'
import {
  SERVER_FALLBACK_SIGNATURE_PREFIX,
  SERVER_SIDE_FALLBACK_BETA,
} from '../server-fallback-usage.ts'

const key = Symbol.for('cortexkit.routing')
const globals = globalThis as Record<symbol, unknown>
const previous = globals[key]
afterEach(() => {
  if (previous === undefined) delete globals[key]
  else globals[key] = previous
})

const request: AnthropicBillingRequest = {
  sessionId: 'session',
  requestKind: 'primary',
  credentialId: 'credential',
  accountId: 'account',
  model: 'claude-opus-4-8',
}

function capture() {
  const reports: Record<string, unknown>[] = []
  globals[key] = (session: string) => ({
    report: (payload: Record<string, unknown>) => {
      expect(session).toBe('session')
      reports.push(payload)
    },
  })
  return reports
}

function frame(value: unknown) {
  return `data: ${JSON.stringify(value)}\n\n`
}

function response(events: unknown[]) {
  return new Response(events.map(frame).join(''), {
    headers: { 'content-type': 'text/event-stream', 'request-id': 'req_test' },
  })
}

const start = {
  type: 'message_start',
  message: { id: 'msg_test', usage: { input_tokens: 12, output_tokens: 0 } },
}

test('stream timing measures each read and logs only metadata at EOF', async () => {
  delete globals[key]
  const records: LogTestRecord[] = []
  const level = getLogLevel()
  setLogLevel('debug')
  __setLogTestSink((record) => records.push(record))
  const textDelta = frame({
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'text_delta', text: 'private reply' },
  })
  const chunks = [
    frame({
      ...start,
      message: { ...start.message, model: 'claude-opus-5' },
    }) + textDelta.slice(0, 20),
    textDelta.slice(20) +
      frame({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'private thought' },
      }),
    textDelta +
      textDelta +
      frame({
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{"a"' },
      }) +
      frame({ type: 'message_stop' }),
    frame({ type: 'ping' }),
  ].map((text) => new TextEncoder().encode(text))
  let now = 120
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const reader = observeAnthropicBillingResponse(
    undefined,
    new Response(
      new ReadableStream({ start: (value) => (controller = value) }),
      {
        headers: {
          'content-type': 'text/event-stream',
          'content-encoding': 'gzip',
        },
      },
    ),
    undefined,
    {
      requestId: 'host-timing',
      sessionId: 'ses_timing',
      model: request.model,
      sentAt: 100,
      now: () => now,
    },
  ).body!.getReader()
  try {
    for (const [i, at] of [130, 135, 160, 165].entries()) {
      now = at
      controller.enqueue(chunks[i]!)
      expect(await reader.read()).toEqual({ value: chunks[i], done: false })
    }
    expect(records).toEqual([])
    now = 200
    controller.close()
    expect((await reader.read()).done).toBe(true)
    const bytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    expect(records).toEqual([
      {
        channel: 'stream-timing',
        level: 'debug',
        message: `request=host-timing model=claude-opus-5 status=200 encoding=gzip send_to_headers_ms=20 headers_to_first_byte_ms=10 reads=4 bytes=${bytes} max_read_gap_ms=25 max_gap_at_ms=30 first_text_delta_ms=5 last_text_delta_ms=30 text_deltas=3 thinking_deltas=1 stream_ms=35 outcome=complete`,
        payload: {
          session: 'ses_timing',
          blocks: [
            { kind: 'text', frames: 3, chars: 39, span_ms: 25, max_gap_ms: 25 },
            {
              kind: 'thinking',
              frames: 1,
              chars: 15,
              span_ms: 0,
              max_gap_ms: 0,
            },
            {
              kind: 'tool_input',
              frames: 1,
              chars: 4,
              span_ms: 0,
              max_gap_ms: 0,
            },
          ],
        },
      },
    ])
  } finally {
    __setLogTestSink(null)
    setLogLevel(level)
  }
})

test.each(['aborted', 'error'] as const)(
  'stream timing logs %s once when body consumption fails to finish',
  async (outcome) => {
    const records: LogTestRecord[] = []
    const level = getLogLevel()
    setLogLevel('debug')
    __setLogTestSink((record) => records.push(record))
    const chunk = new TextEncoder().encode(frame(start))
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const reader = observeAnthropicBillingResponse(
      undefined,
      new Response(
        new ReadableStream({
          start(value) {
            controller = value
            controller.enqueue(chunk)
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
      undefined,
      { requestId: 'interrupted', model: request.model, now: () => 0 },
    ).body!.getReader()
    try {
      await reader.read()
      const error = new Error('private error')
      if (outcome === 'aborted') await reader.cancel(error)
      else {
        controller.error(error)
        await expect(reader.read()).rejects.toBe(error)
      }
      expect(records).toHaveLength(1)
      expect(records[0]?.message).toBe(
        `request=interrupted model=claude-opus-4-8 status=200 encoding=none send_to_headers_ms=0 headers_to_first_byte_ms=0 reads=1 bytes=${chunk.byteLength} max_read_gap_ms=0 max_gap_at_ms=0 first_text_delta_ms=none last_text_delta_ms=none text_deltas=0 thinking_deltas=0 stream_ms=0 outcome=${outcome}`,
      )
    } finally {
      __setLogTestSink(null)
      setLogLevel(level)
    }
  },
)

const serverRequested = 'claude-fable-5-2'
const serverAnswer = 'claude-opus-5'

function serverBillingRequest(hostRequestId: string): AnthropicBillingRequest {
  return {
    ...request,
    model: serverRequested,
    serverFallbackBilling: { hostRequestId, requestedModel: serverRequested },
  }
}

function serverHandoff(id: string, category: string) {
  return response([
    { type: 'message_start', message: { id, model: serverAnswer } },
    {
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'fallback',
        from: { model: serverRequested, stop_details: { category } },
        to: { model: serverAnswer },
      },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'text', text: 'fallback answer' },
    },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: {
        output_tokens: 7,
        iterations: [
          {
            type: 'message',
            model: serverRequested,
            input_tokens: 12,
            output_tokens: 0,
          },
          {
            type: 'fallback_message',
            model: serverAnswer,
            input_tokens: 15,
            output_tokens: 7,
          },
        ],
      },
    },
    { type: 'message_stop' },
  ])
}

test('provider fallback billing reads the raw handoff and iterations', async () => {
  const reports = capture()
  const published = Promise.withResolvers<AnthropicBillingReport>()
  const billed = observeAnthropicBillingResponse(
    { ...serverBillingRequest('host-handoff'), onReport: published.resolve },
    serverHandoff('msg_handoff', 'cyber'),
  )
  const rewrite = createServerSideFallbackStreamRewriter({
    requestedModel: serverRequested,
    serverSideFallbackSent: true,
  })
  const host = rewrite.push(await billed.text()) + rewrite.flush()
  expect((await published.promise).fallback).toMatchObject({
    answerModel: serverAnswer,
  })
  expect(host).toContain('fallback answer')
  expect(host).toContain(SERVER_FALLBACK_SIGNATURE_PREFIX)
  expect(host).not.toContain('"type":"fallback"')
  expect(host).not.toContain('"category"')
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({
    model: serverRequested,
    outcome: 'completed',
    provider_response_id: 'msg_handoff',
  })
  expect(reports[0]?.fallback).toMatchObject({
    host_request_id: 'host-handoff',
    requested_model: serverRequested,
    role: 'answer',
    by: 'provider',
    cause: 'refused_here',
    category: 'cyber',
  })
  expect(reports[0]?.usage_by_model).toEqual([
    { model_used: serverRequested, usage: { input: 12, output: 0 } },
    { model_used: serverAnswer, usage: { input: 15, output: 7 } },
  ])
})

test('provider fallback billing keeps facts on their own host request', async () => {
  const reports = capture()
  const first = Promise.withResolvers<AnthropicBillingReport>()
  const ordinary = Promise.withResolvers<AnthropicBillingReport>()
  const last = Promise.withResolvers<AnthropicBillingReport>()
  await observeAnthropicBillingResponse(
    { ...serverBillingRequest('host-first'), onReport: first.resolve },
    serverHandoff('msg_first', 'cyber'),
  ).text()
  await observeAnthropicBillingResponse(
    { ...serverBillingRequest('host-ordinary'), onReport: ordinary.resolve },
    response([
      {
        type: 'message_start',
        message: {
          ...start.message,
          id: 'msg_ordinary',
          model: serverRequested,
        },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 3 },
      },
      { type: 'message_stop' },
    ]),
  ).text()
  await observeAnthropicBillingResponse(
    { ...serverBillingRequest('host-last'), onReport: last.resolve },
    serverHandoff('msg_last', 'bio'),
  ).text()
  await Promise.all([first.promise, ordinary.promise, last.promise])
  expect(reports).toHaveLength(3)
  const byResponse = (id: string) =>
    reports.find((row) => row.provider_response_id === id)
  const handoff = {
    requested_model: serverRequested,
    role: 'answer',
    by: 'provider',
    cause: 'refused_here',
  }
  expect(byResponse('msg_ordinary')).toMatchObject({ outcome: 'completed' })
  expect(byResponse('msg_first')?.fallback).toMatchObject({
    ...handoff,
    host_request_id: 'host-first',
    category: 'cyber',
  })
  expect(byResponse('msg_ordinary')?.fallback).toBeUndefined()
  expect(byResponse('msg_last')?.fallback).toMatchObject({
    ...handoff,
    host_request_id: 'host-last',
    category: 'bio',
  })
})

test.each([
  ['prefers the handoff', 'claude-haiku-4-5', 'claude-haiku-4-5'],
  [
    'uses the last valid fallback iteration without a handoff',
    undefined,
    serverAnswer,
  ],
] as const)('server fallback billing %s', (_name, handoff, answerModel) => {
  const billing = createServerFallbackBilling({
    hostRequestId: 'host',
    requestedModel: serverRequested,
  })
  billing.observe({
    type: 'message_start',
    message: { model: 'claude-sonnet-4-6' },
  })
  if (handoff)
    billing.observe({
      type: 'content_block_start',
      content_block: {
        type: 'fallback',
        from: { model: serverRequested },
        to: { model: handoff },
      },
    })
  billing.observe({
    type: 'message_delta',
    usage: {
      iterations: [
        { type: 'fallback_message', model: 'claude-opus-4-8' },
        { type: 'fallback_message', model: serverAnswer },
        { type: 'fallback_message', model: 'invalid' },
        { type: 'message', model: serverRequested },
      ],
    },
  })
  expect(billing.facts()).toMatchObject({ role: 'answer', answerModel })
})

test('server fallback billing uses a different served model without a handoff or iteration', () => {
  const billing = createServerFallbackBilling({
    hostRequestId: 'host',
    requestedModel: serverRequested,
  })
  billing.observe({ type: 'message_start', message: { model: serverAnswer } })
  billing.observe({ type: 'message_delta', model: serverRequested })
  expect(billing.facts()).toMatchObject({
    role: 'answer',
    cause: 'round',
    answerModel: serverAnswer,
  })
})

test('server fallback billing omits fallback facts when the final model is unknown', () => {
  const billing = createServerFallbackBilling({
    hostRequestId: 'host',
    requestedModel: `${serverRequested}[1m]`,
    sentModel: serverRequested,
  })
  billing.observe({
    type: 'message_start',
    message: { model: serverRequested },
  })
  billing.observe({
    type: 'message_delta',
    usage: { iterations: [{ type: 'fallback_message', model: 'invalid' }] },
  })
  expect(billing.facts()).toBeUndefined()
})

test('a connection that breaks after message_stop reports the usage once, as completed', async () => {
  const reports = capture()
  const chunks = [
    { type: 'message_start', message: { usage: { input_tokens: 5 } } },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 3 },
    },
    { type: 'message_stop' },
  ].map((event) => new TextEncoder().encode(frame(event)))
  const text = await observeAnthropicBillingResponse(
    request,
    protectFallbackCreditResponse(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            const chunk = chunks.shift()
            if (chunk) controller.enqueue(chunk)
            else
              controller.error(
                Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
              )
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
      {
        requestHeaders: new Headers({
          'anthropic-beta': SERVER_SIDE_FALLBACK_BETA,
        }),
      },
    ),
  ).text()
  await Bun.sleep(10)
  expect(text).toContain('message_stop')
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({
    outcome: 'completed',
    usage: { input: 5, output: 3 },
  })
})

test('redacted responses keep reply text out of server events, logs, and billing reports', async () => {
  const reports = capture()
  const records: LogTestRecord[] = []
  const events: unknown[] = []
  const sentinel = 'sentinel_internal_content_69f7'
  const credit = 'sentinel_internal_credit_1a7b'
  const level = getLogLevel()
  setLogLevel('info')
  __setLogTestSink((record) => records.push(record))
  try {
    const guarded = protectFallbackCreditResponse(
      response([
        {
          type: 'message_start',
          message: {
            ...start.message,
            id: credit,
            model: 'claude-opus-5',
            fallback_credit_token: credit,
          },
        },
        { type: 'content_block_delta', delta: { text: sentinel } },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 3 },
        },
        { type: 'message_stop' },
      ]),
      {
        requestHeaders: new Headers({
          'anthropic-beta': SERVER_SIDE_FALLBACK_BETA,
        }),
      },
    )
    const recorded = observeAnthropicBillingResponse(request, guarded)
    const rewriter = createServerSideFallbackStreamRewriter({
      requestedModel: 'claude-opus-4-8',
      onOutcome: (outcome) => {
        events.push(outcome)
        logServedServerFallback('test', outcome)
      },
    })
    expect(rewriter.push(await recorded.text()) + rewriter.flush()).toContain(
      sentinel,
    )
    await Bun.sleep(10)
    expect(reports).toHaveLength(1)
    expect(events).toHaveLength(1)
    expect(records).toHaveLength(1)
    const metadata = JSON.stringify([reports, records, events])
    expect(metadata).not.toContain(sentinel)
    expect(metadata).not.toContain(credit)
  } finally {
    __setLogTestSink(null)
    setLogLevel(level)
  }
})

test.each(['\r', '\r\n'])(
  'billing accepts SSE framing %j across byte chunks',
  async (ending) => {
    const reports = capture()
    const text = [
      start,
      { type: 'message_delta', usage: { output_tokens: 7 } },
      { type: 'message_stop' },
    ]
      .map(frame)
      .join('')
      .replaceAll('\n', ending)
    const bytes = new TextEncoder().encode(text)
    let offset = 0
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === bytes.length) controller.close()
          else controller.enqueue(bytes.subarray(offset, ++offset))
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    )
    expect(
      await observeAnthropicBillingResponse(request, upstream).text(),
    ).toBe(text)
    await Bun.sleep(10)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      outcome: 'completed',
      provider_response_id: 'msg_test',
      usage: { input: 12, output: 7 },
    })
  },
)

test('billing sums iterations across fallback models, split cache writes and thinking', async () => {
  const reports = capture()
  const upstream = response([
    start,
    { type: 'content_block_delta', delta: { text: 'private answer' } },
    {
      type: 'message_delta',
      usage: {
        input_tokens: 9999,
        output_tokens: 9999,
        iterations: [
          {
            type: 'message',
            model: 'claude-opus-4-8',
            input_tokens: 10,
            output_tokens: 8,
            cache_read_input_tokens: 2,
            cache_creation_input_tokens: 999,
            cache_creation: {
              ephemeral_5m_input_tokens: 3,
              ephemeral_1h_input_tokens: 4,
            },
            output_tokens_details: { thinking_tokens: 5 },
          },
          {
            type: 'fallback_message',
            model: 'claude-sonnet-4-6',
            input_tokens: 20,
            output_tokens: 7,
            cache_read_input_tokens: 6,
            cache_creation: {
              ephemeral_5m_input_tokens: 11,
              ephemeral_1h_input_tokens: 13,
            },
            output_tokens_details: { thinking_tokens: 2 },
          },
        ],
      },
    },
    { type: 'message_stop' },
  ])
  const bytes = await upstream.clone().text()
  expect(
    await (await withAnthropicBilling(request, async () => upstream)).text(),
  ).toBe(bytes)
  await Bun.sleep(10)
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({
    kind: 'billing',
    request_kind: 'primary',
    credential_id: 'credential',
    account_id: 'account',
    provider: 'anthropic',
    model: 'claude-opus-4-8',
    outcome: 'completed',
    status: 200,
    provider_request_id: 'req_test',
    provider_response_id: 'msg_test',
    usage: {
      input: 30,
      output: 15,
      cache_read: 8,
      cache_write: 31,
      cache_write_5m: 14,
      cache_write_1h: 17,
      reasoning: 7,
      reasoning_included_in_output: true,
    },
    usage_by_model: [
      {
        model_used: 'claude-opus-4-8',
        usage: { input: 10, output: 8, cache_write: 7, reasoning: 5 },
      },
      {
        model_used: 'claude-sonnet-4-6',
        usage: { input: 20, output: 7, cache_write: 24, reasoning: 2 },
      },
    ],
  })
  expect(JSON.stringify(reports)).not.toContain('private answer')
})

test('an empty iterations list never falls back to top-level billing counts', async () => {
  const reports = capture()
  const sent = await withAnthropicBilling(request, async () =>
    Response.json({
      usage: { input_tokens: 999, output_tokens: 999, iterations: [] },
    }),
  )
  await sent.text()
  await Bun.sleep(10)
  expect(reports).toHaveLength(1)
  expect(reports[0]).not.toHaveProperty('usage')
  expect(reports[0]).not.toHaveProperty('usage_by_model')
})

test.each([undefined, 0, 4])(
  'billing includes reasoning only when Anthropic measures it: %s',
  async (thinking) => {
    const reports = capture()
    const usage = {
      input_tokens: 2,
      output_tokens: 9,
      ...(thinking !== undefined
        ? { output_tokens_details: { thinking_tokens: thinking } }
        : {}),
    }
    const sent = await withAnthropicBilling(request, async () =>
      Response.json({ id: 'msg_json', usage }),
    )
    await sent.json()
    await Bun.sleep(10)
    expect(reports).toHaveLength(1)
    if (thinking === undefined) {
      expect(reports[0]?.usage).toEqual({ input: 2, output: 9 })
    } else {
      expect(reports[0]?.usage).toEqual({
        input: 2,
        output: 9,
        reasoning: thinking,
        reasoning_included_in_output: true,
      })
    }
  },
)

test('billing marks a cut-off stream partial without pricing unread output as zero', async () => {
  const reports = capture()
  const sent = await withAnthropicBilling(request, async () =>
    response([start]),
  )
  await sent.text()
  await Bun.sleep(10)
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({ outcome: 'cut', usage: { input: 12 } })
  expect(reports[0]?.usage).not.toHaveProperty('output')
})

test.each(['EOF', 'read error', 'cancel'] as const)(
  'billing keeps usage without message_stop but reports a cut on %s',
  async (ending) => {
    const reports = capture()
    let warmingReads = 0
    const tracked: AnthropicBillingRequest = {
      ...request,
      cache: { ttlMs: 300_000 },
      cacheWarming: () => {
        warmingReads++
        return { on: true }
      },
    }
    const bytes = new TextEncoder().encode(
      frame(start) +
        frame({ type: 'message_delta', usage: { output_tokens: 7 } }),
    )
    const error = new Error('connection reset')
    let sentUsage = false
    const upstream = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (!sentUsage) {
              sentUsage = true
              controller.enqueue(bytes)
            } else if (ending === 'read error') {
              controller.error(error)
            } else {
              controller.close()
            }
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { 'content-type': 'text/event-stream' } },
    )
    const sent = await withAnthropicBilling(tracked, async () => upstream)
    if (!sent.body) throw new Error('Expected a streamed response')
    const reader = sent.body.getReader()
    expect(await reader.read()).toEqual({ done: false, value: bytes })
    if (ending === 'cancel') await reader.cancel()
    else if (ending === 'read error')
      await expect(reader.read()).rejects.toBe(error)
    else expect((await reader.read()).done).toBe(true)
    await Bun.sleep(10)
    expect({ reports, warmingReads }).toEqual({
      reports: [
        expect.objectContaining({
          outcome: 'cut',
          usage: { input: 12, output: 7 },
          cache: {
            ttl_ms: 300_000,
            chain: { continued: false, reason: 'not_chained' },
          },
        }),
      ],
      warmingReads: 0,
    })
  },
)

test('billing reports message_stop without final usage as cut', async () => {
  const reports = capture()
  const sent = await withAnthropicBilling(request, async () =>
    response([start, { type: 'message_stop' }]),
  )
  await sent.text()
  await Bun.sleep(10)
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({
    outcome: 'cut',
    usage: { input: 12 },
  })
  expect(reports[0]?.usage).not.toHaveProperty('output')
})

test('billing reports cancellation once and handles split UTF-8 stream frames', async () => {
  const reports = capture()
  const bytes = new TextEncoder().encode(
    frame(start) + frame({ type: 'content_block_delta', delta: { text: 'é' } }),
  )
  let index = 0
  const upstream = new Response(
    new ReadableStream({
      pull(controller) {
        if (index < bytes.length)
          controller.enqueue(bytes.slice(index, ++index))
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
  const sent = await withAnthropicBilling(request, async () => upstream)
  if (!sent.body) throw new Error('Expected a streamed response')
  const reader = sent.body.getReader()
  for (let i = 0; i < bytes.length; i++) await reader.read()
  await reader.cancel()
  expect(upstream.body?.locked).toBe(false)
  await Bun.sleep(10)
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({
    outcome: 'cut',
    provider_response_id: 'msg_test',
    usage: { input: 12 },
  })
})

test('billing records each failed and retried physical attempt with a distinct id', async () => {
  const reports = capture()
  const rejected = await withAnthropicBilling(
    request,
    async () => new Response('no', { status: 401 }),
  )
  await rejected.body?.cancel()
  const accepted = await withAnthropicBilling(
    { ...request, credentialId: 'rotated' },
    async () => Response.json({ usage: { input_tokens: 3, output_tokens: 1 } }),
  )
  await accepted.text()
  await Bun.sleep(10)
  expect(reports).toHaveLength(2)
  expect(reports[0]).toMatchObject({
    outcome: 'failed',
    status: 401,
    credential_id: 'credential',
  })
  expect(reports[1]).toMatchObject({
    outcome: 'completed',
    status: 200,
    credential_id: 'rotated',
  })
  expect(reports[0]?.attempt_id).not.toBe(reports[1]?.attempt_id)
})

test('billing reports transport failures without changing the error', async () => {
  const reports = capture()
  const error = new Error('connection reset')
  await expect(
    withAnthropicBilling(request, async () => {
      throw error
    }),
  ).rejects.toBe(error)
  await Bun.sleep(10)
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({ outcome: 'failed' })
  expect(reports[0]).not.toHaveProperty('status')
})

test('all conversation chain values reach the routing accessor unchanged', async () => {
  const reports = capture()
  const chains: CacheChain[] = [
    { continued: true },
    { continued: false, reason: 'first' },
    { continued: false, reason: 'expired' },
    { continued: false, reason: 'account_changed' },
    { continued: false, reason: 'request_changed' },
    { continued: false, reason: 'history_changed' },
    { continued: false, reason: 'not_chained' },
    { continued: false, reason: 'rejected' },
  ]
  for (const [index, cacheChain] of chains.entries()) {
    const published = Promise.withResolvers<AnthropicBillingReport>()
    const cache = index === 0 ? undefined : { ttlMs: 300_000 }
    await observeAnthropicBillingResponse(
      {
        ...request,
        attemptId: `chain-${index}`,
        cacheChain,
        cache,
        onReport: published.resolve,
      },
      Response.json({ usage: { output_tokens: 1 } }),
    ).text()
    const local = await published.promise
    expect(local.cache).toEqual({ ...cache, chain: cacheChain })
    expect(local).not.toHaveProperty('cacheChain')
  }
  expect(reports.map(({ attempt_id, cache }) => [attempt_id, cache])).toEqual(
    chains.map((chain, index) => [
      `chain-${index}`,
      { ...(index > 0 && { ttl_ms: 300_000 }), chain },
    ]),
  )
})

test.each(['transport', 'HTTP', 'SSE'] as const)(
  '%s billing failure can add only the chain, not TTL or warming',
  async (kind) => {
    const reports = capture()
    const baseline = {
      ...request,
      attemptId: 'failed-attempt',
      cache: { ttlMs: 300_000, warming: { on: true } },
      cacheWarming: () => ({ on: true }),
    }
    const cacheChain: CacheChain = { continued: true }
    const results: AnthropicBillingReport[] = []
    for (const fields of [{}, { cacheChain }]) {
      const published = Promise.withResolvers<AnthropicBillingReport>()
      const billing = { ...baseline, ...fields, onReport: published.resolve }
      if (kind === 'transport') reportAnthropicBillingFailure(billing)
      else
        await observeAnthropicBillingResponse(
          billing,
          kind === 'HTTP'
            ? new Response(null, { status: 500 })
            : response([start, { type: 'error' }]),
        ).text()
      results.push(await published.promise)
    }
    const [parent, on] = reports
    expect(parent?.outcome).toBe('failed')
    expect(parent).not.toHaveProperty('cache')
    expect(on).toEqual({ ...parent, cache: { chain: cacheChain } })
    const [parentResult, onResult] = results
    if (!parentResult) throw new Error('Missing baseline billing report')
    expect(onResult).toEqual({ ...parentResult, cache: { chain: cacheChain } })
  },
)

test('deferred warming keeps its chain while another publisher reports', async () => {
  const reports = capture()
  const warming = Promise.withResolvers<void>()
  const lateReport = Promise.withResolvers<AnthropicBillingReport>()
  const events = [
    start,
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 4 },
    },
    { type: 'message_stop' },
  ]
  const billing: AnthropicBillingRequest = {
    ...request,
    requestKind: 'title',
    attemptId: 'same-attempt',
    cacheWarming: () => ({ on: true }),
  }
  await observeAnthropicBillingResponse(
    {
      ...billing,
      cacheWarmingAfter: () => warming.promise,
      onReport: lateReport.resolve,
    },
    response(events),
  ).text()

  async function publish(fields: Partial<AnthropicBillingRequest>) {
    const published = Promise.withResolvers<AnthropicBillingReport>()
    await observeAnthropicBillingResponse(
      { ...billing, ...fields, onReport: published.resolve },
      response(events),
    ).text()
    return await published.promise
  }

  await publish({})
  await publish({})
  expect(reports).toHaveLength(2)
  warming.resolve()
  await lateReport.promise

  const [first, second, deferred] = reports
  const cache = { warming: { on: true } }
  const chain = { continued: false, reason: 'not_chained' }
  // Every conversation report carries its chain alongside warming.
  for (const report of [first, second, deferred])
    expect(report?.cache).toEqual({ ...cache, chain })
  expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  expect(JSON.stringify(deferred)).toBe(JSON.stringify(first))

  await publish({ cacheWarming: undefined })
  expect(reports[3]).not.toHaveProperty('cache')
  await publish({
    chargeBasis: 'metered_api',
    cacheChain: { continued: true },
  })
  expect(reports[4]?.cache).toEqual(cache)
})

test('deferred billing keeps the original explicit cache chain', async () => {
  const reports = capture()
  const warming = Promise.withResolvers<void>()
  const deferred = Promise.withResolvers<AnthropicBillingReport>()
  const next = Promise.withResolvers<AnthropicBillingReport>()
  const originalChain = { continued: false, reason: 'history_changed' } as const
  const nextChain = { continued: true } as const

  await observeAnthropicBillingResponse(
    {
      ...request,
      attemptId: 'deferred-origin',
      cacheChain: originalChain,
      cacheWarmingAfter: () => warming.promise,
      onReport: deferred.resolve,
    },
    response([
      start,
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 4 },
      },
      { type: 'message_stop' },
    ]),
  ).text()

  await observeAnthropicBillingResponse(
    {
      ...request,
      attemptId: 'deferred-next',
      cacheChain: nextChain,
      onReport: next.resolve,
    },
    Response.json({ usage: { output_tokens: 1 } }),
  ).text()
  await next.promise
  const beforeRelease = reports.map(({ attempt_id }) => attempt_id)
  warming.resolve()
  await deferred.promise

  expect(beforeRelease).toEqual(['deferred-next'])
  expect(
    reports.map(({ attempt_id, outcome, cache }) => [
      attempt_id,
      outcome,
      cache,
    ]),
  ).toEqual([
    ['deferred-next', 'completed', { chain: nextChain }],
    ['deferred-origin', 'completed', { chain: originalChain }],
  ])
})

test('a request without cache activity does not inherit an in-flight cache chain', async () => {
  const reports = capture()
  const cached = Promise.withResolvers<AnthropicBillingReport>()
  const uncached = Promise.withResolvers<AnthropicBillingReport>()
  const cacheChain = { continued: true } as const
  const cachedResponse = observeAnthropicBillingResponse(
    {
      ...request,
      attemptId: 'in-flight-cached',
      cacheChain,
      onReport: cached.resolve,
    },
    Response.json({ usage: { output_tokens: 1 } }),
  )

  await observeAnthropicBillingResponse(
    {
      ...request,
      attemptId: 'in-flight-uncached',
      onReport: uncached.resolve,
    },
    Response.json({ usage: { output_tokens: 2 } }),
  ).text()
  await uncached.promise
  await cachedResponse.text()
  await cached.promise

  expect(
    reports.map(({ attempt_id, outcome, cache }) => [
      attempt_id,
      outcome,
      cache,
    ]),
  ).toEqual([
    ['in-flight-uncached', 'completed', undefined],
    ['in-flight-cached', 'completed', { chain: cacheChain }],
  ])
})

test('no accessor leaves the response untouched and sends nothing', async () => {
  delete globals[key]
  const original = Response.json({
    usage: { input_tokens: 2, output_tokens: 1 },
  })
  const observed = observeAnthropicBillingResponse(request, original)
  expect(observed).toBe(original)
  await observed.text()
  let calls = 0
  globals[key] = () => ({
    report: () => {
      calls++
    },
  })
  await Bun.sleep(10)
  expect(calls).toBe(0)
})

test.each(['throws', 'rejects', 'hangs'])(
  'a billing bridge that %s never holds the response',
  async (mode) => {
    let calls = 0
    let requestFinished = false
    globals[key] = () => ({
      report: () => {
        calls++
        expect(requestFinished).toBe(true)
        if (mode === 'throws') throw new Error('bridge failed')
        if (mode === 'rejects')
          return Promise.reject(new Error('bridge rejected'))
        return new Promise(() => {})
      },
    })
    const sent = await withAnthropicBilling(request, async () =>
      Response.json({ usage: { output_tokens: 1 } }),
    )
    expect(await sent.json()).toEqual({ usage: { output_tokens: 1 } })
    requestFinished = true
    expect(calls).toBe(0)
    await Bun.sleep(10)
    expect(calls).toBe(1)
  },
)

test('keep-warm reports both sends of a 401 replay using each actual credential', async () => {
  const reports = capture()
  let credentialId = 'warm-original'
  let sends = 0
  const manager = new CacheKeepManager({
    loadStorage: async () => null,
    billingRequest: (target) => ({
      ...request,
      credentialId,
      sessionId: target.id,
      requestKind: 'keep_warm',
      cache: { ttlMs: 3_600_000, warming: { on: true } },
    }),
    fetchImpl: (async () =>
      ++sends === 1
        ? new Response('unauthorized', { status: 401 })
        : Response.json({
            id: 'msg_warm',
            usage: {
              input_tokens: 4,
              output_tokens: 1,
              cache_read_input_tokens: 20,
            },
          })) as unknown as typeof fetch,
    retryOnUnauthorized: () => {
      credentialId = 'warm-rotated'
      return new Headers()
    },
  })
  const result = await manager.prewarmNow({
    sessionId: 'session',
    url: 'https://api.anthropic.com/v1/messages',
    headers: new Headers(),
    bodyText: JSON.stringify({
      model: 'claude-opus-4-8',
      max_tokens: 1,
      system: [
        {
          type: 'text',
          text: 'private prompt',
          cache_control: { type: 'ephemeral', ttl: '1h' },
        },
      ],
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
  expect(result.ok).toBe(true)
  await Bun.sleep(10)
  expect(sends).toBe(2)
  expect(reports).toHaveLength(2)
  expect(reports[0]).toMatchObject({
    request_kind: 'keep_warm',
    credential_id: 'warm-original',
    outcome: 'failed',
    status: 401,
  })
  expect(reports[1]).toMatchObject({
    request_kind: 'keep_warm',
    credential_id: 'warm-rotated',
    outcome: 'completed',
    status: 200,
    cache: { ttl_ms: 3_600_000, warming: { on: true } },
    usage: { cache_read: 20, output: 1 },
  })
  expect(JSON.stringify(reports)).not.toContain('private prompt')
})

test('a warm refused before dispatch produces no billing report', async () => {
  const reports = capture()
  let sends = 0
  const manager = new CacheKeepManager({
    loadStorage: async () => null,
    billingRequest: () => ({ ...request, requestKind: 'keep_warm' }),
    prepareHeaders: () => undefined,
    fetchImpl: (async () => {
      sends++
      return new Response()
    }) as unknown as typeof fetch,
  })
  const result = await manager.prewarmNow({
    sessionId: 'session',
    url: 'https://api.anthropic.com/v1/messages',
    headers: new Headers(),
    bodyText: JSON.stringify({
      model: 'claude-opus-4-8',
      max_tokens: 1,
      system: [
        { type: 'text', text: 'prefix', cache_control: { type: 'ephemeral' } },
      ],
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
  expect(result.ok).toBe(false)
  await Bun.sleep(10)
  expect(sends).toBe(0)
  expect(reports).toEqual([])
})

test('oversized non-usage stream lines cannot hide a later usage frame', async () => {
  const reports = capture()
  const sent = await withAnthropicBilling(request, async () =>
    response([
      start,
      { type: 'content_block_delta', delta: { text: 'x'.repeat(1_100_000) } },
      { type: 'message_delta', usage: { output_tokens: 8 } },
    ]),
  )
  await sent.text()
  await Bun.sleep(10)
  expect(reports).toHaveLength(1)
  expect(reports[0]).toMatchObject({
    outcome: 'cut',
    usage: { input: 12, output: 8 },
  })
})

test.each(['count-cap', 'deadline-missed'] as const)(
  'model-request billing reads %s keep-warm state only once a response completes',
  async (stopReason) => {
    const reports = capture()
    let reads = 0
    const tracked: AnthropicBillingRequest = {
      ...request,
      cache: { ttlMs: 300_000 },
      cacheWarming: () => {
        reads++
        return { on: false, stopReason }
      },
    }
    await (
      await withAnthropicBilling(tracked, async () =>
        Response.json({ id: 'msg_done', usage: { output_tokens: 1 } }),
      )
    ).text()
    await (
      await withAnthropicBilling(tracked, async () => response([start]))
    ).text()
    await (
      await withAnthropicBilling(tracked, async () =>
        Response.json({ type: 'error' }, { status: 500 }),
      )
    ).text()
    await Bun.sleep(10)
    expect(reads).toBe(1)
    expect(reports.map((report) => [report.outcome, report.cache])).toEqual([
      [
        'completed',
        {
          ttl_ms: 300_000,
          warming: { on: false, stop_reason: stopReason },
          chain: { continued: false, reason: 'not_chained' },
        },
      ],
      [
        'cut',
        {
          ttl_ms: 300_000,
          chain: { continued: false, reason: 'not_chained' },
        },
      ],
      ['failed', undefined],
    ])
  },
)

test('a stalled CacheKeep template delays only the accepted origin billing row, for at most one second', async () => {
  const report = Promise.withResolvers<AnthropicBillingReport>()
  let warmingReads = 0
  let waits = 0
  const stalled = new Promise<void>(() => {})
  const upstream = response([
    start,
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 4 },
    },
    { type: 'message_stop' },
  ])
  const stream = observeAnthropicBillingResponse(
    {
      ...request,
      onReport: report.resolve,
      cacheWarmingAfter: () => {
        waits++
        return stalled
      },
      cacheWarming: () => {
        warmingReads++
        return { on: true }
      },
    },
    upstream,
  )
  expect(await stream.text()).toContain('message_stop')
  expect(waits).toBe(1)
  expect(warmingReads).toBe(0)
  const result = await report.promise
  expect(result).toMatchObject({
    outcome: 'completed',
    cache: { warming: { on: true } },
  })
  expect(warmingReads).toBe(1)
})

test.each(['refused', 'incomplete', 'stale'] as const)(
  'a %s origin neither waits nor reports warming',
  async (scenario) => {
    const reported = Promise.withResolvers<AnthropicBillingReport>()
    const upstream = response([
      start,
      {
        type: 'message_delta',
        delta: { stop_reason: scenario === 'refused' ? 'refusal' : 'end_turn' },
        usage: { output_tokens: 1 },
      },
      ...(scenario !== 'incomplete' ? [{ type: 'message_stop' }] : []),
    ])
    let waits = 0
    await observeAnthropicBillingResponse(
      {
        ...request,
        onReport: reported.resolve,
        cacheWarming: () => ({ on: true }),
        cacheWarmingAfter: () => {
          waits++
          if (scenario !== 'stale') throw new Error('unexpected wait')
          return undefined
        },
      },
      upstream,
    ).text()
    expect((await reported.promise).cache?.warming).toBeUndefined()
    expect(waits).toBe(scenario === 'stale' ? 1 : 0)
  },
)

test('CacheKeep warming state follows tracked, stopped and switched-off sessions', () => {
  const policies = new Map<string, unknown>()
  globals[key] = (session: string) => ({
    cache: () => policies.get(session) ?? null,
    report: () => {},
  })
  const now = Date.now()
  const manager = new CacheKeepManager({
    loadStorage: async () => null,
    now: () => now,
    setIntervalImpl: (() => ({
      unref() {},
    })) as unknown as typeof setInterval,
    clearIntervalImpl: (() => {}) as typeof clearInterval,
    setTimeoutImpl: (() => ({ unref() {} })) as unknown as typeof setTimeout,
    clearTimeoutImpl: (() => {}) as typeof clearTimeout,
  })
  const track = (
    sessionId: string,
    extra: Partial<Parameters<CacheKeepManager['track']>[0]> = {},
  ) =>
    manager.track({
      sessionId,
      url: 'https://api.anthropic.com/v1/messages',
      headers: new Headers(),
      bodyText: JSON.stringify({
        model: 'claude-opus-4-8',
        system: [
          { type: 'text', text: 'p', cache_control: { type: 'ephemeral' } },
        ],
        messages: [{ role: 'user', content: 'hi' }],
      }),
      storage: null,
      cacheMode: 'hybrid',
      ...extra,
    })
  try {
    expect(manager.warming('unseen')).toBeUndefined()
    policies.set('warm', { keep_warm: 'always' })
    expect(track('warm').tracked).toBe(true)
    expect(manager.warming('warm')).toEqual({ on: true })
    manager.untrack('warm', 'routing-moved')
    // Local routing stops map to a reason the shared billing contract accepts.
    expect(manager.warming('warm')).toEqual({
      on: false,
      stopReason: 'unsupported',
    })

    policies.set('capped', { keep_warm: 'always' })
    expect(
      track('capped', {
        retained: {
          cacheExpiresAt: now + 300_000,
          nextPrewarmAt: now + 270_000,
          ttlMs: 300_000,
          policyState: {
            ownerSessionId: 'capped',
            planned: true,
            lastRealRequestAt: now,
            warmsSinceLastRealRequest: 24,
            warmCostSoFar: 0,
            hasWarmed: true,
          },
        },
      }).tracked,
    ).toBe(false)
    expect(manager.warming('capped')).toEqual({
      on: false,
      stopReason: 'count-cap',
    })

    policies.set('planned-off', { keep_warm: 'off' })
    expect(track('planned-off').tracked).toBe(false)
    expect(manager.warming('planned-off')).toEqual({ on: false })
    // No plan and local keep-warm disabled (no saved settings).
    expect(track('local-off').tracked).toBe(false)
    expect(manager.warming('local-off')).toEqual({ on: false })
  } finally {
    manager.stop()
  }
})
