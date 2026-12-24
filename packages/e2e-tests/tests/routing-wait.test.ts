import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockAnthropicServer } from '../src/mock-anthropic'
import { secondFixtureToken } from '../src/refusal-fixture-policy'
import { startOc2, startPi } from '../src/refusal-host-sessions'
import {
  type HostSession,
  hostEnv,
  installHost,
  offlineEnv,
  parseCompleteJsonLines,
  type RoutingAnswer,
  writeNetworkFence,
} from '../src/refusal-hosts'

type Ask = {
  mode?: string
  request_id?: string
  candidates?: { accounts: unknown[] }
}

/** Claude's answer when the account's 5-hour limit is used up. */
const usedUp = () =>
  Response.json(
    {
      type: 'error',
      error: { type: 'rate_limit_error', message: 'Fixture limit' },
    },
    {
      status: 429,
      headers: {
        'request-id': 'req_fixture_limit',
        'anthropic-ratelimit-unified-status': 'rejected',
        'anthropic-ratelimit-unified-5h-status': 'rejected',
        'anthropic-ratelimit-unified-5h-reset': String(
          Math.floor(Date.now() / 1000) + 3600,
        ),
      },
    },
  )

const wait = (waitMs = 1_000): RoutingAnswer => ({
  waitMs,
  reason: 'saved_reset',
})
const main: RoutingAnswer = { account: 'main' }
// The host remembers refusals from earlier cases for an hour. An answer after a
// wait counts despite them, so a case that starts with one is independent.
const openMain = [wait(100), main]
const second: RoutingAnswer = { account: 'second' }

describe
  .skipIf(process.platform !== 'linux')
  .each(['oc2-2.5.1', 'oc2', 'pi'] as const)('routing wait on %s', (host) => {
  let root = ''
  let executable = ''
  let fence = ''
  let session: HostSession | undefined
  let capture = ''
  let answers = ''
  let turns = 0
  let refusals = 0
  const server = new MockAnthropicServer({
    respond: () => (refusals-- > 0 ? usedUp() : undefined),
  })

  const start = async (persistent: boolean) => {
    const directory = await mkdtemp(join(root, 'host-'))
    const { baseURL: origin, port } = await server.start()
    capture = join(directory, 'routing.jsonl')
    answers = join(directory, 'answers.json')
    await writeFile(answers, JSON.stringify({ id: 'none', answers: [] }))
    session = await (host === 'pi' ? startPi : startOc2)({
      executable,
      fence,
      directory,
      origin,
      port,
      env: offlineEnv(await hostEnv(directory)),
      mode: 'off',
      shortTimeout: false,
      persistent,
      secondAccount: true,
      routingCapture: capture,
      routingAnswers: answers,
    })
    return session
  }
  const asked = async () =>
    parseCompleteJsonLines<{ ask?: Ask }>(
      await readFile(capture, 'utf8').catch(() => ''),
    ).flatMap(({ ask }) => (ask ? [ask] : []))
  const sent = () =>
    server
      .requests()
      .filter(({ body }) => body.max_tokens !== 0)
      .map(({ headers }) =>
        headers.authorization === `Bearer ${secondFixtureToken}`
          ? 'second'
          : 'main',
      )
  /** Runs one prompt; the first `limited` sends hit the limit. */
  const turn = async (
    script: RoutingAnswer[],
    limited: number,
    during?: (asks: () => Promise<Ask[]>) => Promise<void>,
  ) => {
    if (!session) throw new Error('Host is not running')
    const before = { asks: (await asked()).length, sends: sent().length }
    const asks = async () => (await asked()).slice(before.asks)
    refusals = limited
    await writeFile(
      answers,
      JSON.stringify({ id: String(++turns), answers: script }),
    )
    const [outcome] = await Promise.all([
      session.prompt(`Turn ${turns}: say hello.`),
      during?.(asks),
    ])
    return {
      outcome,
      asks: await asks(),
      sends: sent().slice(before.sends),
      later: async () => ({
        asks: (await asks()).length,
        sends: sent().slice(before.sends),
      }),
    }
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'routing-wait-'))
    ;({ executable } = await installHost(host, root))
    fence = await writeNetworkFence(root)
    await start(true)
    await turn([main], 0)
  }, 200_000)
  afterAll(async () => {
    await session?.close()
    await server.stop()
    await rm(root, { recursive: true, force: true })
  }, 60_000)

  test('the same account is used again after three questions', async () => {
    const { asks, sends } = await turn(
      [main, wait(), wait(), wait(), main],
      1,
    )
    expect(sends).toEqual(['main', 'main'])
    expect(asks).toHaveLength(5)
    expect(asks[1]?.mode).toBe('continue')
    expect(asks[1]?.candidates?.accounts).toHaveLength(2)
    expect(new Set(asks.slice(1).map((ask) => ask.request_id)).size).toBe(1)
  }, 60_000)

  test('another account serves, also one that was refused an hour before its reset', async () => {
    expect((await turn([second, wait(), main], 1)).sends).toEqual([
      'second',
      'main',
    ])
    // The second account's refusal is on record until its reset in an hour.
    expect((await turn([main, wait(), wait(), second], 1)).sends).toEqual([
      'main',
      'second',
    ])
  }, 90_000)

  test('routing gives up: the turn ends without another send', async () => {
    const { asks, outcome, sends, later } = await turn(
      [
        ...openMain,
        wait(),
        { refused: 'account_limit_exhausted' },
        { refused: 'account_limit_exhausted' },
      ],
      1,
    )
    expect(sends).toEqual(['main'])
    expect(JSON.stringify(outcome)).toContain(
      'Every Claude account is at its usage limit. The earliest reset is ',
    )
    expect(asks).toHaveLength(4)
    // Long enough for a retry by the host, which must not follow.
    await Bun.sleep(4_000)
    expect(await later()).toEqual({ asks: 4, sends: ['main'] })
  }, 60_000)

  test('routing goes silent during the wait: the plugin keeps asking', async () => {
    const { asks, sends } = await turn(
      [...openMain, wait(), null, null, second],
      1,
    )
    expect(sends).toEqual(['main', 'second'])
    expect(asks).toHaveLength(6)
  }, 60_000)

  test('Esc ends the wait at once, and the next prompt is answered', async () => {
    let stoppedAt = 0
    const { asks, later } = await turn(
      [...openMain, wait(4_000), wait(4_000), main],
      1,
      async (soFar) => {
        const deadline = Date.now() + 20_000
        while ((await soFar()).length < 3 && Date.now() < deadline)
          await Bun.sleep(20)
        await Bun.sleep(500)
        stoppedAt = Date.now()
        await session?.interrupt?.()
      },
    )
    expect(Date.now() - stoppedAt).toBeLessThan(3_000)
    expect(asks).toHaveLength(3)
    await Bun.sleep(5_000)
    expect(await later()).toEqual({ asks: 3, sends: ['main'] })
    const next = await turn(openMain, 0)
    expect(next.sends).toEqual(['main'])
  }, 60_000)

  test.if(host === 'pi')(
    'Pi without a screen waits too',
    async () => {
      await session?.close()
      await server.stop()
      await start(false)
      const { sends } = await turn([main, wait(2_000), wait(2_000), main], 1)
      expect(sends.slice(-2)).toEqual(['main', 'main'])
    },
    90_000,
  )
})
