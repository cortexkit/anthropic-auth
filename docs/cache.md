# Cache, keepalive and quota priming

Prompt caching, cache keepalive and quota-window priming do different jobs. Enabling one does not enable the others, and synthetic requests can incur usage.

## Cache modes

OpenCode 1, OpenCode 2 and Pi use the five-minute prompt cache by default. Use
`/claude` → **Cache** to enable one-hour caching and choose `claudeCache.mode`:

- `explicit`: use explicit prompt-cache placement. When a full request follows message-thread continuations, one system cache marker moves to the end of the previous full request, so Anthropic can still read that part of the conversation from its cache. OpenCode gives up the first of its system markers; the later one covers the same text.
- `automatic`: use automatic cache behavior.
- `hybrid`: combine placement strategies and let CacheKeep keep recently used sessions warm. After the fixed prompt prefix, OpenCode 1, OpenCode 2 and Pi move the system cache marker to the previous user or tool-result boundary when the latest boundary cannot reach it within Anthropic's 20-block cache lookback.

Cache settings do not reduce the complete input that Anthropic receives through a relay. A relay can send smaller patches between your machine and its Worker, but Anthropic still receives the reconstructed full request. Cache hits, not those smaller uploads, determine server-side cache benefits.

## CacheKeep

CacheKeep keeps recently used hybrid-cache sessions warm while their host process is running. Choose **Keep cache warm always**, **Cache keep window**, or **Disable cache keep** in the Cache menu. The window uses local hours; `always` remains active across midnight but stops after 24 warm attempts without an accepted real request. A real request resets that bound; warming and restarting do not. Subagent keepalive can be controlled separately.

About five minutes before a one-hour cache lifetime expires, CacheKeep sends a `max_tokens: 0` prewarm using the selected account. Checks are scheduled for the earliest target's due time, with a one-minute interval as a backstop. Due prewarms run one at a time, earliest safe-start deadline first. Failure preserves the known expiry and can schedule a bounded retry while the cache may still be alive. A [documented session registry](cachekeep-registry.md#cachekeep-session-registry) in the CortexKit data folder aggregates session/cache timing across processes without publishing request bodies, headers or tokens. Stopped sessions retain metadata until cache expiry; missing or stale leases mean unknown, not expired. Closing the host stops that process's keepalive work.

