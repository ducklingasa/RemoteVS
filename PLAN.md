# Copilot Remote – Own Implementation Plan

Based on analysis of `copilot-remote.vsix` v0.7.2 (publisher `atulhritik`). The original is minified; this plan documents its **behavior**, not code to copy. Implement from scratch.

## 1. Confirmed requirements

| Area | Decision |
|---|---|
| Licensing | None (personal / open source). No JWT, no machine binding. |
| Name | `my-copilot-remote` (extension id / display name base). Branding (icon.png, icon.svg, PWA icons, favicon, theme colors, manifest) reused from the original look. |
| Connectivity | LAN direct only (phone on same Wi-Fi). No cloudflared. HTTPS with self-signed cert. |
| Binding | No address restriction: listen on all interfaces (`0.0.0.0`/`::`); LAN IP only used for the QR URL. |
| Auth | Random secret token embedded in the QR URL. |
| Scope | Local VS Code only (no SSH/WSL/Dev Container). One port (and one token) per VS Code window. |
| Copilot integration | File tailing (`chatSessions`, Copilot `transcripts`) + `workbench.action.chat.*` commands. |
| Features | Live mirror, send prompt, tool calls + confirm/reject, session picker (read-only), web push, Agent/Ask/Edit mode. |
| Phone client | React + Vite PWA served by the extension's own HTTP server. |
| Platform | Windows only. |
| Distribution | Local VSIX, current VS Code stable. |

### Decision: HTTPS with self-signed certificate (resolves push vs. LAN)
Service workers and Web Push need a **secure context**. Plain `http://192.168.x.x` is not one, so the server runs HTTPS only.

A plain self-signed leaf cert is **not enough**: Chrome/Android refuses to register a service worker on a page with a cert error even after "proceed anyway", and iOS requires a trusted cert for push in a home-screen PWA. So use a **local CA**:
1. On first run generate a CA (RSA/ECDSA, 10 y) and store it in `globalStorageUri` (private key never leaves the PC). Library: `selfsigned` or `node-forge` (pure JS, no openssl dependency on Windows).
2. Issue a leaf cert (1 y) with SANs: current LAN IPv4 address(es), `localhost`, `127.0.0.1`. Regenerate the leaf automatically when the LAN IP changes (DHCP); the CA stays, so the phone does not need to re-trust.
3. Server exposes `GET /ca.crt` (DER/PEM, public, no secret) plus a sidebar "Pair phone" step with instructions:
   - Android: download `ca.crt` → Settings → Security → Install a certificate → CA certificate.
   - iOS: download profile → Settings → Profile Downloaded → install → Settings → General → About → Certificate Trust Settings → enable. Push on iOS additionally requires the PWA to be added to the Home Screen (iOS 16.4+).
4. Bootstrapping: `/ca.crt` is downloaded over HTTPS, so the browser shows a certificate warning once before trust is installed (accepted).
5. Push still needs internet on both PC (to reach FCM/Apple/Mozilla push service) and phone. If offline, fall back to in-page notification/vibration while the page is open.

Trade-off: more setup than the original's HTTP LAN mode, but push works and traffic (incl. the token) is encrypted on the LAN.

## 2. How the original works

```
VS Code ext host (workspace kind)
 ├─ WsServer: one node http server (static PWA) + ws WebSocketServer on same port (3000..3020 scan)
 ├─ CopilotHook: tails <workspaceStorage>/<id>/chatSessions/*.jsonl|json   (primary stream)
 ├─ TranscriptHook: tails <workspaceStorage>/<id>/GitHub.copilot-chat/transcripts/*.jsonl (fallback / background-safe)
 ├─ Inject: executeCommand('workbench.action.chat.open', {query, blockOnResponse:true})
 ├─ PushManager: web-push + VAPID keys in globalState, subscriptions (max 5)
 ├─ TunnelManager: cloudflared (not needed for us)
 └─ QrPanel: sidebar webview showing QR/URL/status/log
Phone PWA --ws--> WsServer
```

