import { createStrippedStream, type ToolNameMap } from '../../transform'

const encoder = new TextEncoder()

export const sseToolNames: ToolNameMap = Object.assign(
  new Map([
    ['mcp_Search', 'search'],
    ['mcp_Mcp_Search', 'mcp_Search'],
  ]),
  {
    declaredHostNames: new Set(['search', 'mcp_Search']),
    hazardousWireNames: new Set(['mcp_Search']),
  },
)

export function sseFrame(
  type: string,
  fields: Record<string, unknown> = {},
  eol = '\n',
): string {
  return `event: ${type}${eol}data: ${JSON.stringify({ type, ...fields })}${eol}${eol}`
}

export function sseReplyFrames(
  thinkingDeltas: number,
  textDeltas: number,
  includeError = false,
): string[] {
  const frames = [
    '\uFEFF' +
      sseFrame('message_start', {
        message: {
          id: 'msg_fixture',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-4-6',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 216, output_tokens: 1 },
        },
      }),
    sseFrame('content_block_start', {
      index: 0,
      content_block: { type: 'thinking', thinking: '' },
    }),
    sseFrame('ping', {}, '\r\n'),
  ]
  for (let i = 0; i < thinkingDeltas; i++) {
    frames.push(
      sseFrame('content_block_delta', {
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'Compare the sources. ' },
      }),
    )
  }
  frames.push(
    sseFrame('content_block_delta', {
      index: 0,
      delta: { type: 'signature_delta', signature: 'c2lnbmF0dXJl' },
    }),
    sseFrame('content_block_stop', { index: 0 }),
    sseFrame('content_block_start', {
      index: 1,
      content_block: { type: 'text', text: '' },
    }),
  )
  for (let i = 0; i < textDeltas; i++) {
    const text =
      i % 2 === 0 ? 'Text: é🙂, "mcp_Search".\n' : 'Path: C:\\notes\t\u0000. '
    frames.push(
      sseFrame(
        'content_block_delta',
        { index: 1, delta: { type: 'text_delta', text } },
        i % 2 === 0 ? '\r\n' : '\n',
      ),
    )
  }
  frames.push(sseFrame('content_block_stop', { index: 1 }))
  for (const [index, name] of [
    [2, 'mcp_Search'],
    [3, 'mcp_Mcp_Search'],
  ] as const) {
    frames.push(
      sseFrame('content_block_start', {
        index,
        content_block: {
          type: 'tool_use',
          id: `toolu_${index}`,
          name,
          input: {},
        },
      }),
      ...['{"query":', '"mcp_Search"}'].map((partial_json) =>
        sseFrame('content_block_delta', {
          index,
          delta: { type: 'input_json_delta', partial_json },
        }),
      ),
      sseFrame('content_block_stop', { index }),
    )
  }
  if (includeError) {
    frames.push(
      sseFrame('error', {
        error: { type: 'invalid_request_error', message: 'Invalid input.' },
      }),
    )
  } else {
    frames.push(
      sseFrame('message_delta', {
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: thinkingDeltas + textDeltas + 20 },
      }),
      sseFrame('message_stop'),
    )
  }
  return frames
}

export function sseChunkedResponse(
  text: string,
  chunkSize: number,
): () => Response {
  const bytes = encoder.encode(text)
  return () => {
    let offset = 0
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.length) {
            controller.close()
            return
          }
          controller.enqueue(bytes.subarray(offset, offset + chunkSize))
          offset += chunkSize
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  }
}

export function sseTransformReply(response: Response): Response {
  return createStrippedStream(response, {
    toolNameMap: sseToolNames,
    requireMessageStop: true,
    onMessageStart: () => {},
    onMessageDelta: () => {},
    onComplete: () => {},
  })
}
