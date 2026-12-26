import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRedactor } from '@cortexkit/common-auth/logger'
import { CUSTODY_HANDLE_PATTERN } from './constants.ts'
import { errorSummary } from './error-summary.ts'
import {
  type DefaultFilePathInputs,
  linuxDefaultFileRoot,
} from './state-root.ts'

// -- Level ----------------------------------------------------------------

export type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'trace'

const LEVEL_ORDER: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
  trace: 4,
}

const VALID_LEVELS = new Set<string>(Object.keys(LEVEL_ORDER))

function parseLogLevel(value: string | undefined): LogLevel | null {
  if (!value) return null
  const normalized = value.trim().toLowerCase()
  return VALID_LEVELS.has(normalized) ? (normalized as LogLevel) : null
}

const envLevel = parseLogLevel(process.env.OPENCODE_ANTHROPIC_AUTH_LOG_LEVEL)
let currentLevel: LogLevel = envLevel ?? 'info'

export function setLogLevel(level: LogLevel): void {
  currentLevel = level
}

export function getLogLevel(): LogLevel {
  return currentLevel
}

export { parseLogLevel }

// -- Emission control ------------------------------------------------------

export function shouldEmit(level: LogLevel): boolean {
  return LEVEL_ORDER[level] <= LEVEL_ORDER[currentLevel]
}

// -- File path -------------------------------------------------------------

const LOG_FILE_NAME = 'opencode-anthropic-auth.log'

/** The log's path when `OPENCODE_ANTHROPIC_AUTH_LOG_FILE` doesn't set one. */
export function getDefaultLogFilePath(
  inputs: DefaultFilePathInputs = {},
): string {
  const pathApi = inputs.platform === 'win32' ? path.win32 : path
  return pathApi.join(
    linuxDefaultFileRoot(inputs) ?? inputs.temp ?? os.tmpdir(),
    LOG_FILE_NAME,
  )
}

const LOG_FILE_OVERRIDE = process.env.OPENCODE_ANTHROPIC_AUTH_LOG_FILE
const LOG_FILE = LOG_FILE_OVERRIDE ?? getDefaultLogFilePath()

export function getLogFilePath(): string {
  return LOG_FILE
}

// A log at the default path is private to its owner. A path the user chose
// keeps the permissions they arranged for it, and its folder is never created.
const PRIVATE_FOLDER = { recursive: true, mode: 0o700 } as const
const APPEND_OPTIONS =
  LOG_FILE_OVERRIDE === undefined ? { mode: 0o600 } : undefined

// -- Rotation --------------------------------------------------------------

const MAX_FILE_SIZE = 5 * 1024 * 1024 // 5 MB
const MAX_GENERATIONS = 3
const MAX_TAIL_BYTES = 4 * 1024
const checkedLogPaths = new Set<string>()

async function hasNulTail(logFile: string): Promise<boolean> {
  try {
    const file = await fs.promises.open(logFile, 'r')
    try {
      const { size } = await file.stat()
      if (!size) return false
      const tail = Buffer.alloc(Math.min(size, MAX_TAIL_BYTES))
      const { bytesRead } = await file.read(
        tail,
        0,
        tail.length,
        size - tail.length,
      )
      return bytesRead === tail.length && tail[bytesRead - 1] === 0
    } finally {
      await file.close()
    }
  } catch {
    return false
  }
}

async function rotateLogFile(logFile: string): Promise<void> {
  const checkTail = !checkedLogPaths.has(logFile)
  if (checkTail) checkedLogPaths.add(logFile)
  let stats: fs.Stats
  try {
    stats = await fs.promises.stat(logFile)
  } catch {
    return
  }
  const damaged = checkTail && stats.isFile() && (await hasNulTail(logFile))
  if (!damaged && stats.size < MAX_FILE_SIZE) return
  // Never truncate a damaged file: another process may have appended to it.
  try {
    await fs.promises.unlink(`${logFile}.${MAX_GENERATIONS}`)
  } catch {
    // The oldest generation might not exist.
  }
  for (let i = MAX_GENERATIONS; i >= 1; i--) {
    try {
      await fs.promises.rename(
        i === 1 ? logFile : `${logFile}.${i - 1}`,
        `${logFile}.${i}`,
      )
    } catch {
      // Rotation is best-effort and must not prevent the append.
    }
  }
}

