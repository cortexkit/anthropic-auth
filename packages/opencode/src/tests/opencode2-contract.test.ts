import { describe, expect, spyOn, test } from 'bun:test'
import {
  CacheKeepManager,
  type CacheKeepRealTurn,
  CustodyTombstoneRefreshError,
  createEmptyStorage,
  currentCacheKeepRealTurn,
  custodyTombstoneKey,
  custodyTombstoneOAuth,
  fetchOAuthQuotaSnapshot,
  NativeCustodyError,
  readNativeEnrollmentMode,
  SERVER_SIDE_FALLBACK_BETA,
  THINKING_BINDING_CONTROLS_BETA,
} from '@cortexkit/anthropic-auth-core'
import type { OpenCode2HookContext } from '@cortexkit/common-auth/opencode2'
import * as opencode2 from '@cortexkit/common-auth/opencode2'
import {
  isPlaceholderCredential,
  placeholderSecret,
  registerOpenCode2AuthMethods,
} from '@cortexkit/common-auth/opencode2'
import type { IntegrationOAuthMethodRegistration } from '@opencode/plugin/promise/integration'
import type { Registration } from '@opencode/plugin/promise/registration'
import type { SessionHooks } from '@opencode/plugin/promise/session'
import {
  CLAUDE_POOL_LOGIN_METHOD_ID,
  CLAUDE_VAULT_ACTIVATION_METHOD_ID,
} from '../v2/activation'
import {
  createNativeAnthropicAdapter,
  type NativeAnthropicSource,
  NativeAnthropicTransportRefusal,
} from '../v2/adapter'
import { installNativeAnthropic } from '../v2/install'
import { preparedAnthropicCredential } from '../v2/ownership'
import {
  type ClaudeLoginMethodsInput,
  claudeLoginMethods,
  ENROLLMENT_UNREADABLE,
  LOCAL_LOGIN_REFUSED_IN_VAULT,
  VAULT_ACTIVATION_REFUSED_LOCALLY,
} from '../v2/setup'

type Source = NativeAnthropicSource<never, { readonly version: number }>
interface RelayEnvelope {
  protocol: number
  mode: string
  affinity: string
  upstream: { url: string; method: string; headers: Record<string, string> }
  body: string
  next_hash: string
}
const sessionID =
  'ses_oc2_contract' as SessionHooks['model.request']['sessionID']
const scope = {
  sessionID,
  agent: 'build' as SessionHooks['model.request']['agent'],
  model: {
    providerID:
      'anthropic' as SessionHooks['model.request']['model']['providerID'],
    id: 'claude-sonnet-5' as SessionHooks['model.request']['model']['id'],
  },
  kind: 'primary' as const,
}

/** Register and execute common-auth's public hooks; assert disposal removes them and pending credential callbacks cannot settle into headers. */
class Hooks {
  private readonly callbacks = new Map<
    keyof SessionHooks,
    (input: unknown) => Promise<void> | void
  >()
  readonly disposed: string[] = []
  failAt?: keyof SessionHooks
  readonly hook: OpenCode2HookContext['session']['hook'] = async (
    name,
    callback,
  ): Promise<Registration> => {
    if (name === this.failAt) throw new Error('synthetic registration failure')
    this.callbacks.set(name, (input) =>
      callback(input as SessionHooks[typeof name]),
    )
    return {
      dispose: async () => {
        this.disposed.push(name)
        this.callbacks.delete(name)
      },
    }
  }
  async run<Name extends keyof SessionHooks>(
    name: Name,
    input: SessionHooks[Name],
  ) {
    const callback = this.callbacks.get(name)
    if (!callback) throw new Error(`hook ${name} is not installed`)
    await callback(input)
  }
  get size() {
    return this.callbacks.size
  }
}

function source(overrides: Partial<Source> = {}): Source {
  return {
    chooseAccount: () => 'main',
    authorizeAccount: () => ({
      route: 'oauth',
      accessToken: 'sk-ant-oat01-synthetic',
      credentialId: 'synthetic-credential-row',
      provenance: { version: 7 },
    }),
    ...overrides,
  }
}

function request() {
  return new Request('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${placeholderSecret('anthropic')}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 128,
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  })
}

