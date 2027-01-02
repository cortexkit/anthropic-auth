import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  createDumpResponseObserver,
  dumpDirectRequest,
  dumpRelayRequest,
  dumpResponseArtifact,
  getDumpDirectory,
  resetDumpState,
  setDumpEnabled,
  sweepDumpDirectory,
  writeDumpFile,
} from '../dump'
import { FALLBACK_CREDIT_PLACEHOLDER } from '../fallback-credit.ts'

const dumpDirs: string[] = []
const dumpLinks: string[] = []
const originalDumpMaxBytes = process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_MAX_BYTES
const originalDumpDir = process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR

function dumpArtifactName(
  id: number,
  kind: 'body' | 'meta' | 'relay' | 'request' | 'response' = 'body',
) {
  return `2026-07-17T12-00-00-000Z-${String(id).padStart(6, '0')}-session-direct.${kind}.json`
}

afterEach(async () => {
  resetDumpState()
  if (originalDumpMaxBytes === undefined) {
    delete process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_MAX_BYTES
  } else {
    process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_MAX_BYTES = originalDumpMaxBytes
  }
  if (originalDumpDir === undefined) {
    delete process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
  } else {
    process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = originalDumpDir
  }
  await Promise.all(
    dumpLinks.splice(0).map((path) => unlink(path).catch(() => {})),
  )
  await Promise.all(
    dumpDirs
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  )
})

test('request dumps return response handles only when enabled', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir

  expect(
    await dumpDirectRequest({
      affinity: 'ses-a',
      bodyText: '{}',
      route: 'oauth',
    }),
  ).toBeNull()
  setDumpEnabled(true)
  const direct = await dumpDirectRequest({
    affinity: 'ses-a',
    bodyText: '{}',
    route: 'oauth',
  })
  const relay = await dumpRelayRequest({
    affinity: 'ses-b',
    transport: 'http',
    protocol: 1,
    mode: 'full_sync',
    bodyText: '{}',
    payload: {},
    relayBytes: 2,
  })
  expect(direct?.responsePath).toMatch(/\.response\.json$/)
  expect(relay?.responsePath).toMatch(/\.response\.json$/)
  expect(await lstat(direct!.responsePath).catch(() => null)).toBeNull()
})

