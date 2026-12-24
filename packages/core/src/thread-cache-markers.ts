/**
 * A message-thread follow-up leaves out the system prompt and the tools, and
 * their cache markers with them. Anthropic still applies those markers from
 * the thread's first request. Billing reports, keep-warm and cache diagnostics
 * read the cache lifetime from the body that was sent, so they would miss
 * them. This record gives them back, keyed by the reply the follow-up continues.
 */
type Body = Record<string, unknown>
type Markers = { system: Body[]; tools: Body[] }

const MAX_FOLLOW_UPS = 2048
const omittedMarkers = new Map<string, Markers>()

function isBody(value: unknown): value is Body {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function markers(items: unknown): Body[] {
  return Array.isArray(items)
    ? items.flatMap((item) =>
        isBody(item) && item.cache_control
          ? [{ cache_control: item.cache_control }]
          : [],
      )
    : []
}

/** Record the markers of the system prompt and tools that a follow-up omits. */
export function rememberOmittedCacheMarkers(
  previousMessageId: string,
  fullBody: Body,
): void {
  omittedMarkers.delete(previousMessageId)
  const omitted = {
    system: markers(fullBody.system),
    tools: markers(fullBody.tools),
  }
  if (!omitted.system.length && !omitted.tools.length) return
  omittedMarkers.set(previousMessageId, omitted)
  if (omittedMarkers.size <= MAX_FOLLOW_UPS) return
  const oldest = omittedMarkers.keys().next().value
  if (oldest !== undefined) omittedMarkers.delete(oldest)
}

/**
 * The body with stand-ins for the omitted marked blocks, for reading cache
 * lifetimes only. Never send it. Other bodies come back unchanged.
 */
export function withOmittedCacheMarkers(body: Body): Body {
  const thread = body.thread
  if (
    !isBody(thread) ||
    thread.type !== 'continue' ||
    typeof thread.previous_message_id !== 'string'
  )
    return body
  const omitted = omittedMarkers.get(thread.previous_message_id)
  return omitted ? { ...body, ...omitted } : body
}
