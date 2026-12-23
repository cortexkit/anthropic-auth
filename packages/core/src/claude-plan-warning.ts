/**
 * Whether the plugin warns before a new sign-in with a Claude plan. While this
 * is false, no host, menu, CLI or setup step shows or asks anything new.
 * Turning it on also needs the warning in the READMEs, in
 * docs/accounts-and-routing.md and in the changelog.
 */
export const CLAUDE_PLAN_WARNING_ON = false

/**
 * The one place that reads the switch above. Each sign-in accepts a replacement
 * for this function, so a test can turn the warning on for its own instance.
 */
export function claudePlanWarningOn(): boolean {
  return CLAUDE_PLAN_WARNING_ON
}

/**
 * What a person reads before this plugin starts a new sign-in with a Claude
 * plan. Every place that starts one (the hosts' login lists, the `/claude`
 * menu, the CLI and setup) takes the text, the link and the two choices from
 * here, so they always say the same.
 */
export const CLAUDE_PLAN_WARNING =
  "Anthropic doesn't allow using a Claude plan in other companies' apps, and it can block your Claude account without notice. This also counts for reading your usage limits. With an API key you're on the safe side."

export const CLAUDE_PLAN_RULES_LABEL = "Anthropic's rules"
export const CLAUDE_PLAN_RULES_URL =
  'https://code.claude.com/docs/en/legal-and-compliance'

/** The warning with its link below it, for places that show plain text only. */
export const CLAUDE_PLAN_NOTICE = `${CLAUDE_PLAN_WARNING}\n${CLAUDE_PLAN_RULES_LABEL}: ${CLAUDE_PLAN_RULES_URL}`

/** The name every host uses for this question's answer. */
export const CLAUDE_PLAN_CHOICE_ID = 'claudePlan'

/** The first choice is the one selected when the question opens. */
export const CLAUDE_PLAN_CHOICES = [
  { value: 'api-key', label: 'Use an API key instead' },
  { value: 'sign-in', label: 'Sign in anyway' },
] as const

export type ClaudePlanChoice = (typeof CLAUDE_PLAN_CHOICES)[number]['value']

/**
 * Reads the answer from the values a host collected. Returns undefined when
 * the host passed no answer, as hosts that can't show the question do; the
 * caller then puts the warning into its sign-in instructions. Any answer other
 * than "Sign in anyway" counts as the API-key choice, so an unknown value
 * never starts a sign-in.
 */
export function readClaudePlanChoice(
  answers: Readonly<Record<string, unknown>> | undefined,
): ClaudePlanChoice | undefined {
  const answer = answers?.[CLAUDE_PLAN_CHOICE_ID]
  if (answer === undefined || answer === null) return undefined
  return answer === 'sign-in' ? 'sign-in' : 'api-key'
}
