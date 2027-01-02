import { createHash, type Hash, randomUUID } from 'node:crypto'
import {
  type CacheChain,
  chainReasonOutlivesFailedSend,
} from './cache-chain.ts'
import { signRequestBody } from './cch.ts'
import {
  hasFallbackCreditInRequest,
  withoutFallbackCredit,
} from './fallback-credit.ts'
import { logger, shouldEmit } from './logger.ts'
import {
  type FullCacheTail,
  fullCacheTailExpired,
  type MessageThreadTailHost,
  MessageThreadTailStore,
} from './message-thread-tail-store.ts'
import type { NativeLocalPoolBinding } from './pool-binding.ts'
import { raceWithSignal } from './request-abort.ts'
import {
  isServerFallbackUsageMarker,
  SERVER_SIDE_FALLBACK_BETA,
} from './server-fallback-usage.ts'
import {
  createSseFramer,
  decodeSseFrame,
  finishSseFrame,
  parseSseFrame,
} from './sse.ts'
import { copyStreamResponseTiming } from './stream-completion.ts'
import { rememberOmittedCacheMarkers } from './thread-cache-markers.ts'

export const MESSAGE_THREADS_BETA = 'message-threads-2026-08-12'
const MAX_AGE_MS = 5 * 60_000
const MAX_SESSIONS = 2048
// Bound digest storage too: session count alone does not bound long histories.
const MAX_MESSAGE_HASHES = 131_072
const MESSAGE_HASH_BYTES = 32

type Body = Record<string, unknown>
export interface MessageThreadInput {
  body: Body
  betas: string[]
  account: string
  // Credential row identity: stable on refresh, replaced on re-login; never a token.
  credential: string
  session: string
  request?: string
  // Request-local spellings accepted by the host's response decoder.
  replyToolNames?: ReadonlyMap<string, string | null>
  // The host selects a replaceable cache marker on the final body, if any.
  cacheSlot?: (body: Body) => Body | undefined
  stateless?: boolean
}
export interface MessageThreadSnapshot {
  identity: string
  accountIdentity: string
  credentialIdentity: string
  fingerprint: string
  // One short digest per fixed field, to name the fields that changed.
  fixedFields: FixedFieldDigests
  // Consecutive raw SHA-256 digests, in request order.
  messages: Uint8Array
  prefix: string
}
export interface MessageThreadAnchor extends MessageThreadSnapshot {
  messageId: string
  completedAt: number
  replyFingerprint: string
  replySummary?: ReplySummary
  fixedCacheLayout?: FixedCacheLayout
  // A request in this thread already carried a 5-minute cache marker.
  shortCacheSent?: boolean
}
type FixedFieldDigests = Readonly<Record<string, string>>
type AnchorMetadata = Pick<MessageThreadAnchor, 'identity' | 'completedAt'>
type ConsumedAnchor = AnchorMetadata & {
  reason: MessageThreadCreateReason | undefined
}
export type MessageThreadDecision =
  | { type: 'create' }
  | { type: 'continue'; previousMessageId: string; deltaMessages: unknown[] }

export type MessageThreadCreateReason =
  | 'no_anchor'
  | 'clock_rollback'
  | 'expired'
  | 'identity_changed'
  | 'too_few_messages'
  | 'assistant_missing'
  | 'extra_assistant'
  | 'reply_invalid'
  | 'reply_changed'
  | 'fixed_changed'
  | 'prefix_changed'
  | 'ttl_order'
  | 'stateless'

export type MessageThreadDisposition =
  | 'never_seen'
  | 'superseded'
  | 'stream_cancelled'
  | 'stream_error'
  | 'signal_aborted'
  | 'invalid_completion'
  | 'invalid_reply'
  | 'response_refusal'
  | 'response_fallback'
  | 'response_rewritten'
  | 'thread_rejected'
  | 'account_disabled'
  | 'evicted'
  | 'session_closed'
  | 'session_deleted'

