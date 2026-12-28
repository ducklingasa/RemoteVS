import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderBlocks } from "../src/copilot/blocks";
import { confirmCommand } from "../src/copilot/confirm";
import type { ChatSession } from "../src/copilot/journal";
import { LiveEmitter } from "../src/copilot/liveEmitter";
import { isRelevantSnapshot, LiveWatcher } from "../src/copilot/liveWatcher";
import { SessionIndex } from "../src/copilot/sessions";
import { parsePhoneMessage, type ServerMessage } from "../src/server/protocol";
import { initialState, reduce } from "../pwa/src/reducer";

const text = (value: string) => ({ value });
const terminalData = { kind: "terminal", commandLine: { original: "npm test", forDisplay: "npm test" } };
const tool = (id: string, extra: Record<string, unknown>) => ({
  kind: "toolInvocationSerialized",
  toolCallId: id,
  toolId: "run_in_terminal",
  invocationMessage: { value: `Running ${id}` },
  pastTenseMessage: { value: `Ran ${id}` },
  isComplete: true,
  ...extra,
});
const waiting = (id: string) => tool(id, { summary: { kind: "incomplete" }, toolSpecificData: terminalData });
const running = (id: string) => tool(id, { summary: { kind: "incomplete" }, isConfirmed: { type: 1 } });
const finished = (id: string) => tool(id, { isConfirmed: { type: 4 } });

describe("renderBlocks: approvals and questions", () => {
  it("flags an incomplete tool without a decision as pending and describes the command", () => {
    const [b] = renderBlocks([waiting("t1")]);
    expect(b).toMatchObject({ type: "tool", pending: true, isComplete: false, confirm: { title: "Run command?", message: "npm test" } });
  });

  it("treats an auto-approved running tool as running, not pending", () => {
    const [b] = renderBlocks([running("t1")]);
    expect(b).toMatchObject({ pending: false, isComplete: false });
  });

  it("does not treat argument streaming (generic tool name, no target) as an approval wait", () => {
    const streaming = tool("t2", { toolId: "copilot_createFile", invocationMessage: { value: "Create File" }, summary: { kind: "incomplete" } });
    expect(renderBlocks([streaming])[0]).toMatchObject({ pending: false, isComplete: false });
    const named = tool("t3", { toolId: "copilot_createFile", invocationMessage: { value: "Creating [](file:///d%3A/a.ts)" }, summary: { kind: "incomplete" } });
    expect(renderBlocks([named])[0]).toMatchObject({ pending: true });
  });

  it("marks a finished tool complete", () => {
    expect(renderBlocks([finished("t1")])[0]).toMatchObject({ pending: false, isComplete: true, text: "Ran t1" });
  });

  it("reads question carousels", () => {
    const [b] = renderBlocks([
      {
        kind: "questionCarousel",
        resolveId: "q1",
        questions: [{ title: "Licensing", message: "Pick one", options: [{ label: "A" }, { value: "B" }] }],
      },
    ]);
    expect(b).toEqual({
      type: "question",
      key: "question:q1",
      id: "q1",
      isUsed: false,
      questions: [{ title: "Licensing", message: "Pick one", options: ["A", "B"] }],
    });
    expect(renderBlocks([{ kind: "questionCarousel", resolveId: "q1", questions: [], isUsed: true }])[0]).toMatchObject({ isUsed: true });
  });
});

function recorder() {
  const events: string[] = [];
  const msgs: ServerMessage[] = [];
  const emitter = new LiveEmitter(
    {
      send: (m) => {
        msgs.push(m);
        events.push(m.type === "AGENT_CONFIRM" ? `confirm:${m.toolId}` : m.type === "AGENT_CONFIRM_RESOLVED" ? `resolved:${m.toolId}` : m.type === "AGENT_QUESTION" ? `question:${m.id}` : m.type === "AGENT_QUESTION_RESOLVED" ? `qresolved:${m.id}` : m.type === "TOOL_CALL" ? `tool:${m.toolId}:${m.isComplete}` : m.type);
      },
      streamSet: () => {},
      streamChunk: () => {},
      streamEnd: () => {},
    },
    { confirmDelayMs: 2000 },
  );
  return { events, msgs, emitter };
}

