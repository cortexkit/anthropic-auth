import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import {
  type CacheKeepRealTurn,
  clampHostRetryMs,
  hostRetryResponse,
  type RoutingRefusalError,
  runWithRequestSignal,
  withCacheKeepRealTurn,
  withSessionCacheReportHandoff,
} from '@cortexkit/anthropic-auth-core'
import {
  type InstallOpenCode2AuthOptions,
  installOpenCode2Auth,
  type OpenCode2AuthInstallation,
  type OpenCode2HookContext,
  placeholderSecret,
} from '@cortexkit/common-auth/opencode2'
import type { Plugin } from '@opencode/plugin'
import {
  createNativeAnthropicAdapter,
  type NativeAnthropicAdapterDeps,
  type NativeAnthropicAttemptData,
} from './adapter'
import { isRetryRoutingRefusal, isTerminalPoolHold } from './source'

export interface NativeAnthropicInstallation<Q, P> {
  readonly installation: OpenCode2AuthInstallation<
    Q,
    NativeAnthropicAttemptData<P>
  >
  readonly forgetSession: (sessionID: string) => void
  readonly drain: () => Promise<void>
  readonly dispose: () => Promise<void>
}

/**
 * The shared installer removes request records on session deletion. Also cancel
 * the adapter's pending credential lookup and body preparation: removing a
 * record alone cannot stop an asynchronous callback from returning a token.
 */
