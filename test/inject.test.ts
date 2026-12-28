import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EchoGuard } from "../src/copilot/echo";
import { LiveExporter } from "../src/copilot/exporter";
import { Injector, MODE_NAMES, modeMatches, type ChatApi } from "../src/copilot/inject";
import type { ChatSession } from "../src/copilot/journal";
import { LiveEmitter } from "../src/copilot/liveEmitter";

describe("EchoGuard", () => {
  it("matches a noted text once and expires old notes", () => {
    let now = 0;
    const g = new EchoGuard(1000, () => now);
    g.note("  hello ");
    expect(g.consume("hello")).toBe(true);
    expect(g.consume("hello")).toBe(false);
    g.note("again");
    now = 2000;
    expect(g.consume("again")).toBe(false);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const md = (value: string) => ({ value });

describe("modeMatches", () => {
  it("compares the requested mode with the recorded one", () => {
    const r = (kind: string, isBuiltin = true) => ({ modeInfo: { kind, isBuiltin } });
    expect(modeMatches("agent", r("agent"))).toBe(true);
    expect(modeMatches("agent", r("ask"))).toBe(false);
    expect(modeMatches("agent", r("agent", false))).toBe(false);
    expect(modeMatches("plan", r("agent", false))).toBe(true);
    expect(modeMatches("plan", r("agent"))).toBe(false);
    expect(modeMatches("ask", r("ask"))).toBe(true);
    expect(modeMatches("edit", r("edit"))).toBe(true);
    expect(modeMatches("agent", {})).toBeUndefined();
  });

  it("names built-in modes by kind and custom modes by display name", () => {
    expect(MODE_NAMES).toEqual({ agent: "agent", ask: "ask", edit: "edit", plan: "Plan" });
  });
});

describe("Injector", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcr-inject-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function setup(opts: { openMs: number; fail?: boolean; snapshots: ChatSession[] }) {
    const events: string[] = [];
    const echo = new EchoGuard();
    const emitter = new LiveEmitter(
      {
        send: (m) => events.push(m.type === "USER_MESSAGE" ? `user:${m.text}` : m.type),
        streamSet: (id, t) => events.push(`set:${t}`),
        streamChunk: (id, t) => events.push(`chunk:${t}`),
        streamEnd: () => events.push("end"),
      },
      { isEcho: (t) => echo.consume(t), doneDelayMs: 10_000 },
    );
    emitter.baseline({ requests: [] });
    const calls: string[] = [];
    const warnings: string[] = [];
    const openArgs: unknown[] = [];
    let n = 0;
    const clipboard: string[] = [];
    const api: ChatApi = {
      uriFor: (f) => f,
      writeClipboard: async (t) => void clipboard.push(t),
      notify: () => {},
      exec: async (command, ...args) => {
        calls.push(command);
        if (command === "workbench.action.chat.open" && args.length) {
          openArgs.push(args[0]);
          if (opts.fail) throw new Error("boom");
          await sleep(opts.openMs);
        } else if (command === "workbench.action.chat.export") {
          const snap = opts.snapshots[Math.min(n++, opts.snapshots.length - 1)]!;
          fs.writeFileSync(args[0] as string, JSON.stringify(snap));
        }
        return undefined;
      },
    };
    const inj = new Injector({
      api,
      echo,
      exporter: new LiveExporter(api, dir),
      feed: (s) => emitter.update(s),
      finish: () => emitter.finish(),
      log: () => {},
      warn: (t) => void warnings.push(t),
      pollMs: 20,
    });
    return { inj, events, calls, clipboard, openArgs, warnings };
  }

  const req = (response: unknown[], done = false) => ({
    requestId: "r1",
    message: { text: "do it" },
    response,
    ...(done ? { result: {} } : {}),
  });

  it("streams the reply while chat.open blocks, hides the echoed prompt and finishes", async () => {
    const { inj, events, calls, openArgs } = setup({
      openMs: 700,
      snapshots: [{ requests: [req([md("Hel")])] }, { requests: [req([md("Hello wor")])] }, { requests: [req([md("Hello world")], true)] }],
    });
    await inj.inject("do it", "agent");
    expect(openArgs[0]).toMatchObject({ query: "do it", mode: "agent", blockOnResponse: true });
    expect(events.some((e) => e.startsWith("user:"))).toBe(false);
    expect(events).toContain("set:Hel");
    expect(events.filter((e) => e.startsWith("chunk:")).join("")).toContain("lo wor");
    expect(events.at(-1)).toBe("COPILOT_DONE");
    expect(events.filter((e) => e === "COPILOT_DONE")).toHaveLength(1);
  });

  it("keeps watching when chat.open returns immediately (not blocking) until the turn completes", async () => {
    const { inj, events } = setup({
      openMs: 0,
      snapshots: [{ requests: [req([])] }, { requests: [req([md("Part")])] }, { requests: [req([md("Part two")], true)] }],
    });
    await inj.inject("do it", undefined);
    expect(events).toContain("set:Part");
    expect(events.at(-1)).toBe("COPILOT_DONE");
  });

  it("keeps following the turn after chat.open returns early (tool waiting for approval)", async () => {
    const { inj, events } = setup({
      openMs: 400,
      snapshots: [
        { requests: [req([md("Working")])] },
        { requests: [req([md("Working")])] },
        { requests: [req([md("Working")])] },
        { requests: [req([md("Working"), md(" and more")])] },
        { requests: [req([md("Working and more")], true)] },
      ],
    });
    await inj.inject("do it", "plan");
    expect(events.filter((e) => e.startsWith("chunk:")).join("")).toContain("and more");
    expect(events.filter((e) => e === "COPILOT_DONE")).toHaveLength(1);
    expect(events.at(-1)).toBe("COPILOT_DONE");
  });

  it("does not mistake an older identical prompt for the new one", async () => {
    const old = { requestId: "old", message: { text: "do it" }, response: [md("old answer")], result: {}, timestamp: Date.now() - 3_600_000 };
    const { inj, events } = setup({
      openMs: 400,
      snapshots: [{ requests: [old] }, { requests: [old] }, { requests: [old, { ...req([md("new")], true), requestId: "r2", timestamp: Date.now() }] }],
    });
    await inj.inject("do it", undefined);
    expect(events).not.toContain("set:old answer");
    expect(events).toContain("set:new");
  });

  it("warns the phone when VS Code ran the prompt in another mode", async () => {
    const ask = { ...req([md("hi")], true), modeInfo: { kind: "ask", isBuiltin: true } };
    const { inj, warnings } = setup({ openMs: 400, snapshots: [{ requests: [ask] }] });
    await inj.inject("do it", "agent");
    expect(warnings).toEqual(["VS Code ran this prompt in ask mode, not agent."]);
  });

  it("stays quiet when the mode matches or cannot be read", async () => {
    const agent = { ...req([md("hi")], true), modeInfo: { kind: "agent", isBuiltin: true } };
    const a = setup({ openMs: 400, snapshots: [{ requests: [agent] }] });
    await a.inj.inject("do it", "agent");
    expect(a.warnings).toEqual([]);
    const b = setup({ openMs: 400, snapshots: [{ requests: [req([md("hi")], true)] }] });
    await b.inj.inject("do it", "agent");
    expect(b.warnings).toEqual([]);
  });

  it("falls back to the clipboard when chat.open fails", async () => {
    const { inj, clipboard, events } = setup({ openMs: 0, fail: true, snapshots: [{ requests: [] }] });
    await inj.inject("do it", "ask");
    expect(clipboard).toEqual(["do it"]);
    expect(events).toEqual([]);
  });

  it("serializes concurrent prompts", async () => {
    const { inj, calls } = setup({
      openMs: 150,
      snapshots: [{ requests: [req([md("x")], true)] }],
    });
    const a = inj.inject("do it", undefined);
    const b = inj.inject("do it", undefined);
    await Promise.all([a, b]);
    expect(calls.filter((c) => c === "workbench.action.chat.open")).toHaveLength(2);
    const opens = calls.map((c, i) => [c, i] as const).filter(([c]) => c === "workbench.action.chat.open").map(([, i]) => i);
    // the second open happens only after the first run finished its exports
    expect(calls.slice(opens[0]! + 1, opens[1]!).some((c) => c === "workbench.action.chat.export")).toBe(true);
  });
});