/** Refresh preserves the local epoch; replacing a login advances it even when the row id is reused. */
export function localMessageThreadCredential(
  binding: NativeLocalPoolBinding,
): string {
  return JSON.stringify([
    'local',
    binding.storageId,
    binding.rowId,
    binding.credentialEpoch,
  ])
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

type ReplyToolName = (name: unknown) => string | undefined

function normalizedReplyName(name: string): string {
  const bare = name.startsWith('mcp_') ? name.slice(4) : name
  return `${bare.charAt(0).toUpperCase()}${bare.slice(1)}`
}

// Use the host's response-decoder map to identify the original tool target.
// Without a host map, prefer exact declarations, then unambiguous aliases.
function replyToolNameResolver(
  input: Pick<MessageThreadInput, 'body' | 'replyToolNames'>,
): ReplyToolName {
  const supplied = input.replyToolNames
  if (supplied)
    return (value) => {
      if (typeof value !== 'string' || !value) return undefined
      const target = supplied.get(value)
      return typeof target === 'string' ? target : undefined
    }
  const exact = new Map<string, string | null>()
  const aliases = new Map<string, string | null>()
  const tools = Array.isArray(input.body.tools) ? input.body.tools : []
  for (const [index, tool] of tools.entries()) {
    if (!isBody(tool) || typeof tool.name !== 'string') continue
    const name = normalizedReplyName(tool.name)
    const target = `${index}:${name}`
    exact.set(tool.name, exact.has(tool.name) ? null : target)
    aliases.set(name, aliases.has(name) ? null : target)
  }
  return (value) => {
    if (typeof value !== 'string' || !value) return undefined
    const target = exact.has(value)
      ? exact.get(value)
      : aliases.get(normalizedReplyName(value))
    return typeof target === 'string' ? target : undefined
  }
}

type ReplyBlockType = 'text' | 'thinking' | 'redacted_thinking' | 'tool_use'

interface ReplyBlockSummary {
  type: ReplyBlockType
  length: number
  signatureLength?: number
  hash: string
  chunks?: Uint32Array
}

type ReplySummary = readonly ReplyBlockSummary[]

const REPLY_CHUNK_CHARS = 64
const MAX_REPLY_CHUNKS = 512

class ReplyTextDigest {
  private readonly full = createHash('sha256')
  private readonly chunks: number[] = []
  private chunk?: Hash
  private length = 0

  append(text: string): void {
    // Hash code units so splitting a surrogate pair across deltas or chunks
    // does not change the digest, without buffering any plaintext.
    this.full.update(text, 'utf16le')
    let position = this.length
    this.length += text.length
    for (
      let i = 0;
      i < text.length && this.chunks.length < MAX_REPLY_CHUNKS;
    ) {
      this.chunk ??= createHash('sha256')
      const count = Math.min(
        REPLY_CHUNK_CHARS - (position % REPLY_CHUNK_CHARS),
        text.length - i,
      )
      this.chunk.update(text.slice(i, i + count), 'utf16le')
      i += count
      position += count
      if (position % REPLY_CHUNK_CHARS === 0) this.finishChunk()
    }
  }

  private finishChunk(): void {
    // The first eight hex digits of SHA-256 fit in one unsigned 32-bit word.
    if (this.chunk) this.chunks.push(this.chunk.digest().readUInt32BE(0))
    this.chunk = undefined
  }

  finish(): { length: number; digest: string; chunks: Uint32Array } {
    this.finishChunk()
    return {
      length: this.length,
      digest: this.full.digest('hex'),
      chunks: Uint32Array.from(this.chunks),
    }
  }
}

interface ReplyBlockState {
  type: string
  signature?: Hash
  signatureLength: number
  id?: string
  name?: string
  input?: unknown
  inputJson?: string
  textHasContent: boolean
  text?: Hash
  committedText?: Hash
  diagnosticText?: ReplyTextDigest
}

const MAX_REPLY_INPUT_CHARS = 1_048_576

function hasOnlyTextFields(block: Body): boolean {
  return Object.keys(block).every(
    (key) => key === 'type' || key === 'text' || key === 'cache_control',
  )
}

// Match semantic tool calls and ordered blocks, allowing only tool-name
// normalization and whitespace rewrites. Retain only a digest of stopped tool JSON.
class ReplyFingerprint {
  private readonly open = new Map<number, ReplyBlockState>()
  private readonly seen = new Set<number>()
  private readonly ignored = new Set<number>()
  private readonly tools = new Map<number, [string, string, string]>()
  private readonly layout = new Map<number, Body>()
  private readonly textBlocks = new Map<number, string>()
  private readonly signatures = new Map<number, [string, string]>()
  private readonly summary = new Map<number, ReplyBlockSummary>()
  private readonly text = createHash('sha256')
  private committedText = this.text.copy()
  private hasText = false
  private activeText: number | undefined
  private lastText = -1
  private inputChars = 0
  private invalid = false

  constructor(
    private readonly normalizeToolName: ReplyToolName,
    private readonly summarize = false,
  ) {}

  private appendText(value: string): void {
    const part = this.hasText ? value : value.trimStart()
    const visible = part.trimEnd()
    if (visible) {
      this.text.update(visible)
      this.committedText = this.text.copy()
      this.hasText = true
    }
    if (this.hasText) this.text.update(part.slice(visible.length))
  }

  private appendBlockText(state: ReplyBlockState, value: string): void {
    state.diagnosticText?.append(value)
    state.text ??= createHash('sha256')
    state.committedText ??= state.text.copy()
    const part = state.textHasContent ? value : value.trimStart()
    const visible = part.trimEnd()
    if (visible) {
      state.committedText = state.text.copy().update(visible)
      state.textHasContent = true
    }
    state.text.update(part)
    this.appendText(value)
  }

  start(index: unknown, block: unknown): void {
    if (
      typeof index !== 'number' ||
      !Number.isInteger(index) ||
      index < 0 ||
      !isBody(block) ||
      typeof block.type !== 'string' ||
      this.seen.has(index)
    ) {
      this.invalid = true
      return
    }
    // Reject text blocks with citations or unknown metadata so replies differing
    // only in those fields cannot continue the same stored conversation.
    if (block.type === 'text' && !hasOnlyTextFields(block)) {
      this.invalid = true
      return
    }
    this.seen.add(index)
    // Host-only usage parts are stripped before sending history and must not
    // change the provider reply fingerprint used to continue a message thread.
    if (isServerFallbackUsageMarker(block)) {
      this.ignored.add(index)
      return
    }
    const state: ReplyBlockState = {
      type: block.type,
      signatureLength: 0,
      textHasContent: false,
    }
    if (this.summarize && (block.type === 'text' || block.type === 'thinking'))
      state.diagnosticText = new ReplyTextDigest()
    if (
      !['text', 'tool_use', 'thinking', 'redacted_thinking'].includes(
        block.type,
      )
    )
      this.invalid = true
    if (block.type === 'text') {
      if (this.activeText !== undefined || index < this.lastText)
        this.invalid = true
      this.activeText = index
      this.lastText = index
      const text = typeof block.text === 'string' ? block.text : ''
      this.appendBlockText(state, text)
    }
    if (block.type === 'tool_use') {
      if (typeof block.id !== 'string' || !block.id) this.invalid = true
      else state.id = block.id
      state.name = this.normalizeToolName(block.name)
      if (!state.name) this.invalid = true
      state.input = block.input
    }
    if (block.type === 'thinking' || block.type === 'redacted_thinking') {
      if (typeof block.thinking === 'string')
        state.diagnosticText?.append(block.thinking)
      state.signature = createHash('sha256')
      const signature =
        block.type === 'redacted_thinking' ? block.data : block.signature
      if (typeof signature === 'string') {
        state.signature.update(signature)
        state.signatureLength += signature.length
      }
    }
    this.open.set(index, state)
  }

  delta(index: unknown, delta: unknown): void {
    if (typeof index === 'number' && this.ignored.has(index)) return
    const state = typeof index === 'number' ? this.open.get(index) : undefined
    if (!state || !isBody(delta) || delta.type === 'citations_delta') {
      this.invalid = true
      return
    }
    if (this.invalid) return
    if (delta.type === 'text_delta') {
      if (
        state.type !== 'text' ||
        this.activeText !== index ||
        typeof delta.text !== 'string'
      )
        this.invalid = true
      else {
        this.appendBlockText(state, delta.text)
      }
    }
    if (delta.type === 'signature_delta') {
      if (!state.signature || typeof delta.signature !== 'string')
        this.invalid = true
      else {
        state.signature.update(delta.signature)
        state.signatureLength += delta.signature.length
      }
    }
    if (
      state.type === 'thinking' &&
      delta.type === 'thinking_delta' &&
      typeof delta.thinking === 'string'
    )
      state.diagnosticText?.append(delta.thinking)
    if (delta.type === 'input_json_delta') {
      if (state.type !== 'tool_use' || typeof delta.partial_json !== 'string')
        this.invalid = true
      else if (
        this.inputChars + delta.partial_json.length >
        MAX_REPLY_INPUT_CHARS
      ) {
        this.inputChars -= state.inputJson?.length ?? 0
        state.inputJson = ''
        this.invalid = true
      } else {
        this.inputChars += delta.partial_json.length
        state.inputJson = (state.inputJson ?? '') + delta.partial_json
      }
    }
  }

  stop(index: unknown): void {
    if (typeof index === 'number' && this.ignored.delete(index)) return
    const state = typeof index === 'number' ? this.open.get(index) : undefined
    if (!state || typeof index !== 'number') {
      this.invalid = true
      return
    }
    this.open.delete(index)
    if (this.invalid) return
    this.layout.set(index, {
      type: state.type,
      ...(state.type === 'text'
        ? { text: state.textHasContent ? '_' : '' }
        : {}),
    })
    if (state.type === 'text') {
      this.activeText = undefined
      if (state.committedText)
        this.textBlocks.set(index, state.committedText.digest('hex'))
      this.summarizeText(index, 'text', state.diagnosticText)
    }
    if (state.signature) {
      if (!state.signatureLength) this.invalid = true
      const signature = state.signature.digest('hex')
      this.signatures.set(index, [state.type, signature])
      if (state.type === 'thinking')
        this.summarizeText(
          index,
          'thinking',
          state.diagnosticText,
          signature,
          state.signatureLength,
        )
      else if (this.summarize)
        this.summary.set(index, {
          type: 'redacted_thinking',
          length: state.signatureLength,
          hash: hash(['redacted_thinking', signature]).slice(0, 12),
        })
    }
    if (state.type === 'tool_use') {
      this.inputChars -= state.inputJson?.length ?? 0
      try {
        const input = state.inputJson?.trim()
          ? JSON.parse(state.inputJson)
          : state.input
        if (!state.id || !state.name || input === undefined) this.invalid = true
        else {
          const serialized = JSON.stringify(canonicalValue(input))
          const tool: [string, string, string] = [
            state.id,
            state.name,
            createHash('sha256').update(serialized).digest('hex'),
          ]
          this.tools.set(index, tool)
          if (this.summarize)
            this.summary.set(index, {
              type: 'tool_use',
              length: serialized.length,
              hash: hash(['tool_use', ...tool]).slice(0, 12),
            })
        }
      } catch {
        this.invalid = true
      }
    }
  }

  // The block digest uses a fixed field order and hashes of streamed fields,
  // so canonicalizing the block does not require assembling the full text.
  private summarizeText(
    index: number,
    type: 'text' | 'thinking',
    text: ReplyTextDigest | undefined,
    signature?: string,
    signatureLength?: number,
  ): void {
    if (!text) return
    const { digest, length, chunks } = text.finish()
    this.summary.set(index, {
      type,
      length,
      ...(signatureLength === undefined ? {} : { signatureLength }),
      hash: hash([
        type,
        digest,
        ...(signature === undefined ? [] : [signature]),
      ]).slice(0, 12),
      chunks,
    })
  }

  takeSummary(): ReplySummary {
    const summary = [...this.summary]
      .sort(([a], [b]) => a - b)
      .map(([, block]) => block)
    this.summary.clear()
    return summary
  }

  digest(): string | undefined {
    if (this.invalid || this.open.size || this.ignored.size) return undefined
    const ordered = [...this.layout].sort(([a], [b]) => a - b)
    const kept = withoutTrailingToolWhitespace(
      ordered.map(([, block]) => block),
    ) as Body[]
    return hash({
      blocks: kept.map((block) => block.type),
      // Combined text alone cannot detect text moved across a tool call.
      texts: ordered
        .slice(0, kept.length)
        .filter(([, block]) => block.type === 'text')
        .map(([index]) => this.textBlocks.get(index)),
      tools: [...this.tools].sort(([a], [b]) => a - b).map(([, tool]) => tool),
      signatures: [...this.signatures]
        .sort(([a], [b]) => a - b)
        .map(([, signature]) => signature),
      text: this.committedText.copy().digest('hex'),
    })
  }
}

function assistantReply(
  message: unknown,
  normalizeToolName: ReplyToolName,
  summarize = false,
): ReplyFingerprint | undefined {
  if (!isBody(message) || message.role !== 'assistant') return undefined
  const content =
    typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : message.content
  if (!Array.isArray(content)) return undefined
  const reply = new ReplyFingerprint(normalizeToolName, summarize)
  for (const [index, block] of content.entries()) {
    reply.start(index, block)
    reply.stop(index)
  }
  return reply
}

function differingChunk(
  recorded?: ReplyBlockSummary,
  received?: ReplyBlockSummary,
): [number, number] | null {
  if (!recorded?.chunks || !received?.chunks || recorded.type !== received.type)
    return null
  const left = recorded.chunks
  const right = received.chunks
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i] !== right[i]) {
      const start = i * REPLY_CHUNK_CHARS
      return [start, start + REPLY_CHUNK_CHARS]
    }
  }
  return null
}

