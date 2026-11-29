import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import {
  type MoveOutcome,
  type MoveResult,
  moveSettingsOnce,
  SettingsRefusal,
} from '@cortexkit/common-auth/settings'
import { parse } from 'jsonc-parser'

import { ensureHolderDirectory, HOLDER_LOCK_NAME } from './holder-registry.ts'
import { logger } from './logger.ts'
import { resolvePathOptions } from './path-options.ts'
import {
  differingLegacySettings,
  holdsMovedSettings,
  settingsNotImportedText,
} from './settings-authority.ts'
import { settingsDefinition } from './settings-definition.ts'
import { planSettingsHostImport } from './settings-host-import.ts'
import {
  hasSettingsImportRecord,
  hasSettingsMoveMarker,
  resolveSettingsMode,
  type SettingsMode,
  type SettingsModeOptions,
  writeSettingsImportRecord,
  writeSettingsMoveMarker,
} from './settings-mode.ts'
import {
  type SettingsMoveBlockerIdentity,
  type SettingsMoveDiagnostic,
  settingsMoveBlockerIdentity,
} from './settings-mode-status.ts'
import {
  checkSettingsMoveFence,
  type SettingsMoveFenceOptions,
  settingsMoveHolderFiles,
} from './settings-move-fence.ts'
import { mapSettingsMoveSources } from './settings-move-map.ts'
import { readSettingsMoveSource } from './settings-move-source.ts'
import {
  prepareSettingsMoveSources,
  readOwnLegacySettingsProtection,
  type SettingsMoveSourcesOptions,
} from './settings-move-sources.ts'
import {
  prepareSettingsRecordPaths,
  resolveSettingsPaths,
  type SettingsPaths,
  settingsRecordLocations,
  withSettingsRecordMirrors,
} from './settings-paths.ts'
import {
  openSettingsService,
  SETTINGS_PROTECTION_KEYS,
  type SettingsProtectionValues,
  type SettingsService,
} from './settings-service.ts'

let loggedClosedFence = false

/** Reset the process-wide diagnostic before testing its first emission. */
export function __resetSettingsMoveFenceLogForTest(): void {
  loggedClosedFence = false
}

export interface SettingsMoveStartupOptions extends SettingsMoveSourcesOptions {
  log?: SettingsMoveSourcesOptions['log'] & { info?: (message: string) => void }
  fence: Pick<
    SettingsMoveFenceOptions,
    'registration' | 'floor' | 'self' | 'liveness' | 'artifacts' | 'readHolders'
  >
  authority?: Pick<SettingsModeOptions, 'fs' | 'ownership' | 'now'>
  dependencies?: {
    prepareSources?: typeof prepareSettingsMoveSources
    move?: typeof moveSettingsOnce
  }
}

export interface SettingsMoveStartupResult {
  paths: SettingsPaths
  mode: SettingsMode
  /** Legacy mode still needs watch callbacks and timer checks for a peer's move. */
  mayOpenService: boolean
  outcome:
    | MoveOutcome
    | 'marker-present'
    | 'source-unavailable'
    /** The file is in charge, but this host's legacy store protects more. */
    | 'import-refused'
    /**
     * The file is in charge, but this host's legacy store could not be read
     * to check it. The host stays legacy, and its runtime checks again.
     */
    | 'import-unknown'
    /**
     * The file is in charge, but this host can't confirm its import: the file
     * is unusable or changed during the check. The host stays legacy, and
     * its runtime checks again.
     */
    | 'import-pending'
  move?: MoveResult
  blockers?: SettingsMoveBlockerIdentity[]
  sourceReason?: SettingsMoveDiagnostic['sourceReason']
  /**
   * In user-file mode: the file is missing and this host's legacy store was
   * never imported. The host uses the file (its protection comes from this
   * host's own recovery while it is missing), but its runtime must pass the
   * import check before it uses a file that appears.
   */
  importPending?: boolean
}

