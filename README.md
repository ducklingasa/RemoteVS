# My Copilot Remote

A VS Code extension that lets you watch and control GitHub Copilot Chat from your phone over your own network. The PC runs a small HTTPS server inside VS Code and serves a phone web app (PWA). Nothing goes through a cloud service; the only outbound traffic is the browser vendors' push services for notifications.

Developed and tested on Windows with VS Code 1.151 and an Android phone.

## Features

**Chat on the phone**
- Live mirror of the newest Copilot Chat session of the VS Code window: your prompts, streamed answers, tool calls and history of the last turns.
- Send prompts from the phone. They are injected into the VS Code chat, so the PC and the phone always show the same conversation.
- Mode chips: Agent, Ask and Plan. With no chip selected the prompt follows whatever mode VS Code is in. If VS Code ran the prompt in a different mode, the phone is told.
- Markdown rendering (tables, code blocks with a Copy button), a typewriter reveal for streamed text, an elapsed timer while Copilot works, grouped tool calls, and smart auto-scroll with a "Latest" button.
- History: list of up to 20 earlier sessions of the workspace and a read-only view of the last 40 turns of one.
- Light, Dark or Auto (follows the phone) theme.

**Control**
- **Stop:** while Copilot is working and the input is empty, Send becomes a red Stop button.
- **Steering:** a message sent while Copilot is busy is steered into the running request.
- **Approvals:** tool approval cards on the phone with Allow and Skip buttons.
- **Questions:** question cards are shown (read-only; answer them in VS Code).
- **Attachments:** photos and files from the phone. Images are re-encoded to JPEG at most 2048 px; text and code files are attached as they are. Up to 5 per message, images up to 10 MB, text up to 2 MB. PDFs and executables are refused.

**Notifications (Web Push)**
- Push notifications when Copilot needs an approval, asks a question, or finishes a turn that ran at least a configurable number of seconds. The body of a finished-turn notification is the final answer.
- Approval notifications have **Allow** and **Skip** buttons on Android Chrome. Tapping one decides the approval without opening the app.
- Notifications are not shown while the app is visible on the phone.

**Resilience**
- Reconnects automatically when the phone wakes or the network returns, and replays the recent history.
- If VS Code is throttled and stops saving the chat, a fallback reads Copilot's transcript file to keep the phone up to date.

## Requirements

