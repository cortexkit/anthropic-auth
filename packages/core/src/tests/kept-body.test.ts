import { expect, test } from 'bun:test'
import { gzipSync } from 'node:zlib'
import { CacheKeepManager, KeptBody } from '../cachekeep.ts'
import { __setLogTestSink, getLogLevel, setLogLevel } from '../logger.ts'

test('a read begun as the original string is dropped gets the same wire body', async () => {
  const text = '{"content":"a\nĀ\ud800"}'
  const body = new KeptBody(text)
  const first = body.text()
  await body.seal(gzipSync(JSON.stringify({ bodyText: text })))
  expect(body.unsealedText()).toBeUndefined()
  expect(await first).toBe(text)
  expect(await body.text()).toBe(text)
  body.release()
})

test('asynchronous compaction preserves even non-ASCII and unpaired code units', async () => {
  const text = '{"content":"Ā\ud800"}'
  const body = new KeptBody(text)
  const sealing = body.seal()
  expect(await body.text()).toBe(text)
  await sealing
  expect(body.unsealedText()).toBeUndefined()
  expect(await body.text()).toBe(text)
  body.release()
})

test('a body without a restart writer compacts without blocking acceptance', async () => {
  const manager = new CacheKeepManager({ loadStorage: async () => storage })
  try {
    expect(manager.track(input).tracked).toBe(true)
    const body = manager.trackedRequest(input.sessionId)!.body
    expect(body.unsealedText()).toBe(input.bodyText)
    const compacted = Promise.withResolvers<void>()
    body.beforeDrop(() => compacted.resolve())
    await compacted.promise
    expect(body.unsealedText()).toBeUndefined()
    expect(await body.text()).toBe(input.bodyText)
  } finally {
    await manager.dispose()
  }
})

const storage = {
  version: 1,
  accounts: [],
  cacheKeep: { enabled: true, always: true },
  claudeCache: { enabled: true, mode: 'hybrid' },
} satisfies Parameters<CacheKeepManager['track']>[0]['storage']

const input = {
  sessionId: 'session',
  url: 'https://api.anthropic.com/v1/messages',
  headers: new Headers(),
  bodyText:
    '{"model":"claude-sonnet-4-6","cache_control":{"type":"ephemeral"},"messages":[]}',
  storage,
  cacheMode: 'hybrid',
}

test.each(['replace', 'forget', 'release', 'dispose'] as const)(
  'a late compaction cannot restore a body after %s',
  async (ended) => {
    const manager = new CacheKeepManager({ loadStorage: async () => storage })
    try {
      expect(manager.track(input).tracked).toBe(true)
      const body = manager.trackedRequest(input.sessionId)!.body
      const pending = body.seal()
      if (ended === 'replace')
        manager.track({
          ...input,
          bodyText: input.bodyText.replace('[]', '[{}]'),
        })
      else if (ended === 'forget') manager.untrack(input.sessionId)
      else if (ended === 'release') manager.releaseTarget(input.sessionId)
      else await manager.dispose()
      await pending
      await expect(body.text()).rejects.toThrow('no longer available')
      if (ended === 'replace')
        expect(
          await manager.trackedRequest(input.sessionId)?.body.text(),
        ).toContain('[{}]')
      else expect(manager.trackedRequest(input.sessionId)).toBeUndefined()
    } finally {
      await manager.dispose()
    }
  },
)

test('a corrupt compact body retires the warm as invalid JSON without sending', async () => {
  let now = 1000
  let sends = 0
  const manager = new CacheKeepManager({
    loadStorage: async () => storage,
    now: () => now,
    fetchImpl: (async () => {
      sends++
      return Response.json({})
    }) as unknown as typeof fetch,
  })
  const level = getLogLevel()
  const records: unknown[] = []
  setLogLevel('debug')
  __setLogTestSink((record) => records.push(record))
  try {
    expect(manager.track(input).tracked).toBe(true)
    await manager
      .trackedRequest(input.sessionId)!
      .body.seal(Buffer.from('invalid gzip'))
    now += 55 * 60_000
    await manager.tick()
    expect(sends).toBe(0)
    expect(manager.trackedCount()).toBe(0)
    expect(records).toContainEqual(
      expect.objectContaining({
        message: 'stopped warming session',
        payload: expect.objectContaining({
          reason: 'invalid-json',
          detail: 'body is not valid JSON',
        }),
      }),
    )
  } finally {
    __setLogTestSink(null)
    setLogLevel(level)
    await manager.dispose()
  }
})
