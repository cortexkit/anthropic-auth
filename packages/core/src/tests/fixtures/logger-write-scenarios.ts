import assert from 'node:assert/strict'
import { existsSync, promises as fs } from 'node:fs'

// Each scenario has its own Bun process so filesystem and clock wrappers only
// affect that logger instance. Set up a production logger against a temp file.
const { drainLogger, getLogFilePath, logger } = await import('../../logger.ts')
const logPath = getLogFilePath()
const realAppend = fs.appendFile
const realSetTimeout = globalThis.setTimeout
const seededRows = 'old row-0 \nold row-1 \n'
const damagedLog = seededRows + '\0'.repeat(4096)

function write(i: number, suffix = '') {
  logger.info('test', `row-${i}${suffix} `)
}

function writeRows(from: number, to: number) {
  for (let i = from; i < to; i++) write(i)
}

async function beforeDeadline<T>(work: Promise<T>, label: string): Promise<T> {
  const expired = Symbol('deadline')
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      work,
      new Promise<typeof expired>((resolve) => {
        timer = realSetTimeout(() => resolve(expired), 750)
      }),
    ])
    assert.ok(result !== expired, `${label} did not finish before the deadline`)
    return result
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function assertRows(data: string, from: number, to: number) {
  assert.deepEqual(
    Array.from(data.matchAll(/ row-(\d+)/g), (match) => Number(match[1])),
    Array.from({ length: to - from }, (_, i) => i + from),
  )
}

function assertNotice(data: string, drops: number) {
  assert.equal(
    data.split('\n', 1)[0],
    `logger: dropped ${drops} lines while log writes were slow or failing`,
  )
  assert.equal(data.match(/^logger: dropped /gm)?.length, 1)
}

function observeTailReads(fault?: 'failed' | 'short') {
  const open = fs.open
  let reads = 0
  fs.open = async (...args) => {
    const file = await open(...args)
    file.read = new Proxy(file.read, {
      async apply(read, receiver, args) {
        reads++
        if (fault === 'failed') throw new Error('injected tail read failure')
        const result = await Reflect.apply(read, receiver, args)
        return fault === 'short'
          ? { ...result, bytesRead: result.bytesRead - 1 }
          : result
      },
    })
    return file
  }
  return () => reads
}

async function assertAppendWithoutRotation(seed: string, lastRow = 2) {
  assert.ok(!existsSync(`${logPath}.1`))
  const data = await fs.readFile(logPath, 'utf8')
  assert.ok(data.startsWith(seed))
  assertRows(data, 0, lastRow + 1)
}

async function unreadableTail(fault: 'failed' | 'short') {
  await fs.writeFile(logPath, damagedLog)
  const reads = observeTailReads(fault)
  write(2)
  assert.equal(await drainLogger(), true)
  await assertAppendWithoutRotation(damagedLog)
  assert.equal(reads(), 1)
}

function controlAppends() {
  let calls = 0
  const newAttempt = () => ({
    started: Promise.withResolvers<string>(),
    release: Promise.withResolvers<void>(),
  })
  const attempts = [newAttempt(), newAttempt(), newAttempt()] as const
  fs.appendFile = async (path, data, options) => {
    const attempt = attempts[calls++]
    assert.ok(attempt, 'unexpected append')
    attempt.started.resolve(String(data))
    await attempt.release.promise
    await realAppend(path, data, options)
  }
  return { attempts, calls: () => calls }
}

function observeTimer(delay: number, replacementDelay = delay) {
  const fired = Promise.withResolvers<void>()
  let scheduled = false
  Object.defineProperty(globalThis, 'setTimeout', {
    value: (callback: () => void, ms?: number) => {
      if (ms !== delay) return realSetTimeout(callback, ms)
      scheduled = true
      return realSetTimeout(() => {
        callback()
        fired.resolve()
      }, replacementDelay)
    },
  })
  return { fired: fired.promise, scheduled: () => scheduled }
}

