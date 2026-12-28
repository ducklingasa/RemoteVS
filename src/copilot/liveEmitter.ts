import type { ServerMessage } from "../server/protocol";
import { renderBlocks, type Block } from "./blocks";
import { isRequestDone, requestText, type ChatRequest, type ChatSession } from "./journal";

export interface Sink {
  send(msg: ServerMessage): void;
  streamSet(id: string, text: string): void;
  streamChunk(id: string, text: string): void;
  streamEnd(id: string): void;
}

export interface EmitterOptions {
  doneDelayMs?: number;
  /** A tool must look "waiting for approval" this long before the phone is asked. */
  confirmDelayMs?: number;
  /** True when the user message was injected from the phone and must not be echoed back. */
  isEcho?: (text: string) => boolean;
  /** True when the transcript fallback already sent this content to the phone. */
  deliveredByFallback?: (kind: "user" | "agent", text: string) => boolean;
  now?: () => number;
}

const CONFIRM_BUTTONS = ["Allow", "Skip"];

type Card = { kind: "confirm"; toolId: string } | { kind: "question"; id: string };

/** Turns successive snapshots of a chat session into incremental phone events for the newest request. */
export class LiveEmitter {
  private seen = new Set<string>();
  private liveId: string | null = null;
  private sigs = new Map<string, string>();
  private openStream: string | null = null;
  private doneSent = new Set<string>();
  private doneTimer: NodeJS.Timeout | undefined;
  private confirmTimer: NodeJS.Timeout | undefined;
  private latest: ChatSession | null = null;
  /** Tools and questions already present when tracking began; they may be leftovers of an interrupted turn. */
  private baselineKeys = new Set<string>();
  private pendingSince = new Map<string, number>();
  private cards = new Map<string, Card>();
  /** Text runs the fallback already delivered; they stay quiet for the rest of the turn. */
  private suppressed = new Set<string>();

  constructor(
    private readonly sink: Sink,
    private readonly opts: EmitterOptions = {},
  ) {}

  /** True while the newest request is unfinished, unless it is old enough to be the leftover of an interrupted turn. */
  isBusy(now: number = this.now()): boolean {
    const last = this.latest?.requests?.at(-1);
    if (!last || !this.liveId || this.doneSent.has(this.liveId) || isRequestDone(last)) return false;
    return typeof last.timestamp !== "number" || now - last.timestamp < 30 * 60_000;
  }

  /** True if this request id was part of the session when tracking began or has been streamed since. */
  knows(requestId: string | undefined): boolean {
    return !!requestId && this.seen.has(requestId);
  }

  /** Records the current state without emitting anything. */
  baseline(session: ChatSession): void {
    this.cancelDone();
    this.cancelConfirm();
    this.seen.clear();
    this.doneSent.clear();
    this.pendingSince.clear();
    this.cards.clear();
    this.openStream = null;
    this.latest = session;
    const reqs = session.requests ?? [];
    for (const r of reqs) if (r.requestId) this.seen.add(r.requestId);
    const last = reqs[reqs.length - 1];
    this.liveId = last?.requestId ?? null;
    this.resync(last);
    if (last && this.liveId && isRequestDone(last)) this.doneSent.add(this.liveId);
  }

  update(session: ChatSession): void {
    this.latest = session;
    const reqs = session.requests ?? [];
    const last = reqs[reqs.length - 1];
    const id = last?.requestId;
    if (!last || !id) return;

    // Only the newest request is live; older ones touched by a batch are marked seen silently.
    for (let i = 0; i < reqs.length - 1; i++) {
      const rid = reqs[i]?.requestId;
      if (rid) this.seen.add(rid);
    }

    if (id !== this.liveId) {
      this.endStream();
      this.cancelDone();
      this.resolveCards();
      const isNew = !this.seen.has(id);
      this.liveId = id;
      this.seen.add(id);
      if (!isNew) {
        // Journal was rewritten around a request we already know; resync quietly.
        this.resync(last);
        if (isRequestDone(last)) this.doneSent.add(id);
        return;
      }
      this.sigs = new Map();
      this.baselineKeys = new Set();
      this.suppressed = new Set();
      const text = requestText(last);
      if (text && !this.opts.isEcho?.(text) && !this.opts.deliveredByFallback?.("user", text)) {
        this.sink.send({ type: "USER_MESSAGE", text });
      }
      this.sink.send({ type: "COPILOT_TYPING" });
    }

    this.diff(last, id);
    if (isRequestDone(last) && !this.doneSent.has(id)) this.scheduleDone(id);
  }

  dispose(): void {
    this.cancelDone();
    this.cancelConfirm();
  }

  /** Ends the live turn now: flushes pending text, closes the stream and signals completion once. */
  finish(): void {
    const id = this.liveId;
    if (!id || this.doneSent.has(id)) return;
    this.cancelDone();
    const last = this.latest?.requests?.at(-1);
    if (last) this.diff(last, id);
    this.endStream();
    this.resolveCards();
    this.doneSent.add(id);
    this.sink.send({ type: "COPILOT_DONE" });
  }

