import { describe, expect, test } from 'bun:test'
import type { Message } from '@earendil-works/pi-ai'
import {
  collectPiEffortHistory,
  collectPiRequestEffortHistory,
} from '../effort-history.ts'

const entry = (
  id: string,
  type: string,
  extra: Record<string, unknown> = {},
) => ({ id, type, ...extra })

describe('Pi Fable 5.1 effort history', () => {
  test('maps thinking-level changes to assistant boundaries', () => {
    const branch = [
      entry('t0', 'thinking_level_change', { thinkingLevel: 'minimal' }),
      entry('u1', 'message', { message: { role: 'user' } }),
      entry('a1', 'message', { message: { role: 'assistant' } }),
      entry('t1', 'thinking_level_change', { thinkingLevel: 'high' }),
      entry('u2', 'message', { message: { role: 'user' } }),
      entry('a2', 'message', { message: { role: 'assistant' } }),
      entry('t2', 'thinking_level_change', { thinkingLevel: 'xhigh' }),
      entry('tool', 'message', { message: { role: 'toolResult' } }),
    ]
    expect(collectPiEffortHistory(branch)).toEqual([
      { afterAssistantMessages: 0, effort: 'low' },
      { afterAssistantMessages: 1, effort: 'high' },
      { afterAssistantMessages: 2, effort: 'xhigh' },
    ])
  })

  test('uses the request model default for turns without an adaptive level', () => {
    const branch = [
      entry('u1', 'message', { message: { role: 'user' } }),
      entry('a1', 'message', { message: { role: 'assistant' } }),
      entry('t1', 'thinking_level_change', { thinkingLevel: 'low' }),
      entry('u2', 'message', { message: { role: 'user' } }),
      entry('a2', 'message', { message: { role: 'assistant' } }),
      entry('t2', 'thinking_level_change', { thinkingLevel: 'off' }),
      entry('u3', 'message', { message: { role: 'user' } }),
    ]
    expect(collectPiEffortHistory(branch, 'medium')).toEqual([
      { afterAssistantMessages: 0, effort: 'medium' },
      { afterAssistantMessages: 1, effort: 'low' },
      { afterAssistantMessages: 2, effort: 'medium' },
    ])
    expect(collectPiEffortHistory(branch)[0]).toEqual({
      afterAssistantMessages: 0,
      effort: 'high',
    })
  })

  test('leaves an in-flight reply at its starting effort even if Pi persists it after the change', () => {
    const branch = [
      entry('u1', 'message', { message: { role: 'user' } }),
      entry('t1', 'thinking_level_change', {
        thinkingLevel: 'xhigh',
        timestamp: new Date(20).toISOString(),
      }),
      entry('a1', 'message', { message: { role: 'assistant', timestamp: 10 } }),
      entry('u2', 'message', { message: { role: 'toolResult' } }),
    ]
    expect(collectPiEffortHistory(branch)).toEqual([
      { afterAssistantMessages: 0, effort: 'high' },
      { afterAssistantMessages: 1, effort: 'xhigh' },
    ])
  })

  test('does not treat an ambiguous timestamp as a retained branch assistant', () => {
    const first = { role: 'assistant', timestamp: 10 } as Message
    const second = { role: 'assistant', timestamp: 10 } as Message
    const branch = [
      entry('u1', 'message', { message: { role: 'user' } }),
      entry('a1', 'message', { message: first }),
      entry('t1', 'thinking_level_change', { thinkingLevel: 'xhigh' }),
      entry('u2', 'message', { message: { role: 'user' } }),
      entry('a2', 'message', { message: second }),
      entry('u3', 'message', { message: { role: 'user' } }),
    ]
    expect(
      collectPiRequestEffortHistory(branch, [{ ...first }], 'high'),
    ).toEqual([
      { afterAssistantMessages: 0, effort: 'high' },
      { afterAssistantMessages: 1, effort: 'xhigh', beforeNewestUser: true },
    ])
    expect(
      collectPiRequestEffortHistory(branch, [first, second], 'high'),
    ).toEqual([
      { afterAssistantMessages: 0, effort: 'high' },
      { afterAssistantMessages: 1, effort: 'xhigh' },
    ])
  })

  test('uses the effort of the oldest verified retained reply when alignment fails later', () => {
    const retained = { role: 'assistant', timestamp: 20 } as Message
    const branch = [
      entry('u1', 'message', { message: { role: 'user' } }),
      entry('a1', 'message', { message: { role: 'assistant', timestamp: 10 } }),
      entry('t1', 'thinking_level_change', { thinkingLevel: 'medium' }),
      entry('u2', 'message', { message: { role: 'user' } }),
      entry('a2', 'message', { message: retained }),
      entry('t2', 'thinking_level_change', { thinkingLevel: 'xhigh' }),
      entry('u3', 'message', { message: { role: 'user' } }),
    ]
    const unknown = { ...retained, timestamp: 30 }
    expect(
      collectPiRequestEffortHistory(branch, [retained, unknown], 'high'),
    ).toEqual([
      { afterAssistantMessages: 0, effort: 'medium' },
      { afterAssistantMessages: 2, effort: 'xhigh', beforeNewestUser: true },
    ])
  })
})

