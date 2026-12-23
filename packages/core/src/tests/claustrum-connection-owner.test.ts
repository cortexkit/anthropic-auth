import { test as bunTest, expect } from 'bun:test'
import {
  chmod,
  chown,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { detectClaustrumConnection } from '../claustrum.ts'
import { connectNativeVaultScopedClient } from '../native-vault-runtime.ts'
import { createTestLifetimeSuite } from './test-lifetime.ts'

const { test: lifetimeTest, deferCleanup } = createTestLifetimeSuite()
// Windows has no user numbers or permission bits; its temp folder is private.
const test = process.platform === 'win32' ? bunTest.skip : lifetimeTest

/** A listener that hangs up at once, and a connection file that names it. */
async function listener() {
  const root = await mkdtemp(join(tmpdir(), 'claustrum-owner-'))
  deferCleanup(() => rm(root, { recursive: true, force: true }))
  let connections = 0
  const server = createServer((socket) => {
    connections++
    socket.on('error', () => {})
    socket.destroy()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  deferCleanup(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  )
  const { port } = server.address() as { port: number }
  const path = join(root, 'subc-other.connection.json')
  await writeFile(
    path,
    JSON.stringify({
      schema: 1,
      wire_version: 2,
      endpoints: [{ host: '127.0.0.1', port }],
      key: Array(32).fill(7),
      daemon_id: Array(16).fill(7),
      pid: process.pid,
    }),
    { mode: 0o600 },
  )
  return { path, connections: () => connections }
}

const connectError = (path: string) =>
  connectNativeVaultScopedClient(path).then(
    () => undefined,
    (error: unknown) => error as Error,
  )

test('a private connection file of this account is used', async () => {
  const vault = await listener()
  expect((await detectClaustrumConnection(vault.path)).status).toBe('available')
  expect(await connectError(vault.path)).toBeDefined()
  expect(vault.connections()).toBeGreaterThan(0)
})

test('a connection file others can read is refused before any connection', async () => {
  const vault = await listener()
  await chmod(vault.path, 0o644)
  expect((await detectClaustrumConnection(vault.path)).status).toBe('malformed')
  expect(String(await connectError(vault.path))).toContain(
    'insecure permissions',
  )
  expect(vault.connections()).toBe(0)
})

test('a connection file of another account is refused, also through a link', async () => {
  const vault = await listener()
  let path = vault.path
  if (process.geteuid?.() === 0) await chown(path, 65_534, 65_534)
  else {
    // Only root can give a file away, so use one that belongs to root already.
    path = '/etc/passwd'
    expect((await stat(path)).uid).toBe(0)
  }
  const link = join(dirname(vault.path), 'subc-link.connection.json')
  await symlink(path, link)
  for (const candidate of [path, link]) {
    expect((await detectClaustrumConnection(candidate)).status).toBe(
      'malformed',
    )
    expect(String(await connectError(candidate))).toContain('is owned by uid')
  }
  expect(vault.connections()).toBe(0)
})