- VS Code 1.151 or newer with GitHub Copilot Chat, a workspace folder open.
- Node.js and npm (to build the extension). Built with Node 24 and npm 11.
- A phone on the same network as the PC, or a VPN that routes the phone to the PC's LAN address.
- Windows: the network must be set to Private and inbound TCP 3000-3020 allowed (see [Network setup](#network-setup)).

## Build and install

```powershell
cd D:\Temp\RemoteVS
npm install
npm --prefix pwa install
npm run package
```

`npm run package` runs the typecheck, builds the extension (esbuild, `dist/extension.js`) and the phone app (Vite, `dist/pwa`), and writes `my-copilot-remote.vsix` in the project folder.

Install it with `code --install-extension my-copilot-remote.vsix --force` or from the Extensions view (`...` menu, **Install from VSIX...**), then run **Developer: Reload Window**. Do not install while Copilot is in the middle of a turn: the reload restarts the extension host and ends that turn.

Other scripts:

| Script | What it does |
|---|---|
| `npm run build` | Builds the extension and the phone app |
| `npm run build:ext` / `npm run watch:ext` | Builds or watches the extension only |
| `npm run build:pwa` | Builds the phone app only |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Runs the vitest suite |

Build notes:
- Build the phone app only through the npm scripts. The `pwa` build script passes `--outDir ../dist/pwa --emptyOutDir` on the command line; running a plain `vite build` here can bundle React twice and the app then shows a black screen.
- Run the build from a folder path whose drive letter has the same case as the project path (`D:\Temp\RemoteVS`).
- Raise the `version` in `package.json` when you want VS Code to treat a build as a new version (it avoids stale cached assets such as icons).

## Pairing the phone

1. Open the **My Copilot Remote** view in the activity bar. It shows the server status, a QR code, the certificate URL and a log.
2. On the phone, open the certificate URL from the sidebar and install the CA certificate:
   - Android: Settings > Security > Encryption & credentials > Install a certificate > CA certificate.
   - iOS: install the downloaded profile, then Settings > General > About > Certificate Trust Settings and enable it.
3. Scan the QR code. The status turns green ("Phone connected").
4. Optionally add the page to the Home Screen (needed for push on iOS).
5. To get notifications, use the bell in the app header: enable, then send a test.

The pairing URL contains the access token. The app stores it on the phone and removes it from the address bar, so a restart of VS Code does not require pairing again.

## Configuration

Settings (`File > Preferences > Settings`, search "My Copilot Remote"):

| Setting | Default | Meaning |
|---|---|---|
| `myCopilotRemote.port` | `3000` | First HTTPS port to try. If busy, the next one is used, up to 20 above |
| `myCopilotRemote.notifications` | `true` | Send push notifications to paired phones |
| `myCopilotRemote.notifyMinTurnSeconds` | `8` | Only notify about a finished turn that ran at least this long |

Commands (Command Palette):

| Command | What it does |
|---|---|
| My Copilot Remote: Show QR Code | Opens the view with the QR code |
| My Copilot Remote: Copy Pairing URL | Copies the URL with the access token |
| My Copilot Remote: Copy Certificate Download URL | Copies the CA download URL |
| My Copilot Remote: Restart Server | Stops and starts the server |
| My Copilot Remote: Rotate Access Token | Creates a new token and disconnects phones; they must re-scan |

## Network setup

Each VS Code window runs its own server on the first free port from the configured one (3000, 3001, ...). The access token is the same for all windows, so each window appears as a separate app address on the phone.

On a Windows PC the phone must be able to reach the port:
- Set the network profile to **Private**. Corporate group policy may ignore local firewall rules on the Public profile. The sidebar warns when the active network is Public.
- Allow inbound TCP 3000-3020 (rule name `my-copilot-remote`).
- The scripts to check and apply both, and the troubleshooting notes, are in [IMPL.md](IMPL.md#network-and-firewall-scripts-windows-powershell).

Over a VPN the same pairing works as long as the phone can reach the PC's LAN address on those ports. Use that LAN address, because the certificate is issued for it.

## Security

- **TLS:** HTTPS with a local certificate authority (10 years) and a server certificate (1 year) generated on first start and renewed when the IP changes or it expires. They are kept in the extension's global storage.
- **Token:** a random access token, compared in constant time, required for the WebSocket and for uploads. Repeated failures from one address are rate-limited. Rotating the token disconnects phones.
- **Origin check:** requests from a different site are rejected.
- **Uploads:** authenticated, type and size checked from the declared length before any data is read, stored outside the workspace (`globalStorage/uploads`) and deleted after 7 days.
- **Notification buttons:** each approval carries two single-use codes inside the encrypted push message. A code is valid for 15 minutes, redeeming one cancels both, and it is cancelled when the approval is answered elsewhere. The access token is never stored in the service worker.
- **Push endpoints:** only the browsers' own push services (Google, Apple, Mozilla, Microsoft) are contacted.
- **Content:** the phone app sets a strict Content Security Policy and renders Markdown without raw HTML.

## How it works

- **Reading:** the extension tails the chat session journal (`workspaceStorage/<hash>/chatSessions/*.jsonl`) and takes live snapshots with `workbench.action.chat.export`, so streaming, tool calls and approvals appear within a few seconds. The transcript file is used as a fallback.
- **Sending:** `workbench.action.chat.open` with the prompt and mode, then polling until the request completes. Attachments are added first with `attachFiles`, followed by a short settle delay.
- **Approvals:** `workbench.action.chat.acceptTool` and `skipTool`. **Stop:** `workbench.action.chat.cancel`. **Steering:** the text is placed in the chat input and `workbench.action.chat.steerWithMessage` runs.

These are VS Code's internal command and file formats, not a public API, and they can change between versions. The extension was verified on VS Code 1.151.

## Project layout

```
src/
  extension.ts        activation and wiring
  copilot/            journal reading, live export, injector, approvals, fallback
  server/             HTTPS server, WebSocket hub, protocol, uploads, auth
  push/               web push, notifier, action codes
  net/                LAN address, certificates, Windows network profile
  ui/                 sidebar view
pwa/                  phone app (React 19, Vite 6, react-markdown)
test/                 vitest suite (128 tests)
assets/               extension icons
IMPL.md               implementation notes, findings and live-check results
```

## Limitations

- Question cards are display-only; there is no VS Code command to answer them. Press Stop and reply with a message, or answer in VS Code.
- There is no Edit mode chip (Agent, Ask and Plan only).
- A message sent while the PC is unreachable is not queued.
- The steer and approval commands act on the chat widget VS Code has focused, so a second chat widget or an editor-tab chat could receive them.
- Notification buttons are an Android Chrome feature; on iOS tapping a notification opens the app.
- Each VS Code window is a separate server and app address.

## Troubleshooting

- **Phone cannot connect:** check the network is Private, the firewall rule exists and the phone is on the same network or VPN. The sidebar log shows rejected connections.
- **Black screen:** the phone app bundle is broken; rebuild with `npm run package` (see build notes) and refresh the page.
- **Old page or icon after an update:** reload the VS Code window, refresh the phone page, and raise the extension version if VS Code keeps old files.
- **Diagnostics:** `%APPDATA%\Code\User\globalStorage\ducklingasa.my-copilot-remote\debug.log` records each prompt (`inject start ...`), the mode VS Code actually used and steering events. The sidebar log shows connections, notification buttons and push errors.
