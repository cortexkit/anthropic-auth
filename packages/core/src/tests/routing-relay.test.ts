import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as routingAccessor from '@cortexkit/common-auth/routing-accessor'
import * as core from '../index.ts'
import { logger } from '../logger.ts'
import type { NativeAccountView } from '../native-account-view.ts'
import {
  chooseExhaustedWindow,
  createRoutingRelay,
  RoutingRefusalError,
  type RoutingWaitClock,
  routingCandidates,
  routingHasHeldAccount,
  routingSend,
  routingWarmCredential,
} from '../routing-relay.ts'
import {
  type ProvedLimitWindows,
  provedLimitWindows,
} from '../routing-reports.ts'
import { sessionCacheActivity } from '../session-cache-activity.ts'
import { StickySessionRouter } from '../sticky-routing.ts'

const key = Symbol.for('cortexkit.routing')
const globals = globalThis as Record<symbol, unknown>
let drainStalledRefresh: (() => Promise<void>) | undefined
afterEach(async () => {
  const drain = drainStalledRefresh
  drainStalledRefresh = undefined
  try {
    await drain?.()
  } finally {
    delete globals[key]
  }
})

test('an unreadable routing pin omits the warm hint without repairing or publishing state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'routing-warm-hint-'))
  const path = join(root, 'routing.json')
  try {
    await writeFile(path, 'unreadable routing state')
    const router = new StickySessionRouter({ path })
    expect(await router.readAssignment('session')).toBeUndefined()
    expect(await readFile(path, 'utf8')).toBe('unreadable routing state')
    await router.drain()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('warm credential hints require the pinned account to remain servable and identity-bound', () => {
  const account: NativeAccountView = {
    id: 'main',
    type: 'oauth',
    source: 'vault',
    enabled: true,
    state: 'active',
    accountIdentity: 'account',
    credentialId: 'credential',
  }
  const pin = { accountId: 'main', accountIdentity: 'account' }
  expect(routingWarmCredential([account], pin)).toBe('credential')
  expect(routingWarmCredential([account], undefined)).toBeUndefined()
  expect(
    routingWarmCredential([account], { ...pin, accountId: 'other' }),
  ).toBeUndefined()
  expect(
    routingWarmCredential([account], { ...pin, accountIdentity: 'replaced' }),
  ).toBeUndefined()
  for (const change of [
    { enabled: false },
    { state: 'needs_reauth' },
    { state: 'expired' },
    { type: 'api' as const },
    { source: 'local' as const },
  ])
    expect(
      routingWarmCredential([{ ...account, ...change }], pin),
    ).toBeUndefined()
})

test.each([
  {
    condition: 'no wire identity',
    accountIdentity: undefined,
    model: 'claude-sonnet-4-6',
  },
  {
    condition: 'another model in the same family',
    accountIdentity: 'account',
    model: 'claude-sonnet-4-5',
  },
])(
  'a sticky pin does not hold with $condition',
  ({ accountIdentity, model }) => {
    const account: NativeAccountView = {
      id: 'main',
      type: 'oauth',
      source: 'local',
      enabled: true,
      accountIdentity: 'account',
    }
    const pin = {
      accountId: 'main',
      family: 'general' as const,
      affinityModelId: 'claude-sonnet-4-6',
      assignedAt: 1,
      lastSeenAt: 1,
      initialInputBytes: 1,
      quotaCheckedAt: 1,
    }
    expect(
      routingHasHeldAccount(
        pin,
        routingCandidates([account]),
        'local',
        'claude-sonnet-4-6',
      ),
    ).toBe(true)
    expect(
      routingHasHeldAccount(
        pin,
        routingCandidates([{ ...account, accountIdentity }]),
        'local',
        model,
      ),
    ).toBe(false)
  },
)

test('warm credential hints prefer live cache activity and fall back to the pin', () => {
  const sessionId = 'warm-hint-activity'
  const pinned: NativeAccountView = {
    id: 'main',
    type: 'oauth',
    source: 'vault',
    enabled: true,
    state: 'active',
    accountIdentity: 'pinned-account',
    credentialId: 'pinned-credential',
  }
  const warm = {
    ...pinned,
    id: 'warm',
    accountIdentity: 'warm-account',
    credentialId: 'warm-credential',
  }
  const pin = { accountId: pinned.id, accountIdentity: pinned.accountIdentity }
  try {
    sessionCacheActivity.record(sessionId, warm.id, 300_000)
    expect(routingWarmCredential([pinned, warm], pin, sessionId)).toBe(
      warm.credentialId,
    )
    expect(routingWarmCredential([pinned, warm], undefined, sessionId)).toBe(
      warm.credentialId,
    )
    for (const change of [
      { enabled: false },
      { credentialId: undefined },
      { source: 'local' as const },
    ]) {
      expect(
        routingWarmCredential([pinned, { ...warm, ...change }], pin, sessionId),
      ).toBe(pinned.credentialId)
    }
    sessionCacheActivity.record(sessionId, warm.id, 1, Date.now() - 100)
    expect(routingWarmCredential([pinned, warm], pin, sessionId)).toBe(
      pinned.credentialId,
    )
  } finally {
    sessionCacheActivity.forget(sessionId)
  }
})

test('warm hints add only the matching candidate credential to the routing request', async () => {
  const requests: unknown[] = []
  globals[key] = () => ({
    accountFor: async (request: unknown) => {
      requests.push(request)
      return null
    },
  })
  const relay = createRoutingRelay()
  const accounts = [{ accountIdentity: 'account', credentialId: 'credential' }]
  const wait = { capacityWait: 'wait' } as const
  await relay.accountFor('session', 'model', accounts, wait)
  await relay.accountFor('session', 'model', accounts, {
    ...wait,
    warmCredentialId: 'credential',
  })
  await relay.accountFor('session', 'model', accounts, {
    ...wait,
    warmCredentialId: 'not-a-candidate',
  })
  const plain = {
    provider: 'anthropic',
    modelId: 'model',
    request_id: expect.any(String),
    refusals: true,
    waits_for_capacity: true,
  }
  const candidates = {
    view_digest:
      'c7eaf74ae1601bfb35b7b99d470a66b6f28037161cf31d53da2cab10aabeb9aa',
    accounts: [{ account_id: 'account', credential_id: 'credential' }],
  }
  expect(requests).toEqual([
    { ...plain, candidates },
    { ...plain, warm_credential: 'credential', candidates },
    { ...plain, candidates },
  ])
})

test('routing refusal uses fixed text and explicit retry seconds before reset time', async () => {
  globals[key] = () => ({
    accountFor: async () => ({
      refused: {
        code: 'account_limit_exhausted',
        routing_code: 'not user text',
        retry_after_secs: 17,
        resets_at_ms: Date.now() + 900_000,
      },
    }),
  })
  await expect(
    createRoutingRelay().accountFor('session', 'model', [], {
      capacityWait: 'wait',
    }),
  ).rejects.toMatchObject({
    code: 'account_limit_exhausted',
    retryAfterSecs: 17,
    message: 'Shared routing has no account for this request right now.',
  })
})

const selectionUnavailable = (retryAfterSecs?: number) => ({
  refused: {
    code: 'account_selection_refused',
    routing_code: 'account_selection_unavailable',
    ...(retryAfterSecs !== undefined && { retry_after_secs: retryAfterSecs }),
  },
})

test('only an ask from a run without an account asks routing to wait for a selection', async () => {
  const requests: Record<string, unknown>[] = []
  globals[key] = () => ({
    accountFor: async (request: Record<string, unknown>) => {
      requests.push(request)
      return capacitySelection
    },
  })
  const { clock } = fakeClock()
  const relay = createRoutingRelay(undefined, clock)
  const options = { capacityWait: { maxInRequestMs: 240_000 } } as const
  await relay.accountFor('session', 'model', [capacityAccount], {
    ...options,
    waitsForSelection: true,
  })
  await relay.accountFor('session', 'model', [capacityAccount], options)
  // A continue ask always comes from a run that holds an account, even if a
  // caller passes the flag through a wider options object.
  await relay.continueAfterLimit(
    'session',
    'model',
    [capacityAccount],
    { ...capacityAccount, limitWindow: 'five_hour' },
    { ...options, waitsForSelection: true } as typeof options,
  )
  expect(requests.map((request) => request.waits_for_selection)).toEqual([
    true,
    undefined,
    undefined,
  ])
  expect(requests[2]?.mode).toBe('continue')
})

test('a selection refusal is asked again after its retry time, and later silence never falls back to a local choice', async () => {
  const requests: Record<string, unknown>[] = []
  const notices: string[] = []
  const answers: unknown[] = [
    selectionUnavailable(7),
    selectionUnavailable(120),
    null,
    capacitySelection,
  ]
  globals[key] = () => ({
    accountFor: async (request: Record<string, unknown>) => {
      requests.push(request)
      return answers.shift()
    },
  })
  const { clock, sleeps } = fakeClock()
  const relay = createRoutingRelay(undefined, clock)
  expect(
    await relay.accountFor('session', 'model', [capacityAccount], {
      capacityWait: 'wait',
      maxNoAnswerWaitMs: 240_000,
      waitsForSelection: true,
      onCapacityWait: (reason) => {
        notices.push(reason ?? 'capacity')
        return () => {
          notices.push('clear')
        }
      },
    }),
  ).toMatchObject(capacitySelection)
  // 120 seconds is clamped to routing's 30-second maximum; silence after a
  // refusal is asked again after one second.
  expect(sleeps).toEqual([7_000, 30_000, 1_000])
  expect(requests).toHaveLength(4)
  expect(requests).toEqual(Array(requests.length).fill(requests[0]))
  expect(relay.admitted('session', capacityAccount)).toBe(true)
  expect(notices).toEqual(['selection', 'clear'])
})

test('the caller bound ends a selection wait with the shared message and no capacity reset', async () => {
  let asks = 0
  globals[key] = () => ({
    accountFor: async () => {
      asks++
      return selectionUnavailable(30)
    },
  })
  const { clock, sleeps } = fakeClock()
  const start = clock.now()
  const error = await createRoutingRelay(undefined, clock)
    .accountFor('session', 'model', [capacityAccount], {
      capacityWait: { maxInRequestMs: 240_000, stopWithinBudget: true },
      waitsForSelection: true,
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    )
  expect(error).toBeInstanceOf(RoutingRefusalError)
  expect(error).toMatchObject({
    message: routingAccessor.SELECTION_WAIT_ENDED_MESSAGE,
    code: 'account_selection_refused',
    reason: 'selection_wait_ended',
    status: 403,
    resetsAtMs: undefined,
    retryAfterSecs: undefined,
  })
  // The last 30-second wait would leave no room to ask before the bound.
  expect(sleeps).toEqual(Array(7).fill(30_000))
  expect(asks).toBe(8)
  expect(clock.now() - start).toBe(210_000)
  const body = (await (error as RoutingRefusalError).response().json()) as {
    error: { message: string }
  }
  expect(body.error.message).toBe(routingAccessor.SELECTION_WAIT_ENDED_MESSAGE)
})

test('a selection choice at its exact deadline is not admitted', async () => {
  const { clock } = fakeClock()
  const budget = 10_000
  const deadline = clock.now() + budget
  let asks = 0
  globals[key] = () => ({
    accountFor: async () => {
      if (++asks === 1) return selectionUnavailable(1)
      clock.advance(deadline - clock.now())
      return capacitySelection
    },
  })
  const relay = createRoutingRelay(undefined, clock)
  const result = await relay
    .accountFor('session', 'model', [capacityAccount], {
      capacityWait: { maxInRequestMs: budget },
      waitsForSelection: true,
    })
    .catch((error: unknown) => error)
  expect(asks).toBe(2)
  expect(clock.now()).toBe(deadline)
  expect(relay.admitted('session', capacityAccount)).toBe(false)
  expect(result).toMatchObject({ reason: 'selection_wait_ended', status: 403 })
})

test('a selection refresh must leave enough time for a new ask', async () => {
  const { clock } = fakeClock()
  let asks = 0
  globals[key] = () => ({
    accountFor: async () =>
      ++asks === 1 ? selectionUnavailable(1) : capacitySelection,
  })
  const relay = createRoutingRelay(undefined, {
    now: clock.now,
    sleep: (ms, signal) => {
      if (!signal) return clock.sleep(ms)
      signal.throwIfAborted()
      return new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        })
      })
    },
  })
  const candidates = [capacityAccount]
  const result = await relay
    .accountFor('session', 'model', candidates, {
      capacityWait: { maxInRequestMs: 10_000 },
      waitsForSelection: true,
      refreshSelectionOffer: async () => {
        clock.advance(8_999)
        return { candidates }
      },
    })
    .catch((error: unknown) => error)
  expect(asks).toBe(1)
  expect(result).toMatchObject({ reason: 'selection_wait_ended', status: 403 })
})

