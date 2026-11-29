import { expect } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LoggerWriteScenario } from './fixtures/logger-write-scenarios.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'

const { test, deferCleanup } = createTestLifetimeSuite()
const fixture = new URL('./fixtures/logger-write-scenarios.ts', import.meta.url)

async function run(scenario: LoggerWriteScenario) {
  const root = await mkdtemp(join(tmpdir(), 'anthropic-logger-async-'))
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  const logPath = join(root, 'log')
  const child = Bun.spawnSync({
    cmd: [process.execPath, fixture.pathname, scenario],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      OPENCODE_ANTHROPIC_AUTH_LOG_FILE: logPath,
      OPENCODE_ANTHROPIC_AUTH_LOG_LEVEL: 'info',
    },
    timeout: 4000,
  })
  expect(child.stderr.toString()).toBe('')
  expect(child.exitCode).toBe(0)
  expect(child.stdout.toString()).toBe('scenario completed\n')
  return logPath
}

test('the threshold flush leaves a queued microtask responsive during a slow append', async () => {
  await run('responsive')
})

test('slow and failed appends serialize, retaining FIFO order across retry', async () => {
  await run('retry')
})

test('a timer that fires while writing dispatches the pending batch after that write', async () => {
  await run('deferredTimer')
})

test('pending records stay within both caps while writes are slow', async () => {
  await run('bounds')
})

test('a failed append restores its drop notice and trims the merged queue', async () => {
  await run('failedDrops')
})

test('exit flushes pending lines synchronously when idle', async () => {
  const logPath = await run('exitIdle')
  expect(await readFile(logPath, 'utf8')).toContain(' row-0 ')
})

test('exit does not append when a write is in flight or the sink is in backoff', async () => {
  expect(await Bun.file(await run('exitBusy')).exists()).toBeFalse()
  expect(await Bun.file(await run('exitBackoff')).exists()).toBeFalse()
})

test('drain aborts without changing background batching, and success waits for all queued lines', async () => {
  await run('drainAbortAndSuccess')
})

test('drain times out even without a signal when an append stalls', async () => {
  await run('drainTimeout')
})

test('rotation at 5 MiB and the next append both wait for the previous append', async () => {
  await run('rotation')
})
