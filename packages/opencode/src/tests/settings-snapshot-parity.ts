import { expect } from 'bun:test'
import { promptCacheSnapshot } from '../../../core/src/tests/prompt-cache-snapshot'
import {
  recordedBillingAs358,
  recordedBodyAs358,
  recordedHeadersAs358,
} from '../../../core/src/tests/recorded-persona'
import releaseSnapshots from './fixtures/settings-2.11.2.json'

// Release 2.11.2 sent the configured binding control only after signed thinking.
// The first turn in these samples carries it too, so its warm request does as well.
function addFirstTurnBinding(body: { thinking: Record<string, unknown> }) {
  body.thinking.block_binding = { prefix_mismatch_behavior: 'drop_block' }
}

export function cacheKeepWarmSnapshot<
  T extends { body: string; headers: string[][] },
>(warm: T, source: 'release' | 'current') {
  const body = JSON.parse(warm.body)
  // Older OpenCode warms sent the previous-message ID; current warms must not.
  if (source === 'current') expect(body).not.toHaveProperty('diagnostics')
  else {
    expect(body.diagnostics).toEqual({ previous_message_id: null })
    delete body.fallbacks
    addFirstTurnBinding(body)
  }
  const snapshot = promptCacheSnapshot(body)
  return source === 'current'
    ? { ...warm, body: snapshot }
    : {
        ...warm,
        headers: recordedHeadersAs358(warm.headers),
        body: recordedBillingAs358(snapshot),
      }
}

export async function expectedReleaseSnapshot(
  host: 1 | 2,
  sample: 'explicit' | 'absent',
) {
  const released = releaseSnapshots[`oc${host}-${sample}`]
  // The feed setting is gone. The wire reader in both snapshots is OpenCode 2's.
  const { quota_header_feed_enabled: _removed, ...outputs } =
    released.readers.outputs
  // The frozen OpenCode 1 sample already has the five-minute request bytes and
  // CacheKeep body sizes that OpenCode 2 should now produce with no override.
  const short = releaseSnapshots['oc1-absent']
  const request =
    host === 2 && sample === 'absent' ? short.request : released.request
  const logs = host === 2 && sample === 'absent' ? short.logs : released.logs
  const { laneStart, ...wire } = released.readers.wire

  // Client mode keeps `server-side-fallback-2026-07-01` but no longer opts into server routing.
  // The expected body is the frozen one without the `fallbacks` field, with the
  // binding control and with today's Claude Code version, signed again.
  const body = JSON.parse(request.body)
  delete body.fallbacks
  addFirstTurnBinding(body)
  const bodyText = await recordedBodyAs358(JSON.stringify(body))
  const removedBytes = request.body.length - bodyText.length
  return {
    ...released,
    warms: released.warms.map((warm) => cacheKeepWarmSnapshot(warm, 'release')),
    readers: {
      outputs,
      wire: {
        ...wire,
        cache1hEnabled: sample === 'explicit',
        serverSideFallbackEnabled: false,
        refusalFallbackMode: 'client',
        laneStart,
        // The shared OpenCode 2 wire policy sends a null predecessor on the first turn.
        cacheDiagnosticsPreviousMessageId: null,
      },
    },
    request: {
      ...released.request,
      headers: recordedHeadersAs358(released.request.headers),
      body: bodyText,
    },
    logs: logs.map((record) => {
      const { payload } = record
      if (
        record.channel !== 'cachekeep' ||
        record.message !== 'stopped warming session' ||
        !payload ||
        !('bodyBytes' in payload) ||
        payload.bodyBytes === undefined ||
        payload.totalBodyBytes === undefined
      )
        return record
      return {
        ...record,
        payload: {
          ...payload,
          bodyBytes: payload.bodyBytes - removedBytes,
          totalBodyBytes: payload.totalBodyBytes - removedBytes,
        },
      }
    }),
  }
}
