import { describe, expect, test } from 'bun:test'
import { selectClaudeCodeBetas } from '../claude-code.ts'
import {
  applyThinkingBindingControls,
  getThinkingPrefixMismatchBehavior,
  hasThinkingBindingControls,
  THINKING_BINDING_CONTROLS_BETA,
} from '../thinking-binding.ts'

const bodyWith = (model: string, block?: Record<string, unknown>) => ({
  model,
  thinking: { type: 'adaptive', display: 'summarized' } as {
    type: string
    display: string
    block_binding?: { prefix_mismatch_behavior: string }
  },
  messages: [
    { role: 'user', content: 'summary' },
    ...(block
      ? [
          {
            role: 'assistant',
            content: [block, { type: 'text', text: 'answer' }],
          },
          { role: 'user', content: 'continue' },
        ]
      : []),
  ],
})

test.each(['claude-opus-5-6', 'claude-sonnet-5-6'])(
  '%s defaults to dropping a mismatched thinking block unless error is selected',
  (model) => {
    const signed = { type: 'thinking', thinking: 'plan', signature: 'sig-1' }
    const body = bodyWith(model, signed)
    expect(applyThinkingBindingControls(body)).toBe(true)
    expect(body.thinking.block_binding).toEqual({
      prefix_mismatch_behavior: 'drop_block',
    })
    expect(selectClaudeCodeBetas(body).split(',')).toContain(
      THINKING_BINDING_CONTROLS_BETA,
    )

    const explicitError = bodyWith(model, signed)
    expect(applyThinkingBindingControls(explicitError, 'error')).toBe(true)
    expect(explicitError.thinking.block_binding).toEqual({
      prefix_mismatch_behavior: 'error',
    })
  },
)

test('Opus 5.5 still leaves replay behavior to the account by default', () => {
  const body = bodyWith('claude-opus-5-5', {
    type: 'thinking',
    thinking: 'plan',
    signature: 'sig-1',
  })
  expect(applyThinkingBindingControls(body)).toBe(false)
  expect(body.thinking.block_binding).toBeUndefined()
})

// `thinking` is a fixed field of a message thread, so its value must not change
// when the history gains or loses a signed thinking block.
test.each([
  ['claude-opus-5-6', 'account-default', 'drop_block'],
  ['claude-sonnet-5-6', 'account-default', 'drop_block'],
  ['claude-fable-5-2', 'drop_block', 'drop_block'],
  ['claude-mythos-5-2', 'drop_block', 'drop_block'],
  ['claude-opus-5-5', 'error', 'error'],
  ['claude-sonnet-5-5', 'drop_block', 'drop_block'],
  ['claude-haiku-5-5', 'error', 'error'],
  ['claude-opus-5-5', 'account-default', undefined],
  ['claude-opus-5', 'drop_block', undefined],
] as const)(
  '%s with %s sends the same thinking field with and without signed history',
  (model, behavior, value) => {
    const thinkingFor = (block?: Record<string, unknown>) => {
      const body = bodyWith(model, block)
      applyThinkingBindingControls(body, behavior)
      return body.thinking
    }
    const first = thinkingFor()
    expect(first).toEqual({
      type: 'adaptive',
      display: 'summarized',
      ...(value && { block_binding: { prefix_mismatch_behavior: value } }),
    })
    for (const block of [
      { type: 'thinking', thinking: 'plan', signature: 'sig-1' },
      { type: 'redacted_thinking', data: 'redacted' },
    ])
      expect(thinkingFor(block)).toEqual(first)
  },
)

describe('Fable 5.1 thinking binding controls', () => {
  test('leaves replay behavior to the account by default', () => {
    const body = bodyWith('claude-fable-5-1', {
      type: 'thinking',
      thinking: 'reasoning',
      signature: 'signature',
    })

    expect(applyThinkingBindingControls(body, 'account-default')).toBe(false)
    expect(body.thinking.block_binding).toBeUndefined()
    expect(hasThinkingBindingControls(body)).toBe(false)
  })

  test('adds an explicit drop_block override for signed history', () => {
    const body = bodyWith('claude-fable-5-1', {
      type: 'thinking',
      thinking: 'reasoning',
      signature: 'signature',
    })

    expect(applyThinkingBindingControls(body, 'drop_block')).toBe(true)
    expect(body.thinking.block_binding).toEqual({
      prefix_mismatch_behavior: 'drop_block',
    })
    expect(hasThinkingBindingControls(body)).toBe(true)
  })

  test('adds an explicit error override for prefix-mismatch testing', () => {
    const body = bodyWith('claude-fable-5-1', {
      type: 'thinking',
      thinking: 'reasoning',
      signature: 'signature',
    })

    expect(applyThinkingBindingControls(body, 'error')).toBe(true)
    expect(body.thinking.block_binding).toEqual({
      prefix_mismatch_behavior: 'error',
    })
    expect(hasThinkingBindingControls(body)).toBe(true)
  })

  test('recognizes redacted Fable 5.1 thinking history', () => {
    const body = bodyWith('claude-fable-5-1', {
      type: 'redacted_thinking',
      data: 'redacted-payload',
    })

    expect(applyThinkingBindingControls(body, 'drop_block')).toBe(true)
    expect(hasThinkingBindingControls(body)).toBe(true)
  })

  test('does not apply prefix controls to older models', () => {
    for (const model of ['claude-mythos-5', 'claude-fable-5']) {
      const body = bodyWith(model, {
        type: 'thinking',
        thinking: 'reasoning',
        signature: 'signature',
      })
      expect(applyThinkingBindingControls(body, 'drop_block')).toBe(false)
      expect(hasThinkingBindingControls(body)).toBe(false)
    }
  })

  test('Mythos 5.1 and 5.2 binding requires adaptive thinking and an explicit choice', () => {
    for (const model of ['claude-mythos-5-1', 'claude-mythos-5-2']) {
      const signed = { type: 'thinking', thinking: 'plan', signature: 'sig-1' }
      const accountDefault = bodyWith(model, signed)
      expect(applyThinkingBindingControls(accountDefault)).toBe(false)
      expect(hasThinkingBindingControls(accountDefault)).toBe(false)
      for (const behavior of ['drop_block', 'error'] as const) {
        const body = bodyWith(model, signed)
        expect(applyThinkingBindingControls(body, behavior)).toBe(true)
        expect(body.thinking.block_binding).toEqual({
          prefix_mismatch_behavior: behavior,
        })
      }
      const disabled = {
        ...bodyWith(model, signed),
        thinking: { type: 'disabled' },
      }
      expect(applyThinkingBindingControls(disabled, 'error')).toBe(false)
    }
  })

  test('reads only explicit persisted behavior values', () => {
    expect(getThinkingPrefixMismatchBehavior({})).toBe('account-default')
    expect(
      getThinkingPrefixMismatchBehavior({
        thinkingBinding: { prefixMismatchBehavior: 'error' },
      }),
    ).toBe('error')
    expect(
      getThinkingPrefixMismatchBehavior({
        thinkingBinding: { prefixMismatchBehavior: 'drop_block' },
      }),
    ).toBe('drop_block')
    expect(
      getThinkingPrefixMismatchBehavior({
        thinkingBinding: { prefixMismatchBehavior: 'invalid' as never },
      }),
    ).toBe('account-default')
  })
})

