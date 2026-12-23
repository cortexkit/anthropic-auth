import { expect, test } from 'bun:test'
import { loginOc2 } from '../src/opencode2-login'

const directory = '/fixture/project with spaces'
const integrationID = 'anthropic'
const methodID = 'fixture-placeholder'
const authorization = `Basic ${btoa('opencode:test-only')}`

test('OC2 login waits for the fixture method on Anthropic', async () => {
  const requests: { path: string; auth: string | null }[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname, search } = new URL(request.url)
      requests.push({
        path: pathname + search,
        auth: request.headers.get('authorization'),
      })
      if (requests.length === 1) return new Response(null, { status: 503 })
      return Response.json({
        data: [
          { id: 'other-provider', methods: [{ id: methodID }] },
          {
            id: integrationID,
            methods:
              requests.length === 2 ? [{ type: 'key' }] : [{ id: methodID }],
          },
        ],
      })
    },
  })
  let requestsAtLogin = 0
  try {
    await loginOc2({
      hostUrl: server.url.origin,
      directory,
      authorization,
      integrationID,
      methodID,
      serverExited: () => false,
      login: async () => {
        requestsAtLogin = requests.length
      },
    })
    expect(requestsAtLogin).toBe(3)
    expect(requests).toEqual(
      Array.from({ length: 3 }, () => ({
        path: '/api/integration?location%5Bdirectory%5D=%2Ffixture%2Fproject+with+spaces',
        auth: authorization,
      })),
    )
  } finally {
    await server.stop(true)
  }
})

test('OC2 login reports a missing auth method at the deadline', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => Response.json({ data: [{ id: integrationID, methods: [] }] }),
  })
  let loginCalls = 0
  try {
    await expect(
      loginOc2({
        hostUrl: server.url.origin,
        directory,
        authorization,
        integrationID,
        methodID,
        serverExited: () => false,
        timeoutMs: 200,
        login: async () => {
          loginCalls++
        },
      }),
    ).rejects.toThrow(
      'OpenCode 2 did not list auth method fixture-placeholder for anthropic within 200 ms',
    )
    expect(loginCalls).toBe(0)
  } finally {
    await server.stop(true)
  }
})
