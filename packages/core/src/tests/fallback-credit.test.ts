import { expect, test } from 'bun:test'
import { extractBillingHeaderCCH, signRequestBody } from '../cch.ts'
import {
  createFallbackResponseHold,
  FALLBACK_CREDIT_PLACEHOLDER,
  FallbackCreditResponseTooLargeError,
  protectFallbackCreditResponse,
  withoutFallbackCredit,
} from '../fallback-credit.ts'
import { sendViaRelay } from '../relay.ts'
import { SERVER_SIDE_FALLBACK_BETA } from '../server-fallback-usage.ts'
import { DEFAULT_SSE_MAX_FRAME_BYTES, SseFrameTooLargeError } from '../sse.ts'

const credit = 'sentinel_one_use_credit_4cf162b9'
const content = 'sentinel_private_reply_f532100c'
const headers = new Headers({
  'anthropic-beta': `some-other-beta, ${SERVER_SIDE_FALLBACK_BETA}`,
})
const encoder = new TextEncoder()
const frame = (value: Record<string, unknown>) =>
  `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`

function stream(...chunks: Array<string | Uint8Array>) {
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift()
        if (chunk === undefined) controller.close()
        else
          controller.enqueue(
            typeof chunk === 'string' ? encoder.encode(chunk) : chunk,
          )
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

test('a split refusal frame gives a credit only to the splice, not to host bytes', async () => {
  const captured: string[] = []
  const regular = frame({
    type: 'content_block_delta',
    delta: { text: content },
  }).replaceAll('\n', '\r\n')
  const other = frame({
    type: 'ping',
    nested: { fallback_credit_token: 'not-a-refusal' },
  })
  const refusal = frame({
    type: 'message_delta',
    delta: {
      stop_reason: 'refusal',
      stop_details: { fallback_credit_token: credit },
    },
    echo: `the credit was ${credit}`,
  })
  const error = frame({
    type: 'error',
    error: { message: `rejected ${credit}` },
  })
  const split = refusal.indexOf(credit) + 4
  const response = protectFallbackCreditResponse(
    stream(
      regular + other + refusal.slice(0, split),
      refusal.slice(split),
      error,
    ),
    {
      requestHeaders: headers,
      onRefusalCredit: (value) => captured.push(value),
    },
  )
  const host = await response.text()
  expect(host.startsWith(regular)).toBe(true)
  expect(host).toContain(
    `"fallback_credit_token":"${FALLBACK_CREDIT_PLACEHOLDER}"`,
  )
  expect(host).toContain(`rejected ${FALLBACK_CREDIT_PLACEHOLDER}`)
  expect(host).not.toContain(credit)
  expect(host).not.toContain('not-a-refusal')
  expect(captured).toEqual([credit])
  expect(JSON.stringify(captured)).not.toContain(content)
})

test('EOF delivers the credit from a complete CR-final refusal frame', async () => {
  const captured: string[] = []
  const refusal = frame({
    type: 'message_delta',
    delta: {
      stop_reason: 'refusal',
      stop_details: { fallback_credit_token: credit },
    },
  }).replaceAll('\n', '\r')
  const output = protectFallbackCreditResponse(
    stream(refusal.slice(0, -1), refusal.slice(-1)),
    {
      requestHeaders: headers,
      onRefusalCredit: (value) => captured.push(value),
    },
  )

  const host = await output.text()
  expect(host).toContain(
    `"fallback_credit_token":"${FALLBACK_CREDIT_PLACEHOLDER}"`,
  )
  expect(host).not.toContain(credit)
  expect(captured).toEqual([credit])
})

test.each([200, 400])(
  'JSON status %i redacts an escaped nested property and echoes',
  async (status) => {
    const escapedCredit = credit.replace('s', '\\u0073')
    const raw = `{"error":{"message":"rejected ${escapedCredit}"},"items":[{"\\u0066allback_credit_token":"${credit}"}],"fallback_credit_token":null}`
    const response = protectFallbackCreditResponse(
      new Response(raw, {
        status,
        headers: { 'content-type': 'application/json' },
      }),
      { requestHeaders: headers, framing: 'event-stream' },
    )
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({
      error: { message: `rejected ${FALLBACK_CREDIT_PLACEHOLDER}` },
      items: [{ fallback_credit_token: FALLBACK_CREDIT_PLACEHOLDER }],
      fallback_credit_token: FALLBACK_CREDIT_PLACEHOLDER,
    })
  },
)

test('a token-bearing request scrubs a target error echo even without the beta', async () => {
  const response = protectFallbackCreditResponse(
    Response.json(
      {
        type: 'error',
        error: {
          message: `fallback_credit_token: is not valid for model (${credit})`,
        },
      },
      { status: 400 },
    ),
    {
      requestHeaders: new Headers(),
      requestBodyText: JSON.stringify({ fallback_credit_token: credit }),
    },
  )
  expect(await response.json()).toEqual({
    type: 'error',
    error: {
      message: `fallback_credit_token: is not valid for model (${FALLBACK_CREDIT_PLACEHOLDER})`,
    },
  })
})

test('an 8 MiB token-bearing frame errors without passing any of its bytes', async () => {
  const prefix = frame({ type: 'message_start' })
  const huge = encoder.encode(
    `data: {"fallback_credit_token":"${credit}","padding":"${'x'.repeat(DEFAULT_SSE_MAX_FRAME_BYTES)}"}\n\n`,
  )
  const response = protectFallbackCreditResponse(stream(prefix, huge), {
    requestHeaders: headers,
  })
  const reader = response.body?.getReader()
  if (!reader) throw new Error('missing response stream')
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(prefix)
  const error = await reader.read().catch((failure: unknown) => failure)
  expect(error).toBeInstanceOf(FallbackCreditResponseTooLargeError)
  expect(error).toMatchObject({
    bound: 'frame',
    maxBytes: DEFAULT_SSE_MAX_FRAME_BYTES,
  })
  expect(String(error)).not.toContain(credit)
})

test('EOF drops a truncated credit frame, not a complete frame with bare CR endings', async () => {
  const ping = frame({ type: 'ping' }).replaceAll('\n', '\r')
  const truncated = frame({
    type: 'message_delta',
    fallback_credit_token: credit,
  }).slice(0, -1)
  expect(
    await protectFallbackCreditResponse(stream(ping), {
      requestHeaders: headers,
    }).text(),
  ).toBe(ping)
  expect(
    await protectFallbackCreditResponse(stream(ping, truncated), {
      requestHeaders: headers,
    }).text(),
  ).toBe(ping)
})

test('the per-response hold counts many small tool frames and drops all held groups on overflow', () => {
  const start = frame({
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'tool_use' },
  })
  const delta = frame({
    type: 'content_block_delta',
    index: 1,
    delta: { partial_json: content },
  })
  const refusal = frame({
    type: 'content_block_start',
    index: 2,
    content_block: { type: 'refusal' },
  })
  const count = 16
  const limit = encoder.encode(start + delta.repeat(count) + refusal).length
  const hold = createFallbackResponseHold<string>(limit)
  hold.hold('complete', start, encoder.encode(start).length)
  expect(hold.release('complete')).toEqual([start])
  expect(hold.bytes).toBe(0)
  hold.hold('tool:1', start, encoder.encode(start).length)
  for (let index = 0; index < count; index++)
    hold.hold('tool:1', delta, encoder.encode(delta).length)
  hold.hold('refusal:2', refusal, encoder.encode(refusal).length)
  expect(hold.bytes).toBe(limit)
  expect(() =>
    hold.hold('tool:1', delta, encoder.encode(delta).length),
  ).toThrow(FallbackCreditResponseTooLargeError)
  expect(hold.release('tool:1')).toEqual([])
  expect(hold.release('refusal:2')).toEqual([])
  expect(hold.bytes).toBe(0)
})

