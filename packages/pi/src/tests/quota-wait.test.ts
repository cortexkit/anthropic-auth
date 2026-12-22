import { afterEach, expect, test } from 'bun:test'
import {
  createQuotaRefusalResponse,
  quotaRefusalTiming,
} from '@cortexkit/anthropic-auth-core'
import {
  type AssistantMessage,
  isRetryableAssistantError,
} from '@earendil-works/pi-ai'
import {
  markPiAccountHold,
  markPiSendFailure,
  type PiQuotaWaitOptions,
  withPiQuotaWait,
} from '../quota-wait.ts'

class Clock {
  readonly now = Date.parse('2026-11-02T10:00:00Z')
  readonly scheduled = Promise.withResolvers<void>()
  readonly messages: (string | undefined)[] = []
  delay?: number
  callback?: () => void
  cleared = false
  readonly options: PiQuotaWaitOptions = {
    now: () => this.now,
    setWorkingMessage: (message) => this.messages.push(message),
    setTimeout: ((callback: () => void, ms: number) => {
      this.delay = ms
      this.callback = callback
      this.scheduled.resolve()
      return 1
    }) as unknown as typeof setTimeout,
    clearTimeout: (() => {
      this.cleared = true
      this.callback = undefined
    }) as unknown as typeof clearTimeout,
  }
}

const hold = (now: number) =>
  markPiAccountHold(
    new Response(null, { status: 429, headers: { 'retry-after': '120' } }),
    {
      accountId: 'main',
      accountIdentity: 'current',
      resetAt: now + 120_000,
    },
  )

const routingKey = Symbol.for('cortexkit.routing')
const globals = globalThis as Record<symbol, unknown>
const previousRouting = globals[routingKey]
afterEach(() => {
  if (previousRouting === undefined) delete globals[routingKey]
  else globals[routingKey] = previousRouting
})
function captureWaits() {
  const reports: Record<string, unknown>[] = []
  globals[routingKey] = (sessionId: string) => {
    expect(sessionId).toBe('pi-wait-session')
    return {
      report: (payload: Record<string, unknown>) => {
        reports.push(payload)
      },
    }
  }
  return reports
}

for (const reason of [
  'account_limit',
  'account_free',
  'routing_hold',
] as const) {
  test.each(['resumed', 'cancelled', 'abandoned'] as const)(
    `Pi pairs ${reason} wait reports when %s`,
    async (outcome) => {
      const clock = new Clock()
      const reports = captureWaits()
      const abort = new AbortController()
      const response = () =>
        reason === 'account_free'
          ? createQuotaRefusalResponse(
              'Synthetic provider text must not be reported',
              { resetAt: clock.now + 120_000, retryAfterSeconds: 120 },
              clock.now,
            )
          : markPiAccountHold(
              new Response(null, {
                status: 429,
                headers: { 'retry-after': '120' },
              }),
              {
                accountId: 'private account label',
                resetAt: clock.now + 120_000,
                reason,
              },
            )
      const pending = withPiQuotaWait({
        sessionId: 'pi-wait-session',
        run: async () => response(),
        resume: async () =>
          outcome === 'abandoned' ? response() : new Response('served'),
        signal: abort.signal,
        wait: clock.options,
      })
      await clock.scheduled.promise
      if (outcome === 'cancelled') {
        abort.abort()
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      } else {
        clock.callback?.()
        expect((await pending).status).toBe(outcome === 'resumed' ? 200 : 412)
      }
      await new Promise<void>((resolve) => setImmediate(resolve))
      const message = {
        account_limit: 'Waiting for the current account limit to reset.',
        account_free: 'Waiting for an account to become available.',
        routing_hold: 'Waiting for shared routing to release the request.',
      }[reason]
      const identity = {
        kind: 'wait',
        wait_id: expect.any(String),
        reason,
        next_ms: clock.now + 120_000,
        message,
      }
      expect(reports).toEqual([
        { ...identity, phase: 'start' },
        { ...identity, phase: 'end', outcome },
      ])
      expect(reports[0]?.wait_id).toBe(reports[1]?.wait_id)
      expect(message.length).toBeLessThanOrEqual(160)
      expect(message).not.toMatch(/\d/)
    },
  )
}

