import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockAnthropicServer } from '../src/mock-anthropic'
import { startOc2 } from '../src/refusal-host-sessions'
import {
  type HostSession,
  hostEnv,
  installHost,
  offlineEnv,
  writeNetworkFence,
} from '../src/refusal-hosts'

const reply = 'The turn continued after quota returned.'

describe.skipIf(process.platform !== 'linux')(
  'OpenCode 2 turn-start quota',
  () => {
    test.each([
      ['2.4.6', 'oc2'],
      ['2.4.3', 'oc2-legacy'],
    ] as const)(
      'uses the quota reply only when OpenCode %s can answer locally',
      async (_, host) => {
        const root = await mkdtemp(join(tmpdir(), 'answered-quota-'))
        const server = new MockAnthropicServer()
        let session: HostSession | undefined
        let prompt: ReturnType<HostSession['prompt']> | undefined
        try {
          const { executable } = await installHost(host, root)
          const fence = await writeNetworkFence(root)
          const directory = await mkdtemp(join(root, 'host-'))
          const retryCapture = join(directory, 'retries.jsonl')
          const { baseURL: origin, port } = await server.start()
          server.script([{ type: 'text', text: reply }])
          session = await startOc2({
            executable,
            fence,
            directory,
            origin,
            port,
            env: offlineEnv(await hostEnv(directory)),
            mode: 'off',
            shortTimeout: false,
            retryCapture,
          })
          const policy = session.policy
          if (!policy) throw new Error('Missing fixture quota writer')
          const quota = (remaining: number, resetsAt: string) => {
            const checkedAt = Date.now()
            return {
              source: 'poll' as const,
              checkedAt,
              five_hour: { usedPercent: 0, remainingPercent: 100, checkedAt },
              seven_day: {
                usedPercent: 100 - remaining,
                remainingPercent: remaining,
                checkedAt,
                resetsAt,
              },
            }
          }
          const reset = Date.now() + 15_000
          await policy.quota(quota(0, new Date(reset).toISOString()))
          prompt = session.prompt('Answer when Claude has quota again.')
          if (host === 'oc2-legacy') {
            const stopped = await prompt
            expect(JSON.stringify([stopped.raw, stopped.stored])).toContain(
              'This turn has stopped.',
            )
            expect(server.requests()).toEqual([])
            expect(await Bun.file(retryCapture).exists()).toBe(false)
            return
          }
          // Wait for OpenCode to schedule a retry before restoring quota. It
          // must do so without attempting any request to the provider.
          const scheduled = (async () => {
            const deadline = Date.now() + 8_000
            while (!(await Bun.file(retryCapture).exists())) {
              if (Date.now() >= deadline)
                throw new Error('OpenCode did not schedule a retry')
              await Bun.sleep(50)
            }
          })()
          await Promise.race([
            scheduled,
            prompt.then((outcome) => {
              throw new Error(
                `Turn ended without scheduling a retry: ${JSON.stringify(outcome.raw)}`,
              )
            }),
          ])
          expect(server.requests()).toEqual([])
          await policy.quota({
            ...quota(100, new Date(Date.now() + 3_600_000).toISOString()),
            // Merging two saved observations keeps provenance for each window.
            fieldSources: { five_hour: 'poll', seven_day: 'poll' },
          })
          expect(Date.now()).toBeLessThan(reset)
          const recovered = await prompt
          expect(JSON.stringify(recovered.stored)).toContain(reply)
          expect(
            server.requests().map((request) => request.headers.authorization),
          ).toEqual(['Bearer sk-ant-oat01-oc2-fixture-only'])
        } finally {
          await session?.close()
          await prompt?.catch(() => undefined)
          await server.stop()
          await rm(root, { recursive: true, force: true })
        }
      },
      200_000,
    )
  },
)
