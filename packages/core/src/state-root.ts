import * as nodePath from 'node:path'

import { getHostHome } from './host-paths.ts'

// The logger resolves its path from here while it loads, and almost every
// other module imports the logger, so this file must not import modules that
// use the logger.

/** The `node:path` functions the pure helpers use; tests pass `path.win32`. */
export type StatePathApi = Pick<typeof nodePath, 'join' | 'isAbsolute'>

export interface StateRootInputs {
  /** `XDG_STATE_HOME` exactly as read; undefined or empty means unset. */
  xdgStateHome: string | undefined
  /** Home directory used when `XDG_STATE_HOME` is unset or not usable. */
  home: string
  /**
   * Use a relative `XDG_STATE_HOME` as given. The XDG base-directory rules say
   * a relative value is invalid and must be ignored, which is the default and
   * what the CLI diagnostics folder has always done. Host enrollment files and
   * the RPC folder have always accepted a relative value, so they keep doing
   * so: changing it would hide an existing enrollment.
   */
  acceptRelative?: boolean
}

/**
 * The CortexKit state root of anthropic-auth:
 * `<XDG_STATE_HOME or ~/.local/state>/cortexkit/anthropic-auth`. Enrollment
 * files, RPC port files, CLI diagnostics and relocated pool state all live
 * under it, as do the log and the sidebar state on Linux.
 */
export function anthropicAuthStateRoot(
  inputs: StateRootInputs,
  pathApi: StatePathApi = nodePath,
): string {
  const { xdgStateHome, home, acceptRelative = false } = inputs
  const base =
    xdgStateHome && (acceptRelative || pathApi.isAbsolute(xdgStateHome))
      ? xdgStateHome
      : pathApi.join(home, '.local', 'state')
  return pathApi.join(base, 'cortexkit', 'anthropic-auth')
}

/** What the default log and sidebar state paths depend on; tests inject it. */
export interface DefaultFilePathInputs {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** The system temp folder. */
  temp?: string
}

/**
 * Where the log and the sidebar state go by default on Linux: directly in the
 * state root, because every account on the computer shares `/tmp`. Undefined on
 * other systems, whose temp folder already belongs to one account. A relative
 * `XDG_STATE_HOME` is ignored, so processes started in different folders, such
 * as the OpenCode server and its terminal interface, agree on the path.
 */
export function linuxDefaultFileRoot(
  inputs: DefaultFilePathInputs = {},
): string | undefined {
  const { platform = process.platform, env = process.env } = inputs
  if (platform !== 'linux') return undefined
  return anthropicAuthStateRoot(
    {
      xdgStateHome: env.XDG_STATE_HOME,
      home: getHostHome(env, platform),
    },
    nodePath.posix,
  )
}