test('the outbound observer view deletes the credential and re-signs the body', async () => {
  const system = [
    {
      type: 'text',
      text: 'x-anthropic-billing-header: cc_version=2.1.0; cc_entrypoint=cli; cch=00000;',
    },
  ]
  const payload = {
    model: 'claude-opus-5',
    system,
    messages: [{ role: 'user', content }],
  }
  const signed = await signRequestBody(
    JSON.stringify({ ...payload, fallback_credit_token: credit }),
  )
  const view = await withoutFallbackCredit(signed)
  expect(view).toBe(await signRequestBody(JSON.stringify(payload)))
  expect(extractBillingHeaderCCH(view)).not.toBe(
    extractBillingHeaderCCH(signed),
  )
  expect(view).not.toContain(credit)
  expect(view).toContain(content)
})

test.each([
  ['http', false],
  ['http', true],
  ['websocket', false],
  ['websocket', true],
] as const)(
  'credited requests never enter %s relay authorization (direct allowed: %s)',
  async (transport, fallbackToDirect) => {
    let direct = 0
    let relayed = 0
    const send = sendViaRelay({
      config: {
        enabled: true,
        url: 'https://relay.example.invalid',
        token: 'relay-test',
        transport,
        fallbackToDirect,
      },
      input: 'https://api.anthropic.com/v1/messages',
      init: { method: 'POST' },
      headers,
      body: JSON.stringify({ fallback_credit_token: credit }),
      affinity: 'credit-once',
      authorizeAttempt: () => {
        relayed++
        throw new Error('relay authorization must not run')
      },
      fallback: async () => {
        direct++
        return Response.json({ route: 'direct' })
      },
    })
    if (fallbackToDirect)
      expect(await (await send).json()).toEqual({ route: 'direct' })
    else
      await expect(send).rejects.toThrow(
        'Fallback credit cannot be sent through the relay',
      )
    expect(relayed).toBe(0)
    expect(direct).toBe(Number(fallbackToDirect))
  },
)