test('a main step keeps its marker when a selection re-ask changes the warm hint', async () => {
  const requests: Record<string, unknown>[] = []
  const { clock } = fakeClock()
  globals[key] = () => ({
    accountFor: async (request: Record<string, unknown>) => {
      requests.push(request)
      if (requests.length === 1) return selectionUnavailable(1)
      if (requests.length === 2) return null
      return capacitySelection
    },
  })
  const candidates = [capacityAccount]
  const options = {
    capacityWait: 'wait',
    step: 'main',
    waitsForSelection: true,
    requestId: 'original-ask',
    refreshSelectionOffer: async () => ({
      candidates,
      warmCredentialId: capacityAccount.credentialId,
    }),
  } as const
  await expect(
    createRoutingRelay(undefined, clock).accountFor(
      'session',
      'model',
      candidates,
      options,
    ),
  ).resolves.toMatchObject(capacitySelection)
  expect(requests[0]).toMatchObject({
    request_id: 'original-ask',
    step: 'main',
  })
  expect(requests[0]).not.toHaveProperty('warm_credential')
  expect(requests[1]).toMatchObject({
    request_id: expect.any(String),
    step: 'main',
    warm_credential: capacityAccount.credentialId,
  })
  expect(requests[1]?.request_id).not.toBe('original-ask')
  expect(requests[2]).toEqual(requests[1])
})

test.each(['abort', 'deadline', 'unbounded abort'] as const)(
  'a stalled selection offer refresh ends at %s without asking again',
  async (stop) => {
    let asks = 0
    globals[key] = () => ({
      accountFor: async () => {
        asks++
        return selectionUnavailable(1)
      },
    })
    const entered = Promise.withResolvers<void>()
    const offer = { candidates: [capacityAccount] }
    const releaseOffer = Promise.withResolvers<typeof offer>()
    const releaseDeadline = Promise.withResolvers<void>()
    const deadlineArmed = Promise.withResolvers<number>()
    const deadlineSleeps: Promise<void>[] = []
    const controller = new AbortController()
    const { clock } = fakeClock()
    const relay = createRoutingRelay(undefined, {
      now: clock.now,
      sleep: (ms, signal) => {
        if (ms === 1_000) return clock.sleep(ms)
        deadlineArmed.resolve(ms)
        const sleep = releaseDeadline.promise.then(() => {
          if (!signal?.aborted) clock.advance(ms)
        })
        deadlineSleeps.push(sleep)
        return sleep
      },
    })
    let cleared = false
    const result = Promise.resolve(
      relay.accountFor('session', 'model', [capacityAccount], {
        capacityWait:
          stop === 'unbounded abort' ? 'wait' : { maxInRequestMs: 240_000 },
        waitsForSelection: true,
        signal: controller.signal,
        onCapacityWait: () => () => {
          cleared = true
        },
        refreshSelectionOffer: () => {
          entered.resolve()
          return releaseOffer.promise
        },
      }),
    )
    const early = result.then(
      () => 'settled',
      () => 'settled',
    )
    let tearingDown = false
    drainStalledRefresh = async () => {
      tearingDown = true
      controller.abort()
      releaseOffer.resolve(offer)
      releaseDeadline.resolve()
      await Promise.allSettled([result, releaseOffer.promise])
      await Promise.all(deadlineSleeps)
    }

    expect(
      await Promise.race([entered.promise.then(() => 'refreshing'), early]),
    ).toBe('refreshing')
    if (stop === 'deadline') {
      expect(await Promise.race([deadlineArmed.promise, early])).toBe(239_000)
      releaseDeadline.resolve()
      await Promise.all(deadlineSleeps)
    } else controller.abort()

    // The route must settle even if the offer stays blocked until teardown.
    await early
    if (tearingDown) return
    await expect(result).rejects.toThrow()
    await expect(result).rejects.toMatchObject(
      stop === 'deadline'
        ? { status: 403, reason: 'selection_wait_ended' }
        : { name: 'AbortError' },
    )
    expect(asks).toBe(1)
    expect(cleared).toBe(true)
  },
)

