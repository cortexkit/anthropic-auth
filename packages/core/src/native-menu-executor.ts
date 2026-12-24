import { types as utilTypes } from 'node:util'
import type { ClaudePlanChoice } from './claude-plan-warning.ts'
import {
  isNativeMenuLocalCustodyAction,
  isNativeMenuVaultCustodyAction,
  listNativeMenuActions,
  type NativeMenuAction,
  type NativeMenuActionId,
  type NativeMenuCacheMode,
  type NativeMenuCustodyMode,
  type NativeMenuHost,
  type NativeMenuLogLevel,
  type NativeMenuMaxSameAccountWait,
  type NativeMenuParameter,
  type NativeMenuParameterId,
  type NativeMenuRefusalCode,
  type NativeMenuRoutingMode,
} from './native-menu-model.ts'
import { isVaultHosted } from './native-vault-host.ts'

/**
 * Typed input checking and safety gating for native menu actions.
 *
 * The menu model in native-menu-model.ts only describes actions. This module
 * checks the values a menu collected against that description and the
 * existing command parsers' rules, applies the safety rules (headless refusal,
 * confirmation, session requirement, cancellation before dispatch), and then
 * hands one validated request to a host-provided capability. The capability
 * performs the real effect; this module performs no I/O, retries, or
 * background work, and it does not render a menu or collect input.
 */

/**
 * One killswitch threshold row. The fields match the `/claude-killswitch set`
 * entries, but `account` is taken as structured data, not command text.
 */
export type NativeMenuKillswitchEntry = {
  /**
   * An opaque account ID, passed on exactly as given, or the `main` / `all`
   * selector. Native route IDs such as `vault:oauth:...` contain colons, so a
   * menu that collects entries as text must keep the IDs whole rather than
   * split them with the legacy command's `account:fh,sd` delimiters.
   */
  readonly account: string
  /** Five-hour remaining-percent threshold. */
  readonly fh: number
  /** Seven-day remaining-percent threshold. */
  readonly sd: number
  /** Optional model-scoped remaining-percent threshold. */
  readonly scoped?: number
}

/** Values for an action that takes no parameters: no key is accepted. */
export type NativeMenuNoValues = { readonly [key: string]: never }

/**
 * The values each action accepts. Optional inputs may be left out or sent as
 * `null`, which is how a menu reports an input left empty.
 */
export type NativeMenuActionValues = {
  readonly enable: { readonly id: string }
  readonly disable: { readonly id: string }
  readonly remove: { readonly id: string }
  readonly 'move-up': { readonly id: string }
  readonly 'move-down': { readonly id: string }
  readonly 'reset-backoff': NativeMenuNoValues
  readonly 'enrollment-reset': NativeMenuNoValues
  readonly 'add-apikey': {
    readonly apiKey: string
    readonly label?: string | null
    readonly baseURL?: string | null
    readonly authHeader?: 'authorization-bearer' | 'x-api-key' | null
  }
  /**
   * The answer to the warning shown before a sign-in with a Claude plan. Only
   * `sign-in`, or no answer from an older menu, reaches the host capability.
   * While the warning is off, the action takes no values and refuses this one.
   */
  readonly 'add-oauth-start': {
    readonly claudePlan?: ClaudePlanChoice | null
  }
  readonly 'add-oauth-finish': {
    readonly code: string
    readonly label?: string | null
  }
  readonly 'custody-mode': { readonly mode: NativeMenuCustodyMode }
  readonly 'vault-disconnect': NativeMenuNoValues
  readonly 'quota-refresh': NativeMenuNoValues
  readonly 'routing-mode': { readonly mode: NativeMenuRoutingMode }
  readonly 'routing-max-same-account-wait': {
    readonly maxSameAccountWait: NativeMenuMaxSameAccountWait
  }
  readonly 'routing-reset': NativeMenuNoValues
  readonly 'killswitch-on': NativeMenuNoValues
  readonly 'killswitch-off': NativeMenuNoValues
  readonly 'killswitch-set': {
    readonly entries: readonly NativeMenuKillswitchEntry[]
  }
  readonly 'cache-on': NativeMenuNoValues
  readonly 'cache-off': NativeMenuNoValues
  readonly 'cache-mode': { readonly mode: NativeMenuCacheMode }
  readonly 'cachekeep-always': NativeMenuNoValues
  readonly 'cachekeep-off': NativeMenuNoValues
  readonly 'cachekeep-window': {
    readonly startHour: number
    readonly endHour: number
  }
  readonly 'cachekeep-subagents': { readonly enabled: 'on' | 'off' }
  readonly 'dump-on': NativeMenuNoValues
  readonly 'dump-off': NativeMenuNoValues
  readonly 'logging-level': { readonly level: NativeMenuLogLevel }
  readonly 'fast-on': NativeMenuNoValues
  readonly 'fast-off': NativeMenuNoValues
  readonly 'prime-on': NativeMenuNoValues
  readonly 'prime-off': NativeMenuNoValues
  readonly 'start-fire': NativeMenuNoValues
}

