import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatSize, jpegName, scaledSize } from "../pwa/src/attach-core";
import { initialState, reduce } from "../pwa/src/reducer";
import { EchoGuard } from "../src/copilot/echo";
import { LiveExporter } from "../src/copilot/exporter";
import { Injector, type ChatApi } from "../src/copilot/inject";
import type { ChatSession } from "../src/copilot/journal";
import { LiveEmitter } from "../src/copilot/liveEmitter";
import { ensureTls } from "../src/net/cert";
import { startServer, type RunningServer } from "../src/server/httpServer";
import { parsePhoneMessage } from "../src/server/protocol";
import { checkUpload, extensionOf, isAttachmentId, kindOf, MAX_IMAGE_BYTES, MAX_TEXT_BYTES, sanitizeName } from "../src/server/uploadRules";
import { UploadStore } from "../src/server/uploads";
import { WsHub } from "../src/server/wsHub";

describe("upload rules", () => {
  it("classifies files by extension", () => {
    expect(kindOf("shot.PNG")).toBe("image");
    expect(kindOf("a/b/photo.jpeg")).toBe("image");
    expect(kindOf("notes.md")).toBe("text");
    expect(kindOf("run.ps1")).toBe("text");
    for (const bad of ["virus.exe", "archive.zip", "doc.pdf", "noext", ".env.local.bak", ""]) expect(kindOf(bad)).toBeNull();
    expect(extensionOf("a.b.c.TXT")).toBe("txt");
  });

  it("makes names safe and readable", () => {
    expect(sanitizeName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeName("C:\\Users\\me\\My Photo (1).jpg")).toBe("My Photo _1_.jpg");
    expect(sanitizeName("..hidden.txt")).toBe("hidden.txt");
    expect(sanitizeName("   ")).toBe("file");
    expect(sanitizeName("x".repeat(200) + ".txt")).toHaveLength(80);
  });

  it("applies per-kind size limits and rejects unknown types", () => {
    expect(checkUpload("a.png", MAX_IMAGE_BYTES)).toEqual({ ok: true });
    expect(checkUpload("a.png", MAX_IMAGE_BYTES + 1)).toMatchObject({ ok: false, status: 413 });
    expect(checkUpload("a.txt", MAX_TEXT_BYTES + 1)).toMatchObject({ ok: false, status: 413 });
    expect(checkUpload("a.exe", 10)).toMatchObject({ ok: false, status: 415 });
  });

  it("accepts only 32-char hex ids", () => {
    expect(isAttachmentId("a".repeat(32))).toBe(true);
    for (const bad of ["../x", "A".repeat(32), "a".repeat(31), 5, null]) expect(isAttachmentId(bad)).toBe(false);
  });
});