function rotateLogFileSync(): void {
  try {
    if (fs.statSync(LOG_FILE).size < MAX_FILE_SIZE) return
  } catch {
    return
  }
  try {
    fs.unlinkSync(`${LOG_FILE}.${MAX_GENERATIONS}`)
  } catch {
    // The oldest generation might not exist.
  }
  for (let i = MAX_GENERATIONS; i >= 1; i--) {
    try {
      fs.renameSync(
        i === 1 ? LOG_FILE : `${LOG_FILE}.${i - 1}`,
        `${LOG_FILE}.${i}`,
      )
    } catch {
      // Rotation is best-effort and must not prevent the append.
    }
  }
}

// -- Redaction ------------------------------------------------------------

export const SECRET_KEY_EXACT =
  /^(authorization|x-api-key|cookie|set-cookie|refresh|access|token|handle)$/i

export function isSecretKey(key: string): boolean {
  if (SECRET_KEY_EXACT.test(key)) return true
  const k = key.toLowerCase().replace(/[-_]/g, '')
  if (k.includes('apikey')) return true
  if (k.endsWith('secret') || k.endsWith('password')) return true
  if (k.endsWith('token') && !k.endsWith('tokens')) return true
  return false
}

const REDACT_VALUE_PATTERNS = [
  /Bearer\s+\S+/,
  /sk-[A-Za-z0-9-]+/,
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
  CUSTODY_HANDLE_PATTERN,
]

function isRedactableValue(value: unknown): boolean {
  if (typeof value !== 'string') return false
  return REDACT_VALUE_PATTERNS.some((pattern) => pattern.test(value))
}

export function redactPayload(
  payload?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (payload instanceof Error) return errorSummary(payload)
  if (payload == null || Object.keys(payload).length === 0) return undefined

  const seen = new WeakSet<object>()

  function walk(value: unknown): unknown {
    if (value == null || typeof value !== 'object') {
      if (isRedactableValue(value)) return '***REDACTED***'
      return value
    }
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    try {
      // Whole Error objects carry message, stack and enumerable fields such as
      // `path` or `body`; logs keep only their closed name and code.
      if (value instanceof Error) return errorSummary(value)
      if (Array.isArray(value)) return value.map(walk)

      const obj = value as Record<string, unknown>
      const result: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(obj)) {
        if (isSecretKey(key)) {
          result[key] = '***REDACTED***'
          continue
        }
        result[key] = walk(entry)
      }
      return result
    } finally {
      seen.delete(value)
    }
  }

  return walk(payload) as Record<string, unknown>
}

// -- Line formatting ------------------------------------------------------

// Node throws here without HOME when the system doesn't list the user, as in
// some containers. Logging must not stop the plugin then.
function homeFolder(): string | undefined {
  try {
    return os.homedir()
  } catch {
    return undefined
  }
}

// Writes the home folder as `~`: its name is the person's account name, and
// people attach log files to public reports. Also masks tokens in messages.
const { redactStrings } = createRedactor({ home: homeFolder() })

export function formatLogLine(
  level: LogLevel,
  channel: string,
  message: string,
  payload?: Record<string, unknown>,
): string {
  const now = new Date().toISOString()
  const levelUpper = level.toUpperCase().padEnd(5)
  const channelSegment = channel ? ` [${channel}]` : ''
  const payloadJson = (() => {
    try {
      const redacted = redactPayload(payload)
      const withPid = redacted
        ? { ...redacted, pid: process.pid }
        : { pid: process.pid }
      return ` ${JSON.stringify(withPid)}`
    } catch {
      return ` {"pid":${process.pid},"payload":"[unserializable]"}`
    }
  })()

  return `[${now}] ${levelUpper}${channelSegment} ${redactStrings(`${message}${payloadJson}`)}`
}

// -- Test-capture sink ----------------------------------------------------

