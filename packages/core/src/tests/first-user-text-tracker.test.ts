import { heapStats } from 'bun:jsc'
import { expect, test } from 'bun:test'
import {
  ClaudeCodeFirstUserTextTracker,
  computeCcVersionSuffix,
} from '../cch.ts'

test('a read-only first-user text peek neither pins a session nor refreshes its LRU position', () => {
  const tracker = new ClaudeCodeFirstUserTextTracker(2)
  expect(tracker.peek('missing')).toBeUndefined()
  expect(tracker.has('missing')).toBe(false)
  tracker.resolve('head', [{ role: 'user', content: 'Head first question' }])
  tracker.resolve('other', [{ role: 'user', content: 'Other first question' }])
  expect(tracker.peek('head')).toBe('Head first question')
  tracker.resolve('new', [{ role: 'user', content: 'New first question' }])
  expect(tracker.has('head')).toBe(false)
  expect(tracker.has('other')).toBe(true)
})

const user = (content: string) => [{ role: 'user', content }]

test.each([
  ['empty', ''],
  ['short', 'Hello'],
  ['20 characters', 'abcdefghijklmnopqrst'],
  ['21 characters', 'abcdefghijklmnopqrstu'],
  ['22 characters', 'abcdefghijklmnopqrstuv'],
  ['long', 'A long question. '.repeat(100)],
  ['emoji at the sampled positions', '😀'.repeat(30)],
  ['an emoji cut by the end', `${'x'.repeat(20)}😀 and more`],
  ['lone surrogates', `abcd\ud83dxy\ude00${'z'.repeat(12)}\ud83d tail`],
])(
  'the kept start of a first user text has the same version suffix: %s',
  (_name, text) => {
    const tracker = new ClaudeCodeFirstUserTextTracker()
    const unpinned = tracker.resolve('session', user(text), false)
    expect(tracker.has('session')).toBe(false)
    const pinned = tracker.resolve('session', user(text))
    expect(unpinned).toBe(text.slice(0, 21))
    expect(pinned).toBe(unpinned)
    expect(tracker.peek('session')).toBe(unpinned)
    expect(tracker.resolve('session', user('Later text'))).toBe(unpinned)
    expect(computeCcVersionSuffix(unpinned)).toBe(computeCcVersionSuffix(text))
  },
)

test('long first user texts are not kept in memory', () => {
  const tracker = new ClaudeCodeFirstUserTextTracker()
  const heap = () => {
    Bun.gc(true)
    const { heapSize, extraMemorySize } = heapStats()
    return heapSize + extraMemorySize
  }
  const before = heap()
  for (let i = 0; i < 40; i++)
    tracker.resolve(
      `session-${i}`,
      // Decoding makes one flat string, as parsing a request does.
      user(Buffer.from(`${i} Ω ${'a'.repeat(500_000)}`).toString()),
    )
  const added = heap() - before
  expect(tracker.has('session-39')).toBe(true)
  expect(added).toBeLessThan(5_000_000)
})
