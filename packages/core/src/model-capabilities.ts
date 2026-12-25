import type { AdaptiveEffort } from './mid-conversation-output-config.ts'

/**
 * One row per Claude model that this plugin treats differently from an
 * unknown model. Every per-model decision in Core (family checks, effort
 * handling, Claude Code betas, turn-end notes, thinking-binding controls) and
 * the per-model facts OpenCode and Pi read (catalogue entries, fallback
 * eligibility) come from this table, so adding a model is one new row.
 *
 * Ids stay exact. A request model resolves to a row only when it equals the
 * row's id (after removing OpenCode's `[1m]` context-window qualifier) or
 * extends it as the row's `idSuffixes` allows; when several rows match, the
 * longest id wins. A model that matches no row gets the defaults described on
 * each field.
 */

/** OAuth beta for per-message effort markers. */
export const PER_TURN_CONTROL_BETA = 'per-turn-control-2026-07-01'

/** Beta that allows turn-scoped system messages (`clear_at`). */
export const TURN_END_NOTE_BETA = 'mid-conversation-system-clear-at-2026-08-21'

/** Beta for `output_config.effort`; the server-side fallback beta follows it. */
export const EFFORT_BETA = 'effort-2025-11-24'

const CLAUDE_CODE_BETA = 'claude-code-20250219'
const PROMPT_CACHING_SCOPE_BETA = 'prompt-caching-scope-2026-01-05'

// The lists follow Claude Code 2.1.358's main, title and quota requests.
// Advisor and fallback-credit betas require features these requests do not use.
// The display-updates beta does not change the body: summarized thinking still
// streams text, unlike Claude Code's `thinking.display: "updates"`.
export const CLAUDE_CODE_FULL_AGENT_BETAS = [
  CLAUDE_CODE_BETA,
  'oauth-2025-04-20',
  'interleaved-thinking-2025-05-14',
  'context-management-2025-06-27',
  PROMPT_CACHING_SCOPE_BETA,
  'mid-conversation-tool-changes-2026-07-01',
  'tool-provenance-2026-10-26',
  'thinking-token-count-2026-05-13',
  'advanced-tool-use-2025-11-20',
  TURN_END_NOTE_BETA,
  EFFORT_BETA,
  'thinking-binding-controls-2026-08-01',
  'thinking-display-updates-2026-08-18',
  'extended-cache-ttl-2025-04-11',
  'cache-diagnosis-2026-04-07',
] as const

const CLAUDE_CODE_TITLE_BETAS = [
  'oauth-2025-04-20',
  'interleaved-thinking-2025-05-14',
  'redact-thinking-2026-02-12',
  'context-management-2025-06-27',
  PROMPT_CACHING_SCOPE_BETA,
  'mid-conversation-tool-changes-2026-07-01',
  'tool-provenance-2026-10-26',
  'thinking-token-count-2026-05-13',
  TURN_END_NOTE_BETA,
  'claude-code-side-query-2026-09-29',
  EFFORT_BETA,
  'cache-diagnosis-2026-04-07',
] as const

const CLAUDE_CODE_QUOTA_BETAS = [
  'oauth-2025-04-20',
  'interleaved-thinking-2025-05-14',
  'redact-thinking-2026-02-12',
  'context-management-2025-06-27',
  PROMPT_CACHING_SCOPE_BETA,
] as const

/**
 * Claude Code's `anthropic-beta` list for each request class, before the
 * body-dependent additions (turn-end note, structured outputs, fast mode and
 * caller-supplied betas). `main` is a conversation turn; `title` is any other
 * auxiliary request; `quota` is a one-token auxiliary probe.
 */
export type ClaudeCodeBetaLists = {
  main: readonly string[]
  title: readonly string[]
  quota: readonly string[]
}

/** The lists for a model without its own row. */
export const CLAUDE_CODE_DEFAULT_BETAS: ClaudeCodeBetaLists = {
  main: CLAUDE_CODE_FULL_AGENT_BETAS,
  title: CLAUDE_CODE_TITLE_BETAS,
  quota: CLAUDE_CODE_QUOTA_BETAS,
}

/**
 * The default lists adjusted the way Claude Code 2.1.358 adjusts them per
 * model. `claudeCodeBetaAfterCachingScope` moves claude-code-20250219 from
 * first place to directly after the prompt-caching scope beta (Haiku 5.5).
 * `perTurnControl` inserts the per-turn control beta directly after the
 * prompt-caching scope beta, or after claude-code-20250219 where that follows
 * it. A row whose capture differs in another way can list its betas literally.
 */
