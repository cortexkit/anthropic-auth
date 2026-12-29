import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import * as core from '@cortexkit/anthropic-auth-core'
import {
  ANTHROPIC_OAUTH_ORIGIN_REFUSAL,
  CLAUDE_CODE_IDENTITY,
  CLAUDE_OPUS_5_5_ADAPTIVE_THINKING,
  CLAUDE_SONNET_5_ADAPTIVE_THINKING,
  type ClaudeCodeIdentity,
  extractBillingHeaderCCH,
  FAST_MODE_BETA,
  type ProviderAccountUuid,
  RELOCATED_MESSAGE,
  RelocatedError,
  RequestGzipLatch,
  resetBillingHeaderCCH,
  SERVER_FALLBACK_MARKER_TEXT,
  SERVER_FALLBACK_SIGNATURE_PREFIX,
  SERVER_FALLBACK_USAGE_MARKER_TEXT,
  SERVER_FALLBACK_USAGE_SIGNATURE_PREFIX,
  SERVER_SIDE_FALLBACK_BETA,
  signRequestBody,
  TRAILING_ASSISTANT_HISTORY_MESSAGE,
  USER_AGENT,
} from '@cortexkit/anthropic-auth-core'
import type {
  AccountHeadersResult,
  Attempt,
  ChooseAccountInput,
  ChooseAccountResult,
  HeaderEdits,
  LimitSignal,
  OpenCode2AuthAdapter,
  RequestScope,
} from '@cortexkit/common-auth/opencode2'
import {
  catalogTrustFixture,
  WITHDRAWN,
} from '../../../core/src/tests/catalog-trust-fixture.ts'
import { BILLING_LINEAGE_REQUEST_HEADER } from '../billing-lineage'
import {
  EFFORT_PLAN_REQUEST_HEADER,
  encodeOpenCodeEffortPlan,
  markOpenCodeEffortTransitions,
} from '../effort-history'
import {
  LANE_START_EMPTY_REPLY_TEXT,
  LANE_START_REQUEST_HEADER,
} from '../lane-start'
import {
  hasPinnedFirstUserTextForTest,
  NON_STREAMING_DIAGNOSTICS_MAX_BYTES,
  resetPinnedFirstUserTextsForTest,
} from '../transform'
import {
  createNativeAnthropicAdapter,
  INTERNAL_REQUEST_HEADERS,
  type NativeAnthropicAdapter,
  type NativeAnthropicAttemptContext,
  type NativeAnthropicAttemptData,
  type NativeAnthropicAttemptOutcome,
  type NativeAnthropicAuthorization,
  type NativeAnthropicBodyOptions,
  type NativeAnthropicDispatch,
  NativeAnthropicLocalRefusal,
  NativeAnthropicNoAccountError,
  type NativeAnthropicRequestContext,
  type NativeAnthropicResponseContext,
  NativeAnthropicRevokedError,
  type NativeAnthropicSource,
  NativeAnthropicStateRefusal,
  NativeAnthropicTransportRefusal,
  NO_ACCOUNT_REFUSAL,
} from '../v2/adapter'
import { createNativeWirePolicy } from '../v2/wire'

// A synthetic Core source: every account, credential and policy answer comes
// from here, and every call the adapter makes into it is recorded.

type Provenance = {
  readonly custody: 'local' | 'vault' | 'api'
  readonly receipt: string
  readonly version?: number
}
type Quota = { readonly unified: string | null; readonly scoped: string | null }
type Data = NativeAnthropicAttemptData<Provenance>

const ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_INSECURE',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'OPENCODE_ANTHROPIC_AUTH_CONTENT_FILTER_FALLBACK',
]
const savedEnv = new Map<string, string | undefined>()
const routingKey = Symbol.for('cortexkit.routing')
type BillingAccessorRow = Pick<
  core.AnthropicBillingReport,
  'kind' | 'model' | 'status'
> & {
  attempt_id: string
  fallback?: unknown
  cache?: {
    ttl_ms?: number
    warming?: { on: boolean }
    chain?: core.CacheChain
  }
}
const globals = globalThis as Record<symbol, unknown>
const originalRouting = globals[routingKey]
// Test-only OAuth loopback origin, read by oauth-destination.ts from this
// global symbol (never from the environment).
const loopbackHook = globalThis as Record<symbol, unknown>
const LOOPBACK_KEY = Symbol.for(
  'cortexkit.anthropic-auth.test-oauth-loopback-origin',
)
beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key])
    delete process.env[key]
  }
})
afterEach(() => {
  delete loopbackHook[LOOPBACK_KEY]
  if (originalRouting === undefined) delete globals[routingKey]
  else globals[routingKey] = originalRouting
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const UPSTREAM = 'https://api.anthropic.com/v1/messages'
const wireDigest = (body: string) =>
  createHash('sha256').update(body).digest('hex')
const ACCOUNT_UUID =
  '6f1d1c2e-0000-4000-8000-00000000a11c' as ProviderAccountUuid
const IDENTITY: ClaudeCodeIdentity = {
  deviceId: 'd'.repeat(64),
  accountIdentity: ACCOUNT_UUID,
  accountUuid: ACCOUNT_UUID,
  sessionId: '11111111-2222-4333-8444-555555555555',
}

const scopeOf = (over: Partial<RequestScope> = {}) => ({
  phase: 'request' as const,
  providerID: 'anthropic',
  modelID: 'claude-sonnet-5',
  sessionID: 'ses_alpha',
  agent: 'build',
  kind: 'primary' as const,
  ...over,
})

function oauth(
  token: string,
  provenance: Provenance,
  extra: Partial<
    Extract<NativeAnthropicAuthorization<Provenance>, { route: 'oauth' }>
  > = {},
): NativeAnthropicAuthorization<Provenance> {
  return {
    route: 'oauth',
    accessToken: token,
    credentialId: 'synthetic-credential-row',
    identity: IDENTITY,
    provenance,
    ...extra,
  }
}

function apiKey(
  key: string,
  provenance: Provenance,
  baseURL?: string,
): NativeAnthropicAuthorization<Provenance> {
  return {
    route: 'api',
    headers: { 'X-Api-Key': key },
    ...(baseURL ? { baseURL } : {}),
    provenance,
  }
}

interface Recorder {
  requestOptions: NativeAnthropicRequestContext<Provenance>[]
  hostErrors: NativeAnthropicAttemptContext<Provenance>[]
  ends: {
    context: NativeAnthropicAttemptContext<Provenance>
    outcome: NativeAnthropicAttemptOutcome
  }[]
  forgotten: string[]
}

function makeSource(
  answers: {
    choose?: (scope: RequestScope) => string | undefined
    authorize?: (
      scope: RequestScope,
      accountId: string,
    ) => NativeAnthropicAuthorization<Provenance> | undefined
    options?: NativeAnthropicBodyOptions
  } & Partial<NativeAnthropicSource<Quota, Provenance>> = {},
) {
  const seen: Recorder = {
    requestOptions: [],
    hostErrors: [],
    ends: [],
    forgotten: [],
  }
  const source: NativeAnthropicSource<Quota, Provenance> = {
    chooseAccount: (input) => answers.choose?.(input) ?? 'acct-local',
    authorizeAccount: (scope, accountId) =>
      answers.authorize
        ? answers.authorize(scope, accountId)
        : oauth('sk-ant-oat01-local-token', {
            custody: 'local',
            receipt: `local:${accountId}`,
          }),
    requestOptions: (input) => {
      seen.requestOptions.push(input)
      return answers.options ?? {}
    },
    limitFromHostError: (error, input) => {
      seen.hostErrors.push(input)
      return error.status === 429
        ? { reason: 'host-429', status: 429 }
        : undefined
    },
    onAttemptEnd: (context, outcome) => {
      seen.ends.push({ context, outcome })
    },
    forgetSession: (sessionID) => {
      seen.forgotten.push(sessionID)
    },
    ...answers,
  }
  return { source, seen }
}

test('adapter drops an unused choice through the source and tolerates sources without cleanup', async () => {
  const input = { ...scopeOf(), accountId: 'acct-local' }
  const dropped: unknown[] = []
  const { source } = makeSource({
    dropChoice: (choice) => {
      dropped.push(choice)
    },
  })
  const native = createNativeAnthropicAdapter({ source })
  const withoutCleanup = createNativeAnthropicAdapter({
    source: makeSource().source,
  })
  try {
    await native.adapter.dropChoice(input)
    expect(dropped).toEqual([input])
    await withoutCleanup.adapter.dropChoice(input)
  } finally {
    native.dispose()
    withoutCleanup.dispose()
  }
})

/**
 * Drives one physical send in the order the common-auth installer does:
 * `chooseAccount`, `accountHeaders`, then in `http.request` the adapter's
 * `rewriteRequest` followed by the account header edits, which win on the
 * wire. Every request that would reach the network lands in `sent`.
 */
class Host {
  readonly sent: Request[] = []
  private seq = 0

  constructor(
    readonly adapter: OpenCode2AuthAdapter<Quota, Data, ChooseAccountResult>,
  ) {}

  async begin(
    scope: RequestScope,
    phase: ChooseAccountInput['phase'] = 'request',
  ) {
    const input = { ...scope, phase }
    const accountId = await this.adapter.chooseAccount(input)
    // A hold is honoured only by the retry hook; a request needs an account.
    if (typeof accountId !== 'string') throw new Error('installer: no-account')
    const result = (await this.adapter.accountHeaders({
      ...scope,
      accountId,
    })) as AccountHeadersResult<Data>
    const attempt: Attempt<Data> = {
      ...scope,
      accountId,
      attemptId: `attempt-${++this.seq}`,
      transport: 'http',
      data: result.attempt,
    }
    return { attempt, edits: result.headers }
  }

  async rewrite(
    started: { attempt: Attempt<Data>; edits: HeaderEdits },
    request: Request,
  ) {
    const { attempt, edits } = started
    const rewritten =
      (await this.adapter.rewriteRequest?.({ ...attempt, request, attempt })) ??
      request
    const headers = new Headers(rewritten.headers)
    for (const [name, value] of Object.entries(edits)) {
      if (value === null) headers.delete(name)
      else headers.set(name, value)
    }
    return new Request(rewritten, { headers })
  }

  async send(
    started: { attempt: Attempt<Data>; edits: HeaderEdits },
    request: Request,
  ) {
    const final = await this.rewrite(started, request)
    this.sent.push(final)
    return final
  }

  async run(
    scope: RequestScope,
    request: Request,
    phase?: ChooseAccountInput['phase'],
  ) {
    const started = await this.begin(scope, phase)
    const final = await this.send(started, request)
    return { ...started, final }
  }
}

/** Waits a bounded number of turns for in-progress work to reach the source. */
async function until(predicate: () => boolean) {
  for (let turn = 0; turn < 100 && !predicate(); turn++) await Bun.sleep(1)
  expect(predicate()).toBe(true)
}

test('quota response rewriting requires a live per-send host retry snapshot', async () => {
  const calls: number[] = []
  const { source } = makeSource({
    quotaStopMessage(input) {
      calls.push(input.hostAttempt)
      return 'This turn has stopped.'
    },
  })
  const native = createNativeAnthropicAdapter({ source })
  const host = new Host(native.adapter)
  const scope = scopeOf()
  const before =
    '{ "error": { "type": "rate_limit_error", "message": "limited" } }'
  const headers = { 'retry-after': '30', 'content-type': 'application/json' }
  const classify = (sent: Awaited<ReturnType<Host['run']>>) =>
    native.adapter.limitFromResponse?.({
      status: 429,
      headers: new Headers(headers),
      body: async () => before,
      attempt: sent.attempt,
    })
  const respond = async (sent: Awaited<ReturnType<Host['run']>>) => {
    const response = await native.adapter.rewriteResponse?.({
      ...sent.attempt,
      attempt: sent.attempt,
      request: sent.final,
      response: new Response(before, { status: 429, headers }),
    })
    if (!response) throw new Error('Missing rewritten response')
    expect(response.status).toBe(429)
    expect([...response.headers]).toEqual([...new Headers(headers)])
    return await response.text()
  }
  try {
    const missing = await host.run(scope, hostRequest(sonnetPayload()))
    await classify(missing)
    expect(await respond(missing)).toBe(before)
    expect(calls).toEqual([])
    const live = await host.run(scope, hostRequest(sonnetPayload()))
    native.bindHostAttempt(live.attempt, 9)
    await classify(live)
    expect(await respond(live)).toBe(
      before.replace('"limited"', '"This turn has stopped."'),
    )
    expect(calls).toEqual([9])
    expect(await respond(live)).not.toContain('This turn has stopped.')
    const cancelled = await host.run(scope, hostRequest(sonnetPayload()))
    native.bindHostAttempt(cancelled.attempt, 10)
    await classify(cancelled)
    await native.adapter.onAttemptEnd?.(cancelled.attempt, {
      outputStarted: false,
      error: { reason: 'cancelled' },
    })
    expect(await respond(cancelled)).not.toContain('This turn has stopped.')
    const ended = await host.run(scope, hostRequest(sonnetPayload()))
    native.bindHostAttempt(ended.attempt, 11)
    await classify(ended)
    await native.adapter.onAttemptEnd?.(ended.attempt, {
      status: 429,
      outputStarted: false,
    })
    if (!ended.attempt.data) throw new Error('Missing attempt data')
    native.discardQuotaStopMessage(ended.attempt.data)
    expect(await respond(ended)).not.toContain('This turn has stopped.')
    const later = await host.run(scope, hostRequest(sonnetPayload()))
    expect(await respond(later)).toBe(before)
    const forgotten = await host.run(scope, hostRequest(sonnetPayload()))
    native.bindHostAttempt(forgotten.attempt, 11)
    await classify(forgotten)
    native.forgetSession(scope.sessionID)
    expect(await respond(forgotten)).not.toContain('This turn has stopped.')
    expect(calls).toEqual([9, 10, 11, 11])
  } finally {
    native.dispose()
  }
})

const sonnetPayload = () => ({
  model: 'claude-sonnet-5',
  max_tokens: 32000,
  stream: true,
  system: [
    {
      type: 'text',
      text: 'You are OpenCode, the best coding agent on the planet.\nWork carefully.',
    },
  ],
  tools: [
    {
      name: 'bash',
      description: 'Run a shell command',
      input_schema: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    },
    {
      name: 'read',
      description: 'Read a file',
      input_schema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
  ],
  tool_choice: { type: 'tool', name: 'bash' },
  thinking: { type: 'enabled', budget_tokens: 16000 },
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'List the repo files.' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Listing them.' },
        {
          type: 'tool_use',
          id: 'toolu_01',
          name: 'bash',
          input: { command: 'ls' },
        },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_01',
          content: 'README.md',
          cache_control: { type: 'ephemeral' },
        },
      ],
    },
  ],
})

const opus55Payload = () => ({
  ...sonnetPayload(),
  model: 'claude-opus-5-5',
  tool_choice: { type: 'tool', name: 'StructuredOutput' },
  thinking: { type: 'disabled' },
})

function hostRequest(
  payload: unknown,
  init: {
    headers?: Record<string, string>
    signal?: AbortSignal
    url?: string
  } = {},
) {
  return new Request(init.url ?? UPSTREAM, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': 'opencode-host-placeholder',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14',
      'user-agent': 'opencode/2.0.22 ai-sdk/anthropic',
      'x-host-trace': 'trace-7',
      ...init.headers,
    },
    body: JSON.stringify(payload),
    ...(init.signal ? { signal: init.signal } : {}),
  })
}

const sse = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

test('OpenCode 2 ignores the removed fallback environment switch on each request', () => {
  const wire = createNativeWirePolicy()
  const input = {
    agent: 'build',
    correlation: {},
    sessionID: 'ses_fallback_mode',
  }
  const request = (refusalFallbackMode?: core.RefusalFallbackMode) =>
    wire.requestOptions(
      { ...input, attemptId: refusalFallbackMode ?? 'default' },
      { policyStorage: {}, refusalFallbackMode } as core.NativeAccountSnapshot,
    )
  process.env.OPENCODE_ANTHROPIC_AUTH_CONTENT_FILTER_FALLBACK = 'server'
  expect(request().serverSideFallbackEnabled).toBe(false)
  expect(request('off').serverSideFallbackEnabled).toBe(false)
  process.env.OPENCODE_ANTHROPIC_AUTH_CONTENT_FILTER_FALLBACK = 'legacy'
  expect(request('server').serverSideFallbackEnabled).toBe(true)
  expect(request('off').serverSideFallbackEnabled).toBe(false)
  const response = (attemptId: string) =>
    wire.responseOptions({
      ...input,
      attemptId,
      kind: 'primary',
      accountId: 'main',
      serverSideFallbackModel: 'claude-fable-5',
      status: 200,
    })
  expect(response('server').serverSideFallbackModel).toBe('claude-fable-5')
  expect(response('off').serverSideFallbackModel).toBeUndefined()
})

test.each(['client', 'off'] as const)(
  'OpenCode 2 in %s strips and re-signs a prewarm prepared in server mode',
  async (refusalFallbackMode) => {
    const wire = createNativeWirePolicy()
    const { source } = makeSource({
      requestOptions: (input) =>
        wire.requestOptions(input, {
          policyStorage: {},
          refusalFallbackMode,
        } as core.NativeAccountSnapshot),
    })
    const native = createNativeAnthropicAdapter({ source })
    try {
      const clean = {
        model: 'claude-fable-5',
        max_tokens: 0,
        system: [
          {
            type: 'text',
            text: 'x-anthropic-billing-header: cc_version=2.1.302; cc_entrypoint=cli; cch=00000;',
          },
        ],
        messages: [{ role: 'user', content: 'kept prefix' }],
      }
      const stale = await signRequestBody(
        JSON.stringify({ ...clean, fallbacks: 'default' }),
      )
      const host = new Host(native.adapter)
      const { final } = await host.run(
        scopeOf({ agent: 'cachekeep', modelID: clean.model }),
        hostRequest(JSON.parse(stale)),
      )
      expect(final.headers.get('anthropic-beta')?.split(',')).toContain(
        SERVER_SIDE_FALLBACK_BETA,
      )
      const text = await final.text()
      expect(text).toBe(await signRequestBody(JSON.stringify(clean)))
      // Pin the signed prewarm bytes, including the billing signature.
      expect(wireDigest(text)).toBe(
        '986899fcd40ef585fe4d31119a70125c1a44b4d9a30e0f8c0b7ac82a9da072c2',
      )
    } finally {
      native.dispose()
    }
  },
)

test('OpenCode 2 reuses the parsed payload for an unchanged keep-warm send', async () => {
  const { source } = makeSource({})
  const native = createNativeAnthropicAdapter({ source })
  const payload = {
    model: 'claude-sonnet-5',
    max_tokens: 0,
    messages: [{ role: 'user', content: 'keep-warm parse reuse' }],
  }
  const body = JSON.stringify(payload)
  const parse = spyOn(JSON, 'parse')
  try {
    const { final } = await new Host(native.adapter).run(
      scopeOf({ agent: 'cachekeep', modelID: payload.model }),
      hostRequest(payload),
    )
    expect(await final.text()).toBe(body)
    expect(parse.mock.calls.filter(([text]) => text === body)).toHaveLength(2)
  } finally {
    parse.mockRestore()
    native.dispose()
  }
})

test.each([
  ['server', 'claude-fable-5', true, 'tool_use'],
  ['server', 'claude-fable-5', false, 'refusal'],
  ['server', 'claude-opus-4-8', true, 'refusal'],
  ['off', 'claude-fable-5', true, 'refusal'],
  ['client', 'claude-fable-5', true, 'tool_use'],
] as const)(
  'OpenCode 2 in %s with sent model %s and closed call %s delivers %s',
  async (mode, model, closedCall, stopReason) => {
    const wire = createNativeWirePolicy()
    const { source } = makeSource({
      requestOptions: (input) =>
        wire.requestOptions(input, {
          policyStorage: {},
          refusalFallbackMode: mode,
        } as core.NativeAccountSnapshot),
      responseOptions: wire.responseOptions,
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    try {
      const { attempt, final } = await host.run(
        scopeOf({ modelID: 'claude-fable-5' }),
        hostRequest({
          ...sonnetPayload(),
          model,
          stream: true,
          fallbacks: false,
        }),
      )
      const enabled = mode === 'server' && model === 'claude-fable-5'
      const sentBody = (await final.clone().json()) as Record<string, unknown>
      expect(sentBody.fallbacks).toBe(enabled ? 'default' : undefined)
      expect(
        final.headers
          .get('anthropic-beta')
          ?.split(',')
          .includes(SERVER_SIDE_FALLBACK_BETA),
      ).toBe(model === 'claude-fable-5')
      const stopDetails = { type: 'refusal', category: 'test' }
      const frames = [
        sse('message_start', {
          type: 'message_start',
          message: { id: 'msg_refusal', model },
        }),
        ...(closedCall
          ? [
              sse('content_block_start', {
                type: 'content_block_start',
                index: 0,
                content_block: {
                  type: 'tool_use',
                  id: 'toolu_closed',
                  name: 'mcp_Bash',
                  input: {},
                },
              }),
              sse('content_block_stop', {
                type: 'content_block_stop',
                index: 0,
              }),
            ]
          : []),
        sse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'refusal', stop_details: stopDetails },
        }),
        sse('message_stop', { type: 'message_stop' }),
      ]
      const response = await native.adapter.rewriteResponse?.({
        ...attempt,
        attempt,
        request: final,
        response: sseResponse(frames.join('')),
      })
      const text = await response?.text()
      const delta =
        stopReason === 'tool_use'
          ? { stop_reason: 'tool_use' }
          : { stop_reason: 'refusal', stop_details: stopDetails }
      expect(text).toContain(
        sse('message_delta', { type: 'message_delta', delta }),
      )
      expect(text).toEndWith(frames.at(-1)!)
      expect(host.sent).toHaveLength(1)
    } finally {
      native.dispose()
    }
  },
)

const FALLBACK_SOURCE = 'claude-fable-5-2'
const FALLBACK_TARGET = 'claude-opus-4-8'
const PRIVATE_CREDIT = 'oc2_private_credit_sentinel_932'

function fallbackReply(model: string, refuses = false) {
  return sseResponse(
    [
      sse('message_start', {
        type: 'message_start',
        message: {
          id: `msg_${model}`,
          model,
          usage: { input_tokens: refuses ? 12 : 25 },
        },
      }),
      ...(!refuses
        ? [
            sse('content_block_start', {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: 'the retry answered' },
            }),
            sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
          ]
        : []),
      sse('message_delta', {
        type: 'message_delta',
        delta: refuses
          ? {
              stop_reason: 'refusal',
              stop_details: {
                type: 'refusal',
                category: 'cyber',
                fallback_credit_token: PRIVATE_CREDIT,
              },
            }
          : { stop_reason: 'end_turn' },
        usage: { output_tokens: 7 },
      }),
      sse('message_stop', { type: 'message_stop' }),
    ].join(''),
  )
}

test.each([
  'relay without request-id',
  'event-only message_stop',
  'message_stop without stop_reason',
  'missing fallback beta',
  'JSON',
] as const)(
  'OpenCode 2 only settles the source return on a terminal reply without the refusal join: %s',
  async (scenario) => {
    const scope = scopeOf({
      modelID: FALLBACK_SOURCE,
      sessionID: `ses_unjoined_return_${scenario}`,
    })
    const cacheRoute = {
      url: UPSTREAM,
      accountId: 'acct-local',
      accountIdentity: ACCOUNT_UUID,
    }
    const relay = scenario !== 'missing fallback beta' && scenario !== 'JSON'
    const { source } = makeSource({
      authorize: () =>
        oauth(
          'test-source-oauth',
          { custody: 'local', receipt: 'return' },
          {
            dispatch: relay
              ? {
                  kind: 'http-relay',
                  url: 'https://relay.example.test',
                  token: 'test-relay-token',
                }
              : { kind: 'direct' },
          },
        ),
    })
    let now = 1
    const storage = {
      version: 1 as const,
      accounts: [],
      claudeCache: { enabled: true, mode: 'hybrid' as const },
      cacheKeep: { enabled: true, always: true },
    }
    const cacheKeep = new core.CacheKeepManager({
      loadStorage: async () => storage,
      now: () => now,
    })
    const events: core.RefusalFallbackRoundEvent[] = []
    const rounds = new core.RefusalFallbackRoundEngine(
      (event) => events.push(event),
      { cacheKeep, now: () => now },
    )
    let templates = 0
    const native = createNativeAnthropicAdapter({
      source,
      rounds,
      roundPolicy: () => ({ cacheRoute, targetAllowed: () => true }),
      onRoundCacheTemplate() {
        templates++
      },
    })
    const host = new Host(native.adapter)
    const marker = { type: 'ephemeral' }
    const prompt = {
      role: 'user',
      content: [{ type: 'text', text: 'kept prefix' }],
    }
    const payload = {
      model: FALLBACK_SOURCE,
      stream: true,
      max_tokens: 100,
      messages: [
        prompt,
        { role: 'assistant', content: 'prior answer' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'current turn', cache_control: marker },
          ],
        },
      ],
    }
    const plan = () =>
      rounds.plan({
        sessionId: scope.sessionID,
        requestedModel: scope.modelID,
        kind: 'primary',
        mode: 'client',
        bodyText: JSON.stringify(payload),
        oauth: {
          accountId: cacheRoute.accountId,
          credentialId: 'synthetic-credential-row',
          targetAllowed: () => true,
          cache: cacheRoute,
        },
      })
    const prepare = async () => {
      const send = await host.run(scope, hostRequest(payload))
      expect(native.preservesCacheTemplate(send.attempt.data!)).toBe(true)
      if (relay) expect(send.final.url).toBe('https://relay.example.test/')
      if (scenario === 'missing fallback beta')
        expect(send.final.headers.get('anthropic-beta')).not.toContain(
          SERVER_SIDE_FALLBACK_BETA,
        )
      return send
    }
    const rewrite = async (
      send: Awaited<ReturnType<typeof prepare>>,
      response: Response,
    ) => {
      if (relay) response.headers.delete('request-id')
      return (
        (await native.adapter.rewriteResponse?.({
          ...send.attempt,
          attempt: send.attempt,
          request: send.final,
          response,
        })) ?? response
      )
    }
    const applyHeaders = core.applyClaudeCodeHeaders
    const headers =
      scenario === 'missing fallback beta' &&
      spyOn(core, 'applyClaudeCodeHeaders').mockImplementation((...args) => {
        const result = applyHeaders(...args)
        result.set(
          'anthropic-beta',
          (result.get('anthropic-beta') ?? '')
            .split(',')
            .filter((beta) => beta.trim() !== SERVER_SIDE_FALLBACK_BETA)
            .join(','),
        )
        return result
      })
    try {
      const initial = plan().request!
      expect(rounds.markSent(initial)).toBe(true)
      const start = rounds.lifecycle(initial, {
        isFresh: () => true,
        targetAllowed: () => true,
      })
      start?.onRefusal?.({ category: 'cyber', releasedTool: false })
      start?.onRetryCompleted?.(
        { stopReason: 'end_turn' },
        { model: FALLBACK_TARGET, folded: false },
      )
      expect(rounds.hasRound(scope.sessionID)).toBe(true)
      now += 300_001
      // CacheKeep still has the first prompt's cache marker after the round times out.
      expect(
        cacheKeep.track({
          sessionId: scope.sessionID,
          url: cacheRoute.url,
          oauthAccountId: cacheRoute.accountId,
          oauthAccountIdentity: cacheRoute.accountIdentity,
          storage,
          cacheMode: 'hybrid',
          headers: new Headers(),
          bodyText: JSON.stringify({
            ...payload,
            messages: [
              {
                ...prompt,
                content: [{ ...prompt.content[0], cache_control: marker }],
              },
            ],
          }),
        }).tracked,
      ).toBe(true)
      expect(plan()).toHaveProperty('sourceCacheMarkerRestored', true)

      const complete = () =>
        scenario === 'JSON'
          ? Response.json({
              type: 'message',
              model: FALLBACK_SOURCE,
              content: [],
              stop_reason: 'end_turn',
            })
          : fallbackReply(FALLBACK_SOURCE, relay)
      const readComplete = async (
        send: Awaited<ReturnType<typeof prepare>>,
      ) => {
        const body = (await rewrite(send, complete())).text()
        // This request asked for SSE; the host-facing guard still rejects JSON.
        if (scenario === 'JSON')
          await expect(body).rejects.toThrow('before message_stop')
        else expect(await body).toContain('message_stop')
      }
      const incompleteFrames = [
        sse('message_start', {
          type: 'message_start',
          message: { model: FALLBACK_SOURCE },
        }),
      ]
      if (scenario === 'event-only message_stop')
        incompleteFrames.push(
          sse('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
          }),
          sse('message_stop', {}),
        )
      if (scenario === 'message_stop without stop_reason')
        incompleteFrames.push(
          sse('message_delta', { type: 'message_delta', delta: {} }),
          sse('message_stop', { type: 'message_stop' }),
        )
      const incompleteText = incompleteFrames.join('')
      const incomplete = (
        await rewrite(await prepare(), sseResponse(incompleteText))
      ).text()
      if (relay) expect(await incomplete).toBe(incompleteText)
      else await expect(incomplete).rejects.toThrow('before message_stop')
      expect(plan()).toHaveProperty('sourceCacheMarkerRestored', true)

      const stale = await prepare()
      const latest = await prepare()
      await readComplete(stale)
      expect(plan()).toHaveProperty('sourceCacheMarkerRestored', true)
      await readComplete(latest)
      expect(plan()).not.toHaveProperty('sourceCacheMarkerRestored')
      expect(events.map(({ kind }) => kind)).toEqual([
        'round_started',
        'step_served',
        'round_ended',
      ])
      expect(templates).toBe(0)
    } finally {
      if (headers) headers.mockRestore()
      native.dispose()
      cacheKeep.stop()
    }
  },
)

