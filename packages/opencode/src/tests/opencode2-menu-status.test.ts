import { expect, test } from 'bun:test'
import {
  CLAUDE_PLAN_NOTICE,
  type CommandApplyRequest,
  createNativeUi,
  type NativeAccountRuntime,
  type NativeAccountSnapshot,
} from '@cortexkit/anthropic-auth-core'
import type { Plugin } from '@opencode/plugin/tui'
import {
  warningOff,
  warningOn,
} from '../../../core/src/tests/claude-plan-gate.ts'
import { createNativeMenuCapabilities } from '../v2/menu'
import type { NativeSource } from '../v2/source'
import { setupAnthropicTui } from '../v2/tui'

const GUIDANCE_COMMAND =
  'opencode auth login anthropic --method native-claude-oauth'

const statusFor = async (snapshot: NativeAccountSnapshot) => {
  const capabilities = createNativeMenuCapabilities({
    runtime: {
      read: async () => snapshot,
      vault: {
        refresh: async () => undefined,
        read: async () => ({ view: 'synthetic-view' }),
      },
    } as unknown as NativeAccountRuntime,
    source: {} as NativeSource,
    start: async () => {},
  })
  try {
    return await capabilities.readStatus('account')
  } finally {
    capabilities.close()
  }
}

const snapshotWith = (
  mode: NativeAccountSnapshot['mode'],
  accounts: NativeAccountSnapshot['accounts'],
): NativeAccountSnapshot => ({
  mode,
  settings: {},
  policyStorage: { version: 1, accounts: [] },
  accounts,
})

test('account status names each account once and prints a route only under a label', async () => {
  const status = await statusFor(
    snapshotWith('local', [
      { id: 'main', type: 'oauth', source: 'local', enabled: false },
      {
        id: 'synthetic-fallback',
        label: 'Personal',
        type: 'oauth',
        source: 'local',
        enabled: true,
      },
      {
        id: 'unlabelled-fallback',
        type: 'oauth',
        source: 'local',
        enabled: true,
      },
    ]),
  )
  expect(status).toBe(
    [
      'Main account: disabled, oauth, local',
      'Personal [fallback]: enabled, oauth, local',
      '  Route: synthetic-fallback',
      'Fallback unlabelled-fallback: enabled, oauth, local',
    ].join('\n'),
  )
})

test('a labelled main account prints its label, role and route', async () => {
  const status = await statusFor(
    snapshotWith('local', [
      {
        id: 'main',
        label: 'Work',
        type: 'oauth',
        source: 'local',
        enabled: true,
      },
    ]),
  )
  expect(status).toBe('Work [main]: enabled, oauth, local\n  Route: main')
})

test('OpenCode 2 Accounts shows the stored Claude plan tier on the account line', async () => {
  const status = await statusFor(
    snapshotWith('local', [
      {
        id: 'main',
        label: 'Work',
        type: 'oauth',
        source: 'local',
        enabled: true,
        profile: {
          tier: 'default_claude_max_5x',
          orgType: 'claude_max',
          checkedAt: Date.now(),
        },
      },
    ]),
  )
  expect(status).toBe(
    'Work [main]: enabled, oauth, local — Max 5x\n  Route: main',
  )
})

test('local account status shows the pool connection guidance only without a main account', async () => {
  const fallback = {
    id: 'synthetic-fallback',
    type: 'oauth',
    source: 'local',
    enabled: true,
  } as const
  const withoutMain = await statusFor(snapshotWith('local', [fallback]))
  expect(withoutMain).toContain(GUIDANCE_COMMAND)
  expect(withoutMain).toContain(
    "Quota refresh checks the pool; it does not check OpenCode's Anthropic connection.",
  )
  const empty = await statusFor(snapshotWith('local', []))
  expect(empty).toContain('No native Claude accounts.')
  expect(empty).toContain(GUIDANCE_COMMAND)
  const withMain = await statusFor(
    snapshotWith('local', [
      { id: 'main', type: 'oauth', source: 'local', enabled: false },
      fallback,
    ]),
  )
  expect(withMain).not.toContain(GUIDANCE_COMMAND)
  expect(withMain).not.toContain('Quota refresh checks the pool')
})

test('vault account status never shows the pool connection guidance', async () => {
  const fallback = {
    id: 'synthetic-fallback',
    type: 'oauth',
    source: 'vault',
    enabled: true,
  } as const
  for (const accounts of [
    [],
    [fallback],
    [{ ...fallback, id: 'main' }, fallback],
  ]) {
    const status = await statusFor(snapshotWith('claustrum', accounts))
    expect(status).not.toContain('native-claude-oauth')
    expect(status).not.toContain('Quota refresh checks the pool')
  }
})