function claudeCodeBetaLists(options: {
  perTurnControl: boolean
  claudeCodeBetaAfterCachingScope?: boolean
}): ClaudeCodeBetaLists {
  const adjust = (list: readonly string[]) => {
    const selected = [...list]
    if (options.claudeCodeBetaAfterCachingScope) {
      const codeIndex = selected.indexOf(CLAUDE_CODE_BETA)
      if (codeIndex >= 0) {
        selected.splice(codeIndex, 1)
        selected.splice(
          selected.indexOf(PROMPT_CACHING_SCOPE_BETA) + 1,
          0,
          CLAUDE_CODE_BETA,
        )
      }
    }
    if (options.perTurnControl) {
      let index = selected.indexOf(PROMPT_CACHING_SCOPE_BETA)
      if (index >= 0 && selected[index + 1] === CLAUDE_CODE_BETA) index += 1
      if (index >= 0) selected.splice(index + 1, 0, PER_TURN_CONTROL_BETA)
      else selected.push(PER_TURN_CONTROL_BETA)
    }
    return selected
  }
  return {
    main: adjust(CLAUDE_CODE_FULL_AGENT_BETAS),
    title: adjust(CLAUDE_CODE_TITLE_BETAS),
    quota: adjust(CLAUDE_CODE_QUOTA_BETAS),
  }
}

export type ClaudeModelFamily = 'fable' | 'mythos' | 'opus' | 'sonnet' | 'haiku'

/** Per-million-token USD prices. */
export type ClaudeModelPricing = {
  input: number
  output: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
}

export type ClaudeModelTokenLimits = {
  contextWindow: number
  maxOutputTokens: number
}

/**
 * Catalogue facts for a model the plugin registers itself in OpenCode and Pi,
 * rather than taking from the host's own model list.
 */
export type ClaudeModelCatalogue = ClaudeModelTokenLimits & {
  releaseDate: string
  pricing: ClaudeModelPricing
  /** Higher prices for every token of a request above `inputTokensAbove` input tokens. */
  longContext?: { inputTokensAbove: number; pricing: ClaudeModelPricing }
}

/** Source-model keys for tracking content-filter recovery. */
export type ClaudeRefusalRecoveryFamily =
  | 'fable-5'
  | 'fable-5-1'
  | 'fable-5-2'
  | 'opus-5'
  | 'opus-5-5'
  | 'opus-5-6'
  | 'sonnet-5-6'

export type ClaudeRefusalFallbackRoute = {
  readonly category: 'bio' | 'cyber' | 'cryptanalysis' | 'frontier_llm'
  readonly targets: readonly string[]
  readonly source: string
}

export type ClaudeModelCapabilities = {
  /** Exact Anthropic model id. */
  id: string
  /** Display name in host model pickers. */
  name: string
  family: ClaudeModelFamily
  /**
   * Longer ids that also resolve to this row: `any` accepts a suffix such as
   * a date or `-fast`, but not a bare minor version; `dated` accepts only `-YYYYMMDD`.
   */
  idSuffixes: 'any' | 'dated'
  /** Shown as limited availability. */
  limited?: true
  /** Absent when the model comes from the host's own catalogue. */
  catalogue?: ClaudeModelCatalogue
  /** API token limits for models whose catalogue is supplied by the host. */
  tokenLimits?: ClaudeModelTokenLimits
  /**
   * Thinking settings the API accepts. OpenCode's transform.ts and Pi's
   * convert.ts still normalize thinking with per-family code; a test checks
   * that OpenCode's result agrees with this list.
   */
  thinkingModes: readonly ('adaptive' | 'disabled' | 'between_tools')[]
  /** The API rejects `tool_choice` of type `any` or `tool`, so it is removed. */
  rejectsForcedToolChoice: boolean
  efforts: {
    /**
     * Efforts offered as host model variants with adaptive thinking. Absent:
     * the host's own variants are left alone. Unknown models: absent.
     */
    variants?: readonly AdaptiveEffort[]
    /** Anthropic's effort when a request sets none. Unknown models: `high`. */
    default: AdaptiveEffort
  }
  /**
   * When effort changes may be sent as empty `role: "system"` messages:
   * `always` (and top-level effort is then pinned on every request),
   * `with-adaptive-thinking` (only when the request's thinking is adaptive),
   * or `none`. Unknown models: `none`.
   */
  effortMarkers: 'none' | 'with-adaptive-thinking' | 'always'
  /** Turn-end notes may be inserted. Unknown models: no. */
  turnEndNote: boolean
  /** `thinking.block_binding` may be set. Unknown models: no. */
  thinkingBindingControls: boolean
  /** Override the account default on models that reject edited replay history. */
  defaultPrefixMismatchBehavior?: 'drop_block'
  /** Unknown models: `CLAUDE_CODE_DEFAULT_BETAS`. */
  claudeCodeBetas: ClaudeCodeBetaLists
  /** OpenCode may ask Anthropic for its server-side safety fallback. */
  serverSideFallback: boolean
  /** Content-filter recovery state is kept separately for each source model. */
  refusalRecoveryFamily?: ClaudeRefusalRecoveryFamily
  /** Client fallback routes, keyed by the exact API refusal category. */
  refusalFallbacks?: readonly ClaudeRefusalFallbackRoute[]
  /**
   * Model-scoped weekly quota this model draws from. Quota matching in
   * accounts.ts and native-quota-codec.ts still matches the substrings
   * `fable`/`mythos`; a test checks that they agree with this field.
   */
  scopedQuota?: 'fable' | 'mythos'
  /**
   * Fast mode (`speed: "fast"`) is offered. `isFastModeSupportedModel` also
   * keeps its older prefix rule for ids outside this table.
   */
  fastMode: boolean
}

