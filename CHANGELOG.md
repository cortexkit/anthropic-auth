# CortexKit Anthropic Auth

This repo is a CortexKit-maintained Anthropic auth monorepo for OpenCode and Pi. The OpenCode package is a fork of the original `@ex-machina/opencode-anthropic-auth` plugin, so older entries below the initial CortexKit release are inherited from upstream package history.

## Unreleased

- OpenCode and Pi use less memory between messages, including while keeping idle chats warm.
- Keeping large chats warm does less work when replies arrive or the saved request is compressed.

## 2.34.1

- If the computer holding a Claude login goes offline, new messages can use another available login instead.

## 2.34.0

- When a Claude login in the vault loses its sign-in, messages go on with another available login instead of failing until the account list is read again (#1143).

## 2.33.1

- If a vault update cannot be read, the plugin checks the account list again instead of reporting that the vault is offline.
- When two changes to quota protection arrive at the same time, the backup now saves the values that the primary copy accepted.

## 2.33.0

- When you switch accounts, CortexKit can now match a delayed usage report to the vault sign-in that served the request.
- On Windows, starting two hosts at once no longer causes a temporary lock-file conflict to appear as a permissions error.

## 2.32.1

- OpenCode 2 can again summarize a long chat when Claude rejects a compressed request because the prompt is too long. Thanks to @iceteaSA for the report and tests (#1129).

## 2.32.0

- CortexKit can now include paid Claude extra usage in its spending estimate for OpenCode 2 and Pi.
- The OpenCode and Pi packages contain `models.json`, the list of Claude models that this version knows. CortexKit uses it to offer only those.
- When CortexKit updates Claude's model details, OpenCode 2 and Pi can pick them up without a restart, including the reply limit in a running Pi chat.
- Long chats use less memory: the plugin no longer keeps the full text of each chat's first message, or the text of a keep-warm chat after it was closed or another process took it over. Reported by @iceteaSA (#1122).
- OpenCode 2 uses less memory when keeping a long chat warm, because it no longer makes extra copies of the conversation on every request. Thanks to @iceteaSA (#1125).
- The log writes your home folder as `~`, so a log file that you attach to a report no longer names your computer's account.
- OpenCode 1 no longer retries a rate-limited usage check when the credential vault adds the login's organization before the failed check is saved.

## 2.31.1

- After an update of the plugin, a long running chat no longer has to be written to Claude's cache once more because the list of beta features changed. This also covers the update from 2.30.0 and 2.31.0.
- When Claude refuses a message for safety and another model answers, that large request is compressed again. Since 2.31.0 it could go out uncompressed, which is slow on a slow connection.

## 2.31.0

- The first request after Claude's first thinking in a chat no longer uploads the whole conversation again. On a slow connection with a long chat, that could add minutes to the turn. This concerns Opus 5.6 and Sonnet 5.6, and other models from 5.1 on if you set how changed history is handled (`thinking_binding_prefix_mismatch_behavior`). Reported by @iceteaSA (#1115).
- Closing OpenCode or Pi no longer hangs for many seconds because of keep-warm when the disk is slow or another process holds a session's lock. After about a second, keep-warm state that isn't saved yet is dropped, and the next start uses what was saved before.
- Closing OpenCode or Pi while a login is being refreshed or account settings are being saved now waits up to a second for that to finish. Before, the next start could wait up to 10 seconds for a leftover lock, and a just refreshed login could be lost.
- Messages about a paused login refresh or usage check now name a fixed reason, such as "HTTP status 429" or "a network error". Before, OpenCode 1 could show the raw text of the last error, including file paths.
- With the credential vault, a usage reading or a failed usage check is no longer lost when the vault renews a login's token, or adds the organization to its account id, just before it is saved. Before, a message could be refused although a login was free.
- Pi: a message is no longer refused, or sent into a wait, when a login that Claude refused earlier gets room again while the message is being handled. That login now takes the message. Before, only the next message used it.
- OpenCode 2: when a reply loses its connection, it is now asked for again after every loss, not only after the first, as long as each part brought new output. A connection that breaks after the end of a reply no longer starts the reply again. The same Claude login finishes the reply. Another one takes over only when Claude says that the first one's limit is used up until a reset, also when the cut reply itself used up that limit. With `use_extra_usage` on, a login that still has included room then goes first, before extra usage. As with a new message, `sticky-balanced` chats and logins that CortexKit chose stay where they are. If the login's credential can't be read for a moment, for example while another process renews it, the reply waits up to about ten seconds for it. If no login is free, the message names the reset.
- Updated common-auth to 0.80.0.
- When a reply breaks off because of a connection problem, the message now says so and names the cause when it is known, such as "Connection lost before the reply was complete (ECONNRESET)". Before, it said "Could not read fallback response", also when no fallback was involved. OpenCode 1 and Pi now try again after such a break, as they do without the plugin. When the connection breaks after the end of a reply, they keep the reply instead of failing or asking for it again. Reported by @iceteaSA (#1118).
- With `use_extra_usage` on: when the extra usage budget ends in the middle of a task and CortexKit uses a saved reset, the task now waits for it and goes on by itself, like any other task. Before, OpenCode 2 and Pi ended the task, and OpenCode 1 could move it to another login. The login is then used on its own limit, not on extra usage.
- When CortexKit says that every Claude login is used up, the message now names the earliest reset that Claude gave, for example "The earliest reset is 16:44 UTC (in 57 min)."
- OpenCode 2: when Claude refuses the request for a chat's title, that no longer shortens the wait of the task in the same chat, nor the other way round.
- The troubleshooting page now says what to do when every request fails with a certificate error, as behind a company network that inspects HTTPS.
- Subscription requests now follow Claude Code 2.1.358 instead of 2.1.302. After the update, Claude may write each running chat's prompt cache once more.
- Within a conversation, follow-up requests no longer repeat the system prompt and the tool list, as in Claude Code. In a real session that is often more than 100 KB less to upload on every step, so replies start sooner on a slow connection.
- OpenCode 2: when a chat is being compacted while its task is still running, the two no longer disturb each other's retries after Claude refuses one of them. Before, the task could stop in the middle, or go back to a login that had just refused it.
- When OpenCode 1 or Pi can't trust an HTTPS certificate, the request now tells you what to fix instead of trying again. Sign-in, refresh and usage checks also name certificate errors.
- OpenCode 2: when choosing a login fails, the log now names the kind of error, such as `EACCES`, instead of its raw text, which could contain file paths.
- When a login can't be refreshed because there is no connection to Claude, the plugin now tries again after at most five minutes. Before, OpenCode could wait up to a day.

## 2.30.0

- Updated OpenTUI to 0.9.19 and the OpenCode plugin SDK to 2.6.6.
- Updated subc-client to 0.29.5.
- On Linux, the log and the sidebar state are now kept in your own account instead of the shared `/tmp`, so several people can use the plugin on one computer: `~/.local/state/cortexkit/anthropic-auth/opencode-anthropic-auth.log` and `~/.local/state/cortexkit/anthropic-auth/sidebar-state.json` (under `$XDG_STATE_HOME` when set). Old files in `/tmp` are ignored. On macOS and Linux, only your account can read a new log.
- The account menu in OpenCode 1 no longer shows the credential vault as available when its connection file belongs to another account or can be read by others. Connections already refused such a file.
- Updated common-auth to 0.77.0. After a session, the locks of the account file are released at once, so the next start doesn't wait for them. A new usage reading is no longer missed when it's read at the moment it is being saved. An account whose `enabled` was set to an invalid value by hand, such as `"off"`, now counts as off.
- An invalid `use_extra_usage` value in the settings file, such as `"off"` or `0`, now turns extra usage off at once. Before, a running OpenCode or Pi kept extra usage on if it was on before the edit, and an invalid `opencode` or `pi` override used the file's `default`, which could be on. Status still names the invalid entry.
- OpenCode 2.6.6 and later: when Claude's reply to a lane start from `/claude` has no text, OpenCode no longer sends up to two more full, paid requests and adds a stray message to the chat. The chat then shows "Cache warm-up finished.", which is not sent to Claude.
- OpenCode: streamed replies use less computing time, because text and thinking no longer go through the check for tool names. (#935, thanks to @iceteaSA)
- With the killswitch or a strict quota floor on, OpenCode 1 and Pi no longer refuse a message for 15 minutes just because the usage check of a free login had failed or was still running, for example right after the start. The message waits for that check or makes one itself. If the usage stays unknown, the refusal says so and names the time of the next check.
- When CortexKit chooses the Claude login, idle chats on your second or a later login are now kept warm without setting a routing mode, also after a restart. Before, the next message after an idle hour paid for the whole conversation again.
- Without CortexKit, a chat is also kept warm on the login that serves it while the login before it in your order has used up its 5-hour, weekly or model limit.
- When CortexKit doesn't say in time which Claude login to use, a chat stays on the login it is on. Before, with main-first or fallback-first it could switch to another login for one message and back again, and paid for the whole conversation both times.
- OpenCode 2: when CortexKit chooses the login and Claude refuses a message once without naming a limit, the chat now retries on the same login up to two times in every routing mode, instead of moving to another login at once.
- OpenCode: with the default cache mode `explicit`, returning to a chat after more than five minutes, or after an edited reply, no longer pays for the whole conversation again after a run of tool steps while the one-hour cache is still valid. Only `hybrid` did this before.
- The first start without older settings no longer logs warnings that settings were skipped.
- A lane start from `/claude` that falls back to a paid API key now sends at most one output token on OpenCode 1 and OpenCode 2 instead of paying for a full reply, and on OpenCode 2 an empty reply to it ends the turn with "Cache warm-up finished." instead of sending more paid requests.
- When Claude reports an error in the middle of a reply and leaves the connection open, the plugin now closes that connection at once. Before, it stayed open for a while. Thanks to @iceteaSA (#1113).
- When CortexKit chooses the Claude login and every login that a task may use reaches its limit in the middle of the task, the task now waits while a saved reset is being used, and then goes on by itself. Before, the task stopped. OpenCode 1 and OpenCode 2 wait up to 4 minutes, Pi waits until CortexKit answers, and stopping the reply ends the wait at once. Pi shows "Every Claude account is at its limit. Waiting up to a minute for a saved reset."
- When CortexKit chooses the Claude login and names one that was refused moments before, for example because a saved reset has just finished, the plugin now uses it instead of moving to another login or ending the task. Pi with `sticky-balanced` no longer ends a message on a used-up login while another one is free, and when every login is used up, Pi names the time of the reset instead of "Pi native quota policy refused the OAuth route".
- When every Claude login is used up and the usage of one of them isn't known at the moment, the refusal now names the reset that Claude gave instead of "Reset time is unknown", and with `wait_for_reset` on, OpenCode 1 and Pi wait for it.
- With the credential vault, the pause between failed usage checks of a login now also grows when the second check fails before the first failure is saved. Before, that login could be checked again after one minute instead of two.

## 2.29.0

- With extra usage off, a Claude login gets no more requests once a reply or a usage check shows that one of its included limits is used up: the 5-hour, the weekly, or a model's own weekly limit. Requests move to another login. If there is none, they are refused with the time of the reset; OpenCode 1 and Pi also name the limit. This holds in every routing mode, for cache warm-ups and Prime too, and the login is used again after the reset. An account chosen by shared routing is still used. (#1098)
- If you have a paid API key set up and extra usage turned on at Claude, but off in the plugin, requests past a used-up 5-hour or weekly limit can now be paid on that key instead of as extra usage at Claude. The key still opens only after its own fresh usage check. (#1098)
- If you reset a used-up limit at Claude, the plugin notices with your next message, usually within one check interval. This also works with periodic usage checks turned off. While another login serves your messages, the check runs beside a message, which doesn't wait for it, and the reset login is used from the message after that. (#1098)
- Usage checks run on time while you are chatting. A login in steady use could go unchecked for hours before. (#1098)
- Pi: with extra usage off, main-first and fallback-first no longer send to a main login whose limit is used up before they try the next one. If no login is left, the message is refused at once when the reset is more than 15 minutes away; with `wait_for_reset` on, Pi waits for it. (#1098)
- With `sticky-balanced` and a used-up login, chats move to another login even while usage checks fail. With the killswitch on, a login still needs a current usage reading. (#1098)

## 2.28.1

- The credential vault will soon name each Claude login by person and organization instead of by person alone. When it does, your logins keep their order, limits, saved usage, main account and switched-off state. Chats stay on their login, and saved cache warm-ups are still sent. If you have logins for two organizations under the same person, a chat on one of them can move to another login once when this happens. (#1099)
- One person's logins in two organizations are kept apart. Each has its own limits, usage and switched-off state.
- If you updated the credential vault before this plugin, the limits you had set per account apply again. The order of your logins and the main account are not restored in that case, so check them in `/claude`.
- Updated common-auth to 0.76.2.

## 2.28.0

- When CortexKit withdraws the model list a program was started with, OpenCode and Pi send no further Claude requests, including retries and background cache warm-ups, and say why.
- Updated common-auth to 0.76.0. Its file lock no longer lets two processes in at once after a crash left an old lock behind.
- OpenCode 2: stopping a reply while the plugin is preparing a retry no longer leaves that retry queued for your next message.
- With the credential vault, when a login has been replaced but can't be refreshed yet, requests wait for the new login instead of sending the old one. Stopping one chat no longer makes other chats lose the login they rely on while the vault is unreachable.
- With the credential vault, when the vault cannot refresh a Claude login, OpenCode 1 now reports the error after about 10 seconds instead of about 20.
- After an upgrade from an old account file, the first message in OpenCode 1 could go to the main login although a preferred fallback login had quota left. It now goes to the fallback.
- On Pi, summarizing the old part of a chat no longer writes the prompt cache twice after you have changed the effort level in that chat. The messages that stay keep the effort they were sent with.
- Clearing a refused vault enrollment from the menu can no longer disturb an enrollment that is running at the same moment. If another process is using the enrollment, or its folder isn't safe, the menu now says so and changes nothing.
- When shared routing chooses the Claude login, a limit it has just recorded can no longer be cleared by the late answer of an earlier request. OpenCode and Pi now report which question chose the login and when each request was sent and refused.
- Two OpenCode or Pi processes could, rarely, write the session-to-account file at the same time, which could move a session to another account. They now take turns.
- Pi now checks Claude usage on machines without an OpenCode config folder. Before, no usage check was ever sent there. Pi doesn't create that folder.
- `@cortexkit/anthropic-auth-core` no longer exports `acquireRefreshFileLock`, `ClaustrumEnrollmentManager`, `connectClaustrumEnrollmentClient` and their two client types. Use the ones in `@cortexkit/common-auth`.

## 2.27.1

- Claude Sonnet 5.5 and Sonnet 5.6 cache reads are priced at $0.10 per million tokens instead of $0.20. Automatic cache warming can keep an idle Sonnet chat warm for longer as a result.
- Pi prices five-minute cache writes on Claude Opus 5.5 and Opus 5.6 at $5 per million tokens instead of $8.
- Updated common-auth to 0.73.2.
- `setup --enroll-only` can now run while OpenCode or Pi is open. It writes only the vault enrollment files: it no longer marks, moves or recovers OpenCode's or Pi's account files, and it stops before enrolling if an earlier move of OpenCode's files stopped partway through.
- With the log level set to `debug`, each Claude subscription reply logs one line on how it arrived: time to the first byte, and for each part of the reply its number of pieces, its length, how long it took and the longest gap. It contains no reply text.

## 2.27.0

- The cache report now names an account change instead of a first request when a session moves to another Claude account after a refused continuation.
- After a usage-limit refusal, OpenCode 2 tells routing which login hit its limit even if another response from the same chat arrives before the retry.
- Supports Claude Opus 5.6 and Claude Sonnet 5.6, including their new refusal fallbacks.
- Opus 5.5 now falls back to Opus 5 after a cryptanalysis or frontier-LLM refusal, as Claude Code does.
- A Claude model id with an unrecognized minor version (for example a future Opus 5.7) no longer borrows an older model's request settings (#1080).

## 2.26.1

- Updated common-auth to 0.73.1 and claustrum-client to 0.27.2.
- Pi now tries the next Claude login when Anthropic has already confirmed a usage limit on the first login, instead of ending the turn with "Pi native quota policy refused the OAuth route" (#1074).

## 2.26.0

- Billing reports name the model that answered after a safety fallback when known, in both client and server fallback modes.
- On Pi, a reply recovered by a fallback retry now stores the answering response's ID.

## 2.25.1

- OpenCode 1 no longer adds the plugin's internal headers to requests for other providers.
- Claude accounts whose usage check reports no limits (such as Enterprise plans with only a spend limit) are now used instead of refused. Addresses #1067.

## 2.25.0

- A brief vault refresh failure no longer ends a Claude turn when the vault login is still usable. Background cache warm-ups still stop immediately on a refresh failure.
- Updated OpenTUI to 0.9.17 and the OpenCode plugin SDK to 2.5.1.

## 2.24.1

- On newer Pi versions, tool arguments such as file contents appear as Claude sends them instead of all at once. Addresses #1044.

## 2.24.0

- Under CortexKit, OpenCode 2 and Pi now show Claude model facts and thinking options from Thalamus. Standalone use is unchanged.
- Pi no longer sends an invalid thinking budget when the reply limit is small. It shortens manual thinking to fit, or leaves it off if there is no room.

## 2.23.0

- A session that Claude keeps refusing with an unexplained rate limit now moves to another eligible account after the third refusal in a row, even across turns (#1032).
- OpenCode 2 no longer marks summaries and other background-agent requests as main steps for Thalamus spending checks.
- OpenCode 2 shows Claude plan tiers in Accounts, and Pi checks missing tiers in the background when you open Accounts.

## 2.22.0

- OpenCode and Pi can read Claude account IDs that include an organization as well as plain IDs, ahead of separate accounts per organization (#994). This release does not write the new form.

## 2.21.0

- Uses common-auth 0.68.0. Under Third-Party Harnesses (Thalamus), spending limits now apply to each of an agent's own model steps, not to background requests such as generating a title.

## 2.20.0

- OpenCode 2 and Pi under Thalamus: a new keep-warm mode, `tool_waits`, keeps a run's prompt cache warm only while it waits on a tool call, and stops once the run has ended.
- OpenCode 2.4.4 and later shows a retry countdown when no Claude account has enough quota to start a turn, and retries for up to about 2.5 hours. With `wait_for_reset` on, the first reply starts the full wait until the reset. Older OpenCode versions and Thalamus keep their existing behavior. Addresses #855.
- OpenCode and Pi can use Claude extra usage after an included limit runs out if you turn on `use_extra_usage`. It is off by default. If Claude refuses extra usage, the plugin will not try it again for that login until the included limit resets (or for one hour if no reset is known), unless you restart the plugin. Local quota errors now say when the plugin stopped without sending. Thanks to the reporter (#1025).
- Pi: a cache warm-up no longer falls back to a paid API key when the subscription is rate limited.

## 2.19.0

- Pi: when a tool fails with an image in its result, Pi leaves out the image so the conversation can continue instead of failing with an HTTP 400 (#1013).
- Pi: before using a paid API key in sticky-balanced mode, Pi can switch to a backup subscription whose latest usage check shows room, or try a new sign-in on the same account.
- OpenCode 1: after a sign-in error, a new Claude login signed in on the same account slot is tried instead of skipped.
- A refused Claude sign-in now logs why: the token endpoint's HTTP status and error type, or which check refused the pasted code. The log never holds the code, state or any response text (#1003).
- Prime skips usage checks when a quota floor or killswitch still blocks an account from making requests. Plugin instances in the same process wait longer after failed checks, respect the existing usage rate-limit pause, and log a safe failure code (#1001).
- OpenCode 2: replies from models with refusal fallback (such as Opus 5.5 and Fable) again report the warm prompt cache to Thalamus after each step. Since 2.18.0 only keep-warm reported it, so busy sessions looked cache-expired.
- If a vault entry can't be read, the account keeps working with its saved sign-in instead of being dropped.
- On OpenCode 2 and Pi under Thalamus, Thalamus's routing now decides when a session changes Claude account. After a confirmed usage limit, the plugin asks routing whether to move instead of moving on its own. A login that can't serve (a lasting sign-in error, a 403, a server error you configured to switch accounts, or a third unexplained rate limit) is left out of routing asks until a request succeeds again: on OpenCode 2 within that request, on Pi within that turn (or within that request, when it has no user message). When two turns in one Pi session overlap, only the newer turn's list is kept. After a temporary error (an unexplained rate limit, an overloaded server or a dropped connection), the plugin retries the same login, and routing's answer naming that login is accepted, where OpenCode 2 used to refuse it and stop reporting to routing. On OpenCode 2 the same-login retries apply in sticky-balanced mode; in the other modes an unexplained rate limit leaves the login out of the next ask at once.
- Under Thalamus, when routing can't choose an account yet for a run that holds none, the plugin waits and asks again instead of using its own login. A run whose saved account can no longer be used (it left the vault, can't serve, or was left out of this request) counts as holding none. Each new ask offers the accounts available at that moment, and routing may choose an account that became available during the wait. Cancelling, or the end of the wait, stops it even if reading the account list stalls. OpenCode stops after 4 minutes with "No account is available yet. The wait for an account ended; send the message again to keep waiting.", even if routing answers later. Pi shows "Waiting for routing to choose an account (Esc to cancel)" and waits until routing chooses an account or you press Esc; if routing stops answering for four minutes, Pi stops with the same message as OpenCode.
- Under Thalamus, when routing says the only usable account needs a new sign-in, the turn ends with "The account for this agent needs a new sign-in. Sign in again, then send the message again."
- In hosted mode, a vault outage warning is followed by a "vault reachable again" line as soon as the vault first answers, even when that answer refuses the request.
- A request that needs a fallback account no longer waits for a background quota save to finish writing to disk, including after a failed quota check in local mode, whose backoff now takes effect at once. On a slow disk that wait could take several seconds.
- Old private copies of account state left behind by interrupted writes are removed automatically (#958).
- In vault mode, when the vault keeps the main account in an incomplete account list (for example while one of its rows can't be read), sessions stay on main and keep-warm continues. Before, the plugin briefly stopped treating that account as main.
- Accounts on OpenCode 1, OpenCode 2 and Pi says when the vault account list is incomplete.
- In vault mode, account usage and quota updates are no longer lost when many requests update the account file at once. Updates for one account are written together, and an update that waited too long for the file lock is kept and written again a little later. If one account queues more than 256 updates before they can be written, redundant last-used updates are dropped first, so quota readings and backoff are kept wherever possible (#932).
- A routing pin that could not be saved because the routing file was busy is saved again in the background, instead of only on that session's next request. A retried save is written only if the session's pin is still what it was when the save was first tried (#932).
- After a restart, the plugin can reuse the prompt cache up to the point its last full request reached, because it saves that point to disk. During bursts of requests, that saved point is now written at most twice, so the newest one reaches disk sooner. Cleanup of old saved points no longer deletes one that another plugin process of this version has just saved, and a delayed save or delete never replaces a newer one. A deleted session's saved point no longer stays readable when a save queued after the delete fails, even if the delete was waiting for another process's write lease; thanks to @iceteaSA for the regression test in PR #950. Background writes that are still pending when shutdown stops waiting can no longer write or remove a saved point afterwards (#932).
- In vault mode, quota bookkeeping is matched only to accounts in the current vault account list, not to accounts that have left it (#940).
- In vault mode, saved usage data for accounts that have left the vault account list and haven't been used for 30 days is removed in the background, at most once a day. Requests never wait for it (#941).
- On OpenCode 2, an account whose quota check was refused with a rate limit (429) is not checked again until its backoff ends, as on OpenCode 1 and Pi. A 403 still does not pause quota checks.
- When the vault is slow to list accounts, retries are spaced out, and every account lookup goes through one cooldown, so a cold start no longer floods the vault with lookups (#923).
- A failed log write no longer drops the lines waiting to be written (#924), and log writes run in the background, in order, so a slow disk no longer stalls requests (#936). A log file that ends in empty bytes after a crash is set aside and a fresh one started (#939).
- Importing an old account file keeps a saved refresh pause, for up to 24 hours from when the error was recorded (#925).
- On OpenCode 2 and Pi, a confirmed rate limit from one session is shared with the other sessions in the same process, as on OpenCode 1 (#926).
- Prime's tiny request on OpenCode 2 and Pi gives up after 30 seconds, a failed settings read no longer skips a five-hour window, the keep-warm session list is written atomically, a thread completes when its last event ends in an unusual line ending, and the OpenCode 2 sidebar asks again when keep-warm hours are left blank (#927, #928, #929, #930).
- Each OpenCode 2 request reads the full account list fewer times, and request dumps depend only on the dump setting and the custody check, so an unrelated broken account file no longer turns dumps off (#934).
- OpenCode 2's Quota status shows refresh errors and settings problems beside the bars (#943).
- A credential repair that changes nothing no longer rewrites the account state file (#945).
- On OpenCode 2 before 2.2.0, the pricing watcher no longer re-reads the Anthropic connection on every unrelated event (#959).
- The two rarer orderings of the protection-settings import race are fixed too: whenever a start's import is refused for any reason, it refuses changes to settings the settings file controls until you restart (#944).
- Billing reports to Thalamus (CortexKit's runner for third-party harnesses) now say when a step was served by a fallback model: which attempt was refused, which model answered, whether a retry used a fallback credit, and how many round steps remain. These details and a shared host request ID go on the refused row, the fallback answer rows, and non-primary requests sent to a live round's serving model, so Thalamus can group them into one step. A failed fallback attempt keeps its own billing row, without fallback details.
- OpenCode 1, OpenCode 2 and Pi now say when Claude requests fail because the vault can't be reached, including on a first start with no saved account list. Addresses #964.
- The plugin logs one warning when the vault becomes unreachable and one recovery notice when it answers again. Addresses #964.
- OpenCode and Pi read quota reset times without a time zone as UTC, so retry waits and displayed reset times don't shift with your local time zone.
- Shared routing keeps the last reported time an account slot may free up, even if a later check gets no answer. Addresses #962.
- Pi stops waiting after four minutes without a shared routing answer and asks you to resend instead of waiting indefinitely. It still waits when shared routing confirms all account slots are full, and you can cancel with Esc. Addresses #962.
- A late sign-in error for a vault credential used during an outage no longer discards a newer credential. The failed request is not replayed, and the next request can use the newer credential if the vault is still unreachable.
- On OpenCode 2, cancelling a request or reloading the plugin stops waiting on old request and retry work without skipping cleanup for the abandoned Claude attempt.
- OpenCode and Pi use common-auth 0.63.2 with updated vault clients. If an OpenCode 2 reply arrives after the plugin that sent it closes, the host gets a retryable response instead of a closed-authentication error.
- OpenCode and Pi read each set of shared preferences from one fresh snapshot, so a save during refresh can't mix values from before and after the save.
- OpenCode 1: a quota refresh that finishes after a request has moved to another account no longer puts the older account back as the sidebar's active account.
- In local mode, OpenCode 1, OpenCode 2 and Pi try eligible subscriptions before using a paid API key. Each paid key needs its own fresh usage check showing the main subscription has used up its five-hour or weekly limit and the reset is still ahead. Saved readings, response headers, and percentages rounded to 100% don't qualify. A later reading doesn't cancel a send already chosen, but the plugin checks usage again before trying another paid key. An OpenCode 2 relay request that falls back to a direct send is still the same attempt and doesn't need another check. A paid reply cut off mid-stream can't continue on that key.
- OpenCode 1 sticky routing tries newly available subscriptions before using a paid API key.
- OpenCode 1 no longer sends a local paid API key if the host switches to vault mode while preparing the request.
- OpenCode 2 doesn't retry a paid API key that just failed in the same session and model until the session goes idle. A reply that completes on the key makes it available again.
- Pi tries each paid key at most once per request. If the usage check can't confirm that main hit a general limit and no fallback serves, Pi returns Anthropic's original refusal rather than ending the turn with a local quota stop. Fallback replies no longer wait for the refused response to finish closing.
- Pi sticky routing switches subscriptions without waiting for the refused response to close.
- OpenCode 2 with request dumps turned on: when Anthropic rejects a message-thread continuation and the plugin resends the full request, the rejected request is now dumped too, with only its status in the response summary. The dump is written in the background and doesn't delay the resend. Thanks to @iceteaSA (#952).
- Billing reports for conversation requests now always say whether the step continued a message thread, and if not, why, as `cache.chain` with a reason (`first`, `expired`, `rejected`, `account_changed`, `request_changed`, `history_changed` or `not_chained`). This lets Thalamus and the cache watcher tell an expected full request from an unexpected cache rewrite. Paid API-key reports leave it out.
- The `opencode-anthropic-auth` command answers `--help` and `-h` for every command and subcommand (`login`, `api`, `api add`, `list`, `relay`, `relay setup`). Help no longer starts a sign-in, adds an API route or starts relay setup, which happened before when the flag was taken as a label. Unknown options and commands are refused by name.
- OpenCode 2: if the paid-key usage check shows room that the saved usage missed, OpenCode considers the main subscription again. A new sign-in to the same Claude account counts as a new login, so it can serve after the old login refused.
- Pi: when the vault's main account changes while a request is being placed, routing's answer is matched against the refreshed account list. The session is pinned only to the login routing chose, even if that login moved to another slot, and a failure counts against the login that actually answered.
- Pi skips an account whose limit for the requested model is used up, even when that account reported no general limits.
- Pi: `/claude` → Extras → Fire lane start warms the session's cache again. It showed "Action failed." whenever a Claude model from this plugin was selected.

## 2.18.0

- New default on OpenCode 1, OpenCode 2 and Pi: client refusal fallback. When Claude refuses a step for safety on Fable 5.x, Opus 5.5 or Opus 5, the plugin retries it on a supported fallback model (Opus 4.8 or Opus 5) inside the same reply. When Anthropic attaches a fallback credit to the refusal (a one-time token that lets the retry bill the cached prompt as a cache read), the retry uses it. The session then stays on that model for a short round (10, then 20, then 40 responses while refusals recur) and returns to the requested model. If the retry can't answer, the original refusal is shown. OpenCode 1 and 2 previously used Anthropic's server-side fallback by default (#861).
- New `refusal_fallback` setting in the shared settings file: `client` (default), `server` (Anthropic's server-side fallback, now on Pi too) or `off`. It replaces `OPENCODE_ANTHROPIC_AUTH_FALLBACK_MODE` and `OPENCODE_ANTHROPIC_AUTH_CONTENT_FILTER_FALLBACK`, which no longer have any effect. In `server` mode a refusal the server doesn't absorb now stands; OpenCode 1 no longer adds its own recovery round on top.
- During a round, keep-warm warms only the requested model's cache; the round's own steps keep the fallback model's cache warm. A round ends early when the session sits idle longer than the fallback model's cache lifetime, and the first request back reads the requested model's cache instead of rewriting the conversation.
- Requests back to the requested model drop the fallback model's reasoning wherever it follows the requested model's own reasoning in the same turn, which Anthropic would refuse. This holds after a restart too.
- OpenCode and Pi show the requested model, the serving model and the steps left in a round. Pi prices fallback replies at the serving model's rates. Billing reports carry the refused attempt and its retry as separate rows.
- Fallback credits never appear in logs, request dumps or saved keep-warm templates.
- The markers of Prime (the opt-in option that starts each account's five-hour usage window with one tiny request) and the default request dump folder moved out of the shared system temp folder into the plugin's per-user data folder, `cortexkit/anthropic-auth/` (`~/.local/share/cortexkit/anthropic-auth/` on Linux and macOS, `%USERPROFILE%\.local\share\cortexkit\anthropic-auth\` on Windows, or under `XDG_DATA_HOME` when set), created readable only by your account. `OPENCODE_ANTHROPIC_AUTH_DUMP_DIR` still sets a different dump folder. Dumps already in the temp folder are left alone and can be deleted. The plugin no longer writes the old temp copy of the keep-warm session list; plugin versions 2.5.3 and older read only that copy, so when one runs beside this release its status counts leave out this release's sessions. Dump files are readable only by your account. Prime's marker cleanup runs only when Prime is on, never follows folder links, and deletes only Prime's own marker files. Prime sends that request only from the same sign-in it checked, including on Pi's retry after a sign-in error; after a new sign-in it checks again on the next tick. When two processes check the same account and the one that wins the right to send gives up without sending, the other can send on a later check, and Prime still sends at most once per quota window. Startup no longer hangs when a named pipe or other non-regular file sits where it expects a running plugin's small status record.
- The plugin's four records about the shared settings file (`.moved`, `.moved.opencode`, `.moved.pi` and `.applied.json`) are now also written to the state folder, under `settings/`. The copies beside the settings file stay, and they win while they exist, so 2.17.x keeps working alongside this release and after a rollback. A later release stops writing beside the settings file and removes those copies.
- Closing the vault connection on OpenCode and Pi now waits up to one second for an account-list refresh already in progress, so that refresh normally finishes before the plugin shuts down instead of writing a lock file afterwards.
- On OpenCode 2, the cache marker that lets the first request back after a fallback round read the requested model's cache is now placed on that request only. Before, a reply the plugin couldn't match to its request (for example through a relay that drops Anthropic's request ID) left the marker pending, so a later request could place it again and lose a normal cache breakpoint. A reply that ends without a proper finish keeps the marker for the next request.
- Vault accounts: a profile or quota check that retries after a sign-in error no longer sends a vault credential the plugin already knows has been replaced.
- OpenCode: saving the sidebar's collapsed state no longer overwrites preference changes saved in the meantime, and leaves the preferences file untouched when it can't be read.
- Legacy import from 1.x: when the configuration and state files hold different logins for a fallback account and both record a refresh time, the more recently refreshed login is kept.
- Billing reports a streamed reply as completed only when it ends normally; a reply cut off after its usage update is reported as cut, with its usage kept.
- Claude sign-in stops after 60 seconds if the code exchange stalls, instead of hanging until the runtime's own timeout. A refresh error is treated as a dead login only when Anthropic's reply says `invalid_grant` as its error, not whenever the text appears.
- When a thread continuation is refused and its error body stalls, recovery gives up after 5 seconds and returns the original error, without resending.
- The routing assignment file no longer grows without end: when it's saved, assignments no session has used for 37 days are removed. Routing already ignores assignments after 7 days; the extra 30 days make sure an assignment in use is never removed.
- OpenCode 2's session listeners subscribe only to the events they handle, so the host no longer encodes every streamed event for them.
- OpenCode 2 parses a large request body fewer times while preparing it; the bytes sent to Anthropic don't change.
- After OpenCode or Pi restarts, the plugin's own retry again prefers the Claude login that holds the session's warm cache. That memory used to live only in the running process, so the first retry after a restart could pick a cold login and rewrite the whole conversation. It is now restored from the saved keep-warm records.
- When shared routing names a login the plugin can't use for a retry, such as the one that just refused, the retry now prefers the login that holds the session's warm cache, if its quota allows. The warm-login hint sent to routing names that login instead of the session's stored assignment.
- A newly added account keeps its model-specific limits and credits from its first usage check, even when newer response headers arrived first (#910).
- Quota readings that arrive out of order no longer replace newer data from another source: each limit keeps its newest reading, and when a usage check and a response header report the same limit at the same moment, the more restrictive one counts. A vault account no longer refuses a usage check that finished after a response header, and a cached Insula reading no longer clears a newer quota error.
- Upgrade every host that shares an account pool (OpenCode 1, OpenCode 2 and Pi) together, and if you roll back, roll all of them back together: an older host can undo quota readings this release kept, until its next usage check.
- After a model-specific quota window (such as Fable's weekly window) resets, an old reading at 0% no longer counts as used up. The plugin rechecks the window; if no current reading arrives, it counts as unknown and follows your unknown-quota settings (#914).
- In ordered routing (main-first and fallback-first), OpenCode 1 and Pi now skip a fallback login whose provider limit is confirmed used up, by a fresh poll or a refusal earlier in the same request, as OpenCode 2 does. When no login can serve, stop messages on every host list Claude's provider limits separately from the quota settings you can change (#915).
- When a saved local Claude login can no longer be refreshed and no other login can serve, every host and routing mode now says to sign in again, instead of migration or quota advice, a backoff countdown, or a quota refusal. On OpenCode 1 in main-first routing, a dead main login now hands the request to your other Claude logins, as on OpenCode 2 and Pi; paid API-key routes stay closed (#916).
- When two plugin starts race to import protection settings, the losing start refuses changes to those settings until you restart, instead of saving them to the old account store where the settings file would ignore them. This covers the common case; two rarer orderings of the same race are still open (#944).
- Shared routing now hears when a Claude login has used up its Fable weekly limit even though Anthropic names that window `7d_oi`, so a Fable session moves off that login instead of hitting the limit again on every step. For other models, an unrecognised limit window is logged by name but not reported to routing as a limit.
- OpenCode 2 keeps a session's cache warm across a plugin reload. When one copy of the plugin closes while another runs in the same process, the running copy now takes over its saved sessions with their schedule and warm budget; before, nobody warmed them and their cache expired.

## 2.17.1

- Shared routing learns when Claude refuses a request because its Fable quota window is full, even if the refusal and the last quota check each tell only part of the story. OpenCode 2 also reports the HTTP error status and Claude request ID for failed attempts.
- OpenCode 1, OpenCode 2 and Pi: after a rate limit, the retry stays on the account that already holds the conversation’s cache when it can.

## 2.17.0

- Windows: when the plugin refuses to create its state folder because another account can change a folder above it, the message now names that folder and the account, and says how to fix it: remove that account's change access, or set `XDG_STATE_HOME` to a folder only you can change (#881).
- Uses common-auth 0.59.0. On OpenCode 2, if sign-in setup fails partway, the hooks it had already registered are removed once, by common-auth. When OpenCode 2 abandons a message that is waiting for a free Claude account slot, the plugin also cancels its pending request to routing, so the slot is handed back at once.
- OpenCode 1, OpenCode 2 and Pi: when Claude can't confirm which account a freshly refreshed login belongs to, the plugin checks again after 5 minutes, then 15, then hourly, instead of blocking the login for up to a day. The refusal says when it will check again, and Reset account backoff in `/claude` checks on the next turn (#880).
- Pi: Agent Runner's mid-run instruction changes are placed right after the message they belong to, so the prompt cache holds, including when a session continues or forks.
- Pi: honours Agent Runner's per-run reply length cap, for Claude subscriptions and paid API keys.
- Pi: replies may be as long as the model allows (128,000 tokens on Opus 5.5 and Fable 5.2), as on OpenCode, instead of 16,384, still fitted to the context window.
- Setup: when it can't read or write a folder that decides where its state is, the log now names the folder or lock and the filesystem error code, as the error message says it does.
- OpenCode 1, OpenCode 2 and Pi: when shared routing reports that every account is at its concurrent-request limit, requests wait for a free slot instead of ending the turn. OpenCode 2 waits at most four minutes, because it times plugin work out at five; after that the turn stops and says to send the message again in a few minutes.
- OpenCode: tools that OpenCode adds or removes in the middle of a session keep the same names in Claude requests as their declarations.
- OpenCode: the one-time state move no longer treats a running older plugin as gone after the system clock is corrected forward. A start with a different XDG_STATE_HOME no longer moves the state while an earlier move under another state folder is unfinished; it stops and says to start again with the setting used then.
- An invalid sticky-routing state file is now set aside as a private backup and replaced, with one warning, instead of failing and logging on every routing write (#876).
- After a revoked vault enrollment is replaced at the same path, the plugin uses the new enrollment without a restart (#877).
- OpenCode 2: after a rate limit with no reset time, a newer quota check showing room again lets the session send again, instead of refusing until the session is forgotten (#878).
- OpenCode 1 CacheKeep can run a one-off prewarm again without dropping its normal account and destination checks.
- Pi keep-warms no longer send the conversation's previous message ID to Claude.
- OpenCode 1: idle sessions can keep warming a still-live Claude prompt cache after a server restart without resetting their budgets; `auto` keep-warm now uses the accepted prefix's token counts to price warms, even without a restart.
- OpenCode 1: after a server restart, a threaded session's first full request can reuse the previous full request's cache boundary, as on OpenCode 2 and Pi.
- OpenCode 1 and Pi: eligible direct CacheKeep requests now use gzip, like OpenCode 2, and resend uncompressed if gzip is rejected.
- OpenCode 1: keep-warm requests no longer appear in cache diagnostics or replace the previous real response, as on OpenCode 2.
- OpenCode 1 and Pi now send paid API-key requests like OpenCode 2, without adding a Claude Code prompt or billing signature or renaming tools. Claude subscription requests are unchanged.
- OpenCode 1, OpenCode 2 and Pi always verify TLS for API-key requests to custom HTTPS addresses. The `ANTHROPIC_INSECURE` environment variable is gone.
- OpenCode 2 now keeps custom proxy headers off Claude sign-in requests, like OpenCode 1 and Pi, while still sending them on API-key routes.
- For conversation requests, OpenCode 2 now matches OpenCode 1: the first eligible request sends a null previous message ID, and cache results and beta lists appear in debug logs.
- OpenCode 2: Claude subscription models now show zero token prices by default, like OpenCode 1. You can opt out to display catalogue prices; API-key prices are unchanged.
- OpenCode 1 and 2: opt-in Prime can start a quota window without a first chat request, and enabling Prime in the settings file takes effect without restarting OpenCode.
- Pi now links Claude subscription requests to the same user turn across tool calls and retries, matching OpenCode 1 and 2.
- Pi's hybrid prompt cache now reuses an earlier conversation boundary after long replies or tool exchanges, matching OpenCode 1 and 2.
- OpenCode 1 on Thalamus now asks for the shared login choice in every routing mode and when switching logins on a retry, like OpenCode 2.
- OpenCode 1 on Thalamus now reports when a request starts waiting for routing or quota, like OpenCode 2; OpenCode still handles the wait.
- OpenCode 1 on Thalamus now reports which login paid for each Claude send and how many tokens it used, including relayed sends and keep-warm requests, like OpenCode 2.
- Pi: `/claude` can now refresh quota and edit quota floors, like OpenCode 1 and 2.
- Pi: `/claude` can now start a five-hour quota window with a one-time request, like OpenCode 1 and 2.
- Pi, like OpenCode 1 and 2, now updates each subscription account's quota from Claude's replies without waiting for the next quota poll.
- Pi's paid API-key route now honors the same model aliases as OpenCode 1 and 2 and keeps its configured endpoint.
- Pi now links cache diagnostics across conversation replies like OpenCode 1 and 2, with cache results and beta lists in the debug log.
- OpenCode 2 now uses the five-minute Claude prompt cache by default, like OpenCode 1 and Pi. An explicit cache setting or Agent Runner session policy still takes precedence.
- OpenCode 1 no longer publishes the optional quota header feed; quota readings still reach the vault. The `quota_header_feed_enabled` setting is gone and can be deleted from your settings file.
- OpenCode 1 on Thalamus honors Claude's own wait before using the main login, even when shared routing picks it, and tries another eligible login when a routing pick can't authenticate.
- OpenCode 1 no longer switches to a paid API key on a retry where shared routing picked a login, retries an earlier login once when nothing untried can serve, and asks shared routing before sending one-shot request bodies.
- OpenCode 1 and 2 no longer wait for saved keep-warm sessions before starting or sending the first request.
- OpenCode 1 and 2 servers sharing an account store no longer warm the same saved session twice or overwrite its warm budget; all three hosts now use one keep-warm session claim.
- Pi's paid API-key requests keep Pi's own prompt-cache markers.
- Pi's hybrid cache keeps the same layout at five minutes and one hour, can reuse a long first prompt's cache after a long tool exchange, and lets forks reach the head's cache at the 20-block lookback limit.
- Pi: only the cache-warming request queued from `/claude` is cut to one token (a prompt with the same text is sent normally), and it no longer joins the conversation's request chain.
- Pi: `/claude` quota refresh continues when one account fails, and editing killswitch thresholds no longer turns the killswitch on.
- OpenCode 2 and Pi no longer wait for optional cache diagnostics before delivering replies, and keep diagnostics linked to the latest reply when detailed cache usage is missing.
- OpenCode 2 keeps subscription prices at zero when a credential lookup fails temporarily.
- OpenCode 1 never takes a paid API key on a routing check where shared routing gave advice, as on OpenCode 2. A later check with no advice can still use an eligible paid backup after confirmed subscription exhaustion.
- OpenCode 1 switches to another subscription when a routed login becomes unavailable mid-request, and keeps Anthropic's original refusal if none takes over.
- OpenCode 1 no longer waits for abandoned responses to cancel or for cache diagnostics before sending, and editing killswitch thresholds no longer turns the killswitch on.
- Keep-warm follows the process where you actually work: a session restored by another OpenCode or Pi process at startup is handed over on your next turn, and a session deleted in one process no longer comes back from another's saved state.
- Keep-warm recovers from temporary lock contention when claiming or releasing a session, and OpenCode 2 keeps the newest cache body in memory if its final save fails.
- Pi: `/claude` lane start (a one-token turn that warms the session's cache) tags its queued message with a one-time marker. A user who pastes that marker keeps their text, the marker never reaches Anthropic or the session file, a lane start no longer joins the conversation's request chain, and a lane start that would go to a paid API key is skipped with a short message.
- Pi: when the session's cache is off, earlier messages are no longer reshaped for a cache marker.
- OpenCode 1 returns Anthropic's original refusal when no other route can serve, instead of a refusal it made up locally or a response whose body it had already discarded. It tries every eligible Claude subscription before a paid API key, tries each paid key at most once per request, and checks quota before a paid fallback only when a paid key can actually serve.
- OpenCode 2 no longer clears another server's keep-warm state when it drops old sessions from memory or shuts down, and a deleted session can't be brought back by a request that was still in flight.
- Keep-warm requests are sent only by the process that owns the session, and a real turn can resume keep-warm after another process took over a restored session and then let it go.
- Pi: a queued lane start keeps its marker hidden even with many sessions open or text after it, stays out of the conversation's request chain if you type while it routes, and can still use a subscription listed after a paid key.
- Keep-warm retries after a temporary lock failure instead of forgetting the session, and keeps a saved session when it can't check whether it was deleted. OpenCode 2 runs a plugin copy for each open project and reloads them one after another. During a plugin reload, projects still on the old version keep warming their sessions, and reloaded projects pick up each saved session once the old version stops warming it. On the first upgrade from 2.16.6, both versions can briefly warm the same session, and the old version may remove one saved record. Keep-warm also keeps saved sessions through brief storage errors, keeps the newest saved request when two plugin copies overlap, and no longer counts a cancelled warm against a session's limit. Saved sessions also survive a brief Windows file-check error, a failed request during restart recovery, or the system clock being set back (a session dated slightly ahead is picked up once the clock catches up), and a failed folder listing no longer stops a plugin copy from warming the sessions it already owns.
- OpenCode 1 never falls back to a paid API key when Thalamus's shared routing becomes unavailable mid-request, in any routing mode, and retries with a refreshed login without waiting for the rejected response to close.
- Pi answers a message that carries a `/claude` lane start together with other content as a normal turn.

## 2.16.6

- Changing effort mid-conversation now preserves the prompt cache in OpenCode v1, OpenCode v2, and Pi for Claude Mythos 5.1 and 5.2, and for Claude Opus 5 and Haiku 5.5 when adaptive thinking is on.
- Pi: changing thinking effort during a conversation now preserves the prompt cache on models that support per-message effort, including in conversations shortened by Magic Context.

## 2.16.5

- OpenCode 2: the serving account's model-scoped weekly windows and credits now refresh from Insula (vault) or the regular poll (local) while response headers keep arriving, so the sidebar no longer shows a growing 'checked … ago' for it.
- OpenCode 2 and Pi: after a host restart, the first full request of a threaded session reuses the previous full request's cache boundary, instead of rewriting the conversation.
- OpenCode 2: retries after a rate limit try other available accounts before cycling back to one that already refused the request. Accounts with confirmed exhaustion are skipped.
- OpenCode 1 and 2: every step served by Anthropic's safety fallback now writes one log line with per-attempt token counts; OpenCode 2 previously logged nothing. The safety-fallback notice no longer says follow-up requests stay on the fallback model.

## 2.16.4

- Updates common-auth to 0.56.3 and claustrum-client to 0.21.0.
- OpenCode 2: once a reply has shown output, a later retry of that request stays on the same account or stops, instead of replaying on another account; a refused title or compaction request no longer decides the retry of the main request.

## 2.16.3

- Sticky-balanced routing: a new Opus session no longer gets a quota-floor refusal while other accounts still have usable quota.

## 2.16.2

- Updates common-auth to 0.55.1 and claustrum-client to 0.20.0.
- OpenCode 1: a response no longer waits for the sidebar to be updated.

## 2.16.1

- On Windows, a read of the account file that overlaps the plugin's own update now waits up to about a second instead of failing the request. If the file is still busy, OpenCode 1 and Pi retry the request; on OpenCode 2 a retry stays with OpenCode, but a turn's first request can still stop.
- The OpenCode sidebar keeps showing its last account state while the account file is being updated.
- Updates common-auth to 0.54.1.

## 2.16.0

- Pi: connecting to the vault now deletes Pi's own saved Claude sign-in; disconnecting no longer restores it. Sign in again after disconnecting.
- Updates common-auth to 0.54.0.
- OpenCode 2 can now use all ten of its retries for quota waits.
- The opt-in `wait_for_reset` setting now works on OpenCode 2 as well as OpenCode 1 and Pi. OpenCode 2 can wait for a reset after a quota refusal; new messages on an already exhausted pool still stop immediately.

## 2.15.2

- OpenCode 2 now shows when to send the message again even when OpenCode itself stops retrying a quota-limited turn.
- Pi: connecting to the vault now deletes Pi's own saved Claude sign-in; disconnecting no longer restores it. Sign in again after disconnecting.
- OpenCode now removes leftover sidebar connection files from processes that have exited.
- The one-time settings move is no longer held up by a leftover file whose process number now belongs to an unrelated program.
- Updates common-auth to 0.52.1.
- OpenCode 2 keeps retrying quota-limited turns in waits of at most 15 minutes when the known reset fits its remaining retries; stopped turns now say when to send the message again instead of promising retries.

## 2.15.1

- Pi no longer sends earlier reasoning back to Claude as plain text (after a model switch or an interrupted reply); Anthropic refuses that. Existing sessions rewrite the prompt cache once from the first affected reply.

## 2.15.0

- `/claude` Status and the log now say why the one-time settings move is waiting.
- The one-time settings move is no longer held up forever by unreadable files an earlier plugin version left behind.
- Pi now prices one-hour prompt-cache writes at the one-hour rate. They were priced as five-minute writes.
- Pi can answer forked questions on a head's account and prompt cache for Agent Runner.
- Pi forks can answer at a lower effort on the question alone, keeping the head's prompt cache.
- OpenCode 2 no longer retries an account that is out of quota; it stops with a message naming the limit and when it resets.

## 2.14.1

- On Windows, setup now uses PowerShell 7 when it is installed, and warns when the check is slow on ARM.
- Setup checks for running hosts far fewer times, making it much faster on Windows ARM.

## 2.14.0

- Planned keep-warm now starts 5 minutes before the cache expires, leaving room to retry a slow send.
- Keep-warm now survives server restarts under Thalamus. A restored session keeps warming under its saved session policy until the runner can supply it again, instead of being dropped.
- One slow keep-warm send no longer ends warming. Due warms run up to four at a time, one per session, and restored sessions still start at least 3 seconds apart.
- A keep-warm send that can't finish before the cache expires now reports `deadline-missed` rather than `cost-cap`, and sends whose reply was lost count toward the `auto` spending limit.
- Every real turn now replaces or ends its session's keep-warm, including API-key turns and, on Pi, turns on other providers. No warm is sent while a turn is in flight.
- Pi releases its keep-warm sessions when it shuts down. They resume from their restart files in the next session.

## 2.13.1

- Under Thalamus, billing reports now give the shortest cache lifetime in a request when its cache markers mix lifetimes.
- Updated the shared authentication library to common-auth 0.50.0.

## 2.13.0

- You can send Claude subscription (sign-in) model requests through your own gateway by setting `gateway_url` and `gateway_headers` in your user settings file at its default location. Sign-in, refresh and usage still go only to Anthropic, and a project file, provider `baseURL` or environment variable still cannot redirect your token. A local `http:` gateway is refused while `HTTP_PROXY` is set, unless each of `NO_PROXY` and `no_proxy` that is set lists its host, so a proxy never sees your token in plain text. See [Custom gateway](docs/settings-file.md#custom-gateway). Addresses #692.
- `ANTHROPIC_INSECURE` no longer turns off TLS checks on Claude sign-in requests; it still applies to API-key requests with `ANTHROPIC_BASE_URL`.
- Requests to an HTTP relay, and the relay's own requests to Anthropic, no longer follow redirects.
- A relay is now used only when the account settings are in their default place; a relay named by settings moved with an environment variable is ignored. Requests then go directly to Anthropic, `/claude` Status says why, and `relay setup` refuses. See [Where the relay is read from](docs/transports.md#where-the-relay-is-read-from).
- A plain `http://` or `ws://` relay is no longer used while `HTTP_PROXY` or `http_proxy` is set, unless each of `NO_PROXY` and `no_proxy` that is set lists its host, so a proxy never sees your sign-in in plain text. This is checked again right before every send to the relay, retries included. Requests go directly to Anthropic when `relay.fallbackToDirect` allows it and fail otherwise. See [Plain-text relays and proxy settings](docs/transports.md#plain-text-relays-and-proxy-settings).
- A `ws://` relay is now reached over `ws://` instead of `wss://`.
- A changed relay URL or secret now applies to the next WebSocket relay request of an ongoing conversation.
- OpenCode 2's `/claude` settings status shows the settings file path again instead of `[object Promise]`.
- Under Thalamus, OpenCode 2 now reports which login answered after recovering a rejected conversation thread; keep-warm requests and Prime's quota-window starter requests refresh quota without counting as answered user turns.

## 2.12.0

- OpenCode 1, OpenCode 2 and Pi now share one settings file, `anthropic-auth.jsonc`, that you can edit by hand, with per-host and per-model overrides. Existing settings move into it once, automatically, after every running copy is updated and can be checked. With a custom `XDG_CONFIG_HOME` or an explicit settings file path (`ANTHROPIC_AUTH_SETTINGS_FILE`), each host moves only its own settings. Only your own user file is read, never a project file. See [the settings file](docs/settings-file.md).
- Moving settings never weakens protection: each host keeps at least its own effective killswitch, quota-floor, unknown-quota and same-account wait protection, including defaults. The same checks cover adopting the file while running, setup and recreating a missing file. If protection cannot be read, the host keeps its old settings or refuses the write.
- Updated the shared authentication dependency to common-auth 0.49.2.
- Rolling back to the previous release keeps working, but it uses your settings from before the move, not later changes.
- With the shared file in use, OpenCode 2 and Pi `/claude` Status show the killswitch's default floors (5-hour 5, weekly 10, scoped 0) rather than an empty value. The killswitch stays off and nothing else changes.
- Storage paths no longer resolve incorrectly on Linux while another process is saving.
- Changing effort no longer drops the thread tail cache marker on a full request after continuations.
- Vault enrollment now refuses unsafe token folders even during token replacement or when folder safety checks fail.

## 2.11.4

- OpenCode 2 now preserves billing reports for thread-recovery resends even when the host finishes the rejected request before its resend returns.

## 2.11.3

- Pi now waits at most 60 seconds before retrying the same account when rate-limit headers do not confirm exhausted quota, as OpenCode does.
- Under Thalamus, a turn can survive a short vault restart without losing its account authorization.
- Under Thalamus, OpenCode and Pi can show why a request is waiting on account availability or a routing delay.
- Moving to shared routing keeps a session on the account it was already using, preserving its warm cache when that account is still available.

## 2.11.2

- OpenCode 1, OpenCode 2 and Pi now preserve a still-live cache boundary from the previous full request when a message thread ends, avoiding large cache rewrites when continuation entries cannot be reused.

## 2.11.1

- Claude retries on OpenCode 1, OpenCode 2 and Pi now wait at most 15 minutes, even when a usage limit resets much later; exhausted pools explain the limiting window and real reset without sending another model request.

## 2.11.0

- Under Thalamus, when shared routing refuses an account for a request, the plugin now sends nothing and reports the refusal, instead of quietly picking another account. An account that routing chose is no longer refused by the plugin's own quota floors, since routing keeps the same reserve. Sign-in state and disabled accounts still apply.
- Pi under Thalamus now asks shared routing for its account at the start of each turn, keeps that choice when it retries the request, and honours routing's holds and refusals. Its limit reports now reach routing.
- A refresh-lock release interrupted by another process now finishes cleaning up its lock instead of leaving it to block the next request for up to its timeout.

## 2.10.1

- Pi hosted by Thalamus now sends confirmed Claude account limits and successful requests to Thalamus's routing relay. Routing acts on them once Pi also asks routing which account to use; until then they have no effect.
- Pi hosted by Thalamus now records Anthropic's response id on each answer, so Thalamus can match Pi's billing reports to their transcript rows.
- Pi now records compressed and decoded byte counts for cut Claude streams when available, and sends Claude Code's response-compression preferences on Claude sign-in requests.
- OpenCode version 1 no longer gets stuck on a "thinking blocks cannot be modified" error when it returns to the original model after an Opus recovery round that began mid-turn, including after OpenCode restarts.
- OpenCode 2 hosted by Thalamus now gives each billing report its own unique id. Reports after a server restart reused earlier ids, so Thalamus dropped them as repeats.
- OpenCode no longer reports an unconfirmed rate limit to shared routing as a weekly limit.
- OpenCode 2 and Pi hosted by Thalamus now say with each completed Claude model request whether keep-warm is on for the session, or why it stopped.

## 2.10.0

- Approving the plugin in the vault now also grants access to its Claude accounts, so vault setup no longer needs a separate grant step on vaults that support it.
- OpenCode version 1 reuses the original model's kept prompt cache when returning from Opus recovery, avoiding a large prompt rewrite after a refusal.
- OpenCode and Pi hosted by Thalamus now report each Claude model request's paying login and token usage, including retries and keep-warm requests, for accurate spend tracking.
- Keep-warm stops spending on an idle session's old account when routing would send its next turn elsewhere, including after a restart. Addresses #698.
- Adds Claude Mythos 5.2 to the model picker with adaptive thinking and effort choices, restores Mythos 5.1 effort choices on OpenCode 1 and 2, and supports preserved-thinking binding controls for both. Addresses #697.
- OpenCode and Pi keep prompt caches warm when a conversation replays signed thinking, avoiding rejected warm requests and unnecessary cache rewrites. Addresses #696.

## 2.9.1

- Pi and OpenCode now retry Claude streams that disconnect before completion instead of silently ending the turn, with content-free connection diagnostics for troubleshooting.
- Updated the shared auth library.

## 2.9.0

- Setup's offline recovery sign-in follows OpenCode's relocated state files, and commands that refuse an unmigrated install leave its files unchanged. Addresses #477.
- **Update every OpenCode and Pi installation on the machine first, then restart the running hosts (including Thalamus-hosted servers).** Once no process is using the old files, OpenCode moves its machine-written account, vault, usage and session state out of the config folder into `~/.local/state/cortexkit/anthropic-auth/opencode/` (`%USERPROFILE%\.local\state\cortexkit\anthropic-auth\opencode\` on Windows); `XDG_STATE_HOME` replaces `~/.local/state` when set, and a custom config folder (including `OPENCODE_CONFIG_DIR`) uses `opencode-<16 hex sha256 of the config folder's real path>/`. Pi's files do not move. Before downgrading, quit every OpenCode and Pi and run `npx @cortexkit/opencode-anthropic-auth setup --restore-legacy` to put OpenCode's files back. The config folder keeps your settings (`anthropic-auth-pool.json`, `anthropic-auth-vault-settings.json`, `tui-preferences.jsonc`), legacy sign-in inputs (`anthropic-auth.json`, `anthropic-auth-state.json`) and local routing (`anthropic-auth-pool-routing-state.json`). The prompt-cache keep-warm session registry and restart records stay in the CortexKit data folder. Addresses #477.
- After a plugin reload, the OpenCode TUI's `/claude` menu no longer briefly gets an "unauthorized" error or a dropped connection from the previous plugin instance.

## 2.8.0

- On OpenCode 2, Claude models the plugin supports but OpenCode's own model list doesn't have yet (such as Fable 5.2 on launch day) now appear in the model picker, as on OpenCode 1.
- Adds Claude Fable 5.2 (`claude-fable-5-2`) on OpenCode 1, OpenCode 2 and Pi, sent the way Claude Code sends it: adaptive thinking, medium default effort, per-message effort and Anthropic's safety fallback. Fast mode stays off for Fable 5.2 until Anthropic enables it for subscription accounts.
- Claude subscription requests no longer carry a `service_tier` field a host adds, keeping them in the shape Claude Code sends; API-key requests keep it.

## 2.7.3

- Vault setup now names the plugin when it asks for access ("Claude sign-in for OpenCode" or "for Pi"), so the vault's approval prompt and the apps' Permissions page show a readable name. Older vaults that don't know the field are retried without it.

## 2.7.2

- Addresses #677: on the first OpenCode 2 or Pi start after upgrading to 2.7, keep-warm sessions saved by earlier versions are kept warm instead of dropped; the limit of 24 warms without a real request counts from the restart.
- A server-fallback boundary is now restored even after a context manager clears its thinking text, instead of being sent to Anthropic as an invalid thinking block.

## 2.7.1

- Addresses #673: in vault mode, Insula's quota readings stay fresh between background checks, so the plugin no longer polls Anthropic's usage endpoint itself when Insula already has the reading.
- The log now records once per process when the plugin uses Thalamus's vault relay.

## 2.7.0

- Thalamus can choose each OAuth session's cache lifetime and keep-warm mode, and receives a report whenever a session's cache is refreshed or its keep-warm stops. “Keep cache warm always” now stops after 24 warm attempts without a real request, also outside Thalamus and for Opus 4.8 source warms.
- Addresses #669: restored and near-expiry sessions are kept warm on time after a restart instead of being dropped.
- On OpenCode 1, sessions using the HTTP relay now keep their cache warm even when the upstream response has no request id.

## 2.6.0

- Message threads now continue across a routine login refresh on OpenCode 2 and Pi, and in local mode on OpenCode 1, instead of resending the whole conversation. Debug logs now explain why a conversation starts a new thread without logging its contents or credentials.
- Hosts launched by Thalamus now use its vault relay without separate enrollment; `/claude` shows “Served by Thalamus” and local accounts remain untouched when the relay is unavailable.
- Prime no longer primes the same Claude account twice when OpenCode and Pi (or two OpenCode installs) use separate account files.
- Pi now starts the five-hour window when Prime is on, like OpenCode (the setting previously had no effect on Pi).
- OpenCode and Pi no longer pause for up to 15 seconds at shutdown when another process holds the account bookkeeping file.

## 2.5.8

- On OpenCode 1 and 2, a step answered through Anthropic's server-side safety fallback now also carries a hidden reasoning part with the per-attempt token usage, so tools that size the conversation can use the final attempt's context instead of the billed sum of both. Billed totals and what is sent to Anthropic are unchanged; see docs/request-rewriting.md. Addresses #648.

## 2.5.7

- Uses common-auth 0.39.1, which publishes lock files atomically so a host that exits mid-lock can no longer block the next start for up to 10 seconds.

## 2.5.6

- Pi keeps warming its prompt cache across a Pi restart, like OpenCode 2.

## 2.5.5

- Renders turn-scoped notes supplied by a CortexKit session runner on OpenCode 1, OpenCode 2 and Pi.
- Keep OpenCode 2 CacheKeep tracking and registry publication working when a reload reuses an older shared owner. Addresses #637.
- Uses common-auth 0.38.0 (no user-visible change).

## 2.5.4

- Uses common-auth 0.37.1, which reuses the vault account list while its file is unchanged. Addresses #627.
- Document the CacheKeep session registry and cache lifetime facts; session files now live in `<data>/cortexkit/anthropic-auth/cachekeep-sessions/{opencode,pi}` and OpenCode 2 restart files in `<data>/cortexkit/anthropic-auth/cachekeep-restore/`, using `$XDG_DATA_HOME` or `~/.local/share` for `<data>`. Addresses #592.
- Reuse unchanged native runtime state on OpenCode 2 without skipping file safety checks, reducing idle vault-mode CPU use. Addresses #627.

## 2.5.3

- Pi reports Claude refusals and unknown stop reasons as errors with safe diagnostics instead of ending silently.
- On OpenCode 2, a reply cut short by a dropped connection now continues on the same account, instead of ending the turn, when that account can still serve. Uses common-auth 0.36.0.

## 2.5.2

- On OpenCode 2, a dropped connection while resending a rejected thread request is now retried by OpenCode like any other dropped connection, instead of ending the turn. Addresses #613.

## 2.5.1

- Keep-warm now retries a failed keep-warm request several times before the session's cache expires, instead of at most twice, and its warning names which step failed and why (without credentials). Addresses #610.

## 2.5.0

- Updated `@cortexkit/common-auth` to 0.34.0 (Windows lock-release retry, quota sidebar fixes).
- On OpenCode 2, a plugin reload no longer fails the next step of a Claude turn that was already running with "Native custody refused: closed"; the step is served by the reloaded plugin. Addresses #605.
- In sticky-balanced routing, after a rate limit Anthropic doesn't confirm as a used-up limit, a session now retries its own account at most twice per turn (up to a minute each), then moves to another account. OpenCode 2 used to move at once, and OpenCode 1 retried until OpenCode gave up.
- Claude requests now use Anthropic's message threads, as Claude Code does: after the first request in a conversation, each request sends only the new messages instead of the whole history, so requests are much smaller and faster to start. Anything that changes the earlier conversation or the request's settings sends a full request again.
- Fixed relay requests failing after edits to earlier messages or effort controls caused overlapping upload patches.

## 2.4.13

- Pi now offers Claude Opus 5.5's supported adaptive effort levels, `low` through `max`, including `xhigh`, instead of offering unsupported `off` and `minimal`. Thanks @mhismail3.
- Pi no longer maps a differently cased or unadvertised tool name in a reply onto an executable tool; response aliases follow the final tool declarations sent, and conflicting aliases are refused before sending. Thanks @mhismail3.
- Pi now calls `onPayload` before signing, adopts replacements while keeping streaming, and sends a multi-part user message as separate text blocks, as Pi's own adapter does. Existing sessions with such messages rebuild their prompt cache once after upgrading. Thanks @mhismail3.
- Pi now honors `cacheRetention: 'long'` with a one-hour cache lifetime even when account-wide one-hour caching is off, and bounds session waits using the final request's cache lifetime. Thanks @mhismail3.
- Pi now stops immediately with a non-retryable refusal when no fresh reset time is known, instead of waiting on a five-minute fallback retry hint. Known reset times still use the bounded, cancelable wait.
- Quota refusals now show the capped retry delay separately from the actual time an account can serve again, after all of its blocking limits reset. Successful keep-warm requests also refresh the session's cache lifetime for sticky routing.
- Pi now waits inside the plugin when an account can reset within the selected wait budget, showing the reset time in its working message. Escape cancels immediately. After one bounded wait it checks the accounts again; if they still cannot serve, it stops instead of triggering Pi's automatic retries.
- When no account can serve a request, retry waits now use only fresh readings from the current accounts and respect **Longest wait on the same account**. The message still shows the actual reset time; **Don't wait** stops automatic retries instead of leaving the host waiting on a used-up pool.
- In sticky-balanced routing, a session now waits on its used-up account only when that account resets before the session's prompt cache would expire (1 hour with 1-hour caching, otherwise 5 minutes). Otherwise it moves to an account with room at once. The new **Longest wait on the same account** setting in `/claude` → Routing defaults to **15 minutes**; choose **Don't wait** to move at once or **Until the cache expires** for longer waits. OpenCode 2 limits each wait to 15 minutes and can wait again on later retries with the cache-expiry option.

## 2.4.12

- On OpenCode 2, keep-warm now saves a session's request only after Anthropic accepts it. A rejected request, such as one that is too long, no longer replaces the saved session or pushes other sessions out of keep-warm. Addresses #591.

## 2.4.11

- A Claude request now always ends when OpenCode gives up on it (for example its five-minute wait for a response), instead of waiting indefinitely when the plugin was still waiting on an account check or a relay.
- On OpenCode 2, keep-warm sessions saved before a plugin update are now restored at the next restart instead of being deleted, and each saved session the plugin drops at startup is logged with the reason. Addresses #585.
- Records left by OpenCode or Pi processes from before the last restart of the computer no longer delay moving the plugin's state files, even when their process number has been reused.

## 2.4.10

- Under the CortexKit agent runner, a used-up model limit is reported to shared routing with its pool name in routing's lowercase form (for example `fable`), and a model limit whose name routing cannot accept is not reported at all, so it is never mistaken for the whole account's weekly limit.

## 2.4.9

- `@cortexkit/common-auth` 0.33.0.
- Under the CortexKit agent runner, a used-up limit is now reported to shared routing as the five-hour or weekly window, with the model's own limit named as a pool (for example Fable), matching the other auth plugins.

## 2.4.8

- The Claude sidebar now uses the same layout as the other CortexKit auth plugins. A usage window with no reading yet is no longer shown as `7d —`, and the credit line now sits below the "checked … ago" line.
- `@cortexkit/common-auth` 0.32.1. A vault account whose quota reading insula could not refresh because Anthropic refused it is no longer polled again by the plugin, which only extended the refusal.

## 2.4.7

- Verified Ultra accounts, which no longer have a five-hour limit, are no longer refused as having unknown quota. Their weekly and Fable limits still apply. Addresses #572.
- In vault mode, a request refused because your own quota floors or killswitch limits exclude every account now says which limit blocked it and where to change it, instead of asking you to sign in again. Addresses #567.

## 2.4.6

- After a 429 whose rate-limit headers already show the limit used up, the plugin no longer asks Anthropic's usage endpoint for that account again, which had extended the endpoint's own rate limit for capped accounts.
- When OpenCode runs under CortexKit's agent runner, the plugin asks the shared routing service which Claude account to use and reports quota back. The answer is advisory: the plugin's own account rules still apply, and without the runner nothing changes.

## 2.4.5

- OpenCode 2: cache keep-warm saves its sessions, gzipped, to an owner-only folder in the system temp directory, so a server restart no longer drops them and the next turn reads the existing prompt cache. Addresses #545.
- Sticky-balanced routing no longer parks a session for days when its account hits a weekly limit: a 429 whose own rate-limit headers show the limit used up moves the session to an account with room, and a 429 that can't be confirmed is retried after a short wait instead of Anthropic's long `retry-after`.
- `@cortexkit/common-auth` moves to 0.31.0. On OpenCode 2, a session that also uses OpenCode's own Anthropic login or an API key now still retries a rejected vault or local login, and a failed relay, on the same account.

## 2.4.4

- OpenCode 2: an account whose quota window has no reset time (for example one with no usage yet in the current five-hour window) no longer blanks the Claude sidebar to 'Waiting for quota…'. Addresses #556.
- During an Opus 4.8 recovery round on OpenCode 1, cache keep-warm also keeps the original model's prompt cache alive, so returning to it doesn't rebuild the whole prompt. A restart during a round drops this.
- CacheKeep stops warming a session whose account is blocked by its own policy (such as a killswitch floor) and logs the reason once, instead of retrying it as a network failure for up to an hour. Addresses #553.

## 2.4.3

- OpenCode 2: CacheKeep prewarms now read the session's prompt cache. A prewarm sent the stored request through the request rewrite a second time, which renamed every tool again and added the system blocks again, so each idle hour cost two full cache writes. Addresses #547.
- OpenCode 2 now applies the saved log level when it starts. Addresses #543.
- CacheKeep keeps up to 64 MiB of sessions (was 16 MiB) and logs a warning whenever it stops warming a session whose cache is still alive. Addresses #544.
- The Claude sidebar matches the other CortexKit auth plugins: no frame border, a status dot ends each collapsed account row, and the plugin version is always on the right of the header.
- `@cortexkit/common-auth` moves to 0.29.0, which fixes lock release and long paths on Windows.

## 2.4.2

- OpenCode 2: `/claude` → Status now looks up vault accounts itself, so a freshly connected vault shows its accounts before the first request, and an empty vault says so instead of 'No native Claude accounts.' Addresses #528.
- Dependency updates, including claustrum-client 0.13.0.

## 2.4.1

- Works with OpenCode 2.2.0, which requires OpenTUI 0.7: the plugin now depends on OpenTUI 0.7.0, the version OpenCode 2.2.0's plugin SDK asks for, so one copy of OpenTUI installs next to it. OpenCode 1 keeps working: the sidebar and dialogs still run on the OpenTUI that OpenCode itself ships. Addresses #511.
- The sidebar no longer says 'out in now' for a quota window that is already used up; it says the window is used up until its reset.
- OpenCode: a turn is no longer refused with 'Mismatched … effort anchor token' when another plugin puts back an earlier effort marker that gives exactly the same efforts. Effort-marker errors no longer name Fable 5.1 on Opus 5.5 and Sonnet 5.5 requests.

## 2.4.0

- OpenCode 2: CacheKeep keeps warming idle sessions when OpenCode reloads or evicts the plugin for a directory and the directory starts again before the session's cache expires, instead of dropping them after about an hour. Tracked sessions are shared by every OpenCode 2 directory using the same accounts, so while any one of them is open, all of them keep being warmed. If nothing opens an evicted directory again and no other directory is open, OpenCode does not restart it and its sessions are no longer warmed. A server restart still clears them. Addresses #504.
- `npx @cortexkit/opencode-anthropic-auth setup --help` lists every setup option, and `--host pi` works as well as `--host=pi`.
- `@cortexkit/common-auth` moves to 0.28.0.
- Each OpenCode, Pi and setup process now records which account files it uses, ahead of moving the plugin's state files out of OpenCode's config folder in a later release. Nothing moves yet.
- OpenCode 2: request dumps from `/claude` now write files, as on OpenCode 1. If dumps were already turned on, OpenCode 2 starts writing them after this update. Addresses #503.

## 2.3.0

- OpenCode 2: Prime now fires; it failed on every check because of an account-fingerprint format mismatch, and its failure log now says which step failed. Addresses #480.
- The plugin logs which vault enrollment file, names and mode it uses, once per process. Addresses #476.
- OpenCode 2: `/claude` opens with section names only and shows status in a wide view instead of raw Markdown. Addresses #478.
- OpenCode 2: in sticky-balanced mode a session now waits on its account when whichever quota window blocks it resets within 15 minutes, instead of moving and rebuilding its cache, matching OpenCode 1 and Pi.
- `@cortexkit/common-auth` moves to 0.27.1: vault connects are capped at 10 s, settings and enrollment files are read far less often, and local quota saves are batched.
- OpenCode 2: the Claude sidebar no longer fails every refresh with a 400. Addresses #475.
- The sidebar no longer re-reads its preferences file ten times a second per terminal, and a failing sidebar refresh backs off. Addresses #479.

## 2.2.8

- Security: OpenCode 1 and OpenCode 2 now send Claude sign-in (OAuth) requests only to `https://api.anthropic.com`, including the address inside relay requests. A provider `baseURL` (which a project `opencode.json` can set) or `ANTHROPIC_BASE_URL` pointing elsewhere is refused locally for those accounts, before the token is used. API-key routes keep their configured `baseURL` and `ANTHROPIC_BASE_URL`. Pi already worked this way. Addresses #474.

## 2.2.7

- OpenCode 2: finishing an OAuth sign-in from `/claude` → Accounts no longer fails with "Action failed"; the Accounts menu explains how to connect OpenCode when no main account exists. Thanks to @colinmollenhour. Addresses #464.
- When a relay request fell back to a direct send and that direct send failed after going out, the plugin could send the same request a second time. The direct fallback now runs at most once per request, and its failure goes to OpenCode or Pi, which retry as usual.
- Vault setup now grants read access to the name the vault approved for this installation, not always the default name, and the printed `ck auth grant` command uses that name too. Addresses #471.
- In sticky-balanced mode on OpenCode 1 and Pi, a session now waits on its account when whichever quota window blocks it resets within 15 minutes, including 7-day and model limits, instead of moving and rebuilding its cache. OpenCode 2 does not hold yet.

## 2.2.6

- Local mode no longer drops quota and last-used updates when several Claude requests run at once in one OpenCode process: each save takes only the lock it needs, saves for the same account are combined, and on OpenCode 2 the next request uses the newest quota reading straight away. Addresses #461.

## 2.2.5

- OpenCode 2: when a request fails and OpenCode retries, the plugin now chooses the retry's account once and keeps it, and an account it chose but OpenCode didn't use is released.

### Documentation

- The docs now say what their home-folder, temp-folder and shell examples mean on Windows (`%USERPROFILE%`, `%TEMP%`, PowerShell), with one shared note in the environment guide.

### Dependencies

- `@cortexkit/common-auth` moves to 0.25.0.

## 2.2.4

### Documentation

- The vault setup docs now say vault setup needs Claustrum v0.2.0 or newer.

### Setup

- Enrollment status for an old Claustrum vault now directs users to run `ck upgrade` to move to v0.2.0 or newer.
- Rerunning OpenCode 1 setup now imports an OpenCode Anthropic login you added after a first setup that found no accounts, as long as the pool is still empty; before, setup left that login unused until `setup --login`. Addresses #335.

## 2.2.3

### Accounts

- Starting an OAuth sign-in from `/claude` now shows the sign-in link in a dialog that stays open until you close it, in both OpenCode 1 and OpenCode 2, instead of a toast (OpenCode 1) or a message with the link mid-sentence (OpenCode 2). The link sits on rows of its own and wraps at any width, so selecting those rows copies it whole. Core's menu result names the checked link in its own `authorizationUrl` field, so the TUI no longer finds it in the text. OpenCode 1's older account dialog shows the link the same way above its Copy option. Neither TUI's plugin API offers a way to open a browser, so the dialog has no "Open in browser" action. Other results and server notifications are unchanged. Addresses #443.
- When this machine's private-files backend did not load (`@cortexkit/private-files` reports `unsupported-filesystem`), the enrollment refusal now says "Private file support didn't load on this machine (@cortexkit/private-files). Reinstall the plugin; if this persists, report it with your OS and Node version." instead of "Native custody refused: invalid-token". Its error code is still `invalid-token`, so every other behaviour is the same, and every other unreadable enrollment keeps the old message. Addresses #442 (the private-files message).

### Commands

- In OpenCode 1, when no terminal window with the plugin's TUI part picks up the `/claude` menu within two seconds, the text menu it falls back to now starts with a short note on adding the TUI part to `tui.json`, once per session; later calls in that session don't wait. OpenCode Desktop gets the text menu at once with no note. Addresses #398 (tui.json).

### Setup

- Setup against a vault that doesn't support connecting plugins now stops at once with a clear message, never-created and pending-approval requests are told apart, and a missing Windows private-files addon is reported by name (common-auth 0.24.0). Addresses #439 and #442.
- "Reset host enrollment" no longer answers a pending vault enrollment with a bare `refused-pending`: in OpenCode 1, OpenCode 2 and Pi it now says a request may still be in progress and to quit OpenCode and run setup again, which picks up the same request. The migration-required message now gives `npx @cortexkit/opencode-anthropic-auth setup` without the stale `@2.0.0` version. Addresses #440 and #441.

### Dependencies

- Test and CI dependencies move: the Pi SDK packages (`pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-tui`) to 1.3.0 together, the OpenCode plugin and SDK to 1.19.3 together, `@ai-sdk/anthropic` to 4.0.82, `jdx/mise-action` to 5.2.0, `actions/download-artifact` to v8, Biome to 2.5.15 and lefthook to 2.2.2. The OpenCode host used by the process E2E checks moves to 1.19.3 with its plugin and SDK fixture. `@cortexkit/common-auth` moves to 0.24.0. The Pi peer range is unchanged.

## 2.2.2

### Accounts

- In vault mode with several OpenCode or Pi processes, quota readings are no longer dropped: a served response no longer holds the vault roster lock while it waits to write its own bookkeeping, which made other processes time out with "Timed out acquiring claustrum-roster-write lock".
- OpenCode 2 now waits for pending quota readings to be saved before it exits, as OpenCode 1 and Pi do, so a reading taken just before exit is no longer lost.

### Dependencies

- Update common-auth to 0.23.0, which saves vault quota readings even while another process holds the account roster lock and gives the sidebar its short quota labels.

## 2.2.1

### Sidebar

- The expanded sidebar labels model rows `Fa` again, as the collapsed line does, and keeps every quota row and pacing line on one line in both OpenCode 1 and OpenCode 2, dropping the reset time when space runs out instead of wrapping or running the percent into it.

## 2.2.0

### Sidebar

- OpenCode 2 now shows the CLAUDE quota sidebar too, without opening `/claude`. It is the same panel as OpenCode 1 (per-account 5h, 7d and model bars with pacing, collapsed rows, routing, cache, Prime and health), drawn from one shared component in the active OpenCode 2 theme's colors and configured by the same `anthropic-auth` entry in `tui-preferences.jsonc`. The OpenCode 2 server answers it through the native RPC (`sidebar` method) from the account pool, with no file and no credential; the active account is the one that last served the sidebar's session. Turned-off vault accounts stay listed, as on OpenCode 1, and reset countdowns, reading ages and pacing keep advancing between server changes. A TUI talking to an older server shows "Waiting for quota…".
- Before an account has served the session, the collapsed sidebar no longer marks `main` as active, matching the expanded view.

### Accounts

- A successful token refresh no longer fails a request just because a quota check finished while it was refreshing.
- Valid tokens no longer wait for proactive refreshes; requests waiting for a rejected-token refresh fail retryably after two seconds while the refresh continues.
- Prevent repeated long replies after housekeeping calls on supported OAuth models in OpenCode 1, OpenCode 2 and Pi. Add a turn-scoped reminder after tool results when the reply has at least 350 visible characters and every call is in `turnEndNote.tools` (default `board` and `ctx_reduce`; an empty list disables it). Replay earlier reminders unchanged for prompt caching, except when a reminder would sit directly before a user message; Anthropic rejects that placement. API-key routes are unchanged.

### Dependencies

- OpenTUI core and solid move to 0.6.6 together and the OpenCode 2 plugin SDK packages to 2.0.32, so each installs once. solid-js stays at 1.9.12, the exact version OpenTUI Solid 0.6.6 requires.
- Update common-auth to 0.22.0 so vault quota sweeps skip duplicate usage polls while insula starts or its upstream fetch has failed; requests also skip polls after an upstream failure.

## 2.1.2

- Requests no longer wait on relay or session-pin bookkeeping locks; relay settings and tokens are checked together before sending.

## 2.1.1

### Packaging

- The OpenCode package depended on `@cortexkit/claustrum-client` 0.11.0 while Core needs 0.12.0, so installing 2.1.0 put two copies in place: the setup command used one and Core the other. An error raised by one copy is not recognized by checks written against the other. OpenCode now depends on the same version as Core, and a packaging check keeps the two in step.

## 2.1.0

### Refusal recovery

- OpenCode 1 retries a refusing source model less often: 10 completed Opus 4.8 responses after the first refusal, 20 after the first re-refusal, then 40 after every further re-refusal. It always tries the source again after each round and never pins to Opus. Ten consecutive successful source responses reset the backoff to 10; tool-use responses count on both models. Picking another model or ending the session clears recovery. State is in memory: an OpenCode restart resets it, so a restarted session may try the original model once more. The same rules apply in legacy fallback mode.
- Stop the immediate source-model cache warm after every Opus recovery response and the wait before returning to the source. That warm used an already-converted Opus request without the source's fallback boundaries, not the source's next prompt. Ordinary CacheKeep still warms the active model, and recovery retains its account binding and Opus standby cache anchor. Desktop notices show the current recovery window without claiming the source cache is being warmed; the sidebar keeps its existing per-session recovery notice.

### Sidebar

- The collapsed OpenCode 1 sidebar now draws quotas with common-auth's shared narrow form, the same one the other CortexKit auth plugins use. An account-wide window without a reading is now left out instead of shown as a placeholder: `5h 87% · 7d — left` becomes `5h 87% left`. An account with no reading at all still shows a muted `—`, and stale readings are still dimmed.
- The collapsed OpenCode 1 sidebar no longer rebuilds every account row each time the sidebar file is rewritten, which made the rows flicker (#379). Rows now stay in place and only their text changes.
- A vault default account whose sign-in expired now shows once, as `main` with "needs sign-in in the vault", instead of also appearing as a second vault account (#392). It is still not used for requests until you sign in again.

### Setup

- Setup and remedies now show `npx @cortexkit/opencode-anthropic-auth setup`; `bunx` still works.
- When vault setup finds no Claude account it can use, it now says why from the vault's own listing (#354). With no read grant for the host, it prints the `ck auth grant` command that adds one. With a grant that reaches no Claude login, it suggests `ck auth reclassify --from-registry` and checking the logins with `ck auth status`. On older vaults that do not report grant reach, the previous message is unchanged.
- When setup fails after vault enrollment began, it now prints one line per host: connected to the vault, not connected, or unknown (check with `ck auth status`). A host left connected also gets the Disconnect / run-setup-again remedy. Setup no longer rereads enrollment files for this, so a failure before enrollment began no longer reports a host connected by an earlier run.

### Quota

- Credit lines show the dollar amounts again, after the shared wording: `credits 75% left · $25.00/$100.00` and `credits spent · $100.35/$100.00`, in OpenCode 1's quota dialog and expanded sidebar and in the OpenCode 2 and Pi quota summaries (#390). 2.0.3 had dropped them. When the amounts would make the sidebar line too wide, they are shown without cents.
- Vault-mode quota now reads Claude's cached quota from insula, with Anthropic usage polls retained as a per-account fallback for stale or missing readings.

### Compatibility

- Move to `@cortexkit/common-auth` 0.21.1, `@cortexkit/claustrum-client` 0.12.0 and `@cortexkit/subc-client` 0.22.0. If the vault cannot be reached, vault accounts keep serving with their last working credential in memory only, while it has more than a minute left; 0.20.0 also fixes Windows saves that timed out. With 0.21.0, requests use the kept credential immediately during a vault outage instead of waiting on the vault.
- Vault hosts now follow account changes from the vault's notices and, while those notices work, check the account list only every 5 minutes. With older vaults that send no notices, they keep checking at today's pace: every 2 seconds in OpenCode 1 and Pi, every 60 seconds in OpenCode 2.
- Update the OpenCode plugin and SDK test dependencies together to 1.19.0. The plugin's peer range and the OpenCode 1.18.18 host used by the process E2E and packed TUI checks are unchanged.
- Update the Pi SDK test dependencies (`pi-coding-agent`, `pi-ai`, `pi-agent-core`, `pi-tui`) together to 1.2.0. The Pi peer range is unchanged.

### Claude Code identity

- OAuth requests now present as Claude Code 2.1.302 instead of 2.1.280, matched against an interactive 2.1.302 capture: `User-Agent: claude-cli/2.1.302 (external, cli)`, `x-stainless-package-version: 0.128.0`, and the 2.1.302 billing block. A request for a user prompt now also carries `cc_turn_origin=human; cc_prompt_index=N; cc_turn_index=N;`, where `N` counts the prompts in the conversation and stays the same for tool-result follow-ups, plus the `x-claude-code-prompt-id` header. Every request carries `x-claude-code-request-class` (`main`, or `auxiliary` for title, summary and quota-window requests). The `cc_version` suffix and `cch` rules are unchanged.
- Beta lists now follow Claude Code 2.1.302's request classes rather than body-shape heuristics: all main turns use the captured main list, even without tools or companion fields. Auxiliary one-token quota probes use the quota list; other auxiliary requests use title/summary betas, including redact-thinking. JSON schema, fast mode, context-window and server-side-fallback feature betas remain request-dependent. This deliberately replaces the previous shape-distinction contract and its tests.
- Main requests advertise `thinking-binding-controls-2026-08-01` even without replayed thinking; the binding field itself still requires replayed thinking and an explicit setting. `per-turn-control-2026-07-01` follows prompt-caching-scope (after claude-code on Haiku 5.5) on Sonnet 5.5, Opus 5.5, Fable 5.1 and Haiku 5.5. Fable 5.1 effort changes use it with the same empty system messages and `output_config.effort`. The obsolete mid-conversation-system and mid-conversation-output-config betas are no longer sent. Advisor-tool and fallback-credit are also removed: the plugin enables neither an advisor nor a fallback credit code. `server-side-fallback` is unchanged. `thinking-display-updates-2026-08-18` is also sent on main requests, so no baseline beta difference remains from the capture. The body keeps `thinking.display: "summarized"` where Claude Code sends `"updates"`, because `"updates"` streams no thinking text; the beta alone does not suppress summarized thinking.

### Request compression

- OAuth bodies of 4,096 characters or more sent directly to `api.anthropic.com` now go out gzipped, as Claude Code 2.1.302 sends them: billing `cch` reset to `00000`, a newline and up to 256 random spaces and tabs appended, gzip level 6, `content-encoding: gzip`. Requests through a proxy, a custom CA or client certificates, API-key routes and relays stay uncompressed and signed. Set `CLAUDE_CODE_GZIP_REQUEST_BODIES=0` to turn it off.
- If something on the way rejects a gzipped body, OpenCode 1 and Pi resend it once uncompressed with the same request id, and gzip stays off for the process; after a proxy rejection that Anthropic then accepted uncompressed, it stays off for seven days (recorded next to the account storage file, not in settings). OpenCode 2 cannot resend from the plugin, so the rejected request fails and the next one goes out uncompressed. See [transports](docs/transports.md#request-body-compression).

## 2.0.3

### Prompt cache

- Changing reasoning effort mid-session on OAuth Opus 5.5 and Sonnet 5.5 no longer rewrites the top-level effort and invalidates the cached conversation in OpenCode and Pi. The change is sent as an effort-only system message, as already done for Fable 5.1. These requests now always carry `per-turn-control-2026-07-01`, matching Claude Code. Sonnet 5.5 `between_tools`, API-key routes, and Opus 5, Haiku 5.5 and Mythos 5.1 requests are unchanged.

### Setup

- `bunx @cortexkit/opencode-anthropic-auth setup` now runs on common-auth's shared setup runner, the same one the other CortexKit auth plugins use. Host detection, the OpenCode generation choice, the running-process check, host registration and vault enrollment come from the shared runner; Anthropic keeps its own sign-in, migration, Pi consent and vault activation. Pressing Escape or Ctrl-C at the vault question now stops setup without changes.
- OpenCode 2 alone can now be set up without OpenCode 1: setup records an empty local account pool, and you then sign in from OpenCode with "Claude Pro / Max (native account pool)". Setup does not read OpenCode 1's login or open any OpenCode database.
- A later OpenCode 1 setup can import an older 1.x account setup into that pool while it still holds no accounts. Your native preferences stay, and existing session pins are kept. Once the pool holds accounts, setup skips the import instead of overwriting them.
- OpenCode 1 now serves from the native pool even when OpenCode still holds its own separate Anthropic login, as long as the pool has a usable sign-in. `/claude` → Accounts notes that the separate login is not used. Its tokens are never used.
- Setup with no hosts selected now exits quietly instead of failing.

### Relay

- When a relay has no stored transport, the transport is now inferred from its URL, as documented: a `wss://` URL uses WebSocket and an `https://` URL uses HTTP. Before, OpenCode 1 and Pi used WebSocket for every such relay. Set `transport: "websocket"` to keep WebSocket on an `https://` URL; a stored transport always wins. OpenCode 2 now sends such `https://` relays over HTTP instead of refusing them as WebSocket, and still refuses `wss://` ones (#336).
- The OpenCode 1 sidebar now shows the relay only when requests can use it, with the transport requests actually use. A relay enabled without its stored secret, whose requests go direct, no longer appears as active (#336).

### Documentation

- The READMEs are now short entry pages. Reference material moved to `docs/`: installation, accounts and routing, vault, commands, cache, transports, OpenCode 2, models, sidebar, environment variables, request rewriting, troubleshooting, development and releases.

## 2.0.2

### Fixes

- OpenCode 1 and OpenCode 2 local serving now read the session-routing file that the 2.0 setup migration fills, the same file Pi uses. Before, they read the old file name, so after upgrading each existing conversation picked an account again and rebuilt its prompt cache. Pins saved at the old name since upgrading are merged in once on the first routed request, never replacing a newer pin; a damaged or unreadable old file is skipped with one warning. OpenCode 2 also honors `OPENCODE_ANTHROPIC_AUTH_ROUTING_STATE_FILE`. Vault mode was not affected.
- Map tool names in Claude's responses back using only the tools that request declared (#286). A guessed short name such as `mcp_Search` is mapped to a declared tool only when exactly one declared tool matches; it no longer defaults to an AFT tool or rewrites a correctly called tool named `search`. A name that cannot be mapped back without risk of selecting a different declared tool stops the response with a fixed, non-retryable error. Tool arguments are never changed, and outgoing tool names are unchanged.

### Compatibility

- Support Pi 1.x (tested with 1.1) alongside Pi 0.86, and build the OpenCode sidebar for OpenTUI 0.6.
- Move to `@cortexkit/common-auth` 0.17.0.

## 2.0.1

### Fixes

- Setup can now find OpenCode, Pi and the Claustrum `ck` CLI on Windows, so it can configure them. Before, it reported "Neither OpenCode nor Pi was detected" when they were installed through npm or Bun launchers, or as OpenCode Desktop, or before OpenCode had written a config file.
- Windows vault enrollment works: `@cortexkit/claustrum-client` moves to 0.9.0, the first version that writes the enrollment token owner-only on Windows. Mac and Linux behavior is unchanged, and existing enrollments keep working.
- OpenCode 2: a request that retried after a 401 no longer fails with "Native Prime was not completed" when its first attempt's quota save was refused.
- Move to `@cortexkit/common-auth` 0.15.0, which closes a lock race that could let two writers hold the same file lock and writes private files owner-only on Windows.
- Session routing, vault enrollment and quota updates check that they still hold their file lock right before saving. A rare lock race could otherwise let two writers save at once and drop a session's account pin. A displaced save keeps the request's route and skips saving.

### For integrators

- `@cortexkit/anthropic-auth-core` is now an internal package of the OpenCode and Pi plugins. Its public, stable API is the identity, header, billing and signing functions listed in its README; everything else may change in any release.
- Removed from Core's exports: the 1.x scoped vault-custody modules (Core's own `ClaustrumScopedCustody`, the scoped roster and `ClaustrumScopedRuntime`), the 1.x sidecar account-file loaders and writers and `FallbackAccountManager`, and the sidecar routing-mode writer. The 2.0 native account runtime replaced all of them.

## 2.0.0

### Breaking Changes

- Store Claude logins, fallback accounts and plugin settings in a shared native account store instead of the old `anthropic-auth.json` / `anthropic-auth-state.json` sidecars. Upgrading requires one offline step: quit every OpenCode, LiteCode and Pi process, then run `bunx @cortexkit/opencode-anthropic-auth@2.0.0 setup`. Until it completes, OpenCode and Pi refuse Anthropic requests with that remedy and never serve, refresh or rewrite the old credentials. Migration preserves session routing. There is no reverse migration; returning to 1.23.0 requires a fresh configuration and new sign-ins.
- Replace the separate `/claude-*` commands with one `/claude` menu in OpenCode and Pi.
- Remove the handle-based Claustrum serving path, manifest bindings and per-account gates. Vault custody now comes only from this host's setup enrollment and uses a separate vault account namespace; while connected, only vault accounts serve and local accounts remain unchanged. Disconnecting returns to the local accounts, restoring any Pi login that setup moved aside. Remove Core's process-shared enrollment-registry export.

### Features

- Support OpenCode 2 with direct requests and HTTP relay. OpenCode 2 refuses a selected WebSocket relay before sending; OpenCode 1 and Pi keep WebSocket relay support.
- Add Claude Haiku 5.5 (`claude-haiku-5-5`) to Core, OpenCode, and Pi with a 1M context, 128K output and native `low` through `max` adaptive effort. Preserve supported forced tool choice, remove rejected manual thinking budgets and sampling parameters, and honor OpenCode thinking opt-outs at high effort or below. Standard input/output pricing is $0.10/$0.50 per million tokens; all rates increase fivefold above 100K total input tokens, including cached input. OpenCode and Pi apply the selected pricing tier to all input, output and cached tokens in the request, not just the tokens above the threshold. `thinkingBinding.prefixMismatchBehavior` set to `error` or `drop_block` also covers replayed Haiku 5.5 thinking after earlier conversation content changes. Subscription OAuth requests continue to show zero API cost in the host. Haiku 5.5 does not enable fast mode or automatic safety fallback, and quota priming continues to use Haiku 4.5.

- Add Claude Sonnet 5.5 (`claude-sonnet-5-5`) to Core, OpenCode, and Pi with its 1M context, 128K output, and official pricing. OpenCode and Pi request readable adaptive thinking. OpenCode maps explicit thinking opt-outs to Sonnet 5.5's `between_tools` mode, removes unsupported forced tool choice, and offers native `low` through `max` effort variants. Apply configured `error` or `drop_block` behavior to replayed Sonnet 5.5 and Opus 5.5 thinking when earlier messages, instructions, or tools have changed; the default account behavior stays unchanged. Pi exposes the model's supported `low`–`max` effort levels while refusing unsupported `minimal` and unavailable `off`.

### Fixes

- Remove account tokens from provider errors, stream errors, relay failures, background logs and setup or CLI failures, including encoded and split forms, while leaving successful model responses unchanged.
- Wait briefly for an account's first identity update during startup instead of silently sending the request through another account; a request that still cannot use the account refuses with a retryable connection error.
- Require a quota reading before admitting an account under an enabled killswitch floor, even when unknown quota is otherwise allowed.
- Fix OpenCode's hybrid 1-hour prompt caching when Magic Context adds an image of project memories. Place one cache breakpoint after the stable context and image, and another after the following history updates, so both prefixes can be reused. Requests without the image and the four-breakpoint limit remain unchanged.
- Stop silently discarding meaningful trailing assistant turns in OpenCode and Pi, which could replay the previous question. A shared Core guard removes only provably empty trailers and refuses other tails before billing, caching, signing, or model dispatch. OpenCode reports a terminal local 400 that cannot trigger account fallback, even when upstream 400 responses are configured for fallback; genuine provider responses retain that policy. Pi reports a terminal provider error without sending a model request.

### Patch Changes

- Stop sending `speed: "fast"` to Opus 4.7, where it returns 400, and Opus 4.6, where it has no effect. Fast mode now applies only to Opus 4.8, Opus 5, and Opus 5.5 in OpenCode and Pi (#267).
- Remove Opus 5.5's unsupported forced `tool_choice` for OpenCode structured-output requests while retaining the schema tool. OpenCode still records validated structured output and reports an error if the model does not call it. Keep named `tool_choice` references aligned with prefixed tool definitions on other models (#268).
- Isolate OpenCode tests from live account files, sidebar state, CacheKeep leases, RPC directories, and Claustrum sockets even when a test clears a feature-specific override. Setup detection now uses the supplied environment for its connection file (#264, #265).
- Persist scoped main quota under the discovered primary account rather than the local host slot, and let quota refresh poll with a freshly authorized scoped credential. A header-only main quota remains due for its first usage poll; failed polls are spaced by account without treating usage 403 as rate-limit backoff or counting requests that lose the cross-process refresh lock.
- Load the Pi extension through Oh My Pi's legacy SDK compatibility layer by keeping transcript system-prompt and tool replay in the extension instead of importing helpers absent from the host. Check built Pi imports with a syntax-aware allowlist in CI and release workflows.
- Add debug diagnostics for scoped 401 retry decisions and delivered failure reports across OpenCode and Pi, recording served and current record versions and a non-secret decision reason without logging bearer material.
- Update the shared Claustrum client to 0.4.0 (with Subc client 0.16.x) for scoped custody. The client no longer reconnects on a terminal `unknown_module` response from a daemon without the Claustrum module.
- Show an approved Claustrum enrollment as active in account status when the main account is vault-served; stop telling already configured users to rerun setup or request a grant. Clarify that `enrollment-reset` only clears terminal state.
- Fix packed OpenCode CLI startup under Node: keep `jsonc-parser` external so its CommonJS `./impl/*` modules resolve from the installed dependency, and run the packed CLI's `--help` path alongside the TUI smoke gate (#257).
- Stop unsolicited Claustrum enrollment on OpenCode boot and account-status views: only explicit offline setup proposes and polls, while the locked enrollment reset clears terminal state under lock without starting another request. Setup resumes crash-persisted secrets and replaces one daemon-confirmed dead request; all producer-permanent refusal codes stop polling even when older client transports mislabel them retryable. This removes the per-process enrollment poll loop (#255) without changing scoped account-discovery polling.
- Update OpenCode plugin and SDK test dependencies together to 1.18.31, plus Biome 2.5.14, Lefthook 2.1.14 and the dev-only Anthropic SDK 4.0.58; preserve packed TUI and custom-fetch compatibility checks.
- Remove Core's unused direct `@cortexkit/subc-client` dependency and declare it where the E2E mock uses it. Synchronize `bun.lock` workspace versions and dependency declarations during version bumps, and fail CI or release preparation when the lock disagrees with package manifests (which Bun's frozen install alone did not detect).
- Enforce Core/OpenCode/Pi unit-test count floors in CI and releases with one measured test pass, a PR merge-target ratchet and a release ratchet against the previous version tag rather than only the release commit's parent. A reduction requires an explicit from/to marker and reason; release checks reject stale tags or missing floor provenance, with v1.23.0's verified floorless baseline seeded at 290/1672/140. Both workflows check canonical Claustrum fixture provenance and the real Pi host tool-call round-trip.
- Keep Fable 5.1 effort changes correlated through completed tool-call continuations and consecutive host user records merged onto one wire boundary; log safe refusal metadata and apply the last planned effort on each merged boundary. Retain a bounded, revocable history when compaction overwrites an in-flight request plan. Missing anchors still fail closed rather than treating unprovable marker loss as a valid prefix trim.
- Pin the vendored Claustrum tombstone to the canonical `cortexkit/claustrum` source: update the fixture to the deployed empty-access shape and verify its exact bytes against a commit reachable from canonical `master`. Remove an obsolete "vault path not implemented" refresh error.
- Recover in-flight scoped OAuth rotations on replayable model requests, CacheKeep prewarms, Prime fires, and quota/profile queries: reauthorize after a genuine upstream 401 and retry once only when the same account's record version advances. Report only the final rejected send-time version, reauthorize relay-to-direct fallbacks separately, and classify relay-owned 401s without an Anthropic request ID as transport errors rather than account failures.
- Fix OpenCode main quota polling under scoped custody: resolve the quota account UUID to the `main` route before authorization. This also restores Prime's main-account quota preflight.
- Restore Pi tool-call name mapping on normalized transcripts: the streaming response uses the exact host tool set resolved for its outgoing request, rather than the missing `context.tools` field on Pi ≥0.86.
- Prevent background fallback refresh and quota polling from sending retained local OAuth material when a legacy Claustrum configuration is incomplete.
- Fix TUI sidebar `Tracked` session count flickering between instances: scoped roster notifications now fire only when the discovery view actually changes instead of on every 2s poll, background sidebar refreshes rebuild the cross-process CacheKeep aggregate before writing, and each instance refreshes its aggregate view on a 10s background tick so per-request writes no longer clobber a sibling's count with a stale zero.

## 1.23.0

### Minor Changes

- Support Claude Opus 5.5 (`claude-opus-5-5`) across Core, OpenCode, and Pi:
  - Expose Opus 5.5 model specifications (1,000,000 token context window, 128,000 max output tokens, $4/$20 MTok pricing).
  - Enforce always-on adaptive thinking with summarized display (`thinking: { type: "adaptive", display: "summarized" }`) per Anthropic's Opus 5.5 specification, automatically rewriting disabled thinking or manual token budgets to adaptive summarized to prevent 400 invalid request errors.
  - Expose native adaptive `low`, `medium`, `high`, `xhigh`, and `max` effort variants for Opus 5.5 in OpenCode's provider catalog and Pi.
  - Support Anthropic fast mode (`speed: "fast"` with `fast-mode-2026-02-01` beta header) on Opus 5.5.
  - Provide refusal recovery and server-side safety fallback parity for Opus 5.5, isolating recovery state between Opus 5 and Opus 5.5.
- Add unified interactive `opencode-anthropic-auth setup` wizard (`bunx @cortexkit/opencode-anthropic-auth setup`) for one-step detection and configuration of OpenCode, Pi, and zero-bind Claustrum vault custody.
- Add Claustrum vault custody support to Pi with native ambient authentication, per-dispatch scoped credential authorization, atomic roster reconciliation, and version-fenced 401 reporting.
- Implement zero-bind scoped Claustrum custody across OpenCode and Pi, discovering vaulted Anthropic accounts automatically via `listScoped` under `category:anthropic-native` without manual capability handle minting, manifest files, or process restarts.

- Add the global `/claude-account claustrum|local` custody mode for every OpenCode OAuth account, including main-account tombstone takeover, fail-closed serving, and explicit Pi refusal.
- Add global Claustrum manifest onboarding, startup legacy-handle migration, and verified local re-login recovery.
- Add a crash-resumable OpenCode Claustrum enrollment ceremony for the future scoped-discovery cutover, using producer-owned typed wire decoders, one host-global owner-only token, secret-before-propose persistence, process/file-lock sharing, and explicit pending/terminal status without enabling scoped credential spending yet.
- Add API-key/proxy-only custom headers and model aliases for OpenCode and Pi, preserving versioned proxy base paths while protecting route authentication, protocol headers, and internal correlation state.

### Patch Changes

- Bind sticky-balanced affinity to the user-selected model for OpenCode and Pi, discarding the old assignment and CacheKeep route preference on a real model change while preserving account affinity for transparent Fable/Opus recovery.
- Enroll newly bound Claustrum OAuth accounts into the OpenCode routing pool at startup or live without a restart, after exact credential-ID and provider-account verification; immediately prime quota for sticky-balanced routing, persist only secret-free tombstone rows, preserve disabled accounts, and recover missed manifest watch events with one process-shared metadata poll.
- Remove obsolete root-level build output before workspace builds so stale pre-custody CLI artifacts cannot bypass current account and Claustrum safeguards.
- Give consecutive Desktop fallback notices distinct, pre-registered message IDs before the assistant; defer delivery when safe ordering is unavailable and bound notice tracking across sessions (#230).
- Publish account UUIDs and credential-lineage provenance in the sanitized quota-header feed while fencing stale lease cleanup.
- Make Pi effort history compatible with both host context-entry APIs, preserve ordered structured system-prompt blocks, and keep every cache strategy within Anthropic's four-breakpoint limit.
- Bind persisted main-quota ordering to the account-bound snapshot's embedded `checkedAt` value, preventing a concurrent unbound `mainQuotaCheckedAt` value from making stale state replace a newer in-memory or on-disk observation.
- Harden global Claustrum takeover as a resumable fail-closed transition: repeated commands accept already tombstoned fallbacks, failed partial commits never restore whole-file snapshots over concurrent account edits, local fallback login is refused before OAuth while custody is active, and main-account Prime uses the resident vault credential for quota checks and sends with version-fenced 401 reporting.
- Keep OpenCode's request-scoped Fable 5.1 effort plan available across automatic retries of the same transformed message, and fold effort changes removed by downstream prefix compaction into the retained baseline through a checksum-bound current-boundary anchor. This prevents transient retries and legitimate Magic Context trims from becoming local plan-correlation failures while preserving fail-closed validation for non-prefix loss.
- Match Claude Code's request billing lineage on OAuth OpenCode turns: pin one `cc_prompt_id` UUID to the causal user message across tool loops and retries, carry genuine direct or relay response request IDs as `cc_prev_req`, exclude background turns, and strip request lineage from reusable prewarm bodies before re-signing. Model-family checks also recognize OpenCode's `[1m]` context qualifier.
- Isolate loopback RPC servers and notification drains by project/session, serialize concurrent same-directory server replacement, and make plugin disposal release every per-instance background service without stopping a successor or a shared Prime manager still leased by another project.
- Fence no-reply Desktop fallback notices against newly created user messages before OpenCode publishes its busy status, and coalesce overtaken transition notices to the latest state so rapid turns neither duplicate provider requests nor strand a current notice behind stale text.

## 1.22.0

### Minor Changes

- Add Claude Fable 5.1 and limited-access Mythos 5.1 across the shared model catalogue, OpenCode request/routing/recovery paths, and Pi provider catalogue.
- Preserve OAuth Fable 5.1 prompt-cache prefixes across mid-conversation effort changes in OpenCode and Pi, and expose explicit `account-default`, `error`, or `drop_block` thinking-prefix mismatch behavior in sidecar config.
- Add opt-in OpenCode Claustrum custody for fallback OAuth credentials, with vault-owned refresh, cache-only request-path reads, version-fenced 401 reporting, sidecar failover, and custody status in account UI.

### Patch Changes

- Preserve OpenCode Fable 5.1 effort transitions when host lowering collapses tool-heavy or compacted assistant records, and keep marker correlation stable when later message transforms tag or persist the same user parts.
- Treat DNS lookup failures as transient OAuth refresh failures with a fixed five-minute retry interval—including already-persisted long backoffs—and keep sticky-balanced fallback routes usable while their current access token remains valid.
- Match Claude Code 2.1.258 request identity and final-body `cch` signing, keep the billing suffix stable through in-process session compaction, and apply configured Fable 5.1 thinking-prefix behavior only when replaying signed or redacted thinking in OpenCode or Pi.
- Reject provider-bound Claustrum custody tombstones locally before OAuth refresh without persisting a permanent auth failure, and ensure shutdown closes any replacement transport that finishes connecting after the Claustrum client is closed.
- Redact malformed JSON parser context before account sidecar and request-dump errors reach logs, preventing secrets from being repeated in diagnostic text while retaining path, line, and column metadata.
- Bind persisted OAuth refresh backoffs to the refresh-token fingerprint in OpenCode and Pi. Rotated credentials immediately escape stale `invalid_grant` latches, cross-process clears are fenced against stale writers, Claustrum outage fallback uses the same lineage check, and `/claude-account reset-backoff` explicitly clears main refresh and matching quota backoffs.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for contributing Fable/Mythos 5.1 support, Claude Code identity compatibility, Claustrum fallback custody and tombstone guards, parser-error redaction, and refresh-latch recovery.

## 1.21.0

### Minor Changes

- Keep quota, profile, refresh-backoff, Prime-lineage, and routing state attached to stable Claude account identities across OAuth token rotation, while treating unknown identity or quota as distinct from an absent account.
- Add an opt-in OpenCode host-local feed for sanitized response-header quota observations so another local CortexKit process can consume fresh account state without polling Anthropic's rate-limited usage endpoint.

### Patch Changes

- Coalesce main OAuth refreshes across OpenCode project plugin instances and let sticky 401 recovery adopt a concurrently rotated valid credential instead of refreshing it again.
- Prevent Pi from replaying foreign thinking signatures to Anthropic while preserving visible reasoning as text, and round-trip Anthropic `redacted_thinking` blocks for valid same-model continuation.
- Keep the OpenCode plugin entrypoint limited to the plugin factory so the host cannot invoke internal request-policy helpers as plugins.
- Update OpenTUI Core and Solid together to 0.5.7 and `@tsconfig/bun` to 1.0.11.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for contributing stable account identity and the host-local quota feed.

## 1.20.0

### Minor Changes

- Add opt-in `/claude-prime` scheduling that sends a minimal Haiku 4.5 request shortly after each OAuth account's five-hour quota reset so each window starts immediately.
- Add the OpenCode-only `/claude-start` command for an explicit synthetic one-token turn through the current session's normal model, routing, cache, and request pipeline.
- Capture Anthropic cache diagnostics in versioned `MC-CACHE-DIAG ` debug records and sanitized dump artifacts, preserving provider response IDs across normal requests and CacheKeep prewarms.
- Fix Pi OAuth billing rejection by relocating its documentation paragraph from top-level `system[]` to a cached block before the first user's text, with a safe whole-prompt fallback for unknown future Pi prompt layouts, and expose Claude Opus 5 in Pi's provider catalog.

### Patch Changes

- Deliver OpenCode Desktop recovery notices without triggering an extra billed provider turn on OpenCode 1.18 and newer, including holding the switch notice until the first successful Opus recovery response and revalidating the idle delivery lease after asynchronous status and message-history reads so a racing prompt cannot adopt the notice as its retry parent.
- Retry failed CacheKeep prewarms while the last confirmed cache can still be alive, and serialize overlapping manager ticks to avoid duplicate requests.
- Preserve fresh scoped-only fallback quota snapshots, permanent refresh-error classification across lock contention, and explicit re-login guidance for unusable fallback accounts.
- Finalize response-artifact writes before transformed streams complete, recover the first same-session request byte-diff baseline from disk after a restart, sweep stale partial dump files even below the size cap, and evict complete request artifact groups when enforcing that cap.
- Update OpenCode, OpenTUI, Pi SDK, Miniflare, Biome, TypeScript, and CI dependencies, including OpenCode 1.18 and OpenTUI 0.5 compatibility fixes.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for contributing quota priming, cache diagnostics, and explicit lane starts.

Thanks to [@unspecd-dev](https://github.com/unspecd-dev) for diagnosing and contributing the Pi request-shape and Opus 5 changes.

## 1.19.1

### Patch Changes

- Keep deterministic Opus 4.8 recovery armed as a backstop when Anthropic's server-side safety policy still returns a refusal, while stripping the server-fallback opt-in from source-model prewarms.
- Preserve completed tool calls when a served fallback later refuses, continuing with the existing tool result instead of replaying potentially non-idempotent tools.
- Return an explicit authentication or quota response when sticky-balanced routing has no eligible account in OpenCode or Pi instead of falling through to an excluded main account.
- Clear a permanent, token-bound `invalid_grant` state immediately after the main OpenCode account is re-authenticated, while retaining shared transient and rate-limit backoffs.
- Keep TUI preferences live updates working when Bun cannot create a directory watcher (for example, `EBADF`) by running the polling fallback independently, and capture the baseline before returning so an immediate first update cannot be absorbed.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the server-fallback recovery contribution.

## 1.19.0

### Minor Changes

- Default eligible OpenCode Fable 5 and Opus 5 OAuth requests to Anthropic's server-side safety fallback, preserve fallback conversation boundaries across stored history, and report active/restored model transitions in the TUI sidebar and OpenCode Desktop.
- Keep the previous deterministic 10-response Opus 4.8 recovery available through `OPENCODE_ANTHROPIC_AUTH_FALLBACK_MODE=legacy`, including source-model cache prewarming and standby cache bridges.

### Patch Changes

- Reconcile Desktop fallback notices against live OpenCode session status when a delayed cache warm completes after the normal completion/idle events.
- Strip trailing whitespace-only text blocks after the latest assistant tool call before Anthropic replay, preventing valid tool-result continuations from being rejected as unsupported assistant prefills.

## 1.18.0

### Minor Changes

- Add Claude Opus 5 request shaping to OpenCode and Pi's converter, including summarized adaptive thinking, effort-based reasoning, explicit disabled-thinking handling, and OpenCode fast mode.
- Extend OpenCode content-filter recovery to Opus 5: temporarily downgrade refused requests to Opus 4.8 for 10 successful responses while preserving the selected model, prewarming the original Opus 5 cache, and reporting model-specific recovery transitions.

### Patch Changes

- Publish native OpenCode Opus 5 `low`, `medium`, `high`, `xhigh`, and `max` effort variants instead of inherited manual-thinking budgets.
- Isolate Fable 5 and Opus 5 recovery state, cache warm chains, OAuth account binding, and standby anchors by session and source-model family.
- Treat Darwin/Bun `EINVAL` during a contended eviction-marker create as a lost lock race, preventing high-contention refresh-lock failures.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the Opus 5 contribution.

## 1.17.0

### Minor Changes

- Refresh OAuth 5h and 7d quota from genuine `anthropic-ratelimit-unified-*` response headers across direct, HTTP relay, and WebSocket relay transports while preserving poll-owned model-scoped quota data.
- Show account plan/tier metadata, the binding quota window, extra-usage credit status, and Anthropic fallback hints in expanded OpenCode quota and account surfaces.

### Patch Changes

- Prevent startup, quota-refresh, metadata, and command writes from overwriting another process's active sidebar route by preserving routing-authoritative fields behind cross-process locked and fenced state writes.
- Token-fence asynchronous account-profile persistence so delayed profile fetches or clears cannot restore stale credentials or remove a newer profile.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the quota surfaces, relay harvesting, and sidebar-state contributions.

## 1.16.0

### Minor Changes

- Add `sticky-balanced` routing for OpenCode and Pi, assigning cold sessions by current quota headroom while preserving account affinity across processes, restarts, transient failures, short reset holds, model-scoped limits, and Fable recovery.
- Add `/claude-cachekeep always` and aggregate live tracked-session status across OpenCode project plugin instances and Pi processes without sharing request bodies, credentials, or headers.

### Patch Changes

- Prevent concurrent fallback-account additions and configuration saves from dropping accounts by serializing cross-process writes, merging current disk state, and using explicit removal semantics.
- Preserve fresh empty model-scoped quota snapshots and evaluate scoped quota freshness independently during sticky routing.
- Bound request-dump storage to 512 MB by default and harden end-to-end process and temporary-directory cleanup.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the dump-storage and end-to-end cleanup contribution.

## 1.15.1

### Patch Changes

- Show Fable recovery transition notices immediately during active multi-step OpenCode Desktop runs while preserving the selected session model and preventing additional provider turns.
- Restore live OpenCode TUI sidebar updates on current OpenTUI hosts by shipping a precompiled reactive Solid tree, with packed-package smoke coverage in CI and release gates.

Thanks to [@tomolom](https://github.com/tomolom) for reporting the TUI packaging issue.

## 1.15.0

### Minor Changes

- Add automatic OpenCode recovery for Fable content-filter refusals: transparently route the session through Opus 4.8 for a 10-response recovery window, prewarm Fable after each successful Opus response, and return to Fable without changing the selected session model.
- Preserve both model caches during recovery by warming Fable with the OAuth account that served the refused request and retaining an Opus standby cache bridge when healthy Fable turns move the previous Opus boundary outside Anthropic's 20-block lookback.
- Show session-specific recovery status in the OpenCode TUI sidebar and send safe transition notices in OpenCode Desktop without spending quota or creating an extra provider response.

## 1.14.0

### Minor Changes

- Expose Claude Sonnet 5 in the Pi Anthropic provider catalog, completing its existing adaptive-thinking request support.

### Patch Changes

- Preserve empty model-scoped quota arrays through account-state loading, runtime-state merges, and sidebar normalization so a fresh quota response can clear a previously stored scoped window.
- Omit unavailable 5h/7d placeholders from collapsed quota summaries when only a scoped model window is present.
- Update OpenTUI Solid, OpenCode SDK, Biome, and generated project documentation.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the scoped-quota persistence fixes and [@nodnarbnitram](https://github.com/nodnarbnitram) for the Pi Sonnet 5 catalog contribution.

## 1.13.0

### Minor Changes

- Add model-scoped OAuth quota support for Anthropic weekly scoped limits such as Fable, including sidebar/quota-summary display, model-aware OAuth fallback routing, and Pi parity. Fable scoped exhaustion can route Fable requests to an OAuth fallback while other models continue using the main account.
- Add per-model scoped killswitch thresholds so matching scoped quota windows can hard-block an account without poisoning routing for other models.

### Patch Changes

- Fix same-label fallback OAuth re-login state merging so fresh credentials clear stale reauth/quota errors and invalidate old quota cache entries.
- Keep CacheKeep tracking on OAuth fallback routes and prewarm with the same OAuth account that served the cached request.
- Shorten the Fable scoped quota sidebar label to `Fa` and preserve scoped killswitch thresholds in the OpenCode TUI edit modal.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the scoped killswitch contribution.

## 1.12.2

### Patch Changes

- Update OpenCode, Pi, Biome, and Miniflare dependencies.

## 1.12.1

### Patch Changes

- Request visible summarized adaptive thinking for Claude Sonnet 5 in OpenCode and Pi, while preserving explicit disabled-thinking requests on OpenCode's raw Anthropic body path.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the Sonnet 5 adaptive-thinking fix.

## 1.12.0

### Minor Changes

- Handle Anthropic auth slash commands with an Effect-compatible `204 No Content` response shape, matching OpenCode's current command-interception path while keeping the legacy sentinel fallback for older hosts.

## 1.11.0

### Minor Changes

- Add interactive account-management and logging flows for OpenCode and Pi, including fallback account list/enable/disable/reorder/remove actions, API-key route setup, OAuth fallback login helpers, and persisted log-level settings.
- Add shared leveled redacting rotating logging, CacheKeep per-warm cost logging, and an opt-in CacheKeep subagent toggle.

### Patch Changes

- Harden account storage and refresh coordination with serialized account-store updates, stale-lock re-election fixes, safer atomic writes, malformed sidebar-state guards, RPC multi-session isolation, and runtime-state loading when the editable config file is absent.
- Improve account cleanup and re-login UX by clearing removed fallback runtime state, showing dead fallback accounts that need re-login, and preserving clearer OAuth account labels.
- Treat Claude quota endpoint `403` responses as account/org-policy auth failures without arming quota backoff or OAuth refresh backoff.
- Update OpenCode, OpenTUI, Pi, Miniflare, Biome, GitHub Actions, and related development dependencies.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the account/logging parity work and account-management fixes, [@jonmast](https://github.com/jonmast) for the runtime-state load fix, and [@eddieparc](https://github.com/eddieparc) for reporting and proposing the quota `403` backoff boundary fix.

## 1.10.3

### Patch Changes

- Keep OpenCode `fallback-first` routing on usable fallback accounts when another process is already refreshing fallback quota, preventing a broken primary OAuth refresh backoff from aborting requests while fallback quota is still passing.
- Keep the OpenCode TUI preferences watcher stable even when unrelated tests or integrations temporarily override global timers.
- Update Biome to 2.5.0.

## 1.10.2

### Patch Changes

- Fix OpenCode `ReadableStream is locked` failures after detecting Anthropic streaming rate-limit errors when no fallback route can serve the request, returning a replayable inspected response instead of reusing the consumed stream.

## 1.10.1

### Patch Changes

- Stabilize `/claude-cache hybrid` system cache anchors when OpenCode leaves plugin-added system instructions split across multiple blocks, preserving the canonical merged tail before placing the Anthropic cache breakpoint.

## 1.10.0

### Minor Changes

- Add interactive OpenCode TUI command dialogs for Anthropic auth commands, backed by a localhost-only authenticated RPC bridge so sidebar actions can configure routing, cache, quota, relay, and related settings without text-only command replies.

### Patch Changes

- Mark transient Anthropic SSE server errors inside HTTP 200 streams as retryable connection-reset-style failures so OpenCode can use its normal auto-retry flow instead of surfacing them as non-retryable unknown errors.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the interactive TUI command modal contribution.

## 1.9.4

### Patch Changes

- Align Claude OAuth request fingerprints with captured Claude Code 2.1.177 interactive CLI traffic, including the CLI identity string, user agent, billing `cc_entrypoint=cli`, and beta header ordering.
- Remove unavailable `context-1m` and `effort` betas from Claude Code OAuth requests, add the captured thinking token count beta, and keep redacted thinking disabled by design.
- Match captured OAuth login/refresh details more closely with the updated axios-style user agent, accept header, refresh scope, and Claude Max authorize URL.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the Claude Code MITM capture and fingerprint alignment.

## 1.9.3

### Patch Changes

- Keep OpenCode sidebar quota display stable during concurrent quota refreshes by re-seeding from the latest runtime state and avoiding stale quota writes from older plugin instances.
- Dump direct Anthropic requests when `/claude-dump on` is enabled, including redacted request metadata for OpenCode and Pi direct/API paths. Relay requests continue to include relay metadata.
- Harden Pi SSE reader cleanup so preflight parsing cannot cancel the response stream on early abandon.
- Strip OpenAI encrypted reasoning payloads, including Pi JSON-stringified `encrypted_content` payloads, before converting history to Anthropic `thinking` blocks.
- Repair Pi replay after interrupted tool calls by dropping incomplete aborted assistant `tool_use` turns and orphan tool results before sending Anthropic history.
- Add configurable OpenCode TUI preferences via `tui-preferences.jsonc`, persisted sidebar collapse state, shared `forceToTop` ordering helpers, and quota pacing/runout projections in the sidebar.
- Update OpenCode, Pi, OpenTUI, Miniflare, and related development dependencies.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the TUI preferences and quota pacing contributions.

## 1.9.2

### Patch Changes

- Fix `/claude-cache hybrid` anchors for Magic Context requests where stable project context and session history are merged into `messages[0]`, preserving cache breakpoints on the first two prefix blocks instead of the volatile tail.

## 1.9.1

### Patch Changes

- Request summarized adaptive thinking for Claude Fable 5 and Mythos 5 so agents can display readable reasoning summaries instead of blank signed-thinking blocks.
- Add opt-in structural SSE diagnostics under `OPENCODE_ANTHROPIC_AUTH_PERF=1`, counting Anthropic event, block, and delta types without logging response text or tool input content.

## 1.9.0

### Minor Changes

- Add an OpenCode `costZeroing.enabled` opt-out so advanced users can show Anthropic model pricing for OAuth sessions instead of the default zero-cost subscription/quota display.

### Patch Changes

- Fix synthetic Claude Fable 5 and Mythos 5 OpenCode catalog entries so `model.api.id` matches the selected model, ensuring the wire request sends Fable/Mythos rather than the cloned Opus fallback model.
- Coalesce WebSocket relay upstream SSE chunks before binary WebSocket sends, reducing tiny frame fragmentation while preserving response bytes exactly.
- Memoize repeated system-prompt sanitation work with a bounded byte-aware cache.

## 1.8.0

### Minor Changes

- Add Claude Fable 5 and limited-access Claude Mythos 5 support across shared model metadata, OpenCode's Anthropic provider catalog, Pi's provider catalog, and the cache-usage analyzer.
- Add API-key fallback routes for Anthropic-compatible providers such as Kie, with route secrets stored in runtime state and API-key spending gated behind fresh, token-bound confirmation that main OAuth quota is exhausted.
- Split editable sidecar config from volatile auth runtime state so background refresh, quota, and routing writers cannot overwrite user configuration such as quota intervals or relay settings.

### Patch Changes

- Normalize Fable/Mythos OpenCode requests by removing top-level adaptive `thinking` and preserving `output_config.effort`, matching Anthropic's migration guidance.
- Show both 5-hour and 7-day quota windows in the collapsed OpenCode sidebar active-account summary.
- Display Anthropic OAuth models as zero-cost in OpenCode through the provider model hook while preserving token accounting and API-key model pricing.
- Bound relay/cachekeep/identity in-memory caches, propagate relay abort signals, improve Pi stream cancellation, and document intentional relay tradeoffs in `AUDITOR.md`.
- Add opt-in performance instrumentation for Anthropic request rewriting, relay payloads, and downstream stream consumption under `OPENCODE_ANTHROPIC_AUTH_PERF=1`.

## 1.7.0

### Minor Changes

- Improve `/claude-cache hybrid` for Magic Context sessions whose stable `m[0]` and volatile `m[1]` history blocks are merged into one Anthropic user message: hybrid mode now anchors both the first and last cacheable block of `messages[0]` so stable leading history can remain cached when the trailing delta changes.
- Include a sanitized session/affinity segment in `/claude-dump` artifact filenames so dumps from different sessions are easier to find.

### Patch Changes

- Refresh current-token main quota in the OpenCode sidebar without blocking `fallback-first` routing, avoiding a stale `checking…` display after main token rotation.
- Keep custom/future Claude billing version suffixes stable across date boundaries so the billing header does not rotate at midnight and unexpectedly bust prompt-cache prefixes.

## 1.6.1

### Patch Changes

- Mark WebSocket relay stream-close failures as retryable connection resets so OpenCode can use its normal retry UI instead of treating mid-stream relay disconnects as terminal unknown errors.

## 1.6.0

### Minor Changes

- Add `/claude-killswitch` for OpenCode, allowing requests to be hard-blocked or rerouted when main or fallback Claude quota drops below configured per-account thresholds.
- Add a collapsible OpenCode quota sidebar view and opt-in quota refresh toasts controlled by `quota.showToasts`.

### Patch Changes

- Improve WebSocket relay recovery when a socket closes after upstream `response_start` but before any stream bytes reach OpenCode, and add clearer close diagnostics for mid-stream failures.
- Harden Pi Anthropic message conversion for tool-result and content-shape edge cases.
- Fix OpenCode sidebar quota refreshes so async quota updates do not clobber the active account or show stale fallback quota state.
- Update OpenCode SDK/plugin, OpenTUI, and relay test dependencies.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the killswitch, quota toast, sidebar, and Pi conversion contributions.

## 1.5.0

### Minor Changes

- Add an OpenCode TUI sidebar for Claude quota, active route, relay transport, and cache status.
- Add a shared quota manager with persisted quota caching, quota API backoff, token-bound fallback quota state, and request-count-based quota refreshes.

### Patch Changes

- Strip trailing assistant messages from Anthropic request bodies to avoid Claude OAuth prefill `400` errors when a conversation does not end with a user message.
- Avoid placing `cache_control` on message objects in hybrid cache mode when the selected message has no cacheable content block.
- Invalidate fallback quota cache and quota backoff when a same-label fallback account is re-logged with a new token.
- Fix OpenCode TUI package loading by exporting the source TUI entrypoint and including required sidebar state files in the package.
- Fix TUI sidebar state so it uses token-bound quota reads and reflects the actual active route.
- Canonicalize dropped AFT tool namespaces in Anthropic responses, so `safety`/`mcp_Safety` and other known AFT suffixes are mapped back to `aft_*` tool names.
- Reload relay config from the sidecar on each request so long-running OpenCode processes stop using stale HTTP/WebSocket settings.
- Reduce fallback OAuth refresh backoff log noise and improve WebSocket relay fallback diagnostics.
- Fix root `bun test` and CI workflow test commands.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the quota manager and TUI sidebar contributions.

## 1.4.1

### Patch Changes

- Clarify the `<use_parallel_tool_calls>` guidance so agents parallelize only independent tool calls and never invent placeholder task IDs or other values for calls that depend on earlier tool results.

## 1.4.0

### Minor Changes

- Add Claude Opus 4.8 support across fast mode, the Pi model catalog, documentation, and cache-usage price estimates.
- Improve `/claude-cache hybrid` anchor placement for long tool-heavy sessions by moving the rolling anchor to the latest user/tool-result boundary and adding a bridge anchor when Anthropic's 20-block cache lookback would otherwise miss the prior tail anchor.
- Add Anthropic's `<use_parallel_tool_calls>` system prompt guidance for OpenCode Anthropic chat sessions only, encouraging independent read-only tool calls to be issued in parallel without modifying non-Anthropic model prompts.

### Patch Changes

- Renew main and fallback OAuth refresh file locks while a refresh is in flight, preventing another OpenCode process from reusing a rotating refresh token if Anthropic's OAuth endpoint is slow to respond.
- Sign only the controlled billing-header CCH placeholder so historical `cch=...;` text in prior messages cannot receive the per-request signature and break prompt-cache stability.
- Update development and integration dependencies, including OpenCode/Pi SDK packages, Biome, Miniflare, and release workflow pins.

## 1.3.0

### Minor Changes

- Add `/claude-routing` with persisted `routing.mode` so OpenCode and Pi can switch between the default `main-first` routing and `fallback-first` routing without restarting.
- In `fallback-first` mode, usable sidecar fallback accounts are tried before the main account; if no fallback succeeds, the request falls back to the main account.

## 1.2.5

### Patch Changes

- Reuse cached fallback-account quota snapshots when transient quota probes are rate limited, so an account with known remaining quota can still be tried instead of falling back to an exhausted main account.
- Reuse fresh fallback-account quota snapshots during explicit quota checks and clear stale quota errors so transient quota-probe `429`s do not hide otherwise usable fallback account state.

## 1.2.4

### Patch Changes

- Serialize fallback-account OAuth refreshes across OpenCode processes so concurrent refresh attempts cannot reuse and invalidate a rotating refresh token.

## 1.2.3

### Patch Changes

- Align Claude OAuth token refresh with the live-tested PR #40 request shape: `https://platform.claude.com/v1/oauth/token`, JSON payloads, and an `axios/1.13.6` User-Agent.
- Honor OAuth `Retry-After` responses and skip request-path refresh attempts while main-account backoff is active, reducing repeated refresh failures during Anthropic rate limits.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the OAuth refresh fixes in this release.

## 1.2.2

### Patch Changes

- Add jitter to OpenCode and fallback-account background OAuth refresh timers so concurrent OpenCode processes do not all refresh at the same due timestamp.
- Harden the cross-process main OAuth refresh lock so a process cannot steal a lock while another process is still initializing it, preventing duplicate refresh requests that can consume a rotated refresh token and leave the loser with `invalid_grant`.
- When a main OAuth refresh is already in progress, wait briefly and re-read OpenCode auth so followers can join the successful token rotation instead of failing immediately.

## 1.2.1

### Patch Changes

- Refresh Claude OAuth tokens through `https://api.anthropic.com/v1/oauth/token`, matching the live-smoke-tested CLIProxyAPI JSON refresh path, after `platform.claude.com` repeatedly returned OAuth `429` during proactive refresh.

## 1.2.0

### Minor Changes

- Bundle the OpenCode plugin runtime with Bun so published installs no longer depend on workspace-local source layout.
- Move Pi integration dependencies and imports from the old `@mariozechner/*` namespace to `@earendil-works/*`, including `@earendil-works/pi-tui`.

### Patch Changes

- Retry transient Claude OAuth refresh failures in the shared helper while keeping the OpenCode main-account refresh path single-sourced through its existing retry, backoff, and cross-process lock.
- Harden Pi message conversion for empty base64 images, error `tool_result` parts, and tool IDs.
- Reduce redundant account-storage reads in fallback routing and quota selection paths.
- Harden relay optimistic-stream error handling and Worker request handling, including deferred KV state writes and a health response.
- Update development dependencies and release workflow actions; release CI now also runs the OpenCode e2e harness before publishing.

Thanks to [@iceteaSA](https://github.com/iceteaSA) for the batch of Pi, fallback, relay, and packaging improvements that went into this release.

## 1.1.3

### Patch Changes

- Refresh Claude OAuth tokens earlier by treating `refresh.refreshBeforeExpiryMinutes` as a minimum 4-hour window, preventing transient OAuth `429` backoff from pushing retries past token expiry.
- Serialize main OpenCode OAuth refresh across concurrently running OpenCode processes with an atomic filesystem lock, avoiding multi-session refresh races against Anthropic's OAuth endpoint.

## 1.1.2

### Patch Changes

- Added `/claude-cachekeep` for hybrid Claude cache mode. It keeps in-memory clones of recently used rewritten requests and sends prewarm-safe `max_tokens: 0` calls during the configured local time window.
- Fixed OAuth refresh backoff after re-login by resetting retry severity when the refresh token rotates.
- Reduced hidden slash-command reply overhead by bounding OpenCode prompt-context lookup to the most recent 100 messages instead of hydrating the full session.

## 1.0.0

### Major Changes

- Initial CortexKit release under `@cortexkit/opencode-anthropic-auth`, including multi-account fallback, quota-aware routing, Claude cache controls, Anthropic fast mode toggling, final-body billing signing, and the optional user-owned Cloudflare relay.

## 1.7.4

### Patch Changes

- [#96](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/96) [`d3d4823`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/d3d4823c93e88cd0db125865bedf6d3049bf1134) Thanks [@eliasstepanik](https://github.com/eliasstepanik)! - Re-read auth before token refresh to avoid using a stale refresh token snapshot when token rotation occurs between requests.

## 1.7.3

### Patch Changes

- [#110](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/110) [`2352c87`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/2352c875bdbbb740b9faecd0345c2af88b993e58) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Downgrade bun to 1.3.11 to work around a macOS code-signing issue in 1.3.12 that prevents dev-mode testing.

## 1.7.2

### Patch Changes

- [#106](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/106) [`31b3b99`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/31b3b991be07dbc27734bc8326e3d8fe0d3626ac) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Bump bun to 1.3.12, ensure we use mise in CI, and lock engines for dev

## 1.7.1

### Patch Changes

- [#94](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/94) [`522c18d`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/522c18d7193d2a99d28e2664b0ba2b10faf80a4c) Thanks [@colus001](https://github.com/colus001)! - Fix `Cannot find module '.../dist/auth'` error when opencode loads the plugin as strict ESM.

## 1.7.0

### Minor Changes

- [#91](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/91) [`550c408`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/550c408e22f29ee83fe9c707318e8759510ff0eb) Thanks [@bogdan-manole](https://github.com/bogdan-manole)! - fixing the StructuredOutput issue introduced in v1.5.1

## 1.6.1

### Patch Changes

- [#88](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/88) [`a90185a`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/a90185afc77f8200d3a2187b244610eef7375371) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Remove system block to user message relocation, remove experimental FF, and align system blocks to match Anthropic

- [#87](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/87) [`e3e1be4`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/e3e1be4aace9d34bda53a99d43b9c72afbf6d6a4) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Remove OpenCode identity more accurately

## 1.6.0

### Minor Changes

- [#81](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/81) [`0906d28`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/0906d288b85511abcba358ccdec04ae2929792ae) Thanks [@INONONO66](https://github.com/INONONO66)! - PascalCase tool names after mcp\_ prefix to match Claude Code convention

## 1.5.1

### Patch Changes

- [#76](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/76) [`d92609c`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/d92609c2c8168f9b80616f0269381126a02fe7c8) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Add in `EXPERIMENTAL_KEEP_SYSTEM_PROMPT` which allows users to
  keep the sanitized prompt as a system prompt, instead of changing
  it to a user propmt.

## 1.5.0

### Minor Changes

- [#74](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/74) [`53b62bb`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/53b62bb1fc18fff29fccbfa0ef190d5082cc247d) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Add in Claude billing header with content consistency hashing from decompiled binary

## 1.4.1

### Patch Changes

- [#70](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/70) [`91601b8`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/91601b81616b5013517d316c82beb5c3d6303022) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump @opencode-ai/plugin from 1.3.13 to 1.4.3

- [#71](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/71) [`ce3f9fc`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/ce3f9fc0f96c943c5ec3b906e4285bedababae2e) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump lefthook from 2.1.4 to 2.1.5

- [#69](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/69) [`2d9b5bc`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/2d9b5bce197464504c2957b7943344291e559f4b) Thanks [@dependabot](https://github.com/apps/dependabot)! - chore(deps-dev): bump @biomejs/biome from 2.4.10 to 2.4.11

## 1.4.0

### Minor Changes

- [#63](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/63) [`69f4754`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/69f4754b7b59ed6632e5d0db30f92ccc3d3beb39) Thanks [@eXamadeus](https://github.com/eXamadeus)! - To bypass Anthropic's scans of the system prompts, move all but the identity marker into a user message

### Patch Changes

- [#61](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/61) [`8dca525`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/8dca5253cedbce8bc1d1283368370044ff933321) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Minor change to identity anchor

## 1.3.0

### Minor Changes

- [#59](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/59) [`d520d0c`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/d520d0ceb27bcab25c36a85925b71212d2721f24) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Minimize prompt sanitization reach with anchor-based paragraph removal, preserving behavioral guidance that was previously stripped.

## 1.2.0

### Minor Changes

- [#52](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/52) [`19ea91a`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/19ea91abdfa04506fccf6c24cce1dabccb82f98a) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Add system prompt sanitization for Max subscription compatibility. Moves system prompt handling from the plugin hook into the request body layer, surgically removing the OpenCode identity section and prepending Claude Code identity. Preserves user-configured instructions from config.json.

## 1.1.2

### Patch Changes

- [#49](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/49) [`3ad9267`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/3ad92670bcc77adb45eab51efeab7ffcc7537822) Thanks [@PaoloC68](https://github.com/PaoloC68)! - Surface token refresh error body for easier diagnosis; add prepare script for github installs

## 1.1.1

### Patch Changes

- [#47](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/47) [`c0fbbcf`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/c0fbbcf6cdcf6c2879604e0b8e609cbdf8fddead) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Minor bump to update README in npm with security suggestion

## 1.1.0

### Minor Changes

- [#42](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/42) [`feec332`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/feec3328afd0c9fcc5b708f5d2b11337e6844242) Thanks [@Thesam1798](https://github.com/Thesam1798)! - feat: support ANTHROPIC_BASE_URL env var for custom API endpoint

## 1.0.4

### Patch Changes

- [#39](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/39) [`32240f1`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/32240f1e82e2ec711e9699a4efecb754e192c3af) Thanks [@Thesam1798](https://github.com/Thesam1798)! - ci: harden workflows for fork safety and concurrency

- [#41](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/41) [`386e716`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/386e71681d00c858e0d0fe958a06f3ee3fab10e3) Thanks [@Thesam1798](https://github.com/Thesam1798)! - fix: deduplicate concurrent OAuth token refreshes

## 1.0.3

### Patch Changes

- [#37](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/37) [`97729bc`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/97729bc8140f9931512958bda2de6950a4ce4636) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Update copyright year in LICENSE file

## 1.0.2

### Patch Changes

- [#31](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/31) [`2ff263f`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/2ff263f9d8c43ed009582697a45f4dfbf6de4e0b) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Add in changesets for changeset management and fix type checking

- [#33](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/33) [`4523f1b`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/4523f1beba4f6c2669a04e67a47be8d365d0d30f) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Make sure changeset PRs are run by bot user for CI to trigger

- [#34](https://github.com/ex-machina-co/opencode-anthropic-auth/pull/34) [`9c7a9e2`](https://github.com/ex-machina-co/opencode-anthropic-auth/commit/9c7a9e217a0c6be0f419bf129dad48c033120da5) Thanks [@eXamadeus](https://github.com/eXamadeus)! - Ensure CI is triggered per release
