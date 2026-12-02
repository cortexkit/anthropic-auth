import type {
  AccountQuotaWindow,
  AccountScopedQuotaWindow,
  OAuthQuotaSnapshot,
} from '../accounts.ts'

/** Deterministic pseudo-random numbers from a seed (mulberry32). */
export function seededRandom(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type Random = ReturnType<typeof seededRandom>

export const ACCOUNT = 'synthetic-account-A'

function pick<T>(random: Random, values: readonly T[]): T {
  return values[Math.floor(random() * values.length)] as T
}

const CLOCKS = [100, 150, 200, 250, 300, 350, 400] as const
const USED = [0, 40, 95, 100] as const
const RESETS = [
  undefined,
  '2030-01-01T00:00:00.000Z',
  '2030-01-02T00:00:00.000Z',
]

export function quotaWindow(
  usedPercent: number,
  checkedAt: number,
  resetsAt?: string,
): AccountQuotaWindow {
  return {
    usedPercent,
    remainingPercent: 100 - usedPercent,
    ...(resetsAt !== undefined && { resetsAt }),
    checkedAt,
  }
}

export function pollScopedWindow(
  family: 'fable' | 'mythos',
  usedPercent: number,
  checkedAt: number,
  resetsAt?: string,
): AccountScopedQuotaWindow {
  const name = family === 'fable' ? 'Fable' : 'Mythos'
  return {
    ...quotaWindow(usedPercent, checkedAt, resetsAt),
    id: `claude-weekly-scoped-${family}`,
    title: `${name} only`,
    modelName: name,
  }
}

/** The shape quotaExhaustionFromHeaders gives a confirmed model limit. */
export function headerScopedWindow(
  family: 'fable' | 'mythos',
  checkedAt: number,
  resetsAt?: string,
): AccountScopedQuotaWindow {
  return {
    ...quotaWindow(100, checkedAt, resetsAt),
    id: `7d_${family}`,
    title: family,
    modelName: family,
    modelId: `claude-${family}-5`,
  }
}

export const credit = (used: number, limit = 1000) => ({
  used: { amountMinor: used, currency: 'USD', exponent: 2 },
  limit: { amountMinor: limit, currency: 'USD', exponent: 2 },
  exhausted: used >= limit,
})

/** A usage poll, as fetchOAuthQuotaSnapshot and the insula reading build it. */
export function pollReading(
  checkedAt: number,
  parts: {
    five_hour?: AccountQuotaWindow
    seven_day?: AccountQuotaWindow
    scoped?: AccountScopedQuotaWindow[]
    extraUsage?: OAuthQuotaSnapshot['extraUsage']
    bindingWindow?: string
  } = {},
): OAuthQuotaSnapshot {
  const scoped = parts.scoped ?? []
  return {
    accountIdentity: ACCOUNT,
    ...(parts.five_hour && { five_hour: parts.five_hour }),
    ...(parts.seven_day && { seven_day: parts.seven_day }),
    scoped,
    ...(parts.extraUsage && { extraUsage: parts.extraUsage }),
    ...(parts.bindingWindow && {
      bindingWindow: parts.bindingWindow,
      bindingWindowSource: 'poll' as const,
    }),
    source: 'poll',
    checkedAt,
    fieldSources: {
      ...(parts.five_hour && { five_hour: 'poll' as const }),
      ...(parts.seven_day && { seven_day: 'poll' as const }),
      scoped: 'poll',
      ...(parts.extraUsage && { extraUsage: 'poll' as const }),
      ...(parts.bindingWindow && { bindingWindow: 'poll' as const }),
    },
  }
}

/** A response-header frame, as normalizeQuotaHeaders builds it. */
export function headerReading(
  checkedAt: number,
  parts: {
    five_hour?: AccountQuotaWindow
    seven_day?: AccountQuotaWindow
    scoped?: AccountScopedQuotaWindow[]
    fallbackAdvised?: boolean
    bindingWindow?: string
  } = {},
): OAuthQuotaSnapshot {
  return {
    accountIdentity: ACCOUNT,
    ...(parts.five_hour && { five_hour: parts.five_hour }),
    ...(parts.seven_day && { seven_day: parts.seven_day }),
    ...(parts.scoped && { scoped: parts.scoped }),
    fallbackAdvised: parts.fallbackAdvised ?? false,
    ...(parts.bindingWindow && {
      bindingWindow: parts.bindingWindow,
      bindingWindowSource: 'headers' as const,
    }),
    source: 'headers',
    checkedAt,
    fieldSources: {
      ...(parts.five_hour && { five_hour: 'headers' as const }),
      ...(parts.seven_day && { seven_day: 'headers' as const }),
      ...(parts.scoped && { scoped: 'headers' as const }),
      ...(parts.fallbackAdvised !== undefined && {
        fallbackAdvised: 'headers' as const,
      }),
      ...(parts.bindingWindow && { bindingWindow: 'headers' as const }),
    },
  }
}

export type ReadingOptions = {
  /** Polls that read no standard window cannot date a five-hour absence. */
  windowlessPolls?: boolean
  headerBinding?: boolean
  /** When false, polls and headers never share a clock. */
  crossSourceTies?: boolean
}

/** One raw reading of the kinds the hosts produce, with clocks that often tie. */
export function randomReading(
  random: Random,
  options: ReadingOptions = {},
): OAuthQuotaSnapshot {
  const kinds = [
    'full-poll',
    'weekly-poll',
    'session-poll',
    'header',
    'confirmed-header',
    ...(options.windowlessPolls ? ['windowless-poll'] : []),
  ]
  const kind = pick(random, kinds)
  const clocks =
    options.crossSourceTies === false
      ? CLOCKS.filter((clock) => (clock % 100 === 0) === kind.endsWith('-poll'))
      : CLOCKS
  const at = pick(random, clocks)
  const window = () => quotaWindow(pick(random, USED), at, pick(random, RESETS))
  const scoped = () =>
    (['fable', 'mythos'] as const)
      .filter(() => random() < 0.5)
      .map((family) =>
        pollScopedWindow(family, pick(random, USED), at, pick(random, RESETS)),
      )
  const pollParts = () => ({
    scoped: scoped(),
    ...(random() < 0.5 && { extraUsage: credit(pick(random, [0, 500, 1000])) }),
    ...(random() < 0.3 && {
      bindingWindow: pick(random, ['five_hour', 'seven_day']),
    }),
  })
  switch (kind) {
    case 'full-poll':
      return pollReading(at, {
        five_hour: window(),
        seven_day: window(),
        ...pollParts(),
      })
    case 'weekly-poll':
      return pollReading(at, { seven_day: window(), ...pollParts() })
    case 'session-poll':
      return pollReading(at, { five_hour: window(), ...pollParts() })
    case 'windowless-poll':
      return pollReading(at, pollParts())
    case 'confirmed-header':
      return headerReading(at, {
        ...(random() < 0.5 && { five_hour: window() }),
        seven_day: window(),
        scoped: [
          headerScopedWindow(
            pick(random, ['fable', 'mythos'] as const),
            at,
            pick(random, RESETS),
          ),
        ],
      })
    default: {
      const which = pick(random, ['five_hour', 'seven_day', 'both'] as const)
      return headerReading(at, {
        ...(which !== 'seven_day' && { five_hour: window() }),
        ...(which !== 'five_hour' && { seven_day: window() }),
        ...(random() < 0.5 && { fallbackAdvised: random() < 0.5 }),
        ...(options.headerBinding &&
          random() < 0.3 && {
            bindingWindow: pick(random, ['five_hour', 'seven_day']),
          }),
      })
    }
  }
}

/** Stable text with sorted keys, for comparing snapshots as values. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`,
      )
      .join(',')}}`
  return JSON.stringify(value)
}
