export interface ChatRequest {
  requestId?: string;
  timestamp?: number;
  modeInfo?: { kind?: string; isBuiltin?: boolean };
  message?: { text?: string; value?: string };
  response?: unknown[];
  result?: unknown;
  elapsedMs?: number;
  isCanceled?: boolean;
}

export interface ChatSession {
  requests?: ChatRequest[];
  customTitle?: string;
}

type Path = Array<string | number>;

interface Entry {
  kind?: number;
  k?: Path;
  v?: unknown;
  i?: number;
}

function container(root: unknown, path: Path): unknown {
  let o: unknown = root;
  for (const seg of path) {
    if (o === null || typeof o !== "object") throw new Error("bad journal path");
    o = (o as Record<string | number, unknown>)[seg];
  }
  return o;
}

/**
 * Applies one journal line. kind 0 = snapshot, 1 = set at path,
 * 2 = push onto the array at path after truncating it to `i` (when given).
 * Returns the (possibly new) root.
 */
export function applyEntry(root: ChatSession | null, entry: unknown): ChatSession | null {
  const e = entry as Entry;
  if (e.kind === 0) return (e.v ?? null) as ChatSession | null;
  if (root === null || !Array.isArray(e.k) || e.k.length === 0) return root;

  const parent = container(root, e.k.slice(0, -1));
  if (parent === null || typeof parent !== "object") throw new Error("bad journal path");
  const last = e.k[e.k.length - 1] as string | number;
  const slot = parent as Record<string | number, unknown>;

  if (e.kind === 1) {
    slot[last] = e.v;
  } else if (e.kind === 2) {
    const arr = slot[last];
    if (!Array.isArray(arr) || !Array.isArray(e.v)) throw new Error("bad journal push");
    if (typeof e.i === "number") arr.length = Math.min(e.i, arr.length);
    arr.push(...e.v);
  }
  return root;
}

export function requestText(r: ChatRequest): string {
  const m = r.message;
  return (typeof m?.text === "string" ? m.text : typeof m?.value === "string" ? m.value : "").trim();
}

export function isRequestDone(r: ChatRequest): boolean {
  return r.result !== undefined || r.elapsedMs !== undefined || r.isCanceled === true;
}

/** Exported snapshots may omit request ids; give those requests a stable synthetic one. */
export function ensureRequestIds(session: ChatSession): ChatSession {
  return {
    ...session,
    requests: (session.requests ?? []).map((r, i) => (r.requestId ? r : { ...r, requestId: `export:${i}:${requestText(r).length}` })),
  };
}