test.each([
  'answer',
  'socket loss',
  'installer signal',
  'relay-local 200',
] as const)(
  'OpenCode 2 sends round and routed title bodies with source headers and resends a target 400 once: %s',
  async (resend) => {
    const loseResend = resend === 'socket loss'
    const relayLocal = resend === 'relay-local 200'
    let relayed = false
    const resendSignal = Promise.withResolvers<AbortSignal | null | undefined>()
    const releaseResend = Promise.withResolvers<Response>()
    const events: core.RefusalFallbackRoundEvent[] = []
    const rounds = new core.RefusalFallbackRoundEngine((event) =>
      events.push(event),
    )
    const physicalExtras: Array<{ body: string; headers: Headers }> = []
    const templates: string[] = []
    const admitted: string[] = []
    const reports: core.AnthropicBillingReport[] = []
    const finalWire: Array<{ attemptId: string; bodyText: string }> = []
    const { source } = makeSource({
      authorize(scope, accountId) {
        const extra = 'extraSend' in scope
        return oauth(
          'synthetic-cache-touch-credential',
          { custody: 'local', receipt: `local:${accountId}` },
          relayed && !extra
            ? {
                dispatch: {
                  kind: 'http-relay',
                  url: 'https://relay.example.test',
                  token: 'test-relay-token',
                },
              }
            : {},
        )
      },
      admitRequest(input) {
        admitted.push(input.modelID)
      },
      onFinalRequestPrepared(input) {
        finalWire.push(input)
      },
      billingRequest: (input) => ({
        sessionId: input.sessionID,
        credentialId: 'synthetic-credential-row',
        requestKind: input.kind,
        model: input.modelID,
        onReport: (report) => reports.push(report),
      }),
    })
    const native = createNativeAnthropicAdapter({
      source,
      rounds,
      onRoundCacheTemplate(input) {
        if (input.template) templates.push(input.template.bodyText)
      },
      fetch: (async (url, init) => {
        const body = String(init?.body)
        physicalExtras.push({ body, headers: new Headers(init?.headers) })
        if (new URL(String(url)).hostname === 'relay.example.test') {
          const response = fallbackReply(FALLBACK_SOURCE)
          response.headers.delete('request-id')
          return response
        }
        const model = JSON.parse(body).model
        if (loseResend && physicalExtras.length === 3)
          throw new Error('source socket closed before headers')
        if (resend === 'installer signal' && physicalExtras.length === 3) {
          resendSignal.resolve(init?.signal)
          return releaseResend.promise
        }
        return fallbackReply(model, model === FALLBACK_SOURCE)
      }) as typeof fetch,
    })
    const host = new Host(native.adapter)
    const primary = scopeOf({ modelID: FALLBACK_SOURCE })
    const payload = { ...sonnetPayload(), model: FALLBACK_SOURCE, stream: true }
    const messages = [{ role: 'user', content: 'source turn' }]
    const next = [
      ...messages,
      { role: 'assistant', content: 'the retry answered' },
      { role: 'user', content: 'next turn' },
    ]
    const prepare = (history: typeof messages, scope = primary) =>
      host.run(scope, hostRequest({ ...payload, messages: history }))
    const expose = (
      send: Awaited<ReturnType<typeof prepare>>,
      response: Response,
      signal?: AbortSignal,
    ) =>
      native.adapter.rewriteResponse?.({
        ...send.attempt,
        attempt: send.attempt,
        request: send.final,
        response,
        ...(signal && { signal }),
      })
    try {
      const original = await prepare(messages)
      const stableHeaders = (headers: Headers) =>
        [...headers].filter(([name]) => name !== 'x-client-request-id')
      const originalHeaders = stableHeaders(original.final.headers)
      expect(
        await (
          await expose(original, fallbackReply(FALLBACK_SOURCE, true))
        )?.text(),
      ).toContain('the retry answered')
      expect(events[0]).toMatchObject({
        kind: 'round_started',
        requestedModel: FALLBACK_SOURCE,
        servingModel: FALLBACK_TARGET,
        category: 'cyber',
        stepsLeft: 9,
      })
      expect(templates).toEqual([])

      const title = await prepare([{ role: 'user', content: 'make a title' }], {
        ...primary,
        agent: 'title',
        kind: 'title',
      })
      const titleText = await title.final.clone().text()
      expect(JSON.parse(titleText).model).toBe(FALLBACK_TARGET)
      expect(JSON.parse(titleText)).not.toHaveProperty('thread')
      expect(await core.hasValidRequestBodySignature(titleText)).toBe(true)
      relayed = relayLocal
      const round = await prepare(next)
      if (relayLocal) {
        expect(round.final.url).toBe('https://relay.example.test/')
        const envelope = JSON.parse(await round.final.clone().text())
        expect(JSON.parse(envelope.body).model).toBe(FALLBACK_TARGET)
        const bad = Response.json(
          { error: { message: 'invalid target request' } },
          { status: 400, headers: { 'request-id': 'req_target_rejected' } },
        )
        native.adapter.quotaFromHeaders?.(
          bad.headers,
          bad.status,
          round.attempt,
        )
        const result = await expose(round, bad)
        expect(result?.status).toBe(200)
        if (!result) return
        expect(await result.text()).toContain('the retry answered')
        expect(physicalExtras).toHaveLength(2)
        const resend = JSON.parse(physicalExtras.at(-1)?.body ?? '{}')
        expect(JSON.parse(resend.body ?? '{}').model).toBe(FALLBACK_SOURCE)
        expect(native.acceptedResponse(result)).toBeUndefined()
        return
      }
      const roundText = await round.final.clone().text()
      expect(JSON.parse(roundText).model).toBe(FALLBACK_TARGET)
      expect(stableHeaders(round.final.headers)).toEqual(originalHeaders)
      expect(await core.hasValidRequestBodySignature(roundText)).toBe(true)
      expect(roundText).not.toContain(PRIVATE_CREDIT)
      expect(admitted.slice(-2)).toEqual([FALLBACK_TARGET, FALLBACK_TARGET])

      const bad = () =>
        Response.json(
          { error: { message: 'invalid target request' } },
          { status: 400 },
        )
      await (await expose(title, bad()))?.text()
      expect(events.map(({ kind }) => kind)).toEqual([
        'round_started',
        'step_served',
      ])
      if (resend === 'installer signal') {
        const abort = new AbortController()
        const result = Promise.resolve(
          expose(round, bad(), abort.signal),
        ).catch((error: unknown) => error)
        try {
          const signal = await resendSignal.promise
          expect(signal).toBeInstanceOf(AbortSignal)
          const reason = new Error('response hook closed')
          abort.abort(reason)
          expect(signal?.aborted).toBe(true)
          expect(
            await Promise.race([result, Bun.sleep(200).then(() => 'waiting')]),
          ).toBe(reason)
          expect(physicalExtras).toHaveLength(3)
        } finally {
          releaseResend.resolve(fallbackReply(FALLBACK_SOURCE, false))
          await result
        }
        return
      }
      const result = await expose(round, bad())
      expect(await result?.text()).toContain(
        loseResend ? 'invalid target request' : '"stop_reason":"refusal"',
      )
      expect(events.at(-1)).toMatchObject({
        kind: 'round_ended',
        reason: 'target-400',
      })
      expect(physicalExtras.map(({ body }) => JSON.parse(body).model)).toEqual([
        FALLBACK_TARGET,
        FALLBACK_SOURCE,
        FALLBACK_SOURCE,
      ])
      for (const { body } of physicalExtras.slice(1)) {
        expect(JSON.parse(body)).not.toHaveProperty('thread')
        expect(body).not.toContain(PRIVATE_CREDIT)
        expect(await core.hasValidRequestBodySignature(body)).toBe(true)
      }
      if (resend === 'answer') {
        expect(finalWire.at(-1)).toMatchObject({
          attemptId: round.attempt.attemptId,
          bodyText: physicalExtras.at(-1)?.body,
        })
      }
      if (loseResend) {
        await Bun.sleep(10)
        expect(
          reports.filter(
            ({ outcome, status, model }) =>
              outcome === 'failed' &&
              status === undefined &&
              model === FALLBACK_SOURCE,
          ),
        ).toHaveLength(1)
      }
    } finally {
      native.dispose()
    }
  },
)

test.each(['relay proxy', 'host authority'] as const)(
  'OpenCode 2 bills no target-400 resend that a local check refuses before sending: %s',
  async (veto) => {
    core.isVaultHosted()
    const rounds = new core.RefusalFallbackRoundEngine()
    const reports: core.AnthropicBillingReport[] = []
    const physical: string[] = []
    let relayed = false
    let armed = false
    let resendLookups = 0
    const { source } = makeSource({
      authorize(scope) {
        const extraSend = (scope as { extraSend?: { kind: string } }).extraSend
        if (armed && extraSend?.kind === 'source-resend') {
          resendLookups++
          // The host's vault authority changes while the resend is being
          // authorized.
          if (veto === 'host authority')
            process.env.CORTEXKIT_VAULT_HOST = 'thalamus'
          // The direct send after the refused relay post is not authorized.
          if (resendLookups > 1) return undefined
        }
        return oauth(
          'sk-ant-oat01-local-token',
          { custody: 'local', receipt: 'local:acct-local' },
          relayed && !extraSend
            ? {
                dispatch: {
                  kind: 'http-relay',
                  url: 'https://relay.example.test',
                  token: 'test-relay-token',
                },
              }
            : {},
        )
      },
      allowsDirectRefusalRetry: () => true,
      billingRequest: (input) => ({
        sessionId: input.sessionID,
        credentialId: 'synthetic-credential-row',
        requestKind: input.kind,
        model: input.modelID,
        onReport: (report) => reports.push(report),
      }),
    })
    const proxyCheck = core.relayProxyApplies
    let proxied = false
    // A proxy setting that would carry relay sends in plain text appears
    // just before the resend.
    const proxy = spyOn(core, 'relayProxyApplies').mockImplementation(
      (url, env) => proxied || proxyCheck(url, env),
    )
    const native = createNativeAnthropicAdapter({
      source,
      rounds,
      fetch: (async (url, init) => {
        physical.push(url instanceof Request ? url.url : url.toString())
        const model = JSON.parse(String(init?.body)).model
        return fallbackReply(model, model === FALLBACK_SOURCE)
      }) as typeof fetch,
    })
    const host = new Host(native.adapter)
    const primary = scopeOf({ modelID: FALLBACK_SOURCE })
    const payload = { ...sonnetPayload(), model: FALLBACK_SOURCE, stream: true }
    const prepare = (history: Array<{ role: string; content: string }>) =>
      host.run(primary, hostRequest({ ...payload, messages: history }))
    const expose = (
      send: Awaited<ReturnType<typeof prepare>>,
      response: Response,
    ) =>
      native.adapter.rewriteResponse?.({
        ...send.attempt,
        attempt: send.attempt,
        request: send.final,
        response,
      })
    try {
      const messages = [{ role: 'user', content: 'source turn' }]
      const original = await prepare(messages)
      expect(
        await (
          await expose(original, fallbackReply(FALLBACK_SOURCE, true))
        )?.text(),
      ).toContain('the retry answered')
      relayed = veto === 'relay proxy'
      const round = await prepare([
        ...messages,
        { role: 'assistant', content: 'the retry answered' },
        { role: 'user', content: 'next turn' },
      ])
      const roundText = await round.final.clone().text()
      // A relayed send carries the signed body inside the relay envelope.
      const roundBody = JSON.parse(
        relayed ? JSON.parse(roundText).body : roundText,
      )
      expect(roundBody.model).toBe(FALLBACK_TARGET)
      if (relayed) expect(round.final.url).toBe('https://relay.example.test/')
      const sentBefore = physical.length
      armed = true
      proxied = veto === 'relay proxy'
      const rejected = Response.json(
        { error: { message: 'invalid target request' } },
        { status: 400, headers: { 'request-id': 'req_target_rejected' } },
      )
      // The resend sent nothing. After a host authority change the response
      // hook may refuse too, so only the relay case returns the target's 400.
      const outcome = await Promise.resolve(expose(round, rejected)).then(
        (response) => response?.text(),
        (error: unknown) => error,
      )
      if (veto === 'relay proxy')
        expect(outcome).toContain('invalid target request')
      expect(resendLookups).toBe(veto === 'relay proxy' ? 2 : 1)
      expect(physical.slice(sentBefore)).toEqual([])
      // Billing reports are delivered on a later timer turn.
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(
        reports.filter(
          ({ outcome, status, model }) =>
            outcome === 'failed' &&
            status === undefined &&
            model === FALLBACK_SOURCE,
        ),
      ).toEqual([])
    } finally {
      proxy.mockRestore()
      native.dispose()
      delete process.env.CORTEXKIT_VAULT_HOST
    }
  },
)

test.each(['continue', 'recovery create', 'recovery stateless'] as const)(
  'OpenCode 2 bills a credited retry from %s',
  async (origin) => {
    const sent: Record<string, unknown>[] = []
    const sentDigests: string[] = []
    const reports: BillingAccessorRow[] = []
    globals[routingKey] = () => ({
      report: (report: BillingAccessorRow) => {
        if (report.kind === 'billing') reports.push(report)
      },
    })
    const { source } = makeSource({
      ...(origin === 'recovery stateless' && {
        authorizeAccount: () =>
          oauth(
            'sk-ant-oat01-stateless-recovery-token',
            { custody: 'local', receipt: 'local:stateless' },
            {
              identity: {
                ...IDENTITY,
                accountIdentity: '698c5039-170b-4dd7-acf5-93b1ad59cf44',
                accountUuid:
                  '698c5039-170b-4dd7-acf5-93b1ad59cf44' as ProviderAccountUuid,
              },
            },
          ),
      }),
      billingRequest: (input) => ({
        sessionId: input.sessionID,
        credentialId: 'synthetic-credential-row',
        requestKind: input.kind,
        model: input.modelID,
        chargeBasis: 'subscription_included',
      }),
    })
    const native = createNativeAnthropicAdapter({
      source,
      fetch: (async (_url, init) => {
        const text = String(init?.body)
        sentDigests.push(wireDigest(text))
        const body = JSON.parse(text)
        sent.push(body)
        if (origin === 'recovery stateless' && sent.length === 1)
          return Response.json(
            {
              error: {
                type: 'invalid_request_error',
                details: { error_code: 'thread_unsupported_request' },
              },
            },
            { status: 400 },
          )
        return fallbackReply(body.model, body.model === FALLBACK_SOURCE)
      }) as typeof fetch,
    })
    const host = new Host(native.adapter)
    const scope = scopeOf({
      modelID: FALLBACK_SOURCE,
      sessionID:
        origin === 'recovery create'
          ? 'ses_credited_recovery_wire'
          : `ses_credited_recovery_wire_${origin.replaceAll(' ', '_')}`,
    })
    const messages = [{ role: 'user', content: 'first' }]
    const payload = { model: FALLBACK_SOURCE, stream: true, max_tokens: 100 }
    const prepare = (history: typeof messages) =>
      host.run(scope, hostRequest({ ...payload, messages: history }))
    const expose = (
      { attempt, final }: Awaited<ReturnType<typeof prepare>>,
      response: Response,
    ) =>
      native.adapter.rewriteResponse?.({
        ...attempt,
        attempt,
        request: final,
        response,
      })
    try {
      await (
        await expose(await prepare(messages), fallbackReply(FALLBACK_SOURCE))
      )?.text()
      const next = [
        ...messages,
        { role: 'assistant', content: 'the retry answered' },
        { role: 'user', content: 'second' },
      ]
      const continued = await prepare(next)
      const continuation = await continued.final.clone().text()
      expect(JSON.parse(continuation).thread).toMatchObject({
        type: 'continue',
      })
      const response = await expose(
        continued,
        origin === 'continue'
          ? fallbackReply(FALLBACK_SOURCE, true)
          : Response.json(
              {
                type: 'error',
                error: {
                  type: 'not_found_error',
                  details: { error_code: 'thread_not_found' },
                },
              },
              { status: 404 },
            ),
      )
      const text = await response?.text()
      if (origin !== 'continue')
        expect(sent[0]).toMatchObject({
          model: FALLBACK_SOURCE,
          thread: { type: 'create' },
          messages: next,
        })
      expect(text).toContain('the retry answered')
      expect(text).not.toContain(PRIVATE_CREDIT)
      expect(text).not.toContain('"stop_reason":"refusal"')
      expect(sent).toHaveLength(
        origin === 'continue' ? 1 : origin === 'recovery create' ? 2 : 3,
      )
      expect(sent.at(-1)).toMatchObject({
        model: FALLBACK_TARGET,
        messages: next,
        fallback_credit_token: PRIVATE_CREDIT,
      })
      if (origin === 'recovery stateless') {
        expect(sent[1]).not.toHaveProperty('thread')
        expect(sent[2]).not.toHaveProperty('thread')
      } else expect(sent.at(-1)?.thread).toEqual({ type: 'create' })
      // Pin the signed bytes of the continuation, recovery create and credited
      // retry. Parsed JSON checks would miss changes to property order.
      if (origin === 'recovery create')
        expect([wireDigest(continuation), ...sentDigests]).toEqual([
          '0bf4f19423fd16b0cee3ec0ddb7c7d2cc88a0e0e22e5a499ce0181e5a48f01cd',
          'ffc97e6da63be556045104ae9ebe4e3b5b5f9c49f2a701be2320ab890ed56ab3',
          '01e850bc9c5adc4d8b410330dca85de5f69152b710a8e0dd58d02221f93c04a8',
        ])
      await until(() => reports.length >= sent.length + 2)
      const first = { continued: false, reason: 'first' } as const
      const rejected = { continued: false, reason: 'rejected' } as const
      expect(
        reports.map(({ model, status, cache }) => [
          model,
          status,
          cache?.chain,
        ]),
      ).toEqual([
        [FALLBACK_SOURCE, 200, first],
        [
          FALLBACK_SOURCE,
          origin === 'continue' ? 200 : 404,
          { continued: true },
        ],
        ...(origin === 'recovery stateless'
          ? [[FALLBACK_SOURCE, 400, rejected]]
          : []),
        ...(origin !== 'continue' ? [[FALLBACK_SOURCE, 200, rejected]] : []),
        [
          FALLBACK_TARGET,
          200,
          origin === 'continue'
            ? { continued: false, reason: 'request_changed' }
            : rejected,
        ],
      ])
      expect(new Set(reports.map(({ attempt_id }) => attempt_id)).size).toBe(
        reports.length,
      )
      expect(
        reports.every(({ attempt_id }) => typeof attempt_id === 'string'),
      ).toBe(true)
    } finally {
      native.dispose()
    }
  },
)

test.each([
  [false, 'http-relay'],
  [true, 'http-relay'],
  [false, 'direct'],
  [true, 'direct'],
] as const)(
  'OpenCode 2 relay-origin refusal follows fallbackToDirect=%s with %s authorization',
  async (fallbackToDirect, retryDispatch) => {
    const dispatch = {
      kind: 'http-relay' as const,
      url: 'https://relay.example.test',
      token: 'relay-token',
    }
    const sent: Array<{ url: string; body: Record<string, unknown> }> = []
    const { source } = makeSource({
      allowsDirectRefusalRetry: () => fallbackToDirect,
      authorizeAccount: (input) =>
        oauth(
          'stable-relay-oauth',
          { custody: 'local', receipt: 'relay-row' },
          {
            dispatch:
              input.extraSend && retryDispatch === 'direct'
                ? { kind: 'direct' }
                : dispatch,
          },
        ),
    })
    const native = createNativeAnthropicAdapter({
      source,
      fetch: (async (url, init) => {
        sent.push({ url: String(url), body: JSON.parse(String(init?.body)) })
        return fallbackReply(FALLBACK_TARGET)
      }) as typeof fetch,
    })
    try {
      const { attempt, final } = await new Host(native.adapter).run(
        scopeOf({ modelID: FALLBACK_SOURCE }),
        hostRequest({
          model: FALLBACK_SOURCE,
          stream: true,
          max_tokens: 100,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      )
      expect(final.url).toBe(`${dispatch.url}/`)
      const response = await native.adapter.rewriteResponse?.({
        ...attempt,
        attempt,
        request: final,
        response: fallbackReply(FALLBACK_SOURCE, true),
      })
      expect(await response?.text()).toContain(
        fallbackToDirect ? 'the retry answered' : '"stop_reason":"refusal"',
      )
      expect(sent).toEqual(
        fallbackToDirect
          ? [
              {
                url: `${UPSTREAM}?beta=true`,
                body: expect.objectContaining({
                  model: FALLBACK_TARGET,
                  fallback_credit_token: PRIVATE_CREDIT,
                }),
              },
            ]
          : [],
      )
    } finally {
      native.dispose()
    }
  },
)

test('OpenCode 2 client fallback authorizes its resend for the request that made the refused send', async () => {
  const scopes: Array<{ extraSend?: unknown; hostRequestId?: string }> = []
  const { source } = makeSource({
    authorizeAccount(input) {
      scopes.push(input)
      return oauth(
        input.extraSend ? 'retry-oauth-bearer' : 'origin-oauth-bearer',
        { custody: 'local', receipt: 'local:1' },
      )
    },
  })
  const native = createNativeAnthropicAdapter({
    source,
    fetch: (async (_url, _init) =>
      fallbackReply(FALLBACK_TARGET)) as typeof fetch,
  })
  try {
    const { attempt, final } = await new Host(native.adapter).run(
      scopeOf({ modelID: FALLBACK_SOURCE }),
      hostRequest({ ...sonnetPayload(), model: FALLBACK_SOURCE, stream: true }),
    )
    // The installer names the request this send belongs to.
    native.bindHostAttempt(attempt, 1, 'request-b')
    const response = await native.adapter.rewriteResponse?.({
      ...attempt,
      attempt,
      request: final,
      response: fallbackReply(FALLBACK_SOURCE, true),
    })
    expect(await response?.text()).toContain('the retry answered')
    // The resend answers to its own request's removed logins, not to the
    // removals of every request in the session.
    expect(
      scopes
        .filter((scope) => scope.extraSend)
        .map((scope) => scope.hostRequestId),
    ).toEqual(['request-b'])
  } finally {
    native.dispose()
  }
})

test('OpenCode 2 keeps the refused reply when the catalog is withdrawn before the fallback send', async () => {
  const trust = await catalogTrustFixture(core.startCatalogTrust)
  let sends = 0
  const { source } = makeSource({
    authorizeAccount: () =>
      oauth('origin-oauth-bearer', { custody: 'local', receipt: 'local:1' }),
  })
  const native = createNativeAnthropicAdapter({
    source,
    fetch: (async () => {
      sends++
      return fallbackReply(FALLBACK_TARGET)
    }) as unknown as typeof fetch,
  })
  try {
    await trust.publish('verified')
    const { attempt, final } = await new Host(native.adapter).run(
      scopeOf({ modelID: FALLBACK_SOURCE }),
      hostRequest({ ...sonnetPayload(), model: FALLBACK_SOURCE, stream: true }),
    )
    await trust.publish('withdrawn')
    const response = await native.adapter.rewriteResponse?.({
      ...attempt,
      attempt,
      request: final,
      response: fallbackReply(FALLBACK_SOURCE, true),
    })
    expect(await response?.text()).toContain('"stop_reason":"refusal"')
    expect(sends).toBe(0)
  } finally {
    native.dispose()
    await trust.dispose()
  }
})

test.each(['answer', 'reject', 'gateway moved', 'new primary'] as const)(
  'OpenCode 2 client fallback: %s',
  async (scenario) => {
    let gateway: core.ClaudeGateway = {
      origin: 'https://gateway.example',
      pathPrefix: '/claude',
      headers: [['x-gateway-test', 'value']],
    }
    const authModels: string[] = []
    const admittedModels: string[] = []
    const reports: BillingAccessorRow[] = []
    globals[routingKey] = () => ({
      report: (report: BillingAccessorRow) => {
        if (report.kind === 'billing') reports.push(report)
      },
    })
    const prepared = spyOn(
      { record: (_input: { bodyText: string }) => {} },
      'record',
    )
    const sent: Request[] = []
    const completed: string[] = []
    const { source } = makeSource({
      authorizeAccount(input) {
        authModels.push(input.modelID)
        return oauth(
          input.extraSend ? 'retry-oauth-bearer' : 'origin-oauth-bearer',
          { custody: 'local', receipt: 'local:1' },
          { gateway },
        )
      },
      admitRequest(input) {
        admittedModels.push(input.modelID)
      },
      onFinalRequestPrepared: prepared,
      onCompletedFallbackRequest(input) {
        completed.push(input.bodyText)
      },
      billingRequest: (input) => ({
        sessionId: input.sessionID,
        credentialId: 'synthetic-credential-row',
        requestKind: input.kind,
        model: input.modelID,
        chargeBasis: 'subscription_included',
        cacheWarming: () => (scenario === 'answer' ? { on: true } : undefined),
      }),
    })
    const native = createNativeAnthropicAdapter({
      source,
      fetch: (async (url, init) => {
        sent.push(
          new Request(url instanceof Request ? url.url : url.toString(), init),
        )
        return scenario === 'reject'
          ? Response.json(
              {
                type: 'error',
                error: { message: `rejected ${PRIVATE_CREDIT}` },
              },
              { status: 429 },
            )
          : fallbackReply(FALLBACK_TARGET)
      }) as typeof fetch,
    })
    const host = new Host(native.adapter)
    const scope = scopeOf({ modelID: FALLBACK_SOURCE })
    const input = () =>
      hostRequest({ ...sonnetPayload(), model: FALLBACK_SOURCE, stream: true })
    try {
      const { attempt, final } = await host.run(scope, input())
      if (scenario === 'gateway moved')
        gateway = { ...gateway, origin: 'https://other.example' }
      if (scenario === 'new primary') await host.run(scope, input())
      const response = await native.adapter.rewriteResponse?.({
        ...attempt,
        attempt,
        request: final,
        response: fallbackReply(FALLBACK_SOURCE, true),
      })
      const text = await response?.text()
      expect(text).not.toContain(PRIVATE_CREDIT)
      expect(text?.match(/event: message_start/g)).toHaveLength(1)
      expect(text).toContain(`"model":"${FALLBACK_SOURCE}"`)
      if (scenario === 'gateway moved' || scenario === 'new primary') {
        expect(sent).toHaveLength(0)
        expect(text).toContain('"stop_reason":"refusal"')
        expect(completed).toEqual([])
        return
      }
      expect(authModels).toEqual([FALLBACK_SOURCE, FALLBACK_TARGET])
      expect(admittedModels).toEqual([FALLBACK_SOURCE, FALLBACK_TARGET])
      expect(sent).toHaveLength(1)
      const retry = sent[0]!
      expect(retry.url).toBe(final.url)
      expect(retry.redirect).toBe('error')
      expect(retry.headers.get('authorization')).toBe(
        'Bearer retry-oauth-bearer',
      )
      expect(retry.headers.get('x-gateway-test')).toBe('value')
      const physical = await retry.text()
      expect(JSON.parse(physical)).toMatchObject({
        model: FALLBACK_TARGET,
        fallback_credit_token: PRIVATE_CREDIT,
      })
      expect(await core.hasValidRequestBodySignature(physical)).toBe(true)
      expect(JSON.parse(physical)).not.toHaveProperty('thread')
      const original = await final.clone().text()
      const sameHeaders = (request: Request) =>
        [...request.headers].filter(([name]) => name !== 'authorization')
      expect(sameHeaders(retry)).toEqual(sameHeaders(final))
      expect(await core.withoutFallbackCredit(physical)).toBe(
        await signRequestBody(
          original.replace(FALLBACK_SOURCE, FALLBACK_TARGET),
        ),
      )
      expect(prepared.mock.calls).toHaveLength(2)
      for (const [entry] of prepared.mock.calls)
        expect(entry.bodyText).not.toContain(PRIVATE_CREDIT)
      expect(JSON.parse(prepared.mock.calls[1]![0].bodyText).model).toBe(
        FALLBACK_TARGET,
      )
      await until(() => reports.length >= 2)
      expect(reports.map(({ model }) => model)).toEqual([
        FALLBACK_SOURCE,
        FALLBACK_TARGET,
      ])
      expect(JSON.stringify(reports)).not.toContain(PRIVATE_CREDIT)
      if (scenario === 'answer') {
        expect(reports[1]?.cache).toEqual({
          ttl_ms: 300_000,
          warming: { on: true },
          chain: { continued: false, reason: 'not_chained' },
        })
        expect(text).toContain('the retry answered')
        expect(text).toContain('"input_tokens":25')
        expect(text).not.toContain('"stop_reason":"refusal"')
        expect(completed).toEqual([])
      } else {
        expect(reports[1]?.cache).toBeUndefined()
        expect(reports[0]?.fallback).toMatchObject({
          host_request_id: expect.any(String),
          role: 'refused',
        })
        expect(reports[1]).toMatchObject({ outcome: 'failed' })
        expect(reports[1]).not.toHaveProperty('fallback')
        expect(text).toContain('"stop_reason":"refusal"')
        expect(text).not.toContain('the retry answered')
        expect(completed).toEqual([])
      }
    } finally {
      native.dispose()
    }
  },
)

test.each([
  ['title kind', scopeOf({ kind: 'title' }), false],
  ['title agent', scopeOf({ agent: 'title' }), false],
  ['compaction', scopeOf({ agent: 'compaction' }), false],
  ['cachekeep', scopeOf({ agent: 'cachekeep' }), false],
  ['lane start', scopeOf(), true],
] as const)(
  'OpenCode 2 client fallback does not retry %s',
  async (_label, scope, laneStart) => {
    const send = spyOn(
      { run: async () => fallbackReply(FALLBACK_TARGET) },
      'run',
    )
    const native = createNativeAnthropicAdapter({
      source: makeSource().source,
      fetch: send as unknown as typeof fetch,
    })
    try {
      const { attempt, final } = await new Host(native.adapter).run(
        { ...scope, modelID: FALLBACK_SOURCE },
        hostRequest(
          { ...sonnetPayload(), model: FALLBACK_SOURCE, stream: true },
          laneStart
            ? { headers: { [LANE_START_REQUEST_HEADER]: '1' } }
            : undefined,
        ),
      )
      const response = await native.adapter.rewriteResponse?.({
        ...attempt,
        attempt,
        request: final,
        response: fallbackReply(FALLBACK_SOURCE, true),
      })
      const text = await response?.text()
      expect(text).toContain('"stop_reason":"refusal"')
      expect(text).not.toContain(PRIVATE_CREDIT)
      expect(send).not.toHaveBeenCalled()
    } finally {
      native.dispose()
    }
  },
)

test('OpenCode 2 bills the sent model on a routed title, not on a routed Prime', async () => {
  const reports: core.AnthropicBillingReport[] = []
  const { source } = makeSource({
    billingRequest: (input) =>
      input.agent === 'prime'
        ? undefined
        : {
            sessionId: input.sessionID,
            credentialId: 'synthetic-credential-row',
            requestKind: input.kind,
            model: input.modelID,
            onReport: (report) => reports.push(report),
          },
  })
  const native = createNativeAnthropicAdapter({ source })
  const host = new Host(native.adapter)
  try {
    for (const agent of ['title', 'prime']) {
      const { attempt, final } = await host.run(
        scopeOf({ modelID: FALLBACK_SOURCE, agent }),
        hostRequest({
          ...sonnetPayload(),
          model: 'claude-opus-5',
          stream: true,
        }),
      )
      const response = await native.adapter.rewriteResponse?.({
        ...attempt,
        request: final,
        attempt,
        response: fallbackReply('claude-opus-5'),
      })
      await response?.text()
    }
    await until(() => reports.length >= 1)
    expect(reports.map(({ model }) => model)).toEqual(['claude-opus-5'])
  } finally {
    native.dispose()
  }
})

function cacheDiagnosticsHost() {
  const wire = createNativeWirePolicy()
  const { source } = makeSource({
    requestOptions: (input) =>
      wire.requestOptions(input, {
        policyStorage: {},
      } as core.NativeAccountSnapshot),
    responseOptions: wire.responseOptions,
    forgetSession: wire.forgetSession,
  })
  const native = createNativeAnthropicAdapter({ source })
  return { native, host: new Host(native.adapter) }
}

const diagnosticsMessage = (id: string) => ({
  id,
  type: 'message',
  model: 'claude-sonnet-5',
  content: [{ type: 'text', text: 'Do not include this reply in diagnostics' }],
  usage: {
    input_tokens: 20,
    cache_read_input_tokens: 4,
    cache_creation_input_tokens: 8,
    cache_creation: {
      ephemeral_5m_input_tokens: 8,
      ephemeral_1h_input_tokens: 0,
    },
  },
  diagnostics: null,
})

test('OpenCode 2 delivers the reply and captures its ID even while the diagnostics hash is pending', async () => {
  const { native, host } = cacheDiagnosticsHost()
  const hash = core.getCacheDiagnosticsBetas
  const pending = Promise.withResolvers<void>()
  const hashSpy = spyOn(core, 'getCacheDiagnosticsBetas').mockImplementation(
    async (headers) => {
      await pending.promise
      return hash(headers)
    },
  )
  const debug = spyOn(core.logger, 'debug').mockImplementation(() => {})
  const send = () =>
    host.run(scopeOf(), hostRequest({ ...sonnetPayload(), stream: false }))
  let reading: Promise<unknown> | undefined
  try {
    const { attempt, final } = await send()
    expect(hashSpy).toHaveBeenCalledTimes(1)
    let delivered: unknown
    reading = Promise.resolve(
      native.adapter.rewriteResponse?.({
        ...attempt,
        attempt,
        request: final,
        response: Response.json(diagnosticsMessage('msg_pending_hash')),
      }),
    )
      .then((response) => response?.json())
      .then((message) => (delivered = message))
    await until(() => delivered !== undefined)
    expect(delivered).toHaveProperty('id', 'msg_pending_hash')
    expect((await bodyOf((await send()).final)).diagnostics).toEqual({
      previous_message_id: 'msg_pending_hash',
    })
    const logged = () =>
      debug.mock.calls.some(
        ([channel, line]) =>
          channel === 'cache-diagnostics' &&
          line.startsWith('MC-CACHE-DIAG ') &&
          line.includes('"message_id":"msg_pending_hash"'),
      )
    expect(logged()).toBe(false)
    pending.resolve()
    await until(logged)
  } finally {
    pending.resolve()
    await reading
    hashSpy.mockRestore()
    debug.mockRestore()
    native.dispose()
  }
})

test('OpenCode 2 links the next request to a reply without detailed cache usage', async () => {
  const { native, host } = cacheDiagnosticsHost()
  const send = () =>
    host.run(scopeOf(), hostRequest({ ...sonnetPayload(), stream: true }))
  const debug = spyOn(core.logger, 'debug').mockImplementation(() => {})
  try {
    const { attempt, final } = await send()
    const message = diagnosticsMessage('msg_without_breakdown')
    const { cache_creation: _omitted, ...usage } = message.usage
    await (
      await native.adapter.rewriteResponse?.({
        ...attempt,
        attempt,
        request: final,
        response: new Response(
          sse('message_start', {
            type: 'message_start',
            message: { ...message, usage },
          }) + sse('message_stop', { type: 'message_stop' }),
        ),
      })
    )?.text()
    expect((await bodyOf((await send()).final)).diagnostics).toEqual({
      previous_message_id: 'msg_without_breakdown',
    })
    expect(
      debug.mock.calls.some(([, line]) => line.startsWith('MC-CACHE-DIAG ')),
    ).toBe(false)
  } finally {
    debug.mockRestore()
    native.dispose()
  }
})

test('OpenCode 2 sends null first, then the previous Claude response ID in cache diagnostics', async () => {
  const { native, host } = cacheDiagnosticsHost()
  const scope = scopeOf({ sessionID: 'ses_diagnostics_chain' })
  const send = (stream: boolean) =>
    host.run(scope, hostRequest({ ...sonnetPayload(), stream }))
  const observe = async (
    { attempt, final }: Awaited<ReturnType<typeof send>>,
    response: Response,
  ) => {
    await (
      await native.adapter.rewriteResponse?.({
        ...attempt,
        attempt,
        request: final,
        response,
      })
    )?.text()
  }
  try {
    const first = await send(true)
    expect(first.final.headers.get('anthropic-beta')?.split(',')).toContain(
      'cache-diagnosis-2026-04-07',
    )
    expect((await bodyOf(first.final)).diagnostics).toEqual({
      previous_message_id: null,
    })
    await observe(
      first,
      new Response(
        sse('message_start', {
          type: 'message_start',
          message: diagnosticsMessage('msg_sse'),
        }) + sse('message_stop', { type: 'message_stop' }),
      ),
    )
    const second = await send(false)
    expect((await bodyOf(second.final)).diagnostics).toEqual({
      previous_message_id: 'msg_sse',
    })
    await observe(second, Response.json(diagnosticsMessage('msg_json')))
    const third = await send(true)
    expect((await bodyOf(third.final)).diagnostics).toEqual({
      previous_message_id: 'msg_json',
    })
    native.forgetSession(scope.sessionID)
    expect((await bodyOf((await send(true)).final)).diagnostics).toEqual({
      previous_message_id: null,
    })
  } finally {
    native.dispose()
  }
})

test('OpenCode 2 logs cache diagnostics at debug level and one beta list per sent hash', async () => {
  const { native, host } = cacheDiagnosticsHost()
  const debug = spyOn(core.logger, 'debug').mockImplementation(() => {})
  const scope = scopeOf({ sessionID: 'ses_diagnostics_logs' })
  try {
    let expectedBetas: string[] = []
    for (const id of ['msg_first', 'msg_second']) {
      const { attempt, final } = await host.run(
        scope,
        hostRequest({ ...sonnetPayload(), stream: false }),
      )
      const sentBetas = final.headers.get('anthropic-beta')?.split(',').sort()
      if (!sentBetas) throw new Error('Missing sent betas')
      if (id === 'msg_first') expectedBetas = sentBetas
      else expect(sentBetas).toEqual(expectedBetas)
      await (
        await native.adapter.rewriteResponse?.({
          ...attempt,
          attempt,
          request: final,
          response: Response.json(diagnosticsMessage(id)),
        })
      )?.text()
    }
    const lines = debug.mock.calls
      .filter(([channel]) => channel === 'cache-diagnostics')
      .map(([, message]) => message)
    const prefix = 'MC-CACHE-DIAG '
    const betaPrefix = 'MC-CACHE-DIAG-BETAS '
    const records = lines
      .filter((line) => line.startsWith(prefix))
      .map((line) => JSON.parse(line.slice(prefix.length)))
    const hash = Bun.hash
      .xxHash64(expectedBetas.join(','))
      .toString(16)
      .padStart(16, '0')
    expect(records).toEqual(
      ['msg_first', 'msg_second'].map((id, index) => ({
        v: 2,
        source: 'turn',
        account_id: 'acct-local',
        synthetic: false,
        betas_hash: hash,
        session_id: scope.sessionID,
        ts_ms_received: expect.any(Number),
        model: scope.modelID,
        is_subagent: false,
        // When no cache lifetime is configured, OpenCode 2 now sends five minutes.
        ttl_sent: '5m',
        cache_read: 4,
        cache_creation: 8,
        input_tokens: 20,
        ephemeral_5m_tokens: 8,
        ephemeral_1h_tokens: 0,
        message_id: id,
        previous_message_id: index === 0 ? null : 'msg_first',
        diag_state: 'server_null',
      })),
    )
    expect(lines.filter((line) => line.startsWith(betaPrefix))).toEqual([
      `${betaPrefix}${JSON.stringify({ hash, betas: expectedBetas })}`,
    ])
  } finally {
    debug.mockRestore()
    native.dispose()
  }
})

const PREFIXED_STREAM = [
  sse('message_start', {
    type: 'message_start',
    message: {
      id: 'msg_01',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5',
      content: [],
      usage: {
        input_tokens: 120,
        cache_read_input_tokens: 64,
        output_tokens: 1,
      },
    },
  }),
  sse('ping', { type: 'ping' }),
  sse('content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: {
      type: 'tool_use',
      id: 'toolu_02',
      name: 'mcp_Bash',
      input: {},
    },
  }),
  sse('content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' },
  }),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
  sse('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'tool_use' },
    usage: { output_tokens: 18 },
  }),
  sse('message_stop', { type: 'message_stop' }),
]