function streamThenFailure(prefix: string, failure: unknown) {
  let step = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (step === 0) {
          step++
          controller.enqueue(encoder.encode(prefix))
          return
        }
        controller.error(failure)
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

test.each([
  ['ECONNRESET', 'ECONNRESET'],
  ['ECONNABORTED', 'ECONNABORTED'],
  ['EPIPE', 'EPIPE'],
  ['ETIMEDOUT', 'ETIMEDOUT'],
  ['ENETUNREACH', 'ENETUNREACH'],
  ['EHOSTUNREACH', 'EHOSTUNREACH'],
  ['ENOTFOUND', 'ENOTFOUND'],
  ['EAI_AGAIN', 'EAI_AGAIN'],
  ['UND_ERR_SOCKET', 'UND_ERR_SOCKET'],
  ['UND_ERR_BODY_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'],
  ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'],
  ['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT'],
] as const)(
  'a broken body read with %s reports its code without copying original text',
  async (inputCode, expectedCode) => {
    const original = Object.assign(
      new Error(
        `read failed at /Users/ada/private/socket.json with Bearer ${credit}: ${content} (code ${inputCode})`,
      ),
      { code: inputCode },
    )
    const guarded = protectFallbackCreditResponse(
      streamThenFailure(frame({ type: 'ping' }), original),
      { requestHeaders: headers },
    )
    const reader = guarded.body?.getReader()
    if (!reader) throw new Error('missing response stream')
    const first = await reader.read()
    expect(first.done).toBe(false)
    const failure = await reader.read().catch((caught: unknown) => caught)
    expect(failure).toBeInstanceOf(Error)
    const error = failure as Error & { code?: unknown }
    expect(error.message).toBe(
      `Connection lost before the reply was complete (${expectedCode})`,
    )
    expect(error.code).toBe(expectedCode)
    expect(Object.hasOwn(error, 'code')).toBe(true)
    expect(Object.hasOwn(error, 'cause')).toBe(false)
    expect(error.cause).toBeUndefined()
    expect(error.stack ?? '').not.toContain('/Users/ada/private')
    expect(error.stack ?? '').not.toContain(credit)
    expect(error.stack ?? '').not.toContain(content)
    expect(JSON.stringify(error)).not.toContain('private/socket.json')
  },
)

test.each([
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'UND_ERR_HEADERS_OVERFLOW',
  'UND_ERR_PRX_TLS',
  'UND_ERR_ABORTED',
  'ENOENT',
  'EACCES',
  'ECONNREFUSED',
  'ERR_PRIVATE_FILES_SECURITY',
  'FALLBACK_CREDIT_RESPONSE_TOO_LARGE',
  'UNLISTED_CODE',
] as const)(
  'a broken body read with non-read code %s gets no code property or code text',
  async (inputCode) => {
    const original = Object.assign(
      new Error(
        `failure /private/var/secret path Bearer ${credit}: ${content}`,
      ),
      { code: inputCode },
    )
    const guarded = protectFallbackCreditResponse(
      streamThenFailure(frame({ type: 'ping' }), original),
      { requestHeaders: headers },
    )
    const failure = await guarded.text().catch((caught: unknown) => caught)
    expect(failure).toBeInstanceOf(Error)
    const error = failure as Error & { code?: unknown }
    expect(error.message).toBe('Connection lost before the reply was complete')
    expect(Object.hasOwn(error, 'code')).toBe(false)
    expect(error.code).toBeUndefined()
    expect(Object.hasOwn(error, 'cause')).toBe(false)
    expect(JSON.stringify(error)).not.toContain('/private/var/secret')
    expect(error.stack ?? '').not.toContain(credit)
    expect(error.stack ?? '').not.toContain(content)
  },
)

test('a broken body read without an own data code never reads accessors or attaches the original', async () => {
  let codeGetterCalls = 0
  const withGetter = new Error(
    `/Users/ada/secrets Bearer ${credit} ${content}`,
  ) as Error & { code?: unknown }
  Object.defineProperty(withGetter, 'code', {
    get() {
      codeGetterCalls++
      return 'ECONNRESET'
    },
  })
  const proxyFailure = new Proxy(new Error(`${content} ${credit}`), {
    getOwnPropertyDescriptor() {
      throw new Error(`${credit} trap`)
    },
  })

  const lost = 'Connection lost before the reply was complete'
  // No runtime rejects a read with these values, so they aren't a lost connection.
  const unknown = 'Could not read the response'
  for (const [thrown, message] of [
    [withGetter, lost],
    [new Error(`plain ${content}`), lost],
    [new TypeError('terminated', { cause: proxyFailure }), lost],
    [new TypeError('terminated', { cause: withGetter }), lost],
    [proxyFailure, unknown],
    [`string thrown with ${credit}`, unknown],
    [null, unknown],
    [{ code: 123, message: content }, unknown],
  ] as const) {
    const guarded = protectFallbackCreditResponse(
      streamThenFailure(frame({ type: 'ping' }), thrown),
      { requestHeaders: headers },
    )
    const failure = (await guarded
      .text()
      .catch((caught: unknown) => caught)) as Error
    expect(failure).toBeInstanceOf(Error)
    expect(failure.message).toBe(message)
    expect(Object.hasOwn(failure, 'code')).toBe(false)
    expect(Object.hasOwn(failure, 'cause')).toBe(false)
  }
  expect(codeGetterCalls).toBe(0)
})

const readError = async (response: Response) => {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('missing response stream')
  let text = ''
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) return { text }
      text += new TextDecoder().decode(next.value)
    }
  } catch (error) {
    return { text, error: error as Error & { code?: string } }
  }
}