/** What a host's import check decided about using the settings file. */
export type SettingsHostImportOutcome =
  /** The file holds this host's legacy protection. */
  | 'adopt'
  /**
   * The file is missing and this host's legacy store was never imported. The
   * host may use the file's service now: while the file is missing, its
   * protection comes from this host's applied copy or legacy store, and its
   * own menu write recreates the file carrying that set. Once a file appears
   * again, the host must pass this check before it uses that file's values.
   */
  | 'pending'
  /**
   * The file exists but can't be checked yet: it is empty, unparseable,
   * unreadable, or holds an invalid protection value. Its protection would
   * replace this host's legacy set as soon as it became usable, so the host
   * keeps its legacy settings and runs the check again later. Also used
   * when a concurrent file change prevents confirming a completed import.
   */
  | 'retry'
  /** Writing the stricter legacy values failed. */
  | 'refused'
  /** This host's legacy store could not be read, so its protection is unknown. */
  | 'unknown'

class StaleSettingsImportPlan extends SettingsRefusal {
  constructor() {
    super('settings-busy', 'Protection changed before import')
  }
}

/**
 * The one check a host passes before it starts using a settings file it did
 * not move itself, at startup and when a running legacy host notices the
 * file later. A move under an explicit target imports only the mover's
 * store, and a hand-made file imports none, so the host's legacy store may
 * protect more than the file. For each protection key the file sets no value
 * for this host, a stricter legacy value is written at the host's level
 * first; then the host's import record is written.
 *
 * Never call it on the request path: it reads the legacy store and may write
 * the file. `retry` ends the warnings and says when the check runs again.
 */
export async function importSettingsHostStore(
  options: SettingsMoveSourcesOptions & {
    paths: SettingsPaths
    authority?: SettingsMoveStartupOptions['authority']
  },
  service: SettingsService,
  warn: (message: string) => void,
  retry: string,
): Promise<SettingsHostImportOutcome> {
  const { host, paths } = options
  const authority = { ...options, ...options.authority }
  const generation = service.snapshot()
  // An imported host's protection is in the file, or in its applied copy
  // while the file is unusable.
  if (
    await hasSettingsImportRecord(paths, host, {
      ...authority,
      useBesideIfStateFolderUnavailable:
        generation.status === 'ready' && generation.protection[host].usable,
    })
  )
    return 'adopt'
  if (generation.status === 'missing') return 'pending'
  // A file this check can't compare against must not be adopted: its values
  // would replace the legacy set, without an import, once it becomes usable.
  if (generation.status !== 'ready' || !generation.protection[host].usable) {
    warn(
      `Settings file ${paths.target} is not used by ${host} yet: it is empty, unreadable or holds invalid protection settings, so ${host}'s legacy settings can't be checked against it. ${host} keeps its legacy settings until the file can be checked.`,
    )
    return 'retry'
  }
  let legacy: SettingsProtectionValues | undefined
  try {
    legacy = await readOwnLegacySettingsProtection({ ...options, paths })
  } catch {
    // An unreadable store is not an empty one: its protection is unknown, so
    // the file must not replace it yet.
    warn(
      `Settings file ${paths.target} is not used by ${host} yet: its legacy settings could not be read to check them against the file. ${host} keeps its legacy settings and checks again ${retry}.`,
    )
    return 'unknown'
  }
  // The legacy set is compared only with the generation validated above.
  // A newer reading may be unusable, and then the lease serves a recovered
  // set (this host's own legacy store, or the strictest set) that the file
  // never held: comparing against it could find nothing to import and adopt
  // the file without its stricter legacy protection. So a reading published
  // while the legacy store was read sends the check round again.
  if (service.snapshot().id !== generation.id) {
    warn(
      `Settings file ${paths.target} is not used by ${host} yet: it changed while ${host}'s legacy settings were being checked against it. ${host} keeps its legacy settings and checks again ${retry}.`,
    )
    return 'retry'
  }
  const plan = legacy
    ? planSettingsHostImport({
        host,
        legacy,
        resolved: generation.protection[host].values,
        fileLevels: generation.fileLevels,
      })
    : { keys: [], edits: [] }
  // Compare again under the settings writer lock so a changed protection
  // field never receives an import computed from an older generation.
  if (plan.keys.length) {
    const expected = generation.source?.trim()
      ? parse(generation.source.replace(/^\uFEFF/, ''), [], {
          allowTrailingComma: true,
        })
      : {}
    try {
      await service.update(
        (current) => {
          if (
            current.status !== 'ready' ||
            SETTINGS_PROTECTION_KEYS.some(
              (key) =>
                !isDeepStrictEqual(
                  (current.document as Record<string, unknown>)[key],
                  expected[key],
                ),
            )
          )
            throw new StaleSettingsImportPlan()
          return plan.edits
        },
        host,
        // The import check runs before this host adopts the file.
        { importing: true },
      )
    } catch (error) {
      if (error instanceof StaleSettingsImportPlan) {
        try {
          // The import record is published only after the file write commits.
          // No writer lock is needed to confirm that another start finished;
          // this check writes neither the file nor the record.
          if (
            await hasSettingsImportRecord(paths, host, {
              ...authority,
              useBesideIfStateFolderUnavailable: true,
            })
          ) {
            await service.refresh()
            const current = service.snapshot()
            // A save in progress can leave the previous ready snapshot visible
            // during a brief deletion. Confirm the validated bytes still exist.
            if (
              current.status === 'ready' &&
              current.protection[host].usable &&
              (await readFile(paths.target, 'utf8')) === current.source
            )
              return 'adopt'
          }
        } catch {
          // An unavailable recheck cannot confirm adoption.
        }
        warn(
          `Settings file ${paths.target} is not used by ${host} yet: it changed during the legacy protection import. ${host} keeps its legacy settings and checks again ${retry}.`,
        )
        return 'retry'
      }
      warn(
        `Settings file ${paths.target} is not used by ${host}: writing its legacy protection for ${plan.keys.join(', ')} failed. ${host} keeps its legacy settings and will retry the import ${retry}.`,
      )
      return 'refused'
    }
  }
  try {
    await writeSettingsImportRecord(paths, host, authority)
  } catch {
    // Without the record the same check simply runs again next time.
  }
  return 'adopt'
}