function logReplyDiff(
  recorded: ReplySummary | undefined,
  received: ReplySummary,
): void {
  let index = 0
  if (recorded) {
    const shared = Math.min(recorded.length, received.length)
    while (index < shared && recorded[index]?.hash === received[index]?.hash)
      index++
  }
  let left = recorded?.[index]
  let right = recorded ? received[index] : undefined
  if (recorded && left && right) {
    // A shifted but matching suffix identifies an omitted or inserted block,
    // rather than a change to the block that now occupies the same position.
    const extra = recorded.length - received.length
    if (
      extra > 0 &&
      received
        .slice(index)
        .every((block, i) => block.hash === recorded[index + i + extra]?.hash)
    )
      right = undefined
    if (
      extra < 0 &&
      recorded
        .slice(index)
        .every((block, i) => block.hash === received[index + i - extra]?.hash)
    )
      left = undefined
  }
  logger.debug('message-threads', 'message_thread_reply_diff', {
    event: 'message_thread_reply_diff',
    recorded_block_count: recorded?.length ?? null,
    received_block_count: received.length,
    block_index: left || right ? index : null,
    recorded_type: left?.type ?? null,
    received_type: right?.type ?? null,
    recorded_length: left?.length ?? null,
    received_length: right?.length ?? null,
    recorded_signature_length: left?.signatureLength ?? null,
    received_signature_length: right?.signatureLength ?? null,
    recorded_hash: left?.hash ?? null,
    received_hash: right?.hash ?? null,
    diff_chunk: differingChunk(left, right),
    only_on: left && !right ? 'recorded' : right && !left ? 'received' : null,
  })
}

// Cache placement is transport-local and may move as the history grows.
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonicalValue(item)]),
    )
  }
  return value
}