const brokenBy = (cause: unknown) =>
  readError(
    protectFallbackCreditResponse(
      streamThenFailure(frame({ type: 'ping' }), cause),
      { requestHeaders: headers },
    ),
  )

test('a broken body read finds its code on a cause, as Node reports it', async () => {
  const socket = Object.assign(new Error(`other side closed ${content}`), {
    code: 'UND_ERR_SOCKET',
  })
  const nested = (depth: number) => {
    let error: Error = socket
    for (let index = 0; index < depth; index++)
      error = new TypeError('terminated', { cause: error })
    return error
  }
  for (const depth of [0, 1, 3]) {
    const { error } = await brokenBy(nested(depth))
    expect(error).toMatchObject({
      message: 'Connection lost before the reply was complete (UND_ERR_SOCKET)',
      code: 'UND_ERR_SOCKET',
    })
    expect(error && Object.hasOwn(error, 'cause')).toBe(false)
  }
  expect((await brokenBy(nested(4))).error?.code).toBeUndefined()
})

test('an abort and an oversized frame are not a lost connection', async () => {
  for (const aborted of [
    AbortSignal.abort().reason,
    Object.assign(new Error('stopped'), { name: 'AbortError' }),
    Object.assign(new Error('stopped', { cause: { code: 'ECONNRESET' } }), {
      name: 'AbortError',
    }),
  ]) {
    const { error } = await brokenBy(aborted)
    expect(error?.message).toBe('Could not read the response')
    expect(error?.code).toBeUndefined()
  }
  expect((await brokenBy(new SseFrameTooLargeError(10))).error).toBeInstanceOf(
    FallbackCreditResponseTooLargeError,
  )
  // Bun reports a read that waited too long this way; no one stopped it.
  expect(
    (
      await brokenBy(
        new DOMException('The operation timed out.', 'TimeoutError'),
      )
    ).error?.message,
  ).toBe('Connection lost before the reply was complete')
})