export type LogTestRecord = {
  level: LogLevel
  channel: string
  message: string
  payload?: Record<string, unknown>
}

let testSink: ((record: LogTestRecord) => void) | null = null

export function __setLogTestSink(
  sink: ((record: LogTestRecord) => void) | null,
) {
  testSink = sink
}

// -- Leveled API ----------------------------------------------------------

function emit(
  level: LogLevel,
  channel: string,
  message: string,
  payload?: Record<string, unknown>,
): void {
  if (!shouldEmit(level)) return
  if (testSink) {
    try {
      testSink({ level, channel, message, payload: redactPayload(payload) })
    } catch {
      // Sink must never throw into production.
    }
  }
  if (isTestEnv) return
  try {
    const line = `${formatLogLine(level, channel, message, payload)}\n`
    const bytes = Buffer.byteLength(line, 'utf8')
    buffer.push({ line, bytes })
    bufferedBytes += bytes
    trimBuffer()
    if (retryDelayMs && !inFlight) return
    if (buffer.length >= BUFFER_SIZE_LIMIT) {
      flush()
    } else {
      scheduleFlush()
    }
  } catch {
    // Logging must never throw.
  }
}

export const logger = {
  error(channel: string, message: string, payload?: Record<string, unknown>) {
    emit('error', channel, message, payload)
  },
  warn(channel: string, message: string, payload?: Record<string, unknown>) {
    emit('warn', channel, message, payload)
  },
  info(channel: string, message: string, payload?: Record<string, unknown>) {
    emit('info', channel, message, payload)
  },
  debug(channel: string, message: string, payload?: Record<string, unknown>) {
    emit('debug', channel, message, payload)
  },
  trace(channel: string, message: string, payload?: Record<string, unknown>) {
    emit('trace', channel, message, payload)
  },
}

// -- Buffered writes ------------------------------------------------------

const isTestEnv = process.env.NODE_ENV === 'test'
const FLUSH_INTERVAL_MS = 500
const BUFFER_SIZE_LIMIT = 50
const PENDING_LINE_LIMIT = 1000
const PENDING_BYTE_LIMIT = 1024 * 1024
const MAX_FLUSH_RETRY_MS = 30_000
const DRAIN_TIMEOUT_MS = 1000

type LogEntry = { line: string; bytes: number }

// At most two bounded batches are retained: the immutable in-flight batch
// and the pending queue, which evicts its oldest entries as needed.
let buffer: LogEntry[] = []
let bufferedBytes = 0
let droppedLines = 0
let retryDelayMs = 0
let inFlight = false
let flushRequested = false
let flushTimer: ReturnType<typeof setTimeout> | null = null
const drainWaiters = new Set<() => void>()

function trimBuffer(): void {
  let count = 0
  for (const entry of buffer) {
    if (
      buffer.length - count <= PENDING_LINE_LIMIT &&
      bufferedBytes <= PENDING_BYTE_LIMIT
    )
      break
    bufferedBytes -= entry.bytes
    count++
  }
  if (count > 0) {
    buffer.splice(0, count)
    droppedLines += count
  }
}

function cancelFlushTimer(): void {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
}

function hasPending(): boolean {
  return buffer.length > 0 || droppedLines > 0
}

function formatBatch(batch: readonly LogEntry[], drops: number): string {
  const notice = drops
    ? `logger: dropped ${drops} lines while log writes were slow or failing\n`
    : ''
  return notice + batch.map((entry) => entry.line).join('')
}

function flush(): void {
  cancelFlushTimer()
  if (inFlight) {
    flushRequested = true
    return
  }
  if (!hasPending()) return
  const batch = buffer
  const bytes = bufferedBytes
  buffer = []
  bufferedBytes = 0
  inFlight = true
  void writeBatch(batch, bytes, droppedLines)
}