test('a selection offer refresh uses the earlier no-answer deadline', async () => {
  let asks = 0
  globals[key] = () => ({
    accountFor: async () => (++asks === 1 ? selectionUnavailable(1) : null),
  })
  const { clock } = fakeClock()
  const controller = new AbortController()
  const offer = { candidates: [capacityAccount] }
  const pending = Promise.withResolvers<typeof offer>()
  const deadline = Promise.withResolvers<void>()
  const deadlineSleeps: Promise<void>[] = []
  const armed = Promise.withResolvers<number>()
  let reads = 0
  const relay = createRoutingRelay(undefined, {
    now: clock.now,
    sleep: (ms, signal) => {
      if (ms === 1_000) return clock.sleep(ms)
      if (reads === 2) armed.resolve(ms)
      const sleep = deadline.promise.then(() => {
        if (!signal?.aborted) clock.advance(ms)
      })
      deadlineSleeps.push(sleep)
      return sleep
    },
  })
  const result = Promise.resolve(
    relay.accountFor('session', 'model', [capacityAccount], {
      capacityWait: { maxInRequestMs: 40_000 },
      maxNoAnswerWaitMs: 10_000,
      waitsForSelection: true,
      signal: controller.signal,
      refreshSelectionOffer: () =>
        ++reads === 1 ? Promise.resolve(offer) : pending.promise,
    }),
  )
  const early = result.then(
    () => 'settled',
    () => 'settled',
  )
  let tearingDown = false
  drainStalledRefresh = async () => {
    tearingDown = true
    controller.abort()
    pending.resolve(offer)
    deadline.resolve()
    await Promise.allSettled([result, pending.promise])
    await Promise.all(deadlineSleeps)
  }

  expect(await Promise.race([armed.promise, early])).toBe(9_000)
  deadline.resolve()
  await Promise.all(deadlineSleeps)
  // Only release the offer in teardown, so it cannot make the route settle.
  await early
  if (tearingDown) return
  await expect(result).rejects.toThrow()
  await expect(result).rejects.toMatchObject({
    reason: 'no_answer',
  })
  expect(asks).toBe(2)
})

test('a completed selection offer refresh cancels its deadline timer', async () => {
  let asks = 0
  globals[key] = () => ({
    accountFor: async () =>
      ++asks === 1 ? selectionUnavailable(1) : capacitySelection,
  })
  const { clock } = fakeClock()
  const controller = new AbortController()
  const deadline = Promise.withResolvers<void>()
  let timerSignal: AbortSignal | undefined
  const relay = createRoutingRelay(undefined, {
    now: clock.now,
    sleep: (ms, signal) => {
      if (ms === 1_000) return clock.sleep(ms)
      timerSignal = signal
      return deadline.promise
    },
  })
  const result = Promise.resolve(
    relay.accountFor('session', 'model', [capacityAccount], {
      capacityWait: { maxInRequestMs: 40_000 },
      waitsForSelection: true,
      signal: controller.signal,
      refreshSelectionOffer: async () => ({ candidates: [capacityAccount] }),
    }),
  )
  try {
    await expect(result).resolves.toMatchObject(capacitySelection)
    expect(timerSignal?.aborted).toBe(true)
  } finally {
    controller.abort()
    deadline.resolve()
    await Promise.allSettled([result, deadline.promise])
  }
})

test('a final refusal that needs a new sign-in carries the shared sign-in message', async () => {
  globals[key] = () => ({
    accountFor: async () => ({
      refused: {
        code: 'account_selection_final',
        routing_code: 'auth_required',
      },
    }),
  })
  await expect(
    createRoutingRelay().accountFor('session', 'model', [capacityAccount], {
      capacityWait: 'wait',
      waitsForSelection: true,
    }),
  ).rejects.toMatchObject({
    code: 'account_selection_final',
    routingCode: 'auth_required',
    status: 403,
    message: routingAccessor.SIGN_IN_REQUIRED_MESSAGE,
  })
})

const capacityAccount = {
  accountIdentity: 'account',
  credentialId: 'credential',
}
const capacitySelection = { account_id: 'account', credential_id: 'credential' }

function capacityRefusal(resetsAtMs: number) {
  return { refused: { code: 'concurrency_full', resets_at_ms: resetsAtMs } }
}

test('capacity wait re-asks the same question and takes the selection without a wait report', async () => {
  const requests: unknown[] = []
  const reports: unknown[] = []
  const notices: string[] = []
  globals[key] = () => ({
    accountFor: async (request: unknown, options: unknown) => {
      expect(options).toEqual({ deadlineMs: 2_000 })
      requests.push(request)
      return requests.length === 1
        ? capacityRefusal(Date.now() + 5)
        : capacitySelection
    },
    report: (report: unknown) => reports.push(report),
  })
  const relay = createRoutingRelay()
  expect(
    await relay.accountFor('session', 'model', [capacityAccount], {
      capacityWait: 'wait',
      requestId: 'side-request',
      warmCredentialId: 'credential',
      onCapacityWait: () => {
        notices.push('started')
        return () => notices.push('ended')
      },
    }),
  ).toMatchObject(capacitySelection)
  expect(requests).toHaveLength(2)
  expect(JSON.stringify(requests[0])).toBe(
    JSON.stringify({
      provider: 'anthropic',
      modelId: 'model',
      request_id: 'side-request',
      refusals: true,
      waits_for_capacity: true,
      warm_credential: 'credential',
      candidates: {
        view_digest:
          'c7eaf74ae1601bfb35b7b99d470a66b6f28037161cf31d53da2cab10aabeb9aa',
        accounts: [{ account_id: 'account', credential_id: 'credential' }],
      },
    }),
  )
  expect(requests[1]).toEqual(requests[0])
  expect(relay.admitted('session', capacityAccount)).toBe(true)
  expect(notices).toEqual(['started', 'ended'])
  expect(reports).toEqual([])
})

test('abort during a capacity wait ends it without another ask', async () => {
  const controller = new AbortController()
  let asks = 0
  globals[key] = () => ({
    accountFor: async () => {
      asks++
      return capacityRefusal(Date.now() + 60_000)
    },
  })
  await expect(
    createRoutingRelay().accountFor('session', 'model', [capacityAccount], {
      capacityWait: 'wait',
      signal: controller.signal,
      onCapacityWait: () => {
        const timer = setTimeout(() => controller.abort(), 0)
        return () => clearTimeout(timer)
      },
    }),
  ).rejects.toMatchObject({ name: 'AbortError' })
  expect(asks).toBe(1)
})

test('capacity wait beyond the in-request budget returns the refusal with its reset', async () => {
  const now = 1_800_000_000_000
  const resetsAtMs = now + 300_000
  const clock = spyOn(Date, 'now').mockReturnValue(now)
  let asks = 0
  globals[key] = () => ({
    accountFor: async () => {
      asks++
      return capacityRefusal(resetsAtMs)
    },
  })
  try {
    await expect(
      createRoutingRelay().accountFor('session', 'model', [capacityAccount], {
        capacityWait: { maxInRequestMs: 240_000 },
      }),
    ).rejects.toMatchObject({
      code: 'concurrency_full',
      resetsAtMs,
      status: 429,
    })
    expect(asks).toBe(1)
  } finally {
    clock.mockRestore()
  }
})

const capacityWaitCases: [
  string,
  {
    budgetMs: number
    capacitySleeps?: number[]
    noAnswerSleeps: number[]
    stopWithinBudget?: boolean
    overshootMs?: number
    expectedSleeps: number[]
    expectedReasks?: number
    expectedResetDelayMs?: number
  },
][] = [
  [
    'the next retry leaves no ask window',
    {
      budgetMs: 6_000,
      noAnswerSleeps: [1_000, 1_000, 1_000],
      expectedSleeps: [1_000, 1_000, 1_000],
    },
  ],
  [
    'the budget ends during a no-answer sleep',
    {
      budgetMs: 6_000,
      noAnswerSleeps: [1_000],
      overshootMs: 4_000,
      expectedSleeps: [1_000, 1_000],
    },
  ],
  [
    'a late wake leaves no ask window before the deadline',
    {
      budgetMs: 6_000,
      noAnswerSleeps: [1_000],
      overshootMs: 2_000,
      expectedSleeps: [1_000, 1_000],
    },
  ],
  [
    'a no-answer sleep would cross the hard deadline without an ask window check',
    {
      budgetMs: 2_400,
      noAnswerSleeps: [1_500],
      stopWithinBudget: false,
      expectedSleeps: [1_000],
    },
  ],
  [
    'a second capacity refusal gives a later reset',
    {
      budgetMs: 6_000,
      capacitySleeps: [1_000, 2_000],
      noAnswerSleeps: [1_000],
      expectedSleeps: [1_000, 2_000],
      expectedResetDelayMs: 3_000,
    },
  ],
  [
    'the next answer arrives at the budget deadline',
    {
      budgetMs: 5_500,
      noAnswerSleeps: [1_000, 1_000],
      expectedSleeps: [1_000, 1_000, 1_000],
      expectedReasks: 1,
    },
  ],
]