const ALL_ADAPTIVE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

// Anthropic Models API capture, 23 Nov 2026, with server-side-fallback-2026-07-01.
const MODELS_API_1M_LIMITS: ClaudeModelTokenLimits = {
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
}

const FALLBACK_CAPTURE =
  'Anthropic Models API allowed_fallback_models (23 Nov 2026); head capture 24 Nov 2026'
const CLAUDE_CODE_FALLBACK_SOURCE =
  'https://code.claude.com/docs/en/model-config#automatic-model-fallback'
const MODEL_56_FALLBACK_SOURCE =
  'https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6; https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/reference/fallback-models'
const OPUS_56_FALLBACK_SOURCE = `${MODEL_56_FALLBACK_SOURCE}; ${CLAUDE_CODE_FALLBACK_SOURCE}`
const OPUS_48_THEN_OPUS_5 = ['claude-opus-4-8', 'claude-opus-5'] as const
const FABLE_REFUSAL_FALLBACKS: readonly ClaudeRefusalFallbackRoute[] = [
  {
    category: 'bio',
    targets: ['claude-opus-5', 'claude-opus-4-8'],
    source: `https://www.anthropic.com/news/improving-fable-5-s-biology-safeguards; ${FALLBACK_CAPTURE}`,
  },
  { category: 'cyber', targets: OPUS_48_THEN_OPUS_5, source: FALLBACK_CAPTURE },
]

const FABLE_MYTHOS_5_CATALOGUE: ClaudeModelCatalogue = {
  releaseDate: '2026-06-09',
  ...MODELS_API_1M_LIMITS,
  pricing: {
    input: 10,
    output: 50,
    cacheRead: 1,
    cacheWrite5m: 12.5,
    cacheWrite1h: 20,
  },
}

const FABLE_MYTHOS_5_1_CATALOGUE: ClaudeModelCatalogue = {
  releaseDate: '2026-09-01',
  ...MODELS_API_1M_LIMITS,
  pricing: {
    input: 10,
    output: 50,
    cacheRead: 0.25,
    cacheWrite5m: 12.5,
    cacheWrite1h: 20,
  },
}

const FABLE_MYTHOS_5_2_CATALOGUE: ClaudeModelCatalogue = {
  releaseDate: '2026-11-09',
  ...MODELS_API_1M_LIMITS,
  pricing: {
    input: 8,
    output: 40,
    // Anthropic's Fable and Mythos 5.2 model pages list cache reads at $0.20/M.
    cacheRead: 0.2,
    cacheWrite5m: 10,
    cacheWrite1h: 16,
  },
}

