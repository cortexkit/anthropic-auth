import { expect, mock, test } from 'bun:test'
import {
  type authorize,
  CLAUDE_PLAN_NOTICE,
  type exchange,
} from '@cortexkit/anthropic-auth-core'
import { registerOpenCode2AuthMethods } from '@cortexkit/common-auth/opencode2'
import type { IntegrationOAuthMethodRegistration } from '@opencode/plugin/promise/integration'
import {
  warningOff,
  warningOn,
} from '../../../core/src/tests/claude-plan-gate.ts'
import {
  createClaudePlanPrompt,
  USE_API_KEY_METHOD,
} from '../claude-plan-method.ts'
import { askClaudePlan } from '../claude-plan-prompt.ts'
import {
  CLAUDE_POOL_LOGIN_API_KEY_STEP,
  CLAUDE_POOL_LOGIN_METHOD_ID,
} from '../v2/activation.ts'
import { claudeLoginMethods } from '../v2/setup.ts'
import {
  DOWN_ENTER,
  ENTER,
  ESCAPE,
  scriptedTerminal,
} from './support/scripted-terminal.ts'

const SIGN_IN_URL = 'https://example.test/oauth'

test('the terminal question starts on the API key and only "Sign in anyway" accepts', async () => {
  for (const [keys, expected] of [
    [ENTER, 'api-key'],
    [ESCAPE, 'api-key'],
    [DOWN_ENTER, 'sign-in'],
  ] as const) {
    const { terminal, screen } = scriptedTerminal(keys)
    expect(await askClaudePlan(terminal)).toBe(expected)
    // Long lines break between words, never inside one.
    expect(screen().replaceAll('\n', ' ')).toContain(
      CLAUDE_PLAN_NOTICE.replace('\n', ' '),
    )
    expect(screen().split('\n')[1]).toBe(
      "Anthropic doesn't allow using a Claude plan in other companies' apps, and it can",
    )
    expect(screen()).toContain('Use an API key instead')
    expect(screen()).toContain('Sign in anyway')
  }
})

test('a run without a terminal prints the warning and goes on', async () => {
  const { terminal, screen } = scriptedTerminal()
  expect(await askClaudePlan(terminal)).toBe('sign-in')
  expect(screen()).toBe(`\n${CLAUDE_PLAN_NOTICE}\n\n`)
})

test('OpenCode 1 names the API-key method on the surface that asked', async () => {
  const { prompt, useApiKey } = createClaudePlanPrompt()
  expect(USE_API_KEY_METHOD).toContain('"Manually enter API Key"')
  expect(prompt.message).toBe(CLAUDE_PLAN_NOTICE)

  // `opencode auth login` evaluates the prompt in the plugin's process with
  // the answers object it later passes on, and prints a thrown message.
  const answers: Record<string, string> = {}
  expect(prompt.condition(answers)).toBe(true)
  answers[prompt.key] = 'api-key'
  expect(() => useApiKey(answers)).toThrow(USE_API_KEY_METHOD)

  // The TUI's answers arrive through OpenCode's server as another object.
  const shown = useApiKey({ claudePlan: 'api-key' })
  expect(shown).toMatchObject({
    url: '',
    instructions: USE_API_KEY_METHOD,
    method: 'code',
  })
  expect(await shown.callback()).toEqual({ type: 'failed' })
})

async function openCode2Method(gate = warningOn) {
  const start: typeof authorize = mock(async () => ({
    url: SIGN_IN_URL,
    verifier: 'synthetic-verifier',
    redirectUri: 'https://example.test/callback',
    state: 'synthetic-state',
  }))
  const finish: typeof exchange = mock(async () => ({
    type: 'failed' as const,
  }))
  const loginOAuth = mock(async () => {
    throw new Error('Nothing may be stored')
  })
  let method: IntegrationOAuthMethodRegistration | undefined
  await registerOpenCode2AuthMethods(
    {
      integration: {
        transform: async (callback) => {
          callback({
            list: () => [],
            get: () => undefined,
            update() {},
            remove() {},
            method: {
              list: () => [],
              remove() {},
              update(entry) {
                if (
                  'authorize' in entry &&
                  entry.method.id === CLAUDE_POOL_LOGIN_METHOD_ID
                )
                  method = entry
              },
            },
          })
          return { dispose: async () => {} }
        },
      },
    },
    claudeLoginMethods({
      ...gate,
      isActive: () => true,
      readMode: async () => 'local',
      runtime: { loginOAuth },
      authorize: start,
      exchange: finish,
    }),
  )
  if (!method) throw new Error('The Claude sign-in method was not registered')
  return { method, start, loginOAuth }
}

test('OpenCode 2 asks in the method form, with the API key first and no answer required', async () => {
  const { method } = await openCode2Method()
  expect(method.method.form).toEqual([
    {
      key: 'claudePlan',
      type: 'string',
      title: CLAUDE_PLAN_NOTICE,
      required: false,
      options: [
        { value: 'api-key', label: 'Use an API key instead' },
        { value: 'sign-in', label: 'Sign in anyway' },
      ],
    },
  ])
})

test('OpenCode 2 creates an authorization URL only after "Sign in anyway"', async () => {
  const { method, start, loginOAuth } = await openCode2Method()
  await expect(method.authorize({ claudePlan: 'api-key' })).rejects.toThrow(
    CLAUDE_POOL_LOGIN_API_KEY_STEP,
  )
  expect(start).not.toHaveBeenCalled()

  const started = await method.authorize({ claudePlan: 'sign-in' })
  expect(started.url).toBe(SIGN_IN_URL)
  expect(started.instructions).toBe(
    'Paste the authorization code returned by Claude.',
  )
  expect(loginOAuth).not.toHaveBeenCalled()
})

test('OpenCode 2 without an answer signs in with the warning first', async () => {
  const { method } = await openCode2Method()
  const started = await method.authorize({})
  expect(started.url).toBe(SIGN_IN_URL)
  expect(started.instructions).toBe(
    `${CLAUDE_PLAN_NOTICE}\n\nPaste the authorization code returned by Claude.`,
  )
})

test('OpenCode 2 without the warning offers no form and signs in at once', async () => {
  const { method, start } = await openCode2Method(warningOff)
  expect(Object.keys(method.method)).toEqual(['id', 'type', 'label'])
  // Even an answer that would stop the sign-in is not read.
  const answers: Record<string, string>[] = [{}, { claudePlan: 'api-key' }]
  for (const answer of answers) {
    const started = await method.authorize(answer)
    expect(started.url).toBe(SIGN_IN_URL)
    expect(started.instructions).toBe(
      'Paste the authorization code returned by Claude.',
    )
  }
  expect(start).toHaveBeenCalledTimes(2)
})
