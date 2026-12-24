import { expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeQuotaCodec } from '../native-quota-codec.ts'
import { resolveNativePoolPaths } from '../pool-paths.ts'
import { createNativePoolStore } from '../pool-store.ts'

test.each(['refresh', 'settings'] as const)(
  'a process that closes during an account %s write leaves no lock for the next start',
  async (write) => {
    const root = await mkdtemp(join(tmpdir(), 'pool-close-'))
    try {
      let closedAfterMs: number | undefined
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, 'pool-close-fixture.ts'),
          root,
          write,
        ],
        {
          env: process.env,
          stderr: 'inherit',
          ipc(message: { closedAfterMs: number }) {
            closedAfterMs = message.closedAfterMs
          },
        },
      )
      expect(await child.exited).toBe(0)
      expect(closedAfterMs).toBeLessThan(1_500)
      expect(
        (await readdir(root)).filter((name) => name.endsWith('.lock')),
      ).toEqual([])

      const paths = await resolveNativePoolPaths(
        join(root, 'anthropic-auth.json'),
      )
      const next = createNativePoolStore({ paths, quota: nativeQuotaCodec })
      const started = performance.now()
      await next.updateSettings(() => {})
      expect(performance.now() - started).toBeLessThan(2_000)
      // Claude has already replaced the old refresh token, so losing the new
      // one would sign the account out.
      if (write === 'refresh')
        expect(await readFile(paths.state, 'utf8')).toContain(
          'synthetic-new-refresh',
        )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  20_000,
)
