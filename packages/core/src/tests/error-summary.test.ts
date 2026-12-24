import { expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import {
  buildRefreshOperationError,
  formatRefreshBackoffMessage,
} from '../accounts.ts'
import { errorReason, errorSummary } from '../error-summary.ts'
import {
  __setLogTestSink,
  formatLogLine,
  type LogTestRecord,
  logger,
  redactPayload,
} from '../logger.ts'

const PATH = '/Users/private-person/secrets/anthropic-pool.json'
const TOKEN = 'sk-ant-oat01-SuperSecretBearerToken0123456789abcdef'
const SENTENCE =
  'Dear customer, your Anthropic workspace credit balance is exhausted until next Tuesday'

function hostileError(messageExtra = '') {
  return Object.assign(
    new Error(
      `open '${PATH}' failed for Bearer ${TOKEN}: ${SENTENCE}${messageExtra}`,
    ),
    { code: 'ENOENT', path: PATH },
  )
}

function expectNoSecrets(serialized: string) {
  for (const secret of [
    PATH,
    'private-person',
    'anthropic-pool.json',
    TOKEN,
    'SuperSecretBearerToken',
    'Bearer',
    SENTENCE,
    'credit balance',
    'Tuesday',
  ]) {
    expect(serialized).not.toContain(secret)
  }
}

test('the error summary and reason keep only closed name and code from an error with a path, bearer token and provider sentence', () => {
  const error = hostileError()

  const summary = errorSummary(error)
  expect(summary).toEqual({ name: 'Error', code: 'ENOENT' })
  expect(Object.keys(summary).sort()).toEqual(['code', 'name'])

  const reason = errorReason(error, 'close scoped runtime failed')
  expect(reason).toBe('close scoped runtime failed (ENOENT)')

  expectNoSecrets(JSON.stringify(summary))
  expectNoSecrets(reason)
})

test('errorSummary and errorReason use only fixed class names and stable codes', () => {
  expect(
    errorSummary(Object.assign(new TypeError('bad'), { code: 'ECONNRESET' })),
  ).toEqual({ name: 'TypeError', code: 'ECONNRESET' })
  expect(errorSummary(Object.assign(new Error('x'), { status: 503 }))).toEqual({
    name: 'Error',
    code: 'HTTP_503',
  })
  expect(
    errorSummary(Object.assign(new Error('x'), { statusCode: 429 })),
  ).toEqual({ name: 'Error', code: 'HTTP_429' })

  // Node fetch wraps socket failures in a TypeError whose cause has the code.
  const wrapped = new TypeError('fetch failed', {
    cause: Object.assign(new Error(`${PATH} ${TOKEN}`), { code: 'ECONNRESET' }),
  })
  expect(errorSummary(wrapped)).toEqual({
    name: 'TypeError',
    code: 'ECONNRESET',
  })
  expect(errorSummary(new TypeError(`fetch failed: ${SENTENCE}`))).toEqual({
    name: 'TypeError',
    code: 'ECONNRESET',
  })

  // Names and codes outside the closed lists are never copied, even when short.
  const custom = Object.assign(new Error(`${PATH}`), {
    name: `CustomError ${TOKEN}`,
    code: SENTENCE,
  })
  expect(errorSummary(custom)).toEqual({ name: 'unknown', code: 'unknown' })
  expect(errorReason(custom, 'menu action failed')).toBe('menu action failed')
  expect(
    errorReason(
      Object.assign(new Error('x'), { code: 'EACCES' }),
      'open failed',
    ),
  ).toBe('open failed (EACCES)')
  expect(errorReason({ code: 'EACCES' }, 'open failed')).toBe(
    'open failed (EACCES)',
  )

  // Non-error thrown values are never stringified.
  expect(errorSummary(`${PATH} ${TOKEN} ${SENTENCE}`)).toEqual({
    name: 'unknown',
    code: 'unknown',
  })
  expect(errorSummary(null)).toEqual({ name: 'unknown', code: 'unknown' })
  expectNoSecrets(errorReason(`${PATH} ${TOKEN} ${SENTENCE}`, 'step failed'))
})

test("Bun's failure to connect is a network error in logs, messages and the refresh pause", async () => {
  const refused = await fetch('http://127.0.0.1:1').catch(
    (error: unknown) => error,
  )
  // Bun 1.3 has its own code; OpenCode 2's Bun 1.4.4 reports the system's.
  const refusedCode = errorSummary(refused).code
  expect(['ConnectionRefused', 'ECONNREFUSED']).toContain(refusedCode)
  for (const [error, code] of [
    [refused, refusedCode],
    [
      Object.assign(
        new TypeError(
          'Unable to connect. Is the computer able to access the url?',
        ),
        { code: 'ConnectionRefused' },
      ),
      'ConnectionRefused',
    ],
    [
      Object.assign(new Error('Was there a typo in the url or port?'), {
        code: 'FailedToOpenSocket',
      }),
      'FailedToOpenSocket',
    ],
  ] as const) {
    expect(errorReason(error, 'send failed')).toBe(`send failed (${code})`)
    const failure = buildRefreshOperationError({
      error,
      now: 0,
      accountIdentity: undefined,
    })
    expect(failure.nextRetryAt).toBe(5 * 60_000)
    // The saved failure has the message, but no code.
    const saved = JSON.parse(JSON.stringify(failure))
    expect(formatRefreshBackoffMessage(saved, 0)).toBe(
      'Claude OAuth refresh is backed off for 300s after: a network error',
    )
  }
})

test("the plugin's own refusals keep their class name", () => {
  for (const name of [
    'NativeCredentialUnavailableError',
    'NativeCredentialChangedError',
    'NativeModelPolicyError',
    'NativeUnsupportedCredentialError',
    'PiNativeQuotaPolicyRefusal',
    'PiForkRefusal',
    'RelayAuthorizationError',
    'OpenCode2AuthError',
    'AccountLimitError',
    'ClaustrumUnreachableError',
    'ClaustrumCredentialError',
  ])
    expect(
      errorSummary(Object.assign(new Error(SENTENCE), { name })).name,
    ).toBe(name)
})

test('errorSummary never runs getters, string coercion or proxy traps', () => {
  let getterCalls = 0
  const withGetters = {
    get name() {
      getterCalls++
      return 'TypeError'
    },
    get code() {
      getterCalls++
      return 'ENOENT'
    },
    get message() {
      getterCalls++
      return `${PATH} ${TOKEN} ${SENTENCE}`
    },
    [Symbol.toPrimitive]() {
      getterCalls++
      return `${PATH} ${TOKEN}`
    },
  }
  expect(errorSummary(withGetters)).toEqual({
    name: 'unknown',
    code: 'unknown',
  })

  let traps = 0
  const proxy = new Proxy(new Error(`${PATH} ${TOKEN} ${SENTENCE}`), {
    get() {
      traps++
      throw new Error('get trap ran')
    },
    getOwnPropertyDescriptor() {
      traps++
      throw new Error('descriptor trap ran')
    },
    getPrototypeOf() {
      traps++
      throw new Error('prototype trap ran')
    },
    ownKeys() {
      traps++
      throw new Error('ownKeys trap ran')
    },
  })
  expect(errorSummary(proxy)).toEqual({ name: 'unknown', code: 'unknown' })
  expect(errorReason(proxy, 'probe failed')).toBe('probe failed')
  expect(getterCalls).toBe(0)
  expect(traps).toBe(0)
})

test('the logger never writes whole Error objects or their stacks, messages, paths or tokens', () => {
  const error = hostileError(
    '\n    at secret (/Users/private-person/app.js:1:1)',
  )
  const records: LogTestRecord[] = []
  __setLogTestSink((record) => records.push(record))
  try {
    logger.warn('test', 'step failed', { error })
    logger.warn(
      'test',
      'step failed directly',
      error as unknown as Record<string, unknown>,
    )
  } finally {
    __setLogTestSink(null)
  }

  expect(records).toHaveLength(2)
  expect(records[0]?.payload).toEqual({
    error: { name: 'Error', code: 'ENOENT' },
  })
  expect(records[1]?.payload).toEqual({ name: 'Error', code: 'ENOENT' })

  const line = formatLogLine('warn', 'test', 'step failed', {
    error,
    nested: { list: [error] },
  })
  expect(JSON.parse(line.slice(line.indexOf('{')))).toMatchObject({
    error: { name: 'Error', code: 'ENOENT' },
    nested: { list: [{ name: 'Error', code: 'ENOENT' }] },
  })
  expectNoSecrets(JSON.stringify(records))
  expectNoSecrets(line)
  expectNoSecrets(JSON.stringify(redactPayload({ error })))
})

/**
 * Plain source search over non-test plugin sources: logging, trace and console
 * calls must not embed caught exception text, stacks, String(error) or whole
 * Error variables. This is a source text check only, not a lint tool.
 */
function scanLogCalls(
  source: string,
): Array<{ callee: string; args: string[] }> {
  const found: Array<{ callee: string; args: string[] }> = []
  const pattern =
    /\b(?:logger\.(?:error|warn|info|debug|trace)|trace\.(?:mark|done)|log|relayLog|console\.(?:log|info|warn|error|debug))\s*\(/g
  for (const match of source.matchAll(pattern)) {
    const index = match.index
    const before = source[index - 1] ?? ''
    if (index > 0 && /[\w$.]/.test(before)) continue
    if (/function\s+$/.test(source.slice(Math.max(0, index - 20), index)))
      continue
    const openParen = index + match[0].length - 1
    const args: string[] = []
    let start = openParen + 1
    let depth = 0
    let closed = false
    for (let at = openParen + 1; at < source.length; at += 1) {
      const ch = source[at]
      if (ch === "'" || ch === '"' || ch === '`') {
        at += 1
        while (at < source.length && source[at] !== ch) {
          if (source[at] === '\\') at += 1
          at += 1
        }
        continue
      }
      if (ch === '/' && source[at + 1] === '/') {
        const end = source.indexOf('\n', at + 2)
        at = end === -1 ? source.length : end
        continue
      }
      if (ch === '/' && source[at + 1] === '*') {
        const end = source.indexOf('*/', at + 2)
        at = end === -1 ? source.length : end + 1
        continue
      }
      if (ch === '(' || ch === '[' || ch === '{') depth += 1
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (ch === ')' && depth === 0) {
          args.push(source.slice(start, at))
          closed = true
          break
        }
        depth -= 1
      } else if (ch === ',' && depth === 0) {
        args.push(source.slice(start, at))
        start = at + 1
      }
    }
    if (closed) found.push({ callee: match[0].trim(), args })
    else found.push({ callee: match[0].trim(), args: ['<unterminated>'] })
  }
  return found
}

function rawErrorLogReasons(callee: string, args: string[]): string[] {
  const joined = args.join(',')
  const reasons: string[] = []
  if (/\b(?:error|err|cause|caught|e)\.message\b/.test(joined))
    reasons.push('exception .message')
  if (/\b(?:error|err|cause|caught|e)\.stack\b/.test(joined))
    reasons.push('exception .stack')
  if (/\bString\s*\(\s*(?:error|err|cause|caught|e)\s*\)/.test(joined))
    reasons.push('String(exception)')
  if (args.some((arg) => /^\s*\{\s*(?:error|err)\s*(?:,|\})/.test(arg)))
    reasons.push('whole Error object shorthand')
  if (
    callee.startsWith('console.') &&
    args.some((arg) => /^(?:error|err)$/.test(arg.trim()))
  )
    reasons.push('whole Error object to console')
  return reasons
}

test('the log guard catches raw error idioms when they are present', () => {
  const leaky = [
    `logger.warn('c', 'm', { error: error instanceof Error ? error.message : String(error) })`,
    'logger.error("c", failureText, { message: err.message })',
    'trace.mark("main_quota_for_routing_error", { error: String(error) })',
    'log("[quota] failed", { err, e: 1 })',
    'logger.warn("c", "boom: " + cause.stack)',
    'console.error("failed", error)',
  ]
  for (const snippet of leaky) {
    const calls = scanLogCalls(snippet)
    expect(calls).toHaveLength(1)
    expect(
      rawErrorLogReasons(calls[0]!.callee, calls[0]!.args).length,
    ).toBeGreaterThan(0)
  }
})

test('no plugin log, trace or console call in Core, OpenCode or Pi carries raw exception text', async () => {
  const repoRoot = resolve(import.meta.dir, '../../../..')
  let scanned = 0
  let checkedCalls = 0
  const violations: Array<{ file: string; callee: string; reasons: string[] }> =
    []

  for (const pkg of ['core', 'opencode', 'pi']) {
    const srcDir = resolve(repoRoot, 'packages', pkg, 'src')
    for await (const file of new Bun.Glob('**/*.{ts,tsx,mjs}').scan({
      cwd: srcDir,
      absolute: true,
    })) {
      const rel = relative(repoRoot, file).replaceAll('\\', '/')
      if (
        rel.includes('/tests/') ||
        rel.includes('/tui-compiled/') ||
        rel.includes('/fixtures/') ||
        /\.(?:test\.(?:ts|tsx|mjs)|d\.ts)$/.test(rel)
      )
        continue
      scanned++
      const source = await readFile(file, 'utf8')
      for (const call of scanLogCalls(source)) {
        checkedCalls++
        const reasons = rawErrorLogReasons(call.callee, call.args)
        if (reasons.length)
          violations.push({ file: rel, callee: call.callee, reasons })
      }
    }
  }

  // Guard against an empty glob or a broken call scanner passing vacuously.
  expect(scanned).toBeGreaterThan(200)
  expect(checkedCalls).toBeGreaterThan(300)
  expect(violations).toEqual([])
})