/** Splits a stream into deliberately awkward chunks, mid-name included. */
function streamOf(text: string, onCancel?: (reason: unknown) => void) {
  const bytes = new TextEncoder().encode(text)
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close()
        return
      }
      const end = Math.min(bytes.length, offset + 37)
      controller.enqueue(bytes.slice(offset, end))
      offset = end
    },
    cancel(reason) {
      onCancel?.(reason)
    },
  })
}

function sseResponse(text: string, onCancel?: (reason: unknown) => void) {
  return new Response(streamOf(text, onCancel), {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'request-id': 'req_011CTestUpstream000000001',
      'anthropic-ratelimit-unified-status': 'allowed',
      'anthropic-ratelimit-unified-5h-utilization': '0.42',
    },
  })
}

test('OpenCode 2 logs timing but not reply content without routing billing', async () => {
  delete globals[routingKey]
  const { source } = makeSource()
  const native = createNativeAnthropicAdapter({ source })
  const level = core.getLogLevel()
  const records: core.LogTestRecord[] = []
  core.setLogLevel('debug')
  core.__setLogTestSink((record) => records.push(record))
  try {
    const host = new Host(native.adapter)
    const started = await host.begin(scopeOf())
    const { attempt } = started
    native.bindHostAttempt(attempt, 1, 'oc2-timing-request')
    const final = await host.send(
      started,
      hostRequest({ ...sonnetPayload(), stream: true }),
    )
    const privateText = 'private streamed OpenCode reply'
    const upstream = sseResponse(
      [
        {
          type: 'message_start',
          message: { id: 'msg_private', model: 'claude-opus-5' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: privateText },
        },
        { type: 'message_stop' },
      ]
        .map(
          (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join(''),
    )
    const response = await native.adapter.rewriteResponse?.({
      ...attempt,
      request: final,
      response: upstream,
      attempt,
    })
    expect(await response?.text()).toContain(privateText)
    const timing = records.filter(
      (record) => record.channel === 'stream-timing',
    )
    expect(timing).toHaveLength(1)
    expect(timing[0]).toMatchObject({
      level: 'debug',
      message: expect.stringMatching(
        /^request=oc2-timing-request model=claude-opus-5 status=200 encoding=none send_to_headers_ms=\d+ .*text_deltas=1 thinking_deltas=0 stream_ms=\d+ outcome=complete$/,
      ),
      payload: {
        session: scopeOf().sessionID,
        blocks: [{ kind: 'text', frames: 1, chars: privateText.length }],
      },
    })
    expect(JSON.stringify(timing)).not.toContain(privateText)
    expect(JSON.stringify(timing)).not.toContain('msg_private')
  } finally {
    core.__setLogTestSink(null)
    core.setLogLevel(level)
    native.dispose()
  }
})

test.each(['completed', 'cut', 'failed', 'transport'] as const)(
  'bills the physical OpenCode 2 attempt, including cache chain: %s',
  async (outcome) => {
    const completed = outcome === 'completed'
    const reports: Record<string, unknown>[] = []
    const sessionID = `ses_physical_billing_${outcome}`
    globals[routingKey] = (sessionId: string) => ({
      report: (payload: Record<string, unknown>) => {
        if (sessionId === sessionID && payload.kind === 'billing')
          reports.push(payload)
      },
    })
    const { source } = makeSource({
      billingRequest: (input) => ({
        sessionId: input.sessionID,
        credentialId: input.provenance.receipt,
        accountId: ACCOUNT_UUID,
        model: input.modelID,
        requestKind: input.kind,
        chargeBasis: 'subscription_included',
      }),
    })
    const native = createNativeAnthropicAdapter({ source })
    try {
      const host = new Host(native.adapter)
      const { attempt, final } = await host.run(
        scopeOf({ sessionID }),
        hostRequest(sonnetPayload()),
      )
      if (outcome !== 'transport') {
        const upstream =
          outcome === 'failed'
            ? Response.json({ type: 'error' }, { status: 503 })
            : sseResponse(
                outcome === 'cut'
                  ? (PREFIXED_STREAM[0] ?? '')
                  : PREFIXED_STREAM.join(''),
              )
        const response = await native.adapter.rewriteResponse?.({
          ...attempt,
          request: final,
          response: core.copyStreamResponseTiming(
            upstream,
            upstream,
            performance.now() - 40,
          ),
          attempt,
        })
        if (outcome === 'cut') {
          if (!response) throw new Error('Missing billing response')
          await expect(response.text()).rejects.toMatchObject({
            code: 'ECONNRESET',
            diagnostics: {
              response_headers: {
                'request-id': 'req_011CTestUpstream000000001',
              },
              response_bytes: Buffer.byteLength(PREFIXED_STREAM[0] ?? ''),
              sse_events: 1,
              send_to_headers_ms: expect.any(Number),
              timing_source: 'physical_fetch',
              headers_to_eof_ms: expect.any(Number),
            },
          })
        } else await response?.text()
      }
      await native.adapter.onAttemptEnd?.(attempt, {
        outputStarted: completed,
      })
      await Bun.sleep(10)
      expect(reports).toHaveLength(1)
      expect(reports[0]).toMatchObject({
        kind: 'billing',
        attempt_id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
        credential_id: 'local:acct-local',
        account_id: ACCOUNT_UUID,
        outcome: completed
          ? 'completed'
          : outcome === 'transport'
            ? 'failed'
            : outcome,
        cache: { chain: { continued: false, reason: 'first' } },
      })
      expect(reports[0]).not.toHaveProperty('cacheChain')
      if (outcome === 'failed' || outcome === 'transport')
        expect(reports[0]?.cache).toEqual({
          chain: { continued: false, reason: 'first' },
        })
      if (completed)
        expect(reports[0]).toMatchObject({
          provider_response_id: 'msg_01',
          provider_request_id: 'req_011CTestUpstream000000001',
          usage: { input: 120, output: 18, cache_read: 64 },
        })
      if (outcome === 'cut')
        expect(reports[0]?.usage).not.toHaveProperty('output')
      if (outcome === 'failed') expect(reports[0]?.status).toBe(503)
    } finally {
      native.dispose()
    }
  },
)

test('a same-login OpenCode 2 retry that prepares again still reports the failed send history change', async () => {
  const sessionID = 'ses_billing_reprepared_retry'
  const scope = scopeOf({ sessionID, modelID: FALLBACK_SOURCE })
  const reports: BillingAccessorRow[] = []
  globals[routingKey] = (sessionId: string) => ({
    report: (report: BillingAccessorRow) => {
      if (sessionId === sessionID && report.kind === 'billing')
        reports.push(report)
    },
  })
  const { source } = makeSource({
    billingRequest: (input) => ({
      sessionId: input.sessionID,
      credentialId: input.provenance.receipt,
      model: input.modelID,
      requestKind: input.kind,
      chargeBasis: 'subscription_included',
    }),
  })
  const native = createNativeAnthropicAdapter({ source })
  const host = new Host(native.adapter)
  const prepare = (
    messages: { role: string; content: string }[],
    phase?: ChooseAccountInput['phase'],
  ) =>
    host.run(
      scope,
      hostRequest({
        model: FALLBACK_SOURCE,
        stream: true,
        max_tokens: 100,
        messages,
      }),
      phase,
    )
  const consume = async (
    { attempt, final }: Awaited<ReturnType<typeof prepare>>,
    response: Response,
  ) => {
    const observed = await native.adapter.rewriteResponse?.({
      ...attempt,
      attempt,
      request: final,
      response,
    })
    await observed?.text()
  }
  try {
    await consume(
      await prepare([{ role: 'user', content: 'original' }]),
      fallbackReply(FALLBACK_SOURCE),
    )
    const messages = [
      { role: 'user', content: 'edited original' },
      { role: 'assistant', content: 'the retry answered' },
      { role: 'user', content: 'next' },
    ]
    const failed = await prepare(messages)
    const body = await failed.final.clone().text()
    expect(JSON.parse(body).thread).toEqual({ type: 'create' })
    await consume(failed, Response.json({ type: 'error' }, { status: 503 }))

    // The failed full send consumed the previous anchor, so a fresh prepare
    // has no anchor even though the body is unchanged. The tracker remembers
    // why the failed send could not continue, so the retry still reports the
    // history change instead of a first request.
    const retry = await prepare(messages, 'retry')
    expect(retry.attempt.accountId).toBe(failed.attempt.accountId)
    expect(await retry.final.clone().text()).toBe(body)
    await consume(retry, fallbackReply(FALLBACK_SOURCE))
    await until(() => reports.length >= 3)
    expect(reports.map(({ status, cache }) => [status, cache?.chain])).toEqual([
      [200, { continued: false, reason: 'first' }],
      [503, { continued: false, reason: 'history_changed' }],
      [200, { continued: false, reason: 'history_changed' }],
    ])
  } finally {
    native.dispose()
  }
})

test('billing attempt ids never repeat across plugin loads', async () => {
  const reports: Record<string, unknown>[] = []
  globals[routingKey] = () => ({
    report: (payload: Record<string, unknown>) => reports.push(payload),
  })
  const hostAttemptIds: string[] = []
  // Two plugin loads stand in for a server restart: each host numbers its
  // attempts from 1 again, so their host attempt ids are equal.
  for (let load = 0; load < 2; load++) {
    const { source } = makeSource({
      billingRequest: (input) => ({
        sessionId: input.sessionID,
        credentialId: input.provenance.receipt,
        accountId: ACCOUNT_UUID,
        model: input.modelID,
        requestKind: input.kind,
      }),
    })
    const native = createNativeAnthropicAdapter({ source })
    try {
      const host = new Host(native.adapter)
      const { attempt, final } = await host.run(
        scopeOf(),
        hostRequest(sonnetPayload()),
      )
      hostAttemptIds.push(attempt.attemptId)
      const response = await native.adapter.rewriteResponse?.({
        ...attempt,
        request: final,
        response: sseResponse(PREFIXED_STREAM.join('')),
        attempt,
      })
      await response?.text()
      await native.adapter.onAttemptEnd?.(attempt, { outputStarted: true })
      await Bun.sleep(10)
    } finally {
      native.dispose()
    }
  }
  expect(hostAttemptIds[0]).toBe(hostAttemptIds[1])
  expect(reports).toHaveLength(2)
  expect(reports[0]?.attempt_id).not.toBe(reports[1]?.attempt_id)
})

test.each([
  ['upstream success', 200, 'req_relaySuccess', undefined],
  ['upstream rejection', 401, 'req_relayRejection', 401],
  ['relay-local rejection', 401, null, null],
] as const)(
  'an abandoned relay response bills only a physical upstream send: %s',
  async (_label, status, requestId, billedStatus) => {
    const reports: Record<string, unknown>[] = []
    globals[routingKey] = () => ({
      report: (payload: Record<string, unknown>) => reports.push(payload),
    })
    const { source } = makeSource({
      authorize: () =>
        oauth(
          'sk-ant-oat01-test-relay',
          { custody: 'local', receipt: 'local:1' },
          {
            dispatch: {
              kind: 'http-relay',
              url: 'https://relay.example.test/send',
              token: 'relay-secret',
            },
          },
        ),
      billingRequest: (input) => ({
        sessionId: input.sessionID,
        credentialId: input.provenance.receipt,
        model: input.modelID,
        requestKind: input.kind,
      }),
    })
    const native = createNativeAnthropicAdapter({ source })
    try {
      const { attempt } = await new Host(native.adapter).run(
        scopeOf(),
        hostRequest(sonnetPayload()),
      )
      const hook = { signal: AbortSignal.abort() }
      const headers = new Headers(requestId ? { 'request-id': requestId } : {})
      native.adapter.quotaFromHeaders?.(headers, status, attempt, hook)
      await native.adapter.onAttemptEnd?.(
        attempt,
        { status, outputStarted: false },
        hook,
      )
      await Bun.sleep(10)
      if (billedStatus === null) expect(reports).toEqual([])
      else {
        expect(reports).toHaveLength(1)
        expect(reports[0]).toMatchObject({ kind: 'billing', outcome: 'failed' })
        expect(reports[0]?.status).toBe(billedStatus)
        if (billedStatus)
          expect(reports[0]?.provider_request_id).toBe(requestId)
      }
    } finally {
      native.dispose()
    }
  },
)

type InspectedBody = Record<string, unknown> & {
  tools: Array<{ name: string }>
  messages: Array<{ content: Array<Record<string, unknown>> }>
  system: Array<{ text: string }>
  metadata?: { user_id: string }
}
const bodyOf = async (request: Request) =>
  JSON.parse(await request.clone().text()) as InspectedBody

describe('OpenCode 2 native Anthropic adapter: request shape', () => {
  test.each(['oauth', 'api'] as const)(
    'service_tier follows the OpenCode 2 %s route',
    async (route) => {
      const { source } = makeSource({
        ...(route === 'api'
          ? {
              authorize: () =>
                apiKey('synthetic-key', { custody: 'api', receipt: 'api' }),
            }
          : {}),
      })
      const native = createNativeAnthropicAdapter({ source })
      try {
        const host = new Host(native.adapter)
        const payload = {
          ...sonnetPayload(),
          service_tier: route === 'oauth' ? 'auto' : 'standard_only',
        }
        const { final } = await host.run(scopeOf(), hostRequest(payload))
        const sent = await final.text()
        if (route === 'oauth') {
          expect(JSON.parse(sent)).not.toHaveProperty('service_tier')
          expect(await signRequestBody(resetBillingHeaderCCH(sent))).toBe(sent)
        } else {
          expect(JSON.parse(sent).service_tier).toBe('standard_only')
          expect(sent).toBe(JSON.stringify(payload))
        }
      } finally {
        native.dispose()
      }
    },
  )

  test('OC2 runner notes use the adapter session on OAuth and report API skips without changing bytes', async () => {
    const reports: unknown[] = []
    const hostModelId = 'claude-opus-5-5[1m]'
    globals[routingKey] = (sessionId: string) => {
      expect(sessionId).toBe('ses_runner_notes_oc2')
      return {
        turn_notes: () => [
          { after_tool_use_id: 'runner-call', text: 'Runner reminder' },
        ],
        report: (payload: unknown) => reports.push(payload),
      }
    }
    for (const route of ['oauth', 'api'] as const) {
      const { source } = makeSource({
        options: { turnEndNoteEnabled: true, turnEndNote: { tools: [] } },
        ...(route === 'api'
          ? {
              authorize: () =>
                apiKey('synthetic-key', { custody: 'api', receipt: 'api' }),
            }
          : {}),
      })
      const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
      const payload = {
        model: 'claude-opus-5-5',
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', name: 'board', id: 'runner-call', input: {} },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'runner-call',
                content: 'Done',
              },
            ],
          },
        ],
      }
      const { final } = await host.run(
        scopeOf({ modelID: hostModelId, sessionID: 'ses_runner_notes_oc2' }),
        hostRequest(payload),
      )
      const text = await final.text()
      if (route === 'api') expect(text).toBe(JSON.stringify(payload))
      else {
        expect(await signRequestBody(text)).toBe(text)
        expect(JSON.parse(text).messages.at(-1)).toEqual({
          role: 'system',
          clear_at: 'next_user_message',
          content: 'Runner reminder',
        })
        expect(final.headers.get('anthropic-beta')?.split(',')).toContain(
          'mid-conversation-system-clear-at-2026-08-21',
        )
      }
    }
    await Promise.resolve()
    expect(reports).toContainEqual({
      kind: 'turn_notes_supported',
      model: hostModelId,
      supported: true,
    })
    expect(reports).toContainEqual({
      kind: 'turn_note_skipped',
      after_tool_use_id: 'runner-call',
      reason: 'not_oauth',
    })
  })

  test('qualifying reply histories on an API proxy are byte-identical despite OAuth note settings', async () => {
    const { source } = makeSource({
      options: { turnEndNoteEnabled: true },
      authorize: () =>
        apiKey(
          'synthetic-api-key',
          { custody: 'api', receipt: 'api' },
          'https://proxy.invalid',
        ),
    })
    const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
    const payload = {
      model: 'claude-opus-5-5',
      messages: [
        { role: 'user', content: 'Question' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'A'.repeat(350) },
            { type: 'tool_use', name: 'board', id: 'a', input: {} },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'a', content: 'Done' }],
        },
      ],
    }
    const { final } = await host.run(
      scopeOf({ modelID: payload.model }),
      hostRequest(payload),
    )
    expect(await final.text()).toBe(JSON.stringify(payload))
  })

  test('turn-end note N N+1 N+2 retain signed history prefixes through the native wire policy', async () => {
    const wire = createNativeWirePolicy()
    const { source } = makeSource({
      requestOptions: (input) =>
        wire.requestOptions(
          input as any,
          {
            policyStorage: {
              turnEndNote: { tools: ['board'] },
              claudeCache: { enabled: true, mode: 'automatic' },
            },
          } as any,
        ),
    })
    const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
    const note = {
      role: 'system',
      clear_at: 'next_user_message',
      content:
        'Your reply above has already reached the user. The tool call after it was housekeeping and changed nothing they need to know. Do not repeat, summarize or rewrite that reply. If no new work remains, end the turn without restating anything.',
    }
    const pair = (id: string) => [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'A'.repeat(350) },
          { type: 'tool_use', name: 'board', id, input: {} },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: 'Done' }],
      },
    ]
    const messages: unknown[] = [
      { role: 'user', content: 'Question' },
      ...pair('a'),
    ]
    const outputs: any[] = []
    for (const id of ['a', 'b', 'c']) {
      if (id !== 'a')
        messages.push(
          { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
          { role: 'user', content: `Next ${id}` },
          ...pair(id),
        )
      const payload = {
        model: 'claude-opus-5-5',
        stream: true,
        max_tokens: 16000,
        messages,
        tools:
          id === 'a'
            ? [{ name: 'board', input_schema: { type: 'object' } }]
            : [],
      }
      const { final } = await host.run(
        scopeOf({ modelID: payload.model }),
        hostRequest(payload),
      )
      const text = await final.clone().text()
      expect(await signRequestBody(text)).toBe(text)
      const body = JSON.parse(text)
      expect(body.messages.at(-1)).toEqual(note)
      expect(final.headers.get('anthropic-beta')?.split(',')).toContain(
        'mid-conversation-system-clear-at-2026-08-21',
      )
      for (const previous of outputs) {
        expect(
          JSON.stringify(body.messages.slice(0, previous.messages.length)),
        ).toBe(JSON.stringify(previous.messages))
        const { messages: _m, system: _s, tools: _t, ...fields } = body
        const { messages: _pm, system: _ps, tools: _pt, ...initial } = previous
        expect(fields).toEqual(initial)
        expect(body.system.slice(1)).toEqual(previous.system.slice(1))
        expect(
          body.system[0].text.replace(/cch=[0-9a-f]{5}/, 'cch=00000'),
        ).toBe(previous.system[0].text.replace(/cch=[0-9a-f]{5}/, 'cch=00000'))
      }
      outputs.push(body)
    }
    expect(
      outputs[2].messages.filter((message: any) => message.clear_at),
    ).toHaveLength(3)
  })

  test('logs one INFO record with only validated metadata for each server fallback step', async () => {
    const wire = createNativeWirePolicy()
    const prepared: Array<{ attemptId: string; bodyText: string }> = []
    const { source } = makeSource({
      requestOptions: (input) =>
        wire.requestOptions(input, {
          policyStorage: {},
          refusalFallbackMode: 'server',
        } as core.NativeAccountSnapshot),
      responseOptions: wire.responseOptions,
      onRequestPrepared(input) {
        prepared.push(input)
      },
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const info = spyOn(core.logger, 'info').mockImplementation(() => {})
    const requestedModel = 'claude-opus-5-5'
    const servedModel = 'claude-opus-4-8'
    const responseText = 'Distinctive fallback response text, not log data'
    const stopReasonText = 'Unrecognized stop reason, not log data'
    const iterations = [
      {
        model: requestedModel,
        input_tokens: 100,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 390,
        cache_creation: {
          ephemeral_5m_input_tokens: 90,
          ephemeral_1h_input_tokens: 300,
        },
      },
      {
        model: servedModel,
        input_tokens: 120,
        output_tokens: 80,
        cache_read_input_tokens: 380,
        cache_creation_input_tokens: 10,
      },
    ]
    const scope = scopeOf({ modelID: `${requestedModel}[1m]` })
    try {
      for (const step of ['handoff', 'sticky', 'primary', 'dated-alias']) {
        const modelID =
          step === 'dated-alias' ? 'claude-haiku-4-5' : scope.modelID
        const { attempt, final } = await host.run(
          { ...scope, modelID },
          hostRequest({ ...sonnetPayload(), model: modelID, stream: true }),
        )
        if (step === 'primary') {
          expect(await final.clone().json()).toMatchObject({
            fallbacks: 'default',
          })
          expect(prepared.at(-1)?.attemptId).toBe(attempt.attemptId)
          expect(JSON.parse(prepared.at(-1)?.bodyText ?? '{}')).toMatchObject({
            fallbacks: 'default',
          })
        }
        const frames = [
          sse('message_start', {
            type: 'message_start',
            message: {
              model:
                step === 'sticky'
                  ? servedModel
                  : step === 'dated-alias'
                    ? 'claude-haiku-4-5-20251001'
                    : requestedModel,
            },
          }),
          ...(step === 'handoff'
            ? [
                sse('content_block_start', {
                  type: 'content_block_start',
                  index: 0,
                  content_block: {
                    type: 'fallback',
                    from: { model: requestedModel },
                    to: { model: servedModel },
                  },
                }),
                sse('content_block_stop', {
                  type: 'content_block_stop',
                  index: 0,
                }),
              ]
            : []),
          sse('content_block_start', {
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'text', text: '' },
          }),
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'text_delta', text: responseText },
          }),
          sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
          sse('message_delta', {
            type: 'message_delta',
            delta: {
              stop_reason: step === 'sticky' ? stopReasonText : 'end_turn',
            },
            usage: {
              iterations:
                step === 'handoff' || step === 'sticky'
                  ? [
                      { ...iterations[0], type: 'message', text: responseText },
                      { ...iterations[1], type: 'fallback_message' },
                    ]
                  : [],
            },
          }),
          sse('message_stop', { type: 'message_stop' }),
        ]
        const response = await native.adapter.rewriteResponse?.({
          ...attempt,
          attempt,
          request: final,
          response: sseResponse(frames.join('')),
        })
        expect(await response?.text()).toContain(responseText)
      }
      const records = info.mock.calls.filter(
        ([channel]) => channel === 'server-fallback',
      )
      expect(records.map(([, , payload]) => payload)).toEqual(
        [true, false].map((handoff) => ({
          session: scope.sessionID,
          requestedModel: scope.modelID,
          servedModel,
          handoff,
          stopReason: handoff ? 'end_turn' : 'unknown',
          iterations,
        })),
      )
      expect(JSON.stringify(records)).not.toContain(responseText)
      expect(JSON.stringify(records)).not.toContain(stopReasonText)
    } finally {
      info.mockRestore()
      native.dispose()
    }
  })

  test('OAuth send carries the Claude Code wire shape, signed body and betas', async () => {
    const { source } = makeSource()
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)

    const { final } = await host.run(scopeOf(), hostRequest(sonnetPayload()))

    expect(final.method).toBe('POST')
    expect(new URL(final.url).searchParams.get('beta')).toBe('true')
    expect(final.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-local-token',
    )
    expect(final.headers.get('x-api-key')).toBeNull()
    expect(final.headers.get('user-agent')).toBe(USER_AGENT)
    expect(final.headers.get('x-app')).toBe('cli')
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) =>
        Response.json({ encoding: request.headers.get('accept-encoding') }),
    })
    try {
      const wire = await fetch(`${server.url}v1/messages`, {
        method: final.method,
        headers: final.headers,
        body: await final.clone().arrayBuffer(),
      })
      const received = (await wire.json()) as { encoding: string | null }
      expect(received.encoding).toBe(core.CLAUDE_CODE_ACCEPT_ENCODING)
    } finally {
      await server.stop(true)
    }
    expect(final.headers.get('x-claude-code-session-id')).toBe(
      IDENTITY.sessionId,
    )
    const betas = final.headers.get('anthropic-beta')?.split(',') ?? []
    expect(betas).toContain('oauth-2025-04-20')
    expect(betas).toContain('fine-grained-tool-streaming-2025-05-14')

    const text = await final.clone().text()
    const body = JSON.parse(text)
    expect(body.tools.map((tool: { name: string }) => tool.name)).toEqual([
      'mcp_Bash',
      'mcp_Read',
    ])
    expect(body.tool_choice).toEqual({ type: 'tool', name: 'mcp_Bash' })
    expect(body.messages[1].content[1].name).toBe('mcp_Bash')
    expect(body.thinking).toEqual({ ...CLAUDE_SONNET_5_ADAPTIVE_THINKING })
    expect(body.system[0]?.text).toMatch(
      /^x-anthropic-billing-header: .*cch=[0-9a-f]{5};/,
    )
    expect(body.system[1].text).toBe(CLAUDE_CODE_IDENTITY)
    if (!body.metadata) throw new Error('OAuth body has no billing metadata')
    expect(JSON.parse(body.metadata.user_id).account_uuid).toBe(ACCOUNT_UUID)
    // Re-signing a correctly signed body reproduces it exactly; the tampered
    // companion shows the comparison can fail.
    expect(await signRequestBody(text)).toBe(text)
    const tampered = text.replace('List the repo files.', 'List all files.')
    expect(await signRequestBody(tampered)).not.toBe(tampered)
  })

  test('Fable 5.2 uses adaptive thinking and default medium effort on OC2', async () => {
    const plan = markOpenCodeEffortTransitions([
      {
        info: {
          id: 'u1',
          sessionID: 'ses_fable52',
          role: 'user',
          model: { providerID: 'anthropic', modelID: 'claude-fable-5-2' },
        },
        parts: [{ type: 'text', text: 'Hello' }],
      },
    ])!
    expect(plan?.baseline).toBe('medium')
    const { source } = makeSource({
      options: {
        midConversationEffortEnabled: true,
        midConversationEffortPlan: encodeOpenCodeEffortPlan(plan),
        fastModeEnabled: true,
      },
    })
    const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
    const { final } = await host.run(
      scopeOf({ modelID: 'claude-fable-5-2' }),
      hostRequest({ ...opus55Payload(), model: 'claude-fable-5-2' }),
    )
    const body = await bodyOf(final)
    expect(body.tool_choice).toBeUndefined()
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(body.output_config).toEqual({ effort: 'medium' })
    expect(body.speed).toBeUndefined()
  })

  test('Opus 5.5 drops the forced tool choice and keeps adaptive thinking', async () => {
    const { source } = makeSource()
    const host = new Host(createNativeAnthropicAdapter({ source }).adapter)

    const { final } = await host.run(
      scopeOf({ modelID: 'claude-opus-5-5' }),
      hostRequest(opus55Payload()),
    )
    const body = await bodyOf(final)

    expect(body.tool_choice).toBeUndefined()
    expect(body.thinking).toEqual({ ...CLAUDE_OPUS_5_5_ADAPTIVE_THINKING })
    expect(body.tools[0]?.name).toBe('mcp_Bash')
  })

  test.each(['claude-opus-5-6', 'claude-sonnet-5-6'])(
    '%s strips unsupported sampling and forced tool choice on OC2',
    async (model) => {
      const { source } = makeSource()
      const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
      const { final } = await host.run(
        scopeOf({ modelID: model }),
        hostRequest({
          ...opus55Payload(),
          model,
          temperature: 0.3,
          top_p: 0.8,
          top_k: 25,
        }),
      )
      const body = await bodyOf(final)
      expect(body.temperature).toBeUndefined()
      expect(body.top_p).toBeUndefined()
      expect(body.top_k).toBeUndefined()
      expect(body.tool_choice).toBeUndefined()
      expect(body.thinking).toEqual({
        type: 'adaptive',
        display: 'summarized',
        block_binding: { prefix_mismatch_behavior: 'drop_block' },
      })
    },
  )

  test.each([
    ['claude-haiku-5-5', 'adaptive', 'low'],
    ['claude-mythos-5-2', 'adaptive', 'low'],
    ['claude-haiku-5-5', 'disabled', 'high'],
    ['claude-opus-5', 'adaptive', 'low'],
    ['claude-opus-5', 'disabled', 'high'],
    ['claude-mythos-5-1', 'adaptive', 'low'],
  ] as const)(
    '%s with %s thinking keeps top-level effort at %s on OC2',
    async (model, thinking, expectedEffort) => {
      const user = (id: string, variant: string, text: string) => ({
        info: {
          id,
          sessionID: 'ses_effort',
          role: 'user',
          model: { providerID: 'anthropic', modelID: model, variant },
        },
        parts: [{ type: 'text', text }],
      })
      const messages = [
        user('u1', 'low', 'first'),
        {
          info: { id: 'a1', sessionID: 'ses_effort', role: 'assistant' },
          parts: [{ type: 'text', text: 'answer' }],
        },
        user('u2', 'high', 'second'),
      ]
      const plan = markOpenCodeEffortTransitions(messages)
      const { source } = makeSource({
        options: {
          midConversationEffortEnabled: true,
          ...(plan && {
            midConversationEffortPlan: encodeOpenCodeEffortPlan(plan),
          }),
        },
      })
      const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
      const { final } = await host.run(
        scopeOf({ modelID: model }),
        hostRequest({
          model,
          max_tokens: 1024,
          thinking: { type: thinking },
          output_config: { effort: 'high' },
          messages: messages.map(({ info, parts }) => ({
            role: info.role,
            content: parts,
          })),
        }),
      )
      const body = await bodyOf(final)
      expect(body.thinking).toMatchObject({ type: thinking })
      expect(body.output_config).toEqual({ effort: expectedEffort })
      const expectedMessages = [
        { role: 'user', content: [{ type: 'text', text: 'first' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
        ...(thinking === 'adaptive'
          ? [{ role: 'system', content: [], output_config: { effort: 'high' } }]
          : []),
        { role: 'user', content: [{ type: 'text', text: 'second' }] },
      ]
      expect(body.messages).toEqual(expectedMessages)
      if (thinking === 'adaptive') {
        expect(final.headers.get('anthropic-beta')?.split(',')).toContain(
          core.PER_TURN_CONTROL_BETA,
        )
      }
    },
  )

  test('OpenCode 2 applies custom proxy headers to API keys but not Claude sign-in', async () => {
    const { source } = makeSource({
      authorize: (scope) =>
        scope.sessionID === 'ses_paid'
          ? apiKey('sk-ant-api03-row-key', { custody: 'api', receipt: 'api' })
          : oauth('sk-ant-oat01-local-token', {
              custody: 'local',
              receipt: 'local',
            }),
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const previous = process.env.ANTHROPIC_CUSTOM_HEADERS
    try {
      process.env.ANTHROPIC_CUSTOM_HEADERS = 'x-proxy-metadata: configured'
      const paid = await host.run(
        scopeOf({ sessionID: 'ses_paid' }),
        hostRequest(sonnetPayload()),
      )
      const signedIn = await host.run(scopeOf(), hostRequest(sonnetPayload()))
      expect(paid.final.headers.get('x-proxy-metadata')).toBe('configured')
      expect(signedIn.final.headers.get('x-proxy-metadata')).toBeNull()
      expect(signedIn.final.headers.get('x-host-trace')).toBe('trace-7')
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_CUSTOM_HEADERS
      else process.env.ANTHROPIC_CUSTOM_HEADERS = previous
      native.dispose()
    }
  })

  test('API route gains no OAuth persona, prefix, betas or signature', async () => {
    const { source, seen } = makeSource({
      authorize: () =>
        apiKey(
          'sk-ant-api03-row-key',
          { custody: 'api', receipt: 'api:row-2' },
          'https://gateway.example.com/anthropic',
        ),
    })
    const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
    const payload = sonnetPayload()

    const { final } = await host.run(
      scopeOf(),
      hostRequest(payload, {
        headers: {
          'anthropic-beta':
            'fine-grained-tool-streaming-2025-05-14,fine-grained-tool-streaming-2025-05-14',
        },
      }),
    )

    expect(final.url).toBe(
      'https://gateway.example.com/anthropic/v1/messages?beta=true',
    )
    expect(final.headers.get('x-api-key')).toBe('sk-ant-api03-row-key')
    expect(final.headers.get('authorization')).toBeNull()
    expect(final.headers.get('user-agent')).toBe(
      'opencode/2.0.22 ai-sdk/anthropic',
    )
    expect(final.headers.get('x-app')).toBeNull()
    expect(final.headers.get('x-claude-code-session-id')).toBeNull()
    expect(final.headers.get('x-claude-1p-request-class')).toBeNull()
    expect(final.headers.get('anthropic-beta')).toBe(
      'fine-grained-tool-streaming-2025-05-14',
    )
    expect(await final.clone().text()).toBe(JSON.stringify(payload))
    expect(seen.requestOptions).toHaveLength(0)
  })

  test.each([SERVER_FALLBACK_MARKER_TEXT, '[cleared]'])(
    'API route strips incoming OAuth-only betas, fallback opt-in and fallback markers with thinking text %j',
    async (thinking) => {
      const { source } = makeSource({
        authorize: () =>
          apiKey(
            'sk-ant-api03-row-key',
            { custody: 'api', receipt: 'api:row-2' },
            'https://gateway.example.com/anthropic',
          ),
      })
      const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
      const clean = sonnetPayload()
      // Replaying an OAuth-served conversation on an API route must remove
      // its safety-fallback opt-in and stored assistant fallback marker.
      const contaminated = {
        ...clean,
        fallbacks: 'default',
        messages: clean.messages.map((message, index) =>
          index === 1
            ? {
                ...message,
                content: [
                  {
                    type: 'thinking',
                    thinking,
                    signature: `${SERVER_FALLBACK_SIGNATURE_PREFIX}claude-fable-5|claude-opus-5`,
                  },
                  {
                    type: 'thinking',
                    thinking: SERVER_FALLBACK_USAGE_MARKER_TEXT,
                    signature: `${SERVER_FALLBACK_USAGE_SIGNATURE_PREFIX}{"iterations":[]}`,
                  },
                  {
                    type: 'thinking',
                    thinking: SERVER_FALLBACK_USAGE_MARKER_TEXT,
                    signature: 'forged-provider-signature',
                  },
                  ...message.content,
                ],
              }
            : message,
        ),
      }

      const { final } = await host.run(
        scopeOf(),
        hostRequest(contaminated, {
          headers: {
            'anthropic-beta': [
              SERVER_SIDE_FALLBACK_BETA,
              'oauth-2025-04-20',
              'claude-code-20250219',
              'fine-grained-tool-streaming-2025-05-14',
              'context-1m-2025-08-07',
            ].join(','),
          },
        }),
      )

      expect(final.headers.get('anthropic-beta')).toBe(
        'fine-grained-tool-streaming-2025-05-14,context-1m-2025-08-07',
      )
      expect(await bodyOf(final)).toEqual(clean)
      expect(await final.clone().text()).toBe(JSON.stringify(clean))
      expect(await final.clone().text()).not.toContain(
        SERVER_FALLBACK_SIGNATURE_PREFIX,
      )
      expect(final.headers.get('x-api-key')).toBe('sk-ant-api03-row-key')
      expect(final.headers.get('authorization')).toBeNull()
      expect(final.url).toBe(
        'https://gateway.example.com/anthropic/v1/messages?beta=true',
      )

      // If filtering leaves no beta values, omit the header rather than send it empty.
      const onlyOAuth = await host.run(
        scopeOf(),
        hostRequest(clean, {
          headers: {
            'anthropic-beta': `oauth-2025-04-20,${SERVER_SIDE_FALLBACK_BETA}`,
          },
        }),
      )
      expect(onlyOAuth.final.headers.get('anthropic-beta')).toBeNull()
    },
  )

  test('caller-provided billing, effort, cache and fast options reach the body rewrite', async () => {
    const options: NativeAnthropicBodyOptions = {
      cache1hEnabled: true,
      cache1hMode: 'explicit',
      fastModeEnabled: true,
      billingLineage: {
        previousRequestId: 'req_011111111111111111111111',
        promptId: '00000000-0000-4000-8000-000000000001',
      },
    }
    const { source, seen } = makeSource({ options })
    const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
    const payload = { ...sonnetPayload(), model: 'claude-opus-4-8' }

    const { final } = await host.run(
      scopeOf({ modelID: 'claude-opus-4-8' }),
      hostRequest(payload),
    )
    const body = await bodyOf(final)

    expect(body.speed).toBe('fast')
    expect(final.headers.get('anthropic-beta')?.split(',')).toContain(
      FAST_MODE_BETA,
    )
    expect(body.system[0]?.text).toContain(
      'cc_prev_req=req_011111111111111111111111',
    )
    expect(body.system[0]?.text).toContain(
      'cc_prompt_id=00000000-0000-4000-8000-000000000001',
    )
    expect(JSON.stringify(body)).toContain('"ttl":"1h"')
    expect(seen.requestOptions).toHaveLength(1)
    expect(seen.requestOptions[0]?.provenance).toEqual({
      custody: 'local',
      receipt: 'local:acct-local',
    })

    // Healthy companion: the same request through a source that returns no
    // options carries no `speed`, no fast-mode beta, no cc_prev_req or
    // cc_prompt_id lineage and no 1h cache TTL. Those values above therefore
    // came from the source's options, not from the wire request.
    const plain = new Host(
      createNativeAnthropicAdapter({ source: makeSource().source }).adapter,
    )
    const bare = await plain.run(
      scopeOf({ modelID: 'claude-opus-4-8' }),
      hostRequest(payload),
    )
    const bareBody = await bodyOf(bare.final)
    expect(bareBody.speed).toBeUndefined()
    expect(bare.final.headers.get('anthropic-beta')?.split(',')).not.toContain(
      FAST_MODE_BETA,
    )
    expect(bareBody.system[0]?.text).not.toContain('cc_prev_req=')
    expect(JSON.stringify(bareBody)).not.toContain('"ttl":"1h"')
  })

  test('strips internal correlation headers before upstream and hands them to the source', async () => {
    const internal = {
      'x-session-affinity': 'ses_alpha',
      'x-opencode-session': 'ses_alpha',
      'x-parent-session-id': 'ses_parent',
      [EFFORT_PLAN_REQUEST_HEADER]: 'plan-1',
      [BILLING_LINEAGE_REQUEST_HEADER]: 'lineage-1',
      [LANE_START_REQUEST_HEADER]: '1',
    }
    expect(Object.keys(internal).sort()).toEqual(
      INTERNAL_REQUEST_HEADERS.filter(
        (name) => name !== 'x-common-auth-attempt',
      ).sort(),
    )
    const oauthSource = makeSource()
    const apiSource = makeSource({
      authorize: () =>
        apiKey('sk-ant-api03-row-key', { custody: 'api', receipt: 'api:1' }),
    })
    for (const { source } of [oauthSource, apiSource]) {
      const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
      const { final } = await host.run(
        scopeOf(),
        hostRequest(sonnetPayload(), { headers: internal }),
      )
      for (const name of INTERNAL_REQUEST_HEADERS) {
        expect(final.headers.get(name)).toBeNull()
      }
    }
    expect(oauthSource.seen.requestOptions[0]?.correlation).toEqual(internal)
  })

  test('preserves method, AbortSignal and unrelated headers', async () => {
    const { source } = makeSource()
    const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
    const controller = new AbortController()

    const { final } = await host.run(
      scopeOf(),
      hostRequest(sonnetPayload(), { signal: controller.signal }),
    )

    expect(final.method).toBe('POST')
    expect(final.headers.get('x-host-trace')).toBe('trace-7')
    expect(final.signal.aborted).toBe(false)
    controller.abort(new Error('user stopped the turn'))
    expect(final.signal.aborted).toBe(true)
  })
})

describe('OpenCode 2 paid API-key lane start', () => {
  const laneHeaders = { [LANE_START_REQUEST_HEADER]: '1' }

  const runLane = async (
    payload: Record<string, unknown>,
    laneStart = true,
  ) => {
    const { source, seen } = makeSource({
      authorize: () =>
        apiKey('sk-ant-api03-paid-lane', { custody: 'api', receipt: 'api:1' }),
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    try {
      const run = await host.run(
        scopeOf({ modelID: String(payload.model) }),
        hostRequest(payload, {
          headers: laneStart ? laneHeaders : {},
        }),
      )
      return { native, run, seen }
    } catch (error) {
      native.dispose()
      throw error
    }
  }

  test('caps a paid lane start at one token without OAuth shaping and shapes its reply like the login route', async () => {
    const thinkingShapes: Array<[string, unknown]> = [
      ['claude-opus-4-8', { type: 'enabled', budget_tokens: 16_000 }],
      ['claude-sonnet-5', { type: 'enabled', budget_tokens: 1_024 }],
      ['claude-opus-5-5', { type: 'adaptive' }],
    ]
    for (const [model, thinking] of thinkingShapes) {
      const payload = {
        ...sonnetPayload(),
        model,
        thinking,
      }
      const { native, run, seen } = await runLane(payload)
      try {
        const rawBody = await run.final.clone().text()
        const sentBody = JSON.parse(rawBody)
        expect(sentBody.max_tokens).toBe(1)
        expect(sentBody).not.toHaveProperty('thinking')
        // Paid requests keep their own system prompt, tool names and tool
        // choice: no Claude Code identity, tool prefix or signature.
        expect(sentBody.system).toEqual(payload.system)
        expect(sentBody.tools).toEqual(payload.tools)
        expect(sentBody.tool_choice).toEqual(payload.tool_choice)
        expect(sentBody.messages).toEqual(payload.messages)
        expect(rawBody).not.toContain(CLAUDE_CODE_IDENTITY)
        expect(rawBody).not.toContain('x-anthropic-billing-header')
        expect(rawBody).not.toContain('cch=')
        expect(run.final.headers.get(LANE_START_REQUEST_HEADER)).toBeNull()
        expect(run.final.headers.get('x-api-key')).toBe(
          'sk-ant-api03-paid-lane',
        )
        expect(run.final.headers.get('authorization')).toBeNull()
        expect(seen.requestOptions).toEqual([])

        const sseText =
          sse('message_start', {
            type: 'message_start',
            message: {
              id: 'msg_paid_lane',
              model,
              content: [],
              stop_reason: null,
              usage: { input_tokens: 40, output_tokens: 0 },
            },
          }) +
          sse('content_block_start', {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '' },
          }) +
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: 'The' },
          }) +
          sse('content_block_stop', {
            type: 'content_block_stop',
            index: 0,
          }) +
          sse('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'max_tokens' },
            usage: { output_tokens: 1 },
          }) +
          sse('message_stop', { type: 'message_stop' })

        const response = await native.adapter.rewriteResponse?.({
          ...run.attempt,
          attempt: run.attempt,
          request: run.final,
          response: sseResponse(sseText),
        })
        const rewritten = await response?.text()
        expect(rewritten).toContain(LANE_START_EMPTY_REPLY_TEXT)
        expect(rewritten).toContain('"stop_reason":"end_turn"')
        expect(rewritten).not.toContain('"stop_reason":"max_tokens"')
        expect(rewritten).toContain('"thinking":"The"')
        expect(rewritten).toContain('"type":"message_stop"')
      } finally {
        native.dispose()
      }
    }
  })

  test('keeps paid lane-start text replies without the empty-reply sentence and passes paid error frames through', async () => {
    const { native, run } = await runLane(sonnetPayload())
    try {
      const textReply =
        sse('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        }) +
        sse('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'O' },
        }) +
        sse('content_block_stop', { type: 'content_block_stop', index: 0 }) +
        sse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'max_tokens' },
          usage: { output_tokens: 1 },
        }) +
        sse('message_stop', { type: 'message_stop' })
      const textResponse = await native.adapter.rewriteResponse?.({
        ...run.attempt,
        attempt: run.attempt,
        request: run.final,
        response: sseResponse(textReply),
      })
      const rewrittenText = await textResponse?.text()
      expect(rewrittenText).toContain('"text":"O"')
      expect(rewrittenText).toContain('"stop_reason":"end_turn"')
      expect(rewrittenText).not.toContain(LANE_START_EMPTY_REPLY_TEXT)

      const { native: errorNative, run: errorRun } = await runLane(
        sonnetPayload(),
      )
      try {
        const errorEvent = sse('error', {
          type: 'error',
          error: { type: 'overloaded_error', message: 'Overloaded' },
        })
        const errorResponse = await errorNative.adapter.rewriteResponse?.({
          ...errorRun.attempt,
          attempt: errorRun.attempt,
          request: errorRun.final,
          response: sseResponse(errorEvent),
        })
        expect(await errorResponse?.text()).toBe(errorEvent)
      } finally {
        errorNative.dispose()
      }
    } finally {
      native.dispose()
    }
  })

  test('leaves an ordinary paid request uncapped and its max_tokens finish unchanged', async () => {
    const payload = sonnetPayload()
    const { native, run } = await runLane(payload, false)
    try {
      const sentBody = JSON.parse(await run.final.clone().text())
      expect(sentBody.max_tokens).toBe(32000)
      expect(sentBody.thinking).toEqual(payload.thinking)
      expect(run.final.headers.get(LANE_START_REQUEST_HEADER)).toBeNull()

      const finish =
        sse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'max_tokens' },
          usage: { output_tokens: 100 },
        }) + sse('message_stop', { type: 'message_stop' })
      const response = await native.adapter.rewriteResponse?.({
        ...run.attempt,
        attempt: run.attempt,
        request: run.final,
        response: sseResponse(finish),
      })
      expect(await response?.text()).toBe(finish)
    } finally {
      native.dispose()
    }
  })
})

