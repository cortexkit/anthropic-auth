import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LANE_START_TEXT } from '@cortexkit/anthropic-auth-core'
import { MockAnthropicServer } from '../src/mock-anthropic'
import { startOc2 } from '../src/refusal-host-sessions'
import {
  type HostSession,
  hostEnv,
  installHost,
  offlineEnv,
  writeNetworkFence,
} from '../src/refusal-hosts'

const shown = 'Cache warm-up finished.'
const hostNudge = 'Your previous response had no visible output'

/** A one-token reply that Claude spent before it wrote any text. */
function replyWithoutText(content: 'nothing' | 'thinking') {
  const events: Array<Record<string, unknown>> = [
    {
      type: 'message_start',
      message: {
        id: `msg_lane_${content}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 0 },
      },
    },
    ...(content === 'thinking'
      ? [
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '', signature: '' },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: 'The' },
          },
          { type: 'content_block_stop', index: 0 },
        ]
      : []),
    {
      type: 'message_delta',
      delta: { stop_reason: 'max_tokens', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ]
  return new Response(
    events
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

describe.skipIf(process.platform !== 'linux')('OpenCode 2 lane start', () => {
  test('a reply without text ends the turn after one request and leaves no trace in later requests', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lane-start-'))
    const contents = ['nothing', 'thinking'] as const
    let laneStarts = 0
    const server = new MockAnthropicServer({
      respond: (body) =>
        body.max_tokens === 1
          ? replyWithoutText(contents[laneStarts++] ?? 'nothing')
          : undefined,
    })
    let session: HostSession | undefined
    try {
      const { executable } = await installHost('oc2', root)
      const fence = await writeNetworkFence(root)
      const directory = await mkdtemp(join(root, 'host-'))
      const { baseURL: origin, port } = await server.start()
      session = await startOc2({
        executable,
        fence,
        directory,
        origin,
        port,
        env: offlineEnv(await hostEnv(directory)),
        mode: 'off',
        shortTimeout: false,
      })
      if (!session.laneStart || !session.compact)
        throw new Error('Missing OpenCode 2 session controls')
      // Requests with max_tokens 0 refresh the prompt cache beside any turn.
      const sent = () =>
        server.requests().filter(({ body }) => body.max_tokens !== 0)
      await session.prompt('Say hello.')
      expect(sent()).toHaveLength(1)

      for (const [index, content] of contents.entries()) {
        const requests = sent().length
        const { stored } = await session.laneStart()
        expect(sent().slice(requests)).toHaveLength(1)
        expect(sent().at(-1)?.body.max_tokens).toBe(1)
        const history = JSON.stringify(stored)
        expect(history.split(shown)).toHaveLength(index + 2)
        expect(history).not.toContain(hostNudge)

        await session.prompt(`Continue after ${content}.`)
        expect(sent()).toHaveLength(requests + 2)
        // A continued message thread carries only the messages since its last reply.
        const next = JSON.stringify(sent().at(-1)?.body.messages)
        expect(next).toContain(LANE_START_TEXT)
        expect(next).not.toContain(shown)
      }

      const requests = sent().length
      await session.compact()
      const summaries = JSON.stringify(
        sent()
          .slice(requests)
          .map(({ body }) => body.messages),
      )
      expect(summaries).toContain(LANE_START_TEXT)
      expect(summaries).not.toContain(shown)

      // The host still asks again after an ordinary reply without text. This
      // also shows that the host under test has the rule at all.
      const ordinary = sent().length
      server.script([
        { type: 'text', text: '' },
        { type: 'text', text: 'Now with text.' },
      ])
      const { stored } = await session.prompt('Reply without text.')
      expect(sent()).toHaveLength(ordinary + 2)
      expect(JSON.stringify(stored)).toContain(hostNudge)
    } finally {
      await session?.close()
      await server.stop()
      await rm(root, { recursive: true, force: true })
    }
  }, 200_000)
})