describe('OpenCode 2 published installation contract', () => {
  test('refuses a vault marker without retaining OAuth state', async () => {
    const native = createNativeAnthropicAdapter({
      source: source({
        authorizeAccount: () => ({
          route: 'oauth',
          accessToken: custodyTombstoneKey('openai'),
          credentialId: 'synthetic-credential-row',
          provenance: { version: 7 },
        }),
      }),
    })
    try {
      await expect(
        native.adapter.accountHeaders({
          providerID: scope.model.providerID,
          modelID: scope.model.id,
          sessionID: scope.sessionID,
          agent: scope.agent,
          kind: scope.kind,
          accountId: 'main',
        }),
      ).rejects.toBeInstanceOf(CustodyTombstoneRefreshError)
      expect(native.pendingSendCount).toBe(0)
      expect(native.heldCredentialCount).toBe(0)
    } finally {
      native.dispose()
    }
  })

  test('the native installer filters for session deletion and both idle events', async () => {
    const filters: (readonly string[])[] = []
    const deleted: string[] = []
    const idle: string[] = []
    const native = await installNativeAnthropic(
      {
        session: new Hooks(),
        event: {
          subscribe: async function* (options?: { types?: readonly string[] }) {
            if (options?.types) filters.push(options.types)
            yield {
              type: 'session.deleted',
              data: { sessionID: 'ses_deleted' },
            }
            yield { type: 'session.idle', data: { sessionID: 'ses_legacy' } }
            yield {
              type: 'session.status',
              data: { sessionID: 'ses_idle', status: { type: 'idle' } },
            }
            yield {
              type: 'session.status',
              data: { sessionID: 'ses_busy', status: { type: 'busy' } },
            }
          } as NonNullable<OpenCode2HookContext['event']>['subscribe'],
        },
      },
      {
        source: source({ forgetTurn: (id) => void idle.push(id) }),
        onSessionDeleted: (id) => void deleted.push(id),
      },
      { credential: preparedAnthropicCredential },
    )
    await native.dispose()
    expect(filters).toContainEqual([
      'session.deleted',
      'session.idle',
      'session.status',
    ])
    expect(filters).toContainEqual(['session.execution.interrupted'])
    expect(deleted).toEqual(['ses_deleted'])
    expect(idle).toEqual(['ses_legacy', 'ses_idle'])
  })

  test('a host that refuses the interrupted event type still delivers idle and deletion', async () => {
    // A host may refuse a type it does not know either when subscribe is
    // called or when the stream is first read.
    for (const refusal of ['on subscribe', 'on read'] as const) {
      const deleted: string[] = []
      const idle: string[] = []
      const warnings: string[] = []
      const debugs: string[] = []
      const refuses = (types?: readonly string[]) =>
        types?.includes('session.execution.interrupted') === true
      const deliver = async function* (types?: readonly string[]) {
        if (refuses(types)) throw new Error('unknown event type')
        yield {
          type: 'session.deleted',
          data: { sessionID: 'ses_deleted' },
        }
        yield { type: 'session.idle', data: { sessionID: 'ses_idle' } }
      }
      const subscribe = (options?: { types?: readonly string[] }) => {
        if (refusal === 'on subscribe' && refuses(options?.types))
          throw new Error('unknown event type')
        return deliver(options?.types)
      }
      const native = await installNativeAnthropic(
        {
          session: new Hooks(),
          event: {
            subscribe: subscribe as NonNullable<
              OpenCode2HookContext['event']
            >['subscribe'],
          },
        },
        {
          source: source({ forgetTurn: (id) => void idle.push(id) }),
          onSessionDeleted: (id) => void deleted.push(id),
          log: {
            warn: (message) => void warnings.push(message),
            debug: (message) => void debugs.push(message),
          },
        },
        { credential: preparedAnthropicCredential },
      )
      // Let the listeners settle before disposal aborts their subscriptions.
      await Bun.sleep(0)
      await native.dispose()
      expect({ refusal, deleted, idle }).toEqual({
        refusal,
        deleted: ['ses_deleted'],
        idle: ['ses_idle'],
      })
      expect(debugs).toEqual(['not listening for interrupted runs'])
      expect(warnings).not.toContain('stopped listening for session deletion')
    }
  })

  test('disposal joins the interrupted-run listener before returning', async () => {
    const stopped = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    let iteratorStarted = false
    let iteratorFinished = false
    const install = (held: boolean) =>
      installNativeAnthropic(
        {
          session: new Hooks(),
          event: {
            subscribe: async function* (options) {
              const signal = options?.signal
              if (
                !signal ||
                !options?.types?.some(
                  (type) => type === 'session.execution.interrupted',
                )
              )
                return
              if (held) iteratorStarted = true
              try {
                if (!signal.aborted) {
                  await new Promise<void>((resolve) => {
                    signal.addEventListener('abort', () => resolve(), {
                      once: true,
                    })
                  })
                }
                if (held) {
                  stopped.resolve()
                  await release.promise
                }
                throw new Error('unknown event type')
              } finally {
                if (held) {
                  iteratorFinished = true
                  finished.resolve()
                }
              }
            },
          },
        },
        { source: source() },
        { credential: preparedAnthropicCredential },
      )
    const control = await install(false)
    const native = await install(true)
    const disposed = native.dispose().then(() => iteratorFinished)
    const settled = Promise.allSettled([disposed])
    try {
      expect(await Promise.race([stopped.promise, settled])).toBeUndefined()
      expect(
        await Promise.race([control.dispose().then(() => 'control'), settled]),
      ).toBe('control')
    } finally {
      release.resolve()
      await Promise.all([control.dispose(), settled])
      if (iteratorStarted) await finished.promise
    }
    expect(await disposed).toBe(true)
  })

  test('an API-key transport failure cannot leave an installer busy lease behind', async () => {
    const hooks = new Hooks()
    let now = Date.now()
    let sends = 0
    let turn: CacheKeepRealTurn | undefined
    const storage = {
      ...createEmptyStorage(),
      cacheKeep: { enabled: true, always: true },
      claudeCache: { enabled: true, mode: 'hybrid' as const },
    }
    const input = {
      sessionId: sessionID,
      storage,
      cacheMode: 'hybrid',
      ttlMs: 3_600_000,
      headers: new Headers(),
      url: 'https://api.anthropic.com/v1/messages',
      bodyText: JSON.stringify({
        model: 'claude-sonnet-4-6',
        system: [
          {
            type: 'text',
            text: 'accepted prefix',
            cache_control: { type: 'ephemeral', ttl: '1h' },
          },
        ],
        messages: [{ role: 'user', content: 'hello' }],
      }),
    }
    const manager = new CacheKeepManager({
      now: () => now,
      loadStorage: async () => storage,
      setIntervalImpl: (() => ({
        unref() {},
      })) as unknown as typeof setInterval,
      clearIntervalImpl: (() => {}) as typeof clearInterval,
      setTimeoutImpl: (() => ({ unref() {} })) as unknown as typeof setTimeout,
      clearTimeoutImpl: (() => {}) as typeof clearTimeout,
      fetchImpl: Object.assign(
        async () => {
          sends++
          return Response.json({})
        },
        { preconnect: fetch.preconnect },
      ),
    })
    expect(manager.track(input).tracked).toBe(true)
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          beginRealTurn: () => {
            turn = manager.beginRealTurn(sessionID)
            return turn
          },
          authorizeAccount: () => ({
            route: 'api',
            headers: { 'x-api-key': 'synthetic-api-key' },
            provenance: { version: 7 },
          }),
          onRequestPrepared: () => {
            throw new Error(
              'an API route must not prepare an OAuth cache target',
            )
          },
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    try {
      const draft = { ...scope, request: request() }
      await hooks.run('http.request', draft)
      const transport = async () => {
        throw new Error('synthetic transport failure')
      }
      await expect(transport()).rejects.toThrow('synthetic transport failure')
      expect(draft.request.signal.aborted).toBe(false)
      expect(turn?.active).toBe(false)
      const next = manager.beginRealTurn(sessionID)
      expect(
        next.track({
          ...input,
          ttlMs: 300_000,
          bodyText: input.bodyText.replace('"ttl":"1h"', '"ttl":"5m"'),
        }).tracked,
      ).toBe(true)
      now += 60_000
      await manager.tick()
      expect(sends).toBe(1)
    } finally {
      await native.dispose()
      await manager.dispose()
    }
  })

  test('body-less OAuth acceptance retains handoff authority and mixed attempts leave no installer finishers', async () => {
    const hooks = new Hooks()
    const ended: string[] = []
    const writes: Array<{ map: Map<unknown, unknown>; key: string }> = []
    const set = Map.prototype.set
    const observing = spyOn(Map.prototype, 'set').mockImplementation(function (
      this: Map<unknown, unknown>,
      key: unknown,
      value: unknown,
    ) {
      if (typeof key === 'string' && typeof value === 'function')
        writes.push({ map: this, key })
      return set.call(this, key, value)
    })
    const storage = {
      ...createEmptyStorage(),
      cacheKeep: { enabled: true, always: true },
    }
    const manager = new CacheKeepManager({ loadStorage: async () => storage })
    let route: 'api' | 'oauth' = 'oauth'
    let turn: CacheKeepRealTurn | undefined
    let prepared: Parameters<CacheKeepRealTurn['track']>[0] | undefined
    let tracked = false
    let endedBeforeHandoff = false
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          beginRealTurn: () => {
            turn = manager.beginRealTurn(sessionID)
            return turn
          },
          authorizeAccount: () =>
            route === 'oauth'
              ? {
                  route,
                  accessToken: 'sk-ant-oat01-synthetic',
                  credentialId: 'synthetic-row',
                  provenance: { version: 7 },
                }
              : {
                  route,
                  headers: { 'x-api-key': 'synthetic-api-key' },
                  provenance: { version: 7 },
                },
          onRequestPrepared: (input) => {
            expect(currentCacheKeepRealTurn()).toBe(turn)
            prepared = {
              sessionId: sessionID,
              url: input.url,
              bodyText: input.bodyText,
              storage,
              cacheMode: 'hybrid',
              headers: new Headers(),
            }
          },
          onAttemptEnd: (input) => {
            ended.push(input.attemptId)
          },
          onResponseHandedToHost: () => {
            if (route === 'oauth' && prepared) {
              endedBeforeHandoff = ended.length > 0
              tracked = turn?.track(prepared).tracked === true
              prepared = undefined
            }
          },
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    try {
      const oauth = { ...scope, request: request() }
      await hooks.run('http.request', oauth)
      await hooks.run('http.response', {
        ...oauth,
        response: new Response(null, { status: 200 }),
      })
      expect(endedBeforeHandoff).toBe(true)
      expect(tracked).toBe(true)
      expect(manager.trackedCount()).toBe(1)
      for (const status of [204, 500]) {
        route = 'api'
        const api = { ...scope, request: request() }
        await hooks.run('http.request', api)
        await hooks.run('http.response', {
          ...api,
          response: new Response(null, { status }),
        })
        expect(turn?.active).toBe(false)
      }
      route = 'oauth'
      const abort = new AbortController()
      await hooks.run('http.request', {
        ...scope,
        request: new Request(request(), { signal: abort.signal }),
      })
      abort.abort()
      expect(turn?.active).toBe(false)
      await native.dispose()
      const maps = new Set(
        writes.filter(({ key }) => ended.includes(key)).map(({ map }) => map),
      )
      expect(ended.length).toBe(4)
      expect(maps.size).toBe(1)
      for (const map of maps) expect(map.size).toBe(0)
    } finally {
      observing.mockRestore()
      await native.dispose()
      await manager.dispose()
    }
  })

  test('OC2 local 429 does not supersede a primary send awaiting acceptance', async () => {
    const hooks = new Hooks()
    const storage = {
      ...createEmptyStorage(),
      cacheKeep: { enabled: true, always: true },
    }
    const manager = new CacheKeepManager({ loadStorage: async () => storage })
    let quotaBlocked = false
    let trackAccepted: (() => { tracked: boolean }) | undefined
    let accepted: { tracked: boolean } | undefined
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          beginRealTurn: () => manager.beginRealTurn(sessionID),
          chooseAccount: () =>
            quotaBlocked
              ? {
                  rateLimited: {
                    reason: 'quota-exhausted',
                    retryAfterMs: 90000,
                  },
                }
              : 'main',
          onRequestPrepared: (input) => {
            const turn = currentCacheKeepRealTurn()
            if (!turn)
              throw new Error('Primary send is missing its cache lease')
            trackAccepted = () =>
              turn.track({
                sessionId: sessionID,
                url: input.url,
                bodyText: input.bodyText,
                storage,
                cacheMode: 'hybrid',
                headers: new Headers(),
              })
          },
          onResponseHandedToHost: (_request, acceptance) => {
            if (acceptance) accepted = trackAccepted?.()
          },
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    try {
      const primary = { ...scope, request: request(), response: undefined }
      await hooks.run('http.request', primary)
      expect(primary.request.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-synthetic',
      )
      const local: SessionHooks['http.request'] & { response?: Response } = {
        ...scope,
        agent: 'plan' as typeof scope.agent,
        request: request(),
        response: undefined,
      }
      quotaBlocked = true
      await hooks.run('http.request', local)
      expect(local.response?.status).toBe(429)
      await hooks.run('http.response', {
        ...primary,
        response: new Response(null, { status: 200 }),
      })
      expect(accepted).toMatchObject({ tracked: true })
    } finally {
      await native.dispose()
      await manager.dispose()
    }
  })

  test('OC2 abort ends a stalled quota preflight without sending a model request', async () => {
    const hooks = new Hooks()
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: (response: Response) => void
    const quota = new Promise<Response>((resolve) => {
      release = resolve
    })
    let authorized = 0
    let sends = 0
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          chooseAccount: async () => {
            await fetchOAuthQuotaSnapshot({
              accessToken: 'sk-ant-oat01-synthetic',
              fetchImpl: Object.assign(
                async () => {
                  entered()
                  return quota
                },
                { preconnect: fetch.preconnect },
              ),
            })
            return 'main'
          },
          authorizeAccount: () => {
            authorized++
            return undefined
          },
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    const controller = new AbortController()
    const reason = new Error('synthetic header timeout')
    const draft = {
      ...scope,
      request: new Request(request(), { signal: controller.signal }),
    }
    const pending = hooks
      .run('http.request', draft)
      .then(() => {
        sends++
      })
      .catch((error: unknown) => error)
    try {
      await started
      controller.abort(reason)
      expect(
        await Promise.race([
          pending,
          Bun.sleep(500).then(() => 'still waiting'),
        ]),
      ).toBe(reason)
    } finally {
      release(Response.json({ five_hour: { utilization: 0 } }))
      await pending
      await native.dispose()
    }
    expect(authorized).toBe(0)
    expect(sends).toBe(0)
    expect(draft.request.headers.get('authorization')).toBe(
      `Bearer ${placeholderSecret('anthropic')}`,
    )
  })

  test('generic WebSocket transport leaves stock untouched but refuses an exact pool placeholder before dispatch', async () => {
    const hooks = new Hooks()
    const native = await installNativeAnthropic(
      { session: hooks },
      { source: source() },
      { credential: preparedAnthropicCredential },
    )
    try {
      const stock = {
        ...scope,
        url: 'wss://stock.invalid/model',
        headers: {
          authorization: 'Bearer stock-ws-key',
          'x-stock-field': 'unchanged',
        },
      }
      await hooks.run('experimental.ws.handshake', stock)
      expect(stock.url).toBe('wss://stock.invalid/model')
      expect(stock.headers).toEqual({
        authorization: 'Bearer stock-ws-key',
        'x-stock-field': 'unchanged',
      })
      await expect(
        hooks.run('experimental.ws.handshake', {
          ...scope,
          url: 'wss://stock.invalid/model',
          headers: {
            authorization: `Bearer ${placeholderSecret('anthropic')}`,
          },
        }),
      ).rejects.toBeInstanceOf(NativeAnthropicTransportRefusal)
    } finally {
      await native.dispose()
    }
  })
  test('owned Fable and Haiku body-dependent betas survive generic account header reapplication', async () => {
    const hooks = new Hooks()
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          authorizeAccount: () => ({
            route: 'oauth',
            accessToken: 'sk-ant-oat01-synthetic',
            credentialId: 'synthetic-credential-row',
            provenance: { version: 7 },
            headers: { 'anthropic-beta': 'user-extra-beta' },
          }),
          requestOptions: () => ({ serverSideFallbackEnabled: true }),
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    try {
      for (const model of ['claude-fable-5-1', 'claude-haiku-5-5']) {
        const draft = {
          ...scope,
          request: new Request('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: {
              'x-api-key': placeholderSecret('anthropic'),
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model,
              max_tokens: 128,
              messages: [{ role: 'user', content: 'owned wire' }],
            }),
          }),
        }
        await hooks.run('http.request', draft)
        const body = JSON.parse(await draft.request.clone().text())
        expect(body.thinking.type).toBe('adaptive')
        const betas = draft.request.headers.get('anthropic-beta') ?? ''
        expect(betas).toContain('user-extra-beta')
        expect(betas).toContain('oauth-2025-04-20')
        if (body.fallbacks === 'default')
          expect(betas).toContain(SERVER_SIDE_FALLBACK_BETA)
        if (body.thinking.block_binding)
          expect(betas).toContain(THINKING_BINDING_CONTROLS_BETA)
        expect(draft.request.headers.get('x-api-key')).toBeNull()
      }
    } finally {
      await native.dispose()
    }
  })
  test('exact stock credentials keep their wire key, headers, URL, body and feedback untouched', async () => {
    const hooks = new Hooks()
    let selections = 0
    let publications = 0
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          chooseAccount: () => {
            selections++
            return 'main'
          },
          quotaFromHeaders: () => {
            publications++
            return undefined
          },
          onAttemptEnd: () => {
            publications++
          },
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    try {
      const stockCredentials: Record<string, string>[] = [
        { 'x-api-key': 'stock-api-key-exact' },
        { 'x-api-key': 'stock-env-key-exact' },
        { authorization: 'Bearer stock-opencode-oauth-exact' },
        { authorization: `Bearer ${placeholderSecret('anthropic')}-suffix` },
        {},
      ]
      for (const credential of stockCredentials) {
        const body = JSON.stringify({
          model: 'claude-sonnet-5',
          messages: [{ role: 'user', content: 'stock body' }],
          fallbacks: 'keep-stock-field',
        })
        const headers = new Headers({
          ...credential,
          'content-type': 'application/json',
          'anthropic-beta': 'stock-beta',
          'x-stock-field': 'unchanged',
        })
        const draft = {
          ...scope,
          request: new Request(
            'https://stock-gateway.invalid/v1/messages?stock=1',
            { method: 'POST', headers, body },
          ),
        }
        const before = draft.request
        const model = { ...scope, headers: { 'x-stock-model': 'unchanged' } }
        await hooks.run('model.request', model)
        expect(model.headers).toEqual({ 'x-stock-model': 'unchanged' })
        await hooks.run('http.request', draft)
        expect(draft.request).toBe(before)
        expect(draft.request.url).toBe(
          'https://stock-gateway.invalid/v1/messages?stock=1',
        )
        expect(Object.fromEntries(draft.request.headers)).toEqual(
          Object.fromEntries(headers),
        )
        expect(await draft.request.clone().text()).toBe(body)
        const response = {
          ...scope,
          request: draft.request,
          response: Response.json(
            { content: [{ type: 'tool_use', name: 'mcp_stock' }] },
            {
              headers: {
                'request-id': 'req_stock',
                'anthropic-ratelimit-unified-5h-utilization': '0.42',
              },
            },
          ),
        }
        const original = response.response
        await hooks.run('http.response', response)
        expect(response.response).toBe(original)
      }
      expect(selections).toBe(0)
      expect(publications).toBe(0)
    } finally {
      await native.dispose()
    }
  })
  test('only the exact explicit pool placeholder selects a pool bearer and never forwards marker headers', async () => {
    const hooks = new Hooks()
    let selections = 0
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          chooseAccount: () => {
            selections++
            return 'main'
          },
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    try {
      for (const header of ['authorization', 'x-api-key']) {
        const draft = { ...scope, request: request() }
        draft.request.headers.delete('authorization')
        draft.request.headers.set(
          header,
          header === 'authorization'
            ? `Bearer ${placeholderSecret('anthropic')}`
            : placeholderSecret('anthropic'),
        )
        await hooks.run('http.request', draft)
        expect(draft.request.headers.get('authorization')).toBe(
          'Bearer sk-ant-oat01-synthetic',
        )
        expect(draft.request.headers.get('x-api-key')).toBeNull()
        expect(
          [...draft.request.headers.values()].some((value) =>
            value.includes(placeholderSecret('anthropic')),
          ),
        ).toBe(false)
      }
      expect(selections).toBe(2)
    } finally {
      await native.dispose()
    }
  })
  test('prepared credential switches in both directions take effect on the next request in one session', async () => {
    const hooks = new Hooks()
    let selections = 0
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          chooseAccount: () => {
            selections++
            return 'main'
          },
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    try {
      for (const [index, token] of [
        'stock-one',
        placeholderSecret('anthropic'),
        'stock-two',
        placeholderSecret('anthropic'),
      ].entries()) {
        const draft = { ...scope, request: request() }
        draft.request.headers.set('authorization', `Bearer ${token}`)
        await hooks.run('http.request', draft)
        expect(draft.request.headers.get('authorization')).toBe(
          index % 2 ? 'Bearer sk-ant-oat01-synthetic' : `Bearer ${token}`,
        )
      }
      expect(selections).toBe(2)
    } finally {
      await native.dispose()
    }
  })
  test('explicit placeholder with an empty pool refuses with repair guidance before any HTTP dispatch', async () => {
    const hooks = new Hooks()
    let sends = 0
    const native = await installNativeAnthropic(
      { session: hooks },
      { source: source({ chooseAccount: () => undefined }) },
      { credential: preparedAnthropicCredential },
    )
    try {
      const dispatch = async () => {
        const draft = { ...scope, request: request() }
        draft.request.headers.set(
          'authorization',
          `Bearer ${placeholderSecret('anthropic')}`,
        )
        await hooks.run('http.request', draft)
        sends++
      }
      await expect(dispatch()).rejects.toThrow(
        'Complete offline migration or repair',
      )
      expect(sends).toBe(0)
    } finally {
      await native.dispose()
    }
  })
  test('only an explicit Claude pool login stores the provider-tagged inert OAuth placeholder', async () => {
    let registration: IntegrationOAuthMethodRegistration | undefined
    let logins = 0
    await registerOpenCode2AuthMethods(
      {
        integration: {
          transform: async (callback) => {
            callback({
              list: () => [],
              get: () => undefined,
              update: () => {},
              remove: () => {},
              method: {
                list: () => [],
                remove: () => {},
                update: (input) => {
                  if ('authorize' in input) registration = input
                },
              },
            })
            return { dispose: async () => {} }
          },
        },
      },
      {
        integrationID: 'anthropic',
        methods: [
          {
            method: {
              id: CLAUDE_POOL_LOGIN_METHOD_ID,
              type: 'oauth',
              label: 'Claude pool',
            },
            authorize: async () => ({
              mode: 'code',
              url: 'https://fixture.invalid/authorize',
              instructions: 'Synthetic explicit login',
              callback: async () => ({ done: true }),
            }),
          },
        ],
        onLogin: async () => {
          logins++
        },
      },
    )
    expect(logins).toBe(0)
    if (!registration) throw new Error('Explicit pool login was not registered')
    const pending = await registration.authorize({})
    if (pending.mode !== 'code')
      throw new Error('An explicit user code is required')
    const marker = await pending.callback('synthetic-code')
    expect(logins).toBe(1)
    expect(String(marker.methodID)).toBe(CLAUDE_POOL_LOGIN_METHOD_ID)
    expect(isPlaceholderCredential(marker, 'anthropic')).toBe(true)
    expect(marker.access).toBe(placeholderSecret('anthropic'))
  })
  test('OC2 primary request honors ttl none by stripping host cache markers', async () => {
    const key = Symbol.for('cortexkit.routing')
    const globals = globalThis as Record<symbol, unknown>
    const previous = globals[key]
    globals[key] = (id: string) => ({
      cache: () => ({
        ttl: id === 'ses_cache_none' ? 'none' : 'long',
        keep_warm: 'off',
      }),
    })
    const hooks = new Hooks()
    const native = await installNativeAnthropic(
      { session: hooks },
      { source: source({ requestOptions: () => ({ cache1hEnabled: false }) }) },
      { credential: preparedAnthropicCredential },
    )
    try {
      for (const id of ['ses_cache_none', 'ses_cache_long']) {
        const current = { ...scope, sessionID: id as typeof sessionID }
        const modelRequest = {
          ...current,
          headers: {} as Record<string, string>,
        }
        await hooks.run('model.request', modelRequest)
        const marker = { type: 'ephemeral' }
        const draft = {
          ...current,
          request: new Request('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: {
              ...Object.fromEntries(request().headers),
              ...modelRequest.headers,
            },
            body: JSON.stringify({
              model: 'claude-sonnet-5',
              max_tokens: 128,
              cache_control: marker,
              tools: [
                {
                  name: 'lookup',
                  input_schema: {
                    type: 'object',
                    properties: { cache_control: { type: 'string' } },
                  },
                  cacheControl: marker,
                },
              ],
              system: [
                { type: 'text', text: 'Stable context', cache_control: marker },
              ],
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: 'Hello', cache_control: marker },
                  ],
                },
              ],
            }),
          }),
        }
        await hooks.run('http.request', draft)
        const body = JSON.parse(await draft.request.clone().text())
        const holders = [
          body,
          ...body.tools,
          ...body.system,
          ...body.messages.flatMap((message: { content: unknown[] }) => [
            message,
            ...message.content,
          ]),
        ]
        const markers = holders.flatMap((holder) =>
          [holder.cache_control, holder.cacheControl].filter(Boolean),
        )
        if (id === 'ses_cache_none') expect(markers).toEqual([])
        else {
          expect(markers.length).toBeGreaterThan(0)
          expect(markers.every((control) => control.ttl === '1h')).toBe(true)
        }
        expect(body.tools[0].input_schema.properties.cache_control).toEqual({
          type: 'string',
        })
      }
    } finally {
      await native.dispose()
      if (previous === undefined) delete globals[key]
      else globals[key] = previous
    }
  })

  test('real recipe overrides host credentials and removes its attempt header on physical HTTP request', async () => {
    const hooks = new Hooks()
    const native = await installNativeAnthropic(
      { session: hooks },
      { source: source() },
      { credential: preparedAnthropicCredential },
    )
    try {
      const modelRequest = { ...scope, headers: {} as Record<string, string> }
      await hooks.run('model.request', modelRequest)
      const draft = { ...scope, request: request() }
      for (const [name, value] of Object.entries(modelRequest.headers))
        draft.request.headers.set(name, value)
      await hooks.run('http.request', draft)
      expect(draft.request.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-synthetic',
      )
      expect(draft.request.headers.get('x-common-auth-attempt')).toBeNull()
      expect(draft.request.headers.get('x-api-key')).toBeNull()
      expect(await draft.request.text()).toContain('x-anthropic-billing-header')
    } finally {
      await native.dispose()
    }
    expect(hooks.size).toBe(0)
  })

  test('selected WebSocket relay refuses before any physical HTTP send or handshake', async () => {
    const hooks = new Hooks()
    let sends = 0
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          authorizeAccount: () => ({
            route: 'oauth',
            accessToken: 'synthetic',
            credentialId: 'synthetic-credential-row',
            provenance: { version: 7 },
            dispatch: { kind: 'websocket-relay' },
          }),
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    try {
      const dispatch = async () => {
        await hooks.run('model.request', { ...scope, headers: {} })
        await hooks.run('http.request', { ...scope, request: request() })
        sends++
      }
      await expect(dispatch()).rejects.toBeInstanceOf(
        NativeAnthropicTransportRefusal,
      )
      await expect(
        hooks.run('experimental.ws.handshake', {
          ...scope,
          url: 'wss://relay.invalid',
          headers: {
            authorization: `Bearer ${placeholderSecret('anthropic')}`,
          },
        }),
      ).rejects.toBeInstanceOf(NativeAnthropicTransportRefusal)
      expect(sends).toBe(0)
    } finally {
      await native.dispose()
    }
  })

  test('disposal revokes pending credential callbacks before they can settle into host headers', async () => {
    const hooks = new Hooks()
    const completion =
      Promise.withResolvers<Awaited<ReturnType<Source['authorizeAccount']>>>()
    const entered = Promise.withResolvers<AbortSignal | undefined>()
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          authorizeAccount: ({ signal }) => {
            entered.resolve(signal)
            return completion.promise
          },
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    const draft = { ...scope, request: request() }
    const result = hooks
      .run('http.request', draft)
      .catch((error: unknown) => error)
    const signal = await entered.promise
    const cleanup = native.dispose()
    try {
      expect(signal?.aborted).toBe(true)
      expect(await result).toBe(signal?.reason)
    } finally {
      completion.resolve({
        route: 'oauth',
        accessToken: 'revoked-synthetic',
        credentialId: 'synthetic-credential-row',
        provenance: { version: 7 },
      })
      await cleanup
    }
    expect(draft.request.headers.get('authorization')).toBe(
      `Bearer ${placeholderSecret('anthropic')}`,
    )
    expect(draft.request.headers.get('authorization')).not.toContain(
      'revoked-synthetic',
    )
    expect(hooks.size).toBe(0)
    await native.dispose()
    expect(new Set(hooks.disposed).size).toBe(hooks.disposed.length)
  })

  test('partial installation failure disposes every already-registered hook exactly once', async () => {
    const hooks = new Hooks()
    hooks.failAt = 'http.response'
    await expect(
      installNativeAnthropic(
        { session: hooks },
        { source: source() },
        { credential: preparedAnthropicCredential },
      ),
    ).rejects.toThrow('synthetic registration failure')
    expect(hooks.size).toBe(0)
    expect(hooks.disposed).toEqual(['model.request', 'http.request'])
  })

  test('HTTP relay carries the signed full wire request with only relay auth on the outer request', async () => {
    const hooks = new Hooks()
    let version = 7
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          authorizeAccount: () => ({
            route: 'oauth',
            accessToken: `sk-ant-oat01-synthetic-${version++}`,
            credentialId: 'synthetic-credential-row',
            headers: { 'x-native-account-header': 'preserved' },
            provenance: { version },
            dispatch: {
              kind: 'http-relay',
              url: 'https://relay.invalid/send',
              token: 'relay-secret',
            },
          }),
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    try {
      for (const tokenVersion of [7, 8]) {
        const modelRequest = { ...scope, headers: {} as Record<string, string> }
        await hooks.run('model.request', modelRequest)
        const draft = { ...scope, request: request() }
        for (const [name, value] of Object.entries(modelRequest.headers))
          draft.request.headers.set(name, value)
        await hooks.run('http.request', draft)
        expect(draft.request.url).toBe('https://relay.invalid/send')
        expect(draft.request.headers.get('authorization')).toBeNull()
        expect(draft.request.headers.get('x-api-key')).toBeNull()
        expect(draft.request.headers.get('x-relay-token')).toBe('relay-secret')
        const envelope = (await draft.request.json()) as RelayEnvelope
        expect(envelope.protocol).toBe(1)
        expect(envelope.mode).toBe('full_sync')
        expect(envelope.affinity).toBe(sessionID)
        expect(envelope.upstream.url).toBe(
          'https://api.anthropic.com/v1/messages?beta=true',
        )
        expect(envelope.upstream.headers.authorization).toBe(
          `Bearer sk-ant-oat01-synthetic-${tokenVersion}`,
        )
        expect(envelope.upstream.headers['x-native-account-header']).toBe(
          'preserved',
        )
        expect(envelope.upstream.headers['x-relay-token']).toBeUndefined()
        expect(
          envelope.upstream.headers['x-common-auth-attempt'],
        ).toBeUndefined()
        expect(envelope.upstream.headers['x-api-key']).toBeUndefined()
        expect(envelope.body).toContain('x-anthropic-billing-header')
        expect(envelope.next_hash).toMatch(/^sha256:[0-9a-f]{64}$/)
      }
    } finally {
      await native.dispose()
    }
  })

  test('relay-local 401 has no credential/quota attribution, but genuine upstream 401 keeps its receipt', async () => {
    const hooks = new Hooks()
    const quotaVersions: number[] = []
    const statuses: Array<{ version: number; status?: number }> = []
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          authorizeAccount: () => ({
            route: 'oauth',
            accessToken: 'synthetic',
            credentialId: 'synthetic-credential-row',
            provenance: { version: 7 },
            dispatch: {
              kind: 'http-relay',
              url: 'https://relay.invalid/send',
              token: 'relay-secret',
            },
          }),
          quotaFromHeaders: (_headers, context) => {
            quotaVersions.push(context.provenance.version)
            return undefined
          },
          onAttemptEnd: (context, outcome) => {
            statuses.push({
              version: context.provenance.version,
              status: outcome.status,
            })
          },
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    try {
      for (const upstream of [false, true]) {
        const modelRequest = { ...scope, headers: {} as Record<string, string> }
        await hooks.run('model.request', modelRequest)
        const draft = { ...scope, request: request() }
        for (const [name, value] of Object.entries(modelRequest.headers))
          draft.request.headers.set(name, value)
        await hooks.run('http.request', draft)
        const response = {
          ...scope,
          request: draft.request,
          response: Response.json(
            {
              type: 'error',
              error: { type: 'authentication_error', message: 'rejected' },
            },
            {
              status: 401,
              headers: upstream ? { 'request-id': 'req_upstream7' } : {},
            },
          ),
        }
        await hooks.run('http.response', response)
        expect(response.response.status).toBe(upstream ? 401 : 502)
        await response.response.text()
      }
      expect(quotaVersions).toEqual([7])
      expect(statuses).toEqual([
        { version: 7, status: undefined },
        { version: 7, status: 401 },
      ])
    } finally {
      await native.dispose()
    }
  })
})