test.each([1_999, 2_000])(
  'Pi wait reports have a two-second floor at %s milliseconds',
  async (delay) => {
    const clock = new Clock()
    const reports = captureWaits()
    const pending = withPiQuotaWait({
      sessionId: 'pi-wait-session',
      run: async () =>
        markPiAccountHold(
          new Response(null, {
            status: 429,
            headers: { 'retry-after': String(delay / 1000) },
          }),
          { accountId: 'main', resetAt: clock.now + delay },
        ),
      resume: async () => new Response('served'),
      wait: clock.options,
    })
    await clock.scheduled.promise
    clock.callback?.()
    await pending
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(reports).toHaveLength(delay < 2_000 ? 0 : 2)
  },
)

test('Pi owned waits work without a Thalamus routing accessor', async () => {
  delete globals[routingKey]
  const clock = new Clock()
  const pending = withPiQuotaWait({
    sessionId: 'pi-wait-session',
    run: async () => hold(clock.now),
    resume: async () => new Response('served'),
    wait: clock.options,
  })
  await clock.scheduled.promise
  clock.callback?.()
  expect(await (await pending).text()).toBe('served')
  expect(globals[routingKey]).toBeUndefined()
})

test('Pi waits inside the stream and resumes the same account after showing and clearing its message', async () => {
  const clock = new Clock()
  let sends = 0
  const result = withPiQuotaWait({
    run: async () => hold(clock.now),
    resume: async (account) => {
      expect(account).toMatchObject({
        accountId: 'main',
        accountIdentity: 'current',
      })
      sends++
      return new Response('served')
    },
    wait: clock.options,
  })
  await clock.scheduled.promise
  expect(sends).toBe(0)
  expect(clock.delay).toBe(120_000)
  expect(clock.messages[0]).toMatch(
    /^Checking account availability in 2 min \(reset at \d\d:\d\d UTC\) · Esc to cancel$/,
  )
  clock.callback?.()
  expect(await (await result).text()).toBe('served')
  expect(sends).toBe(1)
  expect(clock.messages.at(-1)).toBeUndefined()
})

const acceptedRoutingHold = (clock: Clock, resume: () => Promise<Response>) =>
  withPiQuotaWait({
    run: async () =>
      markPiAccountHold(
        new Response(null, {
          status: 429,
          headers: { 'retry-after': '1' },
        }),
        {
          accountId: 'main',
          resetAt: clock.now + 50,
          reason: 'routing_hold',
          refusedLoginChoice: {
            account_id: 'main',
            credential_id: 'login',
            question: { requestId: 'question', modelId: 'model' },
          },
        },
      ),
    resume,
    wait: clock.options,
  })

test.each([403, 503, 529, 'transport error'] as const)(
  'an accepted routing hold forwards the reserved send outcome: %s',
  async (outcome) => {
    const clock = new Clock()
    const error = new Error('connection reset by peer')
    // The send was attempted and failed in transport.
    markPiSendFailure(error)
    const upstream =
      outcome === 'transport error'
        ? undefined
        : new Response('upstream failure', { status: outcome })
    const pending = acceptedRoutingHold(clock, async () => {
      if (!upstream) throw error
      return upstream
    })
    await clock.scheduled.promise
    expect(clock.delay).toBe(50)
    clock.callback?.()
    if (upstream) {
      const final = await pending
      expect(final).toBe(upstream)
      expect(await final.text()).toBe('upstream failure')
    } else await expect(pending).rejects.toBe(error)
  },
)

test('an accepted routing hold keeps a local refusal before the reserved send as a manual refusal', async () => {
  const clock = new Clock()
  const pending = acceptedRoutingHold(clock, async () => {
    throw new Error('The selected OAuth account cannot serve this request.')
  })
  await clock.scheduled.promise
  clock.callback?.()
  const final = await pending
  expect(final.status).toBe(412)
  expect(final.headers.has('retry-after')).toBe(false)
  const message = `Anthropic request failed: HTTP ${final.status} ${await final.text()}`
  expect(message).toContain(
    'The selected OAuth account cannot serve this request.',
  )
  expect(
    isRetryableAssistantError({
      stopReason: 'error',
      errorMessage: message,
    } as AssistantMessage),
  ).toBe(false)
})

