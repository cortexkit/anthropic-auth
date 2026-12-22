import { expect } from 'bun:test'
import { access, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  getAccountStoragePath,
  resolveNativePoolPaths,
} from '@cortexkit/anthropic-auth-core'
import { acquireRefreshFileLock } from '@cortexkit/common-auth/fs'
import type { Api, Model } from '@earendil-works/pi-ai'
import { createTestLifetimeSuite } from '../../../core/src/tests/test-lifetime.ts'
import { closePiNativeRuntime } from '../native.ts'
import { streamCortexKitAnthropic } from '../stream.ts'
import { saveNativePiFixture } from './native-fixture.ts'

const { test, deferCleanup } = createTestLifetimeSuite()
const LOCK = 'opencode-fallback-quota-refresh-only.lock'

const model: Model<Api> = {
  id: 'claude-fable-5',
  name: 'Fable',
  provider: 'anthropic',
  api: 'cortexkit-anthropic-messages',
  baseUrl: 'https://api.anthropic.com',
  reasoning: true,
  input: ['text'],
  cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
}

/** A Pi installation whose usage must be polled before its first request. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'pi-quota-lock-location-'))
  const storagePath = join(root, 'pi', 'anthropic-auth.json')
  await mkdir(dirname(storagePath), { mode: 0o700 })
  const originalFetch = globalThis.fetch
  const previous = [
    'PI_ANTHROPIC_AUTH_FILE',
    'PI_CODING_AGENT_DIR',
    'OPENCODE_ANTHROPIC_AUTH_FILE',
    'OPENCODE_ANTHROPIC_AUTH_STATE_FILE',
    'OPENCODE_CONFIG_DIR',
    'XDG_CONFIG_HOME',
  ].map((name) => [name, process.env[name]] as const)
  deferCleanup(async () => {
    await closePiNativeRuntime(storagePath)
    globalThis.fetch = originalFetch
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(root, { recursive: true, force: true })
  })
  process.env.PI_ANTHROPIC_AUTH_FILE = storagePath
  await saveNativePiFixture(
    {
      version: 1,
      routing: { mode: 'fallback-first' },
      quota: {
        enabled: true,
        minimumRemaining: { five_hour: 1, seven_day: 1 },
      },
      accounts: [
        {
          id: 'only',
          type: 'oauth',
          enabled: true,
          access: 'sk-ant-oat01-only',
          refresh: 'synthetic-only-refresh',
          expires: Date.now() + 5 * 3_600_000,
        },
      ],
    },
    storagePath,
  )
  // The default location: ~/.config/opencode, which exists only once OpenCode
  // has been installed.
  delete process.env.OPENCODE_ANTHROPIC_AUTH_FILE
  delete process.env.OPENCODE_CONFIG_DIR
  process.env.XDG_CONFIG_HOME = join(root, 'config')
  const opencode = join(root, 'config', 'opencode')
  expect(dirname(getAccountStoragePath())).toBe(opencode)
  const pool = (await resolveNativePoolPaths(storagePath)).config
  const locksDuringPoll: string[][] = []
  const list = (folder: string) => readdir(folder).catch(() => [] as string[])
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : input.toString()
      if (url.endsWith('/api/oauth/usage')) {
        const folders = { pi: dirname(pool), opencode }
        const found: string[] = []
        for (const [name, folder] of Object.entries(folders))
          for (const file of await list(folder))
            if (file.endsWith(LOCK)) found.push(`${name}/${file}`)
        locksDuringPoll.push(found)
        return Response.json({
          five_hour: { utilization: 4 },
          seven_day: { utilization: 13 },
        })
      }
      return new Response(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      )
    },
    { preconnect: originalFetch.preconnect },
  )
  const request = () =>
    streamCortexKitAnthropic(
      model,
      {
        messages: [{ role: 'user', content: 'hello', timestamp: 0 }],
        tools: [],
      },
      { apiKey: 'sk-ant-oat01-main-access', sessionId: 'pi-only-machine' },
    ).result()
  return { opencode, pool, locksDuringPoll, request }
}

test('Pi without an OpenCode folder polls usage under a lock beside its own pool file and creates no OpenCode folder', async () => {
  const f = await fixture()
  await f.request()
  expect(f.locksDuringPoll).toHaveLength(1)
  expect(f.locksDuringPoll[0]).toEqual([
    expect.stringMatching(new RegExp(`^pi/.*\\.${LOCK}$`)),
  ])
  await expect(access(f.opencode)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('without an OpenCode folder, a second Pi process holding the lock still stops the poll', async () => {
  const f = await fixture()
  const other = await acquireRefreshFileLock({
    path: f.pool,
    name: LOCK.replace(/\.lock$/, ''),
    ttlMs: 30_000,
  })
  if (!other) throw new Error('Fixture could not hold the poll lock')
  deferCleanup(() => other.release())
  await f.request()
  expect(f.locksDuringPoll).toEqual([])
  await other.assertOwned()
})

test('with an OpenCode folder, Pi keeps the poll lock in that folder', async () => {
  const f = await fixture()
  await mkdir(f.opencode, { recursive: true, mode: 0o700 })
  await f.request()
  expect(f.locksDuringPoll).toEqual([[`opencode/anthropic-auth.json.${LOCK}`]])
})
