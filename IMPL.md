# Implementation Progress

Tracks build status against [PLAN.md](PLAN.md). Updated 2026-12-26.

## Environment prerequisites (verified)
- [x] Network profile set to **Private** (policy ignores local firewall rules on Public).
- [x] Inbound allow rule `my-copilot-remote`, TCP 3000-3020, profile Any.
- [x] Phone (192.168.0.137) reached a test server on `192.168.0.100:3000`.
- Tooling: VS Code 1.151.0, Node 24.22.3, npm 11.21.0.

### Network and firewall scripts (Windows PowerShell)

Why both steps are needed: Windows Firewall blocks inbound connections by default on every profile, and on this corporate PC group policy sets `AllowLocalFirewallRules = False` for the **Public** profile, so a locally created allow rule is ignored while the network is classed Public. The network must be Private for the rule to apply.

The ports are the extension's range: the first free port from 3000 up to 3020, one per VS Code window (`myCopilotRemote.port` changes the start).

Check the current state (no elevation needed):

```powershell
# Which profile is the LAN adapter on? (look at InterfaceAlias and NetworkCategory)
Get-NetConnectionProfile | Select-Object Name, InterfaceAlias, NetworkCategory, IPv4Connectivity

# Effective policy per profile; Public showed AllowLocalFirewallRules = False here
Get-NetFirewallProfile -PolicyStore ActiveStore |
  Select-Object Name, Enabled, DefaultInboundAction, AllowLocalFirewallRules

# Is the rule present, and is it enforced? (EnforcementStatus NotApplicable on Public means policy ignores it)
Get-NetFirewallRule -DisplayName "my-copilot-remote" |
  Select-Object DisplayName, Enabled, Direction, Action, Profile, PrimaryStatus, EnforcementStatus
Get-NetFirewallRule -DisplayName "my-copilot-remote" | Get-NetFirewallPortFilter | Select-Object Protocol, LocalPort

# Which address does the phone need? (physical adapter, private range)
Get-NetIPConfiguration | Where-Object IPv4DefaultGateway |
  Select-Object InterfaceAlias, @{n='IPv4';e={$_.IPv4Address.IPAddress}}, @{n='Gateway';e={$_.IPv4DefaultGateway.NextHop}}
```

Apply (**elevated** PowerShell; the account used for development is not an administrator, so these were run by the user). The adapter name is derived, not typed; use whichever source suits:

```powershell
# Option A: from the PC's LAN IPv4 address (here 192.168.0.100, the address in the pairing URL)
$alias = (Get-NetIPAddress -AddressFamily IPv4 -IPAddress "192.168.0.100" -ErrorAction Stop).InterfaceAlias

# Option B: from the default route, when the IP is not known (lowest combined metric wins)
$route = Get-NetRoute -DestinationPrefix "0.0.0.0/0" |
  Sort-Object { $_.RouteMetric + (Get-NetIPInterface -InterfaceIndex $_.InterfaceIndex -AddressFamily IPv4).InterfaceMetric } |
  Select-Object -First 1
$alias = (Get-NetAdapter -InterfaceIndex $route.InterfaceIndex).Name

$alias   # "Ethernet 3" on this machine; both options agree

# 1. Classify that network as Private
Set-NetConnectionProfile -InterfaceAlias $alias -NetworkCategory Private

# 2. Allow inbound TCP 3000-3020 on all profiles
New-NetFirewallRule -DisplayName "my-copilot-remote" -Direction Inbound -Protocol TCP `
  -LocalPort 3000-3020 -Action Allow -Profile Any