OpenCode 1, OpenCode 2 and Pi privately save accepted keep-warm targets across restarts. OpenCode restores eligible idle sessions when its server starts, without warming them twice when multiple projects are open. A restarted Pi process resumes warming its own session at startup, even before a new request; a per-session claim prevents duplicate warming. Only still-live caches on the same eligible login are restored. See the [private restart store](cachekeep-registry.md#location-and-permissions) for storage locations and ownership rules.

### Per-session runner policy

For OAuth sessions, Prefrontal can choose a prompt-cache lifetime (`none`, five minutes, or one hour) and `off | hours | always | auto` warming through Thalamus. For sessions launched through Thalamus, Prefrontal chooses `auto` unless it selects another warming mode; this does not change local defaults, menus or commands. The policy is read synchronously on each request. Without Thalamus, with an invalid policy, or with an omitted field, the corresponding local setting remains in force. In particular, a TTL-only policy does not turn local warming on or silently select `auto`. API-key routes keep their own settings and receive no runner cache reports.

Cache markers are `cache_control` fields on the request body or its content blocks; placement chooses which prefixes they mark as cacheable. Lifetime overrides preserve the host's selected explicit, automatic or hybrid placement and normalize every selected marker to that lifetime. `none` removes host-added markers as well. A policy may enable short/long caching even when local one-hour caching is off, but a lifetime with no eligible marker is reported as zero. A valid explicit warming mode overrides local hybrid/enabled and subagent opt-outs for that session only; replay still requires a safe captured prefix, the same eligible login and the existing 32-target / 64 MiB memory bounds. A refreshed policy cannot relabel an older replay: a conflicting lifetime/layout retires that target until a real request captures the new layout. A short TTL-only cache can expire before the unchanged local one-hour warm cadence; it is never stretched to fit that cadence.

| Runner mode | Warming rule |
| --- | --- |
| `off` | Do not warm; normal requests may still cache. |
| `hours` | Use the supplied minute-resolution `{from,to,tz}` window, including overnight windows. Start is inclusive and end exclusive. Stop with `outside-hours` if the next warm would fall outside it; do not wait until tomorrow. At most 24 reserved warm attempts since a real request. |
| `always` | No hours or idle-time cutoff, but the same 24-attempt bound, also for the local **Keep cache warm always** setting. |
| `auto` | Warm only while cumulative successful warm cost plus the next warm is strictly cheaper than recreating the prefix. Equality stops with `cost-cap`; there is no 24-count cap. Missing catalogue/usage facts use an idle bound of one hour for main sessions or 30 minutes for subagents, measured from the last accepted real request; the exact boundary is allowed, and exceeding it stops with `idle`. |

Priced `auto` uses cache-read rate × prefix tokens for the next warm and the applied lifetime's cache-write rate × prefix tokens for recreation. Prefix tokens are the last accepted response's cache-read plus cache-write usage, not uncached input: a warm replays the identical prefix. These amounts are carried in consistent micro-USD units (USD-per-million-token rate × tokens), so stored counters remain inspectable. Cost increases only after a successful warm. Planned warms are due 30 seconds before expiry, with a five-second final safety margin for supported lifetimes. The attempt timeout is limited to the remaining lifetime minus that margin; nothing starts inside it. Local warming keeps its existing cadence.

Count reservations happen before each physical attempt, including retries. Failed attempts retain their slot and can conservatively stop warming early. With restart persistence enabled, the reservation must commit immediately to an owner-only file before dispatch; a transient write failure skips that warm and can retry only before cache expiry. A durable-write refusal skips dispatch and rolls back the unsent in-memory reservation. Dispatched attempts keep their slot. The same private write records an unresolved dispatch's admitted cost; after a crash that cost counts as spent unless a failure was saved. A successful warm adds exactly its admitted cost, without changing the last real response's pricing baseline. If an unsafe folder disables the entire store for the process, the store neither writes nor restores there: warming stays memory-only and enforces all bounds, including the 24-warm-attempt cap, in memory. Legacy local `hours` keeps its existing memory-only behavior. Old records without the new bounds cannot start planned or `always` warming until a real request. After an in-process plugin reload onto a keep-warm manager retained in memory from a pre-policy plugin version, legacy warming continues through the older manager, using only the methods it has; planned warming needs the new reservation step that older manager lacks, so it waits for a server restart. Disabling local hybrid warming removes local targets immediately, but its one-per-transition restart-store sweep runs detached; requests and warm dispatches never await that bookkeeping.

### Runner reports and attribution limits

OpenCode 1, OpenCode 2 and Pi report `cache_touch` after each accepted ordinary OAuth response, even when warming is off or refused, and after each successful active-cache warm. Reports contain only `{kind:'cache_touch', at, ttl_ms, source}`: integer epoch milliseconds, the longest lifetime actually sent (`0`, `300000` or `3600000`), and `response | warm`. Without an override, reporting the longest of mixed markers tells the runner when every prefix can be gone. Reports are detached after host hand-off and never delay or block a response; a disconnected bridge, not auth, resends its newest failed touch before its next ordinary report. A touch estimates expiry, not a guaranteed cache hit.

`cache_warm_stopped` contains `{kind:'cache_warm_stopped', at, reason}` and is emitted only for a session that actually warmed. Reasons are exactly `cost-cap`, `count-cap`, `deadline-missed`, `outside-hours`, `session-ended` and `unsupported`. `count-cap` describes the 24-attempt stop. The idle limit of unpriced automatic warming also reports `cost-cap`. Running out of retries or time before the cache expires reports `deadline-missed`. A stopped or forgotten session, or a disappeared or invalid previously applied runner plan, is `session-ended`. A policy refusal, an eviction, an account change and any other reason are `unsupported`.

During a [client fallback round](refusal-fallback.md#returning-to-the-requested-model), keep-warm still targets only the requested model's saved prefix. Those warms report touches and stops under the ordinary rules. Accepted round steps reset the warm budget without replacing the saved prefix. Prime remains separate and has no session cache reports.

## Prime and lane start

Prime is opt-in quota-window priming. The **Extras** group in OpenCode and Pi can enable or disable it and shows each account's next due time and last result. In OpenCode 1 and 2, Prime runs without waiting for a chat request and picks up changes to `prime_enabled` in the shared settings file without a restart. After a confirmed five-hour reset, Prime checks fresh quota and limits, then approximately one minute after reset can send a minimal `claude-haiku-4-5` request. Cross-process claims prevent duplicate priming for the same verified Claude account/reset, even when OpenCode and Pi (or two OpenCode installs) use separate account files. Accounts without a verified identity are deduplicated only within the same account storage. This is a real request, not a quota API trick or a guarantee of free usage. Prime does not create a message thread or register a cache for keepalive. It stops when the host shuts down.

While enabled, Prime stores and cleans up its own claim markers in the private `<data>/cortexkit/anthropic-auth/prime/` folder. It uses the [same data home as CacheKeep](cachekeep-registry.md#location-and-permissions), including `XDG_DATA_HOME` when set.

| OS | Default Prime marker root |
| --- | --- |
| Linux | `~/.local/share/cortexkit/anthropic-auth/prime/` |
| macOS | `~/.local/share/cortexkit/anthropic-auth/prime/` |
| Windows | `%USERPROFILE%\.local\share\cortexkit\anthropic-auth\prime\` |

The folder is owner-only (`0700` on Unix, owner-only ACLs on Windows). If the folder cannot be used safely or a sign-in replaces the checked account before dispatch, Prime skips the request and checks again on a later tick. A token refresh for the same account does not stop a scheduled request. Older temp-folder markers are left untouched, so an old and a new plugin running side by side can each send one Prime request for the same account in a window.

In OpenCode and Pi, **Fire lane start** is an explicit one-shot action. It inserts a visible synthetic lane-start marker in the conversation and runs a one-token request through normal routing, custody, limits, cache shaping and transport. This warms the session's prompt cache for the next turn and counts as billed usage. It neither enables Prime nor installs an automatic schedule.

## Diagnostics and history analysis

Cache diagnostics are measure-only and require debug logging for their structured records. No records is not proof of no traffic. Use `/claude` → **Diagnostics** for logging and dumps; [dump handling](transports.md#diagnostics-and-dumps) explains the sensitive artifacts.

The repository's history analyzer reads an OpenCode SQLite database; unlike setup, it intentionally accesses a database. Run it from a repository checkout:

```sh
bun run analyze:cache -- --days 7
bun run analyze:cache -- --session ses_EXAMPLE
bun run analyze:cache -- --days 7 --json
bun run analyze:cache -- --db /path/to/disposable-opencode.db --days 7
```

`--idle-threshold-min` changes the idle-gap threshold used for estimates. These are retrospective estimates, not a billing oracle or proof that keepalive would have succeeded. Use a disposable copy for investigation rather than pointing test automation at a live host database.

See [accounts and quota](accounts-and-routing.md#quota-and-limits) for limits that can prevent warming, and [development](development.md#verification) for fixture-only test gates.
