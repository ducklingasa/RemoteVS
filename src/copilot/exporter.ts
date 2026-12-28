import * as fs from "node:fs";
import * as path from "node:path";
import type { ChatSession } from "./journal";

export interface ExportApi {
  exec(command: string, ...args: unknown[]): Promise<unknown>;
  uriFor(file: string): unknown;
}

/** Exports the live chat widget via a VS Code command; calls are serialized so they never share the temp file concurrently. */
export class LiveExporter {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly api: ExportApi,
    private readonly dir: string,
    private readonly debug?: (line: string) => void,
  ) {}

  export(): Promise<ChatSession | null> {
    const run = this.chain.then(() => this.once());
    this.chain = run.catch(() => {});
    return run;
  }

  private async once(): Promise<ChatSession | null> {
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, `live-${process.pid}.json`);
    fs.rmSync(file, { force: true });
    try {
      await this.api.exec("workbench.action.chat.export", this.api.uriFor(file));
    } catch (e) {
      this.debug?.(`export command failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
    for (let i = 0; i < 20; i++) {
      try {
        const raw = fs.readFileSync(file, "utf8");
        if (raw.length > 0) {
          const parsed = JSON.parse(raw) as ChatSession;
          if (this.debug) fs.writeFileSync(path.join(this.dir, "last-export.json"), raw);
          fs.rmSync(file, { force: true });
          return parsed;
        }
      } catch {
        // not written yet
      }
      await new Promise<void>((r) => setTimeout(r, 50));
    }
    this.debug?.("export file never appeared");
    return null;
  }
}
