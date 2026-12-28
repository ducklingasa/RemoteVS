import * as fs from "node:fs";
import * as path from "node:path";
import { applyEntry, type ChatSession } from "./journal";

export interface TailerHandlers {
  /** Called once with the fully replayed session; nothing in it should be emitted. */
  onBaseline(session: ChatSession): void;
  /** Called after each batch of new journal lines (or a rewritten snapshot). */
  onUpdate(session: ChatSession): void;
}

const POLL_MS = 250;

/** Follows a VS Code chat session file (`.jsonl` mutation journal or `.json` snapshot). */
export class JournalTailer {
  private root: ChatSession | null = null;
  private offset = 0;
  private lastSize = -1;
  private lastMtime = 0;
  private started = false;
  private timer: NodeJS.Timeout | undefined;
  private watcher: fs.FSWatcher | undefined;
  private readonly isSnapshotFile: boolean;

  constructor(
    readonly file: string,
    private readonly handlers: TailerHandlers,
  ) {
    this.isSnapshotFile = path.extname(file).toLowerCase() === ".json";
  }

  start(): void {
    this.poll();
    this.timer = setInterval(() => this.poll(), POLL_MS);
    try {
      this.watcher = fs.watch(this.file, { persistent: false }, () => this.poll());
    } catch {
      // polling alone is enough
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.watcher?.close();
    this.timer = undefined;
    this.watcher = undefined;
  }

  /** Reads whatever changed since the last call. Exposed for tests. */
  poll(): void {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      return;
    }
    if (st.size === this.lastSize && st.mtimeMs === this.lastMtime) return;
    this.lastSize = st.size;
    this.lastMtime = st.mtimeMs;

    let applied = 1;
    if (this.isSnapshotFile) {
      if (!this.readSnapshot()) return;
    } else {
      if (st.size < this.offset) {
        // VS Code compacted the journal into a fresh snapshot.
        this.offset = 0;
        this.root = null;
      }
      applied = this.readNewLines(st.size);
    }

    if (!this.root) return;
    if (!this.started) {
      this.started = true;
      this.handlers.onBaseline(this.root);
    } else if (applied > 0) {
      this.handlers.onUpdate(this.root);
    }
  }

  private readSnapshot(): boolean {
    try {
      this.root = JSON.parse(fs.readFileSync(this.file, "utf8")) as ChatSession;
      return true;
    } catch {
      return false; // mid-write; try again next poll
    }
  }

  private readNewLines(size: number): number {
    if (size <= this.offset) return 0;
    const buf = Buffer.alloc(size - this.offset);
    const fd = fs.openSync(this.file, "r");
    try {
      fs.readSync(fd, buf, 0, buf.length, this.offset);
    } finally {
      fs.closeSync(fd);
    }

    let start = 0;
    let applied = 0;
    for (;;) {
      const nl = buf.indexOf(10, start);
      if (nl < 0) break;
      if (nl > start) {
        this.applyLine(buf.toString("utf8", start, nl));
        applied++;
      }
      start = nl + 1;
    }
    // A tiny file may hold one complete entry with no trailing newline.
    if (this.offset === 0 && start === 0 && buf.length > 0) {
      const text = buf.toString("utf8");
      try {
        JSON.parse(text);
        this.applyLine(text);
        applied++;
        start = buf.length;
      } catch {
        // partial line; wait for more
      }
    }
    this.offset += start;
    return applied;
  }

  private applyLine(line: string): void {
    try {
      this.root = applyEntry(this.root, JSON.parse(line));
    } catch {
      // skip malformed or unexpected entries
    }
  }
}
