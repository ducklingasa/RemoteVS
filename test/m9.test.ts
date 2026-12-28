import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EchoGuard } from "../src/copilot/echo";
import { LiveExporter } from "../src/copilot/exporter";
import { Injector, type ChatApi } from "../src/copilot/inject";
import type { ChatRequest, ChatSession } from "../src/copilot/journal";
import { LiveEmitter } from "../src/copilot/liveEmitter";
import { ensureTls } from "../src/net/cert";
import { ActionCodeStore } from "../src/push/actionCodes";
import { Notifier } from "../src/push/notifier";
import type { PushPayload } from "../src/push/pushManager";
import { startServer, type RunningServer } from "../src/server/httpServer";
import { WsHub } from "../src/server/wsHub";

describe("ActionCodeStore", () => {
  it("redeems a code once and kills the sibling code of the same tool call", () => {
    const s = new ActionCodeStore();
    const c = s.issue("tool-1");
    expect(c.allow).toMatch(/^[0-9a-f]{32}$/);
    expect(c.allow).not.toBe(c.skip);
    expect(s.redeem(c.skip)).toEqual({ toolId: "tool-1", action: "skip" });
    expect(s.redeem(c.skip)).toBeNull();
    expect(s.redeem(c.allow)).toBeNull();
  });

  it("rejects malformed, unknown and expired codes", () => {
    let now = 1000;
    const s = new ActionCodeStore(() => now, 100);
    const c = s.issue("t");
    for (const bad of [undefined, 5, "", "../x", "A".repeat(32), "a".repeat(32)]) expect(s.redeem(bad)).toBeNull();
    now += 101;
    expect(s.redeem(c.allow)).toBeNull();
  });

  it("revokes by tool and replaces older codes when re-issued", () => {
    const s = new ActionCodeStore();
    const first = s.issue("t");
    const second = s.issue("t");
    expect(s.redeem(first.allow)).toBeNull();
    s.revoke("t");
    expect(s.redeem(second.allow)).toBeNull();
  });
});

describe("Notifier approval buttons", () => {
  const confirm = (toolId: string) => ({ type: "AGENT_CONFIRM" as const, toolId, title: "Run command", message: "npm test", buttons: ["Allow", "Skip"] });

  it("adds Allow and Skip with codes to an approval notification, and revokes them when it resolves", () => {
    const sent: PushPayload[] = [];
    const codes = new ActionCodeStore();
    const n = new Notifier({ push: { notify: async (p) => void sent.push(p) }, actionCodes: codes });
    n.consider(confirm("t1"));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.actions).toEqual([
      { action: "allow", title: "Allow" },
      { action: "skip", title: "Skip" },
    ]);
    const code = sent[0]!.codes!.allow!;
    n.consider({ type: "AGENT_CONFIRM_RESOLVED", toolId: "t1" });
    expect(codes.redeem(code)).toBeNull();
  });

  it("keeps the first notification's codes valid when a duplicate is suppressed", () => {
    const sent: PushPayload[] = [];
    const codes = new ActionCodeStore();
    const n = new Notifier({ push: { notify: async (p) => void sent.push(p) }, actionCodes: codes });
    n.consider(confirm("t1"));
    n.consider(confirm("t1"));
    expect(sent).toHaveLength(1);
    expect(codes.redeem(sent[0]!.codes!.allow)).toEqual({ toolId: "t1", action: "allow" });
  });

  it("sends plain notifications without buttons when no code store is given", () => {
    const sent: PushPayload[] = [];
    const n = new Notifier({ push: { notify: async (p) => void sent.push(p) } });
    n.consider(confirm("t1"));
    expect(sent[0]).not.toHaveProperty("actions");
  });
});