test('our own refusal in a reply from relay messages is not a lost connection', async () => {
  const read = (failure: Error) =>
    readError(
      protectFallbackCreditResponse(
        streamThenFailure(frame({ type: 'ping' }), failure),
        { requestHeaders: headers, relayMessages: true },
      ),
    )
  expect((await read(new Error('refused'))).error?.message).toBe(
    'Could not read the response',
  )
  expect(
    (await read(Object.assign(new Error('closed'), { code: 'ECONNRESET' })))
      .error?.message,
  ).toBe('Connection lost before the reply was complete (ECONNRESET)')
})

const reset = () => Object.assign(new Error('reset'), { code: 'ECONNRESET' })

test('a connection that breaks after message_stop ends the reply without losing any of it', async () => {
  const text = frame({ type: 'ping' }) + frame({ type: 'message_stop' })
  const read = (reply: string, failure: unknown = reset()) =>
    readError(
      protectFallbackCreditResponse(streamThenFailure(reply, failure), {
        requestHeaders: headers,
      }),
    )
  expect(await read(text)).toEqual({ text })
  expect(await read(text, new Error('no code'))).toEqual({ text })

  // Everything short of a whole message_stop event is still a cut reply.
  const mention = frame({
    type: 'content_block_delta',
    delta: { type: 'text_delta', text: '{"type":"message_stop"}' },
  })
  const failed = frame({ type: 'error', error: { type: 'api_error' } })
  for (const cut of [mention, failed]) {
    const { text, error } = await read(cut)
    expect(text).toBe(cut)
    expect(error?.code).toBe('ECONNRESET')
  }
  const unfinished = await read(text.slice(0, -1))
  expect(unfinished.text).toBe(frame({ type: 'ping' }))
  expect(unfinished.error?.code).toBe('ECONNRESET')

  // Stopping a reply stays a stop, also at its very end.
  expect(
    (await read(text, new DOMException('stopped', 'AbortError'))).error
      ?.message,
  ).toBe('Could not read the response')
})

test('a JSON reply is whole when its object is, although the connection breaks', async () => {
  const reply = JSON.stringify({ type: 'message', usage: { output_tokens: 3 } })
  const read = (text: string) =>
    readError(
      protectFallbackCreditResponse(
        new Response(streamThenFailure(text, reset()).body, {
          headers: { 'content-type': 'application/json' },
        }),
        { requestHeaders: headers, framing: 'http' },
      ),
    )
  expect(await read(reply)).toEqual({ text: reply })
  const cut = await read(reply.slice(0, -1))
  expect(cut.text).toBe('')
  expect(cut.error?.code).toBe('ECONNRESET')
})
