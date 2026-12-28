import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeliveredLedger, fingerprint } from "../src/copilot/delivered";
import { TranscriptFallback } from "../src/copilot/fallback";
import type { ChatSession } from "../src/copilot/journal";
import { LiveEmitter } from "../src/copilot/liveEmitter";
import { parseTranscriptLine, TranscriptTailer, type TranscriptEvent } from "../src/copilot/transcript";
import type { ServerMessage } from "../src/server/protocol";

describe("fingerprint and ledger", () => {
  it("ignores markdown links, punctuation and case", () => {
    expect(fingerprint("See [`PLAN.md`](file:///d%3A/PLAN.md) for **details**!")).toBe(fingerprint("see `PLAN.md` for details"));
    expect(fingerprint("   ")).toBe("");
  });

  it("matches the same message, including a partial copy that is still streaming", () => {
    const l = new DeliveredLedger();
    l.note("agent", "The new build is confirmed working and the loop finishes.", "primary", "s1");
    expect(l.has("agent", "The new build is confirmed working and the loop finishes.")).toBe(true);
    expect(l.has("agent", "The new build is confirmed working")).toBe(true);
    expect(l.has("agent", "Something else entirely, unrelated text")).toBe(false);
    expect(l.has("user", "The new build is confirmed working and the loop finishes.")).toBe(false);
  });

  it("updates a streamed message in place, filters by source and expires entries", () => {
    let now = 0;
    const l = new DeliveredLedger(() => now, 1000);
    l.note("agent", "first part of a long streamed answer", "primary", "s");
    l.note("agent", "first part of a long streamed answer and more", "primary", "s");
    expect(l.has("agent", "first part of a long streamed answer and more", "primary")).toBe(true);
    expect(l.has("agent", "first part of a long streamed answer and more", "fallback")).toBe(false);
    now = 2000;
    expect(l.has("agent", "first part of a long streamed answer and more")).toBe(false);
  });

  it("tracks tool state and which path reported it first", () => {
    const l = new DeliveredLedger();
    l.noteTool("t", "fallback", false);
    l.noteTool("t", "primary", true);
    expect(l.tool("t")).toEqual({ source: "fallback", complete: true });
    expect(l.tool("missing")).toBeUndefined();
  });
});

describe("parseTranscriptLine", () => {
  const line = (type: string, data: object) => JSON.stringify({ type, data });

  it("reads user, assistant, and tool events", () => {
    expect(parseTranscriptLine(line("user.message", { content: "hi" }))).toEqual({ kind: "user", text: "hi" });
    expect(parseTranscriptLine(line("assistant.message", { content: "done", toolRequests: [] }))).toEqual({ kind: "assistant", text: "done", final: true });
    expect(parseTranscriptLine(line("assistant.message", { content: "working", toolRequests: [{ toolCallId: "a" }] }))).toEqual({ kind: "assistant", text: "working", final: false });
    expect(parseTranscriptLine(line("tool.execution_start", { toolCallId: "a", toolName: "run_in_terminal" }))).toEqual({ kind: "toolStart", toolId: "a", name: "run_in_terminal" });
    expect(parseTranscriptLine(line("tool.execution_complete", { toolCallId: "a", success: false }))).toEqual({ kind: "toolEnd", toolId: "a", success: false });
  });

  it("skips empty, unknown and malformed lines", () => {
    expect(parseTranscriptLine(line("assistant.message", { content: "", toolRequests: [{ toolCallId: "a" }] }))).toBeNull();
    expect(parseTranscriptLine(line("assistant.turn_end", {}))).toBeNull();
    expect(parseTranscriptLine("not json")).toBeNull();
  });
});

describe("TranscriptTailer", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcr-transcripts-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const l = (type: string, data: object) => JSON.stringify({ type, data }) + "\n";

  it("reports only lines written after it started and keeps partial lines for later", () => {
    const file = path.join(dir, "a.jsonl");
    fs.writeFileSync(file, l("user.message", { content: "old" }));
    const got: TranscriptEvent[] = [];
    const t = new TranscriptTailer(dir, (e) => got.push(e));
    t.scan();
    t.read();
    expect(got).toEqual([]);

    const next = l("user.message", { content: "new" });
    fs.appendFileSync(file, next.slice(0, 15));
    t.read();
    expect(got).toEqual([]);
    fs.appendFileSync(file, next.slice(15));
    t.read();
    expect(got).toEqual([{ kind: "user", text: "new" }]);
  });

  it("reads a session file that appears later from its first line", () => {
    fs.writeFileSync(path.join(dir, "a.jsonl"), l("user.message", { content: "old" }));
    const got: TranscriptEvent[] = [];
    const t = new TranscriptTailer(dir, (e) => got.push(e));
    t.scan();
    const b = path.join(dir, "b.jsonl");
    fs.writeFileSync(b, l("user.message", { content: "fresh session" }));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(b, future, future);
    t.scan();
    t.read();
    expect(got).toEqual([{ kind: "user", text: "fresh session" }]);
  });
});

