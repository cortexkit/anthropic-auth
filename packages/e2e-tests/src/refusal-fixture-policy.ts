import { readFile, rename, writeFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import {
  createNativeAccountRuntime,
  type NativePoolPaths,
  type OAuthQuotaSnapshot,
  type ProviderAccountUuid,
} from '@cortexkit/anthropic-auth-core'

export const replacementFixtureToken = 'sk-ant-oat01-fixture-replacement-only'
/** A second account, for tests in which a request can move. */
export const secondFixtureToken = 'sk-ant-oat01-fixture-second-only'
export const secondFixtureIdentity =
  '99999999-2222-4333-8444-555555555555' as ProviderAccountUuid

export function fixturePolicy(
  paths: NativePoolPaths,
  host: 'opencode' | 'pi',
  settingsPath: string,
) {
  async function usingRuntime<T>(
    fn: (runtime: ReturnType<typeof createNativeAccountRuntime>) => Promise<T>,
    replacementIdentity?: () => string | undefined,
  ) {
    const runtime = createNativeAccountRuntime({
      paths,
      host,
      settingsFile: settingsPath,
      local: {
        async refreshToken() {
          throw new Error('Unexpected fixture refresh')
        },
        async resolveIdentity(token) {
          if (token === secondFixtureToken)
            return {
              accountUuid: secondFixtureIdentity,
              deviceId: 'fixture',
              sessionId: 'fixture',
            }
          const identity = replacementIdentity?.()
          if (token !== replacementFixtureToken || !identity)
            throw new Error('Unexpected fixture identity lookup')
          return {
            accountUuid: identity as ProviderAccountUuid,
            deviceId: 'fixture',
            sessionId: 'fixture',
          }
        },
      },
    })
    try {
      return await fn(runtime)
    } finally {
      await runtime.close()
    }
  }
  return {
    async settings(patch: Record<string, unknown>) {
      const current = JSON.parse(await readFile(settingsPath, 'utf8'))
      const next = `${settingsPath}.new`
      await writeFile(next, JSON.stringify({ ...current, ...patch }))
      await rename(next, settingsPath)
    },
    async quota(quota: OAuthQuotaSnapshot) {
      const reading = await usingRuntime(async (runtime) => {
        const admitted = await runtime.authorizeLocal('main', {
          intent: 'serve',
        })
        if (admitted.status !== 'usable')
          throw new Error(
            `Unexpected fixture authorization result: ${admitted.status}`,
          )
        const reading = {
          ...quota,
          accountIdentity: admitted.validation.binding.identity,
        }
        if (
          !(await runtime.publishLocal(admitted.validation, { quota: reading }))
        )
          throw new Error(
            'Synthetic quota was not published for the fixture account',
          )
        return reading
      })
      // The writer's reads include queued quota, which close can discard if
      // the pool stays locked. Check what the separate host process can read.
      const saved = await usingRuntime(async (runtime) => {
        const snapshot = await runtime.read()
        return snapshot.accounts.find((account) => account.id === 'main')?.quota
      })
      if (!isDeepStrictEqual(saved, reading))
        throw new Error(
          'Synthetic quota was not persisted for the fixture account',
        )
    },
    addSecondAccount: () =>
      usingRuntime(async (runtime) => {
        await runtime.loginOAuth({
          routeId: 'second',
          accountIdentity: secondFixtureIdentity,
          credential: {
            access: secondFixtureToken,
            refresh: 'fixture-second-refresh',
            expires: Date.now() + 3600_000,
          },
        })
        const admission = await runtime.authorizeLocal('second', {
          intent: 'serve',
        })
        if (admission.status !== 'usable')
          throw new Error(`Second fixture account: ${admission.status}`)
      }),
    logout: () => usingRuntime((runtime) => runtime.remove('main')),
    relay: ({ url, token }: { url: string; token: string }) =>
      usingRuntime((runtime) =>
        runtime.updateRelay({
          enabled: true,
          url,
          token,
          transport: 'http',
          fallbackToDirect: false,
        }),
      ),
    replace() {
      let identity: string | undefined
      return usingRuntime(
        async (runtime) => {
          const old = await runtime.captureLocalSubject('main')
          identity = old.binding.identity
          if (!identity) throw new Error('Fixture account identity missing')
          await runtime.loginOAuth({
            routeId: 'main',
            accountIdentity: identity,
            replace: true,
            credential: {
              access: replacementFixtureToken,
              refresh: 'fixture-replacement-refresh',
              expires: Date.now() + 3600_000,
            },
          })
        },
        () => identity,
      )
    },
  }
}
