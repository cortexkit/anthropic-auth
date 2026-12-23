export interface QuotaWindow {
  usedPercent: number
  remainingPercent: number
  resetsAt?: string
  checkedAt?: number
}

export interface ScopedQuotaWindow extends QuotaWindow {
  id: string
  title: string
  modelId?: string
  modelName: string
}

export interface AccountQuota {
  checkedAt?: number
  five_hour?: QuotaWindow
  seven_day?: QuotaWindow
  scoped?: ScopedQuotaWindow[]
  extraUsage?: {
    used: { amountMinor: number; currency: string; exponent: number }
    limit: { amountMinor: number; currency: string; exponent: number }
    utilizationPercent?: number
    severity?: string
    exhausted: boolean
  }
  bindingWindow?: string
  fallbackAdvised?: boolean
}

export interface SidebarAccountState {
  id: string
  // Absent, rather than present and `undefined`, when the account has no
  // label: the OpenCode 2 RPC boundary refuses a value carrying `undefined`.
  label?: string
  quota: AccountQuota | null
  enabled: boolean
  stateLine?: string
  quotaDated?: boolean
  // True when the account's refresh token is permanently dead (400
  // invalid_grant) and it needs a re-login — distinct from a transient backoff.
  needsReauth: boolean
  // True when the vault credential needs a new sign-in.
  vaultReauth?: boolean
  // A gate alone does not prove the sidecar can serve a request.
  vaultServed?: boolean
  custodyState?:
    | 'off'
    | 'on-vault-served'
    | 'on-vault-reauth'
    | 'on-cold'
    | 'unknown-identity'
    | 'on-identity-mismatch'
    | 'on-corrupt-binding'
  tierLabel?: string
}

export interface FableRecoverySidebarState {
  sessionId: string
  mode: 'opus' | 'fable' | 'server'
  remaining: number
  changedAt: number
  /**
   * The model id the user originally requested (e.g. 'claude-fable-5' or
   * 'claude-opus-5'). Optional for backward compatibility with pre-Opus-5
   * state files; older recoveries default to Fable 5 in the summary.
   */
  requestedModelId?: string
  /** Anthropic-selected target while server-side safety fallback is active. */
  targetModelId?: string
  category?: string
}

export interface PrimeSidebarAccountState {
  id: string
  label: string
  nextDueAt?: number | null
  lastPrimedAt?: number | null
  lastResult?: 'ok' | 'error' | 'skipped'
  usage?: PrimeUsageCounters
  estimatedCostUsd?: number
}

export interface SidebarState {
  main: {
    quota: AccountQuota | null
    enabled?: boolean
    tierLabel?: string
    stateLine?: string
    quotaDated?: boolean
    quotaBackedOff?: boolean
    quotaBackoffUntil?: number
    refreshBackedOff?: boolean
    refreshBackoffUntil?: number
  }
  fallbacks: SidebarAccountState[]
  // Absent rather than `undefined`: `normalizeSidebarState` never writes the
  // key, and the OpenCode 2 RPC boundary refuses a value carrying `undefined`.
  activeId?: string
  route: string
  relay: { enabled: boolean; transport: string } | null
  fastMode: boolean
  cacheKeep?: {
    enabled: boolean
    window?: string
    trackedSessions?: number
  }
  /**
   * Prime opt-in flag plus per-account status. Absent on the wire when
   * the feature is disabled — `normalizeSidebarState` validates every
   * account independently and drops any entry it cannot prove.
   */
  prime?: {
    enabled: boolean
    accounts: PrimeSidebarAccountState[]
  }
  fableRecoveries?: FableRecoverySidebarState[]
  lastUpdated: number
}

import { randomUUID } from 'node:crypto'
import {
  mkdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import type {
  DefaultFilePathInputs,
  PrimeUsageCounters,
} from '@cortexkit/anthropic-auth-core'
import {
  formatQuota,
  isQuotaStale,
  linuxDefaultFileRoot,
  logger,
  parseQuotaResetTime,
  quotaDisplayProjection,
  quotaWindowParts,
  resolveClaudeModelCapabilities,
} from '@cortexkit/anthropic-auth-core'

const STATE_FILE_ENV = 'OPENCODE_ANTHROPIC_AUTH_SIDEBAR_STATE_FILE'

/** The state file when `OPENCODE_ANTHROPIC_AUTH_SIDEBAR_STATE_FILE` is unset. */
export function getDefaultSidebarStateFile(
  inputs: DefaultFilePathInputs = {},
): string {
  const joinPath = inputs.platform === 'win32' ? win32.join : join
  return joinPath(
    linuxDefaultFileRoot(inputs) ??
      joinPath(inputs.temp ?? tmpdir(), 'opencode-anthropic-auth'),
    'sidebar-state.json',
  )
}

export function getSidebarStateFile(): string {
  return process.env[STATE_FILE_ENV] || getDefaultSidebarStateFile()
}

export const DEFAULT_SIDEBAR_STATE: SidebarState = {
  main: { quota: null },
  fallbacks: [],
  route: 'main',
  relay: null,
  fastMode: false,
  lastUpdated: 0,
}
function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function normalizePrimeUsage(value: unknown): PrimeUsageCounters | undefined {
  if (!isRecord(value)) return undefined
  const count = Number(value.count)
  const inputTokens = Number(value.inputTokens)
  const outputTokens = Number(value.outputTokens)
  const since = Number(value.since)
  if (
    ![count, inputTokens, outputTokens, since].every(Number.isFinite) ||
    count < 0 ||
    inputTokens < 0 ||
    outputTokens < 0 ||
    since < 0
  ) {
    return undefined
  }
  return {
    count: Math.floor(count),
    inputTokens: Math.floor(inputTokens),
    outputTokens: Math.floor(outputTokens),
    since: Math.floor(since),
  }
}

function normalizePrimeAccount(
  value: unknown,
): PrimeSidebarAccountState | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string' || !value.id.trim()) return undefined
  if (typeof value.label !== 'string' || !value.label.trim()) return undefined
  const account: PrimeSidebarAccountState = {
    id: value.id.trim(),
    label: value.label.trim(),
  }
  if (value.nextDueAt === null) {
    account.nextDueAt = null
  } else if (isFiniteNumber(value.nextDueAt)) {
    account.nextDueAt = value.nextDueAt
  }
  if (value.lastPrimedAt === null) {
    account.lastPrimedAt = null
  } else if (isFiniteNumber(value.lastPrimedAt)) {
    account.lastPrimedAt = value.lastPrimedAt
  }
  if (
    value.lastResult === 'ok' ||
    value.lastResult === 'error' ||
    value.lastResult === 'skipped'
  ) {
    account.lastResult = value.lastResult
  }
  const usage = normalizePrimeUsage(value.usage)
  if (usage) account.usage = usage
  if (isFiniteNumber(value.estimatedCostUsd)) {
    account.estimatedCostUsd = value.estimatedCostUsd
  }
  return account
}