/** A menu request as the shared UI hands it over, before any checking. */
export type NativeMenuRequest = {
  [Id in NativeMenuActionId]: Record<
    never,
    never
  > extends NativeMenuActionValues[Id]
    ? { readonly action: Id; readonly values?: NativeMenuActionValues[Id] }
    : { readonly action: Id; readonly values: NativeMenuActionValues[Id] }
}[NativeMenuActionId]

/**
 * Actions whose effect belongs to one conversation: routing reset clears that
 * session's sticky assignment, lane start fires inside that session, and the
 * OAuth start/finish pair keeps its pending sign-in state per session.
 */
export type NativeMenuSessionActionId =
  'routing-reset' | 'start-fire' | 'add-oauth-start' | 'add-oauth-finish'

/**
 * Custody changes are offline setup steps, and vault disconnect goes through
 * the host's own disconnect capability, so neither is dispatched.
 */
export type NativeMenuDispatchActionId = Exclude<
  NativeMenuActionId,
  'custody-mode' | 'vault-disconnect'
>

/** Checked values: empty optional inputs are left out instead of `null`. */
export type NativeMenuDispatchValues<Id extends NativeMenuDispatchActionId> = {
  readonly [Key in keyof NativeMenuActionValues[Id]]: Exclude<
    NativeMenuActionValues[Id][Key],
    null
  >
}

/** A fully checked request, the only thing a host capability receives. */
export type NativeMenuDispatchRequest = {
  [Id in NativeMenuDispatchActionId]: {
    readonly action: Id
    readonly values: NativeMenuDispatchValues<Id>
  } & (Id extends NativeMenuSessionActionId
    ? { readonly sessionId: string }
    : { readonly sessionId?: never })
}[NativeMenuDispatchActionId]

export type NativeMenuDispatchOptions = {
  /** The caller's signal, passed on so a long capability may stop early. */
  readonly signal?: AbortSignal
}

/** What the host capability reports after it ran. */
export type NativeMenuCapabilityOutcome = {
  readonly ok: boolean
  readonly text: string
}

/**
 * The host capability that performs the real effect for a checked request.
 * It must accept every dispatchable action; a callback written for only some
 * actions does not satisfy this type.
 */
export type NativeMenuDispatch = (
  request: NativeMenuDispatchRequest,
  options: NativeMenuDispatchOptions,
) => Promise<NativeMenuCapabilityOutcome>

export type NativeMenuExecutorOptions = {
  readonly host: NativeMenuHost
  readonly dispatch: NativeMenuDispatch
  /**
   * Ends this host's vault enrollment. Without it the executor does not offer
   * vault-disconnect and refuses it as unsupported.
   */
  readonly disconnectVault?: NativeVaultDisconnect
  /**
   * Whether the OAuth sign-in asks about the Claude plan first. Left out, the
   * menu model decides.
   */
  readonly claudePlanWarning?: boolean
}

/**
 * What a host's vault disconnect reports. `disconnected`: the host is back in
 * local custody. `idle`: no active enrollment remains. Pi's vault placeholder
 * is cleared in either case, but no discarded sign-in is restored.
 * `busy`: another process holds the enrollment lock and disconnect could not finish.
 */
export type NativeVaultDisconnectResult = 'disconnected' | 'idle' | 'busy'

/** The host capability that disconnects this host from the vault. */
export type NativeVaultDisconnect = (
  options: NativeMenuDispatchOptions,
) => Promise<NativeVaultDisconnectResult>