function isBody(value: unknown): value is Body {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function withoutOwnCache(value: unknown): unknown {
  if (!isBody(value)) return value
  const copy = { ...value }
  delete copy.cache_control
  return copy
}

function withoutContentCache(content: unknown): unknown {
  if (!Array.isArray(content)) return content
  return content.map((block) => {
    const copy = withoutOwnCache(block)
    if (isBody(copy) && copy.type === 'tool_result')
      copy.content = withoutContentCache(copy.content)
    return copy
  })
}

// OpenCode drops whitespace-only suffix blocks from its latest tool reply.
// Use that same form for every assistant history digest.
function withoutTrailingToolWhitespace(content: unknown[]): unknown[] {
  if (!content.some((block) => isBody(block) && block.type === 'tool_use'))
    return content
  let end = content.length
  while (end > 0) {
    const block = content[end - 1]
    if (
      !isBody(block) ||
      block.type !== 'text' ||
      typeof block.text !== 'string' ||
      !hasOnlyTextFields(block) ||
      block.text.trim()
    )
      break
    end--
  }
  return end === content.length ? content : content.slice(0, end)
}

function withoutMessageCache(message: unknown): unknown {
  if (!isBody(message)) return message
  let content = withoutContentCache(message.content)
  if (message.role === 'assistant' && Array.isArray(content))
    content = withoutTrailingToolWhitespace(content)
  // A user string and one text-only block represent the same message content.
  if (
    message.role === 'user' &&
    Array.isArray(content) &&
    content.length === 1
  ) {
    const block = content[0]
    if (
      isBody(block) &&
      block.type === 'text' &&
      typeof block.text === 'string' &&
      Object.keys(block).every((key) => key === 'type' || key === 'text')
    )
      content = block.text
  }
  return { ...message, content }
}

// Only protocol annotation holders count; tool arguments and schemas are data.
function contentCacheHolders(content: unknown): Body[] {
  if (!Array.isArray(content)) return []
  const holders: Body[] = []
  for (const block of content) {
    if (!isBody(block)) continue
    if (block.cache_control) holders.push(block)
    if (block.type === 'tool_result')
      holders.push(...contentCacheHolders(block.content))
  }
  return holders
}

function messageCacheHolders(messages: unknown): Body[] {
  if (!Array.isArray(messages)) return []
  return messages.flatMap((message) =>
    isBody(message) ? contentCacheHolders(message.content) : [],
  )
}

function fixedCacheHolders(body: Body): Body[] {
  return [body.system, body.tools].flatMap((items) =>
    Array.isArray(items)
      ? items.filter(
          (item): item is Body => isBody(item) && Boolean(item.cache_control),
        )
      : [],
  )
}

function isBillingBlock(block: unknown): boolean {
  return (
    isBody(block) &&
    typeof block.text === 'string' &&
    block.text.startsWith('x-anthropic-billing-header:')
  )
}

/**
 * The body of a follow-up as sent. Anthropic keeps `system` and `tools` from
 * the thread's first request, and the fixed-field comparison has already
 * proven them unchanged. The comparison skips billing blocks, so those are
 * exactly the blocks that must still be sent.
 */
function withoutCreateOnlyFields(body: Body): Body {
  const { tools: _tools, ...sent } = body
  const billing = Array.isArray(body.system)
    ? body.system.filter(isBillingBlock).map(withoutOwnCache)
    : []
  if (billing.length) sent.system = billing
  else delete sent.system
  return sent
}

function fixedThreadFields(
  input: MessageThreadInput,
): Pick<MessageThreadSnapshot, 'fingerprint' | 'fixedFields'> {
  const { body } = input
  const system = Array.isArray(body.system)
    ? body.system.filter((block) => !isBillingBlock(block))
    : body.system
  const values = {
    ...Object.fromEntries(
      [
        'model',
        'thinking',
        'output_config',
        'tool_choice',
        'context_management',
      ].map((key) => [key, canonicalValue(body[key])]),
    ),
    // Preserve fixed-field wire order and cache annotations in the digest.
    tools: body.tools,
    system,
    cache_control: body.cache_control,
    fallbacks: body.fallbacks,
    betas: input.betas,
  }
  const digests = Object.entries(values).map(
    // The wrapper keeps an absent field distinct from an explicit null.
    ([key, value]) => [key, hash({ value })] as const,
  )
  return {
    fingerprint: hash(digests),
    fixedFields: Object.fromEntries(
      digests.map(([key, digest]) => [key, digest.slice(0, 12)]),
    ),
  }
}

/**
 * Canonical cacheable prefix through one content block, using thread history
 * rules. Betas don't count: Anthropic was measured reading an entry that was
 * written with another beta list. Only records saved by 2.31.0 and older
 * include them; see `savedWithBetas`.
 */
export function messageThreadCachePrefix(
  body: Body,
  messageIndex: number,
  blockIndex: number | readonly number[],
  betas?: readonly string[],
): string | undefined {
  if (!Array.isArray(body.messages)) return undefined
  const message = body.messages[messageIndex]
  if (!isBody(message)) return undefined
  const content = cachePrefixContent(
    message.content,
    typeof blockIndex === 'number' ? [blockIndex] : blockIndex,
  )
  if (!content) return undefined
  const messages = body.messages.slice(0, messageIndex).concat({
    ...message,
    content,
  })
  // Cache entries written at one effort were observed being read at another.
  // Exclude only effort here; thread continuation still uses the full config.
  const outputConfig = isBody(body.output_config)
    ? { ...body.output_config }
    : body.output_config
  if (isBody(outputConfig)) delete outputConfig.effort
  const system = Array.isArray(body.system)
    ? body.system.filter((block) => !isBillingBlock(block)).map(withoutOwnCache)
    : body.system
  return hash(
    canonicalValue({
      model: body.model,
      speed: body.speed,
      betas,
      thinking: body.thinking,
      output_config: outputConfig,
      tool_choice: body.tool_choice,
      context_management: body.context_management,
      fallbacks: body.fallbacks,
      tools: Array.isArray(body.tools)
        ? body.tools.map(withoutOwnCache)
        : body.tools,
      system,
      messages: messages.map(withoutMessageCache),
    }),
  )
}

function cachePrefixContent(
  content: unknown,
  path: readonly number[],
): unknown[] | undefined {
  const blocks =
    typeof content === 'string' ? [{ type: 'text', text: content }] : content
  const index = path[0]
  if (
    !Array.isArray(blocks) ||
    index === undefined ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= blocks.length
  )
    return undefined
  let block = blocks[index]
  if (path.length > 1) {
    if (!isBody(block) || block.type !== 'tool_result') return undefined
    const nested = cachePrefixContent(block.content, path.slice(1))
    if (!nested) return undefined
    block = { ...block, content: nested }
  }
  return [...blocks.slice(0, index), block]
}

export function messageThreadSnapshot(
  input: MessageThreadInput,
  identity = hash([input.account, input.credential]),
  fixed = fixedThreadFields(input),
): MessageThreadSnapshot {
  const history = Array.isArray(input.body.messages) ? input.body.messages : []
  const messages = new Uint8Array(history.length * MESSAGE_HASH_BYTES)
  for (const [index, message] of history.entries()) {
    const digest = createHash('sha256')
      .update(JSON.stringify(canonicalValue(withoutMessageCache(message))))
      .digest()
    messages.set(digest, index * MESSAGE_HASH_BYTES)
  }
  return {
    identity,
    accountIdentity: hash(input.account),
    credentialIdentity: hash(input.credential),
    ...fixed,
    messages,
    prefix: messageHistoryDigest(messages),
  }
}

function messageHistoryDigest(messages: Uint8Array) {
  return createHash('sha256').update(messages).digest('hex')
}

function messageCount(snapshot?: MessageThreadSnapshot) {
  return (snapshot?.messages.byteLength ?? 0) / MESSAGE_HASH_BYTES
}

function anchorMetadataBlocker(
  anchor: AnchorMetadata,
  identity: string | undefined,
  now: number,
): MessageThreadCreateReason | undefined {
  if (now < anchor.completedAt) return 'clock_rollback'
  if (now - anchor.completedAt >= MAX_AGE_MS) return 'expired'
  if (!identity || anchor.identity !== identity) return 'identity_changed'
}

function continuationBlocker(
  anchor: MessageThreadAnchor | undefined,
  input: MessageThreadInput,
  identity: string | undefined,
  now: number,
): MessageThreadCreateReason | undefined {
  if (!anchor) return 'no_anchor'
  const blocker = anchorMetadataBlocker(anchor, identity, now)
  if (blocker) return blocker
  const messages = Array.isArray(input.body.messages) ? input.body.messages : []
  const count = messageCount(anchor)
  if (messages.length < count + 2) return 'too_few_messages'
  if (messages[count]?.role !== 'assistant') return 'assistant_missing'
  if (
    messages.slice(count + 1).some((message) => message?.role === 'assistant')
  )
    return 'extra_assistant'
  const reply = assistantReply(
    messages[count],
    replyToolNameResolver(input),
  )?.digest()
  if (!reply) return 'reply_invalid'
  if (reply !== anchor.replyFingerprint) return 'reply_changed'
}

/** Decide from immutable request facts; no session state or clock is read here. */
export function decideMessageThread(
  anchor: MessageThreadAnchor | undefined,
  input: MessageThreadInput,
  snapshot: MessageThreadSnapshot,
  now: number,
): MessageThreadDecision {
  if (
    continuationBlocker(anchor, input, snapshot.identity, now) ||
    !anchor ||
    anchor.fingerprint !== snapshot.fingerprint ||
    messageHistoryDigest(
      snapshot.messages.subarray(0, anchor.messages.byteLength),
    ) !== anchor.prefix
  )
    return { type: 'create' }
  const messages = Array.isArray(input.body.messages) ? input.body.messages : []
  return {
    type: 'continue',
    previousMessageId: anchor.messageId,
    deltaMessages: messages.slice(messageCount(anchor) + 1),
  }
}

export interface MessageThreadCompletion {
  messageId?: string
  stopReason?: string | null
  stopped: boolean
  refusal?: boolean
  fallback?: boolean
  rewritten?: boolean
  replyFingerprint?: string
  replySummary?: ReplySummary
  reply?: unknown
}

interface FullTailHistory {
  hadThread: boolean
  continued: boolean
  tail?: FullCacheTail
}

interface FixedCacheLayout {
  lifetime: string
  system: Array<{ index: number; control: FullCacheTail['control'] }>
  tools: Array<{ index: number; control: FullCacheTail['control'] }>
}

function cacheLifetimeSignature(body: Body): string {
  return hash(
    [
      ...new Set(
        tailCacheHolders(body).map((holder) => {
          const control = holder.cache_control as Body
          return JSON.stringify([control.type, control.ttl ?? '5m'])
        }),
      ),
    ].sort(),
  )
}

function fixedCacheLayout(body: Body): FixedCacheLayout | undefined {
  let valid = true
  const markers = (items: unknown) =>
    Array.isArray(items)
      ? items.flatMap((item, index) => {
          if (!isBody(item) || !item.cache_control) return []
          const control = item.cache_control
          if (
            !isBody(control) ||
            control.type !== 'ephemeral' ||
            (control.ttl !== undefined &&
              control.ttl !== '1h' &&
              control.ttl !== '5m') ||
            Object.keys(control).some((key) => key !== 'type' && key !== 'ttl')
          ) {
            valid = false
            return []
          }
          const kept = { ...control } as FullCacheTail['control']
          return [{ index, control: kept }]
        })
      : []
  const layout: FixedCacheLayout = {
    lifetime: cacheLifetimeSignature(body),
    system: markers(body.system),
    tools: markers(body.tools),
  }
  return valid ? layout : undefined
}

function withFixedCacheLayout(body: Body, layout: FixedCacheLayout): Body {
  const copy = { ...body }
  for (const field of ['tools', 'system'] as const) {
    if (!Array.isArray(body[field])) continue
    copy[field] = body[field].map((item, index) => {
      if (!isBody(item)) return item
      const marker = layout[field].find((marker) => marker.index === index)
      if (
        JSON.stringify(item.cache_control) === JSON.stringify(marker?.control)
      )
        return item
      const block = { ...item }
      if (marker) block.cache_control = { ...marker.control }
      else delete block.cache_control
      return block
    })
  }
  return copy
}

function fullCacheTail(
  input: MessageThreadInput,
  acceptedAt: number,
): FullCacheTail | undefined {
  const tail = messageCacheBoundaries(input.body).at(-1)
  if (!tail) return undefined
  const control = tail.holder.cache_control
  if (
    !isBody(control) ||
    control.type !== 'ephemeral' ||
    (control.ttl !== undefined && control.ttl !== '1h' && control.ttl !== '5m')
  )
    return undefined
  const prefix = messageThreadCachePrefix(
    input.body,
    tail.messageIndex,
    tail.blockPath,
  )
  return prefix
    ? {
        identity: hash([input.account, input.credential]),
        messageIndex: tail.messageIndex,
        blockPath: tail.blockPath,
        prefix,
        control: {
          type: 'ephemeral',
          ...(control.ttl ? { ttl: control.ttl } : {}),
        },
        acceptedAt,
      }
    : undefined
}

function messageCacheBoundaries(
  body: Body,
): Array<{ messageIndex: number; blockPath: number[]; holder: Body }> {
  const markers: Array<{
    messageIndex: number
    blockPath: number[]
    holder: Body
  }> = []
  const visit = (content: unknown, messageIndex: number, parent: number[]) => {
    if (!Array.isArray(content)) return
    content.forEach((block, index) => {
      if (!isBody(block)) return
      const blockPath = [...parent, index]
      // A tool-result boundary follows its nested content in cache order.
      if (block.type === 'tool_result')
        visit(block.content, messageIndex, blockPath)
      if (block.cache_control)
        markers.push({ messageIndex, blockPath, holder: block })
    })
  }
  if (Array.isArray(body.messages))
    body.messages.forEach((message, index) => {
      if (isBody(message)) visit(message.content, index, [])
    })
  return markers
}

function cacheBoundaryBlock(body: Body, tail: FullCacheTail): Body | undefined {
  const message = Array.isArray(body.messages)
    ? body.messages[tail.messageIndex]
    : undefined
  let content: unknown = isBody(message) ? message.content : undefined
  let block: unknown
  for (const index of tail.blockPath) {
    if (!Array.isArray(content)) return undefined
    block = content[index]
    if (!isBody(block)) return undefined
    content = block.type === 'tool_result' ? block.content : undefined
  }
  return isBody(block) ? block : undefined
}

function tailCacheHolders(body: Body): Body[] {
  const fixed = [body.tools, body.system].flatMap((items) =>
    Array.isArray(items)
      ? items.filter(
          (item): item is Body => isBody(item) && Boolean(item.cache_control),
        )
      : [],
  )
  const messages = messageCacheBoundaries(body).map((marker) => marker.holder)
  return [...fixed, ...messages, ...(body.cache_control ? [body] : [])]
}

/**
 * The list that 2.30.0 and older, which followed Claude Code 2.1.302, sent for
 * the same request. Without it, a chat's first request after an update would
 * lose its saved cache boundary and write most of the chat again.
 */
function betasBefore2310(betas: readonly string[]): string[] {
  const list = betas.filter(
    (beta) =>
      beta !== 'tool-provenance-2026-10-26' &&
      beta !== 'claude-code-side-query-2026-09-29',
  )
  const move = (beta: string, place: (rest: string[]) => number) => {
    const from = list.indexOf(beta)
    if (from < 0) return
    list.splice(from, 1)
    list.splice(place(list), 0, beta)
  }
  move(
    'thinking-token-count-2026-05-13',
    (rest) => rest.indexOf('interleaved-thinking-2025-05-14') + 1,
  )
  move(SERVER_SIDE_FALLBACK_BETA, (rest) => {
    const threads = rest.indexOf(MESSAGE_THREADS_BETA)
    return threads < 0 ? rest.length : threads
  })
  return list
}

function withoutBlockBinding(body: Body): Body {
  if (!isBody(body.thinking)) return body
  const { block_binding: _binding, ...thinking } = body.thinking
  return { ...body, thinking }
}

function restoreFullCacheTail(
  input: MessageThreadInput,
  history: FullTailHistory | undefined,
  now: number,
): { body?: Body; reason: string } {
  if (!history?.hadThread) return { reason: 'no_prior_thread' }
  if (!history.continued) return { reason: 'no_continuation' }
  const tail = history.tail
  if (!tail) return { reason: 'no_full_tail' }
  if (tail.identity !== hash([input.account, input.credential]))
    return { reason: 'account_changed' }
  if (fullCacheTailExpired(tail, now)) return { reason: 'expired' }
  if (input.body.cache_control) return { reason: 'slot_taken' }
  const slot = input.cacheSlot?.(input.body)
  if (!slot) return { reason: 'slot_taken' }
  const holders = tailCacheHolders(input.body)
  const slotIndex = holders.indexOf(slot)
  if (slotIndex < 0 || holders.length > 4) return { reason: 'slot_taken' }
  const matches = (body: Body, betas?: readonly string[]) =>
    tail.prefix ===
    messageThreadCachePrefix(body, tail.messageIndex, tail.blockPath, betas)
  const matchesOlderVersion = () => {
    const betas = betasBefore2310(input.betas)
    return (
      matches(input.body, input.betas) ||
      matches(input.body, betas) ||
      // 2.30.0 and older sent `block_binding` only once a chat had thinking.
      matches(withoutBlockBinding(input.body), betas)
    )
  }
  if (!matches(input.body) && !(tail.savedWithBetas && matchesOlderVersion()))
    return { reason: 'prefix_changed' }
  const body = structuredClone(input.body)
  const message = (body.messages as Body[])[tail.messageIndex]
  if (
    typeof message?.content === 'string' &&
    tail.blockPath.length === 1 &&
    tail.blockPath[0] === 0
  )
    message.content = [{ type: 'text', text: message.content }]
  const block = cacheBoundaryBlock(body, tail)
  if (!block) return { reason: 'prefix_changed' }
  if (block.cache_control) return { reason: 'already_marked' }
  const clonedSlot = tailCacheHolders(body)[slotIndex]
  if (!clonedSlot) return { reason: 'slot_taken' }
  delete clonedSlot.cache_control
  block.cache_control = { ...tail.control }
  if (!cacheLifetimeOrderValid(body)) return { reason: 'ttl_order' }
  if (!fixedCacheLayout(body)) return { reason: 'layout_unrecordable' }
  return { body, reason: 'tail_marker_added' }
}

function cacheLifetimeOrderValid(body: Body): boolean {
  let shortSeen = false
  for (const holder of tailCacheHolders(body)) {
    const control = holder.cache_control as Body
    if (control.ttl === '1h') {
      if (shortSeen) return false
    } else shortSeen = true
  }
  return true
}

function sendsShortCache(body: Body): boolean {
  return tailCacheHolders(body).some(
    (holder) => (holder.cache_control as Body).ttl !== '1h',
  )
}

/**
 * Whether a follow-up's own markers, which come after everything the thread
 * already holds, include a 1-hour one. The full form of the follow-up repeats
 * the system and tool markers, so only its messages and top level count.
 */
function addsLongCache(followUp: Body): boolean {
  return [
    ...messageCacheHolders(followUp.messages),
    ...(followUp.cache_control ? [followUp] : []),
  ].some((holder) => (holder.cache_control as Body).ttl === '1h')
}

export class MessageThreadTracker {
  private readonly sessions = new Map<
    string,
    { token: object; anchor?: MessageThreadAnchor }
  >()

  private messageHashes = 0
  private readonly dispositions = new Map<string, MessageThreadDisposition>()
  private readonly instance = randomUUID()
  readonly #tailStore?: MessageThreadTailStore
  // One hash-only full-render boundary per session, independent of continue age.
  private readonly fullTails = new Map<string, FullTailHistory>()
  // Keep only enough of a consumed anchor to report why a retry did not chain.
  // This state lives in memory until a reply is accepted or the session ends.
  private readonly consumedAnchors = new Map<string, ConsumedAnchor>()

  constructor(
    private readonly capacity = MAX_SESSIONS,
    private readonly now = Date.now,
    private readonly hashBudget = MAX_MESSAGE_HASHES,
    tailStore?: MessageThreadTailStore,
  ) {
    this.#tailStore = tailStore
  }

  static withTailPersistence(host: MessageThreadTailHost) {
    return new MessageThreadTracker(
      MAX_SESSIONS,
      Date.now,
      MAX_MESSAGE_HASHES,
      new MessageThreadTailStore(host),
    )
  }

  private canLoadFullTail(session: string): boolean {
    const disposition = this.dispositions.get(session)
    return (
      !this.fullTails.has(session) &&
      !this.sessions.has(session) &&
      disposition !== 'session_deleted' &&
      disposition !== 'evicted'
    )
  }

  loadFullTail(session: string): Promise<void> | undefined {
    if (!this.#tailStore || !this.canLoadFullTail(session)) return
    const disposition = this.dispositions.get(session)
    return this.#tailStore.load(session).then((entry) => {
      if (
        entry &&
        this.dispositions.get(session) === disposition &&
        this.canLoadFullTail(session)
      )
        this.rememberFullTail(session, { hadThread: true, ...entry })
    })
  }

  private rememberFullTail(session: string, history: FullTailHistory): void {
    this.fullTails.delete(session)
    this.fullTails.set(session, history)
    while (this.fullTails.size > this.capacity) {
      const oldest = this.fullTails.keys().next().value
      if (oldest === undefined) break
      this.fullTails.delete(oldest)
    }
  }

  private rememberConsumedAnchor(
    session: string,
    anchor: ConsumedAnchor,
  ): void {
    this.consumedAnchors.delete(session)
    this.consumedAnchors.set(session, anchor)
    while (this.consumedAnchors.size > this.capacity) {
      const oldest = this.consumedAnchors.keys().next().value
      if (oldest === undefined) break
      this.consumedAnchors.delete(oldest)
    }
  }

  forget(
    session: string,
    disposition: MessageThreadDisposition = 'session_deleted',
  ): void {
    if (disposition === 'session_deleted' || disposition === 'evicted')
      this.fullTails.delete(session)
    // Send failures and supersession leave consumed anchors available for retries.
    if (
      disposition === 'session_deleted' ||
      disposition === 'session_closed' ||
      disposition === 'evicted'
    )
      this.consumedAnchors.delete(session)
    if (disposition === 'session_deleted')
      this.#tailStore?.changed(session, undefined, false)
    this.messageHashes -= messageCount(this.sessions.get(session)?.anchor)
    this.sessions.delete(session)
    this.dispositions.delete(session)
    this.dispositions.set(session, disposition)
    while (this.dispositions.size > this.capacity) {
      const oldest = this.dispositions.keys().next().value
      if (oldest === undefined) break
      this.dispositions.delete(oldest)
    }
  }

  private prune(): void {
    while (
      this.sessions.size > this.capacity ||
      this.messageHashes > this.hashBudget
    ) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.forget(oldest, 'evicted')
    }
  }

  // Late stream-failure callbacks must not retain the full request body.
  private failureFor(session: string, token: object) {
    return (disposition: MessageThreadDisposition = 'stream_error') => {
      if (this.sessions.get(session)?.token === token)
        this.forget(session, disposition)
    }
  }

  logCreate(
    session: string,
    reason: MessageThreadCreateReason,
    anchor?: MessageThreadAnchor,
    input?: Pick<MessageThreadInput, 'account' | 'credential' | 'request'>,
    now = this.now(),
    fixedFields?: FixedFieldDigests,
  ): void {
    logger.debug('message-threads', 'message_thread_create', {
      event: 'message_thread_create',
      session,
      request: input?.request ?? null,
      instance: this.instance,
      reason,
      // Names only: field values can hold prompts and tool definitions.
      changed_fields:
        reason === 'fixed_changed' && anchor && fixedFields
          ? Object.keys(fixedFields).filter(
              (key) => fixedFields[key] !== anchor.fixedFields[key],
            )
          : null,
      anchor_present: !!anchor,
      anchor_age_ms: anchor ? now - anchor.completedAt : null,
      account_equal:
        !!anchor && !!input && anchor.accountIdentity === hash(input.account),
      credential_equal:
        !!anchor &&
        !!input &&
        anchor.credentialIdentity === hash(input.credential),
      previous_message_id: anchor?.messageId ?? null,
      last_anchor_disposition:
        reason === 'no_anchor'
          ? this.sessions.has(session)
            ? 'superseded'
            : (this.dispositions.get(session) ?? 'never_seen')
          : null,
    })
  }

  prepare(input: MessageThreadInput): {
    decision: MessageThreadDecision
    createReason: MessageThreadCreateReason | undefined
    // The create reason against the last accepted request, for the cache chain.
    chainReason: MessageThreadCreateReason | undefined
    body: Body
    tailMarkerAdded: boolean
    normalizeToolName: ReplyToolName
    complete: (facts: MessageThreadCompletion) => void
    fail: (disposition?: MessageThreadDisposition) => void
    releaseContinuation: () => void
  } {
    const normalizeToolName = replyToolNameResolver(input)
    const anchor = this.sessions.get(input.session)?.anchor
    const consumed =
      !anchor && !input.stateless
        ? this.consumedAnchors.get(input.session)
        : undefined
    const chainAnchor = anchor ?? consumed
    const now = this.now()
    // Check session metadata and history shape before hashing request content.
    const identity =
      chainAnchor &&
      now >= chainAnchor.completedAt &&
      now - chainAnchor.completedAt < MAX_AGE_MS
        ? hash([input.account, input.credential])
        : undefined
    let snapshot: MessageThreadSnapshot | undefined
    let threadInput = input
    let fixedFields: FixedFieldDigests | undefined
    let reason: MessageThreadCreateReason | undefined = input.stateless
      ? 'stateless'
      : continuationBlocker(anchor, input, identity, now)
    if (!reason && anchor) {
      // Restore only annotations from the accepted wire. The ordinary fixed
      // fingerprint must still match, including block and control key order.
      if (
        input.cacheSlot &&
        anchor.fixedCacheLayout &&
        anchor.fixedCacheLayout.lifetime === cacheLifetimeSignature(input.body)
      )
        threadInput = {
          ...input,
          body: withFixedCacheLayout(input.body, anchor.fixedCacheLayout),
        }
      const fixed = fixedThreadFields(threadInput)
      fixedFields = fixed.fixedFields
      if (fixed.fingerprint === anchor.fingerprint)
        snapshot = messageThreadSnapshot(threadInput, identity, fixed)
      else reason = 'fixed_changed'
    }
    let decision: MessageThreadDecision =
      snapshot && !input.stateless
        ? decideMessageThread(anchor, input, snapshot, now)
        : { type: 'create' }
    let continueBody: Body | undefined
    let invalidContinue = false
    if (decision.type === 'continue') {
      continueBody = {
        ...threadInput.body,
        thread: {
          type: 'continue',
          previous_message_id: decision.previousMessageId,
        },
        messages: decision.deltaMessages,
        diagnostics: {
          ...(isBody(threadInput.body.diagnostics)
            ? threadInput.body.diagnostics
            : {}),
          previous_message_id: decision.previousMessageId,
        },
      }
      // The marker limit and the lifetime order cover the whole thread, so
      // check them while the system prompt and tools are still in the body.
      placeContinueCache(continueBody, threadInput.body)
      if (
        !cacheLifetimeOrderValid(continueBody) ||
        (anchor?.shortCacheSent && addsLongCache(continueBody))
      ) {
        decision = { type: 'create' }
        reason = 'ttl_order'
        invalidContinue = true
        continueBody = undefined
      } else {
        rememberOmittedCacheMarkers(
          decision.previousMessageId,
          threadInput.body,
        )
        continueBody = withoutCreateOnlyFields(continueBody)
      }
    }
    const createReason =
      decision.type === 'create' ? (reason ?? 'prefix_changed') : undefined
    // Recheck age and identity on a retry. History and request blockers from
    // the failed send are remembered without keeping the consumed thread.
    const chainReason =
      createReason === 'no_anchor' && consumed
        ? (anchorMetadataBlocker(consumed, identity, now) ??
          consumed.reason ??
          createReason)
        : createReason
    if (createReason)
      this.logCreate(
        input.session,
        createReason,
        anchor,
        input,
        now,
        fixedFields,
      )
    if (reason === 'reply_changed' && anchor && shouldEmit('debug')) {
      const messages = input.body.messages
      if (Array.isArray(messages)) {
        const reply = assistantReply(
          messages[messageCount(anchor)],
          normalizeToolName,
          true,
        )
        if (reply) logReplyDiff(anchor.replySummary, reply.takeSummary())
      }
    }
    const oldTail = this.fullTails.get(input.session)
    const tailResult: { body?: Body; reason: string } | undefined =
      decision.type === 'create'
        ? invalidContinue
          ? { reason: 'ttl_order' }
          : restoreFullCacheTail(input, oldTail, now)
        : undefined
    if (tailResult && (oldTail?.hadThread || anchor))
      logger.debug('message-threads', 'message_thread_tail_marker', {
        event: 'message_thread_tail_marker',
        session: input.session,
        request: input.request ?? null,
        instance: this.instance,
        reason: tailResult.reason,
      })
    const token = {}
    this.forget(input.session, 'superseded')
    if (anchor && !input.stateless)
      this.rememberConsumedAnchor(input.session, {
        identity: anchor.identity,
        completedAt: anchor.completedAt,
        reason:
          createReason && chainReasonOutlivesFailedSend(createReason)
            ? createReason
            : undefined,
      })
    this.sessions.set(input.session, { token })
    this.prune()
    const fail = this.failureFor(input.session, token)
    let accepted = false
    let body: Body | undefined
    const previousFixedCacheLayout = anchor?.fixedCacheLayout
    const continued = decision.type === 'continue'
    const { session, stateless, cacheSlot } = input
    let replay: MessageThreadInput | undefined = input
    // A continuation already hashed its history to prove it matches the
    // anchor. Only a create needs the request graph to publish its next anchor.
    const continuationSnapshot = continued ? snapshot : undefined
    const continuationShortCache =
      continued &&
      (anchor?.shortCacheSent ||
        (continueBody && sendsShortCache(continueBody)))
    const outgoingBody = (): Body => {
      if (continueBody) return continueBody
      if (body) return body
      if (!replay) throw new Error('Thread request body was released')
      const full = tailResult?.body ?? replay.body
      body = {
        ...full,
        thread: { type: 'create' },
      }
      if (stateless) delete body.thread
      return body
    }
    return {
      decision,
      createReason,
      chainReason,
      tailMarkerAdded: Boolean(tailResult?.body),
      get body() {
        return outgoingBody()
      },
      normalizeToolName,
      fail,
      releaseContinuation: () => {
        if (!continued) return
        replay = undefined
        continueBody = undefined
      },
      complete: (facts) => {
        const current = this.sessions.get(session)
        if (current?.token !== token || current.anchor || accepted) return
        const original = replay?.body
        const tooManyMessages =
          (continued
            ? messageCount(continuationSnapshot)
            : Array.isArray(original?.messages)
              ? original.messages.length
              : 0) > this.hashBudget
        if (
          !facts.messageId ||
          !facts.stopped ||
          !facts.stopReason ||
          facts.stopReason === 'refusal' ||
          facts.refusal ||
          facts.fallback ||
          facts.rewritten ||
          tooManyMessages
        ) {
          fail(
            facts.refusal || facts.stopReason === 'refusal'
              ? 'response_refusal'
              : facts.fallback
                ? 'response_fallback'
                : facts.rewritten
                  ? 'response_rewritten'
                  : tooManyMessages
                    ? 'evicted'
                    : 'invalid_completion',
          )
          return
        }
        const reply =
          facts.replyFingerprint == null
            ? assistantReply(facts.reply, normalizeToolName, !stateless)
            : undefined
        const replyFingerprint = facts.replyFingerprint ?? reply?.digest()
        if (!replyFingerprint) {
          fail('invalid_reply')
          return
        }
        const completedAt = this.now()
        accepted = true
        this.consumedAnchors.delete(session)
        const sentInput = replay &&
          original && { ...replay, body: tailResult?.body ?? original }
        if (continued || !stateless || oldTail?.hadThread) {
          const tail = continued
            ? oldTail?.tail
            : sentInput && fullCacheTail(sentInput, completedAt)
          this.rememberFullTail(session, {
            hadThread: true,
            continued,
            tail,
          })
        }
        if (this.#tailStore) {
          const history = this.fullTails.get(session)
          this.#tailStore.changed(
            session,
            history?.tail,
            history?.continued ?? false,
          )
        }
        if (stateless) return
        // Compute a create request's history fingerprint after response completion.
        const completedSnapshot =
          continuationSnapshot ??
          (sentInput &&
            (snapshot
              ? { ...snapshot, ...fixedThreadFields(sentInput) }
              : messageThreadSnapshot(sentInput, identity)))
        if (!completedSnapshot) return
        this.messageHashes += messageCount(completedSnapshot)
        this.sessions.set(session, {
          token,
          anchor: {
            ...completedSnapshot,
            messageId: facts.messageId,
            completedAt,
            replyFingerprint,
            replySummary: facts.replySummary ?? reply?.takeSummary(),
            shortCacheSent: continued
              ? continuationShortCache
              : sendsShortCache(outgoingBody()),
            ...(cacheSlot
              ? {
                  fixedCacheLayout: continued
                    ? previousFixedCacheLayout
                    : original &&
                      fixedCacheLayout(tailResult?.body ?? original),
                }
              : {}),
          },
        })
        this.prune()
      },
    }
  }
}