describe("UploadStore", () => {
  it("stores a file under a fresh id and resolves it back, ignoring unknown or malformed ids", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcr-up-"));
    try {
      const s = new UploadStore(path.join(dir, "uploads"));
      const saved = s.save("../My Shot.png", Buffer.from("png-bytes"));
      expect(saved).toMatchObject({ name: "My Shot.png", size: 9 });
      const { paths, missing } = s.resolve([saved.id, "b".repeat(32), "../..", 7]);
      expect(paths).toHaveLength(1);
      expect(fs.readFileSync(paths[0]!, "utf8")).toBe("png-bytes");
      expect(path.basename(paths[0]!)).toBe("My Shot.png");
      expect(missing).toBe(3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes uploads older than the retention period", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcr-up-"));
    try {
      let now = Date.now();
      const s = new UploadStore(dir, () => now, 1000);
      const a = s.save("a.txt", Buffer.from("a"));
      now += 5000;
      s.prune();
      expect(s.resolve([a.id]).paths).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /upload", () => {
  let dir: string;
  let running: RunningServer;
  let caPem: string;
  let uploads: UploadStore;
  const hub = new WsHub();
  const token = "u".repeat(32);

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcr-upload-test-"));
    const pwa = path.join(dir, "pwa");
    fs.mkdirSync(pwa);
    fs.writeFileSync(path.join(pwa, "index.html"), "<html></html>");
    const tls = await ensureTls(path.join(dir, "tls"), ["127.0.0.1"]);
    caPem = fs.readFileSync(path.join(dir, "tls", "ca.crt.pem"), "utf8");
    uploads = new UploadStore(path.join(dir, "uploads"));
    running = await startServer({ tls, caDer: tls.caDer, pwaDir: pwa, getToken: () => token, hub, uploads, log: () => {} }, 34100);
  }, 120_000);

  afterAll(async () => {
    await running.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function post(name: string, body: Buffer, headers: Record<string, string> = {}): Promise<{ status: number; json: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: "127.0.0.1",
          port: running.port,
          path: `/upload?name=${encodeURIComponent(name)}`,
          method: "POST",
          ca: caPem,
          headers: { "Content-Length": body.length, Authorization: `Bearer ${token}`, ...headers },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString() || "{}") }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }

  it("stores an authorised upload and returns its id", async () => {
    const r = await post("shot.png", Buffer.from("fake png"));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ name: "shot.png", size: 8 });
    expect(uploads.resolve([r.json.id]).paths).toHaveLength(1);
  });

  it("rejects a missing or wrong token", async () => {
    expect((await post("a.png", Buffer.from("x"), { Authorization: "Bearer nope" })).status).toBe(401);
    expect((await post("a.png", Buffer.from("x"), { Authorization: "" })).status).toBe(401);
  });

  it("rejects unsupported types, oversized text and cross-site requests", async () => {
    expect((await post("tool.exe", Buffer.from("x"))).status).toBe(415);
    // The size is judged from Content-Length, before any body is read.
    expect((await post("big.txt", Buffer.alloc(0), { "Content-Length": String(MAX_TEXT_BYTES + 10) })).status).toBe(413);
    expect((await post("a.png", Buffer.from("x"), { Origin: "https://evil.example" })).status).toBe(403);
  });
});

describe("protocol: attachments and stop", () => {
  it("keeps valid attachment ids and drops the rest", () => {
    const ok = "a".repeat(32);
    const m = parsePhoneMessage(JSON.stringify({ type: "PHONE_MESSAGE", text: "see", attachments: [ok, "../x", 5] }));
    expect(m).toMatchObject({ type: "PHONE_MESSAGE", attachments: [ok] });
    expect(parsePhoneMessage(JSON.stringify({ type: "PHONE_MESSAGE", text: "see" }))).toMatchObject({ attachments: undefined });
    expect(parsePhoneMessage('{"type":"PHONE_STOP"}')).toEqual({ type: "PHONE_STOP" });
  });

  it("caps attachments at five", () => {
    const ids = Array.from({ length: 8 }, (_, i) => String(i).repeat(32).slice(0, 32));
    const m = parsePhoneMessage(JSON.stringify({ type: "PHONE_MESSAGE", text: "x", attachments: ids }));
    expect(m && m.type === "PHONE_MESSAGE" && m.attachments).toHaveLength(5);
  });
});