test.skipIf(process.platform === 'win32')(
  'default dumps land in the private data folder, are pruned there, and have mode 0600',
  async () => {
    const base = await mkdtemp(join(tmpdir(), 'private-dumps-'))
    dumpDirs.push(base)
    const originalTmp = process.env.TMPDIR
    const originalData = process.env.XDG_DATA_HOME
    const data = join(base, 'data')
    process.env.TMPDIR = base
    process.env.XDG_DATA_HOME = data
    delete process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
    setDumpEnabled(true)
    try {
      const dumpDir = join(data, 'cortexkit', 'anthropic-auth', 'dumps')
      const oldDir = join(base, 'opencode-anthropic-auth-dumps')
      const oldDump = join(oldDir, dumpArtifactName(1))
      await mkdir(oldDir)
      await writeFile(oldDump, 'untouched')
      expect(getDumpDirectory()).toBe(dumpDir)
      const dump = () =>
        dumpDirectRequest({
          affinity: 'ses-private',
          bodyText: '{}',
          route: 'oauth',
        })
      const handle = await dump()
      expect(handle).not.toBeNull()
      expect((await lstat(dumpDir)).mode & 0o777).toBe(0o700)
      await dumpResponseArtifact(handle, { status: 200, message: {} })
      const entries = await readdir(dumpDir)
      expect(entries.length).toBeGreaterThanOrEqual(3)
      for (const name of entries)
        expect((await lstat(join(dumpDir, name))).mode & 0o777).toBe(0o600)
      await sweepDumpDirectory({
        maxBytes: 1,
        minAgeMs: 0,
        now: Date.now() + 1_000,
      })
      expect(await readdir(dumpDir)).toEqual([])
      expect(await readFile(oldDump, 'utf8')).toBe('untouched')
      await chmod(dumpDir, 0o755)
      expect(await dump()).not.toBeNull()
      expect((await lstat(dumpDir)).mode & 0o777).toBe(0o755)

      await rm(dumpDir, { recursive: true })
      const target = join(base, 'target')
      await mkdir(target)
      await symlink(target, dumpDir, 'dir')
      expect(await dump()).toBeNull()
      await dumpResponseArtifact(handle, { status: 200, message: {} })
      expect(await readdir(target)).toEqual([])
    } finally {
      if (originalTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = originalTmp
      if (originalData === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = originalData
    }
  },
)

for (const mode of [0o775, 0o755]) {
  test.skipIf(process.platform === 'win32')(
    `default dumps write without changing a CortexKit parent at ${mode.toString(8)}`,
    async () => {
      const data = await mkdtemp(join(tmpdir(), 'shared-parent-dumps-'))
      dumpDirs.push(data)
      const shared = join(data, 'cortexkit')
      await mkdir(shared)
      await chmod(shared, mode)
      const oldData = process.env.XDG_DATA_HOME
      process.env.XDG_DATA_HOME = data
      delete process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
      setDumpEnabled(true)
      try {
        const handle = await dumpDirectRequest({
          affinity: 'ses-shared-parent',
          bodyText: '{}',
          route: 'oauth',
        })
        expect(handle).not.toBeNull()
        const dumpDir = join(shared, 'anthropic-auth', 'dumps')
        const bodyName = basename(handle!.responsePath).replace(
          /\.response\.json$/,
          '.body.json',
        )
        expect(await readFile(join(dumpDir, bodyName), 'utf8')).toBe('{}')
        expect((await lstat(shared)).mode & 0o777).toBe(mode)
      } finally {
        if (oldData === undefined) delete process.env.XDG_DATA_HOME
        else process.env.XDG_DATA_HOME = oldData
      }
    },
  )
}

test('credited request dumps replace the token in bytes, relay envelopes, and failure text', async () => {
  const dumpDir = await mkdtemp(join(tmpdir(), 'credited-request-dump-'))
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const sentinel = 'sentinel_dump_credit_42fca7'
  const bodyText = JSON.stringify({
    fallback_credit_token: sentinel,
    messages: ['private content stays in opt-in dumps'],
  })
  const direct = await dumpDirectRequest({
    bodyText,
    error: `rejected: ${sentinel}`,
  })
  const relay = await dumpRelayRequest({
    affinity: 'session',
    transport: 'http',
    protocol: 1,
    mode: 'full_sync',
    bodyText,
    payload: { body: bodyText },
    relayBytes: bodyText.length,
  })
  expect(direct).not.toBeNull()
  expect(relay).not.toBeNull()
  const all = (
    await Promise.all(
      (
        await readdir(dumpDir)
      ).map((file) => readFile(join(dumpDir, file), 'utf8')),
    )
  ).join('\n')
  expect(all).not.toContain(sentinel)
  expect(all).toContain(`rejected: ${FALLBACK_CREDIT_PLACEHOLDER}`)
  expect(all).toContain(
    `"fallback_credit_token":"${FALLBACK_CREDIT_PLACEHOLDER}"`,
  )
  expect(all).toContain('private content stays in opt-in dumps')
})

test('a credited direct retry masks the token in every request artifact', async () => {
  const dumpDir = await mkdtemp(join(tmpdir(), 'credited-direct-retry-'))
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const credit = 'fixture_direct_retry_credit_0113'
  const model = 'claude-sonnet-4-6'
  const handle = await dumpDirectRequest({
    affinity: 'session',
    route: 'oauth',
    status: 400,
    bodyText: JSON.stringify({
      model,
      max_tokens: 512,
      stream: true,
      messages: [
        { role: 'user', content: 'Continue the story.' },
        { role: 'assistant', content: [{ type: 'text', text: 'Once upon' }] },
      ],
      thread: { type: 'create' },
      fallback_credit_token: credit,
    }),
    error: `Retry rejected: ${credit}`,
    url: 'https://api.anthropic.com/v1/messages',
    method: 'POST',
    headers: { 'x-fixture-credit-echo': credit },
  })
  if (!handle) throw new Error('Expected direct retry dump')
  const files = (await readdir(dumpDir)).sort()
  const prefix = basename(handle.responsePath, '.response.json')
  expect(files).toEqual(
    ['body', 'meta', 'request'].map((kind) => `${prefix}.${kind}.json`),
  )
  const artifact = (kind: string) =>
    readFile(join(dumpDir, `${prefix}.${kind}.json`), 'utf8')
  const [body, meta, request] = await Promise.all([
    artifact('body'),
    artifact('meta'),
    artifact('request'),
  ])
  for (const artifact of [body, meta, request])
    expect(artifact).not.toContain(credit)
  expect(JSON.parse(body)).toMatchObject({
    model,
    fallback_credit_token: FALLBACK_CREDIT_PLACEHOLDER,
  })
  expect(JSON.parse(meta).error).toBe(
    `Retry rejected: ${FALLBACK_CREDIT_PLACEHOLDER}`,
  )
  expect(JSON.parse(request).headers['x-fixture-credit-echo']).toBe(
    FALLBACK_CREDIT_PLACEHOLDER,
  )
})

test('seeds a direct-request diff from the latest same-session dump after restart', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)

  const previousBody = '{"value":"old-tail"}'
  const currentBody = '{"value":"new-tail"}'
  await dumpDirectRequest({
    affinity: 'ses-restart',
    bodyText: previousBody,
    route: 'main',
  })
  await Bun.sleep(2)
  await dumpDirectRequest({
    // This deliberately shares the target session's filename prefix. It must
    // not be mistaken for a tagged dump belonging to ses-restart.
    affinity: 'ses-restart-prewarm-cachekeep',
    bodyText: '{"value":"unrelated"}',
    route: 'main',
  })

  // resetDumpState clears the in-memory baseline and counter, matching a fresh
  // process while leaving the configured dump directory intact.
  resetDumpState()
  setDumpEnabled(true)
  await Bun.sleep(2)
  await dumpDirectRequest({
    affinity: 'ses-restart',
    bodyText: currentBody,
    route: 'fallback',
  })

  const metadataFiles = (await readdir(dumpDir))
    .filter(
      (name) =>
        name.includes('-ses-restart-direct-') && name.endsWith('.meta.json'),
    )
    .sort()
  expect(metadataFiles).toHaveLength(2)
  const latest = JSON.parse(
    await readFile(join(dumpDir, metadataFiles.at(-1)!), 'utf8'),
  )
  expect(latest.diff).toEqual({
    changed: true,
    firstByte: 10,
    lastPreviousByte: 12,
    lastCurrentByte: 12,
    changedPreviousBytes: 3,
    changedCurrentBytes: 3,
    previousBytes: previousBody.length,
    currentBytes: currentBody.length,
  })
})

