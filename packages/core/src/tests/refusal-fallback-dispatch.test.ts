import { expect, spyOn, test } from 'bun:test'
import { gunzipSync } from 'node:zlib'
import type { CacheChain } from '../cache-chain.ts'
import {
  extractBillingHeaderCCH,
  hasValidRequestBodySignature,
  resetBillingHeaderCCH,
  signRequestBody,
} from '../cch.ts'
import { CLAUDE_CODE_GZIP_MIN_BODY_CHARS } from '../constants.ts'
import { FALLBACK_CREDIT_PLACEHOLDER } from '../fallback-credit.ts'
import * as refusalBilling from '../refusal-fallback-billing.ts'
import {
  dispatchRefusalFallback,
  type RefusalFallbackDispatchOptions,
  resendRefusalFallbackSource,
} from '../refusal-fallback-dispatch.ts'
import { RequestGzipLatch } from '../request-gzip.ts'
import { SERVER_SIDE_FALLBACK_BETA } from '../server-fallback-usage.ts'
import { createSseFramer } from '../sse.ts'

type ChargeBasis = NonNullable<
  RefusalFallbackDispatchOptions['billing']['chargeBasis']
>

const fable = 'claude-fable-5-2'
const opus5 = 'claude-opus-5'
const opus48 = 'claude-opus-4-8'
const credit = 'private_credit_sentinel_731'
const binding = {
  accountId: 'account',
  credentialId: 'binding-1',
  url: 'https://gateway.example/v1/messages',
}
const billingText =
  'x-anthropic-billing-header: cc_version=test; cc_entrypoint=test; cch=00000;'