/** Registers the setup's login methods through common-auth, recording what the host would store and every local pool write. */
async function enrollmentLogin(readMode: ClaudeLoginMethodsInput['readMode']) {
  const registrations = new Map<string, IntegrationOAuthMethodRegistration>()
  const writes: unknown[] = []
  let browserStarts = 0
  // Writes to OpenCode's existing connections, as opposed to the credential
  // a completed login method hands back for OpenCode to store.
  let connectionWrites = 0
  await registerOpenCode2AuthMethods(
    {
      integration: {
        transform: async (callback) => {
          callback({
            list: () => [],
            get: () => undefined,
            update: () => {
              connectionWrites++
            },
            remove: () => {
              connectionWrites++
            },
            method: {
              list: () => [],
              remove: () => {},
              update: (input) => {
                if ('authorize' in input)
                  registrations.set(String(input.method.id), input)
              },
            },
          })
          return { dispose: async () => {} }
        },
      },
    },
    claudeLoginMethods({
      isActive: () => true,
      readMode,
      runtime: {
        loginOAuth: async (input) => {
          writes.push(input)
          return undefined as never
        },
      },
      authorize: async () => {
        browserStarts++
        return {
          url: 'https://claude.invalid/authorize',
          redirectUri: 'https://claude.invalid/callback',
          state: 'synthetic-state',
          verifier: 'synthetic-verifier',
        }
      },
      exchange: async () => ({
        type: 'success',
        access: 'sk-ant-oat01-synthetic-login',
        refresh: 'synthetic-login-refresh',
        expires: 4_102_444_800_000,
      }),
    }),
  )
  const method = (id: string) => {
    const registration = registrations.get(id)
    if (!registration) throw new Error(`login method ${id} is not registered`)
    return registration
  }
  /** Starts vault activation as OpenCode would and returns its callback, which resolves to the credential OpenCode stores. */
  const activateVault = async () => {
    const pending = await method(CLAUDE_VAULT_ACTIVATION_METHOD_ID).authorize(
      {},
    )
    if (pending.mode !== 'auto')
      throw new Error('Vault activation must need no user step')
    return pending.callback
  }
  return {
    method,
    activateVault,
    writes,
    browserStarts: () => browserStarts,
    connectionWrites: () => connectionWrites,
  }
}