### 2.1 Activation / lifecycle
- `activationEvents: onStartupFinished`, `extensionKind: workspace`.
- Starts HTTP+WS server; port from setting (default 3000), auto-increments to 3020 on `EADDRINUSE`.
- Picks LAN IPv4 (prefers 10.x/192.168.x/172.16-31; skips vmware/hyper-v/wsl/docker/tailscale/etc. interface names).
- Workspace name = first workspace folder name.

### 2.2 Locating Copilot data
- `ctx.storageUri` = `.../workspaceStorage/<hash>/<publisher.ext>`; its **parent** is the workspace storage dir.
- Sessions dir: `<wsStorage>/chatSessions/` (fallback `<storageUri>/chatSessions`). Files are `.jsonl` (incremental journal) **or** `.json` (snapshot). Both must be handled.
- Newest by mtime = "live" session; re-scan every 750 ms + `fs.watch` on dir.
- Transcript: `<wsStorage>/GitHub.copilot-chat/transcripts/*.jsonl`, newest file, poll 150 ms, starts at EOF.

### 2.3 chatSessions journal format (VS Code internal, undocumented)
Line-delimited JSON. Observed shapes:
- `{"kind":0,"v":{"requests":[...]}}` – full snapshot (first line).
- `{"kind":2,"k":["requests"],"i":N?,"v":[newRequests]}` – append/splice new user request(s).
- `{"kind":2,"k":["requests",idx,"response"],"i":N?,"v":[parts]}` – **splice** parts into response at index `i` (or replace if no `i`). Original's v0.2.2 bug: only handling REPLACE dropped data.
- `{"kind":1?,"k":["requests",idx,"elapsedMs"|"result"|"isCanceled"]}` – completion markers → "done".
Request: `{requestId, message:{text}, response:[parts]}`. Response part kinds:
- ignore: `thinking, progressTaskSerialized, progressMessage, mcpServersStarting, undoStop, prepareToolInvocation`
- tool: `toolInvocationSerialized|toolInvocation` (`toolCallId, invocationMessage|pastTenseMessage, toolSpecificData, isComplete`)
- `confirmation` (`title, message, buttons`)
- text: `markdownContent` or no kind with string `value` (adjacent text parts merged).
Algorithm: keep `respParts[path]` state, apply splices, render to blocks, diff against `emittedSigs` and emit only new text (chunk) or tool/confirm events. Only the **newest** request is "live"; older ones touched by a batch are marked emitted silently (prevents floods after file compaction). Reset `requestCount` on file switch. Debounce "done" 300–400 ms.
- Large files: seek to the last request boundary (tail scan 4 MB); files <3 MB are re-read from 0 when mtime changes.

### 2.4 Latency problem and live-export trick
VS Code flushes the journal only on a ~60 s idle timer, window blur, or shutdown → answers arrive 20–30 s late. Fix used:
1. Inject via `chat.open {query, blockOnResponse:true}` (promise resolves when Copilot finishes).
2. While pending, every ~1 s run `workbench.action.chat.export` to a temp `.json` in `globalStorageUri`, read it (poll up to 1 s), diff the matching request (match by trimmed prompt text, from the end), and stream to phone.
3. Pre-mark delivered content so the later journal write is not re-sent.
Fallback if `chat.open` throws immediately: copy text to clipboard, open chat, tell the user to paste.
Echo guard: remember injected texts (TTL 15 min, per-source) so the user's own prompt isn't re-broadcast as `USER_MESSAGE` by journal/transcript.

### 2.5 Transcript hook events
`user.message{content}`, `assistant.turn_start`, `assistant.message{content,toolRequests[]}`, `assistant.turn_end` → mapped to `USER_MESSAGE`, `COPILOT_TYPING`, `TOOL_CALL`+`AGENT_MESSAGE`, `COPILOT_DONE`. Not subject to renderer throttling.

### 2.6 Mode and confirmations
- Mode: before inject run `workbench.action.chat.openAgentMode | openEditSession | openAskMode`.
- Confirm: phone button text containing "cancel" → `chat.action.rejectToolConfirmation`, else `chat.action.acceptToolConfirmation`.
- `AGENT_CONFIRM` also triggers a push.

