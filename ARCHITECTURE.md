# Architecture

anthropic-auth lets coding agents use a Claude Pro, Max or Ultra subscription the way Claude Code does. It signs in with Claude's OAuth flow and keeps the tokens fresh. It reshapes each subscription request into the shape Claude Code 2.1.358 sends, and it spreads sessions across several subscription accounts while respecting their quota. Beyond that, it keeps the provider's prompt cache stable and warm, because on a long session the cached prefix is most of the cost.

It runs in three hosts and shares one core:

- **OpenCode 1.x and 2.x**, as the npm plugin `@cortexkit/opencode-anthropic-auth` (`packages/opencode`). OpenCode 1 loads `AnthropicAuthPlugin` and wraps the Anthropic provider's `fetch`. OpenCode 2 loads the `./server` export's `setup` and goes through common-auth's OpenCode 2 installer. The package's default export carries both, so one install serves either host.
- **Pi**, as `@cortexkit/pi-anthropic-auth` (`packages/pi`). It replaces Pi's built-in `anthropic` provider with its own stream implementation.
- **Core**, `@cortexkit/anthropic-auth-core` (`packages/core`): OAuth, accounts and custody, routing, quota, cache, request shaping helpers, message threads, relay, dumps and menus. Both host packages import it by name. Core bundles `@cortexkit/common-auth` (a dev dependency, pinned exactly) into its own `dist`.

Accounts are kept either in a **local pool** on disk or in the **Claustrum vault** (a local credential service; see Custody). `docs/` has the user-facing detail for each subsystem.

## Terms

- **Main account / fallback accounts:** the pool's primary Claude account and any further accounts. Routing and the sidebar call the primary `main`.
- **Route:** one place a request can go: an OAuth account, or (local mode only) a paid API key.
- **Custody:** who holds the credentials. **Local** means the native pool files on this machine. **Vault** means Claustrum, reached through an enrollment approved once per host kind. While a host is enrolled, local credentials never serve, refresh, poll or warm (the exclusive-vault rule).
- **Placeholder:** a non-secret entry in the host's own auth slot that makes the host route Anthropic requests to this plugin without holding a real token. OpenCode 1 uses an expired OAuth tombstone (`claustrum-tombstone:v1:anthropic`). OpenCode 2 uses common-auth's `common-auth-placeholder.anthropic`. Pi uses common-auth's move-aside slot, with an inert API-key placeholder.
- **Body signature (`cch`):** the hash Claude Code writes into its billing line (`cch=`), computed over the final request body. Any later change to the body needs a new signature.
- **Sticky session:** in `sticky-balanced` routing, a session stays on the account it was given, so its prompt cache stays valid.
- **Hold:** keeping a session on its exhausted account and asking the host to retry later, instead of moving it and paying for a cache rebuild.
- **Killswitch / quota floor:** a user-set minimum remaining quota below which an account is refused locally.
- **Prompt cache, TTL:** Anthropic caches a request prefix for 5 minutes or 1 hour. Changing any byte in the prefix makes everything after it a cache write again.
- **CacheKeep (keep-warm):** resending a session's last accepted request with `max_tokens: 0` shortly before its cache expires, so an idle session keeps its cache.
- **Message thread:** Anthropic's `message-threads-2026-08-12` beta. After a full `create` request, later requests (follow-ups) send only the new messages and the billing line, without the rest of the system prompt or the tools, and point at the previous response.
- **Server-side fallback:** Anthropic's safety fallback (`fallbacks: "default"` with beta `server-side-fallback-2026-07-01`). When a model refuses for safety, Anthropic reruns the request on a fallback model in the same response.
- **Client fallback round:** a temporary switch to a fallback model after an eligible refusal. Core shares the retry and round policy across OpenCode 1, OpenCode 2 and Pi.
- **Effort marker:** an empty system message carrying a changed reasoning effort mid-conversation, so the top-level effort (part of the cached prefix) never changes.
- **Turn note:** a turn-scoped system message (`clear_at: "next_user_message"`). The plugin adds its own turn-end note, and places notes a Thalamus runner supplies.
- **Insula:** the vault side's shared quota cache. In vault mode the plugin reads quota from it instead of polling Anthropic for every account.
- **Thalamus:** the runner that hosts agent sessions on this machine. The plugin reads routing advice and turn notes from it through the `cortexkit.routing` accessor, and in hosted mode reads vault accounts through its relay (see Custody).

## Code map