test('a swept direct dump stops being the session diff baseline', async () => {
  const dumpDir = await mkdtemp(join(tmpdir(), 'swept-dump-diff-'))
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const write = (value: string) =>
    dumpDirectRequest({
      affinity: 'ses-swept',
      bodyText: JSON.stringify({ value }),
    })
  await write('older still on disk')
  const previous = await write('most recent')
  await unlink(previous!.responsePath.replace('.response.json', '.body.json'))

  const current = await write('current')
  const metadata = current!.responsePath.replace('.response.json', '.meta.json')
  expect(JSON.parse(await readFile(metadata, 'utf8')).diff).toBeNull()
})

test('a late detached request dump does not replace the resend diff baseline', async () => {
  const dumpDir = await mkdtemp(join(tmpdir(), 'thread-dump-diff-'))
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const rename = fs.rename
  let hold = true
  const spy = spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (hold && typeof to === 'string' && to.endsWith('.body.json')) {
      hold = false
      entered.resolve()
      await release.promise
    }
    await rename(from, to)
  })
  const detachedInput = {
    affinity: 'ses-thread-recovery-diff',
    status: 404,
    bodyText: '{"value":"rejected delta"}',
    diffBaseline: false as const,
  }
  const detached = dumpDirectRequest(detachedInput)
  const resend = {
    affinity: 'ses-thread-recovery-diff',
    bodyText: '{"value":"resend history retained"}',
  }
  try {
    await Promise.race([
      entered.promise,
      detached.then(() => {
        throw new Error('Detached dump did not reach the publication gate')
      }),
    ])
    expect(await dumpDirectRequest({ ...resend, status: 200 })).not.toBeNull()
    release.resolve()
    expect(await detached).not.toBeNull()

    const next = await dumpDirectRequest(resend)
    if (!next) throw new Error('Expected a dump of the next request')
    const metaPath = next.responsePath.replace(
      /\.response\.json$/,
      '.meta.json',
    )
    const { diff } = JSON.parse(await readFile(metaPath, 'utf8'))
    expect(diff).toMatchObject({
      changed: false,
      previousBytes: resend.bodyText.length,
    })
  } finally {
    release.resolve()
    await detached
    spy.mockRestore()
  }
})

test('a detached request dump cannot seed the diff baseline after restart', async () => {
  const dumpDir = await mkdtemp(join(tmpdir(), 'thread-dump-restart-diff-'))
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const detached = {
    affinity: 'ses-thread-restart-diff',
    status: 404,
    bodyText: '{"value":"rejected delta"}',
    diffBaseline: false as const,
  }
  expect(await dumpDirectRequest(detached)).not.toBeNull()
  resetDumpState()
  setDumpEnabled(true)

  const next = await dumpDirectRequest({
    affinity: detached.affinity,
    route: 'main',
    bodyText: '{"value":"next request"}',
  })
  if (!next) throw new Error('Expected a dump of the next request')
  const metaPath = next.responsePath.replace(/\.response\.json$/, '.meta.json')
  expect(JSON.parse(await readFile(metaPath, 'utf8')).diff).toBeNull()
})

