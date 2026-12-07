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

test('consecutive append failures double the retry delay', async () => {
  await run('retryBackoff')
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

test('the synchronous exit flush does not rotate a NUL tail', async () => {
  const logPath = await run('exitDamaged')
  expect(await Bun.file(`${logPath}.1`).exists()).toBeFalse()
  const data = await readFile(logPath, 'utf8')
  expect(data).toContain(`${'\0'.repeat(4096)}[`)
  expect(data).toContain(' row-2 ')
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

test('all concurrent drains resolve after their shared append', async () => {
  await run('concurrentDrains')
})

test('rotation at 5 MiB and the next append both wait for the previous append', async () => {
  await run('rotation')
})

test('the first async append rotates a NUL tail into the next generation', async () => {
  await run('damagedTail')
})

test('rotation reads log metadata through the async filesystem API', async () => {
  await run('asyncRotationStat')
})

test('a single terminal NUL rotates a log with otherwise clean content', async () => {
  await run('singleNulTail')
})

test('NUL-tail rotation waits for the tail read handle to close', async () => {
  await run('closeTailBeforeRotation')
})

test('the first async append does not rotate a clean log', async () => {
  await run('cleanTail')
})

test('the logger checks the tail only once across two async appends', async () => {
  await run('tailCheckedOnce')
})

test('a failed tail read still allows the append', async () => {
  await run('tailReadFailed')
})

test('a short tail read still allows the append without rotation', async () => {
  await run('tailReadShort')
})
