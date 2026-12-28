import type { ChatMode } from "../server/protocol";
import type { EchoGuard } from "./echo";
import { ensureRequestIds, isRequestDone, requestText, type ChatRequest, type ChatSession } from "./journal";

export interface ChatApi {
  exec(command: string, ...args: unknown[]): Promise<unknown>;
  uriFor(file: string): unknown;
  writeClipboard(text: string): Promise<void>;
  notify(message: string): void;
}

export interface InjectorDeps {
  api: ChatApi;
  echo: EchoGuard;
  /** Source of live chat snapshots (shared so exports never overlap). */
  exporter: { export(): Promise<ChatSession | null> };
  /** Delivers a snapshot of the live session; the newest request is streamed to the phone. */
  feed(session: ChatSession): void;
  /** Forces the end-of-turn events if the snapshot never reported completion. */
  finish(): void;
  log(line: string): void;
  /** Tells the phone about something that did not go as requested. */
  warn?(text: string): void;
  /** Verbose diagnostics (written to a file by the host); also keeps the last raw export. */
  debug?(line: string): void;
  pollMs?: number;
  maxWaitMs?: number;
  /** Time given to VS Code to read attached files before the prompt is sent. */
  attachSettleMs?: number;
  /** Time given to the chat input to show the text before the steer command runs. */
  steerSettleMs?: number;
}

/** `chat.open` matches `mode` against a mode's name: built-in modes are named by their kind, custom ones by display name. */
export const MODE_NAMES: Record<ChatMode, string> = { agent: "agent", ask: "ask", edit: "edit", plan: "Plan" };

/** Whether the request ran in the requested mode; undefined when the export carries no mode info. */
export function modeMatches(mode: ChatMode, r: ChatRequest): boolean | undefined {
  const m = r.modeInfo;
  if (!m?.kind) return undefined;
  switch (mode) {
    case "agent":
      return m.kind === "agent" && m.isBuiltin !== false;
    case "ask":
      return m.kind === "ask";
    case "edit":
      return m.kind === "edit";
    case "plan":
      return m.kind === "agent" && m.isBuiltin === false;
  }
}

export function describeMode(r: ChatRequest): string {
  const m = r.modeInfo;
  if (!m?.kind) return "unknown";
  return m.isBuiltin === false ? `custom ${m.kind}` : m.kind;
}

type TickResult = "done" | "active" | "nomatch" | "fail";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Sends a prompt to Copilot Chat and mirrors the answer while it is generated. */
export class Injector {
  private queue: Promise<void> = Promise.resolve();
  private diagLogged = false;
  private active = 0;
  /** Texts steered into the running turn; VS Code turns them into the next request, which must be followed too. */
  private readonly steered = new Set<string>();

  constructor(private readonly d: InjectorDeps) {}

  /** True while a phone prompt is being delivered or its answer is being followed. */
  get busy(): boolean {
    return this.active > 0;
  }

