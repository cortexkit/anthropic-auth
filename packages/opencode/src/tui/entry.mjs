// Prefer the host OpenTUI runtime registry when it exists. OpenTUI 0.4.x
// registers these virtual modules process-wide, allowing the precompiled TUI to
// share the host's single Solid/OpenTUI runtime when loaded from node_modules.
const runtimeProbe = `opentui:runtime-module:${encodeURIComponent('@opentui/solid')}`

function isMissingRuntimeRegistry(error) {
  const message = error instanceof Error ? error.message : String(error)
  return (
    /Cannot find|Could not resolve|Module not found|Unable to resolve/.test(
      message,
    ) && message.includes('opentui:runtime-module:')
  )
}

async function loadLegacyTui() {
  let mod
  try {
    await import(runtimeProbe)
  } catch (error) {
    if (!isMissingRuntimeRegistry(error)) {
      console.error('Anthropic Auth TUI runtime registry probe failed')
      throw error
    }
    // Older hosts and bare Bun do not provide the virtual registry. Their source
    // loader still applies the Solid transform, so retain the raw TSX fallback.
    mod = await import('../tui.tsx')
  }

  if (!mod) {
    try {
      mod = await import('../tui-compiled/tui.tsx')
    } catch (error) {
      console.error('Anthropic Auth compiled TUI failed to load')
      throw error
    }
  }
  return mod.default
}

// The quota sidebar renderer shared with OpenCode 1, loaded the same way.
async function loadSidebar() {
  try {
    await import(runtimeProbe)
  } catch (error) {
    if (!isMissingRuntimeRegistry(error)) throw error
    return import('./claude-sidebar.tsx')
  }
  return import('../tui-compiled/tui/claude-sidebar.tsx')
}

// The OAuth sign-in link dialog, loaded the same way as the sidebar.
async function loadSignInLink() {
  try {
    await import(runtimeProbe)
  } catch (error) {
    if (!isMissingRuntimeRegistry(error)) throw error
    return import('./sign-in-link.tsx')
  }
  return import('../tui-compiled/tui/sign-in-link.tsx')
}

// The /claude menu's status view, loaded the same way as the sidebar.
async function loadMenuStatus() {
  try {
    await import(runtimeProbe)
  } catch (error) {
    if (!isMissingRuntimeRegistry(error)) throw error
    return import('./menu-status.tsx')
  }
  return import('../tui-compiled/tui/menu-status.tsx')
}

let legacyModule

// OpenCode 1 reads id and tui from the default definition; OpenCode 2 reads
// its setup method. Both use this package subpath, so these methods must be
// on the default export, not only exported as separate named bindings.
export const id = 'cortexkit.anthropic-auth'

/** @type {import('@opencode-ai/plugin/tui').TuiPlugin} */
export const tui = async (...args) => {
  legacyModule ??= loadLegacyTui()
  const plugin = await legacyModule
  return plugin.tui(...args)
}

/** @type {import('@opencode/plugin/tui').Plugin.Definition['setup']} */
export const setup = async (context) => {
  // OpenCode 2 already routes RPC through the active project. Importing its
  // TUI must not load the OpenCode 1 renderer or start that renderer's separate
  // loopback notification poller.
  const { setupAnthropicTui } = await import('../../dist/v2/tui.js')
  return setupAnthropicTui(context, {
    mountSidebar: async (ctx, read) =>
      (await loadSidebar()).mountClaudeSidebar(ctx, read),
    showSignInLink: async (ctx, url, signal) =>
      (await loadSignInLink()).showSignInLinkDialog(ctx, url, signal),
    showStatus: async (ctx, view, signal) =>
      (await loadMenuStatus()).showMenuStatusDialog(ctx, view, signal),
  })
}

export default { id, tui, setup }
