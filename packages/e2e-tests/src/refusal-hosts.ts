import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  isolatedPackedHostEnv,
  packedHostNpmCache,
} from '../../opencode/src/tests/support/packed-host-install'
import { fixtureSource, toolChunkTimeoutMs } from './mock-refusal'
import { hostPlatformEnv, spawnOpencode } from './opencode-runner'
import { fixturePolicy, secondFixtureIdentity } from './refusal-fixture-policy'
import { newerPrimaryControl } from './refusal-newer-primary'

export const repo = resolve(import.meta.dir, '../../..')
export const hosts = {
  oc1: { pkg: 'opencode-ai', version: '1.19.6', bin: 'opencode' },
  oc2: { pkg: '@opencode/cli', version: '2.6.7', bin: 'opencode' },
  pi: { pkg: '@earendil-works/pi-coding-agent', version: '1.6.0', bin: 'pi' },
} as const
const oc2PlatformPackages = {
  '2.6.7': {
    x64: {
      integrity:
        'sha512-4pfpm0qmYurFPWJe30ev/hw6BTub0mgdLkBgqukTsQxwOh/DIF0erJsB0mSbT6VSMJS8i/ZyHlMOQVAvSfbvRA==',
      sha256:
        'e92f7128630d206bd32ae5a8e9adfed106b1c97082ffdc591e742ae6a396d34f',
    },
    arm64: {
      integrity:
        'sha512-AorHS/AjYMOe28JI/EWBVpNLf7eQSMpU8sGf8rK8SENixtiKGtYxPRGdwPvNUVtyf+5tuVgiwmmOiZdiS4K1Ug==',
      sha256:
        '1eeba81d810fff55f6cfbbacbeb566ee8b39c542b21650137000879294643634',
    },
  },
  '2.5.1': {
    x64: {
      integrity:
        'sha512-U0NG5ofVscMnoZoDas9NUfZ+6dDc26Tm1yhBBpcR2LioteLzy4dyKjxYVFTFjS0UinqiKLn0iJfbDzG4XUONjg==',
      sha256:
        '68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b',
    },
    arm64: {
      integrity:
        'sha512-2CZ0V0Fd5be4B1K+eh9B8UISg+LxifXlwsiOMGCCgZswYeqVrPLu7XbXA0+WYk/sAAC6sydUer8YJxoEJJwMpA==',
      sha256:
        '4b96d3cd2390ee0479eb9214510a3885b144f7d61f25cbfe913afa12bb58efd3',
    },
  },
  '2.4.3': {
    x64: {
      integrity:
        'sha512-omqmwxOaacxdw7hsHRZ2d7MX6ivX0iUUBX3WxUIrCXwcliFW9xcnkj86Mn+Cd4PMnc1ACqMKDcOJKjVEIO8NaA==',
      sha256:
        'a96b460eb050b92ae49ab6598d6652790870c8e211c325ad907f89ebd54ea184',
    },
    arm64: {
      integrity:
        'sha512-oDzDRdet9y+pKrhpKpbLxBgijo21QmnrXyj5FpkZYCrnCa/vU1Jq9dVDJDpX1iggM4vn0TRbwUvE4CzlxwgcgA==',
      sha256:
        'fc5b7d0be9244aa524cc462a9680206199ee1495f86f697c755168af7b9f48c9',
    },
  },
} as const

// npm resolves each host's dependencies from packages published before this
// time. Without it, a dependency published minutes before a run can be picked
// while its tarball is not yet downloadable, and the install fails with a 404.
// Move it forward when a host version above is raised past it.
const RESOLVE_BEFORE = '2026-11-21T00:00:00Z'
export type Host = keyof typeof hosts
export type Env = Record<string, string>

export function requireHostEnv(env: Env, key: string) {
  const value = env[key]
  if (!value) throw new Error(`Missing isolated host setting: ${key}`)
  return value
}

export async function hostEnv(root: string) {
  const env = await isolatedPackedHostEnv(root, {
    path: process.env.PATH ?? '/usr/bin:/bin',
    password: 'refusal-local-server-only',
    npmCache: packedHostNpmCache(repo),
  })
  return {
    ...env,
    ...hostPlatformEnv(
      requireHostEnv(env, 'HOME'),
      requireHostEnv(env, 'TMPDIR'),
    ),
  }
}

