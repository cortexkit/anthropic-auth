import { join } from 'node:path'
import type { ProviderAccountUuid } from '../claude-code.ts'
import { createNativeAccountRuntime } from '../native-account-runtime.ts'
import { nativeQuotaCodec } from '../native-quota-codec.ts'
import { resolveNativePoolPaths } from '../pool-paths.ts'
import { createNativePoolStore } from '../pool-store.ts'
import { initializeNativeTestAuthority } from './native-authority-fixture.ts'

// A host process that closes its account runtime while an account write is
// running, and then exits at once, as OpenCode and Pi do.
const [root, write] = process.argv.slice(2) as [string, 'refresh' | 'settings']
const accountUuid =
  '11111111-2222-4333-8444-555555555555' as ProviderAccountUuid
const paths = await resolveNativePoolPaths(join(root, 'anthropic-auth.json'))
await initializeNativeTestAuthority(paths)
const store = createNativePoolStore({ paths, quota: nativeQuotaCodec })
await store.initialize()
await store.add({
  id: 'imported-main',
  identity: accountUuid,
  credential: {
    type: 'oauth',
    access: 'sk-ant-oat01-synthetic-expired',
    refresh: 'synthetic-used-refresh',
    expires: Date.now() - 1_000,
  },
})
await store.updateSettings((settings) => {
  settings.mainAccountId = 'imported-main'
})

const started = Promise.withResolvers<void>()
const slowStep = async () => {
  started.resolve()
  await Bun.sleep(300)
}
const runtime = createNativeAccountRuntime({
  paths,
  host: 'opencode',
  settingsFile: '',
  vault: {
    env: {
      OPENCODE_ANTHROPIC_AUTH_CLAUSTRUM_ENROLLMENT_FILE: join(
        root,
        'enrollment.json',
      ),
    },
  },
  // Runs under the locks of the account file, right before it is replaced.
  beforePoolWrite: slowStep,
  local: {
    resolveIdentity: async () => ({
      deviceId: 'synthetic-device',
      sessionId: 'synthetic-session',
      accountUuid,
    }),
    refreshToken: async () => {
      await slowStep()
      return {
        access: 'sk-ant-oat01-synthetic-successor',
        refresh: 'synthetic-new-refresh',
        expires: Date.now() + 3_600_000,
        expiresIn: 3_600,
      }
    },
  },
})
const writing =
  write === 'refresh'
    ? runtime.authorizeLocal('main')
    : runtime.updateSettings((settings) => {
        settings.refresh = { intervalMinutes: 7 }
      })
writing.catch(() => {})
await started.promise
const closing = performance.now()
await runtime.close()
process.send?.({ closedAfterMs: performance.now() - closing })
process.exit(0)
