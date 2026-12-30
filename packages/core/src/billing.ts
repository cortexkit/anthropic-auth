import { randomUUID } from 'node:crypto'
import {
  type BillingUsage,
  billingSignIn,
  type ReportRoutingInput,
  reportRouting,
} from '@cortexkit/common-auth/routing-accessor'
import type { CacheChain } from './cache-chain.ts'
import { CatalogTrustRefusal } from './catalog-trust-guard.ts'
import { logger, shouldEmit } from './logger.ts'
import type { NativeCustodyReceipt } from './native-custody.ts'
import type { createRefusalBillingFacts } from './refusal-fallback-billing.ts'
import { createServerFallbackBilling } from './server-fallback.ts'
import {
  copyStreamResponseTiming,
  streamResponseTiming,
} from './stream-completion.ts'
import {
  type AnthropicStreamTimingOptions,
  createStreamTiming,
  type StreamTimingOutcome,
} from './stream-timing.ts'

export type { AnthropicStreamTimingOptions } from './stream-timing.ts'

export type AnthropicBillingReport = Extract<
  ReportRoutingInput,
  { kind: 'billing' }
>
type BillingReport = AnthropicBillingReport
type BillingCache = NonNullable<BillingReport['cache']>
export type AnthropicBillingWarming = NonNullable<BillingCache['warming']>

/** Bind billing to the credential receipt used for the send, not a later login. */
export function vaultBillingSignIn(
  receipt: NativeCustodyReceipt,
): AnthropicBillingReport['signIn'] {
  return billingSignIn(receipt.rowFacts, 'anthropic')
}

export type AnthropicBillingRequest = Omit<
  BillingReport,
  | 'kind'
  | 'attemptId'
  | 'provider'
  | 'cache'
  | 'outcome'
  | 'status'
  | 'providerRequestId'
  | 'providerResponseId'
  | 'usage'
  | 'usageByModel'
