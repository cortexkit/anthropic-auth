import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import {
  type CacheKeepRealTurn,
  CatalogTrustRefusal,
  clampHostRetryMs,
  errorSummary,
  hostRetryResponse,
  runWithRequestSignal,
  withCacheKeepRealTurn,
  withCatalogTrustRefusal,
  withSessionCacheReportHandoff,
} from '@cortexkit/anthropic-auth-core'
import { hasVaultHost } from '@cortexkit/common-auth/claustrum'
import {
  type InstallOpenCode2AuthOptions,
  installOpenCode2Auth,
  type OpenCode2AuthInstallation,
  type OpenCode2HookContext,
  placeholderSecret,
  type RequestKind,
  type RequestScope,
} from '@cortexkit/common-auth/opencode2'
import type { Plugin } from '@opencode/plugin'
import {
  createNativeAnthropicAdapter,
  type NativeAnthropicAdapterDeps,
  type NativeAnthropicAttemptData,
} from './adapter'
import { createInstallerLog } from './installer-log'
import { isRetryRefusal, terminalPoolDelay } from './source'

export interface NativeAnthropicInstallation<Q, P> {
  readonly installation: OpenCode2AuthInstallation<
    Q,
    NativeAnthropicAttemptData<P>
  >
  readonly forgetSession: (sessionID: string) => void
  readonly drain: () => Promise<void>
  readonly dispose: () => Promise<void>
}

