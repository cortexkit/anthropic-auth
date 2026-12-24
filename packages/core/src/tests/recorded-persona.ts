import { computeCcVersionSuffix, signRequestBody } from '../cch.ts'

// Some fixtures were recorded while the plugin presented as Claude Code
// 2.1.302 and stay as recorded. These helpers write what 2.1.358 changed into
// a recorded value, so that a comparison still catches every other difference.

/** The 2.1.358 form of an `anthropic-beta` list recorded for 2.1.302. */
export function recordedBetasAs358(recorded: string): string {
  const fallback = 'server-side-fallback-2026-07-01'
  const hadFallback = recorded.split(',').includes(fallback)
  const tokenCount = 'thinking-token-count-2026-05-13'
  let betas = recorded
    .split(',')
    .filter((beta) => beta !== tokenCount && beta !== fallback)
  const after = (anchor: string, ...added: string[]) => {
    betas = betas.flatMap((beta) =>
      beta === anchor ? [beta, ...added] : [beta],
    )
  }
  after(
    'mid-conversation-tool-changes-2026-07-01',
    'tool-provenance-2026-10-26',
    tokenCount,
  )
  // Only title and summary requests carry both of these.
  if (
    betas.includes('redact-thinking-2026-02-12') &&
    betas.includes('effort-2025-11-24')
  )
    after(
      'mid-conversation-system-clear-at-2026-08-21',
      'claude-code-side-query-2026-09-29',
    )
  if (hadFallback) after('effort-2025-11-24', fallback)
  return betas.join(',')
}

/** The 2.1.358 form of name-sorted headers recorded for 2.1.302. */
export function recordedHeadersAs358(recorded: string[][]): string[][] {
  return recorded.flatMap(([name = '', value = '']) => {
    if (name === 'anthropic-beta') return [[name, recordedBetasAs358(value)]]
    if (name === 'user-agent')
      return [[name, 'claude-cli/2.1.358 (external, cli)']]
    if (name === 'x-stainless-runtime-version') return [[name, 'v26.12.1']]
    if (name === 'x-claude-code-request-class')
      return [
        [
          'x-claude-1p-request-class',
          value === 'main' ? 'main' : 'summary-extraction',
        ],
        [name, value],
      ]
    return [[name, value]]
  })
}

/**
 * A body or billing text recorded for 2.1.302 with the new version in the
 * billing text and no signature. The version suffix depends on the first user
 * text; a text that doesn't match the recorded suffix throws.
 */
export function recordedBillingAs358(
  recorded: string,
  firstUserText = 'hello',
): string {
  const billing = `cc_version=2.1.302.${computeCcVersionSuffix(firstUserText, '2.1.302')}; cc_entrypoint=cli; cch=`
  const start = recorded.indexOf(billing)
  if (start < 0) throw new Error('no matching 2.1.302 billing text')
  return (
    recorded.slice(0, start) +
    `cc_version=2.1.358.${computeCcVersionSuffix(firstUserText, '2.1.358')}; cc_entrypoint=cli; cch=00000` +
    recorded.slice(start + billing.length + 5)
  )
}

/** The same body, signed again. */
export async function recordedBodyAs358(
  recorded: string,
  firstUserText?: string,
): Promise<string> {
  return signRequestBody(recordedBillingAs358(recorded, firstUserText))
}