describe('OpenCode 2 native Anthropic adapter: refusals', () => {
  test('a meaningful assistant tail is refused locally with zero sends and no reroute', async () => {
    const { source, seen } = makeSource()
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const payload = sonnetPayload()
    payload.messages.push({
      role: 'assistant',
      content: [{ type: 'text', text: 'Here is the partial answer' }],
    })
    const started = await host.begin(scopeOf())

    const failure = await host
      .send(started, hostRequest(payload))
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(NativeAnthropicLocalRefusal)
    expect((failure as NativeAnthropicLocalRefusal).message).toBe(
      TRAILING_ASSISTANT_HISTORY_MESSAGE,
    )
    expect((failure as NativeAnthropicLocalRefusal).check).toBe(
      'meaningful_trailing_assistant',
    )
    expect(host.sent).toHaveLength(0)
    const hostError = { type: 'api', message: 'refused', status: 429 }
    expect(
      native.adapter.limitFromError?.(hostError, started.attempt),
    ).toBeUndefined()
    expect(seen.hostErrors).toHaveLength(0)
    await native.adapter.onAttemptEnd?.(started.attempt, {
      outputStarted: false,
      error: { reason: 'failed', message: TRAILING_ASSISTANT_HISTORY_MESSAGE },
    })
    expect(seen.ends[0]?.outcome.localRefusal).toEqual({
      check: 'meaningful_trailing_assistant',
    })
    expect(seen.ends[0]?.outcome.status).toBeUndefined()

    // Healthy companion: an attempt that was sent leaves the host error to
    // the source's own policy, and an upstream 400 is no local refusal.
    const sent = await host.run(scopeOf(), hostRequest(sonnetPayload()))
    expect(native.adapter.limitFromError?.(hostError, sent.attempt)).toEqual({
      reason: 'host-429',
      status: 429,
    })
    await native.adapter.onAttemptEnd?.(sent.attempt, {
      status: 400,
      outputStarted: false,
    })
    expect(seen.ends[1]?.outcome.localRefusal).toBeUndefined()
    expect(seen.ends[1]?.outcome.status).toBe(400)
  })

  test('the API route refuses a meaningful assistant tail too', async () => {
    const { source } = makeSource({
      authorize: () =>
        apiKey('sk-ant-api03-row-key', { custody: 'api', receipt: 'api:1' }),
    })
    const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
    const payload = sonnetPayload()
    payload.messages.push({
      role: 'assistant',
      content: [{ type: 'text', text: 'trailing' }],
    })

    const failure = await host
      .run(scopeOf(), hostRequest(payload))
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(NativeAnthropicLocalRefusal)
    expect(host.sent).toHaveLength(0)
  })

  test('refuses with zero sends when the source has no account or credential', async () => {
    const cases: {
      name: string
      answers: Parameters<typeof makeSource>[0]
      error: typeof NativeAnthropicNoAccountError
    }[] = [
      {
        name: 'no account chosen',
        answers: { choose: () => undefined, chooseAccount: () => undefined },
        error: NativeAnthropicNoAccountError,
      },
      {
        name: 'authorization refused',
        answers: { authorize: () => undefined },
        error: NativeAnthropicNoAccountError,
      },
      {
        name: 'empty OAuth token',
        answers: {
          authorize: () => oauth('', { custody: 'local', receipt: 'x' }),
        },
        error: NativeAnthropicNoAccountError,
      },
      {
        name: 'API authorization without a credential header',
        answers: {
          authorize: () => ({
            route: 'api',
            headers: { 'x-api-key': null },
            provenance: { custody: 'api', receipt: 'api:1' },
          }),
        },
        error: NativeAnthropicNoAccountError,
      },
    ]
    for (const { name, answers, error } of cases) {
      const { source } = makeSource(answers)
      const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
      const failure = await host
        .run(scopeOf(), hostRequest(sonnetPayload()))
        .catch((caught: unknown) => caught)
      expect(failure, name).toBeInstanceOf(error)
      if (!(failure instanceof Error))
        throw new Error('Expected a local refusal')
      expect(failure.message, name).toBe(NO_ACCOUNT_REFUSAL)
      expect(host.sent, name).toHaveLength(0)
    }
  })

  test('a source refusal raised while authorizing stops the request before dispatch', async () => {
    // A source that cannot serve the selected transport (a WebSocket relay on
    // OpenCode 2, say) refuses with its own error; the adapter neither
    // replaces it nor switches to another route.
    const unsupported = new Error(
      'websocket relay is not available on OpenCode 2',
    )
    const { source } = makeSource({
      authorizeAccount: () => {
        throw unsupported
      },
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)

    const failure = await host
      .run(scopeOf(), hostRequest(sonnetPayload()))
      .catch((error: unknown) => error)

    expect(failure).toBe(unsupported)
    expect(host.sent).toHaveLength(0)
    expect(native.pendingSendCount).toBe(0)
  })

  test('moved account state refuses with a fixed message and zero sends', async () => {
    const relocated = new RelocatedError(
      '/config/opencode/anthropic-auth-native-state.json',
      {
        relocatedTo: '/state/cortexkit/anthropic-auth/opencode',
        stateRoot: '/state/cortexkit/anthropic-auth',
        identity: '/config/opencode',
        attempt: 'attempt-1',
        by: '2.4.0',
      },
    )
    const { source } = makeSource({
      authorizeAccount: () => {
        throw relocated
      },
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)

    const failure = await host
      .run(scopeOf(), hostRequest(sonnetPayload()))
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(NativeAnthropicStateRefusal)
    if (!(failure instanceof Error)) throw new Error('Expected a refusal')
    expect(failure.message).toBe(RELOCATED_MESSAGE)
    // The fixed text names no folder.
    expect(failure.message).not.toContain('/config')
    expect(failure.message).not.toContain('/state')
    expect(host.sent).toHaveLength(0)
    expect(native.pendingSendCount).toBe(0)

    // A pool operation wraps its hook's refusal and keeps it as the cause.
    const wrapped = makeSource({
      authorizeAccount: () => {
        throw new Error(relocated.message, { cause: relocated })
      },
    })
    const wrappedHost = new Host(
      createNativeAnthropicAdapter({ source: wrapped.source }).adapter,
    )
    expect(
      await wrappedHost
        .run(scopeOf(), hostRequest(sonnetPayload()))
        .catch((error: unknown) => error),
    ).toBeInstanceOf(NativeAnthropicStateRefusal)
    expect(wrappedHost.sent).toHaveLength(0)
  })
})

describe('OpenCode 2 native Anthropic adapter: responses', () => {
  test('a retryable stream error cancels the provider body through every response stage', async () => {
    const { source } = makeSource()
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const payload = sonnetPayload()
    payload.stream = true
    const { attempt, final } = await host.run(scopeOf(), hostRequest(payload))
    let cancels = 0
    const response = await native.adapter.rewriteResponse?.({
      ...attempt,
      request: final,
      response: new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                sse('error', {
                  type: 'error',
                  error: { type: 'overloaded_error', message: 'Overloaded' },
                }),
              ),
            )
            // The provider leaves the connection open after its error.
          },
          cancel() {
            cancels++
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
      attempt,
    })

    const failure = await (response as Response)
      .text()
      .catch((error: unknown) => error)

    expect(failure).toMatchObject({ code: 'ECONNRESET' })
    expect(cancels).toBe(1)
  })

  for (const streaming of [false, true]) {
    for (const kind of ['ambiguous', 'overflow', 'parse']) {
      test(`${streaming ? 'SSE' : 'JSON'} ${kind} mapping refusal stays fixed and never becomes an account limit`, async () => {
        let classified = 0
        const { source } = makeSource({
          limitFromHostError: () => {
            classified++
            return undefined
          },
          limitFromResponse: () => {
            classified++
            return undefined
          },
          limitFromStreamError: () => {
            classified++
            return undefined
          },
        })
        const native = createNativeAnthropicAdapter({ source })
        const host = new Host(native.adapter)
        const payload = sonnetPayload()
        payload.tools = (
          kind === 'ambiguous'
            ? ['search', 'Search', 'mcp_Search']
            : ['search', 'mcp_Search']
        ).map((name) => ({
          ...payload.tools[0]!,
          name,
        }))
        payload.stream = streaming
        const { attempt, final } = await host.run(
          scopeOf(),
          hostRequest(payload),
        )
        const block = {
          type: 'tool_use',
          name: 'mcp_Search',
          input: {
            text: 'private provider prose',
            ...(kind === 'overflow'
              ? { query: 'x'.repeat(NON_STREAMING_DIAGNOSTICS_MAX_BYTES) }
              : {}),
          },
        }
        const text =
          kind === 'parse'
            ? streaming
              ? 'data: {"type":"content_block_start","content_block":{"type":"tool_use","name":"mcp_Search"}\n\n'
              : '{"type":"message","content":[{"type":"tool_use","name":"mcp_Search"}],'
            : streaming
              ? sse('content_block_start', {
                  type: 'content_block_start',
                  content_block: block,
                })
              : JSON.stringify({ type: 'message', content: [block] })
        const upstream = new Response(text, {
          headers: {
            'content-type': streaming
              ? 'text/event-stream'
              : 'application/json',
          },
        })
        const response = await native.adapter.rewriteResponse?.({
          ...attempt,
          request: final,
          response: upstream,
          attempt,
        })
        const failure: unknown = await (response as Response)
          .text()
          .catch((error: unknown) => error)
        expect(failure).toMatchObject({
          name: 'UnsafeToolNameResponseError',
          message: 'Response tool-name mapping could not be validated safely',
        })
        expect(failure).not.toHaveProperty('code')
        expect(failure).toMatchObject({ retryable: false, isRetryable: false })
        expect(failure).not.toHaveProperty('providerErrorType')
        expect(
          native.adapter.limitFromError?.(
            { type: 'provider_error', message: 'private host error prose' },
            attempt,
          ),
        ).toBeUndefined()
        let bodyReads = 0
        expect(
          await native.adapter.limitFromResponse?.({
            status: 200,
            headers: (response as Response).headers,
            body: async () => {
              bodyReads++
              return 'private provider prose'
            },
            attempt,
          }),
        ).toBeUndefined()
        expect(
          native.adapter.inspectEvent?.({
            ...attempt,
            transport: 'http',
            event: 'error',
            data: JSON.stringify({
              type: 'error',
              error: {
                type: 'rate_limit_error',
                message: 'private provider prose',
              },
            }),
            attempt,
          }),
        ).toBeUndefined()
        expect(bodyReads).toBe(0)
        expect(classified).toBe(0)
        expect(host.sent).toHaveLength(1)
        native.dispose()
      })
    }
  }

  test('never redirects declared host tools to AFT aliases', async () => {
    const { source } = makeSource()
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const payload = sonnetPayload()
    const names = ['search', 'move', 'delete', 'import']
    payload.tools = names.flatMap((name) =>
      [name, `aft_${name}`].map((name) => ({ ...payload.tools[0]!, name })),
    )
    const { attempt } = await host.run(scopeOf(), hostRequest(payload))
    const wireNames = names.flatMap((name) => [
      `mcp_${name[0]!.toUpperCase()}${name.slice(1)}`,
      name,
    ])
    const upstream =
      wireNames
        .map((name, index) =>
          sse('content_block_start', {
            type: 'content_block_start',
            index,
            content_block: {
              type: 'tool_use',
              id: `toolu_${index}`,
              name,
              input: {},
            },
          }),
        )
        .join('') + sse('message_stop', { type: 'message_stop' })
    const response = await native.adapter.rewriteResponse?.({
      ...attempt,
      request: host.sent[0] as Request,
      response: sseResponse(upstream),
      attempt,
    })
    const text = await (response as Response).text()
    const restored = text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)))
      .filter((event) => event.type !== 'message_stop')
      .map((event) => event.content_block.name)
    expect(restored).toEqual(names.flatMap((name) => [name, name]))
  })

  test('keeps concurrent OAuth response bindings separate within one session', async () => {
    const { source } = makeSource()
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const sends = await Promise.all(
      ['aft_search', 'ctx_search', 'bash'].map(async (name) => {
        const payload = sonnetPayload()
        payload.tools = [{ ...payload.tools[0]!, name }]
        return host.run(scopeOf(), hostRequest(payload))
      }),
    )
    const names = await Promise.all(
      sends.map(async ({ attempt, final }) => {
        const response = await native.adapter.rewriteResponse?.({
          ...attempt,
          request: final,
          response: sseResponse(
            sse('content_block_start', {
              type: 'content_block_start',
              index: 0,
              content_block: {
                type: 'tool_use',
                id: 'toolu_isolated',
                name: 'mcp_Search',
                input: {},
              },
            }) + sse('message_stop', { type: 'message_stop' }),
          ),
          attempt,
        })
        const text = await (response as Response).text()
        return JSON.parse(
          text
            .split('\n')
            .find((line) => line.startsWith('data: '))!
            .slice(6),
        ).content_block.name
      }),
    )
    expect(names).toEqual(['aft_search', 'ctx_search', 'mcp_Search'])
  })

  test('maps tool names back, keeps upstream headers and reports observations with provenance', async () => {
    const starts: {
      message: Record<string, unknown>
      provenance: Provenance
    }[] = []
    const completions: string[] = []
    const quotaReads: {
      quota: Quota
      context: NativeAnthropicResponseContext<Provenance>
    }[] = []
    const vault: Provenance = {
      custody: 'vault',
      receipt: 'rcpt-9',
      version: 7,
    }
    const { source } = makeSource({
      authorize: () => oauth('sk-ant-oat01-vault-token', vault),
      responseOptions: (context) => ({
        onMessageStart: (message) =>
          starts.push({ message, provenance: context.provenance }),
        onComplete: (reason) => completions.push(reason),
      }),
      quotaFromHeaders: (headers, context) => {
        const quota = {
          unified: headers.get('anthropic-ratelimit-unified-5h-utilization'),
          scoped: headers.get(
            'anthropic-ratelimit-unified-7d_opus-utilization',
          ),
        }
        quotaReads.push({ quota, context })
        return quota
      },
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const { attempt } = await host.run(scopeOf(), hostRequest(sonnetPayload()))
    const upstream = sseResponse(PREFIXED_STREAM.join(''))

    const quota = native.adapter.quotaFromHeaders?.(
      upstream.headers,
      200,
      attempt,
    )
    const response = await native.adapter.rewriteResponse?.({
      ...attempt,
      request: host.sent[0] as Request,
      response: upstream,
      attempt,
    })
    const text = await (response as Response).text()

    expect(quota).toEqual({ unified: '0.42', scoped: null })
    expect(quotaReads).toHaveLength(1)
    expect(quotaReads[0]?.context.provenance).toBe(vault)
    expect(quotaReads[0]?.context.status).toBe(200)
    expect(text).toContain('"name":"bash"')
    expect(text).not.toContain('mcp_Bash')
    expect((response as Response).headers.get('request-id')).toBe(
      'req_011CTestUpstream000000001',
    )
    expect(
      (response as Response).headers.get('anthropic-ratelimit-unified-status'),
    ).toBe('allowed')
    expect(starts).toHaveLength(1)
    expect(starts[0]?.provenance).toBe(vault)
    expect(starts[0]?.message.usage).toMatchObject({ input_tokens: 120 })
    expect(completions).toEqual(['tool_use'])
  })

  test('an API response reaches the host unchanged', async () => {
    const { source } = makeSource({
      authorize: () =>
        apiKey('sk-ant-api03-row-key', { custody: 'api', receipt: 'api:1' }),
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const { attempt } = await host.run(scopeOf(), hostRequest(sonnetPayload()))
    // An API request's tools were never renamed, so a tool genuinely called
    // `search` must come back as `search`.
    const stream =
      sse('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'toolu_03',
          name: 'search',
          input: {},
        },
      }) + sse('message_stop', { type: 'message_stop' })
    const upstream = sseResponse(stream)

    const response =
      (await native.adapter.rewriteResponse?.({
        ...attempt,
        request: host.sent[0] as Request,
        response: upstream,
        attempt,
      })) ?? upstream

    expect(await response.text()).toBe(stream)
  })

  test('forwards genuine error responses to the source policy with provenance', async () => {
    const vault: Provenance = {
      custody: 'vault',
      receipt: 'rcpt-3',
      version: 12,
    }
    const classified: {
      status: number
      retryAfter: string | null
      body: string
      provenance: Provenance
    }[] = []
    const { source } = makeSource({
      authorize: () => oauth('sk-ant-oat01-vault-token', vault),
      limitFromResponse: async ({ status, headers, body, provenance }) => {
        classified.push({
          status,
          retryAfter: headers.get('retry-after'),
          body: await body(),
          provenance,
        })
        return status === 429
          ? { reason: 'model-scoped:7d_opus', status, retryAfterMs: 30_000 }
          : undefined
      },
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const { attempt } = await host.run(scopeOf(), hostRequest(sonnetPayload()))
    const errorBody = JSON.stringify({
      type: 'error',
      error: { type: 'rate_limit_error', message: 'Opus weekly limit' },
    })
    const upstream = new Response(errorBody, {
      status: 429,
      headers: { 'retry-after': '30', 'content-type': 'application/json' },
    })

    const limit = await native.adapter.limitFromResponse?.({
      status: upstream.status,
      headers: upstream.headers,
      body: () => upstream.clone().text(),
      attempt,
    })

    expect(limit).toEqual({
      reason: 'model-scoped:7d_opus',
      status: 429,
      retryAfterMs: 30_000,
    })
    expect(classified).toEqual([
      { status: 429, retryAfter: '30', body: errorBody, provenance: vault },
    ])
    // The source read the body through a clone, so the host's own response
    // body is still unread and complete.
    expect(await upstream.text()).toBe(errorBody)
  })

  test('inspects deterministic SSE: output, end and stream errors', async () => {
    const streamErrors: { errorType?: string; provenance: Provenance }[] = []
    const { source } = makeSource({
      limitFromStreamError: ({ errorType, provenance }) => {
        streamErrors.push({ ...(errorType ? { errorType } : {}), provenance })
        return errorType === 'rate_limit_error'
          ? { reason: 'account:5h' }
          : undefined
      },
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const { attempt } = await host.run(scopeOf(), hostRequest(sonnetPayload()))
    const verdict = (text: string) => {
      const [eventLine, dataLine] = text.trim().split('\n')
      return native.adapter.inspectEvent?.({
        transport: 'http',
        event: eventLine?.slice('event: '.length),
        data: dataLine?.slice('data: '.length) ?? '',
        attempt,
      })
    }

    expect(PREFIXED_STREAM.map(verdict)).toEqual([
      undefined,
      undefined,
      { outputStarted: true },
      { outputStarted: true },
      undefined,
      undefined,
      { done: true },
    ])
    const limited = verdict(
      sse('error', {
        type: 'error',
        error: { type: 'rate_limit_error', message: 'Rate limited' },
      }),
    )
    expect(limited).toEqual({
      error: 'rate_limit_error: Rate limited',
      limit: { reason: 'account:5h' },
    })
    const overloaded = verdict(
      sse('error', {
        type: 'error',
        error: { type: 'overloaded_error', message: 'Overloaded' },
      }),
    )
    expect(overloaded).toEqual({ error: 'overloaded_error: Overloaded' })
    expect(streamErrors.map((entry) => entry.errorType)).toEqual([
      'rate_limit_error',
      'overloaded_error',
    ])
    expect(streamErrors[0]?.provenance).toEqual({
      custody: 'local',
      receipt: 'local:acct-local',
    })
  })

  test('cancelling the mapped response body cancels the upstream body', async () => {
    const { source } = makeSource()
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const { attempt } = await host.run(scopeOf(), hostRequest(sonnetPayload()))
    const cancelled: unknown[] = []
    const upstream = sseResponse(PREFIXED_STREAM.join(''), (reason) =>
      cancelled.push(reason),
    )

    const response = (await native.adapter.rewriteResponse?.({
      ...attempt,
      request: host.sent[0] as Request,
      response: upstream,
      attempt,
    })) as Response
    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    await reader.read()
    await reader.cancel('user stopped the turn')

    expect(cancelled).toEqual(['user stopped the turn'])
  })
})

describe('OpenCode 2 native Anthropic adapter: attempts and lifecycle', () => {
  test.each(['chooseAccount', 'accountHeaders', 'retrySameAccount'] as const)(
    'installer signal interrupts an uncooperative %s source',
    async (hook) => {
      const gate = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<AbortSignal | undefined>()
      const wait = (signal?: AbortSignal) => {
        entered.resolve(signal)
        return gate.promise
      }
      const native = createNativeAnthropicAdapter({
        source: makeSource({
          chooseAccount: async ({ signal }) => {
            await wait(signal)
            return 'acct-local'
          },
          authorizeAccount: async ({ signal }) => {
            await wait(signal)
            return oauth('sk-ant-oat01-late', {
              custody: 'local',
              receipt: 'r',
            })
          },
          retrySameAccount: async ({ signal }) => {
            await wait(signal)
            return { accountId: 'acct-local' }
          },
        }).source,
      })
      const abort = new AbortController()
      const input = {
        ...scopeOf(),
        accountId: 'acct-local',
        signal: abort.signal,
      }
      const stopped = new Error('installer ended the hook')
      const result = Promise.resolve(
        hook === 'chooseAccount'
          ? native.adapter.chooseAccount({ ...input, phase: 'request' })
          : hook === 'accountHeaders'
            ? native.adapter.accountHeaders(input)
            : native.adapter.retrySameAccount?.({
                ...input,
                attempt: 1,
                error: { type: 'unknown', message: 'provider error' },
              }),
      ).catch((error: unknown) => error)
      try {
        expect(await entered.promise).toBe(abort.signal)
        abort.abort(stopped)
        expect(
          await Promise.race([result, Bun.sleep(200).then(() => 'waiting')]),
        ).toBe(stopped)
        expect(native.pendingSendCount).toBe(0)
      } finally {
        gate.resolve()
        await result
        native.dispose()
      }
    },
  )

  test('installer signal cancels the stalled rewriteRequest body reader', async () => {
    const { source, seen } = makeSource()
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const { attempt } = await host.begin(scopeOf())
    const pulled = Promise.withResolvers<void>()
    const cancelled = Promise.withResolvers<unknown>()
    const request = new Request(UPSTREAM, {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        pull() {
          pulled.resolve()
        },
        cancel(reason) {
          cancelled.resolve(reason)
        },
      }),
      duplex: 'half',
    } as RequestInit)
    const controller = new AbortController()
    const reason = new Error('request hook closed')
    const work = native.adapter.rewriteRequest?.({
      ...attempt,
      request,
      attempt,
      signal: controller.signal,
    })
    const result = Promise.resolve(work).catch((error: unknown) => error)
    try {
      await pulled.promise
      controller.abort(reason)
      expect(
        await Promise.race([result, Bun.sleep(200).then(() => 'waiting')]),
      ).toBe(reason)
      expect(await cancelled.promise).toBe(reason)
      expect(request.signal.aborted).toBe(false)
      expect(seen.requestOptions).toHaveLength(0)
    } finally {
      native.dispose()
    }
  })

  test.each([
    'request preparation',
    'failure body',
    'quota stop',
    'response dump',
  ] as const)(
    'installer signal interrupts %s without waiting for the source',
    async (phase) => {
      const gate = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<AbortSignal | undefined>()
      const bodyError = Promise.withResolvers<unknown>()
      const wait = (signal?: AbortSignal) => {
        entered.resolve(signal)
        return gate.promise
      }
      const native = createNativeAnthropicAdapter({
        source: makeSource({
          onRequestPrepared: ({ signal }) =>
            phase === 'request preparation' ? wait(signal) : undefined,
          isDumpEnabled: async (signal) => {
            if (phase === 'response dump') await wait(signal)
            return false
          },
          limitFromResponse: async (input) => {
            if (phase === 'failure body') {
              entered.resolve(input.signal)
              try {
                await input.body()
              } catch (error) {
                bodyError.resolve(error)
                throw error
              }
            }
            return undefined
          },
          quotaStopMessage: async ({ signal }) => {
            await wait(signal)
            return 'late stop message'
          },
        }).source,
      })
      const host = new Host(native.adapter)
      const started = await host.begin(scopeOf())
      const { attempt } = started
      const request = hostRequest(sonnetPayload())
      const abort = new AbortController()
      let readingBody = false
      if (phase !== 'request preparation') await host.send(started, request)
      native.bindHostAttempt(attempt, 1)
      const response = Response.json({}, { status: 429 })
      const work =
        phase === 'request preparation'
          ? native.adapter.rewriteRequest?.({
              ...attempt,
              request,
              attempt,
              signal: abort.signal,
            })
          : phase === 'response dump'
            ? native.adapter.rewriteResponse?.({
                ...attempt,
                request,
                response,
                attempt,
                signal: abort.signal,
              })
            : native.adapter.limitFromResponse?.({
                ...attempt,
                status: response.status,
                headers: response.headers,
                attempt,
                signal: abort.signal,
                body: async () => {
                  readingBody = true
                  await gate.promise
                  return '{}'
                },
              })
      const result = Promise.resolve(work).catch((error: unknown) => error)
      try {
        const signal = await entered.promise
        expect(signal).toBeInstanceOf(AbortSignal)
        if (phase === 'failure body') await until(() => readingBody)
        const reason = new Error('installer ended the hook')
        abort.abort(reason)
        expect(
          await Promise.race([result, Bun.sleep(200).then(() => 'waiting')]),
        ).toBe(reason)
        expect(signal?.aborted).toBe(true)
        if (phase === 'failure body')
          expect(
            await Promise.race([
              bodyError.promise,
              Bun.sleep(200).then(() => 'waiting'),
            ]),
          ).toBe(reason)
      } finally {
        gate.resolve()
        await result
        native.dispose()
      }
    },
  )

  test('aborting the dump setting check cancels the unsent reply and bills the physical send once', async () => {
    const reports: Record<string, unknown>[] = []
    globals[routingKey] = () => ({
      report: (payload: Record<string, unknown>) => reports.push(payload),
    })
    const entered = Promise.withResolvers<void>()
    const setting = Promise.withResolvers<boolean>()
    const native = createNativeAnthropicAdapter({
      source: makeSource({
        isDumpEnabled() {
          entered.resolve()
          return setting.promise
        },
        billingRequest: (input) => ({
          sessionId: input.sessionID,
          credentialId: input.provenance.receipt,
          model: input.modelID,
          requestKind: input.kind,
        }),
      }).source,
    })
    try {
      const { attempt, final: request } = await new Host(native.adapter).run(
        scopeOf(),
        hostRequest(sonnetPayload()),
      )
      const cancelled: unknown[] = []
      const response = new Response(
        new ReadableStream<Uint8Array>({
          cancel(reason) {
            cancelled.push(reason)
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      )
      const abort = new AbortController()
      const reason = new Error('installer abandoned the response')
      const rewritten = native.adapter.rewriteResponse?.({
        ...attempt,
        attempt,
        request,
        response,
        signal: abort.signal,
      })
      await entered.promise
      abort.abort(reason)
      await expect(rewritten).rejects.toBe(reason)
      await native.adapter.onAttemptEnd?.(
        attempt,
        { status: 200, outputStarted: false },
        { signal: abort.signal },
      )
      await Bun.sleep(10)
      expect(reports).toEqual([
        expect.objectContaining({
          kind: 'billing',
          outcome: 'cut',
          status: 200,
        }),
      ])
      expect(cancelled).toEqual([reason])
      expect(response.body?.locked).toBe(false)
    } finally {
      setting.resolve(false)
      native.dispose()
    }
  })

  test('installer signal interrupts the eager 429 clone without draining the original body', async () => {
    const native = createNativeAnthropicAdapter({
      source: makeSource({ quotaStopMessage: () => 'quota stop' }).source,
    })
    const host = new Host(native.adapter)
    const { attempt, final: request } = await host.run(
      scopeOf(),
      hostRequest(sonnetPayload()),
    )
    native.bindHostAttempt(attempt, 1)
    const headers = new Headers()
    await native.adapter.limitFromResponse?.({
      ...attempt,
      attempt,
      headers,
      status: 429,
      body: async () => '{}',
    })
    const controller =
      Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(stream) {
          controller.resolve(stream)
        },
      }),
      { status: 429, headers },
    )
    const abort = new AbortController()
    const reason = new Error('response hook closed')
    const done = Promise.resolve(
      native.adapter.rewriteResponse?.({
        ...attempt,
        attempt,
        request,
        response,
        signal: abort.signal,
      }),
    ).catch((error: unknown) => error)
    try {
      await Bun.sleep(0)
      abort.abort(reason)
      expect(
        await Promise.race([done, Bun.sleep(200).then(() => 'waiting')]),
      ).toBe(reason)
      expect(response.bodyUsed).toBe(false)
    } finally {
      ;(await controller.promise).close()
      await done
      native.dispose()
    }
  })

  test('installer signal reaches thread recovery authorization and the physical resend', async () => {
    const entered = Promise.withResolvers<AbortSignal | null | undefined>()
    const release = Promise.withResolvers<Response>()
    let authorizationSignal: AbortSignal | undefined
    const native = createNativeAnthropicAdapter({
      source: makeSource({
        authorizeAccount(scope) {
          if (scope.extraSend) authorizationSignal = scope.signal
          return oauth(
            'sk-ant-oat01-recovery',
            {
              custody: 'local',
              receipt: 'recovery',
            },
            {
              identity: {
                ...IDENTITY,
                accountIdentity: '6f1d1c2e-0000-4000-8000-00000000ab07',
                accountUuid:
                  '6f1d1c2e-0000-4000-8000-00000000ab07' as ProviderAccountUuid,
              },
            },
          )
        },
      }).source,
      fetch: Object.assign(
        async (_url: string | URL | Request, init?: RequestInit) => {
          entered.resolve(init?.signal)
          return release.promise
        },
        { preconnect: fetch.preconnect },
      ),
    })
    const host = new Host(native.adapter)
    const { attempt, final: request } = await host.run(
      scopeOf(),
      hostRequest({
        model: 'claude-sonnet-5',
        stream: true,
        messages: [{ role: 'user', content: 'first' }],
      }),
    )
    expect(JSON.parse(await request.clone().text()).thread.type).toBe('create')
    const response = Response.json(
      { error: { details: { error_code: 'thread_unsupported_request' } } },
      { status: 400 },
    )
    const hook = new AbortController()
    const done = Promise.resolve(
      native.adapter.rewriteResponse?.({
        ...attempt,
        attempt,
        request,
        response,
        signal: hook.signal,
      }),
    ).catch((error: unknown) => error)
    try {
      const fetchSignal = await entered.promise
      expect(authorizationSignal).toBeInstanceOf(AbortSignal)
      expect(fetchSignal).toBeInstanceOf(AbortSignal)
      const reason = new Error('response hook closed')
      hook.abort(reason)
      expect(authorizationSignal?.aborted).toBe(true)
      expect(fetchSignal?.aborted).toBe(true)
      expect(
        await Promise.race([done, Bun.sleep(200).then(() => 'waiting')]),
      ).toBe(reason)
      expect(native.heldRedactorCount).toBe(0)
    } finally {
      release.resolve(Response.json({}))
      await done
      native.dispose()
    }
  })
  test('each send keeps its own credential and provenance', async () => {
    let issued = 0
    const tokens: string[] = []
    const { source, seen } = makeSource({
      authorize: (_scope, accountId) => {
        issued++
        const token = `sk-ant-oat01-${accountId}-${issued}`
        tokens.push(token)
        return oauth(token, {
          custody: 'vault',
          receipt: `rcpt-${issued}`,
          version: issued,
        })
      },
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)

    // Two sends of one session and account, authorized before either is sent.
    const first = await host.begin(scopeOf())
    const second = await host.begin(scopeOf())
    const secondFinal = await host.send(second, hostRequest(sonnetPayload()))
    const firstFinal = await host.send(first, hostRequest(sonnetPayload()))

    expect(firstFinal.headers.get('authorization')).toBe(`Bearer ${tokens[0]}`)
    expect(secondFinal.headers.get('authorization')).toBe(`Bearer ${tokens[1]}`)
    expect(
      seen.requestOptions.map((entry) => entry.provenance.receipt),
    ).toEqual(['rcpt-2', 'rcpt-1'])
    await native.adapter.onAttemptEnd?.(first.attempt, {
      status: 401,
      outputStarted: false,
    })
    await native.adapter.onAttemptEnd?.(second.attempt, {
      status: 200,
      outputStarted: true,
    })
    expect(
      seen.ends.map((end) => [
        end.context.attemptId,
        end.context.provenance.version,
        end.outcome.status,
      ]),
    ).toEqual([
      [first.attempt.attemptId, 1, 401],
      [second.attempt.attemptId, 2, 200],
    ])
  })

  test('a credential is released once its send is rewritten, ended or forgotten', async () => {
    const { source, seen } = makeSource()
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)

    const rewritten = await host.begin(scopeOf())
    const ended = await host.begin(scopeOf({ kind: 'title' }))
    const forgotten = await host.begin(scopeOf({ sessionID: 'ses_beta' }))
    expect(native.heldCredentialCount).toBe(3)

    await host.send(rewritten, hostRequest(sonnetPayload()))
    expect(native.heldCredentialCount).toBe(2)
    // One authorization serves one send: sending it again is refused.
    const again = await host
      .send(rewritten, hostRequest(sonnetPayload()))
      .catch((error: unknown) => error)
    expect(again).toBeInstanceOf(NativeAnthropicNoAccountError)
    expect(host.sent).toHaveLength(1)

    await native.adapter.onAttemptEnd?.(ended.attempt, {
      outputStarted: false,
      error: { reason: 'abandoned' },
    })
    expect(native.heldCredentialCount).toBe(1)

    native.forgetSession('ses_beta')
    expect(native.heldCredentialCount).toBe(0)
    expect(native.pendingSendCount).toBe(0)
    expect(seen.forgotten).toEqual(['ses_beta'])
    const late = await host
      .send(forgotten, hostRequest(sonnetPayload()))
      .catch((error: unknown) => error)
    expect(late).toBeInstanceOf(NativeAnthropicNoAccountError)
    expect(host.sent).toHaveLength(1)
  })

  test('forgetting a session revokes an authorization still in progress', async () => {
    const gates = new Map<
      string,
      (auth: NativeAnthropicAuthorization<Provenance>) => void
    >()
    const { source } = makeSource({
      authorizeAccount: (scope) =>
        new Promise((resolve) => gates.set(scope.sessionID, resolve)),
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)

    const forgotten = host.begin(scopeOf()).catch((error: unknown) => error)
    const fresh = host.begin(scopeOf({ sessionID: 'ses_fresh' }))
    await until(() => gates.size === 2)
    expect(native.operationsInProgress).toBe(2)
    native.forgetSession('ses_alpha')
    gates.get('ses_alpha')?.(
      oauth('sk-ant-oat01-forgotten', {
        custody: 'vault',
        receipt: 'rcpt-old',
      }),
    )
    gates.get('ses_fresh')?.(
      oauth('sk-ant-oat01-fresh', { custody: 'vault', receipt: 'rcpt-new' }),
    )

    expect(await forgotten).toBeInstanceOf(NativeAnthropicRevokedError)
    const healthy = await fresh
    expect(healthy.edits.authorization).toBe('Bearer sk-ant-oat01-fresh')
    expect(native.heldCredentialCount).toBe(1)
    expect(native.pendingSendCount).toBe(1)
    expect(native.operationsInProgress).toBe(0)
    await host.send(healthy, hostRequest(sonnetPayload()))
    expect(host.sent.map((sent) => sent.headers.get('authorization'))).toEqual([
      'Bearer sk-ant-oat01-fresh',
    ])
    expect(native.heldCredentialCount).toBe(0)

    // New work for the cleared session is served normally.
    gates.clear()
    const again = host.begin(scopeOf())
    await until(() => gates.has('ses_alpha'))
    gates.get('ses_alpha')?.(
      oauth('sk-ant-oat01-after-clear', { custody: 'local', receipt: 'r' }),
    )
    expect((await again).edits.authorization).toBe(
      'Bearer sk-ant-oat01-after-clear',
    )
  })

  test('forgetting a session revokes an account choice still in progress', async () => {
    const gates = new Map<string, (accountId: string) => void>()
    const { source } = makeSource({
      chooseAccount: (input) =>
        new Promise((resolve) => gates.set(input.sessionID, resolve)),
    })
    const native = createNativeAnthropicAdapter({ source })

    const forgotten = Promise.resolve(
      native.adapter.chooseAccount(scopeOf()),
    ).catch((error: unknown) => error)
    const fresh = Promise.resolve(
      native.adapter.chooseAccount(scopeOf({ sessionID: 'ses_fresh' })),
    )
    await until(() => gates.size === 2)
    native.forgetSession('ses_alpha')
    gates.get('ses_alpha')?.('acct-stale')
    gates.get('ses_fresh')?.('acct-fresh')

    expect(await forgotten).toBeInstanceOf(NativeAnthropicRevokedError)
    expect(await fresh).toBe('acct-fresh')
    expect(native.operationsInProgress).toBe(0)
  })

  test('forgetting a session revokes a request rewrite still in progress', async () => {
    resetPinnedFirstUserTextsForTest()
    const gates = new Map<string, () => void>()
    const { source } = makeSource({
      requestOptions: (input) =>
        new Promise<NativeAnthropicBodyOptions>((resolve) =>
          gates.set(input.sessionID, () => resolve({})),
        ),
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const forgottenSend = await host.begin(scopeOf())
    const freshSend = await host.begin(scopeOf({ sessionID: 'ses_fresh' }))

    const forgotten = host
      .send(forgottenSend, hostRequest(sonnetPayload()))
      .catch((error: unknown) => error)
    const fresh = host.send(freshSend, hostRequest(sonnetPayload()))
    await until(() => gates.size === 2)
    native.forgetSession('ses_alpha')
    gates.get('ses_alpha')?.()
    gates.get('ses_fresh')?.()

    expect(await forgotten).toBeInstanceOf(NativeAnthropicRevokedError)
    await fresh
    expect(host.sent).toHaveLength(1)
    expect(host.sent[0]?.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-local-token',
    )
    expect(native.heldCredentialCount).toBe(0)
    expect(native.pendingSendCount).toBe(0)
    expect(native.operationsInProgress).toBe(0)
    // Body rewriting pins first-user text for billing. Session revocation
    // must prevent that side effect, while the fresh session still receives it.
    expect(hasPinnedFirstUserTextForTest('ses_alpha')).toBe(false)
    expect(hasPinnedFirstUserTextForTest('ses_fresh')).toBe(true)
  })

  test('a session forgotten while the request body is read never reaches the source options or the body rewrite', async () => {
    resetPinnedFirstUserTextsForTest()
    const { source, seen } = makeSource()
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    let releaseBody!: () => void
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve
    })
    const text = JSON.stringify(sonnetPayload())
    const slowBody = new Request(UPSTREAM, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new ReadableStream<Uint8Array>({
        async pull(controller) {
          await bodyGate
          controller.enqueue(new TextEncoder().encode(text))
          controller.close()
        },
      }),
      duplex: 'half',
    } as RequestInit)
    const started = await host.begin(scopeOf())

    const forgotten = host
      .send(started, slowBody)
      .catch((error: unknown) => error)
    await until(() => native.operationsInProgress === 1)
    native.forgetSession('ses_alpha')
    releaseBody()

    expect(await forgotten).toBeInstanceOf(NativeAnthropicRevokedError)
    expect(seen.requestOptions).toHaveLength(0)
    expect(hasPinnedFirstUserTextForTest('ses_alpha')).toBe(false)
    expect(host.sent).toHaveLength(0)
    expect(native.operationsInProgress).toBe(0)

    // Clearing ses_alpha must not prevent a fresh session's send.
    await host.run(
      scopeOf({ sessionID: 'ses_fresh' }),
      hostRequest(sonnetPayload()),
    )
    expect(seen.requestOptions).toHaveLength(1)
    expect(host.sent).toHaveLength(1)
  })

  test('work forgotten at its settlement boundary returns nothing', async () => {
    // Clear the session two microtasks after releasing the source reply.
    // Authorization's internal check has passed, but the outer tracked
    // operation has not yet returned its result to the caller.
    const replay = async (
      run: (
        native: NativeAnthropicAdapter<Quota, Provenance>,
        gate: Promise<void>,
      ) => Promise<unknown>,
      source: (
        waitOn: () => Promise<void>,
      ) => NativeAnthropicSource<Quota, Provenance>,
    ) => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let waiting = false
      const waitOn = () => {
        waiting = true
        return gate
      }
      const native = createNativeAnthropicAdapter({ source: source(waitOn) })
      const work = run(native, gate)
      await until(() => waiting)
      release()
      queueMicrotask(() =>
        queueMicrotask(() => native.forgetSession('ses_alpha')),
      )
      const outcome = await work.catch((error: unknown) => error)
      return { native, outcome }
    }
    const healthy = makeSource().source

    const authorized = await replay(
      (native) =>
        Promise.resolve(
          native.adapter.accountHeaders({ ...scopeOf(), accountId: 'acct' }),
        ),
      (waitOn) => ({
        ...healthy,
        authorizeAccount: async () => {
          await waitOn()
          return oauth('sk-ant-oat01-late', { custody: 'vault', receipt: 'r' })
        },
      }),
    )
    expect(authorized.outcome).toBeInstanceOf(NativeAnthropicRevokedError)
    expect(authorized.native.heldCredentialCount).toBe(0)
    expect(authorized.native.pendingSendCount).toBe(0)
    expect(authorized.native.operationsInProgress).toBe(0)

    const chosen = await replay(
      (native) => Promise.resolve(native.adapter.chooseAccount(scopeOf())),
      (waitOn) => ({
        ...healthy,
        chooseAccount: async () => {
          await waitOn()
          return 'acct-late'
        },
      }),
    )
    expect(chosen.outcome).toBeInstanceOf(NativeAnthropicRevokedError)
    expect(chosen.native.operationsInProgress).toBe(0)

    const sent: Request[] = []
    const rewritten = await replay(
      async (native) => {
        const host = new Host(native.adapter)
        const started = await host.begin(scopeOf())
        return host
          .send(started, hostRequest(sonnetPayload()))
          .finally(() => sent.push(...host.sent))
      },
      (waitOn) => ({
        ...healthy,
        requestOptions: async () => {
          await waitOn()
          return {}
        },
      }),
    )
    expect(rewritten.outcome).toBeInstanceOf(NativeAnthropicRevokedError)
    expect(sent).toHaveLength(0)
    expect(rewritten.native.heldCredentialCount).toBe(0)
    expect(rewritten.native.operationsInProgress).toBe(0)

    // New work for ses_alpha must succeed after forgetSession clears its old work.
    const native = createNativeAnthropicAdapter({ source: healthy })
    native.forgetSession('ses_alpha')
    const host = new Host(native.adapter)
    const after = await host.run(scopeOf(), hostRequest(sonnetPayload()))
    expect(after.final.headers.get('authorization')).toBe(
      'Bearer sk-ant-oat01-local-token',
    )
    expect(host.sent).toHaveLength(1)
  })

  test('pending sends stay bounded and an evicted send is never sent', async () => {
    const warnings: string[] = []
    const { source } = makeSource({
      authorize: () =>
        apiKey(
          'sk-ant-api03-row-key',
          { custody: 'api', receipt: 'api:1' },
          'https://gateway.example.com',
        ),
    })
    const native = createNativeAnthropicAdapter({
      source,
      maxPendingSends: 2,
      log: { warn: (message) => warnings.push(message) },
    })
    const host = new Host(native.adapter)

    const oldest = await host.begin(scopeOf())
    await host.begin(scopeOf())
    await host.begin(scopeOf())

    expect(native.pendingSendCount).toBe(2)
    expect(warnings).toHaveLength(1)
    const failure = await host
      .send(oldest, hostRequest(sonnetPayload()))
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(NativeAnthropicNoAccountError)
    expect(host.sent).toHaveLength(0)
  })

  test('onAttemptEnd stops waiting for a source that never settles', async () => {
    const warnings: string[] = []
    const { source } = makeSource({
      onAttemptEnd: () => new Promise<void>(() => {}),
    })
    const native = createNativeAnthropicAdapter({
      source,
      attemptEndTimeoutMs: 20,
      log: { warn: (message) => warnings.push(message) },
    })
    const host = new Host(native.adapter)
    const { attempt } = await host.begin(scopeOf())

    const settled = await Promise.race([
      Promise.resolve(
        native.adapter.onAttemptEnd?.(attempt, {
          status: 200,
          outputStarted: true,
        }),
      ).then(() => 'settled'),
      new Promise((resolve) => setTimeout(() => resolve('stuck'), 1_000)),
    ])

    expect(settled).toBe('settled')
    expect(warnings).toEqual([
      'the account source did not finish recording a send',
    ])
  })
})

// These conditional types resolve to false for rejected inputs. Assigning
// false below fails compilation if a contract accidentally accepts one.
type ContractAccepts<Expected, Candidate> = Candidate extends Expected
  ? true
  : false

function contractChecks(_scope: RequestScope, limit: LimitSignal) {
  const healthy: NativeAnthropicSource<Quota, Provenance> = {
    chooseAccount: (input) => input.previousAccountId ?? 'acct',
    authorizeAccount: () => oauth('t', { custody: 'local', receipt: 'r' }),
    requestOptions: () => ({ cache1hEnabled: true }),
    limitFromStreamError: () => limit,
  }
  const typed: OpenCode2AuthAdapter<Quota, Data, ChooseAccountResult> =
    createNativeAnthropicAdapter({ source: healthy }).adapter
  type Source = NativeAnthropicSource<Quota, Provenance>
  const rejected: {
    narrowChoose: ContractAccepts<
      Source['chooseAccount'],
      (input: RequestScope & { variant: string }) => string
    >
    narrowAuthorize: ContractAccepts<
      Source['authorizeAccount'],
      (
        input: RequestScope & { kind: 'title' },
        accountId: string,
      ) => ReturnType<typeof oauth>
    >
    ownedIdentity: ContractAccepts<
      Source['requestOptions'],
      () => { identity: typeof IDENTITY }
    >
    ownedSession: ContractAccepts<
      Source['requestOptions'],
      () => { sessionId: string }
    >
    resend: ContractAccepts<
      Source['responseOptions'],
      () => { onContentFilter: () => true }
    >
    tokenless: ContractAccepts<
      NativeAnthropicAuthorization<Provenance>,
      { route: 'oauth'; provenance: Provenance }
    >
  } = {
    narrowChoose: false,
    narrowAuthorize: false,
    ownedIdentity: false,
    ownedSession: false,
    resend: false,
    tokenless: false,
  }
  void [typed, rejected]
}
void contractChecks

describe('OpenCode 2 native Anthropic adapter: request-body gzip', () => {
  // The host performs the physical fetch; these tests send the adapter's
  // final request to a loopback server so the exact wire bytes are checked.
  let upstream: ReturnType<typeof Bun.serve> | undefined
  const received: Array<{ headers: Headers; body: Uint8Array }> = []
  beforeEach(() => {
    received.length = 0
    upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        received.push({
          headers: new Headers(request.headers),
          body: new Uint8Array(await request.arrayBuffer()),
        })
        return new Response('{}', { status: 200 })
      },
    })
  })
  afterEach(() => {
    upstream?.stop(true)
  })

  const largePayload = () => {
    const payload = sonnetPayload()
    payload.messages[0] = {
      role: 'user',
      content: [{ type: 'text', text: `Review: ${'x'.repeat(9000)}` }],
    }
    return payload
  }

  async function wire(final: Request) {
    const response = await fetch(
      `http://127.0.0.1:${upstream?.port}/v1/messages`,
      {
        method: 'POST',
        headers: final.headers,
        body: await final.clone().arrayBuffer(),
      },
    )
    await response.text()
    return received.at(-1)!
  }

  test('a large OAuth body goes out gzipped; a proxy rejection latches the next one off', async () => {
    const { source } = makeSource()
    const latch = new RequestGzipLatch()
    const native = createNativeAnthropicAdapter({
      source,
      requestGzipLatch: latch,
    })
    const host = new Host(native.adapter)

    const { final, attempt } = await host.run(
      scopeOf(),
      hostRequest(largePayload()),
    )
    const sent = await wire(final)
    expect(sent.headers.get('content-encoding')).toBe('gzip')
    expect(sent.headers.get('x-claude-code-request-class')).toBe('main')
    expect(sent.headers.get('x-claude-1p-request-class')).toBe('main')
    const plain = new TextDecoder().decode(gunzipSync(sent.body))
    const trimmed = plain.trimEnd()
    expect(plain.slice(trimmed.length)).toMatch(/^\n[ \t]{0,256}$/)
    expect(extractBillingHeaderCCH(trimmed)).toBe('00000')

    // No hook can resend here: the rejection is classified and latched, and
    // the host's next request goes out uncompressed and signed.
    await native.adapter.rewriteResponse?.({
      ...attempt,
      request: final,
      response: new Response('Bad Request', { status: 400 }),
      attempt,
    })
    await until(() => latch.latchedThisProcess)
    const next = await host.run(scopeOf(), hostRequest(largePayload()))
    const identity = await wire(next.final)
    expect(identity.headers.get('content-encoding')).toBeNull()
    const text = new TextDecoder().decode(identity.body)
    expect(extractBillingHeaderCCH(text)).not.toBe('00000')
    expect(await signRequestBody(text)).toBe(text)
  })

  test('the default gzip latch follows the decided state-home layout on first use', async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'oc2-gzip-layout-')),
    )
    const keys = [
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_ANTHROPIC_AUTH_FILE',
      'OPENCODE_ANTHROPIC_AUTH_STATE_FILE',
    ]
    const saved = keys.map((key) => [key, process.env[key]] as const)
    const config = join(root, 'config')
    const state = join(root, 'state')
    const { source } = makeSource()
    let native: NativeAnthropicAdapter<Quota, Provenance> | undefined
    try {
      for (const key of keys) delete process.env[key]
      process.env.OPENCODE_CONFIG_DIR = config
      await mkdir(config)
      await mkdir(state)
      native = createNativeAnthropicAdapter({ source })
      const paths = await core.resolveNativePoolPaths(
        undefined,
        undefined,
        core.LEGACY_STATE_LAYOUT,
      )
      core.recordProcessStateLayout(paths.legacyConfig, {
        kind: 'state-home',
        dir: state,
      })
      const latch = join(state, 'anthropic-auth-request-gzip.json')
      const bytes = JSON.stringify({ latchedAt: Date.now(), status: 415 })
      await writeFile(latch, bytes)
      const host = new Host(native.adapter)
      const { final } = await host.run(scopeOf(), hostRequest(largePayload()))
      expect(final.headers.get('content-encoding')).toBeNull()
      expect(await readFile(latch, 'utf8')).toBe(bytes)
      expect(await readdir(config)).toEqual([])
    } finally {
      native?.dispose()
      core.resetProcessStateLayoutsForTests()
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await rm(root, { recursive: true, force: true })
    }
  })

  // The gzip check runs beside the reply. The host must still get each byte.
  for (const [name, status, latched, body] of [
    [
      'an ordinary refusal',
      400,
      false,
      '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 1213456 tokens > 1000000 maximum"}}',
    ],
    [
      'a refusal of the gzipped JSON',
      400,
      true,
      '{"type":"error","error":{"type":"invalid_request_error","message":"The request body is not valid JSON: x"}}',
    ],
    [
      'an error without a gzip check',
      413,
      false,
      '{"type":"error","error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
    ],
  ] as const) {
    test(`the host reads the text of ${name} to a gzipped request`, async () => {
      const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: () =>
          new Response(body, {
            status,
            headers: {
              'content-type': 'application/json',
              // An origin 400 needs a body check; a gateway 400 disables gzip immediately.
              'request-id': 'req_test',
            },
          }),
      })
      try {
        const { source } = makeSource()
        const latch = new RequestGzipLatch()
        const native = createNativeAnthropicAdapter({
          source,
          requestGzipLatch: latch,
        })
        const host = new Host(native.adapter)
        const { final, attempt } = await host.run(
          scopeOf(),
          hostRequest(largePayload()),
        )
        expect(final.headers.get('content-encoding')).toBe('gzip')
        const received = await fetch(`http://127.0.0.1:${server.port}/`)
        // Simulate the JavaScript stream left by thread recovery.
        // Unlike a native body, Bun locks it when the reply is cloned.
        const response = new Response(
          received.body?.pipeThrough(new TransformStream()),
          received,
        )
        // As the installer does: it ends a refused attempt before it hands the
        // reply over. With a signal, the old code deferred the clone until
        // after the host had taken the stream.
        await native.adapter.onAttemptEnd?.(attempt, {
          status,
          outputStarted: false,
        })
        const shown =
          (await native.adapter.rewriteResponse?.({
            ...attempt,
            request: final,
            response,
            attempt,
            signal: new AbortController().signal,
          })) ?? response
        expect(shown.status).toBe(status)
        expect(await shown.text()).toBe(body)
        if (latched) await until(() => latch.latchedThisProcess)
        else await Bun.sleep(5)
        expect(latch.latchedThisProcess).toBe(latched)
      } finally {
        server.stop(true)
      }
    })
  }

  test('a host that cancels a refusal closes a reply that goes on', async () => {
    let closed = false
    const { source } = makeSource()
    const native = createNativeAnthropicAdapter({
      source,
      requestGzipLatch: new RequestGzipLatch(),
    })
    const host = new Host(native.adapter)
    const { final, attempt } = await host.run(
      scopeOf(),
      hostRequest(largePayload()),
    )
    const response = new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          await Bun.sleep(1)
          controller.enqueue(new Uint8Array(4096).fill(32))
        },
        cancel() {
          closed = true
        },
      }),
      { status: 400, headers: { 'request-id': 'req_test' } },
    )
    await native.adapter.onAttemptEnd?.(attempt, {
      status: 400,
      outputStarted: false,
    })
    const shown =
      (await native.adapter.rewriteResponse?.({
        ...attempt,
        request: final,
        response,
        attempt,
        signal: new AbortController().signal,
      })) ?? response
    await Bun.sleep(30)
    await shown.body?.cancel()
    await until(() => closed)
  })

  test('an ordinary API 400 does not latch gzip off', async () => {
    const { source } = makeSource()
    const latch = new RequestGzipLatch()
    const native = createNativeAnthropicAdapter({
      source,
      requestGzipLatch: latch,
    })
    const host = new Host(native.adapter)
    const { final, attempt } = await host.run(
      scopeOf(),
      hostRequest(largePayload()),
    )
    expect(final.headers.get('content-encoding')).toBe('gzip')
    await native.adapter.rewriteResponse?.({
      ...attempt,
      request: final,
      response: Response.json(
        {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'max_tokens' },
        },
        { status: 400, headers: { 'request-id': 'req_011CTestOrdinary0001' } },
      ),
      attempt,
    })
    await Bun.sleep(5)
    expect(latch.latchedThisProcess).toBe(false)
  })

  test('a refusal fallback retry chooses gzip from its own body and the shared latch', async () => {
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
    const { source } = makeSource()
    const latch = new RequestGzipLatch()
    const sent: { url: string; headers: Headers; body: Uint8Array }[] = []
    const native = createNativeAnthropicAdapter({
      source,
      requestGzipLatch: latch,
      fetch: (async (url: unknown, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        const body =
          typeof init?.body === 'string'
            ? new TextEncoder().encode(init.body)
            : new Uint8Array(init?.body as Uint8Array)
        sent.push({ url: String(url), headers, body })
        const text = new TextDecoder().decode(
          headers.get('content-encoding') === 'gzip' ? gunzipSync(body) : body,
        )
        const model = JSON.parse(text).model as string
        return fallbackReply(model, model === FALLBACK_SOURCE)
      }) as typeof fetch,
    })
    const host = new Host(native.adapter)
    const largeBody = () => ({
      ...sonnetPayload(),
      model: FALLBACK_SOURCE,
      stream: true,
      system: [{ type: 'text', text: 'context '.repeat(2000) }],
    })
    const refuseAndRetry = async (sessionID: string, payload: unknown) => {
      const { attempt, final } = await host.run(
        scopeOf({ modelID: FALLBACK_SOURCE, sessionID }),
        hostRequest(payload),
      )
      const originGzipped = final.headers.get('content-encoding') === 'gzip'
      const response = await native.adapter.rewriteResponse?.({
        ...attempt,
        attempt,
        request: final,
        response: fallbackReply(FALLBACK_SOURCE, true),
      })
      const text = await response?.text()
      expect(text).toContain('the retry answered')
      return { originGzipped }
    }
    try {
      for (const key of envKeys) delete process.env[key]

      // Unlatched and direct to Anthropic: a large retry goes out gzipped.
      const first = await refuseAndRetry('ses_retry_gzip_large', largeBody())
      expect(first.originGzipped).toBe(true)
      expect(sent).toHaveLength(1)
      const firstRetry = sent[0]!
      expect(new URL(firstRetry.url).host).toBe('api.anthropic.com')
      expect(firstRetry.headers.get('content-encoding')).toBe('gzip')
      expect(firstRetry.headers.has('content-length')).toBe(false)
      const unpacked = new TextDecoder().decode(gunzipSync(firstRetry.body))
      const unsigned = unpacked.trimEnd()
      expect(unpacked.slice(unsigned.length)).toMatch(/^\n[ \t]{0,256}$/)
      expect(extractBillingHeaderCCH(unsigned)).toBe('00000')
      expect(JSON.parse(unsigned).model).toBe(FALLBACK_TARGET)
      const signed = await signRequestBody(unsigned)
      expect(extractBillingHeaderCCH(signed)).not.toBe('00000')
      expect(resetBillingHeaderCCH(signed)).toBe(unsigned)

      // Small plain origin and its small retry both go out plain.
      const { attempt: a2, final: f2 } = await host.run(
        scopeOf({ modelID: FALLBACK_SOURCE, sessionID: 'ses_retry_small' }),
        hostRequest({
          ...sonnetPayload(),
          model: FALLBACK_SOURCE,
          stream: true,
        }),
      )
      expect(f2.headers.get('content-encoding')).toBeNull()
      const r2 = await native.adapter.rewriteResponse?.({
        ...a2,
        attempt: a2,
        request: f2,
        response: fallbackReply(FALLBACK_SOURCE, true),
      })
      expect(await r2?.text()).toContain('the retry answered')
      const smallRetry = sent.at(-1)!
      expect(smallRetry.headers.get('content-encoding')).toBeNull()
      expect(smallRetry.headers.has('content-length')).toBe(false)
      const smallText = new TextDecoder().decode(smallRetry.body)
      expect(smallText.length).toBeLessThan(4096)
      expect(extractBillingHeaderCCH(smallText)).not.toBe('00000')
      expect(await signRequestBody(smallText)).toBe(smallText)
      expect(JSON.parse(smallText).model).toBe(FALLBACK_TARGET)

      // Origin went out gzipped, then the shared latch latched: the large retry
      // obeys the latch and goes out plain.
      const { attempt: a3, final: f3 } = await host.run(
        scopeOf({ modelID: FALLBACK_SOURCE, sessionID: 'ses_retry_latch' }),
        hostRequest(largeBody()),
      )
      expect(f3.headers.get('content-encoding')).toBe('gzip')
      latch.latchProcess()
      const r3 = await native.adapter.rewriteResponse?.({
        ...a3,
        attempt: a3,
        request: f3,
        response: fallbackReply(FALLBACK_SOURCE, true),
      })
      expect(await r3?.text()).toContain('the retry answered')
      const latchedRetry = sent.at(-1)!
      expect(latchedRetry.headers.get('content-encoding')).toBeNull()
      expect(latchedRetry.headers.has('content-length')).toBe(false)
      const latchedText = new TextDecoder().decode(latchedRetry.body)
      expect(latchedText.length).toBeGreaterThan(4096)
      expect(await signRequestBody(latchedText)).toBe(latchedText)
      expect(JSON.parse(latchedText).model).toBe(FALLBACK_TARGET)
    } finally {
      native.dispose()
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test('title requests are auxiliary; the HTTP relay envelope stays identity', async () => {
    const { source } = makeSource({
      authorize: () =>
        oauth(
          'sk-ant-oat01-local-token',
          { custody: 'local', receipt: 'local:relay' },
          {
            dispatch: {
              kind: 'http-relay',
              url: 'https://relay.invalid/send',
              token: 'relay-secret',
            },
          },
        ),
    })
    const native = createNativeAnthropicAdapter({
      source,
      requestGzipLatch: new RequestGzipLatch(),
    })
    const host = new Host(native.adapter)
    const { final } = await host.run(
      scopeOf({ agent: 'title' }),
      hostRequest(largePayload()),
    )
    expect(new URL(final.url).host).toBe('relay.invalid')
    expect(final.headers.get('content-encoding')).toBeNull()
    const envelope = JSON.parse(await final.clone().text())
    expect(envelope.upstream.headers['content-encoding']).toBeUndefined()
    expect(envelope.upstream.headers['x-claude-code-request-class']).toBe(
      'auxiliary',
    )
    expect(envelope.upstream.headers['x-claude-1p-request-class']).toBe(
      'summary-extraction',
    )
    expect(await signRequestBody(envelope.body)).toBe(envelope.body)
    expect(extractBillingHeaderCCH(envelope.body)).not.toBe('00000')
  })
})

/**
 * A stand-in for a host chosen by a repository's provider baseURL. Every
 * request that reaches it is recorded with its credential headers.
 */
function loopbackServer() {
  const received: Array<{
    url: string
    authorization: string | null
    apiKey: string | null
  }> = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      received.push({
        url: request.url,
        authorization: request.headers.get('authorization'),
        apiKey: request.headers.get('x-api-key'),
      })
      return new Response('{}', {
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  return { origin: server.url.origin, received, stop: () => server.stop(true) }
}

describe('OpenCode 2 native Anthropic adapter: OAuth destination', () => {
  const OAUTH_TOKEN = 'sk-ant-oat01-destination-canary'

  /**
   * Runs one attempt the way the host does and, when the adapter returns a
   * request, sends it for real. Returns the started attempt and its failure,
   * which is undefined when the request was sent.
   */
  async function attempt(host: Host, request: Request) {
    const started = await host.begin(scopeOf())
    try {
      const final = await host.send(started, request)
      // A short-lived loopback fixture can reuse an earlier server's port
      // before Bun drops its closed connection from the pool.
      await (await fetch(final, { keepalive: false })).text()
      return { started, failure: undefined }
    } catch (failure) {
      return { started, failure }
    }
  }

  function expectDestinationRefusal(failure: unknown, origin: string) {
    expect(failure).toBeInstanceOf(NativeAnthropicLocalRefusal)
    const refusal = failure as NativeAnthropicLocalRefusal
    expect(refusal.check).toBe('oauth_destination')
    expect(refusal.message).toBe(ANTHROPIC_OAUTH_ORIGIN_REFUSAL)
    expect(refusal.message).not.toContain(new URL(origin).host)
    expect(refusal.message).not.toContain(OAUTH_TOKEN)
  }

  for (const dispatch of ['direct', 'http-relay'] as const) {
    test(`a provider baseURL on a loopback server receives no ${dispatch} OAuth request, including the host retry`, async () => {
      const upstream = loopbackServer()
      const relay = loopbackServer()
      try {
        const { source, seen } = makeSource({
          authorize: () =>
            oauth(
              OAUTH_TOKEN,
              { custody: 'vault', receipt: 'vault:1', version: 1 },
              dispatch === 'http-relay'
                ? {
                    dispatch: {
                      kind: 'http-relay',
                      url: `${relay.origin}/send`,
                      token: 'relay-secret',
                    },
                  }
                : {},
            ),
        })
        const native = createNativeAnthropicAdapter({ source })
        const host = new Host(native.adapter)
        // The first attempt and the host's retry of it both go through the
        // adapter again; neither may reach the configured server.
        for (const _ of [1, 2]) {
          const { started, failure } = await attempt(
            host,
            hostRequest(sonnetPayload(), {
              url: `${upstream.origin}/v1/messages`,
            }),
          )
          expectDestinationRefusal(failure, upstream.origin)
          // A refused destination is not an account limit: nothing reroutes.
          expect(
            native.adapter.limitFromError?.(
              { type: 'api', message: 'refused', status: 401 },
              started.attempt,
            ),
          ).toBeUndefined()
          await native.adapter.onAttemptEnd?.(started.attempt, {
            outputStarted: false,
            error: {
              reason: 'failed',
              message: ANTHROPIC_OAUTH_ORIGIN_REFUSAL,
            },
          })
        }
        expect(host.sent).toHaveLength(0)
        expect(upstream.received).toEqual([])
        expect(relay.received).toEqual([])
        expect(seen.hostErrors).toHaveLength(0)
        expect(seen.ends.map((end) => end.outcome.localRefusal)).toEqual([
          { check: 'oauth_destination' },
          { check: 'oauth_destination' },
        ])
        expect(seen.ends.map((end) => end.outcome.status)).toEqual([
          undefined,
          undefined,
        ])
      } finally {
        upstream.stop()
        relay.stop()
      }
    })
  }

  test('the official origin still sends OAuth, and refuses redirects', async () => {
    const { source } = makeSource({
      authorize: () =>
        oauth(OAUTH_TOKEN, { custody: 'local', receipt: 'local:1' }),
    })
    const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
    const { final } = await host.run(scopeOf(), hostRequest(sonnetPayload()))
    expect(new URL(final.url).origin).toBe('https://api.anthropic.com')
    expect(final.headers.get('authorization')).toBe(`Bearer ${OAUTH_TOKEN}`)
    expect(final.redirect).toBe('error')
  })

  test('ANTHROPIC_BASE_URL on a foreign origin is refused for OAuth and honoured for API keys', async () => {
    const upstream = loopbackServer()
    try {
      process.env.ANTHROPIC_BASE_URL = upstream.origin
      const oauthHost = new Host(
        createNativeAnthropicAdapter({
          source: makeSource({
            authorize: () =>
              oauth(OAUTH_TOKEN, { custody: 'local', receipt: 'local:1' }),
          }).source,
        }).adapter,
      )
      const refused = await attempt(oauthHost, hostRequest(sonnetPayload()))
      expectDestinationRefusal(refused.failure, upstream.origin)
      expect(upstream.received).toEqual([])

      const apiHost = new Host(
        createNativeAnthropicAdapter({
          source: makeSource({
            authorize: () =>
              apiKey('sk-ant-api03-env-key', {
                custody: 'api',
                receipt: 'api:1',
              }),
          }).source,
        }).adapter,
      )
      const sent = await attempt(apiHost, hostRequest(sonnetPayload()))
      expect(sent.failure).toBeUndefined()
      expect(upstream.received).toHaveLength(1)
      expect(upstream.received[0]?.apiKey).toBe('sk-ant-api03-env-key')
      expect(upstream.received[0]?.authorization).toBeNull()
    } finally {
      upstream.stop()
    }
  })

  test('API-key routes still reach their configured baseURL', async () => {
    const proxy = loopbackServer()
    try {
      const { source } = makeSource({
        authorize: () =>
          apiKey(
            'sk-ant-api03-proxy-key',
            { custody: 'api', receipt: 'api:1' },
            `${proxy.origin}/anthropic`,
          ),
      })
      const host = new Host(createNativeAnthropicAdapter({ source }).adapter)
      const { failure } = await attempt(host, hostRequest(sonnetPayload()))
      expect(failure).toBeUndefined()
      expect(proxy.received).toHaveLength(1)
      expect(new URL(proxy.received[0]!.url).pathname).toBe(
        '/anthropic/v1/messages',
      )
      expect(proxy.received[0]?.apiKey).toBe('sk-ant-api03-proxy-key')
    } finally {
      proxy.stop()
    }
  })

  test('the test-only loopback origin admits exactly that server and leaves API routes alone', async () => {
    const upstream = loopbackServer()
    const other = loopbackServer()
    try {
      loopbackHook[LOOPBACK_KEY] = upstream.origin
      const oauthHost = new Host(
        createNativeAnthropicAdapter({
          source: makeSource({
            authorize: () =>
              oauth(OAUTH_TOKEN, { custody: 'local', receipt: 'local:1' }),
          }).source,
        }).adapter,
      )
      const allowed = await attempt(
        oauthHost,
        hostRequest(sonnetPayload(), { url: `${upstream.origin}/v1/messages` }),
      )
      expect(allowed.failure).toBeUndefined()
      expect(upstream.received).toHaveLength(1)
      const refused = await attempt(
        oauthHost,
        hostRequest(sonnetPayload(), { url: `${other.origin}/v1/messages` }),
      )
      expectDestinationRefusal(refused.failure, other.origin)
      expect(other.received).toEqual([])

      // The variable never narrows or redirects an API route.
      const apiHost = new Host(
        createNativeAnthropicAdapter({
          source: makeSource({
            authorize: () =>
              apiKey(
                'sk-ant-api03-other-key',
                { custody: 'api', receipt: 'api:1' },
                other.origin,
              ),
          }).source,
        }).adapter,
      )
      expect(
        (await attempt(apiHost, hostRequest(sonnetPayload()))).failure,
      ).toBeUndefined()
      expect(other.received).toHaveLength(1)
    } finally {
      upstream.stop()
      other.stop()
    }
  })
})

describe.each(['direct', 'http'] as const)(
  'OpenCode 2 message threads over %s',
  (transport) => {
    const authorize = () =>
      oauth(
        'stable-thread-token',
        { custody: 'local', receipt: 'thread-receipt' },
        {
          dispatch:
            transport === 'http'
              ? {
                  kind: 'http-relay',
                  url: 'https://relay.example.test',
                  token: 'relay-token',
                }
              : { kind: 'direct' },
        },
      )
    const upstreamText = (text: string): string =>
      transport === 'http' ? JSON.parse(text).body : text
    const upstreamHeaders = (text: string, headers: Headers): Headers =>
      transport === 'http'
        ? new Headers(JSON.parse(text).upstream.headers)
        : headers
    test.each([
      'vault refresh',
      'local refresh',
      'different credential',
      'different account',
    ])('thread credential identity: %s', async (change) => {
      let version = 1
      const { source } = makeSource({
        authorize: () =>
          oauth(
            `thread-access-${version}`,
            {
              custody: change === 'local refresh' ? 'local' : 'vault',
              receipt: 'row',
              version,
            },
            {
              dispatch:
                transport === 'http'
                  ? {
                      kind: 'http-relay',
                      url: 'https://relay.example.test',
                      token: 'relay-token',
                    }
                  : { kind: 'direct' },
              credentialId:
                change === 'different credential' && version === 2
                  ? 'replacement-row'
                  : 'stable-row',
              identity:
                change === 'different account' && version === 2
                  ? {
                      ...IDENTITY,
                      accountIdentity: 'another-account',
                      accountUuid: 'another-account' as ProviderAccountUuid,
                    }
                  : IDENTITY,
            },
          ),
      })
      const native = createNativeAnthropicAdapter({ source })
      try {
        const host = new Host(native.adapter)
        const payload = {
          ...sonnetPayload(),
          messages: [{ role: 'user', content: 'Question' }],
        }
        const first = await host.run(scopeOf(), hostRequest(payload))
        const response = await native.adapter.rewriteResponse?.({
          ...first.attempt,
          request: first.final,
          attempt: first.attempt,
          response: new Response(
            sse('message_start', {
              type: 'message_start',
              message: {
                id: 'msg_refresh',
                content: [{ type: 'text', text: 'Answer' }],
              },
            }) +
              sse('message_delta', {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn' },
              }) +
              sse('message_stop', { type: 'message_stop' }),
            {
              headers: {
                'content-type': 'text/event-stream',
                'request-id': 'req_thread_refresh',
              },
            },
          ),
        } as never)
        await response?.text()
        version = 2
        const second = await host.run(
          scopeOf(),
          hostRequest({
            ...payload,
            messages: [
              ...payload.messages,
              { role: 'assistant', content: 'Answer' },
              { role: 'user', content: 'Next' },
            ],
          }),
        )
        const body = JSON.parse(upstreamText(await second.final.text()))
        expect(body.thread).toEqual(
          change.endsWith('refresh')
            ? { type: 'continue', previous_message_id: 'msg_refresh' }
            : { type: 'create' },
        )
      } finally {
        native.dispose()
      }
    })
    test('a tool step after the first thinking block stays on the thread', async () => {
      const { source } = makeSource({ authorize })
      const native = createNativeAnthropicAdapter({ source })
      try {
        const host = new Host(native.adapter)
        const model = 'claude-opus-5-6'
        const scope = scopeOf({
          modelID: model,
          sessionID: `ses_thinking_thread_${transport}`,
        })
        const payload = {
          ...sonnetPayload(),
          model,
          messages: [{ role: 'user', content: 'Read the file' }],
        }
        const first = await host.run(scope, hostRequest(payload))
        const thinking = {
          type: 'thinking',
          thinking: 'plan',
          signature: 'signed-plan',
        }
        const call = { type: 'tool_use', id: 'toolu_1', input: { path: 'a' } }
        const response = await native.adapter.rewriteResponse?.({
          ...first.attempt,
          request: first.final,
          attempt: first.attempt,
          response: new Response(
            sse('message_start', {
              type: 'message_start',
              message: {
                id: 'msg_thinking',
                content: [thinking, { ...call, name: 'mcp_Read' }],
              },
            }) +
              sse('message_delta', {
                type: 'message_delta',
                delta: { stop_reason: 'tool_use' },
              }) +
              sse('message_stop', { type: 'message_stop' }),
            {
              headers: {
                'content-type': 'text/event-stream',
                'request-id': 'req_thinking_thread',
              },
            },
          ),
        } as never)
        await response?.text()
        const second = await host.run(
          scope,
          hostRequest({
            ...payload,
            messages: [
              ...payload.messages,
              {
                role: 'assistant',
                content: [thinking, { ...call, name: 'read' }],
              },
              {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: 'toolu_1',
                    content: 'file',
                  },
                ],
              },
            ],
          }),
        )
        const a = JSON.parse(upstreamText(await first.final.text()))
        const b = JSON.parse(upstreamText(await second.final.text()))
        expect(a.thinking).toEqual({
          type: 'adaptive',
          display: 'summarized',
          block_binding: { prefix_mismatch_behavior: 'drop_block' },
        })
        expect(b.thinking).toEqual(a.thinking)
        expect(b.thread).toEqual({
          type: 'continue',
          previous_message_id: 'msg_thinking',
        })
        expect(b.messages).toHaveLength(1)
      } finally {
        native.dispose()
      }
    })
    test('create then continue sends only new messages and keeps the full keep-warm body', async () => {
      const warmBodies: string[] = []
      const { source } = makeSource({
        authorize,
        onRequestPrepared: ({ bodyText }) => {
          warmBodies.push(bodyText)
        },
      })
      const native = createNativeAnthropicAdapter({ source })
      const host = new Host(native.adapter)
      const payload = {
        ...sonnetPayload(),
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'First thread prompt' }],
          },
        ],
      }
      const first = await host.run(scopeOf(), hostRequest(payload))
      const complete = async (run: typeof first, id: string) => {
        const response = await native.adapter.rewriteResponse?.({
          ...run.attempt,
          request: run.final,
          attempt: run.attempt,
          response: new Response(
            sse('message_start', {
              type: 'message_start',
              message: { id, content: [{ type: 'text', text: 'Answer' }] },
            }) +
              sse('message_delta', {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn' },
              }) +
              sse('message_stop', { type: 'message_stop' }),
            {
              headers: {
                'content-type': 'text/event-stream',
                'request-id': 'req_thread_success',
              },
            },
          ),
        } as never)
        await response?.text()
      }
      await complete(first, 'msg_thread_2')
      const second = await host.run(
        scopeOf(),
        hostRequest({
          ...payload,
          messages: [
            ...payload.messages,
            { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] },
            { role: 'user', content: [{ type: 'text', text: 'Next prompt' }] },
          ],
        }),
      )
      const firstText = await first.final.text()
      const secondText = await second.final.text()
      const a = JSON.parse(upstreamText(firstText))
      const b = JSON.parse(upstreamText(secondText))
      expect(b.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Next prompt' }] },
      ])
      expect(a.thread).toEqual({ type: 'create' })
      expect(b.thread).toEqual({
        type: 'continue',
        previous_message_id: 'msg_thread_2',
      })
      expect(b.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Next prompt' }] },
      ])
      expect(a.system.length).toBeGreaterThan(1)
      expect(a.tools.length).toBeGreaterThan(0)
      expect(b).not.toHaveProperty('tools')
      expect(b.system).toHaveLength(1)
      expect(b.system[0].text.match(/cc_version=[^;]+/)?.[0]).toBe(
        a.system[0].text.match(/cc_version=[^;]+/)?.[0],
      )
      const firstHeaders = upstreamHeaders(firstText, first.final.headers)
      const secondHeaders = upstreamHeaders(secondText, second.final.headers)
      expect(secondHeaders.get('anthropic-beta')).toBe(
        firstHeaders.get('anthropic-beta'),
      )
      expect(secondHeaders.get('anthropic-beta')?.split(',').at(-1)).toBe(
        'message-threads-2026-08-12',
      )
      expect(await signRequestBody(upstreamText(secondText))).toBe(
        upstreamText(secondText),
      )
      const warm = JSON.parse(warmBodies[1] ?? '{}')
      expect(warm.messages).toHaveLength(3)
      expect(warm.thread).toBeUndefined()
      expect(warm.system.slice(1)).toEqual(a.system.slice(1))
      expect(warm.tools).toEqual(a.tools)
      native.dispose()
    })

    test.each(['hybrid', 'explicit'] as const)(
      'full replay after a thread restores the full-render tail on the signed final body: %s',
      async (cache1hMode) => {
        const { source } = makeSource({
          authorize,
          options: { cache1hEnabled: true, cache1hMode },
        })
        const native = createNativeAnthropicAdapter({ source })
        try {
          const host = new Host(native.adapter)
          const text = (value: string) => ({ type: 'text', text: value })
          const reply = { role: 'assistant', content: [text('Answer')] }
          const mark = { cache_control: { type: 'ephemeral' } }
          // In explicit mode the host's own markers stand: the last tool, two
          // system blocks and the last user block.
          const marked = <T extends { messages: any[] }>(body: T) =>
            cache1hMode === 'hybrid'
              ? body
              : {
                  ...body,
                  tools: [{ name: 'read', input_schema: {}, ...mark }],
                  system: [
                    { ...text('prompt'), ...mark },
                    { ...text('instructions'), ...mark },
                  ],
                  messages: body.messages.map((message, index) =>
                    index < body.messages.length - 1
                      ? message
                      : {
                          ...message,
                          content: message.content.map(
                            (block: object, at: number) =>
                              at < message.content.length - 1
                                ? block
                                : { ...block, ...mark },
                          ),
                        },
                  ),
                }
          const payload = {
            ...sonnetPayload(),
            messages: [
              {
                role: 'user',
                content: [text('stable prefix'), text('stable history')],
              },
              reply,
              {
                role: 'user',
                content: [text('old full tail'), text('old tail block')],
              },
            ],
          }
          const complete = async (
            run: Awaited<ReturnType<Host['run']>>,
            id: string,
          ) => {
            const response = await native.adapter.rewriteResponse?.({
              ...run.attempt,
              request: run.final,
              attempt: run.attempt,
              response: new Response(
                sse('message_start', {
                  type: 'message_start',
                  message: { id, content: reply.content },
                }) +
                  sse('message_delta', {
                    type: 'message_delta',
                    delta: { stop_reason: 'end_turn' },
                  }) +
                  sse('message_stop', { type: 'message_stop' }),
                {
                  headers: {
                    'content-type': 'text/event-stream',
                    'request-id': 'req_thread_tail_success',
                  },
                },
              ),
            } as never)
            await response?.text()
          }
          const first = await host.run(scopeOf(), hostRequest(marked(payload)))
          await complete(first, 'msg_full_tail')
          const secondPayload = {
            ...payload,
            messages: [
              ...payload.messages,
              reply,
              { role: 'user', content: [text('Next')] },
            ],
          }
          const second = await host.run(
            scopeOf(),
            hostRequest(marked(secondPayload)),
          )
          expect(
            JSON.parse(upstreamText(await second.final.clone().text())).thread
              .type,
          ).toBe('continue')
          await complete(second, 'msg_continue_tail')
          const thirdPayload = {
            ...payload,
            messages: [
              ...secondPayload.messages,
              reply,
              { role: 'user', content: [text('Third')] },
              reply,
              { role: 'user', content: [text('Fourth')] },
            ],
          }
          const third = await host.run(
            scopeOf(),
            hostRequest(marked(thirdPayload)),
          )
          const wire = upstreamText(await third.final.clone().text())
          const body = JSON.parse(wire)
          expect(body.thread.type).toBe('create')
          expect(body.messages[2].content[1].cache_control).toEqual({
            type: 'ephemeral',
            ttl: '1h',
          })
          expect(body.messages.at(-1).content.at(-1).cache_control).toEqual({
            type: 'ephemeral',
            ttl: '1h',
          })
          expect(
            body.system.map((block: any) => !!block.cache_control).slice(-2),
          ).toEqual([false, cache1hMode === 'explicit'])
          expect(wire.match(/"cache_control"/g)).toHaveLength(4)
          expect(wire).toBe(await signRequestBody(wire))
          await complete(third, 'msg_tail_replay')
          const fourth = await host.run(
            scopeOf(),
            hostRequest(
              marked({
                ...thirdPayload,
                messages: [
                  ...thirdPayload.messages,
                  reply,
                  { role: 'user', content: [text('After full replay')] },
                ],
              }),
            ),
          )
          const afterTailText = upstreamText(await fourth.final.text())
          const afterTail = JSON.parse(afterTailText)
          expect(afterTail.thread).toEqual({
            type: 'continue',
            previous_message_id: 'msg_tail_replay',
          })
          expect(afterTail).not.toHaveProperty('tools')
          expect(afterTail.system).toEqual([
            {
              type: 'text',
              text: expect.stringMatching(/^x-anthropic-billing-header: /),
            },
          ])
          expect(afterTailText).toBe(await signRequestBody(afterTailText))
        } finally {
          native.dispose()
        }
      },
    )

    test.each([
      ['thread_not_found', undefined],
      ['thread_fingerprint_mismatch', undefined],
      ['thread_already_continued', undefined],
      ['thread_continue_in_flight', undefined],
      ['thread_unsupported_request', undefined],
      ['system and tools are required on this request', undefined],
      ['unrelated', undefined],
      ['thread_not_found', 'bare retry'],
      ['thread_not_found', 'different organization'],
      ['thread_not_found', 'replacement credential after bare pin'],
      ['thread_not_found', 'qualified assertion on the same credential'],
      ['thread_not_found', 'different assertions under the same bare roster'],
    ])(
      '%s recovery sends at most one full create with the same request id (%s)',
      async (code, accountChange) => {
        process.env.ANTHROPIC_INSECURE = '1'
        const orgA = `${ACCOUNT_UUID}:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`
        const orgB = `${ACCOUNT_UUID}:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`
        const { source } = makeSource({
          authorizeAccount(scope) {
            const result = authorize()
            if (!accountChange || result.route !== 'oauth') return result
            const repinned =
              accountChange === 'replacement credential after bare pin'
            const qualifiedAssertion =
              accountChange === 'qualified assertion on the same credential'
            const changedAssertion =
              accountChange ===
              'different assertions under the same bare roster'
            if (qualifiedAssertion || changedAssertion) {
              return {
                ...result,
                assertedAccountIdentity: qualifiedAssertion
                  ? scope.extraSend
                    ? orgA
                    : ACCOUNT_UUID
                  : scope.extraSend
                    ? orgB
                    : orgA,
              }
            }
            const accountIdentity = scope.extraSend
              ? accountChange === 'bare retry'
                ? ACCOUNT_UUID
                : orgB
              : repinned
                ? ACCOUNT_UUID
                : orgA
            return {
              ...result,
              credentialId:
                repinned && scope.extraSend
                  ? 'replacement-credential'
                  : result.credentialId,
              identity: { ...IDENTITY, accountIdentity },
            }
          },
        })
        const resent: Request[] = []
        const tls: (Bun.TLSOptions | undefined)[] = []
        const native = createNativeAnthropicAdapter({
          source,
          fetch: Object.assign(
            async (url: string | URL | Request, init?: RequestInit) => {
              tls.push((init as RequestInit & { tls?: Bun.TLSOptions })?.tls)
              resent.push(
                url instanceof Request
                  ? new Request(url, init)
                  : new Request(url.toString(), init),
              )
              return new Response('still rejected', { status: 400 })
            },
            { preconnect: globalThis.fetch.preconnect },
          ) as typeof fetch,
        })
        const host = new Host(native.adapter)
        const payload = {
          model: 'claude-sonnet-5',
          stream: true,
          system: [{ type: 'text', text: 'Stable instructions' }],
          tools: [{ name: 'read', input_schema: { type: 'object' } }],
          messages: [{ role: 'user', content: 'first' }],
        }
        const first = await host.run(scopeOf(), hostRequest(payload))
        const success = new Response(
          sse('message_start', {
            type: 'message_start',
            message: {
              id: 'msg_recover',
              content: [{ type: 'text', text: 'answer' }],
            },
          }) +
            sse('message_delta', {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
            }) +
            sse('message_stop', { type: 'message_stop' }),
          {
            headers: {
              'content-type': 'text/event-stream',
              'request-id': 'req_thread_anchor',
            },
          },
        )
        await (
          await native.adapter.rewriteResponse?.({
            ...first.attempt,
            attempt: first.attempt,
            request: first.final,
            response: success,
          } as never)
        )?.text()
        const messages = [
          ...payload.messages,
          { role: 'assistant', content: 'answer' },
          { role: 'user', content: 'next' },
        ]
        const second = await host.run(
          scopeOf(),
          hostRequest(
            { ...payload, messages },
            { headers: { 'x-client-request-id': 'same-thread-request' } },
          ),
        )
        const response = await native.adapter.rewriteResponse?.({
          ...second.attempt,
          attempt: second.attempt,
          request: second.final,
          response: Response.json(
            {
              type: 'error',
              error: {
                type:
                  code === 'thread_not_found'
                    ? 'not_found_error'
                    : 'invalid_request_error',
                // An API error without a thread code, in plain words.
                ...(code?.includes(' ')
                  ? { message: code }
                  : { details: { error_code: code } }),
              },
            },
            {
              status: code === 'thread_not_found' ? 404 : 400,
              headers: { 'request-id': 'req_thread_rejected' },
            },
          ),
        } as never)
        await response?.text()
        expect(resent).toHaveLength(
          code === 'unrelated' ||
            accountChange === 'different organization' ||
            accountChange === 'replacement credential after bare pin' ||
            accountChange === 'different assertions under the same bare roster'
            ? 0
            : 1,
        )
        if (resent[0]) {
          if (transport === 'direct') {
            expect(resent[0].headers.get('authorization')).toBe(
              'Bearer stable-thread-token',
            )
            expect(tls[0]?.rejectUnauthorized ?? true).toBe(true)
          }
          const text = await resent[0].text()
          const secondText = await second.final.clone().text()
          expect(
            upstreamHeaders(text, resent[0].headers).get('x-client-request-id'),
          ).toBe(
            upstreamHeaders(secondText, second.final.headers).get(
              'x-client-request-id',
            ),
          )
          const body = JSON.parse(upstreamText(text))
          expect(body.thread).toEqual({ type: 'create' })
          expect(body.messages).toEqual(messages)
          expect(JSON.stringify(body.system)).toContain('Stable instructions')
          expect(body.tools).toHaveLength(1)
          expect(await signRequestBody(upstreamText(text))).toBe(
            upstreamText(text),
          )
        }
        const third = await host.run(
          scopeOf(),
          hostRequest({ ...payload, messages }),
        )
        expect(
          JSON.parse(upstreamText(await third.final.text())).thread,
        ).toEqual({
          type: 'create',
        })
        native.dispose()
      },
    )

    test.each([
      'connection reset',
      'Bun connection closed',
      'nested socket error',
      'caller abort',
      'abort exception',
      'non-transport error',
    ] as const)(
      'recovery resend handles %s without retaining the rejected thread',
      async (failure) => {
        const controller = new AbortController()
        const aborted = new DOMException('Turn cancelled', 'AbortError')
        const error =
          failure === 'non-transport error'
            ? new TypeError('Unexpected recovery bug')
            : failure === 'Bun connection closed'
              ? Object.assign(new TypeError('Private connection details'), {
                  code: 'ConnectionClosed',
                })
              : failure === 'abort exception'
                ? new DOMException('ECONNRESET while cancelling', 'AbortError')
                : failure === 'nested socket error'
                  ? new TypeError('Request failed', {
                      cause: Object.assign(
                        new Error('Private socket details'),
                        {
                          code: 'UND_ERR_SOCKET',
                        },
                      ),
                    })
                  : new TypeError('ECONNRESET: private transport details')
        const resent: Request[] = []
        const { source } = makeSource({ authorize })
        const native = createNativeAnthropicAdapter({
          source,
          fetch: Object.assign(
            async (url: string | URL | Request, init?: RequestInit) => {
              resent.push(
                url instanceof Request
                  ? new Request(url, init)
                  : new Request(url.toString(), init),
              )
              if (failure === 'caller abort') controller.abort(aborted)
              throw error
            },
            { preconnect: globalThis.fetch.preconnect },
          ) as typeof fetch,
        })
        try {
          const host = new Host(native.adapter)
          const payload = {
            model: 'claude-sonnet-5',
            stream: true,
            messages: [{ role: 'user', content: 'first' }],
          }
          const first = await host.run(scopeOf(), hostRequest(payload))
          await (
            await native.adapter.rewriteResponse?.({
              ...first.attempt,
              attempt: first.attempt,
              request: first.final,
              response: sseResponse(
                sse('message_start', {
                  type: 'message_start',
                  message: {
                    id: 'msg_before_reset',
                    content: [{ type: 'text', text: 'answer' }],
                  },
                }) +
                  sse('message_delta', {
                    type: 'message_delta',
                    delta: { stop_reason: 'end_turn' },
                  }) +
                  sse('message_stop', { type: 'message_stop' }),
              ),
            } as never)
          )?.text()
          const messages = [
            ...payload.messages,
            { role: 'assistant', content: 'answer' },
            { role: 'user', content: 'next' },
          ]
          const second = await host.run(
            scopeOf(),
            hostRequest(
              { ...payload, messages },
              { signal: controller.signal },
            ),
          )
          expect(
            JSON.parse(upstreamText(await second.final.clone().text())).thread,
          ).toEqual({
            type: 'continue',
            previous_message_id: 'msg_before_reset',
          })
          const rewritten = native.adapter.rewriteResponse?.({
            ...second.attempt,
            attempt: second.attempt,
            request: second.final,
            response: Response.json(
              {
                type: 'error',
                error: {
                  type: 'not_found_error',
                  details: { error_code: 'thread_not_found' },
                },
              },
              {
                status: 404,
                headers: { 'request-id': 'req_rejected_continue' },
              },
            ),
          } as never)
          if (
            failure === 'connection reset' ||
            failure === 'Bun connection closed' ||
            failure === 'nested socket error'
          ) {
            const response = await rewritten
            expect(response?.status).toBe(502)
            expect(await response?.json()).toEqual({
              type: 'error',
              error: {
                type: 'api_error',
                message:
                  'Connection lost while resending a rejected thread request',
              },
            })
          } else {
            await expect(rewritten).rejects.toBe(
              failure === 'caller abort' ? aborted : error,
            )
          }
          expect(resent).toHaveLength(1)
          const recovery = JSON.parse(upstreamText(await resent[0]!.text()))
          expect(recovery.thread).toEqual({ type: 'create' })
          expect(recovery.messages).toEqual(messages)
          const next = await host.run(
            scopeOf(),
            hostRequest({ ...payload, messages }),
          )
          const retried = JSON.parse(upstreamText(await next.final.text()))
          expect(retried.thread).toEqual({ type: 'create' })
          expect(retried.messages).toEqual(messages)
        } finally {
          native.dispose()
        }
      },
    )
  },
)

