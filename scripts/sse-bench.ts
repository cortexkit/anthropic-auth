/** Usage: bun scripts/sse-bench.ts [runs] */
import { createHash } from 'node:crypto'
import {
  sseChunkedResponse,
  sseReplyFrames,
  sseTransformReply,
} from '../packages/opencode/src/tests/fixtures/sse-response.ts'

const runs = Number(process.argv[2] ?? '30')
if (!Number.isSafeInteger(runs) || runs < 1)
  throw new Error('Invalid run count')

const frames = sseReplyFrames(700, 1280)
const response = sseChunkedResponse(frames.join(''), 1379)
const run = () => sseTransformReply(response()).arrayBuffer()
for (let i = 0; i < 10; i++) await run()

const start = process.cpuUsage()
let output = await run()
for (let i = 1; i < runs; i++) output = await run()
const cpu = process.cpuUsage(start)

console.log(
  JSON.stringify({
    cpuMsPerResponse: (cpu.user + cpu.system) / 1000 / runs,
    framesPerResponse: frames.length,
    sha256: createHash('sha256').update(new Uint8Array(output)).digest('hex'),
  }),
)
