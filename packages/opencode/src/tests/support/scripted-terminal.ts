import type { MenuTerminal } from '@cortexkit/common-auth/auth-menu'

/**
 * A terminal for the shared selector that records what is written. `keys` are
 * sent once the selector listens; without them the terminal is not
 * interactive, like a scripted run.
 */
export function scriptedTerminal(keys?: string) {
  let screen = ''
  const terminal: MenuTerminal = {
    input: {
      isTTY: keys !== undefined,
      isRaw: false,
      setRawMode() {},
      resume() {},
      pause() {},
      on(_event, listener) {
        if (keys !== undefined) queueMicrotask(() => listener(keys))
      },
      removeListener() {},
    },
    output: {
      columns: 80,
      write(text) {
        screen += text
      },
    },
  }
  return { terminal, screen: () => screen }
}

export const ENTER = '\r'
export const DOWN_ENTER = '\x1b[B\r'
export const ESCAPE = '\x1b'