  /** Prompts run one at a time. */
  inject(text: string, mode: ChatMode | undefined, files: readonly string[] = []): Promise<void> {
    this.active++;
    const run = this.queue.then(() => this.run(text, mode, files)).finally(() => {
      if (--this.active === 0) this.steered.clear();
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Steers the running request: the steer command reads the focused chat input, so the text is placed there first.
   * The answer is followed by the existing mirror, not by this call.
   */
  async steer(text: string, files: readonly string[] = []): Promise<void> {
    const { api } = this.d;
    this.d.echo.note(text);
    if (this.active > 0) this.steered.add(text.trim());
    this.d.debug?.(`steer start files=${files.length} text=${JSON.stringify(text.slice(0, 40))}`);
    if (files.length > 0) await this.attach(files, undefined);
    await api.exec("workbench.action.chat.open", { query: text, isPartialQuery: true });
    await sleep(this.d.steerSettleMs ?? 300);
    await api.exec("workbench.action.chat.steerWithMessage");
    this.d.debug?.("steer sent");
  }

  private async run(text: string, mode: ChatMode | undefined, files: readonly string[]): Promise<void> {
    const { api, log } = this.d;
    this.d.echo.note(text);
    this.d.debug?.(`inject start mode=${mode ? MODE_NAMES[mode] : "(none)"} files=${files.length} text=${JSON.stringify(text.slice(0, 40))}`);

    if (files.length > 0) await this.attach(files, mode);

    const startedAt = Date.now();
    let finishedAt = 0;
    let failure: unknown;
    const open = (async () => {
      try {
        await api.exec("workbench.action.chat.open", {
          query: text,
          ...(mode ? { mode: MODE_NAMES[mode] } : {}),
          blockOnResponse: true,
        });
      } catch (e) {
        failure = e;
      } finally {
        finishedAt = Date.now();
        this.d.debug?.(`chat.open settled after ${finishedAt - startedAt}ms ${failure ? "(failed)" : "(ok)"}`);
      }
    })();

    await sleep(300);
    if (finishedAt && failure) {
      log(`chat.open failed: ${errorText(failure)}; copying the message to the clipboard instead.`);
      await api.writeClipboard(text);
      await api.exec("workbench.action.chat.open").catch(() => {});
      api.notify("Message copied. Press Ctrl+V then Enter in the chat box.");
      return;
    }

    const pollMs = this.d.pollMs ?? 1000;
    const maxWait = this.d.maxWaitMs ?? 10 * 60_000;
    const check = { mode, done: false };
    // chat.open also returns when a tool or question waits for the user, so only the exported request decides when the turn is over.
    let misses = 0;
    for (;;) {
      if (Date.now() - startedAt > maxWait) break;
      await sleep(pollMs);
      const r = await this.tick(text, startedAt, check);
      if (r === "done") break;
      if (finishedAt && (r === "nomatch" || r === "fail")) {
        if (++misses >= 5) break;
      } else {
        misses = 0;
      }
    }
    await Promise.race([open, sleep(3000)]);
    await this.tick(text, startedAt, check);
    this.d.finish();
    this.d.debug?.(`inject done after ${Date.now() - startedAt}ms`);
  }

  /**
   * chat.open adds attachments without waiting for images to be read, so they get their own call and a short
   * settle time; otherwise the prompt can be sent before the attachment lands.
   */
  private async attach(files: readonly string[], mode: ChatMode | undefined): Promise<void> {
    const { api } = this.d;
    try {
      await api.exec("workbench.action.chat.open", {
        ...(mode ? { mode: MODE_NAMES[mode] } : {}),
        attachFiles: files.map((f) => api.uriFor(f)),
      });
      await sleep(this.d.attachSettleMs ?? 800 + 300 * (files.length - 1));
    } catch (e) {
      this.d.log(`Could not attach files: ${errorText(e)}`);
      this.d.warn?.("The attachments could not be added in VS Code; the prompt is sent without them.");
    }
  }

  /** Exports the live chat, feeds the matching request onward, and reports where that request stands. */
  private async tick(text: string, startedAt: number, check: { mode: ChatMode | undefined; done: boolean }): Promise<TickResult> {
    const t0 = Date.now();
    const session = await this.d.exporter.export();
    const reqs = session?.requests;
    const last = reqs?.[reqs.length - 1];
    if (!this.diagLogged) {
      this.diagLogged = true;
      this.d.log(
        session
          ? `Live export ok: ${reqs?.length ?? 0} requests, requestId ${last?.requestId ? "present" : "missing"}.`
          : "Live export returned nothing; replies will arrive when VS Code saves the chat.",
      );
    }
    // An older, identical prompt in the same chat must not be mistaken for this one.
    const fresh = typeof last?.timestamp !== "number" || last.timestamp >= startedAt - 5000;
    const lastText = last ? requestText(last) : "";
    const match = !!last && (lastText === text.trim() || this.steered.has(lastText)) && fresh;
    this.d.debug?.(
      `tick exportMs=${Date.now() - t0} requests=${reqs?.length ?? 0} lastText=${JSON.stringify(last ? requestText(last).slice(0, 60) : null)} ` +
        `match=${match} parts=${last?.response?.length ?? 0} done=${last ? isRequestDone(last) : false} ` +
        `msgType=${typeof (last as { message?: unknown } | undefined)?.message}`,
    );
    if (!session || !reqs || reqs.length === 0 || !last) return "fail";
    if (!match) return "nomatch";
    if (!check.done && lastText === text.trim()) {
      check.done = true;
      const ok = check.mode ? modeMatches(check.mode, last) : undefined;
      this.d.debug?.(`mode requested=${check.mode ?? "(none)"} actual=${describeMode(last)} ok=${ok}`);
      if (check.mode && ok === false) {
        const msg = `VS Code ran this prompt in ${describeMode(last)} mode, not ${check.mode}.`;
        this.d.log(msg);
        this.d.warn?.(msg);
      }
    }
    this.d.feed(ensureRequestIds(session));
    return isRequestDone(last) ? "done" : "active";
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
