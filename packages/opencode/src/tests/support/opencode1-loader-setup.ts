import { afterEach, beforeEach } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type RefusalFallbackMode,
  resetCache1hState,
  resetClaudeCodeIdentityCachesForTest,
  resetDumpState,
  resetFastModeState,
} from '@cortexkit/anthropic-auth-core'
import { resetNotificationsForTest } from '../../rpc/notifications'
import {
  __setInitialSidebarRoutingTestHooks,
  drainSidebarWrites,
  __setSidebarStateWriteTestHooks as installSidebarStateWriteHooks,
} from '../../sidebar-state'
import {
  createFallbackStorage,
  useTempAccountFile,
} from './opencode1-pool-fixture.ts'
import { restoreProcessTestFiles } from './opencode1-state-observers.ts'
import {
  drainBeforeReset,
  getBodyLifetime,
  type Opencode1TestContext,
} from './opencode1-test-context.ts'

export const setUserRefusalFallbackMode = (
  ctx: Opencode1TestContext,
  mode: RefusalFallbackMode,
) => useSettingsFile(ctx, { refusal_fallback: mode })

/** Points the case at a user settings file with these values. */
export async function useSettingsFile(
  ctx: Opencode1TestContext,
  settings: Record<string, unknown>,
) {
  if (!ctx.tempConfigDir)
    throw new Error('Missing test configuration directory')
  const path = join(ctx.tempConfigDir, 'user-settings.jsonc')
  await writeFile(path, JSON.stringify(settings))
  const previous = process.env.ANTHROPIC_AUTH_SETTINGS_FILE
  process.env.ANTHROPIC_AUTH_SETTINGS_FILE = path
  getBodyLifetime(ctx).deferCleanup(() => {
    if (previous === undefined) delete process.env.ANTHROPIC_AUTH_SETTINGS_FILE
    else process.env.ANTHROPIC_AUTH_SETTINGS_FILE = previous
  })
}

/**
 * Opt-in setup hooks that reset caches, dump state, fast-mode state,
 * notifications and sidebar hooks, configure the profile/fallback
 * environment, and create an empty migrated fixture unless the caller
 * installs its own. Register once per describe block or test file. Teardown
 * drains the current case's lifetime before restoring fetch, Math.random and
 * Date.now.
 */
export function installLoaderSetup(
  ctx: Opencode1TestContext,
  {
    migrateEmptyPool = true,
    teardownTimeoutMs,
  }: { migrateEmptyPool?: boolean; teardownTimeoutMs?: number } = {},
) {
  const originalFetch = globalThis.fetch
  const originalRandom = Math.random
  const originalDateNow = Date.now

  beforeEach(async () => {
    ctx.pluginRuntimeOverrides = {}
    Math.random = originalRandom
    Date.now = originalDateNow
    resetCache1hState()
    resetDumpState()
    resetFastModeState()
    resetNotificationsForTest()
    __setInitialSidebarRoutingTestHooks(null)
    installSidebarStateWriteHooks(null)
    // Clear the context's sidebar hook maps alongside the global hooks so a
    // previous test's listeners cannot observe the next test's writes.
    ctx.testSidebarWriteHooks.clear()
    ctx.sidebarWriteListeners.clear()
    process.env.OPENCODE_ANTHROPIC_AUTH_DISABLE_PROFILE_HYDRATION = '1'
    if (migrateEmptyPool)
      await useTempAccountFile(ctx, createFallbackStorage({ accounts: [] }))
  })

  afterEach(async () => {
    await drainBeforeReset(ctx.testLifetime, async () => {
      globalThis.fetch = originalFetch
      ctx.pluginRuntimeOverrides = {}
      Math.random = originalRandom
      Date.now = originalDateNow
      resetNotificationsForTest()
      __setInitialSidebarRoutingTestHooks(null)
      installSidebarStateWriteHooks(null)
      ctx.testSidebarWriteHooks.clear()
      ctx.sidebarWriteListeners.clear()
      delete process.env.OPENCODE_ANTHROPIC_AUTH_DISABLE_PROFILE_HYDRATION
      await drainSidebarWrites()
      restoreProcessTestFiles()
      ctx.tempConfigDir = undefined
    })
  }, teardownTimeoutMs)

  beforeEach(() => {
    resetClaudeCodeIdentityCachesForTest()
  })
}