/** Facts about the invocation that the safety rules depend on. */
export type NativeMenuExecutionContext = {
  /** False when no person can answer prompts (a headless or scripted run). */
  readonly interactive: boolean
  /**
   * The host's credential custody, read just before this request. Under
   * claustrum custody the vault owns every account, so actions listed in
   * NATIVE_MENU_LOCAL_CUSTODY_ACTION_IDS are refused before dispatch. Under
   * local custody there is no enrollment to end, so vault disconnect is
   * refused. There is no default: a context without a valid mode is refused.
   */
  readonly custodyMode: NativeMenuCustodyMode
  /** True once the person confirmed an action that requires confirmation. */
  readonly confirmed?: boolean
  /** The conversation the request came from, when the host has one. */
  readonly sessionId?: string
  readonly signal?: AbortSignal
}

export type NativeMenuExecutorRefusalCode =
  | NativeMenuRefusalCode
  | 'invalid-request'
  | 'invalid-context'
  | 'unsupported-action'
  | 'unknown-parameter'
  | 'missing-parameter'
  | 'invalid-parameter'
  | 'confirmation-required'
  | 'session-required'
  | 'aborted'
  /** The host is connected to the vault, which owns its accounts. */
  | 'vault-managed'
  /** The host is not connected to the vault, so there is nothing to end. */
  | 'vault-not-connected'

export type NativeMenuExecutionResult =
  | {
      /** The capability ran; `ok` and `text` are what it reported. */
      readonly status: 'executed'
      readonly action: NativeMenuDispatchActionId
      readonly ok: boolean
      readonly text: string
    }
  | {
      /**
       * The capability was called but threw, rejected, or returned something
       * unreadable. Whether its effect happened is unknown.
       */
      readonly status: 'failed'
      readonly action: NativeMenuDispatchActionId | 'vault-disconnect'
      readonly code:
        | 'execution-failed'
        | 'invalid-outcome'
        | 'disconnect-unsafe-file'
        | 'disconnect-wrong-consumer'
        | 'disconnect-pi-recovery'
        | 'disconnect-busy'
        | 'disconnect-io'
    }
  | {
      /** The host's disconnect capability ran and reported this result. */
      readonly status: 'disconnect'
      readonly action: 'vault-disconnect'
      readonly result: NativeVaultDisconnectResult
    }
  | {
      /** Offline custody setup steps; nothing was changed. */
      readonly status: 'guidance'
      readonly action: 'custody-mode'
      readonly mode: NativeMenuCustodyMode
      readonly instructions: readonly string[]
    }
  | {
      /**
       * The person chose an API key over signing in with a Claude plan.
       * Nothing was dispatched.
       */
      readonly status: 'use-api-key'
      readonly action: 'add-oauth-start'
    }
  | {
      /** Nothing was dispatched. */
      readonly status: 'refused'
      readonly code: NativeMenuExecutorRefusalCode
      readonly action?: NativeMenuActionId
      readonly parameter?: NativeMenuParameterId
    }

export type NativeMenuExecutor = {
  readonly execute: (
    request: NativeMenuRequest,
    context: NativeMenuExecutionContext,
  ) => Promise<NativeMenuExecutionResult>
}

const SESSION_ACTIONS: ReadonlySet<NativeMenuActionId> =
  new Set<NativeMenuActionId>([
    'routing-reset',
    'start-fire',
    'add-oauth-start',
    'add-oauth-finish',
  ])

const HOSTS: ReadonlySet<unknown> = new Set<NativeMenuHost>(['opencode', 'pi'])

// Capture AbortSignal.prototype.aborted once so cancellation checks do not
// invoke a caller-defined property getter.
const readAborted = Object.getOwnPropertyDescriptor(
  AbortSignal.prototype,
  'aborted',
)?.get

type Refusal = Extract<NativeMenuExecutionResult, { status: 'refused' }>

function refused(
  code: NativeMenuExecutorRefusalCode,
  action?: NativeMenuActionId,
  parameter?: NativeMenuParameterId,
): Refusal {
  return Object.freeze({
    status: 'refused',
    code,
    ...(action !== undefined ? { action } : {}),
    ...(parameter !== undefined ? { parameter } : {}),
  })
}

/**
 * Reads own data fields of a plain object without running caller code.
 * Proxies are rejected before any reflection, because even asking a proxy for
 * its prototype or keys runs its traps. Accessors, symbol keys, and objects
 * with another prototype are rejected rather than read. Returns `unknown-key`
 * when the object is well formed but carries a field outside `allowed`.
 */
