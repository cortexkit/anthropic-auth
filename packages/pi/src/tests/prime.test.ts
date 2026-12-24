import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  __setLogTestSink,
  type AccountStorage,
  CLAUDE_SONNET_5_5_MODEL_ID,
  getLogLevel,
  PROMPT_CACHE_DEFAULT_TTL_MS,
  PrimeManager,
  primeAccountMarkerDir,
  primeMarkerPath,
  resolveNativePoolPaths,
  StickySessionRouter,
  sessionCacheActivity,
  setLogLevel,
  signRequestBody,
  startCatalogTrust,
  stickyRouteFamilyForModel,
  tokenFingerprint,
} from '@cortexkit/anthropic-auth-core'
import type { Provider } from '@earendil-works/pi-ai'
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  SessionManager,
} from '@earendil-works/pi-coding-agent'
import { catalogTrustFixture } from '../../../core/src/tests/catalog-trust-fixture.ts'
import cortexKitPiAnthropicAuth from '../index.ts'
import { closePiNativeRuntime, getPiNativeRuntime } from '../native.ts'
import { createPiNativeCommands } from '../native-commands.ts'
import {
  beginPiPrimaryTurn,
  endPiPrimaryTurn,
  getPiTrackedCacheKeepSessions,
  sendPiPrimeRequest,
  streamCortexKitAnthropic,
} from '../stream.ts'
import { saveNativePiFixture } from './native-fixture.ts'

const originalFetch = globalThis.fetch
const envKeys = [
  'PI_CODING_AGENT_DIR',
  'PI_ANTHROPIC_AUTH_FILE',
  'OPENCODE_ANTHROPIC_AUTH_STATE_FILE',
]
let previousEnv: Array<string | undefined>
let directory: string
let storagePath: string
let markerDir: string
let now: number
let sends: Array<{ headers: Headers; text: string }>
let polls: number
let quotaResponse: () => Promise<Response>
let messageResponse: (signal: AbortSignal) => Response
const intervals = new Set<ReturnType<typeof setInterval>>()
const timeouts = new Map<
  ReturnType<typeof setTimeout>,
  { callback: () => void; ms?: number }
>()
const schedule = ((_callback: () => void) => {
  const timer = { unref() {} } as ReturnType<typeof setInterval>
  intervals.add(timer)
  return timer
}) as typeof setInterval
const cancel = ((timer: ReturnType<typeof setInterval>) => {
  intervals.delete(timer)
}) as typeof clearInterval
const later = ((callback: () => void, ms?: number) => {
  const timer = { unref() {} } as ReturnType<typeof setTimeout>
  timeouts.set(timer, { callback, ms })
  return timer
}) as typeof setTimeout
const cancelLater = ((timer: ReturnType<typeof setTimeout>) => {
  timeouts.delete(timer)
}) as typeof clearTimeout

function quota(remaining = 100) {
  return {
    five_hour: {
      utilization: 100 - remaining,
      resets_at: new Date(now - 120_000).toISOString(),
    },
    seven_day: {
      utilization: 0,
      resets_at: new Date(now + 604_800_000).toISOString(),
    },
  }
}

beforeEach(async () => {
  previousEnv = envKeys.map((key) => process.env[key])
  directory = await mkdtemp(join(tmpdir(), 'pi-prime-'))
  storagePath = join(directory, 'accounts.json')
  markerDir = join(directory, 'markers')
  await mkdir(markerDir)
  process.env.PI_ANTHROPIC_AUTH_FILE = storagePath
  now = Date.now()
  sends = []
  polls = 0
  quotaResponse = async () => Response.json(quota())
  messageResponse = () =>
    Response.json({ usage: { input_tokens: 17, output_tokens: 1 } })
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request =
        input instanceof Request
          ? new Request(input, init)
          : new Request(String(input), init)
      if (request.url.includes('/api/oauth/usage')) {
        polls++
        return quotaResponse()
      }
      expect(request.url).toBe(
        'https://api.anthropic.com/v1/messages?beta=true',
      )
      expect(request.redirect).toBe('error')
      const bytes = Buffer.from(await request.arrayBuffer())
      const text = (
        request.headers.get('content-encoding') === 'gzip'
          ? gunzipSync(bytes)
          : bytes
      ).toString()
      sends.push({ headers: request.headers, text })
      if (JSON.parse(text).stream) {
        return new Response(
          [
            {
              type: 'message_start',
              message: {
                id: `msg_pi_lane_${sends.length}`,
                model: JSON.parse(text).model,
                diagnostics: null,
                usage: {
                  input_tokens: 1,
                  cache_read_input_tokens: 0,
                  cache_creation_input_tokens: 0,
                  cache_creation: {
                    ephemeral_5m_input_tokens: 0,
                    ephemeral_1h_input_tokens: 0,
                  },
                },
              },
            },
            { type: 'message_stop' },
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join(''),
          {
            headers: {
              'content-type': 'text/event-stream',
              'request-id': `req_lane_test_${sends.length}`,
            },
          },
        )
      }
      return messageResponse(request.signal)
    },
    { preconnect: originalFetch.preconnect },
  )
})

