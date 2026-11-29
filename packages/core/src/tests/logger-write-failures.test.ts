import { expect } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestLifetimeSuite } from './test-lifetime.ts'

const { test, deferCleanup } = createTestLifetimeSuite()
const loggerUrl = new URL('../logger.ts', import.meta.url).href

async function recoverAfterDirectoryFailure(script: string) {
  const root = await mkdtemp(join(tmpdir(), 'anthropic-logger-recovery-'))
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  const logPath = join(root, 'log')
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      '-e',
      `
        import { existsSync, mkdirSync, rmdirSync } from 'node:fs';
        import { drainLogger, getLogFilePath, logger } from ${JSON.stringify(loggerUrl)};
        const logPath = getLogFilePath();
        const write = (i, suffix = '') => logger.info('test', 'row-' + i + suffix);
        mkdirSync(logPath);
        for (let i = 0; i < 50; i++) write(i);
        if (await drainLogger()) throw new Error('append should fail while the log path is a directory');
        ${script}
        await Bun.sleep(600);
      `,
    ],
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
  return (await readFile(logPath, 'utf8')).trimEnd().split('\n')
}

test('logger retains the failed 50-line batch and waits for the retry timer', async () => {
  const lines = await recoverAfterDirectoryFailure(`
    rmdirSync(logPath);
    write(50);
    // The failed batch already reached the threshold; the next write must wait.
    if (existsSync(logPath)) throw new Error('retried before the timer');
  `)
  expect(lines.map((line) => / row-(\d+) /.exec(line)?.[1])).toEqual(
    Array.from({ length: 51 }, (_, i) => String(i)),
  )
})

test('logger reports lines evicted by the line and UTF-8 byte bounds', async () => {
  const lines = await recoverAfterDirectoryFailure(`
    for (let i = 50; i < 1005; i++) write(i);
    rmdirSync(logPath);
  `)
  expect(lines[0]).toBe(
    'logger: dropped 5 lines while log writes were slow or failing',
  )
  expect(lines.slice(1).map((line) => / row-(\d+) /.exec(line)?.[1])).toEqual(
    Array.from({ length: 1000 }, (_, i) => String(i + 5)),
  )

  const largeLines = await recoverAfterDirectoryFailure(`
    const suffix = 'é'.repeat(200000);
    for (let i = 50; i < 53; i++) write(i, suffix);
    rmdirSync(logPath);
  `)
  expect(largeLines[0]).toBe(
    'logger: dropped 51 lines while log writes were slow or failing',
  )
  expect(
    largeLines.slice(1).map((line) => / row-(\d+)/.exec(line)?.[1]),
  ).toEqual(['51', '52'])
})