test.each(['resume', 'abort'] as const)(
  'wait_for_reset owns one three-hour pool wait: %s',
  async (outcome) => {
    const clock = new Clock()
    const abort = new AbortController()
    const resetAt = clock.now + 3 * 3_600_000
    const timing = quotaRefusalTiming({
      now: clock.now,
      storage: { version: 1, accounts: [], routing: { waitForReset: true } },
      waitForReset: true,
      readings: [
        {
          accountIdentity: 'current',
          quota: {
            accountIdentity: 'current',
            five_hour: {
              checkedAt: clock.now,
              remainingPercent: 0,
              usedPercent: 100,
              resetsAt: new Date(resetAt).toISOString(),
            },
            seven_day: {
              checkedAt: clock.now,
              remainingPercent: 50,
              usedPercent: 50,
            },
          },
        },
      ],
    })
    let sends = 0
    const pending = withPiQuotaWait({
      run: async () =>
        createQuotaRefusalResponse('No account can serve.', timing, clock.now),
      resume: async (hold) => {
        expect(hold).toBeUndefined()
        sends++
        return new Response('served')
      },
      wait: clock.options,
      signal: abort.signal,
    })
    await clock.scheduled.promise
    expect(clock.delay).toBeGreaterThanOrEqual(3 * 3_600_000)
    expect(clock.delay).toBeLessThanOrEqual(3 * 3_600_000 + 20_000)
    expect(sends).toBe(0)
    if (outcome === 'abort') {
      abort.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(clock.cleared).toBe(true)
      expect(sends).toBe(0)
    } else {
      clock.callback?.()
      expect(await (await pending).text()).toBe('served')
      expect(sends).toBe(1)
    }
    expect(clock.messages.at(-1)).toBeUndefined()
  },
)

test('Escape aborts the wait immediately with no resumed send and clears the working message', async () => {
  const clock = new Clock()
  const abort = new AbortController()
  let sends = 0
  const result = withPiQuotaWait({
    run: async () => hold(clock.now),
    resume: async () => {
      sends++
      return new Response()
    },
    signal: abort.signal,
    wait: clock.options,
  })
  await clock.scheduled.promise
  abort.abort()
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
  expect(sends).toBe(0)
  expect(clock.cleared).toBe(true)
  expect(clock.messages.at(-1)).toBeUndefined()
})

test('a capped pool refusal rechecks once and its final error does not match the installed Pi retry classifier', async () => {
  const clock = new Clock()
  let rechecks = 0
  const refusal = () =>
    createQuotaRefusalResponse(
      'No OAuth account currently satisfies sticky-balanced quota policy.',
      { resetAt: clock.now + 3_600_000, retryAfterSeconds: 900 },
      clock.now,
    )
  const result = withPiQuotaWait({
    run: async () => refusal(),
    resume: async (account) => {
      expect(account).toBeUndefined()
      rechecks++
      return refusal()
    },
    wait: clock.options,
  })
  await clock.scheduled.promise
  expect(rechecks).toBe(0)
  expect(clock.delay).toBe(900_000)
  clock.callback?.()
  const final = await result
  expect(rechecks).toBe(1)
  expect(final.status).toBe(412)
  expect(final.headers.has('retry-after')).toBe(false)
  const message = `Anthropic request failed: HTTP ${final.status} ${await final.text()}`
  expect(
    isRetryableAssistantError({
      stopReason: 'error',
      errorMessage: message,
    } as AssistantMessage),
  ).toBe(false)
  expect(message).toContain('This turn has stopped.')
  expect(message).toContain('Send the message again after 11:00 UTC.')
})

test('zero wait never schedules a timer or rechecks', async () => {
  const clock = new Clock()
  const response = createQuotaRefusalResponse(
    'No OAuth account currently satisfies sticky-balanced quota policy.',
    { resetAt: clock.now + 120_000, retryAfterSeconds: undefined },
    clock.now,
  )
  expect(
    await withPiQuotaWait({
      run: async () => response,
      resume: async () => {
        throw new Error('unexpected recheck')
      },
      wait: clock.options,
    }),
  ).toBe(response)
  expect(clock.delay).toBeUndefined()
  expect(clock.messages).toEqual([])
})