function normalizePrimeSection(
  value: unknown,
): SidebarState['prime'] | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.enabled !== 'boolean') return undefined
  const accounts = Array.isArray(value.accounts)
    ? value.accounts
        .map(normalizePrimeAccount)
        .filter((a): a is PrimeSidebarAccountState => a != null)
    : []
  return { enabled: value.enabled, accounts }
}

function normalizeQuotaWindow(value: unknown): QuotaWindow | undefined {
  if (!isRecord(value)) return undefined
  const usedPercent = Number(value.usedPercent)
  const remainingPercent = Number(value.remainingPercent)
  if (!Number.isFinite(usedPercent) || !Number.isFinite(remainingPercent)) {
    return undefined
  }
  return {
    usedPercent,
    remainingPercent,
    ...(typeof value.resetsAt === 'string' && { resetsAt: value.resetsAt }),
    ...(isFiniteNumber(value.checkedAt) && { checkedAt: value.checkedAt }),
  }
}

function normalizeAccountQuota(value: unknown): AccountQuota | null {
  if (!isRecord(value)) return null
  const quota: AccountQuota = {}
  if (isFiniteNumber(value.checkedAt)) quota.checkedAt = value.checkedAt
  const fiveHour = normalizeQuotaWindow(value.five_hour)
  const sevenDay = normalizeQuotaWindow(value.seven_day)
  if (fiveHour) quota.five_hour = fiveHour
  if (sevenDay) quota.seven_day = sevenDay

  if (Array.isArray(value.scoped)) {
    const scoped = value.scoped
      .map((entry): ScopedQuotaWindow | undefined => {
        if (!isRecord(entry)) return undefined
        const window = normalizeQuotaWindow(entry)
        if (!window) return undefined
        if (typeof entry.id !== 'string' || !entry.id.trim()) return undefined
        if (typeof entry.title !== 'string' || !entry.title.trim()) {
          return undefined
        }
        if (typeof entry.modelName !== 'string' || !entry.modelName.trim()) {
          return undefined
        }
        const modelId =
          typeof entry.modelId === 'string' && entry.modelId.trim()
            ? entry.modelId.trim()
            : undefined
        return {
          ...window,
          id: entry.id.trim(),
          title: entry.title.trim(),
          ...(modelId && { modelId }),
          modelName: entry.modelName.trim(),
        }
      })
      .filter((entry): entry is ScopedQuotaWindow => entry != null)
    // Preserve empty `[]` so a sidebar reader can distinguish "scoped owned
    // by anthropic-auth, none visible" from "no quota data at all". The OUTER
    // Array.isArray guard means pre-feature inputs without a `scoped` key are
    // not affected — only inputs that already carried an array reach this line.
    quota.scoped = scoped
  }

  if (isRecord(value.extraUsage)) {
    const used = normalizeQuotaMoney(value.extraUsage.used)
    const limit = normalizeQuotaMoney(value.extraUsage.limit)
    if (used && limit && typeof value.extraUsage.exhausted === 'boolean') {
      quota.extraUsage = {
        used,
        limit,
        ...(typeof value.extraUsage.utilizationPercent === 'number' &&
          Number.isFinite(value.extraUsage.utilizationPercent) && {
            utilizationPercent: value.extraUsage.utilizationPercent,
          }),
        ...(typeof value.extraUsage.severity === 'string' && {
          severity: value.extraUsage.severity,
        }),
        exhausted: value.extraUsage.exhausted,
      }
    }
  }
  if (typeof value.bindingWindow === 'string' && value.bindingWindow.trim()) {
    quota.bindingWindow = value.bindingWindow.trim()
  }
  if (typeof value.fallbackAdvised === 'boolean') {
    quota.fallbackAdvised = value.fallbackAdvised
  }

  return Object.keys(quota).length ? quota : null
}

