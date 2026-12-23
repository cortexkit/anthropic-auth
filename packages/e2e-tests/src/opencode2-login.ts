interface LoginOptions {
  hostUrl: string
  directory: string
  authorization: string
  integrationID: string
  methodID: string
  serverExited: () => boolean
  login: () => Promise<unknown>
  timeoutMs?: number
}

type IntegrationList = {
  data: { id: string; methods: { id?: string }[] }[]
}

async function waitForAuthMethod({
  hostUrl,
  directory,
  authorization,
  integrationID,
  methodID,
  serverExited,
  timeoutMs = 30_000,
}: LoginOptions) {
  const url = new URL('/api/integration', hostUrl)
  url.searchParams.set('location[directory]', directory)
  const deadline = performance.now() + timeoutMs
  const missing = `OpenCode 2 did not list auth method ${methodID} for ${integrationID}`
  while (true) {
    const remaining = deadline - performance.now()
    if (remaining <= 0) break
    if (serverExited()) throw new Error(`${missing}: daemon exited`)
    const list = await fetch(url, {
      headers: { authorization },
      signal: AbortSignal.timeout(Math.ceil(remaining)),
    })
      .then(async (response) => {
        if (response.ok) return (await response.json()) as IntegrationList
        await response.body?.cancel()
      })
      .catch(() => undefined)
    if (
      performance.now() < deadline &&
      Array.isArray(list?.data) &&
      list.data.some(
        (integration) =>
          integration.id === integrationID &&
          integration.methods.some((method) => method.id === methodID),
      )
    )
      return
    const delay = Math.min(100, deadline - performance.now())
    if (delay > 0) await Bun.sleep(delay)
  }
  throw new Error(`${missing} within ${timeoutMs} ms`)
}

export async function loginOc2(options: LoginOptions) {
  // Health can succeed before plugins register sign-in methods. Check the
  // integration list for the same project that the login CLI will use.
  await waitForAuthMethod(options)
  for (let attempt = 1; ; attempt++) {
    try {
      await options.login()
      return
    } catch (error) {
      const starting = String(error).includes(
        'did not provide a compatible V2 health response: UnexpectedStatus: 503',
      )
      if (!starting || attempt >= 3) throw error
      await Bun.sleep(500)
    }
  }
}