afterEach(async () => {
  await closePiNativeRuntime(storagePath)
  globalThis.fetch = originalFetch
  envKeys.forEach((key, index) => {
    const value = previousEnv[index]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  })
  intervals.clear()
  timeouts.clear()
  await rm(directory, { recursive: true, force: true })
})

async function fixture(enabled = true, extra: Partial<AccountStorage> = {}) {
  await saveNativePiFixture(
    {
      version: 1,
      accounts: [],
      prime: { enabled },
      quota: {
        enabled: true,
        mainQuota: {
          source: 'poll',
          checkedAt: now,
          five_hour: {
            usedPercent: 100,
            remainingPercent: 0,
            checkedAt: now,
            resetsAt: new Date(now - 120_000).toISOString(),
          },
        },
      },
      ...extra,
    },
    storagePath,
  )
  const native = getPiNativeRuntime(storagePath, {
    vaultPoll: { intervalMs: 0 },
    prime: {
      markerDir,
      now: () => now,
      setIntervalImpl: schedule,
      clearIntervalImpl: cancel,
      setTimeoutImpl: later,
      clearTimeoutImpl: cancelLater,
    },
  })
  await native.service()
  return native
}

test('Pi Prime enabled with a due account fires once through the signed model transport', async () => {
  const native = await fixture()
  const identity = (await native.view()).accounts.find(
    (row) => row.id === 'main',
  )?.accountIdentity
  const manager = native.prime!.manager
  const evidence = await manager.options.getAccountEvidence('main')
  expect(identity).toBeString()
  expect(evidence?.accountIdentity).toBe(identity)
  if (!evidence) throw new Error('Expected a bound Prime account')
  for (const changed of [
    { ...evidence, lineage: crypto.randomUUID() },
    { ...evidence, accountIdentity: crypto.randomUUID() },
  ]) {
    expect(await manager.options.sendPrime('main', changed)).toMatchObject({
      ok: false,
      reason: 'account-changed',
    })
  }
  expect(sends).toEqual([])
  await native.prime?.manager.tick()
  await native.prime?.manager.tick()
  expect(sends).toHaveLength(1)
  expect(polls).toBe(1)
  const sent = sends[0]!
  const body = JSON.parse(sent.text)
  expect(body).toMatchObject({
    model: 'claude-haiku-4-5',
    max_tokens: 1,
    messages: [{ role: 'user', content: '0' }],
  })
  expect(body.system).toContainEqual({
    type: 'text',
    text: 'Reply with 1 when you receive 0.',
  })
  expect(body.system[0].text).toContain('x-anthropic-billing-header:')
  expect(body.system[0].text).not.toContain('cch=00000')
  expect(await signRequestBody(sent.text)).toBe(sent.text)
  expect(body.stream).toBeUndefined()
  expect(body.cache_control).toBeUndefined()
  expect(body.metadata.user_id).toBeString()
  expect(sent.headers.get('authorization')).toBe(
    'Bearer sk-ant-oat01-main-access',
  )
  expect(sent.headers.get('x-api-key')).toBeNull()
  expect(sent.headers.get('x-claude-code-request-class')).toBe('auxiliary')
  expect(sent.headers.get('x-claude-1p-request-class')).toBe(
    'summary-extraction',
  )
  expect(await getPiTrackedCacheKeepSessions()).toEqual([])
  const status = await createPiNativeCommands(storagePath).readStatus(
    'prime',
    {},
  )
  expect(status).toContain('next prime')
  expect(status).toContain('primed')
  expect(status).toContain('1 prime')
  expect(
    (await native.view()).accounts.find((row) => row.id === 'main')?.prime,
  ).toMatchObject({ count: 1, inputTokens: 17, outputTokens: 1 })
  expect([...timeouts.values()].map((timer) => timer.ms)).toEqual([90_000])
})