/** Observe without teeing or buffering the response; cancellation cannot publish an anchor. */
export function observeMessageThreadResponse(
  response: Response,
  prepared: Pick<
    ReturnType<MessageThreadTracker['prepare']>,
    'complete' | 'fail'
  > &
    Partial<
      Pick<ReturnType<MessageThreadTracker['prepare']>, 'normalizeToolName'>
    >,
): Response {
  if (!response.ok || !response.body) {
    prepared.fail()
    return response
  }
  const reader = response.body.getReader()
  const framer = createSseFramer()
  const facts: MessageThreadCompletion = { stopped: false }
  const reply = new ReplyFingerprint(
    prepared.normalizeToolName ?? (() => undefined),
    true,
  )
  let inspecting = true
  let streamStart = true
  const parse = (frame: Uint8Array) => {
    const data = parseSseFrame(decodeSseFrame(frame, { streamStart })).data
    streamStart = false
    if (!data || data === '[DONE]') return
    try {
      const event = JSON.parse(data)
      if (event.type === 'message_start') {
        if (typeof event.message?.id === 'string')
          facts.messageId = event.message.id
        if (Array.isArray(event.message?.content)) {
          for (const [index, block] of event.message.content.entries()) {
            reply.start(index, block)
            reply.stop(index)
          }
        }
      }
      if (event.type === 'content_block_start')
        reply.start(event.index, event.content_block)
      if (event.type === 'content_block_delta')
        reply.delta(event.index, event.delta)
      if (event.type === 'content_block_stop') reply.stop(event.index)
      const stop = event.delta?.stop_reason ?? event.message?.stop_reason
      if (typeof stop === 'string') facts.stopReason = stop
      if (stop === 'refusal' || event.content_block?.type === 'refusal')
        facts.refusal = true
      if (
        event.content_block?.type === 'fallback' ||
        [event.usage, event.message?.usage].some((usage) =>
          usage?.iterations?.some(
            (iteration: { type?: string }) =>
              iteration.type === 'fallback_message',
          ),
        )
      )
        facts.fallback = true
      if (event.type === 'message_stop') facts.stopped = true
      if (event.type === 'error') {
        prepared.fail('stream_error')
        facts.rewritten = true
      }
    } catch {
      facts.rewritten = true
    }
  }
  return copyStreamResponseTiming(
    response,
    new Response(
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              const chunk = await reader.read()
              if (inspecting) {
                try {
                  if (chunk.done) {
                    const tail = finishSseFrame(framer, () => {
                      facts.rewritten = true
                    })
                    if (tail) parse(tail)
                  } else {
                    for (const frame of framer.push(chunk.value)) parse(frame)
                  }
                } catch {
                  inspecting = false
                  prepared.fail('response_rewritten')
                }
              }
              if (chunk.done) {
                if (inspecting) {
                  prepared.complete({
                    ...facts,
                    replyFingerprint: reply.digest(),
                    replySummary: reply.takeSummary(),
                  })
                }
                controller.close()
                return
              }
              controller.enqueue(chunk.value)
            } catch (error) {
              prepared.fail('stream_error')
              controller.error(error)
            }
          },
          cancel(reason) {
            prepared.fail('stream_cancelled')
            return reader.cancel(reason)
          },
        },
        { highWaterMark: 0 },
      ),
      {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      },
    ),
  )
}