function normalizeQuotaMoney(value: unknown) {
  if (!isRecord(value)) return undefined
  if (
    !Number.isInteger(value.amountMinor) ||
    typeof value.currency !== 'string' ||
    !/^[A-Za-z]{3}$/.test(value.currency.trim()) ||
    !Number.isInteger(value.exponent) ||
    (value.exponent as number) < 0 ||
    (value.exponent as number) > 20
  ) {
    return undefined
  }
  return {
    amountMinor: value.amountMinor as number,
    currency: value.currency.trim(),
    exponent: value.exponent as number,
  }
}

export function normalizeSidebarState(raw: unknown): SidebarState {
  if (!isRecord(raw)) return { ...DEFAULT_SIDEBAR_STATE }

  const main: SidebarState['main'] = { quota: null }
  if (isRecord(raw.main)) {
    const m = raw.main
    main.quota = normalizeAccountQuota(m.quota)
    if (typeof m.enabled === 'boolean') main.enabled = m.enabled
    if (typeof m.stateLine === 'string') main.stateLine = m.stateLine
    if (m.quotaDated === true) main.quotaDated = true
    if (typeof m.tierLabel === 'string' && m.tierLabel.trim()) {
      main.tierLabel = m.tierLabel.trim()
    }
    if (typeof m.quotaBackedOff === 'boolean')
      main.quotaBackedOff = m.quotaBackedOff
    // Only finite numbers are display data: the OpenCode 2 RPC boundary
    // refuses NaN and Infinity, so they are dropped like any wrong type.
    if (isFiniteNumber(m.quotaBackoffUntil)) {
      main.quotaBackoffUntil = m.quotaBackoffUntil
    }
    if (typeof m.refreshBackedOff === 'boolean')
      main.refreshBackedOff = m.refreshBackedOff
    if (isFiniteNumber(m.refreshBackoffUntil)) {
      main.refreshBackoffUntil = m.refreshBackoffUntil
    }
  }

  const fallbacks: SidebarAccountState[] = Array.isArray(raw.fallbacks)
    ? raw.fallbacks
        .filter(isRecord)
        .filter((entry) => typeof entry.id === 'string')
        .map(
          (entry): SidebarAccountState => ({
            id: entry.id as string,
            ...(typeof entry.label === 'string' && { label: entry.label }),
            quota: normalizeAccountQuota(entry.quota),
            enabled: typeof entry.enabled === 'boolean' ? entry.enabled : false,
            ...(typeof entry.stateLine === 'string' && {
              stateLine: entry.stateLine,
            }),
            ...(entry.quotaDated === true && { quotaDated: true }),
            needsReauth:
              typeof entry.needsReauth === 'boolean'
                ? entry.needsReauth
                : false,
            ...(entry.vaultReauth === true && { vaultReauth: true }),
            ...(entry.vaultServed === true && { vaultServed: true }),
            ...(typeof entry.custodyState === 'string' && {
              custodyState:
                entry.custodyState as SidebarAccountState['custodyState'],
            }),
            ...(typeof entry.tierLabel === 'string' &&
              entry.tierLabel.trim() && { tierLabel: entry.tierLabel.trim() }),
          }),
        )
    : []

  let relay: SidebarState['relay'] = null
  if (isRecord(raw.relay)) {
    const r = raw.relay
    if (typeof r.enabled === 'boolean' && typeof r.transport === 'string') {
      relay = { enabled: r.enabled, transport: r.transport }
    }
  }

  let cacheKeep: SidebarState['cacheKeep']
  if (isRecord(raw.cacheKeep)) {
    const ck = raw.cacheKeep
    if (typeof ck.enabled === 'boolean') {
      cacheKeep = {
        enabled: ck.enabled,
        ...(typeof ck.window === 'string' && { window: ck.window }),
        ...(isFiniteNumber(ck.trackedSessions) && {
          trackedSessions: ck.trackedSessions,
        }),
      }
    }
  }

  const fableRecoveries: FableRecoverySidebarState[] = Array.isArray(
    raw.fableRecoveries,
  )
    ? raw.fableRecoveries
        .filter(isRecord)
        .flatMap((recovery): FableRecoverySidebarState[] => {
          if (
            typeof recovery.sessionId !== 'string' ||
            (recovery.mode !== 'opus' &&
              recovery.mode !== 'fable' &&
              recovery.mode !== 'server') ||
            typeof recovery.remaining !== 'number' ||
            !Number.isFinite(recovery.remaining) ||
            typeof recovery.changedAt !== 'number' ||
            !Number.isFinite(recovery.changedAt)
          )
            return []
          return [
            {
              sessionId: recovery.sessionId,
              mode: recovery.mode,
              remaining: Math.max(0, Math.floor(recovery.remaining)),
              changedAt: recovery.changedAt,
              ...(typeof recovery.requestedModelId === 'string' && {
                requestedModelId: recovery.requestedModelId,
              }),
              ...(typeof recovery.targetModelId === 'string' && {
                targetModelId: recovery.targetModelId,
              }),
              ...(typeof recovery.category === 'string' && {
                category: recovery.category,
              }),
            },
          ]
        })
    : []

  const prime = normalizePrimeSection(raw.prime)

  return {
    main,
    fallbacks,
    ...(typeof raw.activeId === 'string' && { activeId: raw.activeId }),
    route:
      typeof raw.route === 'string' ? raw.route : DEFAULT_SIDEBAR_STATE.route,
    relay,
    fastMode:
      typeof raw.fastMode === 'boolean'
        ? raw.fastMode
        : DEFAULT_SIDEBAR_STATE.fastMode,
    ...(cacheKeep && { cacheKeep }),
    ...(prime && { prime }),
    ...(fableRecoveries.length > 0 && { fableRecoveries }),
    lastUpdated: isFiniteNumber(raw.lastUpdated) ? raw.lastUpdated : 0,
  }
}