test('Pi Prime waits until the model catalog is trusted again', async () => {
  const trust = await catalogTrustFixture(startCatalogTrust)
  try {
    const native = await fixture()
    await trust.publish('withdrawn')
    await native.prime?.manager.tick()
    expect(sends).toHaveLength(0)
    // Prime checks quota at most every five minutes.
    now += 5 * 60_000
    await trust.publish('verified')
    await native.prime?.manager.tick()
    expect(sends).toHaveLength(1)
  } finally {
    await trust.dispose()
  }
})

test('stopping Pi Prime aborts a stalled success body without resending', async () => {
  const native = await fixture()
  const prime = native.prime!
  const { manager } = prime
  const evidence = (await manager.options.getAccountEvidence('main'))!
  const reachedBody = Promise.withResolvers<AbortSignal>()
  const releaseBody = Promise.withResolvers<void>()
  let pull: Promise<void> | undefined
  messageResponse = (signal) => {
    let cancelled = false
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode('{"usage":{"input_tokens":1}}'),
            )
          },
          pull(controller) {
            reachedBody.resolve(signal)
            pull = releaseBody.promise.then(() => {
              if (!cancelled) controller.close()
            })
            return pull
          },
          cancel() {
            cancelled = true
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { 'content-type': 'application/json' } },
    )
  }
  const outcome = manager.options.sendPrime('main', evidence)
  const settled = Promise.allSettled([outcome])
  try {
    const signal = await Promise.race([reachedBody.promise, settled])
    if (!(signal instanceof AbortSignal)) throw new Error('Body was not read')
    expect(signal.aborted).toBe(false)
    prime.stop()
    expect(signal.aborted).toBe(true)
    releaseBody.resolve()
    expect(await outcome).toMatchObject({
      ok: false,
      dispatched: true,
    })
    expect(sends).toHaveLength(1)
  } finally {
    prime.stop()
    releaseBody.resolve()
    await settled
    await pull
  }
})

for (const changed of [false, true]) {
  test(`Pi Prime checks the lineage on direct 401 retry (${changed ? 'changed' : 'same'})`, async () => {
    const native = await fixture()
    const manager = native.prime!.manager
    const runtime = await native.service()
    const evidence = (await manager.options.getAccountEvidence('main'))!
    messageResponse = () =>
      sends.length === 1
        ? new Response('unauthorized', { status: 401 })
        : Response.json({ usage: { input_tokens: 1, output_tokens: 1 } })
    const getLineage = runtime.getOrCreateAuthLineage.bind(runtime)
    let rotatedSubject: unknown
    const lineage = spyOn(runtime, 'getOrCreateAuthLineage').mockImplementation(
      (...args) =>
        changed && args[1] === rotatedSubject
          ? Promise.resolve('different-auth-lineage')
          : getLineage(...args),
    )
    const retry = spyOn(native, 'retry').mockImplementation(
      async (_id, rejected) => {
        if (rejected.source !== 'local') throw new Error('Expected local OAuth')
        const subject = { ...rejected.admission.subject }
        rotatedSubject = subject
        return {
          ...rejected,
          admission: {
            ...rejected.admission,
            subject,
            access: 'sk-ant-oat01-rotated-access',
          },
        }
      },
    )
    try {
      const result = await manager.options.sendPrime('main', evidence)
      expect(retry).toHaveBeenCalledTimes(1)
      expect(sends.map(({ headers }) => headers.get('authorization'))).toEqual([
        'Bearer sk-ant-oat01-main-access',
        ...(!changed ? ['Bearer sk-ant-oat01-rotated-access'] : []),
      ])
      expect(result).toMatchObject(
        changed
          ? { ok: false, reason: 'account-changed', dispatched: true }
          : { ok: true },
      )
    } finally {
      retry.mockRestore()
      lineage.mockRestore()
    }
  })
}

