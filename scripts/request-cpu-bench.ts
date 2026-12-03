// From the repository root, build Core: bun run --cwd packages/core build
// Measure CPU and collect a profile: REQBENCH_SESSIONS=7 bun scripts/request-cpu-bench.ts
// Count SSE parses and splits: REQBENCH_COUNT=1 bun scripts/request-cpu-bench.ts
// REQBENCH_SESSIONS defaults to 3. Count mode uses a separate two-turn session.
// The benchmark uses synthetic requests and replies in process. It makes no network calls.

import * as jsc from 'bun:jsc'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { SourceMap } from 'node:module'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import type { OpenCode2HookContext } from '@cortexkit/common-auth/opencode2'
import type { Plugin } from '@opencode/plugin'
import type { SessionHooks } from '@opencode/plugin/promise/session'
import type { NativeAnthropicSource } from '../packages/opencode/src/v2/adapter'
import type { NativeSourceProvenance } from '../packages/opencode/src/v2/source'

const model = 'claude-opus-5-5'
const url = 'https://api.anthropic.com/v1/messages'
const bearer = 'fixture-token-not-a-credential'
const account = 'fixture-account'
const credential = 'fixture-credential-row'
const turns = 21
const sessions = Number(process.env.REQBENCH_SESSIONS ?? 3)
const countMode = process.env.REQBENCH_COUNT === '1'
assert(
  Number.isSafeInteger(sessions) && sessions > 0,
  'REQBENCH_SESSIONS must be a positive integer',
)
const warmup = 3
const toolName = 'read'
const signature = 'CAIS5AMKvalid'
const cache = { type: 'ephemeral', ttl: '1h' }
const encoder = new TextEncoder()
const root = resolve(import.meta.dir, '..')

// Name the measured tree by its commit so results from different checkouts are not confused.
function checkedOutCommit(): string {
  const result = Bun.spawnSync(['git', 'rev-parse', '--short=12', 'HEAD'], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const commit = result.success ? result.stdout.toString().trim() : ''
  return commit || 'unknown'
}

type Block = { type: string; [key: string]: unknown }
type Message = { role: 'assistant' | 'user'; content: Block[] }

const text = (value: string): Block => ({ type: 'text', text: value })
const msgId = (turn: number) => `msg_bench_${turn}`
const reqId = (turn: number) => `req_bench_${turn}`
const toolId = (turn: number) => `toolu_reply_${turn}`
const tools = Array.from({ length: 40 }, (_, index) => ({
  name: index === 0 ? toolName : `inspect_module_${index}`,
  description: 'Inspect a project file and return the selected lines.',
  input_schema: {
    type: 'object',
    properties: { path: { type: 'string' }, line: { type: 'integer' } },
    required: ['path'],
  },
  ...(index === 39 && { cache_control: cache }),
}))

function historyFixture(): Message[] {
  const history: Message[] = [
    { role: 'user', content: [text('Inspect the synthetic repository.')] },
    {
      role: 'assistant',
      content: [text('I will inspect each module and record its behavior.')],
    },
    { role: 'user', content: [text('Check exported functions.')] },
  ]
  // Code-like results give about 1 MB of JSON; the token estimate uses four bytes per token.
  for (let index = 0; index < 148; index++) {
    const path = `src/module-${index}.ts`
    const id = `toolu_history_${index}`
    const content = Array.from(
      { length: 104 },
      (_, line) =>
        `export function map${index}_${line}(value) { return [value, ${index * 104 + line}]; }\n`,
    ).join('')
    history.push(
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id, name: toolName, input: { path } }],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: id, content: [text(content)] },
        ],
      },
    )
  }
  const last = history.at(-1)?.content[0]
  assert(last)
  last.cache_control = cache
  return history
}

