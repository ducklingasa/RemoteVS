import * as fs from "node:fs";
import * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import * as forge from "node-forge";
import { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureTls, leafNeedsRenewal } from "../src/net/cert";
import { resolveInside, startServer, type RunningServer } from "../src/server/httpServer";
import { WsHub } from "../src/server/wsHub";

describe("leafNeedsRenewal", () => {
  const now = new Date("2026-01-01T00:00:00Z");
  const far = now.getTime() + 300 * 86_400_000;
  it("renews when missing, expiring, or IPs are new", () => {
    expect(leafNeedsRenewal(null, ["1.1.1.1"], now)).toBe(true);
    expect(leafNeedsRenewal({ ips: ["1.1.1.1"], notAfter: now.getTime() + 86_400_000 }, ["1.1.1.1"], now)).toBe(true);
    expect(leafNeedsRenewal({ ips: ["1.1.1.1"], notAfter: far }, ["1.1.1.1", "2.2.2.2"], now)).toBe(true);
    expect(leafNeedsRenewal({ ips: ["1.1.1.1", "2.2.2.2"], notAfter: far }, ["1.1.1.1"], now)).toBe(false);
  });
});

describe("resolveInside", () => {
  const root = path.resolve(os.tmpdir(), "pwa-root");
  it("allows paths inside the root", () => {
    expect(resolveInside(root, "/assets/a.js")).toBe(path.join(root, "assets", "a.js"));
  });
  it("neutralizes traversal and rejects bad encodings", () => {
    expect(resolveInside(root, "/../secret")).toBe(path.join(root, "secret"));
    expect(resolveInside(root, "/%2e%2e/%2e%2e/etc/passwd")).toBe(path.join(root, "etc", "passwd"));
    expect(resolveInside(root, "/a%00b")).toBeNull();
    expect(resolveInside(root, "/%E0%A4%A")).toBeNull();
  });
});

describe("TLS + WebSocket server", () => {
  let dir: string;
  let running: RunningServer;
  let caPem: string;
  const hub = new WsHub();
  const token = "t".repeat(32);

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcr-test-"));
    const pwa = path.join(dir, "pwa");
    fs.mkdirSync(pwa);
    fs.writeFileSync(path.join(pwa, "index.html"), "<html>ok</html>");
    const tls = await ensureTls(path.join(dir, "tls"), ["127.0.0.1"]);
    caPem = fs.readFileSync(path.join(dir, "tls", "ca.crt.pem"), "utf8");
    expect(tls.leafRegenerated).toBe(true);
    hub.workspace = "ws-test";
    hub.start();
    running = await startServer(
      { tls, caDer: tls.caDer, pwaDir: pwa, getToken: () => token, hub, log: () => {} },
      34000,
    );
  }, 120_000);

  afterAll(async () => {
    hub.dispose();
    await running.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("serves the CA as DER and it parses", async () => {
    const der = await new Promise<Buffer>((resolve, reject) => {
      https
        .get(`https://127.0.0.1:${running.port}/ca.crt`, { ca: caPem }, (r) => {
          const chunks: Buffer[] = [];
          r.on("data", (c: Buffer) => chunks.push(c));
          r.on("end", () => resolve(Buffer.concat(chunks)));
        })
        .on("error", reject);
    });
    const cert = forge.pki.certificateFromAsn1(forge.asn1.fromDer(der.toString("binary")));
    expect(cert.subject.getField("CN").value).toBe("my-copilot-remote local CA");
  });

  it("completes the handshake with a valid token over a CA-verified connection", async () => {
    const msg = await new Promise<{ type: string; workspace: string }>((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${running.port}/ws?t=${token}`, { ca: caPem });
      ws.on("open", () => ws.send(JSON.stringify({ type: "PHONE_CONNECT" })));
      ws.on("message", (d) => {
        resolve(JSON.parse(d.toString()));
        ws.close();
      });
      ws.on("error", reject);
    });
    expect(msg).toMatchObject({ type: "CONNECTED_ACK", workspace: "ws-test" });
  });

  it("rejects a bad token", async () => {
    const err = await new Promise<Error>((resolve) => {
      const ws = new WebSocket(`wss://127.0.0.1:${running.port}/ws?t=wrong`, { ca: caPem });
      ws.on("error", resolve);
    });
    expect(err.message).toMatch(/401/);
  });

  it("rejects a cross-origin upgrade even with a valid token", async () => {
    const err = await new Promise<Error>((resolve) => {
      const ws = new WebSocket(`wss://127.0.0.1:${running.port}/ws?t=${token}`, {
        ca: caPem,
        headers: { Origin: "https://evil.example" },
      });
      ws.on("error", resolve);
    });
    expect(err.message).toMatch(/403/);
  });
});
