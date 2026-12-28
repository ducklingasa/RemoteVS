import * as fs from "node:fs";
import * as path from "node:path";

export type TranscriptEvent =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string; final: boolean }
  | { kind: "toolStart"; toolId: string; name: string }
  | { kind: "toolEnd"; toolId: string; success: boolean };

/** Maps one line of Copilot's `transcripts/<session>.jsonl` to an event, or null when it is not interesting. */
export function parseTranscriptLine(line: string): TranscriptEvent | null {
  let o: { type?: unknown; data?: Record<string, unknown> };
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  const d = o.data ?? {};
  switch (o.type) {
    case "user.message":
      return typeof d.content === "string" && d.content.trim() ? { kind: "user", text: d.content } : null;
    case "assistant.message": {
      const text = typeof d.content === "string" ? d.content : "";
      if (!text.trim()) return null;
      const tools = Array.isArray(d.toolRequests) ? d.toolRequests.length : 0;
      return { kind: "assistant", text, final: tools === 0 };
    }
    case "tool.execution_start":
      return typeof d.toolCallId === "string" ? { kind: "toolStart", toolId: d.toolCallId, name: String(d.toolName ?? "tool") } : null;
    case "tool.execution_complete":
      return typeof d.toolCallId === "string" ? { kind: "toolEnd", toolId: d.toolCallId, success: d.success !== false } : null;
    default:
      return null;
  }
}

const POLL_MS = 250;
const SCAN_MS = 2000;

/** Follows the newest transcript file; only lines written after start are reported. */
export class TranscriptTailer {
  private file: string | null = null;
  private offset = 0;
  private pollTimer: NodeJS.Timeout | undefined;
  private scanTimer: NodeJS.Timeout | undefined;
  private reading = false;
  private first = true;

  constructor(
    private readonly dir: string,
    private readonly onEvent: (e: TranscriptEvent) => void,
  ) {}

  start(): void {
    this.scan();
    this.scanTimer = setInterval(() => this.scan(), SCAN_MS);
    this.pollTimer = setInterval(() => this.read(), POLL_MS);
  }

  dispose(): void {
    if (this.scanTimer) clearInterval(this.scanTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
  }

  /** Exposed for tests. */
  scan(): void {
    let newest: { f: string; m: number } | null = null;
    try {
      for (const n of fs.readdirSync(this.dir)) {
        if (!n.endsWith(".jsonl")) continue;
        const f = path.join(this.dir, n);
        const m = fs.statSync(f).mtimeMs;
        if (!newest || m > newest.m) newest = { f, m };
      }
    } catch {
      return;
    }
    if (!newest || newest.f === this.file) return;
    this.file = newest.f;
    // The file present at startup is history; a file that appears later is a new session to read in full.
    this.offset = this.first ? fs.statSync(newest.f).size : 0;
    this.first = false;
  }

  /** Exposed for tests. */
  read(): void {
    if (!this.file || this.reading) return;
    this.reading = true;
    try {
      const size = fs.statSync(this.file).size;
      if (size < this.offset) this.offset = 0;
      if (size === this.offset) return;
      const buf = Buffer.alloc(size - this.offset);
      const fd = fs.openSync(this.file, "r");
      try {
        fs.readSync(fd, buf, 0, buf.length, this.offset);
      } finally {
        fs.closeSync(fd);
      }
      let start = 0;
      for (;;) {
        const nl = buf.indexOf(10, start);
        if (nl < 0) break;
        if (nl > start) {
          const ev = parseTranscriptLine(buf.toString("utf8", start, nl));
          if (ev) this.onEvent(ev);
        }
        start = nl + 1;
      }
      this.offset += start;
    } catch {
      // file vanished or is mid-write; the next poll retries
    } finally {
      this.reading = false;
    }
  }
}
