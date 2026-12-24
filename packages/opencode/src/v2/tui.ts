import type {
  CommandApplyRequest,
  CommandDialogPayload,
  KnobValues,
  MenuAction,
  MenuSection,
  NativeCommandApplyResult,
} from '@cortexkit/anthropic-auth-core'
import type { Plugin as Tui } from '@opencode/plugin/tui'
import type { KeyEvent, PasteEvent } from '@opentui/core'
import type { SidebarState } from '../sidebar-state'
import { NATIVE_MENU_RPC } from './rpc'

/**
 * Claims the quota sidebar. `entry.mjs` passes the precompiled renderer, so
 * this bundle stays free of JSX and of the OpenCode 1 TUI.
 */
export type MountSidebar = (
  ctx: Tui.Context,
  read: (sessionID: string, signal: AbortSignal) => Promise<SidebarState>,
) => Promise<() => void>

/**
 * Shows an OAuth sign-in link in a dialog that stays open until the person
 * closes it, and settles then or when `signal` aborts. `entry.mjs` passes the
 * precompiled renderer, as it does for the sidebar.
 */
export type ShowSignInLink = (
  ctx: Tui.Context,
  url: string,
  signal: AbortSignal,
) => Promise<void>

/**
 * Shows one menu section's status in a wide dialog that stays open until the
 * person closes it, and settles then or when `signal` aborts. `readQuota` is
 * given for the Quota section, whose view draws the sidebar's account blocks.
 * `entry.mjs` passes the precompiled renderer, as it does for the sidebar.
 */
export type ShowMenuStatus = (
  ctx: Tui.Context,
  view: {
    readonly title: string
    readonly lines: readonly string[]
    readonly notices?: readonly string[]
    readonly readQuota?: (signal: AbortSignal) => Promise<SidebarState>
  },
  signal: AbortSignal,
) => Promise<void>

const SIGN_IN_FALLBACK_INSTRUCTIONS =
  'Open this link in your browser and sign in. Then choose Finish OAuth sign-in in the Accounts menu and paste the code Claude shows you.'

/**
 * Shows the `claude` account menu in OpenCode 2 dialogs. The menu's sections,
 * items and actions come from the plugin server over NATIVE_MENU_RPC, built by
 * the same Core menu code that OpenCode 1 and Pi render, so every host shows
 * the same menu.
 */
