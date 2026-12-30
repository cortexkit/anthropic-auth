import { expect, test } from 'bun:test'
import { vaultOutageClock } from './vault-outage-clock.ts'

test('vault clock waits for pending async work before a timer is registered', async () => {
  const clock = vaultOutageClock(1_000)
  const pending = (async () => {
    // Keep the operation pending past the old polling budget without relying on disk speed.
    for (let turn = 0; turn <= 10_000; turn++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    await new Promise<void>((resolve) => clock.setTimeout(resolve, 25))
    return clock.now()
  })()

  expect(await clock.finish(pending)).toBe(1_025)
})

test('vault clock runs timers in deadline order and stops when the operation rejects', async () => {
  const clock = vaultOutageClock(1_000)
  const error = new Error('Rejected by vault operation')
  const fired: string[] = []
  const pending = new Promise<never>((_, reject) => {
    clock.setTimeout(() => fired.push('late'), 30)
    clock.setTimeout(() => fired.push('first at 20'), 20)
    clock.setTimeout(() => fired.push('early'), 10)
    clock.setTimeout(() => {
      fired.push('second at 20')
      reject(error)
    }, 20)
  })

  await expect(clock.finish(pending)).rejects.toBe(error)
  expect(fired).toEqual(['early', 'first at 20', 'second at 20'])
  expect(clock.now()).toBe(1_020)
})

test('vault clock wakes on rejection without a virtual timer', async () => {
  const clock = vaultOutageClock(1_000)
  const error = new Error('Rejected by async work')
  const pending = new Promise<never>((_, reject) => {
    setImmediate(() => reject(error))
  })

  await expect(clock.finish(pending)).rejects.toBe(error)
  expect(clock.now()).toBe(1_000)
})

test('vault clock bounds the number of virtual timers it executes', async () => {
  const clock = vaultOutageClock(1_000)
  let executions = 0
  const retry = () => {
    executions++
    clock.setTimeout(retry, 1)
  }
  clock.setTimeout(retry, 1)

  await expect(clock.finish(new Promise<never>(() => {}))).rejects.toThrow(
    'Vault operation did not settle with injected time',
  )
  expect(executions).toBe(10_000)
})