describe("LiveEmitter approval cards", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const session = (response: unknown[], done = false): ChatSession => ({
    requests: [{ requestId: "r1", message: { text: "go" }, response, ...(done ? { result: {} } : {}) }],
  });

  it("asks only after a tool has waited, then clears the card when it completes", () => {
    const { events, emitter } = recorder();
    const s = session([finished("old")]);
    emitter.baseline(s);

    s.requests![0]!.response!.push(waiting("t1"));
    emitter.update(s);
    expect(events).toEqual(["tool:t1:false"]);

    vi.advanceTimersByTime(2100);
    expect(events).toEqual(["tool:t1:false", "confirm:t1"]);

    s.requests![0]!.response![1] = finished("t1");
    emitter.update(s);
    expect(events.slice(2)).toEqual(["tool:t1:true", "resolved:t1"]);
  });

  it("does not ask for a tool that starts running within the delay", () => {
    const { events, emitter } = recorder();
    const s = session([]);
    emitter.baseline(s);
    s.requests![0]!.response!.push(waiting("t1"));
    emitter.update(s);
    vi.advanceTimersByTime(500);
    s.requests![0]!.response![0] = running("t1");
    emitter.update(s);
    vi.advanceTimersByTime(5000);
    expect(events.some((e) => e.startsWith("confirm:"))).toBe(false);
  });

  it("ignores approvals that were already pending when tracking began", () => {
    const { events, emitter } = recorder();
    const s = session([waiting("zombie")]);
    emitter.baseline(s);
    emitter.update(s);
    vi.advanceTimersByTime(10_000);
    expect(events).toEqual([]);
  });

  it("raises a question immediately and resolves it when answered", () => {
    const { events, emitter } = recorder();
    const s = session([]);
    emitter.baseline(s);
    const q = { kind: "questionCarousel", resolveId: "q1", questions: [{ title: "T", message: "M", options: [] }] };
    s.requests![0]!.response!.push(q);
    emitter.update(s);
    s.requests![0]!.response![0] = { ...q, isUsed: true };
    emitter.update(s);
    expect(events).toEqual(["question:q1", "qresolved:q1"]);
  });

  it("clears open cards when the turn finishes", () => {
    const { events, emitter } = recorder();
    const s = session([]);
    emitter.baseline(s);
    s.requests![0]!.response!.push(waiting("t1"));
    emitter.update(s);
    vi.advanceTimersByTime(2100);
    emitter.finish();
    expect(events.slice(-2)).toEqual(["resolved:t1", "COPILOT_DONE"]);
  });
});

describe("live watcher", () => {
  const knows = (ids: string[]) => (id: string | undefined) => !!id && ids.includes(id);
  const sess = (r: object): ChatSession => ({ requests: [r] });

  it("accepts known requests and fresh in-progress turns, rejects stale or finished unknown ones", () => {
    const now = 1_000_000_000;
    expect(isRelevantSnapshot(sess({ requestId: "a", result: {} }), knows(["a"]), now)).toBe(true);
    expect(isRelevantSnapshot(sess({ requestId: "b", timestamp: now - 1000 }), knows([]), now)).toBe(true);
    expect(isRelevantSnapshot(sess({ requestId: "b", timestamp: now - 3 * 3_600_000 }), knows([]), now)).toBe(false);
    expect(isRelevantSnapshot(sess({ requestId: "b", result: {} }), knows([]), now)).toBe(false);
    expect(isRelevantSnapshot({ requests: [] }, knows([]), now)).toBe(false);
  });

  it("polls only while a phone is connected and no prompt is being followed", async () => {
    let active = false;
    let busy = false;
    const exp = vi.fn(async () => sess({ requestId: "x", timestamp: Date.now() }) as ChatSession | null);
    const fed: ChatSession[] = [];
    const w = new LiveWatcher({ exporter: { export: exp }, feed: (s) => fed.push(s), knows: () => false, active: () => active, busy: () => busy });
    await w.tick();
    expect(exp).not.toHaveBeenCalled();
    active = true;
    busy = true;
    await w.tick();
    expect(exp).not.toHaveBeenCalled();
    busy = false;
    await w.tick();
    expect(exp).toHaveBeenCalledTimes(1);
    expect(fed).toHaveLength(1);
  });
});