function placeContinueCache(body: Body, full: Body): void {
  // Fixed fields and the top-level automatic control keep their wire shape.
  const fixed = fixedCacheHolders(body)
  let remaining = Math.max(0, 4 - fixed.length - (body.cache_control ? 1 : 0))
  const messages = body.messages as Body[]
  const lastIndex = messages.findLastIndex(
    (message) => message.role !== 'system',
  )
  let lastContent = messages[lastIndex]?.content
  const selected = new Set(contentCacheHolders(lastContent))
  const fullMessages = Array.isArray(full.messages)
    ? full.messages.filter(
        (message) => isBody(message) && message.role !== 'system',
      )
    : []
  const template =
    [...selected].at(-1)?.cache_control ??
    messageCacheHolders(fullMessages).at(-1)?.cache_control
  if (remaining > 0 && template && typeof lastContent === 'string')
    lastContent = [{ type: 'text', text: lastContent }]
  const lastBlock = Array.isArray(lastContent) ? lastContent.at(-1) : undefined
  const lastControl = isBody(lastBlock)
    ? (lastBlock.cache_control ?? template)
    : undefined
  // System turn controls are never cache targets; automatic caching stays top-level.
  const reserveLast = Boolean(lastControl && remaining > 0)
  if (reserveLast) remaining--

  // Keep the replay graph unchanged. Copy only the ancestors of edited
  // controls, not text, tool arguments, or unmodified content blocks.
  function editContent(value: unknown, reserve = false): unknown {
    if (!Array.isArray(value)) return value
    let updated: unknown[] | undefined
    value.forEach((block, index) => {
      if (!isBody(block)) return
      let next = block
      if (reserve && index === value.length - 1) {
        if (block.cache_control !== lastControl)
          next = { ...block, cache_control: lastControl }
      } else if (block.cache_control) {
        if (selected.has(block) && remaining > 0) remaining--
        else {
          next = { ...block }
          delete next.cache_control
        }
      }
      if (block.type === 'tool_result') {
        const content = editContent(block.content)
        if (content !== block.content) next = { ...next, content }
      }
      if (next !== block) {
        updated ??= value.slice()
        updated[index] = next
      }
    })
    return updated ?? value
  }
  body.messages = messages.map((message, index) => {
    const last = index === lastIndex
    const content = editContent(
      last ? lastContent : message.content,
      last && reserveLast,
    )
    return content === message.content ? message : { ...message, content }
  })
}