test('Pi Prime sends when authorization fills the UUID absent from the checked view', async () => {
  const native = await fixture()
  const manager = native.prime!.manager
  const evidence = (await manager.options.getAccountEvidence('main'))!
  const read = native.view.bind(native)
  let hidIdentity = false
  const view = spyOn(native, 'view').mockImplementation(async (...args) => {
    const snapshot = await read(...args)
    if (!args[1] || hidIdentity) return snapshot
    hidIdentity = true
    return {
      ...snapshot,
      accounts: snapshot.accounts.map((row) =>
        row.id === 'main' ? { ...row, accountIdentity: undefined } : row,
      ),
    }
  })
  try {
    expect(
      await manager.options.sendPrime('main', { lineage: evidence.lineage }),
    ).toMatchObject({ ok: true })
    expect(hidIdentity).toBe(true)
    expect(sends).toHaveLength(1)
    expect(JSON.parse(sends[0]!.text).metadata.user_id).toBeString()
  } finally {
    view.mockRestore()
  }
})

test('Pi Prime uses direct dispatch even with a configured relay', async () => {
  const native = await fixture()
  const runtime = await native.service()
  const relay = spyOn(runtime, 'getRelayConfig').mockResolvedValue({
    enabled: true,
    url: 'https://relay.invalid',
    token: 'test-relay-token',
    transport: 'http',
    fallbackToDirect: true,
  })
  const fetch = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = Object.assign(
    (...[input, init]: Parameters<typeof fetch>) => {
      urls.push(input instanceof Request ? input.url : String(input))
      return fetch(input, init)
    },
    { preconnect: fetch.preconnect },
  )
  try {
    await native.prime!.manager.tick()
    expect(relay).toHaveBeenCalled()
    expect(urls.some((url) => url.startsWith('https://relay.invalid'))).toBe(
      false,
    )
    expect(sends).toHaveLength(1)
  } finally {
    globalThis.fetch = fetch
    relay.mockRestore()
  }
})

test('Pi /claude queues lane start only for the registered Anthropic provider and API', async () => {
  await fixture(false)
  const transcript = SessionManager.create(
    directory,
    join(directory, 'transcripts'),
  )
  const { invoke, model, queued } = await laneStartCommand(transcript)

  const queuedNotice = 'Claude lane start queued in this session.'
  const approved = await invoke(model)
  expect(approved).toContain(queuedNotice)
  expect(queued).toHaveLength(1)

  const unsupported: (typeof model)[] = [
    { ...model, api: 'anthropic-messages' },
    { ...model, provider: 'openai' },
  ]
  for (const candidate of unsupported) {
    const refusal = await invoke(candidate)
    expect(refusal).toBeTruthy()
    expect(refusal).not.toContain(queuedNotice)
    expect(queued).toHaveLength(1)
  }
})

test.each(['string', 'single-block'] as const)(
  'Pi /claude queues lane start as a visible turn that warms the session cache (%s)',
  (shape) => runLaneStart(shape),
)

test('Pi answers a lane delivery with other content as a normal turn', () =>
  runLaneStart('mixed'))

test('Pi lane stays out of the thread and predecessor when a human prompt arrives during routing', () =>
  runLaneStart('single-block', true))

async function laneStartCommand(transcript: SessionManager) {
  let anthropic: Provider | undefined
  const commands = new Map<
    string,
    Parameters<ExtensionAPI['registerCommand']>[1]
  >()
  const queued: Parameters<ExtensionAPI['sendUserMessage']>[] = []
  const handlers = new Map<
    string,
    (event: unknown, context: unknown) => Promise<void>
  >()
  await cortexKitPiAnthropicAuth({
    on: (
      name: string,
      handler: (event: unknown, context: unknown) => Promise<void>,
    ) => handlers.set(name, handler),
    registerProvider(provider: Provider) {
      if (provider.id === 'anthropic') anthropic = provider
    },
    registerCommand: (
      name: string,
      definition: Parameters<ExtensionAPI['registerCommand']>[1],
    ) => commands.set(name, definition),
    sendUserMessage: (...args: Parameters<ExtensionAPI['sendUserMessage']>) => {
      queued.push(args)
    },
  } as unknown as ExtensionAPI)
  const model = anthropic
    ?.getModels()
    .find((candidate) => candidate.id === CLAUDE_SONNET_5_5_MODEL_ID)
  if (!model) throw new Error('Pi did not register the Anthropic model')
  async function invoke(model?: ExtensionCommandContext['model']) {
    const notices: string[] = []
    let picked = false
    await commands.get('claude')?.handler('', {
      model,
      hasUI: true,
      sessionManager: transcript,
      ui: {
        notify: (text: string) => notices.push(text),
        async select(title: string, choices: string[]) {
          if (picked) return undefined
          if (title === 'Claude')
            return choices.find((choice) => choice.startsWith('Extras'))
          picked = true
          return choices.find((choice) => choice === 'Fire lane start')
        },
      },
    } as unknown as ExtensionCommandContext)
    return notices.join('\n')
  }
  return { invoke, model, queued, handlers }
}

