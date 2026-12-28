import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import * as webpush from "web-push";
import { findLanAddresses } from "./net/lan";
import { ensureTls } from "./net/cert";
import { getNetworkProfiles } from "./net/winProfile";
import { CopilotLink } from "./copilot/copilotLink";
import { confirmCommand } from "./copilot/confirm";
import { DeliveredLedger } from "./copilot/delivered";
import { EchoGuard } from "./copilot/echo";
import { LiveExporter } from "./copilot/exporter";
import { TranscriptFallback } from "./copilot/fallback";
import { Injector } from "./copilot/inject";
import { ensureRequestIds } from "./copilot/journal";
import { LiveWatcher } from "./copilot/liveWatcher";
import { SessionIndex } from "./copilot/sessions";
import { sessionsDirFor } from "./copilot/sessionLocator";
import { TranscriptTailer } from "./copilot/transcript";
import { Notifier } from "./push/notifier";
import { ActionCodeStore } from "./push/actionCodes";
import { PushManager, type PushStore, type VapidKeys } from "./push/pushManager";
import { generateToken } from "./server/auth";
import { startServer, type RunningServer } from "./server/httpServer";
import { UploadStore } from "./server/uploads";
import { WsHub } from "./server/wsHub";
import { QrView } from "./ui/qrView";

const TOKEN_KEY = "my-copilot-remote.token";
const VAPID_SECRET = "my-copilot-remote.vapidKeys";
const SUBS_KEY = "my-copilot-remote.pushSubscriptions";

let running: RunningServer | undefined;
let hub: WsHub | undefined;
let link: CopilotLink | undefined;
let liveWatcher: LiveWatcher | undefined;
let transcriptTailer: TranscriptTailer | undefined;
let fallback: TranscriptFallback | undefined;