let writeChain: Promise<void> = Promise.resolve()

// Wait through ordinary contention while staying below the 2s stale-eviction window.
const SIDEBAR_LOCK_BUDGET_MS = 1_000
const SIDEBAR_LOCK_STALE_MS = 2_000
const SIDEBAR_LOCK_RETRY_MIN_MS = 5
const SIDEBAR_LOCK_RETRY_MAX_MS = 15

interface SidebarStateWriteTestHooks {
  onEnqueue?: (routingAuthoritative: boolean) => void
  afterMergeRead?: (stateFile: string) => void | Promise<void>
  beforeRename?: (stateFile: string, tempFile: string) => void | Promise<void>
  afterRename?: (stateFile: string) => void | Promise<void>
  afterStaleLockStat?: (lockDir: string) => void | Promise<void>
  onStaleLockClaimed?: (lockDir: string) => void | Promise<void>
  onLockAcquired?: (lockDir: string) => void | Promise<void>
  beforeReleaseDirectoryRemoval?: (lockDir: string) => void | Promise<void>
  lockBudgetMs?: number
  lockRetryMinMs?: number
  lockRetryMaxMs?: number
}

const sidebarStateWriteTestHooks = new Map<string, SidebarStateWriteTestHooks>()

export function __setSidebarStateWriteTestHooks(
  hooks: SidebarStateWriteTestHooks | null,
  stateFile = getSidebarStateFile(),
): void {
  if (hooks) sidebarStateWriteTestHooks.set(stateFile, hooks)
  else sidebarStateWriteTestHooks.delete(stateFile)
}

function sidebarStateWriteHooksFor(
  stateFile: string,
): SidebarStateWriteTestHooks | undefined {
  return sidebarStateWriteTestHooks.get(stateFile)
}

// Boot-routing test hooks live here rather than in index.ts: the plugin entry
// module must export nothing beyond the plugin factory — opencode's plugin
// loader treats extra entry-point exports as plugin candidates and fails to
// load the plugin (same incident class as the removed
// __setBootProfileHydrationForTest export).
export interface InitialSidebarRoutingTestHooks {
  beforeSidebarRead?: () => void | Promise<void>
  beforeStorageLoad?: () => void | Promise<void>
  afterStorageLoad?: () => void | Promise<void>
}

let initialSidebarRoutingTestHooks: InitialSidebarRoutingTestHooks | null = null

export function __setInitialSidebarRoutingTestHooks(
  hooks: InitialSidebarRoutingTestHooks | null,
): void {
  initialSidebarRoutingTestHooks = hooks
}

