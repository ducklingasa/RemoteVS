import * as fs from "node:fs";
import * as path from "node:path";
import type { ServerMessage } from "../server/protocol";
import type { WsHub } from "../server/wsHub";
import { renderBlocks } from "./blocks";
import type { EchoGuard } from "./echo";
import type { DeliveredLedger } from "./delivered";
import { requestText, type ChatSession } from "./journal";
import { JournalTailer } from "./journalTailer";
import { LiveEmitter } from "./liveEmitter";
import { newestSessionFile } from "./sessionLocator";

const SCAN_MS = 750;
const SEED_TURNS = 3;

/** Seeds the phone's replay buffer with the last few turns, including one still in progress. */
export function seedMessages(session: ChatSession): ServerMessage[] {
  const out: ServerMessage[] = [];
  const turns = (session.requests ?? []).slice(-SEED_TURNS);
  for (const r of turns) {
    const user = requestText(r);
    if (user) out.push({ type: "USER_MESSAGE", text: user });
    const text = renderBlocks(r.response ?? [])
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("\n\n");
    if (text) out.push({ type: "AGENT_MESSAGE", text });
  }
  return out;
}

/** Mirrors the newest Copilot chat session in a workspace to the phone. */
export class CopilotLink {
  private tailer: JournalTailer | undefined;
  private emitter: LiveEmitter | undefined;
  private scanTimer: NodeJS.Timeout | undefined;
  private dirWatcher: fs.FSWatcher | undefined;
  private reportedEmpty = false;

  constructor(
    private readonly hub: WsHub,
    private readonly sessionsDir: string,
    private readonly echo: EchoGuard,
    private readonly ledger: DeliveredLedger,
    private readonly log: (line: string) => void,
  ) {
    this.emitter = this.newEmitter();
    this.emitter.baseline({ requests: [] });
  }

  start(): void {
    this.scan();
    this.scanTimer = setInterval(() => this.scan(), SCAN_MS);
    try {
      this.dirWatcher = fs.watch(this.sessionsDir, { persistent: false }, () => this.scan());
    } catch {
      // directory may not exist yet; the timer keeps looking
    }
  }

  dispose(): void {
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.dirWatcher?.close();
    this.detach();
  }

  private scan(): void {
    const file = newestSessionFile(this.sessionsDir);
    if (!file) {
      if (!this.reportedEmpty) {
        this.reportedEmpty = true;
        this.log("No Copilot chat session found in this workspace yet.");
      }
      return;
    }
    this.reportedEmpty = false;
    if (file === this.tailer?.file) return;
    this.attach(file);
  }

  /** Streams a snapshot taken outside the journal (e.g. a live chat export) to the phone. */
  feed(session: ChatSession): void {
    this.emitter?.update(session);
  }

  knows(requestId: string | undefined): boolean {
    return this.emitter?.knows(requestId) ?? false;
  }

  /** True while Copilot is working on the newest request. */
  get busy(): boolean {
    return this.emitter?.isBusy() ?? false;
  }

  /** The session file currently being mirrored. */
  get liveFile(): string | undefined {
    return this.tailer?.file;
  }

  finishLive(): void {
    this.emitter?.finish();
  }

  private newEmitter(): LiveEmitter {
    const { ledger } = this;
    const streams = new Map<string, string>();
    return new LiveEmitter(
      {
        send: (m) => {
          ledger.touchPrimary();
          if (m.type === "USER_MESSAGE") ledger.note("user", m.text, "primary");
          else if (m.type === "TOOL_CALL") ledger.noteTool(m.toolId, "primary", m.isComplete);
          this.hub.sendToPhone(m);
        },
        streamSet: (id, t) => {
          ledger.touchPrimary();
          streams.set(id, t);
          ledger.note("agent", t, "primary", id);
          this.hub.streamSet(id, t);
        },
        streamChunk: (id, t) => {
          ledger.touchPrimary();
          const full = (streams.get(id) ?? "") + t;
          streams.set(id, full);
          ledger.note("agent", full, "primary", id);
          this.hub.streamChunk(id, t);
        },
        streamEnd: (id) => {
          ledger.touchPrimary();
          this.hub.streamEnd(id);
        },
      },
      { isEcho: (t) => this.echo.consume(t), deliveredByFallback: (kind, t) => ledger.has(kind, t, "fallback") },
    );
  }

  private attach(file: string): void {
    this.detach();
    this.hub.resetConversation();
    const emitter = this.newEmitter();
    this.emitter = emitter;
    this.tailer = new JournalTailer(file, {
      onBaseline: (s) => {
        emitter.baseline(s);
        this.hub.seedHistory(seedMessages(s));
      },
      onUpdate: (s) => emitter.update(s),
    });
    this.log(`Watching Copilot session ${path.basename(file)}`);
    this.tailer.start();
  }

  private detach(): void {
    this.tailer?.stop();
    this.emitter?.dispose();
    this.tailer = undefined;
    this.emitter = undefined;
  }
}