export const CLAUDE_MODEL_CAPABILITIES: readonly ClaudeModelCapabilities[] = [
  {
    id: 'claude-fable-5',
    name: 'Claude Fable 5',
    family: 'fable',
    idSuffixes: 'any',
    catalogue: FABLE_MYTHOS_5_CATALOGUE,
    thinkingModes: ['adaptive'],
    rejectsForcedToolChoice: false,
    efforts: { default: 'high' },
    effortMarkers: 'none',
    turnEndNote: false,
    thinkingBindingControls: false,
    claudeCodeBetas: CLAUDE_CODE_DEFAULT_BETAS,
    serverSideFallback: true,
    refusalRecoveryFamily: 'fable-5',
    refusalFallbacks: FABLE_REFUSAL_FALLBACKS,
    scopedQuota: 'fable',
    fastMode: false,
  },
  {
    id: 'claude-mythos-5',
    name: 'Claude Mythos 5',
    family: 'mythos',
    idSuffixes: 'any',
    limited: true,
    catalogue: FABLE_MYTHOS_5_CATALOGUE,
    thinkingModes: ['adaptive'],
    rejectsForcedToolChoice: false,
    efforts: { default: 'high' },
    effortMarkers: 'none',
    turnEndNote: false,
    thinkingBindingControls: false,
    claudeCodeBetas: CLAUDE_CODE_DEFAULT_BETAS,
    serverSideFallback: false,
    scopedQuota: 'mythos',
    fastMode: false,
  },
  {
    id: 'claude-fable-5-1',
    name: 'Claude Fable 5.1',
    family: 'fable',
    idSuffixes: 'any',
    catalogue: FABLE_MYTHOS_5_1_CATALOGUE,
    thinkingModes: ['adaptive'],
    rejectsForcedToolChoice: true,
    efforts: { variants: ALL_ADAPTIVE_EFFORTS, default: 'high' },
    effortMarkers: 'always',
    turnEndNote: true,
    thinkingBindingControls: true,
    claudeCodeBetas: claudeCodeBetaLists({ perTurnControl: true }),
    serverSideFallback: true,
    refusalRecoveryFamily: 'fable-5-1',
    refusalFallbacks: FABLE_REFUSAL_FALLBACKS,
    scopedQuota: 'fable',
    fastMode: false,
  },
  {
    id: 'claude-mythos-5-1',
    name: 'Claude Mythos 5.1',
    family: 'mythos',
    idSuffixes: 'any',
    limited: true,
    catalogue: FABLE_MYTHOS_5_1_CATALOGUE,
    thinkingModes: ['adaptive'],
    rejectsForcedToolChoice: true,
    efforts: { variants: ALL_ADAPTIVE_EFFORTS, default: 'high' },
    // By user choice, follow Anthropic's documented per-message effort support, not Claude Code.
    effortMarkers: 'always',
    turnEndNote: false,
    // The preserved-thinking docs list Mythos 5.1 as prefix-checked on all accounts.
    // https://platform.claude.com/docs/en/build-with-claude/preserved-thinking#enforcement
    thinkingBindingControls: true,
    claudeCodeBetas: claudeCodeBetaLists({ perTurnControl: true }),
    serverSideFallback: false,
    scopedQuota: 'mythos',
    fastMode: false,
  },
  {
    id: 'claude-fable-5-2',
    name: 'Claude Fable 5.2',
    family: 'fable',
    idSuffixes: 'any',
    catalogue: FABLE_MYTHOS_5_2_CATALOGUE,
    thinkingModes: ['adaptive'],
    rejectsForcedToolChoice: true,
    efforts: { variants: ALL_ADAPTIVE_EFFORTS, default: 'medium' },
    effortMarkers: 'always',
    turnEndNote: true,
    thinkingBindingControls: true,
    claudeCodeBetas: claudeCodeBetaLists({ perTurnControl: true }),
    serverSideFallback: true,
    refusalRecoveryFamily: 'fable-5-2',
    refusalFallbacks: FABLE_REFUSAL_FALLBACKS,
    scopedQuota: 'fable',
    // Claude Code's runtime capability list for 5.2 lacks fast_mode today, so
    // we don't send speed: fast until a real request proves subscription accounts accept it.
    fastMode: false,
  },
  {
    id: 'claude-mythos-5-2',
    name: 'Claude Mythos 5.2',
    family: 'mythos',
    idSuffixes: 'any',
    limited: true,
    catalogue: FABLE_MYTHOS_5_2_CATALOGUE,
    thinkingModes: ['adaptive'],
    rejectsForcedToolChoice: true,
    // The overview's Capabilities table lists default effort as high:
    // https://platform.claude.com/docs/en/models/mythos-5-2/overview
    efforts: { variants: ALL_ADAPTIVE_EFFORTS, default: 'high' },
    // Per-message effort follows Claude Code's catalog, which marks Mythos 5.2
    // `per_turn_effort`. The other request-shape flags follow Mythos 5.1: no
    // evidence shows Mythos 5.2 accepts Fable 5.2's extra controls.
    effortMarkers: 'always',
    turnEndNote: false,
    thinkingBindingControls: true,
    claudeCodeBetas: claudeCodeBetaLists({ perTurnControl: true }),
    serverSideFallback: false,
    scopedQuota: 'mythos',
    fastMode: false,
  },
  {
    id: 'claude-opus-4-8',
    name: 'Claude Opus 4.8',
    family: 'opus',
    idSuffixes: 'any',
    tokenLimits: MODELS_API_1M_LIMITS,
    thinkingModes: ['adaptive', 'disabled'],
    rejectsForcedToolChoice: false,
    efforts: { default: 'high' },
    effortMarkers: 'none',
    turnEndNote: false,
    thinkingBindingControls: false,
    claudeCodeBetas: CLAUDE_CODE_DEFAULT_BETAS,
    serverSideFallback: false,
    fastMode: true,
  },
  {
    id: 'claude-opus-5',
    name: 'Claude Opus 5',
    family: 'opus',
    idSuffixes: 'any',
    tokenLimits: MODELS_API_1M_LIMITS,
    // Disabled thinking is accepted only at effort high or below.
    thinkingModes: ['adaptive', 'disabled'],
    rejectsForcedToolChoice: false,
    efforts: { variants: ALL_ADAPTIVE_EFFORTS, default: 'high' },
    // By user choice, follow Anthropic's documented per-message effort support, not Claude Code.
    effortMarkers: 'with-adaptive-thinking',
    turnEndNote: false,
    thinkingBindingControls: false,
    claudeCodeBetas: claudeCodeBetaLists({ perTurnControl: true }),
    serverSideFallback: true,
    refusalRecoveryFamily: 'opus-5',
    refusalFallbacks: [
      {
        category: 'bio',
        targets: ['claude-opus-4-8'],
        source: FALLBACK_CAPTURE,
      },
      {
        category: 'cyber',
        targets: ['claude-opus-4-8'],
        source: `https://www.anthropic.com/news/claude-opus-5; ${FALLBACK_CAPTURE}`,
      },
    ],
    fastMode: true,
  },
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    family: 'opus',
    idSuffixes: 'any',
    catalogue: {
      releaseDate: '2026-09-18',
      ...MODELS_API_1M_LIMITS,
      pricing: {
        input: 4,
        output: 20,
        cacheRead: 0.2,
        cacheWrite5m: 5,
        cacheWrite1h: 8,
      },
    },
    thinkingModes: ['adaptive'],
    rejectsForcedToolChoice: true,
    efforts: { variants: ALL_ADAPTIVE_EFFORTS, default: 'medium' },
    effortMarkers: 'with-adaptive-thinking',
    turnEndNote: true,
    thinkingBindingControls: true,
    claudeCodeBetas: claudeCodeBetaLists({ perTurnControl: true }),
    serverSideFallback: true,
    refusalRecoveryFamily: 'opus-5-5',
    refusalFallbacks: [
      {
        category: 'bio',
        targets: OPUS_48_THEN_OPUS_5,
        source: FALLBACK_CAPTURE,
      },
      {
        category: 'cyber',
        targets: OPUS_48_THEN_OPUS_5,
        source: FALLBACK_CAPTURE,
      },
      {
        category: 'cryptanalysis',
        targets: ['claude-opus-5'],
        source: CLAUDE_CODE_FALLBACK_SOURCE,
      },
      {
        category: 'frontier_llm',
        targets: ['claude-opus-5'],
        source: CLAUDE_CODE_FALLBACK_SOURCE,
      },
    ],
    fastMode: true,
  },
  {
    id: 'claude-opus-5-6',
    name: 'Claude Opus 5.6',
    family: 'opus',
    idSuffixes: 'any',
    catalogue: {
      releaseDate: '2026-12-21',
      ...MODELS_API_1M_LIMITS,
      pricing: {
        input: 4,
        output: 20,
        cacheRead: 0.2,
        cacheWrite5m: 5,
        cacheWrite1h: 8,
      },
    },
    // Thinking is always on, and replay checks the original conversation prefix.
    // https://platform.claude.com/docs/en/models/opus-5-6/migration-guide
    thinkingModes: ['adaptive'],
    rejectsForcedToolChoice: true,
    efforts: { variants: ALL_ADAPTIVE_EFFORTS, default: 'medium' },
    effortMarkers: 'with-adaptive-thinking',
    turnEndNote: true,
    thinkingBindingControls: true,
    defaultPrefixMismatchBehavior: 'drop_block',
    claudeCodeBetas: claudeCodeBetaLists({ perTurnControl: true }),
    serverSideFallback: true,
    refusalRecoveryFamily: 'opus-5-6',
    refusalFallbacks: [
      {
        category: 'bio',
        targets: ['claude-opus-5', 'claude-opus-4-8'],
        source: OPUS_56_FALLBACK_SOURCE,
      },
      {
        category: 'cyber',
        targets: OPUS_48_THEN_OPUS_5,
        source: OPUS_56_FALLBACK_SOURCE,
      },
      {
        category: 'cryptanalysis',
        targets: ['claude-opus-5-5'],
        source: OPUS_56_FALLBACK_SOURCE,
      },
      {
        category: 'frontier_llm',
        targets: ['claude-opus-5-5'],
        source: OPUS_56_FALLBACK_SOURCE,
      },
    ],
    fastMode: false,
  },
  {
    id: 'claude-sonnet-5',
    name: 'Claude Sonnet 5',
    family: 'sonnet',
    idSuffixes: 'any',
    tokenLimits: MODELS_API_1M_LIMITS,
    thinkingModes: ['adaptive', 'disabled'],
    rejectsForcedToolChoice: false,
    efforts: { default: 'high' },
    effortMarkers: 'none',
    turnEndNote: false,
    thinkingBindingControls: false,
    claudeCodeBetas: CLAUDE_CODE_DEFAULT_BETAS,
    serverSideFallback: false,
    fastMode: false,
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    family: 'sonnet',
    idSuffixes: 'any',
    catalogue: {
      releaseDate: '2026-09-28',
      ...MODELS_API_1M_LIMITS,
      pricing: {
        input: 2,
        output: 10,
        cacheRead: 0.1,
        cacheWrite5m: 2.5,
        cacheWrite1h: 4,
      },
    },
    // The opt-out is bare `between_tools`, at effort high or below; the API
    // rejects `disabled`, and rejects a differing per-message effort there.
    thinkingModes: ['adaptive', 'between_tools'],
    rejectsForcedToolChoice: true,
    efforts: { variants: ALL_ADAPTIVE_EFFORTS, default: 'high' },
    effortMarkers: 'with-adaptive-thinking',
    turnEndNote: true,
    thinkingBindingControls: true,
    claudeCodeBetas: claudeCodeBetaLists({ perTurnControl: true }),
    serverSideFallback: false,
    fastMode: false,
  },
  {
    id: 'claude-sonnet-5-6',
    name: 'Claude Sonnet 5.6',
    family: 'sonnet',
    idSuffixes: 'any',
    catalogue: {
      releaseDate: '2026-12-21',
      ...MODELS_API_1M_LIMITS,
      pricing: {
        input: 2,
        output: 10,
        cacheRead: 0.1,
        cacheWrite5m: 2.5,
        cacheWrite1h: 4,
      },
    },
    // Sonnet 5.6 follows the same thinking and replay rules as Opus 5.6.
    // https://platform.claude.com/docs/en/models/opus-5-6/migration-guide
    thinkingModes: ['adaptive'],
    rejectsForcedToolChoice: true,
    efforts: { variants: ALL_ADAPTIVE_EFFORTS, default: 'medium' },
    effortMarkers: 'with-adaptive-thinking',
    turnEndNote: true,
    thinkingBindingControls: true,
    defaultPrefixMismatchBehavior: 'drop_block',
    claudeCodeBetas: claudeCodeBetaLists({ perTurnControl: true }),
    serverSideFallback: true,
    refusalRecoveryFamily: 'sonnet-5-6',
    // The cyber and frontier_llm target, Sonnet 5, does not take system messages or per-message effort.
    refusalFallbacks: [
      {
        category: 'bio',
        targets: ['claude-sonnet-5-5'],
        source: MODEL_56_FALLBACK_SOURCE,
      },
      {
        category: 'cryptanalysis',
        targets: ['claude-sonnet-5-5'],
        source: MODEL_56_FALLBACK_SOURCE,
      },
    ],
    fastMode: false,
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    family: 'haiku',
    idSuffixes: 'dated',
    catalogue: {
      releaseDate: '2026-10-07',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      pricing: {
        input: 0.1,
        output: 0.5,
        cacheRead: 0.01,
        cacheWrite5m: 0.125,
        cacheWrite1h: 0.2,
      },
      longContext: {
        inputTokensAbove: 100_000,
        pricing: {
          input: 0.5,
          output: 2.5,
          cacheRead: 0.05,
          cacheWrite5m: 0.625,
          cacheWrite1h: 1,
        },
      },
    },
    // Disabled thinking is accepted only at effort high or below.
    thinkingModes: ['adaptive', 'disabled'],
    rejectsForcedToolChoice: false,
    efforts: { variants: ALL_ADAPTIVE_EFFORTS, default: 'medium' },
    // Unlike adaptive thinking, disabled thinking rejects a per-message effort change.
    effortMarkers: 'with-adaptive-thinking',
    turnEndNote: true,
    thinkingBindingControls: true,
    claudeCodeBetas: claudeCodeBetaLists({
      perTurnControl: true,
      claudeCodeBetaAfterCachingScope: true,
    }),
    serverSideFallback: false,
    fastMode: false,
  },
]