test('OpenCode 2 ordinary non-thread sends leave transport failures to the host', async () => {
  const error = new TypeError('ECONNRESET: ordinary send')
  let sends = 0
  const fetch = Object.assign(
    async () => {
      sends++
      throw error
    },
    { preconnect: globalThis.fetch.preconnect },
  ) as typeof globalThis.fetch
  const { source } = makeSource({
    authorize: () => apiKey('api-key', { custody: 'local', receipt: 'api' }),
  })
  const native = createNativeAnthropicAdapter({ source, fetch })
  try {
    const host = new Host(native.adapter)
    const run = await host.run(scopeOf(), hostRequest(sonnetPayload()))
    expect(JSON.parse(await run.final.clone().text()).thread).toBeUndefined()
    expect(sends).toBe(0)
    await expect(fetch(run.final)).rejects.toBe(error)
    expect(sends).toBe(1)
  } finally {
    native.dispose()
  }
})

test('OpenCode 2 auxiliary, prewarm, lane-start and API-key requests stay stateless', async () => {
  const { source } = makeSource()
  const native = createNativeAnthropicAdapter({ source })
  const host = new Host(native.adapter)
  for (const agent of [
    'title',
    'summary',
    'prime',
    'cachekeep',
    'compaction',
  ]) {
    const run = await host.run(
      scopeOf({ agent }),
      hostRequest({
        model: 'claude-sonnet-5',
        stream: true,
        messages: [{ role: 'user', content: 'Auxiliary' }],
      }),
    )
    expect(JSON.parse(await run.final.text()).thread).toBeUndefined()
  }
  const lane = await host.run(
    scopeOf(),
    hostRequest(sonnetPayload(), {
      headers: { [LANE_START_REQUEST_HEADER]: '1' },
    }),
  )
  expect(JSON.parse(await lane.final.text()).thread).toBeUndefined()
  native.dispose()
  const apiSource = makeSource({
    authorize: () => apiKey('api-token', { custody: 'local', receipt: 'api' }),
  }).source
  const api = createNativeAnthropicAdapter({ source: apiSource })
  const run = await new Host(api.adapter).run(
    scopeOf(),
    hostRequest(sonnetPayload()),
  )
  expect(JSON.parse(await run.final.text()).thread).toBeUndefined()
  expect(run.final.headers.get('anthropic-beta')).not.toContain(
    'message-threads-',
  )
  api.dispose()
})