test('a rejected response sidecar is not written after cancellation', async () => {
  const dumpDir = await mkdtemp(join(tmpdir(), 'thread-dump-sidecar-abort-'))
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const controller = new AbortController()
  const handle = await dumpDirectRequest({
    affinity: 'ses-thread-sidecar-abort',
    status: 400,
    bodyText: '{"thread":{"type":"create"}}',
    diffBaseline: false,
    signals: [controller.signal],
  })
  expect(handle).not.toBeNull()
  const requestFiles = (await readdir(dumpDir)).sort()
  expect(requestFiles).toHaveLength(3)

  controller.abort()
  await dumpResponseArtifact(handle, {
    status: 400,
    message: null,
    complete: false,
  })
  expect((await readdir(dumpDir)).sort()).toEqual(requestFiles)
})

test('recognizes a tagged prewarm as the latest same-session restart baseline', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)

  const previousBody = '{"value":"prewarm-old"}'
  const currentBody = '{"value":"request-new"}'
  await dumpDirectRequest({
    affinity: 'ses-tagged-restart',
    bodyText: previousBody,
    tag: 'cachekeep',
  })

  resetDumpState()
  setDumpEnabled(true)
  await Bun.sleep(2)
  await dumpDirectRequest({
    affinity: 'ses-tagged-restart',
    bodyText: currentBody,
  })

  const metadataFile = (await readdir(dumpDir))
    .filter(
      (name) =>
        name.includes('-ses-tagged-restart-direct') &&
        name.endsWith('.meta.json'),
    )
    .sort()
    .at(-1)
  const latest = JSON.parse(
    await readFile(join(dumpDir, metadataFile!), 'utf8'),
  )
  expect(latest.diff).toMatchObject({
    changed: true,
    previousBytes: previousBody.length,
    currentBytes: currentBody.length,
  })
})

test('seeds a relay-request diff from the latest same-session dump after restart', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)

  const previousBody = '{"value":"relay-old"}'
  const currentBody = '{"value":"relay-new"}'
  await dumpRelayRequest({
    affinity: 'ses-relay-restart',
    transport: 'websocket',
    protocol: 2,
    mode: 'full_sync',
    bodyText: previousBody,
    payload: {},
    relayBytes: previousBody.length,
  })

  resetDumpState()
  setDumpEnabled(true)
  await Bun.sleep(2)
  await dumpRelayRequest({
    affinity: 'ses-relay-restart',
    transport: 'http',
    protocol: 1,
    mode: 'full_sync',
    bodyText: currentBody,
    payload: {},
    relayBytes: currentBody.length,
  })

  const metadataFiles = (await readdir(dumpDir))
    .filter(
      (name) =>
        name.includes('-ses-relay-restart-') && name.endsWith('.meta.json'),
    )
    .sort()
  expect(metadataFiles).toHaveLength(2)
  const latest = JSON.parse(
    await readFile(join(dumpDir, metadataFiles.at(-1)!), 'utf8'),
  )
  expect(latest.diff).toMatchObject({
    changed: true,
    firstByte: 16,
    previousBytes: previousBody.length,
    currentBytes: currentBody.length,
  })
})

test('sweeps tagged dumps with a maximum-length affinity segment', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)

  await dumpDirectRequest({
    affinity: 'a'.repeat(80),
    bodyText: '{"messages":[]}',
    tag: 'cachekeep',
  })

  expect(await readdir(dumpDir)).not.toEqual([])
  const result = await sweepDumpDirectory({
    dumpDir,
    maxBytes: 1,
    minAgeMs: 0,
    now: Date.now() + 1,
  })

  expect(result.removed).toBeGreaterThan(0)
  expect(await readdir(dumpDir)).toEqual([])
})

test('failed request dumps return no handle or orphan response artifact', async () => {
  if (process.getuid?.() === 0) return
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  await chmod(dumpDir, 0o500)
  try {
    process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
    setDumpEnabled(true)
    const handle = await dumpDirectRequest({
      affinity: 'ses-failure',
      bodyText: '{}',
    })
    expect(handle).toBeNull()
    expect(
      (await readdir(dumpDir)).some((name) => name.endsWith('.response.json')),
    ).toBe(false)
  } finally {
    await chmod(dumpDir, 0o700)
  }
})

test('response artifacts sanitize message fields and preserve diagnostics presence', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const handle = await dumpDirectRequest({ affinity: 'ses-a', bodyText: '{}' })
  expect(handle).not.toBeNull()
  await dumpResponseArtifact(handle, {
    status: 200,
    message: {
      id: 'msg_provider',
      model: 'claude-opus-4-7',
      usage: { input_tokens: 1 },
      diagnostics: null,
      content: [{ text: 'secret' }],
      reply_text_edges: [{ text: 'secret' }],
    },
    complete: true,
  })
  const artifact = JSON.parse(await readFile(handle!.responsePath, 'utf8'))
  expect(artifact).toEqual({
    status: 200,
    message_id: 'msg_provider',
    model: 'claude-opus-4-7',
    usage: { input_tokens: 1 },
    diagnostics: null,
    stream_complete: true,
  })
  expect(JSON.stringify(artifact)).not.toContain('secret')
})

