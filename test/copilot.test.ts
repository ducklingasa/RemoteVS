import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderBlocks } from "../src/copilot/blocks";
import { seedMessages } from "../src/copilot/copilotLink";
import { applyEntry, isRequestDone, type ChatSession } from "../src/copilot/journal";
import { JournalTailer } from "../src/copilot/journalTailer";
import { LiveEmitter, type Sink } from "../src/copilot/liveEmitter";
import type { ServerMessage } from "../src/server/protocol";

const text = (value: string) => ({ value, supportThemeIcons: false });
const tool = (id: string, inv: string, past: string, isComplete: boolean) => ({
  kind: "toolInvocationSerialized",
  toolCallId: id,
  invocationMessage: { value: inv },
  pastTenseMessage: { value: past },
  isComplete,
});

describe("applyEntry", () => {
  it("replays set and push-with-truncate like VS Code's journal", () => {
    let root = applyEntry(null, { kind: 0, v: { requests: [] } });
    root = applyEntry(root, { kind: 2, k: ["requests"], v: [{ requestId: "a", response: [] }] });
    root = applyEntry(root, { kind: 2, k: ["requests", 0, "response"], v: [text("He")] });
    // i < length: truncate to i, then push (the last part is rewritten, not duplicated)
    root = applyEntry(root, { kind: 2, k: ["requests", 0, "response"], i: 0, v: [text("Hello"), tool("t", "Run", "Ran", false)] });
    root = applyEntry(root, { kind: 1, k: ["requests", 0, "elapsedMs"], v: 12 });
    const r = root!.requests![0]!;
    expect(r.response).toHaveLength(2);
    expect((r.response![0] as { value: string }).value).toBe("Hello");
    expect(isRequestDone(r)).toBe(true);
  });

  it("throws on a bad path so callers can skip the line", () => {
    const root = applyEntry(null, { kind: 0, v: { requests: [] } });
    expect(() => applyEntry(root, { kind: 1, k: ["requests", 5, "x"], v: 1 })).toThrow();
  });
});

describe("renderBlocks", () => {
  it("merges adjacent text, renders inline references, ignores thinking", () => {
    const blocks = renderBlocks([
      { kind: "thinking", value: "hmm" },
      text("See "),
      { kind: "inlineReference", name: "PLAN.md" },
      text(" for details."),
      { kind: "undoStop", id: "u" },
    ]);
    expect(blocks).toEqual([{ type: "text", key: "text:0", text: "See `PLAN.md` for details." }]);
  });

  it("splits text around tools and prefers the past-tense message when complete", () => {
    const blocks = renderBlocks([text("A"), tool("t1", "Reading [x](file:///x)", "Read x", true), text("B")]);
    expect(blocks.map((b) => b.type)).toEqual(["text", "tool", "text"]);
    expect(blocks[1]).toMatchObject({ text: "Read x", isComplete: true });
    expect(blocks[2]).toMatchObject({ key: "text:1", text: "B" });
  });

  it("uses the invocation message while running and strips links", () => {
    const [b] = renderBlocks([tool("t1", "Reading [x](file:///x)", "Read x", false)]);
    expect(b).toMatchObject({ text: "Reading x", isComplete: false });
  });

  it("names the file when a link label is empty", () => {
    const [b] = renderBlocks([tool("t1", "Creating", "Created [](file:///d%3A/Temp/RemoteVS/a%20b.ts)", true)]);
    expect(b).toMatchObject({ text: "Created a b.ts" });
  });

  it("removes the fence pair VS Code puts around edit groups, even next to prose", () => {
    const edit = [{ kind: "undoStop" }, { kind: "codeblockUri", uri: {} }, { kind: "textEditGroup", uri: { path: "/a.ts" }, done: true }];
    const blocks = renderBlocks([
      text("Updating now.\n```\n"),
      ...edit,
      text("\n```\n\n```\n"),
      ...edit,
      text("\n```\nAll done."),
    ]);
    const texts = blocks.flatMap((b) => (b.type === "text" ? [b.text] : []));
    expect(texts).toEqual(["Updating now.\n", "All done."]);
    expect(blocks.filter((b) => b.type === "tool")).toHaveLength(2);
  });

  it("drops empty code fences around edit groups and reports edits as tools", () => {
    const blocks = renderBlocks([
      text("```\n\n```\nDone."),
      { kind: "codeblockUri", uri: {} },
      { kind: "textEditGroup", uri: { path: "/d:/Temp/a.ts" }, edits: [], done: true },
    ]);
    expect(blocks[0]).toMatchObject({ type: "text", text: "Done." });
    expect(blocks[1]).toMatchObject({ type: "tool", text: "Edited a.ts", isComplete: true });
  });
});

function recorder() {
  const events: string[] = [];
  const sink: Sink = {
    send: (m: ServerMessage) =>
      events.push(m.type === "USER_MESSAGE" ? `user:${m.text}` : m.type === "TOOL_CALL" ? `tool:${m.text}:${m.isComplete}` : m.type),
    streamSet: (id, t) => events.push(`set:${id}:${t}`),
    streamChunk: (id, t) => events.push(`chunk:${id}:${t}`),
    streamEnd: (id) => events.push(`end:${id}`),
  };
  return { events, sink };
}