describe('Claude login methods follow vault enrollment', () => {
  test('an enrolled host refuses local sign-in before the browser opens and activates vault accounts without local writes', async () => {
    const login = await enrollmentLogin(async () => 'claustrum')
    await expect(
      login.method(CLAUDE_POOL_LOGIN_METHOD_ID).authorize({}),
    ).rejects.toThrow(LOCAL_LOGIN_REFUSED_IN_VAULT)
    expect(login.browserStarts()).toBe(0)
    const marker = await login.activateVault()
    expect(String(marker.methodID)).toBe(CLAUDE_VAULT_ACTIVATION_METHOD_ID)
    expect(isPlaceholderCredential(marker, 'anthropic')).toBe(true)
    expect(marker.access).toBe(placeholderSecret('anthropic'))
    expect(login.writes).toHaveLength(0)
  })
  test('a host without vault enrollment refuses vault activation and keeps local sign-in', async () => {
    const login = await enrollmentLogin(async () => 'local')
    await expect(login.activateVault()).rejects.toThrow(
      VAULT_ACTIVATION_REFUSED_LOCALLY,
    )
    const pending = await login
      .method(CLAUDE_POOL_LOGIN_METHOD_ID)
      .authorize({})
    if (pending.mode !== 'code')
      throw new Error('An explicit user code is required')
    const marker = await pending.callback('synthetic-code')
    expect(String(marker.methodID)).toBe(CLAUDE_POOL_LOGIN_METHOD_ID)
    expect(login.writes).toEqual([
      {
        routeId: 'main',
        credential: {
          access: 'sk-ant-oat01-synthetic-login',
          refresh: 'synthetic-login-refresh',
          expires: 4_102_444_800_000,
        },
        replace: true,
      },
    ])
  })
  test('enrollment that starts while the user is in the browser stops the local write', async () => {
    let mode: 'local' | 'claustrum' = 'local'
    const login = await enrollmentLogin(async () => mode)
    const pending = await login
      .method(CLAUDE_POOL_LOGIN_METHOD_ID)
      .authorize({})
    if (pending.mode !== 'code')
      throw new Error('An explicit user code is required')
    mode = 'claustrum'
    await expect(pending.callback('synthetic-code')).rejects.toThrow(
      LOCAL_LOGIN_REFUSED_IN_VAULT,
    )
    expect(login.writes).toHaveLength(0)
  })
  test('unreadable enrollment refuses both methods with fixed text and writes nothing', async () => {
    const login = await enrollmentLogin(async () => {
      throw new Error('token sk-ant-oat01-must-not-surface')
    })
    await expect(
      login.method(CLAUDE_POOL_LOGIN_METHOD_ID).authorize({}),
    ).rejects.toThrow(ENROLLMENT_UNREADABLE)
    const refusal = await login.activateVault().catch((error: Error) => error)
    expect(refusal).toBeInstanceOf(Error)
    expect((refusal as Error).message).toBe(ENROLLMENT_UNREADABLE)
    expect(login.browserStarts()).toBe(0)
    expect(login.writes).toHaveLength(0)
  })
  test('vault activation hands OpenCode the exact request-owning placeholder, never a custody tombstone, and leaves existing connections alone', async () => {
    const login = await enrollmentLogin(async () => 'claustrum')
    const marker = await login.activateVault()
    expect(login.connectionWrites()).toBe(0)
    const tombstone = custodyTombstoneOAuth('anthropic')
    expect(marker.access).not.toBe(tombstone.access)
    expect(marker.refresh).not.toBe(tombstone.refresh)
    // The stored marker's secret is what OpenCode later sends; only that
    // exact value may select the native account pool.
    const hooks = new Hooks()
    let selections = 0
    const native = await installNativeAnthropic(
      { session: hooks },
      {
        source: source({
          chooseAccount: () => {
            selections++
            return 'main'
          },
        }),
      },
      { credential: preparedAnthropicCredential },
    )
    try {
      const owned = { ...scope, request: request() }
      owned.request.headers.set('authorization', `Bearer ${marker.access}`)
      await hooks.run('http.request', owned)
      expect(owned.request.headers.get('authorization')).toBe(
        'Bearer sk-ant-oat01-synthetic',
      )
      for (const value of [tombstone.access, tombstone.refresh]) {
        const stock = { ...scope, request: request() }
        stock.request.headers.set('authorization', `Bearer ${value}`)
        const before = stock.request
        await hooks.run('http.request', stock)
        expect(stock.request).toBe(before)
      }
      expect(selections).toBe(1)
    } finally {
      await native.dispose()
    }
  })
})