test('streamed response artifacts count text edges across deltas without content', async () => {
  const dumpDir = await mkdtemp(join(tmpdir(), 'anthropic-dump-edges-'))
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const handle = await dumpDirectRequest({
    affinity: 'ses-edges',
    bodyText: '{}',
  })
  const observer = createDumpResponseObserver(handle, 200)
  const events = [
    { type: 'message_start', message: { id: 'msg_edges', content: [] } },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '\n' },
    },
    ...['\n', 'Hel', 'lo ', ''].map((text) => ({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    })),
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', name: 'Read', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: '{"text":"secret"}' },
    },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'content_block_start',
      index: 2,
      content_block: { type: 'text', text: '' },
    },
    ...['Wor', 'ld', '\n'].map((text) => ({
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'text_delta', text },
    })),
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    { type: 'message_stop' },
  ]
  for (const event of events) observer.observe(event)
  await observer.finish()
  const text = await readFile(handle!.responsePath, 'utf8')
  expect(JSON.parse(text).reply_text_edges).toEqual([
    { index: 0, leading: 2, trailing: 1, chars: 8 },
    { index: 2, leading: 0, trailing: 1, chars: 6 },
  ])
  for (const secret of ['Hello', 'World', 'secret'])
    expect(text).not.toContain(secret)
})

test('reply edge counts use trim whitespace and preserve empty and whitespace-only blocks', async () => {
  const dumpDir = await mkdtemp(join(tmpdir(), 'anthropic-dump-whitespace-'))
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const handle = await dumpDirectRequest({
    affinity: 'ses-whitespace',
    bodyText: '{}',
  })
  const observer = createDumpResponseObserver(handle, 200)
  observer.observe({
    type: 'message_start',
    message: { content: [{ type: 'text', text: '' }] },
  })
  observer.observe({
    type: 'content_block_start',
    index: 4,
    content_block: {
      type: 'text',
      text: '\t\v\f\r\n \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff',
    },
  })
  observer.observe({
    type: 'content_block_delta',
    index: 4,
    delta: { type: 'text_delta', text: '\n' },
  })
  observer.observe({
    type: 'content_block_start',
    index: 2,
    content_block: { type: 'text', text: '\ufeff\u200b \n' },
  })
  observer.observe({
    type: 'content_block_delta',
    index: 2,
    delta: { type: 'text_delta', text: 'X' },
  })
  observer.observe({
    type: 'content_block_delta',
    index: 2,
    delta: { type: 'text_delta', text: '\u3000' },
  })
  observer.observe({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
  })
  observer.observe({ type: 'message_stop' })
  await observer.finish()
  expect(
    JSON.parse(await readFile(handle!.responsePath, 'utf8')).reply_text_edges,
  ).toEqual([
    { index: 0, leading: 0, trailing: 0, chars: 0 },
    { index: 4, leading: 26, trailing: 26, chars: 26 },
    { index: 2, leading: 1, trailing: 1, chars: 6 },
  ])
})

test.each(['bare delta', 'read failure'])(
  'incomplete response artifacts omit reply edges after %s',
  async (scenario) => {
    const dumpDir = await mkdtemp(join(tmpdir(), 'anthropic-dump-incomplete-'))
    dumpDirs.push(dumpDir)
    process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
    setDumpEnabled(true)
    const handle = await dumpDirectRequest({
      affinity: 'ses-incomplete',
      bodyText: '{}',
    })
    const observer = createDumpResponseObserver(handle, 200)
    observer.observe({
      type: 'message_start',
      message: { id: 'msg_incomplete', content: [] },
    })
    observer.observe({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: 'secret ' },
    })
    observer.observe({
      type: 'message_delta',
      delta: scenario === 'bare delta' ? {} : { stop_reason: 'end_turn' },
    })
    if (scenario === 'read failure') observer.fail()
    observer.observe({ type: 'message_stop' })
    await observer.finish()
    const summary = JSON.parse(await readFile(handle!.responsePath, 'utf8'))
    expect(summary.stream_complete).toBe(false)
    expect(summary).not.toHaveProperty('reply_text_edges')
  },
)