async function runLaneStart(
  shape: 'string' | 'single-block' | 'mixed',
  interleaveHumanPrompt = false,
) {
  const native = await fixture(false, {
    routing: { mode: 'sticky-balanced' },
    accounts: [
      {
        id: 'fallback',
        type: 'oauth',
        access: 'sk-ant-oat01-fallback-access',
        refresh: 'fallback-refresh',
        expires: now + 3_600_000,
      },
    ],
  })
  const modelId = CLAUDE_SONNET_5_5_MODEL_ID
  const transcript = SessionManager.create(
    directory,
    join(directory, 'transcripts'),
  )
  const sessionId = transcript.getSessionId()
  const router = new StickySessionRouter({ path: await native.routingPath() })
  expect(
    await router.resolve({
      sessionId,
      modelId,
      family: stickyRouteFamilyForModel(modelId),
      affinityModelId: modelId,
      candidates: [
        { accountId: 'fallback', order: 1, quota: { kind: 'unknown' } },
      ],
      retainAccountIds: new Set(['fallback']),
      inputBytes: 1,
      storage: (await native.view()).policyStorage,
    }),
  ).toMatchObject({ accountId: 'fallback' })
  await router.drain()
  const { invoke, model, queued, handlers } = await laneStartCommand(transcript)

  const refusal = await invoke()
  expect(refusal).toBeTruthy()
  expect(refusal).not.toContain('Claude lane start queued in this session.')
  expect(queued).toHaveLength(0)
  expect(sends).toHaveLength(0)

  const notice = await invoke(model)
  const marker = '[lane start] — automated cache warm; no response needed.'
  expect(queued).toEqual([
    [
      expect.stringMatching(
        /^\[lane start\].*\n\[cortexkit lane start: [\da-f-]+\]$/,
      ),
      { deliverAs: 'followUp' },
    ],
  ])
  expect(sends).toHaveLength(0)
  expect(notice).toContain('Claude lane start queued in this session.')

  const first = {
    role: 'user',
    content: 'Earlier session prompt',
    timestamp: now,
  } as const
  const extra =
    shape === 'mixed' ? [{ type: 'text' as const, text: 'Other content' }] : []
  const raw = queued[0]![0] as string
  const lane = {
    role: 'user',
    content: shape === 'string' ? raw : [...extra, { type: 'text', text: raw }],
    timestamp: now + 2,
  } satisfies Parameters<typeof streamCortexKitAnthropic>[1]['messages'][number]
  const typed = { role: 'user', content: marker, timestamp: now + 1 } as const
  const next = {
    role: 'user',
    content: 'Now answer my question',
    timestamp: now + 3,
  } as const
  async function runTurn(
    messages: Parameters<typeof streamCortexKitAnthropic>[1]['messages'],
    newUser = messages.at(-1) ?? null,
    canThread = false,
  ) {
    if (newUser?.role === 'user') {
      await handlers.get('message_start')?.(
        { message: newUser },
        { sessionManager: transcript },
      )
      transcript.appendMessage(newUser)
    }
    const result = await streamCortexKitAnthropic(
      model,
      { messages: structuredClone(messages) },
      {
        sessionId,
        maxTokens: 123,
        ...(canThread && {
          onPayload: () => {},
          onResponse: () => {},
          onProviderStreamEvent: () => {},
        }),
      },
      undefined,
      undefined,
      'agent-loop',
    ).result()
    expect(result.stopReason).toBe('stop')
  }
  const records: string[] = []
  const level = getLogLevel()
  setLogLevel('debug')
  __setLogTestSink(({ message }) => records.push(message))
  beginPiPrimaryTurn(storagePath, sessionId)
  try {
    await runTurn([first, typed])
    const human = JSON.parse(sends[0]!.text)
    expect(human.max_tokens).toBe(123)
    expect(human.thinking).toBeDefined()
    expect(human.system[0].text).toContain('cc_prompt_index=2;')

    if (interleaveHumanPrompt) {
      const routingKey = Symbol.for('cortexkit.routing')
      const globals = globalThis as Record<symbol, unknown>
      const previousRouting = globals[routingKey]
      let prompts = 0
      globals[routingKey] = () => ({
        accountFor: async () => {
          prompts++
          await handlers.get('message_start')?.(
            { message: next },
            { sessionManager: transcript },
          )
        },
      })
      try {
        await runTurn([first, typed, lane], lane, true)
        expect(prompts).toBe(1)
      } finally {
        if (previousRouting === undefined) delete globals[routingKey]
        else globals[routingKey] = previousRouting
      }
    } else {
      await runTurn([first, typed, lane], lane, true)
    }
    expect(sends).toHaveLength(2)
    const sent = sends[1]!
    expect(sent.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-fallback-access',
    )
    const body = JSON.parse(sent.text)
    expect(body.model).toBe(modelId)
    expect(body.messages).toHaveLength(3)
    expect(body.messages[0]).toMatchObject({
      role: 'user',
      content: first.content,
    })
    expect(body.messages[1]).toMatchObject({
      role: 'user',
      content: marker,
    })
    expect(body.messages[2]).toMatchObject({
      role: 'user',
      content: [
        ...extra,
        { type: 'text', text: marker, cache_control: { type: 'ephemeral' } },
      ],
    })
    // Pi appends the live message after message_start and clones it for the provider.
    const persisted = await readFile(transcript.getSessionFile()!, 'utf8')
    expect(persisted).not.toContain('cortexkit lane start:')
    expect(
      JSON.parse(persisted.trimEnd().split('\n').at(-1)!).message.content,
    ).toEqual(
      shape === 'string' ? marker : [...extra, { type: 'text', text: marker }],
    )
    expect(sent.text).not.toContain('cortexkit lane start:')
    // A lane start whose message carries other content is answered as a normal turn.
    if (shape === 'mixed') {
      expect(body.max_tokens).toBe(123)
      expect(body.thinking).toEqual(human.thinking)
      expect(body.system[0].text).toMatch(/cc_prompt_id=[\da-f-]{36};/)
      expect(body.system[0].text).toContain('cc_prev_req=req_lane_test_1;')
      expect(body.system[0].text).toContain('cc_prompt_index=3;')
    } else {
      expect(body.max_tokens).toBe(1)
      expect(body.thread).toBeUndefined()
      expect(body.system[0].text).not.toMatch(/cc_(?:prompt_id|prev_req)=/)
      expect(body.thinking).toBeUndefined()
    }
    expect(await signRequestBody(sent.text)).toBe(sent.text)
    expect(sessionCacheActivity.ttlMs(sessionId)).toBe(
      PROMPT_CACHE_DEFAULT_TTL_MS,
    )
    if (shape === 'mixed') return

    if (interleaveHumanPrompt) {
      // The routing callback already delivered this prompt's message_start.
      await runTurn([first, typed, lane, next], null)
      expect(sends).toHaveLength(3)
      const following = JSON.parse(sends[2]!.text)
      expect(following.diagnostics.previous_message_id).toBe('msg_pi_lane_1')
      expect(following.system[0].text).toContain('cc_prev_req=req_lane_test_1;')
      return
    }

    await runTurn([
      first,
      typed,
      lane,
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tool_lane', name: 'read', arguments: {} },
        ],
      } as Parameters<typeof streamCortexKitAnthropic>[1]['messages'][number],
      {
        role: 'toolResult',
        toolCallId: 'tool_lane',
        toolName: 'read',
        content: [{ type: 'text', text: 'Tool reply' }],
        isError: false,
        timestamp: now + 3,
      },
    ])
    const toolStep = JSON.parse(sends[2]!.text)
    expect(toolStep.diagnostics.previous_message_id).toBe('msg_pi_lane_1')
    expect(toolStep.max_tokens).toBe(123)
    expect(toolStep.thinking).toBeDefined()
    expect(toolStep.system[0].text).not.toMatch(/cc_(?:prompt_id|prev_req)=/)

    await runTurn([first, typed, lane, next])
    expect(sends).toHaveLength(4)
    const following = JSON.parse(sends[3]!.text)
    expect(following.diagnostics.previous_message_id).toBe('msg_pi_lane_1')
    expect(following.max_tokens).toBe(123)
    expect(following.thinking).toBeDefined()
    expect(following.messages[0]).toEqual(body.messages[0])
    expect(following.messages[2]).toMatchObject({
      role: 'user',
      content: marker,
    })
    expect(following.system[0].text).toContain('cc_prev_req=req_lane_test_1;')
    expect(following.system[0].text).toContain('cc_prompt_index=3;')
    expect(
      records
        .filter((message) => message.startsWith('MC-CACHE-DIAG '))
        .map((message) => JSON.parse(message.slice('MC-CACHE-DIAG '.length)))
        .find((record) => record.message_id === 'msg_pi_lane_2'),
    ).toMatchObject({ source: 'start', synthetic: true })
  } finally {
    endPiPrimaryTurn(storagePath, sessionId, true)
    __setLogTestSink(null)
    setLogLevel(level)
    sessionCacheActivity.forget(sessionId)
  }
  expect((await native.view()).policyStorage.prime?.enabled).toBe(false)
}

