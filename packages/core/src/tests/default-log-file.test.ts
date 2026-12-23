import { test as bunTest, expect } from 'bun:test'
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { getDefaultLogFilePath } from '../logger.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'

const { test, deferCleanup } = createTestLifetimeSuite()
const loggerUrl = new URL('../logger.ts', import.meta.url).href
// Windows has no permission bits; its temp folder is private already.
const posixTest = process.platform === 'win32' ? bunTest.skip : test

test('the default log is in the state folder on Linux and in the temp folder elsewhere', () => {
  const at = (
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    temp: string,
  ) => getDefaultLogFilePath({ platform, env, temp })
  const home = { HOME: '/home/a' }
  const inHome =
    '/home/a/.local/state/cortexkit/anthropic-auth/opencode-anthropic-auth.log'
  expect(at('linux', home, '/tmp')).toBe(inHome)
  expect(at('linux', { ...home, XDG_STATE_HOME: '/s' }, '/tmp')).toBe(
    '/s/cortexkit/anthropic-auth/opencode-anthropic-auth.log',
  )
  // A relative value would give each start folder its own log.
  expect(at('linux', { ...home, XDG_STATE_HOME: 's' }, '/tmp')).toBe(inHome)
  const withState = { ...home, XDG_STATE_HOME: '/s' }
  expect(at('darwin', withState, '/var/folders/a/T')).toBe(
    '/var/folders/a/T/opencode-anthropic-auth.log',
  )
  expect(at('win32', withState, 'C:\\Users\\a\\Temp')).toBe(
    'C:\\Users\\a\\Temp\\opencode-anthropic-auth.log',
  )
})

/** Run `script` in a process whose default log paths are all under `root`. */
async function runLogger(
  script: string,
  prepare?: (defaultLog: string, root: string) => Promise<void>,
  env: NodeJS.ProcessEnv = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'anthropic-default-log-'))
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  const { OPENCODE_ANTHROPIC_AUTH_LOG_FILE: _, ...inherited } = process.env
  const childEnv = {
    ...inherited,
    NODE_ENV: 'production',
    OPENCODE_ANTHROPIC_AUTH_LOG_LEVEL: 'info',
    HOME: join(root, 'home'),
    XDG_STATE_HOME: join(root, 'state'),
    TMPDIR: join(root, 'temp'),
    ...env,
  }
  const path = getDefaultLogFilePath({
    env: childEnv,
    temp: join(root, 'temp'),
  })
  await prepare?.(path, root)
  const child = Bun.spawnSync({
    cmd: [
      process.execPath,
      '-e',
      `
        import { drainLogger, getLogFilePath, logger } from ${JSON.stringify(loggerUrl)};
        // Without explicit permissions, everything created would be open to all.
        process.umask(0);
        ${script}
      `,
    ],
    cwd: root,
    env: childEnv,
    timeout: 8_000,
  })
  expect(child.stderr.toString()).toBe('')
  expect(child.exitCode).toBe(0)
  return { path, root, stdout: child.stdout.toString() }
}

const mode = async (path: string) => (await stat(path)).mode & 0o777

const WRITE_AND_DRAIN = `
  logger.info('test', 'row');
  if (!(await drainLogger())) throw new Error('the log was not written');
  process.stdout.write(getLogFilePath());
`

posixTest('a new default log and its folder are private', async () => {
  const { path, stdout } = await runLogger(WRITE_AND_DRAIN)
  expect(stdout).toBe(path)
  expect(await Bun.file(path).text()).toContain(' row ')
  expect(await mode(path)).toBe(0o600)
  expect(await mode(dirname(path))).toBe(0o700)
})

posixTest('a default log first written at exit is private too', async () => {
  const { path } = await runLogger(`logger.info('test', 'row');process.exit(0)`)
  expect(await Bun.file(path).text()).toContain(' row ')
  expect(await mode(path)).toBe(0o600)
  expect(await mode(dirname(path))).toBe(0o700)
})

posixTest('an existing folder keeps its permissions', async () => {
  const { path } = await runLogger(WRITE_AND_DRAIN, async (log) => {
    await mkdir(dirname(log), { recursive: true })
    await chmod(dirname(log), 0o755)
  })
  expect(await mode(dirname(path))).toBe(0o755)
  expect(await mode(path)).toBe(0o600)
})

posixTest(
  'a log path from the environment keeps ordinary permissions',
  async () => {
    const { path, root } = await runLogger(WRITE_AND_DRAIN, undefined, {
      OPENCODE_ANTHROPIC_AUTH_LOG_FILE: 'chosen.log',
    })
    expect(await mode(join(root, 'chosen.log'))).toBe(0o666)
    expect(await Bun.file(path).exists()).toBe(false)
  },
)

test('a folder that cannot be created leaves logging silent and the process free to exit', async () => {
  const started = Date.now()
  const { path } = await runLogger(
    `
      for (let i = 0; i < 60; i++) logger.info('test', 'row');
      if (await drainLogger()) throw new Error('the log folder is a file');
      logger.info('test', 'row');
    `,
    async (log) => {
      await mkdir(dirname(dirname(log)), { recursive: true })
      await writeFile(dirname(log), 'not a folder')
    },
  )
  expect(Date.now() - started).toBeLessThan(8_000)
  expect(await Bun.file(dirname(path)).text()).toBe('not a folder')
})

posixTest('a full default log rotates in its folder', async () => {
  const { path } = await runLogger(WRITE_AND_DRAIN, async (log) => {
    await mkdir(dirname(log), { recursive: true })
    await writeFile(log, 'x'.repeat(5 * 1024 * 1024))
    await writeFile(`${log}.1`, 'older')
  })
  expect((await stat(`${path}.1`)).size).toBe(5 * 1024 * 1024)
  expect(await Bun.file(`${path}.2`).text()).toBe('older')
  expect(await Bun.file(path).text()).toContain(' row ')
  expect(await mode(path)).toBe(0o600)
})
