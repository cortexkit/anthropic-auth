import { messageThreadCachePrefix } from './message-threads.ts'
import { refusalBodyRecord } from './refusal-fallback-prefix.ts'

type Body = Record<string, unknown>

function contentBlocks(message: Body) {
  return typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : Array.isArray(message.content)
      ? message.content
      : undefined
}

function cacheControl(value: Body) {
  const control = refusalBodyRecord(value.cache_control ?? value.cacheControl)
  return control?.type === 'ephemeral' ? control : undefined
}

function lifetime(control: Body) {
  return control.ttl ?? '5m'
}

function* messageHolders(
  blocks: unknown[],
  parent: readonly number[] = [],
): Generator<{ holder: Body; path: readonly number[] }> {
  for (const [index, value] of blocks.entries()) {
    const holder = refusalBodyRecord(value)
    if (!holder) continue
    const path = [...parent, index]
    // A marker on the result itself covers all of its nested content.
    if (holder.type === 'tool_result' && Array.isArray(holder.content))
      yield* messageHolders(holder.content, path)
    yield { holder, path }
  }
}

function markedHolders(
  body: Body,
  candidate?: { message: Body; path: readonly number[]; control: Body },
) {
  const marked: { holder: Body; control: Body; replaceable: boolean }[] = []
  const add = (
    value: unknown,
    replaceable: boolean,
    controlOverride?: Body,
  ) => {
    const holder = refusalBodyRecord(value)
    const control = controlOverride ?? (holder && cacheControl(holder))
    if (holder && control) marked.push({ holder, control, replaceable })
  }
  if (Array.isArray(body.tools)) for (const tool of body.tools) add(tool, false)
  if (Array.isArray(body.system))
    for (const block of body.system) add(block, true)
  if (Array.isArray(body.messages))
    for (const value of body.messages) {
      const message = refusalBodyRecord(value)
      if (message)
        for (const { holder, path } of messageHolders(
          contentBlocks(message) ?? [],
        ))
          add(
            holder,
            true,
            candidate?.message === message &&
              path.length === candidate.path.length &&
              path.every((index, i) => index === candidate.path[i])
              ? candidate.control
              : undefined,
          )
    }
  return marked
}

type ReturnMarker = {
  messageIndex: number
  path: readonly number[]
  control: Body
  prefix: string
}

export function refusalFallbackReturnMarker(
  source: Body,
): ReturnMarker | undefined {
  if (!Array.isArray(source.messages)) return undefined
  for (
    let messageIndex = source.messages.length - 1;
    messageIndex >= 0;
    messageIndex--
  ) {
    const saved = refusalBodyRecord(source.messages[messageIndex])
    const savedBlocks = saved && contentBlocks(saved)
    if (!savedBlocks) continue
    for (const { holder, path } of [...messageHolders(savedBlocks)].reverse()) {
      const control = cacheControl(holder)
      if (!control) continue

      const prefix = messageThreadCachePrefix(source, messageIndex, path)
      // Copy the marker alone; a parsed string can still be a slice of the body.
      return prefix
        ? {
            messageIndex,
            path,
            control: JSON.parse(JSON.stringify(control)),
            prefix,
          }
        : undefined
    }
  }
}

/** Spend one of the source request's slots on the prefix kept warm during a round. */
export function restoreRefusalFallbackReturnMarker(
  body: Body,
  marker: ReturnMarker | undefined,
) {
  if (
    !marker ||
    !Array.isArray(body.messages) ||
    body.cache_control ||
    body.cacheControl
  )
    return false

  const { messageIndex, path, control, prefix } = marker
  const message = refusalBodyRecord(body.messages[messageIndex])
  const blocks = message && contentBlocks(message)
  const block =
    blocks &&
    path.reduce<Body | undefined>((parent, index, i) => {
      const content = i === 0 ? blocks : parent?.content
      return Array.isArray(content)
        ? refusalBodyRecord(content[index])
        : undefined
    }, undefined)
  if (
    prefix !== messageThreadCachePrefix(body, messageIndex, path) ||
    !message ||
    !blocks ||
    !block
  )
    return false

  const original = cacheControl(block)
  const marked = markedHolders(body)
  const tail = marked.at(-1)
  if (!tail || lifetime(tail.control) !== lifetime(control)) return false
  if (original) return lifetime(original) === lifetime(control)

  // Preserve the newest tail and any tool markers. Prefer replacing the
  // earliest replaceable slot: the kept prefix already covers it.
  const excess = Math.max(0, marked.length + 1 - 4)
  const displaced = marked
    .filter((entry) => entry.replaceable && entry !== tail)
    .slice(0, excess)
  if (displaced.length !== excess) return false
  const ordered = markedHolders(body, {
    message,
    path,
    control,
  }).filter(({ holder }) => !displaced.some((entry) => entry.holder === holder))
  let short = false
  for (const entry of ordered) {
    if (lifetime(entry.control) === '5m') short = true
    else if (short) return false
  }
  message.content = blocks
  block.cache_control = { ...control }
  for (const { holder } of displaced) {
    delete holder.cache_control
    delete holder.cacheControl
  }
  return true
}
