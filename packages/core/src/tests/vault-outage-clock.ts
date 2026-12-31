/** A clock for exercising custody's bounded outage wait without wall-clock sleeps. */
export function vaultOutageClock(initial: number) {
  let now = initial
  const timers = new Map<object, { at: number; run: () => void }>()
  const finishWaiters = new Set<() => void>()
  const wakeFinishers = () => {
    for (const wake of finishWaiters) wake()
    finishWaiters.clear()
  }
  const setTimeout = ((run: () => void, ms = 0) => {
    const handle = { unref() {} }
    timers.set(handle, { at: now + ms, run })
    wakeFinishers()
    return handle
  }) as unknown as typeof globalThis.setTimeout
  const clearTimeout = ((handle: object) => {
    timers.delete(handle)
  }) as unknown as typeof globalThis.clearTimeout
  return {
    now: () => now,
    set: (value: number) => {
      now = value
    },
    setTimeout,
    clearTimeout,
    run(ms: number) {
      const next = [...timers.entries()].find(
        ([, timer]) => timer.at === now + ms,
      )
      if (!next)
        throw new Error(`No vault timer scheduled in ${ms} milliseconds`)
      timers.delete(next[0])
      now = next[1].at
      next[1].run()
    },
    async finish<T>(pending: Promise<T>): Promise<T> {
      let done = false
      // Attach rejection handling before advancing timers, including for unavailable results.
      const result = pending
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        )
        .finally(() => {
          done = true
          wakeFinishers()
        })
      let executions = 0
      while (!done) {
        if (timers.size === 0) {
          // File-backed roster checks can still be pending before a retry is scheduled.
          await new Promise<void>((resolve) => finishWaiters.add(resolve))
          continue
        }
        // Give in-flight async work a turn before advancing the next deadline.
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (done) break
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (!next) continue
        if (executions === 10_000)
          throw new Error('Vault operation did not settle with injected time')
        const [handle, timer] = next
        timers.delete(handle)
        now = Math.max(now, timer.at)
        executions++
        timer.run()
      }
      const settled = await result
      if (!settled.ok) throw settled.error
      return settled.value
    },
  }
}