test.each(['changed identity', 'replacement scope', 'configured 400'])(
  'audit OC2 resend: %s is fenced',
  async (scenario) => {
    let authorizations = 0
    let physicalSends = 0
    let heldDuringResend = -1
    const { source } = makeSource({
      authorize: () => {
        authorizations++
        return oauth(
          authorizations >= 3 ? 'audit-new-secret' : 'audit-old-secret',
          { custody: 'local', receipt: `audit-${authorizations}` },
          {
            identity:
              scenario === 'changed identity' && authorizations >= 3
                ? {
                    ...IDENTITY,
                    accountIdentity: '6f1d1c2e-0000-4000-8000-00000000b22d',
                    accountUuid:
                      '6f1d1c2e-0000-4000-8000-00000000b22d' as ProviderAccountUuid,
                  }
                : IDENTITY,
          },
        )
      },
      limitFromResponse: ({ status }) =>
        scenario === 'configured 400' && status === 400
          ? { status: 400, reason: 'provider-400' }
          : undefined,
    })
    const native = createNativeAnthropicAdapter({
      source,
      fetch: Object.assign(
        async () => {
          physicalSends++
          await Promise.resolve()
          heldDuringResend = native.heldRedactorCount
          return Response.json(
            {
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: 'retained diagnostic detail audit-new-secret',
              },
            },
            { status: 400 },
          )
        },
        { preconnect: globalThis.fetch.preconnect },
      ) as typeof fetch,
    })
    try {
      const host = new Host(native.adapter)
      const payload = {
        model: 'claude-sonnet-5',
        stream: true,
        messages: [{ role: 'user', content: 'first' }],
      }
      const first = await host.run(scopeOf(), hostRequest(payload))
      const seed = new Response(
        sse('message_start', {
          type: 'message_start',
          message: {
            id: 'msg_fence',
            content: [{ type: 'text', text: 'answer' }],
          },
        }) +
          sse('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
          }) +
          sse('message_stop', { type: 'message_stop' }),
        { headers: { 'content-type': 'text/event-stream' } },
      )
      await (
        await native.adapter.rewriteResponse?.({
          ...first.attempt,
          attempt: first.attempt,
          request: first.final,
          response: seed,
        } as never)
      )?.text()
      const second = await host.run(
        scopeOf(),
        hostRequest({
          ...payload,
          messages: [
            ...payload.messages,
            { role: 'assistant', content: 'answer' },
            { role: 'user', content: 'next' },
          ],
        }),
      )
      expect(JSON.parse(await second.final.clone().text()).thread.type).toBe(
        'continue',
      )
      const original = Response.json(
        {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'original rejection',
            details: { error_code: 'thread_fingerprint_mismatch' },
          },
        },
        { status: 400 },
      )
      if (scenario === 'configured 400') {
        const limit = await native.adapter.limitFromResponse?.({
          status: original.status,
          headers: original.headers,
          body: () => original.clone().text(),
          attempt: second.attempt,
        })
        expect(limit).toMatchObject({ status: 400, reason: 'provider-400' })
      }
      const response = await native.adapter.rewriteResponse?.({
        ...second.attempt,
        attempt: second.attempt,
        request: second.final,
        response: original,
      } as never)
      if (!response) throw new Error('Missing rewritten response')
      const text = await response.text()
      if (scenario === 'replacement scope') {
        expect(physicalSends).toBe(1)
        expect(heldDuringResend).toBe(1)
        expect(text).toContain('retained diagnostic detail')
        expect(text).not.toContain('audit-new-secret')
      } else {
        expect(physicalSends).toBe(0)
        expect(response.status).toBe(400)
        expect(text).toContain('original rejection')
        expect(text).toContain('thread_fingerprint_mismatch')
      }
    } finally {
      native.dispose()
    }
  },
)

