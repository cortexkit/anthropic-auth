import { expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import {
  CLAUDE_PLAN_CHOICES,
  CLAUDE_PLAN_NOTICE,
  CLAUDE_PLAN_RULES_LABEL,
  CLAUDE_PLAN_RULES_URL,
  CLAUDE_PLAN_WARNING,
  readClaudePlanChoice,
} from '../claude-plan-warning.ts'

test('the Claude plan warning, its link and its choices keep their agreed wording', () => {
  expect(CLAUDE_PLAN_WARNING).toBe(
    "Anthropic doesn't allow using a Claude plan in other companies' apps, and it can block your Claude account without notice. This also counts for reading your usage limits. With an API key you're on the safe side.",
  )
  expect(CLAUDE_PLAN_NOTICE).toBe(
    `${CLAUDE_PLAN_WARNING}\nAnthropic's rules: https://code.claude.com/docs/en/legal-and-compliance`,
  )
  expect(CLAUDE_PLAN_CHOICES.map((choice) => choice.label)).toEqual([
    'Use an API key instead',
    'Sign in anyway',
  ])
})

test('the READMEs and the accounts page carry the same warning and link', async () => {
  for (const page of [
    'README.md',
    'packages/opencode/README.md',
    'packages/pi/README.md',
    'docs/accounts-and-routing.md',
  ]) {
    const text = await readFile(
      new URL(`../../../../${page}`, import.meta.url),
      'utf8',
    )
    expect(text).toContain(CLAUDE_PLAN_WARNING)
    expect(text).toContain(
      `[${CLAUDE_PLAN_RULES_LABEL}](${CLAUDE_PLAN_RULES_URL})`,
    )
  }
})

test('only "Sign in anyway" counts as consent, and a missing answer is told apart', () => {
  expect(readClaudePlanChoice({ claudePlan: 'sign-in' })).toBe('sign-in')
  for (const claudePlan of ['api-key', '', 'yes', true])
    expect(readClaudePlanChoice({ claudePlan })).toBe('api-key')
  for (const answers of [undefined, {}, { claudePlan: null }])
    expect(readClaudePlanChoice(answers)).toBeUndefined()
})