### 2.7 WebSocket protocol (JSON)
Phone → PC: `PHONE_CONNECT{fcmToken?}`, `PHONE_MESSAGE{text,mode}`, `PHONE_CONFIRM{button}`, `PHONE_VIEW_SESSION{id}`, `PHONE_PUSH_SUBSCRIBE{subscription}`, `PHONE_ACK{streamId|msgId}`.
PC → Phone: `CONNECTED_ACK{vapidPublicKey,workspace}` (must be first), `HISTORY_REPLAY{messages}` (last 200), `AGENT_LIST`, `AGENT_SESSION_LIST{sessions[{id,title,lastActivity,isLive}]}`, `AGENT_SESSION_VIEW{id,turns|error}`, `USER_MESSAGE`, `COPILOT_TYPING`, `COPILOT_DONE`, `AGENT_STREAM_START|SET|CHUNK|END{streamId,text}`, `AGENT_MESSAGE{text,msgId?}`, `TOOL_CALL{text,toolId,isComplete,input}`, `AGENT_CONFIRM{title,message,buttons}`, `AGENT_CONFIRM_RESOLVED`, `SYSTEM_MESSAGE`.
Server behaviours: broadcast; offline queue (80) when no clients; history ring (200, dedupe identical consecutive AGENT_MESSAGE; skip stream/typing/done/lists); chunk coalescing via `setImmediate`; `setNoDelay`; heartbeat ping 5 s, terminate on missed pong; on connect replay active stream accumulation.

### 2.8 Push
- VAPID keys generated once, stored in `globalState`; subscriptions stored (cap 5; evict 404/410/401/403).
- Send `{title, body≤180, url}` with `TTL 3600, urgency high`.
- Ack-based fallback: after a finished answer, push only if no client sends `PHONE_ACK` within 3 s (immediately if no clients). Phone must ACK **only when page visible**. Dedupe same text within 60 s.
- SW shows notification only if no visible client window.

### 2.9 Phone PWA
React/Vite/Tailwind (dark). Connects to `?tunnel=` param else `window.location.origin`; `ws(s)://` derived from URL. Reconnect on `visibilitychange/focus/online/pageshow` (+ backoff timer), closes old socket before opening new. Typewriter reveal for single-block replies, "thinking" with elapsed time, session picker (past = read-only), dedupe of own sent message within a few seconds, optimistic local `USER_MESSAGE`.

### 2.10 Sidebar webview
Status pills (phone connected / agent), QR (via `qrcode`), URL + Copy, restart, activity log (50 lines), CSP with nonce.

### 2.11 Windows extras
`restoreWindow`: PowerShell P/Invoke `EnumWindows` to un-minimize (`SW_SHOWNOACTIVATE`) windows titled `... Visual Studio Code` containing the workspace name, because a minimized renderer is throttled (Copilot takes minutes). Out of scope for now.

### 2.12 Original's gaps (do not replicate)
- **No auth** on WS or HTTP → anyone on the network can prompt the agent and approve tools.
- README advertises file upload and `fcmServerKey`; code has neither (upload absent; FCM unused).
- `pwaUrl` setting unused; `copyUrl` command, `port` setting only.
- Static server path check `startsWith(dir)` is weak (prefix confusion).

## 3. Proposed architecture (our version)

```
src/
  extension.ts            activate/deactivate, wiring, commands
  server/httpServer.ts    static PWA + /ws upgrade, token check, port scan
  server/wsHub.ts         clients, history, offline queue, heartbeat, broadcast
  server/protocol.ts      shared message types (also imported by pwa)
  copilot/sessionLocator.ts  find sessions dir, list/title sessions
  copilot/journalTailer.ts   incremental JSONL/JSON reader + request-state reducer
  copilot/blocks.ts          response parts → text/tool/confirm blocks
  copilot/transcriptTailer.ts
  copilot/inject.ts          mode switch, chat.open, live-export poller, clipboard fallback, echo guard
  copilot/confirm.ts
  push/pushManager.ts     (optional/feature-flagged)
  ui/qrView.ts            sidebar webview
  net/lan.ts              LAN IP pick
  net/cert.ts             local CA + leaf generation/rotation, /ca.crt
pwa/                      Vite + React + TS app, built into dist/pwa
```
Build: esbuild (extension) + Vite (pwa); `vsce package`. Deps: `ws`, `qrcode`, `web-push`, `selfsigned` (or `node-forge`). Settings: `myCopilotRemote.port` (default 3000, scan upward to 3020 per window). No bind-address setting; listen on all interfaces.
Identifiers: package `my-copilot-remote`, commands/settings prefix `myCopilotRemote.*`, view container `my-copilot-remote`, globalState keys `my-copilot-remote.*`.