| Layer | Where | Role |
|---|---|---|
| OpenCode 1 entry | `packages/opencode/src/index.ts` | Plugin factory: auth loader with custom `fetch`, message and header hooks, `/claude` command, background services, dispose. |
| OpenCode 1 request shaping | `packages/opencode/src/transform.ts` | Rewrites URL and body, and rewrites the SSE stream on the way back. |
| OpenCode 2 | `packages/opencode/src/v2/` | `setup.ts` installs common-auth's OpenCode 2 adapter. `source.ts` chooses accounts and retries. `adapter.ts` shapes and sends requests. Also menus, sidebar projection, keep-warm and Prime. |
| OpenCode shared | `packages/opencode/src/` | Effort plan transport, billing lineage, cache-diagnostics integration, sidebar state, RPC for the TUI, setup CLI. |
| TUI | `packages/opencode/src/tui/`, `src/tui.tsx` | Sidebar (shared common-auth frame) and `/claude` dialogs, precompiled to `src/tui-compiled/` at build time. |
| Pi | `packages/pi/src/` | Provider registration, request conversion (`convert.ts`), streaming and transport (`stream.ts`, `transport.ts`), commands, keep-warm. |
| Core accounts | `packages/core/src/native-*.ts`, `pool-*.ts` | Native account runtime, local credential service and refresh coordinator, vault runtime and custody, enrollment authority, migration, host auth slots, menus. |
| Core request | `packages/core/src/` | `cch.ts` and `claude-code.ts` (billing header and body signature), `api-key-request.ts` and `api-route-url.ts` (paid routes), `cache-diagnostics.ts`, `model-capabilities.ts` (per-model handling), `message-threads.ts`, `request-gzip.ts`, `relay.ts`, `thinking-binding.ts`, `mid-conversation-output-config.ts`, `turn-end-note.ts`, `oauth-origin.ts`. |
| Core refusal fallback | `packages/core/src/refusal-fallback-*.ts`, `server-fallback.ts` | Client target choice, retries, stream joining, rounds, thinking records and cache return; Anthropic fallback boundary and usage markers in server mode. |
| Core policy | `packages/core/src/` | `routing.ts`, `sticky-routing.ts`, `killswitch.ts`, `quota-manager.ts`, `quota-headers.ts`, `insula-quota.ts`, `quota-refusal.ts`, `session-cache-activity.ts`. |
| Core cache | `packages/core/src/` | `cache1h.ts`, `cachekeep.ts` (keep-warm manager), `cachekeep-store.ts` (restart store), `cachekeep-registry.ts` (cross-process session list), `prime.ts`. |
| State layout | `packages/core/src/state-layout-*.ts`, `holder-registry.ts`, `layout-fence.ts` | Fenced relocation of OpenCode's machine-written state out of its config folder. Pi registers holders but keeps its legacy layout. |
| End-to-end | `packages/e2e-tests/` | Real OpenCode processes against mock Anthropic, relay and Claustrum servers. |

`STRUCTURE.md` has the directory map and where to add code.

## Request lifecycle

The OAuth order is the same on every host. Only the hook that runs each step differs (see the host sections). Paid API-key routes use the separate policy under Transport.

1. **Admission.** Choose an account for the session (see Routing) and check it against quota policy. A request blocked by the user's own floor or killswitch is refused locally, with a message naming the limit and when it resets.
2. **Authorization.** Get a valid access token for that account. In local mode this goes through the refresh coordinator. In vault mode each send asks the vault for a fresh scoped receipt. A healthy request (valid token, known identity, ready roster) takes **no lock** before it is sent; per-host tests count lock acquisitions to enforce this.
3. **Shaping.** Rewrite the body into Claude Code's shape:
   - **Identity and billing:** sanitize OpenCode's identity out of the system prompt and prepend Claude Code's identity. Add the billing header with its `cc_version` suffix (pinned per session from the first user message) and request lineage (`cc_prompt_id`, `cc_prev_req`).
   - **Tools:** prefix tool names with `mcp_`.
   - **Cache:** place cache breakpoints for the chosen strategy (explicit, automatic or hybrid; at most four) and set the cache lifetime.
   - **Per-model handling** from `model-capabilities.ts`: thinking mode, rejected forced tool choice, effort markers, thinking-binding controls, turn-end notes, server-side fallback, fast mode, beta lists. Per-message effort covers Fable 5.1/5.2 and Mythos 5.1/5.2, plus Opus 5/5.5, Sonnet 5.5 and Haiku 5.5 with adaptive thinking.
   - **History checks:** refuse locally, before anything is signed, a history that ends on a meaningful assistant turn or carries effort markers that don't match the session's plan.
4. **Message thread.** On the final OAuth body, decide `create`, `continue` or stateless (see Message threads), then compute the `cch` body signature once.
5. **Transport.**
   - **Destination:** OAuth requests go only to `https://api.anthropic.com` or the custom gateway in the user's settings file. Neither the provider `baseURL` nor `ANTHROPIC_BASE_URL` moves them. A saved paid-route URL takes precedence over `ANTHROPIC_BASE_URL`; the environment variable applies only when the API-key route has no saved URL.
   - **Paid API-key routes:** the plugin adds no Claude Code identity, `mcp_` tool prefix or `cch` body signature. It still checks history. It removes internal fallback state and OAuth-only betas. It applies model aliases. `ANTHROPIC_CUSTOM_HEADERS` applies only to these routes. HTTPS certificates are always verified.
   - **Direct sends:** large direct OAuth bodies, including eligible CacheKeep warms, are gzipped the way Claude Code does. OpenCode 1 and Pi resend an eligible rejected body once uncompressed. OpenCode 2 cannot resend its host-owned initial request. An eligible rejection turns gzip off for later sends.
   - **Relay:** the optional Cloudflare Worker relay supports HTTP and WebSocket on OpenCode 1 and Pi, and HTTP only on OpenCode 2. A relay failure falls back to a direct send at most once per request.
   - **Abort:** the caller's abort signal ends the request at every step, including pre-send quota, profile and refresh work, which also have their own 30-second limits.
6. **Response.**
   - **Stream:** the OAuth stream is rewritten on the way back: `mcp_` prefixes are stripped, refusal fallback is handled according to the selected mode, and in-stream API errors can become retryable connection errors.
   - **Bookkeeping:** rate-limit headers are read as quota evidence, the thread anchor is recorded, and the request is tracked for keep-warm once Anthropic accepts it. Bookkeeping writes never delay the response. At shutdown they get a one-second grace before pending lock waits are cancelled.
   - **Cache diagnostics:** eligible OAuth conversation requests link to the previous response's opaque message ID. Every host emits cache-result and beta-list debug records for them. Paid requests, forks, Prime and keep-warm do not advance that chain.

### OpenCode 1

