import * as fs from "node:fs";
import * as path from "node:path";

export interface SessionFile {
  file: string;
  mtimeMs: number;
}

/** `storageUri` is `<workspaceStorage>/<hash>/<extension id>`; Copilot's data sits next to it. */
export function sessionsDirFor(storagePath: string): string {
  return path.join(path.dirname(storagePath), "chatSessions");
}

export function listSessionFiles(dir: string): SessionFile[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.endsWith(".jsonl") || n.endsWith(".json"))
      .map((n) => {
        const file = path.join(dir, n);
        return { file, mtimeMs: fs.statSync(file).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
}

export function newestSessionFile(dir: string): string | null {
  return listSessionFiles(dir)[0]?.file ?? null;
}