```

Verify from the phone (same Wi-Fi, mobile data and VPN off). This starts a throwaway server on port 3000 and logs each request; stop it with Ctrl+C:

```powershell
node -e "require('http').createServer((q,s)=>{console.log('request from '+q.socket.remoteAddress);s.end('LAN test OK\n')}).listen(3000,'0.0.0.0',()=>console.log('listening on 3000'))"
# On the phone open http://<PC IPv4>:3000  (here http://192.168.0.100:3000)
```

Roll back (elevated; set `$alias` first as above):

```powershell
Remove-NetFirewallRule -DisplayName "my-copilot-remote"
Set-NetConnectionProfile -InterfaceAlias $alias -NetworkCategory Public
```

Troubleshooting seen on this machine:
- Phone times out and the throwaway server logs nothing: the network is still Public (rule ignored) or the rule is missing. Run the checks above.
- It worked once and later stops: corporate policy or a reconnect reclassified the network as Public. Re-run step 1. The extension sidebar warns when the active profile is Public.
- Rule shows `EnforcementStatus: NotApplicable` right after creation on a Public network; it becomes effective once the profile is Private.
- Only inbound LAN traffic is affected. Outbound push notifications (to Google, Apple, Mozilla or Microsoft) need no firewall change but must not be blocked or TLS-inspected by the corporate proxy.

## Milestone 1: skeleton (complete; phone connected and verified 2026-12-26)

| Item | Status |
|---|---|
| Root files: `package.json`, `tsconfig.json`, `esbuild.mjs`, `vitest.config.ts`, `.vscodeignore`, `.gitignore` | done |
| Branding assets from the original VSIX (`assets/`, `pwa/public/`) | done |
| `src/server/protocol.ts` (shared types + validated `parsePhoneMessage`) | done |
| `src/server/auth.ts` (token, constant-time compare, failure limiter) | done |
| `src/net/lan.ts`, `src/net/winProfile.ts` (LAN IP picker, Public-profile warning) | done |
| `src/net/cert.ts` (local CA 10y + leaf 1y via node-forge, auto-renew on IP change/expiry) | done |
| `src/server/httpServer.ts` (HTTPS static PWA, `/ca.crt`, `/ws` upgrade with token + Origin check, port scan 3000-3020, safe path resolution, CSP) | done |
| `src/server/wsHub.ts` (clients, history 200 with tool-call upsert, stream helpers with replay of the active stream, heartbeat 5s; no offline queue because history replay already covers it) | done |
| `src/ui/qrView.ts` (sidebar: status, QR, CA URL steps, copy/restart/rotate, log) | done |
| `src/extension.ts` (activate, commands, token rotation, wiring; phone messages are echoed as a placeholder) | done |
| `pwa/` Vite + React app (token from `?t=`, reconnect on visibility/online, reducer, chat UI, mode selector, confirm buttons) | done |
| `npm install` (root + pwa) | done |
| Typecheck + build (`npm run build`) | passing |
| Tests (vitest): 19 passing, including a real TLS + WebSocket handshake verified against the generated CA, bad-token 401, cross-origin 403 | passing |
| VSIX packaged (`my-copilot-remote.vsix`, 13 files, ~223 KB) and installed as `ducklingasa.my-copilot-remote@0.1.0` | done |
| Phone smoke test over HTTPS (install CA, scan QR, connect) | done (user confirmed phone connected) |

## Notes and fixes during implementation
- `@types/vscode` latest is 1.150.0, so the dev dependency is `^1.150.0` while the engine stays `^1.151.0`.
- `useReducer` required a wrapper because the reducer has an optional `now` argument.
- Source maps are only emitted in `--watch` mode (vsce kept including `.map` files despite `.vscodeignore`).
- `npm audit --omit=dev`: 0 vulnerabilities. The dev tool tree reports 15 (vsce/vitest chain), not shipped.
- Install scripts for esbuild and `@vscode/vsce-sign` are not approved by npm; builds work without them.

## Smoke test steps (user)
1. Reload the VS Code window (Developer: Reload Window) and open the "My Copilot Remote" activity bar view.
2. On the phone (same Wi-Fi, VPN off) open the certificate URL shown in the sidebar and install the CA:
   - Android: Settings > Security > Encryption & credentials > Install a certificate > CA certificate.
   - iOS: install the downloaded profile, then Settings > General > About > Certificate Trust Settings > enable.
3. Scan the QR code. The status pill should turn green ("Phone connected") and a sent message should echo back.

## Milestone 2: Copilot read path (complete; live check on phone confirmed by user)

Format findings from the real session file on this machine (VS Code 1.151, `chatSessions/<id>.jsonl`), which corrected the plan:
- Line kinds: `0` snapshot, `1` set at path `k`, `2` push onto array at `k`. For `2`, `i` is **always smaller than the current length** and means "truncate to `i`, then push" (the last, still-growing part is rewritten). The original extension's splice-insert reading would duplicate parts. Verified: replaying with truncate semantics gives no duplicate text parts.
- Text parts have no `kind` and a string `value`. Other kinds seen: `thinking`, `toolInvocationSerialized` (`isComplete`, `isConfirmed`, `pastTenseMessage`), `textEditGroup`, `codeblockUri`, `inlineReference`, `questionCarousel`, `mcpServersStarting`, `undoStop`.
- `textEditGroup` is wrapped in empty code fences in the text; these are stripped. Past-tense tool messages can contain empty-label links (`[](file:///...)`), rendered as the file name.
- Request done markers: `result` / `elapsedMs` / `isCanceled` set via kind 1.
- Transcript (`GitHub.copilot-chat/transcripts/<id>.jsonl`) event types confirmed: `user.message`, `assistant.turn_start`, `assistant.message`, `assistant.turn_end`, `tool.execution_start/complete`, `session.start`.

| Item | Status |
|---|---|
| `src/copilot/journal.ts` (`applyEntry` with truncate+push semantics, request helpers) | done |
| `src/copilot/blocks.ts` (parts to text/tool blocks, inline refs, fence cleanup, link cleanup) | done |
| `src/copilot/liveEmitter.ts` (newest-request diff to stream set/chunk/end, tool calls, user message, typing, debounced done, echo hook, quiet resync after journal rewrite) | done |
| `src/copilot/journalTailer.ts` (incremental `.jsonl` read, partial-line safe, compaction re-read, `.json` snapshot support) | done |
| `src/copilot/sessionLocator.ts`, `src/copilot/copilotLink.ts` (newest session, 750 ms scan, history seeding with last 3 finished turns) | done |
| Wired into `extension.ts` | done |
| Tests: 33 passing (14 new for journal/blocks/emitter/tailer) | passing |
| Replay of the real session journal through tailer + emitter: no floods, user messages, tool calls, text streams and `COPILOT_DONE` produced | verified |
| VSIX rebuilt (226 KB) and reinstalled | done |
| Live check: reload window, ask Copilot something on the PC, watch it appear on the phone | done (user: worked as expected) |

Known limits (by design, addressed later):
- VS Code flushes the journal on an idle timer, so PC-started chats can reach the phone late. The inject path (M3, live export) fixes this for phone-started prompts; the transcript tailer (M6) helps for PC-started ones.
- The phone's own sent messages are still only echoed locally until M3.
- Tool calls are shown one per line; grouping can come with PWA polish.

## Milestone 3: inject path (code complete, awaiting live check)

| Item | Status |
|---|---|
| `src/copilot/echo.ts` (`EchoGuard`: noted prompts suppress their own `USER_MESSAGE`, TTL 15 min) | done |
| `src/copilot/inject.ts` (`Injector`: optional mode switch via `workbench.action.chat.open*Mode` plus `mode` option, `chat.open {query, mode, blockOnResponse}`, clipboard fallback if it fails fast, ~1 s `workbench.action.chat.export` polling, prompts serialized) | done |
| Exported snapshots are fed into the same `LiveEmitter` as the journal, so the later journal write is a no-op diff (replaces the original's separate pre-marking). `LiveEmitter.finish()` forces end-of-turn when the export never reports `result` | done |
| `CopilotLink.feed()/finishLive()`, shared `EchoGuard`, emitter available before any session file exists | done |
| `extension.ts`: `PHONE_MESSAGE` now injects (placeholder echo removed); failures reported to the phone | done |
| Tests: 38 passing (blocking and non-blocking `chat.open`, clipboard fallback, serialization, echo guard) | passing |
| VSIX rebuilt (227 KB) and reinstalled | done |
| Live check: reload window, send a message from the phone, watch the answer stream to the phone within seconds | done (user confirmed, see below) |

Unverified assumptions to confirm in the live check (the sidebar log prints a one-time line `Live export ok: ...`):
- `workbench.action.chat.export` accepts a URI argument on VS Code 1.151 and writes the live session JSON.
- The exported requests carry `requestId` (otherwise a synthetic id is used and the journal write may re-emit the turn).
- `chat.open` honours `blockOnResponse`; if it returns immediately the injector keeps polling until the request reports a result.
- The `mode` option and the `open*Mode` commands exist; failures are logged, not fatal.

## M3 live findings (2026-12-26, evening)
- Live check passed: a phone message ("say hi") reached Copilot and the reply appeared on the phone almost instantly (user confirmed). `debug.log` shows ticks every ~1.1 s with ~100 ms exports. The earlier ~30 s delay was from the older build.
- Live export works on 1.151 and exported requests carry `requestId`.
- `workbench.action.chat.openAgentMode/openAskMode/openEditSession` no longer exist. Only `workbench.action.chat.openModePicker` matches; the injector now passes `mode` in the `chat.open` options only (unverified that it is honoured).
- Reported ~30 s delay on the phone is not yet explained: `debug.log` (`%APPDATA%\Code\User\globalStorage\ducklingasa.my-copilot-remote\debug.log`) only recorded startup lines, no inject ticks, so the next phone message will show per-tick timings.
- Two chat turns in this workspace ended without a final message (journal shows them without `result`, last part a tool call). Cause is on the VS Code side: the window/extension host restarted while the turn was running, most likely from `code --install-extension` while Copilot was mid-turn. Do not install the VSIX from inside an agent turn; install it after the reply is finished.
- `blocks.ts` now strips the fence markers VS Code emits around edit groups (`codeblockUri` / `textEditGroup`), including when they sit next to prose. 39 tests passing; VSIX rebuilt (not installed).

## Milestone 4: approvals, questions, session picker (code complete, awaiting live check)

Findings from VS Code 1.151's own bundle and the real journal that shaped the design:
- Commands: `workbench.action.chat.acceptTool` and `workbench.action.chat.skipTool` act on the last focused chat widget's active tool confirmation (and are harmless when none is active). `...PostExecution` variants exist for post-approval. There is no command to submit question-carousel answers, so questions are shown read-only ("answer it in VS Code").
- A tool's serialized form always has `isComplete: true`; progress is in `summary: {kind: "incomplete"}`. `isConfirmed` undefined means no decision yet. Argument streaming looks the same except the message is the generic tool name (e.g. "Create File") with no tool-specific data; a real approval wait has `toolSpecificData` (terminal command line) or a message naming the target. `blocks.ts` flags `pending` only for the latter.
- Pending states are not in the journal reliably, they appear in live export snapshots. A real terminal approval goes `incomplete, isConfirmed undefined` then `complete, isConfirmed {type: 4}`.
- Replay of the real journal with the final rule raised 11 cards, matching the commands that needed approval, and resolved each one.

| Item | Status |
|---|---|
| `blocks.ts`: `pending` + confirm text (terminal command or "Allow: ..."), running vs complete tools, `questionCarousel` blocks | done |
| `LiveEmitter`: `AGENT_CONFIRM` after a 2 s dwell, `AGENT_QUESTION` immediately, `*_RESOLVED` when cleared or the turn ends, approvals present at baseline ignored (interrupted-turn leftovers), `knows()` | done |
| `exporter.ts` (`LiveExporter`, serialized exports), `liveWatcher.ts` (polls every 2 s while a phone is connected and no phone prompt is running; only feeds known requests or fresh in-progress turns) so approvals and PC-started turns reach the phone without waiting for the journal | done |
| `confirm.ts` (Allow to `acceptTool`, Skip to `skipTool`), `PHONE_CONFIRM` wired in `extension.ts` | done |
| `sessions.ts` (`SessionIndex`: list of up to 20 sessions with titles, read-only view of the last 40 turns; ids matched against known files only), `PHONE_LIST_SESSIONS` / `PHONE_VIEW_SESSION` | done |
| PWA: confirm and question cards, History picker, read-only session view with "Back to live" | done |
| Tests: 57 passing (new `m4.test.ts`: pending detection, dwell/resolve/baseline suppression, questions, watcher relevance, session index, reducer) | passing |
| VSIX rebuilt (231 KB), **not installed** | done |
| Live check on the phone: approval card, Allow/Skip, question card, History | approval cards verified (user): card appeared 2-4 s after the prompt, Allow and Skip both worked from the phone. Question card and History not yet checked |

Known limits:
- Approval cards appear after about 2 s plus up to one poll (2 s). Edit tools that wait for approval are detected only if their message names the target.
- The watcher polls `chat.export` every 2 s while a phone is connected; it is silent otherwise.
- Questions cannot be answered from the phone (no VS Code command for it).
- Push notifications for approvals come with milestone 7.

M4 live checks all passed (user): approval cards (2-4 s, Allow and Skip), History list and read-only session view (after a page refresh to drop the cached old page), question card read-only.

## Milestone 5: phone app polish (code complete, awaiting live check)

| Item | Status |
|---|---|
| Markdown for agent replies and past sessions via `react-markdown` + `remark-gfm` (no raw HTML; checked: `<script>`, `onerror`, `javascript:` links do not survive), tables, code blocks with a Copy button | done |
| Typewriter reveal for live agent text (`useTypewriter`, `nextShown` catches up in about a second, honours reduced motion; history replay and past sessions render instantly) | done |
| "Copilot is working… 12s" elapsed timer | done |
| Consecutive tool calls collapse into one expandable group showing the latest step and a running marker | done |
| Smart auto-scroll: follows new content only when the reader is near the bottom (ResizeObserver); sending a message re-sticks | done |
| Tests: 63 passing (`m5.test.ts`: grouping, animation step, elapsed format, fresh flag) | passing |
| Build passes; PWA bundle 415 KB (126 KB gzip); VSIX 283 KB, **not installed** | done |
| Live check on the phone | done: markdown, jump button and the new injector loop confirmed (a 60 s turn was followed to completion). Plan and Ask switching from the phone confirmed; the Agent chip was not conclusive (see M6 notes) |

M5 live check: markdown, code blocks and tables confirmed good by the user. Follow-ups from that check:
- **Jump to latest**: floating pill ("Latest" or "N new") appears when scrolled up, smooth-scrolls to the end and re-enables following. Done.
- **Modes**: the `mode` option of `chat.open` is matched by display name (`findModeByName`, case-sensitive: "Agent", "Ask", "Edit", custom modes by name or id). (This conclusion was wrong for built-in modes: they are matched by kind, lowercase; see the correction under Milestone 6.) Plan is a custom agent shipped with the Copilot extension (name "Plan"; `plan.prompt.md` uses `agent: Plan`). Phone chips are now Agent / Ask / Plan and default to none ("follows VS Code") so a mode switch, which can prompt to clear the session, only happens when the user picks one. Edit remains accepted by the protocol but has no chip. Unverified until a phone test.
- **Injector**: `chat.open` with `blockOnResponse` also resolves when a tool or question waits for the user (found in VS Code's source), so the injector no longer treats the return as end of turn. It polls until the exported request reports completion, gives up after 5 non-matching polls once `chat.open` has returned, and ignores an older identical prompt via the request timestamp. 65 tests passing; VSIX 283 KB, not installed.

## Theme: Auto / Light / Dark (code complete, awaiting live check)

| Item | Status |
|---|---|
| `styles.css` rebuilt on variables (dark = previous look); light palette for an explicit choice and, via `prefers-color-scheme`, for Auto; `color-scheme` per theme; muted text and accent chosen for contrast on light | done |
| `pwa/src/theme-core.ts` (pure: parse, resolve, load/save with storage failures tolerated, apply attribute and `theme-color` meta) and `theme.ts` (`useTheme` hook that follows live changes of the phone setting) | done |
| `pwa/public/theme-init.js` loaded in `<head>` as an external classic script (the server CSP forbids inline scripts) so a stored choice applies before first paint | done |
| Header icon button (half-circle / sun / moon) opening a popover: Auto (follow phone), Light, Dark, with a checkmark | done |
| Tests: `theme.test.ts` | passing |
| Known limit: manifest colours and the iOS Home Screen status bar style are fixed at install time | accepted |

## Milestone 6: transcript fallback (code complete, awaiting live check)

Why a gate is needed: the transcript (`GitHub.copilot-chat/transcripts/<session>.jsonl`) is written by the extension host and keeps flowing when the window is throttled, but its content has no request id, and its tool ids (`toolCallId`) equal the journal's. Forwarding it blindly would duplicate everything while the main path works.

| Item | Status |
|---|---|
| `transcript.ts`: `parseTranscriptLine` (user, assistant text with `final` when no tool requests, tool start/end) and `TranscriptTailer` (newest file, only new lines; a file that appears later is read from its first line) | done |
| `delivered.ts`: `DeliveredLedger` of what the phone already has, matched by a fingerprint (markdown links, punctuation, case ignored; partial streamed copies match by prefix) plus tool state and `lastPrimaryAt` | done |
| `fallback.ts`: each event waits 3 s; it is forwarded only if the main path produced no output since the event was seen and the ledger lacks the content. Tools reuse the same `toolId`, so they upsert on the phone | done |
| `LiveEmitter` and `CopilotLink`: every main-path delivery is recorded in the ledger; the emitter skips a user message or text run the fallback already sent | done |
| `extension.ts`: shared ledger, phone prompts noted, tailer and fallback wired and disposed | done |
| Debug log now records `inject start mode=...` for each phone prompt | done |
| Tests: 84 passing (new `m6.test.ts`, `theme.test.ts`); VSIX 286 KB, **not installed** | passing |
| Live check: hard to trigger on demand (needs a throttled window, e.g. minimise VS Code during a phone prompt) | **pending (needs user)** |

Mode switching, corrected: a built-in mode's `name` is its kind (`new hii("agent", "Agent", ...)` sets `name = "agent"`, `label = "Agent"`), so `findModeByName` matches `agent` / `ask` / `edit` for built-ins and the display name (`Plan`) only for custom modes. The earlier capitalised `"Agent"` therefore silently matched nothing (VS Code stayed in Ask, which also explains why two phone prompts with the Agent chip ran with Ask's tools). `MODE_NAMES` is now `{agent: "agent", ask: "ask", edit: "edit", plan: "Plan"}`. The injector also compares the mode recorded in the exported request (`modeInfo.kind`, `isBuiltin`) with the requested one, logs `mode requested=... actual=...` in `debug.log` and sends a SYSTEM_MESSAGE to the phone on a mismatch. `setChatMode` also coerces any agent-kind mode to Ask when `chat.agent.enabled` is false; not the case on this machine. 88 tests passing; VSIX 287 KB, not installed.

## Milestone 7: service worker and web push (code complete, awaiting live check)

Prerequisites confirmed by the user: the phone trusts the local CA and the app is on the Home Screen.

| Item | Status |
|---|---|
| `src/push/pushManager.ts`: VAPID keys created once and kept in VS Code SecretStorage, subscriptions in `globalState` (max 5, deduped); `notify` sends `{title, body<=180, tag, url, force}` with TTL 1 h and urgency high; 404/410/401/403 evict the subscription, other failures are reported in the sidebar log | done |
| Subscription endpoints must be https on `fcm.googleapis.com`, `*.push.apple.com`, `*.push.services.mozilla.com` or `*.notify.windows.com` (the phone supplies the URL, so this prevents the PC being used to call arbitrary hosts) | done |
| `src/push/notifier.ts`: push for an approval, a question (immediately) and a finished turn that ran at least `myCopilotRemote.notifyMinTurnSeconds` (default 8) with the final answer as body; identical notifications are not repeated within 60 s; `myCopilotRemote.notifications` turns it off | done |
| `WsHub.onOutgoing` observes everything sent to phones, including streamed answers finished via `streamEnd` | done |
| Protocol: `PHONE_PUSH_SUBSCRIBE` (existing), `PHONE_PUSH_UNSUBSCRIBE`, `PHONE_PUSH_TEST`; `CONNECTED_ACK` carries the VAPID public key | done |
| `pwa/public/sw.js`: shows the notification unless an app window is visible (`force` for the test button), click focuses or opens the app; served with `no-cache` so updates apply | done |
| PWA: `push.ts` and `push-core.ts` (register worker, subscribe, resubscribe when the server key changes), `usePush` hook (re-sends the subscription after every reconnect), header bell with a popover: enable, send a test, turn off, and explanations for unsupported or blocked | done |
| `web-push@3.6.7` added; request building with our options checked offline | done |
| Tests: 102 passing (new `m7.test.ts`); VSIX 325 KB, **not installed** | passing |
| Live check: enable on the phone, send a test, then lock the phone during a prompt | done (user: notifications work as expected) |

Risks to watch in the live check:
- The PC sends pushes outbound from the VS Code extension host. Zscaler TLS inspection or a blocked push host would show up as `Push: notification failed ...` in the sidebar log.
- iOS only delivers push to the Home Screen app, after a user-gesture permission request.

Notification icon (user report: the small status-bar icon was a solid box): Android draws the `badge` from its alpha channel only, and `badge` pointed at the opaque `icon-192.png`. Added `pwa/public/badge-96.png` (white phone with Wi-Fi arcs on a transparent background, drawn with System.Drawing, 1.6 KB) and pointed `badge` at it in `sw.js`. The large `icon` stays `icon-192.png`. iOS ignores `badge`. The service worker updates on the next page load after the VSIX is installed; an existing notification keeps its old icon.

## Milestone 8: attachments and Stop (code complete, awaiting live check)

Findings from VS Code 1.151's bundle that shaped it:
- Stop: `workbench.action.chat.cancel` cancels the current request of the last focused chat widget (no argument needed). `chat.open`'s `blockOnResponse` then resolves and the exported request ends up done/cancelled, so the existing turn-end handling applies.
- Attachments: `chat.open` accepts `attachFiles` (URIs). `addFile` turns `png/jpg/jpeg/gif/bmp/webp` into image attachments for vision models and anything else into a file reference. The call does not await the async image read, so the files are attached in their own `chat.open` call followed by a settle delay (800 ms + 300 ms per extra file) before the prompt is sent.

| Item | Status |
|---|---|
| `uploadRules.ts` (shared): images (png, jpg, jpeg, gif, webp, bmp, 10 MB) and text or code files (2 MB), at most 5 per message, name sanitising, 32-hex ids. PDFs and executables are refused | done |
| `uploads.ts`: `UploadStore` keeps files in `globalStorage/uploads/<id>/<name>`, outside the workspace (nothing lands in the repo), removed after 7 days; ids from the phone are validated and only resolve to files that exist | done |
| `POST /upload?name=` on the HTTPS server: bearer token (same token as the WebSocket, constant-time compare, shared failure limiter), same-origin check, size judged from `Content-Length` before reading, body capped at the declared length; CSP `img-src` gained `blob:` for thumbnails | done |
| `PHONE_MESSAGE.attachments` (ids) and `PHONE_STOP` in the protocol; the extension resolves ids, tells the phone about missing ones, passes paths to `Injector.inject(text, mode, files)` | done |
| `PHONE_STOP` runs `workbench.action.chat.cancel`; on connect the PC sends `COPILOT_TYPING` when a recent unfinished turn exists so Stop shows for a turn started earlier (`LiveEmitter.isBusy`, ignores turns older than 30 min) | done |
| Phone: paperclip button, photo/file picker, images re-encoded to JPEG at most 2048 px (HEIC safe), thumbnails and chips with remove, upload on selection with progress and errors, Send blocked while uploading; attachments shown in the sent bubble | done |
| Phone: `busy` state (typing until done); the Send button becomes a red **Stop** only while Copilot works and the input is empty with no attachments; typing text brings Send back (the prompt then queues behind the running turn) | done |
| Tests: 118 passing (`m8.test.ts`, includes real HTTPS upload tests for auth, type, size and cross-site); VSIX 331 KB, **not installed** | passing |
| Live check: send a photo, a text file, then Stop during a long answer | done (user): an image and an XML file reached Copilot and were read correctly; Stop worked |

Black screen fix: `vite build` with `outDir` only in `vite.config.ts` bundled React twice here (`D:\Temp` resolves through a link), so the app crashed on load with "Cannot read properties of null (reading 'useMemo')". The PWA build script now passes `--outDir ../dist/pwa --emptyOutDir` on the command line, which produces one copy. Check: the bundle must contain 3 matches of `react.transitional.element`, not 4.

Steering: when Copilot is busy, a phone message is sent with `Injector.steer`: `chat.open {query, isPartialQuery:true}` fills the focused chat input, then `workbench.action.chat.steerWithMessage` (it reads the input of the last focused widget and takes no arguments; if no request is running it just sends). If steering throws, the message falls back to the normal queued `inject`. Live check done (user): steering reaches Copilot mid-turn.

Known limits: the steer command acts on the focused chat widget, so a second chat widget or an editor-tab chat could receive it; mode is not changed while steering. If Stop finds nothing to cancel the button returns after 10 s. Attaching with `attachFiles` and the settle delay works (verified with an image, an XML file and a camera photo).

## Milestone 9: steering follow-up and notification buttons (verified by user: steering follow-up, camera photo, Allow and Skip buttons on the notification)

- Live check of M8 showed Stop and steering work. Steering finding: VS Code turns a steered message into the next request once the running one ends, so the injector no longer matched the newest request and sent the end-of-turn signal early (phone lost "typing"/Stop). `Injector` now remembers steered texts while a run is active and treats the matching request as its own; the mode warning is only checked for the injected prompt.
- Approval notifications carry Allow and Skip buttons (Android Chrome; iOS ignores action buttons and falls back to tap-to-open).
  - `ActionCodeStore` (`src/push/actionCodes.ts`): two random single-use codes per approval (allow and skip), 15 min life, redeeming one kills both, revoked on `AGENT_CONFIRM_RESOLVED` and on token rotation. Codes travel only inside the encrypted push payload, so the access token never reaches the service worker.
  - `POST /action?code=`: no token (the code is the credential), same-origin check, shared failure limiter, `Cache-Control: no-store`. Runs `acceptTool` or `skipTool`.
  - `sw.js`: `notificationclick` with `event.action` posts the code without opening the app, then shows a 4 s "Allowed."/"Skipped."/"Not applied" notice that replaces the original.
  - Duplicate suppression happens before codes are issued, so a suppressed duplicate cannot invalidate the first notification's buttons.
- Limits: the accept/skip commands act on the focused chat widget's pending tool (same as the in-app card); Android shows at most 2 buttons; the notification is not shown while the app is visible.

## Milestone 10: one phone app for several VS Code windows (planned, not started)

Goal: one saved phone app, one pairing, one tab per open VS Code window with a workspace. Today each window runs its own server on the first free port from 3000 and the phone app is tied to that origin (token, service worker, push subscription), so each window needs its own app entry. Decisions made with the user: the hub lives on the PC, windows without a workspace are hidden, and a closed window stays as a greyed tab until the phone app is restarted. The token stays shared across windows and is not rotated often; rotating it is accepted as needing a reload of the other windows.

Design:
- **Hub election by port.** Every window tries to bind the configured port (default 3000). The winner is the hub: it serves the phone app, the WebSocket, `/upload`, `/action`, push and the QR code. A window that gets `EADDRINUSE` becomes a member: it connects to the hub over a loopback WebSocket (`127.0.0.1`, internal path, same token, no phone Origin allowed) and registers `{windowId, workspaceName}`. When the hub window closes, members retry the bind; one wins, the others reconnect to it, and the phone reconnects to the same address, so nothing is re-paired. Members do not listen on the LAN, so the firewall rule only needs the hub port.
- **Protocol.** Phone-to-PC messages gain `windowId` (send, steer, Stop, confirm, sessions list/view, attachments). PC-to-phone messages are tagged with `windowId`. `AGENT_LIST` is replaced by a `WINDOW_LIST` of `{windowId, workspace, busy, alive}` sent on connect and on every change. The hub relays by id; its own window is just another entry.
- **Hub relay.** The hub holds no chat state of its own: each member keeps its own `WsHub` history, `CopilotLink`, `Injector` and `Notifier` inputs and forwards its outgoing messages to the hub. The hub forwards phone commands to the right member, which runs the VS Code commands locally (the commands act on that window's focused chat).
- **Uploads.** The hub stores the file in the shared `globalStorage/uploads` folder, which is the same path for every window on this PC, and relays only the attachment ids.
- **Push and notification buttons.** Only the hub owns push subscriptions (removes the shared-subscription overwrite) and the `ActionCodeStore`; codes carry the `windowId` so `/action` is relayed to the owning window. Notification titles are prefixed with the workspace name. Tapping a notification opens the app on that window's tab.
- **Tabs on the phone.** Tab bar under the header: workspace name, a busy dot while Copilot works, a badge for a pending approval or question, grey when the window is gone. `reducer.ts` keeps one chat state per `windowId`; mode chips, composer draft, attachments, Stop and History are per tab. Windows with no workspace folder are not registered. A closed window's tab stays greyed (read-only history kept in memory) until the phone app is restarted, which drops it. Reopening the same workspace revives the tab, matched by workspace path, not by window id.
- **Failover details.** Hub loss mid-turn: the phone shows reconnecting, members keep running their turns, and the new hub asks each member for a history replay. A member that cannot reach the hub keeps retrying the bind every few seconds. The QR code and pairing URL come from whichever window is currently the hub; members show "Connected through the hub on this PC" in the sidebar.

Work breakdown (in order): (1) `windowId` in the protocol and the phone reducer, tabs UI with a single window to prove nothing regresses; (2) member/hub loopback link and relay, with a fake second window in tests; (3) bind election and failover; (4) hub-owned push, action codes and uploads; (5) greyed tabs and reconnect behaviour; (6) live test with two real windows, including closing the hub mid-turn.

Risks: more moving parts in a security-sensitive path (the loopback endpoint must only accept `127.0.0.1` and the token); a stale hub after a crash (the port frees only when the process dies); messages sent during the short takeover gap are lost, not queued (same as today's no-offline-queue rule). Tests to add: election (two servers, one port), relay of each command type, takeover after the hub closes, tab state in the reducer, hidden no-workspace windows, action code relay.

## Remote access over VPN (verified by user)
- Tested from the phone over the home VPN: pairing, mirroring, prompts, approvals and notifications all work as on the LAN.
- Requirements: the VPN must route the phone to the PC's LAN address (here `192.168.0.100`) on TCP 3000-3020, and the PC's network profile must still be Private.
- The pairing URL and local CA certificate are issued for the LAN IP, so use that address through the VPN. A different address would show a certificate mismatch.
- Push notifications go through the Google, Apple, Mozilla or Microsoft push services and do not need the VPN.
- No tunnel (Cloudflare or similar) is needed. That option was considered and dropped.

## Next milestones (not started)
Milestone 10 above is the only planned item. The optional items (restore a minimised window on Windows, an Edit mode chip, answering question cards from the phone) were declined or are not possible without a VS Code command.
