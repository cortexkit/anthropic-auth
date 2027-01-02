import { expect, test } from 'bun:test'
import { summarizeCacheTtl } from '../cache-diagnostics.ts'
import { extractBillingPromptId, hasValidRequestBodySignature } from '../cch.ts'
import {
  type MessageThreadInput,
  MessageThreadTracker,
  prepareMessageThreadRequest,
} from '../message-threads.ts'
import {
  requestCacheLifetimeMs,
  requestShortestCacheLifetimeMs,
} from '../session-cache-policy.ts'

type Body = Record<string, any>

const HOUR = 3_600_000
const FIVE_MINUTES = 300_000
const long = { type: 'ephemeral', ttl: '1h' }
const short = { type: 'ephemeral' }
const promptIds = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
]
const billing = (turn = 0) => ({
  type: 'text',
  text: `x-anthropic-billing-header: cc_version=2.1.0.abc; cc_entrypoint=cli; cch=00000; cc_prompt_id=${promptIds[turn]};`,
})
const instructions = { type: 'text', text: 'Stable instructions' }
const tool = { name: 'mcp_Read', input_schema: { type: 'object' } }
const user = (text: string, cache_control?: object) => ({
  role: 'user',
  content: [{ type: 'text', text, ...(cache_control && { cache_control }) }],
})
const answer = { role: 'assistant', content: [{ type: 'text', text: 'Yes' }] }

function body(turn = 0, changes: Body = {}): Body {
  return {
    model: 'claude-opus-5-5',
    messages: [
      user('one'),
      ...(turn ? [answer, user('two')] : []),
      ...(turn > 1 ? [answer, user('three')] : []),
    ],
    system: [billing(turn ? 1 : 0), instructions],
    tools: [tool],
    tool_choice: { type: 'auto' },
    metadata: { user_id: 'user' },
    max_tokens: 32_000,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high' },
    stream: true,
    ...changes,
  }
}

function request(
  account: string,
  wire: Body,
  extra: Partial<MessageThreadInput> = {},
) {
  return {
    session: 'session',
    account,
    credential: 'credential',
    headers: new Headers({ 'anthropic-beta': 'base' }),
    bodyText: JSON.stringify(wire),
    ...extra,
  }
}