function readPlain(
  value: unknown,
  allowed: readonly string[],
): Map<string, unknown> | 'malformed' | 'unknown-key' {
  if (value === null || typeof value !== 'object') return 'malformed'
  if (utilTypes.isProxy(value)) return 'malformed'
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return 'malformed'
  const fields = new Map<string, unknown>()
  let unknownKey = false
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return 'malformed'
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return 'malformed'
    if (!allowed.includes(key)) unknownKey = true
    else fields.set(key, descriptor.value)
  }
  return unknownKey ? 'unknown-key' : fields
}

/** Reads a dense plain array's elements without running caller code. */
function readArray(value: unknown): unknown[] | undefined {
  if (value === null || typeof value !== 'object') return undefined
  if (utilTypes.isProxy(value)) return undefined
  if (!Array.isArray(value)) return undefined
  if (Object.getPrototypeOf(value) !== Array.prototype) return undefined
  const lengthDescriptor = Reflect.getOwnPropertyDescriptor(value, 'length')
  const length = lengthDescriptor?.value
  if (typeof length !== 'number') return undefined
  const keys = Reflect.ownKeys(value)
  // Exactly the indices plus `length`: no holes, no extra or symbol keys.
  if (keys.length !== length + 1) return undefined
  const items: unknown[] = []
  for (let index = 0; index < length; index++) {
    const descriptor = Reflect.getOwnPropertyDescriptor(value, String(index))
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return undefined
    items.push(descriptor.value)
  }
  return items
}

function hasContent(value: string): boolean {
  return /\S/.test(value)
}

/**
 * Non-negative safe integers, excluding -0: the values the command parsers
 * produce from digit-only text. No upper bound is applied, because the
 * killswitch parser applies none.
 */
function isDigitInteger(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    !Object.is(value, -0)
  )
}

/**
 * Whole-hour values 0 through 23, matching `/claude-cachekeep HH-HH`.
 */
function isHour(value: unknown): value is number {
  return isDigitInteger(value) && value <= 23
}

/**
 * Accept HTTP/HTTPS URLs without embedded credentials, as account creation
 * does. Keep this check local to avoid importing accounts.ts and its storage
 * dependencies into the pure menu executor.
 */
function isApiBaseURL(value: string): boolean {
  try {
    const url = new URL(value.trim())
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password
    )
  } catch {
    return false
  }
}

/**
 * Pass a non-blank account ID or the main/all selector unchanged; the host
 * decides whether the account exists. Unlike `/claude-killswitch set` text
 * syntax, structured entries need no colon delimiter. Vault route IDs such
 * as vault:oauth:anthropic:work therefore remain valid IDs.
 */
function isKillswitchAccount(value: unknown): value is string {
  return typeof value === 'string' && hasContent(value)
}

const ENTRY_KEYS = ['account', 'fh', 'sd', 'scoped'] as const

function readKillswitchEntries(
  value: unknown,
): readonly NativeMenuKillswitchEntry[] | undefined {
  const items = readArray(value)
  // Setting quota thresholds needs at least one account entry, matching the
  // `/claude-killswitch set` command's refusal of an empty update.
  if (!items || items.length === 0) return undefined
  const entries: NativeMenuKillswitchEntry[] = []
  for (const item of items) {
    const fields = readPlain(item, ENTRY_KEYS)
    if (!(fields instanceof Map)) return undefined
    const account = fields.get('account')
    const fh = fields.get('fh')
    const sd = fields.get('sd')
    const scoped = fields.get('scoped')
    if (!isKillswitchAccount(account)) return undefined
    if (!isDigitInteger(fh) || !isDigitInteger(sd)) return undefined
    if (scoped !== undefined && !isDigitInteger(scoped)) return undefined
    entries.push(
      Object.freeze(
        scoped === undefined
          ? { account, fh, sd }
          : { account, fh, sd, scoped },
      ),
    )
  }
  return Object.freeze(entries)
}

type ParameterCheck =
  | { readonly ok: true; readonly present: boolean; readonly value?: unknown }
  | {
      readonly ok: false
      readonly code: 'missing-parameter' | 'invalid-parameter'
    }

const missing = { ok: false, code: 'missing-parameter' } as const
const invalid = { ok: false, code: 'invalid-parameter' } as const
const absent = { ok: true, present: false } as const

function accept(value: unknown): ParameterCheck {
  return { ok: true, present: true, value }
}