test('View status opens all section lines without dispatching an account action', async () => {
  const lines = [
    'Work [main]: disabled, oauth, local',
    'Personal [fallback]: enabled, oauth, local',
    'First-time model access: connect Anthropic with the native pool login.',
  ]
  const section = {
    id: 'Accounts',
    title: 'Accounts',
    slot: 'accounts',
    lines,
    items: [],
    actions: [
      { id: 'add-oauth-start', label: 'Start OAuth sign-in', knobs: [] },
    ],
  }
  const menu = { command: 'claude', title: 'Claude', sections: [section] }
  const alerts: Array<{ title: string; message: string }> = []
  const commands: Array<{ id: string; run: () => Promise<void> }> = []
  let selections = 0
  let applications = 0
  const cleanup = await setupAnthropicTui({
    location: { directory: '/synthetic/project' },
    client: {
      rpc: () => ({
        open: async () => ({ command: 'claude', menu }),
        events: { on: () => () => {} },
        apply: async () => {
          applications++
          throw new Error('Unexpected action')
        },
      }),
    },
    keymap: {
      layer(factory: () => { commands: typeof commands }) {
        commands.push(...factory().commands)
      },
    },
    ui: {
      router: {
        current: () => ({ type: 'session', sessionID: 'synthetic-session' }),
      },
      dialog: {
        async select(options: {
          options: Array<{ title: string; value: unknown }>
        }) {
          selections++
          if (selections === 1) return section
          if (selections === 2) {
            const status = options.options.find(
              (option) => option.title === 'View status',
            )
            expect(status).toBeDefined()
            return status!.value
          }
          return undefined
        },
        async alert(options: { title: string; message: string }) {
          alerts.push(options)
        },
        // The menu sizes each select it opens.
        set() {},
      },
    },
  } as unknown as Plugin.Context)
  try {
    await commands.find((command) => command.id === 'cortexkit.claude')!.run()
    expect(alerts).toEqual([
      { title: 'Accounts status', message: lines.join('\n') },
    ])
    expect(applications).toBe(0)
    expect(selections).toBe(3)
  } finally {
    cleanup()
  }
})

/**
 * Opens /claude on OpenCode 2 and answers its dialogs with `picks` by title.
 * Any answer after the last pick leaves the dialog.
 */
async function walkMenu(gate: typeof warningOn, picks: string[]) {
  const dispatched: unknown[] = []
  const claude = createNativeUi({
    ...gate,
    host: 'opencode',
    interactive: true,
    readMode: async () => 'local',
    disconnectVault: async () => 'idle',
    dispatch: async (request) => {
      dispatched.push(request)
      return { ok: true, text: 'Started' }
    },
    readStatus: async () => 'status',
  })
  const invocation = { sessionId: 'synthetic-session', notify() {} }
  const commands: Array<{ id: string; run: () => Promise<void> }> = []
  /** Each select's title, with `wide` when it was opened in the widest size. */
  const selects: Array<{ title: string; wide: boolean }> = []
  const alerts: string[] = []
  const cleanup = await setupAnthropicTui({
    location: { directory: '/synthetic/project' },
    client: {
      rpc: () => ({
        open: () => claude.open(invocation),
        events: { on: () => () => {} },
        apply: (request: CommandApplyRequest) =>
          claude.apply(request, invocation),
      }),
    },
    keymap: {
      mode: { push: () => () => {} },
      layer(factory: () => { commands: typeof commands }) {
        commands.push(...factory().commands)
      },
    },
    renderer: {
      keyInput: {
        // The key is typed over an alert; Escape leaves the entry.
        prependListener(name: string, listener: (event: unknown) => void) {
          if (name === 'keypress')
            queueMicrotask(() =>
              listener({
                name: 'escape',
                preventDefault() {},
                stopPropagation() {},
              }),
            )
        },
        off() {},
      },
    },
    ui: {
      router: {
        current: () => ({ type: 'session', sessionID: 'synthetic-session' }),
      },
      dialog: {
        async select(options: {
          title: string
          options: Array<{ title: string; value: unknown }>
        }) {
          selects.push({ title: options.title, wide: false })
          const pick = picks.shift()
          return options.options.find((option) => option.title === pick)?.value
        },
        async alert({ title }: { title: string }) {
          alerts.push(title)
        },
        set({ size }: { size: string }) {
          const last = selects.at(-1)
          if (last) last.wide = size === 'xlarge'
        },
        clear() {},
      },
    },
  } as unknown as Plugin.Context)
  try {
    await commands.find((command) => command.id === 'cortexkit.claude')!.run()
  } finally {
    cleanup()
  }
  return { dispatched, selects, alerts }
}