export async function installNativeAnthropic<Q, P>(
  ctx: OpenCode2HookContext,
  deps: NativeAnthropicAdapterDeps<Q, P> & {
    onSessionDeleted?: (sessionID: string) => void
  },
  ownership: NonNullable<InstallOpenCode2AuthOptions['gateOnPlaceholder']>,
): Promise<NativeAnthropicInstallation<Q, P>> {
  const native = createNativeAnthropicAdapter(deps)
  const endings = new Set<Promise<void>>()
  const requestFinisher = new AsyncLocalStorage<{
    finish: () => void
    hostAttempt: number
    hostRequestId: string
    paidRequestId: string | null
    tracked: { request: LiveRequest; send: object }
    discardQuotaStop?: () => void
    preserveCache?: () => boolean
    route?: string
    attemptId?: string
  }>()
  const retryWait = new AsyncLocalStorage<{
    hostRequestId: string
    paidRequestId: string | null
    terminalDelay?: number
    refusal?: RoutingRefusalError
  }>()
  const retryScopeKey = (input: {
    sessionID: string
    agent: string
    model: { providerID: string; id: string }
  }) =>
    JSON.stringify([
      input.sessionID,
      input.agent,
      input.model.providerID,
      input.model.id,
    ])
  type HostRequest = { sessionID: string; id: string; kind: string }
  type LiveRequest = HostRequest & {
    scope: string
    paid: boolean
    send?: object
    settled?: true
  }
  const hostRequests = new Map<string, Map<string, LiveRequest>>()
  const attemptRequests = new WeakMap<
    NativeAnthropicAttemptData<P>,
    { request: LiveRequest; send: object }
  >()
  // Keep the host's scope-based subscription routing even when a paid retry
  // cannot be attributed to an individual request.
  const nextHostAttempts = new Map<string, HostRequest & { attempt: number }>()
  const routingRequests = new Map<string, HostRequest>()
  const maxRoutingScopes = 512
  type PaidRetries = Pick<HostRequest, 'sessionID' | 'kind'> & {
    deciding: number
    pending: number
    request?: LiveRequest
  }
  const nextPaidAttempts = new Map<string, PaidRetries>()
  const releasePaidRetries = (key: string, retries: PaidRetries) => {
    if (
      !retries.deciding &&
      !retries.pending &&
      nextPaidAttempts.get(key) === retries
    )
      nextPaidAttempts.delete(key)
  }
  const onlyLiveRequest = (key: string) => {
    const requests = hostRequests.get(key)
    return requests?.size === 1 ? requests.values().next().value : undefined
  }
  const beginRequest = (key: string, input: HostRequest, paid: boolean) => {
    let requests = hostRequests.get(key)
    if (!requests) {
      requests = new Map()
      hostRequests.set(key, requests)
    }
    const request: LiveRequest = { ...input, scope: key, paid }
    requests.set(request.id, request)
    if (paid) deps.source.beginRequest?.(request.sessionID, request.id)
    return request
  }
  const endRequest = (request: LiveRequest, preserveRouting?: true) => {
    const requests = hostRequests.get(request.scope)
    if (requests?.get(request.id) !== request) return
    requests.delete(request.id)
    if (!requests.size) hostRequests.delete(request.scope)
    if (!request.paid) return
    if (preserveRouting)
      deps.source.endRequest?.(request.sessionID, request.id, {
        preserveRouting,
      })
    else deps.source.endRequest?.(request.sessionID, request.id)
  }
  const noPaidRoute = () => deps.source.hasConfiguredPaidRoute?.() === false
  // Without a paid route, retain only the last send in each scope and use
  // the same scope limit as subscription routing.
  const trimSubscriptionOnlyRequests = (request: LiveRequest) => {
    const requests = hostRequests.get(request.scope)
    if (!requests) return
    for (const old of requests.values())
      if (old !== request) endRequest(old, true)
    hostRequests.delete(request.scope)
    hostRequests.set(request.scope, requests)
    while (hostRequests.size > maxRoutingScopes) {
      const oldest = hostRequests.values().next()
      if (oldest.done) break
      for (const old of oldest.value.values()) endRequest(old, true)
    }
  }
  const settleRequest = ({
    request,
    send,
  }: {
    request: LiveRequest
    send: object
  }) => {
    const requests = hostRequests.get(request.scope)
    if (
      requests?.get(request.id) !== request ||
      request.send !== send ||
      request.settled
    )
      return
    request.settled = true
    if (noPaidRoute()) {
      const latest = [...requests.values()].at(-1)
      if (latest) trimSubscriptionOnlyRequests(latest)
      return
    }
    // The host can still ask to retry. Keep recent failures in the order
    // they settled, without retaining every request that never retries.
    requests.delete(request.id)
    requests.set(request.id, request)
    const settled = [...requests.values()].filter((item) => item.settled)
    for (const old of settled.slice(0, -4)) endRequest(old, true)
  }
  // Idle drops the list of tried paid keys even for non-primary sends. Those
  // sends can still retry a subscription, so preserve their subscription state.
  const endRequests = (
    sessionID: string,
    ends: (request: Pick<HostRequest, 'kind'>) => boolean,
  ) => {
    const routingIds = new Set<string>()
    for (const [key, next] of nextHostAttempts)
      if (next.sessionID === sessionID && ends(next)) {
        nextHostAttempts.delete(key)
        routingIds.add(next.id)
      }
    for (const [key, request] of routingRequests)
      if (request.sessionID === sessionID && ends(request)) {
        routingRequests.delete(key)
        routingIds.add(request.id)
      }
    for (const id of routingIds)
      deps.source.clearRequestRouting?.(sessionID, id)
    for (const [key, next] of nextPaidAttempts) {
      if (next.sessionID !== sessionID) continue
      if (ends(next)) nextPaidAttempts.delete(key)
      else next.request = undefined
    }
    for (const requests of hostRequests.values())
      for (const request of requests.values())
        if (request.sessionID === sessionID)
          endRequest(request, ends(request) ? undefined : true)
  }
  const forgetHostAttempts = (sessionID: string) => {
    for (const [key, next] of nextHostAttempts)
      if (next.sessionID === sessionID) nextHostAttempts.delete(key)
    for (const [key, request] of routingRequests)
      if (request.sessionID === sessionID) routingRequests.delete(key)
    for (const [key, next] of nextPaidAttempts)
      if (next.sessionID === sessionID) nextPaidAttempts.delete(key)
    for (const [key, requests] of hostRequests)
      if (requests.values().next().value?.sessionID === sessionID)
        hostRequests.delete(key)
  }
  const attemptFinishers = new Map<string, () => void>()
  const responseCleanups = new WeakMap<Request, () => void>()
  const adapter: typeof native.adapter = {
    ...native.adapter,
    async chooseAccount(input) {
      const retry = retryWait.getStore()
      const request = requestFinisher.getStore() ?? retry
      try {
        const choice = await native.adapter.chooseAccount(
          input,
          request?.hostRequestId,
          request?.paidRequestId,
        )
        if (retry && isTerminalPoolHold(choice))
          retry.terminalDelay = choice.hold.delayMs
        return choice
      } catch (error) {
        if (!retry || !isRetryRoutingRefusal(error)) throw error
        // Common-auth catches chooser errors in retry hooks and leaves the
        // host's retry in place. Stop it to surface the routing refusal.
        retry.refusal = error
        return { hostRetry: 'veto' }
      }
    },
    // Credential lookup belongs to the same logical request as the choice, so
    // the source applies that request's removed logins and routing hold.
    accountHeaders: (input) => {
      const request = requestFinisher.getStore() ?? retryWait.getStore()
      return native.adapter.accountHeaders(
        input,
        request?.hostRequestId,
        request?.paidRequestId,
      )
    },
    rewriteRequest(input) {
      const request = requestFinisher.getStore()
      if (request) {
        native.bindHostAttempt(
          input.attempt,
          request.hostAttempt,
          request.hostRequestId,
        )
        const data = input.attempt.data
        if (data) {
          attemptRequests.set(data, request.tracked)
          request.discardQuotaStop = () => native.discardQuotaStopMessage(data)
          request.preserveCache = () => native.preservesCacheTemplate(data)
        }
        request.route = input.attempt.data?.route
        request.attemptId = input.attempt.attemptId
        attemptFinishers.set(input.attempt.attemptId, request.finish)
      }
      return native.adapter.rewriteRequest?.(input)
    },
    onAttemptEnd(attempt, outcome, hook) {
      const pending = (async () => {
        try {
          await native.adapter.onAttemptEnd?.(attempt, outcome, hook)
        } finally {
          const tracked = attempt.data && attemptRequests.get(attempt.data)
          if (tracked && tracked.request.send === tracked.send) {
            if (
              !outcome.limit &&
              !outcome.error &&
              outcome.status !== undefined &&
              outcome.status >= 200 &&
              outcome.status < 300
            )
              endRequest(tracked.request, true)
            else settleRequest(tracked)
          }
          const finish = attemptFinishers.get(attempt.attemptId)
          attemptFinishers.delete(attempt.attemptId)
          // A body-less OAuth response can end before http.response decides
          // whether to track its cache prefix. That hook's finally closes the
          // real-turn lease after the tracking decision.
          if (
            attempt.data?.route !== 'oauth' ||
            outcome.status === undefined ||
            outcome.status >= 400 ||
            outcome.error
          ) {
            try {
              finish?.()
            } catch {}
          }
        }
      })()
      endings.add(pending)
      void pending.finally(() => endings.delete(pending)).catch(() => {})
      return pending
    },
  }
  // Join local cleanup and real-turn finishers. The adapter stops waiting on
  // optional diagnostics when the installer aborts; source publications drain
  // separately from the hook.
  const drain = async () => {
    await Promise.allSettled([...endings])
  }
  const requestTurns = new WeakMap<Request, () => void>()
  const hook: Plugin.Context['session']['hook'] = (name, callback, options) => {
    return ctx.session.hook(
      name,
      async (draft) => {
        if (name === 'http.response') {
          return withSessionCacheReportHandoff(async () => {
            let accepted = false
            try {
              const result = await callback(draft)
              accepted = true
              return result
            } finally {
              if ('request' in draft && draft.request instanceof Request) {
                responseCleanups.get(draft.request)?.()
                responseCleanups.delete(draft.request)
                try {
                  const response =
                    'response' in draft && draft.response instanceof Response
                      ? draft.response
                      : undefined
                  deps.source.onResponseHandedToHost?.(
                    draft.request,
                    accepted && response
                      ? native.acceptedResponse(response)
                      : undefined,
                  )
                } catch {
                  /* Reporting never changes the host response. */
                }
              }
              if ('response' in draft && draft.response instanceof Response)
                draft.response = hostRetryResponse(draft.response)
              if ('request' in draft && draft.request instanceof Request) {
                try {
                  requestTurns.get(draft.request)?.()
                } catch {}
              }
            }
          })()
        }
        if (name === 'retry' && 'decision' in draft) {
          const previous = draft.decision
          const key = retryScopeKey(draft)
          const routingRequest = routingRequests.get(key)
          // The retry hook carries no request identity. If two hooks overlap
          // or queue retries, neither can vouch for a paid request's history.
          const existing = nextPaidAttempts.get(key)
          const request = existing ? undefined : onlyLiveRequest(key)
          const send = request?.send
          const retries = existing ?? {
            sessionID: draft.sessionID,
            kind: request?.kind ?? routingRequest?.kind ?? 'primary',
            deciding: 0,
            pending: 0,
            request,
          }
          if (existing) retries.request = undefined
          retries.deciding++
          nextPaidAttempts.set(key, retries)
          const wait: NonNullable<ReturnType<typeof retryWait.getStore>> = {
            hostRequestId: routingRequest?.id ?? randomUUID(),
            get paidRequestId() {
              return request?.paid &&
                retries.request === request &&
                onlyLiveRequest(key) === request
                ? request.id
                : null
            },
          }
          try {
            const result = await retryWait.run(wait, () => callback(draft))
            const exact =
              request &&
              retries.request === request &&
              onlyLiveRequest(key) === request &&
              send === request.send
                ? request
                : undefined
            nextHostAttempts.delete(key)
            if (draft.decision.retry) {
              // The installer must have accepted the locally marked pool hold.
              if (
                draft.decision === previous ||
                draft.decision.delay !== wait.terminalDelay
              )
                draft.decision.delay = clampHostRetryMs(draft.decision.delay)
              nextHostAttempts.set(key, {
                sessionID: draft.sessionID,
                attempt: draft.attempt,
                id: wait.hostRequestId,
                kind: routingRequest?.kind ?? 'primary',
              })
              retries.pending++
              retries.request = exact
              while (nextHostAttempts.size > maxRoutingScopes) {
                const first = nextHostAttempts.keys().next().value
                if (first !== undefined) {
                  nextHostAttempts.delete(first)
                  if (noPaidRoute()) nextPaidAttempts.delete(first)
                }
              }
            } else {
              // The host sends this request no more.
              if (
                routingRequest &&
                routingRequests.get(key) === routingRequest
              ) {
                routingRequests.delete(key)
                deps.source.clearRequestRouting?.(
                  draft.sessionID,
                  routingRequest.id,
                )
              }
              if (exact) endRequest(exact)
            }
            if (wait.refusal) throw wait.refusal
            return result
          } finally {
            retries.deciding--
            releasePaidRetries(key, retries)
          }
        }
        if (name !== 'http.request') return callback(draft)
        // Account choice runs inside http.request, before the host can send it.
        // Keep the signal request-local even when a session has concurrent turns.
        const signal =
          'request' in draft && draft.request instanceof Request
            ? draft.request.signal
            : undefined
        const input = draft as {
          sessionID: string
          agent: string
          kind: 'primary'
          model: { providerID: string; id: string }
          request: Request
        }
        let turn: CacheKeepRealTurn | undefined
        let finalRequest: Request | undefined
        let completion: NonNullable<ReturnType<typeof requestFinisher.getStore>>
        const finish = () => {
          try {
            if (completion?.preserveCache?.()) turn?.pause()
            else turn?.finish()
          } catch {}
          signal?.removeEventListener('abort', finish)
          if (completion?.attemptId)
            attemptFinishers.delete(completion.attemptId)
          if (finalRequest) requestTurns.delete(finalRequest)
        }
        // Retry hooks expose the host count; response hooks do not. Consume
        // it once for the next send, including retries unrelated to quota.
        const key = retryScopeKey(input)
        const next = nextHostAttempts.get(key)
        const nextPaid = nextPaidAttempts.get(key)
        const hostAttempt = next?.attempt ?? 1
        const hostRequestId = next?.id ?? randomUUID()
        nextHostAttempts.delete(key)
        const resumed =
          nextPaid?.pending === 1 && !nextPaid.deciding
            ? nextPaid.request
            : undefined
        if (nextPaid?.pending) {
          nextPaid.pending--
          releasePaidRetries(key, nextPaid)
        }
        // Another send can consume the pending paid retry entry because the
        // host supplies no request identity. Without that entry, a send cannot
        // start a paid history while another request is live. If the send that
        // took the entry already succeeded, no live record remains to check.
        const request =
          resumed && onlyLiveRequest(key) === resumed
            ? resumed
            : beginRequest(
                key,
                {
                  sessionID: input.sessionID,
                  id: next || nextPaid ? randomUUID() : hostRequestId,
                  kind: input.kind,
                },
                !next && !nextPaid && !hostRequests.has(key),
              )
        if (noPaidRoute()) trimSubscriptionOnlyRequests(request)
        const send = {}
        request.send = send
        request.settled = undefined
        // Account selection and its eventual HTTP send share the same id;
        // the retry hook keeps it when the host asks to send the request again.
        const replaced = routingRequests.get(key)
        if (replaced && replaced.id !== hostRequestId)
          deps.source.clearRequestRouting?.(replaced.sessionID, replaced.id)
        routingRequests.delete(key)
        routingRequests.set(key, {
          sessionID: input.sessionID,
          id: hostRequestId,
          kind: input.kind,
        })
        if (routingRequests.size > maxRoutingScopes) {
          const oldest = routingRequests.keys().next()
          if (!oldest.done) routingRequests.delete(oldest.value)
        }
        completion = {
          finish,
          hostAttempt,
          hostRequestId,
          paidRequestId: request.paid ? request.id : null,
          tracked: { request, send },
        }
        try {
          // common-auth scopes these hooks to Anthropic. Other providers never
          // reach this observer, so their turns cannot invalidate a warm target.
          if (input.model.providerID === 'anthropic') {
            turn = deps.source.beginRealTurn?.({
              sessionID: input.sessionID,
              providerID: input.model.providerID,
              modelID: input.model.id,
              agent: input.agent,
              kind: input.kind,
            })
            if (
              ownership.credential(input.request.headers) !==
              placeholderSecret('anthropic')
            )
              finish()
          }
        } catch {
          finish()
        }
        signal?.addEventListener('abort', finish, { once: true })
        if (signal?.aborted) finish()
        let completed = false
        try {
          const result = await runWithRequestSignal(signal, () =>
            requestFinisher.run(completion, () =>
              withCacheKeepRealTurn(turn, async () => callback(draft)),
            ),
          )
          completed = true
          if (completion.discardQuotaStop)
            responseCleanups.set(input.request, completion.discardQuotaStop)
          if (turn) {
            finalRequest = input.request
            requestTurns.set(finalRequest, finish)
          }
          return result
        } finally {
          if (!completed) settleRequest(completion.tracked)
          if (!completed || completion.route !== 'oauth') finish()
        }
      },
      options,
    )
  }
  const abort = new AbortController()
  let installation: OpenCode2AuthInstallation<Q, NativeAnthropicAttemptData<P>>
  try {
    installation = await installOpenCode2Auth(
      { session: { hook }, event: ctx.event },
      adapter,
      {
        logger: deps.log,
        gateOnPlaceholder: ownership,
      },
    )
  } catch (error) {
    // The shared installer rolls back its hooks; the adapter owns its callbacks.
    native.dispose()
    throw error
  }

  const forgetSession = (sessionID: string) => {
    forgetHostAttempts(sessionID)
    native.forgetSession(sessionID)
    installation.forgetSession(sessionID)
  }
  // Cancel pending credential and policy callbacks as well as removing the
  // shared installer's records for this session.
  const events = ctx.event
  const sessionListener = events
    ? (async () => {
        try {
          for await (const event of events.subscribe({
            signal: abort.signal,
            types: ['session.deleted', 'session.idle', 'session.status'],
          })) {
            if (event.type === 'session.deleted') {
              forgetSession(event.data.sessionID)
              deps.onSessionDeleted?.(event.data.sessionID)
            }
            if (
              event.type === 'session.idle' ||
              (event.type === 'session.status' &&
                event.data.status.type === 'idle')
            ) {
              // The session's own run has ended. An auxiliary request, such
              // as a title, may still retry using subscriptions.
              endRequests(
                event.data.sessionID,
                (request) => request.kind === 'primary',
              )
              deps.source.forgetTurn?.(event.data.sessionID)
            }
          }
        } catch (error) {
          if (!abort.signal.aborted)
            deps.log?.warn('stopped listening for session deletion', {
              error: error instanceof Error ? error.name : 'unknown',
            })
        }
      })()
    : Promise.resolve()
  // The interrupted event is newer than the events above. It has its own
  // subscription so that a host which refuses an event type it does not know
  // ends only this listener, and deletion and idle cleanup keep running.
  const interruptedListener = events
    ? (async () => {
        try {
          for await (const event of events.subscribe({
            signal: abort.signal,
            types: ['session.execution.interrupted'],
          })) {
            // An interrupted run abandons every retry the host scheduled for
            // the session, whatever the request's kind. Hosts older than
            // OpenCode 2.2.0 ignore `types` and deliver every event here too.
            if (event.type === 'session.execution.interrupted')
              endRequests(event.data.sessionID, () => true)
          }
        } catch (error) {
          if (!abort.signal.aborted)
            deps.log?.debug?.('not listening for interrupted runs', {
              error: error instanceof Error ? error.name : 'unknown',
            })
        }
      })()
    : Promise.resolve()

  let cleanup: Promise<void> | undefined
  return {
    installation,
    forgetSession,
    drain,
    dispose() {
      if (cleanup) return cleanup
      // Cancel credential callbacks before awaiting hook removal, so a
      // callback that finishes during cleanup cannot return a usable token.
      native.dispose()
      nextHostAttempts.clear()
      nextPaidAttempts.clear()
      routingRequests.clear()
      hostRequests.clear()
      abort.abort()
      cleanup = (async () => {
        await installation.dispose()
        await Promise.all([sessionListener, interruptedListener])
        await drain()
      })()
      return cleanup
    },
  }
}
