import { isRequestDone, type ChatSession } from "./journal";
import type { LiveExporter } from "./exporter";

const MAX_AGE_MS = 30 * 60_000;

/**
 * A snapshot is worth streaming when its newest request is already tracked, or is a fresh turn still in progress.
 * Finished turns the emitter has never seen (another session in the widget) are ignored.
 */
export function isRelevantSnapshot(session: ChatSession, knows: (id: string | undefined) => boolean, now: number): boolean {
  const last = session.requests?.at(-1);
  if (!last) return false;
  if (knows(last.requestId)) return true;
  if (isRequestDone(last)) return false;
  return typeof last.timestamp !== "number" || now - last.timestamp < MAX_AGE_MS;
}

export interface WatcherDeps {
  exporter: Pick<LiveExporter, "export">;
  feed(session: ChatSession): void;
  knows(id: string | undefined): boolean;
  /** Polling only matters while a phone is connected. */
  active(): boolean;
  /** True while a phone-initiated prompt runs its own faster polling. */
  busy(): boolean;
  pollMs?: number;
}

/** Streams turns started on the PC (and approval prompts) to the phone without waiting for VS Code to save the chat. */
export class LiveWatcher {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(private readonly d: WatcherDeps) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.d.pollMs ?? 2000);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(): Promise<void> {
    if (this.running || !this.d.active() || this.d.busy()) return;
    this.running = true;
    try {
      const session = await this.d.exporter.export();
      if (session && isRelevantSnapshot(session, this.d.knows, Date.now())) this.d.feed(session);
    } catch {
      // a failed poll is retried on the next tick
    } finally {
      this.running = false;
    }
  }
}