test('Pi Prime disabled never polls or sends, and the menu enables it live', async () => {
  const native = await fixture(false)
  await native.prime?.manager.tick()
  expect(sends).toHaveLength(0)
  expect(polls).toBe(0)
  expect(await readdir(markerDir, { recursive: true })).toEqual([])
  await createPiNativeCommands(storagePath).dispatch(
    { action: 'prime-on', values: {} },
    {},
  )
  await native.prime?.manager.tick()
  expect(sends).toHaveLength(1)
})

test('Pi Prime toggling off during the fresh quota check aborts before claim or send', async () => {
  const native = await fixture()
  let entered!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  quotaResponse = async () => {
    entered()
    await gate
    return Response.json(quota())
  }
  const tick = native.prime!.manager.tick()
  try {
    await started
    await createPiNativeCommands(storagePath).dispatch(
      { action: 'prime-off', values: {} },
      {},
    )
  } finally {
    release()
    await tick
  }
  expect(sends).toHaveLength(0)
  expect(await readdir(markerDir, { recursive: true })).toEqual([])
})

test('Pi Prime toggling off during model authorization aborts before physical send', async () => {
  const native = await fixture()
  let entered!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const authorize = native.authorize.bind(native)
  const spy = spyOn(native, 'authorize').mockImplementation(async (...args) => {
    const admitted = await authorize(...args)
    entered()
    await gate
    return admitted
  })
  const tick = native.prime!.manager.tick()
  try {
    await started
    await createPiNativeCommands(storagePath).dispatch(
      { action: 'prime-off', values: {} },
      {},
    )
  } finally {
    release()
    await tick
    spy.mockRestore()
  }
  expect(sends).toHaveLength(0)
})