/** Remove OpenCode's context-window qualifier before model-family checks. */
export function normalizeAnthropicModelId(model: string): string {
  return model.endsWith('[1m]') ? model.slice(0, -4) : model
}

function matchesRow(row: ClaudeModelCapabilities, normalized: string) {
  if (normalized === row.id) return true
  if (!normalized.startsWith(`${row.id}-`)) return false
  const suffix = normalized.slice(row.id.length + 1)
  if (row.idSuffixes === 'any') return !/^\d{1,2}$/.test(suffix)
  return /^\d{8}$/.test(suffix)
}

/**
 * The row for a request model, or `undefined` for a model this plugin does
 * not special-case. See the table's description for how ids match.
 */
export function resolveClaudeModelCapabilities(
  model: unknown,
): ClaudeModelCapabilities | undefined {
  if (typeof model !== 'string') return undefined
  const normalized = normalizeAnthropicModelId(model)
  let resolved: ClaudeModelCapabilities | undefined
  for (const row of CLAUDE_MODEL_CAPABILITIES) {
    if (!matchesRow(row, normalized)) continue
    if (!resolved || row.id.length > resolved.id.length) resolved = row
  }
  return resolved
}

/** Older models that work without a row, because they need no special handling. */
const CLAUDE_MODELS_WITHOUT_ROW = [
  'claude-opus-4-5',
  'claude-opus-4-6',
  'claude-opus-4-7',
  'claude-sonnet-4-5',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
]