function requestHeaderBetas(headers: Headers): string[] {
  return (headers.get('anthropic-beta') ?? '')
    .split(',')
    .map((beta) => beta.trim())
    .filter(Boolean)
}

export function messageThreadBetas(headers: Headers): string[] {
  const betas = requestHeaderBetas(headers).filter(
    (beta) => beta !== MESSAGE_THREADS_BETA,
  )
  betas.push(MESSAGE_THREADS_BETA)
  headers.set('anthropic-beta', betas.join(','))
  return betas
}

async function readThreadError(response: Response): Promise<Body | undefined> {
  if (response.status !== 400 && response.status !== 404) return undefined
  const reader = response.clone().body?.getReader()
  if (!reader) return undefined
  const signal = AbortSignal.timeout(5_000)
  let text = ''
  let remaining = 16_384
  const decoder = new TextDecoder()
  try {
    while (remaining > 0) {
      const chunk = await raceWithSignal(signal, () => reader.read())
      if (chunk.done) break
      remaining -= chunk.value.byteLength
      if (remaining < 0) return undefined
      text += decoder.decode(chunk.value, { stream: true })
    }
    const body = JSON.parse(text)
    return isBody(body?.error) ? body.error : undefined
  } catch {
    return undefined
  } finally {
    void reader.cancel().catch(() => {})
  }
}

// A follow-up omits `system` and `tools`, so a 400 that names one of them, or
// a field that depends on them, may only mean that this follow-up needs them.
// Matching too much costs one full request, which then gets the real error.
const CREATE_ONLY_FIELD = /\b(?:system|tools|tool_choice)\b/

/** The HTTP protocol uses error.details.error_code, not the SDK's error.code. */
export async function isMessageThreadRejection(
  response: Response,
): Promise<boolean> {
  const error = await readThreadError(response)
  const code = isBody(error?.details) ? error.details.error_code : undefined
  return response.status === 404
    ? error?.type === 'not_found_error' && code === 'thread_not_found'
    : response.status === 400 &&
        error?.type === 'invalid_request_error' &&
        ((typeof code === 'string' && code.startsWith('thread_')) ||
          (typeof error.message === 'string' &&
            CREATE_ONLY_FIELD.test(error.message)))
}

async function isThreadCreateRejection(response: Response): Promise<boolean> {
  if (response.status !== 400) return false
  const error = await readThreadError(response)
  const code = isBody(error?.details) ? error.details.error_code : undefined
  if (typeof code === 'string' && code.startsWith('thread_')) return true
  const message = typeof error?.message === 'string' ? error.message : ''
  return (
    message.includes(MESSAGE_THREADS_BETA) ||
    /(?:^|\W)thread\s*[:.]|["'`]thread["'`]|(?:field|parameter|property|argument|input)s?\s*[:=]?\s+thread\b|^\s*thread\s+(?:is|was)\b/i.test(
      message,
    )
  )
}

const disabledThreadAccounts = new Set<string>()

function removeThreadBeta(headers: Headers): void {
  const kept = (headers.get('anthropic-beta') ?? '')
    .split(',')
    .map((beta) => beta.trim())
    .filter((beta) => beta && beta !== MESSAGE_THREADS_BETA)
  if (kept.length) headers.set('anthropic-beta', kept.join(','))
  else headers.delete('anthropic-beta')
}