describe("confirmCommand", () => {
  it("maps buttons to VS Code commands", () => {
    expect(confirmCommand("Allow")).toBe("workbench.action.chat.acceptTool");
    expect(confirmCommand("Skip")).toBe("workbench.action.chat.skipTool");
    expect(confirmCommand("Cancel")).toBe("workbench.action.chat.skipTool");
  });
});

describe("SessionIndex", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcr-sessions-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const line = (o: unknown) => JSON.stringify(o) + "\n";
  function write(name: string, requests: unknown[], title?: string) {
    const lines = [line({ kind: 0, v: { requests: [] } }), line({ kind: 2, k: ["requests"], v: requests })];
    if (title) lines.push(line({ kind: 1, k: ["customTitle"], v: title }));
    fs.writeFileSync(path.join(dir, name), lines.join(""));
  }

  it("lists sessions with titles and marks the live one", () => {
    write("a.jsonl", [{ requestId: "1", message: { text: "First question" }, response: [] }]);
    write("b.jsonl", [{ requestId: "2", message: { text: "x" }, response: [] }], "Custom title");
    const idx = new SessionIndex(dir);
    const list = idx.list(path.join(dir, "a.jsonl"));
    const a = list.find((s) => s.id === "a")!;
    const b = list.find((s) => s.id === "b")!;
    expect(a).toMatchObject({ title: "First question", isLive: true });
    expect(b).toMatchObject({ title: "Custom title", isLive: false });
  });

  it("returns turns for a session and refuses unknown or path-like ids", () => {
    write("a.jsonl", [{ requestId: "1", message: { text: "Hello" }, response: [text("Hi there"), tool("t", { isConfirmed: { type: 1 } })] }]);
    const idx = new SessionIndex(dir);
    const v = idx.view("a");
    expect(v.turns).toEqual([
      { role: "user", text: "Hello" },
      { role: "assistant", blocks: [{ type: "text", text: "Hi there" }, { type: "tool", text: "Ran t", isComplete: true }] },
    ]);
    expect(idx.view("nope").error).toBeDefined();
    expect(idx.view("../a").error).toBeDefined();
    expect(idx.view("a.jsonl").error).toBeDefined();
  });
});

describe("protocol and reducer for M4", () => {
  it("parses confirm with a tool id and the session list request", () => {
    expect(parsePhoneMessage('{"type":"PHONE_CONFIRM","button":"Allow","toolId":"t1"}')).toEqual({ type: "PHONE_CONFIRM", button: "Allow", toolId: "t1" });
    expect(parsePhoneMessage('{"type":"PHONE_LIST_SESSIONS"}')).toEqual({ type: "PHONE_LIST_SESSIONS" });
  });

  it("tracks confirm cards through answer and resolution", () => {
    let s = reduce(initialState, { type: "AGENT_CONFIRM", toolId: "t1", title: "Run?", message: "ls", buttons: ["Allow", "Skip"] });
    s = reduce(s, { type: "CONFIRM_SENT", toolId: "t1", button: "Allow" });
    expect(s.items[0]).toMatchObject({ kind: "confirm", answered: "Allow" });
    s = reduce(s, { type: "AGENT_CONFIRM_RESOLVED", toolId: "t1" });
    expect(s.items[0]).toMatchObject({ resolved: true });
    s = reduce(s, { type: "AGENT_QUESTION", id: "q", questions: [] });
    s = reduce(s, { type: "AGENT_QUESTION", id: "q", questions: [] });
    s = reduce(s, { type: "AGENT_QUESTION_RESOLVED", id: "q" });
    expect(s.items.filter((i) => i.kind === "question")).toHaveLength(1);
    expect(s.items[1]).toMatchObject({ resolved: true });
  });

  it("opens, loads and closes a past session view; ignores stale responses", () => {
    let s = reduce(initialState, { type: "VIEW_OPEN", id: "a" });
    expect(s.viewLoading).toBe(true);
    s = reduce(s, { type: "AGENT_SESSION_VIEW", id: "other", turns: [] });
    expect(s.viewLoading).toBe(true);
    s = reduce(s, { type: "AGENT_SESSION_VIEW", id: "a", turns: [{ role: "user", text: "q" }] });
    expect(s.view?.turns).toHaveLength(1);
    expect(s.viewLoading).toBe(false);
    s = reduce(s, { type: "VIEW_CLOSE" });
    expect(s.view).toBeNull();
  });
});