async function writeBatch(
  batch: readonly LogEntry[],
  bytes: number,
  dropSnapshot: number,
): Promise<void> {
  try {
    if (LOG_FILE_OVERRIDE === undefined)
      await fs.promises.mkdir(path.dirname(LOG_FILE), PRIVATE_FOLDER)
    await rotateLogFile(LOG_FILE)
    await fs.promises.appendFile(
      LOG_FILE,
      formatBatch(batch, dropSnapshot),
      APPEND_OPTIONS,
    )
    droppedLines -= dropSnapshot
    retryDelayMs = 0
  } catch {
    // Restore the failed batch ahead of newer lines before evicting the oldest.
    buffer = [...batch, ...buffer]
    bufferedBytes += bytes
    trimBuffer()
    retryDelayMs = Math.min(
      retryDelayMs ? retryDelayMs * 2 : FLUSH_INTERVAL_MS,
      MAX_FLUSH_RETRY_MS,
    )
  }
  inFlight = false
  const requested = flushRequested
  flushRequested = false
  if (retryDelayMs) {
    cancelFlushTimer()
    scheduleFlush(retryDelayMs)
  } else if (requested) {
    flush()
  }
  for (const advance of drainWaiters) advance()
}

function scheduleFlush(retryDelay = 0): void {
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    flush()
  }, retryDelay || FLUSH_INTERVAL_MS)
  // A permanently unwritable log must not keep the host process alive.
  if (retryDelay) flushTimer.unref?.()
}

/** Flush queued records without waiting through retry backoff or a stalled sink. */
export function drainLogger(options?: {
  signal?: AbortSignal
}): Promise<boolean> {
  const signal = options?.signal
  if (signal?.aborted || (retryDelayMs && !inFlight))
    return Promise.resolve(false)
  if (!inFlight && !hasPending()) return Promise.resolve(true)

  return new Promise((resolve) => {
    const finish = (written: boolean) => {
      clearTimeout(deadline)
      signal?.removeEventListener('abort', abort)
      drainWaiters.delete(advance)
      resolve(written)
    }
    const abort = () => finish(false)
    const advance = () => {
      if (inFlight) return
      if (retryDelayMs) finish(false)
      else if (hasPending()) flush()
      else finish(true)
    }
    const deadline = setTimeout(abort, DRAIN_TIMEOUT_MS)
    signal?.addEventListener('abort', abort, { once: true })
    drainWaiters.add(advance)
    advance()
  })
}

// -- Back-compat shims ----------------------------------------------------

const CHANNEL_REGEX = /^\[([\w-]+)\]\s*/

export function log(message: string, data?: unknown): void {
  if (!shouldEmit('debug')) return
  if (isTestEnv) return

  try {
    let channel = ''
    let msg = message
    const match = message.match(CHANNEL_REGEX)
    if (match) {
      channel = match[1] ?? ''
      msg = message.slice(match[0].length)
    }

    let payload: Record<string, unknown> | undefined
    if (data != null) {
      if (data instanceof Error) {
        payload = { error: errorSummary(data) }
      } else if (typeof data === 'object') {
        payload = data as Record<string, unknown>
      }
    }

    emit('debug', channel, msg, payload)
  } catch {
    // Logging must never throw.
  }
}

export function relayLog(message: string, data?: unknown): void {
  if (!shouldEmit('debug')) return
  if (isTestEnv) return
  try {
    let payload: Record<string, unknown> | undefined
    if (data != null) {
      if (typeof data === 'object' && !(data instanceof Error)) {
        payload = data as Record<string, unknown>
      }
    }
    emit('debug', 'relay', message, payload)
  } catch {
    // Logging must never throw.
  }
}

// -- Exit flush -----------------------------------------------------------

if (!isTestEnv) {
  process.on('exit', () => {
    if (inFlight || retryDelayMs || !hasPending()) return
    cancelFlushTimer()
    try {
      if (LOG_FILE_OVERRIDE === undefined)
        fs.mkdirSync(path.dirname(LOG_FILE), PRIVATE_FOLDER)
      rotateLogFileSync()
      fs.appendFileSync(
        LOG_FILE,
        formatBatch(buffer, droppedLines),
        APPEND_OPTIONS,
      )
      buffer = []
      bufferedBytes = 0
      droppedLines = 0
    } catch {
      // Exit cannot retry a failed append.
    }
  })
}