### Branding
Reuse the original's visual identity for personal use: sidebar `icon.svg`, marketplace `icon.png`, PWA `icon-192/512.png`, `favicon.ico`, manifest colors (`#0f172a`, dark slate UI, blue accent `#0a84ff`, phone glyph), sidebar layout (status pills, QR card, URL row, collapsible activity log). Copy the files from the VSIX (`extension/icon.*`, `dist/pwa/*`) into `assets/`; only the display name changes to "My Copilot Remote". Note: if this is ever published, replace the artwork (it belongs to the original author).

### Security design (token-in-QR)
- On first run generate 128-bit random token, stored in `globalState` (command to rotate).
- QR URL: `https://<lan-ip>:<port>/?t=<token>`; PWA stores token in `localStorage`, strips from URL, sends it in WS handshake (`PHONE_CONNECT.token` or subprotocol); server closes with 4401 on mismatch, constant-time compare.
- Static assets may be public; WS and any API require token.
- Rate-limit failed attempts; sanitize static paths with `path.resolve` + `relative` check.
- Listening on all interfaces exposes the port on every network adapter (VPN, Wi-Fi guest, etc.); the token + TLS are the only protection, so: reject WS upgrades without a valid token, add Windows Firewall note (allow Private profile only), and show a warning if the LAN IP is on a public-profile network when detectable.

## 4. Milestones

1. Skeleton: extension, HTTP+WS server, token, QR sidebar, minimal PWA echo.
2. Copilot read path: session locator, journal tailer + reducer, streaming to phone (validate against real `chatSessions` files).
3. Inject path: mode switch, `chat.open`, live export streaming, echo guard.
4. Tools/confirmations, session picker, history replay, offline queue.
5. PWA polish: reconnect logic, typewriter, thinking timer, dedupe.
6. Transcript fallback tailer.
7. Local CA + HTTPS, `/ca.crt`, pairing instructions, service worker + web push.
8. Package VSIX, test on Windows with phone on LAN.

## 5. Risks
- **Verified on this PC (2026-12-26):** phone (192.168.0.137) reached a test server on `192.168.0.100:3000` only after (a) setting the network profile to **Private** (policy ignores local firewall rules on Public) and (b) adding inbound allow rule `my-copilot-remote` TCP 3000-3020 (profile Any). Prerequisites for the extension; corporate policy may revert the profile (then LAN access silently stops). Surface a hint in the sidebar if the active profile is Public.
- Relies on **undocumented** VS Code/Copilot internals (journal format, `chat.export`, `blockOnResponse`, `chat.action.*ToolConfirmation`, transcript path). May break on VS Code updates → isolate behind small adapters with a format-version check and logged diagnostics.
- Windows Firewall prompt for node listening on the LAN port.
- Multiple VS Code windows → separate ports/tokens per window; the QR shows each window's own URL.

## 6. Final decisions (all questions resolved)
- Publisher: `ducklingasa` → extension id `ducklingasa.my-copilot-remote`.
- "No binding" = listen on all interfaces.
- CA bootstrap: download `/ca.crt` over HTTPS (accept one-time browser cert warning); no extra HTTP port.
- Layout: scaffold in `d:\Temp\RemoteVS` (extension at root, `pwa/` subfolder).
- Engine: VS Code `^1.151.0` (installed version); Node 24 / npm 11 locally. TypeScript strict; vitest for journal reducer + block renderer.
- Internet is available on PC and phone, so Web Push works (VAPID via `web-push`).
