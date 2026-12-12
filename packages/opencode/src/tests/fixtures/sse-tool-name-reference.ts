import { parseSseFrame } from '@cortexkit/anthropic-auth-core'
import {
  applyEdits,
  type Edit,
  type Node,
  type ParseError,
  parseTree,
} from 'jsonc-parser'
import type { ToolNameMap } from '../../transform'

// Snapshot of the SSE tool-name transform at 1e4a9bbe. JSON response handling
// is omitted because the benchmark and byte comparison cover only SSE.
function requireSafePassthrough(toolNameMap: ToolNameMap): void {
  if (toolNameMap.hazardousWireNames.size)
    throw new Error('Response tool-name mapping could not be validated safely')
}

function jsonMember(node: Node | undefined, key: string): Node | undefined {
  if (node?.type !== 'object') return undefined
  const matches = node.children?.filter(
    (property) => property.children?.[0]?.value === key,
  )
  return matches?.at(-1)?.children?.[1]
}

function toolNameEdits(
  text: string,
  toolNameMap: ToolNameMap,
  routeAllowed: boolean,
): Edit[] {
  if (!toolNameMap.size) return []
  const bom = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const errors: ParseError[] = []
  let root: Node | undefined
  try {
    root = parseTree(text.slice(bom), errors, {
      disallowComments: true,
      allowTrailingComma: false,
    })
  } catch {
    requireSafePassthrough(toolNameMap)
    return []
  }
  if (errors.length || root?.type !== 'object') {
    requireSafePassthrough(toolNameMap)
    return []
  }
  routeAllowed &&= jsonMember(root, 'type')?.value === 'content_block_start'
  const block = jsonMember(root, 'content_block')
  const edits: Edit[] = []
  for (const candidate of block ? [block] : []) {
    if (jsonMember(candidate, 'type')?.value !== 'tool_use') continue
    const name = jsonMember(candidate, 'name')
    if (name?.type !== 'string') continue
    const realName = toolNameMap.get(name.value)
    if (
      toolNameMap.hazardousWireNames.has(name.value) &&
      (!routeAllowed || realName === null)
    ) {
      throw new Error(
        'Response tool-name mapping could not be validated safely',
      )
    }
    if (!routeAllowed) continue
    if (realName && realName !== name.value) {
      edits.push({
        offset: bom + name.offset,
        length: name.length,
        content: JSON.stringify(realName),
      })
    }
  }
  return edits
}

export function rewriteReferenceToolNameFrame(
  frame: string,
  toolNameMap: ToolNameMap,
): string {
  const bom = frame.charCodeAt(0) === 0xfeff ? 1 : 0
  const event = parseSseFrame(frame.slice(bom))
  if (event.data === undefined) return frame
  const edits = toolNameEdits(
    event.data,
    toolNameMap,
    event.event === undefined || event.event === 'content_block_start',
  )
  if (!edits.length) return frame
  const spans: { dataOffset: number; frameOffset: number; length: number }[] =
    []
  let dataOffset = 0
  for (const line of frame.slice(bom).matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
    const value = /^data(?:: ?(.*))?$/.exec(line[1] ?? '')
    if (!value) continue
    const length = value[1]?.length ?? 0
    spans.push({
      dataOffset,
      frameOffset: bom + (line.index ?? 0) + value[0].length - length,
      length,
    })
    dataOffset += length + 1
  }
  const frameEdits: Edit[] = []
  for (const edit of edits) {
    const span = spans.find(
      (span) =>
        edit.offset >= span.dataOffset &&
        edit.offset + edit.length <= span.dataOffset + span.length,
    )
    if (!span) {
      requireSafePassthrough(toolNameMap)
      return frame
    }
    frameEdits.push({
      ...edit,
      offset: span.frameOffset + edit.offset - span.dataOffset,
    })
  }
  return applyEdits(frame, frameEdits)
}