describe('Sonnet 5.5 thinking binding controls', () => {
  test('only explicit behavior on adaptive requests adds the control', () => {
    for (const block of [
      { type: 'thinking', thinking: '', signature: 'signed' },
      { type: 'redacted_thinking', data: 'redacted-payload' },
    ]) {
      const body = bodyWith('claude-sonnet-5-5[1m]', block)
      expect(applyThinkingBindingControls(body, 'account-default')).toBe(false)
      expect(body.thinking.block_binding).toBeUndefined()
      expect(applyThinkingBindingControls(body, 'drop_block')).toBe(true)
      expect(body.thinking.block_binding).toEqual({
        prefix_mismatch_behavior: 'drop_block',
      })
    }
  })

  test('never puts block_binding on between_tools', () => {
    const body = bodyWith('claude-sonnet-5-5', {
      type: 'thinking',
      thinking: '',
      signature: 'signed',
    })
    body.thinking.type = 'between_tools'
    expect(applyThinkingBindingControls(body, 'drop_block')).toBe(false)
    expect(body.thinking.block_binding).toBeUndefined()
  })

  test('does not apply Sonnet 5.5 controls to Sonnet 5', () => {
    const body = bodyWith('claude-sonnet-5', {
      type: 'thinking',
      thinking: '',
      signature: 'signed',
    })
    expect(applyThinkingBindingControls(body, 'drop_block')).toBe(false)
  })
})

test('Opus 5.5 uses the same explicit adaptive-thinking prefix control', () => {
  const body = bodyWith('claude-opus-5-5', {
    type: 'redacted_thinking',
    data: 'redacted-payload',
  })
  expect(applyThinkingBindingControls(body, 'error')).toBe(true)
  expect(body.thinking.block_binding).toEqual({
    prefix_mismatch_behavior: 'error',
  })
})

describe('Haiku 5.5 thinking binding controls', () => {
  test.each(['error', 'drop_block'] as const)(
    'adds %s for replayed signed or redacted thinking',
    (behavior) => {
      for (const block of [
        { type: 'thinking', thinking: 'reason', signature: 'signed' },
        { type: 'redacted_thinking', data: 'redacted' },
      ]) {
        const body = bodyWith('claude-haiku-5-5[1m]', block)
        expect(applyThinkingBindingControls(body, behavior)).toBe(true)
        expect(body.thinking.block_binding).toEqual({
          prefix_mismatch_behavior: behavior,
        })
        expect(hasThinkingBindingControls(body)).toBe(true)
      }
    },
  )
  test('account-default leaves Haiku replay bytes unchanged', () => {
    const body = bodyWith('claude-haiku-5-5', {
      type: 'thinking',
      signature: 'signed',
      thinking: 'reason',
    })
    const before = JSON.stringify(body)
    expect(applyThinkingBindingControls(body)).toBe(false)
    expect(JSON.stringify(body)).toBe(before)
  })
  test('disabled Haiku thinking receives no unsupported block_binding field', () => {
    const body = bodyWith('claude-haiku-5-5', {
      type: 'thinking',
      signature: 'signed',
      thinking: 'reason',
    })
    body.thinking.type = 'disabled'
    expect(applyThinkingBindingControls(body, 'drop_block')).toBe(false)
    expect(hasThinkingBindingControls(body)).toBe(false)
  })
  test('Haiku 4.5 remains outside the prefix-control family', () => {
    const body = bodyWith('claude-haiku-4-5', {
      type: 'thinking',
      signature: 'signed',
      thinking: 'reason',
    })
    expect(applyThinkingBindingControls(body, 'drop_block')).toBe(false)
    expect(hasThinkingBindingControls(body)).toBe(false)
  })
})