describe("Injector with attachments", () => {
  it("attaches in its own call and settles before sending the prompt", async () => {
    const calls: Array<{ command: string; args: unknown[] }> = [];
    const done = { requestId: "r1", message: { text: "look" }, response: [{ value: "ok" }], result: {}, timestamp: Date.now() };
    const api: ChatApi = {
      uriFor: (f) => `uri:${f}`,
      writeClipboard: async () => {},
      notify: () => {},
      exec: async (command, ...args) => {
        calls.push({ command, args });
        if (command === "workbench.action.chat.export") fs.writeFileSync(args[0] as string, JSON.stringify({ requests: [done] } satisfies ChatSession));
        return undefined;
      },
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcr-inj-"));
    try {
      const emitter = new LiveEmitter({ send: () => {}, streamSet: () => {}, streamChunk: () => {}, streamEnd: () => {} });
      emitter.baseline({ requests: [] });
      const inj = new Injector({
        api,
        echo: new EchoGuard(),
        exporter: new LiveExporter(api, dir),
        feed: (s) => emitter.update(s),
        finish: () => emitter.finish(),
        log: () => {},
        pollMs: 10,
        attachSettleMs: 0,
      });
      await inj.inject("look", "ask", ["C:\\u\\a.png", "C:\\u\\b.txt"]);
      const opens = calls.filter((c) => c.command === "workbench.action.chat.open");
      expect(opens).toHaveLength(2);
      expect(opens[0]!.args[0]).toEqual({ mode: "ask", attachFiles: ["uri:C:\\u\\a.png", "uri:C:\\u\\b.txt"] });
      expect(opens[1]!.args[0]).toMatchObject({ query: "look", mode: "ask", blockOnResponse: true });
      expect(opens[1]!.args[0]).not.toHaveProperty("attachFiles");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Injector.steer", () => {
  it("puts the text in the chat input, then runs the steer command", async () => {
    const calls: Array<{ command: string; args: unknown[] }> = [];
    const api: ChatApi = {
      uriFor: (f) => `uri:${f}`,
      writeClipboard: async () => {},
      notify: () => {},
      exec: async (command, ...args) => void calls.push({ command, args }),
    };
    const echo = new EchoGuard();
    const inj = new Injector({
      api,
      echo,
      exporter: { export: async () => null },
      feed: () => {},
      finish: () => {},
      log: () => {},
      steerSettleMs: 0,
    });
    await inj.steer("use tabs");
    expect(calls.map((c) => c.command)).toEqual(["workbench.action.chat.open", "workbench.action.chat.steerWithMessage"]);
    expect(calls[0]!.args[0]).toEqual({ query: "use tabs", isPartialQuery: true });
  });
});

describe("LiveEmitter.isBusy", () => {
  const sink = { send: () => {}, streamSet: () => {}, streamChunk: () => {}, streamEnd: () => {} };

  it("is busy only while the newest request is unfinished and recent", () => {
    const e = new LiveEmitter(sink);
    const now = 10_000_000;
    e.baseline({ requests: [{ requestId: "a", message: { text: "q" }, response: [], timestamp: now - 1000 }] });
    expect(e.isBusy(now)).toBe(true);
    expect(e.isBusy(now + 31 * 60_000)).toBe(false);
    e.baseline({ requests: [{ requestId: "a", message: { text: "q" }, response: [], result: {}, timestamp: now - 1000 }] });
    expect(e.isBusy(now)).toBe(false);
    e.baseline({ requests: [] });
    expect(e.isBusy(now)).toBe(false);
  });
});

describe("phone busy state and attachment helpers", () => {
  it("tracks busy from typing until done, and from a local send", () => {
    let s = reduce(initialState, { type: "COPILOT_TYPING" });
    expect(s.busy).toBe(true);
    s = reduce(s, { type: "AGENT_STREAM_SET", streamId: "x", text: "hi" });
    expect(s.busy).toBe(true);
    s = reduce(s, { type: "COPILOT_DONE" });
    expect(s.busy).toBe(false);
    s = reduce(s, { type: "LOCAL_USER_MESSAGE", text: "go", attachments: [{ name: "a.png", thumb: "blob:1" }] });
    expect(s.busy).toBe(true);
    expect(s.items.at(-1)).toMatchObject({ kind: "user", attachments: [{ name: "a.png" }] });
    s = reduce(s, { type: "USER_MESSAGE", text: "go", timestamp: Date.now() });
    expect(s.items.filter((i) => i.kind === "user")).toHaveLength(1);
  });

  it("resets busy on history replay", () => {
    const s = reduce({ ...initialState, busy: true }, { type: "HISTORY_REPLAY", messages: [] });
    expect(s.busy).toBe(false);
  });

  it("scales images, formats sizes and renames to jpg", () => {
    expect(scaledSize(4000, 3000, 2048)).toEqual({ width: 2048, height: 1536 });
    expect(scaledSize(1000, 800, 2048)).toEqual({ width: 1000, height: 800 });
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(2048)).toBe("2 KB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(jpegName("IMG_0001.HEIC")).toBe("IMG_0001.jpg");
    expect(jpegName("photo")).toBe("photo.jpg");
  });
});
