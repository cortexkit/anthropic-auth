import { expect, spyOn, test } from 'bun:test'
import * as syncFs from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as core from '@cortexkit/anthropic-auth-core'
import {
  installOpenCode2Auth,
  type OpenCode2HookContext,
} from '@cortexkit/common-auth/opencode2'
import type { SessionHooks } from '@opencode/plugin/promise/session'
import { settingsTestPaths } from '../../../core/src/tests/settings-record-paths-fixture.ts'
import {
  createNativeAnthropicAdapter,
  type NativeAnthropicSource,
} from '../v2/adapter'

type Origin = 'direct' | 'upstream' | 'relay' | 'relay-malformed-receipt'

const upstream = 'https://api.anthropic.com/v1/messages'
const initialMessages = [{ role: 'user', content: 'first' }]

function reply(id: string) {
  return new Response(
    [
      {
        type: 'message_start',
        message: { id, content: [{ type: 'text', text: 'answer' }] },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ]
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(''),
    {
      headers: {
        'content-type': 'text/event-stream',
        'request-id': `req_${id}`,
      },
    },
  )
}

function rejection(
  status: number,
  code: string,
  requestId: string | null = `req_dump_${status}`,
) {
  return new Response(
    JSON.stringify({
      type: 'error',
      error: {
        type: status === 404 ? 'not_found_error' : 'invalid_request_error',
        details: { error_code: code },
      },
    }),
    {
      status,
      headers: {
        'content-type': 'application/json',
        ...(requestId === null ? {} : { 'request-id': requestId }),
      },
    },
  )
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const dumpDeadline = Symbol('dump deadline')

async function withinDumpDeadline<T>(operation: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<typeof dumpDeadline>((resolve) => {
        timer = setTimeout(() => resolve(dumpDeadline), 1_000)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function recoveryFixture(origin: Origin, isDumpEnabled = () => true) {
  const previousDir = process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
  const dir = await fs.mkdtemp(join(tmpdir(), 'oc2-recovery-dump-'))
  process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = dir
  const account = crypto.randomUUID()
  const source: NativeAnthropicSource<never, 'fixture'> = {
    chooseAccount: () => 'main',
    authorizeAccount: () => ({
      route: 'oauth',
      accessToken: 'synthetic-access-token',
      credentialId: 'synthetic-credential-row',
      identity: {
        deviceId: 'd'.repeat(64),
        accountUuid: account as never,
        sessionId: account as never,
      },
      provenance: 'fixture',
      ...(origin === 'direct'
        ? {}
        : {
            dispatch: {
              kind: 'http-relay',
              url: 'https://relay.example.test/v1/relay',
              token: 'synthetic-relay-token',
            },
          }),
    }),
    requestOptions: () => ({}),
    isDumpEnabled,
  }
  const bodies: Record<string, unknown>[] = []
  const wireBody = async (request: {
    arrayBuffer(): Promise<ArrayBuffer>
    json(): Promise<unknown>
    headers: Pick<Headers, 'get'>
  }) => {
    let body: unknown
    if (origin !== 'direct') {
      const envelope: unknown = await request.json()
      if (!isJsonObject(envelope) || typeof envelope.body !== 'string')
        throw new Error('Expected a relay envelope with a JSON body')
      body = JSON.parse(envelope.body)
    } else if (request.headers.get('content-encoding') === 'gzip') {
      body = JSON.parse(
        new TextDecoder().decode(Bun.gunzipSync(await request.arrayBuffer())),
      )
    } else {
      body = await request.json()
    }
    if (!isJsonObject(body)) throw new Error('Expected a JSON request object')
    return body
  }
  const native = createNativeAnthropicAdapter({
    source,
    fetch: Object.assign(
      async (url: string | URL | Request, init?: RequestInit) => {
        const request =
          url instanceof Request
            ? new Request(url, init)
            : new Request(url.toString(), init)
        bodies.push(await wireBody(request))
        if (bodies.length === 2)
          return rejection(
            400,
            'thread_unsupported_request',
            origin === 'relay'
              ? null
              : origin === 'relay-malformed-receipt'
                ? 'relay-local-400'
                : undefined,
          )
        return reply('msg_dump_stateless')
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  })
  type Handlers = {
    [K in keyof SessionHooks]?: (draft: SessionHooks[K]) => void | Promise<void>
  }
  const handlers: Handlers = {}
  const hook: OpenCode2HookContext['session']['hook'] = async (
    name,
    callback,
  ) => {
    handlers[name] = callback as Handlers[typeof name]
    return {
      dispose: async () => {
        delete handlers[name]
      },
    }
  }
  const installation = await installOpenCode2Auth(
    { session: { hook } },
    native.adapter,
  )
  const run = async <K extends keyof SessionHooks>(
    name: K,
    draft: SessionHooks[K],
  ) => {
    const handler = handlers[name]
    if (!handler) throw new Error(`Missing installed hook: ${name}`)
    await handler(draft)
  }
  const identity = {
    sessionID:
      `ses_dump_${account}` as SessionHooks['model.request']['sessionID'],
    agent: 'build' as SessionHooks['model.request']['agent'],
    model: {
      providerID: 'anthropic',
      id: 'claude-sonnet-5',
    } as SessionHooks['model.request']['model'],
    kind: 'primary' as const,
  }
  const send = async (continuation: boolean, signal?: AbortSignal) => {
    const model = { ...identity, headers: {} }
    await run('model.request', model)
    const headers = new Headers(model.headers)
    headers.set('content-type', 'application/json')
    const http = {
      ...identity,
      request: new Request(upstream, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          model: identity.model.id,
          max_tokens: 32,
          stream: true,
          messages: continuation
            ? [
                ...initialMessages,
                { role: 'assistant', content: 'answer' },
                { role: 'user', content: 'next' },
              ]
            : initialMessages,
        }),
      }),
    }
    await run('http.request', http)
    if (continuation) bodies.push(await wireBody(http.request.clone()))
    const response = {
      ...http,
      response: continuation
        ? rejection(404, 'thread_not_found')
        : reply('msg_dump_anchor'),
    }
    await run('http.response', response)
    const text = await response.response.text()
    return { status: response.response.status, text }
  }
  return {
    dir,
    bodies,
    send,
    dispose: native.dispose,
    async close() {
      await installation.dispose()
      native.dispose()
      core.resetDumpState()
      if (previousDir === undefined)
        delete process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR
      else process.env.OPENCODE_ANTHROPIC_AUTH_DUMP_DIR = previousDir
      await fs.rm(dir, { recursive: true, force: true })
    },
  }
}

async function writtenRequests(dir: string, excluded = new Set<string>()) {
  const files = await fs.readdir(dir)
  const dumps = await Promise.all(
    files
      .filter((name) => name.endsWith('.meta.json') && !excluded.has(name))
      .map(async (file) => {
        const meta: { status: number; files: { body: string } } = JSON.parse(
          await fs.readFile(join(dir, file), 'utf8'),
        )
        const body: unknown = JSON.parse(
          await fs.readFile(meta.files.body, 'utf8'),
        )
        return { status: meta.status, body }
      }),
  )
  return dumps.sort((a, b) => a.status - b.status)
}

function watchRequestDumps() {
  type Write = ReturnType<typeof core.dumpDirectRequest>
  const writes: { status: number | undefined; result: Write }[] = []
  const responseWrites: Promise<void>[] = []
  const direct = core.dumpDirectRequest
  const relay = core.dumpRelayRequest
  const response = core.dumpResponseArtifact
  const track = (status: number | undefined, result: Write) => {
    writes.push({ status, result })
    return result
  }
  const directSpy = spyOn(core, 'dumpDirectRequest').mockImplementation(
    (input) => track(input.status, direct(input)),
  )
  const relaySpy = spyOn(core, 'dumpRelayRequest').mockImplementation((input) =>
    track(input.status, relay(input)),
  )
  const responseSpy = spyOn(core, 'dumpResponseArtifact').mockImplementation(
    (handle, input) => {
      const result = response(handle, input)
      responseWrites.push(result)
      return result
    },
  )
  return {
    rejectedCreates: () => writes.filter(({ status }) => status === 400),
    async drain() {
      await Promise.all(writes.map(({ result }) => result))
      await Promise.all(responseWrites)
    },
    restore() {
      directSpy.mockRestore()
      relaySpy.mockRestore()
      responseSpy.mockRestore()
    },
  }
}

test('installed thread recovery writes no artifacts with dumping off', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'oc2-recovery-settings-'))
  try {
    const file = join(root, 'settings.jsonc')
    const { records } = await settingsTestPaths(file, { env: { HOME: root } })
    await fs.writeFile(file, JSON.stringify({ dump_enabled: true }), {
      mode: 0o600,
    })
    const settings = await core.openSettingsService({
      file,
      records,
      host: 'opencode',
      adopted: () => true,
    })
    if (!settings) throw new Error('Expected a settings service')
    try {
      const isDumpEnabled = () => settings.resolve('opencode').dump_enabled
      expect(isDumpEnabled()).toBe(true)
      await fs.writeFile(file, JSON.stringify({ dump_enabled: false }))
      const refreshed = await withinDumpDeadline(settings.refresh())
      expect(refreshed).not.toBe(dumpDeadline)
      expect(isDumpEnabled()).toBe(false)
      const fixture = await recoveryFixture('direct', isDumpEnabled)
      const observed = watchRequestDumps()
      try {
        const anchor = await withinDumpDeadline(fixture.send(false))
        expect(anchor).not.toBe(dumpDeadline)
        expect(anchor).toMatchObject({ status: 200 })
        const result = await withinDumpDeadline(fixture.send(true))
        expect(result).not.toBe(dumpDeadline)
        expect(result).toMatchObject({
          status: 200,
          text: expect.stringContaining('msg_dump_stateless'),
        })
        expect(fixture.bodies.map(({ thread }) => thread)).toEqual([
          { type: 'continue', previous_message_id: 'msg_dump_anchor' },
          { type: 'create' },
          undefined,
        ])
        expect(await withinDumpDeadline(observed.drain())).toBeUndefined()
        expect(await fs.readdir(fixture.dir)).toEqual([])
      } finally {
        observed.restore()
        await fixture.close()
      }
    } finally {
      await settings.dispose()
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test.each(['direct', 'upstream', 'relay', 'relay-malformed-receipt'] as const)(
  'installed thread recovery dumps the rejected create only for an upstream rejection (%s)',
  async (origin) => {
    const upstreamRejection = origin === 'direct' || origin === 'upstream'
    const fixture = await recoveryFixture(origin)
    const observed = watchRequestDumps()
    try {
      expect((await fixture.send(false)).status).toBe(200)
      await observed.drain()
      const anchorFiles = new Set(await fs.readdir(fixture.dir))
      const result = await fixture.send(true)
      expect(result.status).toBe(200)
      expect(result.text).toContain('msg_dump_stateless')
      expect(fixture.bodies.map(({ thread }) => thread)).toEqual([
        { type: 'continue', previous_message_id: 'msg_dump_anchor' },
        { type: 'create' },
        undefined,
      ])
      await observed.drain()
      expect(await writtenRequests(fixture.dir, anchorFiles)).toEqual([
        { status: 200, body: fixture.bodies[2] },
        ...(upstreamRejection
          ? [{ status: 400, body: fixture.bodies[1] }]
          : []),
        { status: 404, body: fixture.bodies[0] },
      ])
      if (upstreamRejection) {
        const [rejected] = observed.rejectedCreates()
        const handle = await rejected?.result
        if (!handle) throw new Error('Expected the rejected create dump')
        const metadataPath = handle.responsePath.replace(
          /\.response\.json$/,
          '.meta.json',
        )
        const metadata: unknown = JSON.parse(
          await fs.readFile(metadataPath, 'utf8'),
        )
        expect(metadata).toMatchObject({
          diffBaseline: false,
          diff: null,
        })
        const sidecar = await fs.readFile(handle.responsePath, 'utf8')
        expect(JSON.parse(sidecar)).toEqual({
          status: 400,
          stream_complete: false,
        })
        const suffix = origin === 'direct' ? 'request' : 'relay'
        const requestPath = handle.responsePath.replace(
          /\.response\.json$/,
          `.${suffix}.json`,
        )
        const request = await fs.readFile(requestPath, 'utf8')
        const stored: unknown = JSON.parse(request)
        const upstream =
          origin === 'upstream' && isJsonObject(stored)
            ? stored.upstream
            : stored
        expect(upstream).toMatchObject({
          headers: { authorization: '[redacted]' },
        })
        expect(request).not.toContain('synthetic-access-token')
        expect(request).not.toContain('synthetic-relay-token')
      }
      expect(await fs.readdir(fixture.dir)).toEqual(
        expect.arrayContaining([...anchorFiles]),
      )
    } finally {
      await observed.drain()
      observed.restore()
      await fixture.close()
    }
  },
)

test.each([
  ['abort', 'upstream'],
  ['dispose', 'upstream'],
  ['abort', 'direct'],
] as const)(
  'installed thread recovery resends before publishing the rejected dump and cancels it after %s (%s)',
  async (end, origin) => {
    const fixture = await recoveryFixture(origin)
    const observed = watchRequestDumps()
    const entered = Promise.withResolvers<string>()
    const release = Promise.withResolvers<void>()
    const controller = new AbortController()
    let send: ReturnType<typeof fixture.send> | undefined
    const writeFile = fs.writeFile
    const spy = spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await writeFile(...args)
      const [path, contents] = args
      if (
        typeof path === 'string' &&
        path.includes('.meta.json.') &&
        typeof contents === 'string' &&
        JSON.parse(contents).status === 400
      ) {
        entered.resolve(path.slice(0, path.lastIndexOf('.meta.json.')))
        await release.promise
      }
    })
    try {
      const anchor = await withinDumpDeadline(fixture.send(false))
      expect(anchor).not.toBe(dumpDeadline)
      expect(anchor).toMatchObject({ status: 200 })
      expect(await withinDumpDeadline(observed.drain())).toBeUndefined()
      const anchorFiles = new Set(await fs.readdir(fixture.dir))
      send = fixture.send(true, controller.signal)
      void send.catch(() => {})
      const enteredPath = await withinDumpDeadline(entered.promise)
      expect(enteredPath).not.toBe(dumpDeadline)
      const prefix = String(enteredPath)
      const result = await withinDumpDeadline(send)
      expect(result).not.toBe(dumpDeadline)
      expect(result).toMatchObject({
        status: 200,
        text: expect.stringContaining('msg_dump_stateless'),
      })
      if (end === 'abort') controller.abort()
      else fixture.dispose()
      release.resolve()
      expect(await withinDumpDeadline(observed.drain())).toBeUndefined()
      expect(observed.rejectedCreates()).toHaveLength(1)
      const requests = await writtenRequests(fixture.dir, anchorFiles)
      expect(requests.map(({ status }) => status)).toEqual([200, 404])
      expect(
        (await fs.readdir(fixture.dir)).filter((name) =>
          join(fixture.dir, name).startsWith(`${prefix}.`),
        ),
      ).toEqual([])
    } finally {
      release.resolve()
      if (send) await withinDumpDeadline(send.catch(() => {}))
      await withinDumpDeadline(observed.drain())
      spy.mockRestore()
      observed.restore()
      await fixture.close()
    }
  },
)

test('installed thread recovery publishes the rejected create without synchronous file promotion', async () => {
  const fixture = await recoveryFixture('direct')
  const observed = watchRequestDumps()
  const rename = spyOn(syncFs, 'renameSync')
  try {
    expect((await fixture.send(false)).status).toBe(200)
    await observed.drain()
    rename.mockClear()
    expect((await fixture.send(true)).status).toBe(200)
    await observed.drain()
    expect(rename).not.toHaveBeenCalled()
    expect(
      (await writtenRequests(fixture.dir)).map(({ status }) => status),
    ).toContain(400)
  } finally {
    await observed.drain()
    rename.mockRestore()
    observed.restore()
    await fixture.close()
  }
})
