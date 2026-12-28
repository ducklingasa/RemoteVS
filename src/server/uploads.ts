import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isAttachmentId, sanitizeName } from "./uploadRules";

const DAY_MS = 86_400_000;

export interface SavedUpload {
  id: string;
  name: string;
  size: number;
}

/** Files sent from the phone, kept outside the workspace and removed after a week. */
export class UploadStore {
  constructor(
    private readonly root: string,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 7 * DAY_MS,
  ) {
    fs.mkdirSync(root, { recursive: true });
    this.prune();
  }

  save(name: string, data: Buffer): SavedUpload {
    this.prune();
    const id = randomBytes(16).toString("hex");
    const safe = sanitizeName(name);
    fs.mkdirSync(path.join(this.root, id));
    fs.writeFileSync(path.join(this.root, id, safe), data);
    return { id, name: safe, size: data.length };
  }

  /** Ids come from the phone, so only well-formed ids that exist here are turned into paths. */
  resolve(ids: readonly unknown[]): { paths: string[]; missing: number } {
    const paths: string[] = [];
    let missing = 0;
    for (const id of ids) {
      const file = isAttachmentId(id) ? this.fileFor(id) : null;
      if (file) paths.push(file);
      else missing++;
    }
    return { paths, missing };
  }

  prune(): void {
    const cutoff = this.now() - this.ttlMs;
    try {
      for (const entry of fs.readdirSync(this.root)) {
        const dir = path.join(this.root, entry);
        if (fs.statSync(dir).mtimeMs < cutoff) fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // best effort
    }
  }

  private fileFor(id: string): string | null {
    try {
      const dir = path.join(this.root, id);
      const [name] = fs.readdirSync(dir);
      return name ? path.join(dir, name) : null;
    } catch {
      return null;
    }
  }
}