test('OC2 preserves vault outage text and code at the installed request hook', async () => {
  const hooks = new Hooks()
  const native = await installNativeAnthropic(
    { session: hooks },
    {
      source: source({
        authorizeAccount: () => {
          throw new NativeCustodyError('vault-unreachable')
        },
      }),
    },
    { credential: preparedAnthropicCredential },
  )
  try {
    await expect(
      hooks.run('http.request', { ...scope, request: request() }),
    ).rejects.toMatchObject({
      code: 'vault-unreachable',
      message:
        'The vault could not be reached. Claude requests fail until it answers again.',
    })
  } finally {
    await native.dispose()
  }
})

test('OC2 bounds retained subscription-only requests across scopes', async () => {
  const hooks = new Hooks()
  const started: string[] = []
  const ended: string[] = []
  const native = await installNativeAnthropic(
    { session: hooks },
    {
      source: source({
        authorizeAccount: (input) => {
          if (input.hostRequestId) started.push(input.hostRequestId)
          return source().authorizeAccount(input, 'main')
        },
        endRequest: (_, id) => void ended.push(id),
      }),
    },
    { credential: preparedAnthropicCredential },
  )
  try {
    const send = (i: number) =>
      hooks.run('http.request', {
        ...scope,
        sessionID: `ses_scope_${i}` as typeof sessionID,
        request: request(),
      })
    for (let i = 0; i < 513; i++) await send(i)
    expect(started).toHaveLength(513)
    const newest = started[512]
    if (!newest) throw new Error('Missing latest routing slot')
    expect(ended).toEqual([])
    await send(512)
    expect(ended).toEqual([newest])
    await send(0)
    expect(ended).toEqual([newest])
  } finally {
    await native.dispose()
  }
})