/**
 * Await once at host startup, before opening the settings service's first resolve.
 * Menu, watch and timer authority checks must not call the mover or retry a failed
 * attempt; a failed start keeps legacy settings until another host moves them or
 * this host restarts. The setup command, run while hosts are stopped, uses
 * authority checks only, never this entry point.
 */
export async function runSettingsMoveAtStartup(
  options: SettingsMoveStartupOptions,
): Promise<SettingsMoveStartupResult> {
  const authority = { ...options, ...options.authority }
  const warn = options.log?.warn ?? options.warn
  const paths = await prepareSettingsRecordPaths(
    options.paths ??
      (await resolveSettingsPaths(options.host, { ...options, warn })),
    { ...authority, warn },
  )
  const result = await withSettingsRecordMirrors(paths.records, (records) =>
    runSettingsMove(options, { ...paths, records }, authority),
  )
  return { ...result, paths }
}

async function runSettingsMove(
  options: SettingsMoveStartupOptions,
  paths: SettingsPaths,
  authority: SettingsModeOptions,
): Promise<SettingsMoveStartupResult> {
  let blockers: SettingsMoveBlockerIdentity[] = []
  const noteClosedFence = () => {
    if (loggedClosedFence) return
    loggedClosedFence = true
    const message = `Settings move waits for a closed fence; keeping legacy settings. Blockers: ${JSON.stringify(blockers)}`
    if (options.log?.info) options.log.info(message)
    else logger.info('settings', message)
  }
  const logged = new Set<string>()
  const warn = (message: string) => {
    const key = `${paths.target}\0${message}`
    if (logged.has(key)) return
    logged.add(key)
    if (options.log) options.log.warn(message)
    else logger.warn('settings', message)
  }
  const result = (
    mode: SettingsMode,
    outcome: SettingsMoveStartupResult['outcome'],
    move?: MoveResult,
  ): SettingsMoveStartupResult => ({
    paths,
    mode,
    // A host that refused the file stays legacy until it restarts. An unknown
    // legacy store keeps the service open: the runtime's checks run the same
    // import check before adopting the file, and retry it.
    mayOpenService: mode !== 'separate' && outcome !== 'import-refused',
    outcome,
    ...(blockers.length ? { blockers } : {}),
    ...(move ? { move } : {}),
  })

  /**
   * The file is in charge. Mark a usable hand-made file, check that this
   * host's legacy store was imported (or holds nothing the file lacks)
   * before adopting it, and report sources whose settings were not imported.
   */
  const startOnFile = async (
    outcome: SettingsMoveStartupResult['outcome'] | undefined,
    move?: MoveResult,
  ): Promise<SettingsMoveStartupResult> => {
    // This lease only runs the import check, before any host adopts the
    // file through it, and has no acting host whose protection it records.
    const service = await openSettingsService({
      file: paths.target,
      records: paths.records,
      adopted: () => false,
    })
    if (!service) throw new Error('Settings service did not open')
    let marked: boolean
    let importPending = false
    try {
      const generation = service.snapshot()
      const usable =
        generation.status === 'ready' &&
        generation.protection[options.host].usable
      marked = await hasSettingsMoveMarker(paths, {
        ...authority,
        useBesideIfStateFolderUnavailable: usable,
      })
      // Only a usable file is marked: an empty, unparseable or invalid one may
      // be a save in progress, and a marker would keep a later deletion of it
      // in charge.
      if (!marked && usable) {
        try {
          await writeSettingsMoveMarker(paths, authority)
        } catch {
          warn(
            `Could not write the settings move marker ${settingsRecordLocations(paths.records)}.`,
          )
        }
      }
      const imported = await importSettingsHostStore(
        { ...options, paths },
        service,
        warn,
        'at the next start',
      )
      if (imported === 'refused') return result('legacy', 'import-refused')
      // The runtime keeps its service in legacy mode and checks again off the
      // request path, so a store that becomes readable is imported then.
      if (imported === 'unknown') return result('legacy', 'import-unknown')
      // The same holds for a file that can't be checked yet: the runtime runs
      // the check again once the file is usable.
      if (imported === 'retry') return result('legacy', 'import-pending')
      importPending = imported === 'pending'
      if (generation.status !== 'missing') {
        const prepared = await prepareSettingsMoveSources({
          ...options,
          paths: marked ? { ...paths, sourceRule: 'own' } : paths,
          inspectOnly: true,
          log: { warn: () => {} },
        })
        for (const source of prepared.sources) {
          try {
            const text = await readFile(source.path, 'utf8')
            if (!holdsMovedSettings(JSON.parse(text))) continue
            const host = source.host as SettingsMoveStartupOptions['host']
            const values = readSettingsMoveSource(text, {
              host,
              path: source.path,
              quiet: true,
            })
            const differing = differingLegacySettings(
              values,
              service.resolve(host),
              host,
            )
            if (!marked || differing.length)
              warn(
                settingsNotImportedText(source.path, paths.target, differing),
              )
          } catch {
            // A diagnostic never restores legacy authority or prevents startup.
          }
        }
      }
    } finally {
      await service.dispose()
    }
    return {
      ...result(
        'user-file',
        outcome ?? (marked ? 'marker-present' : 'done-already'),
        move,
      ),
      ...(importPending ? { importPending: true } : {}),
    }
  }

  if (paths.separate) return result('separate', 'separate-install')
  if ((await resolveSettingsMode(paths, authority)) === 'user-file')
    return startOnFile(undefined)

  // Check before vault initialization, then again under the mover's source locks.
  // Store and account files share a folder, including overridden store paths.
  const stores = [paths.own.account]
  if (paths.sourceRule === 'default')
    stores.push(paths.defaults.opencode.account, paths.defaults.pi.account)
  const fence = async () => {
    const checked = await checkSettingsMoveFence({
      ...options,
      ...options.fence,
      stores,
    })
    blockers = checked.blockers.map(settingsMoveBlockerIdentity)
    if (!checked.open) noteClosedFence()
    return checked.open
  }
  if (!(await fence())) return result('legacy', 'fence-closed')

  const prepared = await (
    options.dependencies?.prepareSources ?? prepareSettingsMoveSources
  )({ ...options, paths })
  if (prepared.status !== 'ready') {
    if (prepared.status === 'unavailable')
      warn(
        `Settings move unavailable for ${prepared.host}: ${prepared.reason}; keeping legacy settings until the next start.`,
      )
    return {
      ...result('legacy', 'source-unavailable'),
      ...(prepared.status === 'unavailable'
        ? { sourceReason: prepared.reason }
        : {}),
    }
  }
  // Hold every holder file's `holders` lock, in sorted path order, ahead of
  // the source locks and through publication, so no process can register
  // between the fence's last check (made by the mover under these locks)
  // and the published file. This cannot deadlock: a registrant holds one
  // `holders` lock at a time and takes no other lock while holding it, and
  // the state-layout mover takes `holders` locks in the same sorted order
  // before any data lock, as this move does.
  let holderFiles: string[]
  let holderFile: string | undefined
  try {
    holderFiles = await settingsMoveHolderFiles({
      ...options,
      ...options.fence,
      stores,
    })
    // common-auth's mover skips a lock whose folder doesn't exist yet, and a
    // registrant could then create that folder and register while the move
    // publishes. Create each holder file's folder first (owner-only, as a
    // registrant would), so every `holders` lock is really taken.
    const context = resolvePathOptions(options)
    for (const file of holderFiles) {
      holderFile = file
      const folder = context.paths.dirname(file)
      if (options.authority?.fs?.mkdir) await options.authority.fs.mkdir(folder)
      else
        await ensureHolderDirectory(folder, {
          ...options.authority?.ownership,
          platform: context.platform,
        })
    }
  } catch {
    blockers = [
      { kind: 'holder-file', ...(holderFile ? { path: holderFile } : {}) },
    ]
    noteClosedFence()
    return result('legacy', 'fence-closed')
  }
  const [first, ...rest] = prepared.sources
  const sources = first
    ? [
        {
          ...first,
          locks: [
            ...holderFiles.map((path) => ({ path, name: HOLDER_LOCK_NAME })),
            ...first.locks,
          ],
        },
        ...rest,
      ]
    : []
  const move = await (options.dependencies?.move ?? moveSettingsOnce)({
    definition: settingsDefinition,
    target: paths.target,
    separateInstall: false,
    sources,
    map: mapSettingsMoveSources,
    fence: async () =>
      !(await hasSettingsMoveMarker(paths, authority)) && (await fence()),
    log: { info: () => {}, warn },
  })
  if (move.outcome === 'moved') {
    // The mover has published the file and attempted all informational notes.
    // Failure to persist the marker cannot make the published file non-authoritative.
    try {
      await writeSettingsMoveMarker(paths, authority)
    } catch {
      warn(
        `Could not write the settings move marker ${settingsRecordLocations(paths.records)}.`,
      )
    }
    // Every host whose store this move read now has its settings in the
    // file, including protection it held only as an implicit default (see
    // mapSettingsMoveSources); a source with no store had none to import.
    for (const host of new Set(sources.map((source) => source.host))) {
      try {
        await writeSettingsImportRecord(
          paths,
          host as SettingsMoveStartupOptions['host'],
          authority,
        )
      } catch {
        // That host checks its store against the file at its next start.
      }
    }
    return result('user-file', move.outcome, move)
  }
  if (move.outcome === 'failed' || move.outcome === 'busy')
    warn(
      `Settings move ${move.outcome} for ${paths.target}; keeping legacy settings until the next start.`,
    )
  const mode = await resolveSettingsMode(paths, authority)
  // Another start published the file first: adopt it only after the same
  // import check as any later start.
  if (mode === 'user-file') return startOnFile(move.outcome, move)
  return result(mode, move.outcome, move)
}
