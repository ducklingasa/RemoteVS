import type { Item } from "./reducer";

type ToolItem = Extract<Item, { kind: "tool" }>;

export type RenderEntry =
  | { kind: "item"; item: Item }
  | { kind: "tools"; id: string; tools: ToolItem[] };

/** Collapses runs of two or more consecutive tool calls into one group. */
export function groupTools(items: Item[]): RenderEntry[] {
  const out: RenderEntry[] = [];
  let run: ToolItem[] = [];
  const flush = () => {
    if (run.length === 1) out.push({ kind: "item", item: run[0]! });
    else if (run.length > 1) out.push({ kind: "tools", id: run[0]!.id, tools: run });
    run = [];
  };
  for (const item of items) {
    if (item.kind === "tool") run.push(item);
    else {
      flush();
      out.push({ kind: "item", item });
    }
  }
  flush();
  return out;
}

/** One animation step of the reveal: catches up in roughly a second however long the text is. */
export function nextShown(shown: number, target: number): number {
  if (shown >= target) return target;
  const step = Math.max(2, Math.ceil((target - shown) / 12));
  return Math.min(target, shown + step);
}

export function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}
