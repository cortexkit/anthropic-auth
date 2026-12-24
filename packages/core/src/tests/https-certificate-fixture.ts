import { join } from 'node:path'

/** A loopback server whose issuing CA is not in the test runner's trust store. */
export async function httpsCertificateFixture(
  directory: string,
  fetch: (request: Request) => Response,
) {
  const openssl = (...args: string[]) => {
    const result = Bun.spawnSync(['openssl', ...args], { cwd: directory })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  }
  openssl(
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=Local certificate test CA',
    '-keyout',
    'root.key',
    '-out',
    'root.pem',
  )
  openssl(
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-subj',
    '/CN=127.0.0.1',
    '-keyout',
    'server.key',
    '-out',
    'server.csr',
  )
  await Bun.write(join(directory, 'leaf.ext'), 'subjectAltName=IP:127.0.0.1\n')
  openssl(
    'x509',
    '-req',
    '-in',
    'server.csr',
    '-CA',
    'root.pem',
    '-CAkey',
    'root.key',
    '-set_serial',
    '1',
    '-days',
    '1',
    '-extfile',
    'leaf.ext',
    '-out',
    'server.pem',
  )
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    tls: {
      key: Bun.file(join(directory, 'server.key')),
      cert: Bun.file(join(directory, 'server.pem')),
    },
    fetch,
  })
  return { server, ca: await Bun.file(join(directory, 'root.pem')).text() }
}