- **Hooks:** `experimental.chat.messages.transform` adds checksum-bound effort markers to user turns and assigns prompt ids. `chat.headers` attaches internal correlation headers (effort plan, billing lineage, lane start). The `fetch` wrapper reads those headers, strips them, and runs steps 1-6.
- **Several projects, one server:** one OpenCode server runs a plugin instance per project. The instances share one native account runtime through leases, coalesce token refreshes per account store, and keep one loopback RPC server per project for the TUI.

### OpenCode 2

- **Installer:** common-auth's installer owns the provider integration. The plugin supplies `chooseAccount`, `retrySameAccount`/`dropSameAccountRetry` (vault-newer, local-newer, relay-to-direct and interrupted-read retries) and `rewriteResponse`.
- **Placeholder:** OpenCode 2 routes to the plugin only when the selected Anthropic connection is the plugin's exact placeholder. Stock API keys, OpenCode's own Anthropic login and custom proxies pass through untouched.
- **Holds:** OpenCode 2 holds by returning a retry delay from the installer, capped at 15 minutes per hold.
- **No WebSocket relay:** a selected WebSocket relay is refused before dispatch.
- **Pricing:** OAuth models show zero token prices by default. `cost_zeroing_enabled: false` restores catalogue prices. API-key prices are unchanged.
- **Command:** `/claude` emits a menu-open event. Without a TUI subscriber it posts no text fallback.

**After a cut reply.** When the connection breaks in the middle of a reply that has shown output, common-auth asks `retrySameAccount` and the host continues the reply in a new request.

- **Same login:** the reply is pinned to the login that showed its first part. Each loss gets a fresh check of that login and a fresh credential, as long as each part brought new output, up to the host's ten retries. A login that is off, signed out, removed, replaced by another account or below the user's own floor ends the turn; nothing else takes over.
- **Another login:** only a limit that Claude proved used up until a known reset releases the reply, before the next send or when that send gets a 429. The normal routing rules then choose, without the used-up login. If no login is free, the turn ends with the reset time.
- **Extra usage:** with `use_extra_usage` on, a reply whose login has used up its included limit leaves for a login that still has included room, as a new message would. It stays, on extra usage, in `sticky-balanced` routing, when shared routing named the login, and when no other login has both included room and a usable credential (`limitToLeave` in `v2/source.ts`).
- **Credential lookup:** when it fails only for a moment (`NativeTransientAccountError`, for example while another process saves the accounts), it is tried again on the same login with short pauses, for about ten seconds. No lock is held in between, and the request's abort signal or shutdown ends a pause at once. After that, and for any other failure, the turn ends.

The hosts differ here:

| Situation | OpenCode 2 | OpenCode 1 and Pi |
|---|---|---|
| A reply is cut | The same login goes on, as described above. | The host sends the request again as a new one, and routing may choose any login. |
| A cut reply from a paid key | Never continued; the turn ends. | The host can send it again. |
| The connection breaks after the end of the reply | The reply counts as complete. | The same. |
| The credential lookup fails after a cut | Tried again on the same login for about ten seconds, then the turn ends. | The host retries. |

### Pi

- **Provider:** `registerProvider('anthropic', …)` with `streamSimple`.
- **Conversion:** `convert.ts` builds the body. Pi's documentation paragraph is moved out of the top-level system prompt into a cached block before the first user text, because its text can trigger OAuth billing rejection. Signed thinking is replayed only when it came from the same API and model.
- **Effort history:** rebuilt from the session branch on each `turn_start`, including compaction. Top-level effort stays at its baseline when per-message effort applies. Changes are inserted at the dispatched history boundaries.
- **Threads:** a whole-turn lease keeps tool-loop steps on one thread.
- **Refusal fallback:** Pi uses the same three modes as OpenCode, including Anthropic's server-side fallback in `server` mode.
- **Command:** `/claude` can refresh quota. It can edit quota floors and killswitch thresholds. It can fire a lane start: a visible marker turn with a one-token request that warms the session's prompt cache before the next real turn.

## Shared user settings

`settings-definition.ts` declares the flat, user-only settings and generates the published Core schema at `packages/core/schema/anthropic-auth.schema.json`. OpenCode 1, OpenCode 2 and Pi use `settings-service.ts` over common-auth's public settings handle. The service is shared by resolved user-file path, with a lease per runtime/instance and the watch closed on the last release. Startup and watch changes resolve a whole generation in memory (no-model plus each model-capability row); requests never read or lock the settings file. `native-runtime-settings.ts` merges that generation with the account stores' remaining state and directs menu writes. No project settings file is read, watched or reported.

The target is `$HOME/.config/cortexkit/anthropic-auth.jsonc` on Linux/macOS, `%APPDATA%\cortexkit\anthropic-auth.jsonc` on Windows, or the full `cortexkit/anthropic-auth.jsonc` path under an absolute `XDG_CONFIG_HOME` on any OS. `settings-paths.ts` also resolves `ANTHROPIC_AUTH_SETTINGS_FILE` and separate installs. Separate installs retain legacy settings reads/writes and do not watch the shared file. See [settings paths and overrides](docs/settings-file.md).

`settings-start.ts` and `settings-move-run.ts` run the one-time startup move, using common-auth's `moveSettingsOnce` and the existing source-writer locks through publication. The holder/version fence checks that no older live plugin process can still read or write the old settings before allowing the move. Default targets read both hosts' current-custody sources; a custom target or private XDG config home reads only the acting host's resolved stores. Sources remain byte-identical and keep serving the state that did not move. The owner-only `moved` marker records a completed move, even one with no sources; a hand-made file that parses is marked too. `.MOVED_READPLEASE` notes are for people, never authority. A later host takes ordinary settings from the file; `settings-host-import.ts` fills only stricter legacy protection that the file does not already set for that host, once, with `moved.<host>` recording the check. A failed/refused import keeps that host in legacy mode until a later start retries.

