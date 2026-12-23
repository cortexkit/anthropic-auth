const retryDelaysMs = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const

type RetryState = { failures: number; retryAt: number; inFlight: boolean }

// Managers can overlap across host locations. Key on the sign-in lineage so
// token rotation keeps the retry history and a new sign-in starts clean.
const retries = new Map<string, RetryState>()

export function beginPrimeQuotaCheck(lineage: string, now: number) {
  const state = retries.get(lineage) ?? {
    failures: 0,
    retryAt: 0,
    inFlight: false,
  }
  if (state.inFlight || state.retryAt > now) return undefined
  state.inFlight = true
  retries.set(lineage, state)

  return (outcome: 'success' | 'failure' | 'skipped', finishedAt: number) => {
    if (outcome === 'success') state.failures = 0
    if (outcome === 'failure') {
      state.failures = Math.min(state.failures + 1, retryDelaysMs.length)
      state.retryAt =
        finishedAt + (retryDelaysMs[state.failures - 1] ?? retryDelaysMs[2])
    }
    state.inFlight = false
    if (state.failures === 0) retries.delete(lineage)
  }
}