describe("LiveEmitter", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const session = (requests: ChatSession["requests"]): ChatSession => ({ requests });

  it("emits nothing for the baseline, then only new content", () => {
    const { events, sink } = recorder();
    const e = new LiveEmitter(sink);
    const req = { requestId: "r1", message: { text: "old" }, response: [text("old answer")], elapsedMs: 5 };
    const s = session([req]);
    e.baseline(s);
    e.update(s);
    expect(events).toEqual([]);

    const r2 = { requestId: "r2", message: { text: "hi" }, response: [] as unknown[] };
    s.requests!.push(r2);
    e.update(s);
    r2.response.push(text("Hel"));
    e.update(s);
    r2.response[0] = text("Hello");
    e.update(s);
    r2.response.push(tool("t1", "Running", "Ran", false));
    e.update(s);
    r2.response[1] = tool("t1", "Running", "Ran", true);
    r2.response.push(text("Bye"));
    (r2 as { elapsedMs?: number }).elapsedMs = 100;
    e.update(s);
    vi.advanceTimersByTime(500);

    expect(events).toEqual([
      "user:hi",
      "COPILOT_TYPING",
      "set:r2#text:0:Hel",
      "chunk:r2#text:0:lo",
      "end:r2#text:0",
      "tool:Running:false",
      "tool:Ran:true",
      "set:r2#text:1:Bye",
      "end:r2#text:1",
      "COPILOT_DONE",
    ]);
  });

  it("sends COPILOT_DONE only once and suppresses echoed user text", () => {
    const { events, sink } = recorder();
    const e = new LiveEmitter(sink, { isEcho: (t) => t === "from phone" });
    const s = session([]);
    e.baseline(s);
    const r = { requestId: "r1", message: { text: "from phone" }, response: [text("ok")], elapsedMs: 1 };
    s.requests!.push(r);
    e.update(s);
    e.update(s);
    vi.advanceTimersByTime(1000);
    e.update(s);
    vi.advanceTimersByTime(1000);
    expect(events.filter((x) => x === "COPILOT_DONE")).toHaveLength(1);
    expect(events.some((x) => x.startsWith("user:"))).toBe(false);
  });

  it("does not re-stream when the journal is rewritten around a known request", () => {
    const { events, sink } = recorder();
    const e = new LiveEmitter(sink);
    const a = { requestId: "a", message: { text: "q1" }, response: [text("A")], elapsedMs: 1 };
    const b = { requestId: "b", message: { text: "q2" }, response: [text("B")], elapsedMs: 1 };
    e.baseline(session([a, b]));
    e.update(session([a])); // compaction temporarily exposes an older request as newest
    e.update(session([a, b]));
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([]);
  });
});

describe("JournalTailer", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcr-journal-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("replays a baseline then reports appended lines, keeping partial lines for later", () => {
    const file = path.join(dir, "s.jsonl");
    const line = (o: unknown) => JSON.stringify(o) + "\n";
    fs.writeFileSync(file, line({ kind: 0, v: { requests: [{ requestId: "a", response: [text("x")] }] } }));
    const baselines: ChatSession[] = [];
    const updates: string[] = [];
    const t = new JournalTailer(file, {
      onBaseline: (s) => baselines.push(JSON.parse(JSON.stringify(s))),
      onUpdate: (s) => updates.push(JSON.stringify(s.requests!.length)),
    });
    t.poll();
    expect(baselines).toHaveLength(1);

    const next = line({ kind: 2, k: ["requests"], v: [{ requestId: "b", response: [] }] });
    fs.appendFileSync(file, next.slice(0, 20));
    t.poll();
    expect(updates).toEqual([]);
    fs.appendFileSync(file, next.slice(20));
    t.poll();
    expect(updates).toEqual(["2"]);
  });

  it("re-reads from the start when the file shrinks (compaction)", () => {
    const file = path.join(dir, "s.jsonl");
    const line = (o: unknown) => JSON.stringify(o) + "\n";
    fs.writeFileSync(
      file,
      line({ kind: 0, v: { requests: [] } }) + line({ kind: 2, k: ["requests"], v: [{ requestId: "a" }, { requestId: "b" }] }),
    );
    const seen: number[] = [];
    const t = new JournalTailer(file, { onBaseline: () => {}, onUpdate: (s) => seen.push(s.requests!.length) });
    t.poll();
    fs.writeFileSync(file, line({ kind: 0, v: { requests: [{ requestId: "a" }] } }));
    t.poll();
    expect(seen).toEqual([1]);
  });

  it("reads a .json snapshot file", () => {
    const file = path.join(dir, "s.json");
    fs.writeFileSync(file, JSON.stringify({ requests: [{ requestId: "a" }] }));
    const baselines: number[] = [];
    const t = new JournalTailer(file, { onBaseline: (s) => baselines.push(s.requests!.length), onUpdate: () => {} });
    t.poll();
    expect(baselines).toEqual([1]);
  });
});

describe("seedMessages", () => {
  it("includes the last turns, also one still in progress, and skips fence-only text", () => {
    const s: ChatSession = {
      requests: [
        { requestId: "1", message: { text: "q1" }, response: [text("a1")], elapsedMs: 1 },
        { requestId: "2", message: { text: "q2" }, response: [text("partial")] },
        { requestId: "3", message: { text: "q3" }, response: [text("```\n")] },
      ],
    };
    expect(seedMessages(s)).toEqual([
      { type: "USER_MESSAGE", text: "q1" },
      { type: "AGENT_MESSAGE", text: "a1" },
      { type: "USER_MESSAGE", text: "q2" },
      { type: "AGENT_MESSAGE", text: "partial" },
      { type: "USER_MESSAGE", text: "q3" },
    ]);
  });
});