export async function run(
  cmd: string[],
  cwd: string,
  env: Env,
  timeout = 60_000,
) {
  const child = Bun.spawn({
    cmd,
    cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout,
    killSignal: 'SIGKILL',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

export async function mustRun(
  cmd: string[],
  cwd: string,
  env: Env,
  timeout?: number,
) {
  const result = await run(cmd, cwd, env, timeout)
  if (result.code !== 0)
    throw new Error(`${cmd.join(' ')} failed: ${JSON.stringify(result)}`)
  return result.stdout
}

async function installOc2(
  dir: string,
  env: Env,
  version: keyof typeof oc2PlatformPackages,
) {
  const { platform, arch } = process
  if (platform !== 'linux' || (arch !== 'x64' && arch !== 'arm64'))
    throw new Error(
      `OpenCode 2 refusal fixture does not support ${platform}/${arch}`,
    )
  const { integrity, sha256 } = oc2PlatformPackages[version][arch]
  const pkg = `@opencode/cli-linux-${arch}`
  // npm verifies the tarball against the lockfile integrity. Install the
  // platform binary directly so no wrapper postinstall can select another one.
  await mustRun(
    [
      'npm',
      'install',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      `${pkg}@${version}`,
    ],
    dir,
    env,
    120_000,
  )
  const lock = JSON.parse(
    await readFile(join(dir, 'package-lock.json'), 'utf8'),
  )
  const path = `node_modules/${pkg}`
  if (lock.packages?.[path]?.integrity !== integrity)
    throw new Error(`Tarball integrity mismatch for ${pkg}@${version}`)
  const executable = join(dir, path, 'bin', hosts.oc2.bin)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(executable)) hash.update(chunk)
  if (hash.digest('hex') !== sha256)
    throw new Error(`Binary SHA-256 mismatch for ${pkg}@${version}`)
  return executable
}

/** Older OpenCode 2 releases that some tests also run against. */
const olderOc2 = { 'oc2-legacy': '2.4.3', 'oc2-2.5.1': '2.5.1' } as const

export async function installHost(
  host: Host | keyof typeof olderOc2,
  root: string,
) {
  const { pkg, version, bin } =
    host in olderOc2
      ? { ...hosts.oc2, version: olderOc2[host as keyof typeof olderOc2] }
      : hosts[host as Host]
  const dir = join(root, host)
  const env = await hostEnv(dir)
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true }))
  let executable: string
  if (pkg === hosts.oc2.pkg) {
    executable = await installOc2(
      dir,
      env,
      version as keyof typeof oc2PlatformPackages,
    )
  } else {
    await mustRun(
      [
        'npm',
        'install',
        '--no-audit',
        '--no-fund',
        `--before=${RESOLVE_BEFORE}`,
        `${pkg}@${version}`,
      ],
      dir,
      env,
      120_000,
    )
    executable = join(dir, 'node_modules/.bin', bin)
  }
  const reported = (await mustRun([executable, '--version'], dir, env))
    .trim()
    .replace(/^opencode v/, '')
  if (reported !== version)
    throw new Error(`Expected ${pkg}@${version}, got ${reported}`)
  let configDependencies: string | undefined
  if (host === 'oc1') {
    configDependencies = join(root, 'oc1-config-deps')
    await mkdir(configDependencies)
    await writeFile(
      join(configDependencies, 'package.json'),
      JSON.stringify({
        private: true,
        dependencies: { '@opencode-ai/plugin': version },
      }),
    )
    await mustRun(
      [
        'npm',
        'install',
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        `--before=${RESOLVE_BEFORE}`,
      ],
      configDependencies,
      env,
    )
  }
  return { executable, configDependencies }
}

// Allow test traffic only on the mock port and, for OC2's CLI, the daemon port.
// Refuse to start if the kernel cannot enforce the network restriction.
export async function writeNetworkFence(root: string) {
  const file = join(root, 'lock-network.py')
  await writeFile(
    file,
    `import ctypes, os, socket, sys
class Rules(ctypes.Structure):
    _fields_ = [('fs', ctypes.c_uint64), ('net', ctypes.c_uint64)]
class Port(ctypes.Structure):
    _fields_ = [('access', ctypes.c_uint64), ('port', ctypes.c_uint64)]
libc = ctypes.CDLL(None, use_errno=True)
assert os.uname().machine in ('x86_64', 'aarch64')
def checked(result):
    if result < 0:
        raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))
    return result
rules = checked(libc.syscall(444, ctypes.byref(Rules(0, 2)), 16, 0))
for port in sys.argv[1].split(','):
    checked(libc.syscall(445, rules, 2, ctypes.byref(Port(2, int(port))), 0))
checked(libc.prctl(38, 1, 0, 0, 0))
checked(libc.syscall(446, rules, 0))
os.close(rules)
try:
    socket.create_connection(('127.0.0.1', 443), timeout=1)
except PermissionError:
    pass
else:
    sys.exit('HTTPS was not blocked by the sandbox')
os.execv(sys.argv[2], sys.argv[2:])
`,
  )
  return file
}

