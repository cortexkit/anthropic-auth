import { heapStats } from 'bun:jsc'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CacheKeepManager } from '../cachekeep.ts'
import { CacheKeepStore } from '../cachekeep-store.ts'
import { requestCacheLifetimeMs } from '../session-cache-policy.ts'

const MiB = 1024 * 1024
const hash = (id: string) => createHash('sha256').update(id).digest('hex')
const storage = {
  version: 1,
  accounts: [],
  cacheKeep: { enabled: true, always: true },
  claudeCache: { enabled: true, mode: 'hybrid' },
} satisfies Parameters<CacheKeepManager['track']>[0]['storage']

function track(manager: CacheKeepManager, id: string, text: string) {
  const bodyText = JSON.stringify({
    model: 'claude-sonnet-4-6',
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text,
            cache_control: { type: 'ephemeral', ttl: '1h' },
          },
        ],
      },
    ],
  })
  const ttlMs = requestCacheLifetimeMs(bodyText)
  const started = performance.now()
  const result = manager.track({
    sessionId: id,
    url: 'https://api.anthropic.com/v1/messages',
    headers: new Headers(),
    storage,
    cacheMode: 'hybrid',
    oauthAccountIdentity: 'test-account',
    bodyText,
    ttlMs,
  })
  const elapsed = performance.now() - started
  expect(result.tracked).toBe(true)
  return elapsed
}

function heapBytes() {
  Bun.gc(true)
  const { heapSize, extraMemorySize } = heapStats()
  return heapSize + extraMemorySize
}

test('ten persisted wide requests give up their original strings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cachekeep-heap-'))
  const store = new CacheKeepStore({
    root,
    storageId: 'heap',
    pluginVersion: 'test',
  })
  const manager = new CacheKeepManager({
    loadStorage: async () => storage,
    resolveSettings: (settings) => settings,
    onTargetChanged: (target) => store.changed(target),
  })
  try {
    const empty = heapBytes()
    const times = Array.from({ length: 10 }, (_, n) =>
      track(manager, `heap-${n}`, `${'a'.repeat(2 * MiB - 2)}Ā${n}`),
    ).sort((a, b) => a - b)
    const before = heapBytes() - empty
    await store.drain()
    const after = heapBytes() - empty
    console.log(
      `CacheKeep ten 2 MiB UTF-16-wide bodies: retained ${(before / MiB).toFixed(2)} MiB before / ${(after / MiB).toFixed(2)} MiB after; median synchronous track ${((times[4]! + times[5]!) / 2).toFixed(3)} ms`,
    )
    expect(await readdir(store.directory)).toHaveLength(10)
    expect(manager.trackedCount()).toBe(10)
    expect(before).toBeGreaterThan(30 * MiB)
    expect(after).toBeLessThan(12 * MiB)
  } finally {
    await manager.dispose()
    store.abandonWrites()
    await rm(root, { recursive: true, force: true })
  }
})

test('startup leaves an expired record alone when the host declines it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cachekeep-expiry-'))
  let now = Date.now()
  const options = {
    root,
    storageId: 'expiry',
    pluginVersion: 'test',
    sessionClaims: true,
    now: () => now,
  }
  const unclaimed = new CacheKeepStore(options)
  const live = new CacheKeepStore(options)
  const scanning = new CacheKeepStore(options)
  const manager = new CacheKeepManager({
    now: () => now,
    loadStorage: async () => storage,
    onTargetChanged: (target) =>
      (target.id === 'unclaimed' ? unclaimed : live).changed(target),
  })
  try {
    track(manager, 'unclaimed', 'expired without owner')
    track(manager, 'claimed', 'expired with a live owner')
    await Promise.all([unclaimed.drain(), live.drain()])
    await unclaimed.releaseClaims(() => true)
    now += 60 * 60_000 + 1
    track(manager, 'fresh', 'new enough to restore')
    await live.drain()
    // Let the scan see the fresh record too, without a claim.
    await live.releaseClaims((key) => key === hash('fresh'))
    await scanning.load(now, () => undefined)
    expect((await readdir(scanning.directory)).sort()).toEqual(
      ['unclaimed', 'claimed', 'fresh']
        .map((id) => `${hash(id)}.json.gz`)
        .sort(),
    )
  } finally {
    await manager.dispose()
    await Promise.all(
      [unclaimed, live, scanning].map((store) =>
        store.releaseClaims(() => true),
      ),
    )
    await rm(root, { recursive: true, force: true })
  }
})