`resolveSettingsPaths` supplies the original suffixed paths beside the user file and, when available, `<state root>/settings/<key>/`, keyed by the canonical parent and configured filename. The beside record is authoritative; only an absent beside record lets Core check the state copy. State writes are best effort and start after the operation's beside writes. An unusable mirror does not sideline a usable settings file. A later release will stop writing beside the user file and remove the old copies.

Protection values are applied as a complete set. An unusable file keeps last-good values; startup recovery uses the host's applied copy, then its own readable legacy store, then restrictive defaults. `settings-protection-copy.ts` atomically maintains owner-only `applied.json` records in both locations, with a complete set per host and no credentials. Only usable user-file protection is copied. Missing-file menu writes preserve both hosts' known sets with host overrides and host-tagged floors; the writer's values reach both only when the peer has no set. Unknown protection refuses recreation. The old pool/vault settings sections remain intact for rollback, and the beside-file records keep recovery and move authority visible to 2.17.x.

## Custody

`readNativeEnrollmentMode()` (backed by common-auth's `enrollmentAuthority()`) is the only custody authority. It is read fresh for each operation, as the last awaited step before credential use or publication.

- **Local mode:** the native pool.
  - **Files:** accounts, relay settings and quota metadata live in `anthropic-auth-pool.json`; moved user settings are retained there for rollback and legacy/separate installs. State lives in `anthropic-auth-pool-state.json` and `anthropic-auth-native-state.json`, with a migration journal and custody roster in their resolved path set. Paths come from `pool-paths.ts`, and private credentials are written owner-only.
  - **Refresh:** the refresh coordinator refreshes each credential under its lock and fences every publication by account UUID and credential version. A spent refresh token's successor is always persisted, even when the request that triggered it is gone.
- **Vault mode:** stopped-host setup (`opencode-anthropic-auth setup --claustrum`) enrolls the host kind with Claustrum (`anthropic-auth-opencode`, `anthropic-auth-pi`). The enrollment token stays in an owner-only file under `~/.local/state/cortexkit/anthropic-auth/`.
  - **Roster:** the vault runtime discovers a secret-free, UUID-verified account list and keeps it, with relay settings, routing pins and quota, in a separate `anthropic-auth-vault-*.json` namespace. Shared user settings are custody-independent; the old vault settings section remains for rollback and legacy/separate installs.
  - **Receipts:** each send gets a fresh common-auth receipt. A rejected send is retried once on the same account only if the vault proves a newer record version.
  - **Refused logins:** a definite per-login refusal stops offering that login in memory for up to 60 seconds, or until a newer inventory or authorization answers for it. Discovery runs in the background without holding up the request. An ambiguous missing record also starts discovery but does not stop offering that login. A late refusal from a replaced connection does neither.
  - **Outages:** an unreachable vault never falls back to local credentials.
- **Hosted mode (Thalamus):** when Thalamus launches the host with `CORTEXKIT_VAULT_HOST=thalamus`, the plugin reads vault accounts through Thalamus's relay (common-auth's `connectVaultHost()`), with no enrollment of its own. The same vault folders, routing pins and Insula quota are used, so a session keeps its account when its host moves under Thalamus. Local accounts never serve, and setup, Connect and Disconnect are refused.
  - **Marker latch:** the marker is read once and fixed for the life of the process (`native-vault-host.ts`). If it ever reads differently, every request is refused until restart, and a synchronous check runs right before each credential is returned, sent or saved.
  - **Relay outages:** the current connection keeps serving its kept receipts while a new client is tried in the background. The plugin switches only after a real roster read through the new client succeeds, then closes the old one once. A switch never retires a token already in use. A 401 on a token issued before the switch gets one fresh authorization and one retry.
  - **Pi:** Pi only reads its auth slot. A real Claude login there is refused per prompt with a fixed message; Pi still starts, and other providers are unaffected.
- **Moving between modes:** both directions happen only in stopped-host setup: migrating 1.x sidecar files into the native pool, enrolling, and disconnecting (which restores local state byte for byte). Running hosts only read enrollment state. The `/claude` menu explains, but never enrolls. `docs/custody-state-machine.md` has the file map and transitions.

## Routing

Modes are `main-first` (default), `fallback-first` and `sticky-balanced` (`routing.ts`). All modes respect the killswitch and per-model scoped quota. A paid API-key route (local mode only) is used only after fresh general OAuth exhaustion is confirmed.

Before a reply has shown output, a definite refusal from the vault lets the existing chooser try other Claude logins. The refused login and any login that already sent that message stay out of the replacement offer, which is a new question to shared routing. Losing a sign-in does not open a paid key, move a lane start, or move a reply that has already shown text.

`StickySessionRouter` (`sticky-routing.ts`):