// Error codes name the parameter only; no submitted value is ever echoed, so
// a protected entry such as an API key cannot leak through a refusal.
function checkParameter(
  parameter: NativeMenuParameter,
  provided: boolean,
  value: unknown,
): ParameterCheck {
  const empty = !provided || value === undefined || value === null
  switch (parameter.kind) {
    case 'account-id':
      if (empty) return missing
      if (typeof value !== 'string') return invalid
      return hasContent(value) ? accept(value) : missing
    case 'text': {
      if (empty) return parameter.required ? missing : absent
      if (typeof value !== 'string') return invalid
      // The commands treat a blank optional input as not given.
      if (!hasContent(value)) return parameter.required ? missing : absent
      // The command parser takes the API key as one token, so it never
      // contains whitespace; a pasted key with a line break is refused.
      if (parameter.id === 'apiKey' && /\s/.test(value)) return invalid
      if (parameter.id === 'baseURL' && !isApiBaseURL(value)) return invalid
      return accept(value)
    }
    case 'choice':
      if (empty) return parameter.required ? missing : absent
      if (typeof value !== 'string') return invalid
      return (parameter.choices as readonly string[]).includes(value)
        ? accept(value)
        : invalid
    case 'number':
      if (empty) return missing
      return isHour(value) ? accept(value) : invalid
    case 'limit-entries': {
      if (empty) return missing
      const entries = readKillswitchEntries(value)
      return entries ? accept(entries) : invalid
    }
    default: {
      const unhandled: never = parameter
      return unhandled
    }
  }
}

function readSignal(value: unknown): AbortSignal | 'malformed' {
  if (value === null || typeof value !== 'object') return 'malformed'
  if (utilTypes.isProxy(value) || !readAborted) return 'malformed'
  try {
    // AbortSignal.prototype.aborted rejects values without native signal state.
    Reflect.apply(readAborted, value, [])
  } catch {
    return 'malformed'
  }
  return value as AbortSignal
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && readAborted !== undefined
    ? Reflect.apply(readAborted, signal, []) === true
    : false
}

type CheckedContext = {
  readonly interactive: boolean
  readonly custodyMode: NativeMenuCustodyMode
  readonly confirmed: boolean
  readonly sessionId?: string
  readonly signal?: AbortSignal
}

const CONTEXT_KEYS = [
  'interactive',
  'custodyMode',
  'confirmed',
  'sessionId',
  'signal',
] as const

function readContext(value: unknown): CheckedContext | undefined {
  const fields = readPlain(value, CONTEXT_KEYS)
  if (!(fields instanceof Map)) return undefined
  const interactive = fields.get('interactive')
  const custodyMode = fields.get('custodyMode')
  const confirmed = fields.get('confirmed')
  const sessionId = fields.get('sessionId')
  const rawSignal = fields.get('signal')
  if (typeof interactive !== 'boolean') return undefined
  if (custodyMode !== 'local' && custodyMode !== 'claustrum') return undefined
  if (confirmed !== undefined && typeof confirmed !== 'boolean')
    return undefined
  if (sessionId !== undefined && typeof sessionId !== 'string') return undefined
  let signal: AbortSignal | undefined
  if (rawSignal !== undefined) {
    const read = readSignal(rawSignal)
    if (read === 'malformed') return undefined
    signal = read
  }
  return {
    interactive,
    custodyMode,
    confirmed: confirmed === true,
    ...(sessionId !== undefined && hasContent(sessionId) ? { sessionId } : {}),
    ...(signal !== undefined ? { signal } : {}),
  }
}

type Plan =
  | { readonly kind: 'done'; readonly result: NativeMenuExecutionResult }
  | {
      readonly kind: 'dispatch'
      readonly action: NativeMenuDispatchActionId
      readonly request: NativeMenuDispatchRequest
      readonly options: NativeMenuDispatchOptions
    }
  | {
      readonly kind: 'disconnect'
      readonly options: NativeMenuDispatchOptions
    }

function done(result: NativeMenuExecutionResult): Plan {
  return { kind: 'done', result }
}

