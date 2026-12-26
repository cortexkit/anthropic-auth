import {
  CLAUDE_FABLE_MYTHOS_5_MODEL_SPECS,
  CLAUDE_HAIKU_5_5_CONTEXT_WINDOW,
  CLAUDE_HAIKU_5_5_LONG_CONTEXT_PRICING,
  CLAUDE_HAIKU_5_5_LONG_CONTEXT_THRESHOLD,
  CLAUDE_HAIKU_5_5_MAX_OUTPUT_TOKENS,
  CLAUDE_HAIKU_5_5_MODEL_ID,
  CLAUDE_HAIKU_5_5_PRICING,
  CLAUDE_OPUS_SONNET_5_6_MODEL_IDS,
  CLAUDE_SONNET_5_5_CONTEXT_WINDOW,
  CLAUDE_SONNET_5_5_MAX_OUTPUT_TOKENS,
  CLAUDE_SONNET_5_5_MODEL_ID,
  CLAUDE_SONNET_5_5_PRICING,
  createModelFactsReader,
  defaultAdaptiveEffort,
  getClaudeModelCapabilities,
  getClaudeModelCatalogue,
  isVaultHosted,
  logger,
  type NativeAccountSnapshot,
  type NativeCustodyClient,
  nativeAccountCanServe,
  readNativeEnrollmentMode,
  resolveClaudeModelCapabilities,
  sessionCacheActivity,
  startCatalogTrust,
} from '@cortexkit/anthropic-auth-core'
import type {
  Api,
  Context,
  Model,
  Provider,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai'
import type {
  ExtensionAPI,
  ExtensionContext,
  ProviderConfig,
} from '@earendil-works/pi-coding-agent'

import { registerCommands } from './commands.ts'
import { collectPiRequestEffortHistory } from './effort-history.ts'
import { piForkEffortSnapshots, piForkHeadSession } from './forks.ts'
import {
  forgetPiLaneStarts,
  isPiLaneStartMessage,
  stripPiLaneStartNonce,
} from './lane-start.ts'
import { applyPiModelFacts } from './model-facts.ts'
import {
  closePiNativeRuntime,
  getPiNativeRuntime,
  isNativeMigrationRequired,
} from './native.ts'
import { createPiNativeCommands } from './native-commands.ts'
import {
  getPiAccountStoragePath,
  PI_HOSTED_LOGIN_REFUSAL,
  requirePiNativeHostAuth,
} from './paths.ts'
import { CORTEXKIT_ANTHROPIC_MESSAGES_API } from './provider-api.ts'
import type { PiQuotaWaitOptions } from './quota-wait.ts'
import {
  beginPiPrimaryTurn,
  clearPiStickyQuotaRefusals,
  clearPiStickyQuotaRetries,
  endPiPrimaryTurn,
  forgetPiMessageThread,
  invalidatePiPrimaryModel,
  observePiCompaction,
  observePiUserPrompt,
  startPiCacheKeepSession,
  stopPiCacheKeep,
  streamCortexKitAnthropic,
  untrackPiCacheKeepTurn,
} from './stream.ts'

function textImageInput(): Array<'text' | 'image'> {
  return ['text', 'image']
}

/**
 * Refuses every Anthropic prompt with Core's migration message. Registered
 * only when startup found an install that offline setup has never migrated.
 * Pi checks a prompt's credentials after its input handlers run. Handling the
 * input here stops it before that check, which would otherwise answer with
 * Pi's generic missing-key text for a 1.x install whose Pi login is still
 * stored. Extension commands such as /claude run before input handlers, so
 * they stay reachable.
 */
function refuseUnmigratedPrompts(pi: ExtensionAPI, storagePath: string) {
  pi.on('input', async (_event, ctx) => {
    // Prompts for other providers do not use this install's accounts.
    if (ctx.model?.provider !== 'anthropic') return { action: 'continue' }
    const refusal = await getPiNativeRuntime(storagePath).migrationRefusal()
    if (!refusal) return { action: 'continue' }
    if (ctx.hasUI) ctx.ui.notify(refusal.message, 'error')
    else process.stderr.write(`${refusal.message}\n`)
    return { action: 'handled' }
  })
}

/** Pi rejects stored OAuth before calling our native provider. Report the Thalamus-owned slot refusal before Pi's generic authentication error, without inspecting or changing the slot at startup. */
function refuseHostedPiLoginPrompts(pi: ExtensionAPI) {
  pi.on('input', async (_event, ctx) => {
    if (ctx.model?.provider !== 'anthropic') return { action: 'continue' }
    try {
      if (!isVaultHosted()) return { action: 'continue' }
      await requirePiNativeHostAuth()
      return { action: 'continue' }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : PI_HOSTED_LOGIN_REFUSAL
      if (ctx.hasUI) ctx.ui.notify(message, 'error')
      else process.stderr.write(`${message}\n`)
      return { action: 'handled' }
    }
  })
}

function trackPiCacheKeepRoute(pi: ExtensionAPI) {
  pi.on('input', async (_event, ctx) => {
    try {
      if (ctx.model?.provider && ctx.model.provider !== 'anthropic')
        untrackPiCacheKeepTurn(ctx.sessionManager?.getSessionId())
    } catch {}
    return { action: 'continue' }
  })
}

export default async function cortexKitPiAnthropicAuth(
  pi: ExtensionAPI,
  options: {
    connectScoped?: () => Promise<NativeCustodyClient>
    quotaWait?: PiQuotaWaitOptions
  } = {},
) {
  startCatalogTrust()
  const modelFacts = await createModelFactsReader()
  const storagePath = getPiAccountStoragePath()
  const quotaWait = options.quotaWait
  const native = getPiNativeRuntime(storagePath, {
    ...(options.connectScoped && { connect: options.connectScoped }),
  })
  registerCommands(pi, createPiNativeCommands(storagePath))
  const effortSessionManagers = new Map<
    string,
    { manager: ExtensionContext['sessionManager']; loggedFallback?: true }
  >()
  const workingMessageBySession = new Map<string, (message?: string) => void>()

  function trackEffortSession(sessionId: string, ctx: ExtensionContext) {
    const previous = effortSessionManagers.get(sessionId)
    effortSessionManagers.delete(sessionId)
    effortSessionManagers.set(sessionId, {
      ...previous,
      manager: ctx.sessionManager,
    })
    const oldest = effortSessionManagers.keys().next().value
    if (effortSessionManagers.size > 128 && oldest !== undefined)
      effortSessionManagers.delete(oldest)
  }

  function requestEffortHistory(
    modelId: string,
    context: Context,
    options?: SimpleStreamOptions,
  ) {
    // Forks use the history of the retained head request instead of the live
    // session. Models without markers keep the provider's original request.
    if (!options?.sessionId || piForkHeadSession(options)) return undefined
    const capabilities = resolveClaudeModelCapabilities(modelId)
    if (!capabilities || capabilities.effortMarkers === 'none') return undefined
    const session = effortSessionManagers.get(options.sessionId)
    try {
      if (!session || session.manager.getSessionId() !== options.sessionId)
        return undefined
      // Pi can change thinking levels between requests in one turn. Read the
      // current branch, then map it to the context the host actually dispatched.
      const transitions = collectPiRequestEffortHistory(
        session.manager.getBranch(),
        context.messages,
        defaultAdaptiveEffort(modelId),
      )
      if (transitions.at(-1)?.beforeNewestUser && !session.loggedFallback) {
        session.loggedFallback = true
        logger.debug('pi-effort', 'Could not align Pi effort history', {
          sessionId: options.sessionId,
        })
      }
      return transitions
    } catch {
      // Older hosts may expose a different session shape. An unreadable
      // branch should cost the request its effort markers, not the reply.
      return undefined
    }
  }

  pi.on('session_start', async (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId()
    if (sessionId) {
      trackEffortSession(sessionId, ctx)
      void startPiCacheKeepSession(storagePath, sessionId)
    }
  })
  pi.on('turn_start', async (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId()
    // Older hosts may deliver their first turn before session_start. Both
    // hooks start the same detached restore; bookkeeping never delays a turn.
    if (sessionId) void startPiCacheKeepSession(storagePath, sessionId)
    beginPiPrimaryTurn(storagePath, sessionId)
    if (!sessionId) return
    trackEffortSession(sessionId, ctx)
    if (ctx.hasUI) {
      workingMessageBySession.set(sessionId, (message) => {
        if (ctx.sessionManager.getSessionId() === sessionId)
          ctx.ui.setWorkingMessage(message)
      })
      if (workingMessageBySession.size > 128) {
        const oldest = workingMessageBySession.keys().next().value
        if (oldest !== undefined) workingMessageBySession.delete(oldest)
      }
    }
  })
  pi.on('message_start', async (event, ctx) => {
    if (event.message.role !== 'user') return
    const sessionId = ctx.sessionManager.getSessionId()
    stripPiLaneStartNonce(event.message, sessionId)
    if (sessionId)
      observePiUserPrompt(
        storagePath,
        sessionId,
        isPiLaneStartMessage(event.message),
      )
  })
  pi.on('model_select', (event, ctx) => {
    if (
      event.previousModel?.id === event.model.id &&
      event.previousModel?.provider === event.model.provider
    )
      return
    const sessionId = ctx.sessionManager.getSessionId()
    if (sessionId) invalidatePiPrimaryModel(storagePath, sessionId)
  })
  pi.on('session_compact', (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId()
    if (sessionId) observePiCompaction(sessionId)
  })
  pi.on('agent_settled', async (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId()
    endPiPrimaryTurn(storagePath, sessionId)
    if (sessionId) clearPiStickyQuotaRetries(storagePath, sessionId)
  })
  pi.on('session_shutdown', async (_event, ctx) => {
    native.prime?.stop()
    const sessionId = ctx.sessionManager.getSessionId()
    endPiPrimaryTurn(storagePath, sessionId, true)
    if (sessionId) {
      clearPiStickyQuotaRetries(storagePath, sessionId)
      clearPiStickyQuotaRefusals(storagePath, sessionId)
      effortSessionManagers.delete(sessionId)
      piForkEffortSnapshots.forget(sessionId)
      forgetPiLaneStarts(sessionId)
      workingMessageBySession.delete(sessionId)
      sessionCacheActivity.forget(sessionId)
      forgetPiMessageThread(sessionId, 'session_closed')
    }
    await stopPiCacheKeep()
    await closePiNativeRuntime(storagePath)
  })

  // Keep the catalog chat-only even when Pi also accepts image/classifier models.
  const configuration = {
    name: 'Anthropic (CortexKit OAuth)',
    baseUrl: 'https://api.anthropic.com',
    api: CORTEXKIT_ANTHROPIC_MESSAGES_API,
    models: [
      ...Object.values(CLAUDE_FABLE_MYTHOS_5_MODEL_SPECS).map((model) => {
        const catalogue = getClaudeModelCatalogue(model.id)
        const pricing = catalogue.pricing
        return {
          id: model.id,
          name: model.name,
          reasoning: true,
          input: textImageInput(),
          cost: {
            input: pricing.input,
            output: pricing.output,
            cacheRead: pricing.cacheRead,
            cacheWrite: pricing.cacheWrite5m,
          },
          contextWindow: catalogue.contextWindow,
          maxTokens: catalogue.maxOutputTokens,
        }
      }),
      ...CLAUDE_OPUS_SONNET_5_6_MODEL_IDS.map((id) => {
        const catalogue = getClaudeModelCatalogue(id)
        const pricing = catalogue.pricing
        return {
          id,
          name: getClaudeModelCapabilities(id).name,
          reasoning: true,
          thinkingLevelMap: {
            off: null,
            minimal: null,
            xhigh: 'xhigh',
            max: 'max',
          } as const,
          input: textImageInput(),
          cost: {
            input: pricing.input,
            output: pricing.output,
            cacheRead: pricing.cacheRead,
            // Pi bills one-hour cache writes separately, from the input price.
            cacheWrite: pricing.cacheWrite5m,
          },
          contextWindow: catalogue.contextWindow,
          maxTokens: catalogue.maxOutputTokens,
        }
      }),
      {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        reasoning: true,
        // Opus 5.5 always uses adaptive thinking: it cannot disable thinking or
        // honor a generic `minimal` effort. Advertise only the API's effort
        // choices, including the extended levels, as for Sonnet/Haiku 5.5.
        thinkingLevelMap: {
          off: null,
          minimal: null,
          xhigh: 'xhigh',
          max: 'max',
        },
        input: textImageInput(),
        cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
        contextWindow: 1_000_000,
        maxTokens: 128_000,
      },
      {
        id: 'claude-opus-5',
        name: 'Claude Opus 5',
        reasoning: true,
        input: textImageInput(),
        cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
        contextWindow: 1_000_000,
        maxTokens: 128_000,
      },
      {
        id: 'claude-opus-4-8',
        name: 'Claude Opus 4.8',
        reasoning: true,
        input: textImageInput(),
        cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
        contextWindow: 1_000_000,
        maxTokens: 128_000,
      },
      {
        id: 'claude-opus-4-5',
        name: 'Claude Opus 4.5',
        reasoning: true,
        input: textImageInput(),
        cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
        contextWindow: 200_000,
        maxTokens: 64_000,
      },
      {
        id: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        reasoning: true,
        input: textImageInput(),
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        contextWindow: 200_000,
        maxTokens: 64_000,
      },
      {
        id: 'claude-sonnet-5',
        name: 'Claude Sonnet 5',
        reasoning: true,
        input: textImageInput(),
        cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
        contextWindow: 1_000_000,
        maxTokens: 128_000,
      },
      {
        id: CLAUDE_HAIKU_5_5_MODEL_ID,
        name: 'Claude Haiku 5.5',
        reasoning: true,
        thinkingLevelMap: {
          off: null,
          minimal: null,
          xhigh: 'xhigh',
          max: 'max',
        },
        input: textImageInput(),
        cost: {
          input: CLAUDE_HAIKU_5_5_PRICING.input,
          output: CLAUDE_HAIKU_5_5_PRICING.output,
          cacheRead: CLAUDE_HAIKU_5_5_PRICING.cacheRead,
          cacheWrite: CLAUDE_HAIKU_5_5_PRICING.cacheWrite5m,
          tiers: [
            {
              inputTokensAbove: CLAUDE_HAIKU_5_5_LONG_CONTEXT_THRESHOLD,
              input: CLAUDE_HAIKU_5_5_LONG_CONTEXT_PRICING.input,
              output: CLAUDE_HAIKU_5_5_LONG_CONTEXT_PRICING.output,
              cacheRead: CLAUDE_HAIKU_5_5_LONG_CONTEXT_PRICING.cacheRead,
              cacheWrite: CLAUDE_HAIKU_5_5_LONG_CONTEXT_PRICING.cacheWrite5m,
            },
          ],
        },
        contextWindow: CLAUDE_HAIKU_5_5_CONTEXT_WINDOW,
        maxTokens: CLAUDE_HAIKU_5_5_MAX_OUTPUT_TOKENS,
      },
      {
        id: CLAUDE_SONNET_5_5_MODEL_ID,
        name: 'Claude Sonnet 5.5',
        reasoning: true,
        thinkingLevelMap: {
          off: null,
          minimal: null,
          xhigh: 'xhigh',
          max: 'max',
        },
        input: textImageInput(),
        cost: {
          input: CLAUDE_SONNET_5_5_PRICING.input,
          output: CLAUDE_SONNET_5_5_PRICING.output,
          cacheRead: CLAUDE_SONNET_5_5_PRICING.cacheRead,
          cacheWrite: CLAUDE_SONNET_5_5_PRICING.cacheWrite5m,
        },
        contextWindow: CLAUDE_SONNET_5_5_CONTEXT_WINDOW,
        maxTokens: CLAUDE_SONNET_5_5_MAX_OUTPUT_TOKENS,
      },
    ],
    // Stock Pi's simplified calls share the session's whole-turn lease. Core
    // checks the exact history and retained reply before continuing any anchor.
    streamSimple: (
      model,
      context,
      options,
      origin: 'agent-loop' | 'direct' = 'agent-loop',
    ) =>
      streamCortexKitAnthropic(
        model,
        context,
        options,
        requestEffortHistory(model.id, context, options),
        {
          ...quotaWait,
          setWorkingMessage:
            (options?.sessionId
              ? workingMessageBySession.get(options.sessionId)
              : undefined) ?? quotaWait?.setWorkingMessage,
        },
        origin,
        (id): Model<Api>['cost'] | undefined =>
          configuration.models.find((candidate) => candidate.id === id)?.cost,
        modelFacts.current?.get(`anthropic/${model.id}`)?.output,
      ),
  } satisfies ProviderConfig

  async function configureProvider() {
    const streamSimple = configuration.streamSimple
    if (!streamSimple)
      throw new Error('Anthropic stream implementation is unavailable')
    // Register vault-backed models even if no account can serve yet, so a
    // repaired enrollment or re-login takes effect on the next request. Local
    // credentials still require completed offline migration before serving.
    const startupMode = await readNativeEnrollmentMode('pi').catch(
      () => undefined,
    )
    try {
      if (startupMode === 'local') await getPiNativeRuntime(storagePath).view()
    } catch (error) {
      // An install that offline setup has never migrated, such as a 1.x
      // install upgraded in place, must still load: a failed load drops the
      // /claude menu and Pi exits at startup. Its prompts are refused instead.
      // Any other failure stops the load as before.
      const refusal = await getPiNativeRuntime(storagePath).migrationRefusal()
      if (!refusal) throw error
      refuseUnmigratedPrompts(pi, storagePath)
    }
    const configured = async () => {
      const mode = await readNativeEnrollmentMode('pi').catch(() => undefined)
      if (mode !== 'local') return true
      await requirePiNativeHostAuth()
      let snapshot: NativeAccountSnapshot
      try {
        snapshot = await (
          await getPiNativeRuntime(storagePath).service()
        ).read()
      } catch (error) {
        // An unmigrated install still reports the provider as configured, so
        // Pi keeps its Anthropic models selectable and its prompts reach the
        // refusal above (or, from any other caller, the stream, which refuses
        // with the same Core message). If this check threw instead, Pi would
        // record the refusal as a startup availability error.
        if (isNativeMigrationRequired(error)) return true
        throw error
      }
      return snapshot.accounts.some(
        (account) => account.type === 'oauth' && nativeAccountCanServe(account),
      )
    }
    let applied = modelFacts.current
    let models = applyPiModelFacts(configuration.models, applied)
    const provider: Provider = {
      id: 'anthropic',
      name: 'Anthropic (CortexKit Native)',
      baseUrl: 'https://api.anthropic.com',
      auth: {
        // Native ambient auth avoids fake keys and local OAuth refresh. Pi refuses
        // a leftover stored OAuth credential because this provider has no OAuth
        // handler; setup must obtain consent before removing that local entry.
        apiKey: {
          name: 'CortexKit Native',
          check: async () =>
            (await configured())
              ? { type: 'api_key', source: 'CortexKit Native' }
              : undefined,
          resolve: async () =>
            (await configured())
              ? { auth: {}, source: 'CortexKit Native' }
              : undefined,
        },
      },
      getModels: () => {
        void modelFacts.check()
        if (applied !== modelFacts.current) {
          applied = modelFacts.current
          models = applyPiModelFacts(configuration.models, applied)
        }
        return models.map((model) => ({
          ...model,
          provider: 'anthropic',
          api: configuration.api,
          baseUrl: configuration.baseUrl,
        }))
      },
      // Preserve the legacy provider's simplified option surface for raw calls.
      stream: (model, context, options) =>
        streamSimple(model, context, options as SimpleStreamOptions, 'direct'),
      streamSimple,
    }
    pi.registerProvider(provider)
  }
  await configureProvider()
  if (isVaultHosted()) refuseHostedPiLoginPrompts(pi)
  trackPiCacheKeepRoute(pi)
}