export function offlineEnv(env: Env): Env {
  return {
    ...env,
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_ANTHROPIC_AUTH_DISABLE_PROFILE_HYDRATION: '1',
  }
}

export async function readFixtureDumps(directory: string) {
  const files = await readdir(directory).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return []
    },
  )
  return Promise.all(
    files
      .filter((name) => name.endsWith('.json'))
      .map(async (name) => ({
        name,
        content: await readFile(join(directory, name), 'utf8'),
      })),
  )
}

export type HostFixture = {
  executable: string
  configDependencies?: string
  fence: string
  directory: string
  env: Env
  origin: string
  port: number
  shortTimeout: boolean
  persistent?: boolean
  mode?: 'client' | 'server' | 'off'
  model?: string
  oc2ModelCost?: {
    input: number
    output: number
    cache: { read: number; write: number }
  }
  oc2ModelFactsProbe?: { directory: string; modelID: string }
  hybridCache?: boolean
  overlap?: boolean
  relay?: { url: string; token: string; port: number }
  dump?: boolean
  routingCapture?: string
  /**
   * File with the stand-in's answers to routing questions, as JSON:
   * `{ id, answers }`. A new `id` starts the list again.
   */
  routingAnswers?: string
  /** Add a second account to the pool. */
  secondAccount?: boolean
  retryCapture?: string
}

/** One answer of the routing stand-in; `null` is silence. */
export type RoutingAnswer =
  | { account: 'main' | 'second' }
  | { waitMs: number; reason?: string }
  | { refused: string }
  | null

export function routingCaptureSource(
  file: string | undefined,
  answers?: string,
) {
  if (!file) return ''
  return `
import { appendFileSync as recordRouting, readFileSync as readRouting } from 'node:fs';
const routingScript = { id: undefined, next: 0 };
function routingAnswer(ask) {
  const { id, answers } = JSON.parse(readRouting(${JSON.stringify(answers ?? '')}, 'utf8'));
  if (id !== routingScript.id) Object.assign(routingScript, { id, next: 0 });
  const answer = answers[routingScript.next++];
  if (!answer) return null;
  if ('waitMs' in answer)
    return { refused: { code: 'concurrency_full', resets_at_ms: Date.now() + answer.waitMs, reason: answer.reason } };
  if ('refused' in answer) return { refused: { code: answer.refused } };
  return ask.candidates.accounts.find(
    ({ account_id }) => (account_id === ${JSON.stringify(secondFixtureIdentity)}) === (answer.account === 'second'),
  );
}
globalThis[Symbol.for('cortexkit.routing')] = (sessionId) => ({
  accountFor(ask) {
    recordRouting(${JSON.stringify(file)}, JSON.stringify({ sessionId, ask }) + '\\n');
    ${answers ? 'return Promise.resolve(routingAnswer(ask));' : ''}
  },
  report(report) {
    recordRouting(${JSON.stringify(file)}, JSON.stringify({ sessionId, report }) + '\\n');
    return new Promise(() => {});
  },
});
`
}

export function parseCompleteJsonLines<T = unknown>(contents: string): T[] {
  // The writer may still be appending the last record. Only parse lines it ended.
  return contents
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line))
}

export type Outcome = {
  raw: unknown
  stored: unknown[]
  sessionCost?: number
  diagnostics: string
}

export type HostSession = {
  prompt: (text: string) => Promise<Outcome>
  /** Stop the running turn, as Esc does. */
  interrupt?: () => Promise<void>
  /** Queue what the /claude menu's lane start queues, and wait for the session. */
  laneStart?: () => Promise<Outcome>
  /** Summarize the chat's history, as /compact does. */
  compact?: () => Promise<Outcome>
  close: () => Promise<void>
  restart?: () => Promise<void>
  policy?: ReturnType<typeof fixturePolicy>
  editReply?: (from: string, to: string) => Promise<void>
  newerPrimary?: ReturnType<typeof newerPrimaryControl>['send']
  readDiagnostics?: () => Promise<string>
  readDumps?: () => ReturnType<typeof readFixtureDumps>
  waitForTrackedPrefix?: () => Promise<void>
}