for (const evidence of ['unknown', 'stale'] as const) {
  test(`Pi immediately refuses ${evidence} reset evidence without a timer or working message`, async () => {
    const now = Date.parse('2026-11-02T10:00:00Z')
    const checkedAt = now - 3_600_000
    const timing = quotaRefusalTiming({
      now,
      readings:
        evidence === 'unknown'
          ? []
          : [
              {
                accountIdentity: 'current',
                quota: {
                  accountIdentity: 'current',
                  five_hour: {
                    usedPercent: 100,
                    remainingPercent: 0,
                    checkedAt,
                    resetsAt: new Date(now + 3_600_000).toISOString(),
                  },
                  seven_day: {
                    usedPercent: 100,
                    remainingPercent: 0,
                    checkedAt,
                    resetsAt: new Date(now + 4 * 24 * 3_600_000).toISOString(),
                  },
                },
              },
            ],
    })
    expect(timing).toEqual({ resetAt: undefined, retryAfterSeconds: 300 })
    const response = createQuotaRefusalResponse(
      'Killswitch blocked all OAuth routes',
      timing,
      now,
    )
    expect(response.headers.get('retry-after')).toBe('300')
    let timers = 0
    let rechecks = 0
    const messages: (string | undefined)[] = []
    const final = await withPiQuotaWait({
      run: async () => response,
      resume: async () => {
        rechecks++
        return new Response()
      },
      wait: {
        now: () => now,
        setWorkingMessage: (message) => messages.push(message),
        setTimeout: (() => {
          timers++
          throw new Error('unexpected blind wait')
        }) as unknown as typeof setTimeout,
      },
    })
    expect(timers).toBe(0)
    expect(rechecks).toBe(0)
    expect(messages).toEqual([])
    expect(final.status).toBe(412)
    expect(final.headers.has('retry-after')).toBe(false)
    const message = `Anthropic request failed: HTTP ${final.status} ${await final.text()}`
    expect(message).toContain('Reset time is unknown.')
    expect(
      isRetryableAssistantError({
        stopReason: 'error',
        errorMessage: message,
      } as AssistantMessage),
    ).toBe(false)
  })
}

test('host retry cap bounds Pi unconfirmed sticky retain upstream 93151s headers without a blind wait', async () => {
  const response = await withPiQuotaWait({
    run: async () =>
      new Response('provider limit', {
        status: 429,
        headers: { 'retry-after': '93151', 'retry-after-ms': '93151000' },
      }),
    resume: async () => {
      throw new Error('unexpected upstream retry')
    },
  })
  expect(response.headers.get('retry-after')).toBe('900')
  expect(response.headers.get('retry-after-ms')).toBe('900000')
})

test('host retry cap keeps Pi to one bounded wait and one recheck for a 26-hour pool reset', async () => {
  const clock = new Clock()
  let rechecks = 0
  const refusal = () =>
    createQuotaRefusalResponse(
      'No eligible route.',
      {
        resetAt: clock.now + 26 * 3_600_000,
        retryAfterSeconds: 26 * 3600,
        limitName: 'weekly',
      },
      clock.now,
    )
  const result = withPiQuotaWait({
    run: async () => refusal(),
    resume: async () => {
      rechecks++
      return refusal()
    },
    wait: clock.options,
  })
  await clock.scheduled.promise
  expect(clock.delay).toBe(900_000)
  expect(rechecks).toBe(0)
  clock.callback?.()
  const final = await result
  expect(rechecks).toBe(1)
  expect(final.status).toBe(412)
  expect(final.headers.has('retry-after')).toBe(false)
  const message = await final.text()
  expect(message).toContain('weekly limit')
  expect(message).toContain('12:00 UTC (in 26 h)')
  expect(message).toContain('This turn has stopped.')
  expect(message).toContain('Send the message again after 12:00 UTC.')
  expect(message).not.toContain('Retrying')
  expect(
    isRetryableAssistantError({
      stopReason: 'error',
      errorMessage: `HTTP 412 ${message}`,
    } as AssistantMessage),
  ).toBe(false)
})

test('host retry cap bounds Pi marked holds independently of the response producer', async () => {
  const clock = new Clock()
  const result = withPiQuotaWait({
    run: async () =>
      markPiAccountHold(
        new Response(null, {
          status: 429,
          headers: { 'retry-after': '93151', 'retry-after-ms': '93151000' },
        }),
        {
          accountId: 'main',
          accountIdentity: 'current',
          resetAt: clock.now + 93_151_000,
        },
      ),
    resume: async () => new Response('available'),
    wait: clock.options,
  })
  await clock.scheduled.promise
  expect(clock.delay).toBe(900_000)
  clock.callback?.()
  expect(await (await result).text()).toBe('available')
})