/**
 * Every Claude model this version can serve, without dated forms such as
 * `claude-haiku-4-5-20251001`. The OpenCode and Pi packages ship it as
 * `models.json`, so that CortexKit offers only models the running version knows.
 */
export const KNOWN_CLAUDE_MODELS: readonly string[] = [
  ...CLAUDE_MODELS_WITHOUT_ROW,
  ...CLAUDE_MODEL_CAPABILITIES.map((row) => row.id),
].sort()

/** The row for an exact model id; throws when the table has no such row. */
export function getClaudeModelCapabilities(
  id: string,
): ClaudeModelCapabilities {
  const row = CLAUDE_MODEL_CAPABILITIES.find((entry) => entry.id === id)
  if (!row) throw new Error(`No model capability row for ${id}`)
  return row
}

/** Catalogue facts for an exact model id; throws when the row has none. */
export function getClaudeModelCatalogue(id: string): ClaudeModelCatalogue {
  const catalogue = getClaudeModelCapabilities(id).catalogue
  if (!catalogue) throw new Error(`No catalogue facts for ${id}`)
  return catalogue
}

/** Limits recorded for a request model, whether or not the plugin registers it. */
export function resolveClaudeModelTokenLimits(
  model: unknown,
): ClaudeModelTokenLimits | undefined {
  const row = resolveClaudeModelCapabilities(model)
  return row?.catalogue ?? row?.tokenLimits
}

/**
 * Whether effort is pinned in top-level `output_config` on every request,
 * even one without an effort change.
 */
export function pinsEffortOnEveryRequest(model: unknown): boolean {
  return resolveClaudeModelCapabilities(model)?.effortMarkers === 'always'
}