test.each([200, 500])(
  'error response artifacts omit reply edges (HTTP %i)',
  async (status) => {
    const dumpDir = await mkdtemp(join(tmpdir(), 'anthropic-dump-error-'))
    dumpDirs.push(dumpDir)
    process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
    setDumpEnabled(true)
    const handle = await dumpDirectRequest({
      affinity: 'ses-error',
      bodyText: '{}',
    })
    const observer = createDumpResponseObserver(handle, status)
    observer.observe({ type: 'message_start', message: { content: [] } })
    observer.observe({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: 'secret ' },
    })
    if (status === 200)
      observer.observe({ type: 'error', error: { type: 'api_error' } })
    await observer.finish()
    const text = await readFile(handle!.responsePath, 'utf8')
    expect(JSON.parse(text)).not.toHaveProperty('reply_text_edges')
    expect(text).not.toContain('secret')
  },
)

test('response artifacts preserve opening usage while recording terminal usage and reason', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const handle = await dumpDirectRequest({
    affinity: 'ses-usage',
    bodyText: '{}',
  })
  expect(handle).not.toBeNull()

  const opening = {
    id: 'msg_provider_usage',
    model: 'claude-opus-4-7',
    usage: {
      input_tokens: 10,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 30,
      cache_creation: {
        ephemeral_5m_input_tokens: 4,
        ephemeral_1h_input_tokens: 16,
      },
      output_tokens: 3,
    },
    diagnostics: null,
  }
  await dumpResponseArtifact(handle, {
    status: 200,
    message: opening,
    complete: false,
  })
  await dumpResponseArtifact(handle, {
    status: 200,
    message: {
      ...opening,
      usage: { ...opening.usage, output_tokens: 1749 },
      stop_reason: 'end_turn',
    },
    complete: true,
  })

  expect(JSON.parse(await readFile(handle!.responsePath, 'utf8'))).toEqual({
    status: 200,
    message_id: 'msg_provider_usage',
    model: 'claude-opus-4-7',
    usage: {
      input_tokens: 10,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 30,
      cache_creation: {
        ephemeral_5m_input_tokens: 4,
        ephemeral_1h_input_tokens: 16,
      },
      output_tokens: 1749,
    },
    diagnostics: null,
    stop_reason: 'end_turn',
    stream_complete: true,
  })
})

test('response artifacts mark a stream incomplete when no terminal frame arrives', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const handle = await dumpDirectRequest({
    affinity: 'ses-incomplete',
    bodyText: '{}',
  })
  expect(handle).not.toBeNull()

  await dumpResponseArtifact(handle, {
    status: 200,
    message: {
      id: 'msg_provider_incomplete',
      usage: { input_tokens: 10, output_tokens: 3 },
    },
    complete: false,
  })

  expect(
    JSON.parse(await readFile(handle!.responsePath, 'utf8')),
  ).toMatchObject({
    status: 200,
    message_id: 'msg_provider_incomplete',
    usage: { input_tokens: 10, output_tokens: 3 },
    stream_complete: false,
  })
  expect(
    JSON.parse(await readFile(handle!.responsePath, 'utf8')).stop_reason,
  ).toBeUndefined()
})

test('tagged prewarm dumps include the tag in filenames and metadata', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const handle = await dumpDirectRequest({
    affinity: 'ses-a',
    bodyText: '{}',
    tag: 'cachekeep',
  })
  expect(handle?.tag).toBe('cachekeep')
  expect(handle?.responsePath).toContain('-prewarm-cachekeep-')
  const files = await readdir(dumpDir)
  const metadata = JSON.parse(
    await readFile(
      join(dumpDir, files.find((name) => name.endsWith('.meta.json'))!),
      'utf8',
    ),
  )
  expect(metadata.tag).toBe('cachekeep')
})

test('start dumps use the distinct start filename segment', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const handle = await dumpDirectRequest({
    affinity: 'ses-start',
    bodyText: '{}',
    tag: 'start',
  })
  expect(handle?.tag).toBe('start')
  expect(handle?.responsePath).toMatch(/-start-direct\.response\.json$/)
  expect(handle?.responsePath).not.toContain('-prewarm-start')
  const files = await readdir(dumpDir)
  const metadata = JSON.parse(
    await readFile(
      join(dumpDir, files.find((name) => name.endsWith('.meta.json'))!),
      'utf8',
    ),
  )
  expect(metadata.tag).toBe('start')
})

test('dump sweep recognizes response artifacts', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  const response = join(dumpDir, dumpArtifactName(1, 'response'))
  await writeFile(response, '12345678')
  await utimes(response, new Date(1_000), new Date(1_000))
  expect(await sweepDumpDirectory({ dumpDir, maxBytes: 1 })).toEqual({
    removed: 1,
    freedBytes: 8,
  })
})