test('hosted OC2 activation requires a relay and returns only the vault placeholder without local writes', async () => {
  const key = Symbol.for('cortexkit.vault')
  const globals = globalThis as unknown as Record<symbol, unknown>
  const previous = globals[key]
  process.env.CORTEXKIT_VAULT_HOST = 'thalamus'
  delete globals[key]
  try {
    const login = await enrollmentLogin(() =>
      readNativeEnrollmentMode('opencode'),
    )
    await expect(
      login.method(CLAUDE_POOL_LOGIN_METHOD_ID).authorize({}),
    ).rejects.toThrow(LOCAL_LOGIN_REFUSED_IN_VAULT)
    await expect(login.activateVault()).rejects.toThrow(
      'Native custody refused: unavailable',
    )
    let connects = 0
    const closed: number[] = []
    globals[key] = (id: string) => {
      expect(id).toBe('anthropic-auth')
      const index = connects++
      return {
        close() {
          closed.push(index)
        },
        listScoped() {},
        getScoped() {},
        reportAuthFailureScoped() {},
      }
    }
    const marker = await login.activateVault()
    expect(isPlaceholderCredential(marker, 'anthropic')).toBe(true)
    expect(marker.access).toBe(placeholderSecret('anthropic'))
    expect(connects).toBe(1)
    expect(closed).toEqual([0])
    expect(login.writes).toEqual([])
    expect(login.browserStarts()).toBe(0)
    expect(login.connectionWrites()).toBe(0)
  } finally {
    delete process.env.CORTEXKIT_VAULT_HOST
    if (previous === undefined) delete globals[key]
    else globals[key] = previous
  }
})

