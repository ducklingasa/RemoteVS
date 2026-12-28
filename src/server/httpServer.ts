import * as fs from "node:fs";
import * as https from "node:https";
import * as path from "node:path";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { FailureLimiter, tokensEqual } from "./auth";
import { checkUpload } from "./uploadRules";
import type { UploadStore } from "./uploads";
import type { WsHub } from "./wsHub";

export interface ServerOptions {
  tls: { key: string; cert: string };
  caDer: Buffer;
  pwaDir: string;
  getToken: () => string;
  hub: WsHub;
  /** Enables `POST /upload` when set. */
  uploads?: UploadStore;
  /** Enables `POST /action?code=` (notification buttons); the code is the credential. */
  onAction?: (code: string) => { ok: boolean; message: string };
  log: (line: string) => void;
}

export interface RunningServer {
  port: number;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'";

/** Cross-site request guard: a browser's Origin must match the Host it connected to. */
function sameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Resolves a URL path inside root, or null if it would escape it. */
export function resolveInside(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const target = path.resolve(root, "." + path.posix.normalize("/" + decoded));
  const rel = path.relative(root, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return target;
}

function listen(server: https.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(port, "0.0.0.0", () => {
      server.off("error", onError);
      resolve();
    });
  });
}

export async function startServer(opts: ServerOptions, firstPort: number, maxExtra = 20): Promise<RunningServer> {
  const root = path.resolve(opts.pwaDir);
  const limiter = new FailureLimiter();
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 256 * 1024 });

  const server = https.createServer({ key: opts.tls.key, cert: opts.tls.cert }, (req, res) => {
    const headers = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
    const url = new URL(req.url ?? "/", "https://localhost");

    if (req.method === "POST" && url.pathname === "/upload") {
      handleUpload(req, res, url);
      return;
    }

    if (req.method === "POST" && url.pathname === "/action") {
      handleAction(req, res, url);
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, headers).end();
      return;
    }

    if (url.pathname === "/ca.crt") {
      res.writeHead(200, {
        ...headers,
        "Content-Type": "application/x-x509-ca-cert",
        "Content-Disposition": 'attachment; filename="my-copilot-remote-ca.crt"',
        "Content-Length": opts.caDer.length,
      });
      res.end(req.method === "HEAD" ? undefined : opts.caDer);
      return;
    }

    let file = resolveInside(root, url.pathname === "/" ? "/index.html" : url.pathname);
    if (!file) {
      res.writeHead(403, headers).end();
      return;
    }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      // SPA fallback only for extension-less routes.
      if (path.extname(file)) {
        res.writeHead(404, headers).end();
        return;
      }
      file = path.join(root, "index.html");
    }
    if (!fs.existsSync(file)) {
      res.writeHead(404, headers).end();
      return;
    }
    res.writeHead(200, {
      ...headers,
      "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream",
      "Content-Security-Policy": CSP,
      "Cache-Control": file.endsWith("index.html") || file.endsWith("sw.js") ? "no-cache" : "public, max-age=3600",
    });
    if (req.method === "HEAD") res.end();
    else fs.createReadStream(file).pipe(res);
  });

  function handleAction(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, url: URL): void {
    const headers = { "X-Content-Type-Options": "nosniff", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
    const reply = (status: number, body: { ok: boolean; message: string }) => {
      res.writeHead(status, headers);
      res.end(JSON.stringify(body));
    };
    const ip = req.socket.remoteAddress ?? "unknown";
    req.resume();

    if (!opts.onAction) return reply(404, { ok: false, message: "Not available." });
    if (limiter.isBlocked(ip)) return reply(429, { ok: false, message: "Too many attempts." });
    if (!sameOrigin(req.headers.origin, req.headers.host)) return reply(403, { ok: false, message: "Cross-site request." });

    const result = opts.onAction(url.searchParams.get("code") ?? "");
    if (result.ok) limiter.recordSuccess(ip);
    else limiter.recordFailure(ip);
    reply(result.ok ? 200 : 410, result);
  }

  function handleUpload(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, url: URL): void {
    const headers = { "X-Content-Type-Options": "nosniff", "Content-Type": "application/json; charset=utf-8" };
    const fail = (status: number, error: string) => {
      res.writeHead(status, { ...headers, Connection: "close" });
      res.end(JSON.stringify({ error }), () => req.destroy());
    };
    const ip = req.socket.remoteAddress ?? "unknown";

    if (!opts.uploads) return fail(404, "Uploads are not enabled.");
    if (limiter.isBlocked(ip)) return fail(429, "Too many attempts.");
    if (!sameOrigin(req.headers.origin, req.headers.host)) return fail(403, "Cross-site request.");

    const auth = req.headers.authorization ?? "";
    if (!tokensEqual(opts.getToken(), auth.startsWith("Bearer ") ? auth.slice(7) : null)) {
      limiter.recordFailure(ip);
      opts.log(`Rejected upload from ${ip}: bad token.`);
      return fail(401, "Unauthorized.");
    }
    limiter.recordSuccess(ip);

    const name = url.searchParams.get("name") ?? "file";
    const declared = Number(req.headers["content-length"]);
    if (!Number.isFinite(declared) || declared <= 0) return fail(411, "Content-Length is required.");
    const verdict = checkUpload(name, declared);
    if (!verdict.ok) return fail(verdict.status, verdict.error);

    const chunks: Buffer[] = [];
    let received = 0;
    req.on("data", (c: Buffer) => {
      received += c.length;
      if (received > declared) return fail(413, "Body is larger than declared.");
      chunks.push(c);
    });
    req.on("end", () => {
      if (received !== declared || res.writableEnded) return;
      try {
        const saved = opts.uploads!.save(name, Buffer.concat(chunks));
        res.writeHead(200, headers);
        res.end(JSON.stringify(saved));
      } catch {
        fail(500, "Could not store the file.");
      }
    });
  }

  const reject = (socket: Duplex, status: string) => {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };

  server.on("upgrade", (req, socket, head) => {
    const ip = req.socket.remoteAddress ?? "unknown";
    const url = new URL(req.url ?? "/", "https://localhost");
    if (url.pathname !== "/ws") return reject(socket, "404 Not Found");
    if (limiter.isBlocked(ip)) return reject(socket, "429 Too Many Requests");

    // Cross-site WebSocket hijacking guard: browser Origin must match Host.
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== req.headers.host) return reject(socket, "403 Forbidden");
      } catch {
        return reject(socket, "403 Forbidden");
      }
    }

    if (!tokensEqual(opts.getToken(), url.searchParams.get("t"))) {
      limiter.recordFailure(ip);
      opts.log(`Rejected WebSocket from ${ip}: bad token.`);
      return reject(socket, "401 Unauthorized");
    }
    limiter.recordSuccess(ip);
    wss.handleUpgrade(req, socket, head, (ws) => opts.hub.attach(ws));
  });

  let port = firstPort;
  for (;;) {
    try {
      await listen(server, port);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE" && port < firstPort + maxExtra) {
        port++;
        continue;
      }
      throw err;
    }
  }

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
