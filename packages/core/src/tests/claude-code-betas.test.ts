import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  applyClaudeCodeHeaders,
  selectClaudeCodeBetas,
} from '../claude-code.ts'
import { CLAUDE_MODEL_CAPABILITIES } from '../model-capabilities.ts'
import { SERVER_SIDE_FALLBACK_BETA } from '../server-fallback-usage.ts'

test.each([
  ['client', 'claude-fable-5-2', undefined, true],
  ['off', 'claude-fable-5-2', undefined, true],
  ['server', 'claude-fable-5-2', 'default', true],
  ['server', 'claude-fable-5-2', undefined, false],
  ['server', 'claude-fable-5-2', false, false],
  ['client', 'claude-opus-4-8', undefined, false],
  ['off', 'claude-opus-4-8', undefined, false],
  ['server', 'claude-opus-4-8', 'default', false],
] as const)(
  '%s with %s and fallbacks %j selects only the managed fallback beta: %s',
  (refusalFallbackMode, model, fallbacks, eligible) => {
    for (const requestClass of ['main', 'auxiliary'] as const) {
      const body = { model, ...(fallbacks === undefined ? {} : { fallbacks }) }
      const headers = applyClaudeCodeHeaders(
        new Headers({ 'anthropic-beta': SERVER_SIDE_FALLBACK_BETA }),
        'test-token',
        { body, requestClass, refusalFallbackMode },
      )
      const expected = selectClaudeCodeBetas(body, [], requestClass)
      expect(headers.get('anthropic-beta')).toBe(
        eligible
          ? expected.replace(
              'effort-2025-11-24',
              `effort-2025-11-24,${SERVER_SIDE_FALLBACK_BETA}`,
            )
          : expected,
      )
    }
  },
)

// Literal beta lists from the requests an interactive Claude Code 2.1.358 sent
// outside auto mode, not computed by the selector under test. The recordings
// store a long list as its start, its length and the first 12 hex digits of
// its SHA-256; the first test below holds each literal against those.
// They include display-updates while our bodies keep summarized thinking so
// that thinking text still streams.
const MAIN =
  'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,tool-provenance-2026-10-26,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,mid-conversation-system-clear-at-2026-08-21,effort-2025-11-24,thinking-binding-controls-2026-08-01,thinking-display-updates-2026-08-18,extended-cache-ttl-2025-04-11,cache-diagnosis-2026-04-07'
const HAIKU55_MAIN =
  'oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05,claude-code-20250219,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,tool-provenance-2026-10-26,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,mid-conversation-system-clear-at-2026-08-21,effort-2025-11-24,thinking-binding-controls-2026-08-01,thinking-display-updates-2026-08-18,extended-cache-ttl-2025-04-11,cache-diagnosis-2026-04-07'
const TITLE =
  'oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,tool-provenance-2026-10-26,thinking-token-count-2026-05-13,mid-conversation-system-clear-at-2026-08-21,claude-code-side-query-2026-09-29,effort-2025-11-24,structured-outputs-2025-12-15,cache-diagnosis-2026-04-07'
const QUOTA =
  'oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05'

// Not recorded with 2.1.358: Opus 4.8 gets the main list without per-turn
// control, as 2.1.302 sent it.
const OPUS48_MAIN =
  'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05,mid-conversation-tool-changes-2026-07-01,tool-provenance-2026-10-26,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,mid-conversation-system-clear-at-2026-08-21,effort-2025-11-24,thinking-binding-controls-2026-08-01,thinking-display-updates-2026-08-18,extended-cache-ttl-2025-04-11,cache-diagnosis-2026-04-07'

// The main list with our server-side fallback beta. After a refusal on Fable
// 5.2, Claude Code 2.1.358 sends its 2026-06-01 version of that beta directly
// after the effort beta.
const MAIN_WITH_FALLBACK =
  'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,tool-provenance-2026-10-26,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,mid-conversation-system-clear-at-2026-08-21,effort-2025-11-24,server-side-fallback-2026-07-01,thinking-binding-controls-2026-08-01,thinking-display-updates-2026-08-18,extended-cache-ttl-2025-04-11,cache-diagnosis-2026-04-07'

const OPUS48_WITH_FALLBACK = MAIN_WITH_FALLBACK.replace(
  'per-turn-control-2026-07-01,',
  '',
)

