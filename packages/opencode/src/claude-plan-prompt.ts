import {
  CLAUDE_PLAN_CHOICES,
  CLAUDE_PLAN_RULES_LABEL,
  CLAUDE_PLAN_RULES_URL,
  CLAUDE_PLAN_WARNING,
  type ClaudePlanChoice,
} from '@cortexkit/anthropic-auth-core'
import {
  isInteractive,
  type MenuTerminal,
  printLine,
  select,
} from '@cortexkit/common-auth/auth-menu'

/** Breaks a line between words, as a terminal itself would break inside one. */
function wrapWords(line: string, columns: number): string {
  const rows: string[] = []
  let row = ''
  for (const word of line.split(' ')) {
    const next = row ? `${row} ${word}` : word
    if (row && next.length > columns) {
      rows.push(row)
      row = word
    } else row = next
  }
  return [...rows, row].join('\n')
}

/**
 * Prints the warning about signing in with a Claude plan, then asks how to go
 * on. Escape and Ctrl-C count as the API-key choice, because only an explicit
 * "Sign in anyway" may start the sign-in. Without a terminal nobody can
 * answer, so a scripted run prints the warning and goes on.
 */
export async function askClaudePlan(
  terminal: MenuTerminal,
): Promise<ClaudePlanChoice> {
  // The selector cuts its lines at the terminal's width, so the text is
  // printed above it, on as many lines as it needs.
  const columns = isInteractive(terminal) ? terminal.output.columns : undefined
  printLine(terminal)
  printLine(
    terminal,
    columns ? wrapWords(CLAUDE_PLAN_WARNING, columns) : CLAUDE_PLAN_WARNING,
  )
  printLine(terminal, `${CLAUDE_PLAN_RULES_LABEL}: ${CLAUDE_PLAN_RULES_URL}`)
  printLine(terminal)
  if (!isInteractive(terminal)) return 'sign-in'
  return (
    (await select(terminal, CLAUDE_PLAN_CHOICES, {
      message: 'Sign in with a Claude plan?',
    })) ?? 'api-key'
  )
}