test('Pi Prime fresh quota below the killswitch floor does not claim or fire', async () => {
  const native = await fixture(true, {
    killswitch: { enabled: true, main: { five_hour: 10 } },
  })
  quotaResponse = async () => Response.json(quota(5))
  await native.prime?.manager.tick()
  expect(polls).toBe(1)
  expect(sends).toHaveLength(0)
  expect(await readdir(markerDir, { recursive: true })).toEqual([])
})

test('Pi Prime and an OC2-style manager sharing account storage claim only one send', async () => {
  const native = await fixture()
  const runtime = await native.service()
  const paths = await resolveNativePoolPaths(storagePath)
  let oc2Sends = 0
  const getAccountEvidence = native.prime!.manager.options.getAccountEvidence
  const oc2 = new PrimeManager({
    storagePath: paths.legacyConfig,
    markerDir,
    now: () => now,
    loadStorage: async () => (await runtime.read()).policyStorage,
    getAccountEvidence,
    refreshQuota: async () => ({
      quota: await runtime.fetchQuota('main'),
      fresh: true,
    }),
    sendPrime: async () => {
      oc2Sends++
      return {
        ok: true,
        status: 200,
        ms: 1,
        usage: { inputTokens: 17, outputTokens: 1 },
      }
    },
    recordSuccess: async () => ({
      count: 1,
      inputTokens: 17,
      outputTokens: 1,
      since: now,
    }),
  })
  try {
    await Promise.all([native.prime!.manager.tick(), oc2.tick()])
    expect(sends.length + oc2Sends).toBe(1)
    const accountDir = primeAccountMarkerDir(
      markerDir,
      paths.legacyConfig,
      tokenFingerprint((await getAccountEvidence('main'))!.lineage),
    )
    const marker = primeMarkerPath(accountDir, 'main', now - 120_000)
    expect(await Bun.file(marker).exists()).toBe(true)
  } finally {
    oc2.stop()
  }
})

