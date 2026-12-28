import { WebSocket } from "ws";
import { parsePhoneMessage, type PhoneMessage, type ServerMessage } from "./protocol";

const HISTORY_MAX = 200;
const HEARTBEAT_MS = 5000;

// Transient or per-connection messages that must not be replayed.
const NOT_IN_HISTORY = new Set<ServerMessage["type"]>([
  "AGENT_STREAM_START",
  "AGENT_STREAM_SET",
  "AGENT_STREAM_CHUNK",
  "AGENT_STREAM_END",
  "AGENT_LIST",
  "AGENT_SESSION_LIST",
  "AGENT_SESSION_VIEW",
  "COPILOT_TYPING",
  "COPILOT_DONE",
  "CONNECTED_ACK",
  "HISTORY_REPLAY",
]);

type Client = WebSocket & { alive?: boolean };
type PhoneHandler = (msg: PhoneMessage, reply: (m: ServerMessage) => void) => void;

export class WsHub {
  workspace: string | null = null;
  vapidPublicKey: string | null = null;

  private readonly clients = new Set<Client>();
  private history: ServerMessage[] = [];
  private activeStreamId: string | null = null;
  private activeStreamText = "";
  private readonly phoneHandlers: PhoneHandler[] = [];
  private readonly countHandlers: Array<(n: number) => void> = [];
  private readonly outgoingHandlers: Array<(m: ServerMessage) => void> = [];
  private heartbeat: NodeJS.Timeout | undefined;

  get connectedCount(): number {
    return this.clients.size;
  }

  onPhoneMessage(h: PhoneHandler): void {
    this.phoneHandlers.push(h);
  }

  onConnectionCount(h: (n: number) => void): void {
    this.countHandlers.push(h);
  }

  /** Observes everything sent to phones, including finished streamed answers as AGENT_MESSAGE. */
  onOutgoing(h: (m: ServerMessage) => void): void {
    this.outgoingHandlers.push(h);
  }

  private observe(m: ServerMessage): void {
    for (const h of this.outgoingHandlers) h(m);
  }

  start(): void {
    this.heartbeat = setInterval(() => {
      for (const c of this.clients) {
        if (c.alive === false) {
          c.terminate();
          this.remove(c);
        } else {
          c.alive = false;
          c.ping();
        }
      }
    }, HEARTBEAT_MS);
  }

  attach(ws: WebSocket): void {
    const c = ws as Client;
    c.alive = true;
    (c as unknown as { _socket?: { setNoDelay(v: boolean): void } })._socket?.setNoDelay(true);
    this.clients.add(c);
    this.notifyCount();
    c.on("pong", () => {
      c.alive = true;
    });
    c.on("message", (data) => this.handleIncoming(c, data.toString()));
    c.on("close", () => this.remove(c));
    c.on("error", () => this.remove(c));
  }

  sendToPhone(msg: ServerMessage): void {
    const m = { ...msg, timestamp: msg.timestamp ?? Date.now() } as ServerMessage;
    this.pushHistory(m);
    this.broadcast(m);
    this.observe(m);
  }

  /** Forgets the replay buffer, e.g. when Copilot switches to another session. */
  resetConversation(): void {
    this.history = [];
    this.activeStreamId = null;
    this.activeStreamText = "";
  }

  /** Adds messages to the replay buffer only; connected phones are not notified. */
  seedHistory(msgs: ServerMessage[]): void {
    for (const m of msgs) this.pushHistory({ ...m, timestamp: m.timestamp ?? Date.now() } as ServerMessage);
  }

  streamSet(streamId: string, text: string): void {
    this.activeStreamId = streamId;
    this.activeStreamText = text;
    this.broadcast({ type: "AGENT_STREAM_SET", streamId, text, timestamp: Date.now() });
  }

  streamChunk(streamId: string, text: string): void {
    if (this.activeStreamId !== streamId) return this.streamSet(streamId, text);
    this.activeStreamText += text;
    this.broadcast({ type: "AGENT_STREAM_CHUNK", streamId, text, timestamp: Date.now() });
  }

  streamEnd(streamId: string): void {
    if (this.activeStreamId === streamId && this.activeStreamText) {
      const done: ServerMessage = { type: "AGENT_MESSAGE", text: this.activeStreamText, streamId, timestamp: Date.now() };
      this.pushHistory(done);
      this.observe(done);
    }
    this.broadcast({ type: "AGENT_STREAM_END", streamId, timestamp: Date.now() });
    if (this.activeStreamId === streamId) {
      this.activeStreamId = null;
      this.activeStreamText = "";
    }
  }

  broadcast(msg: ServerMessage): void {
    const data = JSON.stringify(msg);
    for (const c of this.clients) if (c.readyState === WebSocket.OPEN) c.send(data);
  }

  closeAll(code: number, reason: string): void {
    for (const c of this.clients) c.close(code, reason);
  }

  dispose(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.closeAll(1001, "server stopping");
    this.clients.clear();
  }

  private remove(c: Client): void {
    if (this.clients.delete(c)) this.notifyCount();
  }

  private notifyCount(): void {
    for (const h of this.countHandlers) h(this.clients.size);
  }

  private send(c: Client, msg: ServerMessage): void {
    if (c.readyState === WebSocket.OPEN) c.send(JSON.stringify({ ...msg, timestamp: msg.timestamp ?? Date.now() }));
  }

  private handleIncoming(c: Client, raw: string): void {
    const msg = parsePhoneMessage(raw);
    if (!msg) return;
    if (msg.type === "PHONE_CONNECT") {
      // The handshake reply must be the first thing a new phone receives.
      this.send(c, { type: "CONNECTED_ACK", workspace: this.workspace, vapidPublicKey: this.vapidPublicKey });
      if (this.history.length > 0) this.send(c, { type: "HISTORY_REPLAY", messages: this.history });
      if (this.activeStreamId) {
        this.send(c, { type: "AGENT_STREAM_SET", streamId: this.activeStreamId, text: this.activeStreamText });
      }
    }
    for (const h of this.phoneHandlers) h(msg, (m) => this.send(c, m));
  }

  private pushHistory(m: ServerMessage): void {
    if (NOT_IN_HISTORY.has(m.type)) return;
    if (m.type === "TOOL_CALL") {
      const i = this.history.findIndex((h) => h.type === "TOOL_CALL" && h.toolId === m.toolId);
      if (i >= 0) {
        this.history[i] = m;
        return;
      }
    }
    if (m.type === "AGENT_MESSAGE") {
      for (let i = this.history.length - 1; i >= 0; i--) {
        const prev = this.history[i];
        if (prev?.type === "AGENT_MESSAGE") {
          if (prev.text === m.text) return;
          break;
        }
      }
    }
    this.history.push(m);
    if (this.history.length > HISTORY_MAX) this.history.shift();
  }
}