  /** Adopts the request's current blocks as already delivered. */
  private resync(req: ChatRequest | undefined): void {
    this.sigs = new Map();
    this.baselineKeys = new Set();
    this.suppressed = new Set();
    if (!req) return;
    for (const b of renderBlocks(req.response ?? [])) {
      this.sigs.set(b.key, sigOf(b));
      if (b.type !== "text") this.baselineKeys.add(b.key);
    }
  }

  private diff(req: ChatRequest, id: string): void {
    const blocks = renderBlocks(req.response ?? []);
    for (const b of blocks) {
      if (b.type === "text") {
        const prev = this.sigs.get(b.key);
        if (prev === b.text) continue;
        if (this.suppressed.has(b.key) || (prev === undefined && this.opts.deliveredByFallback?.("agent", b.text))) {
          this.suppressed.add(b.key);
          this.sigs.set(b.key, b.text);
          continue;
        }
        const sid = `${id}#${b.key}`;
        const wasOpen = this.openStream === sid;
        if (!wasOpen) {
          this.endStream();
          this.openStream = sid;
        }
        if (wasOpen && prev !== undefined && b.text.startsWith(prev)) {
          this.sink.streamChunk(sid, b.text.slice(prev.length));
        } else {
          this.sink.streamSet(sid, b.text);
        }
        this.sigs.set(b.key, b.text);
      } else if (b.type === "tool") {
        const sig = sigOf(b);
        if (this.sigs.get(b.key) === sig) continue;
        this.sigs.set(b.key, sig);
        this.endStream();
        this.sink.send({ type: "TOOL_CALL", text: b.text, toolId: b.toolId, isComplete: b.isComplete });
      }
    }
    this.reconcileCards(blocks);
  }

  /** Raises, and later clears, approval and question cards for the current blocks. */
  private reconcileCards(blocks: Block[]): void {
    const now = this.now();
    const delay = this.opts.confirmDelayMs ?? 2000;
    const live = new Set<string>();
    let waiting = false;

    for (const b of blocks) {
      if (this.baselineKeys.has(b.key)) continue;
      if (b.type === "tool" && b.pending) {
        live.add(b.key);
        const since = this.pendingSince.get(b.key) ?? now;
        this.pendingSince.set(b.key, since);
        if (this.cards.has(b.key)) continue;
        if (now - since >= delay) {
          this.endStream();
          this.sink.send({ type: "AGENT_CONFIRM", toolId: b.toolId, title: b.confirm.title, message: b.confirm.message, buttons: CONFIRM_BUTTONS });
          this.cards.set(b.key, { kind: "confirm", toolId: b.toolId });
        } else {
          waiting = true;
        }
      } else if (b.type === "question" && !b.isUsed) {
        live.add(b.key);
        if (!this.cards.has(b.key)) {
          this.endStream();
          this.sink.send({ type: "AGENT_QUESTION", id: b.id, questions: b.questions });
          this.cards.set(b.key, { kind: "question", id: b.id });
        }
      }
    }

    for (const [key, card] of this.cards) {
      if (live.has(key)) continue;
      this.sendResolved(card);
      this.cards.delete(key);
    }
    for (const key of [...this.pendingSince.keys()]) if (!live.has(key)) this.pendingSince.delete(key);

    this.cancelConfirm();
    if (waiting) {
      this.confirmTimer = setTimeout(() => {
        this.confirmTimer = undefined;
        const last = this.latest?.requests?.at(-1);
        if (last && last.requestId === this.liveId) this.reconcileCards(renderBlocks(last.response ?? []));
      }, delay);
    }
  }

  private resolveCards(): void {
    for (const card of this.cards.values()) this.sendResolved(card);
    this.cards.clear();
    this.pendingSince.clear();
    this.cancelConfirm();
  }

  private sendResolved(card: Card): void {
    this.sink.send(
      card.kind === "confirm"
        ? { type: "AGENT_CONFIRM_RESOLVED", toolId: card.toolId }
        : { type: "AGENT_QUESTION_RESOLVED", id: card.id },
    );
  }

  private endStream(): void {
    if (this.openStream) this.sink.streamEnd(this.openStream);
    this.openStream = null;
  }

  private scheduleDone(id: string): void {
    this.cancelDone();
    this.doneTimer = setTimeout(() => {
      this.doneTimer = undefined;
      if (this.liveId !== id) return;
      this.finish();
    }, this.opts.doneDelayMs ?? 400);
  }

  private cancelDone(): void {
    if (this.doneTimer) clearTimeout(this.doneTimer);
    this.doneTimer = undefined;
  }

  private cancelConfirm(): void {
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    this.confirmTimer = undefined;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }
}

function sigOf(b: Block): string {
  if (b.type === "text") return b.text;
  if (b.type === "tool") return `${b.text}|${b.isComplete}`;
  return `question|${b.isUsed}`;
}