- **Assignment:** [sticky-balanced routing](docs/accounts-and-routing.md#routing-modes) chooses an account for a cold session based on spendable quota, reset timing and prompt usage. Assignments are stored as SHA-256 session hashes in a cross-process locked file, and expire after seven inactive days. Changing the requested model discards the old assignment. A client fallback round does not change it.
- **Confirmed exhaustion:** the local rule is to hold only when every exhausted window that blocks the request (5-hour, 7-day or the model's scoped window) has a known future reset, and the latest reset plus a per-session jitter fits before the session's cache expires and within `routing.maxSameAccountWait` (`0`, `15` minutes by default, or `max`). Otherwise the local chooser tries another account. On OpenCode 2 and Pi with shared routing, this rule governs the local fallback. A `continue` answer that names the failed login without a hold, and without a wait before it, doesn't shorten such a hold: routing's word counts only where the plugin would otherwise leave the login or end the task. An answer that names another login can move the session even when the local rule would hold it.
- **Unconfirmed 429:** the local sticky rule retains the account up to `MAX_UNCONFIRMED_SAME_ACCOUNT_RETRIES` (2) times per turn, with waits of at most 60 seconds each. The third unconfirmed 429 moves the session locally or, with shared routing on OpenCode 2 and Pi, removes the failed login from the next ask. On OpenCode 2, the failed login remains eligible for retry offers during the two retains, but an accepted answer can move the session sooner. With shared routing, OpenCode 2 and Pi apply the two retains in every mode. Without it, only `sticky-balanced` has them.
- **No route:** a complete pool with no eligible route returns an explicit refusal (sign in again, or a quota 429, or a non-retryable 412 when waiting is off). An incomplete pool fails retryably. Pi asks the send's own policy (`sendAdmits`) before a sticky placement, because a usage reading can lag behind a refusal, and names the reset from the refusal when no other login is left.

**Shared routing.** When Thalamus provides the `cortexkit.routing` accessor, hosts ask with a 2-second answer deadline. OpenCode 1 still asks in every routing mode, including account switches on retry, and keeps its local chooser in charge. On OpenCode 2 and Pi, local rules decide which logins to offer or remove; the accepted routing answer decides where the session goes. After a 429 with a confirmed quota window that can be named, the host schedules any `exhausted` reports before sending a `continue` ask that identifies the failed login and window. Failures that require removing a login, such as a terminal 401, a 403 or a server error listed in `fallbackOn`, exclude it from the next ask's offers and warm-login hint. OpenCode 2 keeps removals through the request's retry chain and does not ask again for a 429 on a login with an active hold. Pi asks at the start of a model request and can ask once more in the same stream invocation on its sticky path. If the replacement fails, Pi returns that failure to the host without another ask or local move. Removed Pi logins stay out of host retry asks until a send succeeds or the turn changes. Without the accessor, local routing applies. When routing gives no usable answer, the session's stored assignment is tried first in every mode, so a silent answer doesn't move a session off the login that holds its cache; if that login can't serve, fails before anything is sent or was removed from the request, the local order decides. In `main-first` and `fallback-first` a changed model doesn't matter for this, and a login that would spend extra usage gives way to one that would not. The hosts store routing's choice when they take it, and in the ordered modes also the login that local order served from (`recordServed`), so the assignment names the login of the conversation's last accepted reply; titles and other side requests don't change it. An explicit routing refusal is surfaced. The plugin sends detached `served` and `exhausted` reports. OpenCode reports when a host-owned routing or quota wait starts; Pi reports both ends of waits it owns and the start of host-owned retries.

**Waiting for an account.** Routing can answer `concurrency_full` with the time to ask again: every login is busy, or every login is used up and a saved reset is under way (`reason: "saved_reset"`). `routing-relay.ts` then asks the same question again, at the start of a request and after a refusal in the middle of a task.

- **Bounds:** OpenCode 2 waits up to 240 seconds in its `retry` hook. When the vault proves that a login can't serve, before dispatch or while checking a 401, the new choice uses what is left of 240 seconds since the request's first choice. OpenCode 1 gives a request 5 minutes to answer, so its waits after a refusal share what is left of 240 seconds since the request began; after that the refusal becomes a host retry. Pi has no bound, except 240 seconds without any answer from routing. None of this depends on `routing.maxSameAccountWait` or the cache's lifetime.
- **Stopping:** OpenCode 1 and Pi pass their abort signal. OpenCode 2's `retry` hook gets none, so `v2/install.ts` gives each running hook its own signal from the hook's first step. `session.execution.interrupted`, a deleted session and anything else that ends the request abort it, whatever the hook is doing at that moment. A stopped hook answers "no retry".
- **Changed accounts:** after a refusal the offer is rebuilt before every repeated question. A changed offer gets a new request id.
- **The answer:** silence during a wait never leads to a local choice. A login named after a wait (`endedWait`) is used even if it just refused the request with a 429, or this host has a confirmed refusal, a refusal of its extra usage or a reading at 100% for it. When this host recorded those doesn't matter: a request that left before the reset can be refused after it, and only routing knows when each refused request started and when each limit was reset. Each request takes a login back this way once; the next refusal follows the usual rules. The mark is also set when the logins were only busy. Such an answer promises no newer reading, so at worst one more request is refused. A login that answered 401 or 403 is never taken back, and neither is one whose 429 named no limit but asked for a delay: that delay is waited out first. The mark travels with the choice and its send, never with the session, so no other request passes a limit with it. A login that is missing, disabled, signed out or removed from the request stays unused, and the user's own quota rules apply as they do to an answer without a wait.
- **Extra usage that ends:** when Claude refuses a send that was on extra usage, the request leaves that login out, but with shared routing it stays in the offer. The `continue` question names the included limit the send had gone past (`passedLimitWindow`), because the refusal need not name it again. Only an answer after a wait brings the login back, once, and that send is not on extra usage. OpenCode 1 always offers every login, so there the same rule only decides whether the answer counts.
- **Without a wait:** a login that routing names at once, although this host has a used-up included limit on record for it, is used too, on all three hosts and with the same once-per-request bound: a saved reset can finish between a send and its refusal. The just-refused login is taken back only when its refusal proves a used-up limit. A refusal of extra usage still blocks here.
- **Afterwards:** a served request also ends the records of refused extra usage that cover its model, if it left after them. Otherwise the next step would be refused again.
- **The text at the end:** it follows routing's last answer. For busy logins it names the concurrent-request limit. For used-up logins (`saved_reset`, or a final `account_limit_exhausted`) it names the usage limit and the earliest reset that Claude gave (`ConfirmedRefusals.earliestReset`). A final answer without a known reset keeps the general text.
- **Reports:** a wait for a saved reset is reported to Thalamus as `account_limit`, a wait on busy logins is not reported.

**Thalamus billing.** Ordinary model sends and CacheKeep warms report their payer, request kind and token usage on every host. Prime does not emit a session billing report. Thalamus bills Pi fork answers itself.

## Quota

- **Polls:** `QuotaManager` polls Anthropic's usage endpoint per account (default every 5 minutes), keyed by stable account identity, not the rotating token. A 429 backs off. A 403 is a policy error and never arms a backoff.
- **Unread logins:** a request that would be refused because a login has no current reading first tries to get one (`readUnreadLogins`, OpenCode 1 and Pi). It waits for a check of that login that is already running, in any project or process. After a 5xx, a lost connection or a timeout it may also check the login once during the backoff; if that fails too, no request checks again until the new backoff ends. Then the request chooses a login once more. A request that a login can serve never waits for this. OpenCode 2 checks unread logins on every choice.
- **Headers:** each response's `anthropic-ratelimit-unified-*` headers update the 5-hour and 7-day windows without dropping poll-owned scoped windows (such as the Fable weekly limit) or extra usage. A 429's own headers decide whether exhaustion is confirmed before any re-poll.
- **Insula:** in vault mode, quota comes from Insula first. A reading Insula marks as failed upstream is used as-is, without re-polling the endpoint that is refusing.
- **Ultra:** a successful reading with a weekly window but no 5-hour window means the account has no 5-hour limit.
- **Writes:** quota is written through common-auth's coalescing pool writer, fenced by account and credential epoch. Stored formats stay readable by the last published release, so a rollback never disables an account.
- **Unsaved vault usage:** a reading or failed check of a vault login counts before it is saved. A newer record version of the same account doesn't end it, and `sameAccount` decides what the same account is. Another account, a removed login or a newer reading ends it. Profile, auth lineage, Prime counters and backoff resets carry no clock of their own to merge by, so an older record version may not write them.

## Prompt cache

- **Strategy:** set per account (`cache1h.ts`): explicit breakpoints, automatic, or hybrid. Hybrid keeps a stable system anchor. When the last two user or tool-result boundaries are more than 20 content blocks apart, it moves that marker to a bridge anchor on the earlier boundary, so the latest marker's 20-block lookback still reaches a cache entry. A full request after accepted thread continuations may use that slot, or in explicit mode the slot of the first marked system block, for the previous full request's cache boundary, as described below. A refusal-fallback return marker takes priority.
- **Lifetime:** an unset or `default` `claude_cache_enabled` selects the 5-minute cache on every host. `on` selects 1 hour. `off` selects 5 minutes. A Thalamus session policy can override the choice.
- **Keep-warm:** `CacheKeepManager` (`cachekeep.ts`) tracks up to 32 sessions, within a 64 MiB UTF-8 body budget, once Anthropic has accepted their request.
  - **Memory:** the manager and restart writer share one `KeptBody`. It gives up the request string when it can reuse the restart file's gzip bytes, or compacts the exact text off the request path if the file isn't written in time. Later writes and warms decode asynchronously, and a warm reuses its decoded request when saving its reservation. Model routing and policy checks use captured request metadata. Reply usage compares the original string if available, or its byte length and digest after compaction. When a refusal-fallback round starts, it prepares a compact descriptor of the last live request's cache marker for the return to the requested model.
  - **Timing:** it sends the prewarm 5 minutes before expiry, on the account that served the session. Transient failures retry at about 20, 40 and 60 seconds until the cache would expire. A refusal a retry cannot fix (killswitch floor, account disabled or signed out, changed login, vault refusal) stops warming that session with one warning. So does a session that moved to another login: `peekRoutingAccount` answers from memory where the session is now. With shared routing or in `sticky-balanced` that is the stored assignment, and an unknown one lets the warm go ahead. Otherwise it is the first login in local order that can serve, passing over one whose included limit is known to be used up.
  - **Restarts:** every host saves the latest accepted body per session, gzipped and owner-only, under `cortexkit/anthropic-auth/cachekeep-restore/` in the data folder. A restarted host warms again from there. OpenCode 1 assigns one project instance to each restored session. Pi restores only its own session.
  - **Session list:** each process publishes session ids and cache timing, never bodies or tokens, to `cortexkit/anthropic-auth/cachekeep-sessions/` (documented in `docs/cachekeep-registry.md`).
- **Per-session policy (Thalamus):** `session-cache-policy.ts` reads a session's `{ttl, keep_warm, hours}` through common-auth's `sessionCachePolicy`, synchronously, on every OAuth request and before every warm. No policy, or an invalid one, leaves the plugin's own settings in charge, field by field.
  - **Lifetime:** `none` strips every cache marker from the final body (after Pi's `onPayload`), and `short` and `long` set 5-minute or 1-hour markers. The applied lifetime is read from the body actually sent.
  - **Keep-warm modes:** `off`, `hours`, `always` and `auto` are decided by common-auth's pure `decideCacheKeep`. `hours` and `always` stop after 24 warm attempts without a real request (`count-cap`), and this also applies to the local "always" setting and to warms for the requested model during a fallback round. `auto` stops before the summed warm reads would cost as much as one rewrite at the applied lifetime.
  - **Durability:** each attempt's count and admitted cost are written owner-only before the warm is sent, so a restart cannot reset the cap. An unusable restart folder keeps every bound in memory instead.
  - **Reports:** an accepted response or a successful warm of the tracked cache sends a detached `cache_touch` with the applied lifetime, and a warmed session's retirement sends `cache_warm_stopped` with a shared reason. Neither can delay a request. During a fallback round, warms of the requested model's kept prefix follow these same reporting rules.
- **Activity:** `session-cache-activity.ts` records when each session's cache was last refreshed by an accepted response or a successful prewarm. The sticky hold rule uses it.
- **Prime:** an opt-in five-hour window starter. On OpenCode 1, OpenCode 2 and Pi it sends one `max_tokens: 1` Haiku request per account when the window's reset has passed. On OpenCode 1 and 2 its scheduler starts with the plugin and follows `prime_enabled` changes without a restart. A marker keyed by the verified Claude account in the [per-user data folder](docs/cache.md#prime-and-lane-start) makes sure only one process using that folder fires per reset, even across separate account files and hosts.

## Message threads

`message-threads.ts` is shared by all three hosts and runs on the final wire body. A request continues the thread only when all of these hold:

- it has an anchor from the previous accepted response, on the same account and credential, less than 5 minutes old. The credential is the stable row, not the token: the vault credential id, or the local account row and its login epoch, so a routine token refresh keeps the thread;
- every fixed field is identical: model, thinking, effort, tool choice, context management, fallbacks, betas, system and tools. On supported cache layouts, Core first restores the accepted create's system/tool cache annotations, preserving wire key order; normal per-request billing fields are excluded from the comparison;
- every earlier message matches its canonical thread-history hash, ignoring protocol `cache_control` annotations. The anchor holds the digests packed at 32 bytes per message;
- exactly one new assistant reply matches the reply fingerprint the stream recorded.

**What a follow-up sends:** as in Claude Code, `system` holds only the billing line, which changes with every request, and `tools` is left out. Anthropic keeps both from the `create` request. Every other field is sent as on a full request, `tool_choice` included. The comparison above always uses the full request, so a changed system block or tool still starts a new thread. The fields are removed after that decision and before signing, so `cch` and gzip cover the body as sent. Everything else keeps the full request: resends, the refusal-fallback retry, keep-warm and its restart copy. Request dumps show the body as sent.

Anything else sends a full `create` request. Title, summary, compaction, keep-warm, Prime and WebSocket relay requests stay stateless. Each full request inside a session logs one debug line with a fixed reason code (for example `reply_changed` or `identity_changed`) and no content.

Direct request dumps keep only the path of a session's previous dump in memory. The next dump reads that artifact for the diff; a swept or unreadable artifact yields no diff.

**Full-after-thread cache boundary:** after at least one continuation has been accepted since the last full request, a new full request may reuse that full request's last message marker, including one nested inside a tool result. Core retains only the marker's position, lifetime, accepted time and hashes of its prefix and account/credential identity. The prefix and speed must still match, and the entry must not have expired. The beta list doesn't count, because Anthropic reads an entry that was written with another list; records saved by 2.31.0 and older include it and are matched with the lists of those versions. The marker replaces one other marker, never exceeding four. In `hybrid` on OpenCode it is the system/lookback marker. In `explicit` on OpenCode, or whenever the host's own markers stand, it is the first marked system block: hosts usually mark a later system block too, whose entry covers the first one, and the tools marker survives any change of the system prompt. On Pi it is the system marker. It cannot replace a refusal-fallback return marker. If no slot is offered, Core skips the prefix hash and body clone. Every failed condition leaves the ordinary full body untouched and logs one content-free tail reason such as `prefix_changed`, `slot_taken` or `layout_unrecordable`. A create directly after a create, and a session that has only sent stateless requests, never gets this extra boundary.

All three hosts persist the full-after-thread cache-boundary metadata across restarts. A restart does not preserve a live continuation anchor.

**Wire safety:** 1-hour markers must precede every 5-minute marker, across the whole thread. Anthropic counts the markers on the created system prompt and tools again on every follow-up, although the follow-up doesn't send them. So Core budgets and checks the continuation while it still has them, and also refuses a 1-hour marker once the thread has sent a 5-minute one; invalid order falls back to the untouched full request rather than repairing the accepted fixed fields. Every accepted create records the fingerprint and last message marker from the body actually sent. Fixed annotation layouts must be recordable before a tail marker can replace another marker. `thread-cache-markers.ts` remembers the left-out markers, so billing reports, cache touches and cache diagnostics still see the lifetimes that apply to a follow-up.

**Recovery:** if Anthropic rejects a continue, with a thread error code or with a 400 that names `system`, `tools` or `tool_choice`, the plugin resends once with the full conversation as a new thread. If that create is rejected for using threads, it resends once more statelessly and turns threads off for that account until restart. That last retry keeps the saved cache boundary, too. A thread problem never reaches the user as an error when a stateless send would work.

## Content-filter fallback

The shared user setting [`refusal_fallback`](docs/refusal-fallback.md) controls eligible OAuth requests on OpenCode 1, OpenCode 2 and Pi. It replaces both OpenCode environment switches. The old server-first client backstop is gone.

- **`client` (default):** Core handles a current primary refusal when its model and category have a fitting target. It shapes requests and selects betas for the requested model before swapping to the serving model, then prepares threads and signs the body. Each extra send rechecks authority, the credential and destination, and quota for the model it sends, without waiting for admission. A refused thread continuation is retried as a full target create.
- **`server`:** eligible requests send `fallbacks: "default"` with `server-side-fallback-2026-07-01`. Core encodes Anthropic's `fallback` block as a hidden thinking marker (`cortexkit-server-fallback-v1:`) that all three hosts can store and replay. The separate per-attempt usage marker (`cortexkit-server-fallback-usage-v1:`) is stripped before each outgoing request; top-level usage retains the billed sum. A refusal after a completed tool call with no call still open ends as `tool_use`. No client retry or round is started.
- **`off`:** Core passes refusals through without retry, round or stop-reason rewrite. Both `client` and `off` send the fallback beta on eligible OAuth requests but omit `fallbacks`. Fallback credits never reach the host, logs, dumps or billing reports. Paid API-key and custom provider routes do not get OAuth fallback.

**Joined response (`client`).** Core withholds tool calls until their full block arrives. If a current refusal follows a released call, the step ends as `tool_use` with no in-step retry; the tool runs once and a round can start for the next request. Otherwise, Core can retry inside the current response. It keeps a single `message_start` with the requested model identity and merges the retry's starting and final usage, including cache counters. The host sees the retry's usage only, not the sum of both attempts. The refused attempt has its own billing report and log entries. A retry that fails before delivering content normally leaves the original refusal; after visible retry content, Core does not start a third response.

**Rounds and return.** A successful retry counts as the first step of a 10-, 20- or 40-response round. Ten clean primary responses back on the requested model reset the backoff. Compaction, route, model or mode changes and other eligibility failures can end a round early. So can a gap longer than the cache lifetime of the last accepted primary step, defaulting to five minutes without a cache marker. CacheKeep continues to track only the requested model: accepted round steps reset its warm budget without changing the kept body or its acceptance time. On the first request back, Core's return marker points to that kept prefix if it still matches, so Anthropic can read its cache again. All three hosts use the marker.

**Warm restoration.** A restart ends the live round. The requested model's saved prefix and warm budget can be restored, and keep-warm can resume on that prefix. The serving model's cache is refreshed only by requests during the round, not by keep-warm.

**Thinking.** On requests to the requested model, Core strips recorded fallback-model thinking that follows the requested model's own thinking in any turn, not just the latest. The per-session record stores signature digests, survives restarts, and is saved at shutdown by Pi and OpenCode 2.

## State layout

OpenCode 2 watches its config folder, so OpenCode's machine-written state moves into the user's state folder when the relocation fences allow it.

- **Decision:** OpenCode 1 and 2 run `decideOpenCodeStateLayout` before pool reads. They serve an already moved dataset, recover an unfinished transition, or move a legacy dataset after the holder and version fences find no older live writer. Explicit path overrides stay legacy. A start that creates the config folder does not move it on that start.
- **Move and restore:** `state-layout-move.ts` copies and verifies the closed file set under locks, installs legacy barriers, commits the move, then cleans old copies. A failure before commit rolls back; after commit the state folder serves and cleanup retries. `state-layout-restore.ts` restores the legacy layout.
- **Pi:** `decidePiStateLayout` registers and fences holders but keeps Pi's files in the legacy layout. They do not move.
- **Outside the move:** on Linux the log and OpenCode 1's sidebar state sit directly in the state root, beside the dataset subfolders. The move and restore handle only the closed file set inside a subfolder, so they never see them.
- **Storage id:** it is always derived from the legacy-layout path, so a move never changes it.

## Concurrency rules

- **Requests never wait on bookkeeping.** Quota, lastUsed, metadata, sidebar and keep-warm writes are detached. A request proceeds, or refuses only for a real reason (custody, auth, quota policy).
- **Locks:** cross-process writes use common-auth file locks. On Linux and macOS a lock file is published atomically with its owner record. A served response never holds the vault roster lock while waiting on another lock. Locks that guard credential refresh or custody change only with OAIAUTH's approval.
- **Shutdown:** disposal drains bookkeeping, cancels lock waits still pending after a one-second grace, and closes vault connections. Within the same second, the runtime lets account writes that are already running finish and release their locks. Keep-warm has one second for all of its shutdown work: after 750 ms it drops warm state that isn't saved yet and uses the rest to release its claims. Work on a runtime shared with other plugin instances is cancelled only when that shared runtime itself closes.

## Failure handling

- **Parse failures:** request bodies that can't be parsed pass through unchanged. Structural history errors and effort-plan mismatches refuse locally with a non-retryable 400, before cache shaping, signing, dumping or sending.
- **Stream errors:** a transient `api_error` inside a 200 SSE stream becomes a connection-reset error, so the host retries it instead of storing it.
- **Redaction:** logs, sidebar state, RPC and menus never carry tokens, raw provider bodies or prompt text. Errors use fixed messages and a fixed set of error codes. On OpenCode 2, `v2/installer-log.ts` applies this to the lines that common-auth's installer logs.
- **Dumps:** request `.body.json` files contain the outgoing request body and can contain prompts and tool content. Response `.response.json` files keep an allowlisted summary without response text. `OPENCODE_ANTHROPIC_AUTH_DUMP_DIR` overrides the [default per-user folder](docs/transports.md#diagnostics-and-dumps), `<data>/cortexkit/anthropic-auth/dumps/`.
- **Logging:** on Linux, `opencode-anthropic-auth.log` goes in the state root, because every account on the computer shares the temp folder. Elsewhere it goes in the temp folder. `OPENCODE_ANTHROPIC_AUTH_LOG_FILE` overrides it.

## Testing and gates

- `scripts/gate.sh fast` runs CI's fast checks (lockfile, layout, format, lint, types, wire vectors, build). It is required before every push and worker delivery.
- CI runs the Core, Pi and four OpenCode unit groups, the Miniflare relay tests, end-to-end tests against real OpenCode hosts, and a packed-install check on three Windows machines.
- Releases are tag-driven, publish with npm provenance, and need the user's approval. The release commit goes onto main and is tagged after CI passes there. The release workflow doesn't repeat the suites: it requires that CI run for the tagged commit, builds the packages and repeats the packed-install check on them.
- Test preloads point every account, sidebar, cache, RPC, dump and vault path at a disposable sandbox. Tests never touch live state.
