import type { QuestionInfo, ServerMessage, SessionInfo, SessionTurn } from "../../src/server/protocol";

export interface AttachmentView {
  name: string;
  thumb?: string;
}

export type Item =
  | { id: string; kind: "user" | "agent" | "system"; text: string; streaming?: boolean; streamId?: string; fresh?: boolean; attachments?: AttachmentView[] }
  | { id: string; kind: "tool"; text: string; toolId: string; isComplete: boolean }
  | { id: string; kind: "confirm"; toolId: string; title: string; message: string; buttons: string[]; resolved?: boolean; answered?: string }
  | { id: string; kind: "question"; questionId: string; questions: QuestionInfo[]; resolved?: boolean };

export interface SessionView {
  id: string;
  turns?: SessionTurn[];
  error?: string;
}

export interface ChatState {
  items: Item[];
  typing: boolean;
  typingSince: number | null;
  /** A request is in progress, from its start until the turn is reported done. */
  busy: boolean;
  workspace: string | null;
  vapidPublicKey: string | null;
  sessions: SessionInfo[];
  /** Past session being read, or null while following the live chat. */
  view: SessionView | null;
  viewLoading: boolean;
}

/** Messages from the server plus actions raised by the UI itself. */
export type ChatAction =
  | ServerMessage
  | { type: "VIEW_OPEN"; id: string }
  | { type: "VIEW_CLOSE" }
  | { type: "LOCAL_USER_MESSAGE"; text: string; attachments: AttachmentView[] }
  | { type: "CONFIRM_SENT"; toolId: string; button: string };

export const initialState: ChatState = {
  items: [],
  typing: false,
  typingSince: null,
  busy: false,
  workspace: null,
  vapidPublicKey: null,
  sessions: [],
  view: null,
  viewLoading: false,
};

const DUP_WINDOW_MS = 5000;
let seq = 0;
const nextId = () => `i${++seq}`;

function upsertStream(items: Item[], streamId: string, text: string, streaming: boolean): Item[] {
  const i = items.findIndex((x) => x.kind === "agent" && x.streamId === streamId);
  if (i >= 0) {
    const copy = items.slice();
    copy[i] = { ...(items[i] as Item & { kind: "agent" }), text, streaming };
    return copy;
  }
  return [...items, { id: nextId(), kind: "agent", text, streaming, streamId, fresh: true }];
}

export function reduce(state: ChatState, msg: ChatAction, now: number = Date.now()): ChatState {
  switch (msg.type) {
    case "VIEW_OPEN":
      return { ...state, view: { id: msg.id }, viewLoading: true };
    case "VIEW_CLOSE":
      return { ...state, view: null, viewLoading: false };
    case "LOCAL_USER_MESSAGE":
      return {
        ...state,
        busy: true,
        items: [...state.items, { id: nextId(), kind: "user", text: msg.text, attachments: msg.attachments.length ? msg.attachments : undefined }],
      };
    case "AGENT_SESSION_LIST":
      return { ...state, sessions: msg.sessions };
    case "AGENT_SESSION_VIEW":
      if (state.view?.id !== msg.id) return state;
      return { ...state, viewLoading: false, view: { id: msg.id, turns: msg.turns, error: msg.error } };
    case "CONFIRM_SENT":
      return {
        ...state,
        items: state.items.map((x) => (x.kind === "confirm" && x.toolId === msg.toolId ? { ...x, answered: msg.button } : x)),
      };
    case "AGENT_CONFIRM": {
      const item: Item = { id: nextId(), kind: "confirm", toolId: msg.toolId, title: msg.title, message: msg.message, buttons: msg.buttons };
      const i = state.items.findIndex((x) => x.kind === "confirm" && x.toolId === msg.toolId);
      if (i >= 0) {
        const copy = state.items.slice();
        copy[i] = { ...item, id: state.items[i]!.id };
        return { ...state, items: copy };
      }
      return { ...state, items: [...state.items, item] };
    }
    case "AGENT_CONFIRM_RESOLVED":
      return {
        ...state,
        items: state.items.map((x) => (x.kind === "confirm" && x.toolId === msg.toolId ? { ...x, resolved: true } : x)),
      };
    case "AGENT_QUESTION": {
      if (state.items.some((x) => x.kind === "question" && x.questionId === msg.id)) return state;
      return { ...state, items: [...state.items, { id: nextId(), kind: "question", questionId: msg.id, questions: msg.questions }] };
    }
    case "AGENT_QUESTION_RESOLVED":
      return {
        ...state,
        items: state.items.map((x) => (x.kind === "question" && x.questionId === msg.id ? { ...x, resolved: true } : x)),
      };
    case "CONNECTED_ACK":
      return { ...state, workspace: msg.workspace, vapidPublicKey: msg.vapidPublicKey };
    case "HISTORY_REPLAY": {
      let s: ChatState = { ...state, items: [] };
      for (const m of msg.messages) s = reduce(s, m, now);
      return {
        ...s,
        items: s.items.map((x) => (x.kind === "agent" ? { ...x, fresh: false } : x)),
        typing: false,
        typingSince: null,
        busy: false,
      };
    }
    case "USER_MESSAGE": {
      const last = state.items[state.items.length - 1];
      if (last?.kind === "user" && last.text === msg.text && now - (msg.timestamp ?? now) < DUP_WINDOW_MS) {
        return state;
      }
      return { ...state, items: [...state.items, { id: nextId(), kind: "user", text: msg.text }] };
    }
    case "AGENT_STREAM_START":
      return { ...state, items: upsertStream(state.items, msg.streamId, "", true) };
    case "AGENT_STREAM_SET":
      return { ...state, typing: false, items: upsertStream(state.items, msg.streamId, msg.text, true) };
    case "AGENT_STREAM_CHUNK": {
      const cur = state.items.find((x) => x.kind === "agent" && x.streamId === msg.streamId);
      const text = (cur?.kind === "agent" ? cur.text : "") + msg.text;
      return { ...state, typing: false, items: upsertStream(state.items, msg.streamId, text, true) };
    }
    case "AGENT_STREAM_END": {
      const cur = state.items.find((x) => x.kind === "agent" && x.streamId === msg.streamId);
      if (!cur || cur.kind !== "agent") return state;
      return { ...state, items: upsertStream(state.items, msg.streamId, cur.text, false) };
    }
    case "AGENT_MESSAGE":
      if (msg.streamId && state.items.some((x) => x.kind === "agent" && x.streamId === msg.streamId)) {
        return { ...state, typing: false, items: upsertStream(state.items, msg.streamId, msg.text, false) };
      }
      return { ...state, typing: false, items: [...state.items, { id: nextId(), kind: "agent", text: msg.text, fresh: true }] };
    case "TOOL_CALL": {
      const i = state.items.findIndex((x) => x.kind === "tool" && x.toolId === msg.toolId);
      const item: Item = { id: i >= 0 ? state.items[i]!.id : nextId(), kind: "tool", text: msg.text, toolId: msg.toolId, isComplete: msg.isComplete };
      if (i >= 0) {
        const copy = state.items.slice();
        copy[i] = item;
        return { ...state, items: copy };
      }
      return { ...state, items: [...state.items, item] };
    }
    case "SYSTEM_MESSAGE":
      return { ...state, items: [...state.items, { id: nextId(), kind: "system", text: msg.text }] };
    case "COPILOT_TYPING":
      return state.typing && state.busy ? state : { ...state, typing: true, busy: true, typingSince: state.typingSince ?? now };
    case "COPILOT_DONE":
      return { ...state, typing: false, typingSince: null, busy: false };
    default:
      return state;
  }
}
