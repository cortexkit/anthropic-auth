import { expect } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createTestLifetimeSuite,
  TestLifetime,
} from '../../../core/src/tests/test-lifetime.ts'

const suite = createTestLifetimeSuite()

/**
 * Capture the shared OpenCode 1 fixture's outer cleanup hook without importing
 * any test file or plugin. The hook lives in support/opencode1-test-context.ts
 * and every test file split out of the former index.test.ts (the
 * *.integration.test.ts files and plugin-harness.test.ts) installs it through
 * installOpencode1TestHooks.
 */
async function outerCleanupHook(): Promise<
  (cleanup: () => Promise<void>, lifetime: TestLifetime) => Promise<unknown>
> {
  const source = await readFile(
    new URL('./support/opencode1-test-context.ts', import.meta.url),
    'utf8',
  )
  const marker =
    '  afterEach(async () => {\n    const lifetime = ctx.testLifetime\n'
  const start = source.indexOf(marker)
  if (start < 0 || source.indexOf(marker, start + marker.length) >= 0)
    throw new Error('Expected one outer fixture cleanup hook')
  const bodyStart = start + '  afterEach(async () => {'.length
  const end = source.indexOf('\n  }, teardownTimeoutMs)', bodyStart)
  if (end < 0) throw new Error('Missing outer fixture cleanup hook terminator')
  const body = source.slice(bodyStart, end)
  const captured = new Function(
    'cleanupTempConfigDirs',
    'ctx',
    `return (async () => {${body}\n})()`,
  )
  return (cleanup, lifetime) =>
    Promise.resolve(
      Reflect.apply(captured, undefined, [cleanup, { testLifetime: lifetime }]),
    )
}

suite.test(
  'index fixture cleanup drains held body writes before removing their directories',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'index-lifetime-order-'))
    suite.deferCleanup(() => rm(directory, { recursive: true, force: true }))
    const lifetime = new TestLifetime()
    const closing = suite.gate()
    // Cancellation must reach the private lifetime before the outer test joins
    // its writer. This also releases the writer if this test is interrupted.
    suite.trackDetached(closing.wait.then(() => lifetime.finish()))
    const release = lifetime.gate()
    const events: string[] = []
    const writer = lifetime.runBody(async () => {
      await release.wait
      await writeFile(join(directory, 'finished.txt'), 'body completed')
      events.push('body-write')
    })
    const hook = await outerCleanupHook()
    const cleanup = async () => {
      events.push('remove-directory')
      await rm(directory, { recursive: true, force: true })
    }
    const completion = hook(cleanup, lifetime)
    try {
      const outcomes = await Promise.allSettled([writer, completion])
      expect(outcomes.map((outcome) => outcome.status)).toEqual([
        'fulfilled',
        'fulfilled',
      ])
      expect(events).toEqual(['body-write', 'remove-directory'])
    } finally {
      closing.open()
      await Promise.allSettled([writer, completion, lifetime.finish()])
    }
  },
)

suite.test(
  'a timed-out case drains its work before the next case starts',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'index-lifetime-timeout-'))
    suite.deferCleanup(() => rm(directory, { recursive: true, force: true }))
    const context = new URL(
      './support/opencode1-test-context.ts',
      import.meta.url,
    )
    const loader = new URL(
      './support/opencode1-loader-setup.ts',
      import.meta.url,
    )
    // The child deliberately times out one body. Use a short default deadline so
    // an unconfigured teardown would expire while the first case holds work.
    await writeFile(
      join(directory, 'handoff.test.ts'),
      `import { describe, expect } from 'bun:test'
    import { createOpencode1Test, createOpencode1TestContext, getBodyLifetime, installOpencode1TestHooks } from ${JSON.stringify(fileURLToPath(context))}
    import { installLoaderSetup } from ${JSON.stringify(fileURLToPath(loader))}

    const events = []
    const ctx = createOpencode1TestContext()
    const teardownTimeoutMs = 2_000
    installOpencode1TestHooks(ctx, { teardownTimeoutMs })
    const test = createOpencode1Test(ctx)

    describe('handoff', () => {
      installLoaderSetup(ctx, { migrateEmptyPool: false, teardownTimeoutMs })
      test('times out with held work', async () => {
        const lifetime = getBodyLifetime(ctx)
        const closing = lifetime.gate()
        const work = closing.wait.then(async () => {
          await Bun.sleep(800)
          events.push('work finished')
        })
        lifetime.trackDetached(work)
        ctx.livePlugins.add({ dispose: () => { events.push('plugin disposed') } })
        await closing.wait
      }, 20)
      test('starts after the old case drains', () => {
        expect(events).toEqual(['work finished', 'plugin disposed'])
      })
    })
    `,
    )
    const child = Bun.spawn(
      [process.execPath, 'test', '--timeout', '500', './handoff.test.ts'],
      { cwd: directory, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    )
    try {
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      const output = `${stdout}${stderr}`
      expect(output).toContain(
        '(pass) handoff > starts after the old case drains',
      )
      expect(output).toContain('this test timed out after 20ms')
      expect(output).not.toContain('a beforeEach/afterEach hook timed out')
      expect(status).toBe(1)
    } finally {
      child.kill()
      await child.exited
    }
  },
)
