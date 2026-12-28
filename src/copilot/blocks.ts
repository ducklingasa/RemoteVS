import type { QuestionInfo } from "../server/protocol";

export type Block =
  | { type: "text"; key: string; text: string }
  | {
      type: "tool";
      key: string;
      toolId: string;
      text: string;
      isComplete: boolean;
      /** Serialized as incomplete with no confirmation decision yet: waiting for approval, or still streaming its arguments. */
      pending: boolean;
      confirm: { title: string; message: string };
    }
  | { type: "question"; key: string; id: string; questions: QuestionInfo[]; isUsed: boolean };

const NO_CONFIRM = { title: "", message: "" };

const IGNORED = new Set([
  "thinking",
  "progressTaskSerialized",
  "progressMessage",
  "mcpServersStarting",
  "undoStop",
  "prepareToolInvocation",
  "codeblockUri",
]);

// VS Code wraps edit groups in empty code fences that carry no content.
const EMPTY_FENCE = /(^|\n)```[ \t]*\n[ \t]*\n```[ \t]*(?=\n|$)/g;

type Part = Record<string, unknown>;

function isPart(p: unknown): p is Part {
  return typeof p === "object" && p !== null;
}

function messageText(v: unknown): string {
  if (typeof v === "string") return v;
  if (isPart(v)) {
    const s = v.value ?? v.content;
    if (typeof s === "string") return s;
  }
  return "";
}

/** Drops markdown links but keeps their label (or the target's file name when the label is empty). */
function plain(s: string): string {
  return s.replace(/\[([^\]]*)\]\(([^)]*)\)/g, (_m, label: string, target: string) => {
    if (label) return label;
    try {
      return decodeURIComponent(target).split(/[\\/]/).filter(Boolean).pop() ?? "";
    } catch {
      return "";
    }
  });
}

function baseName(uri: unknown): string {
  if (!isPart(uri)) return "file";
  const p = typeof uri.path === "string" ? uri.path : typeof uri.fsPath === "string" ? uri.fsPath : "";
  return p.split(/[\\/]/).filter(Boolean).pop() ?? "file";
}

export function renderBlocks(parts: unknown[]): Block[] {
  const blocks: Block[] = [];
  let run = "";
  let runs = 0;
  let inEdit = false;

  const flush = () => {
    const text = run.replace(EMPTY_FENCE, "$1").replace(/^\s+/, "");
    // A run of only backticks is a fence fragment with nothing inside it.
    if (text.trim() && !/^[`\s]+$/.test(text)) blocks.push({ type: "text", key: `text:${runs}`, text });
    if (run) runs++;
    run = "";
  };

  for (const raw of parts) {
    if (!isPart(raw)) continue;
    const kind = typeof raw.kind === "string" ? raw.kind : "";
    if (kind === "codeblockUri") {
      // The opening fence before an edit group and the closing one after it belong to the edit, not to the prose.
      run = run.replace(/(^|\n)```[ \t]*\n?$/, "$1");
      inEdit = true;
      continue;
    }
    if (IGNORED.has(kind)) continue;

    if (kind === "" || kind === "markdownContent") {
      if (typeof raw.value === "string") {
        let v = raw.value;
        if (inEdit) {
          v = v.replace(/^\s*```[ \t]*\n?/, "");
          if (v.trim()) inEdit = false;
        }
        run += v;
      }
      continue;
    }
    if (kind === "inlineReference") {
      const name = typeof raw.name === "string" ? raw.name : baseName(raw.inlineReference);
      run += "`" + name + "`";
      continue;
    }

    if (kind === "toolInvocationSerialized" || kind === "toolInvocation") {
      inEdit = false;
      flush();
      const incomplete = isPart(raw.summary) && raw.summary.kind === "incomplete";
      const complete = raw.isComplete !== false && !incomplete;
      // While arguments are still streaming the message is just the tool's display name; a real approval wait
      // carries tool-specific data or a message naming the target (a link or backticked command).
      const specific = raw.toolSpecificData !== undefined || /[`[]/.test(messageText(raw.invocationMessage));
      const pending = incomplete && raw.isConfirmed === undefined && specific;
      const msg = complete ? messageText(raw.pastTenseMessage) || messageText(raw.invocationMessage) : messageText(raw.invocationMessage);
      const toolId = String(raw.toolCallId ?? raw.toolId ?? `t${blocks.length}`);
      const text = plain(msg) || String(raw.toolId ?? "tool");
      blocks.push({
        type: "tool",
        key: `tool:${toolId}`,
        toolId,
        text,
        isComplete: complete,
        pending,
        confirm: pending ? confirmInfo(raw, text) : NO_CONFIRM,
      });
      continue;
    }

    if (kind === "questionCarousel") {
      inEdit = false;
      flush();
      const id = String(raw.resolveId ?? `q${blocks.length}`);
      blocks.push({ type: "question", key: `question:${id}`, id, questions: questionsOf(raw.questions), isUsed: raw.isUsed === true });
      continue;
    }

    if (kind === "textEditGroup") {
      flush();
      const name = baseName(raw.uri);
      blocks.push({
        type: "tool",
        key: `edit:${name}:${blocks.length}`,
        toolId: `edit:${name}`,
        text: `Edited ${name}`,
        isComplete: raw.done !== false,
        pending: false,
        confirm: NO_CONFIRM,
      });
    }
  }
  flush();
  return blocks;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function questionsOf(v: unknown): QuestionInfo[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isPart).map((q) => ({
    title: str(q.title),
    message: str(q.message),
    options: (Array.isArray(q.options) ? q.options : [])
      .map((o) => (isPart(o) ? str(o.label) || str(o.value) : str(o)))
      .filter(Boolean),
  }));
}

function confirmInfo(raw: Part, text: string): { title: string; message: string } {
  const data = raw.toolSpecificData;
  if (isPart(data) && data.kind === "terminal" && isPart(data.commandLine)) {
    const cmd = str(data.commandLine.forDisplay) || str(data.commandLine.original);
    if (cmd) return { title: "Run command?", message: cmd.length > 800 ? cmd.slice(0, 800) + "…" : cmd };
  }
  return { title: `Allow: ${text}`, message: "" };
}