function reply(id: string, content: Body[] = answer.content, cut = false) {
  const events: Body[] = [
    { type: 'message_start', message: { id, content } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    ...(cut ? [] : [{ type: 'message_stop' }]),
  ]
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

async function turn(
  tracker: MessageThreadTracker,
  account: string,
  wire: Body,
  id: string,
  extra: Partial<MessageThreadInput> = {},
) {
  const prepared = await prepareMessageThreadRequest(
    tracker,
    request(account, wire, extra),
  )
  await prepared.observe(reply(id)).text()
  return JSON.parse(prepared.bodyText) as Body
}

test('a follow-up sends the billing line and no other system block or tools', async () => {
  const tracker = new MessageThreadTracker()
  const created = await turn(tracker, 'shape', body(), 'msg_1')
  expect(created.system.slice(1)).toEqual([instructions])
  expect(created.tools).toEqual([tool])

  const next = body(1)
  const prepared = await prepareMessageThreadRequest(
    tracker,
    request('shape', next),
  )
  const sent = JSON.parse(prepared.bodyText)
  const { system: _system, tools: _tools, ...rest } = next
  // Every other field goes out as the host built it, tool choice included.
  expect(sent).toEqual({
    ...rest,
    messages: [user('two')],
    system: [{ type: 'text', text: expect.stringContaining('cc_prompt_id=') }],
    thread: { type: 'continue', previous_message_id: 'msg_1' },
    diagnostics: { previous_message_id: 'msg_1' },
  })
  // The billing line is this request's own, and signs the body as sent.
  expect(extractBillingPromptId(sent)).toBe(promptIds[1])
  expect(sent.system[0].text).not.toContain('cch=00000')
  expect(await hasValidRequestBodySignature(prepared.bodyText)).toBe(true)
})

test.each([
  ['a string', 'Stable instructions'],
  ['blocks without a billing line', [instructions]],
])('a follow-up drops a system prompt given as %s', async (_label, system) => {
  const tracker = new MessageThreadTracker()
  await turn(tracker, 'no-billing', body(0, { system }), 'msg_1')
  const sent = await turn(tracker, 'no-billing', body(1, { system }), 'msg_2')
  expect(sent.thread.type).toBe('continue')
  expect(sent).not.toHaveProperty('system')
  expect(sent).not.toHaveProperty('tools')
})

test.each([
  ['system prompt', { system: [billing(1), { type: 'text', text: 'Edited' }] }],
  [
    // A host block that carries the date or other per-turn facts.
    'block beside the billing line',
    { system: [billing(1), { type: 'text', text: 'Turn 3' }, instructions] },
  ],
  ['tool list', { tools: [{ ...tool, description: 'Edited' }] }],
  ['missing tool list', { tools: undefined }],
  ['tool choice', { tool_choice: { type: 'none' } }],
  ['missing tool choice', { tool_choice: undefined }],
  ['thinking', { thinking: { type: 'disabled' } }],
  ['model', { model: 'claude-sonnet-5' }],
] as [string, Body][])(
  'a changed %s after a follow-up starts a new thread with the full request',
  async (label, change) => {
    const account = `changed-${label}`
    const tracker = new MessageThreadTracker()
    await turn(tracker, account, body(), 'msg_1')
    const second = await turn(tracker, account, body(1), 'msg_2')
    expect(second.thread.type).toBe('continue')
    const full = body(2, change)
    const third = await turn(tracker, account, full, 'msg_3')
    expect(third.thread).toEqual({ type: 'create' })
    expect(third.messages).toEqual(full.messages)
    expect(third.system.slice(1)).toEqual(full.system.slice(1))
    expect(third.tools).toEqual(full.tools)
  },
)

test('unchanged turns stay on the thread after a follow-up', async () => {
  const tracker = new MessageThreadTracker()
  await turn(tracker, 'stable', body(), 'msg_1')
  const second = await prepareMessageThreadRequest(
    tracker,
    request('stable', body(1)),
  )
  expect(JSON.parse(second.bodyText).thread.type).toBe('continue')
  const response = second.observe(reply('msg_2'), true)
  expect(second.bodyText).toBe('')
  await response.text()
  const third = await turn(tracker, 'stable', body(2), 'msg_3')
  expect(third.thread).toEqual({
    type: 'continue',
    previous_message_id: 'msg_2',
  })
  expect(third.messages).toEqual([user('three')])
})

test('a cut follow-up is asked again with the full request', async () => {
  const tracker = new MessageThreadTracker()
  await turn(tracker, 'cut', body(), 'msg_1')
  const cut = await prepareMessageThreadRequest(
    tracker,
    request('cut', body(1)),
  )
  expect(JSON.parse(cut.bodyText).thread.type).toBe('continue')
  await cut.observe(reply('msg_2', answer.content, true), true).text()
  const again = await turn(tracker, 'cut', body(1), 'msg_3')
  expect(again.thread).toEqual({ type: 'create' })
  expect(again.system.slice(1)).toEqual([instructions])
  expect(again.tools).toEqual([tool])
})

test.each([
  ['system: Field required'],
  ['`tools` must be sent on every request of a thread'],
  ['tool_choice may only be specified while providing `tools`'],
  ['Requests which use tool_use or tool_result blocks must define tools'],
  ['unsupported request', 'thread_create_fields_missing'],
] as [string, string?][])(
  'a refused follow-up is resent in full, then without threads: %s %s',
  async (message, code) => {
    const account = `refused-${message}-${code}`
    const tracker = new MessageThreadTracker()
    await turn(tracker, account, body(), 'msg_1')
    const full = body(1)
    const input = request(account, full)
    const prepared = await prepareMessageThreadRequest(tracker, input)
    const refuse = (error: Body) =>
      Response.json(
        { type: 'error', error: { type: 'invalid_request_error', ...error } },
        { status: 400 },
      )
    const sends: Body[] = []
    const response = await prepared.recover(
      refuse({ message, ...(code && { details: { error_code: code } }) }),
      async (text) => {
        expect(await hasValidRequestBodySignature(text)).toBe(true)
        sends.push(JSON.parse(text))
        return sends.length === 1
          ? refuse({ message: 'thread: not supported' })
          : new Response('accepted')
      },
    )
    expect(await response.text()).toBe('accepted')
    expect(sends.map((sent) => sent.thread)).toEqual([
      { type: 'create' },
      undefined,
    ])
    for (const sent of sends) {
      expect(sent.messages).toEqual(full.messages)
      expect(sent.system.slice(1)).toEqual([instructions])
      expect(sent.tools).toEqual([tool])
      expect(sent.tool_choice).toEqual(full.tool_choice)
    }
  },
)

test('an unrelated refusal of a follow-up is not resent', async () => {
  const tracker = new MessageThreadTracker()
  await turn(tracker, 'unrelated', body(), 'msg_1')
  const prepared = await prepareMessageThreadRequest(
    tracker,
    request('unrelated', body(1)),
  )
  const refused = Response.json(
    {
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'messages.0.content.0.tool_use_id: unexpected value',
      },
    },
    { status: 400 },
  )
  expect(
    await prepared.recover(refused, async () => {
      throw new Error('unexpected resend')
    }),
  ).toBe(refused)
})

test('tool calls on a follow-up still match the declared tools', async () => {
  const tracker = new MessageThreadTracker()
  await turn(tracker, 'names', body(), 'msg_1')
  const call = { type: 'tool_use', id: 'toolu_1', input: { path: 'a' } }
  const second = await prepareMessageThreadRequest(
    tracker,
    request('names', body(1)),
  )
  expect(JSON.parse(second.bodyText)).not.toHaveProperty('tools')
  await second.observe(reply('msg_2', [{ ...call, name: 'mcp_Read' }])).text()
  const result = {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file' }],
  }
  const history = body(1)
  const third = await turn(
    tracker,
    'names',
    {
      ...history,
      messages: [
        ...history.messages,
        { role: 'assistant', content: [{ ...call, name: 'read' }] },
        result,
      ],
    },
    'msg_3',
  )
  expect(third.thread).toEqual({
    type: 'continue',
    previous_message_id: 'msg_2',
  })
  expect(third.messages).toEqual([result])
})

test('cache lifetimes of a follow-up still count the omitted markers', async () => {
  const tracker = new MessageThreadTracker()
  const marked = (turnIndex: number, control?: object) => {
    const wire = body(turnIndex, {
      system: [
        billing(turnIndex ? 1 : 0),
        { ...instructions, cache_control: long },
      ],
      tools: [{ ...tool, cache_control: long }],
    })
    wire.messages[wire.messages.length - 1] = user(
      turnIndex ? 'two' : 'one',
      control,
    )
    return wire
  }
  await turn(tracker, 'lifetimes', marked(0, short), 'msg_lifetimes')
  const prepared = await prepareMessageThreadRequest(
    tracker,
    request('lifetimes', marked(1, short)),
  )
  const sent = JSON.parse(prepared.bodyText)
  expect(sent.messages).toEqual([user('two', short)])
  expect(prepared.bodyText.match(/"cache_control"/g)).toHaveLength(1)
  expect(requestCacheLifetimeMs(prepared.bodyText)).toBe(HOUR)
  expect(requestShortestCacheLifetimeMs(prepared.bodyText)).toBe(FIVE_MINUTES)
  expect(summarizeCacheTtl(sent)).toBe('5m')

  // Without any marker of its own, a follow-up still reads the 1-hour prefix.
  await turn(tracker, 'lifetimes', marked(0), 'msg_unmarked')
  const unmarked = await prepareMessageThreadRequest(
    tracker,
    request('lifetimes', marked(1)),
  )
  expect(unmarked.bodyText).not.toContain('"cache_control"')
  expect(requestCacheLifetimeMs(unmarked.bodyText)).toBe(HOUR)
  expect(requestShortestCacheLifetimeMs(unmarked.bodyText)).toBe(HOUR)
  expect(summarizeCacheTtl(JSON.parse(unmarked.bodyText))).toBe('1h')
})

test.each([
  ['system marker in the first request', { system: short }],
  ['message marker in the first request', { first: short }],
  ['message marker in an earlier follow-up', { second: short }],
] as [string, { system?: object; first?: object; second?: object }][])(
  'a 1-hour marker never follows a 5-minute %s',
  (_label, markers) => {
    const tracker = new MessageThreadTracker()
    const answered = (messages: Body[]) => {
      const prepared = tracker.prepare({
        session: 'session',
        account: 'order',
        credential: 'credential',
        betas: ['base'],
        body: body(0, {
          system: [
            billing(),
            {
              ...instructions,
              ...(markers.system && { cache_control: markers.system }),
            },
          ],
          messages,
        }),
      })
      prepared.complete({
        messageId: `msg_${messages.length}`,
        stopped: true,
        stopReason: 'end_turn',
        reply: answer,
      })
      return prepared
    }
    answered([user('one', markers.first)])
    const second = answered([user('one'), answer, user('two', markers.second)])
    expect(second.decision.type).toBe('continue')
    const third = answered([
      user('one'),
      answer,
      user('two'),
      answer,
      user('three', long),
    ])
    expect(third.decision.type).toBe('create')
  },
)

test('a 1-hour marker after only 1-hour markers stays on the thread', async () => {
  const tracker = new MessageThreadTracker()
  const turns = [
    [user('one', long)],
    [user('one'), answer, user('two', long)],
    [user('one'), answer, user('two'), answer, user('three', long)],
  ]
  const types: string[] = []
  for (const [index, messages] of turns.entries()) {
    const sent = await turn(
      tracker,
      'long-only',
      body(0, { messages }),
      `msg_${index}`,
    )
    types.push(sent.thread.type)
  }
  expect(types).toEqual(['create', 'continue', 'continue'])
})