test.each([
  ['main', MAIN, 480, '7767670c369b'],
  ['main on Haiku 5.5', HAIKU55_MAIN, 480, 'e9fb7c0fe044'],
  ['title', TITLE, 418, 'a344d0b6f95a'],
  [
    'main on Fable 5.2 after a refusal',
    MAIN_WITH_FALLBACK.replace(
      'server-side-fallback-2026-07-01',
      'server-side-fallback-2026-06-01,fallback-credit-2026-06-01',
    ),
    539,
    'a6969cf8af23',
  ],
] as const)(
  'the literal %s list is the recorded one',
  (_name, list, length, digest) => {
    expect(list).toHaveLength(length)
    expect(createHash('sha256').update(list).digest('hex').slice(0, 12)).toBe(
      digest,
    )
  },
)

test('every refusal fallback mode sends the same list, whoever supplied the fallback beta', () => {
  for (const [refusalFallbackMode, fallbacks] of [
    ['server', 'default'],
    ['client', undefined],
    ['off', undefined],
  ] as const) {
    for (const incoming of [
      'context-1m-2025-08-07',
      'server-side-fallback-2026-07-01,context-1m-2025-08-07',
      'context-1m-2025-08-07,server-side-fallback-2026-07-01',
    ]) {
      const headers = applyClaudeCodeHeaders(
        new Headers({ 'anthropic-beta': incoming }),
        'test-token',
        {
          body: { model: 'claude-fable-5-2', fallbacks },
          refusalFallbackMode,
        },
      )
      expect(headers.get('anthropic-beta')).toBe(
        `${MAIN_WITH_FALLBACK},context-1m-2025-08-07`,
      )
    }
  }
})

// The complete main list of every model with its own row, as sent with the
// default refusal fallback mode. A changed list makes Claude write each
// running chat's cache again.
test('every model sends its pinned main list on every turn of a conversation', () => {
  const pinned: Record<string, string> = {
    'claude-fable-5': OPUS48_WITH_FALLBACK,
    'claude-mythos-5': OPUS48_MAIN,
    'claude-fable-5-1': MAIN_WITH_FALLBACK,
    'claude-mythos-5-1': MAIN,
    'claude-fable-5-2': MAIN_WITH_FALLBACK,
    'claude-mythos-5-2': MAIN,
    'claude-opus-4-8': OPUS48_MAIN,
    'claude-opus-5': MAIN_WITH_FALLBACK,
    'claude-opus-5-5': MAIN_WITH_FALLBACK,
    'claude-opus-5-6': MAIN_WITH_FALLBACK,
    'claude-sonnet-5': OPUS48_MAIN,
    'claude-sonnet-5-5': MAIN,
    'claude-sonnet-5-6': MAIN_WITH_FALLBACK,
    'claude-haiku-5-5': HAIKU55_MAIN,
  }
  expect(CLAUDE_MODEL_CAPABILITIES.map((row) => row.id).sort()).toEqual(
    Object.keys(pinned).sort(),
  )
  const first = { role: 'user', content: 'read the file' }
  const toolStep = [
    first,
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'plan', signature: 'signature' },
        { type: 'tool_use', id: 'toolu_1', name: 'mcp_Read', input: {} },
      ],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'x' }],
    },
  ]
  const turns: Record<string, unknown>[] = [
    { messages: [first], diagnostics: { previous_message_id: null } },
    {
      messages: toolStep,
      tools: [{ name: 'mcp_Read', input_schema: { type: 'object' } }],
      thinking: {
        type: 'adaptive',
        display: 'summarized',
        block_binding: { prefix_mismatch_behavior: 'drop_block' },
      },
    },
    {
      messages: [
        ...toolStep,
        { role: 'system', content: [], output_config: { effort: 'low' } },
        { role: 'system', content: 'note', clear_at: 'next_user_message' },
      ],
      output_config: { effort: 'high' },
    },
    { messages: [first], thread: { type: 'continue' } },
  ]
  for (const [model, expected] of Object.entries(pinned))
    for (const turn of turns)
      expect(
        applyClaudeCodeHeaders(new Headers(), 'test-token', {
          body: { model, ...turn },
          refusalFallbackMode: 'client',
        }).get('anthropic-beta'),
        model,
      ).toBe(expected)
})

for (const [model, expected] of [
  ['claude-opus-5-6', MAIN],
  ['claude-sonnet-5-6', MAIN],
  ['claude-fable-5-2', MAIN],
  ['claude-sonnet-5-5', MAIN],
  ['claude-opus-5-5', MAIN],
  ['claude-fable-5-1', MAIN],
  ['claude-haiku-5-5', HAIKU55_MAIN],
  ['claude-opus-4-8', OPUS48_MAIN],
] as const) {
  test(`${model} main betas match the capture without changing the body`, () => {
    const body = {
      model,
      max_tokens: 16,
      thinking: { type: 'adaptive', display: 'summarized' },
      messages: [{ role: 'user', content: 'ok' }],
    }
    const before = JSON.stringify(body)
    const headers = applyClaudeCodeHeaders(new Headers(), 'test-token', {
      body,
    })
    expect(headers.get('anthropic-beta')).toBe(expected)
    expect(headers.get('x-claude-code-request-class')).toBe('main')
    expect(headers.get('x-claude-1p-request-class')).toBe('main')
    expect(JSON.stringify(body)).toBe(before)
    expect('block_binding' in body.thinking).toBe(false)
  })
}

