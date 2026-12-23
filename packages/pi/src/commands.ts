import { join } from 'node:path'
import {
  type CommandMenuModel,
  createNativeUi,
  disconnectNativeVaultForHost,
  type KnobValue,
  type KnobValues,
  type MenuAction,
  type NativeCommandApplyResult,
  type NativeMenuCommandId,
  type NativeMenuDispatch,
  type NativeUiOptions,
  openNativePiAuthSlot,
  readNativeEnrollmentMode,
  runPiCommandMenu,
} from '@cortexkit/anthropic-auth-core'
import {
  type ExtensionAPI,
  type ExtensionUIContext,
  getAgentDir,
} from '@earendil-works/pi-coding-agent'
import { queuePiLaneStart } from './lane-start.ts'
import { getPiAccountStoragePath } from './paths.ts'
import { CORTEXKIT_ANTHROPIC_MESSAGES_API } from './provider-api.ts'
import { forgetPiRefusalRoute, piRefusalRoundStatus } from './stream.ts'

/** Backend callbacks use native authority; the renderer never receives credentials. */
export interface PiNativeCommands {
  dispatch: (
    ...args: [...Parameters<NativeMenuDispatch>, queueLaneStart?: () => void]
  ) => ReturnType<NativeMenuDispatch>
  readStatus: (
    command: Exclude<NativeMenuCommandId, 'start'>,
    invocation: { sessionId?: string },
  ) => Promise<string>
  /**
   * Reads Pi's credential custody for each menu open and apply. When left
   * out, the enrollment record the environment points to is read; there is
   * no local fallback.
   */
  readMode?: NativeUiOptions['readMode']
  readAccounts?: NativeUiOptions['readAccounts']
  /**
   * Disconnects Pi from the vault. When left out, Core clears the vault
   * placeholder, restores no sign-in, then ends Pi's enrollment.
   */
  disconnectVault?: NativeUiOptions['disconnectVault']
  /** Replaces the switch for the Claude plan warning; tests only. */
  claudePlanWarningOn?: NativeUiOptions['claudePlanWarningOn']
}

/**
 * Pi's default disconnect. The auth file is the one Pi's SDK uses
 * (getAgentDir() honours PI_CODING_AGENT_DIR); Core chooses the private
 * legacy stash path and placeholder, so setup and disconnect agree on cleanup.
 */
const disconnectPi: NativeUiOptions['disconnectVault'] = () =>
  disconnectNativeVaultForHost({
    host: 'pi',
    env: process.env,
    slot: openNativePiAuthSlot({
      env: process.env,
      authPath: join(getAgentDir(), 'auth.json'),
    }),
  })

/**
 * Asks for the inputs of the menu entry a result points to. The shared Pi menu
 * renderer only opens entries a person picks from its lists. Undefined when
 * the person backs out.
 */
async function askInputs(
  ui: Pick<ExtensionUIContext, 'select' | 'input'>,
  action: MenuAction,
): Promise<KnobValues | undefined> {
  const values: Record<string, KnobValue> = {}
  for (const knob of action.knobs) {
    if (knob.kind === 'choice') {
      const picked = await ui.select(
        knob.label,
        knob.choices.map((choice) => choice.label),
      )
      const choice = knob.choices.find((entry) => entry.label === picked)
      if (!choice) return undefined
      values[knob.id] = choice.value
    } else {
      const typed = await ui.input(
        knob.label,
        knob.kind === 'text' ? knob.placeholder : undefined,
      )
      if (typed === undefined) return undefined
      values[knob.id] = typed.trim() || null
    }
  }
  return values
}

export function registerCommands(pi: ExtensionAPI, backend: PiNativeCommands) {
  pi.registerCommand('claude', {
    description:
      'Claude accounts, quota, routing, limits, cache and diagnostics',
    handler: async (args, ctx) => {
      if (args?.trim()) {
        ctx.ui.notify(
          'Use /claude to open the menu. Action parameters are collected in the selected action; custody changes require offline setup.',
          'warning',
        )
        return
      }
      const disconnect = backend.disconnectVault ?? disconnectPi
      const sessionId = ctx.sessionManager.getSessionId()
      const queueLaneStart = () => {
        if (
          ctx.model?.provider !== 'anthropic' ||
          ctx.model.api !== CORTEXKIT_ANTHROPIC_MESSAGES_API
        )
          throw new Error('Lane start requires an active Claude model')
        pi.sendUserMessage(queuePiLaneStart(sessionId), {
          deliverAs: 'followUp',
        })
      }
      const nativeMenu = createNativeUi({
        host: 'pi',
        dispatch: (request, options) =>
          backend.dispatch(request, options, queueLaneStart),
        readStatus: backend.readStatus,
        readAccounts: backend.readAccounts,
        readMode:
          backend.readMode ??
          (() => readNativeEnrollmentMode('pi', process.env)),
        disconnectVault: async (options) => {
          const result = await disconnect(options)
          // Reload after successful or already-inactive enrollment so Pi sees
          // the cleared vault placeholder. Reload failure cannot undo the completed
          // disconnect, so report it separately without exposing the exception.
          if (result === 'disconnected' || result === 'idle') {
            forgetPiRefusalRoute(getPiAccountStoragePath())
            try {
              await ctx.modelRegistry.refresh()
            } catch {
              ctx.ui.notify(
                'Vault enrollment is inactive, but Pi could not reload its authentication. Restart Pi and sign in again before sending another request.',
                'error',
              )
            }
          }
          return result
        },
        interactive: ctx.hasUI,
        claudePlanWarningOn: backend.claudePlanWarningOn,
      })
      const withRoundStatus = (menu: CommandMenuModel): CommandMenuModel => {
        const status = piRefusalRoundStatus(sessionId)
        return status
          ? {
              ...menu,
              sections: [
                {
                  id: 'Status',
                  slot: 'diagnostics',
                  title: 'Status',
                  lines: [status],
                  items: [],
                  actions: [],
                },
                ...menu.sections,
              ],
            }
          : menu
      }
      const menu: typeof nativeMenu = {
        ...nativeMenu,
        async open(invocation) {
          const result = await nativeMenu.open(invocation)
          return { ...result, menu: withRoundStatus(result.menu) }
        },
        async apply(request, invocation) {
          let result: NativeCommandApplyResult = await nativeMenu.apply(
            request,
            invocation,
          )
          const next = result.nextAction
          const action = result.menu.sections
            .find((section) => section.id === next?.sectionId)
            ?.actions.find((entry) => entry.id === next?.actionId)
          if (next && action) {
            const values = await askInputs(ctx.ui, action)
            if (values)
              result = await nativeMenu.apply(
                { ...request, ...next, values },
                invocation,
              )
          }
          return { ...result, menu: withRoundStatus(result.menu) }
        },
      }
      if (ctx.hasUI) {
        await runPiCommandMenu(menu, ctx.ui, { sessionId })
      } else {
        // A scripted invocation can inspect status, but cannot answer prompts or
        // silently confirm a destructive action.
        const payload = await menu.open({
          sessionId,
          notify: (message, kind) => ctx.ui.notify(message, kind),
        })
        ctx.ui.notify(
          payload.menu.sections
            .map((section) => `${section.title}\n${section.lines.join('\n')}`)
            .join('\n\n'),
          'info',
        )
      }
    },
  })
}
