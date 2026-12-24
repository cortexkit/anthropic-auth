import {
  CLAUDE_PLAN_CHOICE_ID,
  CLAUDE_PLAN_CHOICES,
  CLAUDE_PLAN_NOTICE,
} from '@cortexkit/anthropic-auth-core'

/** The plugin's OpenCode 1 login method that asks for an API key. */
export const API_KEY_METHOD_LABEL = 'Manually enter API Key'
export const USE_API_KEY_METHOD = `No sign-in was started. To use an API key, choose "${API_KEY_METHOD_LABEL}" in the same list.`

/**
 * The question OpenCode 1 asks before "Claude Pro/Max" starts, and what the
 * method returns when the person prefers an API key.
 *
 * OpenCode 1 always calls `authorize` after the question, and its two surfaces
 * show the outcome differently. `opencode auth login` prints a thrown error's
 * message, but asks for a code without printing `instructions`. The TUI and
 * the desktop app go through OpenCode's server, which hides a thrown error's
 * message, but they show `instructions` in the code dialog. So the terminal
 * login gets an error and the others get the sentence as instructions, with no
 * link and a callback that never signs in.
 */
export function createClaudePlanPrompt() {
  // `condition` is a function, so only the terminal login, which runs in the
  // plugin's own process, calls it. It passes the same answers object to
  // `authorize`, which tells the two surfaces apart.
  const terminalAnswers = new WeakSet<object>()
  return {
    prompt: {
      type: 'select' as const,
      key: CLAUDE_PLAN_CHOICE_ID,
      message: CLAUDE_PLAN_NOTICE,
      options: CLAUDE_PLAN_CHOICES.map((choice) => ({ ...choice })),
      condition(answers: Record<string, string>) {
        terminalAnswers.add(answers)
        return true
      },
    },
    useApiKey(answers: Record<string, string> | undefined) {
      if (answers && terminalAnswers.has(answers))
        throw new Error(USE_API_KEY_METHOD)
      return {
        url: '',
        instructions: USE_API_KEY_METHOD,
        method: 'code' as const,
        callback: async () => ({ type: 'failed' as const }),
      }
    },
  }
}
