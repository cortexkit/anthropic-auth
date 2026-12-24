import {
  type ErrorLogSummary,
  errorSummary,
} from '@cortexkit/anthropic-auth-core'
import type { NativeAnthropicAdapterLogger } from './adapter'

/** The fields besides `error` that common-auth's installer adds to a log line. */
const KNOWN_FIELDS = [
  'sessionID',
  'kind',
  'phase',
  'accountId',
  'attemptId',
  'event',
  'maxRecords',
]
const MAX_REMEMBERED_ERRORS = 32

/** The class name and code that an error's text itself shows, if allowed. */
function summaryOfText(text: string): ErrorLogSummary {
  const name = /^([A-Za-z_]+):/.exec(text)?.[1]
  let summary = errorSummary({ name })
  for (const [code] of text.matchAll(/\b[A-Z][A-Z0-9_]{3,}\b/g)) {
    summary = errorSummary({ name, code })
    if (summary.code !== 'unknown') break
  }
  return summary
}

/**
 * Keeps raw error text out of the log lines that common-auth's installer
 * writes. Its messages are fixed, but it puts the text of a caught error into
 * their `error` field, and that text can hold file paths or a provider's
 * reply. The line gets the error's class name and code from Core's fixed lists
 * instead. The text alone rarely shows the class, so `watch` notes what each
 * adapter callback throws.
 */
export function createInstallerLog(
  log: NativeAnthropicAdapterLogger | undefined,
) {
  const thrown = new Map<string, ErrorLogSummary>()
  const note = (error: unknown) => {
    if (!log || !(error instanceof Error)) return
    const text = error.message
    thrown.delete(text)
    thrown.set(text, errorSummary(error))
    if (thrown.size > MAX_REMEMBERED_ERRORS) {
      const oldest = thrown.keys().next().value
      if (oldest !== undefined) thrown.delete(oldest)
    }
  }
  const clean = (data: unknown) => {
    if (typeof data !== 'object' || data === null) return undefined
    const given = new Map<string, unknown>(Object.entries(data))
    const fields: Record<string, unknown> = {}
    for (const field of KNOWN_FIELDS)
      if (given.get(field) !== undefined) fields[field] = given.get(field)
    if (!given.has('error')) return fields
    const text = String(given.get('error'))
    const shown = summaryOfText(text)
    const summary = thrown.get(text) ?? shown
    return {
      ...fields,
      name: summary.name,
      code: summary.code === 'unknown' ? shown.code : summary.code,
    }
  }
  return {
    logger: log && {
      warn: (message: string, data?: unknown) => log.warn(message, clean(data)),
    },
    /** The same adapter; what its callbacks throw still reaches the caller. */
    watch<Adapter extends object>(adapter: Adapter): Adapter {
      const watched = { ...adapter }
      for (const [name, callback] of Object.entries(adapter)) {
        if (typeof callback !== 'function') continue
        Reflect.set(watched, name, (...input: unknown[]) => {
          try {
            const result: unknown = callback.apply(adapter, input)
            if (result instanceof Promise) void result.catch(note)
            return result
          } catch (error) {
            note(error)
            throw error
          }
        })
      }
      return watched
    },
  }
}
