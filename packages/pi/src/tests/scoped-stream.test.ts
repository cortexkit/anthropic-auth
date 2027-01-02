import { afterEach, expect, test as registerTest, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import * as core from '@cortexkit/anthropic-auth-core'
import {
  __setLogTestSink,
  buildCacheKeepPrewarmBody,
  CACHE_KEEP_EXTENDED_TTL_BETA,
  CacheKeepClaim,
  CacheKeepManager,
  type NativeCustodyClient as ClaustrumScopedClient,
  cacheKeepStoreDirectory,
  createNativeAccountRuntime,
  getClaudeCodeIdentityForVerifiedAccount,
  getLogLevel,
  type LogTestRecord,
  MessageThreadTracker,
  NativeCustodyError,
  PER_TURN_CONTROL_BETA,
  type RoutingChoice,
  resetBillingHeaderCCH,
  resolveNativePoolPaths,
  StickySessionRouter,
  sessionCacheActivity,
  setLogLevel,
  signRequestBody,
  startCatalogTrust,
  stripBillingLineageFields,
  WORKER_SCRIPT,
} from '@cortexkit/anthropic-auth-core'
import {
  ClaustrumCredentialError,
  type ScopedInventoryRow,
} from '@cortexkit/claustrum-client'
import { acquireRefreshFileLock } from '@cortexkit/common-auth/fs'
import type {
  Api,
  AssistantMessage,
  Context,
  Credential,
  CredentialStore,
  Model,
  Provider,
} from '@earendil-works/pi-ai'
import {
  isRetryableAssistantError,
  normalizeContext,
} from '@earendil-works/pi-ai'
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  ModelRuntime,
  type ProviderConfig,
} from '@earendil-works/pi-coding-agent'
import { nativeVaultPaths } from '../../../core/src/native-vault-paths.ts'
import { catalogTrustFixture } from '../../../core/src/tests/catalog-trust-fixture.ts'
import { createTestLifetimeSuite } from '../../../core/src/tests/test-lifetime.ts'
import {
  recordedTimers,
  watchableVaultClient,
} from '../../../core/src/tests/vault-watch-fixture.ts'
import { PiCacheKeep } from '../cachekeep.ts'
import { piForkEffortSnapshots } from '../forks.ts'
import cortexKitPiAnthropicAuth from '../index.ts'
import { forgetPiLaneStarts, queuePiLaneStart } from '../lane-start.ts'
import * as piNative from '../native.ts'
import {
  closePiNativeRuntime,
  getPiNativeRuntime,
  PI_VAULT_POLL_INTERVAL_MS,
  PiNativeRuntime,
} from '../native.ts'
import { createPiNativeCommands } from '../native-commands.ts'
import { getPiAccountStoragePath } from '../paths.ts'
import {
  __getPiRoutingServicesForTest,
  __prewarmPiCacheKeepForTest,
  __sendPiAnthropicRequestForTest,
  __setPiQuotaCallPauseForTest,
  beginPiPrimaryTurn,
  endPiPrimaryTurn,
  forgetPiMessageThread,
  getPiTrackedCacheKeepSessions,
  startPiCacheKeepSession,
  stopPiCacheKeep,
  streamCortexKitAnthropic,
} from '../stream.ts'
import planNotes from './fixtures/plan-notes.json'
import {
  fixtureAccountIdentity,
  readNativePiFixture,
  saveNativePiFixture,
} from './native-fixture.ts'
import { trackPiTestBody } from './setup.ts'

const originalFetch = globalThis.fetch
const lifetimes = createTestLifetimeSuite()
const { deferCleanup } = lifetimes
function captureBilling(onReport?: (count: number) => void) {
  const key = Symbol.for('cortexkit.routing')
  const globals = globalThis as Record<symbol, unknown>
  const previous = globals[key]
  const reports: Record<string, unknown>[] = []
  const sessions: string[] = []
  globals[key] = (sessionId: string) => ({
    report: (payload: Record<string, unknown>) => {
      if (payload.kind !== 'billing') return
      sessions.push(sessionId)
      reports.push(payload)
      onReport?.(reports.length)
    },
  })
  deferCleanup(() => {
    if (previous === undefined) delete globals[key]
    else globals[key] = previous
  })
  return { reports, sessions }
}
let checkRuntimes: (() => void) | undefined
let trackDirectRuntime:
  | ((runtime: PiNativeRuntime, storagePath: string) => void)
  | undefined

// Run after the fixture cleanups. A runtime is not retired until its close
// promise has settled successfully, including the vault's last roster drain.
afterEach(() => {
  const check = checkRuntimes
  checkRuntimes = undefined
  trackDirectRuntime = undefined
  check?.()
})

const wrapBody = <Args extends unknown[]>(body: (...args: Args) => unknown) =>
  lifetimes.wrapBody((...args: Args) => {
    const seen = new WeakSet<PiNativeRuntime>()
    const open = new Map<PiNativeRuntime, string>()
    const trackRuntime = (runtime: PiNativeRuntime, storagePath: string) => {
      if (seen.has(runtime)) return
      seen.add(runtime)
      open.set(runtime, storagePath)
      const close = runtime.close.bind(runtime)
      runtime.close = () => {
        const closing = close()
        void closing.then(
          () => open.delete(runtime),
          () => {},
        )
        return closing
      }
    }
    trackDirectRuntime = trackRuntime
    const get = piNative.getPiNativeRuntime
    const spy = spyOn(piNative, 'getPiNativeRuntime').mockImplementation(
      (storagePath = getPiAccountStoragePath(), options) => {
        const runtime = get(storagePath, options)
        trackRuntime(runtime, storagePath)
        return runtime
      },
    )
    checkRuntimes = () => {
      spy.mockRestore()
      expect([...open.values()]).toEqual([])
    }
    return trackPiTestBody(Promise.resolve().then(() => body(...args)))
  })

function newFixtureRuntime(
  ...args: ConstructorParameters<typeof PiNativeRuntime>
) {
  if (!trackDirectRuntime) throw new Error('Pi runtime needs a test lifetime')
  const runtime = new PiNativeRuntime(...args)
  trackDirectRuntime(runtime, args[0])
  return runtime
}
const test = (name: string, body: () => unknown, timeout?: number) =>
  registerTest(name, wrapBody(body), timeout)
let dir: string | undefined
let path: string | undefined
const model: Model<Api> = {
  id: 'claude-fable-5-1',
  name: 'Fable',
  provider: 'anthropic',
  api: 'anthropic-messages',
  baseUrl: 'https://api.anthropic.com',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
}
const context: Context = {
  systemPrompt: 'Test',
  messages: [{ role: 'user', content: 'Hello', timestamp: 0 }],
  tools: [],
}

const forkRoutingOriginals = new WeakMap<object, unknown>()
function forkRouting(
  accountFor?: () => Promise<unknown>,
  extras: (sessionId: string) => Record<string, unknown> = () => ({}),
) {
  const globals = globalThis as Record<symbol, unknown>
  const key = Symbol.for('cortexkit.routing')
  const previous = globals[key]
  // Fixture cleanups run FIFO. Replacing a handle twice must restore the
  // pre-test handle, not leave the first replacement in the next test.
  const original =
    typeof previous === 'function' && forkRoutingOriginals.has(previous)
      ? forkRoutingOriginals.get(previous)
      : previous
  const reports: Array<{
    sessionId: string
    payload: Record<string, unknown>
  }> = []
  const asks: string[] = []
  const requests: Record<string, unknown>[] = []
  const accessor = (sessionId: string) => ({
    accountFor: async (request: Record<string, unknown>) => {
      asks.push(sessionId)
      requests.push(request)
      return (
        accountFor?.() ?? {
          account_id: fixtureAccountIdentity('main'),
          credential_id: 'oauth:anthropic',
        }
      )
    },
    report: (payload: Record<string, unknown>) =>
      reports.push({ sessionId, payload }),
    ...extras(sessionId),
  })
  forkRoutingOriginals.set(accessor, original)
  globals[key] = accessor
  deferCleanup(() => {
    if (original === undefined) delete globals[key]
    else globals[key] = original
  })
  return { reports, asks, requests }
}

function forkOptions(
  headSessionId: string,
  sessionId = `${headSessionId}-fork`,
) {
  return {
    sessionId,
    cortexkitFork: { headSessionId },
    reasoning: 'high' as const,
  }
}

function forkContext(base: Context, branchLength = 0): Context {
  const answer: AssistantMessage = {
    role: 'assistant' as const,
    content: [{ type: 'text' as const, text: 'Head answer' }],
    api: 'anthropic-messages' as const,
    provider: 'anthropic',
    model: model.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop' as const,
    timestamp: 1,
  }
  return {
    ...base,
    messages: [
      ...base.messages,
      answer,
      ...Array.from({ length: branchLength }, (_, i) => [
        {
          role: 'user' as const,
          content: `Earlier fork question ${i}`,
          timestamp: i + 2,
        },
        { ...answer, timestamp: i + 3 },
      ]).flat(),
      { role: 'user', content: 'Fork question', timestamp: 100 },
    ],
  }
}

function normalizedForkBody(text: string) {
  return JSON.parse(text, (key, value) => {
    if (key === 'cache_control') return undefined
    if (
      typeof value === 'string' &&
      key === 'text' &&
      value.startsWith('x-anthropic-billing-header:')
    )
      return value.replace(/ cch=[a-f0-9]+;/, ' cch=SIGNATURE;')
    return value
  })
}

function forkSystemSnapshot(body: ReturnType<typeof normalizedForkBody>) {
  const { diagnostics: _diagnostics, messages: _messages, ...prefix } = body
  prefix.system[0].text = stripBillingLineageFields(prefix.system[0].text)
  return JSON.stringify(prefix)
}

function stateBytes(value: unknown) {
  return JSON.stringify(value, (_key, item) =>
    item instanceof Map || item instanceof Set ? [...item] : item,
  )
}

function useVirtualQuotaPollClock() {
  let now = Date.now()
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  // Keep the usage polls and their spacing without waiting on the wall clock.
  __setPiQuotaCallPauseForTest(async (ms) => {
    now += ms
  })
  deferCleanup(() => {
    __setPiQuotaCallPauseForTest(undefined)
    clock.mockRestore()
  })
}

async function flushForkReports() {
  // Billing and cache-touch callbacks run on zero-delay timers after the reply.
  // Queue this fence after them so a missing report cannot pass merely early.
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

for (const mode of [
  'plain',
  'multi-turn',
  'newer effort',
  'turn notes',
  'head TTL',
  'long branch',
  'bridged head at the lookback limit',
] as const) {
  test(`Pi fork preserves the head cache prefix: ${mode}`, async () => {
    const f = await fixture()
    if (mode === 'newer effort') useVirtualQuotaPollClock()
    const head = `fork-prefix-${mode}-${f.path}`
    const fork = `${head}-fork`
    const bridged = mode === 'bridged head at the lookback limit'
    if (bridged)
      await (await f.native.service()).updateSettings((settings) => ({
        ...settings,
        claudeCache: { enabled: false, mode: 'hybrid' },
      }))
    const note = { after_tool_use_id: 'tool-1', text: 'Runner base note' }
    const notesReads: string[] = []
    const policyReads: string[] = []
    let headAdvanced = false
    const routing = forkRouting(undefined, (sessionId) => ({
      turn_notes: () => {
        notesReads.push(sessionId)
        return mode === 'turn notes'
          ? [
              {
                ...note,
                text:
                  headAdvanced && sessionId === head
                    ? 'New head note'
                    : note.text,
              },
            ]
          : []
      },
      cache: () => {
        policyReads.push(sessionId)
        return mode === 'head TTL'
          ? {
              ttl: headAdvanced && sessionId === head ? 'short' : 'long',
              keep_warm: 'off',
            }
          : null
      },
    }))
    let base: Context =
      mode === 'multi-turn'
        ? forkContext(context)
        : mode === 'long branch'
          ? {
              ...context,
              tools: [
                {
                  name: 'read',
                  description: 'Read a file',
                  parameters: { type: 'object', properties: {} },
                },
              ],
            }
          : mode === 'turn notes'
            ? {
                ...context,
                messages: [
                  context.messages[0]!,
                  {
                    ...(forkContext(context).messages[1] as AssistantMessage),
                    content: [
                      {
                        type: 'toolCall',
                        id: 'tool-1',
                        name: 'read',
                        arguments: {},
                      },
                    ],
                  },
                  {
                    role: 'toolResult',
                    toolCallId: 'tool-1',
                    toolName: 'read',
                    content: [{ type: 'text', text: 'File read' }],
                    isError: false,
                    timestamp: 2,
                  },
                ],
              }
            : context
    if (bridged) {
      const [first, answer, latest] = forkContext(context).messages
      base = {
        ...context,
        messages: [
          first!,
          {
            ...(answer as AssistantMessage),
            content: Array.from({ length: 20 }, (_, i) => ({
              type: 'text' as const,
              text: `Head answer block ${i}`,
            })),
          },
          latest!,
        ],
      }
    }
    const bodies: string[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const bytes = Buffer.from(await request.arrayBuffer())
        bodies.push(
          request.headers.get('content-encoding') === 'gzip'
            ? gunzipSync(bytes).toString()
            : bytes.toString(),
        )
        return success()
      },
    })
    deferCleanup(() => server.stop(true))
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(input).includes('/api/oauth/usage')) return Response.json({})
        return originalFetch(server.url, init)
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch
    const history = [{ afterAssistantMessages: 0, effort: 'low' as const }]
    expect(
      (
        await streamCortexKitAnthropic(
          model,
          base,
          { sessionId: head, reasoning: 'high' },
          history,
        ).result()
      ).stopReason,
    ).toBe('stop')
    headAdvanced = true
    if (mode === 'newer effort') {
      const next = forkContext(base)
      next.messages[next.messages.length - 1] = {
        role: 'user',
        content: 'New head turn',
        timestamp: 10,
      }
      expect(
        (
          await streamCortexKitAnthropic(
            model,
            next,
            { sessionId: head, reasoning: 'high' },
            [
              ...history,
              {
                afterAssistantMessages:
                  base.messages.filter((m) => m.role === 'assistant').length +
                  1,
                effort: 'high',
              },
            ],
          ).result()
        ).stopReason,
      ).toBe('stop')
    }
    const before = JSON.stringify(await getPiTrackedCacheKeepSessions())
    const result = await streamCortexKitAnthropic(
      model,
      forkContext(base, mode === 'long branch' ? 30 : bridged ? 9 : 0),
      forkOptions(head),
      mode === 'plain'
        ? history
        : [...history, { afterAssistantMessages: 1, effort: 'high' }],
      undefined,
      'agent-loop',
    ).result()
    expect(result.stopReason).toBe('stop')
    const headBody = normalizedForkBody(bodies[0]!)
    const forkBody = normalizedForkBody(bodies.at(-1)!)
    expect(
      JSON.stringify(forkBody.messages.slice(0, headBody.messages.length)),
    ).toBe(JSON.stringify(headBody.messages))
    expect(
      forkBody.messages.filter(
        (message: Record<string, unknown>) => message.output_config,
      ),
    ).toEqual([])
    const rawHead = JSON.parse(bodies[0]!)
    const rawFork = JSON.parse(bodies.at(-1)!)
    if (bridged) {
      expect(
        rawHead.system.some(
          (block: Record<string, unknown>) => block.cache_control,
        ),
      ).toBe(false)
      expect(rawHead.messages[0].content.at(-1)).toHaveProperty('cache_control')
    }
    expect(rawHead.diagnostics).toEqual({ previous_message_id: null })
    expect(rawFork).not.toHaveProperty('diagnostics')
    expect(rawFork.system[0].text).not.toMatch(
      /cc_(?:prompt_id|prev_req|prompt_index|turn_index|turn_origin)=/,
    )
    const blocks = rawFork.messages.flatMap(
      (message: { content: unknown[] }) => message.content,
    ) as Record<string, unknown>[]
    const baseBlock =
      rawFork.messages[headBody.messages.length - 1].content.at(-1)
    const basePosition = blocks.indexOf(baseBlock)
    const markerPositions = blocks.flatMap((block, index) =>
      block.cache_control ? [index] : [],
    )
    expect(
      markerPositions.some(
        (position) => position >= basePosition && position - basePosition < 20,
      ),
    ).toBe(true)
    expect(Boolean(baseBlock.cache_control)).toBe(
      mode === 'long branch' || bridged,
    )
    if (mode === 'long branch')
      expect(rawFork.messages[0].content[0].cache_control).toBeUndefined()
    if (mode === 'turn notes') expect(bodies[0]).toContain(note.text)
    if (mode === 'head TTL') {
      expect(bodies[0]).toContain('"ttl":"1h"')
      expect(bodies.at(-1)).toContain('"ttl":"1h"')
    }
    const countMarkers = (body: typeof rawHead) =>
      [
        body,
        ...(body.system ?? []),
        ...(body.tools ?? []),
        ...body.messages,
        ...body.messages.flatMap(
          (message: { content: unknown[] }) => message.content,
        ),
      ].filter((holder) => holder.cache_control).length
    expect(countMarkers(rawFork)).toBeLessThanOrEqual(4)
    expect(forkSystemSnapshot(forkBody)).toBe(forkSystemSnapshot(headBody))
    expect(JSON.stringify(await getPiTrackedCacheKeepSessions())).toBe(before)
    expect(sessionCacheActivity.ttlMs(head)).toBe(
      mode === 'head TTL' ? 3_600_000 : 300_000,
    )
    expect(routing.asks.at(-1)).toBe(fork)
    expect(routing.requests.at(-1)).not.toHaveProperty('step')
    expect(routing.requests.at(-1)).not.toHaveProperty('paid_credits')
    await flushForkReports()
    expect(
      routing.reports.some(
        (r) => r.sessionId === head && r.payload.kind === 'billing',
      ),
    ).toBe(true)
    expect(
      routing.reports.filter(
        (r) => r.sessionId === fork && r.payload.kind === 'billing',
      ),
    ).toEqual([])
    expect(
      routing.reports.some(
        (r) => r.sessionId === fork && r.payload.outcome === 'served',
      ),
    ).toBe(true)
    expect(
      routing.reports.filter(
        (r) => r.sessionId === fork && r.payload.kind === 'cache_touch',
      ),
    ).toEqual([])
    expect(notesReads).toContain(fork)
    expect(policyReads).toContain(fork)
  })
}

type ForkEffortLevel = 'low' | 'medium' | 'high'

/** Run one head turn, then the same fork once per hint (undefined: no hint). */
async function runForkEffortHints(options: {
  modelId: string
  reasoning?: ForkEffortLevel
  base?: Context
  history: Array<{ afterAssistantMessages: number; effort: ForkEffortLevel }>
  hints: unknown[]
}) {
  const f = await fixture()
  const head = `fork-effort-${options.modelId}-${f.path}`
  forkRouting()
  const bodies: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const bytes = Buffer.from(await request.arrayBuffer())
      bodies.push(
        request.headers.get('content-encoding') === 'gzip'
          ? gunzipSync(bytes).toString()
          : bytes.toString(),
      )
      return success()
    },
  })
  deferCleanup(() => server.stop(true))
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).includes('/api/oauth/usage')) return Response.json({})
      return originalFetch(server.url, init)
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch
  const forkModel = { ...model, id: options.modelId }
  const base = options.base ?? context
  const reasoning = options.reasoning ?? 'high'
  expect(
    (
      await streamCortexKitAnthropic(
        forkModel,
        base,
        { sessionId: head, reasoning },
        options.history,
      ).result()
    ).stopReason,
  ).toBe('stop')
  const runs: Array<{
    body: string
    reply: AssistantMessage & { cortexkitFork?: unknown }
  }> = []
  for (const effort of options.hints) {
    const forkStreamOptions = {
      sessionId: `${head}-fork`,
      reasoning,
      cortexkitFork: {
        headSessionId: head,
        ...(effort !== undefined && { effort }),
      },
    }
    const reply = await streamCortexKitAnthropic(
      forkModel,
      forkContext(base),
      forkStreamOptions,
      options.history,
    ).result()
    expect(reply.stopReason).toBe('stop')
    runs.push({ body: bodies.at(-1)!, reply })
  }
  return runs
}

const withoutSignature = (text: string) =>
  text.replace(/cch=[a-f0-9]+/g, 'cch=SIGNATURE')

function expectQuestionEffort(
  hinted: string,
  unhinted: string,
  effort: ForkEffortLevel,
  topLevel: ForkEffortLevel,
) {
  const plain = normalizedForkBody(unhinted)
  const lowered = normalizedForkBody(hinted)
  expect(lowered.messages).toHaveLength(plain.messages.length + 1)
  // Every message before the question is what the head cached.
  expect(JSON.stringify(lowered.messages.slice(0, -2))).toBe(
    JSON.stringify(plain.messages.slice(0, -1)),
  )
  expect(lowered.messages.at(-2)).toEqual({
    role: 'system',
    content: [],
    output_config: { effort },
  })
  expect(JSON.stringify(lowered.messages.at(-1))).toBe(
    JSON.stringify(plain.messages.at(-1)),
  )
  expect(lowered.output_config).toEqual({ effort: topLevel })
  delete plain.messages
  delete lowered.messages
  expect(JSON.stringify(lowered)).toBe(JSON.stringify(plain))
}

for (const modelId of [
  'claude-fable-5-1',
  'claude-fable-5-2',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-mythos-5-2',
  'claude-opus-5',
  'claude-mythos-5-1',
]) {
  test(`Pi fork answers its question at a lower effort hint: ${modelId}`, async () => {
    const [plain, lowered] = await runForkEffortHints({
      modelId,
      history: [{ afterAssistantMessages: 0, effort: 'high' }],
      hints: [undefined, 'low'],
    })
    expectQuestionEffort(lowered!.body, plain!.body, 'low', 'high')
    expect(lowered!.reply.cortexkitFork).toEqual({ effortApplied: 'low' })
    expect(plain!.reply).not.toHaveProperty('cortexkitFork')
  })
}

for (const modelId of ['claude-fable-5-1', 'claude-opus-5-5']) {
  test(`Pi fork ignores an equal, higher or invalid effort hint: ${modelId}`, async () => {
    const [plain, ...ignored] = await runForkEffortHints({
      modelId,
      reasoning: 'medium',
      history: [{ afterAssistantMessages: 0, effort: 'medium' }],
      hints: [undefined, 'medium', 'high', 'xhigh', 'minimal', 'LOW', 1, null],
    })
    for (const run of ignored) {
      expect(withoutSignature(run.body)).toBe(withoutSignature(plain!.body))
      expect(run.reply).not.toHaveProperty('cortexkitFork')
    }
  })
}

for (const modelId of ['claude-fable-5', 'claude-mythos-5']) {
  test(`Pi fork ignores the effort hint on a model without per-message effort: ${modelId}`, async () => {
    const [plain, hinted] = await runForkEffortHints({
      modelId,
      history: [{ afterAssistantMessages: 0, effort: 'high' }],
      hints: [undefined, 'low'],
    })
    expect(withoutSignature(hinted!.body)).toBe(withoutSignature(plain!.body))
    expect(hinted!.reply).not.toHaveProperty('cortexkitFork')
  })
}

test('Pi fork compares its effort hint with the effort in force at the question', async () => {
  // The head lowered effort to medium on its second turn, so medium is not a
  // change for the fork's question even though the top-level effort is high.
  const base: Context = {
    ...context,
    messages: [
      ...forkContext(context).messages.slice(0, 2),
      { role: 'user', content: 'Second head turn', timestamp: 2 },
    ],
  }
  const [plain, medium, low] = await runForkEffortHints({
    modelId: 'claude-fable-5-1',
    base,
    history: [
      { afterAssistantMessages: 0, effort: 'high' },
      { afterAssistantMessages: 1, effort: 'medium' },
    ],
    hints: [undefined, 'medium', 'low'],
  })
  const plainBody = normalizedForkBody(plain!.body)
  expect(plainBody.output_config).toEqual({ effort: 'high' })
  expect(
    plainBody.messages.filter(
      (message: Record<string, unknown>) => message.output_config,
    ),
  ).toEqual([
    { role: 'system', content: [], output_config: { effort: 'medium' } },
  ])
  expect(withoutSignature(medium!.body)).toBe(withoutSignature(plain!.body))
  expect(medium!.reply).not.toHaveProperty('cortexkitFork')
  expectQuestionEffort(low!.body, plain!.body, 'low', 'high')
  expect(low!.reply.cortexkitFork).toEqual({ effortApplied: 'low' })
})

test('Pi ignores an effort hint on a request that is not a valid fork', async () => {
  const f = await fixture()
  useVirtualQuotaPollClock()
  const session = `not-a-fork-${f.path}`
  forkRouting()
  const bodies: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const bytes = Buffer.from(await request.arrayBuffer())
      bodies.push(
        request.headers.get('content-encoding') === 'gzip'
          ? gunzipSync(bytes).toString()
          : bytes.toString(),
      )
      return success()
    },
  })
  deferCleanup(() => server.stop(true))
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).includes('/api/oauth/usage')) return Response.json({})
      return originalFetch(server.url, init)
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch
  const history = [{ afterAssistantMessages: 0, effort: 'high' as const }]
  const conversation = forkContext(context)
  const replies: Array<AssistantMessage & { cortexkitFork?: unknown }> = []
  for (const index of [0, 1, 2]) {
    const sessionId = `${session}-${index}`
    // No fork, a fork object without a head, and a fork naming itself as head.
    const cortexkitFork = [
      undefined,
      { effort: 'low' },
      { headSessionId: sessionId, effort: 'low' },
    ][index]
    const streamOptions = {
      sessionId,
      reasoning: 'high' as const,
      ...(cortexkitFork && { cortexkitFork }),
    }
    const reply = await streamCortexKitAnthropic(
      model,
      conversation,
      streamOptions,
      history,
    ).result()
    expect(reply.stopReason).toBe('stop')
    replies.push(reply)
  }
  expect(bodies).toHaveLength(3)
  const [plain, ...stray] = bodies.map((body) => normalizedForkBody(body))
  for (const [index, body] of stray.entries()) {
    expect(JSON.stringify(body.messages)).toBe(JSON.stringify(plain.messages))
    expect(body.output_config).toEqual(plain.output_config)
    expect(replies[index + 1]).not.toHaveProperty('cortexkitFork')
  }
  expect(
    plain.messages.filter(
      (message: Record<string, unknown>) => message.output_config,
    ),
  ).toEqual([])
})

for (const failure of [
  'absent',
  'null',
  'timeout',
  'error',
  'refusal',
  'unknown',
  'unavailable',
] as const) {
  test(`Pi fork refuses ${failure} routing without a model send`, async () => {
    const f = await fixture()
    const head = `fork-refusal-${failure}-${f.path}`
    const globals = globalThis as Record<symbol, unknown>
    forkRouting()
    let sends = 0
    globalThis.fetch = Object.assign(
      async () => {
        sends++
        return success()
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch
    expect(
      (
        await streamCortexKitAnthropic(model, context, {
          sessionId: head,
        }).result()
      ).stopReason,
    ).toBe('stop')
    sends = 0
    const timedOutAnswer = lifetimes.gate()
    forkRouting(async () => {
      if (failure === 'null') return null
      if (failure === 'timeout') {
        await timedOutAnswer.wait
        return null
      }
      if (failure === 'error') throw new Error('Prompt-bearing routing failure')
      if (failure === 'refusal')
        return { refused: { code: 'account_selection_refused' } }
      if (failure === 'unknown')
        return { account_id: 'unknown', credential_id: 'unknown' }
      return {
        account_id: fixtureAccountIdentity('main'),
        credential_id: 'oauth:anthropic',
      }
    })
    if (failure === 'absent') delete globals[Symbol.for('cortexkit.routing')]
    if (failure === 'unavailable') {
      f.rows[0] = { ...f.rows[0]!, state: 'needs_reauth' }
      await (await f.native.service()).vault.refresh()
    }
    const result = await streamCortexKitAnthropic(
      model,
      forkContext(context),
      forkOptions(head),
    ).result()
    timedOutAnswer.open()
    expect(result.stopReason).toBe('error')
    expect(isRetryableAssistantError(result)).toBe(false)
    expect(result.errorMessage).not.toContain('Prompt-bearing')
    expect(sends).toBe(0)
  })
}

for (const confirmed of [true, false]) {
  test(`Pi fork ${confirmed ? 'ends on a confirmed limit' : 'retries an unconfirmed limit twice on its admitted account'}`, async () => {
    const f = await fixture()
    useVirtualQuotaPollClock()
    f.client.getScoped = async ({ credentialId }) => ({
      credentialId,
      accountId: fixtureAccountIdentity(
        credentialId === 'oauth:other' ? 'other' : 'main',
      ),
      material: credentialId,
      recordVersion: 1,
      expiresAtMs: Date.now() + 600_000,
    })
    f.rows.push(row('oauth:other', fixtureAccountIdentity('other')))
    await (await f.native.service()).vault.refresh()
    const head = `fork-limit-${confirmed}-${f.path}`
    const routing = forkRouting()
    const sent: string[] = []
    let limited = false
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(input).includes('/api/oauth/usage')) return Response.json({})
        sent.push(new Headers(init?.headers).get('authorization') ?? '')
        return limited
          ? Response.json(
              { error: { type: 'rate_limit_error' } },
              {
                status: 429,
                headers: confirmed
                  ? { 'anthropic-ratelimit-unified-5h-status': 'rejected' }
                  : {},
              },
            )
          : success()
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch
    expect(
      (
        await streamCortexKitAnthropic(model, context, {
          sessionId: head,
        }).result()
      ).stopReason,
    ).toBe('stop')
    limited = true
    sent.length = 0
    const send = () =>
      streamCortexKitAnthropic(
        model,
        forkContext(context),
        forkOptions(head),
      ).result()
    if (!confirmed) {
      expect(isRetryableAssistantError(await send())).toBe(true)
      expect(isRetryableAssistantError(await send())).toBe(true)
    }
    const result = await send()
    expect(result.stopReason).toBe('error')
    expect(isRetryableAssistantError(result)).toBe(false)
    expect(sent).toHaveLength(confirmed ? 1 : 3)
    expect(new Set(sent).size).toBe(1)
    expect(
      routing.reports.filter(
        (r) =>
          r.sessionId === `${head}-fork` && r.payload.outcome === 'exhausted',
      ),
    ).toHaveLength(confirmed ? 1 : 0)
    expect(
      routing.reports.filter(
        (r) => r.sessionId === `${head}-fork` && r.payload.kind === 'billing',
      ),
    ).toEqual([])
  })
}

test('Pi fork reports an upstream error as a failed request, not an account refusal', async () => {
  const f = await fixture()
  const head = `fork-upstream-error-${f.path}`
  forkRouting()
  let failing = false
  let sends = 0
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      if (String(input).includes('/api/oauth/usage')) return Response.json({})
      if (!failing) return success()
      sends += 1
      return Response.json(
        { error: { type: 'overloaded_error' } },
        { status: 529 },
      )
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch
  expect(
    (
      await streamCortexKitAnthropic(model, context, {
        sessionId: head,
      }).result()
    ).stopReason,
  ).toBe('stop')
  failing = true
  const result = await streamCortexKitAnthropic(
    model,
    forkContext(context),
    forkOptions(head),
  ).result()
  expect(result.stopReason).toBe('error')
  expect(result.errorMessage).toContain('failed before an answer arrived')
  expect(result.errorMessage).not.toContain('cannot serve')
  expect(sends).toBe(1)
})

test('Pi fork trusts the named account despite unknown quota and local floors', async () => {
  const f = await fixture()
  const head = `fork-trusted-${f.path}`
  forkRouting()
  const sent: string[] = []
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).includes('/api/oauth/usage')) return Response.json({})
      sent.push(new Headers(init?.headers).get('authorization') ?? '')
      return success()
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch
  expect(
    (
      await streamCortexKitAnthropic(model, context, {
        sessionId: head,
      }).result()
    ).stopReason,
  ).toBe('stop')
  const runtime = await f.native.service()
  await runtime.updateSettings((settings) => ({
    ...settings,
    quota: {
      enabled: true,
      failClosedOnUnknownQuota: true,
      minimumRemaining: { five_hour: 99, seven_day: 99 },
    },
    killswitch: { enabled: true, main: { five_hour: 99 } },
  }))
  f.rows.push(row('oauth:other', fixtureAccountIdentity('other')))
  await runtime.vault.refresh()
  f.client.getScoped = async ({ credentialId }) => ({
    credentialId,
    accountId: fixtureAccountIdentity(
      credentialId === 'oauth:other' ? 'other' : 'main',
    ),
    material: credentialId,
    recordVersion: 10,
    expiresAtMs: Date.now() + 600_000,
  })
  forkRouting(async () => ({
    account_id: fixtureAccountIdentity('other'),
    credential_id: 'oauth:other',
  }))
  const result = await streamCortexKitAnthropic(
    model,
    forkContext(context),
    forkOptions(head),
  ).result()
  expect(result.stopReason).toBe('stop')
  expect(sent.at(-1)).toBe('Bearer oauth:other')
})

test('Pi fork leaves head leases, keep-warm tracking and effort provenance untouched', async () => {
  const f = await fixture()
  const head = `fork-state-${f.path}`
  forkRouting()
  globalThis.fetch = Object.assign(async () => success(), {
    preconnect: originalFetch.preconnect,
  }) as typeof fetch
  const history = [{ afterAssistantMessages: 0, effort: 'low' as const }]
  expect(
    (
      await streamCortexKitAnthropic(
        model,
        context,
        { sessionId: head },
        history,
      ).result()
    ).stopReason,
  ).toBe('stop')
  const effortBefore = stateBytes(piForkEffortSnapshots)
  const keepBefore = JSON.stringify(await getPiTrackedCacheKeepSessions())
  const lease = spyOn(PiCacheKeep.prototype, 'requestTurn')
  const track = spyOn(PiCacheKeep.prototype, 'trackAccepted')
  deferCleanup(() => {
    lease.mockRestore()
    track.mockRestore()
  })
  sessionCacheActivity.forget(head)
  expect(sessionCacheActivity.holdUntil(head, 'main')).toBeUndefined()
  const result = await streamCortexKitAnthropic(
    model,
    forkContext(context),
    forkOptions(head),
    [...history, { afterAssistantMessages: 1, effort: 'high' }],
  ).result()
  expect(result.stopReason).toBe('stop')
  expect(lease).not.toHaveBeenCalled()
  expect(track).not.toHaveBeenCalled()
  expect(stateBytes(piForkEffortSnapshots)).toBe(effortBefore)
  expect(JSON.stringify(await getPiTrackedCacheKeepSessions())).toBe(keepBefore)
  expect(sessionCacheActivity.holdUntil(head, 'main')).toBeGreaterThan(
    Date.now(),
  )
  expect(sessionCacheActivity.holdUntil(`${head}-fork`, 'main')).toBeUndefined()
})

test('Pi fork never reads or replaces a head thread anchor, even with primary-turn hooks', () =>
  expectForkThreadAnchor())
test('Pi plan notes from the fork handle replay the base request bytes', () =>
  expectForkThreadAnchor('fork'))
test('Pi plan notes remain fixed history through thread continuation', () =>
  expectForkThreadAnchor('thread'))

async function expectForkThreadAnchor(checkPlanNotes?: 'fork' | 'thread') {
  // Finish saving the head's keep-warm target before the fixture restores the
  // registry directory, or a late save can leave a target in the next test.
  deferCleanup(() => stopPiCacheKeep())
  const f = await fixture()
  const head = `fork-thread-${f.path}`
  const fork = `${head}-fork`
  const plan = planNotes[0]!
  const base: Context = checkPlanNotes
    ? {
        ...context,
        messages: [
          {
            role: 'user',
            content: 'Hello',
            timestamp: plan.after_user_timestamp,
          },
        ],
      }
    : context
  const expected = plan.texts.map((content) => ({ role: 'system', content }))
  let changeHeadNotes = false
  const planReads: string[] = []
  forkRouting(undefined, (sessionId) => ({
    cache: () => ({ ttl: 'long', keep_warm: 'always' }),
    ...(checkPlanNotes && {
      plan_notes: () => {
        planReads.push(sessionId)
        return changeHeadNotes && sessionId === head
          ? [{ ...plan, texts: ['Edited head instructions'] }]
          : structuredClone(planNotes)
      },
    }),
  }))
  await startPiCacheKeepSession(f.path, head)
  const sent: Array<{ thread?: unknown; messages?: unknown[] }> = []
  const response = () =>
    new Response(
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_head","content":[]}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Head answer"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )
  globalThis.fetch = Object.assign(
    async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      sent.push(
        JSON.parse(
          new Headers(init?.headers).get('content-encoding') === 'gzip'
            ? gunzipSync(init?.body as Uint8Array).toString()
            : String(init?.body),
        ),
      )
      return response()
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch
  let threadTracker: MessageThreadTracker | undefined
  let cacheKeep: PiCacheKeep | undefined
  const prepareOriginal = MessageThreadTracker.prototype.prepare
  const thread = spyOn(
    MessageThreadTracker.prototype,
    'prepare',
  ).mockImplementation(function (this: MessageThreadTracker, input) {
    threadTracker = this
    return prepareOriginal.call(this, input)
  })
  const leaseOriginal = PiCacheKeep.prototype.requestTurn
  const lease = spyOn(PiCacheKeep.prototype, 'requestTurn').mockImplementation(
    function (this: PiCacheKeep, sessionId) {
      cacheKeep = this
      return leaseOriginal.call(this, sessionId)
    },
  )
  const tracked =
    Promise.withResolvers<Awaited<ReturnType<PiCacheKeep['trackAccepted']>>>()
  const trackOriginal = PiCacheKeep.prototype.trackAccepted
  const track = spyOn(
    PiCacheKeep.prototype,
    'trackAccepted',
  ).mockImplementation(function (this: PiCacheKeep, ...args) {
    const tracking = trackOriginal.apply(this, args)
    if (args[0].sessionId === head) tracked.resolve(tracking)
    return tracking
  })
  deferCleanup(() => {
    thread.mockRestore()
    lease.mockRestore()
    track.mockRestore()
    endPiPrimaryTurn(f.path, head)
    endPiPrimaryTurn(f.path, fork)
    forgetPiMessageThread(head)
  })
  const hooks = {
    onPayload: (payload: unknown) => payload,
    onResponse: () => {},
    onProviderStreamEvent: () => {},
  }
  beginPiPrimaryTurn(f.path, head)
  const answer = await streamCortexKitAnthropic(
    model,
    base,
    { sessionId: head, ...hooks },
    undefined,
    undefined,
    'agent-loop',
  ).result()
  expect(answer.stopReason).toBe('stop')
  await tracked.promise
  expect(sent[0]?.thread).toEqual({ type: 'create' })
  expect(threadTracker).toBeDefined()
  expect(cacheKeep).toBeDefined()
  beginPiPrimaryTurn(f.path, fork)
  const targetState = () =>
    stateBytes(
      Object.getOwnPropertyDescriptor(cacheKeep!.manager, 'targets')?.value,
    )
  const leaseState = () =>
    stateBytes(
      ['realTurns', 'turnStarts', 'pendingTurns'].map(
        (key) => Object.getOwnPropertyDescriptor(cacheKeep!, key)?.value,
      ),
    )
  const beforeTarget = targetState()
  expect(JSON.parse(beforeTarget)).toHaveLength(1)
  const beforeLease = leaseState()
  const beforeThread = stateBytes(threadTracker)
  thread.mockClear()
  lease.mockClear()
  changeHeadNotes = true
  const result = await streamCortexKitAnthropic(
    model,
    forkContext(base),
    { ...forkOptions(head), ...hooks },
    undefined,
    undefined,
    'agent-loop',
  ).result()
  expect(result.stopReason).toBe('stop')
  expect(sent.at(-1)?.thread).toBeUndefined()
  if (checkPlanNotes === 'fork') {
    const actual = sent.at(-1)?.messages?.slice(1, 3)
    expect(actual).toEqual(expected)
    expect(planReads).toEqual([head, fork])
    expect(JSON.stringify(actual)).toBe(
      JSON.stringify(sent[0]?.messages?.slice(1)),
    )
  }
  expect(thread).not.toHaveBeenCalled()
  expect(lease).not.toHaveBeenCalled()
  expect(targetState()).toBe(beforeTarget)
  expect(leaseState()).toBe(beforeLease)
  expect(stateBytes(threadTracker)).toBe(beforeThread)
  const continued = {
    ...base,
    messages: [
      ...base.messages,
      answer,
      { role: 'user' as const, content: 'Next head turn', timestamp: 2 },
    ],
  }
  changeHeadNotes = false
  const next = await streamCortexKitAnthropic(
    model,
    continued,
    { sessionId: head, ...hooks },
    undefined,
    undefined,
    'agent-loop',
  ).result()
  expect(next.stopReason).toBe('stop')
  expect(sent.at(-1)?.thread).toEqual({
    type: 'continue',
    previous_message_id: 'msg_head',
  })
  if (checkPlanNotes === 'thread') {
    expect(sent[0]?.messages).toEqual([
      expect.objectContaining({ role: 'user' }),
      ...expected,
    ])
    expect(sent.at(-1)?.messages).toEqual([
      expect.objectContaining({ role: 'user' }),
    ])
    // Editing an earlier note is a history change, not a continuation delta.
    changeHeadNotes = true
    expect(
      (
        await streamCortexKitAnthropic(
          model,
          {
            ...continued,
            messages: [
              ...continued.messages,
              next,
              { role: 'user', content: 'Third head turn', timestamp: 3 },
            ],
          },
          { sessionId: head, ...hooks },
          undefined,
          undefined,
          'agent-loop',
        ).result()
      ).stopReason,
    ).toBe('stop')
    expect(sent.at(-1)?.thread).toEqual({ type: 'create' })
    expect(sent.at(-1)?.messages?.[1]).toEqual({
      role: 'system',
      content: 'Edited head instructions',
    })
  }
}

for (const transport of ['direct', 'relay fallback'] as const) {
  test(`Pi fork allows a vault-newer-record retry on ${transport} without changing admission`, async () => {
    const f = await fixture('main-first', transport === 'relay fallback')
    const head = `fork-401-${transport}-${f.path}`
    const routing = forkRouting()
    let version = 1
    f.client.getScoped = async ({ credentialId }) => ({
      credentialId,
      accountId: fixtureAccountIdentity('main'),
      material: `fork-v${version}`,
      recordVersion: version,
      expiresAtMs: Date.now() + 600_000,
    })
    let reject = false
    const sent: string[] = []
    let relayCalls = 0
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(input).includes('relay.invalid')) {
          relayCalls++
          throw new Error('relay unavailable')
        }
        const authorization =
          new Headers(init?.headers).get('authorization') ?? ''
        sent.push(authorization)
        if (reject && authorization === 'Bearer fork-v1') {
          version = 2
          return Response.json({}, { status: 401 })
        }
        return success()
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch
    expect(
      (
        await streamCortexKitAnthropic(model, context, {
          sessionId: head,
        }).result()
      ).stopReason,
    ).toBe('stop')
    reject = true
    sent.length = 0
    const result = await streamCortexKitAnthropic(
      model,
      forkContext(context),
      forkOptions(head),
    ).result()
    expect(result.stopReason).toBe('stop')
    expect(sent).toEqual(['Bearer fork-v1', 'Bearer fork-v2'])
    expect(routing.asks.filter((id) => id === `${head}-fork`)).toHaveLength(1)
    await flushForkReports()
    expect(
      routing.reports.filter(
        (r) => r.sessionId === `${head}-fork` && r.payload.kind === 'billing',
      ),
    ).toEqual([])
    if (transport === 'relay fallback') expect(relayCalls).toBeGreaterThan(0)
  })
}

test('Pi fork aborts while routing is unanswered without sending or billing', async () => {
  const f = await fixture()
  const head = `fork-abort-${f.path}`
  forkRouting()
  let sends = 0
  globalThis.fetch = Object.assign(
    async () => {
      sends++
      return success()
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch
  expect(
    (
      await streamCortexKitAnthropic(model, context, {
        sessionId: head,
      }).result()
    ).stopReason,
  ).toBe('stop')
  sends = 0
  const controller = new AbortController()
  const routingRelease = lifetimes.gate()
  const routing = forkRouting(async () => {
    controller.abort()
    await routingRelease.wait
    return null
  })
  const result = await streamCortexKitAnthropic(model, forkContext(context), {
    ...forkOptions(head),
    signal: controller.signal,
  }).result()
  routingRelease.open()
  expect(result.stopReason).toBe('aborted')
  expect(sends).toBe(0)
  expect(
    routing.reports.filter((report) => report.sessionId === `${head}-fork`),
  ).toEqual([])
})

for (const mode of ['automatic', 'mixed lifetimes'] as const) {
  test(`Pi fork long-branch cache bridge respects ${mode}`, async () => {
    const f = await fixture()
    const head = `fork-bridge-${mode}-${f.path}`
    forkRouting()
    await (await f.native.service()).updateSettings((settings) => ({
      ...settings,
      claudeCache: {
        enabled: true,
        mode: mode === 'automatic' ? 'automatic' : 'hybrid',
      },
    }))
    const bodies: Array<{
      cache_control?: unknown
      messages: Array<{ content: Array<Record<string, unknown>> }>
      system: Array<Record<string, unknown>>
    }> = []
    globalThis.fetch = Object.assign(
      async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        bodies.push(
          JSON.parse(
            new Headers(init?.headers).get('content-encoding') === 'gzip'
              ? gunzipSync(init?.body as Uint8Array).toString()
              : String(init?.body),
          ),
        )
        return success()
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch
    const onPayload = (payload: unknown) => {
      if (mode !== 'mixed lifetimes') return
      const body = payload as (typeof bodies)[number]
      body.messages.at(-1)!.content.at(-1)!.cache_control = {
        type: 'ephemeral',
      }
      if (body.messages.length > 10)
        body.messages[10]!.content =
          typeof body.messages[10]!.content === 'string'
            ? [
                {
                  type: 'text',
                  text: body.messages[10]!.content,
                  cache_control: { type: 'ephemeral', ttl: '1h' },
                },
              ]
            : body.messages[10]!.content.map((block, index, blocks) =>
                index === blocks.length - 1
                  ? {
                      ...block,
                      cache_control: { type: 'ephemeral', ttl: '1h' },
                    }
                  : block,
              )
    }
    expect(
      (
        await streamCortexKitAnthropic(model, context, {
          sessionId: head,
          onPayload,
        }).result()
      ).stopReason,
    ).toBe('stop')
    const response = await __sendPiAnthropicRequestForTest({
      model,
      context: forkContext(context, 30),
      streamOptions: { ...forkOptions(head), onPayload },
      storagePath: f.path,
      oauthAccountId: 'main',
    })
    expect(response.status).toBe(200)
    await response.text()
    const fork = bodies.at(-1)!
    const baseBlock = fork.messages[0]!.content.at(-1)!
    if (mode === 'automatic') {
      expect(fork.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
      expect(baseBlock.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    } else {
      expect(baseBlock.cache_control).toBeUndefined()
      const markers = [
        ...fork.system,
        ...fork.messages.flatMap((message) => message.content),
      ].filter((block) => block.cache_control)
      expect(markers).toHaveLength(4)
      expect(
        markers
          .slice(0, -1)
          .every(
            (block) => (block.cache_control as { ttl?: string }).ttl === '1h',
          ),
      ).toBe(true)
      expect(markers.at(-1)!.cache_control).toEqual({ type: 'ephemeral' })
    }
  })
}

test('Pi fork refuses an unretained base without a model send', async () => {
  await fixture()
  forkRouting()
  let sends = 0
  globalThis.fetch = Object.assign(
    async () => {
      sends++
      return success()
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch
  const result = await streamCortexKitAnthropic(
    model,
    forkContext(context),
    forkOptions('missing-base'),
  ).result()
  expect(result.stopReason).toBe('error')
  expect(result.errorMessage).toContain('fork_base_unavailable')
  expect(isRetryableAssistantError(result)).toBe(false)
  expect(sends).toBe(0)
})

test('Pi fork aborts an unanswered payload hook without sending', async () => {
  const f = await fixture()
  const head = `fork-hook-abort-${f.path}`
  forkRouting()
  let sends = 0
  globalThis.fetch = Object.assign(
    async () => {
      sends++
      return success()
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch
  expect(
    (
      await streamCortexKitAnthropic(model, context, {
        sessionId: head,
      }).result()
    ).stopReason,
  ).toBe('stop')
  sends = 0
  const controller = new AbortController()
  const release = lifetimes.gate()
  const finished = lifetimes.gate()
  let hookEntered = false
  try {
    const result = await streamCortexKitAnthropic(model, forkContext(context), {
      ...forkOptions(head),
      signal: controller.signal,
      onPayload: async () => {
        hookEntered = true
        controller.abort()
        await release.wait
        finished.open()
      },
    }).result()
    expect(result.stopReason).toBe('aborted')
    expect(sends).toBe(0)
  } finally {
    release.open()
    if (hookEntered) await finished.wait
  }
})

test('Pi fork options survive real model-runtime complete dispatch and shutdown clears the retained base', async () => {
  const f = await fixture()
  const head = `fork-runtime-${f.path}`
  forkRouting()
  const host = await ModelRuntime.create({
    credentials: {
      read: async () => undefined,
      list: async () => [],
      modify: async () => {
        throw new Error('Unexpected local credential write')
      },
      delete: async () => {
        throw new Error('Unexpected local credential delete')
      },
    },
    modelsPath: null,
    modelsStorePath: join(dirname(f.path), 'fork-model-store'),
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  const events = new Map<string, (...args: unknown[]) => unknown>()
  const pi = {
    registerCommand: () => {},
    on: (name: string, handler: (...args: unknown[]) => unknown) =>
      events.set(name, handler),
    registerProvider: (provider: Provider) =>
      host.registerNativeProvider(provider),
  } as unknown as ExtensionAPI
  let sends = 0
  globalThis.fetch = Object.assign(
    async () => {
      sends++
      return success()
    },
    { preconnect: originalFetch.preconnect },
  ) as typeof fetch
  await cortexKitPiAnthropicAuth(pi, { connectScoped: f.connect })
  try {
    const registered = host.getModel('anthropic', model.id)
    if (!registered) throw new Error('Missing registered model')
    expect(
      (await host.complete(registered, context, { sessionId: head }))
        .stopReason,
    ).toBe('stop')
    expect(stateBytes(piForkEffortSnapshots)).toContain(head)
    expect(
      (await host.complete(registered, forkContext(context), forkOptions(head)))
        .stopReason,
    ).toBe('stop')
    sends = 0
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for('cortexkit.routing')
    ]
    const result = await host.complete(
      registered,
      forkContext(context),
      forkOptions(head),
    )
    expect(result.stopReason).toBe('error')
    expect(isRetryableAssistantError(result)).toBe(false)
    expect(sends).toBe(0)
  } finally {
    await events.get('session_shutdown')?.(
      {},
      { sessionManager: { getSessionId: () => head } },
    )
  }
  expect(stateBytes(piForkEffortSnapshots)).not.toContain(head)
})

test('Pi Prime authorizes vault custody for a stateless signed physical send', async () => {
  const f = await fixture()
  const billing = captureBilling()
  const runtime = await f.native.service()
  await runtime.updateSettings((settings) => ({
    ...settings,
    prime: { enabled: true },
  }))
  f.native.prime!.manager.options.markerDir = join(dir!, 'prime')
  const bodies: string[] = []
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request =
        input instanceof Request
          ? new Request(input, init)
          : new Request(String(input), init)
      expect(request.headers.get('authorization')).toMatch(
        /^Bearer vault-test-access-/,
      )
      if (request.url.includes('/api/oauth/usage'))
        return Response.json({
          five_hour: {
            utilization: 0,
            resets_at: new Date(Date.now() - 120_000).toISOString(),
          },
          seven_day: {
            utilization: 0,
            resets_at: new Date(Date.now() + 604_800_000).toISOString(),
          },
        })
      expect(request.url).toBe(
        'https://api.anthropic.com/v1/messages?beta=true',
      )
      expect(request.headers.get('x-claude-code-request-class')).toBe(
        'auxiliary',
      )
      const bytes = Buffer.from(await request.arrayBuffer())
      bodies.push(
        (request.headers.get('content-encoding') === 'gzip'
          ? gunzipSync(bytes)
          : bytes
        ).toString(),
      )
      return Response.json({ usage: { input_tokens: 11, output_tokens: 1 } })
    },
    { preconnect: originalFetch.preconnect },
  )
  await f.native.prime!.manager.tick()
  expect(bodies).toHaveLength(1)
  expect(await signRequestBody(bodies[0]!)).toBe(bodies[0]!)
  expect(JSON.parse(bodies[0]!)).toMatchObject({
    max_tokens: 1,
    messages: [{ role: 'user', content: '0' }],
  })
  expect(f.gets.length).toBeGreaterThanOrEqual(3)
  expect(
    (await runtime.read()).accounts.find((account) => account.id === 'main')
      ?.prime,
  ).toMatchObject({ count: 1, inputTokens: 11, outputTokens: 1 })
  await Bun.sleep(10)
  expect(billing.reports).toEqual([])
})
const success = () =>
  new Response(
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )

test('Pi billing lineage follows the user turn across tool iterations and retries', async () => {
  const f = await fixture()
  const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>()
  await cortexKitPiAnthropicAuth(
    {
      registerCommand() {},
      registerProvider() {},
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
        hooks.set(name, handler),
    } as unknown as ExtensionAPI,
    { connectScoped: f.connect },
  )
  const sessionId = `pi-lineage-${f.path}`
  const hookContext = {
    hasUI: false,
    sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
  }
  const emit = (name: string, fields: Record<string, unknown> = {}) =>
    hooks.get(name)?.({ type: name, ...fields }, hookContext)
  deferCleanup(async () => {
    await emit('session_shutdown')
  })

  const nextContext = forkContext(context)
  const toolHistory: Context = {
    ...context,
    messages: [
      ...context.messages,
      {
        ...nextContext.messages.find(
          (message): message is AssistantMessage =>
            message.role === 'assistant',
        )!,
        content: [
          { type: 'toolCall', id: 'call_read', name: 'read', arguments: {} },
        ],
        stopReason: 'toolUse',
      },
      {
        role: 'toolResult',
        toolCallId: 'call_read',
        toolName: 'read',
        content: [{ type: 'text', text: 'read result' }],
        isError: false,
        timestamp: 2,
      },
    ],
  }
  const sent: { text: string; line: string; promptHeader: string | null }[] = []
  const send = async (
    requestContext: Context,
    responseId: string,
    {
      status = 200,
      origin = 'agent-loop' as 'agent-loop' | 'direct',
      alternateHeader = false,
    } = {},
  ) => {
    const response = await __sendPiAnthropicRequestForTest(
      {
        model,
        context: requestContext,
        storagePath: f.path,
        oauthAccountId: 'main',
        requestOrigin: origin,
        streamOptions: { sessionId },
      },
      {
        native: f.native,
        fetch: (async (_input: unknown, init?: RequestInit) => {
          const text =
            init?.body instanceof Uint8Array
              ? gunzipSync(init.body).toString()
              : String(init?.body)
          sent.push({
            text,
            line: JSON.parse(text).system[0].text,
            promptHeader: new Headers(init?.headers).get(
              'x-claude-code-prompt-id',
            ),
          })
          return new Response(status === 200 ? success().body : '{}', {
            status,
            headers: {
              'content-type':
                status === 200 ? 'text/event-stream' : 'application/json',
              [alternateHeader ? 'x-request-id' : 'request-id']: responseId,
            },
          })
        }) as typeof fetch,
      },
    )
    expect(response.status).toBe(status)
    await response.text()
  }

  await emit('turn_start', { turnIndex: 0 })
  await emit('message_start', { message: context.messages[0] })
  await send(context, 'req_pi_lineage_first')
  await emit('turn_start', { turnIndex: 1 })
  await send(toolHistory, 'req_pi_lineage_rejected', { status: 429 })
  await send(toolHistory, 'req_pi_lineage_tool', { alternateHeader: true })
  await send(context, 'req_pi_lineage_aux', { origin: 'direct' })
  await emit('turn_start', { turnIndex: 2 })
  await emit('message_start', { message: nextContext.messages.at(-1) })
  await send(nextContext, 'invalid-upstream-id')
  await emit('agent_settled')
  await emit('turn_start', { turnIndex: 0 })
  const lastContext: Context = {
    ...nextContext,
    messages: [
      ...nextContext.messages,
      { role: 'user', content: 'Third user prompt', timestamp: 101 },
    ],
  }
  await send(lastContext, 'req_pi_lineage_next')

  const [first, rejected, retried, auxiliary, queued, next] = sent
  const promptId = first?.promptHeader
  expect(promptId).toMatch(/^[a-f0-9-]{36}$/)
  for (const attempt of [first, rejected, retried]) {
    expect(attempt?.promptHeader).toBe(promptId!)
    expect(attempt?.line).toContain(
      `cc_prompt_id=${promptId}; cc_turn_origin=human; cc_prompt_index=1; cc_turn_index=1;`,
    )
  }
  expect(first?.line).not.toContain('cc_prev_req=')
  expect(rejected?.line).toContain('cc_prev_req=req_pi_lineage_first;')
  expect(retried?.line).toContain('cc_prev_req=req_pi_lineage_rejected;')
  expect(auxiliary?.promptHeader).toBeNull()
  expect(auxiliary?.line).not.toMatch(/cc_(?:prev_req|prompt_id|turn_index)=/)
  const prewarm = await buildCacheKeepPrewarmBody(retried!.text)
  expect(prewarm.ok).toBe(true)
  if (prewarm.ok)
    expect(prewarm.bodyText).not.toMatch(
      /cc_(?:prev_req|prompt_id|turn_index)=/,
    )
  expect(queued?.promptHeader).toMatch(/^[a-f0-9-]{36}$/)
  expect(queued?.promptHeader).not.toBe(promptId!)
  expect(queued?.line).toContain('cc_prev_req=req_pi_lineage_tool;')
  expect(queued?.line).toContain(
    `cc_prompt_id=${queued?.promptHeader}; cc_turn_origin=human; cc_prompt_index=2; cc_turn_index=2;`,
  )
  expect(next?.promptHeader).toMatch(/^[a-f0-9-]{36}$/)
  expect(next?.promptHeader).not.toBe(queued?.promptHeader ?? null)
  expect(next?.line).toContain('cc_prev_req=req_pi_lineage_tool;')
  expect(next?.line).toContain(
    `cc_prompt_id=${next?.promptHeader}; cc_turn_origin=human; cc_prompt_index=3; cc_turn_index=3;`,
  )
})

const row = (
  id: string,
  accountId: string,
  recordVersion = 1,
): ScopedInventoryRow => ({
  id,
  accountId,
  credentialType: 'oauth',
  categories: ['anthropic-native'],
  serves: ['anthropic'],
  providerIds: [],
  chargeBasis: 'unknown',
  chargeBasisSource: 'unknown',
  refreshAdapter: 'anthropic',
  operations: ['read'],
  state: 'active',
  recordVersion,
  createdAtMs: null,
})
/** The same record, newer, naming another account. */
const renamed = (from: ScopedInventoryRow | undefined, accountId: string) => {
  if (!from) throw new Error('Missing vault record')
  return row(from.id, accountId, from.recordVersion + 1)
}
async function fixture(
  mode: 'main-first' | 'fallback-first' | 'sticky-balanced' = 'main-first',
  relay = false,
  local = false,
  localIdentity = () => fixtureAccountIdentity('main'),
  onLockEvent?: (event: { name: string; type: string }) => void,
) {
  dir = await mkdtemp(join(tmpdir(), 'pi-scoped-stream-'))
  path = join(dir, 'accounts.json')
  const root = dir
  const storagePath = path
  const envKeys = [
    'PI_CODING_AGENT_DIR',
    'PI_AGENT_DIR',
    'PI_ANTHROPIC_AUTH_FILE',
    'PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE',
    'PI_ANTHROPIC_AUTH_CLAUSTRUM_CONNECTION_FILE',
    'OPENCODE_ANTHROPIC_AUTH_STATE_FILE',
  ]
  const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]))
  deferCleanup(async () => {
    // Close in the order of the plugin's own shutdown. A session start runs in
    // the background and reads the accounts late; stopping CacheKeep first
    // keeps that read from opening a new runtime after this one has closed.
    await stopPiCacheKeep()
    await closePiNativeRuntime(storagePath)
    globalThis.fetch = originalFetch
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (path === storagePath) {
      path = undefined
      dir = undefined
    }
  })
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  const tokenPath = join(dir, 'pi-token.json')
  process.env.PI_CODING_AGENT_DIR = dir
  process.env.PI_AGENT_DIR = dir
  process.env.PI_ANTHROPIC_AUTH_FILE = path
  process.env.PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE = tokenPath
  await saveNativePiFixture(
    {
      version: 1,
      accounts: [
        {
          id: 'paid',
          type: 'api',
          apiKey: 'paid-test-key',
          baseURL: 'https://paid.invalid',
        },
      ],
      routing: { mode },
      prime: { enabled: false },
      ...(relay
        ? {
            relay: {
              enabled: true,
              url: 'https://relay.invalid',
              token: 'relay-test-secret',
              transport: 'http',
              fallbackToDirect: true,
            },
          }
        : {}),
    },
    path,
    { primary: local, mainAccess: 'sk-ant-oat01-thread-access-1' },
  )
  const localPaths = await resolveNativePoolPaths(
    storagePath,
    join(root, 'anthropic-auth-state.json'),
  )
  const localFiles = [
    localPaths.config,
    localPaths.state,
    localPaths.runtime,
    localPaths.journal,
  ]
  const beforeLocal = await Promise.all(
    localFiles.map((file) => readFile(file)),
  )
  if (!local)
    await writeFile(
      tokenPath,
      JSON.stringify({ token: '01'.repeat(32), token_generation: 1 }),
      { mode: 0o600 },
    )
  const rows = [row('oauth:anthropic', fixtureAccountIdentity('main'))]
  const gets: Array<Parameters<ClaustrumScopedClient['getScoped']>[0]> = []
  const issuedBearers = new Map<string, string>()
  const reports: Array<
    Parameters<ClaustrumScopedClient['reportAuthFailureScoped']>[0]
  > = []
  const firstReport = lifetimes.gate()
  const client: ClaustrumScopedClient = {
    listScoped: async () => ({
      rows,
      view: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
      grants: undefined,
      grantTuples: undefined,
    }),
    getScoped: async (input) => {
      gets.push(input)
      const listed = rows.find((entry) => entry.id === input.credentialId)
      const accountId = listed?.accountId
      const material = `vault-test-access-${gets.length}`
      if (accountId) issuedBearers.set(`Bearer ${material}`, accountId)
      return {
        credentialId: input.credentialId,
        accountId,
        material,
        recordVersion: gets.length + (listed?.recordVersion ?? 1) - 1,
        expiresAtMs: Date.now() + 600_000,
      }
    },
    reportAuthFailureScoped: async (input) => {
      reports.push(input)
      firstReport.open()
    },
    close: () => {},
  }
  const connect = async () => client
  // Tests publish roster changes explicitly; a background poll would make
  // discovery timing nondeterministic. One test below enables it on purpose.
  const native = getPiNativeRuntime(path, {
    connect,
    vaultPoll: { intervalMs: 0 },
    ...(local || onLockEvent
      ? {
          local: {
            onLockEvent,
            ...(local && {
              resolveIdentity: async () =>
                getClaudeCodeIdentityForVerifiedAccount(
                  'main',
                  localIdentity(),
                ),
            }),
          },
        }
      : {}),
  })
  const service = await native.service()
  const roster = local ? undefined : await service.vault.refresh()
  await service.updateSettings((settings) => ({
    ...settings,
    routing: { mode },
  }))
  if (relay)
    await service.updateRelay({
      enabled: true,
      url: 'https://relay.invalid',
      token: 'relay-test-secret',
      transport: 'http',
      fallbackToDirect: true,
    })
  const primary = roster?.rows.find(
    (account) => account.credentialId === 'oauth:anthropic',
  )
  if (!local && !primary?.accountIdentity)
    throw new Error('Fixture vault primary identity is missing')
  return {
    rows,
    gets,
    issuedBearers,
    reports,
    firstReport: firstReport.wait,
    client,
    connect,
    path,
    localFiles,
    beforeLocal,
    native,
  }
}

test('Pi Accounts status reports an incomplete saved vault account list', async () => {
  const f = await fixture()
  const runtime = await f.native.service()
  const commands = createPiNativeCommands(f.path)
  const notice = 'The vault account list is incomplete.'
  const status = () => commands.readStatus('account', {})
  expect(await status()).not.toContain(notice)
  f.rows[0] = { ...f.rows[0]!, state: '' }
  expect(await runtime.vault.refresh()).toMatchObject({ complete: false })
  const incompleteStatus = await status()
  expect(incompleteStatus).toContain(notice)
  const main = incompleteStatus
    .split('\n')
    .find((line) => line.startsWith('main: '))
  expect(main ?? '').toContain('(oauth, enabled, vault')
})

test('Pi fallback skips a new quota poll while its 429 backoff save waits', async () => {
  const waiting = lifetimes.gate()
  let watch = false
  const f = await fixture(
    'fallback-first',
    false,
    false,
    undefined,
    (event) => {
      if (
        watch &&
        event.name === 'native-runtime' &&
        event.type === 'acquiring'
      )
        waiting.open()
    },
  )
  const runtime = await f.native.service()
  f.rows.push(row('oauth:anthropic:work', fixtureAccountIdentity('work')))
  await runtime.vault.refresh()
  await runtime.updateSettings((settings) => ({
    ...settings,
    quota: { minimumRemaining: { five_hour: 1, seven_day: 1 } },
  }))
  const initial = await f.native.view()
  const fallback = initial.accounts.find(
    (account) => account.credentialId === 'oauth:anthropic:work',
  )
  if (!fallback) throw new Error('Missing fixture fallback')
  const path = nativeVaultPaths(await resolveNativePoolPaths(f.path)).runtime
  const held = await acquireRefreshFileLock({
    name: 'native-runtime',
    path,
    ttlMs: 60_000,
  })
  if (!held) throw new Error('Fixture lock not acquired')
  let requests = 0
  const transport: typeof fetch = Object.assign(
    async () => {
      requests++
      return new Response('quota refused', { status: 429 })
    },
    { preconnect: fetch.preconnect },
  )
  globalThis.fetch = transport
  watch = true
  const first = runtime.vault
    .fetchQuota(fallback.id, transport)
    .catch((error: unknown) => error)
  lifetimes.trackDetached(first)
  try {
    expect(await Promise.race([first, waiting.wait])).toMatchObject({
      status: 429,
    })
    await waiting.wait
    const snapshot = await f.native.view()
    const policy = snapshot.policyStorage
    expect(
      policy.accounts.find((account) => account.id === fallback.id),
    ).toMatchObject({ lastQuotaRefreshError: { status: 429 } })
    const services = __getPiRoutingServicesForTest(f.path, snapshot)
    const retry = spyOn(services.quotaManager, 'refreshFallback')
    try {
      await services.getUsableFallbackAccounts(policy)
      expect(retry).not.toHaveBeenCalled()
      expect(requests).toBe(1)
      await held.assertOwned()
    } finally {
      retry.mockRestore()
    }
  } finally {
    await held.release()
  }
  await runtime.drainQuotaPublications()
})

const routingMain = {
  account_id: fixtureAccountIdentity('main'),
  credential_id: 'oauth:anthropic',
}
const routingWork = {
  account_id: fixtureAccountIdentity('work'),
  credential_id: 'oauth:anthropic:work',
}
const routingSpare = {
  account_id: fixtureAccountIdentity('spare'),
  credential_id: 'oauth:anthropic:spare',
}
const initialMainRefusal = 'Fixture initial main login refused'
const reboundMainRefusal = 'Fixture rebound main login refused'

// What routing itself answers; the relay adds the question it answered.
type WireLogin = Pick<
  RoutingChoice,
  'account_id' | 'credential_id' | 'hold'
> & {
  paid_credits?: true
}

const answered = (login: WireLogin): RoutingChoice => ({
  ...login,
  question: { requestId: 'fixture-question', modelId: model.id },
})

type PiWireAsk = {
  mode?: 'continue'
  step?: 'main'
  request_id?: string
  after?: string
  warm_credential?: string
  paid_credits?: true
  candidates?: { accounts: WireLogin[] }
  exhausted?: { account: string; credential_id: string; pool?: string }
}

function installRunRouting(advance: (ms: number) => void) {
  const key = Symbol.for('cortexkit.routing')
  const globals = globalThis as Record<symbol, unknown>
  const previous = globals[key]
  const log: Array<{ ask: PiWireAsk } | { report: Record<string, unknown> }> =
    []
  const logins = new Map<string, WireLogin>()
  type Refused = {
    refused: {
      code: string
      resets_at_ms?: number
      routing_code?: string
      reason?: string
    }
  }
  const script: Array<
    WireLogin | (() => Promise<WireLogin | Refused>) | 'no-answer' | Refused
  > = []
  const same = (left: WireLogin, right: WireLogin) =>
    left.account_id === right.account_id &&
    left.credential_id === right.credential_id
  globals[key] = (sessionId: string) => ({
    accountFor: async (ask: PiWireAsk, options: { deadlineMs: number }) => {
      log.push({ ask })
      const offered = ask.candidates?.accounts ?? []
      const step = script.shift()
      const scripted = typeof step === 'function' ? await step() : step
      if (scripted === 'no-answer') {
        advance(options.deadlineMs)
        return null
      }
      if (scripted && 'refused' in scripted) return scripted
      const failed = ask.exhausted && {
        account_id: ask.exhausted.account,
        credential_id: ask.exhausted.credential_id,
      }
      const pinned = logins.get(sessionId)
      const answer =
        scripted ??
        (failed
          ? (offered.find((login) => !same(login, failed)) ?? offered[0])
          : ((pinned && offered.find((login) => same(login, pinned))) ??
            offered[0]))
      if (answer) logins.set(sessionId, answer)
      return answer ?? null
    },
    report: (report: Record<string, unknown>) => log.push({ report }),
  })
  deferCleanup(() => {
    if (previous === undefined) delete globals[key]
    else globals[key] = previous
  })
  return {
    log,
    script,
    asks: () => log.flatMap((entry) => ('ask' in entry ? [entry.ask] : [])),
  }
}

async function stickyContinueFixture({
  alternative = true,
  shortReset = true,
  pollBlocked = false,
  route = true,
  rotate = false,
  scoped = false,
  unnamedScope = false,
  storedScope = false,
  quotaFloor = false,
  reboundScenario,
  local = false,
  mode = 'sticky-balanced',
  unsetSettings = false,
  fallbackOn,
  replies = ['proved-limit', ...(rotate ? [401] : [])],
  spare = false,
  supersedeQuotaPoll = false,
  relay = false,
  relayStatus,
  relayReplies,
  relayReply,
  modelReply,
  requestOrigin = 'direct',
  largeBody = false,
  expiredWeeklyPoll = false,
  exhaustedScopedOnly = false,
  screen,
  usageReply,
  useExtraUsage,
}: {
  useExtraUsage?: boolean
  // Shows Pi's working text. Without it the run has no screen.
  screen?: (message?: string) => void
  alternative?: boolean
  shortReset?: boolean
  pollBlocked?: boolean
  route?: boolean
  rotate?: boolean
  scoped?: boolean
  unnamedScope?: boolean
  storedScope?: boolean
  quotaFloor?: boolean
  reboundScenario?: 'routed' | 'low' | 'refused'
  local?: boolean
  mode?: 'main-first' | 'fallback-first' | 'sticky-balanced'
  // Leave every setting at its default, as with no settings file.
  unsetSettings?: boolean
  fallbackOn?: number[]
  replies?: readonly (number | 'proved-limit' | 'gzip-rejected')[]
  spare?: boolean
  supersedeQuotaPoll?: boolean
  // Relay posts fail before reaching Anthropic, so each send falls back direct.
  relay?: boolean
  // Relay posts instead return this Anthropic status (with a req_ request id),
  // and the relay then falls back direct.
  relayStatus?: number
  relayReplies?: readonly (number | 'success')[]
  relayReply?: (post: number) => Response | undefined
  modelReply?: (
    send: number,
  ) => Response | undefined | Promise<Response | undefined>
  requestOrigin?: 'agent-loop' | 'direct'
  // The user message is large enough for the OAuth body to go gzipped.
  largeBody?: boolean
  // After the first send, the usage poll reports a used-up weekly window
  // whose reset has already passed.
  expiredWeeklyPoll?: boolean | (() => boolean)
  exhaustedScopedOnly?: boolean
  // Answers a login's usage check in place of the reading built below.
  usageReply?: (login: string | undefined) => Response | undefined
} = {}) {
  const f = await fixture(mode, relay, local)
  const main = local ? { ...routingMain, credential_id: 'local' } : routingMain
  const runtime = await f.native.service()
  if (alternative)
    f.rows.push(row(routingWork.credential_id, routingWork.account_id))
  if (spare)
    f.rows.push(row(routingSpare.credential_id, routingSpare.account_id))
  if (alternative || spare) await runtime.vault.refresh()
  await runtime.updateSettings(({ routing: _, ...settings }) =>
    unsetSettings
      ? settings
      : {
          ...settings,
          ...(fallbackOn && { fallbackOn }),
          routing: {
            mode,
            maxSameAccountWait: '15',
            waitForReset: false,
            useExtraUsage,
          },
          quota: {
            enabled: true,
            minimumRemaining: { five_hour: 20, seven_day: 20 },
          },
          claudeCache: { enabled: true, mode: 'explicit' },
        },
  )
  const workId = (await f.native.requestView()).accounts.find(
    (account) => account.credentialId === routingWork.credential_id,
  )?.id
  let now = Math.floor(Date.now() / 1000) * 1000
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  __setPiQuotaCallPauseForTest(async () => {})
  const advance = (ms: number) => {
    now += ms
  }
  const routing = route ? installRunRouting(advance) : undefined
  const sessionId = `pi-continue-${f.path}`
  sessionCacheActivity.record(sessionId, 'main', 3_600_000, now)
  const records: LogTestRecord[] = []
  const level = getLogLevel()
  setLogLevel('debug')
  __setLogTestSink((record) => records.push(record))
  let observing = true
  const stopObserving = () => {
    if (!observing) return
    observing = false
    __setLogTestSink(null)
    __setPiQuotaCallPauseForTest(undefined)
    setLogLevel(level)
    clock.mockRestore()
  }
  deferCleanup(() => {
    stopObserving()
    sessionCacheActivity.forget(sessionId)
  })
  const authorize = spyOn(f.native, 'authorize')
  const retry = spyOn(f.native, 'retry')
  deferCleanup(() => {
    authorize.mockRestore()
    retry.mockRestore()
  })
  const sends: string[] = []
  const relaySends: (string | undefined)[] = []
  const relayCredentials: {
    outcome: number | 'success'
    bearer: string
    version: number
  }[] = []
  const modelBearers: string[] = []
  const quotaBearers: { initial: string[]; rebound: string[] } = {
    initial: [],
    rebound: [],
  }
  let mainRebound = false
  const rebindMain = async (accountId: string) => {
    f.rows[0] = renamed(f.rows[0], accountId)
    await runtime.vault.refresh()
  }
  const encodings: (string | null)[] = []
  let relayPosts = 0
  let cancelled = 0
  const reset = now + (shortReset ? 120_000 : 3_600_000)
  if (storedScope) {
    const receipt = await runtime.authorizeVault('main')
    const reading = { remainingPercent: 78, usedPercent: 22, checkedAt: now }
    expect(
      await runtime.vault.publish(receipt, {
        quota: {
          accountIdentity: routingMain.account_id,
          checkedAt: now,
          five_hour: reading,
          seven_day: reading,
          scoped: [
            {
              ...reading,
              id: 'claude-weekly-scoped-claude-fable-5-1',
              title: 'Fable only',
              modelId: 'claude-fable-5-1',
              modelName: 'Fable',
            },
          ],
        },
      }),
    ).toBe(true)
  }
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.host === 'relay.invalid') {
        relayPosts++
        const reply = relayReply?.(relayPosts)
        if (reply) return reply
        const relayOutcome = relayReplies?.[relayPosts - 1] ?? relayStatus
        if (relayReplies && relayOutcome !== undefined) {
          const payload: { upstream: { headers: Record<string, string> } } =
            JSON.parse(String(init?.body))
          const bearer = new Headers(payload.upstream.headers).get(
            'authorization',
          )
          const version = Number(
            /vault-test-access-(\d+)$/.exec(bearer ?? '')?.[1],
          )
          relaySends.push(f.gets[version - 1]?.credentialId)
          if (!bearer || !Number.isInteger(version))
            throw new Error('Missing synthetic relay credential')
          relayCredentials.push({ outcome: relayOutcome, bearer, version })
        }
        if (relayOutcome === 'success') {
          const response = success()
          response.headers.set('request-id', `req_fixture${relayPosts}`)
          return response
        }
        if (relayOutcome)
          return Response.json(
            {
              type: 'error',
              error: { type: 'api_error', message: 'Fixture relay upstream' },
            },
            {
              status: relayOutcome,
              headers: { 'request-id': `req_fixture${relayPosts}` },
            },
          )
        throw new TypeError('fetch failed')
      }
      const headers = new Headers(init?.headers)
      const authorization = headers.get('authorization') ?? ''
      const index =
        Number(/vault-test-access-(\d+)$/.exec(authorization)?.[1]) - 1
      const login =
        local && authorization === 'Bearer sk-ant-oat01-thread-access-1'
          ? main.credential_id
          : f.gets[index]?.credentialId
      if (url.pathname === '/api/oauth/usage') {
        const usage = usageReply?.(login)
        if (usage) return usage
        if (reboundScenario) {
          quotaBearers[mainRebound ? 'rebound' : 'initial'].push(authorization)
          if (mainRebound && reboundScenario !== 'refused')
            return Response.json({
              five_hour: {
                utilization: 95,
                resets_at: new Date(reset).toISOString(),
              },
              seven_day: { utilization: 0 },
            })
        }
        // A newer vault receipt makes the pending poll receipt ineligible to save.
        if (supersedeQuotaPoll) await runtime.authorizeVault('main')
        if (exhaustedScopedOnly && login === main.credential_id)
          return Response.json({
            limits: [
              {
                kind: 'weekly_scoped',
                group: 'weekly',
                percent: 100,
                resets_at: new Date(reset).toISOString(),
                scope: { model: { display_name: 'Fable' } },
              },
            ],
          })
        return Response.json({
          five_hour: {
            utilization:
              pollBlocked && now < reset && sends.length
                ? 100
                : quotaFloor && login === routingWork.credential_id
                  ? 95
                  : 0,
            resets_at: new Date(reset).toISOString(),
          },
          seven_day: (
            typeof expiredWeeklyPoll === 'function'
              ? expiredWeeklyPoll()
              : expiredWeeklyPoll && sends.length > 0
          )
            ? {
                utilization: 100,
                resets_at: new Date(now - 60_000).toISOString(),
              }
            : { utilization: 0 },
        })
      }
      if (!url.pathname.startsWith('/v1/messages'))
        throw new Error('Unexpected continue fixture request')
      const payer =
        headers.get('x-api-key') === 'paid-test-key' ||
        authorization === 'Bearer paid-test-key'
          ? 'paid'
          : login
      if (!payer) throw new Error('Missing fixture model credential')
      sends.push(payer)
      if (reboundScenario) modelBearers.push(authorization)
      encodings.push(headers.get('content-encoding'))
      const reply = await modelReply?.(sends.length)
      if (reply) return reply
      const status = replies[sends.length - 1]
      if (reboundScenario && status === 403) {
        const message = mainRebound ? reboundMainRefusal : initialMainRefusal
        if (!mainRebound) {
          await rebindMain(routingWork.account_id)
          mainRebound = true
        }
        return Response.json(
          { type: 'error', error: { type: 'error', message } },
          { status },
        )
      }
      // A proxy-style 400 without a request id rejects the gzip body.
      if (status === 'gzip-rejected')
        return new Response('Bad Request', { status: 400 })
      if (status === 'proved-limit') {
        const window = unnamedScope ? '7d_oi' : scoped ? '7d_fable' : '5h'
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  '{"type":"error","error":{"type":"rate_limit_error","message":"Fixture limit"}}',
                ),
              )
              controller.close()
            },
            cancel: () => {
              cancelled++
            },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'anthropic-ratelimit-unified-status': 'rejected',
              [`anthropic-ratelimit-unified-${window}-status`]: 'rejected',
              [`anthropic-ratelimit-unified-${window}-reset`]: String(
                reset / 1000,
              ),
            },
          },
        )
      }
      if (status)
        return Response.json(
          {
            type: 'error',
            error: {
              type: status === 401 ? 'authentication_error' : 'error',
              message: `Fixture HTTP ${status}`,
            },
          },
          { status },
        )
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const waits: number[] = []
  const run = (
    resume = false,
    // null sends a user message without a timestamp, and 'userless' a
    // context with no user message at all. Either request belongs to no
    // turn, and its retry turn id falls back to the session id.
    turnId: number | null | 'userless' = 0,
    beforeResume?: () => Promise<void>,
    abort = new AbortController(),
    session = sessionId,
  ) => {
    const content = largeBody ? `Review: ${'x'.repeat(9000)}` : 'Hello'
    return streamCortexKitAnthropic(
      unnamedScope ? { ...model, id: 'claude-fable-5-2' } : model,
      {
        ...context,
        messages:
          turnId === 'userless'
            ? []
            : [
                turnId === null
                  ? ({
                      role: 'user',
                      content,
                    } as unknown as Context['messages'][number])
                  : { role: 'user', content, timestamp: turnId },
              ],
      },
      { sessionId: session, signal: abort.signal },
      undefined,
      {
        now: () => now,
        setTimeout: ((callback: () => void, delay: number) => {
          waits.push(delay)
          const wake = () => {
            if (!resume) abort.abort()
            else advance(delay)
            queueMicrotask(callback)
          }
          if (beforeResume)
            void beforeResume().then(wake, () => {
              abort.abort()
              wake()
            })
          else wake()
          return 1
        }) as unknown as typeof setTimeout,
        clearTimeout: (() => {}) as typeof clearTimeout,
        ...(screen && { setWorkingMessage: screen }),
      },
      requestOrigin,
    ).result()
  }
  return {
    routing,
    native: f.native,
    rebindMain,
    advance,
    now: () => now,
    setState: async (credentialId: string, state: string) => {
      const index = f.rows.findIndex((entry) => entry.id === credentialId)
      f.rows[index] = { ...f.rows[index]!, state }
      await runtime.vault.refresh()
    },
    /** The vault keeps listing the login but refuses to give out its credential. */
    withholdCredential: (
      credentialId: string,
      onRefusal?: () => void,
      failure: unknown = new NativeCustodyError('unavailable'),
    ) => {
      const get = f.client.getScoped.bind(f.client)
      let refused = 0
      f.client.getScoped = async (input) => {
        if (input.credentialId !== credentialId) return get(input)
        refused++
        onRefusal?.()
        throw failure
      }
      return () => refused
    },
    addWorkAndRequireMainSignIn: async () => {
      f.rows[0] = { ...f.rows[0]!, state: 'needs_reauth' }
      f.rows.push(row(routingWork.credential_id, routingWork.account_id))
      await runtime.vault.refresh()
    },
    main,
    path: f.path,
    run,
    sessionId,
    sends,
    relaySends,
    relayCredentials,
    modelBearers,
    quotaBearers,
    issuedBearers: f.issuedBearers,
    encodings,
    relayPosts: () => relayPosts,
    waits,
    reset,
    workId,
    warmWork: () => {
      if (!workId) throw new Error('Missing fixture work login')
      sessionCacheActivity.record(sessionId, workId, 3_600_000, now)
    },
    authorize,
    retry,
    stopObserving,
    cancelled: () => cancelled,
    records,
    overrides: () =>
      records.filter(
        (record) => record.message === 'Using local account choice',
      ),
  }
}

/** Routing's answer while a saved reset is under way; asked again after 5 ms. */
const full = (f: { now: () => number }, waitMs = 5) => ({
  refused: {
    code: 'concurrency_full',
    resets_at_ms: f.now() + waitMs,
    reason: 'saved_reset',
  },
})

for (const hasScreen of [true, false])
  test(`Pi waits after a refusal and sends again on the same account after three questions (screen: ${hasScreen})`, async () => {
    const messages: (string | undefined)[] = []
    const f = await stickyContinueFixture({
      pollBlocked: true,
      ...(hasScreen && { screen: (message) => messages.push(message) }),
    })
    if (!f.routing) throw new Error('Missing fixture routing')
    f.routing.script.push(
      { ...routingMain, paid_credits: true },
      full(f),
      full(f),
      full(f),
      routingMain,
    )
    expect((await f.run()).stopReason).toBe('stop')
    expect(f.sends).toEqual([
      routingMain.credential_id,
      routingMain.credential_id,
    ])
    const questions = f.routing.asks().slice(1)
    expect(f.routing.asks().map((ask) => ask.paid_credits)).toEqual(
      Array(5).fill(true),
    )
    expect(questions).toEqual(Array(4).fill(questions[0]))
    expect(questions[0]?.mode).toBe('continue')
    // No account has room, so the used-up ones are offered.
    expect(questions[0]?.candidates?.accounts).toEqual(
      expect.arrayContaining([routingMain, routingWork]),
    )
    // The fitting local hold on this account is not used.
    expect(f.waits).toEqual([])
    expect(f.overrides()).toEqual([])
    if (hasScreen)
      expect(messages).toEqual([
        'Every Claude account is at its limit. Waiting up to a minute for a saved reset. (Esc to cancel)',
        undefined,
      ])
    expect(f.routing.log).toContainEqual({
      report: expect.objectContaining({
        outcome: 'served',
        credential_id: routingMain.credential_id,
        request_id: questions[0]?.request_id,
      }),
    })
    await flushForkReports()
    const bills = billingReports(f)
    expect(bills).toHaveLength(2)
    expect(bills.find((bill) => bill.outcome === 'failed')).toMatchObject({
      ...routingMain,
      status: 429,
      paid_credits: true,
    })
    expect(
      bills.find((bill) => bill.outcome === 'completed'),
    ).not.toHaveProperty('paid_credits')
  })

test('Pi waits after a refusal and sends on another account despite its confirmed refusal and its reading at 100%', async () => {
  const f = await stickyContinueFixture({
    shortReset: false,
    pollBlocked: true,
    replies: ['proved-limit', 0, 'proved-limit'],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork, routingMain)
  expect(
    (await f.run(false, 0, undefined, undefined, 'pi-earlier')).stopReason,
  ).toBe('stop')
  f.routing.script.push(routingMain, full(f), full(f), routingWork)
  expect((await f.run()).stopReason).toBe('stop')
  expect(f.sends).toEqual([
    routingWork.credential_id,
    routingMain.credential_id,
    routingMain.credential_id,
    routingWork.credential_id,
  ])
  expect(f.overrides()).toEqual([])
})

test('Pi waits also before the first send, on an account with a confirmed refusal', async () => {
  const f = await stickyContinueFixture({
    shortReset: false,
    pollBlocked: true,
    replies: ['proved-limit'],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork, routingMain)
  await f.run(false, 0, undefined, undefined, 'pi-earlier')
  f.routing.script.push(full(f), routingWork)
  expect((await f.run()).stopReason).toBe('stop')
  expect(f.sends.at(-1)).toBe(routingWork.credential_id)
  expect(f.overrides()).toEqual([])
})

test('Pi waits after a refusal and takes an account back only once per request', async () => {
  const f = await stickyContinueFixture({
    shortReset: false,
    pollBlocked: true,
    replies: ['proved-limit', 'proved-limit'],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingMain, full(f), routingMain)
  expect(await f.run()).toMatchObject({
    stopReason: 'error',
    errorMessage: expect.stringContaining('HTTP 429'),
  })
  expect(f.sends).toHaveLength(2)
  expect(f.routing.asks()).toHaveLength(3)
})

test('Pi waits after a refusal and Esc ends the wait without another question or send', async () => {
  const f = await stickyContinueFixture({ shortReset: false })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingMain, full(f, 60_000))
  const abort = new AbortController()
  const result = f.run(false, 0, undefined, abort)
  while (f.routing.asks().length < 2) await Bun.sleep(1)
  abort.abort()
  expect((await result).stopReason).toBe('aborted')
  expect(f.routing.asks()).toHaveLength(2)
  expect(f.sends).toEqual([routingMain.credential_id])
  expect(f.overrides()).toEqual([])
})

test('Pi waits after a refusal and keeps asking when routing goes silent, after a removed login too', async () => {
  const f = await stickyContinueFixture({ replies: [403] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingMain, full(f), 'no-answer', routingWork)
  expect((await f.run()).stopReason).toBe('stop')
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
  ])
  const questions = f.routing.asks().slice(1)
  expect(questions).toEqual(Array(3).fill(questions[0]))
  expect(questions[0]?.mode).toBeUndefined()
  expect(f.overrides()).toEqual([])
})

test("Pi trusts routing's answer after a wait although another session's refusal arrived meanwhile", async () => {
  const late = Promise.withResolvers<Response>()
  const f = await stickyContinueFixture({
    shortReset: false,
    replies: [0, 'proved-limit'],
    modelReply: (send) => (send === 1 ? late.promise : undefined),
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork)
  const other = f.run(false, 0, undefined, undefined, 'pi-other')
  while (!f.sends.length) await Bun.sleep(1)
  f.routing.script.push(
    routingMain,
    full(f),
    async () => {
      f.advance(1_000)
      late.resolve(
        Response.json(
          { type: 'error', error: { type: 'rate_limit_error' } },
          {
            status: 429,
            headers: {
              'anthropic-ratelimit-unified-status': 'rejected',
              'anthropic-ratelimit-unified-5h-status': 'rejected',
              'anthropic-ratelimit-unified-5h-reset': String(f.reset / 1000),
            },
          },
        ),
      )
      expect((await other).stopReason).toBe('error')
      return routingWork
    },
    // The other session's own question after its refusal.
    { refused: { code: 'account_limit_exhausted' } },
  )
  expect((await f.run()).stopReason).toBe('stop')
  expect(f.sends).toEqual([
    routingWork.credential_id,
    routingMain.credential_id,
    routingWork.credential_id,
  ])
  expect(f.overrides()).toEqual([])
})

for (const mode of ['main-first', 'sticky-balanced'] as const)
  for (const alternative of [true, false]) {
    const title = `(${mode}, second account: ${alternative})`
    test(`Pi uses the refused account that routing names again at once ${title}`, async () => {
      const f = await stickyContinueFixture({
        mode,
        alternative,
        shortReset: false,
        pollBlocked: true,
      })
      if (!f.routing) throw new Error('Missing fixture routing')
      f.routing.script.push(routingMain, routingMain)
      expect((await f.run()).stopReason).toBe('stop')
      expect(f.sends).toEqual(Array(2).fill(routingMain.credential_id))
      expect(f.waits).toEqual([])
      expect(f.overrides()).toEqual([])
    })

    test(`Pi uses an account that refused another chat when routing names it ${title}`, async () => {
      const f = await stickyContinueFixture({
        mode,
        alternative,
        shortReset: false,
      })
      if (!f.routing) throw new Error('Missing fixture routing')
      f.routing.script.push(routingMain, {
        refused: { code: 'account_limit_exhausted' },
      })
      expect(
        (await f.run(false, 0, undefined, undefined, 'pi-other')).stopReason,
      ).toBe('error')
      f.routing.script.push(routingMain)
      expect((await f.run()).stopReason).toBe('stop')
      expect(f.sends).toEqual(Array(2).fill(routingMain.credential_id))
      expect(f.overrides()).toEqual([])
    })
  }

test('Pi without a wait: a refusal of extra usage still blocks the account that routing names', async () => {
  let f: Awaited<ReturnType<typeof stickyContinueFixture>>
  f = await stickyContinueFixture({
    alternative: false,
    shortReset: false,
    useExtraUsage: true,
    replies: [],
    modelReply: () =>
      Response.json(
        { type: 'error', error: { type: 'rate_limit_error' } },
        {
          status: 429,
          headers: {
            'anthropic-ratelimit-unified-status': 'rejected',
            'anthropic-ratelimit-unified-5h-status': 'rejected',
            'anthropic-ratelimit-unified-5h-reset': String(f.reset / 1000),
            'anthropic-ratelimit-unified-overage-status': 'rejected',
          },
        },
      ),
    usageReply: () =>
      Response.json({
        five_hour: { utilization: 1 },
        seven_day: { utilization: 1 },
        extra_usage: { is_enabled: true, used_credits: 1, monthly_limit: 10 },
      }),
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingMain, routingMain, routingMain)
  expect((await f.run()).stopReason).toBe('error')
  expect((await f.run(false, 1)).stopReason).toBe('error')
  expect(f.sends).toHaveLength(1)
})

/** Usage checks fail, so readings lag behind a refusal. */
const failUsageChecks = () => new Response('{}', { status: 500 })

for (const route of [true, false]) {
  const title = `(CortexKit: ${route ? 'silent' : 'absent'})`
  for (const readingLost of [false, true])
    test(`Pi names the reset when every account was refused earlier ${title}${readingLost ? ' and a reading is missing' : ''}`, async () => {
      let failing = false
      const f = await stickyContinueFixture({
        mode: 'main-first',
        shortReset: false,
        route,
        replies: ['proved-limit', 'proved-limit'],
        usageReply: () => (failing ? failUsageChecks() : undefined),
      })
      f.routing?.script.push(
        routingMain,
        ...Array(8).fill('no-answer' as const),
      )
      await f.run(false, 0, undefined, undefined, 'pi-earlier')
      expect(f.sends).toHaveLength(2)
      failing = true
      if (readingLost) {
        const runtime = await f.native.service()
        const read = runtime.read.bind(runtime)
        const spy = spyOn(runtime, 'read').mockImplementation(async (model) => {
          const view = await read(model)
          for (const account of view.accounts)
            if (account.id === 'main') delete account.quota
          return view
        })
        deferCleanup(() => spy.mockRestore())
      }
      const refused = await f.run()
      expect(f.sends).toHaveLength(2)
      expect(refused.stopReason).toBe('error')
      expect(refused.errorMessage).not.toContain('policy refused')
      expect(refused.errorMessage).toMatch(/earliest reset is \d\d:\d\d UTC/)
      expect(refused.errorMessage).toContain(
        'Claude refused an earlier request',
      )
    })

  test(`Pi sticky-balanced starts a message on the free account, not on one that refused another chat ${title}`, async () => {
    let refuse = false
    let failing = false
    const f = await stickyContinueFixture({
      shortReset: false,
      route,
      replies: [],
      usageReply: () => (failing ? failUsageChecks() : undefined),
      modelReply: (send) =>
        refuse && f.sends[send - 1] === routingMain.credential_id
          ? Response.json(
              { type: 'error', error: { type: 'rate_limit_error' } },
              {
                status: 429,
                headers: {
                  'anthropic-ratelimit-unified-status': 'rejected',
                  'anthropic-ratelimit-unified-5h-status': 'rejected',
                  'anthropic-ratelimit-unified-5h-reset': String(
                    f.reset / 1000,
                  ),
                },
              },
            )
          : undefined,
    })
    f.routing?.script.push(...Array(40).fill('no-answer' as const))
    // The first chat's login refuses it; the second chat was never refused.
    const chats = ['pi-one', 'pi-two', 'pi-three', 'pi-four']
    for (const chat of chats.slice(0, 2))
      await f.run(false, 0, undefined, undefined, chat)
    failing = true
    refuse = true
    for (const chat of ['pi-refused-1', 'pi-refused-2', 'pi-refused-3'])
      await f.run(false, 1, undefined, undefined, chat)
    expect(
      f.sends.filter((login) => login === routingMain.credential_id).length,
    ).toBeGreaterThan(0)
    const before = f.sends.length
    for (const chat of chats) {
      const result = await f.run(false, 2, undefined, undefined, chat)
      expect(result.stopReason).toBe('stop')
    }
    expect(f.sends.slice(before)).not.toContain(routingMain.credential_id)
  })
}

/** Another chat's usage check of the login, one second later. */
const readingArrives = async (
  f: Awaited<ReturnType<typeof stickyContinueFixture>>,
  id: string,
) => {
  f.advance(1_000)
  await (await f.native.service()).fetchQuota(id, globalThis.fetch)
}

/** Runs `then` after this request has read the accounts it chooses from. */
const afterChoosing = (
  f: Awaited<ReturnType<typeof stickyContinueFixture>>,
  mode: 'main-first' | 'fallback-first' | 'sticky-balanced',
  then: () => Promise<void>,
) => {
  if (mode === 'sticky-balanced') {
    const original = StickySessionRouter.prototype.resolve
    const resolve = spyOn(
      StickySessionRouter.prototype,
      'resolve',
    ).mockImplementationOnce(async function (this: StickySessionRouter, input) {
      const placement = await original.call(this, input)
      await then()
      return placement
    })
    deferCleanup(() => resolve.mockRestore())
    return resolve
  }
  const original = f.native.requestView.bind(f.native)
  const view = spyOn(f.native, 'requestView').mockImplementationOnce(
    async (...args) => {
      const snapshot = await original(...args)
      await then()
      return snapshot
    },
  )
  deferCleanup(() => view.mockRestore())
  return view
}

const refusedHeaders = (reset: number, overage = false) => ({
  'anthropic-ratelimit-unified-status': 'rejected',
  'anthropic-ratelimit-unified-5h-status': 'rejected',
  'anthropic-ratelimit-unified-5h-reset': String(reset / 1000),
  ...(overage && { 'anthropic-ratelimit-unified-overage-status': 'rejected' }),
})

for (const mode of ['main-first', 'fallback-first', 'sticky-balanced'] as const)
  for (const useExtraUsage of [false, true])
    for (const [login, used, serves] of [
      [routingMain, 0, true],
      [routingWork, 0, true],
      [routingWork, 100, false],
      // The fixture keeps 20% of each limit for the person.
      [routingWork, 95, false],
    ] as const) {
      const title = `${login === routingMain ? 'main' : 'the other login'} at ${used}% (${mode}, extra usage: ${useExtraUsage})`
      test(`Pi ${serves ? 'chooses again' : 'still refuses'} when a reading arrives before the refusal and shows ${title}`, async () => {
        let refusing = true
        let f: Awaited<ReturnType<typeof stickyContinueFixture>>
        f = await stickyContinueFixture({
          mode,
          useExtraUsage,
          shortReset: false,
          route: false,
          modelReply: () =>
            refusing
              ? Response.json(
                  { type: 'error', error: { type: 'rate_limit_error' } },
                  {
                    status: 429,
                    headers: refusedHeaders(f.reset, useExtraUsage),
                  },
                )
              : undefined,
          replies: [],
          usageReply: () =>
            refusing
              ? undefined
              : Response.json({
                  five_hour: {
                    utilization: used,
                    resets_at: new Date(f.reset).toISOString(),
                  },
                  seven_day: { utilization: 0 },
                }),
        })
        const id = login === routingMain ? 'main' : f.workId
        if (!id) throw new Error('Missing fixture login')
        await f.run(false, 0, undefined, undefined, 'pi-earlier')
        expect(new Set(f.sends).size).toBe(2)
        const before = f.sends.length
        refusing = false
        const arrival = afterChoosing(f, mode, () => readingArrives(f, id))
        const result = await f.run(false, 1)
        expect(arrival).toHaveBeenCalled()
        expect(f.sends.slice(before)).toEqual(
          serves ? [login.credential_id] : [],
        )
        if (serves) expect(result.stopReason).toBe('stop')
        else expect(result.stopReason).not.toBe('stop')
        if (serves) expect(f.waits).toEqual([])
      })
    }

test('Pi sticky-balanced does not wait for a near reset when a reading shows room first', async () => {
  const f = await stickyContinueFixture({
    alternative: false,
    route: false,
    replies: ['proved-limit'],
  })
  await f.run(false, 0, undefined, undefined, 'pi-earlier')
  expect(f.sends).toHaveLength(1)
  const waits = f.waits.length
  afterChoosing(f, 'sticky-balanced', () => readingArrives(f, 'main'))
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  expect(f.waits).toHaveLength(waits)
  expect(f.sends).toHaveLength(2)
})

for (const mode of ['main-first', 'fallback-first', 'sticky-balanced'] as const)
  for (const freed of [true, false])
    test(`Pi ${freed ? 'moves' : "doesn't move"} a message that its login refused to a login ${freed ? 'freed' : 'still limited'} meanwhile (${mode})`, async () => {
      let f: Awaited<ReturnType<typeof stickyContinueFixture>>
      f = await stickyContinueFixture({
        mode,
        route: false,
        shortReset: false,
        // In the ordered modes, usage is not checked again after an error 500.
        fallbackOn: [500, 429],
        replies: [],
        modelReply: async () => {
          if (f.sends.at(-1) !== routingMain.credential_id) return undefined
          if (mode === 'sticky-balanced')
            return Response.json(
              { type: 'error', error: { type: 'rate_limit_error' } },
              { status: 429, headers: refusedHeaders(f.reset) },
            )
          if (freed && f.workId) await readingArrives(f, f.workId)
          return Response.json(
            { type: 'error', error: { type: 'api_error' } },
            { status: 500 },
          )
        },
      })
      const { workId } = f
      if (!workId) throw new Error('Missing fixture work login')
      f.native.observeConfirmedResponse(
        await f.native.authorize(workId, undefined, model.id),
        model.id,
        429,
        new Headers(refusedHeaders(f.reset)),
      )
      expect(await f.native.admits(workId, model.id, 'foreground')).toBe(false)
      if (mode === 'sticky-balanced') {
        // The last usage check before the refusal is main's own.
        const original = core.QuotaManager.prototype.refreshMain
        const refresh = spyOn(
          core.QuotaManager.prototype,
          'refreshMain',
        ).mockImplementation(async function (this: core.QuotaManager, ...args) {
          const quota = await original.apply(this, args)
          if (freed && args[4]) await readingArrives(f, workId)
          return quota
        })
        deferCleanup(() => refresh.mockRestore())
      }
      const result = await f.run(false, 1)
      expect(f.sends).toEqual([
        routingMain.credential_id,
        ...(freed ? [routingWork.credential_id] : []),
      ])
      expect(result.stopReason === 'stop').toBe(freed)
    })

for (const change of ['a renewed token', 'an added organization'] as const)
  test(`Pi serves by an unsaved reading after ${change}`, async () => {
    let failing = false
    const f = await stickyContinueFixture({
      mode: 'main-first',
      alternative: false,
      route: false,
      replies: [],
      usageReply: () => (failing ? failUsageChecks() : undefined),
    })
    const lock = await acquireRefreshFileLock({
      name: 'native-runtime',
      path: nativeVaultPaths(await resolveNativePoolPaths(f.path)).runtime,
      ttlMs: 60_000,
    })
    if (!lock) throw new Error('Fixture lock not acquired')
    deferCleanup(() => lock.release())
    const runtime = await f.native.service()
    // The killswitch lets no login serve whose usage is unknown.
    await runtime.updateSettings((settings) => ({
      ...settings,
      killswitch: { enabled: true, main: { five_hour: 5, seven_day: 5 } },
    }))
    await runtime.fetchQuota('main', globalThis.fetch)
    failing = true
    if (change === 'an added organization')
      await f.rebindMain(
        `${routingMain.account_id}:aaaaaaaa-2222-4333-8444-555555555555`,
      )
    // The fixture's vault answers every request with a newer version.
    await runtime.authorizeVault('main')
    const reply = await f.run()
    expect(reply.errorMessage).toBeUndefined()
    expect(reply.stopReason).toBe('stop')
    expect(f.sends).toEqual([routingMain.credential_id])
  })

for (const spent of [false, true])
  test(`Pi serves after the wait on an account whose extra usage was refused, and serves the next step (budget spent: ${spent})`, async () => {
    let f: Awaited<ReturnType<typeof stickyContinueFixture>>
    f = await stickyContinueFixture({
      alternative: false,
      shortReset: false,
      useExtraUsage: true,
      replies: [],
      modelReply: (send) =>
        send === 1
          ? Response.json(
              { type: 'error', error: { type: 'rate_limit_error' } },
              {
                status: 429,
                headers: {
                  'anthropic-ratelimit-unified-status': 'rejected',
                  'anthropic-ratelimit-unified-5h-status': 'rejected',
                  'anthropic-ratelimit-unified-5h-reset': String(
                    f.reset / 1000,
                  ),
                  'anthropic-ratelimit-unified-overage-status': 'rejected',
                },
              },
            )
          : undefined,
      usageReply: () =>
        Response.json({
          five_hour: {
            utilization: f?.sends.length === 1 ? 100 : 1,
            ...(f && { resets_at: new Date(f.reset).toISOString() }),
          },
          seven_day: { utilization: 1 },
          extra_usage: {
            is_enabled: true,
            used_credits: spent ? 10 : 1,
            monthly_limit: 10,
          },
        }),
    })
    if (!f.routing) throw new Error('Missing fixture routing')
    f.routing.script.push(routingMain, full(f), routingMain, routingMain)
    expect((await f.run()).stopReason).toBe('stop')
    expect(f.sends).toHaveLength(2)
    f.advance(1_000)
    expect((await f.run(false, 1)).stopReason).toBe('stop')
    expect(f.sends).toHaveLength(3)
    expect(f.overrides()).toEqual([])
  })

for (const mode of ['main-first', 'sticky-balanced'] as const)
  for (const named of [true, false])
    test(`Pi waits when the budget of a task on extra usage ends (${mode}, refusal names the included limit: ${named})`, async () => {
      let f: Awaited<ReturnType<typeof stickyContinueFixture>>
      f = await stickyContinueFixture({
        mode,
        alternative: false,
        shortReset: false,
        useExtraUsage: true,
        replies: [],
        modelReply: (send) => {
          const included = {
            'anthropic-ratelimit-unified-5h-utilization': '1.02',
            'anthropic-ratelimit-unified-5h-reset': String(f.reset / 1000),
          }
          if (send !== 2) {
            const response = success()
            for (const [name, value] of Object.entries(included))
              response.headers.set(name, value)
            return response
          }
          return Response.json(
            { type: 'error', error: { type: 'rate_limit_error' } },
            {
              status: 429,
              headers: {
                'anthropic-ratelimit-unified-status': 'rejected',
                'anthropic-ratelimit-unified-overage-status': 'rejected',
                'retry-after': '3600',
                ...(named && {
                  ...included,
                  'anthropic-ratelimit-unified-5h-status': 'rejected',
                }),
              },
            },
          )
        },
        usageReply: () =>
          Response.json({
            five_hour: {
              utilization: 100,
              ...(f && { resets_at: new Date(f.reset).toISOString() }),
            },
            seven_day: { utilization: 1 },
            extra_usage: {
              is_enabled: true,
              used_credits: 1,
              monthly_limit: 10,
            },
          }),
      })
      if (!f.routing) throw new Error('Missing fixture routing')
      f.routing.script.push(
        routingMain,
        routingMain,
        full(f),
        full(f),
        routingMain,
      )
      expect((await f.run()).stopReason).toBe('stop')
      f.advance(1_000)
      expect((await f.run(false, 1)).stopReason).toBe('stop')
      expect(f.sends).toEqual(Array(3).fill(routingMain.credential_id))
      const questions = f.routing.asks().slice(2)
      expect(questions).toEqual(Array(3).fill(questions[0]))
      expect(questions[0]).toMatchObject({
        mode: 'continue',
        exhausted: { limit_window: 'five_hour', resets_at_ms: f.reset },
      })
      expect(f.waits).toEqual([])
      expect(f.overrides()).toEqual([])
      // Only the sends before the wait were on extra usage.
      const extra = await Promise.all(
        f.authorize.mock.results.map(
          async ({ value }) =>
            !!((await value) as piNative.PiNativeAttempt).extraUsage,
        ),
      )
      expect(extra.slice(0, -1)).toContain(true)
      expect(extra.at(-1)).toBe(false)
    })

test('Pi names the earliest reset when routing goes silent during a wait for a saved reset', async () => {
  const f = await stickyContinueFixture({
    alternative: false,
    shortReset: false,
    pollBlocked: true,
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  const create = core.createRoutingRelay
  const relay = spyOn(core, 'createRoutingRelay').mockImplementation((quota) =>
    create(quota, {
      now: f.now,
      // The deadline that runs beside an offer refresh is not a pause.
      sleep: async (ms) => {
        if (ms > 10_000) return new Promise(() => {})
        f.advance(ms)
      },
    }),
  )
  deferCleanup(() => relay.mockRestore())
  f.routing.script.push(
    routingMain,
    full(f),
    ...Array<'no-answer'>(200).fill('no-answer'),
  )
  const refused = await f.run()
  const reset = new Date(f.reset).toISOString().slice(11, 16)
  expect(refused.errorMessage).toContain(
    `Every Claude account is at its usage limit. The earliest reset is ${reset} UTC (in 56 min). Send the message again in a few minutes.`,
  )
  expect(f.sends).toHaveLength(1)
})

test('Pi waits after a refusal and asks a new question when an account joins', async () => {
  const f = await stickyContinueFixture({ shortReset: false, spare: true })
  if (!f.routing) throw new Error('Missing fixture routing')
  await f.setState(routingSpare.credential_id, 'needs_reauth')
  f.routing.script.push(
    routingMain,
    full(f),
    async () => {
      await f.setState(routingSpare.credential_id, 'active')
      return full(f)
    },
    routingSpare,
  )
  expect((await f.run()).stopReason).toBe('stop')
  const ids = f.routing.asks().map((ask) => ask.request_id)
  expect(ids[2]).toBe(ids[1])
  expect(ids[3]).not.toBe(ids[1])
  expect(f.sends.at(-1)).toBe(routingSpare.credential_id)
})

test('Pi discards a routing answer whose logical route changed login during placement', async () => {
  const f = await stickyContinueFixture({ mode: 'main-first', replies: [] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(async () => {
    await f.rebindMain(fixtureAccountIdentity('changed-main'))
    return routingMain
  })
  const resolve = spyOn(StickySessionRouter.prototype, 'resolve')
  deferCleanup(() => resolve.mockRestore())
  expect((await f.run()).stopReason).toBe('stop')
  expect(f.routing.asks()[0]?.candidates?.accounts).toContainEqual(routingMain)
  expect(f.overrides().map((entry) => entry.payload?.reason)).toContain(
    'account unavailable',
  )
  expect(resolve).not.toHaveBeenCalled()
})

test('Pi keeps the serving login when routing is silent and no routing mode is set', async () => {
  const f = await stickyContinueFixture({ unsetSettings: true, replies: [] })
  if (!f.routing || !f.workId) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork, 'no-answer', 'no-answer')
  expect((await f.run()).stopReason).toBe('stop')
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  // A session that routing never placed still follows the local order.
  expect(
    (await f.run(false, 1, undefined, undefined, 'pi-unplaced')).stopReason,
  ).toBe('stop')
  expect(f.sends).toEqual([
    routingWork.credential_id,
    routingWork.credential_id,
    routingMain.credential_id,
  ])
  // The next process reads the same assignment.
  const { path } = await f.native.routingStorage()
  await f.native.close()
  const reopened = new StickySessionRouter({ path })
  expect((await reopened.readAssignment(f.sessionId))?.accountId).toBe(f.workId)
})

test('Pi follows local order when the serving login is signed out, then keeps the login that took over', async () => {
  const f = await stickyContinueFixture({ unsetSettings: true, replies: [] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingMain, 'no-answer', 'no-answer')
  expect((await f.run()).stopReason).toBe('stop')
  await f.setState(routingMain.credential_id, 'needs_reauth')
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  await f.setState(routingMain.credential_id, 'active')
  expect((await f.run(false, 2)).stopReason).toBe('stop')
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
    routingWork.credential_id,
  ])
})

test('Pi does not go back to a removed login when routing is silent', async () => {
  const f = await stickyContinueFixture({
    unsetSettings: true,
    replies: [0, 403],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork, 'no-answer', 'no-answer', 'no-answer')
  expect((await f.run()).stopReason).toBe('stop')
  await f.run(false, 1)
  await f.run(false, 1)
  expect(f.sends.slice(0, 2)).toEqual([
    routingWork.credential_id,
    routingWork.credential_id,
  ])
  expect(new Set(f.sends.slice(2))).toEqual(
    new Set([routingMain.credential_id]),
  )
})

test('Pi surfaces an explicit routing refusal instead of using the stored login', async () => {
  const f = await stickyContinueFixture({ unsetSettings: true, replies: [] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork, {
    refused: { code: 'account_limit_exhausted' },
  })
  expect((await f.run()).stopReason).toBe('stop')
  expect((await f.run(false, 1)).errorMessage).toContain(
    'Shared routing has no account for this request right now.',
  )
  expect(f.sends).toEqual([routingWork.credential_id])
})

test('Pi without shared routing keeps the local order whatever is stored', async () => {
  const f = await stickyContinueFixture({
    unsetSettings: true,
    replies: [],
    route: false,
  })
  if (!f.workId) throw new Error('Missing fixture work login')
  const { path } = await f.native.routingStorage()
  const router = new StickySessionRouter({ path })
  await router.recordServed({
    sessionId: f.sessionId,
    accountId: f.workId,
    modelId: model.id,
    snapshot: await f.native.requestView(),
  })
  await router.drain()
  expect((await f.run()).stopReason).toBe('stop')
  expect(f.sends).toEqual([routingMain.credential_id])
})

for (const shortReset of [true, false])
  test(`Pi leaves a login that refused another chat when routing is silent (${shortReset ? 'near' : 'distant'} reset)`, async () => {
    const f = await stickyContinueFixture({
      unsetSettings: true,
      shortReset,
      replies: [0, 'proved-limit'],
      usageReply: () => new Response('usage check failed', { status: 500 }),
    })
    if (!f.routing) throw new Error('Missing fixture routing')
    f.routing.script.push(routingWork, routingWork, 'no-answer', 'no-answer')
    expect((await f.run()).stopReason).toBe('stop')
    await f.run(false, 1, undefined, undefined, 'pi-other-chat')
    const refusedAfter = f.sends.length
    expect(f.sends.slice(0, 2)).toEqual([
      routingWork.credential_id,
      routingWork.credential_id,
    ])
    expect((await f.run(false, 1)).stopReason).toBe('stop')
    expect(f.sends.slice(refusedAfter)).toEqual([routingMain.credential_id])
  })

test('Pi leaves the refused login when a wait for its reset is cancelled and the message sent again', async () => {
  const f = await stickyContinueFixture({
    unsetSettings: true,
    replies: [0, 'proved-limit'],
    usageReply: () => new Response('usage check failed', { status: 500 }),
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork, 'no-answer', 'no-answer', 'no-answer')
  expect((await f.run()).stopReason).toBe('stop')
  f.warmWork()
  // The fixture cancels the message as soon as it starts to wait.
  expect((await f.run(false, 1)).stopReason).toBe('aborted')
  expect(f.waits).toHaveLength(1)
  expect(f.now()).toBeLessThan(f.reset)
  expect((await f.run(false, 2)).stopReason).toBe('stop')
  expect(f.sends).toEqual([
    routingWork.credential_id,
    routingWork.credential_id,
    routingMain.credential_id,
  ])
})

for (const mode of ['main-first', 'sticky-balanced'] as const)
  for (const spare of [true, false])
    test(`Pi ${mode} ${spare ? 'moves past' : "doesn't move to"} a login that refused another chat, after a 429 of its own`, async () => {
      let failing = false
      const f = await stickyContinueFixture({
        mode,
        spare,
        shortReset: false,
        replies: [0, 'proved-limit', 0, 'proved-limit'],
        usageReply: () =>
          failing
            ? new Response('usage check failed', { status: 500 })
            : undefined,
      })
      if (!f.routing) throw new Error('Missing fixture routing')
      f.routing.script.push(routingWork, routingMain)
      f.routing.script.push('no-answer', 'no-answer', 'no-answer')
      expect((await f.run()).stopReason).toBe('stop')
      failing = true
      await f.run(false, 1, undefined, undefined, 'pi-other-chat')
      expect(f.sends[1]).toBe(routingMain.credential_id)
      const otherChatEnd = f.sends.length
      const reply = await f.run(false, 1)
      expect(f.sends.slice(otherChatEnd)).toEqual([
        routingWork.credential_id,
        ...(spare ? [routingSpare.credential_id] : []),
      ])
      if (spare) expect(reply.stopReason).toBe('stop')
      // With no login left, the person sees Claude's own refusal.
      else expect(reply.errorMessage).toContain('Fixture limit')
    })

for (const { mode, warm, next } of [
  { mode: 'main-first', warm: routingSpare, next: routingMain },
  { mode: 'fallback-first', warm: routingMain, next: routingSpare },
] as const)
  test(`Pi ${mode} follows its own order after the stored login's limit`, async () => {
    const f = await stickyContinueFixture({
      mode,
      spare: true,
      shortReset: false,
      replies: [0, 'proved-limit'],
    })
    if (!f.routing) throw new Error('Missing fixture routing')
    f.routing.script.push(routingWork, 'no-answer', 'no-answer')
    expect((await f.run()).stopReason).toBe('stop')
    const warmId = (await f.native.requestView()).accounts.find(
      (account) => account.credentialId === warm.credential_id,
    )?.id
    if (!warmId) throw new Error('Missing fixture warm login')
    sessionCacheActivity.record(f.sessionId, warmId, 3_600_000, f.now())
    expect((await f.run(false, 1)).stopReason).toBe('stop')
    expect(f.sends).toEqual([
      routingWork.credential_id,
      routingWork.credential_id,
      next.credential_id,
    ])
  })

test('Pi sticky-balanced still waits for a near reset when the other login refused another chat', async () => {
  const f = await stickyContinueFixture({
    replies: [0, 'proved-limit', 0, 'proved-limit'],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork, routingMain)
  f.routing.script.push('no-answer', 'no-answer', 'no-answer')
  expect((await f.run()).stopReason).toBe('stop')
  await f.run(false, 1, undefined, undefined, 'pi-other-chat')
  const waits = f.waits.length
  f.warmWork()
  // The fixture cancels the message as soon as it starts to wait.
  expect((await f.run(false, 1)).stopReason).toBe('aborted')
  expect(f.sends.at(-1)).toBe(routingWork.credential_id)
  expect(f.waits.length).toBe(waits + 1)
})

test("Pi answers every message from local order while the vault can't give out the stored login", async () => {
  const f = await stickyContinueFixture({ unsetSettings: true, replies: [] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork, 'no-answer', 'no-answer', 'no-answer')
  expect((await f.run()).stopReason).toBe('stop')
  const refused = f.withholdCredential(routingWork.credential_id)
  for (const turn of [1, 2, 3])
    expect((await f.run(false, turn)).stopReason).toBe('stop')
  expect(f.sends).toEqual([
    routingWork.credential_id,
    routingMain.credential_id,
    routingMain.credential_id,
    routingMain.credential_id,
  ])
  // Later messages start from the login that answered.
  expect(refused()).toBe(1)
  expect(f.routing.asks()).toHaveLength(4)
})

test('Pi stored-login escape still works on vault not_found', async () => {
  const f = await stickyContinueFixture({ unsetSettings: true, replies: [] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork, 'no-answer', 'no-answer')
  expect((await f.run()).stopReason).toBe('stop')
  const refused = f.withholdCredential(
    routingWork.credential_id,
    undefined,
    new ClaustrumCredentialError('not_found', 'permanent', 'gone'),
  )
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  expect(refused()).toBe(1)
  expect(f.sends).toEqual([
    routingWork.credential_id,
    routingMain.credential_id,
  ])
})

test('Pi kept-login fallback logs only fixed fields and codes, never the vault error text', async () => {
  const secretPath = '/Users/vault-owner/private/roster-secret.json'
  const bearer = 'sk-ant-oat01-piVaultSecretToken9876543210abcd'
  const sentence =
    'the upstream provider says this subscription was suspended for non-payment'
  const failure = Object.assign(
    new TypeError(`${secretPath} ${bearer}: ${sentence}`),
    { code: 'ECONNRESET' },
  )
  Object.defineProperty(failure, 'name', {
    value: 'VaultProviderCustomError',
    configurable: true,
  })
  const f = await stickyContinueFixture({ mode: 'main-first', replies: [] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(
    routingWork,
    'no-answer',
    'no-answer',
    'no-answer',
    'no-answer',
  )
  expect((await f.run()).stopReason).toBe('stop')
  f.withholdCredential(routingWork.credential_id, undefined, failure)
  expect((await f.run(false, 1)).stopReason).toBe('stop')

  // The vault outage warning is scheduled with setImmediate so it does not
  // delay the request. Let that callback run before inspecting the log.
  await new Promise<void>((resolve) => setImmediate(resolve))
  const warnings = f.records.filter((record) => record.level === 'warn')
  expect(
    warnings.some(
      (record) =>
        record.message ===
        'vault unreachable; Claude requests fail until it answers',
    ),
  ).toBe(true)
  const text = JSON.stringify(f.records)
  for (const secret of [
    'vault-owner',
    'roster-secret.json',
    'piVaultSecretToken',
    'suspended for non-payment',
    'VaultProviderCustomError',
    bearer,
    secretPath,
  ]) {
    expect(text).not.toContain(secret)
  }
})

test("Pi reports why the stored login can't send when no other login is left", async () => {
  const f = await stickyContinueFixture({ unsetSettings: true, replies: [] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork, 'no-answer')
  expect((await f.run()).stopReason).toBe('stop')
  await f.setState(routingMain.credential_id, 'needs_reauth')
  f.withholdCredential(routingWork.credential_id)
  expect((await f.run(false, 1)).errorMessage).toContain(
    'Native custody refused: unavailable',
  )
  expect(f.sends).toEqual([routingWork.credential_id])
})

test('Pi ends the message when it is cancelled while the stored login is authorized', async () => {
  const f = await stickyContinueFixture({ unsetSettings: true, replies: [] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork, 'no-answer')
  expect((await f.run()).stopReason).toBe('stop')
  const abort = new AbortController()
  const refused = f.withholdCredential(routingWork.credential_id, () =>
    abort.abort(),
  )
  expect((await f.run(false, 1, undefined, abort)).stopReason).toBe('aborted')
  expect(refused()).toBe(1)
  expect(f.sends).toEqual([routingWork.credential_id])
})

test('Pi does not repeat a message on another login once the stored login sent it', async () => {
  const f = await stickyContinueFixture({
    unsetSettings: true,
    replies: [],
    modelReply: (send) => {
      if (send === 2) throw new TypeError('fixture connection lost')
      return undefined
    },
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingWork, 'no-answer')
  expect((await f.run()).stopReason).toBe('stop')
  expect((await f.run(false, 1)).stopReason).toBe('error')
  expect(f.sends).toEqual([
    routingWork.credential_id,
    routingWork.credential_id,
  ])
})

for (const { reason, settings, work } of [
  { reason: 'its included limit is used up', work: { weekly: 0 } },
  {
    reason: 'extra usage may not go below the quota floor',
    work: { weekly: 0, extraUsage: true },
    settings: {
      routing: { useExtraUsage: true },
      quota: { enabled: true, minimumRemaining: { seven_day: 50 } },
    },
  },
  {
    reason: 'it is below the quota floor',
    work: { weekly: 30 },
    settings: {
      quota: { enabled: true, minimumRemaining: { seven_day: 50 } },
    },
  },
  {
    reason: 'it is below the killswitch limit',
    work: { weekly: 30 },
    settings: { killswitch: { enabled: true, main: { seven_day: 50 } } },
  },
  // Without a reset time, this is not an included limit proven used up.
  {
    reason: "the model's own limit is used up",
    work: { weekly: 100, model: 0 },
  },
  {
    reason: 'the killswitch is on and its usage is unknown',
    settings: { killswitch: { enabled: true } },
  },
] satisfies {
  reason: string
  work?: { weekly: number; model?: number; extraUsage?: boolean }
  settings?: Partial<core.AccountStorage>
}[])
  test(`Pi leaves the serving login when routing is silent and ${reason}`, async () => {
    const f = await stickyContinueFixture({
      unsetSettings: true,
      replies: [],
      usageReply: (login) =>
        login === routingWork.credential_id
          ? new Response('usage check failed', { status: 500 })
          : undefined,
    })
    const { workId } = f
    if (!f.routing || !workId) throw new Error('Missing fixture routing')
    f.routing.script.push(routingWork, 'no-answer')
    expect((await f.run()).stopReason).toBe('stop')
    expect(await f.native.admits(workId, model.id, 'foreground')).toBe(true)
    const runtime = await f.native.service()
    if (settings)
      await runtime.updateSettings((stored) => ({ ...stored, ...settings }))
    if (work) {
      const checkedAt = f.now()
      const resetsAt = new Date(f.reset).toISOString()
      const window = (remainingPercent: number) => ({
        remainingPercent,
        usedPercent: 100 - remainingPercent,
        checkedAt,
      })
      expect(
        await runtime.vault.publish(await runtime.authorizeVault(workId), {
          quota: {
            accountIdentity: routingWork.account_id,
            source: 'poll',
            checkedAt,
            five_hour: { ...window(100), resetsAt },
            seven_day: { ...window(work.weekly), resetsAt },
            ...(work.model !== undefined && {
              scoped: [
                {
                  ...window(work.model),
                  id: 'claude-weekly-scoped-fable',
                  title: 'Fable only',
                  modelName: 'Fable',
                },
              ],
            }),
            ...(work.extraUsage && {
              extraUsage: {
                used: { amountMinor: 0, currency: 'USD', exponent: 2 },
                limit: { amountMinor: 1000, currency: 'USD', exponent: 2 },
                exhausted: false,
              },
            }),
          },
        }),
      ).toBe(true)
    }
    expect(await f.native.admits(workId, model.id, 'foreground')).toBe(false)
    expect((await f.run(false, 1)).stopReason).toBe('stop')
    expect(f.sends).toEqual([
      routingWork.credential_id,
      routingMain.credential_id,
    ])
  })

test('Pi keeps a routing choice when the same login moves off main during placement', async () => {
  const f = await stickyContinueFixture({ mode: 'main-first', replies: [] })
  if (!f.routing || !f.workId) throw new Error('Missing fixture routing')
  const workId = f.workId
  const requestView = f.native.requestView.bind(f.native)
  const initialView = spyOn(f.native, 'requestView').mockImplementationOnce(
    async (...args) => {
      const snapshot = await requestView(...args)
      // The offer sees Work as main; the placement refresh sees it at its
      // regular route ID, with a different login now at main.
      return {
        ...snapshot,
        accounts: snapshot.accounts.map((account) =>
          account.id === workId
            ? { ...account, id: 'main' }
            : account.id === 'main'
              ? { ...account, id: workId }
              : account,
        ),
      }
    },
  )
  deferCleanup(() => initialView.mockRestore())
  f.routing.script.push(routingWork)

  expect((await f.run()).stopReason).toBe('stop')
  expect(f.routing.asks()[0]?.candidates?.accounts).toContainEqual(routingWork)
  expect(f.sends).toEqual([routingWork.credential_id])
  expect(f.overrides()).toEqual([])
})

test('Pi does not send a local sticky placement after its logical route changes login', async () => {
  const f = await stickyContinueFixture({ replies: [] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push('no-answer')
  const original = StickySessionRouter.prototype.resolve
  const resolve = spyOn(
    StickySessionRouter.prototype,
    'resolve',
  ).mockImplementation(async function (this: StickySessionRouter, input) {
    const placement = await original.call(this, input)
    await f.rebindMain(fixtureAccountIdentity('changed-main'))
    return placement
  })
  deferCleanup(() => resolve.mockRestore())
  const result = await f.run()
  expect(f.sends).toEqual([])
  expect(result.errorMessage).toContain('selected OAuth account changed')
})

for (const status of [403, 'proved-limit'] as const) {
  test(`Pi attributes ${status} to the credential that served the sticky attempt`, async () => {
    const placementViews: Array<{ credentialId?: string }> = []
    const oldCredential = 'oauth:anthropic:previous-main'
    const f = await stickyContinueFixture({
      replies: [status],
      modelReply: (send) => {
        // The authorized credential must match placement at dispatch. Simulate
        // stale metadata only once the provider has received the physical send.
        if (send === 1) {
          for (const view of placementViews) view.credentialId = oldCredential
        }
        return undefined
      },
    })
    if (!f.routing) throw new Error('Missing fixture routing')
    f.routing.script.push('no-answer', routingWork)
    const nativeView = f.native.view.bind(f.native)
    const view = spyOn(f.native, 'view').mockImplementation(async (...args) => {
      const snapshot = await nativeView(...args)
      return resolve.mock.calls.length
        ? snapshot
        : {
            ...snapshot,
            accounts: snapshot.accounts.map((account) => {
              if (account.id !== 'main') return account
              const projected = { ...account }
              placementViews.push(projected)
              return projected
            }),
          }
    })
    const resolve = spyOn(StickySessionRouter.prototype, 'resolve')
    deferCleanup(() => {
      view.mockRestore()
      resolve.mockRestore()
    })
    expect((await f.run()).stopReason).toBe('stop')
    expect(placementViews).not.toHaveLength(0)
    expect(
      placementViews.every((view) => view.credentialId === oldCredential),
    ).toBe(true)
    expect(f.sends).toEqual([
      routingMain.credential_id,
      routingWork.credential_id,
    ])
    const retryAsk = f.routing.asks()[1]
    if (status === 403) {
      expect(retryAsk?.candidates?.accounts).toEqual([routingWork])
    } else {
      expect(retryAsk?.candidates?.accounts).toEqual([routingMain, routingWork])
      expect(retryAsk?.exhausted).toMatchObject({
        account: routingMain.account_id,
        credential_id: routingMain.credential_id,
      })
    }
  })
}

test('Pi local sticky placement excludes a route with only an exhausted window for the requested model', async () => {
  const f = await stickyContinueFixture({
    route: false,
    exhaustedScopedOnly: true,
    replies: [],
  })
  if (!f.workId) throw new Error('Missing fixture work login')
  const resolve = spyOn(StickySessionRouter.prototype, 'resolve')
  deferCleanup(() => resolve.mockRestore())
  const result = await f.run()
  expect(
    resolve.mock.calls[0]?.[0].candidates.map((route) => route.accountId),
  ).toEqual([f.workId])
  expect(result.stopReason).toBe('stop')
  expect(f.sends).toEqual([routingWork.credential_id])
})

test('Pi sticky-balanced routing Row A continues before a fitting hold and sends the replacement choice', async () => {
  const f = await stickyContinueFixture({
    scoped: true,
    quotaFloor: true,
    requestOrigin: 'agent-loop',
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  expect((await f.run()).stopReason).toBe('stop')
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
  ])
  expect(f.waits).toEqual([])
  expect(f.overrides()).toEqual([])
  expect(f.authorize.mock.calls.map((call) => call[4])).toContainEqual(
    expect.objectContaining(routingWork),
  )
  const [initial, continued] = f.routing.asks()
  expect(f.routing.asks()).toHaveLength(2)
  if (!initial || !continued) throw new Error('Missing fixture asks')
  expect(initial.mode).toBeUndefined()
  expect(initial.step).toBe('main')
  expect(continued).toMatchObject({
    mode: 'continue',
    step: 'main',
    warm_credential: routingMain.credential_id,
    candidates: { accounts: [routingMain, routingWork] },
    exhausted: {
      account: routingMain.account_id,
      credential_id: routingMain.credential_id,
      limit_window: 'seven_day',
      pool: 'fable',
      resets_at_ms: f.reset,
    },
  })
  expect(continued.request_id).not.toBe(initial.request_id)
  expect(continued.after).toBe(initial.request_id)
  expect(continued.exhausted).toMatchObject({
    started_at_ms: f.now(),
    observed_at_ms: f.now(),
  })
  expect(
    f.routing.log.filter(
      (entry) =>
        'ask' in entry ||
        entry.report.outcome === 'exhausted' ||
        entry.report.outcome === 'served',
    ),
  ).toEqual([
    { ask: initial },
    {
      report: expect.objectContaining({
        outcome: 'exhausted',
        credential_id: routingMain.credential_id,
        pool: 'fable',
        request_id: initial.request_id,
      }),
    },
    { ask: continued },
    {
      report: expect.objectContaining({
        outcome: 'served',
        credential_id: routingWork.credential_id,
        request_id: continued.request_id,
      }),
    },
  ])
})

const sendReports = (f: Awaited<ReturnType<typeof stickyContinueFixture>>) =>
  (f.routing?.log ?? []).flatMap((entry) =>
    'report' in entry &&
    (entry.report.outcome === 'served' || entry.report.outcome === 'exhausted')
      ? [entry.report]
      : [],
  )

const billingReports = (f: Awaited<ReturnType<typeof stickyContinueFixture>>) =>
  (f.routing?.log ?? []).flatMap((entry) =>
    'report' in entry && entry.report.kind === 'billing' ? [entry.report] : [],
  )

test('Pi reports a late served with the question and start of its own request, not of the request that hit a limit', async () => {
  const late = Promise.withResolvers<void>()
  const firstSent = Promise.withResolvers<void>()
  const f = await stickyContinueFixture({
    replies: [0, 'proved-limit'],
    modelReply: (send) => {
      if (send === 1) {
        firstSent.resolve()
        return late.promise.then(success)
      }
      // The refusal of the second request arrives a quarter second later.
      if (send === 2) f.advance(250)
      return undefined
    },
  })
  const start = f.now()
  f.routing?.script.push({ ...routingMain, paid_credits: true }, routingMain, {
    ...routingWork,
    paid_credits: true,
  })
  const first = f.run()
  await firstSent.promise
  f.advance(1_000)
  expect((await f.run()).stopReason).toBe('stop')
  f.advance(1_000)
  late.resolve()
  expect((await first).stopReason).toBe('stop')
  await flushForkReports()

  const [initial, second, continued] = f.routing?.asks() ?? []
  const limit = {
    request_id: second?.request_id,
    started_at_ms: start + 1_000,
    observed_at_ms: start + 1_250,
  }
  const reports = sendReports(f)
  expect(reports).toHaveLength(3)
  expect(reports[0]).toMatchObject({
    ...routingMain,
    ...limit,
    outcome: 'exhausted',
    window: '5h',
  })
  expect(continued).toMatchObject({
    mode: 'continue',
    after: second?.request_id,
    exhausted: {
      started_at_ms: limit.started_at_ms,
      observed_at_ms: limit.observed_at_ms,
    },
  })
  expect(reports[1]).toMatchObject({
    ...routingWork,
    outcome: 'served',
    request_id: continued?.request_id,
    started_at_ms: start + 1_250,
  })
  expect(reports[2]).toMatchObject({
    ...routingMain,
    outcome: 'served',
    request_id: initial?.request_id,
    started_at_ms: start,
  })
  for (const report of reports.slice(1))
    expect(report).not.toHaveProperty('observed_at_ms')
  expect(
    new Set([initial, second, continued].map((ask) => ask?.request_id)).size,
  ).toBe(3)
  const bills = billingReports(f)
  expect(bills).toHaveLength(3)
  expect(bills.find((bill) => bill.status === 429)).not.toHaveProperty(
    'paid_credits',
  )
  expect(bills.filter((bill) => bill.paid_credits === true)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...routingMain, outcome: 'completed' }),
      expect.objectContaining({ ...routingWork, outcome: 'completed' }),
    ]),
  )
})

for (const resend of ['401 rotation', 'uncompressed', 'direct'] as const) {
  test(`Pi names the same question with a new start for each physical send: ${resend}`, async () => {
    const f = await stickyContinueFixture({
      replies:
        resend === '401 rotation'
          ? [401]
          : resend === 'uncompressed'
            ? ['gzip-rejected']
            : [],
      largeBody: resend === 'uncompressed',
      relay: resend === 'direct',
      relayReply: () => {
        f.advance(1_000)
        return undefined
      },
      modelReply: (send) => {
        if (send === 1 && resend !== 'direct') f.advance(1_000)
        return undefined
      },
    })
    const start = f.now()
    f.routing?.script.push({ ...routingMain, paid_credits: true })
    expect((await f.run()).stopReason).toBe('stop')
    await flushForkReports()
    expect(f.sends).toHaveLength(resend === 'direct' ? 1 : 2)
    expect(f.relayPosts()).toBe(resend === 'direct' ? 1 : 0)
    expect(f.routing?.asks()).toHaveLength(1)
    expect(sendReports(f)).toEqual([
      expect.objectContaining({
        outcome: 'served',
        request_id: f.routing?.asks()[0]?.request_id,
        started_at_ms: start + 1_000,
      }),
    ])
    const bills = billingReports(f)
    expect(bills).toContainEqual(
      expect.objectContaining({ outcome: 'completed', paid_credits: true }),
    )
    if (resend === '401 rotation')
      expect(bills).toContainEqual(
        expect.objectContaining({ status: 401, paid_credits: true }),
      )
  })
}

test('Pi reports nothing for a send refused by the model catalog check', async () => {
  const trust = await catalogTrustFixture(startCatalogTrust)
  deferCleanup(() => trust.dispose())
  await trust.publish('verified')
  const f = await stickyContinueFixture({
    // The catalog is withdrawn while the first send is on its way.
    modelReply: async () => {
      await trust.publish('withdrawn')
      return undefined
    },
  })
  const start = f.now()
  expect((await f.run()).stopReason).toBe('error')
  await flushForkReports()
  expect(f.sends).toEqual([routingMain.credential_id])
  expect(sendReports(f)).toEqual([
    expect.objectContaining({
      ...routingMain,
      outcome: 'exhausted',
      started_at_ms: start,
    }),
  ])
})

test('Pi reports the send time without a question when routing is silent', async () => {
  const f = await stickyContinueFixture({ replies: [] })
  f.routing?.script.push('no-answer')
  expect((await f.run()).stopReason).toBe('stop')
  await flushForkReports()
  const reports = sendReports(f)
  expect(reports).toEqual([
    expect.objectContaining({ outcome: 'served', started_at_ms: f.now() }),
  ])
  expect(reports[0]).not.toHaveProperty('request_id')
})

test('Pi reports a refusal fallback with its send time but without the question about another model', async () => {
  const refused = [
    {
      type: 'message_start',
      message: { model: model.id, usage: { input_tokens: 20 } },
    },
    {
      type: 'message_delta',
      delta: {
        stop_reason: 'refusal',
        stop_details: {
          type: 'refusal',
          category: 'cyber',
          fallback_credit_token: 'fixture-credit',
        },
      },
    },
    { type: 'message_stop' },
  ]
  const f = await stickyContinueFixture({
    replies: [],
    requestOrigin: 'agent-loop',
    modelReply: (send) => {
      f.advance(1_000)
      return send === 1
        ? new Response(
            refused
              .map(
                (event) =>
                  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
              )
              .join(''),
            { headers: { 'content-type': 'text/event-stream' } },
          )
        : undefined
    },
  })
  deferCleanup(() => {
    endPiPrimaryTurn(f.path, f.sessionId, true)
    forgetPiMessageThread(f.sessionId)
  })
  const start = f.now()
  for (const _ of ['refused', 'next step']) {
    beginPiPrimaryTurn(f.path, f.sessionId)
    expect((await f.run()).stopReason).toBe('stop')
    endPiPrimaryTurn(f.path, f.sessionId)
  }
  await flushForkReports()
  const models = f.authorize.mock.calls.map((call) => call[2])
  expect(models[0]).toBe(model.id)
  expect(models).toContain('claude-opus-4-8')
  const reports = sendReports(f)
  // The refused reply, its fallback, and the next step on the fallback model.
  expect(reports.map((report) => report.request_id)).toEqual([
    f.routing?.asks()[0]?.request_id,
    undefined,
    undefined,
  ])
  expect(reports.map((report) => report.started_at_ms)).toEqual([
    start,
    start + 1_000,
    start + 2_000,
  ])
})

for (const custody of ['vault', 'local'] as const) {
  test(`Pi keeps the questions of two sessions apart when their requests overlap (${custody})`, async () => {
    const f = await stickyContinueFixture({
      replies: [],
      local: custody === 'local',
      alternative: custody === 'vault',
    })
    const other = `${f.sessionId}-other`
    deferCleanup(() => sessionCacheActivity.forget(other))
    const [one, two] = await Promise.all([
      f.run(),
      f.run(false, 0, undefined, undefined, other),
    ])
    expect([one.stopReason, two.stopReason]).toEqual(['stop', 'stop'])
    await flushForkReports()
    const ids = f.routing?.asks().map((ask) => ask.request_id)
    expect(new Set(ids).size).toBe(2)
    expect(
      sendReports(f)
        .map((report) => report.request_id)
        .sort(),
    ).toEqual(ids?.sort() ?? [])
  })
}

for (const kind of ['direct', 'summary', 'SDK warm', 'lane start'] as const) {
  test(`Pi leaves ${kind} asks unmarked`, async () => {
    const f = await stickyContinueFixture({ replies: [] })
    const lane =
      kind === 'lane start' ? queuePiLaneStart(f.sessionId) : undefined
    if (lane) deferCleanup(() => forgetPiLaneStarts(f.sessionId))
    const result = await streamCortexKitAnthropic(
      model,
      lane
        ? {
            ...context,
            messages: [{ role: 'user', content: lane, timestamp: 0 }],
          }
        : context,
      {
        sessionId: f.sessionId,
        ...(kind === 'summary' && { cacheRetention: 'none' }),
        ...(kind === 'SDK warm' && { maxTokens: 1 }),
      },
      undefined,
      undefined,
      kind === 'direct' ? 'direct' : 'agent-loop',
    ).result()
    expect(result.stopReason).toBe('stop')
    const asks = f.routing?.asks()
    expect(asks).toHaveLength(1)
    expect(asks?.[0]).not.toHaveProperty('step')
  })
}

test('Pi spend_limit stops a main step without waiting, sending or billing', async () => {
  const f = await stickyContinueFixture({ requestOrigin: 'agent-loop' })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push({
    refused: { code: 'account_selection_final', routing_code: 'spend_limit' },
  })
  expect(await f.run()).toMatchObject({
    stopReason: 'error',
    errorMessage: expect.stringContaining('Shared routing refused an account'),
  })
  expect(f.routing.log).toEqual([
    { ask: expect.objectContaining({ step: 'main' }) },
  ])
  expect(f.sends).toEqual([])
  expect(f.waits).toEqual([])
})

test('Pi reports an unnamed Fable weekly limit before exactly one Fable continue', async () => {
  const f = await stickyContinueFixture({ unnamedScope: true })
  if (!f.routing) throw new Error('Missing fixture routing')
  const result = await f.run()
  expect(
    f.routing.log.filter((entry) =>
      'report' in entry
        ? entry.report.outcome === 'exhausted'
        : entry.ask.mode === 'continue',
    ),
  ).toEqual([
    {
      report: expect.objectContaining({
        outcome: 'exhausted',
        credential_id: routingMain.credential_id,
        window: '7d',
        pool: 'fable',
      }),
    },
    {
      ask: expect.objectContaining({
        mode: 'continue',
        exhausted: expect.objectContaining({
          credential_id: routingMain.credential_id,
          limit_window: 'seven_day',
          pool: 'fable',
          resets_at_ms: f.reset,
        }),
      }),
    },
  ])
  expect(result.stopReason).toBe('stop')
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
  ])
})

test('Pi sticky-balanced routing Row A reports and continues with the same stored scope alias', async () => {
  const f = await stickyContinueFixture({ scoped: true, storedScope: true })
  if (!f.routing) throw new Error('Missing fixture routing')
  expect((await f.run()).stopReason).toBe('stop')
  const exhausted = f.routing.log.find(
    (entry) => 'report' in entry && entry.report.outcome === 'exhausted',
  )
  expect(exhausted).toMatchObject({ report: { pool: 'claude-fable-5-1' } })
  expect(f.routing.asks()[1]).toMatchObject({
    mode: 'continue',
    exhausted: { pool: 'claude-fable-5-1' },
  })
})

for (const answer of ['no-answer', 'failed-without-hold'] as const) {
  test(`Pi sticky-balanced routing Row A holds on the failed login when the hold fits (${answer})`, async () => {
    const f = await stickyContinueFixture({ alternative: false })
    if (!f.routing) throw new Error('Missing fixture routing')
    f.routing.script.push(
      routingMain,
      answer === 'no-answer' ? answer : routingMain,
    )
    expect((await f.run()).stopReason).toBe('aborted')
    expect(f.routing.asks()).toHaveLength(2)
    expect(f.routing.asks()[1]).toMatchObject({
      mode: 'continue',
      candidates: { accounts: [routingMain] },
    })
    expect(f.waits).toHaveLength(1)
    expect(f.sends).toEqual([routingMain.credential_id])
    expect(f.overrides()).toHaveLength(answer === 'no-answer' ? 1 : 0)
  })
}

test('Pi sticky-balanced routing Row A resumes a local hold without the initial choice after routing gives no answer', async () => {
  const f = await stickyContinueFixture({ alternative: false })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push({ ...routingMain, paid_credits: true }, 'no-answer')
  expect(await f.run(true)).toMatchObject({ stopReason: 'stop' })
  expect(f.routing.asks().map((ask) => ask.mode)).toEqual([
    undefined,
    'continue',
  ])
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingMain.credential_id,
  ])
  expect(f.authorize.mock.calls.at(-1)?.[4]).toBeUndefined()
  await flushForkReports()
  const bills = billingReports(f)
  expect(bills).toHaveLength(2)
  expect(bills.find((bill) => bill.status === 429)).toHaveProperty(
    'paid_credits',
    true,
  )
  expect(bills.find((bill) => bill.outcome === 'completed')).not.toHaveProperty(
    'paid_credits',
  )
})

test('Pi sticky-balanced routing Row A resumes an accepted hold with its replacement choice and no second ask', async () => {
  const f = await stickyContinueFixture({ rotate: true })
  if (!f.routing) throw new Error('Missing fixture routing')
  const hold = { ...routingMain, hold: { retry_after_ms: 125_000 } }
  f.routing.script.push(routingMain, hold)
  expect((await f.run(true)).stopReason).toBe('stop')
  expect(f.waits).toEqual([125_000])
  expect(f.sends).toEqual(Array(3).fill(routingMain.credential_id))
  expect(f.routing.asks().map((ask) => ask.mode)).toEqual([
    undefined,
    'continue',
  ])
  expect(f.retry.mock.calls.map((call) => call[4])).toEqual([
    expect.objectContaining(hold),
  ])
  // The reserved send answers to the question that granted the hold.
  expect(sendReports(f).at(-1)).toMatchObject({
    outcome: 'served',
    request_id: f.routing.asks()[1]?.request_id,
  })
  expect(f.overrides()).toEqual([])
})

test('Pi serves, warms and counts a request authorized while the vault adds its organization', async () => {
  const f = await fixture()
  const service = await f.native.service()
  await service.updateSettings((settings) => ({
    ...settings,
    quota: { enabled: false },
    claudeCache: { enabled: true, mode: 'hybrid' },
    cacheKeep: { enabled: true, always: true },
  }))
  const longer = `${fixtureAccountIdentity('main')}:aaaaaaaa-2222-4333-8444-555555555555`
  const get = f.client.getScoped
  f.client.getScoped = async (input) => {
    f.client.getScoped = get
    const answer = await get(input)
    f.rows[0] = renamed(f.rows[0], longer)
    await service.vault.refresh()
    return answer
  }
  const reset = String(Math.floor(Date.now() / 1000) + 7200)
  let sends = 0
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      if (!String(input).includes('/v1/messages'))
        return new Response('{}', { status: 500 })
      sends++
      const response = success()
      for (const [name, value] of [
        ['5h-utilization', '0.4'],
        ['5h-reset', reset],
        ['7d-utilization', '0.1'],
        ['7d-reset', reset],
      ] as const)
        response.headers.set(`anthropic-ratelimit-unified-${name}`, value)
      return response
    },
    { preconnect: originalFetch.preconnect },
  )
  const sessionId = `pi-org-race-${f.path}`
  deferCleanup(() => stopPiCacheKeep())
  deferCleanup(() => sessionCacheActivity.forget(sessionId))
  await startPiCacheKeepSession(f.path, sessionId)
  const send = () =>
    streamCortexKitAnthropic(model, context, { sessionId }).result()
  expect(await send()).toMatchObject({ stopReason: 'stop' })
  expect(sends).toBe(1)
  await f.native.usagePublications.drain()
  await service.drainQuotaPublications()
  expect(
    (await service.read()).accounts.find(({ id }) => id === 'main'),
  ).toMatchObject({
    accountIdentity: longer,
    quota: { five_hour: { remainingPercent: 60 } },
  })
  expect((await getPiTrackedCacheKeepSessions()).map(({ id }) => id)).toContain(
    sessionId,
  )
  expect((await send()).stopReason).toBe('stop')
})

for (const change of ['organization added', 'another account'] as const)
  test(`Pi waiting for a limit after the vault's account id changes: ${change}`, async () => {
    const f = await stickyContinueFixture({ route: false })
    const result = await f.run(true, 0, () =>
      f.rebindMain(
        change === 'organization added'
          ? `${fixtureAccountIdentity('main')}:aaaaaaaa-2222-4333-8444-555555555555`
          : fixtureAccountIdentity('changed-main'),
      ),
    )
    expect(f.waits).toHaveLength(1)
    if (change === 'organization added') {
      expect(result.stopReason).toBe('stop')
      expect(f.sends).toEqual([
        routingMain.credential_id,
        routingMain.credential_id,
      ])
      // The session's pin still holds after the wait.
      expect((await f.run()).stopReason).toBe('stop')
      expect(f.sends.at(-1)).toBe(routingMain.credential_id)
    } else {
      expect(result.stopReason).toBe('error')
      expect(f.sends).toEqual([routingMain.credential_id])
    }
  })

for (const custody of ['local', 'vault'] as const) {
  test(`Pi resumes a short routing hold despite a confirmed blocker only for the reserved send (${custody})`, async () => {
    const f = await stickyContinueFixture({
      alternative: false,
      local: custody === 'local',
      shortReset: false,
      pollBlocked: true,
      replies:
        custody === 'vault'
          ? ['proved-limit', 'proved-limit']
          : ['proved-limit'],
    })
    if (!f.routing) throw new Error('Missing fixture routing')
    const hold = { ...f.main, hold: { retry_after_ms: 1250 } }
    f.routing.script.push(f.main, hold)

    let unreservedFailure: unknown
    const result = await f.run(true, 0, async () => {
      if (custody === 'local') return
      try {
        await f.native.authorize(
          'main',
          undefined,
          model.id,
          'serve',
          answered(hold),
        )
      } catch (error) {
        unreservedFailure = error
      }
    })
    expect(f.waits).toEqual([1250])
    expect(f.sends).toEqual([f.main.credential_id, f.main.credential_id])
    expect(f.routing.asks().map((ask) => ask.mode)).toEqual([
      undefined,
      'continue',
    ])
    expect(
      f.authorize.mock.calls.filter((call) => call[5] === true),
    ).toHaveLength(1)
    if (custody === 'local') expect(result.stopReason).toBe('stop')
    else {
      expect(unreservedFailure).toMatchObject({
        message: 'Pi native quota policy refused the OAuth route',
      })
      expect(result.errorMessage).toContain('HTTP 429')
      expect(result.errorMessage).toContain('Fixture limit')
      await expect(
        f.native.authorize(
          'main',
          undefined,
          model.id,
          'serve',
          answered(hold),
        ),
      ).rejects.toThrow('Pi native quota policy refused the OAuth route')
    }
  })
}

test('Pi keeps an accepted routing hold for the direct fallback when its relay attempt fails before Anthropic', async () => {
  const f = await stickyContinueFixture({
    alternative: false,
    shortReset: false,
    pollBlocked: true,
    relay: true,
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  const hold = { ...f.main, hold: { retry_after_ms: 1250 } }
  f.routing.script.push(f.main, hold)
  const result = await f.run(true)
  expect(f.waits).toEqual([1250])
  expect(f.relayPosts()).toBe(2)
  // Only the direct fallback reached Anthropic.
  expect(f.sends).toEqual([f.main.credential_id, f.main.credential_id])
  // The hold belongs to the resumed attempt, so both of its sends (the relay
  // post and its direct fallback) are authorized under it.
  expect(
    f.authorize.mock.calls.filter((call) => call[5] === true),
  ).toHaveLength(2)
  expect(result.stopReason).toBe('stop')
})

test("Pi admits the relay's direct fallback under an accepted routing hold after Anthropic's 5xx through the relay", async () => {
  const f = await stickyContinueFixture({
    alternative: false,
    shortReset: false,
    pollBlocked: true,
    relay: true,
    relayStatus: 503,
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  const hold = { ...f.main, hold: { retry_after_ms: 1250 } }
  f.routing.script.push(f.main, hold)
  const result = await f.run(true)
  expect(f.waits).toEqual([1250])
  // Each relay post got Anthropic's 503 and fell back direct.
  expect(f.relayPosts()).toBe(2)
  expect(f.sends).toEqual([f.main.credential_id, f.main.credential_id])
  expect(
    f.authorize.mock.calls.filter((call) => call[5] === true),
  ).toHaveLength(2)
  expect(result.stopReason).toBe('stop')
})

test('Pi resends a rejected gzip body uncompressed under an accepted routing hold', async () => {
  const f = await stickyContinueFixture({
    alternative: false,
    shortReset: false,
    pollBlocked: true,
    largeBody: true,
    replies: ['proved-limit', 'gzip-rejected'],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  const hold = { ...f.main, hold: { retry_after_ms: 1250 } }
  f.routing.script.push(f.main, hold)
  const result = await f.run(true)
  expect(f.waits).toEqual([1250])
  expect(f.sends).toEqual([
    f.main.credential_id,
    f.main.credential_id,
    f.main.credential_id,
  ])
  expect(f.encodings).toEqual(['gzip', 'gzip', null])
  expect(result.stopReason).toBe('stop')
})

test('Pi rotates a 401 credential under an accepted routing hold despite a confirmed blocker', async () => {
  const f = await stickyContinueFixture({
    alternative: false,
    shortReset: false,
    pollBlocked: true,
    rotate: true,
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  const hold = { ...f.main, hold: { retry_after_ms: 1250 } }
  f.routing.script.push(f.main, hold)
  const result = await f.run(true)
  expect(f.waits).toEqual([1250])
  // The reserved send got a 401 and its rotated credential served.
  expect(f.sends).toEqual(Array(3).fill(f.main.credential_id))
  expect(f.retry.mock.calls.map((call) => call[5])).toEqual([true])
  expect(result.stopReason).toBe('stop')
})

test('Pi rotates a relayed 401 credential under an accepted routing hold', async () => {
  const f = await stickyContinueFixture({
    alternative: false,
    shortReset: false,
    pollBlocked: true,
    relay: true,
    relayReplies: [503, 401, 'success'],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(f.main, { ...f.main, hold: { retry_after_ms: 1250 } })
  const result = await f.run(true)
  expect(result.stopReason).toBe('stop')
  expect(f.waits).toEqual([1250])
  expect(f.sends).toEqual([f.main.credential_id])
  expect(f.relaySends).toEqual(Array(3).fill(f.main.credential_id))
  expect(f.relayCredentials.map(({ outcome }) => outcome)).toEqual([
    503,
    401,
    'success',
  ])
  const [, rejected, retried] = f.relayCredentials
  if (!rejected || !retried) throw new Error('Missing relay credential retry')
  expect(retried.bearer).not.toBe(rejected.bearer)
  expect(retried.version).toBeGreaterThan(rejected.version)
  expect(f.retry.mock.calls.map((call) => call[5])).toEqual([true])
})

test('Pi records a removal-class failure of the reserved send after an initial routing hold', async () => {
  const f = await stickyContinueFixture({ replies: [403] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push({ ...routingMain, hold: { retry_after_ms: 1000 } })
  expect((await f.run(true)).errorMessage).toContain('HTTP 403')
  expect(f.waits).toEqual([1000])
  expect(f.sends).toEqual([routingMain.credential_id])
  // The host's next try in the same turn no longer offers the failed login.
  expect((await f.run()).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  expect(f.sends.at(-1)).toBe(routingWork.credential_id)
})

test('Pi resumes an initial routing hold despite a confirmed blocker on the held login', async () => {
  const f = await stickyContinueFixture({
    alternative: false,
    shortReset: false,
    pollBlocked: true,
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  // The first turn's 429 confirms a blocker on the only login.
  f.routing.script.push(f.main, 'no-answer')
  expect((await f.run()).stopReason).not.toBe('stop')
  await expect(
    f.native.authorize('main', undefined, model.id, 'serve', answered(f.main)),
  ).rejects.toThrow('Pi native quota policy refused the OAuth route')
  const waited = f.waits.length
  const hold = { ...f.main, hold: { retry_after_ms: 2000 } }
  f.routing.script.push(hold)
  const result = await f.run(true, 1)
  expect(f.sends).toEqual([f.main.credential_id, f.main.credential_id])
  expect(result.stopReason).toBe('stop')
  expect(f.waits.slice(waited)).toEqual([2000])
})

for (const answer of [
  {
    name: 'unoffered login',
    choice: { account_id: 'unoffered', credential_id: 'unoffered' },
  },
  {
    name: 'hold on a different login',
    choice: { ...routingWork, hold: { retry_after_ms: 1000 } },
  },
]) {
  test(`Pi sticky-balanced routing Row A falls back locally after an unusable ${answer.name}`, async () => {
    const f = await stickyContinueFixture({ shortReset: false })
    if (!f.routing) throw new Error('Missing fixture routing')
    f.routing.script.push(routingMain, answer.choice)
    expect((await f.run()).stopReason).toBe('stop')
    expect(f.sends).toEqual([
      routingMain.credential_id,
      routingWork.credential_id,
    ])
    expect(f.routing.asks().map((ask) => ask.mode)).toEqual([
      undefined,
      'continue',
    ])
    expect(f.authorize.mock.calls.at(-1)?.[4]).toBeUndefined()
    expect(f.overrides()).toHaveLength(1)
  })
}

// Vault custody hides local API keys. Only local custody can send the paid fallback.
for (const { custody, pollBlocked, paid } of [
  { custody: 'vault', pollBlocked: true, paid: false },
  { custody: 'local', pollBlocked: false, paid: false },
  { custody: 'local', pollBlocked: true, paid: true },
]) {
  test(`Pi sticky-balanced routing Row A preserves the single-login paid fallback trace (${custody}, poll blocked: ${pollBlocked})`, async () => {
    const options = {
      alternative: false,
      shortReset: false,
      pollBlocked,
      local: custody === 'local',
    }
    const baseline = await stickyContinueFixture({ ...options, route: false })
    const previous = await baseline.run()
    baseline.stopObserving()
    const f = await stickyContinueFixture(options)
    if (!f.routing) throw new Error('Missing fixture routing')
    f.routing.script.push(f.main, 'no-answer')
    expect((await f.run()).stopReason).toBe(previous.stopReason)
    if (paid) expect(previous).toMatchObject({ stopReason: 'stop' })
    else expect(previous.stopReason).not.toBe('stop')
    expect(f.sends).toEqual(baseline.sends)
    expect(f.sends).toEqual(
      paid ? [f.main.credential_id, 'paid'] : [f.main.credential_id],
    )
    expect(f.routing.asks().map((ask) => ask.mode)).toEqual([
      undefined,
      'continue',
    ])
    expect(f.overrides()).toHaveLength(1)
  })
}

test('Pi sticky-balanced routing Row A surfaces the refusal that ends a wait and cancels the 429', async () => {
  const f = await stickyContinueFixture({ shortReset: false })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingMain, full(f), {
    refused: { code: 'account_limit_exhausted' },
  })
  const result = await f.run()
  expect(result.stopReason).toBe('error')
  // Without an HTTP status in the text Pi ends the turn instead of retrying.
  const reset = new Date(f.reset).toISOString().slice(11, 16)
  expect(result.errorMessage).toBe(
    `Every Claude account is at its usage limit. The earliest reset is ${reset} UTC (in 1 h).`,
  )
  expect(f.sends).toEqual([routingMain.credential_id])
  expect(f.routing.asks().map((ask) => ask.mode)).toEqual([
    undefined,
    'continue',
    'continue',
  ])
  expect(f.waits).toEqual([])
  expect(f.cancelled()).toBe(1)
  expect(f.overrides()).toEqual([])
})

test('Pi sticky-balanced routing Row A cancels the superseded response before sending its replacement', async () => {
  const f = await stickyContinueFixture()
  const cancellationsAtReplacement: number[] = []
  const transport = globalThis.fetch
  globalThis.fetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (
        new URL(String(input)).pathname.startsWith('/v1/messages') &&
        f.sends.length === 1
      )
        cancellationsAtReplacement.push(f.cancelled())
      return transport(input, init)
    },
    { preconnect: originalFetch.preconnect },
  )
  expect(await f.run()).toMatchObject({ stopReason: 'stop' })
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
  ])
  expect(cancellationsAtReplacement).toEqual([1])
})

test('Pi sticky-balanced routing ordinary ask still holds an offered login before any send', async () => {
  const f = await stickyContinueFixture()
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push({ ...routingWork, hold: { retry_after_ms: 1000 } })
  expect((await f.run()).stopReason).toBe('aborted')
  expect(f.sends).toEqual([])
  expect(f.waits).toEqual([1000])
  expect(f.routing.asks().map((ask) => ask.mode)).toEqual([undefined])
  expect(f.overrides()).toEqual([])
})

for (const { row, replies, fallbackOn } of [
  { row: 'B #3', replies: [429, 429, 429] },
  { row: 'C terminal 401', replies: [401, 401] },
  { row: 'D 403', replies: [403], fallbackOn: [529] },
  { row: 'E listed 529', replies: [529], fallbackOn: [529] },
]) {
  test(`Pi sticky-balanced routing removal Row ${row} sends the replacement choice`, async () => {
    const f = await stickyContinueFixture({
      replies,
      fallbackOn,
      requestOrigin: 'agent-loop',
    })
    if (!f.routing) throw new Error('Missing fixture routing')
    if (row === 'B #3') {
      for (let attempt = 1; attempt <= 2; attempt++) {
        expect((await f.run()).errorMessage).toContain('HTTP 429')
        expect(f.routing.asks()).toHaveLength(attempt)
        expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([
          routingMain,
          routingWork,
        ])
      }
    }
    expect((await f.run()).stopReason).toBe('stop')
    const asks = f.routing.asks()
    expect(asks).toHaveLength(row === 'B #3' ? 4 : 2)
    expect(asks.map((ask) => ask.step)).toEqual(Array(asks.length).fill('main'))
    expect(asks[0]?.warm_credential).toBe(routingMain.credential_id)
    expect(asks.at(-1)).toMatchObject({
      candidates: { accounts: [routingWork] },
    })
    expect(asks.at(-1)?.mode).toBeUndefined()
    expect(asks.at(-1)?.warm_credential).toBeUndefined()
    expect(asks.at(-1)?.request_id).not.toBe(asks.at(-2)?.request_id)
    expect(f.sends).toEqual([
      ...replies.map(() => routingMain.credential_id),
      routingWork.credential_id,
    ])
    expect(f.authorize.mock.calls.at(-1)?.[4]).toMatchObject(routingWork)
    expect(f.routing.log).toContainEqual({
      report: expect.objectContaining({
        outcome: 'served',
        credential_id: routingWork.credential_id,
      }),
    })
    expect(f.overrides()).toEqual([])

    expect((await f.run()).stopReason).toBe('stop')
    expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([
      routingMain,
      routingWork,
    ])
    expect(f.sends.at(-1)).toBe(routingWork.credential_id)
  })
}

test('Pi sticky-balanced routing removal returns a re-placement refusal instead of sending a local replacement', async () => {
  const f = await stickyContinueFixture({ replies: [403] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingMain, full(f), {
    refused: { code: 'account_limit_exhausted' },
  })
  expect(await f.run()).toMatchObject({
    stopReason: 'error',
    errorMessage: expect.stringContaining(
      'Shared routing has no account for this request right now.',
    ),
  })
  expect(f.routing.asks()[1]?.candidates?.accounts).toEqual([routingWork])
  expect(f.sends).toEqual([routingMain.credential_id])
  expect(f.waits).toEqual([])
})

test('Pi sticky-balanced routing removal does not send immediately on a held replacement', async () => {
  const f = await stickyContinueFixture({
    quotaFloor: true,
    spare: true,
    replies: [403],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingMain, {
    ...routingWork,
    hold: { retry_after_ms: 1000 },
  })
  expect(await f.run()).toMatchObject({ stopReason: 'stop' })
  const offered = f.routing.asks()[1]?.candidates?.accounts
  expect(offered).toHaveLength(2)
  expect(offered).toEqual(expect.arrayContaining([routingWork, routingSpare]))
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingSpare.credential_id,
  ])
  expect(f.authorize.mock.calls.at(-1)?.[4]).toBeUndefined()
  expect(f.waits).toEqual([])
})

test('Pi sticky-balanced routing removal still offers a replacement with a proved quota limit on the next host try', async () => {
  const f = await stickyContinueFixture({
    spare: true,
    shortReset: false,
    replies: [403, 'proved-limit'],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingMain, routingWork, routingSpare)
  expect(await f.run()).toMatchObject({
    stopReason: 'error',
    errorMessage: expect.stringContaining('HTTP 429'),
  })
  expect(f.routing.asks()).toHaveLength(2)
  expect(await f.run()).toMatchObject({ stopReason: 'stop' })
  const offered = f.routing.asks()[2]?.candidates?.accounts
  expect(offered).toHaveLength(2)
  expect(offered).toEqual(expect.arrayContaining([routingWork, routingSpare]))
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
    routingSpare.credential_id,
  ])
})

for (const status of [429, 401, 403]) {
  test(`Pi sticky-balanced routing removal returns a replacement's terminal ${status} to the host without another move`, async () => {
    const f = await stickyContinueFixture({
      spare: true,
      replies: status === 401 ? [403, 401, 401] : [403, status],
    })
    if (!f.routing) throw new Error('Missing fixture routing')
    f.routing.script.push(routingMain, routingWork)
    expect((await f.run()).errorMessage).toContain(`HTTP ${status}`)
    expect(f.routing.asks()).toHaveLength(2)
    expect(f.routing.asks()[1]?.candidates?.accounts).not.toContainEqual(
      routingMain,
    )
    expect(f.sends).toEqual([
      routingMain.credential_id,
      routingWork.credential_id,
      ...(status === 401 ? [routingWork.credential_id] : []),
    ])
    expect(f.authorize.mock.calls.at(-1)?.[4]).toMatchObject(routingWork)
    expect(f.waits).toEqual([])

    f.warmWork()
    expect((await f.run()).stopReason).toBe('stop')
    const retryAsk = f.routing.asks().at(-1)
    expect(f.routing.asks()).toHaveLength(3)
    expect(retryAsk?.candidates?.accounts).not.toContainEqual(routingMain)
    if (status === 429) {
      expect(retryAsk?.candidates?.accounts).toContainEqual(routingWork)
      expect(retryAsk?.warm_credential).toBe(routingWork.credential_id)
      expect(f.sends.at(-1)).toBe(routingWork.credential_id)
    } else {
      expect(retryAsk?.candidates?.accounts).toEqual([routingSpare])
      expect(retryAsk?.warm_credential).toBeUndefined()
      expect(f.sends.at(-1)).toBe(routingSpare.credential_id)
    }
  })
}

test('Pi sticky-balanced routing removal offers failed logins again on a new turn and reuses the replacement', async () => {
  const f = await stickyContinueFixture({ replies: [403, 429] })
  if (!f.routing) throw new Error('Missing fixture routing')
  expect((await f.run()).errorMessage).toContain('HTTP 429')
  expect(f.routing.asks()).toHaveLength(2)
  expect(f.routing.asks()[1]?.candidates?.accounts).toEqual([routingWork])
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([
    routingMain,
    routingWork,
  ])
  expect(f.sends.at(-1)).toBe(routingWork.credential_id)
})

test('Pi sticky-balanced routing removal does not cross sessions with the same turn timestamp', async () => {
  const f = await stickyContinueFixture({ replies: [403, 429] })
  if (!f.routing) throw new Error('Missing fixture routing')
  const first = await f.run(false, 7)
  expect(first.errorMessage).toContain('HTTP 429')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])

  const other = await f.run(
    false,
    7,
    undefined,
    undefined,
    `${f.sessionId}-other`,
  )
  expect(other.stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([
    routingMain,
    routingWork,
  ])
})

test("Pi sticky-balanced routing removal keeps a newer turn's removals when an older turn runs late", async () => {
  const f = await stickyContinueFixture({ replies: [0, 403, 429] })
  if (!f.routing) throw new Error('Missing fixture routing')
  expect((await f.run(false, 0)).stopReason).toBe('stop')
  expect((await f.run(false, 1)).errorMessage).toContain('HTTP 429')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  // A late request from the earlier turn starts and is served.
  expect((await f.run(false, 0)).stopReason).toBe('stop')
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  expect(f.sends.at(-1)).toBe(routingWork.credential_id)
})

test("Pi sticky-balanced routing removal keeps a turn's removals from a request whose user message has no timestamp", async () => {
  const f = await stickyContinueFixture({ replies: [0, 403, 429] })
  if (!f.routing) throw new Error('Missing fixture routing')
  // This request's user message has no timestamp, so it belongs to no turn.
  expect((await f.run(false, null)).stopReason).toBe('stop')
  expect((await f.run(false, 1)).errorMessage).toContain('HTTP 429')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  // A later request without a turn must not clear the turn's removals.
  expect((await f.run(false, null)).stopReason).toBe('stop')
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  expect(f.sends.at(-1)).toBe(routingWork.credential_id)
})

test("Pi sticky-balanced routing removal orders turns by their user message timestamps, so an older turn first seen late keeps off a newer turn's removals", async () => {
  const f = await stickyContinueFixture({ replies: [403, 429, 0, 0] })
  if (!f.routing) throw new Error('Missing fixture routing')
  expect((await f.run(false, 1)).errorMessage).toContain('HTTP 429')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  // The older turn's first request arrives only now. It neither sees nor
  // clears the newer turn's removals.
  expect((await f.run(false, 0)).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([
    routingMain,
    routingWork,
  ])
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  expect(f.sends.at(-1)).toBe(routingWork.credential_id)
})

test("Pi sticky-balanced routing removal keeps a turn's removals through a request with no user message in the middle of the turn", async () => {
  const f = await stickyContinueFixture({ replies: [403, 429, 0, 0] })
  if (!f.routing) throw new Error('Missing fixture routing')
  expect((await f.run(false, 1)).errorMessage).toContain('HTTP 429')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  // A request with no user message belongs to no turn: the turn's removals
  // neither leave its offers out nor end with it.
  expect((await f.run(false, 'userless')).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([
    routingMain,
    routingWork,
  ])
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  expect(f.sends.at(-1)).toBe(routingWork.credential_id)
})

test('Pi sticky-balanced routing removal lets a turn remove logins after a request with no user message removed one', async () => {
  const f = await stickyContinueFixture({ replies: [0, 403, 429, 403, 0, 0] })
  if (!f.routing) throw new Error('Missing fixture routing')
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  // In the middle of the turn, a request with no user message removes main.
  expect((await f.run(false, 'userless')).errorMessage).toContain('HTTP 429')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  // The turn still offers main, and its own 403 on main removes it.
  f.routing.script.push(routingMain)
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  expect(f.routing.asks().at(-2)?.candidates?.accounts).toEqual([
    routingMain,
    routingWork,
  ])
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  expect(f.sends.slice(-2)).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
  ])
  // The earlier userless request's removals ended with that request.
  expect((await f.run(false, 'userless')).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([
    routingMain,
    routingWork,
  ])
})

test('Pi sticky-balanced routing removal offers a login removed by a failed request with no user message again once a new turn starts', async () => {
  const f = await stickyContinueFixture({ replies: [0, 403, 429, 0, 0] })
  if (!f.routing) throw new Error('Missing fixture routing')
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  // A request with no user message removes main and never succeeds.
  expect((await f.run(false, 'userless')).errorMessage).toContain('HTTP 429')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  // A new user turn starts and is served.
  expect((await f.run(false, 2)).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([
    routingMain,
    routingWork,
  ])
  // The next request with no user message is offered main again.
  expect((await f.run(false, 'userless')).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([
    routingMain,
    routingWork,
  ])
})

for (const outcome of ['error', 'aborted'] as const) {
  test(`Pi reoffers a removed login to the next userless request after ${outcome}`, async () => {
    const f = await stickyContinueFixture({
      replies: outcome === 'aborted' ? [403] : [403, 403],
    })
    if (!f.routing) throw new Error('Missing fixture routing')
    const abort = new AbortController()
    f.routing.script.push(routingMain, async () => {
      if (outcome === 'aborted') abort.abort()
      return routingWork
    })
    expect((await f.run(false, 'userless', undefined, abort)).stopReason).toBe(
      outcome,
    )
    expect(f.routing.asks().map((ask) => ask.candidates?.accounts)).toEqual([
      [routingMain, routingWork],
      [routingWork],
    ])
    f.routing.script.push(routingMain)
    expect((await f.run(false, 'userless')).stopReason).toBe('stop')
    expect(f.routing.asks()[2]?.candidates?.accounts).toEqual([
      routingMain,
      routingWork,
    ])
    expect(f.sends.at(-1)).toBe(routingMain.credential_id)
  })
}

// Hold the next model send until `release`; `reached` resolves when it arrives.
function holdModelSend(when: () => boolean) {
  const reached = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const transport = globalThis.fetch
  let held = false
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input))
      if (!held && url.pathname.startsWith('/v1/messages') && when()) {
        held = true
        reached.resolve()
        await release.promise
      }
      return transport(input, init)
    },
    { preconnect: originalFetch.preconnect },
  )
  return { reached: reached.promise, release: () => release.resolve() }
}

test("Pi sticky-balanced routing removal ignores an older turn's late replacement failure", async () => {
  const f = await stickyContinueFixture({ replies: [403, 403, 429, 403] })
  if (!f.routing) throw new Error('Missing fixture routing')
  // The older turn's replacement send to the work login is held until the
  // newer turn has removed main.
  const replacement = holdModelSend(() => f.sends.length === 1)
  f.routing.script.push(routingMain, routingWork, routingMain, routingWork)
  const older = f.run(false, 0)
  await replacement.reached
  expect((await f.run(false, 1)).errorMessage).toContain('HTTP 429')
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingMain.credential_id,
    routingWork.credential_id,
  ])
  replacement.release()
  expect((await older).errorMessage).toContain('HTTP 403')
  expect(f.sends.at(-1)).toBe(routingWork.credential_id)
  expect((await f.run(false, 1)).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  expect(f.sends.at(-1)).toBe(routingWork.credential_id)
})

test('Pi records no billing row for a send vetoed by a login another request removed while its billing was prepared', async () => {
  const f = await stickyContinueFixture({ replies: [403, 429] })
  if (!f.routing) throw new Error('Missing fixture routing')
  // The first request is held after its login passed authorization, while
  // its physical send prepares the billing input.
  const billingPrepared = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const strip = core.withoutFallbackCredit
  let held = false
  const stripSpy = spyOn(core, 'withoutFallbackCredit').mockImplementation(
    async (body) => {
      if (!held) {
        held = true
        billingPrepared.resolve()
        await release.promise
      }
      return strip(body)
    },
  )
  deferCleanup(() => stripSpy.mockRestore())
  f.routing.script.push(routingMain, routingMain, routingWork)
  const vetoed = f.run()
  await billingPrepared.promise
  // Another request of the same turn gets a 403 on main and removes it.
  expect((await f.run()).errorMessage).toContain('HTTP 429')
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
  ])
  release.resolve()
  await vetoed
  await Bun.sleep(10)
  // The vetoed request never fetched main, so it has no billing row.
  expect(
    f.sends.filter((login) => login === routingMain.credential_id),
  ).toHaveLength(1)
  const rows = f.routing.log.flatMap((entry) =>
    'report' in entry && entry.report.kind === 'billing' ? [entry.report] : [],
  )
  expect(rows.filter((row) => row.status === 403)).toHaveLength(1)
  expect(rows.filter((row) => row.status === undefined)).toEqual([])
})

test('Pi never posts a relay send vetoed by another request during billing preparation', async () => {
  const f = await stickyContinueFixture({
    relay: true,
    relayReplies: [403, 429, 'success'],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  const prepared = lifetimes.gate()
  const release = lifetimes.gate()
  const strip = core.withoutFallbackCredit
  let held = false
  const stripSpy = spyOn(core, 'withoutFallbackCredit').mockImplementation(
    async (body) => {
      if (!held) {
        held = true
        prepared.open()
        await release.wait
      }
      return strip(body)
    },
  )
  deferCleanup(() => stripSpy.mockRestore())
  f.routing.script.push(routingMain, routingMain, routingWork)
  const abort = new AbortController()
  const vetoed = f.run(false, 0, undefined, abort)
  lifetimes.trackDetached(vetoed)
  try {
    expect(
      await Promise.race([
        prepared.wait.then(() => 'prepared'),
        vetoed.then(() => 'settled'),
      ]),
    ).toBe('prepared')
    const other = await f.run()
    expect(other.errorMessage).toContain('HTTP 429')
    expect(f.relaySends).toEqual([
      routingMain.credential_id,
      routingWork.credential_id,
    ])
    release.open()
    expect((await vetoed).errorMessage).toContain(
      'The selected OAuth login was removed for this turn.',
    )
    expect(
      f.relaySends.filter((login) => login === routingMain.credential_id),
    ).toHaveLength(1)
    expect(f.sends).toEqual([])
  } finally {
    abort.abort()
    prepared.open()
    release.open()
    await vetoed
  }
})

test('Pi continue names the polled five-hour window, not an expired weekly poll reading', async () => {
  // The 429 names no window, so the usage poll supplies both readings.
  const f = await stickyContinueFixture({
    pollBlocked: true,
    expiredWeeklyPoll: true,
    replies: [429],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  await f.run()
  const continued = f.routing.asks().find((ask) => ask.mode === 'continue')
  expect(continued?.exhausted).toMatchObject({
    credential_id: routingMain.credential_id,
    limit_window: 'five_hour',
    resets_at_ms: f.reset,
  })
})

test('Pi sticky-balanced routing removal discards cached advice for a login removed while waiting', async () => {
  const f = await stickyContinueFixture({ replies: [403, 429] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(
    { ...routingMain, hold: { retry_after_ms: 1000 } },
    routingMain,
    routingWork,
  )
  const concurrentResults: AssistantMessage[] = []
  const held = await f.run(true, 0, async () => {
    concurrentResults.push(await f.run())
  })
  expect(concurrentResults[0]?.errorMessage).toContain('HTTP 429')
  expect(held.stopReason).toBe('stop')
  expect(f.waits).toEqual([1000])
  expect(f.routing.asks()).toHaveLength(3)
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
    routingWork.credential_id,
  ])
  expect(f.authorize.mock.calls.at(-1)?.[4]).toBeUndefined()
})

test('Pi sticky-balanced routing removal does not remove a replacement whose 401 rotation serves', async () => {
  const f = await stickyContinueFixture({ replies: [403, 401] })
  if (!f.routing) throw new Error('Missing fixture routing')
  expect((await f.run()).stopReason).toBe('stop')
  expect(f.routing.asks()).toHaveLength(2)
  expect(f.retry.mock.calls.map((call) => call[4])).toEqual([
    expect.objectContaining(routingWork),
  ])
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
    routingWork.credential_id,
  ])
  expect((await f.run()).stopReason).toBe('stop')
  expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([
    routingMain,
    routingWork,
  ])
  expect(f.sends.at(-1)).toBe(routingWork.credential_id)
})

test('Pi sticky-balanced routing does not remove a replacement after a relay-only 403', async () => {
  const f = await stickyContinueFixture({
    relay: true,
    replies: [403],
    relayReply: (post) =>
      post === 2
        ? Response.json(
            {
              type: 'error',
              error: { type: 'api_error', message: 'Relay refused the post' },
            },
            { status: 403 },
          )
        : undefined,
  })
  expect((await f.run()).errorMessage).toContain('HTTP 403')
  expect(f.relayPosts()).toBe(2)
  expect(f.sends).toEqual([routingMain.credential_id])

  expect((await f.run()).stopReason).toBe('stop')
  expect(f.routing?.asks().at(-1)?.candidates?.accounts).toEqual([routingWork])
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
  ])
})

test('Pi sticky-balanced routing does not remove a login after an unproved relay source resend', async () => {
  let relayedSourceFailed = false
  const frames = (events: Array<{ type: string; [key: string]: unknown }>) =>
    new Response(
      events
        .map(
          (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join(''),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  const f = await stickyContinueFixture({
    alternative: false,
    relay: true,
    requestOrigin: 'agent-loop',
    expiredWeeklyPoll: () => relayedSourceFailed,
    modelReply: (send) =>
      send === 1
        ? frames([
            {
              type: 'message_start',
              message: {
                id: 'msg_fixture_refused',
                model: model.id,
                usage: { input_tokens: 20 },
              },
            },
            {
              type: 'message_delta',
              delta: {
                stop_reason: 'refusal',
                stop_details: {
                  type: 'refusal',
                  category: 'cyber',
                  fallback_credit_token: 'fixture-credit',
                },
              },
            },
            { type: 'message_stop' },
          ])
        : undefined,
    relayReply: (post) => {
      if (post === 2)
        return Response.json(
          {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'Relay rejected target',
            },
          },
          { status: 400 },
        )
      if (post === 3) {
        relayedSourceFailed = true
        return frames([
          {
            type: 'error',
            error: { type: 'rate_limit_error', message: 'Relay source limit' },
          },
        ])
      }
      return undefined
    },
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingMain, routingMain, 'no-answer')
  const runtime = await f.native.service()
  f.authorize.mockImplementationOnce(async (...args) => {
    // Let the admission poll save before model authorization gets a newer
    // fixture receipt. Without saved quota, the next turn may skip the fallback.
    await runtime.quotaObservations.drain()
    return PiNativeRuntime.prototype.authorize.call(f.native, ...args)
  })
  deferCleanup(() => {
    endPiPrimaryTurn(f.path, f.sessionId, true)
    forgetPiMessageThread(f.sessionId)
  })
  beginPiPrimaryTurn(f.path, f.sessionId)
  await f.run()
  expect(f.sends[0]).toBe(routingMain.credential_id)
  endPiPrimaryTurn(f.path, f.sessionId)

  beginPiPrimaryTurn(f.path, f.sessionId)
  expect((await f.run()).stopReason).toBe('error')
  expect(f.relayPosts()).toBe(3)
  expect(relayedSourceFailed).toBe(true)
  expect(
    f.authorize.mock.calls.some((call) => call[2] === 'claude-opus-4-8'),
  ).toBe(true)
  expect(f.routing.asks().map((ask) => ask.candidates?.accounts)).toEqual([
    [routingMain],
    [routingMain],
    [routingMain],
  ])
})

test('Pi sticky-balanced routing removal offers and sends a login below the local quota floor', async () => {
  const f = await stickyContinueFixture({ quotaFloor: true, replies: [403] })
  if (!f.routing) throw new Error('Missing fixture routing')
  expect((await f.run()).stopReason).toBe('stop')
  expect(f.routing.asks()).toHaveLength(2)
  expect(f.routing.asks()[1]?.candidates?.accounts).toEqual([routingWork])
  expect(f.authorize.mock.calls.at(-1)?.[4]).toMatchObject(routingWork)
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
  ])
})

for (const quotaPoll of ['saved', 'superseded'] as const) {
  test(`Pi sticky-balanced routing removal overrides without asking when no offer remains (quota poll ${quotaPoll})`, async () => {
    const f = await stickyContinueFixture({
      alternative: false,
      replies: [403, 'proved-limit'],
      shortReset: false,
      supersedeQuotaPoll: quotaPoll === 'superseded',
    })
    if (!f.routing) throw new Error('Missing fixture routing')
    const runtime = await f.native.service()
    if (quotaPoll === 'saved')
      f.authorize.mockImplementation(async (...args) => {
        // Save the poll before model authorization acquires a newer receipt.
        await runtime.quotaObservations.drain()
        return PiNativeRuntime.prototype.authorize.call(f.native, ...args)
      })

    expect((await f.run()).errorMessage).toContain('HTTP 403')
    expect(f.routing.asks()).toHaveLength(1)
    expect(f.overrides()).toHaveLength(1)
    expect(f.sends).toEqual([routingMain.credential_id])
    const main = (await runtime.read(model.id)).accounts.find(
      (account) => account.id === 'main',
    )
    // A newer version of the same login doesn't end the reading.
    expect(main?.quota?.five_hour?.remainingPercent).toBe(100)

    const hostRetry = await f.run()
    expect(hostRetry.stopReason).toBe('error')
    expect(f.routing.asks()).toHaveLength(1)
    expect(f.sends).toEqual([routingMain.credential_id])
    expect(hostRetry.errorMessage).toBe(
      'No vault account can serve this request. Open /claude to see why.',
    )
  })
}

for (const mode of ['sticky-balanced', 'main-first'] as const) {
  test(`Pi host retry never sends on either login removed for a configured 503 (${mode})`, async () => {
    const f = await stickyContinueFixture({
      mode,
      replies: [503, 503],
      fallbackOn: [503],
    })
    if (!f.routing) throw new Error('Missing fixture routing')
    f.routing.script.push(routingMain, routingWork)
    expect((await f.run()).errorMessage).toContain('HTTP 503')
    expect(f.routing.asks()[1]?.candidates?.accounts).toEqual([routingWork])
    f.warmWork()

    const hostRetry = await f.run()
    expect(f.sends).toEqual([
      routingMain.credential_id,
      routingWork.credential_id,
    ])
    expect(f.routing.asks()).toHaveLength(2)
    expect(hostRetry.stopReason).toBe('error')
    expect(hostRetry.errorMessage).toBe(
      'No vault account can serve this request. Open /claude to see why.',
    )

    expect((await f.run(false, 1)).stopReason).toBe('stop')
    expect(f.routing.asks().at(-1)?.candidates?.accounts).toEqual([
      routingMain,
      routingWork,
    ])
  })
}

async function removeOnlyVaultLogin() {
  const f = await stickyContinueFixture({
    alternative: false,
    mode: 'main-first',
    replies: [403],
  })
  expect((await f.run()).errorMessage).toContain('HTTP 403')
  expect(f.routing?.asks()).toHaveLength(1)
  return f
}

async function publishVaultRemovalFloor(
  native: PiNativeRuntime,
  routeId: string,
  accountIdentity: string,
  resetAt?: number,
) {
  const runtime = await native.service()
  await runtime.quotaObservations.drain()
  const receipt = await runtime.authorizeVault(routeId)
  const checkedAt = Date.now()
  expect(
    await runtime.vault.publish(receipt, {
      quota: {
        accountIdentity,
        checkedAt,
        source: 'poll',
        five_hour:
          resetAt === undefined
            ? { remainingPercent: 10, usedPercent: 90, checkedAt }
            : {
                remainingPercent: 0,
                usedPercent: 100,
                checkedAt,
                resetsAt: new Date(resetAt).toISOString(),
              },
        seven_day: { remainingPercent: 100, usedPercent: 0, checkedAt },
      },
    }),
  ).toBe(true)
}

const vaultRemovalMessage =
  'No vault account can serve this request. Open /claude to see why.'

test('Pi vault quota refusal in main-first ignores the quota floor of a login removed this turn', async () => {
  const f = await removeOnlyVaultLogin()
  await publishVaultRemovalFloor(f.native, 'main', routingMain.account_id)

  expect((await f.run()).errorMessage).toBe(vaultRemovalMessage)
  expect(f.routing?.asks()).toHaveLength(1)
  expect(f.sends).toEqual([routingMain.credential_id])
})

test('Pi vault quota refusal still names a provider reset on a removed login', async () => {
  const f = await removeOnlyVaultLogin()
  f.advance(1_000)
  await publishVaultRemovalFloor(
    f.native,
    'main',
    routingMain.account_id,
    Date.now() + 3_600_000,
  )
  expect((await f.run()).errorMessage).toMatch(/reset.*\d\d:\d\d UTC/is)
  expect(f.routing?.asks()).toHaveLength(1)
  expect(f.sends).toEqual([routingMain.credential_id])
})

function prepareVaultRefusalView(
  native: PiNativeRuntime,
  beforeRead: (view: PiNativeRuntime['view']) => Promise<void>,
) {
  const view = native.view.bind(native)
  let refusalView: Awaited<ReturnType<typeof view>> | undefined
  const spy = spyOn(native, 'view').mockImplementation(
    async (signal, modelId) => {
      if (!signal || modelId !== model.id || refusalView)
        return view(signal, modelId)
      await beforeRead(view)
      refusalView = await view(signal, modelId)
      return refusalView
    },
  )
  deferCleanup(() => spy.mockRestore())
  return () => refusalView
}

test('Pi vault quota refusal keeps sign-in precedence for a removed login', async () => {
  const f = await removeOnlyVaultLogin()
  const finalView = prepareVaultRefusalView(f.native, async (view) => {
    await f.addWorkAndRequireMainSignIn()
    const work = (await view()).accounts.find(
      (account) => account.credentialId === routingWork.credential_id,
    )
    if (work)
      await publishVaultRemovalFloor(f.native, work.id, routingWork.account_id)
  })

  expect((await f.run()).errorMessage).toBe(
    'No vault account can serve this request. Open /claude to see which account needs signing in again.',
  )
  expect(finalView()?.accounts).toContainEqual(
    expect.objectContaining({
      accountIdentity: routingMain.account_id,
      credentialId: routingMain.credential_id,
      enabled: true,
      state: 'needs_reauth',
    }),
  )
  expect(
    finalView()?.accounts.find(
      (account) => account.credentialId === routingWork.credential_id,
    )?.quota?.five_hour?.remainingPercent,
  ).toBe(10)
  expect(f.routing?.asks()).toHaveLength(1)
  expect(f.sends).toEqual([routingMain.credential_id])
})

test('Pi vault quota refusal evaluates the new login when a removed route is rebound', async () => {
  const f = await removeOnlyVaultLogin()
  const replacement = fixtureAccountIdentity('refusal-rebound-main')
  const finalView = prepareVaultRefusalView(f.native, async () => {
    await f.rebindMain(replacement)
    await publishVaultRemovalFloor(f.native, 'main', replacement)
  })

  expect((await f.run()).errorMessage).toContain(
    'No vault account currently satisfies quota policy: quota floor.',
  )
  expect(
    finalView()?.accounts.find((account) => account.id === 'main'),
  ).toMatchObject({
    accountIdentity: replacement,
    quota: { five_hour: { remainingPercent: 10 } },
  })
  expect(f.routing?.asks()).toHaveLength(1)
  expect(f.sends).toEqual([routingMain.credential_id])
})

test('Pi refuses a send when its OAuth login is removed during authorization', async () => {
  const f = await stickyContinueFixture({
    replies: [503, 503],
    fallbackOn: [503],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingMain, routingMain, routingWork)
  const authorized = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  f.authorize.mockImplementationOnce(async (...args) => {
    const attempt = await PiNativeRuntime.prototype.authorize.call(
      f.native,
      ...args,
    )
    authorized.resolve()
    await proceed.promise
    return attempt
  })

  const pending = f.run()
  try {
    expect(await Promise.race([authorized.promise, pending])).toBeUndefined()
    expect(f.sends).toEqual([])
    expect((await f.run()).errorMessage).toContain('HTTP 503')
    expect(f.sends).toEqual([
      routingMain.credential_id,
      routingWork.credential_id,
    ])
  } finally {
    proceed.resolve()
  }
  expect(await pending).toMatchObject({ stopReason: 'error' })
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
  ])
})

test('Pi sticky-balanced routing removal keeps an unlisted 529 on its original path', async () => {
  const f = await stickyContinueFixture({ replies: [529] })
  if (!f.routing) throw new Error('Missing fixture routing')
  expect((await f.run()).errorMessage).toContain('HTTP 529')
  expect(f.routing.asks()).toHaveLength(1)
  expect(f.overrides()).toEqual([])
  expect(f.sends).toEqual([routingMain.credential_id])
})

test('Pi main-first routing removal skips in-stream asks without an initial answer and continues with a later answer', async () => {
  const f = await stickyContinueFixture({
    mode: 'main-first',
    replies: [403, 403, 'proved-limit'],
  })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push('no-answer', routingMain)
  expect((await f.run()).errorMessage).toContain('HTTP 403')
  expect(f.routing.asks()).toHaveLength(1)
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
  ])
  expect(f.authorize.mock.calls.every((call) => call[4] === undefined)).toBe(
    true,
  )
  expect((await f.run()).stopReason).toBe('stop')
  expect(f.routing.asks().map((ask) => ask.mode)).toEqual([
    undefined,
    undefined,
    'continue',
  ])
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingWork.credential_id,
    routingMain.credential_id,
    routingWork.credential_id,
  ])
  expect(f.authorize.mock.calls.at(-1)?.[4]).toMatchObject(routingWork)
})

test('Pi sticky-balanced routing removal leaves the local chooser and send trace unchanged without an accessor', async () => {
  const f = await stickyContinueFixture({ route: false, replies: [401, 401] })
  if (!f.workId) throw new Error('Missing fixture work login')
  const resolve = spyOn(StickySessionRouter.prototype, 'resolve')
  deferCleanup(() => resolve.mockRestore())
  expect((await f.run()).stopReason).toBe('stop')
  expect(
    resolve.mock.calls.map(([input]) => ({
      candidates: input.candidates.map((candidate) => candidate.accountId),
      retain: [...(input.retainAccountIds ?? [])],
      excluded: [...(input.excludeAccountIds ?? [])],
      routingAccount: input.routingAccountId,
      preferWarm: input.preferWarmRetryAccount,
    })),
  ).toEqual([
    {
      candidates: ['main', f.workId],
      retain: ['main', f.workId],
      excluded: [],
      routingAccount: undefined,
      preferWarm: undefined,
    },
    {
      candidates: ['main', f.workId],
      retain: ['main', f.workId],
      excluded: ['main'],
      routingAccount: undefined,
      preferWarm: true,
    },
  ])
  expect(f.sends).toEqual([
    routingMain.credential_id,
    routingMain.credential_id,
    routingWork.credential_id,
  ])
  expect(f.retry.mock.calls.map((call) => call[4])).toEqual([undefined])
  expect(f.authorize.mock.calls.every((call) => call[4] === undefined)).toBe(
    true,
  )
  expect(f.overrides().map((entry) => entry.payload?.reason)).toEqual([
    'no valid answer within routing deadline',
  ])
})

test('Pi sticky-balanced routing removal retries a newly bound main login when routing gives no answer', async () => {
  const f = await stickyContinueFixture({ alternative: false, replies: [403] })
  if (!f.routing) throw new Error('Missing fixture routing')
  const rebound = { ...routingMain, account_id: routingWork.account_id }
  f.routing.script.push(routingMain, 'no-answer')
  const transport = globalThis.fetch
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await transport(input, init)
      if (response.status === 403) await f.rebindMain(rebound.account_id)
      return response
    },
    { preconnect: originalFetch.preconnect },
  )

  const result = await f.run()
  expect(f.routing.asks().map((ask) => ask.candidates?.accounts)).toEqual([
    [routingMain],
    [rebound],
  ])
  expect(result).toMatchObject({ stopReason: 'stop' })
  expect(f.sends).toEqual([routingMain.credential_id, rebound.credential_id])
})

for (const [name, scenario] of [
  ['honors routing advice for a newly bound main login', 'routed'],
  ['does not retry a newly bound main login below the quota floor', 'low'],
  ['does not send again when the newly bound main login refuses', 'refused'],
] as const) {
  test(`Pi sticky-balanced routing removal ${name}`, async () => {
    const f = await stickyContinueFixture({
      alternative: false,
      reboundScenario: scenario,
      replies: scenario === 'refused' ? [403, 403] : [403],
    })
    if (!f.routing) throw new Error('Missing fixture routing')
    const rebound = { ...routingMain, account_id: routingWork.account_id }
    f.routing.script.push(
      routingMain,
      scenario === 'routed' ? rebound : 'no-answer',
    )
    const result = await f.run()

    expect(f.routing.asks().map((ask) => ask.candidates?.accounts)).toEqual([
      [routingMain],
      [rebound],
    ])
    // The bearer checks below can't see a paid key sent alongside the right
    // bearer; the transport's payer record can.
    expect(f.sends).toEqual(
      scenario === 'low'
        ? [routingMain.credential_id]
        : [routingMain.credential_id, rebound.credential_id],
    )
    const accountForBearer = (bearer: string) => f.issuedBearers.get(bearer)
    expect(f.modelBearers.map(accountForBearer)).toEqual(
      scenario === 'low'
        ? [routingMain.account_id]
        : [routingMain.account_id, rebound.account_id],
    )
    expect([...new Set(f.quotaBearers.initial.map(accountForBearer))]).toEqual([
      routingMain.account_id,
    ])
    expect([...new Set(f.quotaBearers.rebound.map(accountForBearer))]).toEqual([
      rebound.account_id,
    ])
    if (scenario === 'low' || scenario === 'refused') {
      expect(result.stopReason).toBe('error')
      expect(result.errorMessage).toContain('HTTP 403')
      expect(result.errorMessage).toContain(
        scenario === 'low' ? initialMainRefusal : reboundMainRefusal,
      )
      expect(result.errorMessage).not.toContain(
        scenario === 'low' ? reboundMainRefusal : initialMainRefusal,
      )
    } else {
      expect(result.stopReason).toBe('stop')
    }
    if (scenario === 'routed')
      expect(f.authorize.mock.calls.at(-1)?.[4]).toMatchObject(rebound)
  })
}

test('Pi sticky-balanced routing removal does not retry the same failed main login', async () => {
  const f = await stickyContinueFixture({ alternative: false, replies: [403] })
  if (!f.routing) throw new Error('Missing fixture routing')
  f.routing.script.push(routingMain, 'no-answer')

  const result = await f.run()
  expect(result.stopReason).toBe('error')
  expect(result.errorMessage).toContain('HTTP 403')
  expect(f.routing.asks().map((ask) => ask.candidates?.accounts)).toEqual([
    [routingMain],
  ])
  expect(f.sends).toEqual([routingMain.credential_id])
})

for (const outcome of [
  'resume',
  'superseded-resume',
  'abort',
  'identity-change',
  'still-blocked',
  'sign-in-refused',
  'corrupt-refused',
  'local-sign-in-refused',
  'pool-resume',
  'pool-sign-in-refused',
  'pool-login-cold',
  'pool-abort',
] as const) {
  test(`Pi plugin wait ${outcome} rechecks admission, identity and working UI without host retry`, async () => {
    const f = await fixture('sticky-balanced')
    const runtime = await f.native.service()
    await runtime.updateSettings((settings) => ({
      ...settings,
      routing: { mode: 'sticky-balanced', maxSameAccountWait: '15' },
      quota: {
        enabled: true,
        minimumRemaining: { five_hour: 1, seven_day: 1 },
      },
      claudeCache: { enabled: true, mode: 'explicit' },
    }))
    const sessionId = `pi-wait-${outcome}`
    sessionCacheActivity.record(sessionId, 'main', 3_600_000)
    deferCleanup(() => sessionCacheActivity.forget(sessionId))
    const pool = outcome.startsWith('pool-')
    if (pool) {
      const receipt = await runtime.authorizeVault('main')
      const checkedAt = Date.now()
      await runtime.vault.publish(receipt, {
        quota: {
          accountIdentity: fixtureAccountIdentity('main'),
          checkedAt,
          five_hour: {
            remainingPercent: 0,
            usedPercent: 100,
            checkedAt,
            resetsAt: new Date(checkedAt + 120_000).toISOString(),
          },
          seven_day: {
            remainingPercent: 90,
            usedPercent: 10,
            checkedAt,
            resetsAt: new Date(checkedAt + 3_600_000).toISOString(),
          },
        },
      })
    }
    let healthy = !pool
    let sends = 0
    let rejectResumeQuota = false
    let pauseResumeQuotaRetry = false
    const quotaBearers: Array<string | null> = []
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = input instanceof Request ? input.url : input.toString()
      if (url.includes('/api/oauth/usage')) {
        quotaBearers.push(
          new Headers(
            init?.headers ??
              (input instanceof Request ? input.headers : undefined),
          ).get('authorization'),
        )
        if (rejectResumeQuota) {
          rejectResumeQuota = false
          pauseResumeQuotaRetry = true
          return new Response('{}', { status: 401 })
        }
        return Response.json({
          five_hour: {
            utilization: healthy ? 0 : 100,
            resets_at: new Date(Date.now() + 120_000).toISOString(),
          },
          seven_day: {
            utilization: 0,
            resets_at: new Date(Date.now() + 3_600_000).toISOString(),
          },
        })
      }
      if (url.includes('/v1/messages')) {
        sends++
        if (sends === 1 && !pool) {
          healthy = false
          return new Response('{}', {
            status: 429,
            headers: {
              'anthropic-ratelimit-unified-5h-status': 'rejected',
              'anthropic-ratelimit-unified-5h-reset': String(
                Math.floor(Date.now() / 1000) + 120,
              ),
            },
          })
        }
        return success()
      }
      throw new Error('Unexpected network request')
    }) as typeof fetch
    const scheduled = Promise.withResolvers<void>()
    let timer: (() => void) | undefined
    let wakeAt = 0
    const messages: (string | undefined)[] = []
    const hooks = new Map<
      string,
      (event: unknown, ctx: unknown) => Promise<void>
    >()
    let provider: Provider | undefined
    const pi = {
      registerCommand() {},
      on: (
        event: string,
        handler: (event: unknown, ctx: unknown) => Promise<void>,
      ) => hooks.set(event, handler),
      registerProvider: (value: Provider) => {
        provider = value
      },
    } as unknown as ExtensionAPI
    await cortexKitPiAnthropicAuth(pi, {
      connectScoped: f.connect,
      quotaWait: {
        setTimeout: ((callback: () => void, delay: number) => {
          timer = callback
          wakeAt = Date.now() + delay
          scheduled.resolve()
          return 1
        }) as unknown as typeof setTimeout,
        clearTimeout: (() => {
          timer = undefined
        }) as unknown as typeof clearTimeout,
      },
    })
    await hooks.get('turn_start')?.(
      {},
      {
        hasUI: true,
        model,
        sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
        ui: { setWorkingMessage: (message?: string) => messages.push(message) },
      },
    )
    if (!provider?.streamSimple) throw new Error('Missing provider stream')
    const abort = new AbortController()
    const stream = provider.streamSimple(model, normalizeContext(context), {
      sessionId,
      signal: abort.signal,
    })
    const drained = (async () => {
      for await (const _event of stream) {
        /* Consume the provider stream. */
      }
    })()
    await scheduled.promise
    expect(sends).toBe(pool ? 0 : 1)
    expect(messages[0]).toMatch(
      /^Checking account availability in \d+ min \(reset at \d\d:\d\d UTC\) · Esc to cancel$/,
    )
    if (outcome.endsWith('abort')) abort.abort()
    else {
      healthy = outcome !== 'still-blocked'
      if (outcome === 'identity-change') {
        f.rows[0] = row('oauth:anthropic', 'changed-account')
        await runtime.vault.refresh()
      }
      if (outcome === 'sign-in-refused' || outcome === 'corrupt-refused') {
        f.client.getScoped = async () => {
          throw outcome === 'corrupt-refused'
            ? new ClaustrumCredentialError('corrupt', 'permanent', 'gone')
            : new ClaustrumCredentialError(
                'needs_reauth',
                'auth_required',
                'reauth',
              )
        }
      }
      if (outcome === 'local-sign-in-refused') {
        const authorize = spyOn(f.native, 'authorize').mockRejectedValueOnce(
          new piNative.PiLocalSignInRequired('main'),
        )
        deferCleanup(() => authorize.mockRestore())
      }
      if (outcome === 'pool-sign-in-refused') {
        f.rows[0] = { ...f.rows[0]!, state: 'needs_reauth' }
        await runtime.vault.refresh()
      }
      if (outcome === 'pool-login-cold') {
        f.rows[0] = { ...f.rows[0]!, state: 'cold' }
        await runtime.vault.refresh()
      }
      if (outcome === 'superseded-resume') {
        // Fire the timer at its deadline. The expired refusal must not mask
        // whether the resumed quota check honors a superseded receipt.
        const realNow = Date.now
        const clock = spyOn(Date, 'now').mockImplementation(() =>
          Math.max(realNow(), wakeAt),
        )
        deferCleanup(() => clock.mockRestore())
        await expect(
          f.native.authorize('main', undefined, model.id),
        ).resolves.toMatchObject({
          accountIdentity: fixtureAccountIdentity('main'),
        })
        const retryIssued = Promise.withResolvers<{
          bearer: string
          version: number
        }>()
        const resumeRetry = lifetimes.gate()
        const get = f.client.getScoped
        f.client.getScoped = async (input) => {
          const receipt = await get(input)
          if (pauseResumeQuotaRetry) {
            pauseResumeQuotaRetry = false
            retryIssued.resolve({
              bearer: `Bearer ${receipt.material}`,
              version: receipt.recordVersion,
            })
            await resumeRetry.wait
          }
          return receipt
        }
        rejectResumeQuota = true
        timer?.()
        const retry = await Promise.race([
          retryIssued.promise,
          drained.then(() => {
            throw new Error('Pi did not reauthorize the resumed quota read')
          }),
        ])
        try {
          const newer = await runtime.authorizeVault('main')
          expect(newer.recordVersion).toBeGreaterThan(retry.version)
        } finally {
          resumeRetry.open()
        }
        await drained
        expect(quotaBearers).not.toContain(retry.bearer)
      } else timer?.()
    }
    await drained
    const result = await stream.result()
    expect(result.stopReason).toBe(
      outcome.endsWith('resume')
        ? 'stop'
        : outcome.endsWith('abort')
          ? 'aborted'
          : 'error',
    )
    expect(sends).toBe(
      outcome.endsWith('resume') ? (pool ? 1 : 2) : pool ? 0 : 1,
    )
    expect(messages.at(-1)).toBeUndefined()
    expect(isRetryableAssistantError(result)).toBe(false)
    if (outcome === 'sign-in-refused' || outcome === 'local-sign-in-refused')
      expect(result.errorMessage).toBe('This Claude login needs a new sign-in.')
    if (outcome === 'corrupt-refused')
      expect(result.errorMessage).toBe('Native custody refused: not-active')
    if (outcome === 'pool-sign-in-refused')
      expect(result.errorMessage).toMatch(/signing in again|new sign-in/i)
    if (outcome === 'pool-login-cold')
      expect(result.errorMessage).toContain('The earliest reset is')
  })
}

test('Pi shutdown joins a session start that still waits for its claim', async () => {
  const f = await fixture()
  const sessionId = 'pi-slow-session-start'
  const waiting = lifetimes.gate()
  const slowDisk = lifetimes.gate()
  const acquire = CacheKeepClaim.prototype.acquire
  const claims = spyOn(CacheKeepClaim.prototype, 'acquire').mockImplementation(
    async function (this: CacheKeepClaim, ...args) {
      waiting.open()
      await slowDisk.wait
      return acquire.apply(this, args)
    },
  )
  deferCleanup(() => claims.mockRestore())
  const hooks = new Map<
    string,
    (event: unknown, ctx: unknown) => Promise<void>
  >()
  await cortexKitPiAnthropicAuth(
    {
      registerCommand() {},
      registerProvider() {},
      on: (
        event: string,
        handler: (event: unknown, ctx: unknown) => Promise<void>,
      ) => hooks.set(event, handler),
    } as unknown as ExtensionAPI,
    { connectScoped: f.connect },
  )
  const ctx = { sessionManager: { getSessionId: () => sessionId } }
  await hooks.get('session_start')?.({}, ctx)
  // Joins the start that the hook left running in the background.
  const started = startPiCacheKeepSession(f.path, sessionId)
  await waiting.wait
  const shutdown = hooks.get('session_shutdown')?.({}, ctx)
  await new Promise((resolve) => setTimeout(resolve, 0))
  slowDisk.open()
  await shutdown
  await started
  const opened = spyOn(piNative, 'getPiNativeRuntime').mock.results
  expect(opened.length).toBeGreaterThan(1)
  expect(opened.every(({ value }) => value === f.native)).toBe(true)
})

test('Pi close drains an in-flight stale roster lock eviction', async () => {
  const f = await fixture()
  const lock = `${nativeVaultPaths(await resolveNativePoolPaths(f.path)).roster}.claustrum-roster.lock`
  await writeFile(lock, JSON.stringify({ ownerId: 'expired', expiresAt: 0 }))
  const entered = lifetimes.gate()
  const release = lifetimes.gate()
  const markerWrite = lifetimes.gate()
  const read = fs.readFile
  const open = fs.open
  let closeReturned = false
  let markerAfterClose: string | undefined
  const reads = spyOn(fs, 'readFile').mockImplementation((async (
    ...args: Parameters<typeof read>
  ) => {
    if (String(args[0]) === lock) {
      entered.open()
      await release.wait
    }
    return read(...args)
  }) as typeof read)
  const writes = spyOn(fs, 'open').mockImplementation(async (...args) => {
    if (String(args[0]) === `${lock}.evicting/owner.json`) {
      if (closeReturned) markerAfterClose = String(args[0])
      markerWrite.open()
      throw Object.assign(new Error('probe ends after marker create attempt'), {
        code: 'EPERM',
      })
    }
    return open(...args)
  })
  deferCleanup(() => reads.mockRestore())
  deferCleanup(() => writes.mockRestore())
  const polled = newFixtureRuntime(f.path, {
    connect: f.connect,
    vaultPoll: { intervalMs: 20 },
  })
  deferCleanup(() => polled.close())
  await polled.service()
  await entered.wait
  const closing = (async () => {
    await polled.close()
    await closePiNativeRuntime(f.path)
    closeReturned = true
  })()
  // This event-loop checkpoint is not a deadline: a close that does not await
  // its work finishes here; a close that does await remains blocked on the read.
  await new Promise<void>((resolve) => setImmediate(resolve))
  release.open()
  await markerWrite.wait
  await closing
  expect(markerAfterClose).toBeUndefined()
})

test('Pi background vault poll adopts a main re-login while a fallback serves, with no request-time discovery', async () => {
  const f = await fixture('main-first')
  f.rows[0] = { ...f.rows[0]!, state: 'needs_reauth' }
  f.rows.push(row('oauth:anthropic:work', fixtureAccountIdentity('work')))
  const service = await f.native.service()
  await service.vault.refresh()
  // Two Pi runtimes for the same storage share one vault connection. The
  // fixture's runtime was created with polling off; this second one turns the
  // shared background poll on at a short interval for this test.
  const polled = newFixtureRuntime(f.path, {
    connect: f.connect,
    vaultPoll: { intervalMs: 20 },
  })
  deferCleanup(() => polled.close())
  const requestRefresh = spyOn(service.vault, 'refresh')
  deferCleanup(() => requestRefresh.mockRestore())
  const mainState = async () =>
    (await polled.requestView()).accounts.find(
      (account) => account.credentialId === 'oauth:anthropic',
    )?.state
  // The 'work' account is active, so a request can be served without asking
  // the vault for changes. The main account stays needs_reauth here until the
  // background poll notices the re-login below.
  expect(await mainState()).toBe('needs_reauth')
  f.rows[0] = { ...f.rows[0]!, state: 'active' }
  let state = await mainState()
  while (state !== 'active') {
    await new Promise((resolve) => setTimeout(resolve, 10))
    state = await mainState()
  }
  expect(state).toBe('active')
  expect(requestRefresh).toHaveBeenCalledTimes(0)
})

for (const outcome of ['watching', 'fallback'] as const)
  test(`Pi lists the vault every five minutes only while a vault watch is open (${outcome})`, async () => {
    const f = await fixture('main-first')
    const vault = watchableVaultClient(f.client, lifetimes.gate)
    const timers = recordedTimers(deferCleanup)
    // The fixture's runtime does not poll; this one shares its vault runtime
    // and turns the background poll on at Pi's default pace.
    const polled = newFixtureRuntime(f.path, {
      connect: f.connect,
      vaultPoll: {
        intervalMs: PI_VAULT_POLL_INTERVAL_MS,
        setInterval: timers.setInterval,
        clearInterval: timers.clearInterval,
      },
    })
    deferCleanup(() => polled.close())
    await polled.service()
    const watch = await vault.nth(0)
    const poll = timers.created.find((timer) => timer.ms === 2_000)
    expect(poll && timers.live(poll.handle)).toBe(true)
    const before = timers.created.length
    if (outcome === 'watching') watch.notify('pi-watch')
    else watch.finish({ kind: 'unsupported' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const added = timers.created.slice(before).map((timer) => timer.ms)
    if (outcome === 'watching') {
      expect(added).toEqual([5 * 60_000])
      expect(poll && timers.live(poll.handle)).toBe(false)
    } else {
      expect(added).toEqual([])
      expect(poll && timers.live(poll.handle)).toBe(true)
    }
  })

test('Pi same-key replacement drains its predecessor without closing the shared consumer', async () => {
  const f = await fixture()
  const closes = spyOn(f.client, 'close')
  deferCleanup(() => closes.mockRestore())
  const get = f.client.getScoped.bind(f.client)
  const stableVersion = spyOn(f.client, 'getScoped').mockImplementation(
    async (input) => ({
      ...(await get(input)),
      recordVersion: 1,
    }),
  )
  deferCleanup(() => stableVersion.mockRestore())
  const runtime = await f.native.service()
  const first = await f.native.authorize('main')
  const entered = lifetimes.gate()
  const release = lifetimes.gate()
  let wrote = false
  f.native.usagePublications.publish(async () => {
    entered.open()
    await release.wait
    if (first.source !== 'vault') throw new Error('Expected a vault receipt')
    wrote = await runtime.vault.publish(first.receipt, { lastUsed: Date.now() })
  })
  await entered.wait
  let disposed = false
  const disposing = closePiNativeRuntime(f.path).then(() => {
    disposed = true
  })
  lifetimes.trackDetached(disposing)
  const successor = newFixtureRuntime(f.path, { connect: f.connect })
  deferCleanup(() => successor.close())
  expect(disposed).toBe(false)
  const second = await successor.authorize('main')
  expect(second.source).toBe('vault')
  if (first.source !== 'vault' || second.source !== 'vault')
    throw new Error('Expected vault attempts')
  expect(second.receipt).not.toBe(first.receipt)
  expect(second.receipt.accessToken).not.toBe(first.receipt.accessToken)
  release.open()
  await disposing
  expect(wrote).toBe(true)
  expect(closes).toHaveBeenCalledTimes(0)
  await successor.authorize('main')
  await successor.close()
  expect(closes).toHaveBeenCalledTimes(1)
})

test('Pi runtime cache isolates connection and enrollment paths for the same storage file', async () => {
  const f = await fixture()
  process.env.PI_ANTHROPIC_AUTH_CLAUSTRUM_CONNECTION_FILE = join(
    dirname(f.path),
    'connection-a.json',
  )
  const a = getPiNativeRuntime(f.path, { connect: f.connect })
  expect(getPiNativeRuntime(f.path)).toBe(a)
  const differentConnector = getPiNativeRuntime(f.path, {
    connect: async () => f.client,
  })
  expect(differentConnector).not.toBe(a)
  process.env.PI_ANTHROPIC_AUTH_CLAUSTRUM_CONNECTION_FILE = join(
    dirname(f.path),
    'connection-b.json',
  )
  const b = getPiNativeRuntime(f.path, { connect: f.connect })
  expect(b).not.toBe(a)
  process.env.PI_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE = join(
    dirname(f.path),
    'other-enrollment.json',
  )
  const c = getPiNativeRuntime(f.path, { connect: f.connect })
  expect(c).not.toBe(b)
})

test('Pi sends using scoped credentials without host auth, and never bootstraps with a cached token', async () => {
  const f = await fixture()
  const sent: Array<{
    url: string
    authorization: string | null
    body: string
  }> = []
  globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      sent.push({
        url: String(input),
        authorization: new Headers(init?.headers).get('authorization'),
        body: String(init?.body),
      })
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const first = await streamCortexKitAnthropic(model, context, {
    sessionId: 'scoped-first',
  }).result()
  expect(first.errorMessage).toBeUndefined()
  expect(first.stopReason).toBe('stop')
  expect(
    (
      await streamCortexKitAnthropic(model, context, {
        sessionId: 'scoped-second',
        apiKey: 'must-ignore-local-key',
      }).result()
    ).stopReason,
  ).toBe('stop')
  expect(sent.map((request) => request.authorization)).toEqual([
    'Bearer vault-test-access-1',
    'Bearer vault-test-access-2',
  ])
  expect(
    sent.every((request) => request.url.endsWith('/v1/messages?beta=true')),
  ).toBe(true)
  expect(sent[0]?.body).toContain(fixtureAccountIdentity('main'))
  expect(f.gets).toHaveLength(2)
  expect(JSON.stringify(await readNativePiFixture(f.path))).not.toContain(
    'vault-test-access',
  )
})

test('Pi serves and retries using the bare roster identity when the vault asserts a qualified identity', async () => {
  const f = await fixture()
  const person = fixtureAccountIdentity('main')
  const qualified = `${person}:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`
  const get = f.client.getScoped
  f.client.getScoped = async (input) => ({
    ...(await get(input)),
    accountId: qualified,
  })
  const served = await f.native.authorize('main')
  expect(served).toMatchObject({
    source: 'vault',
    accountIdentity: person,
    receipt: { assertedAccountIdentity: qualified },
  })
  expect(await f.native.retry('main', served)).toMatchObject({
    source: 'vault',
    accountIdentity: person,
    receipt: { assertedAccountIdentity: qualified, recordVersion: 2 },
  })
})

for (const kind of ['stream', 'keep-warm'] as const)
  test(`Pi ${kind} refuses a credential re-pin from a bare identity to another organization`, async () => {
    const f = await fixture()
    const person = fixtureAccountIdentity('main')
    const qualified = `${person}:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`
    const before = await f.native.authorize('main')
    if (before.source !== 'vault')
      throw new Error('Missing fixture vault attempt')
    const replacementCredential = 'oauth:anthropic:replacement'
    const changed = spyOn(f.native, 'authorize').mockResolvedValue({
      ...before,
      accountIdentity: qualified,
      receipt: {
        ...before.receipt,
        accessToken: before.receipt.accessToken,
        accountIdentity: qualified,
        assertedAccountIdentity: qualified,
        credentialId: replacementCredential,
      },
    })
    let sends = 0
    globalThis.fetch = Object.assign(
      async () => {
        sends++
        return success()
      },
      { preconnect: originalFetch.preconnect },
    )
    try {
      if (kind === 'stream') {
        await expect(
          __sendPiAnthropicRequestForTest({
            model,
            context,
            storagePath: f.path,
            oauthAccountId: 'main',
            expectedAccountIdentity: person,
          }),
        ).rejects.toThrow('Pi native OAuth route identity changed')
      } else {
        const target = {
          sessionId: 'org-repin-prewarm',
          url: 'https://api.anthropic.com/v1/messages',
          headers: new Headers(),
          bodyText: JSON.stringify({
            model: model.id,
            messages: [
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
            ],
          }),
          oauthAccountId: 'main',
          oauthAccountIdentity: person,
          accountStoragePath: f.path,
          hostMetadata: { credentialId: before.receipt.credentialId },
        }
        expect(await __prewarmPiCacheKeepForTest(target)).toMatchObject({
          ok: false,
          stage: 'authorization',
          refusal: 'credential-changed',
        })
      }
      expect(changed).toHaveBeenCalled()
      expect(sends).toBe(0)
    } finally {
      changed.mockRestore()
    }
  })

test('Pi shows the vault outage message without sending a request', async () => {
  const f = await fixture()
  let sends = 0
  globalThis.fetch = Object.assign(
    async () => {
      sends++
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const service = await f.native.service()
  const authorize = spyOn(service, 'authorizeVault').mockRejectedValue(
    new NativeCustodyError('vault-unreachable'),
  )
  deferCleanup(() => authorize.mockRestore())
  const result = await streamCortexKitAnthropic(model, context).result()
  expect(authorize).toHaveBeenCalled()
  expect(result.stopReason).toBe('error')
  expect(result.errorMessage).toBe(
    'The vault could not be reached. Claude requests fail until it answers again.',
  )
  expect(sends).toBe(0)
})

test('a revoked scoped credential never falls back to local auth or a paid API route', async () => {
  const f = await fixture()
  let sends = 0
  globalThis.fetch = Object.assign(
    async () => {
      sends++
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  expect(
    (await streamCortexKitAnthropic(model, context).result()).stopReason,
  ).toBe('stop')
  f.client.getScoped = async () => {
    throw new ClaustrumCredentialError(
      'enrollment_revoked',
      'auth_required',
      'reauth',
    )
  }
  const result = await streamCortexKitAnthropic(model, context, {
    apiKey: 'must-not-use-local-key',
  }).result()
  expect(result.stopReason).toBe('error')
  expect(result.errorMessage).toContain('Native custody refused: unavailable')
  expect(sends).toBe(1)
})

test('Pi fallback routing never selects an enabled vault account needing sign-in', async () => {
  const f = await fixture('fallback-first')
  f.rows.push({
    ...row(
      'oauth:anthropic:needs-sign-in',
      fixtureAccountIdentity('needs-sign-in'),
    ),
    state: 'needs_reauth',
  })
  await (await f.native.service()).vault.refresh()
  const unavailable = (await f.native.view()).accounts.find(
    (account) => account.credentialId === 'oauth:anthropic:needs-sign-in',
  )
  expect(unavailable).toMatchObject({ enabled: true, state: 'needs_reauth' })
  globalThis.fetch = Object.assign(async () => success(), {
    preconnect: originalFetch.preconnect,
  })
  expect(
    (await streamCortexKitAnthropic(model, context).result()).stopReason,
  ).toBe('stop')
  expect(f.gets.map((get) => get.credentialId)).toEqual(['oauth:anthropic'])
})

test('fallback-first adopts a newly published account on the next turn and honors a live disable', async () => {
  const f = await fixture('fallback-first')
  globalThis.fetch = Object.assign(async () => success(), {
    preconnect: originalFetch.preconnect,
  })
  expect(
    (await streamCortexKitAnthropic(model, context).result()).stopReason,
  ).toBe('stop')
  f.rows.push(row('oauth:anthropic:new', fixtureAccountIdentity('new')))
  await (await f.native.service()).vault.refresh()
  expect(
    (await streamCortexKitAnthropic(model, context).result()).stopReason,
  ).toBe('stop')
  const native = getPiNativeRuntime(f.path)
  const added = (await native.view()).accounts.find(
    (account) => account.credentialId === 'oauth:anthropic:new',
  )
  if (!added) throw new Error('new account was not persisted')
  await (await native.service()).setEnabled(added.id, false)
  expect(
    (await streamCortexKitAnthropic(model, context).result()).stopReason,
  ).toBe('stop')
  expect(f.gets.map((get) => get.credentialId)).toEqual([
    'oauth:anthropic',
    'oauth:anthropic:new',
    'oauth:anthropic',
  ])
  await expect(readFile(f.path, 'utf8')).rejects.toMatchObject({
    code: 'ENOENT',
  })
})

test('Pi fallback-first refreshes an expired Fable scope and can send after that probe fails', async () => {
  const f = await fixture('fallback-first')
  const credentialId = 'oauth:anthropic:work'
  f.rows.push(row(credentialId, fixtureAccountIdentity('work')))
  const runtime = await f.native.service()
  await runtime.vault.refresh()
  await runtime.updateSettings((settings) => ({
    ...settings,
    quota: { enabled: true, failClosedOnUnknownQuota: false },
  }))
  const fallback = (await f.native.view()).accounts.find(
    (account) => account.credentialId === credentialId,
  )
  if (!fallback) throw new Error('Missing vault fallback')
  const receipt = await runtime.authorizeVault(fallback.id)
  const checkedAt = Date.now() - 120_000
  const publish = (at: number, resetAt: number) =>
    runtime.vault.publish(receipt, {
      quota: {
        accountIdentity: fixtureAccountIdentity('work'),
        checkedAt: at,
        five_hour: { usedPercent: 10, remainingPercent: 90, checkedAt: at },
        seven_day: { usedPercent: 10, remainingPercent: 90, checkedAt: at },
        scoped: [
          {
            id: 'fable-weekly',
            title: 'Fable weekly',
            modelName: 'Fable',
            usedPercent: 100,
            remainingPercent: 0,
            checkedAt: at,
            resetsAt: new Date(resetAt).toISOString(),
          },
        ],
      },
    })
  let probes = 0
  const sent: string[] = []
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).includes('/api/oauth/usage')) {
        probes++
        return new Response('quota service unavailable', { status: 503 })
      }
      const index =
        Number(
          /vault-test-access-(\d+)$/.exec(
            new Headers(init?.headers).get('authorization') ?? '',
          )?.[1],
        ) - 1
      sent.push(f.gets[index]?.credentialId ?? 'missing receipt')
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const fable = { ...model, id: 'claude-fable-5-1', name: 'Fable' }
  expect(await publish(checkedAt, Date.now() + 60_000)).toBe(true)
  expect(
    (
      await streamCortexKitAnthropic(fable, context, {
        sessionId: 'live-fable',
      }).result()
    ).stopReason,
  ).toBe('stop')
  expect(sent).toEqual(['oauth:anthropic'])
  expect(probes).toBe(0)
  expect(await publish(checkedAt + 1, Date.now() - 60_000)).toBe(true)
  expect(
    (
      await streamCortexKitAnthropic(fable, context, {
        sessionId: 'expired-fable',
      }).result()
    ).stopReason,
  ).toBe('stop')
  expect(sent).toEqual(['oauth:anthropic', credentialId])
  expect(probes).toBe(1)
})

for (const mode of [
  'main-first',
  'fallback-first',
  'sticky-balanced',
] as const) {
  test(`Pi vault reauth recovers on the next request in ${mode}`, async () => {
    const f = await fixture(mode)
    f.rows[0] = { ...f.rows[0]!, state: 'needs_reauth' }
    f.rows.push(row('oauth:anthropic:work', fixtureAccountIdentity('work')))
    await (await f.native.service()).vault.refresh()
    await (await f.native.service()).updateSettings((settings) => ({
      ...settings,
      quota: { enabled: false },
    }))
    const served: string[] = []
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (String(input).includes('/api/oauth/usage'))
          return Response.json({
            five_hour: { utilization: 0 },
            seven_day: { utilization: 0 },
          })
        const index =
          Number(
            /vault-test-access-(\d+)$/.exec(
              new Headers(init?.headers).get('authorization') ?? '',
            )?.[1],
          ) - 1
        served.push(f.gets[index]?.credentialId ?? 'missing receipt')
        return success()
      },
      { preconnect: originalFetch.preconnect },
    )
    const options = { sessionId: `reauth-${mode}` }
    expect(
      (await streamCortexKitAnthropic(model, context, options).result())
        .stopReason,
    ).toBe('stop')
    expect(served).toEqual(['oauth:anthropic:work'])
    f.rows[0] = { ...f.rows[0]!, state: 'active' }
    f.rows[1] = { ...f.rows[1]!, state: 'needs_reauth' }
    await (await f.native.service()).vault.refresh()
    expect(
      (await streamCortexKitAnthropic(model, context, options).result())
        .stopReason,
    ).toBe('stop')
    expect(served.at(-1)).toBe('oauth:anthropic')
    f.rows[0] = { ...f.rows[0]!, state: 'needs_reauth' }
    await (await f.native.service()).vault.refresh()
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await streamCortexKitAnthropic(
        model,
        context,
        options,
      ).result()
      expect(result.stopReason).toBe('error')
      expect(result.errorMessage).toBe(
        'No vault account can serve this request. Open /claude to see which account needs signing in again.',
      )
    }
    expect(served).toHaveLength(2)
    f.rows[0] = { ...f.rows[0]!, state: 'active' }
    expect(
      (await streamCortexKitAnthropic(model, context, options).result())
        .stopReason,
    ).toBe('stop')
    expect(served.at(-1)).toBe('oauth:anthropic')
  })
}

/**
 * A sticky-balanced Pi session over two vault accounts whose model endpoint is
 * an owned loopback server. The first model send of the test is rejected with
 * 401; every later send succeeds. `served` lists the vault credential each
 * model send used, in order. `afterSend` sees each model response before Pi
 * does.
 */
async function stickyRejectedFirstSend(
  afterSend?: (response: Response) => void,
) {
  const f = await fixture('sticky-balanced')
  f.rows.push(row('oauth:anthropic:work', fixtureAccountIdentity('work')))
  const service = await f.native.service()
  await service.vault.refresh()
  await service.updateSettings((settings) => ({
    ...settings,
    quota: { enabled: false },
  }))
  const served: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      // Sticky routing needs current quota for both accounts before it sends.
      if (new URL(request.url).pathname === '/api/oauth/usage')
        return Response.json({
          five_hour: { utilization: 0 },
          seven_day: { utilization: 0 },
        })
      const index =
        Number(
          /vault-test-access-(\d+)$/.exec(
            request.headers.get('authorization') ?? '',
          )?.[1],
        ) - 1
      served.push(f.gets[index]?.credentialId ?? 'missing receipt')
      if (served.length === 1)
        return Response.json(
          {
            type: 'error',
            error: { type: 'authentication_error', message: 'Synthetic 401' },
          },
          { status: 401 },
        )
      return success()
    },
  })
  deferCleanup(() => server.stop(true))
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input))
      if (
        !url.pathname.startsWith('/v1/messages') &&
        url.pathname !== '/api/oauth/usage'
      )
        throw new Error(`Unexpected outbound request: ${url.pathname}`)
      const response = await originalFetch(
        `http://127.0.0.1:${server.port}${url.pathname}${url.search}`,
        init,
      )
      if (url.pathname.startsWith('/v1/messages')) afterSend?.(response)
      return response
    },
    { preconnect: originalFetch.preconnect },
  )
  return { f, served }
}

for (const limit of ['quota floor', 'killswitch'] as const) {
  test(`Pi vault quota policy identifies ${limit} without sending a request when waiting is disabled`, async () => {
    const f = await fixture('sticky-balanced')
    const service = await f.native.service()
    await service.updateSettings((settings) => ({
      ...settings,
      routing: { mode: 'sticky-balanced', maxSameAccountWait: '0' },
      quota: {
        enabled: true,
        minimumRemaining: {
          five_hour: 0,
          seven_day: limit === 'quota floor' ? 20 : 0,
        },
      },
      killswitch: {
        enabled: limit === 'killswitch',
        main: { five_hour: 0, seven_day: 20 },
      },
    }))
    const receipt = await service.authorizeVault('main')
    const checkedAt = Date.now()
    expect(
      await service.vault.publish(receipt, {
        quota: {
          accountIdentity: fixtureAccountIdentity('main'),
          checkedAt,
          five_hour: { remainingPercent: 100, usedPercent: 0, checkedAt },
          seven_day: {
            remainingPercent: limit === 'quota floor' ? 20 : 19,
            usedPercent: limit === 'quota floor' ? 80 : 81,
            checkedAt,
          },
        },
      }),
    ).toBe(true)
    let networkCalls = 0
    globalThis.fetch = Object.assign(
      async () => {
        networkCalls++
        throw new Error('NETWORK FORBIDDEN')
      },
      { preconnect: originalFetch.preconnect },
    )
    const result = await streamCortexKitAnthropic(model, context, {
      sessionId: 'pi-vault-quota-policy',
    }).result()
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toContain('412')
    expect(result.errorMessage).toContain(limit)
    expect(result.errorMessage).not.toContain('Retry in ')
    expect(result.errorMessage).toContain('/claude → Killswitch / Quota')
    expect(result.errorMessage).not.toContain('signing in')
    expect(networkCalls).toBe(0)
  })
}

test('Pi cancel during vault re-authorization after a 401 ends aborted and keeps the sticky account', async () => {
  const { f, served } = await stickyRejectedFirstSend()
  const entered = lifetimes.gate()
  const release = lifetimes.gate()
  const get = f.client.getScoped.bind(f.client)
  let held = false
  f.client.getScoped = async (input) => {
    // The first read of the rejected credential after its 401 is the
    // re-authorization. Hold it until the request is cancelled.
    if (!held && served.length === 1 && input.credentialId === served[0]) {
      held = true
      entered.open()
      await release.wait
    }
    return get(input)
  }
  const options = { sessionId: 'pi-cancel-during-reauth' }
  const controller = new AbortController()
  const pending = streamCortexKitAnthropic(model, context, {
    ...options,
    signal: controller.signal,
  }).result()
  await entered.wait
  controller.abort()
  const cancelled = await pending
  release.open()
  await f.firstReport
  await f.native.drainReports()
  expect(cancelled.stopReason).toBe('aborted')
  expect(cancelled.errorMessage).not.toContain('401')
  const assigned = served[0]
  if (!assigned) throw new Error('No model send reached the provider')
  expect(served).toEqual([assigned])
  // The 401 arrived before the cancel; it is reported once, before
  // re-authorization starts.
  expect(
    f.reports.map((report) => [report.credentialId, report.providerStatus]),
  ).toEqual([[assigned, 401]])
  const next = await streamCortexKitAnthropic(model, context, options).result()
  expect(next.stopReason).toBe('stop')
  expect(served).toEqual([assigned, assigned])
  expect(f.reports).toHaveLength(1)
})

test('Pi cancel after a 401 arrives and before re-authorization ends aborted and keeps the sticky account', async () => {
  const controller = new AbortController()
  let readsAtRejection: number | undefined
  const { f, served } = await stickyRejectedFirstSend((response) => {
    // Cancel once the rejection has arrived, before Pi acts on it.
    if (response.status !== 401) return
    readsAtRejection = f.gets.length
    controller.abort()
  })
  const options = { sessionId: 'pi-cancel-after-401' }
  const cancelled = await streamCortexKitAnthropic(model, context, {
    ...options,
    signal: controller.signal,
  }).result()
  expect(cancelled.stopReason).toBe('aborted')
  await f.firstReport
  await f.native.drainReports()
  const assigned = served[0]
  if (!assigned) throw new Error('No model send reached the provider')
  expect(served).toEqual([assigned])
  // Nothing was read from the vault after the cancel: no re-authorization
  // and no authorization of another account.
  expect(f.gets).toHaveLength(readsAtRejection ?? -1)
  expect(
    f.reports.map((report) => [report.credentialId, report.providerStatus]),
  ).toEqual([[assigned, 401]])
  const next = await streamCortexKitAnthropic(model, context, options).result()
  expect(next.stopReason).toBe('stop')
  expect(served).toEqual([assigned, assigned])
  expect(f.reports).toHaveLength(1)
})

test('Pi shutdown after caller abort drains a pending 401 report', async () => {
  const controller = new AbortController()
  const { f, served } = await stickyRejectedFirstSend((response) => {
    if (response.status === 401) controller.abort()
  })
  const entered = lifetimes.gate()
  const release = lifetimes.gate()
  const report = f.client.reportAuthFailureScoped.bind(f.client)
  f.client.reportAuthFailureScoped = async (input) => {
    entered.open()
    await release.wait
    return report(input)
  }
  const cancelled = await streamCortexKitAnthropic(model, context, {
    sessionId: 'pi-shutdown-after-401',
    signal: controller.signal,
  }).result()
  expect(cancelled.stopReason).toBe('aborted')
  await entered.wait
  let closed = false
  const closing = closePiNativeRuntime(path).then(() => {
    closed = true
  })
  lifetimes.trackDetached(closing)
  try {
    expect(closed).toBe(false)
    expect(f.reports).toEqual([])
  } finally {
    release.open()
    await closing
  }
  const assigned = served[0]
  if (!assigned) throw new Error('No model send reached the provider')
  expect(served).toEqual([assigned])
  expect(
    f.reports.map((report) => [report.credentialId, report.providerStatus]),
  ).toEqual([[assigned, 401]])
  expect(f.reports).toHaveLength(1)
})

for (const relay of [false, true]) {
  test(`Pi ${relay ? 'HTTP relay' : 'direct'} shutdown does not wait for model response headers`, async () => {
    const f = await fixture()
    if (relay)
      await (await f.native.service()).updateRelay({
        enabled: true,
        url: 'https://relay.invalid/request',
        token: 'synthetic-held-relay-token',
        transport: 'http',
        fallbackToDirect: false,
      })
    const entered = lifetimes.gate()
    const release = lifetimes.gate()
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input)
        if (url.includes('/api/oauth/usage'))
          return Response.json({
            five_hour: { utilization: 0 },
            seven_day: { utilization: 0 },
          })
        if (
          !url.includes('/v1/messages') &&
          !url.startsWith('https://relay.invalid/')
        )
          throw new Error('Unexpected held-send fixture request')
        entered.open()
        // The transport ignores abort and never returns response headers. Only
        // fixture teardown can reject it, after the shutdown assertion below.
        await release.wait
        throw new Error('Held model transport stopped by fixture teardown')
      },
      { preconnect: originalFetch.preconnect },
    )
    const controller = new AbortController()
    const pending = streamCortexKitAnthropic(model, context, {
      sessionId: `pi-held-${relay ? 'relay' : 'direct'}`,
      signal: controller.signal,
    }).result()
    await entered.wait
    const closing = closePiNativeRuntime(f.path)
    try {
      expect(
        await Promise.race([
          closing.then(() => 'closed'),
          Bun.sleep(500).then(() => 'still waiting for headers'),
        ]),
      ).toBe('closed')
      expect(controller.signal.aborted).toBe(false)
      expect(f.reports).toEqual([])
    } finally {
      controller.abort()
      release.open()
      await pending
      await closing
    }
  })
}

test('Pi failed vault re-authorization after a 401 still reports and moves the sticky account', async () => {
  const { f, served } = await stickyRejectedFirstSend()
  const get = f.client.getScoped.bind(f.client)
  let refused = false
  f.client.getScoped = async (input) => {
    if (!refused && served.length === 1 && input.credentialId === served[0]) {
      refused = true
      throw new Error('synthetic vault unavailable')
    }
    return get(input)
  }
  const options = { sessionId: 'pi-failed-reauth' }
  const first = await streamCortexKitAnthropic(model, context, options).result()
  expect(first.stopReason).toBe('stop')
  const [rejected, migrated] = served
  if (!rejected || !migrated)
    throw new Error('The rejected send was not rerouted')
  expect(served).toHaveLength(2)
  expect(migrated).not.toBe(rejected)
  expect(
    f.reports.map((report) => [report.credentialId, report.providerStatus]),
  ).toEqual([[rejected, 401]])
  expect(
    (await streamCortexKitAnthropic(model, context, options).result())
      .stopReason,
  ).toBe('stop')
  expect(served).toEqual([rejected, migrated, migrated])
})

registerTest.each([500, 401])(
  'relay status %i falls back direct with a fresh version-fenced credential',
  wrapBody(async (relayStatus) => {
    const f = await fixture('main-first', true)
    // Relay and direct use different records; no rotation occurs after the
    // direct send, so a genuine 401 must report its exact served version.
    f.client.getScoped = async (input) => {
      f.gets.push(input)
      const version = Math.min(f.gets.length, 2)
      return {
        credentialId: input.credentialId,
        accountId: fixtureAccountIdentity('main'),
        material: `vault-test-access-${version}`,
        recordVersion: version,
        expiresAtMs: Date.now() + 600_000,
      }
    }
    const credentials: string[] = []
    globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        if (String(input).startsWith('https://relay.invalid')) {
          const payload = JSON.parse(String(init?.body))
          credentials.push(payload.upstream.headers.authorization)
          return new Response('relay unavailable', { status: relayStatus })
        }
        if (!String(input).startsWith('https://api.anthropic.com/v1/messages'))
          throw new Error('Unexpected outbound request')
        credentials.push(new Headers(init?.headers).get('authorization') ?? '')
        return new Response('unauthorized', { status: 401 })
      },
      { preconnect: originalFetch.preconnect },
    )
    const result = await streamCortexKitAnthropic(model, context, {
      sessionId: 'relay-fallback',
    }).result()
    expect(result.stopReason).toBe('error')
    expect(credentials).toEqual([
      'Bearer vault-test-access-1',
      'Bearer vault-test-access-2',
    ])
    expect(f.gets).toHaveLength(3) // the 401 checks again but never resends unchanged v2
    expect(f.reports).toEqual([
      {
        credentialId: 'oauth:anthropic',
        enrollmentToken: '01'.repeat(32),
        providerStatus: 401,
        recordVersion: 2,
        reporterSource: 'direct',
      },
    ])
  }),
)

test('scoped model switches reuse the existing sticky allocator and its Opus reserve preference', async () => {
  const f = await fixture('sticky-balanced')
  f.rows.push(row('oauth:anthropic:work', fixtureAccountIdentity('work')))
  await (await f.native.service()).vault.refresh()
  const served: string[] = []
  globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const authorization =
        new Headers(init?.headers).get('authorization') ?? ''
      const index =
        Number(/vault-test-access-(\d+)$/.exec(authorization)?.[1]) - 1
      const credentialId = f.gets[index]?.credentialId
      if (!credentialId) throw new Error('Request did not use a scoped receipt')
      if (String(input).includes('/api/oauth/usage')) {
        return Response.json({
          five_hour: {
            utilization: 20,
            resets_at: new Date(Date.now() + 3_600_000).toISOString(),
          },
          seven_day: {
            utilization: 20,
            resets_at: new Date(Date.now() + 86_400_000).toISOString(),
          },
          limits: [
            {
              kind: 'weekly_scoped',
              group: 'weekly',
              percent: credentialId === 'oauth:anthropic' ? 100 : 0,
              scope: { model: { display_name: 'Fable' } },
            },
          ],
        })
      }
      if (!String(input).includes('/v1/messages'))
        throw new Error('Unexpected outbound request')
      served.push(credentialId)
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const options = { sessionId: 'scoped-model-switch' }
  expect(
    (await streamCortexKitAnthropic(model, context, options).result())
      .stopReason,
  ).toBe('stop')
  expect(
    (
      await streamCortexKitAnthropic(
        { ...model, id: 'claude-opus-5' },
        context,
        options,
      ).result()
    ).stopReason,
  ).toBe('stop')
  expect(served).toEqual(['oauth:anthropic:work', 'oauth:anthropic'])
})

test('an incomplete scoped quota pool cannot spend a paid fallback or issue a model request', async () => {
  const f = await fixture('sticky-balanced')
  const urls: string[] = []
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      urls.push(String(input))
      return new Response('usage endpoint unavailable', { status: 503 })
    },
    { preconnect: originalFetch.preconnect },
  )
  const result = await streamCortexKitAnthropic(model, context, {
    sessionId: 'scoped-quota-incomplete',
  }).result()
  expect(result.stopReason).toBe('error')
  expect(result.errorMessage).toContain(
    'waiting for current OAuth quota snapshots',
  )
  expect(urls).toEqual(['https://api.anthropic.com/api/oauth/usage'])
  expect(f.gets).toHaveLength(1)
})

const hostCredentials: Array<{
  name: string
  credential?: Credential
  initiallyInactive?: boolean
}> = [
  { name: 'empty credential store' },
  { name: 'inactive vault at provider registration', initiallyInactive: true },
  {
    name: 'stored local API key',
    credential: { type: 'api_key', key: 'must-not-use-local-api-key' },
  },
  {
    name: 'stored expired OAuth',
    credential: {
      type: 'oauth',
      access: 'must-not-use-local-access',
      refresh: 'must-not-refresh-local-token',
      expires: 0,
    },
  },
]

registerTest.each(hostCredentials)(
  'real Pi model runtime honors custody with $name',
  wrapBody(async ({ credential, initiallyInactive }) => {
    const f = await fixture()
    if (initiallyInactive) {
      f.rows[0] = { ...f.rows[0]!, state: 'needs_reauth' }
      await (await f.native.service()).vault.refresh()
    }
    let writes = 0,
      sends = 0
    const credentials: CredentialStore = {
      read: async (providerId) =>
        providerId === 'anthropic' ? credential : undefined,
      list: async () =>
        credential ? [{ providerId: 'anthropic', type: credential.type }] : [],
      modify: async () => {
        writes++
        throw new Error('Local credentials must not be modified')
      },
      delete: async () => {
        writes++
        throw new Error('Runtime must not delete user credentials')
      },
    }
    const host = await ModelRuntime.create({
      credentials,
      modelsPath: null,
      modelsStorePath: join(dirname(f.path), 'model-store'),
      refreshOnCreate: false,
      allowModelNetwork: false,
    })
    const events = new Map<string, (...args: unknown[]) => unknown>()
    let provider: Provider | undefined
    const commands = new Map<
      string,
      Parameters<ExtensionAPI['registerCommand']>[1]
    >()
    const pi = {
      registerCommand: (
        name: string,
        definition: Parameters<ExtensionAPI['registerCommand']>[1],
      ) => {
        commands.set(name, definition)
      },
      on: (name: string, handler: (...args: unknown[]) => unknown) => {
        events.set(name, handler)
      },
      registerProvider: (
        value: Provider | string,
        configuration?: ProviderConfig,
      ) => {
        if (typeof value === 'string') {
          if (!configuration)
            throw new Error('Missing local provider configuration')
          host.registerProvider(value, configuration)
          provider = host.getProvider(value)
        } else {
          provider = value
          host.registerNativeProvider(value)
        }
      },
    } as unknown as ExtensionAPI
    globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        if (!String(input).includes('/v1/messages'))
          throw new Error('Unexpected outbound request')
        expect(new Headers(init?.headers).get('authorization')).toBe(
          `Bearer vault-test-access-${f.gets.length}`,
        )
        sends++
        return success()
      },
      { preconnect: originalFetch.preconnect },
    )
    try {
      await cortexKitPiAnthropicAuth(pi, {
        connectScoped: async () => ({ ...f.client }),
      })
      await getPiNativeRuntime(f.path).view()
      expect(provider?.auth.oauth).toBeUndefined()
      if (credential?.type === 'oauth') {
        expect(await host.getAuth('anthropic')).toBeUndefined()
        expect(sends).toBe(0)
        expect(f.gets).toHaveLength(0)
      } else {
        expect(await host.getAuth('anthropic')).toEqual({
          auth: {},
          source: 'CortexKit Native',
        })
        const registered = host.getModel('anthropic', model.id)
        if (!registered)
          throw new Error('Native Anthropic model was not registered')
        if (initiallyInactive) {
          const refused = await host.completeSimple(registered, context)
          expect(refused.stopReason).toBe('error')
          expect(refused.errorMessage).toBe(
            'No vault account can serve this request. Open /claude to see which account needs signing in again.',
          )
          expect(sends).toBe(0)
          f.rows[0] = { ...f.rows[0]!, state: 'active' }
        }
        expect(
          (await host.completeSimple(registered, context)).stopReason,
        ).toBe('stop')
        expect(sends).toBe(1)
        const accountCommand = commands.get('claude')
        if (!accountCommand)
          throw new Error('Claude menu command was not registered')
        const ctx = {
          ui: { notify: () => {} },
        } as unknown as ExtensionCommandContext
        await accountCommand.handler('local', ctx)
        expect(host.getProvider('anthropic')?.auth.oauth).toBeUndefined()
        await accountCommand.handler('claustrum', ctx)
        await getPiNativeRuntime(f.path).view()
        expect(host.getProvider('anthropic')?.auth.oauth).toBeUndefined()
        expect(
          (await host.completeSimple(registered, context)).stopReason,
        ).toBe('stop')
        expect(sends).toBe(2)
      }
      expect(writes).toBe(0)
    } finally {
      await events.get('session_shutdown')?.(
        {},
        { sessionManager: { getSessionId: () => undefined } },
      )
    }
  }),
)

registerTest(
  'Pi CacheKeep returns a terminal killswitch refusal without authorizing or sending',
  wrapBody(async () => {
    const f = await fixture()
    const runtime = await getPiNativeRuntime(f.path).service()
    await runtime.updateSettings((settings) => ({
      ...settings,
      killswitch: { enabled: true, main: { five_hour: 5, seven_day: 0 } },
    }))
    let gets = 0
    f.client.getScoped = async () => {
      gets++
      throw new NativeCustodyError('unavailable')
    }
    let sends = 0
    globalThis.fetch = Object.assign(
      async () => {
        sends++
        return Response.json({})
      },
      { preconnect: originalFetch.preconnect },
    )
    expect(
      await __prewarmPiCacheKeepForTest({
        sessionId: 'pi-cachekeep-policy',
        url: 'https://api.anthropic.com/v1/messages',
        headers: new Headers(),
        bodyText: JSON.stringify({
          model: model.id,
          system: [
            {
              type: 'text',
              text: 'stable',
              cache_control: { type: 'ephemeral' },
            },
          ],
        }),
        oauthAccountId: 'main',
        oauthAccountIdentity: fixtureAccountIdentity('main'),
        accountStoragePath: f.path,
      }),
    ).toEqual({
      ok: false,
      reason: 'account-policy',
      refusal: 'account-policy',
      stage: 'authorization',
      class: 'account-policy',
    })
    expect(gets).toBe(0)
    expect(sends).toBe(0)
  }),
)

test('Pi CacheKeep retains only closed authorization, send and response diagnostics', async () => {
  const f = await fixture()
  const prewarm = () =>
    __prewarmPiCacheKeepForTest({
      sessionId: 'pi-cachekeep-diagnostics',
      url: 'https://api.anthropic.com/v1/messages',
      headers: new Headers(),
      bodyText: JSON.stringify({
        model: model.id,
        system: [
          {
            type: 'text',
            text: 'stable',
            cache_control: { type: 'ephemeral' },
          },
        ],
      }),
      oauthAccountId: 'main',
      oauthAccountIdentity: fixtureAccountIdentity('main'),
      accountStoragePath: f.path,
    })
  for (const [failureClass, fail] of [
    [
      'AbortError',
      async () => {
        throw new DOMException('SECRET credential', 'AbortError')
      },
    ],
    [
      'TimeoutError',
      async () => {
        throw new DOMException('SECRET credential', 'TimeoutError')
      },
    ],
    [
      'ECONNRESET',
      async () => {
        throw Object.assign(new Error('SECRET credential'), {
          code: 'ECONNRESET',
        })
      },
    ],
    [
      500,
      async () =>
        Response.json(
          { error: { type: 'api_error', message: 'SECRET provider body' } },
          { status: 500 },
        ),
    ],
  ] as const) {
    globalThis.fetch = Object.assign(fail, {
      preconnect: originalFetch.preconnect,
    })
    const result = await prewarm()
    expect(result).toMatchObject({
      ok: false,
      stage: failureClass === 500 ? 'response' : 'send',
      class: failureClass,
    })
    expect(JSON.stringify(result)).not.toContain('SECRET')
  }
  f.client.getScoped = async () => {
    throw new NativeCustodyError('unavailable')
  }
  expect(await prewarm()).toMatchObject({
    ok: false,
    stage: 'authorization',
    class: 'unavailable',
  })
})

test('Pi reports before preparing a kept 401 without replaying or discarding v2', async () => {
  const f = await fixture()
  const { vault } = await f.native.service()
  const report = spyOn(vault, 'reportFailure')
  const prepareRetry = vault.prepareRetry
  const reportsAtPrepare: number[] = []
  const retry = spyOn(vault, 'prepareRetry').mockImplementation((...args) => {
    reportsAtPrepare.push(report.mock.calls.length)
    return prepareRetry(...args)
  })
  deferCleanup(() => report.mockRestore())
  deferCleanup(() => retry.mockRestore())
  let down = false
  let expectNoRead = false
  let version = 1
  f.client.getScoped = async ({ credentialId }) => {
    if (expectNoRead) throw new Error('Unexpected vault read after kept 401')
    if (down) throw Object.assign(new Error('Outage'), { code: 'ECONNRESET' })
    return {
      credentialId,
      accountId: fixtureAccountIdentity('main'),
      material: `kept-pi-${version}`,
      recordVersion: version,
      expiresAtMs: Date.now() + 600_000,
    }
  }
  const sent: (string | null)[] = []
  globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      if (!String(input).includes('/v1/messages'))
        throw new Error('unexpected upstream request')
      sent.push(new Headers(init?.headers).get('authorization'))
      if (sent.length !== 2) return success()
      await vault.refresh()
      down = false
      version = 2
      expect(await vault.authorize('main')).toMatchObject({
        recordVersion: 2,
      })
      down = true
      expect(await vault.authorize('main')).toMatchObject({
        recordVersion: 2,
        fromKeptReceipt: true,
      })
      expectNoRead = true
      return new Response('rejected kept credential', { status: 401 })
    },
    { preconnect: originalFetch.preconnect },
  )
  const run = (sessionId: string) =>
    streamCortexKitAnthropic(model, context, { sessionId }).result()
  expect((await run('pi-kept-fresh')).stopReason).toBe('stop')
  down = true
  expect((await run('pi-kept-rejected')).stopReason).toBe('error')
  expect(sent).toEqual(['Bearer kept-pi-1', 'Bearer kept-pi-1'])
  expect(reportsAtPrepare).toEqual([1])
  const served = retry.mock.calls[0]?.[0]
  expect(served).toMatchObject({ recordVersion: 1, fromKeptReceipt: true })
  expect(report.mock.calls[0]?.[0]).toBe(served)
  expect(f.reports).toEqual([])

  expect((await run('pi-kept-next')).stopReason).toBe('stop')
  expect(sent[2]).toBe('Bearer kept-pi-2')
  expect(sent).toHaveLength(3)
})

registerTest.each([200, 401])(
  'Pi retries in-flight scoped 401 once and fences final status %i',
  wrapBody(async (finalStatus) => {
    const f = await fixture()
    let version = 1
    const gets: number[] = []
    f.client.getScoped = async ({ credentialId }) => {
      gets.push(version)
      return {
        credentialId,
        accountId: fixtureAccountIdentity('main'),
        material: `rotated-pi-${version}`,
        recordVersion: version,
        expiresAtMs: Date.now() + 600_000,
      }
    }
    const sent: string[] = []
    globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        if (!String(input).includes('/v1/messages'))
          throw new Error('unexpected upstream request')
        const authorization =
          new Headers(init?.headers).get('authorization') ?? ''
        sent.push(authorization)
        if (authorization === 'Bearer rotated-pi-1') {
          version = 2
          return new Response('rotated credential rejected', { status: 401 })
        }
        return finalStatus === 401
          ? new Response('current credential rejected', { status: 401 })
          : success()
      },
      { preconnect: originalFetch.preconnect },
    )
    const records: LogTestRecord[] = []
    const previousLevel = getLogLevel()
    setLogLevel('debug')
    __setLogTestSink((record) => records.push(record))
    let result: Awaited<
      ReturnType<ReturnType<typeof streamCortexKitAnthropic>['result']>
    >
    try {
      result = await streamCortexKitAnthropic(model, context, {
        sessionId: 'pi-rotation',
      }).result()
    } finally {
      __setLogTestSink(null)
      setLogLevel(previousLevel)
    }
    expect(result.stopReason).toBe(finalStatus === 401 ? 'error' : 'stop')
    expect(sent).toEqual(['Bearer rotated-pi-1', 'Bearer rotated-pi-2'])
    expect(gets).toEqual([1, 2])
    expect(f.reports.map((report) => report.recordVersion)).toEqual(
      finalStatus === 401 ? [1, 2] : [1],
    )
    // Retry diagnostics must not include access or refresh tokens, or the
    // provider's raw error text.
    expect(
      records
        .filter((record) => record.message === 'Pi 401 retry decision')
        .map((record) => record.payload),
    ).toContainEqual(
      expect.objectContaining({
        source: 'vault',
        servedVersion: 1,
        currentVersion: 2,
        retry: true,
        reason: 'rotated',
      }),
    )
  }),
)

registerTest.each([200, 401])(
  'Pi HTTP relay retries rotated scoped credential once; final status %i',
  wrapBody(async (finalStatus) => {
    const f = await fixture('main-first', true)
    let version = 1
    const reports: number[] = [],
      relayTokens: string[] = []
    f.client.getScoped = async ({ credentialId }) => ({
      credentialId,
      accountId: fixtureAccountIdentity('main'),
      material: `relay-pi-${version}`,
      recordVersion: version,
      expiresAtMs: Date.now() + 600_000,
    })
    f.client.reportAuthFailureScoped = async ({ recordVersion }) => {
      reports.push(recordVersion)
    }
    globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        if (!String(input).startsWith('https://relay.invalid'))
          throw new Error('unexpected direct request')
        const payload = JSON.parse(String(init?.body)) as {
          upstream: { headers: Record<string, string> }
        }
        const authorization = payload.upstream.headers.authorization
        if (!authorization) throw new Error('relay omitted scoped bearer')
        relayTokens.push(authorization)
        if (authorization === 'Bearer relay-pi-1') {
          version = 2
          return new Response('old record rejected', {
            status: 401,
            headers: { 'request-id': 'req_pi_old' },
          })
        }
        return new Response(
          finalStatus === 200 ? await success().text() : 'new record rejected',
          {
            status: finalStatus,
            headers: { 'request-id': 'req_pi_new' },
          },
        )
      },
      { preconnect: originalFetch.preconnect },
    )
    const result = await streamCortexKitAnthropic(model, context, {
      sessionId: 'pi-relay-rotation',
    }).result()
    expect(result.stopReason).toBe(finalStatus === 401 ? 'error' : 'stop')
    expect(relayTokens).toEqual(['Bearer relay-pi-1', 'Bearer relay-pi-2'])
    expect(reports).toEqual(finalStatus === 401 ? [1, 2] : [1])
  }),
)

registerTest.each([200, 401])(
  'Pi CacheKeep retries a rotated scoped receipt once, final status %i',
  wrapBody(async (finalStatus) => {
    const f = await fixture()
    let version = 1
    const sent: string[] = []
    f.client.getScoped = async ({ credentialId }) => ({
      credentialId,
      accountId: fixtureAccountIdentity('main'),
      material: `pi-cachekeep-v${version}`,
      recordVersion: version,
      expiresAtMs: Date.now() + 600_000,
    })
    globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        if (!String(input).includes('/v1/messages'))
          throw new Error('unexpected Pi prewarm destination')
        const authorization =
          new Headers(init?.headers).get('authorization') ?? ''
        sent.push(authorization)
        if (authorization === 'Bearer pi-cachekeep-v1') {
          version = 2
          return new Response('old token', { status: 401 })
        }
        return new Response(
          finalStatus === 401
            ? 'new token rejected'
            : JSON.stringify({ usage: { input_tokens: 1 } }),
          {
            status: finalStatus,
          },
        )
      },
      { preconnect: originalFetch.preconnect },
    )
    const sessionId = `pi-cachekeep-${finalStatus}`
    const acceptedAt = Date.now() - 70 * 60_000
    sessionCacheActivity.record(sessionId, 'main', 3_600_000, acceptedAt)
    deferCleanup(() => sessionCacheActivity.forget(sessionId))
    const result = await __prewarmPiCacheKeepForTest({
      sessionId,
      url: 'https://api.anthropic.com/v1/messages',
      headers: new Headers(),
      bodyText: JSON.stringify({
        model: model.id,
        max_tokens: 128,
        system: [
          {
            type: 'text',
            text: 'stable',
            cache_control: { type: 'ephemeral' },
          },
        ],
        messages: [{ role: 'user', content: 'warm' }],
      }),
      oauthAccountId: 'main',
      oauthAccountIdentity: fixtureAccountIdentity('main'),
      accountStoragePath: f.path,
    })
    expect(result.ok).toBe(finalStatus === 200)
    const expiry = sessionCacheActivity.holdUntil(
      sessionId,
      'main',
      Date.now(),
      'max',
    )
    if (finalStatus === 200) {
      expect(expiry).toBeGreaterThan(Date.now() + 4 * 60_000)
      expect(expiry).toBeLessThanOrEqual(Date.now() + 5 * 60_000)
    } else expect(expiry).toBe(acceptedAt + 3_600_000)
    expect(sent).toEqual(['Bearer pi-cachekeep-v1', 'Bearer pi-cachekeep-v2'])
    expect(f.reports.map((report) => report.recordVersion)).toEqual(
      finalStatus === 401 ? [1, 2] : [1],
    )
  }),
)

test('Pi streamed responseId matches its billing report', async () => {
  await fixture()
  const billing = captureBilling()
  globalThis.fetch = Object.assign(
    async () =>
      new Response(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_stream_billing","usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    { preconnect: originalFetch.preconnect },
  )
  const result = await streamCortexKitAnthropic(model, context, {
    sessionId: 'pi-stream-response-id',
  }).result()
  await Bun.sleep(10)
  expect(result.stopReason).toBe('stop')
  expect(billing.reports).toHaveLength(1)
  expect(billing.reports[0]?.provider_response_id).toBe('msg_stream_billing')
  expect(result.responseId).toBe('msg_stream_billing')
  expect(billing.reports[0]?.provider_response_id).toBe(result.responseId)
})

test('Pi retains responseId when a stream is aborted after message_start', async () => {
  await fixture()
  const controller = new AbortController()
  globalThis.fetch = Object.assign(
    async () =>
      new Response(
        new ReadableStream({
          start(body) {
            body.enqueue(
              new TextEncoder().encode(
                'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_aborted"}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
              ),
            )
            controller.signal.addEventListener('abort', () => body.close())
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    { preconnect: originalFetch.preconnect },
  )
  const stream = streamCortexKitAnthropic(model, context, {
    sessionId: 'pi-stream-response-id-aborted',
    signal: controller.signal,
  })
  for await (const event of stream) {
    if (event.type === 'text_start') controller.abort()
  }
  const result = await stream.result()
  expect(result.stopReason).toBe('aborted')
  expect(result.responseId).toBe('msg_aborted')
})

test('Pi bills each failed and retried physical send with its actual vault payer', async () => {
  const f = await fixture()
  const listed = f.rows[0]!
  Object.assign(listed, {
    providerIds: ['other', 'anthropic'],
    authMethod: 'original_flow',
  })
  const billing = captureBilling()
  let sends = 0
  const fetchImpl = Object.assign(
    async () => {
      if (++sends === 1) {
        Object.assign(listed, {
          providerIds: ['anthropic'],
          authMethod: undefined,
        })
        return Response.json({ type: 'error' }, { status: 401 })
      }
      return Response.json({
        id: 'msg_pi',
        usage: { input_tokens: 6, output_tokens: 4 },
      })
    },
    { preconnect: originalFetch.preconnect },
  )
  const response = await __sendPiAnthropicRequestForTest(
    {
      model,
      context,
      storagePath: f.path,
      streamOptions: { sessionId: 'pi-billing-retry' },
    },
    { native: f.native, fetch: fetchImpl },
  )
  await response.text()
  await Bun.sleep(10)
  expect(sends).toBe(2)
  expect(billing.sessions).toEqual(['pi-billing-retry', 'pi-billing-retry'])
  expect(billing.reports).toHaveLength(2)
  expect(billing.reports[0]).toMatchObject({
    credential_id: 'oauth:anthropic',
    account_id: fixtureAccountIdentity('main'),
    outcome: 'failed',
    status: 401,
    sign_in: { provider: 'anthropic', auth_method: 'original_flow' },
  })
  expect(billing.reports[1]).toMatchObject({
    credential_id: 'oauth:anthropic',
    account_id: fixtureAccountIdentity('main'),
    outcome: 'completed',
    status: 200,
    provider_response_id: 'msg_pi',
    usage: { input: 6, output: 4 },
  })
  expect(billing.reports[1]?.sign_in).toEqual({ provider: 'anthropic' })
  expect(billing.reports[0]?.attempt_id).not.toBe(
    billing.reports[1]?.attempt_id,
  )
})

for (const rejectGzip of [false, true]) {
  test(`Pi bills thread recovery and gzip recovery sends independently (gzip rejection: ${rejectGzip})`, async () => {
    const f = await fixture()
    const allReports = lifetimes.gate()
    const expectedCount = rejectGzip ? 4 : 3
    const billing = captureBilling((count) => {
      if (count === expectedCount) allReports.open()
    })
    const sent: Array<{
      thread?: { type: string }
      gzip: boolean
      body: unknown
    }> = []
    const fetchImpl = Object.assign(
      async (_input: unknown, init?: RequestInit) => {
        const gzip =
          new Headers(init?.headers).get('content-encoding') === 'gzip'
        const body = JSON.parse(
          init?.body instanceof Uint8Array
            ? gunzipSync(init.body).toString()
            : String(init?.body),
        )
        sent.push({ thread: body.thread, gzip, body })
        if (body.thread?.type === 'continue')
          return Response.json(
            {
              type: 'error',
              error: {
                type: 'not_found_error',
                details: { error_code: 'thread_not_found' },
              },
            },
            { status: 404 },
          )
        if (sent.length > 1 && rejectGzip && gzip)
          return new Response('Unsupported content-encoding: gzip', {
            status: 415,
          })
        return new Response(
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: {
              id: `msg_pi_recovery_${sent.length}`,
              content: [{ type: 'text', text: 'Answer' }],
              usage: {
                input_tokens: 2,
                output_tokens: 0,
                cache_read_input_tokens: 509281,
                cache_creation_input_tokens: 4531,
              },
            },
          })}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":391}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        )
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch
    const sessionId = `pi-billing-thread-recovery-${rejectGzip}`
    beginPiPrimaryTurn(f.path, sessionId)
    deferCleanup(() => {
      endPiPrimaryTurn(f.path, sessionId)
      forgetPiMessageThread(sessionId)
    })
    const initial: Context = {
      ...context,
      messages: [{ role: 'user', content: 'x'.repeat(9000), timestamp: 1 }],
    }
    const send = async (current: Context) => {
      const response = await __sendPiAnthropicRequestForTest(
        {
          model,
          context: current,
          storagePath: f.path,
          requestOrigin: 'agent-loop',
          streamOptions: {
            sessionId,
            onPayload: (payload) => payload,
            onResponse: () => {},
            onProviderStreamEvent: () => {},
          },
        },
        { native: f.native, fetch: fetchImpl },
      )
      await response.text()
    }
    await send(initial)
    await send({
      ...initial,
      messages: [
        ...initial.messages,
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Answer' }],
          api: 'anthropic-messages',
          provider: 'anthropic',
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: 'stop',
          timestamp: 2,
        },
        { role: 'user', content: 'Next', timestamp: 3 },
      ],
    })
    await allReports.wait
    expect(sent.map((send) => send.thread?.type)).toEqual(
      rejectGzip
        ? ['create', 'continue', 'create', 'create']
        : ['create', 'continue', 'create'],
    )
    if (rejectGzip) {
      expect(sent[2]?.gzip).toBe(true)
      expect(sent[3]?.gzip).toBe(false)
      expect(resetBillingHeaderCCH(JSON.stringify(sent[2]?.body))).toBe(
        resetBillingHeaderCCH(JSON.stringify(sent[3]?.body)),
      )
    }
    expect(billing.reports).toHaveLength(sent.length)
    expect(billing.sessions).toEqual(Array(sent.length).fill(sessionId))
    expect(
      new Set(billing.reports.map((report) => report.attempt_id)).size,
    ).toBe(sent.length)
    const failed = billing.reports.filter(({ outcome }) => outcome === 'failed')
    expect(failed.map(({ status }) => status).sort()).toEqual(
      rejectGzip ? [404, 415] : [404],
    )
    for (const report of failed) {
      expect(report).not.toHaveProperty('usage')
      expect(report).not.toHaveProperty('provider_response_id')
    }
    const rejected = { continued: false, reason: 'rejected' }
    const completed = billing.reports.filter(
      ({ outcome }) => outcome === 'completed',
    )
    expect(
      completed.map(({ provider_response_id }) => provider_response_id).sort(),
    ).toEqual(['msg_pi_recovery_1', `msg_pi_recovery_${sent.length}`])
    expect(
      completed.find(
        ({ provider_response_id }) =>
          provider_response_id === 'msg_pi_recovery_1',
      )?.cache,
    ).toMatchObject({
      chain: { continued: false, reason: 'first' },
    })
    expect(failed.find(({ status }) => status === 404)?.cache).toEqual({
      chain: { continued: true },
    })
    if (rejectGzip)
      expect(failed.find(({ status }) => status === 415)?.cache).toEqual({
        chain: rejected,
      })
    expect(
      completed.find(
        ({ provider_response_id }) =>
          provider_response_id === `msg_pi_recovery_${sent.length}`,
      ),
    ).toMatchObject({
      outcome: 'completed',
      credential_id: 'oauth:anthropic',
      provider_response_id: `msg_pi_recovery_${sent.length}`,
      usage: { input: 2, output: 391, cache_read: 509281, cache_write: 4531 },
      cache: { chain: rejected },
    })
  })
}

// The verified case shows that this reply does get a fallback send.
for (const state of ['verified', 'withdrawn'] as const)
  test(`Pi retries a refused reply only while the catalog is trusted: ${state}`, async () => {
    const trust = await catalogTrustFixture(startCatalogTrust)
    deferCleanup(() => trust.dispose())
    await trust.publish('verified')
    const f = await fixture('main-first')
    const runtime = await f.native.service()
    await runtime.updateSettings((settings) => ({
      ...settings,
      quota: { enabled: false },
    }))
    const sent: string[] = []
    const sessionId = `pi-catalog-refusal-${state}`
    beginPiPrimaryTurn(f.path, sessionId)
    deferCleanup(() => {
      endPiPrimaryTurn(f.path, sessionId)
      forgetPiMessageThread(sessionId)
    })
    const response = await __sendPiAnthropicRequestForTest(
      {
        model,
        context,
        storagePath: f.path,
        requestOrigin: 'agent-loop',
        streamOptions: {
          sessionId,
          cacheRetention: 'short',
          onResponse: () => {},
          onProviderStreamEvent: () => {},
        },
      },
      {
        native: f.native,
        fetch: Object.assign(
          async (_input: unknown, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body))
            sent.push(body.model)
            await trust.publish(state)
            return new Response(
              [
                {
                  type: 'message_start',
                  message: {
                    id: 'msg_refused',
                    model: body.model,
                    usage: { input_tokens: 8 },
                  },
                },
                {
                  type: 'message_delta',
                  delta: {
                    stop_reason: 'refusal',
                    stop_details: {
                      type: 'refusal',
                      category: 'cyber',
                      fallback_credit_token: 'fixture-credit',
                    },
                  },
                  usage: { output_tokens: 1 },
                },
                { type: 'message_stop' },
              ]
                .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                .join(''),
              { headers: { 'content-type': 'text/event-stream' } },
            )
          },
          { preconnect: originalFetch.preconnect },
        ) as typeof fetch,
      },
    )
    expect(await response.text()).toContain('"stop_reason":"refusal"')
    expect(sent).toEqual(
      state === 'withdrawn' ? [model.id] : [model.id, 'claude-opus-4-8'],
    )
  })

for (const scenario of [
  'first',
  'stateless',
  'auxiliary',
  'auxiliary without cache',
  'metered',
] as const) {
  test(`Pi billing reports the physical refusal fallback cache chain: ${scenario}`, async () => {
    const metered = scenario === 'metered'
    const f = await fixture('main-first', false, metered)
    const billing = captureBilling()
    const runtime = await f.native.service()
    await runtime.updateSettings((settings) => ({
      ...settings,
      quota: { enabled: false },
    }))
    const stateless = scenario === 'stateless'
    if (stateless) {
      f.rows[0] = row('oauth:anthropic', '04c0845c-5593-4f4a-ba51-24a709517193')
      await runtime.vault.refresh()
    }
    const auxiliary = scenario.startsWith('auxiliary')
    const noCache = scenario !== 'auxiliary'
    const snapshot = await f.native.view()
    const apiAccount = metered
      ? snapshot.accounts.find(({ id }) => id === 'paid')
      : undefined
    if (metered) expect(apiAccount?.type).toBe('api')
    const target = 'claude-opus-4-8'
    const sent: { model: string; thread?: { type: string } }[] = []
    const fetchImpl = Object.assign(
      async (_input: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        sent.push(body)
        if (stateless && sent.length === 1)
          return Response.json(
            {
              error: {
                type: 'invalid_request_error',
                details: { error_code: 'thread_unsupported_request' },
              },
            },
            { status: 400 },
          )
        const refused = !metered && body.model === model.id
        const events = [
          {
            type: 'message_start',
            message: {
              id: `msg_pi_cache_chain_${sent.length}`,
              model: body.model,
              usage: { input_tokens: 8 },
            },
          },
          ...(refused
            ? []
            : [
                {
                  type: 'content_block_start',
                  index: 0,
                  content_block: { type: 'text', text: '' },
                },
                {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: 'fallback answer' },
                },
                { type: 'content_block_stop', index: 0 },
              ]),
          {
            type: 'message_delta',
            delta: refused
              ? {
                  stop_reason: 'refusal',
                  stop_details: {
                    type: 'refusal',
                    category: 'cyber',
                    fallback_credit_token: 'fixture-credit',
                  },
                }
              : { stop_reason: 'end_turn' },
            usage: { output_tokens: 1 },
          },
          { type: 'message_stop' },
        ]
        return new Response(
          events
            .map(
              (event) =>
                `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
            )
            .join(''),
          {
            headers: { 'content-type': 'text/event-stream' },
          },
        )
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch
    const sessionId = `pi-refusal-cache-chain-${scenario.replaceAll(' ', '-')}`
    beginPiPrimaryTurn(f.path, sessionId)
    deferCleanup(() => {
      endPiPrimaryTurn(f.path, sessionId)
      forgetPiMessageThread(sessionId)
    })
    const response = await __sendPiAnthropicRequestForTest(
      {
        model,
        context,
        apiAccount,
        storagePath: f.path,
        requestOrigin: 'agent-loop',
        routingChoice:
          scenario === 'first'
            ? { ...answered(routingMain), paidCredits: true }
            : undefined,
        streamOptions: {
          sessionId,
          cacheRetention: 'short',
          onPayload: (payload) =>
            noCache
              ? JSON.parse(
                  JSON.stringify(payload, (key, value) =>
                    key === 'cache_control' ? undefined : value,
                  ),
                )
              : payload,
          ...(!auxiliary && {
            onResponse: () => {},
            onProviderStreamEvent: () => {},
          }),
        },
      },
      {
        native: f.native,
        fetch: fetchImpl,
      },
    )
    expect(await response.text()).toContain('fallback answer')
    await Bun.sleep(10)
    expect(sent.map((body) => [body.model, body.thread?.type])).toEqual(
      metered
        ? [[model.id, undefined]]
        : stateless
          ? [
              [model.id, 'create'],
              [model.id, undefined],
              [target, undefined],
            ]
          : auxiliary
            ? [
                [model.id, undefined],
                [target, undefined],
              ]
            : [
                [model.id, 'create'],
                [target, 'create'],
              ],
    )
    const first = { continued: false, reason: 'first' }
    const rejected = { continued: false, reason: 'rejected' }
    const notChained = { continued: false, reason: 'not_chained' }
    const chains = metered
      ? [undefined]
      : stateless
        ? [first, rejected, rejected]
        : scenario === 'auxiliary'
          ? [notChained, notChained]
          : scenario === 'first'
            ? [first, first]
            : [undefined, undefined]
    expect(
      billing.reports.map(({ model, cache }) => [
        model,
        (cache as { chain?: unknown } | undefined)?.chain,
      ]),
    ).toEqual(sent.map((send, i) => [send.model, chains[i]]))
    expect(billing.reports.map((report) => report.paid_credits)).toEqual(
      sent.map(() => (scenario === 'first' ? true : undefined)),
    )
    if (scenario === 'first')
      for (const report of billing.reports)
        expect(report.cache).not.toHaveProperty('ttl_ms')
    if (metered)
      expect(billing.reports[0]?.cache).toEqual({ warming: { on: false } })
    for (const report of billing.reports)
      expect(report).not.toHaveProperty('cacheChain')
    if (metered) expect(billing.reports[0]).not.toHaveProperty('sign_in')
  })
}

test('Pi bills a model response and its keep-warm under the owning real session', async () => {
  const f = await fixture()
  Object.assign(f.rows[0]!, {
    providerIds: ['other', 'anthropic'],
    authMethod: 'warm_flow',
  })
  const routing = forkRouting(async () => ({
    ...routingMain,
    paid_credits: true,
  }))
  await sendAndPrewarm(f, 'claude-fable-5-1')
  await Bun.sleep(10)
  expect(routing.requests.map((request) => request.paid_credits)).toEqual([
    true,
  ])
  const bills = routing.reports.filter(
    ({ payload }) => payload.kind === 'billing',
  )
  expect(bills.map(({ sessionId }) => sessionId)).toEqual([
    'pi-prewarm-betas-claude-fable-5-1',
    'pi-prewarm-betas-claude-fable-5-1',
  ])
  expect(bills).toHaveLength(2)
  expect(bills[0]?.payload).toMatchObject({
    credential_id: 'oauth:anthropic',
    account_id: fixtureAccountIdentity('main'),
    outcome: 'completed',
    paid_credits: true,
    sign_in: { provider: 'anthropic', auth_method: 'warm_flow' },
    usage: { input: 1, output: 1 },
  })
  expect(bills[1]?.payload).toMatchObject({
    credential_id: 'oauth:anthropic',
    account_id: fixtureAccountIdentity('main'),
    request_kind: 'keep_warm',
    outcome: 'completed',
    sign_in: { provider: 'anthropic', auth_method: 'warm_flow' },
    usage: { input: 1 },
    cache: { ttl_ms: 300_000, warming: { on: true } },
  })
  expect(bills[1]?.payload).not.toHaveProperty('paid_credits')
})

for (const cacheKeepEnabled of [true, false]) {
  test(`Pi keeps accepted cache activity but ends untracked real turns with CacheKeep ${cacheKeepEnabled ? 'on' : 'off'}`, async () => {
    const f = await fixture()
    const runtime = await f.native.service()
    await runtime.updateSettings((settings) => ({
      ...settings,
      quota: { enabled: false },
      claudeCache: { enabled: true, mode: 'hybrid' },
      cacheKeep: { enabled: cacheKeepEnabled, always: true },
    }))
    const acceptedAt = Date.now()
    const keep = new CacheKeepManager({
      now: () => acceptedAt,
      loadStorage: async () => (await runtime.read()).policyStorage,
      setIntervalImpl: (() => ({
        unref() {},
      })) as unknown as typeof setInterval,
      clearIntervalImpl: (() => {}) as typeof clearInterval,
    })
    deferCleanup(() => keep.stop())
    const sessionId = 'pi-accepted-only'
    sessionCacheActivity.forget(sessionId)
    deferCleanup(() => sessionCacheActivity.forget(sessionId))
    let status = 200
    let failure: 'throw' | 'abort' | undefined
    const abort = new AbortController()
    const fetchImpl = (async () => {
      if (failure === 'abort') abort.abort()
      if (failure) throw new TypeError('synthetic transport failure')
      return new Response('{}', { status })
    }) as unknown as typeof fetch
    const send = (systemPrompt: string) =>
      __sendPiAnthropicRequestForTest(
        {
          model,
          context: { ...context, systemPrompt },
          storagePath: f.path,
          streamOptions: { sessionId, signal: abort.signal },
        },
        { fetch: fetchImpl, cacheKeep: keep },
      )
    await (await send('accepted')).text()
    const before = keep.trackedRequest(sessionId)
    const facts = keep.registrySessions()
    if (cacheKeepEnabled)
      expect(facts).toMatchObject([
        {
          id: sessionId,
          ttlMs: 3_600_000,
          lastTouchAt: acceptedAt,
          lastTouchKind: 'response',
          cacheExpiresAt: acceptedAt + 3_600_000,
        },
      ])
    else expect(facts).toEqual([])
    if (cacheKeepEnabled) expect(before).toBeDefined()
    else expect(before).toBeUndefined()
    const cacheExpiry = sessionCacheActivity.holdUntil(
      sessionId,
      'main',
      Date.now(),
      'max',
    )
    expect(cacheExpiry).toBeGreaterThan(Date.now() + 55 * 60_000)
    for (status of [400, 413, 429, 500]) {
      await (await send('rejected')).text()
      expect(keep.trackedRequest(sessionId)).toBeUndefined()
      expect(keep.trackedCount()).toBe(0)
      expect(
        sessionCacheActivity.holdUntil(sessionId, 'main', Date.now(), 'max'),
      ).toBe(cacheExpiry)
    }
    failure = 'throw'
    await expect(send('transport error')).rejects.toThrow(
      'synthetic transport failure',
    )
    expect(keep.trackedRequest(sessionId)).toBeUndefined()
    failure = undefined
    status = 201
    await (await send('accepted next step')).text()
    if (cacheKeepEnabled)
      expect(await keep.trackedRequest(sessionId)?.body.text()).toContain(
        'accepted next step',
      )
    const nextExpiry = sessionCacheActivity.holdUntil(
      sessionId,
      'main',
      Date.now(),
      'max',
    )
    failure = 'abort'
    await expect(send('aborted')).rejects.toThrow()
    expect(keep.trackedRequest(sessionId)).toBeUndefined()
    expect(
      sessionCacheActivity.holdUntil(sessionId, 'main', Date.now(), 'max'),
    ).toBe(nextExpiry)
  })
}

test('a Pi request lease skips a due warm and its aborted request finally retires the old target', async () => {
  const f = await fixture()
  const runtime = await f.native.service()
  await runtime.updateSettings((settings) => ({
    ...settings,
    quota: { enabled: false },
    claudeCache: { enabled: true, mode: 'hybrid' },
    cacheKeep: { enabled: true, always: true },
  }))
  let now = Date.now()
  let warms = 0
  const keep = new CacheKeepManager({
    now: () => now,
    loadStorage: async () => (await runtime.read()).policyStorage,
    fetchImpl: (async () => {
      warms++
      return Response.json({ usage: { cache_read_input_tokens: 100 } })
    }) as unknown as typeof fetch,
    setIntervalImpl: (() => ({ unref() {} })) as unknown as typeof setInterval,
    clearIntervalImpl: (() => {}) as typeof clearInterval,
  })
  deferCleanup(() => keep.dispose())
  const sessionId = 'pi-real-turn-busy-abort'
  deferCleanup(() => sessionCacheActivity.forget(sessionId))
  await (
    await __sendPiAnthropicRequestForTest(
      { model, context, storagePath: f.path, streamOptions: { sessionId } },
      {
        native: f.native,
        cacheKeep: keep,
        fetch: (async () => Response.json({})) as unknown as typeof fetch,
      },
    )
  ).text()
  now = keep.trackedSessions()[0]!.nextPrewarmAt
  await keep.tick()
  expect(warms).toBe(1)
  const entered = lifetimes.gate()
  const release = lifetimes.gate()
  const abort = new AbortController()
  const sending = __sendPiAnthropicRequestForTest(
    {
      model,
      context,
      storagePath: f.path,
      streamOptions: { sessionId, signal: abort.signal },
    },
    {
      native: f.native,
      cacheKeep: keep,
      fetch: (async () => {
        entered.open()
        await release.wait
        abort.signal.throwIfAborted()
        return Response.json({})
      }) as unknown as typeof fetch,
    },
  ).catch((error) => error)
  await entered.wait
  try {
    now = keep.trackedSessions()[0]!.nextPrewarmAt
    await keep.tick()
    expect(warms).toBe(1)
    abort.abort()
    release.open()
    expect(await sending).toBeInstanceOf(Error)
    expect(keep.trackedCount()).toBe(0)
    await keep.tick()
    expect(warms).toBe(1)
  } finally {
    abort.abort()
    release.open()
    await sending
  }
})

// Sends one model request through Pi's real stream path, then replays its
// captured URL, headers and body through Pi's CacheKeep prewarm, recording
// both outbound requests. CacheKeep rebuilds the prewarm headers itself, so a
// beta the model request needed but the prewarm forgot shows up as a
// difference between the two captures.
async function sendAndPrewarm(
  f: Awaited<ReturnType<typeof fixture>>,
  modelId: string,
  effortTransitions?: Array<{
    afterAssistantMessages: number
    effort: 'low' | 'high'
  }>,
  replayThinking = false,
) {
  const sent: Array<{ url: string; headers: Headers; body: string }> = []
  globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      if (!String(input).includes('/v1/messages'))
        throw new Error('unexpected Pi request destination')
      sent.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: String(init?.body),
      })
      return sent.length === 1
        ? success()
        : new Response(JSON.stringify({ usage: { input_tokens: 1 } }))
    },
    { preconnect: originalFetch.preconnect },
  )
  const conversation: Context = {
    systemPrompt: 'Test',
    tools: [],
    messages: [
      { role: 'user', content: 'first', timestamp: 0 },
      {
        role: 'assistant',
        provider: 'anthropic',
        api: 'anthropic-messages',
        model: modelId,
        content: [
          ...(replayThinking
            ? [
                {
                  type: 'thinking' as const,
                  thinking: 'reasoning',
                  thinkingSignature: 'signature',
                },
              ]
            : []),
          { type: 'text', text: 'first answer' },
        ],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: 0,
      },
      { role: 'user', content: 'second', timestamp: 0 },
    ],
  }
  const result = await streamCortexKitAnthropic(
    { ...model, id: modelId },
    conversation,
    { sessionId: `pi-prewarm-betas-${modelId}`, reasoning: 'high' },
    effortTransitions,
  ).result()
  expect(result.stopReason).toBe('stop')
  const [main] = sent
  if (!main) throw new Error('Pi sent no model request')
  const prewarm = await __prewarmPiCacheKeepForTest({
    sessionId: `pi-prewarm-betas-${modelId}`,
    url: main.url,
    headers: main.headers,
    bodyText: main.body,
    oauthAccountId: 'main',
    oauthAccountIdentity: fixtureAccountIdentity('main'),
    accountStoragePath: f.path,
  })
  expect(prewarm.ok).toBe(true)
  expect(sent).toHaveLength(2)
  const warm = sent[1]!
  expect(JSON.parse(warm.body).thread).toBeUndefined()
  const betas = (headers: Headers) =>
    (headers.get('anthropic-beta') ?? '').split(',')
  return {
    main: { ...main, betas: betas(main.headers), json: JSON.parse(main.body) },
    warm: { ...warm, betas: betas(warm.headers), json: JSON.parse(warm.body) },
  }
}

test('Pi keeps the thread on a tool step after the first thinking block', async () => {
  const f = await fixture()
  const sessionId = 'pi-thinking-thread'
  deferCleanup(() => {
    endPiPrimaryTurn(f.path, sessionId)
    forgetPiMessageThread(sessionId)
  })
  const modelId = 'claude-opus-5-6'
  const sent: Array<Record<string, unknown> & { messages: unknown[] }> = []
  const thinking = { thinking: 'plan', signature: 'signed-plan' }
  globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      if (!String(input).includes('/v1/messages'))
        throw new Error('unexpected Pi request destination')
      sent.push(JSON.parse(String(init?.body)))
      const events = [
        {
          type: 'message_start',
          message: { id: 'msg_pi_thinking', usage: { input_tokens: 1 } },
        },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: thinking.thinking },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: thinking.signature },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'Read',
            input: {},
          },
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"path":"a"}' },
        },
        { type: 'content_block_stop', index: 1 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'tool_use' },
          usage: { output_tokens: 1 },
        },
        { type: 'message_stop' },
      ]
      return new Response(
        events
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(''),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
    { preconnect: originalFetch.preconnect },
  )
  const conversation: Context = {
    systemPrompt: 'Test',
    tools: [
      {
        name: 'read',
        description: 'Read a file',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    ],
    messages: [{ role: 'user', content: 'Read the file', timestamp: 0 }],
  }
  const send = (messages: Context['messages']) => {
    beginPiPrimaryTurn(f.path, sessionId)
    return streamCortexKitAnthropic(
      { ...model, id: modelId },
      { ...conversation, messages },
      {
        sessionId,
        onPayload: (payload) => payload,
        onResponse: () => {},
        onProviderStreamEvent: () => {},
      },
      undefined,
      undefined,
      'agent-loop',
    ).result()
  }
  const reply = await send(conversation.messages)
  expect(reply.stopReason).toBe('toolUse')
  await send([
    ...conversation.messages,
    reply,
    {
      role: 'toolResult',
      toolCallId: 'toolu_1',
      toolName: 'read',
      content: [{ type: 'text', text: 'file' }],
      isError: false,
      timestamp: 1,
    },
  ])
  expect(sent).toHaveLength(2)
  expect(sent[0]?.thinking).toEqual({
    type: 'adaptive',
    display: 'summarized',
    block_binding: { prefix_mismatch_behavior: 'drop_block' },
  })
  expect(sent[1]?.thinking).toEqual(sent[0]?.thinking)
  expect(sent[1]?.thread).toEqual({
    type: 'continue',
    previous_message_id: 'msg_pi_thinking',
  })
  expect(sent[1]?.messages).toHaveLength(1)
})

const hasEffortMarker = (body: { messages: Array<{ role?: string }> }) =>
  body.messages.some((message) => message.role === 'system')

// The prewarm adds the extended cache TTL beta to what the model request
// sent. These bodies have the full agent shape, whose Claude Code beta list
// already includes that beta, so the prewarm must send the model request's
// beta header byte for byte, and the same value for every other header.
// Authorization and the per-request id are minted for each send and are
// excluded.
function expectPrewarmHeadersMatchModelRequest(
  main: { headers: Headers; betas: string[] },
  warm: { headers: Headers; betas: string[] },
) {
  expect(main.betas).toContain(CACHE_KEEP_EXTENDED_TTL_BETA)
  expect(warm.betas).toEqual(
    main.betas.filter((beta) => beta !== 'message-threads-2026-08-12'),
  )
  expect(warm.betas).not.toContain('message-threads-2026-08-12')
  const others = (headers: Headers) =>
    [...headers.entries()].filter(
      ([name]) =>
        name !== 'anthropic-beta' &&
        name !== 'authorization' &&
        name !== 'x-client-request-id',
    )
  expect(others(warm.headers)).toEqual(others(main.headers))
}

test('Pi CacheKeep prewarm preserves thinking block binding and carries its beta', async () => {
  const f = await fixture()
  await (await f.native.service()).updateSettings((settings) => ({
    ...settings,
    thinkingBinding: { prefixMismatchBehavior: 'drop_block' },
  }))
  const { main, warm } = await sendAndPrewarm(
    f,
    'claude-fable-5-2',
    undefined,
    true,
  )
  expect(main.json.thinking.block_binding).toEqual({
    prefix_mismatch_behavior: 'drop_block',
  })
  expect(warm.json.max_tokens).toBe(0)
  expect(warm.json.thinking).toEqual(main.json.thinking)
  expect(warm.json.messages).toEqual(main.json.messages)
  expect(warm.betas).toContain('thinking-binding-controls-2026-08-01')
  expectPrewarmHeadersMatchModelRequest(main, warm)
})

test('Pi CacheKeep prewarm of a Fable 5.1 body with effort markers sends the per-turn control beta', async () => {
  const f = await fixture()
  const { main, warm } = await sendAndPrewarm(f, 'claude-fable-5-1', [
    { afterAssistantMessages: 0, effort: 'low' },
    { afterAssistantMessages: 1, effort: 'high' },
  ])
  expect(hasEffortMarker(main.json)).toBe(true)
  expect(hasEffortMarker(warm.json)).toBe(true)
  expect(main.betas).toContain(PER_TURN_CONTROL_BETA)
  expect(warm.betas).toContain(PER_TURN_CONTROL_BETA)
  expect(main.betas).not.toContain('mid-conversation-output-config-2026-07-01')
  expect(warm.betas).not.toContain('mid-conversation-output-config-2026-07-01')
  expect(warm.betas).not.toContain('mid-conversation-system-2026-04-07')
  expectPrewarmHeadersMatchModelRequest(main, warm)
})

test('Pi CacheKeep prewarm of a Fable 5.1 body without effort markers sends the model request betas', async () => {
  const f = await fixture()
  const { main, warm } = await sendAndPrewarm(f, 'claude-fable-5-1')
  expect(hasEffortMarker(main.json)).toBe(false)
  expect(hasEffortMarker(warm.json)).toBe(false)
  // Every OAuth Fable 5.1 model request carries this beta, markers or not.
  expect(main.betas).toContain(PER_TURN_CONTROL_BETA)
  expect(warm.betas).toContain(PER_TURN_CONTROL_BETA)
  expectPrewarmHeadersMatchModelRequest(main, warm)
})

test('Pi CacheKeep prewarm of an Opus 5.5 body with effort markers keeps the per-turn control beta', async () => {
  const f = await fixture()
  const { main, warm } = await sendAndPrewarm(f, 'claude-opus-5-5', [
    { afterAssistantMessages: 0, effort: 'low' },
    { afterAssistantMessages: 1, effort: 'high' },
  ])
  expect(hasEffortMarker(main.json)).toBe(true)
  expect(hasEffortMarker(warm.json)).toBe(true)
  expect(warm.betas).toContain(PER_TURN_CONTROL_BETA)
  expect(warm.betas).not.toContain('mid-conversation-output-config-2026-07-01')
  expectPrewarmHeadersMatchModelRequest(main, warm)
})

registerTest.each([200, 401])(
  'Pi WebSocket relay retries a strict-newer native receipt once and reports every rejected version; final status %i',
  wrapBody(async (finalStatus) =>
    trackPiTestBody(
      (async () => {
        const f = await fixture()
        let version = 1
        const sent: string[] = []
        f.client.getScoped = async ({ credentialId }) => ({
          credentialId,
          accountId: fixtureAccountIdentity('main'),
          material: `pi-ws-v${version}`,
          recordVersion: version,
          expiresAtMs: Date.now() + 600_000,
        })
        const sse = await success().text()
        const server = Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          fetch: (request, server) =>
            server.upgrade(request)
              ? undefined
              : new Response('unexpected HTTP', { status: 500 }),
          websocket: {
            open: (socket) => {
              socket.send(
                JSON.stringify({ type: 'ready', protocol: 2, state: null }),
              )
            },
            message: (socket, data) => {
              const payload = JSON.parse(String(data)) as {
                id: string
                upstream: { headers: Record<string, string> }
              }
              const token = payload.upstream.headers.authorization ?? ''
              sent.push(token)
              const status = token === 'Bearer pi-ws-v1' ? 401 : finalStatus
              version = 2
              socket.send(
                JSON.stringify({
                  type: 'response_start',
                  id: payload.id,
                  status,
                  headers: { 'content-type': 'text/event-stream' },
                }),
              )
              if (status === 200)
                socket.send(
                  JSON.stringify({
                    type: 'chunk',
                    id: payload.id,
                    base64: Buffer.from(sse).toString('base64'),
                  }),
                )
              socket.send(JSON.stringify({ type: 'done', id: payload.id }))
            },
          },
        })
        const abort = new AbortController()
        const deadline = setTimeout(() => abort.abort(), 4_000)
        try {
          await (await getPiNativeRuntime(f.path).service()).updateRelay({
            enabled: true,
            url: server.url.href,
            token: 'synthetic-ws-relay-secret',
            transport: 'websocket',
            fallbackToDirect: false,
          })
          const result = await streamCortexKitAnthropic(model, context, {
            sessionId: `pi-ws-${finalStatus}`,
            signal: abort.signal,
          }).result()
          expect(result.stopReason).toBe(finalStatus === 200 ? 'stop' : 'error')
          expect(sent).toEqual(['Bearer pi-ws-v1', 'Bearer pi-ws-v2'])
          expect(
            f.reports.map((report) => [
              report.recordVersion,
              report.reporterSource,
            ]),
          ).toEqual(
            finalStatus === 200
              ? [[1, 'relay_status_field']]
              : [
                  [1, 'relay_status_field'],
                  [2, 'relay_status_field'],
                ],
          )
        } finally {
          clearTimeout(deadline)
          abort.abort()
          server.stop(true)
        }
      })(),
    ),
  ),
)

test('Pi WebSocket reconnect authorizes the replacement physical attempt without reporting a transport failure', () =>
  trackPiTestBody(
    (async () => {
      const f = await fixture()
      const sent: string[] = []
      const sse = await success().text()
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, server) =>
          server.upgrade(request)
            ? undefined
            : new Response('unexpected HTTP', { status: 500 }),
        websocket: {
          open: (socket) => {
            socket.send(
              JSON.stringify({ type: 'ready', protocol: 2, state: null }),
            )
          },
          message: (socket, data) => {
            const payload = JSON.parse(String(data)) as {
              id: string
              body?: string
              upstream: { headers: Record<string, string> }
            }
            if (payload.body)
              expect(JSON.parse(payload.body).thread).toBeUndefined()
            sent.push(payload.upstream.headers.authorization ?? '')
            if (sent.length === 1) {
              socket.close(1011, 'interrupted before upstream')
              return
            }
            socket.send(
              JSON.stringify({
                type: 'response_start',
                id: payload.id,
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
              }),
            )
            socket.send(
              JSON.stringify({
                type: 'chunk',
                id: payload.id,
                base64: Buffer.from(sse).toString('base64'),
              }),
            )
            socket.send(JSON.stringify({ type: 'done', id: payload.id }))
          },
        },
      })
      const abort = new AbortController()
      const deadline = setTimeout(() => abort.abort(), 4_000)
      try {
        await (await getPiNativeRuntime(f.path).service()).updateRelay({
          enabled: true,
          url: server.url.href,
          token: 'synthetic-ws-reconnect-secret',
          transport: 'websocket',
          fallbackToDirect: false,
        })
        expect(
          (
            await streamCortexKitAnthropic(model, context, {
              sessionId: 'pi-ws-reconnect',
              signal: abort.signal,
            }).result()
          ).stopReason,
        ).toBe('stop')
        expect(sent).toEqual([
          'Bearer vault-test-access-1',
          'Bearer vault-test-access-2',
        ])
        expect(f.gets).toHaveLength(2)
        expect(f.reports).toEqual([])
      } finally {
        clearTimeout(deadline)
        abort.abort()
        server.stop(true)
      }
    })(),
  ))

test('Pi refuses an unchanged native vault version after 401 without local or paid API rescue', async () => {
  const f = await fixture()
  f.client.getScoped = async ({ credentialId }) => ({
    credentialId,
    accountId: fixtureAccountIdentity('main'),
    material: 'synthetic-unchanged-vault-access',
    recordVersion: 1,
    expiresAtMs: Date.now() + 600_000,
  })
  let sends = 0
  globalThis.fetch = Object.assign(
    async () => {
      sends++
      return new Response('same version rejected', { status: 401 })
    },
    { preconnect: originalFetch.preconnect },
  )
  expect(
    (
      await streamCortexKitAnthropic(model, context, {
        apiKey: 'synthetic-host-rescue',
      }).result()
    ).stopReason,
  ).toBe('error')
  expect(sends).toBe(1)
  expect(f.reports.map((report) => report.recordVersion)).toEqual([1])
})

registerTest.each([
  'https://unapproved.invalid/v1',
  'http://api.anthropic.com',
  'https://user:password@api.anthropic.com/v1',
  'https://api.anthropic.com:8443/v1',
  'blob:https://api.anthropic.com/opaque',
  'not a URL',
])(
  'Pi rejects native OAuth recipient %s before authorization or dispatch',
  wrapBody(async (baseUrl) => {
    const f = await fixture()
    let sends = 0
    globalThis.fetch = Object.assign(
      async () => {
        sends++
        return success()
      },
      { preconnect: originalFetch.preconnect },
    )
    const result = await streamCortexKitAnthropic(
      { ...model, baseUrl },
      context,
    ).result()
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toContain('official Anthropic HTTPS origin')
    expect(f.gets).toEqual([])
    expect(sends).toBe(0)
  }),
)

test('Pi accepts the official versioned OAuth endpoint with redirects disabled', async () => {
  const f = await fixture()
  const requests: Array<{
    url: string
    redirect: RequestInit['redirect']
  }> = []
  globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      requests.push({ url: String(input), redirect: init?.redirect })
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  expect(
    (
      await streamCortexKitAnthropic(
        { ...model, baseUrl: 'https://api.anthropic.com/v1' },
        context,
      ).result()
    ).stopReason,
  ).toBe('stop')
  expect(requests).toEqual([
    {
      url: 'https://api.anthropic.com/v1/messages?beta=true',
      redirect: 'error',
    },
  ])
  expect(f.gets).toHaveLength(1)
})

test('Pi refuses a foreign CacheKeep target before authorizing a native receipt', async () => {
  const f = await fixture()
  let sends = 0
  globalThis.fetch = Object.assign(
    async () => {
      sends++
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const result = await __prewarmPiCacheKeepForTest({
    sessionId: 'pi-foreign-prewarm',
    url: 'https://unapproved.invalid/v1/messages',
    headers: new Headers(),
    bodyText: JSON.stringify({ model: model.id, max_tokens: 0, messages: [] }),
    oauthAccountId: 'main',
    oauthAccountIdentity: fixtureAccountIdentity('main'),
    accountStoragePath: f.path,
  })
  expect(result.ok).toBe(false)
  expect(f.gets).toEqual([])
  expect(sends).toBe(0)
})

test('Pi does not resend a confirmed weekly refusal in another session', async () => {
  await fixture()
  let sends = 0
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      if (!String(input).includes('/v1/messages'))
        throw new Error('Unexpected non-message request')
      sends++
      if (sends > 1) return success()
      return new Response('{}', {
        status: 429,
        headers: {
          'anthropic-ratelimit-unified-7d-status': 'rejected',
          'anthropic-ratelimit-unified-7d-reset': String(
            Math.floor(Date.now() / 1000) + 3 * 60 * 60,
          ),
        },
      })
    },
    { preconnect: originalFetch.preconnect },
  )
  const first = await streamCortexKitAnthropic(model, context, {
    sessionId: 'pi-weekly-refusal-first',
  }).result()
  expect(first.stopReason).toBe('error')
  expect(sends).toBe(1)

  const later = await streamCortexKitAnthropic(model, context, {
    sessionId: 'pi-weekly-refusal-later',
  }).result()
  expect(sends).toBe(1)
  expect(later.stopReason).toBe('error')
})

registerTest.each([
  { name: 'Fable', id: 'claude-fable-5-1', allowed: false },
  { name: 'Sonnet', id: 'claude-sonnet-5-5', allowed: true },
])(
  'Pi final native vault admission rechecks the pending request model: $name',
  wrapBody((requested) =>
    trackPiTestBody(
      (async () => {
        const f = await fixture()
        const runtime = await getPiNativeRuntime(f.path).service()
        const receipt = await runtime.authorizeVault('main')
        const checkedAt = Date.now()
        const quota = (remaining: number, at: number) => ({
          accountIdentity: fixtureAccountIdentity('main'),
          checkedAt: at,
          source: 'poll' as const,
          five_hour: { usedPercent: 0, remainingPercent: 100, checkedAt: at },
          seven_day: { usedPercent: 0, remainingPercent: 100, checkedAt: at },
          scoped: [
            {
              id: 'fable-weekly',
              title: 'Fable weekly',
              modelName: 'Fable',
              usedPercent: 100 - remaining,
              remainingPercent: remaining,
              checkedAt: at,
            },
          ],
        })
        expect(
          await runtime.vault.publish(receipt, {
            quota: quota(100, checkedAt),
          }),
        ).toBe(true)
        await runtime.updateSettings((settings) => ({
          ...settings,
          killswitch: {
            enabled: true,
            main: { five_hour: 5, seven_day: 10, scoped: 0 },
          },
        }))
        let entered: () => void = () => {}
        let release: () => void = () => {}
        const pending = new Promise<void>((resolve) => {
          entered = resolve
        })
        const resume = new Promise<void>((resolve) => {
          release = resolve
        })
        const get = f.client.getScoped
        f.client.getScoped = async (input) => {
          entered()
          await resume
          return get(input)
        }
        const sent: string[] = []
        globalThis.fetch = Object.assign(
          async (input: Parameters<typeof fetch>[0]) => {
            sent.push(String(input))
            if (!String(input).includes('/v1/messages'))
              throw new Error(
                'Unexpected quota dispatch in final admission control',
              )
            return success()
          },
          { preconnect: originalFetch.preconnect },
        )
        const response = streamCortexKitAnthropic(
          { ...model, id: requested.id, name: requested.name },
          context,
        ).result()
        try {
          await pending
          expect(
            await runtime.vault.publish(receipt, {
              quota: quota(0, checkedAt + 1),
            }),
          ).toBe(true)
        } finally {
          release()
        }
        const result = await response
        expect(result.stopReason).toBe(requested.allowed ? 'stop' : 'error')
        expect(sent).toEqual(
          requested.allowed
            ? ['https://api.anthropic.com/v1/messages?beta=true']
            : [],
        )
        expect(f.reports).toEqual([])
      })(),
    ),
  ),
)

async function vaultWarmHintFixture() {
  const f = await fixture('sticky-balanced')
  f.rows.push(row('oauth:anthropic:work', fixtureAccountIdentity('work')))
  const runtime = await f.native.service()
  await runtime.vault.refresh()
  const bodies: string[] = []
  globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.includes('/api/oauth/usage'))
        return Response.json({
          five_hour: { utilization: 20 },
          seven_day: { utilization: 20 },
        })
      if (!url.includes('/v1/messages'))
        throw new Error('Unexpected warm hint fixture request')
      const body = init?.body
      if (typeof body !== 'string' && !(body instanceof Uint8Array))
        throw new Error('Missing model request bytes')
      bodies.push(
        new Headers(init?.headers).get('content-encoding') === 'gzip'
          ? gunzipSync(body).toString()
          : typeof body === 'string'
            ? body
            : Buffer.from(body).toString(),
      )
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const key = Symbol.for('cortexkit.routing')
  const globals = globalThis as Record<symbol, unknown>
  const previous = globals[key]
  const requests: Record<string, unknown>[] = []
  let answer: unknown = {
    account_id: fixtureAccountIdentity('main'),
    credential_id: 'oauth:anthropic',
  }
  globals[key] = () => ({
    accountFor: async (request: Record<string, unknown>) => {
      requests.push(request)
      return answer
    },
  })
  deferCleanup(() => {
    if (previous === undefined) delete globals[key]
    else globals[key] = previous
  })
  const sessionId = 'pi-warm-hint'
  deferCleanup(() => sessionCacheActivity.forget(sessionId))
  const send = () =>
    streamCortexKitAnthropic(model, context, {
      sessionId,
    }).result()
  return {
    ...f,
    runtime,
    bodies,
    requests,
    send,
    sessionId,
    noAdvice: () => {
      answer = null
    },
  }
}

function expectedVaultRoutingAsk(includePrimary: boolean) {
  const primary = {
    account_id: fixtureAccountIdentity('main'),
    credential_id: 'oauth:anthropic',
  }
  const work = {
    account_id: fixtureAccountIdentity('work'),
    credential_id: 'oauth:anthropic:work',
  }
  return {
    provider: 'anthropic',
    modelId: model.id,
    request_id: expect.any(String),
    refusals: true,
    waits_for_capacity: true,
    paid_credits: true,
    candidates: {
      // Only the digest sorts the pairs; the wire array stays in fixture order.
      view_digest: includePrimary
        ? 'a16c4e0158d4c41bc1287f115ff4bef300c8aafe39a84b9cfb429df2633a756c'
        : 'bc478767e59d442751d6d01662ef933c889a861191cb31d2f8facfb5e89f45e4',
      accounts: includePrimary ? [primary, work] : [work],
    },
  }
}

test('Pi sends its pinned vault warm credential on every model request without changing request bytes', async () => {
  const f = await vaultWarmHintFixture()
  expect((await f.send()).stopReason).toBe('stop')
  f.noAdvice()
  expect((await f.send()).stopReason).toBe('stop')
  expect((await f.send()).stopReason).toBe('stop')
  const plain = expectedVaultRoutingAsk(true)
  // Only the first ask comes from a session with no pinned account.
  expect(f.requests).toEqual([
    { ...plain, waits_for_selection: true },
    { ...plain, warm_credential: 'oauth:anthropic' },
    { ...plain, warm_credential: 'oauth:anthropic' },
  ])
  expect(f.bodies).toHaveLength(3)
  expect(f.bodies[1]).toBe(f.bodies[0])
  expect(f.bodies[2]).toBe(f.bodies[0])
})

test('Pi hints the account with live cache activity instead of the pin', async () => {
  const f = await vaultWarmHintFixture()
  expect((await f.send()).stopReason).toBe('stop')
  const warm = (await f.runtime.read()).accounts.find(
    (account) => account.credentialId === 'oauth:anthropic:work',
  )
  if (!warm) throw new Error('Missing fixture fallback')
  sessionCacheActivity.record(f.sessionId, warm.id, 300_000)
  expect((await f.send()).stopReason).toBe('stop')
  const plain = expectedVaultRoutingAsk(true)
  expect(f.requests).toEqual([
    { ...plain, waits_for_selection: true },
    { ...plain, warm_credential: warm.credentialId },
  ])
})

for (const condition of ['disabled', 'signed out', 'unservable']) {
  test(`Pi waits without a warm hint when its pinned account is ${condition}`, async () => {
    const f = await vaultWarmHintFixture()
    expect((await f.send()).stopReason).toBe('stop')
    f.noAdvice()
    if (condition === 'disabled')
      await f.runtime.vault.setEnabled('main', false)
    else {
      const primary = f.rows[0]
      if (!primary) throw new Error('Missing fixture primary')
      f.rows[0] = {
        ...primary,
        state: condition === 'signed out' ? 'needs_reauth' : 'expired',
      }
      await f.runtime.vault.refresh()
    }
    expect((await f.send()).stopReason).toBe('stop')
    expect(f.requests).toEqual([
      { ...expectedVaultRoutingAsk(true), waits_for_selection: true },
      { ...expectedVaultRoutingAsk(false), waits_for_selection: true },
    ])
  })
}

test('Pi keeps a session on main and sends its keep-warm after a stale default refresh', async () => {
  const f = await fixture('sticky-balanced')
  const runtime = await f.native.service()
  const sent: string[] = []
  globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.includes('/api/oauth/usage'))
        return Response.json({
          five_hour: { utilization: 20 },
          seven_day: { utilization: 20 },
        })
      if (!url.includes('/v1/messages')) throw new Error('Unexpected request')
      const authorization = new Headers(init?.headers).get('authorization')
      const receipt = /vault-test-access-(\d+)$/.exec(authorization ?? '')
      const credential = f.gets[Number(receipt?.[1]) - 1]?.credentialId
      if (!credential) throw new Error('Request did not use a scoped receipt')
      sent.push(credential)
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const sessionId = 'pi-stale-default'
  deferCleanup(() => sessionCacheActivity.forget(sessionId))
  const send = () =>
    streamCortexKitAnthropic(model, context, { sessionId }).result()
  const routingPath = await f.native.routingPath()
  const key = createHash('sha256').update(sessionId).digest('hex')
  const pin = async () => {
    await f.native.drainRoutingPublications()
    return JSON.parse(await readFile(routingPath, 'utf8')).assignments[key]
  }
  expect((await send()).stopReason).toBe('stop')
  const before = await pin()
  expect(before).toMatchObject({
    accountId: 'main',
    accountIdentity: fixtureAccountIdentity('main'),
  })

  f.rows[0] = { ...f.rows[0]!, state: '' }
  expect(await runtime.vault.refresh()).toMatchObject({
    complete: false,
    rows: [{ credentialId: 'oauth:anthropic', stale: true }],
  })
  const warm = await __prewarmPiCacheKeepForTest({
    sessionId,
    url: 'https://api.anthropic.com/v1/messages',
    headers: new Headers(),
    bodyText: JSON.stringify({
      model: model.id,
      max_tokens: 128,
      system: [
        { type: 'text', text: 'stable', cache_control: { type: 'ephemeral' } },
      ],
      messages: [{ role: 'user', content: 'warm' }],
    }),
    oauthAccountId: 'main',
    oauthAccountIdentity: fixtureAccountIdentity('main'),
    accountStoragePath: f.path,
  })
  expect(warm).toMatchObject({ ok: true })
  expect((await send()).stopReason).toBe('stop')
  expect(await pin()).toEqual(before)
  expect(sent).toEqual(Array(3).fill('oauth:anthropic'))
})

test('Pi vault default UUID replacement re-places the old session without inheriting quota or changing an unrelated fallback pin', async () => {
  const f = await fixture('sticky-balanced')
  f.rows.push(row('oauth:anthropic:work', fixtureAccountIdentity('work')))
  await (await f.native.service()).vault.refresh()
  const served: string[] = []
  globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const authorization =
        new Headers(init?.headers).get('authorization') ?? ''
      const index =
        Number(/vault-test-access-(\d+)$/.exec(authorization)?.[1]) - 1
      const credentialId = f.gets[index]?.credentialId
      if (!credentialId) throw new Error('Request did not use a scoped receipt')
      if (String(input).includes('/api/oauth/usage'))
        return Response.json({
          five_hour: {
            utilization: 20,
            resets_at: new Date(Date.now() + 3_600_000).toISOString(),
          },
          seven_day: {
            utilization: 20,
            resets_at: new Date(Date.now() + 86_400_000).toISOString(),
          },
          limits: [
            {
              kind: 'weekly_scoped',
              group: 'weekly',
              percent: credentialId === 'oauth:anthropic' ? 100 : 0,
              scope: { model: { display_name: 'Fable' } },
            },
          ],
        })
      if (!String(input).includes('/v1/messages'))
        throw new Error('Unexpected outbound request')
      served.push(credentialId)
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const mainSession = 'vault-default-session'
  const fallbackSession = 'vault-fallback-session'
  const opus = { ...model, id: 'claude-opus-5' }
  expect(
    (
      await streamCortexKitAnthropic(opus, context, {
        sessionId: mainSession,
      }).result()
    ).stopReason,
  ).toBe('stop')
  expect(
    (
      await streamCortexKitAnthropic(model, context, {
        sessionId: fallbackSession,
      }).result()
    ).stopReason,
  ).toBe('stop')
  expect(served).toEqual(['oauth:anthropic', 'oauth:anthropic:work'])
  const routingPath = await f.native.routingPath()
  const fallbackKey = createHash('sha256').update(fallbackSession).digest('hex')
  const mainKey = createHash('sha256').update(mainSession).digest('hex')
  // A request chooses its session pin without waiting for that pin's write to
  // the routing file: the sticky router queues the write and finishes it
  // later under the routing lock. Wait for those queued writes before reading
  // the file.
  await f.native.drainRoutingPublications()
  const beforeText = await readFile(routingPath, 'utf8')
  const fallbackPinBytes = (text: string) => {
    const match = text.match(new RegExp(`"${fallbackKey}":\\s*(\\{[^}]*\\})`))
    if (!match?.[1]) throw new Error('Expected fallback pin is missing')
    return match[1]
  }
  const beforePin = fallbackPinBytes(beforeText)
  expect(JSON.parse(beforeText).assignments[mainKey].accountIdentity).toBe(
    fixtureAccountIdentity('main'),
  )
  const nextUuid = fixtureAccountIdentity('replacement-main')
  f.rows[0] = row('oauth:anthropic', nextUuid)
  await (await f.native.service()).vault.refresh()
  const replacement = (await f.native.view()).accounts.find(
    (account) => account.id === 'main',
  )
  expect(replacement?.accountIdentity).toBe(nextUuid)
  expect(replacement?.quota).toBeUndefined()
  expect(
    (
      await streamCortexKitAnthropic(opus, context, {
        sessionId: mainSession,
      }).result()
    ).stopReason,
  ).toBe('stop')
  await f.native.drainRoutingPublications()
  const afterText = await readFile(routingPath, 'utf8')
  expect(JSON.parse(afterText).assignments[mainKey].accountIdentity).toBe(
    nextUuid,
  )
  expect(fallbackPinBytes(afterText)).toBe(beforePin)
  expect(await Promise.all(f.localFiles.map((file) => readFile(file)))).toEqual(
    f.beforeLocal,
  )
})

test('first Pi request after a 1.x vault upgrade uses legacy fallback-first before any main send', async () => {
  const f = await fixture()
  const workUuid = fixtureAccountIdentity('work')
  f.rows.push(row('oauth:work', workUuid))
  await (await f.native.service()).vault.refresh()
  const paths = await resolveNativePoolPaths(
    f.path,
    join(dirname(f.path), 'anthropic-auth-state.json'),
  )
  const vault = nativeVaultPaths(paths)
  const legacy = JSON.stringify({
    version: 1,
    mainAccountId: fixtureAccountIdentity('main'),
    claustrum: {
      mode: 'claustrum',
      primaryAccount: {
        credentialId: 'oauth:anthropic',
        accountId: fixtureAccountIdentity('main'),
        state: 'active',
      },
    },
    routing: { mode: 'fallback-first' },
    quota: { enabled: false },
    prime: { enabled: false },
    cacheKeep: { enabled: false },
    accounts: [
      {
        id: 'old-work',
        label: 'Work',
        type: 'oauth',
        enabled: true,
        addedAt: Date.now(),
        claustrumScopedCredentialId: 'oauth:work',
        anthropicAccountUuid: workUuid,
      },
    ],
  })
  await writeFile(f.path, legacy, { mode: 0o600 })
  closePiNativeRuntime(f.path)
  await rm(vault.config, { force: true })
  await rm(vault.routing, { force: true })
  getPiNativeRuntime(f.path, { connect: async () => f.client })
  expect(f.gets).toHaveLength(0)
  const sent: string[] = []
  globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      if (String(input).includes('/v1/messages'))
        sent.push(new Headers(init?.headers).get('authorization') ?? '')
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const first = await streamCortexKitAnthropic(model, context, {
    sessionId: 'legacy-vault-first-request',
  }).result()
  expect(first.errorMessage).toBeUndefined()
  expect(first.stopReason).toBe('stop')
  expect(sent).toEqual(['Bearer vault-test-access-1'])
  expect(f.gets.map((get) => get.credentialId)).toEqual(['oauth:work'])
  expect(JSON.parse(await readFile(vault.config, 'utf8')).routing).toEqual({
    mode: 'fallback-first',
  })
  expect(await readFile(f.path, 'utf8')).toBe(legacy)
})

async function vaultLoginRefusalStream(
  mode: 'main-first' | 'sticky-balanced',
  shared: boolean | 'scripted',
  single = false,
  qualifyAfterRefusal = false,
  onVaultReadRefused?: () => void,
) {
  const f = await fixture(mode)
  const main = 'oauth:anthropic'
  const work = 'oauth:anthropic:work'
  const runtime = await f.native.service()
  if (!single) {
    f.rows.push(row(work, fixtureAccountIdentity('work')))
    await runtime.vault.refresh()
  }
  if (qualifyAfterRefusal)
    await runtime.updateSettings((settings) => ({
      ...settings,
      fallbackOn: [503],
    }))
  const { accounts } = await runtime.read()
  for (const account of accounts) {
    if (account.type !== 'oauth' || !account.accountIdentity) continue
    const receipt = await runtime.authorizeVault(account.id)
    const checkedAt = Date.now()
    await runtime.vault.publish(receipt, {
      quota: {
        accountIdentity: account.accountIdentity,
        checkedAt,
        source: 'poll',
        five_hour: { remainingPercent: 80, usedPercent: 20, checkedAt },
        seven_day: { remainingPercent: 80, usedPercent: 20, checkedAt },
      },
    })
  }
  const listed = lifetimes.gate()
  const release = lifetimes.gate()
  const list = f.client.listScoped
  let lists = 0
  f.client.listScoped = async () => {
    lists++
    listed.open()
    if (!qualifyAfterRefusal) await release.wait
    return list()
  }
  const gets: string[] = []
  const get = f.client.getScoped
  let refusal: ClaustrumCredentialError | undefined
  f.client.getScoped = async (input) => {
    gets.push(input.credentialId)
    if (qualifyAfterRefusal && input.credentialId === work) {
      f.rows[0] = renamed(
        f.rows[0],
        `${fixtureAccountIdentity('main')}:aaaaaaaa-2222-4333-8444-555555555555`,
      )
      await runtime.vault.refresh()
      throw new ClaustrumCredentialError(
        'needs_reauth',
        'auth_required',
        'reauth',
      )
    }
    if (input.credentialId === main && refusal) {
      onVaultReadRefused?.()
      throw refusal
    }
    return get(input)
  }
  const key = Symbol.for('cortexkit.routing')
  const globals = globalThis as Record<symbol, unknown>
  const asks: { accounts: string[]; warm: unknown }[] = []
  const questionIds: string[] = []
  if (shared !== 'scripted') {
    const saved = globals[key]
    deferCleanup(() => {
      if (saved === undefined) delete globals[key]
      else globals[key] = saved
    })
  }
  if (shared === false) delete globals[key]
  if (shared === true)
    globals[key] = () => ({
      async accountFor(request: {
        request_id: string
        candidates: {
          accounts: { account_id: string; credential_id: string }[]
        }
        warm_credential?: string
      }) {
        const { accounts } = request.candidates
        questionIds.push(request.request_id)
        asks.push({
          accounts: accounts.map((candidate) => candidate.credential_id),
          warm: request.warm_credential,
        })
        return (
          accounts.find((candidate) => candidate.credential_id === main) ??
          accounts[0]
        )
      },
    })
  const sends: string[] = []
  let failure: number | undefined
  let refusalAfter401: ClaustrumCredentialError | undefined
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.includes('/api/oauth/usage'))
        return Response.json({
          five_hour: { utilization: 20 },
          seven_day: { utilization: 20 },
        })
      if (!url.startsWith('https://api.anthropic.com/v1/messages'))
        throw new Error('Unexpected non-Claude or non-message request')
      const bearer = new Headers(init?.headers).get('authorization')
      const accountId = bearer && f.issuedBearers.get(bearer)
      const login = f.rows.find((row) => row.accountId === accountId)?.id
      if (!login)
        throw new Error('Unexpected credential used to send a message')
      sends.push(login)
      if (login === main && failure) {
        if (failure === 401)
          refusal =
            refusalAfter401 ??
            new ClaustrumCredentialError(
              'needs_reauth',
              'auth_required',
              'reauth',
            )
        return Response.json(
          {
            type: 'error',
            error: { type: 'api_error', message: `Synthetic ${failure}` },
          },
          { status: failure },
        )
      }
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const sessionId = 'pi-vault-login-refusal'
  let turn = 0
  deferCleanup(() => {
    endPiPrimaryTurn(f.path, sessionId, true)
    sessionCacheActivity.forget(sessionId)
  })
  return {
    gets,
    sends,
    asks,
    questionIds,
    runtime,
    main,
    work,
    listed: listed.wait,
    release: release.open,
    lists: () => lists,
    refuse: (
      error = new ClaustrumCredentialError(
        'needs_reauth',
        'auth_required',
        'reauth',
      ),
    ) => {
      refusal = error
    },
    rejectSend: (status: number, vaultRefusal?: ClaustrumCredentialError) => {
      failure = status
      refusalAfter401 = vaultRefusal
    },
    async send(laneStart = false) {
      const lane = laneStart ? queuePiLaneStart(sessionId) : undefined
      if (lane) deferCleanup(() => forgetPiLaneStarts(sessionId))
      beginPiPrimaryTurn(f.path, sessionId)
      try {
        return await streamCortexKitAnthropic(
          model,
          {
            ...context,
            messages: [
              {
                role: 'user',
                content: lane ?? 'Send one Claude message',
                timestamp: ++turn,
              },
            ],
          },
          { sessionId },
          undefined,
          undefined,
          laneStart ? 'agent-loop' : undefined,
        ).result()
      } finally {
        endPiPrimaryTurn(f.path, sessionId)
      }
    },
  }
}

async function piHomeAwayFixture(shared: boolean, single: boolean) {
  const now = Date.now.bind(Date)
  let timeOffset = 0
  const clock = spyOn(Date, 'now').mockImplementation(() => now() + timeOffset)
  deferCleanup(() => clock.mockRestore())
  const f = await vaultLoginRefusalStream(
    'main-first',
    shared,
    single,
    false,
    () => {
      timeOffset += 10_000
    },
  )
  await f.runtime.updateSettings((settings) => ({
    ...settings,
    quota: { checkIntervalMinutes: 30 },
  }))
  // Expire the receipts from the fixture's quota setup, not its quota readings.
  timeOffset += 600_000
  f.refuse(
    new ClaustrumCredentialError('home_unreachable', 'transient', 'retry'),
  )
  return f
}

for (const shared of [false, true]) {
  test(`Pi moves before sending when the login's home is away (shared: ${shared})`, async () => {
    const f = await piHomeAwayFixture(shared, false)
    expect((await f.send()).errorMessage).toBeUndefined()
    expect(f.gets).toEqual([f.main, f.work])
    expect(f.sends).toEqual([f.work])
    if (shared) {
      expect(f.asks[1]).toEqual({ accounts: [f.work], warm: undefined })
      expect(f.questionIds[1]).not.toBe(f.questionIds[0])
    }
    expect(f.lists()).toBe(0)
  })
}

test('Pi asks a lone login again on the next message when its home is away', async () => {
  const f = await piHomeAwayFixture(true, true)
  for (let message = 0; message < 2; message++)
    expect((await f.send()).errorMessage).toBe(
      "The computer that holds this Claude login can't be reached right now.",
    )
  expect(f.sends).toEqual([])
  expect(f.gets).toEqual([f.main, f.main])
  expect(f.lists()).toBe(0)
})

test('Pi lane start does not move when the login home is away', async () => {
  const f = await piHomeAwayFixture(false, false)
  expect((await f.send(true)).errorMessage).toBe(
    'Native custody refused: unavailable',
  )
  expect(f.sends).toEqual([])
  expect(f.gets).toEqual([f.main])
  expect(f.lists()).toBe(0)
})

test('Pi keeps waiting for another login after ten minutes of routing answers', async () => {
  const f = await vaultLoginRefusalStream('main-first', 'scripted')
  // Keep the readings fresh so the send, rather than a usage check, learns
  // that the login needs to sign in again.
  await f.runtime.updateSettings((settings) => ({
    ...settings,
    quota: { checkIntervalMinutes: 30 },
  }))
  let now = Date.now()
  const systemClock = spyOn(Date, 'now').mockImplementation(() => now)
  const create = core.createRoutingRelay
  const pauses: number[] = []
  const relay = spyOn(core, 'createRoutingRelay').mockImplementation((quota) =>
    create(quota, {
      now: () => now,
      sleep: async (ms) => {
        pauses.push(ms)
        now += ms
      },
    }),
  )
  const routing = installRunRouting((ms) => {
    now += ms
  })
  deferCleanup(() => {
    relay.mockRestore()
    systemClock.mockRestore()
  })
  const busyFor = (ms: number) => ({
    refused: { code: 'concurrency_full', resets_at_ms: now + ms },
  })
  routing.script.push(
    async () => busyFor(600_000),
    routingMain,
    async () => busyFor(5_000),
    routingWork,
  )
  f.refuse()
  const result = await f.send()
  expect({
    error: result.errorMessage,
    pauses,
    offers: routing.asks().map((ask) => ask.candidates?.accounts),
    gets: f.gets,
    sends: f.sends,
  }).toEqual({
    error: undefined,
    pauses: [600_000, 5_000],
    offers: [
      [routingMain, routingWork],
      [routingMain, routingWork],
      [routingWork],
      [routingWork],
    ],
    gets: [f.main, f.work],
    sends: [f.work],
  })
})

for (const mode of ['main-first', 'sticky-balanced'] as const) {
  for (const shared of [false, true]) {
    const routing = `${mode}, ${shared ? 'shared' : 'local choice'}`
    test(`Pi vault sign-in loss moves before the send (${routing})`, async () => {
      const f = await vaultLoginRefusalStream(mode, shared)
      expect((await f.send()).stopReason).toBe('stop')
      expect(f.gets).toEqual([f.main])
      expect(f.sends).toEqual([f.main])
      f.gets.length = f.sends.length = f.asks.length = f.questionIds.length = 0
      f.refuse()
      const result = await f.send()
      expect(result.errorMessage).toBeUndefined()
      expect(f.sends).toEqual([f.work])
      expect(f.gets).toEqual([f.main, f.work])
      await f.listed
      if (shared) {
        expect(f.asks).toHaveLength(2)
        expect(f.asks[1]).toEqual({ accounts: [f.work], warm: undefined })
        expect(f.questionIds).toEqual([expect.any(String), expect.any(String)])
        expect(f.questionIds[1]).not.toBe(f.questionIds[0])
      }
      expect((await f.send()).stopReason).toBe('stop')
      expect(f.gets).toEqual([f.main, f.work, f.work])
      expect(f.lists()).toBe(1)
      f.release()
    })

    test(`Pi definite vault sign-in loss after a 401 moves once (${routing})`, async () => {
      const f = await vaultLoginRefusalStream(mode, shared)
      f.rejectSend(401)
      expect((await f.send()).errorMessage).toBeUndefined()
      expect(f.sends).toEqual([f.main, f.work])
      expect(f.gets).toEqual([f.main, f.main, f.work])
      f.release()
    })

    test(`Pi vault not_found after a 401 preserves the existing fallback (${routing})`, async () => {
      const f = await vaultLoginRefusalStream(mode, shared)
      f.rejectSend(
        401,
        new ClaustrumCredentialError('not_found', 'permanent', 'gone'),
      )
      expect((await f.send()).stopReason).toBe('stop')
      expect(f.sends).toEqual([f.main, f.work])
      expect(f.gets).toEqual([f.main, f.main, f.work])
      await f.listed
      expect(f.lists()).toBe(1)
    })

    test(`Pi a lone signed-out vault login gives guidance without a list (${routing})`, async () => {
      const f = await vaultLoginRefusalStream(mode, shared, true)
      f.refuse()
      const message =
        'No vault account can serve this request. Open /claude to see which account needs signing in again.'
      expect((await f.send()).errorMessage).toBe(message)
      expect(f.sends).toEqual([])
      expect(f.gets).toEqual([f.main])
      await f.listed
      expect((await f.send()).errorMessage).toBe(message)
      expect(f.gets).toEqual([f.main])
      f.release()
    })

    test(`Pi ambiguous vault refusal keeps the login (${routing})`, async () => {
      const f = await vaultLoginRefusalStream(mode, shared)
      f.refuse(new ClaustrumCredentialError('not_found', 'permanent', 'gone'))
      expect((await f.send()).errorMessage).toBe(
        'Native custody refused: unavailable',
      )
      expect(f.sends).toEqual([])
      expect(f.gets).toEqual([f.main])
      await f.listed
      expect(f.lists()).toBe(1)
      if (shared) expect(f.asks).toHaveLength(1)
      f.release()
    })
  }
}

for (const status of [400, 402, 403]) {
  test(`Pi vault routing keeps provider ${status} behavior`, async () => {
    const f = await vaultLoginRefusalStream('main-first', false)
    f.rejectSend(status)
    const result = await f.send()
    expect(f.sends).toEqual(status === 403 ? [f.main, f.work] : [f.main])
    if (status === 403) expect(result.stopReason).toBe('stop')
    else expect(result.errorMessage).toContain(`HTTP ${status}`)
    expect(f.lists()).toBe(0)
  })
}

test('Pi a temporary vault refusal does not send on another login', async () => {
  const f = await vaultLoginRefusalStream('main-first', true)
  f.refuse(
    new ClaustrumCredentialError(
      'credential_unavailable',
      'transient',
      'retry',
    ),
  )
  expect((await f.send()).errorMessage).toBe(
    'Native custody refused: unavailable',
  )
  expect(f.sends).toEqual([])
  expect(f.gets).toEqual([f.main])
  expect(f.asks).toHaveLength(1)
  expect(f.lists()).toBe(0)
})

test('Pi does not resend with an earlier login that just gained its organization', async () => {
  const f = await vaultLoginRefusalStream('main-first', false, false, true)
  f.rejectSend(503)
  expect((await f.send()).stopReason).toBe('error')
  expect(f.sends).toEqual([f.main])
  expect(f.gets).toEqual([f.main, f.work])
})

test('refresh_failed: Pi sends with a kept receipt but SDK warm refuses it', async () => {
  const f = await fixture()
  const sent: string[] = []
  globalThis.fetch = Object.assign(
    async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get('authorization') ?? '')
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  const turn = (maxTokens?: number) =>
    streamCortexKitAnthropic(model, context, {
      sessionId: 'pi-vault-refresh',
      maxTokens,
    }).result()
  expect((await turn()).stopReason).toBe('stop')
  let reads = 0
  f.client.getScoped = async () => {
    reads++
    throw new ClaustrumCredentialError('refresh_failed', 'transient', 'retry')
  }
  expect((await turn()).stopReason).toBe('stop')
  expect(reads).toBe(1)
  expect((await turn(1)).stopReason).toBe('error')
  expect(reads).toBe(2)
  expect(sent).toEqual([
    'Bearer vault-test-access-1',
    'Bearer vault-test-access-1',
  ])
})

test('Pi bills a kept receipt with the facts from its original authorization', async () => {
  const f = await fixture()
  const listed = f.rows[0]!
  Object.assign(listed, { providerIds: ['anthropic'], authMethod: 'oauth' })
  const billed = Promise.withResolvers<void>()
  const billing = captureBilling((count) => {
    if (count === 2) billed.resolve()
  })
  const bearers: Array<string | null> = []
  const fetchImpl = Object.assign(
    async (_input: unknown, init?: RequestInit) => {
      bearers.push(new Headers(init?.headers).get('authorization'))
      return Response.json({ usage: { input_tokens: 1, output_tokens: 1 } })
    },
    { preconnect: originalFetch.preconnect },
  )
  const send = async () =>
    (
      await __sendPiAnthropicRequestForTest(
        {
          model,
          context,
          storagePath: f.path,
          streamOptions: { sessionId: 'pi-billed-kept-receipt' },
        },
        { native: f.native, fetch: fetchImpl },
      )
    ).text()
  await send()
  Object.assign(listed, { providerIds: ['other'], authMethod: 'antigravity' })
  f.client.getScoped = async () => {
    throw new ClaustrumCredentialError('refresh_failed', 'transient', 'retry')
  }
  await send()
  expect(bearers).toEqual([
    'Bearer vault-test-access-1',
    'Bearer vault-test-access-1',
  ])
  await billed.promise
  expect(billing.reports.map(({ sign_in }) => sign_in)).toEqual([
    { provider: 'anthropic', auth_method: 'oauth' },
    { provider: 'anthropic', auth_method: 'oauth' },
  ])
})

test('Pi serves through a vault outage without local token rescue', async () => {
  const f = await fixture()
  const sent: string[] = []
  globalThis.fetch = Object.assign(
    async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get('authorization') ?? '')
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  expect(
    (
      await streamCortexKitAnthropic(model, context, {
        sessionId: 'outage',
      }).result()
    ).stopReason,
  ).toBe('stop')
  f.client.getScoped = async () => {
    throw Object.assign(new Error('outage'), { code: 'ECONNREFUSED' })
  }
  expect(
    (
      await streamCortexKitAnthropic(model, context, {
        sessionId: 'outage',
      }).result()
    ).stopReason,
  ).toBe('stop')
  expect(sent).toEqual([
    'Bearer vault-test-access-1',
    'Bearer vault-test-access-1',
  ])
  expect(f.reports).toHaveLength(0)
  expect(await Promise.all(f.localFiles.map((file) => readFile(file)))).toEqual(
    f.beforeLocal,
  )
})

for (const [transport, credentialSource] of [
  ['direct', 'vault'],
  ['http', 'vault'],
  ['direct', 'local'],
  ['http', 'local'],
] as const) {
  test(`Pi create then continue survives ${credentialSource} refresh and keep-warm retains full history over ${transport}`, async () => {
    // Relay requests can contain edits to the previous request. Each fake relay
    // starts without earlier tests' request bodies, so its session must be distinct.
    const primarySession = `pi-message-thread-${credentialSource}-${transport}`
    let localAccount = fixtureAccountIdentity('main')
    const f = await fixture(
      'main-first',
      transport === 'http',
      credentialSource === 'local',
      () => localAccount,
    )
    let version = 1
    const get = f.client.getScoped.bind(f.client)
    const credentials = spyOn(f.client, 'getScoped').mockImplementation(
      async (input) => ({
        ...(await get(input)),
        material: `sk-ant-oat01-thread-access-${version}`,
        recordVersion: version,
      }),
    )
    deferCleanup(() => credentials.mockRestore())
    const runtime = await f.native.service()
    const local =
      credentialSource === 'local'
        ? createNativeAccountRuntime({
            paths: await resolveNativePoolPaths(f.path),
            host: 'pi',
            local: {
              resolveIdentity: async () =>
                getClaudeCodeIdentityForVerifiedAccount('main', localAccount),
              refreshToken: async () => ({
                access: `sk-ant-oat01-thread-access-${version}`,
                refresh: `thread-refresh-${version}`,
                expires: Date.now() + 3_600_000,
                expiresIn: 3600,
              }),
            },
          })
        : undefined
    if (local) {
      deferCleanup(() => local.close())
    }
    await runtime.updateSettings((settings) => ({
      ...settings,
      quota: { enabled: false },
      claudeCache: { enabled: true, mode: 'hybrid' },
      cacheKeep: { enabled: true, always: true },
    }))
    const keep = new CacheKeepManager({
      loadStorage: async () => (await runtime.read()).policyStorage,
      setIntervalImpl: (() => ({
        unref() {},
      })) as unknown as typeof setInterval,
      clearIntervalImpl: (() => {}) as typeof clearInterval,
    })
    deferCleanup(() => keep.stop())
    const tracking = spyOn(keep, 'track')
    deferCleanup(() => tracking.mockRestore())
    const sent: Array<{ text: string; headers: Headers }> = []
    let rejection: string | undefined
    let relayBody = ''
    const applyPatch = new Function(
      WORKER_SCRIPT.replace(/export default[\s\S]*$/, 'return applyPatchSet'),
    )() as (base: string, patch: unknown) => string
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      const url = _input instanceof Request ? _input.url : String(_input)
      if (url.includes('/api/claude_cli/bootstrap'))
        return Response.json({ oauth_account: { account_uuid: localAccount } })
      if (url.includes('/api/oauth/usage'))
        return Response.json({
          five_hour: { utilization: 0 },
          seven_day: { utilization: 0 },
        })
      const wireText =
        init?.body instanceof Uint8Array
          ? gunzipSync(init.body).toString().trim()
          : String(init?.body)
      const envelope = JSON.parse(wireText)
      const text =
        envelope.mode === 'patch'
          ? applyPatch(relayBody, envelope.patch)
          : typeof envelope.body === 'string'
            ? envelope.body
            : wireText
      if (envelope.mode) relayBody = text
      sent.push({
        text,
        headers: new Headers(envelope.upstream?.headers ?? init?.headers),
      })
      if (rejection) {
        const code = rejection
        rejection = undefined
        return Response.json(
          {
            type: 'error',
            error: {
              type:
                code === 'thread_not_found'
                  ? 'not_found_error'
                  : 'invalid_request_error',
              // An API error without a thread code, in plain words.
              ...(code.includes(' ')
                ? { message: code }
                : { details: { error_code: code } }),
            },
          },
          {
            status: code === 'thread_not_found' ? 404 : 400,
            headers: { 'request-id': 'req_thread_error' },
          },
        )
      }
      return new Response(
        `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_pi_thread","content":[{"type":"text","text":"Answer"}]}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }) as typeof fetch
    globalThis.fetch = fetchImpl
    const primaryHooks = new Map<
      string,
      (event: unknown, ctx: unknown) => unknown
    >()
    await cortexKitPiAnthropicAuth(
      {
        registerCommand() {},
        registerProvider() {},
        on: (
          event: string,
          handler: (event: unknown, ctx: unknown) => unknown,
        ) => primaryHooks.set(event, handler),
      } as unknown as ExtensionAPI,
      { connectScoped: f.connect },
    )
    let oauthAccountId = 'main'
    const send = async (
      requestContext: Context,
      sessionId = primarySession,
    ) => {
      await primaryHooks.get('turn_start')?.(
        {},
        {
          hasUI: false,
          sessionManager: {
            getSessionId: () => sessionId,
            getBranch: () => [],
            getEntries: () => [],
          },
        },
      )
      return __sendPiAnthropicRequestForTest(
        {
          model,
          context: requestContext,
          storagePath: f.path,
          oauthAccountId,
          requestOrigin: 'agent-loop',
          streamOptions: {
            sessionId,
            onPayload: (payload) => payload,
            onResponse: () => {},
            onProviderStreamEvent: () => {},
          },
        },
        { fetch: fetchImpl, cacheKeep: keep, native: f.native },
      )
    }
    const threadContext: Context = {
      ...context,
      tools: [
        {
          name: 'read',
          description: 'Read a file',
          parameters: { properties: {}, required: [] },
        },
      ],
    }
    await (await send(threadContext)).text()
    const history: Context = {
      ...threadContext,
      messages: [
        ...threadContext.messages,
        {
          role: 'assistant',
          api: 'anthropic-messages',
          provider: 'anthropic',
          model: model.id,
          content: [{ type: 'text', text: 'Answer' }],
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
        { role: 'user', content: 'Next prompt', timestamp: 2 },
      ],
    }
    version = 2
    if (local) {
      const before = await local.captureLocalSubject('main')
      const refreshed = await local.authorizeLocal('main', {
        intent: 'refresh',
      })
      expect(refreshed.status).toBe('usable')
      if (refreshed.status === 'usable')
        expect(refreshed.binding).toEqual(before.binding)
    }
    await (await send(history)).text()
    const first = JSON.parse(sent[0]?.text ?? '{}')
    const second = JSON.parse(sent[1]?.text ?? '{}')
    expect(second.messages).toHaveLength(1)
    expect(sent[1]?.headers.get('authorization')).not.toBe(
      sent[0]?.headers.get('authorization'),
    )
    expect(first.thread).toEqual({ type: 'create' })
    expect(second.thread).toEqual({
      type: 'continue',
      previous_message_id: 'msg_pi_thread',
    })
    expect(second.messages).toHaveLength(1)
    expect(JSON.stringify(second.messages)).toContain('Next prompt')
    expect(JSON.stringify(second.messages)).not.toContain('Hello')
    const oneHourControl = { type: 'ephemeral', ttl: '1h' }
    expect(first.tools.at(-1)?.cache_control).toEqual(oneHourControl)
    expect(first.system.at(-1)?.cache_control).toEqual(oneHourControl)
    const expectOnlyBillingSystem = (body: any) => {
      expect(body).not.toHaveProperty('tools')
      expect(body.system).toEqual([
        {
          type: 'text',
          text: expect.stringMatching(/^x-anthropic-billing-header: /),
        },
      ])
    }
    expectOnlyBillingSystem(second)
    // The billing line's signature and request ids change with every request.
    // Its version suffix comes from the first user message and stays the same.
    expect(second.system[0].text.match(/cc_version=[^;]+/)?.[0]).toBe(
      first.system[0].text.match(/cc_version=[^;]+/)?.[0],
    )
    expect(sent[1]?.headers.get('anthropic-beta')).toBe(
      sent[0]?.headers.get('anthropic-beta'),
    )
    expect(sent[1]?.headers.get('anthropic-beta')?.split(',').at(-1)).toBe(
      'message-threads-2026-08-12',
    )
    expect(await signRequestBody(sent[1]?.text ?? '')).toBe(sent[1]?.text ?? '')
    expect(
      (sent[1]?.text.match(/"cache_control"/g) ?? []).length,
    ).toBeLessThanOrEqual(4)
    const stored = keep.trackedRequest(primarySession)
    expect(stored).toBeDefined()
    expect(tracking).toHaveBeenCalledTimes(2)
    expect(stored?.cacheExpiresAt).toBeGreaterThan(Date.now() + 55 * 60_000)
    const warm = await buildCacheKeepPrewarmBody(
      (await stored?.body.text()) ?? '{}',
    )
    expect(warm.ok).toBe(true)
    const prewarm = JSON.parse(warm.ok ? warm.bodyText : '{}')
    expect(prewarm.thread).toBeUndefined()
    expect(prewarm.messages).toHaveLength(3)
    expect(prewarm.system.slice(1)).toEqual(first.system.slice(1))
    expect(prewarm.tools).toEqual(first.tools)
    expect(prewarm.system?.[0]?.text).not.toContain('cc_prompt_id=')
    const replay = history.messages.find(
      (message) => message.role === 'assistant',
    )
    if (!replay) throw new Error('Missing assistant fixture')
    forgetPiMessageThread(primarySession)
    await (await send(threadContext)).text()
    const withResponseId: Context = {
      ...history,
      messages: history.messages.map((message) =>
        message.role === 'assistant'
          ? { ...message, responseId: 'msg_pi_thread' }
          : message,
      ),
    }
    await (await send(withResponseId)).text()
    expect(sent.at(-1)?.text).toBe(sent[1]?.text)
    expect(JSON.parse(sent.at(-1)?.text ?? '{}').thread.type).toBe('continue')
    const tailSession = `pi-full-tail-${credentialSource}-${transport}`
    await (await send(history, tailSession)).text()
    const longer: Context = {
      ...history,
      messages: [
        ...history.messages,
        replay,
        { role: 'user', content: 'More', timestamp: 4 },
      ],
    }
    await (await send(longer, tailSession)).text()
    expect(JSON.parse(sent.at(-1)?.text ?? '{}').thread.type).toBe('continue')
    const tailReplay: Context = {
      ...longer,
      messages: [
        ...longer.messages,
        replay,
        { role: 'user', content: 'Third', timestamp: 5 },
        replay,
        { role: 'user', content: 'Fourth', timestamp: 6 },
      ],
    }
    await (await send(tailReplay, tailSession)).text()
    const fullTailText = sent.at(-1)?.text ?? '{}'
    const fullTail = JSON.parse(fullTailText)
    expect(fullTail.thread.type).toBe('create')
    expect(fullTail.messages[2].content.at(-1).cache_control).toEqual(
      oneHourControl,
    )
    expect(fullTail.system.every((block: any) => !block.cache_control)).toBe(
      true,
    )
    expect(fullTailText.match(/"cache_control"/g)).toHaveLength(4)
    expect(fullTailText).toBe(await signRequestBody(fullTailText))
    await (
      await send(
        {
          ...tailReplay,
          messages: [
            ...tailReplay.messages,
            replay,
            { role: 'user', content: 'After full replay', timestamp: 7 },
          ],
        },
        tailSession,
      )
    ).text()
    const afterTailText = sent.at(-1)?.text ?? '{}'
    const afterTail = JSON.parse(afterTailText)
    expect(afterTail.thread.type).toBe('continue')
    expectOnlyBillingSystem(afterTail)
    expect(afterTailText).toBe(await signRequestBody(afterTailText))
    for (const code of [
      'thread_not_found',
      'thread_fingerprint_mismatch',
      'thread_already_continued',
      'thread_continue_in_flight',
      'thread_unsupported_request',
      'system and tools are required on this request',
      'unrelated',
    ]) {
      const sessionId = `pi-thread-error-${code}-${credentialSource}-${transport}`
      await (await send(threadContext, sessionId)).text()
      const current: Context = {
        ...threadContext,
        messages: [
          ...threadContext.messages,
          replay,
          { role: 'user', content: `Following ${code}`, timestamp: 3 },
        ],
      }
      const before = sent.length
      rejection = code
      await (await send(current, sessionId)).text()
      expect(JSON.parse(sent[before]?.text ?? '{}').thread.type).toBe(
        'continue',
      )
      expect(sent.length - before).toBe(code === 'unrelated' ? 1 : 2)
      if (code !== 'unrelated') {
        const retried = JSON.parse(sent[before + 1]?.text ?? '{}')
        expect(retried.thread).toEqual({ type: 'create' })
        expect(retried.messages).toHaveLength(current.messages.length)
        expect(retried.system.slice(1)).toEqual(first.system.slice(1))
        expect(retried.tools).toEqual(first.tools)
        expect(sent[before + 1]?.headers.get('x-client-request-id')).toBe(
          sent[before]?.headers.get('x-client-request-id'),
        )
      }
      await (await send(current, sessionId)).text()
      expect(JSON.parse(sent.at(-1)?.text ?? '{}').thread).toEqual({
        type: 'create',
      })
    }
    for (const change of ['credential', 'account'] as const) {
      const session = `pi-thread-${change}-${credentialSource}-${transport}`
      await (await send(threadContext, session)).text()
      version++
      if (local) {
        if (change === 'account')
          localAccount = fixtureAccountIdentity('replacement')
        await local.loginOAuth({
          routeId: 'main',
          replace: true,
          credential: {
            access: `sk-ant-oat01-thread-access-${version}`,
            refresh: `thread-refresh-${version}`,
            expires: Date.now() + 3_600_000,
          },
        })
      } else {
        f.rows[0] = {
          ...f.rows[0]!,
          id: 'oauth:anthropic:replacement',
          ...(change === 'account'
            ? { accountId: fixtureAccountIdentity('replacement') }
            : {}),
          recordVersion: version,
        }
        await runtime.vault.refresh()
        const account = (await runtime.read()).accounts.find(
          (account) =>
            account.source === 'vault' &&
            account.credentialId === f.rows[0]?.id,
        )
        if (!account) throw new Error('Replacement vault credential is missing')
        oauthAccountId = account.id
      }
      await (await send(history, session)).text()
      expect(JSON.parse(sent.at(-1)?.text ?? '{}').thread).toEqual({
        type: 'create',
      })
    }
  })
}

test('Pi persists an ordinary no-policy HTTP relay target without request-id provenance', async () => {
  const f = await fixture('main-first', true)
  const previousDataHome = process.env.XDG_DATA_HOME
  const dataHome = join(dirname(f.path), 'cache-data')
  process.env.XDG_DATA_HOME = dataHome
  deferCleanup(async () => {
    await stopPiCacheKeep()
    if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previousDataHome
  })
  const runtime = await f.native.service()
  await runtime.updateSettings((settings) => ({
    ...settings,
    quota: { enabled: false },
    claudeCache: { enabled: true, mode: 'hybrid' },
    cacheKeep: { enabled: true, always: true },
  }))
  const sessionId = 'pi-http-no-policy-persist'
  deferCleanup(() => sessionCacheActivity.forget(sessionId))
  await startPiCacheKeepSession(f.path, sessionId)
  const acceptedAt = Date.now()
  const fetchImpl = (async (input) => {
    expect(String(input)).toStartWith('https://relay.invalid')
    return success()
  }) as typeof fetch
  globalThis.fetch = fetchImpl
  const response = await __sendPiAnthropicRequestForTest(
    {
      model,
      context: { ...context, systemPrompt: 'persist accepted HTTP prefix' },
      storagePath: f.path,
      streamOptions: { sessionId },
    },
    {
      native: f.native,
      fetch: fetchImpl,
    },
  )
  expect(response.headers.get('request-id')).toBeNull()
  await response.text()
  // Shutdown joins detached admission and drains the real singleton's store.
  await stopPiCacheKeep()
  expect(await getPiTrackedCacheKeepSessions()).toEqual([])
  const { storageId } = await resolveNativePoolPaths(f.path)
  const sessionHash = createHash('sha256').update(sessionId).digest('hex')
  const saved = JSON.parse(
    gunzipSync(
      await readFile(
        join(
          cacheKeepStoreDirectory(storageId, dataHome, 'pi'),
          `${sessionHash}.json.gz`,
        ),
      ),
    ).toString(),
  )
  expect(saved.id).toBe(sessionId)
  expect(saved.bodyText).toContain('persist accepted HTTP prefix')
  expect(saved.ttlMs).toBe(3_600_000)
  expect(saved.cacheExpiresAt).toBeGreaterThanOrEqual(acceptedAt + 3_600_000)
  expect(saved.cacheExpiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000)
  expect(saved.policyState.planned).toBe(false)
  expect(saved.policyState.warmsSinceLastRealRequest).toBe(0)
})

test('Pi WebSocket relay tracks exactly once only after the real upstream 200', async () => {
  const f = await fixture()
  const runtime = await f.native.service()
  await runtime.updateSettings((settings) => ({
    ...settings,
    quota: { enabled: false },
    claudeCache: { enabled: true, mode: 'hybrid' },
    cacheKeep: { enabled: true, always: true },
  }))
  const keep = new CacheKeepManager({
    loadStorage: async () => (await runtime.read()).policyStorage,
    setIntervalImpl: (() => ({ unref() {} })) as unknown as typeof setInterval,
    clearIntervalImpl: (() => {}) as typeof clearInterval,
  })
  deferCleanup(() => keep.stop())
  const tracking = spyOn(keep, 'track')
  deferCleanup(() => tracking.mockRestore())
  const accepted = lifetimes.gate()
  const upstream = lifetimes.gate()
  const sse = await success().text()
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request, server) =>
      server.upgrade(request)
        ? undefined
        : new Response('unexpected HTTP', { status: 500 }),
    websocket: {
      open: (socket) => {
        socket.send(JSON.stringify({ type: 'ready', protocol: 2, state: null }))
      },
      message: async (socket, data) => {
        const payload = JSON.parse(String(data))
        socket.send(
          JSON.stringify({
            type: 'accepted',
            protocol: 2,
            id: payload.id,
            hash: payload.next_hash,
            revision: payload.revision,
          }),
        )
        accepted.open()
        await upstream.wait
        const start = JSON.stringify({
          type: 'response_start',
          id: payload.id,
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
        socket.send(start)
        socket.send(start)
        socket.send(
          JSON.stringify({
            type: 'chunk',
            id: payload.id,
            base64: Buffer.from(sse).toString('base64'),
          }),
        )
        socket.send(JSON.stringify({ type: 'done', id: payload.id }))
      },
    },
  })
  const abort = new AbortController()
  const deadline = setTimeout(() => abort.abort(), 4_000)
  deferCleanup(() => {
    clearTimeout(deadline)
    abort.abort()
    server.stop(true)
  })
  await runtime.updateRelay({
    enabled: true,
    url: server.url.href,
    token: 'synthetic-ws-cache-token',
    transport: 'websocket',
    fallbackToDirect: false,
  })
  const sessionId = 'pi-ws-real-acceptance'
  deferCleanup(() => sessionCacheActivity.forget(sessionId))
  let returned = false
  const sending = __sendPiAnthropicRequestForTest(
    {
      model,
      context,
      storagePath: f.path,
      streamOptions: { sessionId, signal: abort.signal },
    },
    { native: f.native, cacheKeep: keep },
  )
  const finished = sending.then(async (response) => {
    returned = true
    expect(response.headers.get('x-cortexkit-relay-optimistic')).toBeNull()
    return response.text()
  })
  lifetimes.trackDetached(finished)
  await accepted.wait
  try {
    // Relay acceptance is not upstream acceptance; Pi waits for response_start.
    expect(returned).toBe(false)
    expect(keep.trackedCount()).toBe(0)
    expect(tracking).toHaveBeenCalledTimes(0)
    upstream.open()
    expect(await finished).toContain('message_stop')
    expect(tracking).toHaveBeenCalledTimes(1)
    expect(keep.trackedCount()).toBe(1)
    expect(await keep.trackedRequest(sessionId)?.body.text()).toContain('Hello')
  } finally {
    upstream.open()
    await finished
  }
})

test('Pi keep-warm billing reports the shortest lifetime in a mixed sent body', async () => {
  const f = await fixture()
  const billing = captureBilling()
  let sentBody: string | undefined
  globalThis.fetch = Object.assign(
    async (
      _input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      sentBody = String(init?.body)
      return Response.json({ usage: { input_tokens: 1 } })
    },
    { preconnect: originalFetch.preconnect },
  )
  const prewarm = await __prewarmPiCacheKeepForTest({
    sessionId: 'pi-prewarm-mixed-lifetimes',
    url: 'https://api.anthropic.com/v1/messages',
    headers: new Headers({ 'content-type': 'application/json' }),
    bodyText: JSON.stringify({
      model: 'claude-fable-5-1',
      system: [
        {
          type: 'text',
          text: 'Stable',
          cache_control: { type: 'ephemeral', ttl: '1h' },
        },
      ],
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Hello',
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
      ],
    }),
    oauthAccountId: 'main',
    oauthAccountIdentity: fixtureAccountIdentity('main'),
    accountStoragePath: f.path,
  })
  expect(prewarm.ok).toBe(true)
  expect(sentBody).toBeDefined()
  const sent = JSON.parse(sentBody!)
  expect(sent.system[0].cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
  expect(sent.messages[0].content[0].cache_control).toEqual({
    type: 'ephemeral',
  })
  await Bun.sleep(10)
  expect(billing.sessions).toEqual(['pi-prewarm-mixed-lifetimes'])
  expect(billing.reports).toEqual([
    expect.objectContaining({
      request_kind: 'keep_warm',
      outcome: 'completed',
      cache: {
        ttl_ms: 300_000,
        warming: { on: true },
        chain: { continued: false, reason: 'not_chained' },
      },
    }),
  ])
})

test('Pi model-request billing carries the keep-warm state each accepted step leaves', async () => {
  const f = await fixture()
  const runtime = await f.native.service()
  await runtime.updateSettings((settings) => ({
    ...settings,
    quota: { enabled: false },
    claudeCache: { enabled: true, mode: 'hybrid' },
    cacheKeep: { enabled: true, always: true },
  }))
  const keep = new CacheKeepManager({
    loadStorage: async () => (await runtime.read()).policyStorage,
    setIntervalImpl: (() => ({ unref() {} })) as unknown as typeof setInterval,
    clearIntervalImpl: (() => {}) as typeof clearInterval,
    setTimeoutImpl: (() => ({ unref() {} })) as unknown as typeof setTimeout,
    clearTimeoutImpl: (() => {}) as typeof clearTimeout,
  })
  deferCleanup(() => keep.stop())
  const key = Symbol.for('cortexkit.routing')
  const globals = globalThis as Record<symbol, unknown>
  const previous = globals[key]
  const policies = new Map<string, unknown>()
  const reports: Record<string, unknown>[] = []
  globals[key] = (sessionId: string) => ({
    cache: () => policies.get(sessionId) ?? null,
    report: (payload: Record<string, unknown>) => {
      if (payload.kind === 'billing') reports.push(payload)
    },
  })
  deferCleanup(() => {
    if (previous === undefined) delete globals[key]
    else globals[key] = previous
  })
  let status = 200
  const fetchImpl = (async () =>
    status === 200
      ? Response.json({ id: 'msg_pi', usage: { input_tokens: 6 } })
      : Response.json({ type: 'error' }, { status })) as unknown as typeof fetch
  const step = async (sessionId: string) => {
    deferCleanup(() => sessionCacheActivity.forget(sessionId))
    await (
      await __sendPiAnthropicRequestForTest(
        {
          model,
          context,
          storagePath: f.path,
          streamOptions: { sessionId },
        },
        { fetch: fetchImpl, cacheKeep: keep },
      )
    ).text()
    await Bun.sleep(10)
    return reports.splice(0)
  }
  const warming = (report: Record<string, unknown> | undefined) =>
    (report?.cache as Record<string, unknown> | undefined)?.warming

  const [on] = await step('pi-warming-on')
  expect(on).toMatchObject({ outcome: 'completed' })
  expect(warming(on)).toEqual({ on: true })

  // A failed attempt still carries no cache facts, warming included.
  status = 500
  const [failed] = await step('pi-warming-on')
  status = 200
  expect(failed).toMatchObject({ outcome: 'failed', status: 500 })
  expect(failed?.cache).toBeUndefined()

  const hhmm = (at: number) => new Date(at).toISOString().slice(11, 16)
  const away = Date.now() + 6 * 3_600_000
  policies.set('pi-warming-on', {
    keep_warm: 'hours',
    hours: { from: hhmm(away), to: hhmm(away + 10 * 60_000), tz: 'UTC' },
  })
  const [stopped] = await step('pi-warming-on')
  expect(stopped).toMatchObject({ outcome: 'completed' })
  expect(warming(stopped)).toEqual({ on: false, stop_reason: 'outside-hours' })

  policies.set('pi-warming-plan-off', { keep_warm: 'off' })
  const [planOff] = await step('pi-warming-plan-off')
  expect(planOff).toMatchObject({ outcome: 'completed' })
  expect(warming(planOff)).toEqual({ on: false })

  await runtime.updateSettings((settings) => ({
    ...settings,
    cacheKeep: { enabled: false },
  }))
  const [localOff] = await step('pi-warming-local-off')
  expect(localOff).toMatchObject({ outcome: 'completed' })
  expect(warming(localOff)).toEqual({ on: false })
})

const PI_GATEWAY_SECRET = 'pi-gateway-header-secret'
const PI_GATEWAY = 'https://gateway.example.test'
async function useGateway(
  f: Awaited<ReturnType<typeof fixture>>,
  pathPrefix: string | undefined,
) {
  const runtime = await f.native.service()
  const gateway =
    pathPrefix === undefined
      ? undefined
      : {
          origin: PI_GATEWAY,
          pathPrefix,
          headers: [['x-gateway-key', PI_GATEWAY_SECRET]] as [string, string][],
        }
  const spy = spyOn(runtime, 'getClaudeGateway').mockReturnValue(gateway)
  deferCleanup(() => spy.mockRestore())
}
function recordSends(gatewayAnswer?: () => Response) {
  const sent: Array<{
    url: string
    headers: Headers
    body: string
    gzip: boolean
  }> = []
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request =
        input instanceof Request
          ? new Request(input, init)
          : new Request(String(input), init)
      const gzip = request.headers.get('content-encoding') === 'gzip'
      const bytes = Buffer.from(await request.arrayBuffer())
      const body = (gzip ? gunzipSync(bytes) : bytes).toString()
      sent.push({ url: request.url, headers: request.headers, body, gzip })
      if (gatewayAnswer && request.url.startsWith(PI_GATEWAY))
        return gatewayAnswer()
      if (request.url.includes('/api/oauth/usage'))
        return Response.json({
          five_hour: {
            utilization: 0,
            resets_at: new Date(Date.now() - 120_000).toISOString(),
          },
          seven_day: {
            utilization: 0,
            resets_at: new Date(Date.now() + 604_800_000).toISOString(),
          },
        })
      // Prime asks for one token and reads a JSON answer.
      if (body && JSON.parse(body).max_tokens === 1)
        return Response.json(
          { usage: { input_tokens: 11, output_tokens: 1 } },
          { headers: { 'request-id': 'req_pi_gateway_prime' } },
        )
      return success()
    },
    { preconnect: originalFetch.preconnect },
  )
  return sent
}
async function sendPrimary(
  f: Awaited<ReturnType<typeof fixture>>,
  sessionId: string,
) {
  beginPiPrimaryTurn(f.path, sessionId)
  deferCleanup(() => {
    endPiPrimaryTurn(f.path, sessionId)
    forgetPiMessageThread(sessionId)
  })
  const response = await __sendPiAnthropicRequestForTest(
    {
      model,
      context: {
        ...context,
        messages: [{ role: 'user', content: 'x'.repeat(9000), timestamp: 1 }],
      },
      storagePath: f.path,
      requestOrigin: 'agent-loop',
      streamOptions: {
        sessionId,
        onPayload: (payload) => payload,
        onResponse: () => {},
        onProviderStreamEvent: () => {},
      },
    },
    { native: f.native, fetch: globalThis.fetch },
  )
  await response.text()
}

test('Pi gzips eligible prewarms and rescues them with the same signed body outside the diagnostics chain', async () => {
  const f = await fixture()
  const sent: Array<{ encoding: string | null; body: string }> = []
  globalThis.fetch = Object.assign(
    async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const encoding = new Headers(init?.headers).get('content-encoding')
      const body =
        encoding === 'gzip'
          ? gunzipSync(init?.body as Uint8Array).toString()
          : String(init?.body)
      sent.push({ encoding, body })
      if (encoding === 'gzip')
        return new Response('Unsupported content-encoding: gzip', {
          status: 415,
        })
      return Response.json({ usage: { cache_read_input_tokens: 1 } })
    },
    { preconnect: originalFetch.preconnect },
  )
  const result = await __prewarmPiCacheKeepForTest({
    sessionId: 'pi-gzip-warm',
    url: 'https://api.anthropic.com/v1/messages?beta=true',
    headers: new Headers(),
    bodyText: JSON.stringify({
      model: model.id,
      max_tokens: 128,
      diagnostics: { previous_message_id: 'msg_pi_conversation' },
      system: [
        {
          type: 'text',
          text: 'stable prefix '.repeat(500),
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: [{ role: 'user', content: 'warm' }],
    }),
    oauthAccountId: 'main',
    oauthAccountIdentity: fixtureAccountIdentity('main'),
    accountStoragePath: f.path,
  })
  expect(result.ok).toBe(true)
  expect(sent.map(({ encoding }) => encoding)).toEqual(['gzip', null])
  expect(JSON.parse(sent[0]!.body)).not.toHaveProperty('diagnostics')
  expect(sent[0]?.body.trimEnd()).toBe(sent[1]?.body)
})

test('Pi sends model and keep-warm requests to the gateway as full uncompressed requests', async () => {
  const f = await fixture()
  const sent = recordSends()
  // Without a gateway the same primary request is threaded and gzipped.
  await useGateway(f, undefined)
  await sendPrimary(f, 'pi-gateway-control')
  expect(sent).toHaveLength(1)
  expect(sent[0]?.url).toBe('https://api.anthropic.com/v1/messages?beta=true')
  expect(sent[0]?.gzip).toBe(true)
  expect(JSON.parse(sent[0]!.body).thread).toEqual({ type: 'create' })

  await useGateway(f, '/claude')
  await sendPrimary(f, 'pi-gateway-primary')
  expect(sent).toHaveLength(2)
  const live = sent[1]!
  expect(live.url).toBe(`${PI_GATEWAY}/claude/v1/messages?beta=true`)
  expect(live.headers.get('x-gateway-key')).toBe(PI_GATEWAY_SECRET)
  expect(live.headers.get('authorization')).toMatch(
    /^Bearer vault-test-access-/,
  )
  expect(live.gzip).toBe(false)
  expect(JSON.parse(live.body).thread).toBeUndefined()
  expect(await signRequestBody(live.body)).toBe(live.body)

  const prewarm = await __prewarmPiCacheKeepForTest({
    sessionId: 'pi-gateway-warm',
    // CacheKeep keeps the Anthropic URL and applies the current gateway.
    url: 'https://api.anthropic.com/v1/messages?beta=true',
    headers: new Headers(),
    bodyText: live.body,
    oauthAccountId: 'main',
    oauthAccountIdentity: fixtureAccountIdentity('main'),
    accountStoragePath: f.path,
  })
  expect(prewarm).toMatchObject({ ok: true })
  expect(sent).toHaveLength(3)
  const warm = sent[2]!
  expect(warm.url).toBe(`${PI_GATEWAY}/claude/v1/messages?beta=true`)
  expect(warm.headers.get('x-gateway-key')).toBe(PI_GATEWAY_SECRET)
  expect(warm.gzip).toBe(false)
  expect(JSON.parse(warm.body).thread).toBeUndefined()
  expect(JSON.parse(warm.body).max_tokens).toBe(0)
})

test('Pi Prime goes to the gateway; quota reads stay on Anthropic', async () => {
  const f = await fixture()
  await useGateway(f, '/claude')
  const runtime = await f.native.service()
  await runtime.updateSettings((settings) => ({
    ...settings,
    prime: { enabled: true },
  }))
  f.native.prime!.manager.options.markerDir = join(dir!, 'prime')
  const sent = recordSends()
  await f.native.prime!.manager.tick()
  const models = sent.filter((entry) => entry.url.includes('/v1/messages'))
  expect(models.map((entry) => entry.url)).toEqual([
    `${PI_GATEWAY}/claude/v1/messages?beta=true`,
  ])
  expect(models[0]?.headers.get('x-gateway-key')).toBe(PI_GATEWAY_SECRET)
  for (const entry of sent.filter(
    (item) => !item.url.includes('/v1/messages'),
  )) {
    expect(new URL(entry.url).origin).toBe('https://api.anthropic.com')
    expect(entry.headers.has('x-gateway-key')).toBe(false)
  }
})

test('Pi sends to the gateway instead of a configured relay, with one warning', async () => {
  const f = await fixture('main-first', true)
  await useGateway(f, '/relayed')
  const records: LogTestRecord[] = []
  __setLogTestSink((record) => records.push(record))
  deferCleanup(() => __setLogTestSink(null))
  const sent = recordSends()
  await sendPrimary(f, 'pi-gateway-relay-1')
  await sendPrimary(f, 'pi-gateway-relay-2')
  expect(sent.map((entry) => entry.url)).toEqual([
    `${PI_GATEWAY}/relayed/v1/messages?beta=true`,
    `${PI_GATEWAY}/relayed/v1/messages?beta=true`,
  ])
  expect(
    records.filter(
      (record) =>
        record.level === 'warn' && record.message.includes('relay is not used'),
    ),
  ).toHaveLength(1)
})

test('Pi still refuses a foreign model baseUrl with a gateway set', async () => {
  const f = await fixture()
  await useGateway(f, '/claude')
  const sent = recordSends()
  const result = await streamCortexKitAnthropic(
    { ...model, baseUrl: `${PI_GATEWAY}/claude` },
    context,
  ).result()
  expect(result.stopReason).toBe('error')
  expect(result.errorMessage).toContain('official Anthropic HTTPS origin')
  expect(sent).toEqual([])
})

test('Pi redacts a gateway error that echoes a gateway header value, in the response, logs and dump', async () => {
  const f = await fixture()
  await useGateway(f, '/redact')
  const runtime = await f.native.service()
  await runtime.updateSettings((settings) => ({
    ...settings,
    dump: { enabled: true },
  }))
  const dumps = await mkdtemp(join(dir!, 'dumps-'))
  const previousDir = process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumps
  deferCleanup(() => {
    if (previousDir === undefined)
      delete process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
    else process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = previousDir
  })
  const records: LogTestRecord[] = []
  __setLogTestSink((record) => records.push(record))
  deferCleanup(() => __setLogTestSink(null))
  const sent = recordSends(() =>
    Response.json(
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: `gateway rejected key ${PI_GATEWAY_SECRET}`,
        },
      },
      { status: 400 },
    ),
  )
  const response = await __sendPiAnthropicRequestForTest(
    {
      model,
      context,
      storagePath: f.path,
      streamOptions: { sessionId: 'pi-gateway-redact' },
    },
    { native: f.native, fetch: globalThis.fetch },
  )
  const text = await response.text()
  expect(sent.some((entry) => entry.url.startsWith(PI_GATEWAY))).toBe(true)
  expect(text).not.toContain(PI_GATEWAY_SECRET)
  expect(text).toContain('[REDACTED]')
  await Bun.sleep(20)
  expect(JSON.stringify(records)).not.toContain(PI_GATEWAY_SECRET)
  const files = await readdir(dumps)
  expect(files.length).toBeGreaterThan(0)
  for (const name of files)
    expect(await readFile(join(dumps, name), 'utf8')).not.toContain(
      PI_GATEWAY_SECRET,
    )
})

test('Pi keep-warm uses the gateway of the target runtime, not the default-path runtime', async () => {
  const f = await fixture()
  await useGateway(f, '/target')
  const sent = recordSends()
  await sendPrimary(f, 'pi-gateway-target')
  const live = sent.at(-1)!
  expect(live.url).toBe(`${PI_GATEWAY}/target/v1/messages?beta=true`)
  // The default storage path now names another install with no runtime.
  const otherStoragePath = join(dir!, 'other-install.json')
  process.env.PI_ANTHROPIC_AUTH_FILE = otherStoragePath
  try {
    const prewarm = await __prewarmPiCacheKeepForTest({
      sessionId: 'pi-gateway-target-warm',
      url: 'https://api.anthropic.com/v1/messages?beta=true',
      headers: new Headers(),
      bodyText: live.body,
      oauthAccountId: 'main',
      oauthAccountIdentity: fixtureAccountIdentity('main'),
      accountStoragePath: f.path,
    })
    expect(prewarm).toMatchObject({ ok: true })
    expect(sent.at(-1)?.url).toBe(`${PI_GATEWAY}/target/v1/messages?beta=true`)
    expect(sent.at(-1)?.headers.get('x-gateway-key')).toBe(PI_GATEWAY_SECRET)
  } finally {
    // CacheKeep can open the default runtime to read refusal fallback mode.
    await closePiNativeRuntime(otherStoragePath)
  }
})