export async function activate(ctx: vscode.ExtensionContext): Promise<void> {
  const view = new QrView();
  const workspaceName = vscode.workspace.workspaceFolders?.[0]?.name ?? vscode.workspace.name ?? "Workspace";
  let token = ctx.globalState.get<string>(TOKEN_KEY) ?? generateToken();
  await ctx.globalState.update(TOKEN_KEY, token);

  let pairingUrl: string | null = null;
  let caUrl: string | null = null;

  hub = new WsHub();
  hub.workspace = workspaceName;
  const uploads = new UploadStore(path.join(ctx.globalStorageUri.fsPath, "uploads"));
  const pushStore: PushStore = {
    loadKeys: async () => {
      const raw = await ctx.secrets.get(VAPID_SECRET);
      try {
        return raw ? (JSON.parse(raw) as VapidKeys) : undefined;
      } catch {
        return undefined;
      }
    },
    saveKeys: async (k) => ctx.secrets.store(VAPID_SECRET, JSON.stringify(k)),
    loadSubs: () => ctx.globalState.get(SUBS_KEY, []),
    saveSubs: async (s) => ctx.globalState.update(SUBS_KEY, s),
  };
  const push = await PushManager.create(pushStore, webpush);
  push.onError((m) => view.addLog(m));
  hub.vapidPublicKey = push.publicKey;
  const notifyConfig = () => vscode.workspace.getConfiguration("myCopilotRemote");
  const actionCodes = new ActionCodeStore();
  const notifier = new Notifier({
    push,
    actionCodes,
    enabled: () => notifyConfig().get<boolean>("notifications", true),
    minTurnMs: () => notifyConfig().get<number>("notifyMinTurnSeconds", 8) * 1000,
  });
  hub.onOutgoing((m) => notifier.consider(m));

  hub.start();
  hub.onConnectionCount((n) => {
    view.setPhoneConnected(n > 0);
    view.addLog(n > 0 ? `Phone connected (${n}).` : "Phone disconnected.");
  });
  const echo = new EchoGuard();
  const ledger = new DeliveredLedger();
  let injector: Injector | undefined;
  let watcher: LiveWatcher | undefined;
  let sessions: SessionIndex | undefined;
  const debugFile = path.join(ctx.globalStorageUri.fsPath, "debug.log");
  const debug = (line: string) => {
    try {
      fs.appendFileSync(debugFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // diagnostics must never break the flow
    }
  };
  if (ctx.storageUri) {
    const dir = sessionsDirFor(ctx.storageUri.fsPath);
    const l = new CopilotLink(hub, dir, echo, ledger, (line) => view.addLog(line));
    link = l;
    l.start();
    fallback = new TranscriptFallback({ hub, ledger });
    transcriptTailer = new TranscriptTailer(
      path.join(path.dirname(ctx.storageUri.fsPath), "GitHub.copilot-chat", "transcripts"),
      (ev) => fallback?.handle(ev),
    );
    transcriptTailer.start();
    sessions = new SessionIndex(dir);
    const api = {
      exec: (command: string, ...args: unknown[]) => Promise.resolve(vscode.commands.executeCommand(command, ...args)),
      uriFor: (file: string) => vscode.Uri.file(file),
      writeClipboard: (text: string) => Promise.resolve(vscode.env.clipboard.writeText(text)),
      notify: (m: string) => void vscode.window.showInformationMessage(`My Copilot Remote: ${m}`),
    };
    fs.mkdirSync(ctx.globalStorageUri.fsPath, { recursive: true });
    const exporter = new LiveExporter(api, ctx.globalStorageUri.fsPath, debug);
    const inj = new Injector({
      api,
      echo,
      exporter,
      feed: (s) => l.feed(s),
      finish: () => l.finishLive(),
      log: (line) => view.addLog(line),
      warn: (text) => hub?.sendToPhone({ type: "SYSTEM_MESSAGE", text }),
      debug,
    });
    injector = inj;
    watcher = new LiveWatcher({
      exporter,
      feed: (s) => l.feed(ensureRequestIds(s)),
      knows: (id) => l.knows(id),
      active: () => (hub?.connectedCount ?? 0) > 0,
      busy: () => inj.busy,
    });
    watcher.start();
    liveWatcher = watcher;
  } else {
    view.addLog("No workspace storage: open a folder to mirror Copilot chat.");
  }

  hub.onPhoneMessage((msg, reply) => {
    if (msg.type === "PHONE_CONNECT") {
      reply({ type: "AGENT_LIST", agents: ["GitHub Copilot"], active: "GitHub Copilot", workspace: workspaceName });
      if (sessions) reply({ type: "AGENT_SESSION_LIST", sessions: sessions.list(link?.liveFile) });
      // A phone that connects mid-turn would otherwise show an idle chat and no Stop button.
      if (link?.busy) reply({ type: "COPILOT_TYPING" });
    } else if (msg.type === "PHONE_STOP") {
      view.addLog("Phone asked to stop the current request.");
      Promise.resolve(vscode.commands.executeCommand("workbench.action.chat.cancel")).catch((e) =>
        view.addLog(`Stop failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    } else if (msg.type === "PHONE_LIST_SESSIONS") {
      reply({ type: "AGENT_SESSION_LIST", sessions: sessions?.list(link?.liveFile) ?? [] });
    } else if (msg.type === "PHONE_VIEW_SESSION") {
      reply({ type: "AGENT_SESSION_VIEW", id: msg.id, ...(sessions?.view(msg.id) ?? { error: "No session store." }) });
    } else if (msg.type === "PHONE_PUSH_SUBSCRIBE") {
      if (!push.addSubscription(msg.subscription)) view.addLog("Push: ignored a subscription from an unsupported push service.");
    } else if (msg.type === "PHONE_PUSH_UNSUBSCRIBE") {
      push.removeSubscription(msg.endpoint);
    } else if (msg.type === "PHONE_PUSH_TEST") {
      view.addLog(`Sending a test notification to ${push.count} device(s).`);
      void push.notify({ title: "My Copilot Remote", body: "Notifications are working.", tag: "test", force: true });
    } else if (msg.type === "PHONE_CONFIRM") {
      const command = confirmCommand(msg.button);
      view.addLog(`Phone ${command.endsWith("skipTool") ? "skipped" : "approved"} a tool call.`);
      Promise.resolve(vscode.commands.executeCommand(command)).catch((e) =>
        view.addLog(`Confirm failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    } else if (msg.type === "PHONE_MESSAGE") {
      if (!injector) {
        reply({ type: "SYSTEM_MESSAGE", text: "No workspace is open in VS Code, so the message cannot be sent." });
        return;
      }
      view.addLog(`Phone message: ${msg.text.slice(0, 60)}`);
      const attached = uploads.resolve(msg.attachments ?? []);
      if (attached.missing > 0) {
        reply({ type: "SYSTEM_MESSAGE", text: `${attached.missing} attachment(s) are no longer available and were skipped.` });
      }
      ledger.note("user", msg.text, "primary");
      hub?.sendToPhone({ type: "USER_MESSAGE", text: msg.text });
      hub?.sendToPhone({ type: "COPILOT_TYPING" });
      const steering = !!(link?.busy || injector.busy);
      const sending = steering
        ? injector.steer(msg.text, attached.paths).catch((e) => {
            view.addLog(`Steer failed (${e instanceof Error ? e.message : String(e)}); queuing the message instead.`);
            return injector!.inject(msg.text, msg.mode, attached.paths);
          })
        : injector.inject(msg.text, msg.mode, attached.paths);
      if (steering) view.addLog("Copilot is busy: steering the running request.");
      sending.catch((e) => {
        const text = e instanceof Error ? e.message : String(e);
        view.addLog(`Inject failed: ${text}`);
        hub?.sendToPhone({ type: "SYSTEM_MESSAGE", text: `Could not send to Copilot: ${text}` });
        hub?.sendToPhone({ type: "COPILOT_DONE" });
      });
    }
  });

  async function start(): Promise<void> {
    const ips = findLanAddresses();
    if (ips.length === 0) {
      view.addLog("No LAN address found; the phone cannot connect.");
      view.setWarning("No LAN address found.");
      return;
    }
    view.addLog("Preparing certificates…");
    const tls = await ensureTls(path.join(ctx.globalStorageUri.fsPath, "tls"), ips);
    if (tls.leafRegenerated) view.addLog(`Issued server certificate for ${ips.join(", ")}.`);

    const first = vscode.workspace.getConfiguration("myCopilotRemote").get<number>("port", 3000);
    running = await startServer(
      {
        tls,
        caDer: tls.caDer,
        pwaDir: path.join(ctx.extensionPath, "dist", "pwa"),
        getToken: () => token,
        hub: hub!,
        uploads,
        onAction: (code) => {
          const hit = actionCodes.redeem(code);
          if (!hit) return { ok: false, message: "This approval is no longer pending." };
          const command = confirmCommand(hit.action === "skip" ? "Skip" : "Allow");
          view.addLog(`Notification button: ${hit.action} a tool call.`);
          Promise.resolve(vscode.commands.executeCommand(command)).catch((e) =>
            view.addLog(`Confirm failed: ${e instanceof Error ? e.message : String(e)}`),
          );
          return { ok: true, message: hit.action === "skip" ? "Skipped." : "Allowed." };
        },
        log: (l) => view.addLog(l),
      },
      first,
    );
    const origin = `https://${ips[0]}:${running.port}`;
    pairingUrl = `${origin}/?t=${token}`;
    caUrl = `${origin}/ca.crt`;
    await view.setUrls(pairingUrl, caUrl);
    view.addLog(`Listening on ${origin}`);

    const profiles = await getNetworkProfiles();
    const pub = profiles.find((p) => p.category === "Public");
    view.setWarning(
      pub ? `Network "${pub.name}" is Public. Windows Firewall may block your phone; switch it to Private.` : null,
    );
  }

  async function stop(): Promise<void> {
    await running?.close();
    running = undefined;
    await view.setUrls(null, null);
  }

  async function restart(): Promise<void> {
    await stop();
    await start().catch((e) => view.addLog(`Start failed: ${e instanceof Error ? e.message : String(e)}`));
  }

  async function copy(text: string | null, what: string): Promise<void> {
    if (!text) {
      void vscode.window.showWarningMessage("My Copilot Remote: server is not running.");
      return;
    }
    await vscode.env.clipboard.writeText(text);
    void vscode.window.showInformationMessage(`${what} copied.`);
  }

  async function rotateToken(): Promise<void> {
    token = generateToken();
    await ctx.globalState.update(TOKEN_KEY, token);
    actionCodes.clear();
    hub?.closeAll(4401, "token rotated");
    if (running && caUrl) {
      pairingUrl = `${new URL(caUrl).origin}/?t=${token}`;
      await view.setUrls(pairingUrl, caUrl);
    }
    view.addLog("Access token rotated; phones must re-scan.");
  }

  const actions = {
    copyUrl: () => copy(pairingUrl, "Pairing URL"),
    copyCaUrl: () => copy(caUrl, "Certificate URL"),
    restart,
    rotateToken,
  };
  view.onAction((a) => void actions[a]());

  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider(QrView.viewId, view, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("myCopilotRemote.showQR", () =>
      vscode.commands.executeCommand("myCopilotRemote.qrView.focus"),
    ),
    vscode.commands.registerCommand("myCopilotRemote.copyUrl", actions.copyUrl),
    vscode.commands.registerCommand("myCopilotRemote.copyCaUrl", actions.copyCaUrl),
    vscode.commands.registerCommand("myCopilotRemote.restart", actions.restart),
    vscode.commands.registerCommand("myCopilotRemote.rotateToken", actions.rotateToken),
  );

  await start().catch((e) => view.addLog(`Start failed: ${e instanceof Error ? e.message : String(e)}`));
}

export async function deactivate(): Promise<void> {
  transcriptTailer?.dispose();
  fallback?.dispose();
  liveWatcher?.dispose();
  link?.dispose();
  hub?.dispose();
  await running?.close();
}