/** The request kinds that OpenCode asks its retry hook about. */
const RETRIED_KINDS = ['primary', 'compaction'] as const
const REQUEST_KINDS = [...RETRIED_KINDS, 'title', 'generate'] as const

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
  type RequestCompletion = {
    finish: () => void
    hostAttempt: number
    hostRequestId: string
    hostRequest: HostRequest
    canAnswerLocalLimit: boolean
    localReply?: boolean
    confirmPersistence?: () => void
    discardQuotaStop?: () => void
    preserveCache?: () => boolean
    route?: string
    attemptId?: string
  }
  const requestFinisher = new AsyncLocalStorage<RequestCompletion>()
  const retryWait = new AsyncLocalStorage<RunningRetry>()
  // OpenCode runs a compaction and generated text under the session's own agent
  // and usually its model, and a compaction can be open next to the main task.
  // The kind keeps their records apart.
  const retryScopeKey = (
    input: {
      sessionID: string
      agent: string
      model: { providerID: string; id: string }
    },
    kind: RequestKind,
  ) =>
    JSON.stringify([
      input.sessionID,
      input.agent,
      input.model.providerID,
      input.model.id,
      kind,
    ])
  // A request's identity, kept per retry scope so the host's retries of it
  // reuse its id. `kind` is the host's request kind: only a primary request
  // belongs to the run whose end the session's idle status reports. Every send
  // gets a new record, so `failed` always speaks of the latest one.
  type HostRequest = {
    sessionID: string
    id: string
    kind: RequestKind
    failed?: boolean
    firstChoiceAt?: number
  }
  const nextHostAttempts = new Map<string, HostRequest & { attempt: number }>()
  const hostRequests = new Map<string, HostRequest>()
  // Tells which record a finished attempt was sent for.
  const attemptRequests = new WeakMap<object, HostRequest>()
  // OpenCode's retry hook gets no abort signal, and choosing an account in it
  // can wait for minutes. A running hook is listed here from its first
  // synchronous step, so ending its request stops the choice at any point.
  //
  // The hook doesn't name the request kind either. `request` starts as a guess
  // and changes when common-auth calls the adapter for another kind. Each kind
  // therefore has its own stop signal from the start: an end that arrives before
  // that call stops the hook only when it was about the hook's real request.
  type RetriedRequest = {
    readonly kind: RequestKind
    readonly id: string
    readonly record?: HostRequest
    readonly stop: AbortController
  }
  type RetriedRequests = Readonly<Record<RequestKind, RetriedRequest>>
  type RunningRetry = {
    readonly sessionID: string
    readonly agent: string
    readonly modelID: string
    readonly requests: RetriedRequests
    request: RetriedRequest
    terminalDelay?: number
    refusal?: Error
  }
  const runningRetries = new Set<RunningRetry>()
  /** Guesses which of the scope's requests a starting retry hook is about. */
  const guessRetriedKind = (requests: RetriedRequests): RequestKind => {
    const record = (kind: RequestKind) => requests[kind].record
    if (!RETRIED_KINDS.some(record))
      return REQUEST_KINDS.find(record) ?? 'primary'
    const deciding = new Set(
      [...runningRetries].map((running) => running.request.id),
    )
    const waiting = RETRIED_KINDS.filter((kind) => {
      const id = record(kind)?.id
      return id !== undefined && !deciding.has(id)
    })
    if (waiting.length === 2)
      return record('compaction')?.failed && !record('primary')?.failed
        ? 'compaction'
        : 'primary'
    // When a hook already runs for every recorded request, this one is about a
    // request without a record. It must not take over a recorded one's id.
    return (
      waiting[0] ?? RETRIED_KINDS.find((kind) => !record(kind)) ?? 'primary'
    )
  }
  /**
   * The running retry hook an adapter callback belongs to, now set to the
   * request kind that common-auth decided on. A callback for another agent or
   * model can't be about the request this hook was called for, so it changes
   * nothing.
   */
  const retryFor = (scope: RequestScope) => {
    const retry = retryWait.getStore()
    if (
      retry &&
      scope.sessionID === retry.sessionID &&
      scope.agent === retry.agent &&
      scope.modelID === retry.modelID
    )
      retry.request = retry.requests[scope.kind]
    return retry
  }
  const endRequest = (sessionID: string, id: string) => {
    for (const running of runningRetries)
      for (const request of Object.values(running.requests))
        if (request.id === id) request.stop.abort()
    deps.source.endRequest?.(sessionID, id)
  }
  // The host will not send these requests again, so the source drops the
  // removed logins and routing hold that only their retries could use.
  const endRequests = (
    sessionID: string,
    ends: (request: { kind: RequestKind }) => boolean,
  ) => {
    const ended = new Set<string>()
    for (const [key, next] of nextHostAttempts)
      if (next.sessionID === sessionID && ends(next)) {
        nextHostAttempts.delete(key)
        ended.add(next.id)
      }
    for (const [key, request] of hostRequests)
      if (request.sessionID === sessionID && ends(request)) {
        hostRequests.delete(key)
        ended.add(request.id)
      }
    for (const running of runningRetries) {
      if (running.sessionID !== sessionID) continue
      for (const request of Object.values(running.requests))
        if (ends(request)) request.stop.abort()
      if (ends(running.request)) ended.add(running.request.id)
    }
    for (const id of ended) endRequest(sessionID, id)
  }
  const forgetHostAttempts = (sessionID: string) => {
    for (const running of runningRetries)
      if (running.sessionID === sessionID)
        for (const request of Object.values(running.requests))
          request.stop.abort()
    for (const [key, next] of nextHostAttempts)
      if (next.sessionID === sessionID) nextHostAttempts.delete(key)
    for (const [key, request] of hostRequests)
      if (request.sessionID === sessionID) hostRequests.delete(key)
  }
  const attemptFinishers = new Map<string, () => void>()
  const responseCleanups = new WeakMap<Request, () => void>()
  // Retry choices share an abort signal. Only the choice id names the request
  // that owns the reservation, even when another request triggers its release.
  const choiceRequests = new Map<string, { hostRequestId?: string }>()
  const adapter: typeof native.adapter = {
    ...native.adapter,
    async chooseAccount(input) {
      const retry = retryFor(input)
      const stopped = retry?.request.stop.signal
      const request = requestFinisher.getStore()
      const requestId = request?.hostRequestId ?? retry?.request.id
      // Replacing a login keeps the time already spent choosing for this request.
      const owner = request?.hostRequest ?? retry?.request.record
      const firstChoiceAt = owner?.firstChoiceAt ?? Date.now()
      if (owner) owner.firstChoiceAt = firstChoiceAt
      try {
        const choice = await native.adapter.chooseAccount(
          {
            ...input,
            ...((input.rerouteFrom?.limit.status === 401 ||
              input.unavailableAccountId !== undefined) && { firstChoiceAt }),
            ...(stopped && {
              signal: input.signal
                ? AbortSignal.any([input.signal, stopped])
                : stopped,
            }),
          },
          requestId,
          request?.canAnswerLocalLimit,
        )
        if (retry) retry.terminalDelay = terminalPoolDelay(choice)
        if (
          input.choiceId &&
          (typeof choice === 'string' || (choice && 'hold' in choice))
        ) {
          choiceRequests.set(input.choiceId, {
            hostRequestId: requestId,
          })
          if (choiceRequests.size > 512) {
            const oldest = choiceRequests.keys().next().value
            if (oldest !== undefined) choiceRequests.delete(oldest)
          }
        }
        if (request && typeof choice === 'object' && 'rateLimited' in choice)
          request.localReply = true
        return choice
      } catch (error) {
        if (stopped?.aborted) return { hostRetry: 'veto' }
        if (
          !retry ||
          !(isRetryRefusal(error) || error instanceof CatalogTrustRefusal)
        )
          throw error
        // Common-auth catches chooser errors in retry hooks and leaves the
        // host's retry in place. Stop it to surface the refusal.
        retry.refusal = error
        return { hostRetry: 'veto' }
      }
    },
    // Credential lookup belongs to the same logical request as the choice, so
    // the source applies that request's removed logins and routing hold.
    accountHeaders: (request) =>
      native.adapter.accountHeaders(
        request,
        requestFinisher.getStore()?.hostRequestId ??
          retryFor(request)?.request.id,
      ),
    // These callbacks don't take the request id, but one of them can be the
    // first that names the kind the running retry hook is about.
    limitFromError(error, attempt, hook) {
      retryFor(attempt)
      return native.adapter.limitFromError?.(error, attempt, hook)
    },
    async retrySameAccount(input) {
      retryFor(input)
      return native.adapter.retrySameAccount?.(input)
    },
    dropChoice(input) {
      if (!input.choiceId) return
      const owner = choiceRequests.get(input.choiceId)
      if (!owner) return
      choiceRequests.delete(input.choiceId)
      return native.adapter.dropChoice?.(input, owner.hostRequestId)
    },
    dropSameAccountRetry(input) {
      retryFor(input)
      return native.adapter.dropSameAccountRetry?.(input)
    },
    rewriteRequest(input) {
      const request = requestFinisher.getStore()
      if (request) {
        request.confirmPersistence?.()
        native.bindHostAttempt(
          input.attempt,
          request.hostAttempt,
          request.hostRequestId,
        )
        attemptRequests.set(input.attempt, request.hostRequest)
        const data = input.attempt.data
        if (data) {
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
      const request = attemptRequests.get(attempt)
      if (
        request &&
        ((outcome.status !== undefined && outcome.status >= 400) ||
          outcome.error?.reason === 'failed')
      )
        request.failed = true
      const pending = (async () => {
        try {
          await native.adapter.onAttemptEnd?.(attempt, outcome, hook)
        } finally {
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
  const localReplies = new WeakSet<Request>()
  const hook: Plugin.Context['session']['hook'] = (name, callback, options) => {
    return ctx.session.hook(
      name,
      async (draft) => {
        if (name === 'http.response') {
          // The installer owns the synthetic reply; it was not sent, so there
          // is no cache handoff or provider retry header to account for.
          if (
            'request' in draft &&
            draft.request instanceof Request &&
            localReplies.has(draft.request)
          )
            return callback(draft)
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
        if (name === 'retry') {
          if (!('decision' in draft)) return callback(draft)
          const previous = draft.decision
          const candidate = (kind: RequestKind): RetriedRequest => {
            const record = hostRequests.get(retryScopeKey(draft, kind))
            return {
              kind,
              id: record?.id ?? randomUUID(),
              record,
              stop: new AbortController(),
            }
          }
          const requests: RetriedRequests = {
            primary: candidate('primary'),
            compaction: candidate('compaction'),
            title: candidate('title'),
            generate: candidate('generate'),
          }
          const wait: RunningRetry = {
            sessionID: draft.sessionID,
            agent: draft.agent,
            modelID: draft.model.id,
            requests,
            request: requests[guessRetriedKind(requests)],
          }
          runningRetries.add(wait)
          let result: Awaited<ReturnType<typeof callback>>
          try {
            result = await retryWait.run(wait, () => callback(draft))
          } finally {
            runningRetries.delete(wait)
          }
          // Common-auth may have moved the hook to another request kind.
          const { request } = wait
          // The host sends nothing more for a stopped run. Without a recorded
          // retry, the next prompt starts a request of its own.
          if (request.stop.signal.aborted) draft.decision = { retry: false }
          const key = retryScopeKey(draft, request.kind)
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
              id: request.id,
              kind: request.kind,
              firstChoiceAt: request.record?.firstChoiceAt,
            })
            while (nextHostAttempts.size > 512) {
              const first = nextHostAttempts.keys().next().value
              if (first !== undefined) nextHostAttempts.delete(first)
            }
          } else if (
            request.record &&
            hostRequests.get(key) === request.record
          ) {
            // The host sends this request no more.
            hostRequests.delete(key)
            deps.source.endRequest?.(draft.sessionID, request.id)
          }
          if (wait.refusal) throw wait.refusal
          return result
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
          kind: RequestKind
          model: { providerID: string; id: string }
          request: Request
        }
        let turn:
          | (CacheKeepRealTurn & { confirmPersistence?: () => void })
          | undefined
        let finalRequest: Request | undefined
        let completion: RequestCompletion
        const finish = () => {
          try {
            if (completion.localReply) {
              // An earlier response accepted during account selection is
              // already superseded. Withdrawing doesn't undo that rejection.
              turn?.withdraw()
            } else {
              // Early failures still take their usual cache ownership, even
              // when they never reach the request rewrite.
              completion.confirmPersistence?.()
              if (completion.preserveCache?.()) turn?.pause()
              else turn?.finish()
            }
          } catch {}
          signal?.removeEventListener('abort', finish)
          if (completion?.attemptId)
            attemptFinishers.delete(completion.attemptId)
          if (finalRequest) requestTurns.delete(finalRequest)
        }
        // Retry hooks expose the host count; response hooks do not. Consume
        // it once for the next send, including retries unrelated to quota.
        const key = retryScopeKey(input, input.kind)
        const next = nextHostAttempts.get(key)
        const hostAttempt = next?.attempt ?? 1
        const hostRequestId = next?.id ?? randomUUID()
        nextHostAttempts.delete(key)
        // A new request replaces the one of its own kind before it, which the
        // host can no longer retry. Requests of other kinds stay open.
        const replaced = hostRequests.get(key)
        if (replaced && replaced.id !== hostRequestId)
          endRequest(replaced.sessionID, replaced.id)
        // Account selection and its eventual HTTP send share the same id;
        // the retry hook keeps it when the host asks to send the request again.
        hostRequests.delete(key)
        const hostRequest: HostRequest = {
          sessionID: input.sessionID,
          id: hostRequestId,
          kind: input.kind,
          firstChoiceAt: next?.firstChoiceAt,
        }
        hostRequests.set(key, hostRequest)
        if (hostRequests.size > 512) {
          const oldest = hostRequests.keys().next()
          if (!oldest.done) hostRequests.delete(oldest.value)
        }
        // Stock older hosts ignore a response assignment. Test the same draft
        // property as the installer before allowing the chooser to answer.
        const canAnswerLocalLimit =
          Object.hasOwn(draft, 'response') && !hasVaultHost()
        completion = {
          finish,
          hostAttempt,
          hostRequestId,
          hostRequest,
          canAnswerLocalLimit,
        }
        try {
          // common-auth scopes these hooks to Anthropic. Other providers never
          // reach this observer, so their turns cannot invalidate a warm target.
          if (input.model.providerID === 'anthropic') {
            turn = deps.source.beginRealTurn?.(
              {
                sessionID: input.sessionID,
                providerID: input.model.providerID,
                modelID: input.model.id,
                agent: input.agent,
                kind: input.kind,
              },
              canAnswerLocalLimit,
            )
            completion.confirmPersistence = turn?.confirmPersistence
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
              withCacheKeepRealTurn(turn, () =>
                withCatalogTrustRefusal(async () => callback(draft)),
              ),
            ),
          )
          completed = true
          if (completion.localReply) {
            localReplies.add(input.request)
            return result
          }
          if (completion.discardQuotaStop)
            responseCleanups.set(input.request, completion.discardQuotaStop)
          if (turn) {
            finalRequest = input.request
            requestTurns.set(finalRequest, finish)
          }
          return result
        } finally {
          if (!completed || completion.route !== 'oauth') finish()
        }
      },
      options,
    )
  }
  const abort = new AbortController()
  const installerLog = createInstallerLog(deps.log)
  let installation: OpenCode2AuthInstallation<Q, NativeAnthropicAttemptData<P>>
  try {
    installation = await installOpenCode2Auth(
      { session: { hook }, event: ctx.event },
      installerLog.watch(adapter),
      {
        logger: installerLog.logger,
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
              // Idle reports that the session's own run ended, so none of its
              // primary requests has a retry left. An auxiliary request, such
              // as a title, can still be waiting to retry and keeps its id,
              // removed logins and routing hold.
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
              ...errorSummary(error),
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
              ...errorSummary(error),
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
