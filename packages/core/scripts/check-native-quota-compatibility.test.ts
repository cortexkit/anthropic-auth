import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { readVaultRoster } from '@cortexkit/common-auth/claustrum'
import type { QuotaCodec } from '@cortexkit/common-auth/quota'
import {
  fetchOAuthQuotaSnapshot,
  type OAuthQuotaSnapshot,
} from '../src/accounts.ts'
import { normalizeInsulaClaudeQuota } from '../src/insula-quota.ts'
import {
  fromNativeQuotaMap,
  type NativeQuotaMap,
  nativeQuotaCodec,
  toNativeQuotaMap,
} from '../src/native-quota-codec.ts'
import type { decodeNativeRuntime } from '../src/native-runtime.ts'
import { resolveNativePoolPaths } from '../src/pool-paths.ts'
import { createNativePoolStore } from '../src/pool-store.ts'
import { joinQuota } from '../src/quota-join.ts'
import {
  createVaultPruningFixture,
  day,
  pruneNow,
} from '../src/tests/native-vault-pruning-fixture.ts'

async function run(command: string[], cwd: string) {
  const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0)
    throw new Error(`${command.join(' ')} exited ${code}: ${stderr}`)
  return stdout
}

async function publishedCoreRoot(version: string) {
  const scratch = new URL('../../../target/scratch/', import.meta.url).pathname
  await mkdir(scratch, { recursive: true })
  return mkdtemp(join(scratch, `rollback-${version}-`))
}

async function loadPublishedCore<T>(
  root: string,
  version: string,
  names: string,
) {
  // npm 11 prints an array of records, npm 12 an object keyed by package name.
  const packed: unknown = JSON.parse(
    await run(
      [
        'npm',
        'pack',
        `@cortexkit/anthropic-auth-core@${version}`,
        '--json',
        '--pack-destination',
        root,
      ],
      root,
    ),
  )
  const [pack] = (
    Array.isArray(packed) ? packed : Object.values(packed as object)
  ) as Array<{ filename: string; version: string; shasum: string }>
  if (pack?.version !== version) throw new Error('Wrong compatibility release')
  console.log(
    'QUOTA_COMPATIBILITY_PACK',
    JSON.stringify({ version: pack.version, shasum: pack.shasum }),
  )
  const consumer = join(root, 'consumer')
  await mkdir(consumer)
  await writeFile(
    join(consumer, 'package.json'),
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: {
        '@cortexkit/anthropic-auth-core': `file:${join(root, pack.filename)}`,
      },
    }),
  )
  await run([process.execPath, 'install'], consumer)
  const dist = join(
    consumer,
    'node_modules/@cortexkit/anthropic-auth-core/dist',
  )
  const source = await readFile(join(dist, 'index.js'), 'utf8')
  // Expose the private readers without changing any of the packed code.
  const hook = join(dist, 'compatibility-codec.js')
  await writeFile(hook, `${source}\nexport {${names}};\n`)
  return (await import(pathToFileURL(hook).href)) as T
}