function disableThreadsForAccount(key: string): void {
  if (disabledThreadAccounts.has(key)) return
  disabledThreadAccounts.add(key)
  logger.warn(
    'message-threads',
    'Anthropic rejected message threads; using full stateless requests for this account until restart',
    { account: hash(key).slice(0, 12) },
  )
}

function ignoreThreadFailure(): void {}

// Recovery can replace the failure callback without retaining the prepared body.
function threadFailureState(
  initial: (disposition?: MessageThreadDisposition) => void,
) {
  const state = { current: initial }
  return {
    replace: (fail: (disposition?: MessageThreadDisposition) => void) => {
      state.current = fail
    },
    fail: (disposition?: MessageThreadDisposition) =>
      state.current(disposition),
  }
}

// Append to the existing template; only replacing a root field needs re-serialization.
function serializedCreate(text: string, full: () => Body): string {
  if (/"thread"\s*:/.test(text) && Object.hasOwn(full(), 'thread'))
    return JSON.stringify({ ...full(), thread: { type: 'create' } })
  const compactEnd = text.trimEnd()
  if (
    (!compactEnd.startsWith('{') && !compactEnd.trimStart().startsWith('{')) ||
    !compactEnd.endsWith('}')
  )
    throw new SyntaxError('Message request must be a JSON object')
  const prefix = compactEnd.slice(0, -1)
  return `${prefix}${prefix.trimEnd().endsWith('{') ? '' : ','}"thread":{"type":"create"}}${text.slice(compactEnd.length)}`
}

function serializedStateless(text: string, full: () => Body): string {
  if (!/"thread"\s*:/.test(text) || !Object.hasOwn(full(), 'thread'))
    return text
  const body = { ...full() }
  delete body.thread
  return JSON.stringify(body)
}

export async function prepareMessageThreadRequest(
  tracker: MessageThreadTracker,
  {
    bodyText: requestBodyText,
    parsedBody,
    ...input
  }: Omit<MessageThreadInput, 'body' | 'betas' | 'session'> & {
    session?: string
    bodyText: string
    /** The parsed value of bodyText, if the caller already read it. */
    parsedBody?: Body
    headers: Headers
    signal?: AbortSignal
  },
) {
  // Only the one physical retry carries the credit. Thread history, cache
  // annotations and the snapshot are prepared from the signed replayable view.
  const credited = hasFallbackCreditInRequest(requestBodyText)
  let fullText = credited
    ? await withoutFallbackCredit(requestBodyText)
    : requestBodyText
  let full = credited ? undefined : parsedBody
  const fullBody = () => (full ??= JSON.parse(fullText) as Body)
  if (input.session) {
    const loading = tracker.loadFullTail(input.session)
    if (loading) await loading
  }
  const accountKey = input.account
  let threading = !disabledThreadAccounts.has(accountKey)
  if (threading) messageThreadBetas(input.headers)
  const prepareForSession = (credential: string) =>
    tracker.prepare({
      account: input.account,
      credential,
      session: input.session ?? '',
      request:
        input.request ?? input.headers.get('x-client-request-id') ?? undefined,
      betas: requestHeaderBetas(input.headers),
      replyToolNames: input.replyToolNames,
      cacheSlot: input.cacheSlot,
      stateless: !threading,
      get body() {
        return fullBody()
      },
    })
  if (!threading) {
    removeThreadBeta(input.headers)
    if (input.session) tracker.forget(input.session, 'account_disabled')
  }
  // Without a host session, create a thread but retain no continuation state.
  if (threading && !input.session)
    tracker.logCreate('', 'no_anchor', undefined, {
      account: input.account,
      credential: input.credential,
      request:
        input.request ?? input.headers.get('x-client-request-id') ?? undefined,
    })
  let prepared: ReturnType<MessageThreadTracker['prepare']> = input.session
    ? prepareForSession(input.credential)
    : {
        decision: { type: 'create' },
        createReason: threading ? 'no_anchor' : 'stateless',
        chainReason: threading ? 'no_anchor' : 'stateless',
        tailMarkerAdded: false,
        get body() {
          return threading
            ? { ...fullBody(), thread: { type: 'create' } }
            : fullBody()
        },
        complete: () => {},
        normalizeToolName: () => undefined,
        fail: ignoreThreadFailure,
        releaseContinuation: () => {},
      }
  const failure = threadFailureState(prepared.fail)
  const fullOutgoing = () =>
    prepared.tailMarkerAdded
      ? JSON.stringify(prepared.body)
      : threading
        ? serializedCreate(fullText, fullBody)
        : serializedStateless(fullText, fullBody)
  const outgoing = threading
    ? prepared.decision.type === 'continue'
      ? JSON.stringify(prepared.body)
      : fullOutgoing()
    : fullOutgoing()
  let bodyText = await signRequestBody(
    credited
      ? JSON.stringify({
          ...JSON.parse(outgoing),
          fallback_credit_token:
            JSON.parse(requestBodyText).fallback_credit_token,
        })
      : outgoing,
  )
  let recovered = false
  let released = false
  let credential = input.credential
  const mayResend = async (
    rejected: Response,
    authorize?: (
      rejected: Response,
    ) =>
      | Promise<boolean | { credential: string }>
      | boolean
      | { credential: string },
  ) => {
    const result = await authorize?.(rejected)
    if (result === false) return false
    if (result && typeof result === 'object') credential = result.credential
    return true
  }
  const latchStateless = () => {
    disableThreadsForAccount(accountKey)
    threading = false
    removeThreadBeta(input.headers)
  }
  const prepareStateless = async () => {
    prepared.fail('account_disabled')
    latchStateless()
    if (input.session) {
      prepared = prepareForSession(credential)
      failure.replace(prepared.fail)
    }
    bodyText = await signRequestBody(fullOutgoing())
  }
  return {
    // The initial body's reason survives recovery; resends carry their own chain.
    createReason: prepared.createReason,
    chainReason: prepared.chainReason,
    get bodyText() {
      return bodyText
    },
    fail: failure.fail,
    observe: (response: Response, releaseReplay = false) => {
      if (
        !input.session ||
        (threading && disabledThreadAccounts.has(accountKey))
      ) {
        prepared.fail('account_disabled')
        return response
      }
      if (
        releaseReplay &&
        response.ok &&
        prepared.decision.type === 'continue'
      ) {
        // HTTP thread recovery has finished. Refusal fallback, if enabled,
        // owns the text it can still resend; thread tracking needs only hashes.
        released = true
        full = undefined
        fullText = ''
        bodyText = ''
        prepared.releaseContinuation()
        prepared.decision = {
          ...prepared.decision,
          deltaMessages: [],
        }
      }
      return observeMessageThreadResponse(response, {
        fail: (disposition) =>
          failure.fail(input.signal?.aborted ? 'signal_aborted' : disposition),
        normalizeToolName: prepared.normalizeToolName,
        complete: (facts) => {
          if (input.signal?.aborted) prepared.fail('signal_aborted')
          else prepared.complete(facts)
        },
      })
    },
    async recover(
      response: Response,
      send: (body: string, chain: CacheChain) => Promise<Response>,
      beforeResend?: (
        rejected: Response,
      ) =>
        | Promise<boolean | { credential: string }>
        | boolean
        | { credential: string },
    ): Promise<Response> {
      // At most one create and one stateless resend for thread errors.
      // A separate gzip rejection may replay a request uncompressed once,
      // then turns gzip off until process restart.
      if (credited || !threading || recovered || released) return response
      const rejectedCreate =
        prepared.decision.type === 'create' &&
        (await isThreadCreateRejection(response))
      const rejectedContinue =
        prepared.decision.type === 'continue' &&
        (await isMessageThreadRejection(response))
      if (!rejectedCreate && !rejectedContinue) return response
      recovered = true
      if (!(await mayResend(response, beforeResend))) {
        prepared.fail('thread_rejected')
        if (rejectedCreate) latchStateless()
        return response
      }
      prepared.fail('thread_rejected')
      void response.body?.cancel().catch(() => {})
      const resend = () =>
        send(bodyText, { continued: false, reason: 'rejected' })
      if (rejectedCreate || disabledThreadAccounts.has(accountKey)) {
        await prepareStateless()
        return resend()
      }
      if (input.session) {
        prepared = prepareForSession(credential)
        failure.replace(prepared.fail)
      }
      bodyText = await signRequestBody(fullOutgoing())
      const created = await resend()
      // Only a rejected recovery create may add the final stateless attempt.
      if (await isThreadCreateRejection(created)) {
        if (!(await mayResend(created, beforeResend))) {
          prepared.fail('thread_rejected')
          latchStateless()
          return created
        }
        void created.body?.cancel().catch(() => {})
        await prepareStateless()
        return resend()
      }
      return created
    },
  }
}
export type MessageThreadRequest = Awaited<
  ReturnType<typeof prepareMessageThreadRequest>
>