test('dump sweep deletes oldest files until the directory is under its cap', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  const oldFile = join(dumpDir, dumpArtifactName(1))
  const middleFile = join(dumpDir, dumpArtifactName(2, 'meta'))
  const newestFile = join(dumpDir, dumpArtifactName(3, 'request'))
  await mkdir(dumpDir, { recursive: true })
  await Promise.all([
    writeFile(oldFile, '12345678'),
    writeFile(middleFile, '12345678'),
    writeFile(newestFile, '12345678'),
  ])
  await utimes(oldFile, new Date(1_000), new Date(1_000))
  await utimes(middleFile, new Date(2_000), new Date(2_000))
  await utimes(newestFile, new Date(3_000), new Date(3_000))

  const result = await sweepDumpDirectory({
    dumpDir,
    maxBytes: 12,
    protectedPaths: [newestFile],
  })

  expect(result).toEqual({ removed: 2, freedBytes: 16 })
  expect(await readdir(dumpDir)).toEqual([dumpArtifactName(3, 'request')])
})

test('evicts complete dump artifact groups instead of orphaning request pairs', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  const oldBody = join(dumpDir, dumpArtifactName(1, 'body'))
  const oldMeta = join(dumpDir, dumpArtifactName(1, 'meta'))
  const newBody = join(dumpDir, dumpArtifactName(2, 'body'))
  const newMeta = join(dumpDir, dumpArtifactName(2, 'meta'))
  await Promise.all(
    [oldBody, oldMeta, newBody, newMeta].map((path) =>
      writeFile(path, '12345678'),
    ),
  )
  await Promise.all([
    utimes(oldBody, new Date(1_000), new Date(1_000)),
    utimes(oldMeta, new Date(2_000), new Date(2_000)),
    utimes(newBody, new Date(3_000), new Date(3_000)),
    utimes(newMeta, new Date(4_000), new Date(4_000)),
  ])

  // Removing one file would satisfy this cap but leave an unusable orphan. The
  // sweep must evict both artifacts belonging to the oldest request instead.
  expect(await sweepDumpDirectory({ dumpDir, maxBytes: 24 })).toEqual({
    removed: 2,
    freedBytes: 16,
  })
  expect((await readdir(dumpDir)).sort()).toEqual(
    [dumpArtifactName(2, 'body'), dumpArtifactName(2, 'meta')].sort(),
  )
})

test('sweeps artifacts whose request counter has grown to seven digits', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  const artifact = join(
    dumpDir,
    '2026-07-17T12-00-00-000Z-1000000-session-direct.body.json',
  )
  await writeFile(artifact, '12345678')
  await utimes(artifact, new Date(1_000), new Date(1_000))

  expect(await sweepDumpDirectory({ dumpDir, maxBytes: 1 })).toEqual({
    removed: 1,
    freedBytes: 8,
  })
  expect(await readdir(dumpDir)).toEqual([])
})

