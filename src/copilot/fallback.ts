import type { ServerMessage } from "../server/protocol";
import type { DeliveredLedger } from "./delivered";
import type { TranscriptEvent } from "./transcript";

export interface FallbackDeps {
  hub: { sendToPhone(msg: ServerMessage): void };
  ledger: DeliveredLedger;
  /** How long the main path gets to deliver an event before the transcript steps in. */
  graceMs?: number;
}

/**
 * Backup for when the main path stalls (for example a throttled window): the transcript is written by the
 * extension host, so it keeps flowing. An event is forwarded only if the main path produced nothing since the
 * event was seen and the phone has not already received that content.
 */
export class TranscriptFallback {
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly toolNames = new Map<string, string>();

  constructor(private readonly d: FallbackDeps) {}

  handle(ev: TranscriptEvent): void {
    const seenAt = Date.now();
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.d.ledger.lastPrimaryAt >= seenAt) return;
      this.forward(ev);
    }, this.d.graceMs ?? 3000);
    this.timers.add(timer);
  }

  dispose(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private forward(ev: TranscriptEvent): void {
    const { hub, ledger } = this.d;
    switch (ev.kind) {
      case "user":
        if (ledger.has("user", ev.text)) return;
        ledger.note("user", ev.text, "fallback");
        hub.sendToPhone({ type: "USER_MESSAGE", text: ev.text });
        hub.sendToPhone({ type: "COPILOT_TYPING" });
        return;
      case "assistant":
        if (!ledger.has("agent", ev.text)) {
          ledger.note("agent", ev.text, "fallback");
          hub.sendToPhone({ type: "AGENT_MESSAGE", text: ev.text });
        }
        if (ev.final) hub.sendToPhone({ type: "COPILOT_DONE" });
        return;
      case "toolStart":
        if (ledger.tool(ev.toolId)) return;
        ledger.noteTool(ev.toolId, "fallback", false);
        this.toolNames.set(ev.toolId, ev.name);
        hub.sendToPhone({ type: "TOOL_CALL", toolId: ev.toolId, text: `Running ${ev.name}`, isComplete: false });
        return;
      case "toolEnd": {
        const known = ledger.tool(ev.toolId);
        if (!known || known.source !== "fallback" || known.complete) return;
        ledger.noteTool(ev.toolId, "fallback", true);
        const name = this.toolNames.get(ev.toolId) ?? "tool";
        hub.sendToPhone({ type: "TOOL_CALL", toolId: ev.toolId, text: ev.success ? `Ran ${name}` : `${name} failed`, isComplete: true });
      }
    }
  }
}
