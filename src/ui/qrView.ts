import * as vscode from "vscode";
import * as QRCode from "qrcode";

export type QrAction = "copyUrl" | "copyCaUrl" | "restart" | "rotateToken";

interface ViewState {
  pairingUrl: string | null;
  caUrl: string | null;
  qr: string | null;
  phoneConnected: boolean;
  warning: string | null;
  log: string[];
}

export class QrView implements vscode.WebviewViewProvider {
  static readonly viewId = "myCopilotRemote.qrView";

  private view: vscode.WebviewView | undefined;
  private readonly state: ViewState = {
    pairingUrl: null,
    caUrl: null,
    qr: null,
    phoneConnected: false,
    warning: null,
    log: [],
  };
  private actionHandler: (a: QrAction) => void = () => {};

  onAction(h: (a: QrAction) => void): void {
    this.actionHandler = h;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.html();
    view.webview.onDidReceiveMessage((m: { type?: string }) => {
      if (m.type === "ready") this.push();
      else if (m.type === "copyUrl" || m.type === "copyCaUrl" || m.type === "restart" || m.type === "rotateToken") {
        this.actionHandler(m.type);
      }
    });
  }

  async setUrls(pairingUrl: string | null, caUrl: string | null): Promise<void> {
    this.state.pairingUrl = pairingUrl;
    this.state.caUrl = caUrl;
    this.state.qr = pairingUrl ? await QRCode.toDataURL(pairingUrl, { width: 220, margin: 1 }) : null;
    this.push();
  }

  setPhoneConnected(v: boolean): void {
    this.state.phoneConnected = v;
    this.push();
  }

  setWarning(w: string | null): void {
    this.state.warning = w;
    this.push();
  }

  addLog(line: string): void {
    const stamp = new Date().toLocaleTimeString();
    this.state.log.push(`${stamp} ${line}`);
    if (this.state.log.length > 50) this.state.log.shift();
    this.push();
  }

  private push(): void {
    void this.view?.webview.postMessage({ type: "state", state: this.state });
  }

  private html(): string {
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    return /* html */ `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
:root{--accent:#0a84ff;--card:color-mix(in srgb,var(--vscode-foreground) 6%,transparent);--border:color-mix(in srgb,var(--vscode-foreground) 12%,transparent);--muted:var(--vscode-descriptionForeground)}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:var(--vscode-font-family);font-size:13px;line-height:1.45;color:var(--vscode-foreground);padding:14px 13px 20px}
.pill{display:inline-flex;align-items:center;gap:6px;padding:6px 11px;border-radius:999px;font-size:11px;font-weight:600;background:var(--card);border:1px solid var(--border);margin-bottom:12px}
.dot{width:7px;height:7px;border-radius:50%;background:#ff6b6b}
.pill.on{color:#30d158}.pill.on .dot{background:#30d158}
.card{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:14px;margin-bottom:12px}
.qr{width:176px;height:176px;margin:0 auto 10px;background:#fff;border-radius:14px;padding:10px;display:flex;align-items:center;justify-content:center}
.qr img{width:100%;height:100%}
.qr span{color:#8a8f98;font-size:11px}
.label{font-size:10.5px;font-weight:600;text-transform:uppercase;letter-spacing:.6px;color:var(--muted);margin-bottom:6px}
.steps{padding-left:18px;color:var(--muted);font-size:12px}
.steps b{color:var(--vscode-foreground)}
code{font-family:var(--vscode-editor-font-family);font-size:11px;word-break:break-all}
.row{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}
button{flex:1;min-width:80px;height:30px;border:1px solid var(--border);border-radius:8px;cursor:pointer;background:color-mix(in srgb,var(--vscode-foreground) 8%,transparent);color:var(--vscode-foreground);font:inherit;font-weight:600;font-size:12px}
button.primary{background:var(--accent);border:none;color:#fff}
.warn{background:color-mix(in srgb,#ffb020 16%,transparent);border:1px solid color-mix(in srgb,#ffb020 40%,transparent);border-radius:10px;padding:9px 11px;margin-bottom:12px;font-size:12px}
details summary{cursor:pointer;font-size:11px;font-weight:600;color:var(--muted)}
#log{margin-top:8px;max-height:150px;overflow:auto;font-family:var(--vscode-editor-font-family);font-size:10.5px;color:var(--muted);white-space:pre-wrap}
.hide{display:none}
</style></head><body>
<span id="pill" class="pill"><span class="dot"></span><span id="pillText">Phone disconnected</span></span>
<div id="warn" class="warn hide"></div>
<div class="card" style="text-align:center">
  <div class="qr"><img id="qrImg" class="hide" alt="QR code"><span id="qrPh">Starting server…</span></div>
  <div class="row"><button class="primary" id="copyUrl">Copy pairing URL</button></div>
</div>
<div class="card">
  <div class="label">First time on this phone</div>
  <ol class="steps">
    <li>Open <code id="caUrl">…</code> and install the certificate (<b>CA certificate</b> on Android; install the profile, then enable it under Certificate Trust Settings on iOS).</li>
    <li>Scan the QR code above.</li>
  </ol>
  <div class="row"><button id="copyCa">Copy certificate URL</button></div>
</div>
<div class="row" style="margin:0 0 12px"><button id="restart">Restart server</button><button id="rotate">Rotate token</button></div>
<details><summary>Activity</summary><div id="log"></div></details>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
for (const id of ["copyUrl","copyCa","restart","rotate"]) {
  $(id).addEventListener("click", () => vscode.postMessage({ type: id === "copyCa" ? "copyCaUrl" : id === "rotate" ? "rotateToken" : id }));
}
window.addEventListener("message", (ev) => {
  if (ev.data.type !== "state") return;
  const s = ev.data.state;
  $("pill").className = "pill" + (s.phoneConnected ? " on" : "");
  $("pillText").textContent = s.phoneConnected ? "Phone connected" : "Phone disconnected";
  $("qrImg").classList.toggle("hide", !s.qr);
  $("qrPh").classList.toggle("hide", !!s.qr);
  if (s.qr) $("qrImg").src = s.qr;
  $("caUrl").textContent = s.caUrl || "…";
  $("warn").classList.toggle("hide", !s.warning);
  $("warn").textContent = s.warning || "";
  $("log").textContent = s.log.join("\\n");
});
vscode.postMessage({ type: "ready" });
</script></body></html>`;
  }
}