describe('dump sweep safety guard', () => {
  test('refuses a configured symlinked dump directory without deleting target files', async () => {
    const targetDir = await mkdtemp(join(tmpdir(), 'target-dir-secret-'))
    dumpDirs.push(targetDir)
    const secretFile = join(targetDir, 'secret.txt')
    await writeFile(secretFile, 'do not delete me')
    const dumpDir = join(
      tmpdir(),
      `opencode-anthropic-auth-dumps-link-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    )
    dumpLinks.push(dumpDir)
    await symlink(targetDir, dumpDir)
    process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir

    expect(await sweepDumpDirectory({ maxBytes: 1 })).toEqual({
      removed: 0,
      freedBytes: 0,
    })
    expect(await readdir(targetDir)).toEqual(['secret.txt'])
  })

  test('refuses a directory that is not configured for dumps', async () => {
    const dumpDir = await mkdtemp(join(tmpdir(), 'unrelated-dumps-test-'))
    dumpDirs.push(dumpDir)
    await writeFile(join(dumpDir, 'old.json'), '12345678')
    delete process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR

    expect(await sweepDumpDirectory({ dumpDir, maxBytes: 1 })).toEqual({
      removed: 0,
      freedBytes: 0,
    })
    expect(await readdir(dumpDir)).toEqual(['old.json'])
  })
})

test('enforces the cap in a configured custom dump directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'custom-dump-root-'))
  dumpDirs.push(root)
  const dumpDir = join(root, 'dumps')
  await mkdir(dumpDir)
  const oldDump = join(dumpDir, dumpArtifactName(1))
  const newDump = join(dumpDir, dumpArtifactName(2, 'meta'))
  const unrelatedFile = join(dumpDir, 'system.log')
  await Promise.all([
    writeFile(oldDump, '12345678'),
    writeFile(newDump, '12345678'),
    writeFile(unrelatedFile, 'unrelated file must survive'),
  ])
  await utimes(oldDump, new Date(1_000), new Date(1_000))
  await utimes(newDump, new Date(2_000), new Date(2_000))
  await utimes(unrelatedFile, new Date(500), new Date(500))
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir

  expect(await sweepDumpDirectory({ maxBytes: 8 })).toEqual({
    removed: 1,
    freedBytes: 8,
  })
  expect((await readdir(dumpDir)).sort()).toEqual(
    [dumpArtifactName(2, 'meta'), 'system.log'].sort(),
  )
})

test('disables dump sweeping when the configured cap is zero', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  const oldFile = join(dumpDir, dumpArtifactName(1))
  await writeFile(oldFile, '12345678')
  await utimes(oldFile, new Date(1_000), new Date(1_000))
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_MAX_BYTES = '0'

  expect(await sweepDumpDirectory({ dumpDir })).toEqual({
    removed: 0,
    freedBytes: 0,
  })
  expect(await readdir(dumpDir)).toEqual([dumpArtifactName(1)])
})

test('preserves files younger than the sweep newness floor', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  const recentFile = join(dumpDir, dumpArtifactName(1))
  const now = new Date('2026-07-17T12:00:00.000Z')
  await writeFile(recentFile, '12345678')
  await utimes(recentFile, now, now)

  expect(
    await sweepDumpDirectory({
      dumpDir,
      maxBytes: 1,
      now: now.getTime(),
    }),
  ).toEqual({ removed: 0, freedBytes: 0 })
  expect(await readdir(dumpDir)).toEqual([dumpArtifactName(1)])
})

test('preserves fresh partials and reclaims stale partials even under the cap', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  const now = new Date('2026-07-17T12:00:00.000Z')
  const freshPartial = join(dumpDir, `${dumpArtifactName(1)}.partial`)
  const stalePartial = join(
    dumpDir,
    `${dumpArtifactName(2)}.0123456789abcdef01234567.partial`,
  )
  await Promise.all([
    writeFile(freshPartial, '12345678'),
    writeFile(stalePartial, '12345678'),
  ])
  await utimes(freshPartial, now, now)
  await utimes(
    stalePartial,
    new Date(now.getTime() - 11 * 60 * 1000),
    new Date(now.getTime() - 11 * 60 * 1000),
  )

  expect(
    await sweepDumpDirectory({
      dumpDir,
      maxBytes: 100,
      now: now.getTime(),
    }),
  ).toEqual({
    removed: 1,
    freedBytes: 8,
  })
  expect(await readdir(dumpDir)).toEqual([`${dumpArtifactName(1)}.partial`])
})

test('does not follow a pre-planted predictable partial symlink', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  const targetDir = await mkdtemp(join(tmpdir(), 'dump-partial-target-'))
  dumpDirs.push(dumpDir, targetDir)
  const targetFile = join(targetDir, 'target.txt')
  const finalFile = join(dumpDir, dumpArtifactName(1))
  await writeFile(targetFile, 'do not overwrite')
  await symlink(targetFile, `${finalFile}.partial`)

  await writeDumpFile(finalFile, 'safe dump content')

  expect(await readFile(targetFile, 'utf8')).toBe('do not overwrite')
  expect(await readFile(finalFile, 'utf8')).toBe('safe dump content')
  expect((await lstat(finalFile)).isSymbolicLink()).toBe(false)
})

test('continuation dumps mark the thread and retain only the sent delta', async () => {
  const dumpDir = await mkdtemp(
    join(tmpdir(), 'opencode-anthropic-auth-dumps-test-'),
  )
  dumpDirs.push(dumpDir)
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dumpDir
  setDumpEnabled(true)
  const thread = { type: 'continue', previous_message_id: 'msg_anchor' }
  const body = {
    model: 'claude-opus-5-5',
    thread,
    messages: [{ role: 'user', content: 'new prompt' }],
  }
  await dumpDirectRequest({
    affinity: 'ses-thread',
    bodyText: JSON.stringify(body),
  })
  const files = await readdir(dumpDir)
  const metaPath = files.find((name) => name.endsWith('.meta.json'))
  const bodyPath = files.find((name) => name.endsWith('.body.json'))
  expect(metaPath).toBeDefined()
  expect(bodyPath).toBeDefined()
  const metadata = JSON.parse(
    await readFile(join(dumpDir, metaPath ?? ''), 'utf8'),
  )
  expect(metadata.thread).toEqual(thread)
  expect(metadata.body.messagesCount).toBe(1)
  expect(
    JSON.parse(await readFile(join(dumpDir, bodyPath ?? ''), 'utf8')),
  ).toEqual(body)
})
