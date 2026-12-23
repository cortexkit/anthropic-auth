import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OAuthQuotaSnapshot } from '../accounts.ts'
import type { NativeAccountSnapshot } from '../native-account-view.ts'
import { peekRoutingAccount } from '../routing-peek.ts'
import {
  StickyQuotaRetryCounter,
  StickySessionRouter,
} from '../sticky-routing.ts'

const now = Date.now()
const modelId = 'claude-fable-5'
const quota = (remainingPercent = 80): OAuthQuotaSnapshot => ({
  five_hour: {
    remainingPercent,
    usedPercent: 100 - remainingPercent,
    checkedAt: now,
  },
  seven_day: {
    remainingPercent,
    usedPercent: 100 - remainingPercent,
    checkedAt: now,
  },
})
const routingKey = Symbol.for('cortexkit.routing')
afterEach(() => {
  Reflect.deleteProperty(globalThis, routingKey)
})
function snapshot(): NativeAccountSnapshot {
  return {
    mode: 'local',
    settings: {},
    accounts: ['main', 'A', 'B'].map((id) => ({
      id,
      type: 'oauth',
      source: 'local',
      enabled: true,
      quota: quota(),
    })),
    policyStorage: {
      version: 1,
      accounts: [],
      routing: { mode: 'fallback-first' },
      quota: { minimumRemaining: { five_hour: 1, seven_day: 1 } },
    },
  }
}

test('routing peek follows ordered mode, stored quota, floors and model scope', () => {
  const view = snapshot()
  const peek = () =>
    peekRoutingAccount({ snapshot: view, sessionId: 'S', modelId })
  expect(peek()).toBe('A')
  view.policyStorage.routing!.mode = 'main-first'
  expect(peek()).toBe('main')
  view.accounts[0]!.quota = quota(0)
  expect(peek()).toBe('A')
  view.accounts[0]!.quota = quota()
  expect(peek()).toBe('main')
  view.accounts[0]!.enabled = false
  view.accounts[1]!.quota = {
    ...quota(),
    scoped: [
      {
        id: 'fable-weekly',
        title: 'Fable only',
        modelName: 'Fable',
        remainingPercent: 0,
        usedPercent: 100,
        checkedAt: now,
      },
    ],
  }
  expect(peek()).toBe('B')
  expect(
    peekRoutingAccount({
      snapshot: view,
      sessionId: 'S',
      modelId: 'claude-opus-4-8',
    }),
  ).toBe('A')
  view.accounts[1]!.quota = quota(10)
  view.policyStorage.quota = { minimumRemaining: { five_hour: 20 } }
  expect(peek()).toBe('B')
})

test('routing peek keeps missing roster or a higher-priority missing reading undecidable', () => {
  expect(
    peekRoutingAccount({ snapshot: undefined, sessionId: 'S', modelId }),
  ).toBeUndefined()
  const view = snapshot()
  view.accounts[1]!.quota = undefined
  expect(
    peekRoutingAccount({ snapshot: view, sessionId: 'S', modelId }),
  ).toBeUndefined()
})

test('routing peek leaves sticky pins and same-account retry counts untouched', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'routing-peek-'))
  const path = join(directory, 'pins.json')
  const router = new StickySessionRouter({ path, now: () => now })
  try {
    const view = snapshot()
    view.policyStorage.routing!.mode = 'sticky-balanced'
    await router.resolve({
      sessionId: 'S',
      family: 'fable',
      modelId,
      candidates: [{ accountId: 'A', order: 0, quota: quota() }],
      retainAccountIds: new Set(['A']),
      storage: view.policyStorage,
      inputBytes: 1,
    })
    await router.drain()
    const before = await readFile(path, 'utf8')
    const pin = router.peekAssignment('S')
    const counter = new StickyQuotaRetryCounter()
    expect(counter.retain('S', 'turn', 'A')).toBe(true)
    for (let i = 0; i < 3; i++) {
      expect(
        peekRoutingAccount({ snapshot: view, router, sessionId: 'S', modelId }),
      ).toBe('A')
      expect(
        peekRoutingAccount({
          snapshot: view,
          router,
          sessionId: 'unknown',
          modelId,
        }),
      ).toBeUndefined()
    }
    expect(router.peekAssignment('S')).toEqual(pin)
    expect(counter.retain('S', 'turn', 'A')).toBe(true)
    expect(counter.retain('S', 'turn', 'A')).toBe(false)
    await router.drain()
    expect(await readFile(path, 'utf8')).toBe(before)
  } finally {
    await router.drain()
    await rm(directory, { recursive: true, force: true })
  }
})

test.each(['main-first', 'fallback-first', 'sticky-balanced'] as const)(
  'with shared routing the stored assignment answers in %s, never the local order',
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'routing-peek-'))
    const router = new StickySessionRouter({
      path: join(directory, 'pins.json'),
    })
    try {
      const view = snapshot()
      view.policyStorage.routing!.mode = mode
      Reflect.set(globalThis, routingKey, () => ({}))
      const peek = () =>
        peekRoutingAccount({ snapshot: view, router, sessionId: 'S', modelId })
      expect(peek()).toBeUndefined()
      await router.recordServed({
        sessionId: 'S',
        accountId: 'B',
        modelId,
        snapshot: view,
      })
      expect(peek()).toBe('B')
      view.accounts[2]!.enabled = false
      expect(peek()).toBeUndefined()
      Reflect.deleteProperty(globalThis, routingKey)
      expect(peek()).toBe(
        mode === 'main-first'
          ? 'main'
          : mode === 'fallback-first'
            ? 'A'
            : undefined,
      )
    } finally {
      await router.drain()
      await rm(directory, { recursive: true, force: true })
    }
  },
)

test('with no floors, a used-up included limit is passed over until its reset', () => {
  const view = snapshot()
  view.policyStorage = { version: 1, accounts: [] }
  const usedUp = (resetsAt: number): OAuthQuotaSnapshot => {
    const reading = quota()
    return {
      ...reading,
      source: 'poll',
      five_hour: {
        ...reading.five_hour!,
        remainingPercent: 0,
        usedPercent: 100,
        resetsAt: new Date(resetsAt).toISOString(),
      },
    }
  }
  const peek = (usedUpAccountIds?: Set<string>) =>
    peekRoutingAccount({
      snapshot: view,
      sessionId: 'S',
      modelId,
      usedUpAccountIds,
    })
  view.accounts[0]!.quota = usedUp(Date.now() + 3_600_000)
  expect(peek()).toBe('A')
  view.accounts[0]!.quota = usedUp(Date.now() - 1_000)
  expect(peek()).toBe('main')
  // A reply can prove the limit while the saved reading still shows room.
  view.accounts[0]!.quota = quota()
  expect(peek(new Set(['main']))).toBe('A')
})

test('a served login is stored once and replaces another assignment', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'routing-peek-'))
  const path = join(directory, 'pins.json')
  const router = new StickySessionRouter({ path })
  const serve = async (accountId: string, model = modelId) => {
    await router.recordServed({
      sessionId: 'S',
      accountId,
      modelId: model,
      snapshot: snapshot(),
    })
    await router.drain()
    return readFile(path, 'utf8')
  }
  try {
    const first = await serve('A')
    // A title request on the same login must not rewrite the assignment.
    expect(await serve('A', 'claude-haiku-4-5')).toBe(first)
    await serve('B')
    const restarted = new StickySessionRouter({ path })
    expect((await restarted.readAssignment('S'))?.accountId).toBe('B')
  } finally {
    await router.drain()
    await rm(directory, { recursive: true, force: true })
  }
})