function replyFixture(turn: number): Response {
  const frames: Block[] = []
  const add = (type: string, fields = {}) => frames.push({ type, ...fields })
  add('message_start', {
    message: {
      id: msgId(turn),
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 128,
        cache_read_input_tokens: 256_872,
        output_tokens: 0,
      },
    },
  })
  add('content_block_start', {
    index: 0,
    content_block: { type: 'thinking', thinking: '', signature: '' },
  })
  for (let i = 0; i < 990; i++) {
    add('content_block_delta', {
      index: 0,
      delta: { type: 'thinking_delta', thinking: i % 2 ? ' trace' : ' Read' },
    })
  }
  add('content_block_delta', {
    index: 0,
    delta: { type: 'signature_delta', signature },
  })
  add('content_block_stop', { index: 0 })
  add('content_block_start', { index: 1, content_block: text('') })
  for (let i = 0; i < 998; i++) {
    add('content_block_delta', {
      index: 1,
      delta: { type: 'text_delta', text: i % 2 ? ' module' : ' Next' },
    })
  }
  add('content_block_stop', { index: 1 })
  add('content_block_start', {
    index: 2,
    content_block: {
      type: 'tool_use',
      id: toolId(turn),
      name: 'mcp_Read',
      input: {},
    },
  })
  add('content_block_delta', {
    index: 2,
    delta: {
      type: 'input_json_delta',
      partial_json: `{"path":"src/next-${turn}.ts"}`,
    },
  })
  add('content_block_stop', { index: 2 })
  add('message_delta', {
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 2000 },
  })
  add('message_stop')
  const bytes = encoder.encode(
    frames
      .map(
        (frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`,
      )
      .join(''),
  )
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += 4093) {
          controller.enqueue(bytes.subarray(offset, offset + 4093))
        }
        controller.close()
      },
    }),
    {
      headers: {
        'content-type': 'text/event-stream',
        'request-id': reqId(turn),
      },
    },
  )
}

function replay(reply: string): Block[] {
  const blocks: Block[] = []
  for (const line of reply.split('\n')) {
    if (!line.startsWith('data: ')) continue
    const frame = JSON.parse(line.slice(6)) as {
      type: string
      index: number
      content_block: Block
      delta: Block
    }
    if (frame.type === 'content_block_start')
      blocks[frame.index] = frame.content_block
    if (frame.type !== 'content_block_delta') continue
    const block = blocks[frame.index]
    assert(block, 'SSE delta has no start block')
    const { delta } = frame
    if (delta.type === 'text_delta') block.text = `${block.text}${delta.text}`
    if (delta.type === 'thinking_delta')
      block.thinking = `${block.thinking}${delta.thinking}`
    if (delta.type === 'signature_delta') block.signature = delta.signature
    if (delta.type === 'input_json_delta')
      block.input = JSON.parse(String(delta.partial_json))
  }
  assert.equal(
    blocks[2]?.name,
    toolName,
    'OAuth tool-name reversal did not run',
  )
  assert.match(reply, /event: message_stop/)
  return blocks
}

class Hooks {
  private readonly callbacks = new Map<
    keyof SessionHooks,
    Set<(draft: unknown) => unknown>
  >()

  readonly hook: Plugin.Context['session']['hook'] = async (name, callback) => {
    const callbacks = this.callbacks.get(name) ?? new Set()
    this.callbacks.set(name, callbacks)
    const invoke = (draft: unknown) =>
      callback(draft as SessionHooks[typeof name])
    callbacks.add(invoke)
    return {
      dispose: async () => {
        callbacks.delete(invoke)
      },
    }
  }

  async run<Name extends keyof SessionHooks>(
    name: Name,
    draft: SessionHooks[Name],
  ) {
    const callbacks = this.callbacks.get(name)
    assert(callbacks?.size, `No ${String(name)} hook`)
    for (const callback of callbacks) await callback(draft)
  }
}

type Sampling = {
  interval: number
  traces: {
    frames: { name: string; sourceURL?: string; line: number; column: number }[]
  }[]
}

function takeSamples(): Sampling {
  const drain: unknown = Reflect.get(jsc, 'samplingProfilerStackTraces')
  assert(
    typeof drain === 'function',
    'This Bun build does not expose JSC sampling traces',
  )
  return drain() as Sampling
}

async function coreSourceMap(outdir: string) {
  const coreDir = join(root, 'packages/core')
  const dist = join(coreDir, 'dist')
  // Match packages/core/scripts/build.ts without overwriting its output.
  // Its externals are exactly the core package's runtime dependencies.
  const corePackage = (await Bun.file(
    join(coreDir, 'package.json'),
  ).json()) as { dependencies: Record<string, string> }
  const result = await Bun.build({
    entrypoints: [join(coreDir, 'src/index.ts')],
    outdir,
    naming: 'index.js',
    target: 'node',
    format: 'esm',
    sourcemap: 'external',
    external: Object.keys(corePackage.dependencies),
  })
  const map = result.outputs.find((asset) => asset.kind === 'sourcemap')
  const bundle = result.outputs.find((asset) => asset.kind === 'entry-point')
  assert(map && bundle, 'Core source-map build did not emit both outputs')
  const code = (value: string) =>
    value.replace(/^\/\/ .*?\.(?:ts|js)$|^\/\/# debugId=.*$/gm, '').trimEnd()
  assert.equal(
    createHash('sha256')
      .update(code(await bundle.text()))
      .digest('hex'),
    createHash('sha256')
      .update(code(await Bun.file(join(dist, 'index.js')).text()))
      .digest('hex'),
    'Core build and source map do not match; rebuild Core with this Bun version',
  )
  return new SourceMap(await map.json())
}

class Profile {
  private readonly sites = new Map<
    string,
    { count: number; lines: Map<number, number> }
  >()
  private samples = 0

  constructor(
    private readonly coreMap: SourceMap,
    private readonly mapDir: string,
  ) {}

  discard() {
    takeSamples()
  }

  collect() {
    const sample = takeSamples()
    this.samples += sample.traces.length
    for (const { frames } of sample.traces) {
      const seen = new Set<string>()
      for (const frame of frames) {
        if (!frame.sourceURL) continue
        const path = frame.sourceURL.startsWith('file:')
          ? fileURLToPath(frame.sourceURL)
          : frame.sourceURL
        let file = relative(root, path)
        let line = frame.line
        if (
          file === 'packages/core/dist/index.js' &&
          line > 0 &&
          line < 0xffffffff
        ) {
          const entry = this.coreMap.findEntry(
            line - 1,
            Math.max(0, frame.column - 1),
          )
          if (
            !('originalSource' in entry) ||
            entry.originalSource === undefined
          )
            continue
          file = relative(root, resolve(this.mapDir, entry.originalSource))
          line = entry.originalLine + 1
        }
        if (!/^packages\/(opencode|core)\/src\//.test(file)) continue
        const key = `${file}|${frame.name || '(anonymous)'}`
        const site = this.sites.get(key) ?? {
          count: 0,
          lines: new Map<number, number>(),
        }
        if (!seen.has(key)) site.count++
        seen.add(key)
        if (line > 0 && line < 0xffffffff) {
          site.lines.set(line, (site.lines.get(line) ?? 0) + 1)
        }
        this.sites.set(key, site)
      }
    }
  }

  table() {
    const { interval } = takeSamples()
    assert(
      this.sites.size > 0,
      'No plugin samples; repeat on the benchmark machine',
    )
    const rows = [...this.sites].sort((a, b) => b[1].count - a[1].count)
    return [
      '# Main request CPU profile',
      '',
      `${turns} requests, ${this.samples} samples, ${(interval * 1000).toFixed(3)} ms nominal interval.`,
      'Inclusive estimates overlap. A location is the most sampled line for that function.',
      '',
      '| Function | Source | Samples | Inclusive ms/request |',
      '|---|---|---:|---:|',
      ...rows.map(([key, { count, lines }]) => {
        const [file, name] = key.split('|')
        const line = [...lines].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '?'
        return `| ${name} | ${file}:${line} | ${count} | ${((count * interval * 1000) / turns).toFixed(3)} |`
      }),
      '',
    ].join('\n')
  }
}

type StageCounts = { parses: number; frames: number; lineSplits: number }

async function countResponse<T>(run: () => Promise<T>) {
  const counts = new Map<string, StageCounts>()
  const parse = JSON.parse
  const push = Array.prototype.push
  const split = String.prototype.split
  function record(counter: keyof StageCounts, stack = new Error().stack ?? '') {
    let skipFramerPush = false
    for (const frame of Reflect.apply(split, stack, ['\n']) as string[]) {
      const location = frame.match(
        /packages\/(opencode\/src\/[^\s():]+|core\/dist\/index\.js):(\d+):(\d+)/,
      )
      if (!location) continue
      const caller = frame.trim().match(/^at (.+?) \(/)?.[1] ?? '(anonymous)'
      if (caller === 'complete') {
        skipFramerPush = true
        continue
      }
      if (skipFramerPush) {
        skipFramerPush = false
        continue
      }
      if (
        /^(?:record|parseCounted|pushCounted|splitCounted|parseSseFrame)$/.test(
          caller,
        )
      )
        continue
      const stage = `${location[1]}:${location[2]} ${caller}`
      const row = counts.get(stage) ?? { parses: 0, frames: 0, lineSplits: 0 }
      row[counter]++
      counts.set(stage, row)
      break
    }
  }
  JSON.parse = function parseCounted(text, reviver) {
    if (
      typeof text === 'string' &&
      /^\s*\{\s*"type"\s*:\s*"(?:message_(?:start|delta|stop)|content_block_(?:start|delta|stop))"/.test(
        text,
      )
    ) {
      record('parses')
    }
    return parse(text, reviver)
  }
  Array.prototype.push = function pushCounted(...items: unknown[]) {
    const frame = items[0]
    if (
      items.length === 1 &&
      frame instanceof Uint8Array &&
      frame.length > 8 &&
      frame[0] === 101 &&
      frame[1] === 118 &&
      frame[2] === 101 &&
      frame[3] === 110 &&
      frame[4] === 116 &&
      frame[5] === 58 &&
      frame.at(-1) === 10 &&
      frame.at(-2) === 10
    ) {
      const stack = new Error().stack ?? ''
      if (/\bat complete \(/.test(stack)) record('frames', stack)
    }
    return Reflect.apply(push, this, items)
  }
  String.prototype.split = function splitCounted(
    this: string,
    ...args: unknown[]
  ) {
    if (
      typeof this === 'string' &&
      /(?:^|\n)(?:event|data): /.test(this) &&
      /(?:\\[rn]|\n)/.test(String(args[0]))
    )
      record('lineSplits')
    return Reflect.apply(split, this, args)
  }
  try {
    const result = await run()
    return { result, counts: Object.fromEntries(counts) }
  } finally {
    JSON.parse = parse
    Array.prototype.push = push
    String.prototype.split = split
  }
}

const scratch = await mkdtemp(join(root, '.request-cpu-bench-'))
try {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, {
    HOME: scratch,
    XDG_CONFIG_HOME: join(scratch, 'config'),
    XDG_STATE_HOME: join(scratch, 'state'),
    XDG_DATA_HOME: join(scratch, 'data'),
    XDG_CACHE_HOME: join(scratch, 'cache'),
    XDG_RUNTIME_DIR: join(scratch, 'runtime'),
    TMPDIR: scratch,
  })
  const blocked = () => {
    throw new Error('Unexpected network call')
  }
  globalThis.fetch = Object.assign(async () => blocked(), {
    preconnect: blocked,
  })

  const core = await import('@cortexkit/anthropic-auth-core')
  const { placeholderSecret } = await import('@cortexkit/common-auth/opencode2')
  const { BILLING_LINEAGE_REQUEST_HEADER, extractAnthropicRequestId } =
    await import('../packages/opencode/src/billing-lineage')
  const { installNativeAnthropic } = await import(
    '../packages/opencode/src/v2/install'
  )
  const { preparedAnthropicCredential } = await import(
    '../packages/opencode/src/v2/ownership'
  )
  const { createNativeWirePolicy } = await import(
    '../packages/opencode/src/v2/wire'
  )
  const hooks = new Hooks()
  const wire = createNativeWirePolicy()
  const unavailable = (): never => {
    throw new Error('Unexpected session API call')
  }
  const wireSession: Plugin.Context['session'] = {
    hook: hooks.hook,
    list: unavailable,
    create: unavailable,
    get: unavailable,
    remove: unavailable,
    switchAgent: unavailable,
    switchModel: unavailable,
    prompt: unavailable,
    generate: unavailable,
    command: unavailable,
    compact: unavailable,
    synthetic: unavailable,
    interrupt: unavailable,
    update: unavailable,
    move: unavailable,
    context: unavailable,
    wait: unavailable,
    get instructions() {
      return unavailable()
    },
  }
  const wireHooks = await wire.install({ session: wireSession })
  const storage = core.createEmptyStorage()
  storage.claudeCache = { enabled: true, mode: 'hybrid' }
  storage.cacheKeep = { enabled: true, always: true }
  const cacheKeep = new core.CacheKeepManager({
    loadStorage: async () => storage,
  })
  const latch = core.getRequestGzipLatch(join(scratch, 'request-gzip.json'))
  const identity = {
    deviceId: 'd'.repeat(64),
    accountUuid:
      randomUUID() as import('@cortexkit/anthropic-auth-core').ProviderAccountUuid,
    sessionId: randomUUID(),
  }
  let reports = 0
  Object.defineProperty(globalThis, Symbol.for('cortexkit.routing'), {
    value: () => ({
      report(payload: { kind: string; outcome?: string }) {
        if (payload.kind === 'billing' && payload.outcome === 'completed')
          reports++
      },
    }),
  })
  let lease: ReturnType<typeof cacheKeep.beginRealTurn> | undefined
  type TrackInput = Parameters<typeof cacheKeep.track>[0]
  let template: TrackInput | undefined
  let wireTtl: number | undefined
  let tracking: ReturnType<typeof cacheKeep.track> | undefined
  const fallback = { refusalFallbackMode: 'server' } as const
  const source: NativeAnthropicSource<never, NativeSourceProvenance> = {
    chooseAccount: () => account,
    authorizeAccount: () => ({
      route: 'oauth',
      accessToken: bearer,
      credentialId: credential,
      identity,
      provenance: { kind: 'vault', credentialId: credential, recordVersion: 1 },
    }),
    beginRealTurn: ({ sessionID }) =>
      (lease = cacheKeep.beginRealTurn(sessionID)),
    requestOptions: (input) =>
      wire.requestOptions(input, {
        mode: 'local',
        settings: {},
        accounts: [],
        policyStorage: storage,
        ...fallback,
      }),
    responseOptions: wire.responseOptions,
    quotaFromHeaders(headers, input) {
      const id = extractAnthropicRequestId(headers)
      if (id) wire.onRequestId(input, id)
      return undefined
    },
    billingRequest(input) {
      return {
        sessionId: input.sessionID,
        credentialId: credential,
        accountId: account,
        model,
        requestKind: 'primary',
        chargeBasis: 'subscription_included',
        cacheWarming: () => cacheKeep.warming(input.sessionID),
      }
    },
    async onRequestPrepared(input) {
      const bodyText = await core.signRequestBody(input.bodyText)
      template = {
        sessionId: input.sessionID,
        url: input.url,
        headers: new Headers(),
        bodyText,
        storage,
        cacheMode: 'hybrid',
        oauthAccountId: account,
        oauthAccountIdentity: identity.accountUuid,
        ttlMs: core.requestCacheLifetimeMs(bodyText),
      }
    },
    onFinalRequestPrepared({ ttlMs }) {
      wireTtl = ttlMs
    },
    onResponseHandedToHost(_request, accepted) {
      if (template && accepted) {
        tracking = lease?.track({
          ...template,
          acceptedAt: accepted.at,
          ttlMs: wireTtl || template.ttlMs,
        })
      }
    },
    isDumpEnabled: () => false,
    forgetSession: wire.forgetSession,
  }
  const nativeContext: OpenCode2HookContext = { session: { hook: hooks.hook } }
  const native = await installNativeAnthropic(
    nativeContext,
    {
      source,
      fetch: globalThis.fetch,
      requestGzipLatch: latch,
    },
    { credential: preparedAnthropicCredential },
  )

  async function fakeFetch(_request: Request, response: Response) {
    return response
  }

  async function runSession(
    sessionID: string,
    count: number,
    profile?: Profile,
  ) {
    const history = historyFixture()
    const scope = {
      sessionID,
      agent: 'build',
      kind: 'primary',
      model: { providerID: 'anthropic', id: model },
    } as const
    const samples: number[] = []
    const hashes: string[] = []
    let counts: Record<string, StageCounts> | undefined
    for (let turn = 1; turn <= count; turn++) {
      const context = {
        ...scope,
        messages: history.flatMap((message, index) =>
          message.content.some((block) => block.type === 'tool_result')
            ? []
            : [{ ...message, id: `msg_host_${index}` }],
        ),
      } as unknown as SessionHooks['context']
      const draft = {
        ...scope,
        headers: {} as Record<string, string>,
      } as SessionHooks['model.request']
      const request = new Request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': placeholderSecret('anthropic'),
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14',
          'user-agent': 'opencode/2.0.22 ai-sdk/anthropic',
        },
        body: JSON.stringify({
          model,
          max_tokens: 16000,
          stream: true,
          thinking: { type: 'adaptive' },
          output_config: { effort: 'high' },
          tools,
          tool_choice: { type: 'auto' },
          system: [
            text('You are OpenCode. Inspect the project.'),
            { ...text('Use the project conventions.'), cache_control: cache },
          ],
          messages: history,
        }),
      })
      const requestDraft = { ...scope, request } as SessionHooks['http.request']
      const fixture = replyFixture(turn)
      const reportsBefore = reports
      template = undefined
      wireTtl = undefined
      tracking = undefined

      profile?.discard()
      const beforeSend = process.cpuUsage()
      await hooks.run('context', context)
      await hooks.run('model.request', draft)
      for (const [key, value] of Object.entries(draft.headers))
        request.headers.set(key, value)
      await hooks.run('http.request', requestDraft)
      const prepare = process.cpuUsage(beforeSend)
      profile?.collect()

      const responseDraft = {
        ...requestDraft,
        response: await fakeFetch(requestDraft.request, fixture),
      }
      const consume = async () => {
        await hooks.run('http.response', responseDraft)
        const reply = await responseDraft.response.text()
        await native.drain()
        return reply
      }
      profile?.discard()
      const beforeReceive = process.cpuUsage()
      let reply: string
      if (countMode && turn === count) {
        const counted = await countResponse(consume)
        counts = counted.counts
        reply = counted.result
      } else reply = await consume()
      const receive = process.cpuUsage(beforeReceive)
      profile?.collect()
      samples.push(
        (prepare.user + prepare.system + receive.user + receive.system) / 1000,
      )

      assert(
        draft.headers[BILLING_LINEAGE_REQUEST_HEADER],
        'Billing context hook did not run',
      )
      // Billing publishes on a timer after it collects usage. The host does not wait.
      await Bun.sleep(2)
      assert.equal(
        reports,
        reportsBefore + 1,
        'Billing stream observer did not report',
      )
      assertCacheTracked(tracking)
      const sent = requestDraft.request
      assert.equal(sent.url, `${url}?beta=true`)
      assert.equal(sent.headers.get('authorization'), `Bearer ${bearer}`)
      const bytes = Buffer.from(await sent.arrayBuffer())
      if (turn === 1 || turn === turns)
        hashes.push(createHash('sha256').update(bytes).digest('hex'))
      const body = JSON.parse(
        (sent.headers.get('content-encoding') === 'gzip'
          ? gunzipSync(bytes)
          : bytes
        ).toString(),
      )
      assert.match(body.system[0].text, /cc_prompt_id=[0-9a-f-]+;/)
      assert(
        JSON.stringify(body).includes('"ttl":"1h"'),
        'No 1h marker on the wire',
      )
      assert.deepEqual(
        body.thread,
        turn === 1
          ? { type: 'create' }
          : { type: 'continue', previous_message_id: msgId(turn - 1) },
      )
      assert.equal(body.messages.length, turn === 1 ? 299 : 1)
      history.push(
        { role: 'assistant', content: replay(reply) },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: toolId(turn),
              content: 'The module exports a single function.',
              cache_control: cache,
            },
          ],
        },
      )
    }
    native.forgetSession(sessionID)
    cacheKeep.untrack(sessionID)
    return { samples, hashes, counts }
  }

  function assertCacheTracked(
    result: ReturnType<typeof cacheKeep.track> | undefined,
  ) {
    const reason =
      result && 'reason' in result ? result.reason : 'no tracking result'
    assert(
      result?.tracked,
      `CacheKeep did not accept the stateless template: ${reason}`,
    )
  }

  async function runBenchmark() {
    await runSession('ses_bench_warmup', warmup)
    const results = []
    for (let session = 0; session < sessions; session++) {
      results.push(await runSession(`ses_bench_${session}`, turns))
    }
    const all = results.flatMap(({ samples }) => samples).sort((a, b) => a - b)
    const lower = all[Math.floor((all.length - 1) / 2)]
    const upper = all[Math.floor(all.length / 2)]
    assert(lower !== undefined && upper !== undefined, 'No CPU samples')
    const [sha1, sha21] = results[0]?.hashes ?? []
    assert(sha1 && sha21)
    const profile = new Profile(await coreSourceMap(scratch), scratch)
    jsc.startSamplingProfiler()
    await runSession('ses_bench_profile', turns, profile)
    await writeFile(join(root, 'request-cpu-profile.md'), profile.table())
    console.log(
      JSON.stringify({
        version: checkedOutCommit(),
        sessions,
        turns,
        cpuMsPerRequest: {
          median: (lower + upper) / 2,
          min: all[0],
          max: all.at(-1),
        },
        sha1,
        sha21,
      }),
    )
  }

  try {
    if (countMode) {
      const { counts } = await runSession('ses_bench_count', 2)
      assert(
        counts && Object.values(counts).some((stage) => stage.parses > 0),
        'No SSE parsing was counted',
      )
      console.log(JSON.stringify(counts))
    } else await runBenchmark()
  } finally {
    await native.dispose()
    await wireHooks.dispose()
    cacheKeep.stop()
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}