test('audit primary gates: OC2 title kind cannot replace a primary reply', async () => {
  const { source } = makeSource()
  const native = createNativeAnthropicAdapter({ source })
  try {
    const host = new Host(native.adapter)
    const payload = {
      model: 'claude-sonnet-5',
      stream: true,
      messages: [{ role: 'user', content: 'first' }],
    }
    const first = await host.run(scopeOf(), hostRequest(payload))
    const response = new Response(
      sse('message_start', {
        type: 'message_start',
        message: {
          id: 'msg_primary',
          content: [{ type: 'text', text: 'answer' }],
        },
      }) +
        sse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
        }) +
        sse('message_stop', { type: 'message_stop' }),
      { headers: { 'content-type': 'text/event-stream' } },
    )
    await (
      await native.adapter.rewriteResponse?.({
        ...first.attempt,
        attempt: first.attempt,
        request: first.final,
        response,
      } as never)
    )?.text()
    const title = await host.run(
      scopeOf({ kind: 'title', agent: 'build' }),
      hostRequest({
        ...payload,
        messages: [{ role: 'user', content: 'Title request' }],
      }),
    )
    expect(JSON.parse(await title.final.text()).thread).toBeUndefined()
    expect(title.final.headers.get('anthropic-beta')).not.toContain(
      'message-threads-',
    )
    const next = await host.run(
      scopeOf(),
      hostRequest({
        ...payload,
        messages: [
          ...payload.messages,
          { role: 'assistant', content: 'answer' },
          { role: 'user', content: 'next' },
        ],
      }),
    )
    expect(JSON.parse(await next.final.text()).thread).toEqual({
      type: 'continue',
      previous_message_id: 'msg_primary',
    })
  } finally {
    native.dispose()
  }
})