export function getInitialSidebarRoutingTestHooks(): InitialSidebarRoutingTestHooks | null {
  return initialSidebarRoutingTestHooks
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function acquireSidebarStateLock(stateFile: string): Promise<{
  release: () => Promise<void>
  ownsLock: () => Promise<boolean>
} | null> {
  const lockDir = `${stateFile}.lock`
  const testHooks = sidebarStateWriteHooksFor(stateFile)
  const budgetMs = testHooks?.lockBudgetMs ?? SIDEBAR_LOCK_BUDGET_MS
  const retryMinMs = testHooks?.lockRetryMinMs ?? SIDEBAR_LOCK_RETRY_MIN_MS
  const retryMaxMs = testHooks?.lockRetryMaxMs ?? SIDEBAR_LOCK_RETRY_MAX_MS
  const deadline = Date.now() + budgetMs

  while (true) {
    try {
      await mkdir(lockDir)
      const ownerId = randomUUID()
      const ownerFile = join(lockDir, ownerId)
      await writeFile(ownerFile, '', {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
      await testHooks?.onLockAcquired?.(lockDir)
      return {
        ownsLock: async () => {
          try {
            await stat(ownerFile)
            return true
          } catch {
            return false
          }
        },
        release: async () => {
          // Unlinking this acquisition's unique file makes the filesystem reject
          // a stale release after eviction handed the path to a successor.
          try {
            await unlink(ownerFile)
          } catch {
            return
          }
          await testHooks?.beforeReleaseDirectoryRemoval?.(lockDir)
          await rmdir(lockDir).catch(() => {})
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        logger.trace('sidebar', 'state lock unavailable; write skipped', {
          stateFile,
          error: error instanceof Error ? error.message : String(error),
        })
        return null
      }
    }

    try {
      const lockStat = await stat(lockDir)
      if (Date.now() - lockStat.mtimeMs > SIDEBAR_LOCK_STALE_MS) {
        await testHooks?.afterStaleLockStat?.(lockDir)
        const evictedLockDir = `${lockDir}.evict-${process.pid}-${randomUUID()}`
        try {
          await rename(lockDir, evictedLockDir)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
        await testHooks?.onStaleLockClaimed?.(lockDir)
        await rm(evictedLockDir, { recursive: true, force: true }).catch(
          () => {},
        )
        continue
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      logger.trace('sidebar', 'state lock inspection failed; write skipped', {
        stateFile,
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    }

    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) {
      logger.warn('sidebar', 'lock budget exhausted, write skipped', {
        stateFile,
        budgetMs,
      })
      return null
    }
    const jitterMs =
      retryMinMs + Math.floor(Math.random() * (retryMaxMs - retryMinMs + 1))
    await sleep(Math.min(jitterMs, remainingMs))
  }
}

export async function __acquireSidebarStateLockForTest(
  stateFile: string,
): Promise<(() => Promise<void>) | null> {
  return (await acquireSidebarStateLock(stateFile))?.release ?? null
}

async function writeSidebarStateAtomic(
  stateFile: string,
  state: SidebarState,
  ownsLock: () => Promise<boolean>,
): Promise<'written' | 'lock-lost-before-rename' | 'lock-lost-after-rename'> {
  const testHooks = sidebarStateWriteHooksFor(stateFile)
  const tempFile = `${stateFile}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tempFile, JSON.stringify(state), {
    encoding: 'utf8',
    mode: 0o600,
  })
  try {
    if (!(await ownsLock())) {
      logger.trace('sidebar', 'state lock lost before rename; write aborted', {
        stateFile,
      })
      await rm(tempFile, { force: true }).catch(() => {})
      return 'lock-lost-before-rename'
    }
    await testHooks?.beforeRename?.(stateFile, tempFile)
    // No production await separates this ownership fence from rename. A process
    // freeze between the adjacent syscalls remains possible, so rename is also
    // fenced from the other side below.
    if (!(await ownsLock())) {
      logger.trace('sidebar', 'state lock lost before rename; write aborted', {
        stateFile,
      })
      await rm(tempFile, { force: true }).catch(() => {})
      return 'lock-lost-before-rename'
    }
    await rename(tempFile, stateFile)
    // Look the hooks up again: a test may start listening while this write is
    // in flight, after reading the old file, and must still hear this rename.
    await sidebarStateWriteHooksFor(stateFile)?.afterRename?.(stateFile)
    if (!(await ownsLock())) return 'lock-lost-after-rename'
    return 'written'
  } catch (error) {
    await rm(tempFile, { force: true }).catch(() => {})
    throw error
  }
}

export async function getSidebarState(
  stateFile = getSidebarStateFile(),
): Promise<SidebarState> {
  try {
    const raw = await readFile(stateFile, 'utf8')
    return normalizeSidebarState(JSON.parse(raw))
  } catch {
    return DEFAULT_SIDEBAR_STATE
  }
}

export interface SidebarStateWriteOptions {
  routingAuthoritative?: boolean
  onError?: () => void
  resolvePreservedRouting?: (current: SidebarState) =>
    | (Pick<SidebarState, 'activeId' | 'route'> & {
        state?: SidebarState
      })
    | undefined
    | Promise<
        | (Pick<SidebarState, 'activeId' | 'route'> & {
            state?: SidebarState
          })
        | undefined
      >
  onRoutingResolved?: (routing: {
    activeId: string | undefined
    route: string
  }) => void
}

export async function setSidebarState(
  state: SidebarState,
  stateFile = getSidebarStateFile(),
  options: SidebarStateWriteOptions = {},
): Promise<void> {
  writeChain = writeChain
    .then(async () => {
      // The default folder can also hold the log and account state, so create it
      // private. A path the user chose keeps ordinary folder permissions.
      await mkdir(dirname(stateFile), {
        recursive: true,
        ...(stateFile === getDefaultSidebarStateFile() && { mode: 0o700 }),
      })
      for (let attempt = 0; attempt < 2; attempt++) {
        const repairingPostRenameLoss = attempt === 1
        const lock = await acquireSidebarStateLock(stateFile)
        // Sidebar frames are display-only and refresh within seconds; dropping one
        // is safer than clobbering routing state that may stay authoritative until
        // another process handles its next request.
        if (!lock) {
          if (repairingPostRenameLoss) {
            logger.warn(
              'sidebar',
              'post-rename repair lock unavailable; write skipped',
              { stateFile },
            )
          }
          return
        }

        let stateToWrite = state
        let result:
          | 'written'
          | 'lock-lost-before-rename'
          | 'lock-lost-after-rename'
        try {
          if (options.routingAuthoritative === false) {
            const current = await getSidebarState(stateFile)
            const preservedRouting =
              await options.resolvePreservedRouting?.(current)
            if (preservedRouting) {
              const preservedState = preservedRouting.state ?? state
              stateToWrite = {
                ...preservedState,
                activeId: preservedRouting.activeId,
                route: preservedRouting.route,
                lastUpdated: Math.max(
                  preservedState.lastUpdated,
                  current.lastUpdated,
                ),
              }
            }
            await sidebarStateWriteHooksFor(stateFile)?.afterMergeRead?.(
              stateFile,
            )
          } else if (repairingPostRenameLoss) {
            const current = await getSidebarState(stateFile)
            // A successor owns its fresh account/quota and recovery snapshots;
            // this routing frame may only republish its decision and shared UI state.
            stateToWrite = {
              ...current,
              activeId: state.activeId,
              route: state.route,
              relay: state.relay,
              fastMode: state.fastMode,
              cacheKeep: state.cacheKeep,
              lastUpdated: Math.max(current.lastUpdated, state.lastUpdated),
            }
          }
          // The state file is a cross-process artifact; future account fields must fail closed.
          stateToWrite = normalizeSidebarState(stateToWrite)
          result = await writeSidebarStateAtomic(
            stateFile,
            stateToWrite,
            lock.ownsLock,
          )
        } finally {
          await lock.release()
        }

        if (result === 'lock-lost-after-rename') {
          if (repairingPostRenameLoss) {
            logger.warn(
              'sidebar',
              'post-rename repair lost lock; write skipped',
              { stateFile },
            )
            return
          }
          logger.warn(
            'sidebar',
            'state lock lost after rename; repairing write',
            {
              stateFile,
            },
          )
          continue
        }
        if (result === 'lock-lost-before-rename') return
        options.onRoutingResolved?.({
          activeId: stateToWrite.activeId,
          route: stateToWrite.route,
        })
        return
      }
    })
    .catch(() => {
      options.onError?.()
    })

  sidebarStateWriteHooksFor(stateFile)?.onEnqueue?.(
    options.routingAuthoritative !== false,
  )
  return writeChain
}

export async function drainSidebarWrites(): Promise<void> {
  return writeChain
}

// Resolve the currently-active account from activeId for the collapsed sidebar
// view. activeId === 'main' (or undefined/unmatched/disabled) → the main
// account; otherwise the enabled fallback whose id matches.
export function resolveActiveAccount(state: SidebarState): {
  id: string
  name: string
  quota: AccountQuota | null
  stateLine?: string
  quotaDated?: boolean
} {
  const activeId = state.activeId
  if (activeId && activeId !== 'main') {
    // A disabled fallback cannot remain the active route, even though vault
    // accounts stay visible in the expanded inventory while turned off.
    const fallback = state.fallbacks?.find(
      (account) => account.enabled && account.id === activeId,
    )
    if (fallback) {
      return {
        id: fallback.id,
        name: fallback.label ?? fallback.id,
        quota: fallback.quota,
        ...(fallback.stateLine && {
          stateLine: fallback.stateLine,
          quotaDated: fallback.quotaDated,
        }),
      }
    }
  }
  return {
    id: 'main',
    name: 'main',
    quota: state.main?.quota ?? null,
    ...(state.main?.stateLine && {
      stateLine: state.main.stateLine,
      quotaDated: state.main.quotaDated,
    }),
  }
}

/**
 * Pretty label for a recoverable-refusal source model.
 * Falls back to the raw id for unrecognized ids so the sidebar never goes
 * blank on a future model that has not yet been cataloged here.
 */
export function formatFallbackModelLabel(modelId: string | undefined): string {
  const row = resolveClaudeModelCapabilities(modelId)
  if (
    row?.id === 'claude-fable-5-2' ||
    row?.id === 'claude-mythos-5-2' ||
    row?.id === 'claude-opus-5-6' ||
    row?.id === 'claude-sonnet-5-6'
  )
    return row.name.replace(/^Claude /, '')
  if (
    modelId === 'claude-mythos-5-1' ||
    modelId?.startsWith('claude-mythos-5-1-')
  )
    return 'Mythos 5.1'
  if (
    modelId === 'claude-fable-5-1' ||
    modelId?.startsWith('claude-fable-5-1-')
  )
    return 'Fable 5.1'
  if (modelId === 'claude-fable-5' || modelId?.startsWith('claude-fable-5-'))
    return 'Fable 5'
  if (modelId === 'claude-opus-5-5' || modelId?.startsWith('claude-opus-5-5-'))
    return 'Opus 5.5'
  if (modelId === 'claude-opus-5' || modelId?.startsWith('claude-opus-5-'))
    return 'Opus 5'
  if (modelId === 'claude-opus-4-8' || modelId?.startsWith('claude-opus-4-8-'))
    return 'Opus 4.8'
  return modelId ?? 'Fable 5'
}

export function formatPrimeTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function formatPrimeCost(value: number): string {
  if (value === 0) return '0'
  if (value < 0.0001) return value.toExponential(2)
  return value.toFixed(Math.min(6, Math.max(0, 4)))
}

export function formatPrimeAccountValue(
  account: PrimeSidebarAccountState,
  now = Date.now(),
): {
  text: string
  hasError: boolean
} {
  if (account.lastResult === 'error') {
    return { text: 'err', hasError: true }
  }
  if (account.lastResult === 'skipped') {
    return { text: 'skip', hasError: false }
  }
  if (account.nextDueAt && account.nextDueAt > now) {
    return { text: formatPrimeTime(account.nextDueAt), hasError: false }
  }
  if (account.lastPrimedAt) {
    return {
      text: `primed ${formatPrimeTime(account.lastPrimedAt)} \u2713`,
      hasError: false,
    }
  }
  if (account.usage?.count) {
    return {
      text: `\u2713 ${account.usage.count} \u2248 $${formatPrimeCost(account.estimatedCostUsd ?? 0)}`,
      hasError: false,
    }
  }
  return { text: '\u2014', hasError: false }
}

export function getFableRecoverySummary(
  state: SidebarState,
  sessionId: string,
): string | undefined {
  const recovery = state.fableRecoveries?.find(
    (candidate) => candidate.sessionId === sessionId,
  )
  if (!recovery) return undefined
  if (recovery.mode === 'fable') {
    return `${formatFallbackModelLabel(recovery.requestedModelId)} · restored`
  }
  if (recovery.mode === 'server') {
    return `${formatFallbackModelLabel(recovery.requestedModelId)}→${formatFallbackModelLabel(recovery.targetModelId)} · safety`
  }
  if (recovery.category && recovery.targetModelId) {
    return `${formatFallbackModelLabel(recovery.requestedModelId)}→${formatFallbackModelLabel(recovery.targetModelId)} · ${recovery.category} · ${recovery.remaining} left`
  }
  return `Opus 4.8 · ${recovery.remaining} left`
}

/** Keep full shared names when they fit; truncate only to preserve row columns. */
export function formatQuotaRowLabel(name: string, width = 10): string {
  if (width <= 0) return ''
  let label = name
  if (Bun.stringWidth(label) > width) {
    label = ''
    for (const character of name) {
      if (Bun.stringWidth(label + character) > width - 1) break
      label += character
    }
    label += '…'
  }
  return label + ' '.repeat(Math.max(0, width - Bun.stringWidth(label)))
}

/**
 * The short names model-scoped rows read under, in the order of `quota.scoped`:
 * each window part's `short`, the same label common-auth's narrow one-line
 * form uses (`Fa` for Fable; models whose short names would collide are
 * extended until they differ, as `Fabl` and `Fabr`), so the expanded rows and
 * the collapsed line agree. Short names are worked out over every model window
 * in the reading, so all scoped windows are projected together. A part is
 * matched to its window by the window's title, which is the name a
 * model-scoped part carries; a window with no part keeps its title.
 */
export function scopedQuotaShortNames(
  quota: Pick<AccountQuota, 'scoped'> | null | undefined,
  now = Date.now(),
): string[] {
  const scoped = quota?.scoped ?? []
  if (!scoped.length) return []
  const { windows } = quotaWindowParts(
    quotaDisplayProjection({ scoped }, now),
    { now },
  )
  return scoped.map(
    (window) =>
      windows.find(
        (part) => part.kind === 'window' && part.name === window.title,
      )?.short || window.title,
  )
}

/**
 * The width of the quota rows' label column: the longest label any of these
 * accounts shows. `5h` and `7d` always show, so it is at least 2.
 */
export function quotaLabelColumnWidth(
  quotas: readonly (AccountQuota | null | undefined)[],
  now = Date.now(),
): number {
  return Math.max(
    2,
    ...quotas.flatMap((quota) =>
      scopedQuotaShortNames(quota, now).map((name) => Bun.stringWidth(name)),
    ),
  )
}

/** The narrowest a quota row's bar shrinks to. */
export const QUOTA_BAR_MIN_CELLS = 3

export interface QuotaRowFit {
  /** Bar cells to draw. */
  barCells: number
  /** The reset text to draw at the right edge, or undefined for none. */
  reset?: string
}

/**
 * Fits one quota row into `width` cells. The row reads `label bar figure` on
 * the left and the reset at the right edge, with a one-cell gap before the
 * reset that the caller always draws. When the full row is too wide, the
 * reset is dropped first, so the figure (the percent left) is never cut to
 * keep it; then the bar shrinks, down to `QUOTA_BAR_MIN_CELLS`. A row still
 * too wide at that point keeps the minimum bar and is cut at the right edge
 * by the caller's no-wrap text, which cuts the figure's end. Without a
 * measured width the full row is used.
 */
export function fitQuotaRow(input: {
  width: number | undefined
  labelWidth: number
  barWidth: number
  /** The figure with any binding marker, such as `97% left •`. */
  figure: string
  reset?: string
}): QuotaRowFit {
  const { width, labelWidth, barWidth, figure, reset } = input
  const full: QuotaRowFit = { barCells: barWidth, reset: reset || undefined }
  if (width === undefined) return full
  const cells = (fit: QuotaRowFit) =>
    labelWidth +
    1 +
    (fit.barCells > 0 ? fit.barCells + 1 : 0) +
    Bun.stringWidth(figure) +
    (fit.reset ? 1 + Bun.stringWidth(fit.reset) : 0)
  const minimum = Math.min(QUOTA_BAR_MIN_CELLS, barWidth)
  const candidates: QuotaRowFit[] = [full]
  for (let barCells = barWidth; barCells >= minimum; barCells--) {
    candidates.push({ barCells })
  }
  return candidates.find((fit) => cells(fit) <= width) ?? { barCells: minimum }
}

/**
 * The pacing subline for a window that is off pace: `deficit 12% · out in
 * 1d23h` for a deficit that runs out before the reset, otherwise the delta
 * and `lasts to reset` (`reserve 4% · lasts to reset`). A window already at
 * 0% left is used up until its reset (`used up · resets in 2h10m`, with no
 * deficit percentage and no `out in` clause). A runout under a minute away
 * reads `out in <1m`, never `out in now`. When the line is wider than `width`
 * cells it is cut to fit and ends in `…` rather than wrapping. Null when
 * there is no pacing or the window is on pace.
 */
export function fitPaceLine(
  pacing: QuotaPacing | null,
  width: number | undefined,
  runsOutIn: string | undefined,
  resetIn?: string | undefined,
  remainingPercent?: number | undefined,
): string | null {
  if (!pacing || pacing.state === 'on-pace') return null
  // An exhausted window reports its deficit as a large percentage with a
  // runout of `now`, which reads as broken wording. The percentage no longer
  // means anything once nothing is left, so the line names the state instead.
  const exhausted = remainingPercent !== undefined && remainingPercent <= 0
  // A projected runout under a minute away is not `now` while quota remains.
  const normalizedRunsOutIn =
    runsOutIn === 'now' || runsOutIn === '0m' ? '<1m' : runsOutIn
  const head = `${pacing.state} ${Math.round(Math.abs(pacing.deltaPercent))}%`
  const line = exhausted
    ? resetIn
      ? `used up \u00b7 resets in ${resetIn}`
      : 'used up'
    : normalizedRunsOutIn
      ? `${head} \u00b7 out in ${normalizedRunsOutIn}`
      : `${head} \u00b7 lasts to reset`
  if (width === undefined || Bun.stringWidth(line) <= width) return line
  if (width <= 0) return ''
  let cut = ''
  for (const character of line) {
    if (Bun.stringWidth(cut + character) > width - 1) break
    cut += character
  }
  return `${cut.trimEnd()}\u2026`
}

export function getCollapsedQuotaSummary(
  quota: AccountQuota | null,
  now = Date.now(),
): {
  fiveHourUsedPercent: number | null
  sevenDayUsedPercent: number | null
  scopedUsedPercents: number[]
  text: string | null
  stale: boolean
} {
  const fiveHourUsedPercent = quota?.five_hour?.usedPercent ?? null
  const sevenDayUsedPercent = quota?.seven_day?.usedPercent ?? null
  const scoped = quota?.scoped ?? []
  const scopedUsedPercents = scoped.map((window) => window.usedPercent)
  if (
    !quota ||
    (fiveHourUsedPercent == null &&
      sevenDayUsedPercent == null &&
      scoped.length === 0 &&
      !quota.extraUsage)
  ) {
    return {
      fiveHourUsedPercent,
      sevenDayUsedPercent,
      scopedUsedPercents,
      text: null,
      stale: false,
    }
  }

  const projection = quotaDisplayProjection(quota, now)
  return {
    fiveHourUsedPercent,
    sevenDayUsedPercent,
    scopedUsedPercents,
    // The narrow form leaves out the reading's age to stay on one line, so
    // a stale reading is dimmed instead of labelled.
    text: formatQuota(projection, { now, form: 'narrow' }),
    stale: isQuotaStale(projection, { now }),
  }
}

export function getCollapsedAccounts(
  state: SidebarState,
  showFallbacks = true,
) {
  // Before any request no account is active; do not mark main as serving.
  const activeId =
    state.activeId === undefined ? undefined : resolveActiveAccount(state).id
  return [
    {
      id: 'main',
      name: 'main',
      quota: state.main?.quota ?? null,
      quotaDated: state.main?.quotaDated,
      active: activeId === 'main',
      blocked: state.main?.enabled === false || Boolean(state.main?.stateLine),
    },
    ...(showFallbacks
      ? (state.fallbacks ?? [])
          .filter(
            (account) =>
              account.enabled ||
              (account.custodyState && account.custodyState !== 'off'),
          )
          .map((account) => ({
            id: account.id,
            name: account.label ?? account.id,
            quota: account.quota,
            quotaDated: account.quotaDated,
            active: activeId === account.id,
            blocked:
              !account.enabled ||
              Boolean(account.stateLine) ||
              account.needsReauth ||
              account.vaultReauth === true ||
              (account.custodyState != null &&
                account.custodyState !== 'off' &&
                account.custodyState !== 'on-vault-served'),
          }))
      : []),
  ]
}

export const FIVE_HOUR_MS = 5 * 60 * 60 * 1000
export const SEVEN_DAY_MS = 7 * 24 * 60 * 60 * 1000

const PACING_MIN_ELAPSED_MS = 5 * 60 * 1000
const PACING_MIN_ELAPSED_FRACTION = 0.01
const ON_PACE_DELTA = 1

export interface QuotaPacing {
  pacePercent: number
  deltaPercent: number
  state: 'deficit' | 'reserve' | 'on-pace'
  runsOutAt: string | null
}

// Even-burn pacing for a quota window. The window start is inferred from the
// reset timestamp minus the window length. Two metrics: deltaPercent compares
// usage against a uniform burn-down (positive = deficit), and runsOutAt
// projects the current average burn rate forward — null means the window
// lasts until reset at that rate. Returns null when there is no reset
// timestamp or the elapsed time is too small to give a meaningful rate.
export function computeQuotaPacing(
  window: QuotaWindow,
  windowMs: number,
  now: number,
): QuotaPacing | null {
  if (!window.resetsAt) return null
  const resetsAt = parseQuotaResetTime(window.resetsAt)
  if (!Number.isFinite(resetsAt)) return null
  const start = resetsAt - windowMs
  const elapsed = now - start
  if (elapsed < PACING_MIN_ELAPSED_MS) return null
  if (elapsed < windowMs * PACING_MIN_ELAPSED_FRACTION) return null
  if (elapsed >= windowMs) return null

  const used = window.usedPercent
  const pacePercent = Math.min(Math.max((elapsed / windowMs) * 100, 0), 100)
  const deltaPercent = used - pacePercent
  const state =
    Math.abs(deltaPercent) < ON_PACE_DELTA
      ? 'on-pace'
      : deltaPercent > 0
        ? 'deficit'
        : 'reserve'

  let runsOutAt: string | null = null
  if (used > 0) {
    const msToFull = (elapsed * 100) / used
    const runOut = start + msToFull
    if (runOut < resetsAt) runsOutAt = new Date(runOut).toISOString()
  }

  return { pacePercent, deltaPercent, state, runsOutAt }
}
