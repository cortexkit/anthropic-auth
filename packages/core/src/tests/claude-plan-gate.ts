import { CLAUDE_PLAN_WARNING_ON } from '../claude-plan-warning.ts'

type Gate = { claudePlanWarningOn?: () => boolean }

/** Options that turn the Claude plan warning on for one instance. */
export const warningOn: Gate = { claudePlanWarningOn: () => true }

/**
 * Options for an instance without the warning. While the plugin ships with it
 * off, nothing is replaced, so these tests check what people actually get.
 */
export const warningOff: Gate = CLAUDE_PLAN_WARNING_ON
  ? { claudePlanWarningOn: () => false }
  : {}