export async function startOc1(fixture: HostFixture): Promise<HostSession> {
  const {
    executable,
    fence,
    directory,
    env,
    origin,
    port,
    configDependencies,
    shortTimeout,
    mode = 'client',
    model = fixtureSource,
    hybridCache,
    overlap,
    relay,
    dump,
  } = fixture
  const launcher = join(directory, 'opencode')
  await writeFile(
    launcher,
    `#!/bin/sh\nexec python3 ${JSON.stringify(fence)} ${[port, relay?.port].filter(Boolean).join(',')} ${JSON.stringify(executable)} "$@"\n`,
  )
  await chmod(launcher, 0o700)
  const newer = overlap ? newerPrimaryControl(directory) : undefined
  const host = await spawnOpencode({
    executable: launcher,
    configDependencies,
    anthropicBaseURL: origin,
    refusalFallbackMode: mode,
    hybridCache,
    relay: relay && { url: relay.url, token: relay.token, transport: 'http' },
    fixtureSettings: {
      ...(hybridCache && { cache_keep_enabled: true, cache_keep_always: true }),
      ...(dump && { dump_enabled: true }),
    },
    childBaseEnv: env,
    childTmpDir: requireHostEnv(env, 'TMPDIR'),
    beforeSpawn: async ({ configDir }) => {
      const file = join(configDir, 'opencode.json')
      const config = JSON.parse(await readFile(file, 'utf8'))
      config.provider.anthropic.models[model] = {
        status: 'active',
        name: 'Opus 5.5',
        limit: { context: 1_000_000, output: 4096 },
      }
      if (shortTimeout)
        config.provider.anthropic.options = { chunkTimeout: toolChunkTimeoutMs }
      if (newer || fixture.routingCapture) {
        const addon = join(configDir, 'fixture-overlap.mjs')
        await writeFile(
          addon,
          `${newer?.source ?? ''}
${routingCaptureSource(fixture.routingCapture)}
import { AnthropicAuthPlugin } from ${JSON.stringify(config.plugin[1])};
 export const FixtureAnthropicPlugin = async (input) => {
   const plugin = await AnthropicAuthPlugin(input);
   ${
     newer
       ? `
   const loader = plugin.auth.loader;
  plugin.auth.loader = async (...args) => {
    const auth = await loader(...args);
    if (!auth.fetch) return auth;
    return { ...auth, fetch: (url, init) => {
      if (typeof init?.body === 'string') {
        const body = JSON.parse(init.body);
        if (body.model === ${JSON.stringify(model)} && body.max_tokens > 0 && Array.isArray(body.messages)) {
          sendNewer = async (text, edit) => {
            const history = editHistory(body.messages, edit);
            const next = { ...body, messages: [...history, { role: 'user', content: text }] };
            const response = await auth.fetch(url, { ...init, body: JSON.stringify(next) });
            return { status: response.status, stream: await response.text() };
          };
          return Promise.resolve(auth.fetch(url, init)).then(observeResponseText);
        }
      }
      return auth.fetch(url, init);
    } };
   };
   `
       : ''
   }
   return plugin;
};
`,
        )
        config.plugin[1] = pathToFileURL(addon).href
      }
      await writeFile(file, JSON.stringify(config))
    },
  })
  const call = async (
    path: string,
    body?: unknown,
    method = body ? 'POST' : 'GET',
  ) => {
    const response = await fetch(`${host.url}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(55_000),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`OC1 ${response.status} ${path}: ${text}`)
    return JSON.parse(text)
  }
  try {
    const { id } = await call('/session', { title: 'Refusal fixture' })
    if (!id) throw new Error('OC1 did not create a session')
    const readDiagnostics = () =>
      readFile(
        join(host.env.tempDir, 'opencode-anthropic-auth.log'),
        'utf8',
      ).catch(() => '')
    return {
      readDiagnostics,
      readDumps: () => readFixtureDumps(join(host.env.tempDir, 'dumps')),
      async prompt(text) {
        const raw = await call(`/session/${id}/message`, {
          model: { providerID: 'anthropic', modelID: model },
          parts: [{ type: 'text', text }],
        })
        return {
          raw,
          stored: await call(`/session/${id}/message`),
          diagnostics: `${host.stdout()}\n${host.stderr()}\n${await readDiagnostics()}`,
        }
      },
      async editReply(from, to) {
        const messages = (await call(`/session/${id}/message`)) as Array<{
          info: { role: string; id: string }
          parts: Array<{ id: string; type: string; text?: string }>
        }>
        const latest = messages.findLast(
          ({ info }) => info.role === 'assistant',
        )
        const part = latest?.parts.find(
          ({ type, text }) => type === 'text' && text === from,
        )
        if (!latest || !part)
          throw new Error('Fixture reply part not found in OpenCode 1')
        await call(
          `/session/${id}/message/${latest.info.id}/part/${part.id}`,
          { ...part, text: to },
          'PATCH',
        )
      },
      close: host.kill,
      newerPrimary: newer?.send,
      policy:
        host.native &&
        fixturePolicy(
          host.native.paths,
          'opencode',
          join(host.env.configDir, 'anthropic-auth-settings.jsonc'),
        ),
    }
  } catch (error) {
    await host.kill()
    throw error
  }
}