test('hosted OC2 activation awaits and tolerates probe-client close rejection', async () => {
  const key = Symbol.for('cortexkit.vault')
  const globals = globalThis as unknown as Record<symbol, unknown>
  const previous = globals[key]
  process.env.CORTEXKIT_VAULT_HOST = 'thalamus'
  let entered = () => {}
  let release = () => {}
  const closing = new Promise<void>((resolve) => {
    entered = resolve
  })
  const finish = new Promise<void>((resolve) => {
    release = resolve
  })
  let closes = 0
  let pending:
    | ReturnType<Awaited<ReturnType<typeof enrollmentLogin>>['activateVault']>
    | undefined
  globals[key] = () => ({
    listScoped() {},
    getScoped() {},
    reportAuthFailureScoped() {},
    async close() {
      closes++
      entered()
      await finish
      throw new Error('synthetic probe close rejection')
    },
  })
  try {
    const login = await enrollmentLogin(() =>
      readNativeEnrollmentMode('opencode'),
    )
    pending = login.activateVault()
    await closing
    const waited = await Promise.race([
      pending.then(() => false),
      new Promise<boolean>((resolve) => setImmediate(() => resolve(true))),
    ])
    expect(waited).toBe(true)
    release()
    expect(isPlaceholderCredential(await pending, 'anthropic')).toBe(true)
    expect(closes).toBe(1)
    expect(login.writes).toEqual([])
  } finally {
    release()
    if (pending) await Promise.allSettled([pending])
    delete process.env.CORTEXKIT_VAULT_HOST
    if (previous === undefined) delete globals[key]
    else globals[key] = previous
  }
})

