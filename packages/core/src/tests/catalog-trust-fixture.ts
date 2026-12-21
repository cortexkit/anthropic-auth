import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { startCatalogTrust } from '../catalog-trust-guard.ts'

const PATH = 'CORTEXKIT_MODEL_FACTS_TRUST'
const ID = 'CORTEXKIT_MODEL_FACTS_TRUST_ID'

export const WITHDRAWN =
  'The model list this agent was started with is no longer trusted, so nothing was sent. Start the agent again to use the current list.'
export const UNCHECKED =
  "The model list for this agent can't be checked, so nothing was sent."

/**
 * Launches the test process as CortexKit would, with a trust file and id.
 * Pass the startCatalogTrust of the Core module the host under test imports.
 */
export async function catalogTrustFixture(start: typeof startCatalogTrust) {
  const folder = await mkdtemp(join(tmpdir(), 'catalog-trust-'))
  const path = join(folder, 'trust.json')
  const id = 'a'.repeat(32)
  const previous = { path: process.env[PATH], id: process.env[ID] }
  process.env[PATH] = path
  process.env[ID] = id
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  return {
    /** Replaces the file and makes the next send read it at once. */
    async publish(
      state: 'verified' | 'withdrawn' | 'first_release_pending' | 'missing',
      fileId = id,
    ) {
      if (state === 'missing') await rm(path, { force: true })
      else
        await writeFile(
          path,
          JSON.stringify({
            format: 'cortexkit-catalog-trust/v1',
            state,
            id: fileId,
            since_ms: 1,
            key_list_seq: 1,
            reason: '',
          }),
        )
      start({ env: { [PATH]: path, [ID]: id } })
    },
    /** Continues as a program launched without either variable. */
    launchWithout() {
      delete process.env[PATH]
      delete process.env[ID]
      start({ env: {} })
    },
    async dispose() {
      restore(PATH, previous.path)
      restore(ID, previous.id)
      start({ env: {} })
      await rm(folder, { recursive: true, force: true })
    },
  }
}
