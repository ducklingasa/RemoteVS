import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionBlock, SessionInfo, SessionTurn } from "../server/protocol";
import { renderBlocks } from "./blocks";
import { applyEntry, requestText, type ChatSession } from "./journal";
import { listSessionFiles } from "./sessionLocator";

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_LISTED = 20;
const MAX_TURNS = 40;
const MAX_TEXT = 20_000;

export function sessionIdOf(file: string): string {
  return path.basename(file).replace(/\.jsonl?$/i, "");
}

/** Rebuilds a stored chat session from its `.jsonl` journal or `.json` snapshot. */
export function loadSession(file: string): ChatSession | null {
  try {
    if (fs.statSync(file).size > MAX_BYTES) return null;
    const raw = fs.readFileSync(file, "utf8");
    if (file.toLowerCase().endsWith(".json")) return JSON.parse(raw) as ChatSession;
    let root: ChatSession | null = null;
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        root = applyEntry(root, JSON.parse(line));
      } catch {
        // skip malformed entries
      }
    }
    return root;
  } catch {
    return null;
  }
}

function titleOf(s: ChatSession | null): string {
  const t = s?.customTitle?.trim() || requestText(s?.requests?.[0] ?? {});
  if (!t) return "New session";
  return t.length > 60 ? t.slice(0, 60) + "…" : t;
}

/** Read-only access to the chat sessions stored for this workspace. */
export class SessionIndex {
  private readonly titles = new Map<string, string>();

  constructor(private readonly dir: string) {}

  list(liveFile: string | undefined): SessionInfo[] {
    const files = listSessionFiles(this.dir).slice(0, MAX_LISTED);
    const out = files.map((f) => {
      const cacheKey = `${f.file}|${f.mtimeMs}`;
      let title = this.titles.get(cacheKey);
      if (title === undefined) {
        title = titleOf(loadSession(f.file));
        this.titles.set(cacheKey, title);
      }
      return { id: sessionIdOf(f.file), title, lastActivity: f.mtimeMs, isLive: f.file === liveFile };
    });
    const keep = new Set(files.map((f) => `${f.file}|${f.mtimeMs}`));
    for (const k of [...this.titles.keys()]) if (!keep.has(k)) this.titles.delete(k);
    return out;
  }

  /** `id` comes from the phone, so it is only ever matched against known files, never joined into a path. */
  view(id: string): { turns?: SessionTurn[]; error?: string } {
    const file = listSessionFiles(this.dir).find((f) => sessionIdOf(f.file) === id)?.file;
    if (!file) return { error: "Session not found." };
    const session = loadSession(file);
    if (!session?.requests) return { error: "Session is too large to preview, or could not be read." };

    const turns: SessionTurn[] = [];
    for (const r of session.requests.slice(-MAX_TURNS)) {
      const user = requestText(r);
      if (user) turns.push({ role: "user", text: user.slice(0, MAX_TEXT) });
      const blocks: SessionBlock[] = [];
      for (const b of renderBlocks(r.response ?? [])) {
        if (b.type === "text") blocks.push({ type: "text", text: b.text.slice(0, MAX_TEXT) });
        else if (b.type === "tool") blocks.push({ type: "tool", text: b.text, isComplete: b.isComplete });
      }
      if (blocks.length) turns.push({ role: "assistant", blocks });
    }
    return { turns };
  }
}