describe('the OpenCode 2 retry hook names no request kind', () => {
  type Kind = 'primary' | 'compaction'
  type InstallArgs = Parameters<typeof opencode2.installOpenCode2Auth>
  type Adapter = InstallArgs[1]
  type RetryDraft = SessionHooks['retry']

  /**
   * Replaces common-auth's hooks, so that a test decides when the retry hook
   * calls the adapter, for which kind, or that it never does.
   */
  async function standIn() {
    const hooks = new Hooks()
    const choices: { kind: string; id?: string; stopped: boolean }[] = []
    const ended: string[] = []
    let adapter: Adapter | undefined
    let onRetry: (draft: RetryDraft) => Promise<void> = async () => {}
    let sends = 0
    const scopeFor = (kind: Kind) => ({
      providerID: scope.model.providerID,
      modelID: scope.model.id,
      sessionID: scope.sessionID,
      agent: scope.agent,
      kind,
    })
    type Attempt = Parameters<NonNullable<Adapter['onAttemptEnd']>>[0]
    const open = new Map<string, Attempt>()
    const install = spyOn(opencode2, 'installOpenCode2Auth').mockImplementation(
      (async (ctx: InstallArgs[0], installed: InstallArgs[1]) => {
        adapter = installed
        await ctx.session.hook('http.request', async (draft) => {
          const requested = scopeFor(draft.kind as Kind)
          const accountId = await installed.chooseAccount({
            ...requested,
            phase: 'request',
          })
          if (typeof accountId !== 'string') throw new Error('No account')
          const prepared = await installed.accountHeaders({
            ...requested,
            accountId,
          })
          const attempt = {
            ...requested,
            accountId,
            attemptId: `attempt-${++sends}`,
            transport: 'http',
            data: 'attempt' in prepared ? prepared.attempt : undefined,
          } as Attempt
          open.set(draft.kind, attempt)
          await installed.rewriteRequest?.({
            ...requested,
            accountId,
            attempt,
            request: draft.request,
          })
        })
        await ctx.session.hook('retry', (draft) => onRetry(draft))
        return {
          dispose: async () => {},
          forgetSession: () => {},
        }
      }) as unknown as typeof opencode2.installOpenCode2Auth,
    )
    const events = Promise.withResolvers<void>()
    const idle = Promise.withResolvers<void>()
    const native = await installNativeAnthropic(
      {
        session: hooks,
        event: {
          subscribe: async function* (options?: {
            types?: readonly string[]
            signal?: AbortSignal
          }) {
            if (!options?.types?.includes('session.idle')) return
            const aborted = new Promise<void>((resolve) =>
              options.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            )
            await Promise.race([events.promise, aborted])
            if (options.signal?.aborted) return
            yield { type: 'session.idle', data: { sessionID } }
            idle.resolve()
          } as NonNullable<OpenCode2HookContext['event']>['subscribe'],
        },
      },
      {
        source: source({
          chooseAccount: (input, id) => {
            choices.push({
              kind: input.kind,
              id,
              stopped: input.signal?.aborted ?? false,
            })
            return 'main'
          },
          endRequest: (_, id) => void ended.push(id),
        }),
      },
      { credential: preparedAnthropicCredential },
    ).finally(() => install.mockRestore())
    const installed = adapter
    if (!installed) throw new Error('The stand-in was not installed')
    return {
      native,
      choices,
      ended,
      choose: (kind: Kind) =>
        installed.chooseAccount({ ...scopeFor(kind), phase: 'retry' }),
      onRetry(run: typeof onRetry) {
        onRetry = run
      },
      /** Sends a request and returns the id its login was chosen for. */
      async send(kind: Kind) {
        await hooks.run('http.request', {
          ...scope,
          kind,
          request: request(),
        } as SessionHooks['http.request'])
        const id = choices.at(-1)?.id
        if (id === undefined) throw new Error('The send named no request')
        return id
      },
      async fail(kind: Kind, how: 'status' | 'broken' | 'cancelled') {
        const attempt = open.get(kind)
        if (!attempt) throw new Error(`No ${kind} attempt`)
        await installed.onAttemptEnd?.(
          attempt,
          how === 'status'
            ? { status: 529, outputStarted: false }
            : {
                status: 200,
                outputStarted: true,
                error: {
                  reason: how === 'broken' ? 'failed' : 'cancelled',
                  message: how,
                },
              },
        )
      },
      async retry(retry: boolean) {
        const draft: RetryDraft = {
          sessionID: scope.sessionID,
          agent: scope.agent,
          model: scope.model,
          attempt: 1,
          error: { type: 'unknown', message: 'refused' },
          decision: retry ? { retry: true, delay: 10 } : { retry: false },
        }
        await hooks.run('retry', draft)
        return draft.decision
      },
      async goIdle() {
        events.resolve()
        await idle.promise
      },
    }
  }

  test.each([
    ['status', 'compaction'],
    ['broken', 'compaction'],
    ['cancelled', 'primary'],
  ] as const)(
    'without a word from common-auth, a compaction that ended as %s next to a healthy task gives the retry to the %s',
    async (how, retried) => {
      const f = await standIn()
      try {
        const task = await f.send('primary')
        const compaction = await f.send('compaction')
        await f.fail('compaction', how)
        await f.retry(true)
        expect([await f.send('primary'), await f.send('compaction')]).toEqual(
          retried === 'compaction'
            ? [expect.not.stringMatching(task), compaction]
            : [task, expect.not.stringMatching(compaction)],
        )
      } finally {
        await f.native.dispose()
      }
    },
  )

  test('a compaction sent again after a failure no longer counts as failed', async () => {
    const f = await standIn()
    try {
      const task = await f.send('primary')
      const compaction = await f.send('compaction')
      await f.fail('compaction', 'status')
      await f.retry(true)
      expect(await f.send('compaction')).toBe(compaction)
      await f.retry(true)
      expect(await f.send('primary')).toBe(task)
    } finally {
      await f.native.dispose()
    }
  })

  test('a second hook is about the request whose hook is not running yet', async () => {
    const f = await standIn()
    try {
      const task = await f.send('primary')
      const compaction = await f.send('compaction')
      const release = Promise.withResolvers<void>()
      f.onRetry(() => release.promise)
      const first = f.retry(true)
      f.onRetry(async () => {})
      await f.retry(true)
      release.resolve()
      await first
      expect(await f.send('compaction')).toBe(compaction)
      expect(await f.send('primary')).toBe(task)
      expect(f.ended).toEqual([])
    } finally {
      await f.native.dispose()
    }
  })

  test('common-auth moves the hook to the compaction, and the end of the wrongly guessed task does not stop it', async () => {
    const f = await standIn()
    try {
      const compaction = await f.send('compaction')
      const task = await f.send('primary')
      const decided = Promise.withResolvers<void>()
      f.onRetry(async () => {
        await decided.promise
        expect(await f.choose('compaction')).toBe('main')
      })
      // Neither is known to have failed, so the task is the first guess.
      const retry = f.retry(true)
      await f.goIdle()
      expect(f.ended).toEqual([task])
      decided.resolve()
      expect(await retry).toMatchObject({ retry: true })
      expect(f.choices.at(-1)).toEqual({
        kind: 'compaction',
        id: compaction,
        stopped: false,
      })
      expect(await f.send('compaction')).toBe(compaction)
      expect(await f.send('primary')).not.toBe(task)
    } finally {
      await f.native.dispose()
    }
  })

  test('a declined retry that common-auth decided for the compaction ends only the compaction', async () => {
    const f = await standIn()
    try {
      await f.send('primary')
      const compaction = await f.send('compaction')
      f.onRetry(async () => void (await f.choose('compaction')))
      expect(await f.retry(false)).toEqual({ retry: false })
      expect(f.ended).toEqual([compaction])
    } finally {
      await f.native.dispose()
    }
  })

  test('a compaction that ended before common-auth named it stops the hook', async () => {
    const f = await standIn()
    try {
      const task = await f.send('primary')
      const compaction = await f.send('compaction')
      const decided = Promise.withResolvers<void>()
      f.onRetry(async () => {
        await decided.promise
        await f.choose('compaction')
      })
      const retry = f.retry(true)
      const next = await f.send('compaction')
      expect(next).not.toBe(compaction)
      decided.resolve()
      expect(await retry).toEqual({ retry: false })
      expect(f.ended).toEqual([compaction])
      // The newer compaction and the task keep their records.
      expect(await f.send('primary')).not.toBe(task)
      expect(f.ended).toEqual([compaction, task])
    } finally {
      await f.native.dispose()
    }
  })
})