async function checkPublishedQuotaCodec(version: string) {
  const root = await publishedCoreRoot(version)
  try {
    const { nativeQuotaCodec: legacyNativeQuotaCodec } =
      await loadPublishedCore<{
        nativeQuotaCodec: QuotaCodec
      }>(root, version, 'nativeQuotaCodec')
    const identity = '11111111-1111-4111-8111-111111111111'
    const poll: OAuthQuotaSnapshot = {
      accountIdentity: identity,
      source: 'poll',
      checkedAt: 1000,
      five_hour: { usedPercent: 20, remainingPercent: 80, checkedAt: 1000 },
      seven_day: { usedPercent: 30, remainingPercent: 70, checkedAt: 1000 },
      scoped: [
        {
          id: 'fable',
          title: 'Fable',
          modelName: 'Fable',
          usedPercent: 40,
          remainingPercent: 60,
          checkedAt: 1000,
        },
      ],
      extraUsage: {
        used: { amountMinor: 10, currency: 'USD', exponent: 2 },
        limit: { amountMinor: 100, currency: 'USD', exponent: 2 },
        exhausted: false,
      },
    }
    const headers: OAuthQuotaSnapshot = {
      accountIdentity: identity,
      source: 'headers',
      checkedAt: 2000,
      five_hour: { usedPercent: 12, remainingPercent: 88, checkedAt: 2000 },
      seven_day: { usedPercent: 21, remainingPercent: 79, checkedAt: 2000 },
    }
    const weeklyOnly = { ...poll, five_hour: undefined }
    const weeklyHeaders = { ...headers, five_hour: undefined }
    const noLimits = await fetchOAuthQuotaSnapshot({
      accessToken: 'synthetic-enterprise-access',
      now: () => 1000,
      fetchImpl: Object.assign(async () => Response.json({}), {
        preconnect: fetch.preconnect,
      }),
    })
    const insula = normalizeInsulaClaudeQuota(
      {
        provider: 'claude',
        account: identity,
        fetchedAt: new Date(1500).toISOString(),
        source: 'vault',
        usage: { secondary: { usedPercent: 15 } },
      },
      { fetchedAt: 1500 },
    )
    if (!insula) throw new Error('Expected a cached quota reading')
    const afterHeaders = fromNativeQuotaMap(
      nativeQuotaCodec.merge(
        toNativeQuotaMap(weeklyOnly),
        toNativeQuotaMap(weeklyHeaders),
      ),
    )
    const cases: Array<{ name: string; readings: OAuthQuotaSnapshot[] }> = [
      { name: 'full poll', readings: [poll] },
      { name: 'poll followed by headers', readings: [poll, headers] },
      {
        name: 'local poll clock survives newer headers on both standard windows',
        readings: [{ ...poll, scoped: [] }, headers],
      },
      {
        name: 'vault Insula reading brings the poll clock forward independently of headers',
        readings: [
          weeklyOnly,
          weeklyHeaders,
          {
            ...joinQuota(insula, afterHeaders, Date.now()),
            accountIdentity: identity,
          },
        ],
      },
      {
        name: 'headers followed by an older poll',
        readings: [headers, poll],
      },
      {
        name: 'newer complete poll clears optional fields',
        readings: [poll, { ...headers, source: 'poll', scoped: [] }],
      },
      { name: 'headers only', readings: [headers] },
      {
        name: 'scoped only',
        readings: [
          {
            accountIdentity: identity,
            source: 'poll',
            checkedAt: 1000,
            scoped: poll.scoped,
          },
        ],
      },
      {
        name: 'no-limits poll',
        readings: [{ ...noLimits, accountIdentity: identity }],
      },
      {
        name: 'extra usage only',
        readings: [
          {
            accountIdentity: identity,
            source: 'poll',
            checkedAt: 1000,
            extraUsage: poll.extraUsage,
          },
        ],
      },
    ]
    for (const [index, scenario] of cases.entries()) {
      const directory = join(root, `pool-${index}`)
      await mkdir(directory)
      const paths = await resolveNativePoolPaths(join(directory, 'auth.json'))
      const writer = createNativePoolStore({ paths, quota: nativeQuotaCodec })
      try {
        await writer.initialize()
        await writer.add({
          id: 'main',
          identity,
          credential: {
            type: 'oauth',
            access: 'sk-ant-oat01-compatibility',
            refresh: 'synthetic',
            expires: Date.now() + 3_600_000,
          },
        })
        for (const reading of scenario.readings)
          await writer.recordQuota(
            'main',
            { credentialEpoch: 1, identity },
            toNativeQuotaMap(reading),
          )
      } finally {
        await writer.close()
      }
      const reader = createNativePoolStore({ paths, quota: nativeQuotaCodec })
      try {
        const loaded = await reader.read()
        if (loaded.status !== 'ready')
          throw new Error(`Pool not ready: ${scenario.name}`)
        const written = loaded.rows.find((row) => row.id === 'main')?.quota
        expect({
          scenario: scenario.name,
          accepted: legacyNativeQuotaCodec.validate(written),
        }).toEqual({ scenario: scenario.name, accepted: true })
        // A known-incompatible field proves that the old validator is actually
        // enforcing its closed metadata format, not merely accepting all inputs.
        const map = written as NativeQuotaMap
        const incompatible = {
          ...map,
          anthropic: { ...map.anthropic, futureFormatField: 1 },
        }
        expect(legacyNativeQuotaCodec.validate(incompatible)).toBe(false)
      } finally {
        await reader.close()
      }
    }
    console.log(
      `QUOTA_COMPATIBILITY_ACCEPTED ${cases.length} persisted quota shapes`,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** Network integration guard against making a shared pool unreadable after rollback. */
test.each(['2.2.7', '2.16.4', '2.17.1', '2.25.0'])(
  'quota maps written by the shared store remain accepted by the published Core %s codec',
  checkPublishedQuotaCodec,
  60_000,
)

test.each(['2.17.1', '2.18.0'])(
  'vault runtime after pruning and its roster remain readable by published Core %s',
  async (version) => {
    const root = await publishedCoreRoot(version)
    try {
      const core = await loadPublishedCore<{
        decodeNativeRuntime: typeof decodeNativeRuntime
        readVaultRoster: typeof readVaultRoster
      }>(root, version, 'decodeNativeRuntime, readVaultRoster')
      const fixture = await createVaultPruningFixture(root)
      try {
        const lastUsed = pruneNow - 31 * day
        await fixture.seed({ 1: { lastUsed }, 9: { lastUsed } })
        const roster = await fixture.refresh()
        const before = await readFile(fixture.vaultPaths.roster, 'utf8')
        await fixture.waitForPrune()
        const runtime: unknown = JSON.parse(
          await readFile(fixture.vaultPaths.runtime, 'utf8'),
        )
        const decoded = core.decodeNativeRuntime(
          runtime,
          fixture.vaultPaths.storageId,
        )
        const current = fixture.rowFor(9)
        expect(Object.keys(decoded.accounts)).toEqual([current.routeId])
        expect(decoded.accounts[current.routeId]).toMatchObject({
          binding: {
            kind: 'custody',
            credentialId: current.credentialId,
            accountIdentity: current.accountIdentity,
            recordVersion: 1,
          },
          lastUsed,
        })
        expect(await core.readVaultRoster(fixture.vaultPaths.roster)).toEqual(
          roster,
        )
        expect(await readFile(fixture.vaultPaths.roster, 'utf8')).toBe(before)
      } finally {
        await fixture.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  60_000,
)