/** What Pi or a context hook sends: some messages of the branch, in order. */
describe('Pi effort history across a compaction', () => {
  const reply = (timestamp: number) =>
    ({ role: 'assistant', timestamp }) as Message
  const prompt = (timestamp: number) => ({ role: 'user', timestamp }) as Message
  const message = (value: Message) =>
    entry(`m${value.timestamp}`, 'message', { message: value })
  const level = (id: string, thinkingLevel: string, timestamp?: number) =>
    entry(id, 'thinking_level_change', {
      thinkingLevel,
      ...(timestamp !== undefined && {
        timestamp: new Date(timestamp).toISOString(),
      }),
    })
  const compaction = (id: string, firstKeptEntryId: string) =>
    entry(id, 'compaction', { firstKeptEntryId })
  const summary = prompt(0)

  /** The same messages must get the same efforts with and without the entry. */
  function expectUnmoved(
    branch: ReturnType<typeof entry>[],
    messages: Message[],
    expected: ReturnType<typeof collectPiRequestEffortHistory>,
  ) {
    const withoutCompaction = branch.filter(
      (item) => item.type !== 'compaction',
    )
    for (const entries of [withoutCompaction, branch])
      expect(collectPiRequestEffortHistory(entries, messages, 'high')).toEqual(
        expected,
      )
  }

  test('keeps the baseline and the changes of the retained tail', () => {
    expectUnmoved(
      [
        level('low', 'low'),
        message(prompt(1)),
        message(reply(2)),
        level('xhigh', 'xhigh'),
        message(prompt(3)),
        message(reply(4)),
        level('medium', 'medium'),
        message(prompt(5)),
        message(reply(6)),
        compaction('c', 'm3'),
        message(prompt(7)),
      ],
      [summary, prompt(3), reply(4), prompt(5), reply(6), prompt(7)],
      [
        { afterAssistantMessages: 0, effort: 'xhigh' },
        { afterAssistantMessages: 1, effort: 'medium' },
      ],
    )
  })

  test('takes the baseline from the effort before a tail that starts inside a turn', () => {
    expectUnmoved(
      [
        level('xhigh', 'xhigh'),
        message(prompt(1)),
        message(reply(2)),
        message(reply(3)),
        level('medium', 'medium'),
        message(prompt(4)),
        compaction('c', 'm3'),
      ],
      [summary, reply(3), prompt(4)],
      [
        { afterAssistantMessages: 0, effort: 'xhigh' },
        { afterAssistantMessages: 1, effort: 'medium' },
      ],
    )
  })

  test('follows the messages through several compactions', () => {
    const branch = [
      level('low', 'low'),
      message(prompt(1)),
      message(reply(2)),
      level('xhigh', 'xhigh'),
      message(prompt(3)),
      message(reply(4)),
      compaction('c1', 'm3'),
      level('medium', 'medium'),
      message(prompt(5)),
      message(reply(6)),
      level('max', 'max'),
      message(prompt(7)),
      message(reply(8)),
      compaction('c2', 'm5'),
      message(prompt(9)),
    ]
    expectUnmoved(
      branch,
      [summary, prompt(5), reply(6), prompt(7), reply(8), prompt(9)],
      [
        { afterAssistantMessages: 0, effort: 'medium' },
        { afterAssistantMessages: 1, effort: 'max' },
      ],
    )
    // The newest compaction can keep the older one inside its tail.
    branch[13] = compaction('c2', 'm3')
    expectUnmoved(
      branch,
      [
        summary,
        prompt(3),
        reply(4),
        prompt(5),
        reply(6),
        prompt(7),
        reply(8),
        prompt(9),
      ],
      [
        { afterAssistantMessages: 0, effort: 'xhigh' },
        { afterAssistantMessages: 1, effort: 'medium' },
        { afterAssistantMessages: 2, effort: 'max' },
      ],
    )
  })

  test('uses the current effort when a compaction keeps no earlier message', () => {
    const branch = [
      level('low', 'low'),
      message(prompt(1)),
      message(reply(2)),
      level('xhigh', 'xhigh'),
      message(prompt(3)),
      message(reply(4)),
      compaction('c', 'pruned'),
      message(prompt(5)),
    ]
    expectUnmoved(
      branch,
      [summary, prompt(5)],
      [{ afterAssistantMessages: 0, effort: 'xhigh' }],
    )
    expectUnmoved(
      [
        ...branch,
        message(reply(6)),
        level('medium', 'medium'),
        message(prompt(7)),
      ],
      [summary, prompt(5), reply(6), prompt(7)],
      [
        { afterAssistantMessages: 0, effort: 'xhigh' },
        { afterAssistantMessages: 1, effort: 'medium' },
      ],
    )
  })

  test('uses a level chosen during the compaction for the retried request', () => {
    // Pi drops the failed reply, compacts and sends the same prompt again, so
    // the branch has no user message between the two replies.
    expect(
      collectPiRequestEffortHistory(
        [
          level('low', 'low'),
          message(prompt(1)),
          message(reply(2)),
          level('xhigh', 'xhigh'),
          compaction('c', 'm1'),
        ],
        [summary, prompt(1)],
        'high',
      ),
    ).toEqual([{ afterAssistantMessages: 0, effort: 'xhigh' }])
  })

  test('keeps a retained reply at its starting effort when the level changed during it', () => {
    expectUnmoved(
      [
        level('xhigh', 'xhigh', 1),
        message(prompt(10)),
        level('medium', 'medium', 25),
        message(reply(20)),
        compaction('c', 'm10'),
        message(prompt(30)),
      ],
      [summary, prompt(10), reply(20), prompt(30)],
      [
        { afterAssistantMessages: 0, effort: 'xhigh' },
        { afterAssistantMessages: 1, effort: 'medium' },
      ],
    )
  })

  test('counts off and a missing level as the default effort', () => {
    const messages = [summary, prompt(3), reply(4), prompt(5)]
    const tail = [
      message(prompt(1)),
      message(reply(2)),
      message(prompt(3)),
      message(reply(4)),
      compaction('c', 'm3'),
      message(prompt(5)),
    ]
    expectUnmoved(tail, messages, [
      { afterAssistantMessages: 0, effort: 'high' },
    ])
    expectUnmoved(
      [level('low', 'low'), ...tail.slice(0, 2), level('off', 'off')].concat(
        tail.slice(2, 4),
        level('max', 'max'),
        tail.slice(4),
      ),
      messages,
      [
        { afterAssistantMessages: 0, effort: 'high' },
        { afterAssistantMessages: 1, effort: 'max' },
      ],
    )
  })

  test('keeps the efforts of a forked branch and its branch summary', () => {
    expectUnmoved(
      [
        level('low', 'low'),
        message(prompt(1)),
        message(reply(2)),
        level('xhigh', 'xhigh'),
        message(prompt(3)),
        message(reply(4)),
        level('medium', 'medium'),
        entry('left', 'branch_summary'),
        message(reply(5)),
        compaction('c', 'm3'),
        message(prompt(6)),
      ],
      [summary, prompt(3), reply(4), prompt(0), reply(5), prompt(6)],
      [
        { afterAssistantMessages: 0, effort: 'xhigh' },
        { afterAssistantMessages: 1, effort: 'medium' },
      ],
    )
  })
})
