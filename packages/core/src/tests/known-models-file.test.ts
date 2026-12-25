import { expect, test } from 'bun:test'
import { KNOWN_CLAUDE_MODELS } from '../model-capabilities.ts'

test.each(['opencode', 'pi'])(
  'the %s package ships the list of models this version knows',
  async (host) => {
    const packageRoot = new URL(`../../../${host}/`, import.meta.url)
    const read = (name: string) => Bun.file(new URL(name, packageRoot)).json()
    // After adding a model, copy the expected list into both models.json files.
    expect(await read('models.json')).toEqual({
      format: 'anthropic-auth-models/v1',
      models: [...KNOWN_CLAUDE_MODELS],
    })
    expect((await read('package.json')).files).toContain('models.json')
  },
)