function plan(
  actions: ReadonlyMap<string, NativeMenuAction>,
  rawRequest: unknown,
  rawContext: unknown,
): Plan {
  const request = readPlain(rawRequest, ['action', 'values'])
  if (!(request instanceof Map)) return done(refused('invalid-request'))
  const actionId = request.get('action')
  if (typeof actionId !== 'string') return done(refused('invalid-request'))
  // Unknown names and actions this host does not offer are refused alike.
  const action = actions.get(actionId)
  if (!action) return done(refused('unsupported-action'))
  if (
    isVaultHosted() &&
    (action.id === 'custody-mode' ||
      action.id === 'vault-disconnect' ||
      isNativeMenuLocalCustodyAction(action.id))
  )
    return done(refused('vault-managed', action.id))

  const context = readContext(rawContext)
  if (!context) return done(refused('invalid-context', action.id))
  // A menu opened before the host connected to the vault can still submit an
  // action offered only under local custody. Refuse it before any input is
  // read or dispatched.
  if (
    context.custodyMode === 'claustrum' &&
    isNativeMenuLocalCustodyAction(action.id)
  )
    return done(refused('vault-managed', action.id))
  // Likewise a menu opened while enrolled can submit a disconnect after the
  // host has already left the vault.
  if (
    context.custodyMode === 'local' &&
    isNativeMenuVaultCustodyAction(action.id)
  )
    return done(refused('vault-not-connected', action.id))
  if (action.interactive && !context.interactive)
    return done(refused(action.headlessRefusal, action.id))

  const rawValues = request.get('values')
  const allowed = action.parameters.map((parameter) => parameter.id)
  const values =
    rawValues === undefined
      ? new Map<string, unknown>()
      : readPlain(rawValues, allowed)
  if (values === 'malformed') return done(refused('invalid-request', action.id))
  if (values === 'unknown-key')
    return done(refused('unknown-parameter', action.id))

  const checked: Record<string, unknown> = {}
  for (const parameter of action.parameters) {
    const result = checkParameter(
      parameter,
      values.has(parameter.id),
      values.get(parameter.id),
    )
    if (!result.ok) return done(refused(result.code, action.id, parameter.id))
    if (result.present) checked[parameter.id] = result.value
  }
  // Equal start/end hours do not define a cache-warming window. All-day
  // warming uses cachekeep-always instead.
  if (action.id === 'cachekeep-window' && checked.startHour === checked.endHour)
    return done(refused('invalid-parameter', action.id, 'endHour'))

  if (action.destructive && !context.confirmed)
    return done(refused('confirmation-required', action.id))
  const needsSession = SESSION_ACTIONS.has(action.id)
  if (needsSession && context.sessionId === undefined)
    return done(refused('session-required', action.id))
  if (isAborted(context.signal)) return done(refused('aborted', action.id))

  if (action.id === 'add-oauth-start') {
    if (checked.claudePlan === 'api-key')
      return done(Object.freeze({ status: 'use-api-key', action: action.id }))
    // The answer is settled here; the host only starts the sign-in.
    delete checked.claudePlan
  }

  if (action.kind === 'setup-guidance') {
    return done(
      Object.freeze({
        status: 'guidance',
        action: action.id,
        mode: checked.mode as NativeMenuCustodyMode,
        instructions: action.setupInstructions,
      }),
    )
  }

  const options = Object.freeze(
    context.signal !== undefined ? { signal: context.signal } : {},
  )
  if (action.kind === 'vault-disconnect') return { kind: 'disconnect', options }

  const dispatchRequest = Object.freeze({
    action: action.id,
    values: Object.freeze(checked),
    ...(needsSession ? { sessionId: context.sessionId } : {}),
  }) as NativeMenuDispatchRequest
  return {
    kind: 'dispatch',
    action: action.id,
    request: dispatchRequest,
    options,
  }
}

const DISCONNECT_RESULTS: ReadonlySet<unknown> =
  new Set<NativeVaultDisconnectResult>(['disconnected', 'idle', 'busy'])

function readOutcome(
  action: NativeMenuDispatchActionId,
  outcome: unknown,
): NativeMenuExecutionResult {
  const fields = readPlain(outcome, ['ok', 'text'])
  const ok = fields instanceof Map ? fields.get('ok') : undefined
  const text = fields instanceof Map ? fields.get('text') : undefined
  if (typeof ok !== 'boolean' || typeof text !== 'string')
    return Object.freeze({ status: 'failed', action, code: 'invalid-outcome' })
  return Object.freeze({ status: 'executed', action, ok, text })
}

function invalidOption(key: string): TypeError {
  return new TypeError(`Native menu executor option ${key} is invalid`)
}