test.each(capacityWaitCases)(
  'capacity wait retains the router reset when %s',
  async (_name, {
    budgetMs,
    capacitySleeps = [1_000],
    noAnswerSleeps,
    stopWithinBudget = true,
    overshootMs = 0,
    expectedSleeps,
    expectedReasks = 0,
    expectedResetDelayMs = 1_000,
  }) => {
    let now = 1_800_000_000_000
    const resetsAtMs = now + expectedResetDelayMs
    let reasks = 0
    const controller = new AbortController()
    const sleeps: number[] = []
    const notices: string[] = []
    const relay = createRoutingRelay(undefined, {
      now: () => now,
      sleep: async (ms, signal) => {
        expect(signal).toBe(controller.signal)
        sleeps.push(ms)
        now +=
          ms + (sleeps.length === capacitySleeps.length + 1 ? overshootMs : 0)
      },
    })
    const ask = spyOn(routingAccessor, 'askRoutingUntilCapacity')
    ask.mockImplementation(async (_input, { sleep, signal }) => {
      if (!sleep) throw new Error('expected a capacity sleep callback')
      const sleepWithReason: (
        ms: number,
        signal: AbortSignal | undefined,
        details: { reason: 'capacity' | 'no_answer' },
      ) => Promise<void> = sleep
      for (const ms of capacitySleeps)
        await sleepWithReason(ms, signal, { reason: 'capacity' })
      for (const ms of noAnswerSleeps)
        await sleepWithReason(ms, signal, { reason: 'no_answer' })
      reasks++
      if (!stopWithinBudget)
        return { refused: { code: 'concurrency_full', resetsAtMs } }
      now += 2_500
      return { refused: { code: 'account_selection_final' } }
    })
    try {
      await expect(
        relay.accountFor('session', 'model', [capacityAccount], {
          capacityWait: {
            maxInRequestMs: budgetMs,
            ...(stopWithinBudget ? { stopWithinBudget: true as const } : {}),
          },
          signal: controller.signal,
          onCapacityWait: () => {
            notices.push('started')
            return () => notices.push('ended')
          },
        }),
      ).rejects.toMatchObject({ code: 'concurrency_full', resetsAtMs })
      expect(sleeps).toEqual(expectedSleeps)
      expect(reasks).toBe(expectedReasks)
      expect(notices).toEqual(['started', 'ended'])
      expect(relay.admitted('session', capacityAccount)).toBe(false)
    } finally {
      ask.mockRestore()
    }
  },
)

test.each([
  [
    'the request budget ends without a capacity answer',
    {
      budgetMs: 1_500,
      silenceBudgetMs: undefined,
      capacityMs: undefined,
      expected: { reason: undefined, sleeps: [1_000] },
    },
  ],
  [
    'the silence budget ends after a capacity answer',
    {
      budgetMs: 6_000,
      silenceBudgetMs: 3_000,
      capacityMs: 1_000,
      expected: { reason: 'no_answer', sleeps: [1_000, 3_000] },
    },
  ],
] as const)(
  'routing silence reports only a real capacity reset when %s',
  async (_name, { budgetMs, silenceBudgetMs, capacityMs, expected }) => {
    const { clock, sleeps } = fakeClock()
    const start = clock.now()
    const relay = createRoutingRelay(undefined, clock)
    const controller = new AbortController()
    const ask = spyOn(routingAccessor, 'askRoutingUntilCapacity')
    ask.mockImplementation(async (_input, { sleep, signal }) => {
      if (sleep) {
        if (capacityMs !== undefined)
          await sleep(capacityMs, signal, { reason: 'capacity' })
        await sleep(1_000, signal, { reason: 'no_answer' })
        await sleep(1_000, signal, { reason: 'no_answer' })
      }
      return { refused: { code: 'account_selection_final' } }
    })
    try {
      const result = relay.accountFor('session', 'model', [capacityAccount], {
        capacityWait: { maxInRequestMs: budgetMs },
        ...(silenceBudgetMs === undefined
          ? {}
          : { maxNoAnswerWaitMs: silenceBudgetMs }),
        signal: controller.signal,
      })
      await expect(result).rejects.toThrow(RoutingRefusalError)
      await expect(result).rejects.toMatchObject({
        code: 'concurrency_full',
        reason: expected.reason,
        resetsAtMs: capacityMs === undefined ? undefined : start + capacityMs,
      })
      expect(sleeps).toEqual([...expected.sleeps])
    } finally {
      controller.abort()
      ask.mockRestore()
    }
  },
)

test.each(['timeout', 'outage'])(
  'routing %s falls back to local choice without a capacity wait',
  async (failure) => {
    globals[key] = () => ({
      accountFor: async () => {
        if (failure === 'outage') throw new Error('routing is unavailable')
        return new Promise(() => {})
      },
    })
    await expect(
      createRoutingRelay().accountFor('session', 'model', [capacityAccount], {
        capacityWait: 'wait',
        onCapacityWait: () => {
          throw new Error('expected local fallback without a wait')
        },
      }),
    ).resolves.toBeUndefined()
  },
)

test('routing refusal reset time is rounded up and final selection has no retry hint', () => {
  expect(
    new RoutingRefusalError(
      { code: 'account_selection_refused', resetsAtMs: 4501 },
      1000,
    )
      .response()
      .headers.get('retry-after'),
  ).toBe('4')
  expect(
    new RoutingRefusalError({
      code: 'account_selection_final',
      retryAfterSecs: 5,
    })
      .response()
      .headers.get('retry-after'),
  ).toBeNull()
})

test('rejected routing admission sends no served or exhausted report', async () => {
  const reports: unknown[] = []
  globals[key] = () => ({
    accountFor: async () => ({
      account_id: 'account',
      credential_id: 'credential',
    }),
    report: (report: unknown) => reports.push(report),
  })
  const relay = createRoutingRelay()
  const account = { accountIdentity: 'account', credentialId: 'credential' }
  await relay.accountFor('session', 'model', [account], {
    capacityWait: 'wait',
  })
  expect(relay.admitted('session', account)).toBe(true)
  relay.override('session', 'credential unavailable')
  expect(relay.admitted('session', account)).toBe(false)
  relay.report('session', { accountIdentity: 'other' }, new Headers(), 200)
  relay.report(
    'session',
    account,
    new Headers({ 'anthropic-ratelimit-unified-5h-status': 'rejected' }),
    429,
  )
  await Promise.resolve()
  expect(reports).toEqual([])
})

test('host retry cap bounds routing refusals and hosted holds to fifteen minutes', async () => {
  for (const refusal of [
    { code: 'account_limit_exhausted' as const, retryAfterSecs: 93_151 },
    {
      code: 'account_limit_exhausted' as const,
      resetsAtMs: Date.now() + 26 * 3_600_000,
    },
  ]) {
    const error = new RoutingRefusalError(refusal)
    expect(error.retryAfterSecs).toBe(900)
    expect(error.response().headers.get('retry-after')).toBe('900')
  }
  globals[key] = () => ({
    accountFor: async () => ({
      account_id: 'account',
      credential_id: 'credential',
      hold: { retry_after_ms: 93_151_000 },
    }),
  })
  expect(
    await createRoutingRelay().accountFor(
      'session',
      'model',
      [{ accountIdentity: 'account', credentialId: 'credential' }],
      { capacityWait: 'wait' },
    ),
  ).toMatchObject({ hold: { retry_after_ms: 900_000 } })
})

type WireLogin = { account_id: string; credential_id: string }
type WireAsk = {
  mode?: 'continue'
  step?: 'main'
  request_id?: string
  warm_credential?: string
  candidates?: { accounts: WireLogin[] }
  exhausted?: { account: string; credential_id: string }
}
type ScriptedAnswer =
  | 'failed-without-hold'
  | 'outside-candidates'
  | 'no-answer'
  | { hold: WireLogin; retryAfterMs: number }
  | { refused: string; resetsAtMs?: number }

/**
 * A routing double that answers as a once-per-run router does. It keeps one
 * run login per session: an ordinary ask reuses it while it is offered, and a
 * `continue` ask moves the run to the first other offered login. A test can
 * script the next answer, and every ask and report lands in one ordered log.
 */
