import type { ServerMessage } from "../server/protocol";
import type { ActionCodeStore } from "./actionCodes";
import type { PushPayload } from "./pushManager";

export interface NotifierDeps {
  push: { notify(payload: PushPayload): Promise<void> };
  /** When set, approval notifications get Allow and Skip buttons. */
  actionCodes?: ActionCodeStore;
  enabled?: () => boolean;
  /** Turns shorter than this finish without a notification. */
  minTurnMs?: () => number;
  now?: () => number;
  dedupeMs?: number;
}

const DEFAULT_MIN_TURN_MS = 8000;
const DEFAULT_DEDUPE_MS = 60_000;

/** Decides which phone-bound events are worth a push notification. */
export class Notifier {
  private turnStartedAt: number | null = null;
  private lastText = "";
  private readonly recent = new Map<string, number>();

  constructor(private readonly d: NotifierDeps) {}

  consider(msg: ServerMessage): void {
    switch (msg.type) {
      case "COPILOT_TYPING":
        this.turnStartedAt ??= this.now();
        return;
      case "AGENT_MESSAGE":
        this.lastText = msg.text;
        return;
      case "AGENT_CONFIRM":
        this.send(
          { title: msg.title || "Approval needed", body: msg.message || "Open the app to allow or skip.", tag: `confirm:${msg.toolId}` },
          msg.toolId,
        );
        return;
      case "AGENT_CONFIRM_RESOLVED":
        this.d.actionCodes?.revoke(msg.toolId);
        return;
      case "AGENT_QUESTION": {
        const q = msg.questions[0];
        this.send({ title: "Copilot has a question", body: q?.title || q?.message || "Answer it in VS Code.", tag: `question:${msg.id}` });
        return;
      }
      case "COPILOT_DONE": {
        const started = this.turnStartedAt;
        const text = this.lastText;
        this.turnStartedAt = null;
        this.lastText = "";
        if (started === null) return;
        if (this.now() - started < (this.d.minTurnMs?.() ?? DEFAULT_MIN_TURN_MS)) return;
        this.send({ title: "Copilot finished", body: text.trim() || "The turn is complete.", tag: "done" });
        return;
      }
      default:
    }
  }

  private send(p: PushPayload, approvalToolId?: string): void {
    if (this.d.enabled && !this.d.enabled()) return;
    const key = `${p.tag}|${p.body}`;
    const now = this.now();
    for (const [k, t] of this.recent) if (now - t > (this.d.dedupeMs ?? DEFAULT_DEDUPE_MS)) this.recent.delete(k);
    if (this.recent.has(key)) return;
    this.recent.set(key, now);
    const codes = approvalToolId !== undefined ? this.d.actionCodes?.issue(approvalToolId) : undefined;
    const payload: PushPayload = codes
      ? { ...p, actions: [{ action: "allow", title: "Allow" }, { action: "skip", title: "Skip" }], codes: { allow: codes.allow, skip: codes.skip } }
      : p;
    void this.d.push.notify(payload).catch(() => {});
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }
}
