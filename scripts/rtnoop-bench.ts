import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createVaultReceiptFixture,
  receiptRuntimeFileId,
  receiptTime,
} from '../packages/core/src/tests/native-vault-receipt-fixture.ts'

const root = await mkdtemp(join(tmpdir(), 'rtnoop-bench-'))
try {
  let lockAcquisitions = 0
  const { runtime, vaultPaths } = await createVaultReceiptFixture(
    root,
    (event) => {
      if (event.name === 'native-runtime' && event.type === 'acquired')
        lockAcquisitions++
    },
  )
  try {
    const receipt = await runtime.authorize('main')
    const patch = { lastUsed: receiptTime }
    if (!(await runtime.publish(receipt, patch)))
      throw new Error('Could not seed receipt benchmark')
    let file = await receiptRuntimeFileId(vaultPaths.runtime)
    lockAcquisitions = 0
    let writes = 0
    let cpuUs = 0
    const N = 200
    for (let i = 0; i < N; i++) {
      const start = process.cpuUsage()
      const kept = await runtime.publish(receipt, patch)
      const elapsed = process.cpuUsage(start)
      cpuUs += elapsed.user + elapsed.system
      if (!kept) throw new Error('Benchmark receipt was not kept')
      const nextFile = await receiptRuntimeFileId(vaultPaths.runtime)
      if (file !== nextFile) writes++
      file = nextFile
    }
    console.log(
      JSON.stringify({
        cpuMsPerReceipt: cpuUs / N / 1000,
        lockAcquisitions,
        writes,
      }),
    )
  } finally {
    await runtime.close()
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
