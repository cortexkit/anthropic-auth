import { beforeAll, expect, test } from 'bun:test'
import { parseQuotaResetTime } from '@cortexkit/anthropic-auth-core'
import { computeQuotaPacing, FIVE_HOUR_MS } from '../sidebar-state.ts'

// A usage poll can return a reset time without a UTC offset. OpenCode 1's
// sidebar must read it as UTC, like Core does, and not in the local zone.
const now = Date.UTC(2026, 5, 12, 12, 0, 0)
const zoned = new Date(now + FIVE_HOUR_MS / 2).toISOString()
const zoneless = zoned.replace(/Z$/, '')
const testZone = 'America/Los_Angeles'

if (process.env.TZ !== testZone) {
  test('zone-less reset display regressions run in a non-UTC local zone', () => {
    // Set TZ before Bun starts so its date cache and other test files cannot
    // override the local zone used by these assertions.
    const child = Bun.spawnSync([process.execPath, 'test', import.meta.path], {
      env: { ...process.env, TZ: testZone },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (!child.success) throw new Error(child.stderr.toString())
  })
} else {
  beforeAll(() => {
    // Pacific daylight time on the test date: seven hours behind UTC.
    expect(new Date(now).getTimezoneOffset()).toBe(420)
  })

  test('control: Core parses the zone-less reset as UTC', () => {
    expect(zoneless.endsWith('Z')).toBe(false)
    expect(parseQuotaResetTime(zoneless)).toBe(Date.parse(zoned))
  })

  test('OpenCode 1 sidebar pacing reads a zone-less reset as UTC', () => {
    const window = (resetsAt: string) => ({
      usedPercent: 40,
      remainingPercent: 60,
      resetsAt,
    })
    const withZone = computeQuotaPacing(window(zoned), FIVE_HOUR_MS, now)
    expect(withZone).not.toBeNull()
    expect(computeQuotaPacing(window(zoneless), FIVE_HOUR_MS, now)).toEqual(
      withZone,
    )
  })
}
