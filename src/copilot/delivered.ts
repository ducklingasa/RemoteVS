export type Source = "primary" | "fallback";

const MAX_ENTRIES = 300;
const MIN_PREFIX_LENGTH = 12;

/** Text reduced to its first letters and digits so differently rendered copies of one message compare equal. */
export function fingerprint(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 48);
}

interface TextEntry {
  kind: "user" | "agent";
  fp: string;
  source: Source;
  at: number;
  slot?: string;
}

/** Remembers what the phone has already been sent, whichever path sent it. */
export class DeliveredLedger {
  /** When the main (journal/export) path last produced any output. */
  lastPrimaryAt = 0;

  private entries: TextEntry[] = [];
  private readonly tools = new Map<string, { source: Source; complete: boolean }>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 15 * 60_000,
  ) {}

  touchPrimary(): void {
    this.lastPrimaryAt = this.now();
  }

  /** `slot` identifies a message that grows over time (a stream), so its entry is updated in place. */
  note(kind: "user" | "agent", text: string, source: Source, slot?: string): void {
    const fp = fingerprint(text);
    if (!fp) return;
    const t = this.now();
    const existing = slot ? this.entries.find((e) => e.slot === slot) : undefined;
    if (existing) {
      existing.fp = fp;
      existing.at = t;
      return;
    }
    this.entries.push({ kind, fp, source, at: t, slot });
    if (this.entries.length > MAX_ENTRIES) this.entries.shift();
  }

  has(kind: "user" | "agent", text: string, source?: Source): boolean {
    const fp = fingerprint(text);
    if (!fp) return false;
    const cutoff = this.now() - this.ttlMs;
    return this.entries.some((e) => {
      if (e.kind !== kind || e.at < cutoff || (source && e.source !== source)) return false;
      if (e.fp === fp) return true;
      const shorter = Math.min(e.fp.length, fp.length);
      return shorter >= MIN_PREFIX_LENGTH && (e.fp.startsWith(fp) || fp.startsWith(e.fp));
    });
  }

  noteTool(toolId: string, source: Source, complete: boolean): void {
    const prev = this.tools.get(toolId);
    this.tools.set(toolId, { source: prev?.source ?? source, complete: complete || (prev?.complete ?? false) });
    if (this.tools.size > MAX_ENTRIES) this.tools.delete(this.tools.keys().next().value as string);
  }

  tool(toolId: string): { source: Source; complete: boolean } | undefined {
    return this.tools.get(toolId);
  }
}