const scenarios = {
  async responsive() {
    let completed = false
    fs.appendFile = async (...args) => {
      await Bun.sleep(200)
      await realAppend(...args)
      completed = true
    }
    writeRows(0, 49)
    const microtask = Promise.withResolvers<number>()
    const before = performance.now()
    queueMicrotask(() => microtask.resolve(performance.now() - before))
    write(49)
    const delay = await microtask.promise
    assert.ok(
      !existsSync(logPath),
      'threshold flush wrote to disk before the queued microtask',
    )
    assert.ok(delay < 25, `queued microtask took ${delay} ms`)
    assert.equal(await drainLogger(), true)
    assert.equal(completed, true)
    assertRows(await fs.readFile(logPath, 'utf8'), 0, 50)
  },

  async retry() {
    const {
      attempts: [first, second, retry],
      calls,
    } = controlAppends()
    const retryTimer = observeTimer(500)
    writeRows(0, 50)
    assertRows(await first.started.promise, 0, 50)
    writeRows(50, 100)
    assert.equal(calls(), 1)
    first.release.resolve()
    assertRows(await second.started.promise, 50, 100)
    write(100)
    const drain = drainLogger()
    second.release.reject(new Error('injected append failure'))
    assert.equal(await drain, false)
    assert.equal(
      await drainLogger(),
      false,
      'a drain must not retry during backoff',
    )
    write(101)
    assert.equal(calls(), 2)
    // Keep the child alive to observe the unref'd retry timer.
    const keepAlive = realSetTimeout(() => {}, 1000)
    await retryTimer.fired
    assertRows(await retry.started.promise, 50, 102)
    const done = drainLogger()
    retry.release.resolve()
    assert.equal(await done, true)
    clearTimeout(keepAlive)
    assertRows(await fs.readFile(logPath, 'utf8'), 0, 102)
  },

  async retryBackoff() {
    const {
      attempts: [first, second, third],
    } = controlAppends()
    writeRows(0, 50)
    await beforeDeadline(first.started.promise, 'first append')

    type RetryTimer = { delay: number | undefined; fire: () => void }
    const firstRetry = Promise.withResolvers<RetryTimer>()
    const secondRetry = Promise.withResolvers<RetryTimer>()
    const retryTimers = [firstRetry, secondRetry]
    Object.defineProperty(globalThis, 'setTimeout', {
      value: (fire: () => void, delay?: number) => {
        retryTimers.shift()?.resolve({ delay, fire })
        const handle = realSetTimeout(() => {}, 0)
        clearTimeout(handle)
        return handle
      },
    })
    try {
      first.release.reject(new Error('first append failed'))
      const initial = await beforeDeadline(firstRetry.promise, 'first retry')
      assert.equal(initial.delay, 500)
      initial.fire()
      await beforeDeadline(second.started.promise, 'second append')

      second.release.reject(new Error('second append failed'))
      const doubled = await beforeDeadline(secondRetry.promise, 'second retry')
      assert.equal(doubled.delay, 1000)
      doubled.fire()
    } finally {
      Object.defineProperty(globalThis, 'setTimeout', { value: realSetTimeout })
    }

    await beforeDeadline(third.started.promise, 'third append')
    const drained = drainLogger()
    third.release.resolve()
    assert.equal(await beforeDeadline(drained, 'retry drain'), true)
  },

  async deferredTimer() {
    const {
      attempts: [first, second],
      calls,
    } = controlAppends()
    const timer = observeTimer(500, 10)
    writeRows(0, 50)
    await first.started.promise
    write(50)
    await timer.fired
    assert.equal(calls(), 1)
    first.release.resolve()
    assertRows(await second.started.promise, 50, 51)
    second.release.resolve()
    assert.equal(await drainLogger(), true)
  },

  async bounds() {
    const {
      attempts: [first, second, third],
    } = controlAppends()
    writeRows(0, 50)
    await first.started.promise
    writeRows(50, 1055)
    first.release.resolve()
    const lineLimited = await second.started.promise
    assertNotice(lineLimited, 5)
    assertRows(lineLimited, 55, 1055)

    // Three lines fit by character count, but not by UTF-8 byte count.
    const suffix = 'é'.repeat(200_000)
    for (let i = 1055; i < 1058; i++) write(i, suffix)
    let finished = false
    const drain = drainLogger().then((written) => {
      finished = true
      return written
    })
    second.release.resolve()
    const byteLimited = await third.started.promise
    assert.equal(finished, false)
    assertNotice(byteLimited, 1)
    assertRows(byteLimited, 1056, 1058)
    assert.ok(Buffer.byteLength(byteLimited) <= 1024 * 1024)
    third.release.resolve()
    assert.equal(await drain, true)
  },

  async failedDrops() {
    const {
      attempts: [first, second, retry],
    } = controlAppends()
    writeRows(0, 50)
    await first.started.promise
    writeRows(50, 1055)
    first.release.resolve()
    assertNotice(await second.started.promise, 5)
    writeRows(1055, 1058)
    const keepAlive = realSetTimeout(() => {}, 1000)
    second.release.reject(new Error('injected append failure'))
    const data = await retry.started.promise
    assertNotice(data, 8)
    assertRows(data, 58, 1058)
    const drain = drainLogger()
    retry.release.resolve()
    assert.equal(await drain, true)
    clearTimeout(keepAlive)
  },

  exitIdle() {
    write(0)
  },

  async exitDamaged() {
    await fs.writeFile(logPath, damagedLog)
    write(2)
  },

  async exitBusy() {
    const {
      attempts: [first],
    } = controlAppends()
    writeRows(0, 50)
    await first.started.promise
    write(50)
  },

  async exitBackoff() {
    fs.appendFile = async () => {
      throw new Error('injected append failure')
    }
    write(0)
    assert.equal(await drainLogger(), false)
  },

  async drainAbortAndSuccess() {
    const {
      attempts: [first, second],
      calls,
    } = controlAppends()
    const controller = new AbortController()
    write(0)
    const canceled = drainLogger({ signal: controller.signal })
    assertRows(await first.started.promise, 0, 1)
    write(1)
    controller.abort()
    assert.equal(await canceled, false)
    assert.equal(await drainLogger({ signal: controller.signal }), false)

    first.release.resolve()
    await Bun.sleep(25)
    assert.equal(
      calls(),
      1,
      'aborted drain must not dispatch before the pending timer',
    )

    let finished = false
    const drain = drainLogger().then((written) => {
      finished = true
      return written
    })
    assertRows(await second.started.promise, 1, 2)
    assert.equal(finished, false)
    second.release.resolve()
    assert.equal(await drain, true)
    assertRows(await fs.readFile(logPath, 'utf8'), 0, 2)
  },

  async drainTimeout() {
    const deadline = observeTimer(1000, 20)
    const {
      attempts: [first],
    } = controlAppends()
    write(0)
    const drain = drainLogger()
    await first.started.promise
    assert.equal(deadline.scheduled(), true)
    await deadline.fired
    assert.equal(await drain, false)
    const done = drainLogger()
    first.release.resolve()
    assert.equal(await done, true)
  },

  async concurrentDrains() {
    const {
      attempts: [first],
    } = controlAppends()
    write(0)
    const firstDrain = drainLogger()
    await beforeDeadline(first.started.promise, 'shared append')
    const secondDrain = drainLogger()
    first.release.resolve()
    const results = await beforeDeadline(
      Promise.all([firstDrain, secondDrain]),
      'both drains',
    )
    assert.deepEqual(results, [true, true])
  },

  async rotation() {
    const maxFileSize = 5 * 1024 * 1024
    await fs.writeFile(logPath, '')
    await fs.truncate(logPath, maxFileSize - 2)
    await realAppend(logPath, '\n')
    await fs.writeFile(`${logPath}.1`, 'older')
    await fs.writeFile(`${logPath}.2`, 'oldest')
    await fs.writeFile(`${logPath}.3`, 'expire me')
    const {
      attempts: [first, second],
      calls,
    } = controlAppends()
    const rotating = Promise.withResolvers<void>()
    const releaseRotation = Promise.withResolvers<void>()
    const rename = fs.rename
    fs.rename = async (...args) => {
      rotating.resolve()
      await releaseRotation.promise
      await rename(...args)
    }

    writeRows(0, 50)
    const firstBatch = await first.started.promise
    writeRows(50, 100)
    assert.equal(calls(), 1)
    assert.equal(await fs.readFile(`${logPath}.1`, 'utf8'), 'older')
    await fs.truncate(logPath, maxFileSize - Buffer.byteLength(firstBatch))
    first.release.resolve()
    await rotating.promise
    assert.equal(calls(), 1)
    releaseRotation.resolve()
    assertRows(await second.started.promise, 50, 100)
    assert.equal((await fs.stat(`${logPath}.1`)).size, maxFileSize)
    assert.ok((await fs.readFile(`${logPath}.1`, 'utf8')).endsWith(firstBatch))
    assert.equal(await fs.readFile(`${logPath}.2`, 'utf8'), 'older')
    assert.equal(await fs.readFile(`${logPath}.3`, 'utf8'), 'oldest')
    second.release.resolve()
    assert.equal(await drainLogger(), true)
    assertRows(await fs.readFile(logPath, 'utf8'), 50, 100)
  },

  async damagedTail() {
    await fs.writeFile(logPath, damagedLog)
    write(2)
    assert.equal(await drainLogger(), true)
    const data = await fs.readFile(logPath, 'utf8')
    assert.ok(!data.includes('\0'), 'new records must start in a clean file')
    assertRows(data, 2, 3)
    assert.equal(await fs.readFile(`${logPath}.1`, 'utf8'), damagedLog)
  },

  async asyncRotationStat() {
    await beforeDeadline(fs.writeFile(logPath, damagedLog), 'seed log')
    let statCalls = 0
    fs.stat = new Proxy(fs.stat, {
      apply(stat, receiver: unknown, args: unknown[]) {
        if (args[0] === logPath) statCalls++
        return Reflect.apply(stat, receiver, args)
      },
    })

    write(2)
    assert.equal(await beforeDeadline(drainLogger(), 'rotation drain'), true)
    assert.ok(existsSync(`${logPath}.1`), 'rotation must set aside the old log')
    assert.equal(statCalls, 1, 'rotation must stat the log asynchronously')
  },

  async singleNulTail() {
    const seed = `${seededRows}\0`
    await beforeDeadline(fs.writeFile(logPath, seed), 'seed log')
    write(2)
    assert.equal(await beforeDeadline(drainLogger(), 'NUL-tail drain'), true)
    const data = await beforeDeadline(fs.readFile(logPath, 'utf8'), 'fresh log')
    assert.ok(!data.includes('\0'), 'the fresh file must not contain the NUL')
    assertRows(data, 2, 3)
    const archived = await beforeDeadline(
      fs.readFile(`${logPath}.1`, 'utf8'),
      'archived log',
    )
    assert.equal(archived, seed)
  },

  async closeTailBeforeRotation() {
    await beforeDeadline(fs.writeFile(logPath, damagedLog), 'seed log')
    const closing = Promise.withResolvers<void>()
    const releaseClose = Promise.withResolvers<void>()
    const open = fs.open
    const unlink = fs.unlink
    let closed = false
    let closedWhenRotationStarted: boolean | undefined
    fs.open = async (...args) => {
      const file = await open(...args)
      const close = file.close.bind(file)
      file.close = async () => {
        closing.resolve()
        await beforeDeadline(releaseClose.promise, 'release tail close')
        await beforeDeadline(close(), 'close tail handle')
        closed = true
      }
      return file
    }
    fs.unlink = async (...args) => {
      closedWhenRotationStarted = closed
      await unlink(...args)
    }

    write(2)
    const drain = drainLogger()
    try {
      await beforeDeadline(closing.promise, 'start closing tail handle')
      await Bun.sleep(0)
    } finally {
      releaseClose.resolve()
    }
    assert.equal(await beforeDeadline(drain, 'rotation drain'), true)
    assert.equal(closedWhenRotationStarted, true)
  },

  async cleanTail() {
    await fs.writeFile(logPath, seededRows)
    write(2)
    assert.equal(await drainLogger(), true)
    await assertAppendWithoutRotation(seededRows)
  },

  async tailCheckedOnce() {
    await fs.writeFile(logPath, seededRows)
    const reads = observeTailReads()
    write(2)
    assert.equal(await drainLogger(), true)
    assert.equal(reads(), 1)
    write(3)
    assert.equal(await drainLogger(), true)
    assert.equal(reads(), 1, 'a second append must not read the tail again')
    await assertAppendWithoutRotation(seededRows, 3)
  },

  async tailReadFailed() {
    await unreadableTail('failed')
  },

  async tailReadShort() {
    await unreadableTail('short')
  },
}

export type LoggerWriteScenario = keyof typeof scenarios

const scenario = process.argv[2] as LoggerWriteScenario
await scenarios[scenario]()
console.log('scenario completed')
if (scenario.startsWith('exit')) process.exit(0)