function disconnectFailureCode(
  error: unknown,
): Extract<NativeMenuExecutionResult, { status: 'failed' }>['code'] {
  if (!error || typeof error !== 'object' || utilTypes.isProxy(error))
    return 'execution-failed'
  // Read only own data fields. Error messages, getters and proxy traps may expose secrets or run code.
  const data = (key: string): unknown => {
    const field = Object.getOwnPropertyDescriptor(error, key)
    return field && 'value' in field ? field.value : undefined
  }
  const name = data('name')
  if (name === 'ClaustrumConsumerError') {
    const kind = data('kind')
    if (kind === 'unsafe-file') return 'disconnect-unsafe-file'
    if (kind === 'wrong-consumer') return 'disconnect-wrong-consumer'
  }
  if (name === 'PiSlotError') {
    switch (data('code')) {
      case 'unsafe-path':
        return 'disconnect-unsafe-file'
      case 'invalid-auth':
        return 'disconnect-pi-recovery'
      case 'lock-timeout':
      case 'lock-compromised':
        return 'disconnect-busy'
      case 'io':
        return 'disconnect-io'
    }
  }
  return 'execution-failed'
}

/**
 * Creates an executor for one host. The host's available actions and their
 * safety rules come from the native menu model; `dispatch` and
 * `disconnectVault` are captured once and called only with fully checked
 * requests.
 */
export function createNativeMenuExecutor(
  options: NativeMenuExecutorOptions,
): NativeMenuExecutor {
  const fields = readPlain(options, [
    'host',
    'dispatch',
    'disconnectVault',
    'claudePlanWarning',
  ])
  if (!(fields instanceof Map))
    throw new TypeError('Native menu executor options are invalid')
  const host = fields.get('host')
  const dispatch = fields.get('dispatch')
  const disconnectVault = fields.get('disconnectVault')
  if (!HOSTS.has(host)) throw invalidOption('host')
  if (typeof dispatch !== 'function' || utilTypes.isProxy(dispatch))
    throw invalidOption('dispatch')
  if (
    disconnectVault !== undefined &&
    (typeof disconnectVault !== 'function' ||
      utilTypes.isProxy(disconnectVault))
  )
    throw invalidOption('disconnectVault')
  const claudePlanWarning = fields.get('claudePlanWarning')
  if (claudePlanWarning !== undefined && typeof claudePlanWarning !== 'boolean')
    throw invalidOption('claudePlanWarning')

  const actions = new Map<string, NativeMenuAction>()
  // Index every action the host supports in either custody mode; plan()
  // refuses the ones the request's custody mode does not offer before any
  // capability runs. Without a disconnect capability, vault-disconnect is not
  // offered at all.
  for (const action of listNativeMenuActions(
    host as NativeMenuHost,
    claudePlanWarning,
  ))
    if (action.kind !== 'vault-disconnect' || disconnectVault !== undefined)
      actions.set(action.id, action)

  const disconnect = async (
    options: NativeMenuDispatchOptions,
  ): Promise<NativeMenuExecutionResult> => {
    let result: unknown
    try {
      result = await Reflect.apply(
        disconnectVault as NativeVaultDisconnect,
        undefined,
        [options],
      )
    } catch (error) {
      return Object.freeze({
        status: 'failed',
        action: 'vault-disconnect',
        code: disconnectFailureCode(error),
      })
    }
    if (!DISCONNECT_RESULTS.has(result))
      return Object.freeze({
        status: 'failed',
        action: 'vault-disconnect',
        code: 'invalid-outcome',
      })
    return Object.freeze({
      status: 'disconnect',
      action: 'vault-disconnect',
      result: result as NativeVaultDisconnectResult,
    })
  }

  const execute = async (
    request: NativeMenuRequest,
    context: NativeMenuExecutionContext,
  ): Promise<NativeMenuExecutionResult> => {
    let next: Plan
    try {
      next = plan(actions, request, context)
    } catch {
      return refused('invalid-request')
    }
    if (next.kind === 'done') return next.result
    if (next.kind === 'disconnect') return disconnect(next.options)
    let outcome: unknown
    try {
      outcome = await Reflect.apply(dispatch, undefined, [
        next.request,
        next.options,
      ])
    } catch {
      // The thrown value is never read: it may carry secrets or run code.
      return Object.freeze({
        status: 'failed',
        action: next.action,
        code: 'execution-failed',
      })
    }
    return readOutcome(next.action, outcome)
  }
  return Object.freeze({ execute: Object.freeze(execute) })
}
