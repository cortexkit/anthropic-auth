import { expect, test } from 'bun:test'
import { unwatchFile, watchFile } from 'node:fs'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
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

type ProbeModel = {
  name: string
  limit: { output: number }
  variants: { id: string }[]
}

async function observeModel(
  directory: string,
  name: string,
  trigger: 'read' | 'reload',
): Promise<ProbeModel> {
  const { promise, resolve, reject } = Promise.withResolvers<ProbeModel>()
  const path = join(directory, 'model.json')
  const inspect = async () => {
    const text = await readFile(path, 'utf8').catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      },
    )
    if (!text) return
    const row = JSON.parse(text) as ProbeModel
    if (row.name === name) resolve(row)
  }
  const updated = () => {
    void inspect().catch(reject)
  }
  // The host writes this snapshot from its model.updated event. Stat-based
  // watching also sees the rename on runners that miss directory events.
  watchFile(path, { interval: 25 }, updated)
  const deadline = setTimeout(() => {
    void readFile(path, 'utf8')
      .catch(() => '(not written)')
      .then((read) =>
        reject(
          new Error(`OpenCode did not publish ${name} after ${trigger}: ${read}`),
        ),
      )
  }, 10_000)
  try {
    await writeFile(join(directory, trigger), '')
    await inspect()
    return await promise
  } finally {
    unwatchFile(path, updated)
    clearTimeout(deadline)
  }
}

test.skipIf(process.platform !== 'linux')(
  'OpenCode 2 publishes replaced CortexKit facts through its provider reload',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'oc2-model-facts-'))
    const server = new MockAnthropicServer()
    let session: HostSession | undefined
    try {
      const { executable } = await installHost('oc2', root)
      const fence = await writeNetworkFence(root)
      const directory = await mkdtemp(join(root, 'host-'))
      const probe = await mkdtemp(join(root, 'probe-'))
      const path = join(probe, 'facts.json')
      const modelID = 'claude-fable-5-2'
      const replace = async (name: string, output: number, effort: string) => {
        await writeFile(
          `${path}.next`,
          JSON.stringify({
            schema: 1,
            models: {
              [`anthropic/${modelID}`]: {
                name,
                limit: { output },
                reasoning_options: [effort],
              },
            },
          }),
        )
        await rename(`${path}.next`, path)
      }
      await replace('Initial Fable', 42_000, 'max')
      const { baseURL: origin, port } = await server.start()
      session = await startOc2({
        executable,
        fence,
        directory,
        origin,
        port,
        env: { ...offlineEnv(await hostEnv(directory)), CORTEXKIT_MODEL_FACTS: path },
        shortTimeout: false,
        oc2ModelFactsProbe: { directory: probe, modelID },
      })
      expect(await observeModel(probe, 'Initial Fable', 'read')).toMatchObject({
        limit: { output: 42_000 },
        variants: [{ id: 'max' }],
      })
      await replace('Updated Fable', 23_000, 'low')
      expect(await observeModel(probe, 'Updated Fable', 'reload')).toMatchObject({
        limit: { output: 23_000 },
        variants: [{ id: 'low' }],
      })
      expect(server.requests()).toHaveLength(0)
    } finally {
      await session?.close()
      await server.stop()
      await rm(root, { recursive: true, force: true })
    }
  },
  120_000,
)
