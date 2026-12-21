import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getScopedQuotaWindowForModel } from '../accounts.ts'
import {
  CLAUDE_MODEL_CAPABILITIES,
  getClaudeModelCapabilities,
  resolveClaudeModelCapabilities,
} from '../model-capabilities.ts'
import {
  CLAUDE_FABLE_MYTHOS_5_1_MODEL_IDS,
  CLAUDE_FABLE_MYTHOS_5_MODEL_IDS,
  CLAUDE_FABLE_MYTHOS_5_MODEL_SPECS,
} from '../models.ts'
import { nativeQuotaModelScope } from '../native-quota-codec.ts'

const snapshot = JSON.parse(
  readFileSync(
    join(import.meta.dir, 'fixtures', 'model-capabilities-snapshot.json'),
    'utf8',
  ),
) as { models: Record<string, unknown> }

describe('model capability table', () => {
  test('Mythos 5.2 has its own catalogue, conservative Mythos request defaults and per-message effort', () => {
    // Mythos 5.2 accepts per-message effort, so it uses the same per-turn
    // control beta list as Fable 5.2.
    const perTurnControlBetas =
      resolveClaudeModelCapabilities('claude-fable-5-2')?.claudeCodeBetas
    for (const id of ['claude-mythos-5-2', 'claude-mythos-5-2-20261109[1m]']) {
      expect(resolveClaudeModelCapabilities(id)).toMatchObject({
        id: 'claude-mythos-5-2',
        name: 'Claude Mythos 5.2',
        family: 'mythos',
        limited: true,
        thinkingModes: ['adaptive'],
        rejectsForcedToolChoice: true,
        efforts: {
          variants: ['low', 'medium', 'high', 'xhigh', 'max'],
          default: 'high',
        },
        effortMarkers: 'always',
        turnEndNote: false,
        thinkingBindingControls: true,
        claudeCodeBetas: perTurnControlBetas,
        serverSideFallback: false,
        scopedQuota: 'mythos',
        fastMode: false,
        catalogue: {
          releaseDate: '2026-11-09',
          contextWindow: 1_000_000,
          maxOutputTokens: 128_000,
          pricing: {
            input: 8,
            output: 40,
            cacheRead: 0.2,
            cacheWrite5m: 10,
            cacheWrite1h: 16,
          },
        },
      })
      expect(resolveClaudeModelCapabilities(id)).not.toHaveProperty(
        'refusalRecoveryFamily',
      )
    }
  })

  test('Fable 5.2 resolves ahead of the Fable 5 prefix, including suffixed ids', () => {
    for (const id of ['claude-fable-5-2', 'claude-fable-5-2-20261109[1m]']) {
      expect(resolveClaudeModelCapabilities(id)).toMatchObject({
        id: 'claude-fable-5-2',
        name: 'Claude Fable 5.2',
        thinkingModes: ['adaptive'],
        rejectsForcedToolChoice: true,
        efforts: {
          variants: ['low', 'medium', 'high', 'xhigh', 'max'],
          default: 'medium',
        },
        effortMarkers: 'always',
        turnEndNote: true,
        thinkingBindingControls: true,
        serverSideFallback: true,
        refusalRecoveryFamily: 'fable-5-2',
        scopedQuota: 'fable',
        fastMode: false,
        catalogue: {
          releaseDate: '2026-11-09',
          contextWindow: 1_000_000,
          maxOutputTokens: 128_000,
          pricing: {
            input: 8,
            output: 40,
            cacheRead: 0.2,
            cacheWrite5m: 10,
            cacheWrite1h: 16,
          },
        },
      })
    }
  })

  test('ids are unique', () => {
    const ids = CLAUDE_MODEL_CAPABILITIES.map((row) => row.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  test.each([
    ['opus', 'Claude Opus 5.6', 'medium'],
    ['sonnet', 'Claude Sonnet 5.6', 'medium'],
  ])('Claude %s 5.6 resolves ahead of its 5 prefix', (family, name, effort) => {
    const id = `claude-${family}-5-6`
    const predecessor = getClaudeModelCapabilities(`claude-${family}-5-5`)
    for (const suffix of ['', '[1m]', '-20261221', '-20261221[1m]']) {
      expect(resolveClaudeModelCapabilities(`${id}${suffix}`)).toMatchObject({
        id,
        name,
        family,
        thinkingModes: ['adaptive'],
        rejectsForcedToolChoice: true,
        efforts: {
          variants: ['low', 'medium', 'high', 'xhigh', 'max'],
          default: effort,
        },
        effortMarkers: 'with-adaptive-thinking',
        turnEndNote: true,
        thinkingBindingControls: true,
        defaultPrefixMismatchBehavior: 'drop_block',
        claudeCodeBetas: predecessor.claudeCodeBetas,
        serverSideFallback: true,
        refusalRecoveryFamily: `${family}-5-6`,
        fastMode: false,
        catalogue: { ...predecessor.catalogue, releaseDate: '2026-12-21' },
      })
    }
  })

  test('every row is covered by the recorded behaviour snapshot', () => {
    // A new row must be added to the snapshot test's probe list, so its
    // decisions are recorded and reviewed with the row.
    for (const row of CLAUDE_MODEL_CAPABILITIES) {
      expect(Object.keys(snapshot.models)).toContain(row.id)
    }
  })

  test('each row resolves to itself, including [1m] and dated ids', () => {
    for (const row of CLAUDE_MODEL_CAPABILITIES) {
      expect(resolveClaudeModelCapabilities(row.id)).toBe(row)
      expect(resolveClaudeModelCapabilities(`${row.id}[1m]`)).toBe(row)
      expect(resolveClaudeModelCapabilities(`${row.id}-20260101`)).toBe(row)
    }
  })

  test('ids outside the table resolve to nothing', () => {
    for (const model of [
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      'claude-haiku-5-5-fast',
      'claude-fable',
      'claude-fable-6',
      'claude-fable-51',
      undefined,
      42,
    ]) {
      expect(resolveClaudeModelCapabilities(model)).toBeUndefined()
    }
  })

  test('unlisted minor versions do not inherit an older capability row', () => {
    for (const id of [
      'claude-opus-5-7',
      'claude-sonnet-5-7[1m]',
      'claude-opus-5-10',
      'claude-fable-5-5',
      'claude-mythos-5-5',
    ]) {
      expect(resolveClaudeModelCapabilities(id)).toBeUndefined()
    }
    for (const suffix of ['-fast', '-20260701', '-preview']) {
      expect(resolveClaudeModelCapabilities(`claude-opus-5${suffix}`)?.id).toBe(
        'claude-opus-5',
      )
    }
  })

  test('the Fable and Mythos id lists match the Fable and Mythos rows', () => {
    const rows = CLAUDE_MODEL_CAPABILITIES.filter(
      (row) => row.family === 'fable' || row.family === 'mythos',
    )
    expect<string[]>([...CLAUDE_FABLE_MYTHOS_5_MODEL_IDS]).toEqual(
      rows.map((row) => row.id),
    )
    expect(Object.keys(CLAUDE_FABLE_MYTHOS_5_MODEL_SPECS)).toEqual(
      rows.map((row) => row.id),
    )
    for (const id of CLAUDE_FABLE_MYTHOS_5_1_MODEL_IDS) {
      expect(getClaudeModelCapabilities(id).family).toMatch(/^(fable|mythos)$/)
    }
  })

  test('scopedQuota agrees with the quota code, which matches substrings', () => {
    for (const row of CLAUDE_MODEL_CAPABILITIES) {
      const scope = nativeQuotaModelScope(row.id)
      expect(row.scopedQuota ?? null).toBe(
        scope === 'fable' || scope === 'mythos' ? scope : null,
      )
    }
  })

  test('Mythos 5.2 draws from the Mythos quota window, not Fable', () => {
    const quota = {
      scoped: ['Fable', 'Mythos'].map((modelName) => ({
        id: `weekly-${modelName.toLowerCase()}`,
        title: `${modelName} only`,
        modelName,
        usedPercent: 90,
        remainingPercent: 10,
        checkedAt: 1,
      })),
    }
    for (const model of [
      'claude-mythos-5-1',
      'claude-mythos-5-2',
      'claude-mythos-5-2-20261109[1m]',
    ]) {
      expect(getScopedQuotaWindowForModel(quota, model)?.id).toBe(
        'weekly-mythos',
      )
      expect(nativeQuotaModelScope(model)).toBe('mythos')
    }
  })

  test('refusal recovery keys are the row id without its claude- prefix', () => {
    for (const row of CLAUDE_MODEL_CAPABILITIES) {
      if (row.refusalRecoveryFamily) {
        expect<string>(row.refusalRecoveryFamily).toBe(
          row.id.replace(/^claude-/, ''),
        )
      }
    }
  })
})