test('the API-key choice opens the API-key entry instead of the menu lists', async () => {
  const { dispatched, selects, alerts } = await walkMenu(warningOn, [
    'Accounts',
    'Start OAuth sign-in',
    'Use an API key instead',
  ])
  expect(selects).toEqual([
    { title: 'Claude', wide: true },
    { title: 'Accounts', wide: true },
    { title: CLAUDE_PLAN_NOTICE, wide: true },
  ])
  expect(alerts).toEqual(['apiKey'])
  expect(dispatched).toEqual([])
})

test('without the Claude plan warning an OAuth sign-in starts at once', async () => {
  const { dispatched, selects, alerts } = await walkMenu(warningOff, [
    'Accounts',
    'Start OAuth sign-in',
  ])
  expect(dispatched).toEqual([
    {
      action: 'add-oauth-start',
      values: {},
      sessionId: 'synthetic-session',
    },
  ])
  // The menu's first list again after the result.
  expect(selects.map((select) => select.title)).toEqual([
    'Claude',
    'Accounts',
    'Claude',
  ])
  expect(alerts).toEqual(['Claude'])
})

test('only the Claude plan warning opens its choices in a wide dialog', async () => {
  const { selects } = await walkMenu(warningOff, ['Routing', 'Routing mode'])
  expect(selects).toEqual([
    { title: 'Claude', wide: true },
    { title: 'Routing', wide: true },
    { title: 'mode', wide: false },
  ])
})

test('a settings status without a settings snapshot names the settings file, not a pending promise', async () => {
  const capabilities = createNativeMenuCapabilities({
    runtime: {
      read: async () => snapshotWith('local', []),
      getSettingsPath: async () => '/synthetic/anthropic-auth-pool.json',
      getRelayStatusNotes: () => [],
    } as unknown as NativeAccountRuntime,
    source: {} as NativeSource,
    start: async () => {},
  })
  try {
    const status = await capabilities.readStatus('routing')
    expect(status).toContain(
      'Settings file: /synthetic/anthropic-auth-pool.json',
    )
    expect(status).not.toContain('[object Promise]')
  } finally {
    capabilities.close()
  }
})

test('CacheKeep hours re-prompt for invalid input and accept a typed zero', async () => {
  const action = {
    id: 'cachekeep-window',
    label: 'Set hours',
    knobs: ['start', 'end'].map((id) => ({
      id: `${id}Hour`,
      label: `${id} hour`,
      kind: 'number',
      required: true,
      min: 0,
      max: 23,
    })),
  }
  const menu = {
    command: 'claude',
    title: 'Claude',
    sections: [
      {
        id: 'CacheKeep',
        title: 'CacheKeep',
        slot: 'cachekeep',
        lines: [],
        items: [],
        actions: [action],
      },
    ],
  }
  const commands: Array<{ id: string; run: () => Promise<void> }> = []
  const alerts: string[] = []
  const applied: unknown[] = []
  const prompts: string[] = []
  const answers = ['', '   ', 'noon', '-1', '24', '0', '9']
  let selections = 0
  const cleanup = await setupAnthropicTui({
    location: { directory: '/synthetic/project' },
    client: {
      rpc: () => ({
        open: async () => ({ command: 'claude', menu }),
        events: { on: () => () => {} },
        apply: async ({ values }: { values: unknown }) => {
          applied.push(values)
          return { ok: true, command: 'claude', menu, text: 'Saved' }
        },
      }),
    },
    keymap: {
      layer(factory: () => { commands: typeof commands }) {
        commands.push(...factory().commands)
      },
    },
    ui: {
      router: {
        current: () => ({ type: 'session', sessionID: 'synthetic-session' }),
      },
      dialog: {
        async select(options: { options: Array<{ value: unknown }> }) {
          return selections++ < 2 ? options.options[0]?.value : undefined
        },
        async prompt({ title }: { title: string }) {
          prompts.push(title)
          return answers.shift()
        },
        async alert({ message }: { message: string }) {
          alerts.push(message)
        },
        set() {},
      },
    },
  } as unknown as Plugin.Context)
  try {
    await commands.find((command) => command.id === 'cortexkit.claude')!.run()
    expect(applied).toEqual([{ startHour: 0, endHour: 9 }])
    expect(prompts).toEqual([
      ...Array<string>(6).fill('start hour'),
      'end hour',
    ])
    expect(alerts).toHaveLength(6)
    expect(alerts[0]).toBe('start hour is required.')
    expect(alerts[1]).toBe('start hour is required.')
    expect(alerts.at(-1)).toBe('Saved')
  } finally {
    cleanup()
  }
})
