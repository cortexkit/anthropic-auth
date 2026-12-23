import { logger, shouldEmit } from './logger.ts'

export type AnthropicStreamTimingOptions = {
  requestId: string
  sessionId?: string
  model: string
  sentAt?: number
  headersAt?: number
  now?: () => number
}

export type StreamTimingOutcome = 'complete' | 'aborted' | 'error'

type BlockTiming = {
  kind: 'text' | 'thinking' | 'tool_input'
  frames: number
  chars: number
  firstAt: number
  lastAt: number
  gap: number
}

// Which field of each delta type carries the streamed characters.
const deltaKinds = {
  text_delta: ['text', 'text'],
  thinking_delta: ['thinking', 'thinking'],
  input_json_delta: ['tool_input', 'partial_json'],
} as const
// Bounds the log line; replies rarely have more blocks than this.
const MAX_BLOCKS = 64

const ms = (value: number) => Math.max(0, Math.round(value))
const safeField = (value: string) =>
  /^[\w.:/+,-]{1,128}$/.test(value) && !/^(?:sk-|eyJ)/.test(value)
    ? value
    : 'unknown'

export function createStreamTiming(
  options: AnthropicStreamTimingOptions,
  status: number,
  headers: Headers,
) {
  if (!shouldEmit('debug')) return undefined
  const now = options.now ?? (() => performance.now())
  const headersAt = options.headersAt ?? now()
  const sentAt = options.sentAt ?? headersAt
  let model = safeField(options.model)
  let first: number | undefined
  let last: number | undefined
  let reads = 0
  let bytes = 0
  let gap = 0
  let gapAt = 0
  let firstText: number | undefined
  let lastText: number | undefined
  let textDeltas = 0
  let thinkingDeltas = 0
  let stopped = false
  let failed = status >= 400
  let logged = false
  const blocks = new Map<unknown, BlockTiming>()

  const observeBlock = (index: unknown, delta: Record<string, unknown>) => {
    const entry = Object.entries(deltaKinds).find(
      ([t]) => t === delta.type,
    )?.[1]
    if (!entry) return
    const [kind, field] = entry
    const at = last ?? headersAt
    let block = blocks.get(index)
    if (!block) {
      if (blocks.size >= MAX_BLOCKS) return
      block = { kind, frames: 0, chars: 0, firstAt: at, lastAt: at, gap: 0 }
      blocks.set(index, block)
    }
    const text = delta[field]
    block.frames++
    if (typeof text === 'string') block.chars += text.length
    block.gap = Math.max(block.gap, at - block.lastAt)
    block.lastAt = at
  }

  return {
    read(size: number) {
      reads++
      bytes += size
      if (!size) return
      const at = now()
      first ??= at
      if (last !== undefined && at - last > gap) {
        gap = at - last
        // The size of a gap is known when the next byte arrives.
        gapAt = at - first
      }
      last = at
    },
    observe(
      type: unknown,
      detail: Record<string, unknown> | undefined,
      index?: unknown,
    ) {
      if (type === 'message_start') {
        // Only accept a model identifier from the upstream body, never its
        // message ID or the contents of a delta.
        if (
          typeof detail?.model === 'string' &&
          /^claude-[a-zA-Z0-9._-]{1,100}$/.test(detail.model)
        )
          model = detail.model
      } else if (type === 'content_block_delta') {
        if (detail) observeBlock(index, detail)
        if (detail?.type === 'text_delta') {
          textDeltas++
          lastText = (last ?? headersAt) - (first ?? headersAt)
          firstText ??= lastText
        } else if (detail?.type === 'thinking_delta') thinkingDeltas++
      } else if (type === 'message_stop') stopped = true
      else if (type === 'error') failed = true
    },
    finish(end: StreamTimingOutcome) {
      if (logged) return
      logged = true
      const outcome = end === 'complete' && (failed || !stopped) ? 'error' : end
      const encoding = headers
        .get('content-encoding')
        ?.toLowerCase()
        .split(/\s*,\s*/)
      const knownEncoding = /^(?:gzip|br|deflate|identity|zstd|compress)$/
      logger.debug(
        'stream-timing',
        `request=${safeField(options.requestId)} model=${model} status=${status} encoding=${!encoding ? 'none' : encoding.every((value) => knownEncoding.test(value)) ? encoding.join(',') : 'unknown'} ` +
          `send_to_headers_ms=${ms(headersAt - sentAt)} headers_to_first_byte_ms=${ms((first ?? headersAt) - headersAt)} ` +
          `reads=${reads} bytes=${bytes} max_read_gap_ms=${ms(gap)} max_gap_at_ms=${ms(gapAt)} ` +
          `first_text_delta_ms=${firstText === undefined ? 'none' : ms(firstText)} last_text_delta_ms=${lastText === undefined ? 'none' : ms(lastText)} ` +
          `text_deltas=${textDeltas} thinking_deltas=${thinkingDeltas} stream_ms=${ms((last ?? headersAt) - (first ?? headersAt))} outcome=${outcome}`,
        {
          session: safeField(options.sessionId ?? 'none'),
          // Times are when the bytes were read, so deltas from one read share a
          // time: many frames with span_ms 0 arrived together.
          blocks: [...blocks.values()].map((block) => ({
            kind: block.kind,
            frames: block.frames,
            chars: block.chars,
            span_ms: ms(block.lastAt - block.firstAt),
            max_gap_ms: ms(block.gap),
          })),
        },
      )
    },
  }
}