const input = {
  model: fable,
  system: [
    {
      type: 'text',
      text: billingText,
    },
  ],
  messages: [{ role: 'user', content: '☃' }],
  max_tokens: 200_000,
  stream: true,
  metadata: { user_id: 'source-shaped' },
  thinking: { type: 'adaptive' },
}
const start = (
  model: string,
  usage: Record<string, unknown> = { input_tokens: 12 },
) => ({
  type: 'message_start',
  message: { model, usage },
})
const stop = { type: 'message_stop' }
const end = (output = 7) => ({
  type: 'message_delta',
  delta: { stop_reason: 'end_turn' },
  usage: { output_tokens: output },
})
const refuse = (token: string | null = credit, claim = true) => ({
  type: 'message_delta',
  delta: {
    stop_reason: 'refusal',
    stop_details: {
      type: 'refusal',
      category: 'cyber',
      fallback_credit_token: token,
      fallback_has_prefill_claim: claim,
    },
  },
  usage: { output_tokens: 4 },
})
const block = (index: number, content_block: Record<string, unknown>) => ({
  type: 'content_block_start',
  index,
  content_block,
})
const delta = (index: number, delta: Record<string, unknown>) => ({
  type: 'content_block_delta',
  index,
  delta,
})
const close = (index: number) => ({ type: 'content_block_stop', index })
const sse = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`
const headers = { 'content-type': 'text/event-stream' }
const stream = (...events: unknown[]) =>
  new Response(events.map(sse).join(''), { headers })
const origin = (...content: unknown[]) =>
  stream(start(fable), ...content, refuse(), stop)
const accepted = () =>
  stream(
    start(opus48, { input_tokens: 21, cache_read_input_tokens: 7 }),
    block(0, { type: 'text', text: 'answer' }),
    close(0),
    end(),
    stop,
  )
const rejected = (message: string, status = 400) =>
  Response.json(
    { type: 'error', error: { type: 'invalid_request_error', message } },
    { status },
  )
const wrongModel = 'fallback_credit_token: is not valid for model'

type WireEvent = { type: string; [key: string]: unknown }
const wire = (event: WireEvent) => `event: ${event.type}\n${sse(event)}`
const wireReply = (...events: WireEvent[]) =>
  new Response(events.map(wire).join(''), { headers })

async function setup(
  overrides: Partial<RefusalFallbackDispatchOptions['origin']> = {},
) {
  const sends: Parameters<RefusalFallbackDispatchOptions['send']>[0][] = []
  const admissions: string[] = []
  const replies: (() => Response | Promise<Response>)[] = []
  const reports: Parameters<
    NonNullable<RefusalFallbackDispatchOptions['onBillingReport']>
  >[] = []
  const twoReports = Promise.withResolvers<void>()
  const options: RefusalFallbackDispatchOptions = {
    sourceModel: fable,
    origin: {
      ...binding,
      bodyText: await signRequestBody(JSON.stringify(input)),
      headers: new Headers({
        authorization: 'Bearer source-bearer',
        'content-type': 'application/json',
        'anthropic-beta': `${SERVER_SIDE_FALLBACK_BETA},per-turn-control-test`,
        'x-client-request-id': 'request-id',
      }),
      ...overrides,
    },
    isFresh: () => true,
    authorize: ({ model, wait, origin }) => {
      admissions.push(model)
      expect(wait).toBe(false)
      expect(origin).toEqual(binding)
      return { kind: 'authorized', ...binding, accessToken: 'fresh-bearer' }
    },
    async send(send) {
      sends.push(send)
      return await (replies.shift()?.() ?? accepted())
    },
    billing: {
      sessionId: 'session',
      requestKind: 'primary',
    },
    onBillingReport: (...report) => {
      reports.push(report)
      if (reports.length === 2) twoReports.resolve()
    },
  }
  return {
    options,
    sends,
    replies,
    admissions,
    reports,
    twoReports: twoReports.promise,
  }
}

function at<T>(list: T[], index = 0): T {
  const value = list[index]
  if (value === undefined) throw new Error(`No test result at index ${index}`)
  return value
}

function assertStandingRefusal(text: string) {
  expect(text.match(/"stop_reason":"refusal"/g)).toHaveLength(1)
  expect(text.match(/"type":"message_stop"/g)).toHaveLength(1)
  expect(text).not.toContain(credit)
  expect(text).not.toContain('retry-only')
  expect(text).toContain(FALLBACK_CREDIT_PLACEHOLDER)
}

async function readBilledRetry(response: Response, twoReports: Promise<void>) {
  const text = await response.text()
  await twoReports
  return text
}

test('credited retry changes only the permitted wire fields and bills both physical models', async () => {
  const raw = JSON.stringify({ ...input, fallbacks: 'default' }).replace(
    '"content":"☃"',
    '"content": "\\u2603"',
  )
  const bodyText = await signRequestBody(raw)
  const { options, sends, reports } = await setup({ bodyText })
  let completedRetry: unknown
  let observedRetry: unknown
  const committed: unknown[] = []
  options.observePhysicalResponse = (response, attempt) => {
    if (attempt.refusalRetry) observedRetry = attempt
    return response
  }
  options.lifecycle = {
    onRetryCompleted(_completion, target) {
      completedRetry = target
    },
  }
  options.onRetryCommitted = ({ model, attempt }) => {
    committed.push({ model, attempt })
    throw new Error('Observer failures cannot break the answer')
  }
  const output = await dispatchRefusalFallback(origin(), options).text()
  expect(output).toContain('answer')
  expect(output).not.toContain('refusal')
  expect(committed).toEqual([{ model: opus48, attempt: observedRetry }])
  expect((committed[0] as { attempt: unknown }).attempt).toBe(observedRetry)
  expect(sends).toHaveLength(1)
  const send = at(sends)
  expect(send.url).toBe(binding.url)
  const expectedHeaders = new Headers(options.origin.headers)
  expectedHeaders.set('authorization', 'Bearer fresh-bearer')
  expect([...send.headers]).toEqual([...expectedHeaders])
  const expected = {
    ...input,
    model: opus48,
    max_tokens: 128_000,
    fallback_credit_token: credit,
  }
  const final = JSON.parse(send.bodyText)
  expect(final).toEqual({ ...expected, system: final.system })
  expect(final.system[0].text).toBe(
    billingText.replace('00000', extractBillingHeaderCCH(send.bodyText) ?? ''),
  )
  expect(send.bodyText).toContain('"content": "\\u2603"')
  expect(await hasValidRequestBodySignature(bodyText)).toBe(true)
  expect(await hasValidRequestBodySignature(send.bodyText)).toBe(true)
  expect(completedRetry).toEqual({
    model: opus48,
    folded: false,
    cacheTtlMs: 0,
  })
  await Bun.sleep(10)
  expect(reports).toHaveLength(2)
  expect(reports[0]).toMatchObject([
    {
      model: fable,
      attempt: 1,
      usage: { input: 12, output: 4 },
      outcome: 'completed',
    },
    { refusalRetry: false },
  ])
  expect(reports[1]).toMatchObject([
    {
      model: opus48,
      attempt: 2,
      usage: { input: 21, output: 7, cacheRead: 7 },
      outcome: 'completed',
    },
    { refusalRetry: true, paysCacheWrite: false },
  ])
  expect(at(reports)[0].attemptId).not.toBe(at(reports, 1)[0].attemptId)
  expect(JSON.stringify(reports)).not.toContain(credit)
})

test('a retry that refuses before content does not announce a serving model', async () => {
  const { options, replies, sends } = await setup()
  const committed: unknown[] = []
  options.onRetryCommitted = (info) => committed.push(info)
  replies.push(() => stream(start(opus48), refuse(null, false), stop))
  assertStandingRefusal(await dispatchRefusalFallback(origin(), options).text())
  expect(sends).toHaveLength(1)
  expect(committed).toEqual([])
})

test('claimed prefill copies closed signed blocks and synthetically closed text', async () => {
  const { options, sends } = await setup()
  const response = origin(
    block(0, { type: 'thinking', thinking: '' }),
    delta(0, { type: 'thinking_delta', thinking: 'signed thought' }),
    delta(0, { type: 'signature_delta', signature: 'signed' }),
    close(0),
    block(2, { type: 'redacted_thinking', data: 'opaque-signed-data' }),
    close(2),
    block(3, { type: 'text', text: 'closed' }),
    close(3),
    block(5, { type: 'text', text: 'part' }),
    delta(5, { type: 'text_delta', text: 'ial' }),
  )
  expect(await dispatchRefusalFallback(response, options).text()).not.toContain(
    'refusal',
  )
  expect(sends).toHaveLength(1)
  expect(JSON.parse(at(sends).bodyText).messages).toEqual([
    ...input.messages,
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'signed thought', signature: 'signed' },
        { type: 'redacted_thinking', data: 'opaque-signed-data' },
        { type: 'text', text: 'closed' },
        { type: 'text', text: 'partial' },
      ],
    },
  ])
  expect(await hasValidRequestBodySignature(at(sends).bodyText)).toBe(true)
})

const signedThought = { type: 'thinking', thinking: 'first', signature: 'sig' }
const inlineText = { type: 'text', text: 'inline answer prefix' }

test.each([
  [
    'unsigned thinking after signed thinking',
    start(fable),
    [block(1, { type: 'thinking', thinking: 'unsigned' }), close(1)],
    'unsigned',
  ],
  [
    'unclosed thinking after signed thinking',
    start(fable),
    [block(1, { type: 'thinking', thinking: 'unclosed', signature: 'sig' })],
    'unclosed',
  ],
  [
    'inline message-start content before signed thinking',
    {
      ...start(fable),
      message: { ...start(fable).message, content: [inlineText] },
    },
    [],
    inlineText.text,
  ],
] as const)(
  'defers a credited refusal with %s',
  async (_label, message, tail, visible) => {
    const { options, sends } = await setup()
    const deferred: string[] = []
    options.lifecycle = {
      onDeferredRefusal: ({ category }) => deferred.push(category ?? ''),
    }
    const output = await dispatchRefusalFallback(
      stream(
        message,
        block(0, signedThought),
        close(0),
        ...tail,
        refuse(),
        stop,
      ),
      options,
    ).text()
    expect(output).toContain(visible)
    assertStandingRefusal(output)
    expect(sends).toHaveLength(0)
    expect(deferred).toEqual(['cyber'])
  },
)

test('defers a credited refusal with only inline message-start content', async () => {
  const { options, sends } = await setup()
  const deferred: string[] = []
  options.lifecycle = {
    onDeferredRefusal: ({ category }) => deferred.push(category ?? ''),
  }
  const message = { ...start(fable).message, content: [inlineText] }
  const output = await dispatchRefusalFallback(
    stream({ type: 'message_start', message }, refuse(), stop),
    options,
  ).text()
  expect(output).toContain(JSON.stringify(message))
  assertStandingRefusal(output)
  expect(sends).toHaveLength(0)
  expect(deferred).toEqual(['cyber'])
})

test.each([
  ['no claim', credit, false, { type: 'text', text: 'The result is ' }],
  ['cold refusal', null, true, { type: 'text', text: 'The result is ' }],
  [
    'no eligible block',
    credit,
    true,
    { type: 'thinking', thinking: 'unsigned' },
  ],
] as const)(
  '%s leaves the refusal standing after visible content without a continuation',
  async (_label, token, claim, content) => {
    const { options, sends } = await setup()
    const response = stream(
      start(fable),
      block(0, content),
      close(0),
      refuse(token, claim),
      stop,
    )
    const output = await dispatchRefusalFallback(response, options).text()
    expect(output).toContain(JSON.stringify(content))
    expect(output).toContain('"stop_reason":"refusal"')
    expect(output).not.toContain('answer')
    expect(sends).toHaveLength(0)
  },
)

test('refused continuation sends full source shape as a target create', async () => {
  const instructions = { type: 'text', text: 'Stable instructions' }
  const tools = [{ name: 'mcp_Read', input_schema: { type: 'object' } }]
  // A follow-up carries only the billing line, no other system block, no tools.
  const short = {
    ...input,
    messages: [{ role: 'user', content: 'tail' }],
    thread: { type: 'continue', previous_message_id: 'source-thread' },
  }
  const full = {
    ...input,
    system: [...input.system, instructions],
    tools,
    messages: [
      ...input.messages,
      { role: 'assistant', content: 'prior reply' },
      ...short.messages,
    ],
  }
  const { options, sends, reports, twoReports } = await setup({
    bodyText: await signRequestBody(JSON.stringify(short)),
    fullBodyText: JSON.stringify(full),
  })
  options.billing.cacheChain = { continued: true }
  await dispatchRefusalFallback(origin(), options).text()
  expect(sends).toHaveLength(1)
  const { system, ...rest } = JSON.parse(at(sends).bodyText)
  const { system: _fullSystem, ...expected } = full
  expect(rest).toEqual({
    ...expected,
    model: opus48,
    max_tokens: 128_000,
    fallback_credit_token: credit,
    thread: { type: 'create' },
  })
  expect(system[0].text).toStartWith('x-anthropic-billing-header:')
  expect(system.slice(1)).toEqual([instructions])
  expect(await hasValidRequestBodySignature(at(sends).bodyText)).toBe(true)
  await twoReports
  expect(
    reports.find(([, attempt]) => !attempt.refusalRetry)?.[0].cache,
  ).toEqual({
    chain: { continued: true },
  })
  expect(
    reports.find(([, attempt]) => attempt.refusalRetry)?.[0].cache,
  ).toEqual({
    chain: { continued: false, reason: 'request_changed' },
  })
})

test.each([
  [
    'create',
    'subscription_included',
    { continued: false, reason: 'history_changed' },
  ],
  [
    undefined,
    'subscription_included',
    { continued: false, reason: 'rejected' },
  ],
  ['create', 'subscription_included', undefined],
  [undefined, 'metered_api', undefined],
] satisfies [string | undefined, ChargeBasis, CacheChain | undefined][])(
  'same-shape refusal retry (%s, %s, %j) only carries a source conversation chain',
  async (thread, chargeBasis, cacheChain) => {
    const body = { ...input, ...(thread && { thread: { type: thread } }) }
    const { options, sends, reports, twoReports } = await setup({
      bodyText: await signRequestBody(JSON.stringify(body)),
    })
    options.billing = {
      ...options.billing,
      chargeBasis,
      cacheChain,
      cacheWarmingAfter: () => Promise.resolve(),
      cacheWarming: () => ({ on: true }),
    }
    await dispatchRefusalFallback(origin(), options).text()
    await twoReports
    expect(sends).toHaveLength(1)
    expect(JSON.parse(at(sends).bodyText).thread).toEqual(body.thread)
    const refused = reports.find(([, attempt]) => !attempt.refusalRetry)?.[0]
    const retried = reports.find(([, attempt]) => attempt.refusalRetry)?.[0]
    expect(refused?.cache).toEqual(
      cacheChain ? { chain: cacheChain } : undefined,
    )
    expect(retried?.cache).toEqual({
      warming: { on: true },
      ...(chargeBasis !== 'metered_api' && {
        chain: cacheChain ?? { continued: false, reason: 'not_chained' },
      }),
    })
  },
)

test.each([
  ['success', { continued: false, reason: 'first' }, 'subscription_included'],
  ['failure', { continued: true }, 'subscription_included'],
  ['success', undefined, 'subscription_included'],
  ['success', { continued: true }, 'metered_api'],
] satisfies [string, CacheChain | undefined, ChargeBasis][])(
  'threadless requested-model resend reports its own chain on %s (%j, %s)',
  async (outcome, cacheChain, chargeBasis) => {
    const { options, sends, replies } = await setup()
    const callbacks: [string, string, CacheChain | undefined][] = []
    const original = rejected('target rejected')
    if (outcome === 'failure') {
      replies.push(() => {
        throw new Error('transport failed')
      })
    }
    const resent = await resendRefusalFallbackSource(
      original,
      JSON.stringify({ ...input, thread: { type: 'create' } }),
      {
        ...options,
        billing: { cacheChain, chargeBasis },
        observeResendResponse(response, model, chain) {
          callbacks.push(['success', model, chain])
          return response
        },
        onResendFailure(model, chain) {
          callbacks.push(['failure', model, chain])
        },
      },
      () => true,
      () => {},
      () => true,
    )
    await resent.text()
    expect(sends).toHaveLength(1)
    expect(JSON.parse(at(sends).bodyText)).not.toHaveProperty('thread')
    expect(callbacks).toEqual([
      [
        outcome,
        fable,
        cacheChain && chargeBasis !== 'metered_api'
          ? { continued: false, reason: 'not_chained' }
          : undefined,
      ],
    ])
  },
)

// A send rejected by a local check before its transport started sent nothing.
test.each([true, false])(
  'a refusal retry rejected with wasSent %p records a failed row only if it was sent',
  async (wasSent) => {
    const { options, replies, reports } = await setup()
    const rejection = new Error('rejected before a response')
    replies.push(() => {
      throw rejection
    })
    options.wasSent = (error) => {
      expect(error).toBe(rejection)
      return wasSent
    }
    await dispatchRefusalFallback(origin(), options).text()
    // Reports are delivered on timers in order; the retry's would come first.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(
      reports.flatMap(([report, attempt]) =>
        attempt.refusalRetry ? [report] : [],
      ),
    ).toEqual(wasSent ? [expect.objectContaining({ outcome: 'failed' })] : [])
  },
)

test.each([true, false])(
  'a source resend rejected with wasSent %p reports a failure only if it was sent',
  async (wasSent) => {
    const { options, sends, replies } = await setup()
    const rejection = new Error('rejected before a response')
    replies.push(() => {
      throw rejection
    })
    const failures: string[] = []
    const original = rejected('target rejected')
    const resent = await resendRefusalFallbackSource(
      original,
      JSON.stringify(input),
      {
        ...options,
        wasSent: (error) => {
          expect(error).toBe(rejection)
          return wasSent
        },
        onResendFailure(model) {
          failures.push(model)
        },
      },
      () => true,
      () => {},
      () => true,
    )
    expect(resent).toBe(original)
    expect(sends).toHaveLength(1)
    expect(failures).toEqual(wasSent ? [fable] : [])
  },
)
test('wrong-model credit error moves to the next target under fresh authority', async () => {
  const { options, sends, admissions, replies, reports } = await setup()
  options.hostRequestId = 'host-request'
  options.billing.attemptId = 'origin-attempt'
  options.billing.signIn = { provider: 'anthropic', authMethod: 'original' }
  const authorize = options.authorize
  options.authorize = async (input) => {
    const decision = await authorize(input)
    return decision.kind === 'authorized' && input.model === opus48
      ? { ...decision, signIn: { authMethod: 'replacement' } }
      : decision
  }
  replies.push(
    () =>
      Response.json(
        {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: `${wrongModel} ${opus48}`,
            details: { message: `Rejected credential: ${credit}` },
          },
        },
        { status: 400 },
      ),
    accepted,
  )
  let errorBody = ''
  options.observePhysicalResponse = (response) => {
    if (response.status !== 400 || !response.body) return response
    const observed = response.body.pipeThrough(
      new TransformStream({
        transform(value, controller) {
          errorBody += new TextDecoder().decode(value)
          controller.enqueue(value)
        },
      }),
    )
    return new Response(observed, response)
  }
  expect(await dispatchRefusalFallback(origin(), options).text()).toContain(
    'answer',
  )
  expect(admissions).toEqual([opus48, opus5])
  expect(sends.map(({ bodyText }) => JSON.parse(bodyText).model)).toEqual([
    opus48,
    opus5,
  ])
  expect(
    sends.map(({ bodyText }) => JSON.parse(bodyText).fallback_credit_token),
  ).toEqual([credit, credit])
  expect(errorBody).toContain(FALLBACK_CREDIT_PLACEHOLDER)
  expect(errorBody).not.toContain(credit)
  await Bun.sleep(10)
  const rows = reports.map(([report]) => report)
  expect(reports).toHaveLength(1 + sends.length)
  const refused = rows.find((row) => row.model === fable)
  const rejected = rows.find((row) => row.model === opus48)
  const answered = rows.find((row) => row.model === opus5)
  expect(refused).toMatchObject({
    attemptId: 'origin-attempt',
    model: fable,
    outcome: 'completed',
    signIn: { provider: 'anthropic', authMethod: 'original' },
    fallback: {
      hostRequestId: 'host-request',
      requestedModel: fable,
      role: 'refused',
      by: 'client',
      category: 'cyber',
    },
  })
  expect(refused?.fallback).not.toHaveProperty('answerModel')
  expect(rejected).toMatchObject({
    attemptId: expect.any(String),
    model: opus48,
    outcome: 'failed',
    signIn: { authMethod: 'replacement' },
  })
  expect(rejected).not.toHaveProperty('fallback')
  expect(answered).toMatchObject({
    attemptId: expect.any(String),
    model: opus5,
    outcome: 'completed',
    fallback: {
      hostRequestId: 'host-request',
      requestedModel: fable,
      answerModel: opus5,
      role: 'answer',
      by: 'client',
      cause: 'refused_here',
      category: 'cyber',
      credited: true,
    },
  })
  expect(answered).not.toHaveProperty('signIn')
  expect(new Set(rows.map((row) => row.attemptId)).size).toBe(3)
})

test('a send-error target reports a failed row without fallback facts or credit bytes', async () => {
  const { options, reports, replies, sends, twoReports } = await setup()
  options.hostRequestId = 'host-request'
  replies.push(() => {
    throw new Error(`gateway echoed ${credit}`)
  })
  assertStandingRefusal(await dispatchRefusalFallback(origin(), options).text())
  expect(JSON.parse(at(sends).bodyText).fallback_credit_token).toBe(credit)
  await twoReports
  const rows = reports.map(([row]) => row)
  expect(rows.find((row) => row.model === fable)).toMatchObject({
    outcome: 'completed',
    fallback: { hostRequestId: 'host-request', role: 'refused' },
  })
  const failed = rows.find((row) => row.model === opus48)
  expect(failed).toMatchObject({ outcome: 'failed' })
  expect(failed).not.toHaveProperty('fallback')
  expect(JSON.stringify(rows)).not.toContain(credit)
})

test('retry billing: a complete target that becomes stale before commitment settles without answer facts', async () => {
  const { options, replies, reports, twoReports } = await setup()
  options.hostRequestId = 'host-request'
  let fresh = true
  options.isFresh = () => fresh
  const decoder = new TextDecoder()
  const framer = createSseFramer()
  options.observePhysicalResponse = (response, attempt) => {
    if (!attempt.refusalRetry || !response.body) return response
    const observed = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          for (const frame of framer.push(chunk)) {
            if (decoder.decode(frame) === wire(stop)) fresh = false
          }
          controller.enqueue(chunk)
        },
      }),
    )
    return new Response(observed, response)
  }
  replies.push(() => wireReply(start(opus48), end(), stop))

  let retryFactsReady = false
  let retryFactsReadyAtReport = false
  const createFacts = refusalBilling.createRefusalBillingFacts
  const facts = spyOn(
    refusalBilling,
    'createRefusalBillingFacts',
  ).mockImplementation((...args) => {
    const result = createFacts(...args)
    if (!result.refusalOnly) {
      void result.promise.then(() => {
        retryFactsReady = true
      })
    }
    return result
  })
  const onBillingReport = options.onBillingReport
  options.onBillingReport = (report, attempt) => {
    if (attempt.refusalRetry) retryFactsReadyAtReport = retryFactsReady
    onBillingReport?.(report, attempt)
  }
  let text: string
  try {
    text = await readBilledRetry(
      dispatchRefusalFallback(wireReply(start(fable), refuse(), stop), options),
      twoReports,
    )
  } finally {
    facts.mockRestore()
  }
  assertStandingRefusal(text)
  expect(fresh).toBe(false)
  expect(retryFactsReadyAtReport).toBe(true)
  const target = reports.find(([, attempt]) => attempt.refusalRetry)?.[0]
  expect(target).toMatchObject({
    model: opus48,
    outcome: 'completed',
    usage: { input: 12, output: 7 },
  })
  expect(target).not.toHaveProperty('fallback')
})

test('retry billing: an SSE provider error keeps a failed row without answer facts', async () => {
  const { options, replies, reports, twoReports } = await setup()
  options.hostRequestId = 'host-request'
  replies.push(() =>
    wireReply(start(opus48, { input_tokens: 21 }), {
      type: 'error',
      error: { type: 'overloaded_error', message: 'Overloaded' },
    }),
  )

  const text = await readBilledRetry(
    dispatchRefusalFallback(wireReply(start(fable), refuse(), stop), options),
    twoReports,
  )
  assertStandingRefusal(text)
  const target = reports.find(([, attempt]) => attempt.refusalRetry)?.[0]
  expect(target).toMatchObject({
    model: opus48,
    outcome: 'failed',
    usage: { input: 21 },
  })
  expect(target).not.toHaveProperty('fallback')
})

test('retry billing: a target cut after the terminal delta keeps its row without completing', async () => {
  const { options, replies, reports, twoReports } = await setup()
  options.hostRequestId = 'host-request'
  let completions = 0
  options.lifecycle = {
    onRetryCompleted() {
      completions++
    },
  }
  replies.push(() =>
    wireReply(
      start(opus48, { input_tokens: 21 }),
      block(0, { type: 'text', text: 'partial answer' }),
      close(0),
      end(),
    ),
  )

  const text = await readBilledRetry(
    dispatchRefusalFallback(wireReply(start(fable), refuse(), stop), options),
    twoReports,
  )
  expect(text).toContain('partial answer')
  expect(completions).toBe(0)
  const target = reports.find(([, attempt]) => attempt.refusalRetry)?.[0]
  expect(target).toMatchObject({
    model: opus48,
    outcome: 'cut',
    usage: { input: 21, output: 7 },
  })
  expect(target).not.toHaveProperty('fallback')
})

test('retry billing: a complete terminal-only target without a credit reports an uncredited answer', async () => {
  const { options, replies, reports, sends, twoReports } = await setup()
  options.hostRequestId = 'host-request'
  replies.push(() => wireReply(start(opus48), end(), stop))

  const text = await readBilledRetry(
    dispatchRefusalFallback(
      wireReply(start(fable), refuse(null, false), stop),
      options,
    ),
    twoReports,
  )
  expect(text).toContain('"stop_reason":"end_turn"')
  expect(text).not.toContain('"stop_reason":"refusal"')
  expect(JSON.parse(at(sends).bodyText)).not.toHaveProperty(
    'fallback_credit_token',
  )
  const target = reports.find(([, attempt]) => attempt.refusalRetry)?.[0]
  expect(target).toMatchObject({
    model: opus48,
    outcome: 'completed',
    fallback: {
      hostRequestId: 'host-request',
      requestedModel: fable,
      answerModel: opus48,
      role: 'answer',
      by: 'client',
      cause: 'refused_here',
      credited: false,
    },
  })
})

test('exhausted unchanged targets get one folded retry on the first unused model', async () => {
  const marker = {
    role: 'system',
    content: [],
    output_config: { effort: 'low' },
  }
  const bodyText = await signRequestBody(
    JSON.stringify({ ...input, messages: [marker, ...input.messages] }),
  )
  const { options, sends, admissions, replies, reports } = await setup({
    bodyText,
  })
  replies.push(
    () => rejected(wrongModel),
    () =>
      stream(
        start(opus48, {
          input_tokens: 12,
          cache_creation: { ephemeral_1h_input_tokens: 3 },
        }),
        {
          ...end(),
          usage: {
            output_tokens: 7,
            cache_creation: { ephemeral_5m_input_tokens: 2 },
          },
        },
        stop,
      ),
  )
  const output = await dispatchRefusalFallback(origin(), options).text()
  expect(output).not.toContain('refusal')
  expect(admissions).toEqual([opus5, opus48])
  expect(sends).toHaveLength(2)
  expect(JSON.parse(at(sends).bodyText)).toMatchObject({
    model: opus5,
    fallback_credit_token: credit,
  })
  const folded = JSON.parse(at(sends, 1).bodyText)
  expect(folded).toMatchObject({
    model: opus48,
    output_config: { effort: 'low' },
  })
  expect(folded.messages).toEqual(input.messages)
  expect(folded).not.toHaveProperty('fallback_credit_token')
  expect(await hasValidRequestBodySignature(at(sends, 1).bodyText)).toBe(true)
  await Bun.sleep(10)
  expect(reports[2]).toMatchObject([
    {
      model: opus48,
      attempt: 3,
      usage: { cacheWrite: 5, cacheWrite5m: 2, cacheWrite1h: 3 },
    },
    { refusalRetry: true, paysCacheWrite: true, folded: true },
  ])
})

test('a folded target cannot restart an already visible answer', async () => {
  const marker = {
    role: 'system',
    content: [],
    output_config: { effort: 'low' },
  }
  const { options, sends, replies } = await setup({
    bodyText: JSON.stringify({
      ...input,
      messages: [marker, ...input.messages],
    }),
  })
  replies.push(() => rejected(wrongModel))
  const output = await dispatchRefusalFallback(
    origin(block(0, { type: 'text', text: 'source text' }), close(0)),
    options,
  ).text()
  assertStandingRefusal(output)
  expect(output).toContain('source text')
  expect(output).not.toContain('answer')
  expect(sends.map(({ bodyText }) => JSON.parse(bodyText).model)).toEqual([
    opus5,
  ])
  expect(JSON.parse(at(sends).bodyText).messages.at(-1)).toEqual({
    role: 'assistant',
    content: [{ type: 'text', text: 'source text' }],
  })
})

test('only the serving row waits for the retry CacheKeep template', async () => {
  const { options, reports } = await setup()
  const publication = Promise.withResolvers<void>()
  const sourceReported = Promise.withResolvers<void>()
  const warming = { on: true as const }
  let warmed = false
  let completed = false
  options.billing.cacheWarming = () => (warmed ? warming : undefined)
  options.billing.cacheWarmingAfter = () => publication.promise
  options.lifecycle = {
    cacheKeepTemplateSettled: publication.promise,
    onRetryCompleted() {
      completed = true
    },
  }
  const report = options.onBillingReport
  options.onBillingReport = (...args) => {
    report?.(...args)
    if (!args[1].refusalRetry) sourceReported.resolve()
  }
  expect(await dispatchRefusalFallback(origin(), options).text()).toContain(
    'answer',
  )
  expect(completed).toBe(true)
  await sourceReported.promise
  warmed = true
  publication.resolve()
  await Bun.sleep(10)
  expect(reports.map(([row]) => [row.model, row.cache?.warming])).toEqual([
    [fable, undefined],
    [opus48, warming],
  ])
})

test('the billing row for a bodyless credited 204 never sees the sent credit', async () => {
  const { options, reports, replies, sends } = await setup()
  replies.push(
    () =>
      new Response(null, {
        status: 204,
        headers: { 'request-id': `gateway-echo-${credit}` },
      }),
  )
  assertStandingRefusal(await dispatchRefusalFallback(origin(), options).text())
  expect(JSON.parse(at(sends).bodyText).fallback_credit_token).toBe(credit)
  await Bun.sleep(10)
  expect(reports).toHaveLength(2)
  expect(at(reports, 1)[0]).toMatchObject({
    model: opus48,
    status: 204,
    providerRequestId: `gateway-echo-${FALLBACK_CREDIT_PLACEHOLDER}`,
  })
  expect(JSON.stringify(reports)).not.toContain(credit)
})

test.each([
  ['admission denial', { kind: 'denied' }],
  ['wait decision', { kind: 'wait' }],
  [
    'same-account credential replacement',
    {
      kind: 'authorized',
      ...binding,
      credentialId: 'binding-2',
      accessToken: 'fresh',
    },
  ],
  [
    'account change',
    {
      kind: 'authorized',
      ...binding,
      accountId: 'other-account',
      accessToken: 'fresh',
    },
  ],
  [
    'gateway change',
    {
      kind: 'authorized',
      ...binding,
      url: 'https://other.example/v1/messages',
      accessToken: 'fresh',
    },
  ],
] as const)(
  '%s prevents even the first extra send',
  async (_label, decision) => {
    const { options, sends } = await setup()
    options.authorize = () => decision
    assertStandingRefusal(
      await dispatchRefusalFallback(origin(), options).text(),
    )
    expect(sends).toHaveLength(0)
  },
)

test('an admission denial on the next target never falls through to a folded or third send', async () => {
  const { options, sends, admissions, replies } = await setup()
  replies.push(() => rejected(wrongModel))
  const authorize = options.authorize
  options.authorize = (request) => {
    const approved = authorize(request)
    return request.model === opus5 ? { kind: 'denied' } : approved
  }
  assertStandingRefusal(await dispatchRefusalFallback(origin(), options).text())
  expect(admissions).toEqual([opus48, opus5])
  expect(sends).toHaveLength(1)
})

test.each([
  ['400 rejected prefill', () => rejected('prefill not accepted')],
  ['400 rejected token', () => rejected('fallback_credit_token: expired')],
  ['403', () => rejected('forbidden', 403)],
  ['413', () => rejected('too large', 413)],
  ['429', () => rejected('too many requests', 429)],
  [
    'SSE error',
    () =>
      stream(start(opus48), {
        type: 'error',
        error: { message: `retry-only ${credit}` },
      }),
  ],
  ['cut stream', () => stream(start(opus48))],
  [
    'retry refusal',
    () =>
      stream(
        start(opus48),
        block(0, { type: 'refusal', text: 'retry-only' }),
        close(0),
        refuse(),
        stop,
      ),
  ],
  [
    'frame overflow',
    () =>
      stream(start(opus48), block(0, { type: 'text', text: 'x'.repeat(800) })),
  ],
  [
    'hold overflow',
    () =>
      stream(
        start(opus48),
        block(0, { type: 'tool_use' }),
        ...Array.from({ length: 12 }, () =>
          delta(0, { type: 'input_json_delta', partial_json: '{' }),
        ),
      ),
  ],
] as const)(
  '%s returns exactly the original refusal without another target',
  async (_label, reply) => {
    const { options, sends, replies } = await setup()
    options.maxPendingBytes = 512
    replies.push(reply)
    assertStandingRefusal(
      await dispatchRefusalFallback(origin(), options).text(),
    )
    expect(sends).toHaveLength(1)
  },
)

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages?beta=true'

const GZIP_ENV_KEYS = [
  'CLAUDE_CODE_GZIP_REQUEST_BODIES',
  'NODE_EXTRA_CA_CERTS',
  'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'NO_PROXY',
  'no_proxy',
]

async function withGzipEnv<T>(
  overrides: Record<string, string>,
  run: () => Promise<T>,
): Promise<T> {
  const saved = GZIP_ENV_KEYS.map((key) => [key, process.env[key]] as const)
  try {
    for (const key of GZIP_ENV_KEYS) delete process.env[key]
    for (const [key, value] of Object.entries(overrides))
      process.env[key] = value
    return await run()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function useRetryOrigin(
  options: RefusalFallbackDispatchOptions,
  url: string,
  latch: RequestGzipLatch = new RequestGzipLatch(),
) {
  options.origin = { ...options.origin, url }
  options.requestGzipLatch = latch
  options.authorize = () => ({
    kind: 'authorized',
    accountId: options.origin.accountId,
    credentialId: options.origin.credentialId,
    url,
    accessToken: 'fresh-bearer',
  })
}

async function continuationBodies(fullChars: number) {
  const short = {
    ...input,
    messages: [{ role: 'user', content: 'tail' }],
    thread: { type: 'continue', previous_message_id: 'source-thread' },
  }
  const full = {
    ...input,
    system: [...input.system, { type: 'text', text: '' }],
    messages: [
      ...input.messages,
      { role: 'assistant', content: 'prior reply' },
      ...short.messages,
    ],
  }
  const fill = Math.max(0, fullChars - JSON.stringify(full).length)
  full.system[1] = { type: 'text', text: 'x'.repeat(fill) }
  return {
    shortBody: await signRequestBody(JSON.stringify(short)),
    fullBody: JSON.stringify(full),
  }
}

function expectPlainSigned(
  send: Parameters<RefusalFallbackDispatchOptions['send']>[0],
) {
  expect(typeof send.body).toBe('string')
  expect(send.body).toBe(send.bodyText)
  expect(send.headers.get('content-encoding')).toBeNull()
  expect(send.headers.get('content-length')).toBeNull()
}

test('a small plain follow-up refusal retries its large full body gzipped', async () => {
  await withGzipEnv({}, async () => {
    const { shortBody, fullBody } = await continuationBodies(20_000)
    expect(shortBody.length).toBeLessThan(CLAUDE_CODE_GZIP_MIN_BODY_CHARS)
    const { options, sends } = await setup({
      bodyText: shortBody,
      fullBodyText: fullBody,
    })
    useRetryOrigin(options, ANTHROPIC_URL)
    const output = await dispatchRefusalFallback(origin(), options).text()
    expect(output).toContain('answer')
    expect(sends).toHaveLength(1)
    const send = at(sends)
    expect(send.headers.get('content-encoding')).toBe('gzip')
    expect(send.headers.get('content-length')).toBeNull()
    expect(send.body).toBeInstanceOf(Uint8Array)
    const compressed = send.body as Uint8Array
    expect(compressed[9]).toBe(0xff)
    const plain = new TextDecoder().decode(gunzipSync(compressed))
    const unsigned = resetBillingHeaderCCH(send.bodyText)
    expect(plain.startsWith(unsigned)).toBe(true)
    expect(plain.slice(unsigned.length)).toMatch(/^\n[ \t]{0,256}$/)
    expect(extractBillingHeaderCCH(plain)).toBe('00000')
    // The signature in bodyText is the one signing the unpacked plain body gives.
    expect(extractBillingHeaderCCH(send.bodyText)).not.toBe('00000')
    expect(await hasValidRequestBodySignature(send.bodyText)).toBe(true)
    expect(await signRequestBody(plain.trimEnd())).toBe(send.bodyText)
    const json = JSON.parse(send.bodyText)
    expect(json.thread).toEqual({ type: 'create' })
    expect(json.model).toBe(opus48)
    expect(JSON.parse(fullBody).system[1].text).toBe(json.system[1].text)
    expect(options.origin.headers.get('content-encoding')).toBeNull()
  })
})

test('a retry smaller than the limit goes out plain after a gzipped origin', async () => {
  await withGzipEnv({}, async () => {
    const bodyText = await signRequestBody(JSON.stringify(input))
    expect(bodyText.length).toBeLessThan(CLAUDE_CODE_GZIP_MIN_BODY_CHARS)
    const originHeaders = new Headers({
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'content-length': '480',
    })
    const { options, sends } = await setup({ bodyText, headers: originHeaders })
    useRetryOrigin(options, ANTHROPIC_URL)
    const output = await dispatchRefusalFallback(origin(), options).text()
    expect(output).toContain('answer')
    expect(sends).toHaveLength(1)
    const send = at(sends)
    expectPlainSigned(send)
    expect(await hasValidRequestBodySignature(send.bodyText)).toBe(true)
    expect(originHeaders.get('content-encoding')).toBe('gzip')
    expect(originHeaders.get('content-length')).toBe('480')
  })
})

test('the gzip latch switched off sends a large retry plain even after a gzipped origin', async () => {
  await withGzipEnv({}, async () => {
    const { fullBody } = await continuationBodies(20_000)
    const latch = new RequestGzipLatch()
    latch.latchProcess()
    const { options, sends } = await setup({
      bodyText: await signRequestBody(
        JSON.stringify({
          ...input,
          thread: { type: 'continue', previous_message_id: 'source-thread' },
        }),
      ),
      fullBodyText: fullBody,
      headers: new Headers({
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      }),
    })
    useRetryOrigin(options, ANTHROPIC_URL, latch)
    await dispatchRefusalFallback(origin(), options).text()
    expect(sends).toHaveLength(1)
    expectPlainSigned(at(sends))
  })
})

test('a gzip-rejected retry is resent uncompressed and latches later retries plain', async () => {
  await withGzipEnv({}, async () => {
    const { shortBody, fullBody } = await continuationBodies(20_000)
    const latch = new RequestGzipLatch()
    const { options, sends, replies } = await setup({
      bodyText: shortBody,
      fullBodyText: fullBody,
    })
    useRetryOrigin(options, ANTHROPIC_URL, latch)
    replies.push(() => new Response('Unsupported Media Type', { status: 415 }))
    const output = await dispatchRefusalFallback(origin(), options).text()
    expect(output).toContain('answer')
    expect(sends).toHaveLength(2)
    const first = at(sends, 0)
    const resend = at(sends, 1)
    expect(first.headers.get('content-encoding')).toBe('gzip')
    expect(first.headers.get('content-length')).toBeNull()
    expect(first.body).toBeInstanceOf(Uint8Array)
    expectPlainSigned(resend)
    expect(resend.bodyText).toBe(first.bodyText)
    expect(resend.headers.get('x-client-request-id')).toBe(
      first.headers.get('x-client-request-id'),
    )
    expect(resend.headers.get('authorization')).toBe('Bearer fresh-bearer')
    expect(await hasValidRequestBodySignature(resend.bodyText)).toBe(true)
    expect(latch.latchedThisProcess).toBe(true)

    const next = await setup({
      bodyText: await signRequestBody(
        JSON.stringify({
          ...input,
          messages: [{ role: 'user', content: 'next' }],
        }),
      ),
    })
    useRetryOrigin(next.options, ANTHROPIC_URL, latch)
    await dispatchRefusalFallback(origin(), next.options).text()
    expect(next.sends).toHaveLength(1)
    expectPlainSigned(at(next.sends))
  })
})

test.each([
  ['NODE_EXTRA_CA_CERTS', { NODE_EXTRA_CA_CERTS: '/etc/ssl/company-ca.pem' }],
  [
    'CLAUDE_CODE_GZIP_REQUEST_BODIES=0',
    { CLAUDE_CODE_GZIP_REQUEST_BODIES: '0' },
  ],
] as const)(
  'the environment (%s) switches off gzip for a large retry after a gzipped origin',
  async (_label, env) => {
    await withGzipEnv(env, async () => {
      const { fullBody } = await continuationBodies(20_000)
      const { options, sends } = await setup({
        bodyText: await signRequestBody(
          JSON.stringify({
            ...input,
            thread: {
              type: 'continue',
              previous_message_id: 'source-thread',
            },
          }),
        ),
        fullBodyText: fullBody,
        headers: new Headers({
          'content-type': 'application/json',
          'content-encoding': 'gzip',
        }),
      })
      useRetryOrigin(options, ANTHROPIC_URL)
      await dispatchRefusalFallback(origin(), options).text()
      expect(sends).toHaveLength(1)
      expectPlainSigned(at(sends))
    })
  },
)

test('a large retry to a non-Anthropic origin goes out plain even after a gzipped origin', async () => {
  await withGzipEnv({}, async () => {
    const large = {
      ...input,
      system: [
        ...input.system,
        { type: 'text', text: 'context '.repeat(1500) },
      ],
    }
    const bodyText = await signRequestBody(JSON.stringify(large))
    expect(bodyText.length).toBeGreaterThanOrEqual(
      CLAUDE_CODE_GZIP_MIN_BODY_CHARS,
    )
    const { options, sends } = await setup({
      bodyText,
      headers: new Headers({
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      }),
    })
    useRetryOrigin(options, binding.url)
    await dispatchRefusalFallback(origin(), options).text()
    expect(sends).toHaveLength(1)
    expectPlainSigned(at(sends))
  })
})

test('freshness is checked at parse, after authority, after a wrong-model error, and before retry content', async () => {
  for (const when of [
    'parse',
    'authority',
    'wrong-model',
    'content',
  ] as const) {
    const { options, sends, admissions, replies } = await setup()
    let fresh = when !== 'parse'
    let canceled = false
    options.isFresh = () => fresh
    const authorize = options.authorize
    options.authorize = async (request) => {
      const decision = await authorize(request)
      if (when === 'authority') fresh = false
      return decision
    }
    if (when === 'wrong-model')
      replies.push(() => {
        fresh = false
        return rejected(wrongModel)
      })
    if (when === 'content') {
      const frames = [
        start(opus48),
        block(0, { type: 'text', text: 'retry-only' }),
      ]
      replies.push(
        () =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  const frame = frames.shift()
                  if (!frame) return
                  if (frame.type === 'content_block_start') fresh = false
                  controller.enqueue(new TextEncoder().encode(sse(frame)))
                },
                cancel() {
                  canceled = true
                },
              },
              { highWaterMark: 0 },
            ),
            { headers },
          ),
      )
    }
    assertStandingRefusal(
      await dispatchRefusalFallback(origin(), options).text(),
    )
    expect(admissions).toEqual(when === 'parse' ? [] : [opus48])
    expect(sends).toHaveLength(when === 'parse' || when === 'authority' ? 0 : 1)
    if (when === 'content') {
      expect(canceled).toBe(true)
      expect(at(sends).signal.aborted).toBe(true)
    }
  }
})

test('signature invariant checks each final body rather than the original template', async () => {
  const signed = await signRequestBody(JSON.stringify(input))
  expect(await hasValidRequestBodySignature(signed)).toBe(true)
  expect(
    await hasValidRequestBodySignature(
      signed.replace('source-shaped', 'tampered'),
    ),
  ).toBe(false)
  expect(await hasValidRequestBodySignature('{}')).toBe(false)
})