function installFakeRouting(clock?: { advance: (ms: number) => void }) {
  const log: Array<
    | {
        ask: {
          mode: 'continue' | 'ordinary'
          step?: 'main'
          requestId?: string
          candidates: WireLogin[]
          warmCredentialId?: string
          exhausted?: unknown
        }
      }
    | { report: Record<string, unknown> }
  > = []
  const runLogins = new Map<string, WireLogin>()
  const script: ScriptedAnswer[] = []
  const same = (a: WireLogin, b: { account: string; credential_id: string }) =>
    a.account_id === b.account && a.credential_id === b.credential_id
  globals[key] = (sessionId: string) => ({
    accountFor: async (
      request: WireAsk,
      options: { deadlineMs: number; signal?: AbortSignal },
    ) => {
      const candidates = request.candidates?.accounts ?? []
      log.push({
        ask: {
          mode: request.mode ?? 'ordinary',
          ...(request.step !== undefined && { step: request.step }),
          requestId: request.request_id,
          candidates,
          warmCredentialId: request.warm_credential,
          exhausted: request.exhausted,
        },
      })
      const scripted = script.shift()
      if (scripted === 'no-answer') {
        // Routing stays silent until the ask's deadline passes.
        clock?.advance(options.deadlineMs)
        return null
      }
      if (scripted === 'outside-candidates')
        return { account_id: 'unoffered', credential_id: 'unoffered' }
      if (scripted === 'failed-without-hold' && request.exhausted)
        return {
          account_id: request.exhausted.account,
          credential_id: request.exhausted.credential_id,
        }
      if (typeof scripted === 'object' && 'refused' in scripted)
        return {
          refused: {
            code: scripted.refused,
            ...(scripted.resetsAtMs !== undefined && {
              resets_at_ms: scripted.resetsAtMs,
            }),
          },
        }
      if (typeof scripted === 'object')
        return {
          ...scripted.hold,
          hold: { retry_after_ms: scripted.retryAfterMs },
        }
      const run = runLogins.get(sessionId)
      const exhausted = request.exhausted
      const answer = exhausted
        ? (candidates.find((login) => !same(login, exhausted)) ??
          candidates.find((login) => same(login, exhausted)))
        : run &&
            candidates.some(
              (login) =>
                login.account_id === run.account_id &&
                login.credential_id === run.credential_id,
            )
          ? run
          : candidates[0]
      if (!answer) return null
      runLogins.set(sessionId, answer)
      return answer
    },
    report: (report: Record<string, unknown>) => log.push({ report }),
  })
  return {
    log,
    script,
    asks: () => log.flatMap((entry) => ('ask' in entry ? [entry.ask] : [])),
    reports: () =>
      log.flatMap((entry) => ('report' in entry ? [entry.report] : [])),
  }
}

function fakeClock(start = 1_800_000_000_000) {
  let now = start
  const sleeps: number[] = []
  const clock: RoutingWaitClock & { advance: (ms: number) => void } = {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms)
      now += ms
    },
    advance: (ms) => {
      now += ms
    },
  }
  return { clock, sleeps }
}

const failedLogin = { accountIdentity: 'failed', credentialId: 'failed-cred' }
const otherLogin = { accountIdentity: 'other', credentialId: 'other-cred' }
const failedWire = { account_id: 'failed', credential_id: 'failed-cred' }
const otherWire = { account_id: 'other', credential_id: 'other-cred' }
const sevenDayExhausted = {
  ...failedLogin,
  limitWindow: 'seven_day' as const,
  pool: 'fable',
  resetsAtMs: 1_800_000_600_000,
  retryAfterS: 30,
}
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('continue after a limit offers the failed login and names its exhausted window with a fresh request id each time', async () => {
  const { clock } = fakeClock()
  const routing = installFakeRouting(clock)
  const relay = createRoutingRelay(undefined, clock)
  const candidates = [failedLogin, otherLogin]
  const options = {
    capacityWait: { maxInRequestMs: 0 },
    warmCredentialId: 'other-cred',
  } as const
  expect(
    await relay.continueAfterLimit(
      'session',
      'claude-fable-5',
      candidates,
      sevenDayExhausted,
      { ...options, step: 'main' },
    ),
  ).toMatchObject(otherWire)
  await relay.continueAfterLimit(
    'session',
    'claude-fable-5',
    candidates,
    { ...failedLogin, limitWindow: 'five_hour', observedAtMs: 1_700_000_000 },
    options,
  )
  const asks = routing.asks()
  expect(asks).toEqual([
    {
      mode: 'continue',
      step: 'main',
      requestId: expect.stringMatching(UUID),
      candidates: [failedWire, otherWire],
      warmCredentialId: 'other-cred',
      exhausted: {
        account: 'failed',
        credential_id: 'failed-cred',
        limit_window: 'seven_day',
        observed_at_ms: 1_800_000_000_000,
        pool: 'fable',
        resets_at_ms: 1_800_000_600_000,
        retry_after_s: 30,
      },
    },
    {
      mode: 'continue',
      requestId: expect.stringMatching(UUID),
      candidates: [failedWire, otherWire],
      warmCredentialId: 'other-cred',
      exhausted: {
        account: 'failed',
        credential_id: 'failed-cred',
        limit_window: 'five_hour',
        observed_at_ms: 1_700_000_000,
      },
    },
  ])
  expect(asks[0]?.requestId).not.toBe(asks[1]?.requestId)
})

test('a choice names the question that was answered, also after the offer changed during a wait', async () => {
  const { clock } = fakeClock()
  const asks: Array<Record<string, unknown>> = []
  globals[key] = () => ({
    accountFor: async (ask: Record<string, unknown>) => {
      asks.push(ask)
      return asks.length === 2
        ? {
            refused: {
              code: 'account_selection_refused',
              routing_code: 'account_selection_unavailable',
              retry_after_secs: 1,
            },
          }
        : otherWire
    },
  })
  const relay = createRoutingRelay(undefined, clock)
  const capacityWait = 'wait' as const
  const direct = await relay.accountFor('session', 'model', [otherLogin], {
    requestId: 'direct-question',
    capacityWait,
  })
  const changed = await relay.accountFor('session', 'model', [failedLogin], {
    requestId: 'replaced-question',
    capacityWait,
    waitsForSelection: true,
    refreshSelectionOffer: async () => ({ candidates: [otherLogin] }),
  })
  const unnamed = await relay.accountFor('session', 'model', [otherLogin], {
    capacityWait,
  })
  expect(asks.map((ask) => ask.request_id)).toEqual([
    'direct-question',
    'replaced-question',
    expect.stringMatching(UUID),
    expect.stringMatching(UUID),
  ])
  // Each earlier choice keeps its own id: a later ask in the session does not
  // change what the first request reports.
  expect([direct, changed, unnamed].map((choice) => choice?.question)).toEqual([
    { requestId: 'direct-question', modelId: 'model' },
    { requestId: String(asks[2]?.request_id), modelId: 'model' },
    { requestId: String(asks[3]?.request_id), modelId: 'model' },
  ])
})

test('a continue question names the question and times of the failed send, and its choice names the new question', async () => {
  const { clock } = fakeClock()
  const asks: Array<Record<string, unknown>> = []
  globals[key] = () => ({
    accountFor: async (ask: Record<string, unknown>) => {
      asks.push(ask)
      return otherWire
    },
  })
  const choice = await createRoutingRelay(undefined, clock).continueAfterLimit(
    'session',
    'model',
    [failedLogin, otherLogin],
    {
      ...sevenDayExhausted,
      after: 'failed-question',
      startedAtMs: 1_800_000_060_000.4,
      observedAtMs: 1_800_000_061_000.6,
    },
    { capacityWait: { maxInRequestMs: 0 } },
  )
  expect(asks).toHaveLength(1)
  expect(asks[0]).toMatchObject({
    mode: 'continue',
    after: 'failed-question',
    exhausted: {
      started_at_ms: 1_800_000_060_000,
      observed_at_ms: 1_800_000_061_000,
    },
  })
  expect(asks[0]?.request_id).not.toBe('failed-question')
  expect(choice?.question).toEqual({
    requestId: String(asks[0]?.request_id),
    modelId: 'model',
  })
})