export async function setupAnthropicTui(
  ctx: Tui.Context,
  options: {
    readonly mountSidebar?: MountSidebar
    readonly showSignInLink?: ShowSignInLink
    readonly showStatus?: ShowMenuStatus
  } = {},
) {
  const rpc = ctx.client.rpc(NATIVE_MENU_RPC)
  let active = true
  let rendering = false
  const abort = new AbortController()
  const currentSession = () => {
    const route = ctx.ui.router.current()
    return route.type === 'session' ? route.sessionID : undefined
  }
  function hiddenEntry(title: string): Promise<string | undefined> {
    // OC2's built-in prompt has no masked-input option. Collect protected
    // values over an alert (no text field), swallowing input before it can
    // reach the conversation prompt or keyboard commands. Never render it.
    return new Promise((resolve) => {
      let value = ''
      let finished = false
      const release = ctx.keymap.mode.push('cortexkit-protected-entry')
      const finish = (accept: boolean, clear = true) => {
        if (finished) return
        finished = true
        ctx.renderer.keyInput.off('keypress', key)
        ctx.renderer.keyInput.off('paste', paste)
        abort.signal.removeEventListener('abort', cancel)
        release()
        const result = accept ? value : undefined
        value = ''
        if (clear) ctx.ui.dialog.clear()
        resolve(result)
      }
      const cancel = () => finish(false)
      const key = (event: KeyEvent) => {
        event.preventDefault()
        event.stopPropagation()
        if (event.name === 'escape' || (event.ctrl && event.name === 'c'))
          return finish(false)
        if (event.name === 'return' || event.name === 'enter')
          return finish(true)
        if (event.name === 'backspace') {
          value = Array.from(value).slice(0, -1).join('')
          return
        }
        if (
          !event.ctrl &&
          !event.meta &&
          !event.option &&
          Array.from(event.sequence).every(
            (character) =>
              character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
          )
        )
          value = (value + event.sequence).slice(0, 4096)
      }
      const paste = (event: PasteEvent) => {
        event.preventDefault()
        event.stopPropagation()
        value = (
          value +
          Array.from(new TextDecoder().decode(event.bytes))
            .filter(
              (character) =>
                character.charCodeAt(0) >= 32 &&
                character.charCodeAt(0) !== 127,
            )
            .join('')
        ).slice(0, 4096)
      }
      ctx.renderer.keyInput.prependListener('keypress', key)
      ctx.renderer.keyInput.prependListener('paste', paste)
      abort.signal.addEventListener('abort', cancel, { once: true })
      void ctx.ui.dialog
        .alert({
          title,
          message:
            'Type or paste the value. Input is hidden. Enter accepts; Escape cancels.',
        })
        .then(
          () => finish(false, false),
          () => finish(false, false),
        )
      if (abort.signal.aborted) cancel()
    })
  }
  async function valuesFor(
    action: MenuAction,
  ): Promise<KnobValues | undefined> {
    const values: Record<string, string | number | boolean | null> = {}
    for (const knob of action.knobs) {
      if (!active) return undefined
      if (knob.kind === 'choice') {
        const question = {
          title: knob.label,
          options: knob.choices.map((choice) => ({
            title: choice.label,
            value: choice.value,
          })),
          current: knob.value,
        }
        // The Claude plan warning is a long text and needs the wide dialog.
        const value = await (knob.id === 'claudePlan'
          ? wideSelect(question)
          : ctx.ui.dialog.select(question))
        if (value === undefined) return undefined
        values[knob.id] = value
      } else if (knob.kind === 'toggle') {
        const value = await ctx.ui.dialog.select({
          title: knob.label,
          options: [
            { title: 'On', value: true },
            { title: 'Off', value: false },
          ],
          current: knob.value,
        })
        if (value === undefined) return undefined
        values[knob.id] = value
      } else if (knob.kind === 'number') {
        while (active) {
          const typed = await ctx.ui.dialog.prompt({
            title: knob.label,
            value: knob.value === undefined ? undefined : String(knob.value),
          })
          if (typed === undefined || !active) return undefined
          const text = typed.trim()
          if (!text) {
            if (knob.required) {
              await ctx.ui.dialog.alert({
                title: knob.label,
                message: `${knob.label} is required.`,
              })
              continue
            }
            values[knob.id] = null
            break
          }
          const value = Number(text)
          if (
            !Number.isFinite(value) ||
            (knob.min !== undefined && value < knob.min) ||
            (knob.max !== undefined && value > knob.max)
          ) {
            await ctx.ui.dialog.alert({
              title: knob.label,
              message: `${knob.label} needs a number in range.`,
            })
            continue
          }
          values[knob.id] = value
          break
        }
        if (!active) return undefined
      } else {
        const value = knob.masked
          ? await hiddenEntry(knob.label)
          : await ctx.ui.dialog.prompt({
              title: knob.label,
              value: knob.value === undefined ? undefined : String(knob.value),
              placeholder: knob.placeholder,
            })
        if (value === undefined) return undefined
        values[knob.id] = value === '' && !knob.required ? null : value
      }
    }
    return values
  }
  async function signIn(url: string) {
    if (options.showSignInLink) {
      try {
        await options.showSignInLink(ctx, url, abort.signal)
        return
      } catch {
        // The sign-in renderer could not load; the alert below still shows
        // the link on lines of its own.
      }
    }
    await ctx.ui.dialog.alert({
      title: 'Claude sign-in',
      message: `${SIGN_IN_FALLBACK_INSTRUCTIONS}\n\n${url}\n`,
    })
  }
  async function showStatus(
    sessionId: string,
    section: MenuSection & { readonly notices?: unknown },
  ) {
    const title = `${section.title} status`
    if (options.showStatus) {
      try {
        await options.showStatus(
          ctx,
          {
            title,
            lines: section.lines,
            ...(section.slot === 'quota' && {
              notices: Array.isArray(section.notices)
                ? section.notices.filter((line) => typeof line === 'string')
                : [],
              readQuota: (signal: AbortSignal) =>
                rpc.sidebar({ sessionId }, { signal, location: ctx.location }),
            }),
          },
          abort.signal,
        )
        return
      } catch {
        // The status view could not be shown (its renderer did not load, or
        // it failed); the alert below still shows the status, as plain text.
      }
    }
    await ctx.ui.dialog.alert({ title, message: section.lines.join('\n') })
  }
  /**
   * A menu select in the widest dialog, as OpenCode 1 opens its menu.
   * `DialogSelectOptions` has no size; `dialog.set` sets the active dialog's
   * size, and `select` opens its dialog before returning, so the set right
   * after it applies to the select. Set before it, the host's own reset of a
   * new dialog to medium would undo it.
   */
  function wideSelect<Value>(
    request: Parameters<typeof ctx.ui.dialog.select<Value>>[0],
  ): Promise<Value | undefined> {
    const picked = ctx.ui.dialog.select(request)
    ctx.ui.dialog.set({ size: 'xlarge' })
    return picked
  }
  async function render(sessionId: string, initial: CommandDialogPayload) {
    if (!active || rendering || currentSession() !== sessionId) return
    rendering = true
    let payload = initial
    // The entry the last result asked to open, instead of the menu's lists.
    let next: NativeCommandApplyResult['nextAction']
    try {
      while (active && currentSession() === sessionId) {
        const opened = next
        next = undefined
        // Section names only, as on OpenCode 1: a section's status can run
        // to many lines, which "View status" shows in a wide dialog.
        const section = opened
          ? payload.menu.sections.find((entry) => entry.id === opened.sectionId)
          : await wideSelect({
              title: payload.menu.title,
              options: payload.menu.sections.map((entry) => ({
                title: entry.title,
                value: entry,
              })),
            })
        if (!section || !active || currentSession() !== sessionId) return
        const actions = [
          ...section.actions.map((action) => ({ action, itemId: undefined })),
          ...section.items.flatMap((item) =>
            item.actions.map((action) => ({ action, itemId: item.id })),
          ),
        ]
        const selected = opened
          ? actions.find((entry) => entry.action.id === opened.actionId)
          : await wideSelect<(typeof actions)[number] | 'status'>({
              title: section.title,
              options: [
                ...(section.lines.length
                  ? [{ title: 'View status', value: 'status' as const }]
                  : []),
                ...actions.map((entry) => ({
                  title: entry.action.label,
                  description: entry.action.description,
                  value: entry,
                })),
              ],
            })
        if (!selected) continue
        if (selected === 'status') {
          await showStatus(sessionId, section)
          continue
        }
        const values = await valuesFor(selected.action)
        if (!values || !active || currentSession() !== sessionId) return
        const confirmed = selected.action.confirm
          ? await ctx.ui.dialog.confirm({
              title: selected.action.label,
              message: selected.action.confirm.message,
            })
          : undefined
        if (selected.action.confirm && confirmed !== true) continue
        if (!active || currentSession() !== sessionId) return
        const request: CommandApplyRequest & { sessionId: string } = {
          command: 'claude',
          sectionId: section.id,
          itemId: selected.itemId,
          actionId: selected.action.id,
          sessionId,
          values,
          confirmed,
        }
        const result = await rpc.apply(request, {
          signal: abort.signal,
          location: ctx.location,
        })
        if (!active || currentSession() !== sessionId) return
        // A successful OAuth start names its link in a field of its own and
        // gets a lasting dialog where the link wraps onto rows of its own, so
        // it can be selected and copied whole (or, if that dialog cannot
        // load, an alert with the link on lines of its own). Other results
        // stay alerts.
        if (result.authorizationUrl !== undefined)
          await signIn(result.authorizationUrl)
        else if (result.nextAction !== undefined) next = result.nextAction
        else
          await ctx.ui.dialog.alert({
            title: result.ok ? 'Claude' : 'Claude action refused',
            message: result.text,
          })
        payload = { command: result.command, menu: result.menu }
      }
    } finally {
      rendering = false
    }
  }
  const remove = rpc.events.on(
    'opened',
    (event) => render(event.data.sessionId, event.data.payload),
    { signal: abort.signal },
  )
  const removeNotifications = rpc.events.on(
    'notification',
    (event) => {
      if (active && currentSession() === event.data.sessionId)
        ctx.ui.toast.show({
          title: 'Claude',
          sessionID: event.data.sessionId,
          message: event.data.message,
          variant: event.data.kind,
        })
    },
    { signal: abort.signal },
  )
  ctx.keymap.layer(() => ({
    commands: [
      {
        id: 'cortexkit.claude',
        title: 'Claude',
        group: 'Claude',
        palette: true,
        slash: { name: 'claude' },
        async run() {
          const sessionId = currentSession()
          if (!sessionId) {
            await ctx.ui.dialog.alert({
              title: 'Claude',
              message: 'Open a session before using the Claude menu.',
            })
            return
          }
          const payload = await rpc.open(
            { sessionId },
            { signal: abort.signal, location: ctx.location },
          )
          await render(sessionId, payload)
        },
      },
    ],
  }))
  let releaseSidebar: (() => void) | undefined
  try {
    releaseSidebar = await options.mountSidebar?.(ctx, (sessionId, signal) =>
      rpc.sidebar({ sessionId }, { signal, location: ctx.location }),
    )
  } catch {
    // The /claude menu works without the sidebar; a renderer that cannot
    // load must not take the menu down with it.
  }
  return () => {
    active = false
    abort.abort()
    remove()
    removeNotifications()
    releaseSidebar?.()
  }
}

export default { id: 'cortexkit-anthropic-auth', setup: setupAnthropicTui }