describe("POST /action", () => {
  let dir: string;
  let running: RunningServer;
  let caPem: string;
  const seen: string[] = [];
  const codes = new ActionCodeStore();

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcr-action-test-"));
    const pwa = path.join(dir, "pwa");
    fs.mkdirSync(pwa);
    fs.writeFileSync(path.join(pwa, "index.html"), "<html></html>");
    const tls = await ensureTls(path.join(dir, "tls"), ["127.0.0.1"]);
    caPem = fs.readFileSync(path.join(dir, "tls", "ca.crt.pem"), "utf8");
    running = await startServer(
      {
        tls,
        caDer: tls.caDer,
        pwaDir: pwa,
        getToken: () => "x".repeat(32),
        hub: new WsHub(),
        onAction: (code) => {
          const hit = codes.redeem(code);
          if (!hit) return { ok: false, message: "This approval is no longer pending." };
          seen.push(`${hit.action}:${hit.toolId}`);
          return { ok: true, message: "Done." };
        },
        log: () => {},
      },
      34200,
    );
  }, 120_000);

  afterAll(async () => {
    await running.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function post(code: string, headers: Record<string, string> = {}): Promise<{ status: number; json: { ok: boolean; message: string } }> {
    return new Promise((resolve, reject) => {
      const req = https.request(
        { host: "127.0.0.1", port: running.port, path: `/action?code=${encodeURIComponent(code)}`, method: "POST", ca: caPem, headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString()) }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  it("applies a valid code once without any access token", async () => {
    const c = codes.issue("tool-9");
    expect(await post(c.allow)).toMatchObject({ status: 200, json: { ok: true } });
    expect(seen).toEqual(["allow:tool-9"]);
    expect((await post(c.allow)).status).toBe(410);
    expect((await post(c.skip)).status).toBe(410);
    expect(seen).toHaveLength(1);
  });

  it("rejects cross-site requests before looking at the code", async () => {
    const c = codes.issue("tool-10");
    expect((await post(c.allow, { Origin: "https://evil.example" })).status).toBe(403);
    expect(seen).toHaveLength(1);
    expect((await post(c.allow)).status).toBe(200);
  });
});

describe("Injector follows a steered request", () => {
  it("keeps following the steered request and does not complain about its mode", async () => {
    const warnings: string[] = [];
    let step = 0;
    const t0 = Date.now();
    const original = { requestId: "r1", message: { text: "first" }, response: [{ value: "a" }], result: {}, timestamp: t0 };
    const steered = (done: boolean): ChatRequest => ({
      requestId: "r2",
      message: { text: "also this" },
      response: [{ value: "b" }],
      ...(done ? { result: {} } : {}),
      timestamp: t0 + 1000,
      modeInfo: { kind: "agent", isBuiltin: true },
    });
    const api: ChatApi = {
      uriFor: (f) => f,
      writeClipboard: async () => {},
      notify: () => {},
      exec: async (command, ...args) => {
        if (command === "workbench.action.chat.export") {
          step++;
          // The first prompt is already finished by the time the steered one is visible.
          const requests = step < 3 ? [original, steered(false)] : [original, steered(true)];
          fs.writeFileSync(args[0] as string, JSON.stringify({ requests } satisfies ChatSession));
        }
        return undefined;
      },
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcr-steer-"));
    try {
      const emitter = new LiveEmitter({ send: () => {}, streamSet: () => {}, streamChunk: () => {}, streamEnd: () => {} });
      emitter.baseline({ requests: [] });
      let finished = 0;
      const inj = new Injector({
        api,
        echo: new EchoGuard(),
        exporter: new LiveExporter(api, dir),
        feed: (s) => emitter.update(s),
        finish: () => void finished++,
        log: () => {},
        warn: (t) => void warnings.push(t),
        pollMs: 10,
        steerSettleMs: 0,
      });
      const run = inj.inject("first", "ask");
      await new Promise((r) => setTimeout(r, 5));
      await inj.steer("also this");
      await run;
      expect(step).toBeGreaterThanOrEqual(3);
      expect(finished).toBe(1);
      expect(warnings).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