test('Pi Prime owns one interval per storage and runtime close stops its timers', async () => {
  const native = await fixture()
  expect(getPiNativeRuntime(storagePath)).toBe(native)
  expect(intervals.size).toBe(1)
  await native.prime?.manager.tick()
  expect(timeouts.size).toBe(1)
  await closePiNativeRuntime(storagePath)
  expect(intervals.size).toBe(0)
  expect(timeouts.size).toBe(0)
  expect(native.prime?.manager.isStopped()).toBe(true)
  await native.prime?.manager.tick()
  expect(sends).toHaveLength(1)
})

test('Pi Prime stops on the extension session_shutdown event', async () => {
  const native = await fixture()
  const handlers = new Map<string, unknown>()
  await cortexKitPiAnthropicAuth({
    on: (name: string, callback: unknown) => {
      handlers.set(name, callback)
    },
    registerCommand() {},
    registerProvider() {},
  } as unknown as ExtensionAPI)
  const shutdown = handlers.get('session_shutdown') as (
    event: unknown,
    context: unknown,
  ) => Promise<void>
  await shutdown(
    {},
    { sessionManager: { getSessionId: () => 'prime-shutdown' } },
  )
  expect(native.prime?.manager.isStopped()).toBe(true)
  expect(intervals.size).toBe(0)
  await native.prime?.manager.tick()
  expect(sends).toHaveLength(0)
})

test('Pi Prime refuses host authority drift before touching the native service', async () => {
  const native = await fixture()
  const service = spyOn(native, 'service')
  process.env.CORTEXKIT_VAULT_HOST = 'thalamus'
  try {
    await expect(
      sendPiPrimeRequest({
        native,
        storagePath,
        accountId: 'main',
        signal: new AbortController().signal,
        checkAccount: async () => {},
        beforeSend: async () => {},
        onServed: () => {},
      }),
    ).rejects.toMatchObject({ code: 'route-unavailable' })
    expect(service).not.toHaveBeenCalled()
    expect(sends).toHaveLength(0)
  } finally {
    service.mockRestore()
    delete process.env.CORTEXKIT_VAULT_HOST
  }
})

for (const [boundary, target] of [
  ['direct preparation', 1],
  ['gzip preparation', 2],
] as const) {
  test(`Pi Prime refuses host authority drift during awaited ${boundary}`, async () => {
    const native = await fixture()
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>()
    let admissions = 0
    const pending = sendPiPrimeRequest({
      native,
      storagePath,
      accountId: 'main',
      signal: new AbortController().signal,
      checkAccount: async () => {},
      beforeSend: async () => {
        if (++admissions === target) {
          entered.resolve()
          await release.promise
        }
      },
      onServed: () => {},
    })
    const settled = Promise.allSettled([pending])
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('Prime completed before its physical-send barrier')
        }),
      ])
      process.env.CORTEXKIT_VAULT_HOST = 'thalamus'
      release.resolve()
      await expect(pending).rejects.toBeInstanceOf(Error)
      expect(sends).toHaveLength(0)
    } finally {
      release.resolve()
      await settled
      delete process.env.CORTEXKIT_VAULT_HOST
    }
  })
}