describe("TranscriptFallback", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const sent: ServerMessage[] = [];
    const ledger = new DeliveredLedger();
    const fb = new TranscriptFallback({ hub: { sendToPhone: (m) => void sent.push(m) }, ledger, graceMs: 3000 });
    return { sent, ledger, fb };
  }

  it("forwards a turn when the main path stays silent", () => {
    const { sent, fb } = setup();
    fb.handle({ kind: "user", text: "build it" });
    fb.handle({ kind: "toolStart", toolId: "t1", name: "run_in_terminal" });
    fb.handle({ kind: "toolEnd", toolId: "t1", success: true });
    fb.handle({ kind: "assistant", text: "All built and tested.", final: true });
    vi.advanceTimersByTime(3100);
    expect(sent.map((m) => (m.type === "TOOL_CALL" ? `tool:${m.text}:${m.isComplete}` : m.type === "USER_MESSAGE" ? `user:${m.text}` : m.type === "AGENT_MESSAGE" ? `agent:${m.text}` : m.type))).toEqual([
      "user:build it",
      "COPILOT_TYPING",
      "tool:Running run_in_terminal:false",
      "tool:Ran run_in_terminal:true",
      "agent:All built and tested.",
      "COPILOT_DONE",
    ]);
  });

  it("stays quiet when the main path produced output meanwhile", () => {
    const { sent, ledger, fb } = setup();
    fb.handle({ kind: "assistant", text: "Hello there, this is the answer.", final: true });
    vi.advanceTimersByTime(1000);
    ledger.touchPrimary();
    vi.advanceTimersByTime(3000);
    expect(sent).toEqual([]);
  });

  it("does not repeat content the phone already has", () => {
    const { sent, ledger, fb } = setup();
    ledger.note("user", "build it", "primary");
    ledger.note("agent", "All built and tested.", "primary", "s");
    ledger.noteTool("t1", "primary", true);
    fb.handle({ kind: "user", text: "build it" });
    fb.handle({ kind: "assistant", text: "All built and tested.", final: false });
    fb.handle({ kind: "toolStart", toolId: "t1", name: "x" });
    vi.advanceTimersByTime(3100);
    expect(sent).toEqual([]);
  });

  it("does not forward after dispose", () => {
    const { sent, fb } = setup();
    fb.handle({ kind: "user", text: "late" });
    fb.dispose();
    vi.advanceTimersByTime(5000);
    expect(sent).toEqual([]);
  });
});

describe("LiveEmitter with fallback-delivered content", () => {
  it("skips the user message and the text run the fallback already sent", () => {
    const ledger = new DeliveredLedger();
    ledger.note("user", "do the thing", "fallback");
    ledger.note("agent", "Finished the thing and verified it works.", "fallback");
    const events: string[] = [];
    const e = new LiveEmitter(
      {
        send: (m) => events.push(m.type),
        streamSet: (_id, t) => events.push(`set:${t}`),
        streamChunk: () => {},
        streamEnd: () => {},
      },
      { deliveredByFallback: (kind, t) => ledger.has(kind, t, "fallback") },
    );
    const s: ChatSession = { requests: [] };
    e.baseline(s);
    s.requests!.push({
      requestId: "r1",
      message: { text: "do the thing" },
      response: [{ value: "Finished the thing and verified it works." }, { kind: "toolInvocationSerialized", toolCallId: "x", invocationMessage: { value: "Ran" }, isComplete: true }, { value: "A brand new paragraph that nobody sent yet." }],
    });
    e.update(s);
    expect(events).toEqual(["COPILOT_TYPING", "TOOL_CALL", "set:A brand new paragraph that nobody sent yet."]);
  });
});