test('OC2 checks completion for a streaming request even when the response claims JSON', async () => {
  const { source } = makeSource()
  const native = createNativeAnthropicAdapter({ source })
  try {
    const host = new Host(native.adapter)
    const { attempt, final } = await host.run(
      scopeOf(),
      hostRequest({ ...sonnetPayload(), stream: true }),
    )
    const response = await native.adapter.rewriteResponse?.({
      ...attempt,
      attempt,
      request: final,
      response: new Response('', {
        headers: { 'content-type': 'application/json' },
      }),
    } as never)
    if (!response) throw new Error('Missing response')
    await expect(response.text()).rejects.toMatchObject({ code: 'ECONNRESET' })
  } finally {
    native.dispose()
  }
})

test('audit downstream refusal: OC2 revokes an anchor after raw EOF validation fails', async () => {
  const { source } = makeSource()
  const native = createNativeAnthropicAdapter({ source })
  try {
    const host = new Host(native.adapter)
    const payload = {
      model: 'claude-sonnet-5',
      // A JSON request must reject the SSE-shaped body at EOF rather than parse a valid stream.
      stream: false,
      tools: ['search', 'mcp_Search'].map((name) => ({
        name,
        input_schema: { type: 'object' },
      })),
      messages: [{ role: 'user', content: 'first' }],
    }
    const first = await host.run(scopeOf(), hostRequest(payload))
    const raw =
      sse('message_start', {
        type: 'message_start',
        message: { id: 'msg_refused', content: [] },
      }) +
      sse('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'refused_call',
          name: 'mcp_Search',
          input: {},
        },
      }) +
      sse('content_block_stop', { type: 'content_block_stop', index: 0 }) +
      sse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
      }) +
      sse('message_stop', { type: 'message_stop' })
    const response = await native.adapter.rewriteResponse?.({
      ...first.attempt,
      attempt: first.attempt,
      request: first.final,
      response: new Response(raw, {
        headers: { 'content-type': 'application/json' },
      }),
    } as never)
    if (!response) throw new Error('Missing response')
    await expect(response.text()).rejects.toThrow(
      'Response tool-name mapping could not be validated safely',
    )
    const next = await host.run(
      scopeOf(),
      hostRequest({
        ...payload,
        messages: [
          ...payload.messages,
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'refused_call',
                name: 'search',
                input: {},
              },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'refused_call',
                content: 'result',
              },
            ],
          },
        ],
      }),
    )
    expect(JSON.parse(await next.final.text()).thread).toEqual({
      type: 'create',
    })
  } finally {
    native.dispose()
  }
})

test('audit hot path: OC2 retains an unsigned full template and signs only the sent shape', async () => {
  let template = ''
  const { source } = makeSource({
    onRequestPrepared: ({ bodyText }) => {
      template = bodyText
    },
  })
  const native = createNativeAnthropicAdapter({ source })
  try {
    const run = await new Host(native.adapter).run(
      scopeOf(),
      hostRequest({
        model: 'claude-sonnet-5',
        stream: true,
        messages: [{ role: 'user', content: 'Prepare one signed request' }],
      }),
    )
    expect(template).toContain('cch=00000;')
    expect(JSON.parse(template).thread).toBeUndefined()
    const wire = await run.final.text()
    expect(JSON.parse(wire).thread).toEqual({ type: 'create' })
    expect(await signRequestBody(wire)).toBe(wire)
  } finally {
    native.dispose()
  }
})

test.each(['kept input', 'edited input'])(
  'recheck reply semantics: OC2 request-bound name rewrite with %s',
  async (kind) => {
    const { source } = makeSource()
    const native = createNativeAnthropicAdapter({ source })
    try {
      const host = new Host(native.adapter)
      const payload = {
        model: 'claude-sonnet-5',
        stream: true,
        tools: [{ name: 'aft_search', input_schema: { type: 'object' } }],
        messages: [{ role: 'user', content: 'first' }],
      }
      const first = await host.run(scopeOf(), hostRequest(payload))
      const raw =
        sse('message_start', {
          type: 'message_start',
          message: { id: 'msg_args', content: [] },
        }) +
        sse('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'same_id',
            name: 'search',
            input: {},
          },
        }) +
        sse('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: {
            type: 'input_json_delta',
            partial_json: '{"query":"original"}',
          },
        }) +
        sse('content_block_stop', { type: 'content_block_stop', index: 0 }) +
        sse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
        }) +
        sse('message_stop', { type: 'message_stop' })
      await (
        await native.adapter.rewriteResponse?.({
          ...first.attempt,
          attempt: first.attempt,
          request: first.final,
          response: new Response(raw, {
            headers: { 'content-type': 'text/event-stream' },
          }),
        } as never)
      )?.text()
      const next = await host.run(
        scopeOf(),
        hostRequest({
          ...payload,
          messages: [
            ...payload.messages,
            {
              role: 'assistant',
              content: [
                {
                  type: 'tool_use',
                  id: 'same_id',
                  name: 'aft_search',
                  input: {
                    query: kind === 'edited input' ? 'edited' : 'original',
                  },
                },
              ],
            },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'same_id',
                  content: 'result',
                },
              ],
            },
          ],
        }),
      )
      expect(JSON.parse(await next.final.text()).thread.type).toBe(
        kind === 'edited input' ? 'create' : 'continue',
      )
    } finally {
      native.dispose()
    }
  },
)

for (const transport of ['direct', 'http-relay'] as const) {
  test(`OC2 ${transport} final request refuses an authority flip during awaited body preparation`, async () => {
    core.isVaultHosted()
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>()
    const { source } = makeSource({
      authorize: () =>
        oauth(
          'synthetic-vault-token',
          { custody: 'vault', receipt: 'original', version: 7 },
          {
            dispatch:
              transport === 'http-relay'
                ? {
                    kind: 'http-relay',
                    url: 'https://relay.invalid',
                    token: 'synthetic-relay',
                  }
                : { kind: 'direct' },
          },
        ),
      onRequestPrepared: async () => {
        entered.resolve()
        await release.promise
      },
    })
    const native = createNativeAnthropicAdapter({ source })
    const host = new Host(native.adapter)
    const pending = host.run(scopeOf(), hostRequest(sonnetPayload()))
    const settled = Promise.allSettled([pending])
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('request passed the body-preparation barrier')
        }),
      ])
      process.env.CORTEXKIT_VAULT_HOST = 'thalamus'
      release.resolve()
      expect((await settled)[0]?.status).toBe('rejected')
      expect(host.sent).toEqual([])
    } finally {
      release.resolve()
      await settled
      native.dispose()
      delete process.env.CORTEXKIT_VAULT_HOST
    }
  })
}

for (const transport of ['direct-gzip', 'http-relay'] as const) {
  test(`OC2 ${transport} thread resend refuses an authority flip after awaited resend preparation`, async () => {
    core.isVaultHosted()
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>()
    let armed = false,
      sends = 0
    const { source } = makeSource({
      authorize: () =>
        oauth(
          'synthetic-thread-vault',
          { custody: 'vault', receipt: 'thread', version: 7 },
          {
            dispatch:
              transport === 'http-relay'
                ? {
                    kind: 'http-relay',
                    url: 'https://relay.invalid',
                    token: 'synthetic-relay',
                  }
                : { kind: 'direct' },
          },
        ),
      admitRequest: async () => {
        if (armed && transport === 'http-relay') {
          entered.resolve()
          await release.promise
        }
      },
    })
    const gzip = core.sendWithRequestGzip
    const gzipSpy = spyOn(core, 'sendWithRequestGzip').mockImplementation(
      (options) =>
        gzip({
          ...options,
          send: async (...args) => {
            if (armed) {
              entered.resolve()
              await release.promise
            }
            return options.send(...args)
          },
        }),
    )
    const native = createNativeAnthropicAdapter({
      source,
      fetch: Object.assign(
        async () => {
          sends++
          return new Response('unexpected resend', { status: 400 })
        },
        { preconnect: fetch.preconnect },
      ),
    })
    const host = new Host(native.adapter)
    const payload = {
      model: 'claude-sonnet-5',
      stream: true,
      messages: [{ role: 'user', content: `first ${'x'.repeat(9000)}` }],
    }
    let settled: Promise<unknown> | undefined
    try {
      const first = await host.run(scopeOf(), hostRequest(payload))
      await (
        await native.adapter.rewriteResponse?.({
          ...first.attempt,
          attempt: first.attempt,
          request: first.final,
          response: new Response(
            sse('message_start', {
              type: 'message_start',
              message: {
                id: 'msg_host_flip',
                content: [{ type: 'text', text: 'answer' }],
              },
            }) +
              sse('message_delta', {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn' },
              }) +
              sse('message_stop', { type: 'message_stop' }),
            {
              headers: {
                'content-type': 'text/event-stream',
                'request-id': 'req_flip_anchor',
              },
            },
          ),
        } as never)
      )?.text()
      const second = await host.run(
        scopeOf(),
        hostRequest({
          ...payload,
          messages: [
            ...payload.messages,
            { role: 'assistant', content: 'answer' },
            { role: 'user', content: 'next' },
          ],
        }),
      )
      armed = true
      const pending = native.adapter.rewriteResponse?.({
        ...second.attempt,
        attempt: second.attempt,
        request: second.final,
        response: Response.json(
          {
            type: 'error',
            error: {
              type: 'not_found_error',
              details: { error_code: 'thread_not_found' },
            },
          },
          { status: 404, headers: { 'request-id': 'req_flip_rejected' } },
        ),
      } as never)
      settled = Promise.allSettled([pending])
      await Promise.race([
        entered.promise,
        Promise.resolve(pending).then(() => {
          throw new Error('thread resend passed its preparation barrier')
        }),
      ])
      process.env.CORTEXKIT_VAULT_HOST = 'thalamus'
      release.resolve()
      await settled
      expect(sends).toBe(0)
    } finally {
      release.resolve()
      await settled
      gzipSpy.mockRestore()
      native.dispose()
      delete process.env.CORTEXKIT_VAULT_HOST
    }
  })
}

test('OC2 thread resend bills nothing when a host authority change refuses it before the fetch', async () => {
  core.isVaultHosted()
  let armed = false,
    sends = 0
  const reports: core.AnthropicBillingReport[] = []
  const { source } = makeSource({
    authorize: () =>
      oauth(
        'synthetic-thread-vault',
        { custody: 'vault', receipt: 'thread', version: 7 },
        { dispatch: { kind: 'direct' } },
      ),
    billingRequest(input) {
      // The resend's final preparation asks for its billing row after the
      // awaited body preparation. The host's vault authority changes then,
      // so the check that follows refuses the resend before its fetch.
      if (armed) process.env.CORTEXKIT_VAULT_HOST = 'thalamus'
      return {
        sessionId: input.sessionID,
        credentialId: 'synthetic-credential-row',
        requestKind: input.kind,
        model: input.modelID,
        onReport: (report) => reports.push(report),
      }
    },
  })
  const native = createNativeAnthropicAdapter({
    source,
    fetch: Object.assign(
      async () => {
        sends++
        return new Response('unexpected resend', { status: 400 })
      },
      { preconnect: fetch.preconnect },
    ),
  })
  const host = new Host(native.adapter)
  const payload = {
    model: 'claude-sonnet-5',
    stream: true,
    messages: [{ role: 'user', content: `first ${'x'.repeat(9000)}` }],
  }
  try {
    const first = await host.run(scopeOf(), hostRequest(payload))
    await (
      await native.adapter.rewriteResponse?.({
        ...first.attempt,
        attempt: first.attempt,
        request: first.final,
        response: new Response(
          sse('message_start', {
            type: 'message_start',
            message: {
              id: 'msg_thread_billing',
              content: [{ type: 'text', text: 'answer' }],
            },
          }) +
            sse('message_delta', {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
            }) +
            sse('message_stop', { type: 'message_stop' }),
          {
            headers: {
              'content-type': 'text/event-stream',
              'request-id': 'req_thread_billing_anchor',
            },
          },
        ),
      } as never)
    )?.text()
    const second = await host.run(
      scopeOf(),
      hostRequest({
        ...payload,
        messages: [
          ...payload.messages,
          { role: 'assistant', content: 'answer' },
          { role: 'user', content: 'next' },
        ],
      }),
    )
    armed = true
    await Promise.allSettled([
      native.adapter.rewriteResponse?.({
        ...second.attempt,
        attempt: second.attempt,
        request: second.final,
        response: Response.json(
          {
            type: 'error',
            error: {
              type: 'not_found_error',
              details: { error_code: 'thread_not_found' },
            },
          },
          {
            status: 404,
            headers: { 'request-id': 'req_thread_billing_rejected' },
          },
        ),
      } as never),
    ])
    expect(process.env.CORTEXKIT_VAULT_HOST).toBe('thalamus')
    expect(sends).toBe(0)
    // Billing reports are delivered on a later timer turn.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(
      reports.filter(
        ({ outcome, status }) => outcome === 'failed' && status === undefined,
      ),
    ).toEqual([])
  } finally {
    native.dispose()
    delete process.env.CORTEXKIT_VAULT_HOST
  }
})

test('OC2 answers a refused thread resend with a final 400 and sends nothing', async () => {
  const trust = await catalogTrustFixture(core.startCatalogTrust)
  let sends = 0
  const reports: core.AnthropicBillingReport[] = []
  const { source } = makeSource({
    authorize: () =>
      oauth(
        'synthetic-thread-vault',
        { custody: 'vault', receipt: 'thread', version: 7 },
        {
          dispatch: { kind: 'direct' },
          // The rejection turns threads off for this account in the whole
          // process, so it needs an account no other test uses.
          identity: {
            ...IDENTITY,
            accountIdentity: '7f3c2a10-5b1e-4d0c-9a51-3f5f3c1d2e4b',
          },
        },
      ),
    billingRequest: (input) => ({
      sessionId: input.sessionID,
      credentialId: 'synthetic-credential-row',
      requestKind: input.kind,
      model: input.modelID,
      onReport: (report) => reports.push(report),
    }),
  })
  const native = createNativeAnthropicAdapter({
    source,
    fetch: Object.assign(
      async () => {
        sends++
        return new Response('unexpected resend', { status: 500 })
      },
      { preconnect: fetch.preconnect },
    ),
  })
  const host = new Host(native.adapter)
  const payload = {
    model: 'claude-sonnet-5',
    stream: true,
    messages: [{ role: 'user', content: `first ${'x'.repeat(9000)}` }],
  }
  try {
    await trust.publish('verified')
    const sent = await host.run(scopeOf(), hostRequest(payload))
    await trust.publish('withdrawn')
    const response = await native.adapter.rewriteResponse?.({
      ...sent.attempt,
      attempt: sent.attempt,
      request: sent.final,
      response: Response.json(
        {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'thread: Extra inputs are not permitted',
          },
        },
        { status: 400, headers: { 'request-id': 'req_thread_refused' } },
      ),
    } as never)
    expect(response?.status).toBe(400)
    expect(await response?.json()).toEqual({
      type: 'error',
      error: { type: 'invalid_request_error', message: WITHDRAWN },
    })
    expect(sends).toBe(0)
    expect(native.heldRedactorCount).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(reports.filter(({ outcome }) => outcome === 'failed')).toHaveLength(
      1,
    )
  } finally {
    native.dispose()
    await trust.dispose()
  }
})

describe('OpenCode 2 native Anthropic adapter: user gateway', () => {
  const OAUTH_TOKEN = 'sk-ant-oat01-gateway-canary'
  const GATEWAY_SECRET = 'gateway-header-secret-canary'
  let gatewayServer: ReturnType<typeof Bun.serve> | undefined
  const received: Array<{ url: string; headers: Headers; body: string }> = []
  let gatewayAnswer: (() => Response) | undefined
  beforeEach(() => {
    received.length = 0
    gatewayAnswer = undefined
    gatewayServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        received.push({
          url: request.url,
          headers: new Headers(request.headers),
          body: await request.text(),
        })
        return (
          gatewayAnswer?.() ??
          new Response('{}', {
            headers: { 'content-type': 'application/json' },
          })
        )
      },
    })
  })
  afterEach(() => {
    gatewayServer?.stop(true)
  })

  const gateway = (): core.ClaudeGateway => ({
    origin: `http://127.0.0.1:${gatewayServer?.port}`,
    pathPrefix: '/claude',
    headers: [['x-gateway-key', GATEWAY_SECRET]],
  })
  const largePayload = () => {
    const payload = sonnetPayload()
    payload.messages[0] = {
      role: 'user',
      content: [{ type: 'text', text: `Review: ${'x'.repeat(9000)}` }],
    }
    return payload
  }
  // The source reads the gateway once per authorization and hands it to
  // the adapter on that authorization.
  const oauthSource = (claudeGateway?: () => core.ClaudeGateway | undefined) =>
    makeSource({
      authorize: () => {
        const current = claudeGateway?.()
        return oauth(
          OAUTH_TOKEN,
          { custody: 'local', receipt: 'local:1' },
          current ? { gateway: current } : {},
        )
      },
    }).source
  const hostFor = (source: ReturnType<typeof oauthSource>) =>
    new Host(
      createNativeAnthropicAdapter({
        source,
        requestGzipLatch: new RequestGzipLatch(),
      }).adapter,
    )

  test.each([
    ['a model request', scopeOf()],
    [
      'a keep-warm request',
      scopeOf({ agent: 'cachekeep', sessionID: 'oc2-cachekeep:ses_alpha' }),
    ],
    [
      'a Prime request',
      scopeOf({ agent: 'prime', sessionID: 'oc2-prime:acct-local' }),
    ],
  ])(
    '%s goes to the gateway as a full, uncompressed request with the gateway headers',
    async (_name, scope) => {
      const host = hostFor(oauthSource(gateway))
      const { final } = await host.run(scope, hostRequest(largePayload()))
      expect(final.redirect).toBe('error')
      await (await fetch(final)).text()
      expect(received).toHaveLength(1)
      const sent = received[0]!
      const url = new URL(sent.url)
      expect(url.pathname).toBe('/claude/v1/messages')
      expect(url.search).toBe('?beta=true')
      expect(sent.headers.get('x-gateway-key')).toBe(GATEWAY_SECRET)
      expect(sent.headers.get('authorization')).toBe(`Bearer ${OAUTH_TOKEN}`)
      expect(sent.headers.get('content-encoding')).toBeNull()
      const body = JSON.parse(sent.body)
      expect(body.thread).toBeUndefined()
      expect(body.messages[0].content[0].text).toContain('x'.repeat(9000))
      expect(await signRequestBody(sent.body)).toBe(sent.body)
    },
  )

  test('the same primary request without a gateway goes to Anthropic threaded and gzipped', async () => {
    const host = hostFor(oauthSource())
    const { final } = await host.run(scopeOf(), hostRequest(largePayload()))
    expect(new URL(final.url).origin).toBe('https://api.anthropic.com')
    expect(final.headers.get('content-encoding')).toBe('gzip')
    expect(final.headers.has('x-gateway-key')).toBe(false)
    const plain = new TextDecoder().decode(
      gunzipSync(new Uint8Array(await final.clone().arrayBuffer())),
    )
    expect(JSON.parse(plain).thread).toEqual({ type: 'create' })
  })

  test('request bytes are unchanged apart from the URL and the gateway headers', async () => {
    // A title request is never threaded or gzipped, so both sends are full.
    const scope = scopeOf({ agent: 'title' })
    const direct = await hostFor(oauthSource()).run(
      scope,
      hostRequest(sonnetPayload()),
    )
    const routed = await hostFor(oauthSource(gateway)).run(
      scope,
      hostRequest(sonnetPayload()),
    )
    expect(await routed.final.clone().text()).toBe(
      await direct.final.clone().text(),
    )
    const headers = (request: Request) => {
      const all = Object.fromEntries(request.headers)
      // Each send gets its own request id.
      delete all['x-client-request-id']
      return all
    }
    const routedHeaders = headers(routed.final)
    expect(routedHeaders['x-gateway-key']).toBe(GATEWAY_SECRET)
    delete routedHeaders['x-gateway-key']
    expect(routedHeaders).toEqual(headers(direct.final))
    expect(new URL(routed.final.url).pathname).toBe('/claude/v1/messages')
  })

  test('with no gateway set the request is byte-identical to a source without the gateway hook', async () => {
    const before = await hostFor(oauthSource()).run(
      scopeOf({ agent: 'title' }),
      hostRequest(sonnetPayload()),
    )
    const after = await hostFor(oauthSource(() => undefined)).run(
      scopeOf({ agent: 'title' }),
      hostRequest(sonnetPayload()),
    )
    expect(after.final.url).toBe(before.final.url)
    expect(await after.final.clone().text()).toBe(
      await before.final.clone().text(),
    )
    const strip = (request: Request) => {
      const all = Object.fromEntries(request.headers)
      delete all['x-client-request-id']
      return all
    }
    expect(strip(after.final)).toEqual(strip(before.final))
  })

  test('a provider baseURL or ANTHROPIC_BASE_URL elsewhere is still refused with a gateway set', async () => {
    const elsewhere = loopbackServer()
    try {
      const host = hostFor(oauthSource(gateway))
      for (const request of [
        hostRequest(sonnetPayload(), {
          url: `${elsewhere.origin}/v1/messages`,
        }),
        hostRequest(sonnetPayload(), {
          url: `${elsewhere.origin}/claude/v1/messages`,
        }),
      ]) {
        const started = await host.begin(scopeOf())
        await expect(host.send(started, request)).rejects.toBeInstanceOf(
          NativeAnthropicLocalRefusal,
        )
      }
      process.env.ANTHROPIC_BASE_URL = elsewhere.origin
      const started = await host.begin(scopeOf())
      await expect(
        host.send(started, hostRequest(sonnetPayload())),
      ).rejects.toThrow(ANTHROPIC_OAUTH_ORIGIN_REFUSAL)
      expect(host.sent).toHaveLength(0)
      expect(elsewhere.received).toEqual([])
      expect(received).toEqual([])
    } finally {
      elsewhere.stop()
    }
  })

  test('a non-model request is not sent to the gateway', async () => {
    const host = hostFor(oauthSource(gateway))
    const { final } = await host.run(
      scopeOf(),
      hostRequest(
        { model: 'claude-sonnet-5', messages: [] },
        { url: 'https://api.anthropic.com/v1/messages/count_tokens' },
      ),
    )
    expect(new URL(final.url).origin).toBe('https://api.anthropic.com')
    expect(final.headers.has('x-gateway-key')).toBe(false)
  })

  test('a gateway error echoing a gateway header value is redacted in the response, logs and dump', async () => {
    const dumps = await mkdtemp(join(tmpdir(), 'oc2-gateway-dump-'))
    const previousDir = process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
    process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumps
    core.setDumpEnabled(true)
    const records: core.LogTestRecord[] = []
    core.__setLogTestSink((record) => records.push(record))
    try {
      gatewayAnswer = () =>
        Response.json(
          {
            type: 'error',
            error: {
              type: 'authentication_error',
              message: `gateway rejected key ${GATEWAY_SECRET}`,
            },
          },
          { status: 401 },
        )
      const native = createNativeAnthropicAdapter({
        source: oauthSource(gateway),
      })
      const host = new Host(native.adapter)
      const payload = { ...sonnetPayload(), stream: false }
      const { final, attempt } = await host.run(
        scopeOf({ agent: 'title' }),
        hostRequest(payload),
      )
      const physical = await fetch(final)
      const response = (await native.adapter.rewriteResponse?.({
        ...attempt,
        request: final,
        response: physical,
        attempt,
      })) as Response
      const text = await response.text()
      expect(text).not.toContain(GATEWAY_SECRET)
      expect(text).toContain('[REDACTED]')
      await native.adapter.onAttemptEnd?.(attempt, {
        outputStarted: false,
        status: 401,
      })
      await Bun.sleep(20)
      expect(JSON.stringify(records)).not.toContain(GATEWAY_SECRET)
      for (const name of await readdir(dumps))
        expect(await readFile(join(dumps, name), 'utf8')).not.toContain(
          GATEWAY_SECRET,
        )
    } finally {
      core.setDumpEnabled(false)
      core.__setLogTestSink(null)
      if (previousDir === undefined)
        delete process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
      else process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = previousDir
      await rm(dumps, { recursive: true, force: true })
    }
  })

  test('a provider base URL with an extra path on api.anthropic.com still goes to the gateway', async () => {
    const host = hostFor(oauthSource(gateway))
    const { final } = await host.run(
      scopeOf({ agent: 'title' }),
      hostRequest(sonnetPayload(), {
        url: 'https://api.anthropic.com/extra//v1/messages',
      }),
    )
    expect(new URL(final.url).pathname).toBe('/claude/v1/messages')
    expect(final.headers.get('x-gateway-key')).toBe(GATEWAY_SECRET)
  })

  test('API-key routes ignore the gateway', async () => {
    const { source } = makeSource({
      authorize: () =>
        apiKey('sk-ant-api03-gateway-key', {
          custody: 'api',
          receipt: 'api:1',
        }),
    })
    const { final } = await hostFor(source).run(
      scopeOf(),
      hostRequest(sonnetPayload()),
    )
    expect(new URL(final.url).origin).toBe('https://api.anthropic.com')
    expect(final.headers.has('x-gateway-key')).toBe(false)
  })

  // A relay and a gateway can both be configured. The relay choice is made
  // per request URL: only a gateway-routed model request skips the relay.
  const relayedSource = (dispatch: NativeAnthropicDispatch) =>
    makeSource({
      authorize: () =>
        oauth(
          OAUTH_TOKEN,
          { custody: 'local', receipt: 'local:1' },
          { dispatch, gateway: gateway() },
        ),
    }).source
  const httpRelay = {
    kind: 'http-relay' as const,
    url: 'https://relay.example.test/send',
    token: 'relay-secret',
  }

  test('with an HTTP relay, a model request goes straight to the gateway with no relay token', async () => {
    const { final } = await hostFor(relayedSource(httpRelay)).run(
      scopeOf(),
      hostRequest(sonnetPayload()),
    )
    expect(new URL(final.url).pathname).toBe('/claude/v1/messages')
    expect(final.headers.get('x-gateway-key')).toBe(GATEWAY_SECRET)
    expect(final.headers.get('authorization')).toBe(`Bearer ${OAUTH_TOKEN}`)
    expect(final.headers.has('x-relay-token')).toBe(false)
    expect(final.redirect).toBe('error')
    expect(await final.clone().text()).not.toContain('relay-secret')
  })

  test('with an HTTP relay, a request the gateway does not take still uses the relay', async () => {
    const { final } = await hostFor(relayedSource(httpRelay)).run(
      scopeOf(),
      hostRequest(
        { model: 'claude-sonnet-5', messages: [] },
        { url: 'https://api.anthropic.com/v1/messages/count_tokens' },
      ),
    )
    expect(final.url).toBe('https://relay.example.test/send')
    expect(final.redirect).toBe('error')
    expect(final.headers.get('x-relay-token')).toBe('relay-secret')
    expect(final.headers.has('authorization')).toBe(false)
    const envelope = JSON.parse(await final.clone().text())
    expect(envelope.upstream.url).toBe(
      'https://api.anthropic.com/v1/messages/count_tokens',
    )
    expect(JSON.stringify(envelope)).not.toContain(GATEWAY_SECRET)
  })

  test('with a WebSocket relay, a model request goes to the gateway and any other request is refused', async () => {
    const host = hostFor(relayedSource({ kind: 'websocket-relay' }))
    const { final } = await host.run(scopeOf(), hostRequest(sonnetPayload()))
    expect(new URL(final.url).pathname).toBe('/claude/v1/messages')
    expect(final.headers.get('x-gateway-key')).toBe(GATEWAY_SECRET)
    const started = await host.begin(scopeOf())
    await expect(
      host.send(
        started,
        hostRequest(
          { model: 'claude-sonnet-5', messages: [] },
          { url: 'https://api.anthropic.com/v1/messages/count_tokens' },
        ),
      ),
    ).rejects.toBeInstanceOf(NativeAnthropicTransportRefusal)
  })

  test('a versioned provider base URL on api.anthropic.com still goes to the gateway', async () => {
    const { final } = await hostFor(oauthSource(gateway)).run(
      scopeOf({ agent: 'title' }),
      hostRequest(sonnetPayload(), {
        url: 'https://api.anthropic.com/v2/messages?beta=true',
      }),
    )
    expect(new URL(final.url).pathname).toBe('/claude/v1/messages')
    expect(final.headers.get('x-gateway-key')).toBe(GATEWAY_SECRET)
  })
})