> & {
  attemptId?: string
  cache?: Omit<BillingCache, 'chain'> & { chain?: never }
  /** The chain of this physical request, set only for a prepared conversation. */
  cacheChain?: CacheChain
  /**
   * Read once a completed response finishes, after the host has let CacheKeep
   * track or refuse it, so the report carries the keep-warm state that request
   * produced. Must not wait or do I/O; `undefined` leaves `cache.warming` out.
   */
  cacheWarming?: () => AnthropicBillingWarming | undefined
  /**
   * Set only for an origin request that finished without a refusal, and is
   * still the session's current request: its report waits (at most one
   * second) for the keep-warm template to be published, so the report's
   * warming state includes it.
   */
  cacheWarmingAfter?: () => Promise<void> | undefined
  /** Refusal facts, resolved once the refused attempt and any retry are combined into the host's one reply. */
  refusalBilling?: ReturnType<typeof createRefusalBillingFacts>
  /** Set only when the OAuth request actually sends provider fallback opt-in. */
  serverFallbackBilling?: Parameters<typeof createServerFallbackBilling>[0]
  /** In-process consumer of each billing report; nothing it adds is sent to shared routing. */
  onReport?: (report: AnthropicBillingReport) => void
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

function usageCounts(raw: Record<string, unknown>): BillingUsage {
  const usage: BillingUsage = {}
  for (const [from, to] of [
    ['input_tokens', 'input'],
    ['output_tokens', 'output'],
    ['cache_read_input_tokens', 'cacheRead'],
    ['cache_creation_input_tokens', 'cacheWrite'],
  ] as const) {
    const value = count(raw[from])
    if (value !== undefined) usage[to] = value
  }
  const creation = record(raw.cache_creation)
  const short = count(creation?.ephemeral_5m_input_tokens)
  const long = count(creation?.ephemeral_1h_input_tokens)
  if (short !== undefined) usage.cacheWrite5m = short
  if (long !== undefined) usage.cacheWrite1h = long
  if (short !== undefined || long !== undefined)
    usage.cacheWrite = (short ?? 0) + (long ?? 0)
  const thinking = count(record(raw.output_tokens_details)?.thinking_tokens)
  if (thinking !== undefined) {
    usage.reasoning = thinking
    usage.reasoningIncludedInOutput = true
  }
  return usage
}

function addUsage(total: BillingUsage, usage: BillingUsage) {
  for (const field of [
    'input',
    'output',
    'cacheRead',
    'cacheWrite',
    'cacheWrite5m',
    'cacheWrite1h',
    'reasoning',
  ] as const) {
    const value = usage[field]
    if (value !== undefined) total[field] = (total[field] ?? 0) + value
  }
  if (usage.reasoningIncludedInOutput) total.reasoningIncludedInOutput = true
}

/** Iteration usage is the billed sum; top-level usage can describe only the last model. */
export function anthropicBillingUsage(raw: Record<string, unknown>): {
  usage: BillingUsage
  usageByModel?: BillingReport['usageByModel']
} {
  if (!Array.isArray(raw.iterations)) return { usage: usageCounts(raw) }
  const usage: BillingUsage = {}
  const byModel = new Map<string, BillingUsage>()
  for (const item of raw.iterations) {
    const iteration = record(item)
    if (!iteration) continue
    const counts = usageCounts(iteration)
    addUsage(usage, counts)
    if (typeof iteration.model === 'string') {
      const modelUsage = byModel.get(iteration.model) ?? {}
      addUsage(modelUsage, counts)
      byModel.set(iteration.model, modelUsage)
    }
  }
  return {
    usage,
    usageByModel: [...byModel].map(([modelUsed, modelUsage]) => ({
      modelUsed,
      usage: modelUsage,
    })),
  }
}

function hasRoutingAccessor() {
  try {
    return (
      typeof Reflect.get(globalThis, Symbol.for('cortexkit.routing')) ===
      'function'
    )
  } catch {
    return false
  }
}

function detachReport(
  report: BillingReport,
  onReport?: AnthropicBillingRequest['onReport'],
) {
  const routing = hasRoutingAccessor()
  if (!routing && !onReport) return
  // Routing's report callback may never settle; request handling never awaits it.
  setTimeout(() => {
    try {
      if (routing) reportRouting(report)
    } catch {}
    try {
      onReport?.(report)
    } catch {}
  }, 0).unref?.()
}

function identity({
  cacheChain: _chain,
  cacheWarming: _,
  cacheWarmingAfter: _after,
  refusalBilling: _refusal,
  serverFallbackBilling: _server,
  onReport: _observer,
  signIn,
  ...input
}: AnthropicBillingRequest) {
  return {
    ...input,
    ...(signIn && { signIn }),
    kind: 'billing' as const,
    provider: 'anthropic',
    attemptId: input.attemptId ?? randomUUID(),
  }
}

function publishedCache(
  cache: AnthropicBillingRequest['cache'],
  { cacheChain, chargeBasis }: AnthropicBillingRequest,
): BillingReport['cache'] {
  if (chargeBasis === 'metered_api') return cache
  if (cacheChain) return { ...cache, chain: cacheChain }
  if (cache)
    return { ...cache, chain: { continued: false, reason: 'not_chained' } }
}

export function reportAnthropicBillingFailure(input: AnthropicBillingRequest) {
  detachReport(
    {
      ...identity(input),
      cache: publishedCache(undefined, input),
      outcome: 'failed',
    },
    input.onReport,
  )
}

function createBillingCollector(
  input: AnthropicBillingRequest,
  status: number,
  headers: Headers,
  sse: boolean,
) {
  const base = {
    ...identity(input),
    status,
    providerRequestId: headers.get('request-id') ?? undefined,
  }
  const serverFallback =
    input.serverFallbackBilling &&
    createServerFallbackBilling(input.serverFallbackBilling)
  let sent = false
  let finalUsage = false
  let failed = status >= 400
  let stopReason: unknown
  let stopped = false
  let refusalContent = false
  let providerResponseId: string | undefined
  let rawUsage: Record<string, unknown> = {}
  const finish = () => {
    if (sent) return
    sent = true
    const measured = anthropicBillingUsage(rawUsage)
    // message_start's zero output is not a measurement of final output.
    if (!finalUsage) delete measured.usage.output
    // A stream is complete only once message_stop arrives after its final usage.
    const completed = finalUsage && (!sse || stopped)
    const outcome = failed ? 'failed' : completed ? 'completed' : 'cut'
    let fallback: BillingReport['fallback'] =
      outcome === 'completed' ? serverFallback?.facts() : undefined
    const publish = (readWarming: boolean) => {
      let cache = failed ? undefined : base.cache
      if (readWarming && !cache?.warming && input.cacheWarming) {
        let warming: AnthropicBillingWarming | undefined
        try {
          warming = input.cacheWarming()
        } catch {}
        if (warming) cache = { ...cache, warming }
      }
      detachReport(
        {
          ...base,
          cache: publishedCache(cache, input),
          providerResponseId,
          outcome,
          ...measured,
          ...(fallback && { fallback }),
        },
        input.onReport,
      )
    }
    if (outcome !== 'completed') {
      publish(false)
      return
    }
    let publication: Promise<void> | undefined
    if (
      stopped &&
      !refusalContent &&
      (stopReason === 'end_turn' ||
        stopReason === 'tool_use' ||
        stopReason === 'max_tokens')
    ) {
      try {
        publication = input.cacheWarmingAfter?.()
      } catch {}
    }
    const refusal = input.refusalBilling
    let facts: Promise<void> | undefined
    if (refusal?.routedAnswer) {
      if ((stopped || !sse) && stopReason !== 'refusal')
        fallback = refusal.routedAnswer()
    } else if (
      stopped &&
      refusal &&
      (!refusal.refusalOnly || stopReason === 'refusal')
    ) {
      facts = refusal.promise.then((value) => {
        fallback = value
      })
    }
    if (!publication && !facts) {
      publish(!input.cacheWarmingAfter)
      return
    }
    // Billing can wait for the join and cache bookkeeping, but never holds the reply.
    let reported = false
    const report = () => {
      if (reported) return
      reported = true
      clearTimeout(timeout)
      publish(!input.cacheWarmingAfter || !!publication)
    }
    const timeout = setTimeout(() => {
      if (publication)
        logger.warn('billing', 'timed out waiting for the CacheKeep template')
      report()
    }, 1000)
    timeout.unref?.()
    void Promise.all([publication, facts]).then(report, report)
  }
  const observe = (event: Record<string, unknown>) => {
    serverFallback?.observe(event)
    const message = record(event.message) ?? event
    if (typeof message.id === 'string') providerResponseId = message.id
    const usage = record(message.usage)
    if (usage) {
      const startCache = record(rawUsage.cache_creation)
      const endCache = record(usage.cache_creation)
      rawUsage = {
        ...rawUsage,
        ...usage,
        ...((startCache || endCache) && {
          cache_creation: { ...startCache, ...endCache },
        }),
      }
    }
    if (event.type === 'error') failed = true
    if (
      event.type === 'content_block_start' &&
      record(event.content_block)?.type === 'refusal'
    )
      refusalContent = true
    if (event.type === 'message_delta') {
      if (usage) finalUsage = true
      stopReason = record(event.delta)?.stop_reason
    }
    if (event.type === 'message' && usage) {
      finalUsage = true
      stopReason = event.stop_reason
    }
    if (event.type === 'message_stop') {
      stopped = true
      finish()
    }
    if (!sse && record(event.usage)) finalUsage = true
  }
  return { observe, finish }
}

/** One parser per physical upstream response, including relay responses. */
export function createAnthropicBillingObserver(
  input: AnthropicBillingRequest | undefined,
  status: number,
  headers: Headers,
  sse = headers.get('content-type')?.includes('text/event-stream') ?? false,
  timing?: AnthropicStreamTimingOptions,
) {
  const billing = input && createBillingCollector(input, status, headers, sse)
  const streamTiming =
    sse && timing && createStreamTiming(timing, status, headers)
  const decoder = new TextDecoder()
  const maxPending = 1_048_576
  let pending = ''
  let overflow = false
  const parse = (text: string) => {
    try {
      const event = record(JSON.parse(text))
      if (!event) return
      if (streamTiming)
        streamTiming.observe(
          event.type,
          event.type === 'message_start'
            ? record(event.message)
            : record(event.delta),
          event.index,
        )
      billing?.observe(event)
    } catch {}
  }
  const consume = (chunk: Uint8Array) => {
    if (!billing && !streamTiming) return
    if (streamTiming) streamTiming.read(chunk.byteLength)
    const text = decoder.decode(chunk, { stream: true })
    if (!sse) {
      if (pending.length + text.length <= maxPending) pending += text
      else overflow = true
      return
    }
    for (const part of text.split(/(?<=[\r\n])/)) {
      if (pending.length + part.length > maxPending) overflow = true
      if (!overflow) pending += part
      if (/[\r\n]$/.test(part)) {
        if (!overflow && pending.startsWith('data:'))
          parse(pending.slice(5).trim())
        pending = ''
        overflow = false
      }
    }
  }
  return {
    push: consume,
    finish(outcome: StreamTimingOutcome = 'complete') {
      if (!sse && !overflow && billing) parse(pending + decoder.decode())
      billing?.finish()
      if (streamTiming) streamTiming.finish(outcome)
    },
  }
}

/** Observe only consumed response bytes: no tee, background drain or prompt logging. */
export function observeAnthropicBillingResponse(
  input: AnthropicBillingRequest | undefined,
  response: Response,
  sse = response.headers.get('content-type')?.includes('text/event-stream') ??
    false,
  timing?: AnthropicStreamTimingOptions,
): Response {
  const billing =
    input && (hasRoutingAccessor() || input.onReport) ? input : undefined
  const enabledTiming =
    timing && sse && shouldEmit('debug') ? timing : undefined
  if (!billing && !enabledTiming) return response
  const measured = enabledTiming ? streamResponseTiming(response) : undefined
  const observer = createAnthropicBillingObserver(
    billing,
    response.status,
    response.headers,
    sse,
    enabledTiming
      ? {
          ...enabledTiming,
          sentAt: enabledTiming.sentAt ?? measured?.sent,
          headersAt: enabledTiming.headersAt ?? measured?.headers,
        }
      : undefined,
  )
  if (!response.ok || !response.body) {
    observer.finish()
    return response
  }
  const reader = response.body.getReader()
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await reader.read()
          if (next.done) {
            observer.finish()
            controller.close()
            reader.releaseLock()
          } else {
            observer.push(next.value)
            controller.enqueue(next.value)
          }
        } catch (error) {
          observer.finish(
            error instanceof Error && error.name === 'AbortError'
              ? 'aborted'
              : 'error',
          )
          controller.error(error)
          reader.releaseLock()
        }
      },
      cancel(reason) {
        observer.finish('aborted')
        try {
          return reader.cancel(reason)
        } finally {
          reader.releaseLock()
        }
      },
    },
    { highWaterMark: 0 },
  )
  return copyStreamResponseTiming(
    response,
    new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
  )
}

/** Call only at the physical send boundary, after authorization and local admission. */
export async function withAnthropicBilling(
  input: AnthropicBillingRequest,
  send: () => Promise<Response>,
): Promise<Response> {
  let response: Response
  try {
    response = await send()
  } catch (error) {
    // This refusal comes from the sender's own last check: nothing was sent.
    if (!(error instanceof CatalogTrustRefusal))
      reportAnthropicBillingFailure(input)
    throw error
  }
  return observeAnthropicBillingResponse(input, response)
}
