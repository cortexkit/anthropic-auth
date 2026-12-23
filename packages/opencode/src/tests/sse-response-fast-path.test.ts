import { expect, spyOn, test } from 'bun:test'
import * as jsonc from 'jsonc-parser'
import { createStrippedStream } from '../transform'
import {
  sseChunkedResponse,
  sseFrame,
  sseReplyFrames,
  sseToolNames,
  sseTransformReply,
} from './fixtures/sse-response'
import { rewriteReferenceToolNameFrame } from './fixtures/sse-tool-name-reference'

async function expectReferenceBytes(frames: string[]) {
  const input = frames.join('')
  const expected = frames
    .map((frame) => rewriteReferenceToolNameFrame(frame, sseToolNames))
    .join('')
  expect(expected).toContain('"name":"search"')
  expect(expected).toContain('"name":"mcp_Search"')
  const expectedBytes = new TextEncoder().encode(expected)
  for (const chunkSize of [1, 13, 257, Infinity]) {
    const response = sseTransformReply(sseChunkedResponse(input, chunkSize)())
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(expectedBytes)
  }
}

test('matches the old SSE tool-name transform byte for byte', async () => {
  for (const includeError of [false, true])
    await expectReferenceBytes(sseReplyFrames(2, 4, includeError))
})

test('matches the old SSE tool-name transform with CR-only and mixed endings', async () => {
  const frames = sseReplyFrames(2, 4).map((frame) =>
    frame.replaceAll('\r\n', '\n'),
  )
  const crOnly = frames.map((frame) => frame.replaceAll('\n', '\r'))
  await expectReferenceBytes(crOnly)
  await expectReferenceBytes(
    frames.map((frame) => frame.replace(/\n([^\n]*)\n\n$/, '\r$1\r\n\n')),
  )
})

test('matches the old SSE tool-name transform around the 4096-character cutoff', async () => {
  const delta = (text: string) =>
    sseFrame('content_block_delta', {
      index: 1,
      delta: { type: 'text_delta', text },
    })
  const frames = sseReplyFrames(1, 1)
  const textIndex = frames.findIndex((frame) => frame.includes('"text_delta"'))
  expect(textIndex).toBeGreaterThanOrEqual(0)
  const envelopeLength = delta('').length
  for (const size of [4095, 4096, 4097]) {
    const frame = delta('x'.repeat(size - envelopeLength))
    expect(frame).toHaveLength(size)
    frames[textIndex] = frame
    await expectReferenceBytes(frames)
  }
})

test('skips parseTree for canonical text, thinking, signature and ping frames', async () => {
  const safe = [
    sseFrame('ping', {}, '\r\n'),
    sseFrame('content_block_delta', {
      index: 0,
      delta: { type: 'text_delta', text: 'Emoji 🙂 and "mcp_Search".\n' },
    }),
    sseFrame('content_block_delta', {
      index: 1,
      delta: { type: 'thinking_delta', thinking: 'Compare sources.' },
    }),
    sseFrame('content_block_delta', {
      index: 1,
      delta: { type: 'signature_delta', signature: 'c2ln' },
    }),
  ].join('')
  const toolFields = {
    index: 2,
    content_block: { type: 'tool_use', name: 'mcp_Search' },
  }
  const tool = sseFrame('content_block_start', toolFields)
  const parse = spyOn(jsonc, 'parseTree')
  try {
    const result = await createStrippedStream(
      sseChunkedResponse(safe + tool, 17)(),
      { toolNameMap: sseToolNames },
    ).text()
    expect(result).toBe(safe + tool.replace('mcp_Search', 'search'))
    const payloads = parse.mock.calls.map(([payload]) => payload)
    expect(payloads).toContain(
      JSON.stringify({ type: 'content_block_start', ...toolFields }),
    )
    expect(payloads).toHaveLength(1)
  } finally {
    parse.mockRestore()
  }
})

test('keeps hazardous and malformed delta-like frames on the fail-closed path', async () => {
  const event = 'event: content_block_delta\r\ndata: '
  const prefix = '{"type":"content_block_delta","index":0,"delta":'
  const validDelta = '{"type":"text_delta","text":"ignored"}'
  const hazardousBlock = '{"type":"tool_use","name":"mcp_Search"}'
  const deltaData = prefix + validDelta
  const blockField = `"content_block":${hazardousBlock}}`
  for (const frame of [
    `${event}${deltaData},${blockField}`,
    `${event}${deltaData},"content_\\u0062lock":${hazardousBlock}}`,
    `${event}${deltaData},"type":"content_block_start",${blockField}`,
    `${event}${prefix}{"type":"text_delta","text":"invalid \\q"}}`,
    `${event}${prefix}{"type":"text_delta","text":"raw control \t"}}`,
    event + deltaData,
    `event: content_block_delta\ndata: ${deltaData},\ndata: ${blockField}`,
  ]) {
    const response = createStrippedStream(
      sseChunkedResponse(`${frame}\r\n\r\n`, 11)(),
      { toolNameMap: sseToolNames },
    )
    await expect(response.text()).rejects.toMatchObject({
      name: 'UnsafeToolNameResponseError',
      message: 'Response tool-name mapping could not be validated safely',
      retryable: false,
      isRetryable: false,
    })
  }
})