test('reports carry the question and the times of their own send', async () => {
  const reports: Array<Record<string, unknown>> = []
  globals[key] = () => ({
    report: (report: Record<string, unknown>) => reports.push(report),
  })
  const relay = createRoutingRelay()
  const question = { requestId: 'question', modelId: 'claude-fable-5' }
  const report = (
    status: number,
    sentModel: string,
    from: typeof question | undefined,
  ) =>
    relay.report(
      'session',
      failedLogin,
      new Headers({ 'anthropic-ratelimit-unified-5h-status': 'rejected' }),
      status,
      sentModel,
      undefined,
      undefined,
      {
        ...routingSend(from, sentModel, 1_800_000_000_000.5),
        observedAtMs: 1_800_000_001_000.5,
      },
    )
  report(200, 'claude-fable-5', question)
  report(429, 'claude-fable-5', question)
  // The refusal fallback of the same request, then a login chosen locally.
  report(200, 'claude-opus-4-8', question)
  report(200, 'claude-fable-5', undefined)
  await Bun.sleep(0)
  expect(reports).toEqual([
    {
      ...failedWire,
      outcome: 'served',
      headers: expect.anything(),
      request_id: 'question',
      started_at_ms: 1_800_000_000_000,
    },
    {
      ...failedWire,
      outcome: 'exhausted',
      window: '5h',
      request_id: 'question',
      started_at_ms: 1_800_000_000_000,
      observed_at_ms: 1_800_000_001_000,
    },
    ...Array(2).fill({
      ...failedWire,
      outcome: 'served',
      headers: expect.anything(),
      started_at_ms: 1_800_000_000_000,
    }),
  ])
})

test('continue after a limit includes an explicit zero retry-after', async () => {
  const { clock } = fakeClock()
  const routing = installFakeRouting(clock)
  const result = await createRoutingRelay(undefined, clock).continueAfterLimit(
    'session',
    'model',
    [failedLogin, otherLogin],
    { ...sevenDayExhausted, retryAfterS: 0 },
    { capacityWait: { maxInRequestMs: 0 } },
  )
  expect(result).toMatchObject(otherWire)
  expect(routing.asks()).toHaveLength(1)
  expect(routing.asks()[0]?.exhausted).toMatchObject({ retry_after_s: 0 })
})

test('continue after a limit clears the earlier admission and report silence on entry', async () => {
  const { clock } = fakeClock()
  const routing = installFakeRouting(clock)
  const relay = createRoutingRelay(undefined, clock)
  const options = { capacityWait: { maxInRequestMs: 0 } } as const
  await relay.accountFor('session', 'model', [failedLogin], options)
  expect(relay.admitted('session', failedLogin)).toBe(true)
  routing.script.push({ refused: 'account_limit_exhausted' })
  await expect(
    relay.continueAfterLimit(
      'session',
      'model',
      [failedLogin, otherLogin],
      sevenDayExhausted,
      options,
    ),
  ).rejects.toBeInstanceOf(RoutingRefusalError)
  expect(relay.admitted('session', failedLogin)).toBe(false)

  await relay.accountFor('session', 'model', [failedLogin], options)
  relay.override('session', 'local check rejected the answer')
  expect(relay.shouldReport('session')).toBe(false)
  expect(
    await relay.continueAfterLimit(
      'session',
      'model',
      [failedLogin, otherLogin],
      sevenDayExhausted,
      options,
    ),
  ).toMatchObject(otherWire)
  expect(relay.shouldReport('session')).toBe(true)
  expect(relay.admitted('session', otherLogin)).toBe(true)
  expect(relay.admitted('session', failedLogin)).toBe(false)
})

test('continue after a limit admits an answer, including a hold on the failed login', async () => {
  const { clock } = fakeClock()
  const routing = installFakeRouting(clock)
  const relay = createRoutingRelay(undefined, clock)
  const ask = () =>
    relay.continueAfterLimit(
      'session',
      'model',
      [failedLogin, otherLogin],
      sevenDayExhausted,
      { capacityWait: { maxInRequestMs: 0 } },
    )
  routing.script.push({ hold: failedWire, retryAfterMs: 4_000 })
  expect(await ask()).toMatchObject({
    ...failedWire,
    hold: { retry_after_ms: 4_000 },
  })
  expect(relay.admitted('session', failedLogin)).toBe(true)
  routing.script.push('failed-without-hold')
  expect(await ask()).toMatchObject(failedWire)
  expect(relay.admitted('session', failedLogin)).toBe(true)
  expect(relay.shouldReport('session')).toBe(true)
})

test('continue after a limit throws a routing refusal', async () => {
  const { clock } = fakeClock()
  const routing = installFakeRouting(clock)
  routing.script.push({ refused: 'account_limit_exhausted' })
  await expect(
    createRoutingRelay(undefined, clock).continueAfterLimit(
      'session',
      'model',
      [failedLogin, otherLogin],
      sevenDayExhausted,
      { capacityWait: { maxInRequestMs: 0 } },
    ),
  ).rejects.toMatchObject({
    name: 'RoutingRefusalError',
    code: 'account_limit_exhausted',
  })
})

test.each(['no-answer', 'outside-candidates'] as const)(
  'continue after a limit with %s uses the local choice and keeps reporting',
  async (scripted) => {
    const { clock } = fakeClock()
    const routing = installFakeRouting(clock)
    const relay = createRoutingRelay(undefined, clock)
    const debug = spyOn(logger, 'debug')
    try {
      await relay.accountFor('session', 'model', [failedLogin], {
        capacityWait: 'wait',
      })
      routing.script.push(scripted)
      expect(
        await relay.continueAfterLimit(
          'session',
          'model',
          [failedLogin, otherLogin],
          sevenDayExhausted,
          { capacityWait: { maxInRequestMs: 0 } },
        ),
      ).toBeUndefined()
      expect(debug).toHaveBeenCalledWith(
        'routing-relay',
        'Using local account choice',
        {
          sessionId: 'session',
          reason: 'no valid answer within routing deadline',
        },
      )
      expect(relay.shouldReport('session')).toBe(true)
      expect(relay.admitted('session', failedLogin)).toBe(false)
      expect(routing.asks()).toHaveLength(2)
    } finally {
      debug.mockRestore()
    }
  },
)