test.each(['claude-mythos-5-2', 'claude-mythos-5-1', 'claude-opus-5'])(
  '%s main betas add only per-turn control',
  (model) => {
    expect(selectClaudeCodeBetas({ model })).toBe(MAIN)
  },
)

test('Haiku 5.5 auxiliary structured title betas match the capture', () => {
  const body = {
    model: 'claude-haiku-5-5',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'title' }],
    output_config: { format: { type: 'json_schema' } },
  }
  const before = JSON.stringify(body)
  const headers = applyClaudeCodeHeaders(new Headers(), 'test-token', {
    body,
    requestClass: 'auxiliary',
  })
  expect(headers.get('anthropic-beta')).toBe(TITLE)
  expect(headers.get('x-claude-code-request-class')).toBe('auxiliary')
  expect(headers.get('x-claude-1p-request-class')).toBe('summary-extraction')
  expect(JSON.stringify(body)).toBe(before)
})

test('Haiku 4.5 auxiliary one-token quota betas match the capture', () => {
  const body = {
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 1,
    messages: [{ role: 'user', content: '0' }],
    metadata: { user_id: 'test' },
  }
  const before = JSON.stringify(body)
  const headers = applyClaudeCodeHeaders(new Headers(), 'test-token', {
    body,
    requestClass: 'auxiliary',
  })
  expect(headers.get('anthropic-beta')).toBe(QUOTA)
  expect(headers.get('x-claude-code-request-class')).toBe('auxiliary')
  expect(headers.get('x-claude-1p-request-class')).toBe('summary-extraction')
  expect(JSON.stringify(body)).toBe(before)
  expect(selectClaudeCodeBetas(body)).toBe(OPUS48_MAIN)
})

test('auxiliary summaries use title betas without requesting structured output', () => {
  expect(
    selectClaudeCodeBetas({ model: 'claude-haiku-5-5' }, [], 'auxiliary'),
  ).toBe(TITLE.replace(',structured-outputs-2025-12-15', ''))
  expect(
    selectClaudeCodeBetas(
      {
        model: 'claude-haiku-5-5',
        max_tokens: 1,
        stream: true,
      },
      [],
      'auxiliary',
    ),
  ).toBe(TITLE.replace(',structured-outputs-2025-12-15', ''))
})

test('auxiliary thinking block binding carries its beta without changing ordinary betas', () => {
  const body = {
    model: 'claude-fable-5-2',
    max_tokens: 0,
    thinking: { type: 'adaptive', display: 'summarized' },
    messages: [{ role: 'user', content: 'keep warm' }],
  }
  const ordinaryBetas = TITLE.replace(',structured-outputs-2025-12-15', '')
  expect(selectClaudeCodeBetas(body, [], 'auxiliary')).toBe(ordinaryBetas)

  for (const behavior of ['error', 'drop_block']) {
    const boundBody = {
      ...body,
      thinking: {
        ...body.thinking,
        block_binding: { prefix_mismatch_behavior: behavior },
      },
    }
    const before = JSON.stringify(boundBody)
    expect(selectClaudeCodeBetas(boundBody, [], 'auxiliary')).toBe(
      `${ordinaryBetas},thinking-binding-controls-2026-08-01`,
    )
    expect(JSON.stringify(boundBody)).toBe(before)
    expect(
      selectClaudeCodeBetas(boundBody)
        .split(',')
        .filter((beta) => beta === 'thinking-binding-controls-2026-08-01'),
    ).toHaveLength(1)
  }
})

test('main feature betas retain their positions without changing binding fields', () => {
  const body = {
    model: 'claude-opus-4-8',
    speed: 'fast',
    output_config: { format: { type: 'json_schema' } },
  }
  const before = JSON.stringify(body)
  const betas = selectClaudeCodeBetas(body, [
    'context-1m-2025-08-07',
    'server-side-fallback-2026-07-01',
  ])
  expect(betas).toBe(
    `${OPUS48_WITH_FALLBACK.replace(
      ',cache-diagnosis-2026-04-07',
      ',structured-outputs-2025-12-15,cache-diagnosis-2026-04-07',
    )},fast-mode-2026-02-01,context-1m-2025-08-07`,
  )
  expect(JSON.stringify(body)).toBe(before)
})
