import type { PhoneMessage, ServerMessage } from "../../src/server/protocol";

export type Status = "connecting" | "connected" | "disconnected";

const TOKEN_KEY = "my-copilot-remote.token";

/** Reads the token from the pairing URL (then strips it) or from storage. */
export function loadToken(): string | null {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get("t");
  if (fromUrl) {
    localStorage.setItem(TOKEN_KEY, fromUrl);
    url.searchParams.delete("t");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
    return fromUrl;
  }
  return localStorage.getItem(TOKEN_KEY);
}

export class WsClient {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private timer: number | undefined;
  private closed = false;

  constructor(
    private readonly token: string,
    private readonly onMessage: (m: ServerMessage) => void,
    private readonly onStatus: (s: Status) => void,
  ) {
    const wake = () => {
      if (document.visibilityState === "visible") this.open();
    };
    // Timers are throttled in background tabs, so reconnect as soon as the page returns.
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    window.addEventListener("pageshow", wake);
  }

  start(): void {
    this.open();
  }

  send(m: PhoneMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  stop(): void {
    this.closed = true;
    window.clearTimeout(this.timer);
    this.ws?.close();
  }

  private open(): void {
    if (this.closed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      // A backgrounded socket can be dead without a close event; the heartbeat will drop it.
      if (this.ws.readyState === WebSocket.OPEN) return;
    }
    window.clearTimeout(this.timer);
    this.detach();
    this.onStatus("connecting");
    const ws = new WebSocket(`wss://${location.host}/ws?t=${encodeURIComponent(this.token)}`);
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.onStatus("connected");
      ws.send(JSON.stringify({ type: "PHONE_CONNECT" } satisfies PhoneMessage));
    };
    ws.onmessage = (ev) => {
      try {
        this.onMessage(JSON.parse(String(ev.data)) as ServerMessage);
      } catch {
        // ignore malformed frames
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.onStatus("disconnected");
      const delay = Math.min(10_000, 500 * 2 ** this.attempt++);
      this.timer = window.setTimeout(() => this.open(), delay);
    };
  }

  private detach(): void {
    if (!this.ws) return;
    this.ws.onopen = this.ws.onmessage = this.ws.onclose = null;
    this.ws.close();
    this.ws = null;
  }
}