test('continue after a limit rethrows a caller abort without using the local choice', async () => {
  const { clock } = fakeClock()
  const controller = new AbortController()
  let asks = 0
  globals[key] = () => ({
    accountFor: async () => {
      asks++
      // The caller gives up while routing is answering.
      controller.abort()
      return otherWire
    },
  })
  const relay = createRoutingRelay(undefined, clock)
  const debug = spyOn(logger, 'debug')
  try {
    await expect(
      relay.continueAfterLimit(
        'session',
        'model',
        [failedLogin, otherLogin],
        sevenDayExhausted,
        { capacityWait: { maxInRequestMs: 0 }, signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(asks).toBe(1)
    expect(debug).not.toHaveBeenCalledWith(
      'routing-relay',
      'Using local account choice',
      expect.anything(),
    )
    expect(relay.admitted('session', otherLogin)).toBe(false)
  } finally {
    debug.mockRestore()
  }
})

test('continue after a limit with no in-request capacity wait surfaces a concurrency refusal after one ask', async () => {
  const { clock, sleeps } = fakeClock()
  const routing = installFakeRouting(clock)
  const resetsAtMs = 1_800_000_060_000
  routing.script.push(
    { refused: 'concurrency_full', resetsAtMs },
    { refused: 'concurrency_full', resetsAtMs },
  )
  const relay = createRoutingRelay(undefined, clock)
  await expect(
    relay.continueAfterLimit(
      'session',
      'model',
      [failedLogin, otherLogin],
      sevenDayExhausted,
      { capacityWait: { maxInRequestMs: 0 } },
    ),
  ).rejects.toMatchObject({
    name: 'RoutingRefusalError',
    code: 'concurrency_full',
    resetsAtMs,
    status: 429,
  })
  expect(routing.asks()).toHaveLength(1)
  expect(sleeps).toEqual([])
  expect(relay.admitted('session', otherLogin)).toBe(false)
})

const savedReset = (clock: RoutingWaitClock) => ({
  refused: {
    code: 'concurrency_full',
    resets_at_ms: clock.now() + 5_000,
    reason: 'saved_reset',
  },
})

function continueQuestion(
  answers: ((clock: RoutingWaitClock) => unknown)[],
  options: Partial<
    Parameters<ReturnType<typeof createRoutingRelay>['continueAfterLimit']>[4]
  > = {},
) {
  const { clock, sleeps } = fakeClock()
  const asks: Record<string, unknown>[] = []
  const reports: Record<string, unknown>[] = []
  const notices: string[] = []
  globals[key] = () => ({
    accountFor: async (ask: Record<string, unknown>) => {
      asks.push(ask)
      return answers.shift()?.(clock)
    },
    report: (report: Record<string, unknown>) => reports.push(report),
  })
  const relay = createRoutingRelay(undefined, {
    ...clock,
    // The deadline that runs beside an offer refresh is not a pause.
    sleep: (ms, signal) =>
      ms > 10_000 ? new Promise(() => {}) : clock.sleep(ms, signal),
  })
  const answer = relay.continueAfterLimit(
    'session',
    'model',
    [failedLogin, otherLogin],
    sevenDayExhausted,
    {
      capacityWait: { maxInRequestMs: 240_000, stopWithinBudget: true },
      onCapacityWait: (notice) => {
        notices.push(notice ?? 'full')
        return () => notices.push('clear')
      },
      ...options,
    },
  )
  void answer.catch(() => {})
  return { answer, asks, clock, notices, relay, reports, sleeps }
}

test('continue after a limit waits for a saved reset, asks the same question and says so', async () => {
  const f = continueQuestion([
    savedReset,
    savedReset,
    savedReset,
    () => failedWire,
  ])
  const choice = await f.answer
  expect(choice).toMatchObject(failedWire)
  expect(choice?.endedWait).toBe(true)
  expect(f.sleeps).toEqual([5_000, 5_000, 5_000])
  expect(f.asks).toHaveLength(4)
  expect(f.asks).toEqual(Array(4).fill(f.asks[0]))
  expect(f.notices).toEqual(['saved_reset', 'clear'])
  await flushReports()
  expect(f.reports).toEqual([
    {
      kind: 'wait',
      phase: 'start',
      wait_id: expect.any(String),
      reason: 'account_limit',
      next_ms: 1_800_000_005_000,
      message:
        'Every Claude account is at its limit. Waiting up to a minute for a saved reset.',
    },
    expect.objectContaining({ phase: 'end', outcome: 'resumed' }),
  ])
})

test('a wait on a full pool keeps its own notice and sends no wait report', async () => {
  const f = continueQuestion([
    (clock) => capacityRefusal(clock.now() + 5_000),
    savedReset,
    (clock) => capacityRefusal(clock.now() + 5_000),
    () => otherWire,
  ])
  await f.answer
  expect(f.notices).toEqual([
    'full',
    'clear',
    'saved_reset',
    'clear',
    'full',
    'clear',
  ])
  const only = continueQuestion([
    (clock) => capacityRefusal(clock.now() + 5_000),
    () => otherWire,
  ])
  await only.answer
  await flushReports()
  expect(only.reports).toEqual([])
})

test.each([
  {
    outcome: 'a final refusal',
    answers: [
      savedReset,
      () => ({ refused: { code: 'account_limit_exhausted' } }),
    ],
    error: { code: 'account_limit_exhausted' },
  },
  {
    outcome: 'silence until the bound',
    answers: [savedReset],
    error: { code: 'concurrency_full' },
  },
])(
  'a wait after a limit ends with $outcome and no local choice',
  async ({ answers, error }) => {
    const f = continueQuestion([...answers])
    await expect(f.answer).rejects.toMatchObject({
      name: 'RoutingRefusalError',
      ...error,
    })
    expect(f.clock.now()).toBeLessThanOrEqual(1_800_000_240_000)
    // Without an override the session's reports go on: routing is in charge.
    expect(f.relay.shouldReport('session')).toBe(true)
    await flushReports()
    expect(f.reports.at(-1)).toMatchObject({
      phase: 'end',
      outcome: 'abandoned',
    })
  },
)

test('a changed offer during a wait after a limit gets a new question id, an unchanged one keeps it', async () => {
  const joined = { accountIdentity: 'joined', credentialId: 'joined-cred' }
  const offers = [
    [failedLogin, otherLogin],
    [failedLogin, otherLogin, joined],
    [failedLogin, otherLogin, joined],
  ]
  const f = continueQuestion(
    [
      savedReset,
      savedReset,
      // Silence after the new question still means waiting, not a local choice.
      () => undefined,
      () => ({ account_id: 'joined', credential_id: 'joined-cred' }),
    ],
    {
      refreshSelectionOffer: async () => ({ candidates: offers.shift() ?? [] }),
    },
  )
  const choice = await f.answer
  const ids = f.asks.map((ask) => ask.request_id)
  expect(ids[1]).toBe(ids[0])
  expect(ids[2]).not.toBe(ids[0])
  expect(ids[3]).toBe(ids[2])
  expect(f.asks[3]).toMatchObject({
    mode: 'continue',
    exhausted: f.asks[0]?.exhausted,
  })
  expect(choice?.question.requestId).toBe(String(ids[2]))
})

const resetSecs = 1_800_003_600
const exhaustedReports = (reports: Record<string, unknown>[]) =>
  reports.filter((report) => report.outcome === 'exhausted')
const flushReports = () => new Promise((resolve) => setTimeout(resolve, 0))

test('proved limit windows name a Fable weekly header with the pool its exhausted report sends', async () => {
  const routing = installFakeRouting()
  const headers = new Headers({
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-7d_fable-status': 'rejected',
    'anthropic-ratelimit-unified-7d_fable-reset': String(resetSecs),
    'retry-after': '42',
  })
  const proved = provedLimitWindows(headers, undefined, 'claude-fable-5')
  expect(proved).toStrictEqual({
    windows: [
      { window: 'scoped', pool: 'fable', resetsAtMs: resetSecs * 1000 },
    ],
    retryAfterS: 42,
  })
  createRoutingRelay().report(
    'session',
    failedLogin,
    headers,
    429,
    'claude-fable-5',
  )
  await flushReports()
  const reports = exhaustedReports(routing.reports())
  expect(reports).toHaveLength(1)
  expect(reports[0]?.pool).toBe('fable')
  expect(chooseExhaustedWindow(proved, 1_800_000_000_000)?.pool).toBe(
    reports[0]?.pool as string,
  )
})

test('proved limit windows drop an unnamed rejected scope outside the Fable family', async () => {
  const routing = installFakeRouting()
  const headers = new Headers({
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-7d_omelette-status': 'rejected',
    'anthropic-ratelimit-unified-7d_omelette-reset': String(resetSecs),
  })
  expect(
    provedLimitWindows(headers, undefined, 'claude-sonnet-4-5'),
  ).toStrictEqual({ windows: [] })
  // The Fable family has a pool for a scope its model id does not spell out.
  expect(
    provedLimitWindows(headers, undefined, 'claude-fable-5'),
  ).toStrictEqual({
    windows: [
      { window: 'scoped', pool: 'fable', resetsAtMs: resetSecs * 1000 },
    ],
  })
  const relay = createRoutingRelay()
  relay.report('session', failedLogin, headers, 429, 'claude-sonnet-4-5')
  relay.report('fable-session', failedLogin, headers, 429, 'claude-fable-5')
  await flushReports()
  expect(exhaustedReports(routing.reports())).toEqual([
    expect.objectContaining({ pool: 'fable' }),
  ])
})

test('proved limit windows include a polled five-hour limit that sends no exhausted report', async () => {
  const routing = installFakeRouting()
  const now = 1_800_000_000_000
  const resetsAt = new Date(now + 3_600_000).toISOString()
  const quota = {
    source: 'poll' as const,
    checkedAt: now,
    five_hour: {
      usedPercent: 100,
      remainingPercent: 0,
      resetsAt,
      checkedAt: now,
    },
    seven_day: { usedPercent: 40, remainingPercent: 60, checkedAt: now },
  }
  const headers = new Headers({
    'anthropic-ratelimit-unified-status': 'rejected',
  })
  const expected: ProvedLimitWindows = {
    windows: [{ window: 'five_hour', resetsAtMs: now + 3_600_000 }],
  }
  expect(
    provedLimitWindows(headers, quota, 'claude-sonnet-4-5', now),
  ).toStrictEqual(expected)
  expect(
    provedLimitWindows(
      headers,
      { kind: 'known', quota },
      'claude-sonnet-4-5',
      now,
    ),
  ).toStrictEqual(expected)
  // A display-rounded reading stored from earlier headers proves nothing.
  expect(
    provedLimitWindows(
      headers,
      { ...quota, source: 'headers' as const },
      'claude-sonnet-4-5',
      now,
    ),
  ).toStrictEqual({ windows: [] })
  createRoutingRelay().report(
    'session',
    failedLogin,
    headers,
    429,
    'claude-sonnet-4-5',
  )
  await flushReports()
  expect(exhaustedReports(routing.reports())).toEqual([])
})

test.each(['headers', 'poll'] as const)(
  'proved limit windows use a stored scoped pool only with poll proof (%s)',
  (source) => {
    const now = 1_800_000_000_000
    const reset = now + 3_600_000
    const headers = new Headers({
      'anthropic-ratelimit-unified-status': 'rejected',
    })
    const proof = provedLimitWindows(
      headers,
      {
        source: 'poll',
        fieldSources: { scoped: source },
        scoped: [
          {
            id: 'claude-weekly-scoped-mythos',
            title: 'Weekly Mythos limit',
            modelName: 'Mythos',
            usedPercent: 100,
            remainingPercent: 0,
            resetsAt: new Date(reset).toISOString(),
            checkedAt: now,
          },
        ],
      },
      'claude-mythos-5',
      now,
    )
    expect(proof).toStrictEqual({
      windows:
        source === 'poll'
          ? [{ window: 'scoped', pool: 'mythos', resetsAtMs: reset }]
          : [],
    })
  },
)

test('proved limit windows convert an HTTP-date retry-after to whole seconds', () => {
  const reset = resetSecs * 1000
  const headers = new Headers({
    'anthropic-ratelimit-unified-5h-status': 'rejected',
    'anthropic-ratelimit-unified-5h-reset': String(resetSecs),
    'retry-after': new Date(reset).toUTCString(),
  })
  expect(
    provedLimitWindows(headers, undefined, 'claude-sonnet-4-5', reset - 10_550),
  ).toStrictEqual({
    windows: [{ window: 'five_hour', resetsAtMs: reset }],
    retryAfterS: 10,
  })
})

test('proved limit windows do not treat a low positive poll reading as exhaustion', () => {
  const now = 1_800_000_000_000
  const headers = new Headers({
    'anthropic-ratelimit-unified-status': 'rejected',
  })
  expect(
    provedLimitWindows(
      headers,
      {
        source: 'poll',
        checkedAt: now,
        five_hour: {
          usedPercent: 99.5,
          remainingPercent: 0.5,
          resetsAt: new Date(now + 3_600_000).toISOString(),
          checkedAt: now,
        },
      },
      'claude-sonnet-4-5',
      now,
    ),
  ).toStrictEqual({ windows: [] })
})

test('Core exports the continue window helpers', () => {
  expect(core.provedLimitWindows).toBe(provedLimitWindows)
  expect(core.chooseExhaustedWindow).toBe(chooseExhaustedWindow)
})

const chooseNow = 1_000_000
const choiceCases: [
  string,
  ProvedLimitWindows,
  ReturnType<typeof chooseExhaustedWindow>,
][] = [
  [
    'the later of two known resets',
    {
      windows: [
        { window: 'five_hour', resetsAtMs: chooseNow + 9_000 },
        { window: 'seven_day', resetsAtMs: chooseNow + 5_000 },
      ],
    },
    { limitWindow: 'five_hour', resetsAtMs: chooseNow + 9_000 },
  ],
  [
    'an unknown reset over a known one',
    {
      windows: [
        { window: 'seven_day', resetsAtMs: chooseNow + 5_000 },
        { window: 'five_hour' },
      ],
    },
    { limitWindow: 'five_hour' },
  ],
  [
    'a scoped pool first among unknown resets',
    {
      windows: [
        { window: 'five_hour' },
        { window: 'seven_day' },
        { window: 'scoped', pool: 'fable' },
      ],
    },
    { limitWindow: 'seven_day', pool: 'fable' },
  ],
  [
    'the weekly window before the five-hour one among unknown resets',
    { windows: [{ window: 'five_hour' }, { window: 'seven_day' }] },
    { limitWindow: 'seven_day' },
  ],
  [
    'the five-hour window when it is the only unknown reset',
    { windows: [{ window: 'five_hour' }] },
    { limitWindow: 'five_hour' },
  ],
  [
    'a scoped pool on the weekly window at the same known reset',
    {
      windows: [
        { window: 'seven_day', resetsAtMs: chooseNow + 5_000 },
        { window: 'scoped', pool: 'fable', resetsAtMs: chooseNow + 5_000 },
      ],
    },
    { limitWindow: 'seven_day', pool: 'fable', resetsAtMs: chooseNow + 5_000 },
  ],
  [
    'the weekly window over the five-hour one at the same known reset',
    {
      windows: [
        { window: 'five_hour', resetsAtMs: chooseNow + 5_000 },
        { window: 'seven_day', resetsAtMs: chooseNow + 5_000 },
      ],
    },
    { limitWindow: 'seven_day', resetsAtMs: chooseNow + 5_000 },
  ],
  [
    'a reset at now as unknown',
    {
      windows: [
        { window: 'seven_day', resetsAtMs: chooseNow + 5_000 },
        { window: 'five_hour', resetsAtMs: chooseNow },
      ],
    },
    { limitWindow: 'five_hour' },
  ],
  [
    'a past reset as unknown',
    {
      windows: [
        { window: 'seven_day', resetsAtMs: chooseNow + 5_000 },
        { window: 'scoped', pool: 'fable', resetsAtMs: chooseNow - 1 },
      ],
    },
    { limitWindow: 'seven_day', pool: 'fable' },
  ],
  [
    'retry-after with a known reset',
    {
      windows: [{ window: 'five_hour', resetsAtMs: chooseNow + 5_000 }],
      retryAfterS: 0,
    },
    { limitWindow: 'five_hour', resetsAtMs: chooseNow + 5_000, retryAfterS: 0 },
  ],
  [
    'retry-after with an unknown reset',
    { windows: [{ window: 'seven_day' }], retryAfterS: 12 },
    { limitWindow: 'seven_day', retryAfterS: 12 },
  ],
]

test.each(choiceCases)(
  'the exhausted window choice takes %s',
  (_name, proved, expected) => {
    expect(chooseExhaustedWindow(proved, chooseNow)).toStrictEqual(expected)
  },
)

test('the exhausted window choice is empty without a proved window', () => {
  expect(
    chooseExhaustedWindow({ windows: [], retryAfterS: 5 }, chooseNow),
  ).toBeUndefined()
})

test.each([
  ['saved_reset', 'usage'],
  [undefined, 'concurrent-request'],
] as const)(
  'a wait that runs out names the limit it waited for (%s)',
  async (reason, limit) => {
    // Routing says "full" once and is silent until the time bound.
    const f = continueQuestion([
      (clock) => ({
        refused: {
          code: 'concurrency_full',
          resets_at_ms: clock.now() + 5_000,
          reason,
        },
      }),
    ])
    await expect(f.answer).rejects.toMatchObject({
      code: 'concurrency_full',
      message: `Every Claude account is at its ${limit} limit. Send the message again in a few minutes.`,
    })
  },
)

test.each([
  {
    answers: ['busy', 'saved_reset'],
    limit: 'usage limit. The earliest reset is 09:00 UTC (in 57 min).',
  },
  { answers: ['saved_reset', 'busy'], limit: 'concurrent-request limit.' },
])(
  'the text of a wait that runs out follows the last answer ($answers)',
  async ({ answers, limit }) => {
    const f = continueQuestion(
      answers.map((reason) => (clock) => ({
        refused: {
          code: 'concurrency_full',
          resets_at_ms: clock.now() + 5_000,
          ...(reason === 'saved_reset' && { reason }),
        },
      })),
      { earliestReset: () => 1_800_003_600_000 },
    )
    await expect(f.answer).rejects.toMatchObject({
      message: `Every Claude account is at its ${limit} Send the message again in a few minutes.`,
    })
  },
)

test('a passed included limit becomes the window that routing is asked about', () => {
  const resetAt = 1_800_003_600_000
  const window = (reason: 'five-hour' | 'seven-day' | 'model-scoped') =>
    core.passedLimitWindow(
      { reason, limitName: 'fixture', resetAt },
      undefined,
      'claude-fable-5',
    )
  expect(window('five-hour')).toStrictEqual({
    window: 'five_hour',
    resetsAtMs: resetAt,
  })
  expect(window('seven-day')).toStrictEqual({
    window: 'seven_day',
    resetsAtMs: resetAt,
  })
  expect(window('model-scoped')).toStrictEqual({
    window: 'scoped',
    pool: 'fable',
    resetsAtMs: resetAt,
  })
  // Without a pool name, the whole weekly limit would be blocked instead.
  expect(
    core.passedLimitWindow(
      { reason: 'model-scoped', limitName: 'fixture', resetAt },
      undefined,
      'claude-sonnet-4-5',
    ),
  ).toBeUndefined()
})

test.each([
  [
    1_800_003_600_000,
    'Every Claude account is at its usage limit. The earliest reset is 09:00 UTC (in 1 h).',
  ],
  [undefined, 'Shared routing has no account for this request right now.'],
  // A reset that has passed can't be named as the next one.
  [
    1_799_999_999_000,
    'Shared routing has no account for this request right now.',
  ],
])(
  'an answer that every login is used up names the reset that Claude gave (%p)',
  async (reset, message) => {
    const f = continueQuestion(
      [() => ({ refused: { code: 'account_limit_exhausted' } })],
      { earliestReset: () => reset },
    )
    await expect(f.answer).rejects.toMatchObject({
      code: 'account_limit_exhausted',
      status: 429,
      retryAfterSecs: undefined,
      message,
    })
  },
)
