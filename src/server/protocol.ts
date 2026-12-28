// Shared by the extension and the PWA (type-only imports on the PWA side).
import { isAttachmentId, MAX_ATTACHMENTS } from "./uploadRules";

export type ChatMode = "agent" | "ask" | "edit" | "plan";

export interface SessionInfo {
  id: string;
  title: string;
  lastActivity: number;
  isLive: boolean;
}

export interface QuestionInfo {
  title: string;
  message: string;
  options: string[];
}

export type SessionBlock = { type: "text"; text: string } | { type: "tool"; text: string; isComplete: boolean };

export type SessionTurn = { role: "user"; text: string } | { role: "assistant"; blocks: SessionBlock[] };

export type PhoneMessage =
  | { type: "PHONE_CONNECT" }
  | { type: "PHONE_MESSAGE"; text: string; mode?: ChatMode; attachments?: string[] }
  | { type: "PHONE_STOP" }
  | { type: "PHONE_CONFIRM"; button: string; toolId?: string }
  | { type: "PHONE_LIST_SESSIONS" }
  | { type: "PHONE_VIEW_SESSION"; id: string }
  | { type: "PHONE_PUSH_SUBSCRIBE"; subscription: unknown }
  | { type: "PHONE_PUSH_UNSUBSCRIBE"; endpoint: string }
  | { type: "PHONE_PUSH_TEST" }
  | { type: "PHONE_ACK"; streamId: string };

export type ServerMessage = (
  | { type: "CONNECTED_ACK"; workspace: string | null; vapidPublicKey: string | null }
  | { type: "HISTORY_REPLAY"; messages: ServerMessage[] }
  | { type: "AGENT_LIST"; agents: string[]; active: string; workspace: string | null }
  | { type: "AGENT_SESSION_LIST"; sessions: SessionInfo[] }
  | { type: "AGENT_SESSION_VIEW"; id: string; turns?: SessionTurn[]; error?: string }
  | { type: "USER_MESSAGE"; text: string }
  | { type: "AGENT_MESSAGE"; text: string; msgId?: string; streamId?: string }
  | { type: "AGENT_STREAM_START"; streamId: string }
  | { type: "AGENT_STREAM_SET"; streamId: string; text: string }
  | { type: "AGENT_STREAM_CHUNK"; streamId: string; text: string }
  | { type: "AGENT_STREAM_END"; streamId: string }
  | { type: "TOOL_CALL"; text: string; toolId: string; isComplete: boolean }
  | { type: "AGENT_CONFIRM"; toolId: string; title: string; message: string; buttons: string[] }
  | { type: "AGENT_CONFIRM_RESOLVED"; toolId: string }
  | { type: "AGENT_QUESTION"; id: string; questions: QuestionInfo[] }
  | { type: "AGENT_QUESTION_RESOLVED"; id: string }
  | { type: "COPILOT_TYPING" }
  | { type: "COPILOT_DONE" }
  | { type: "SYSTEM_MESSAGE"; text: string }
) & { timestamp?: number };

function parseAttachments(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const ids = v.filter(isAttachmentId).slice(0, MAX_ATTACHMENTS);
  return ids.length > 0 ? ids : undefined;
}

export function parsePhoneMessage(raw: string): PhoneMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const m = value as Record<string, unknown>;
  switch (m.type) {
    case "PHONE_CONNECT":
      return { type: "PHONE_CONNECT" };
    case "PHONE_MESSAGE":
      if (typeof m.text !== "string" || m.text.length === 0 || m.text.length > 20000) return null;
      return {
        type: "PHONE_MESSAGE",
        text: m.text,
        mode: m.mode === "agent" || m.mode === "ask" || m.mode === "edit" || m.mode === "plan" ? m.mode : undefined,
        attachments: parseAttachments(m.attachments),
      };
    case "PHONE_STOP":
      return { type: "PHONE_STOP" };
    case "PHONE_CONFIRM":
      if (typeof m.button !== "string") return null;
      return { type: "PHONE_CONFIRM", button: m.button, toolId: typeof m.toolId === "string" ? m.toolId : undefined };
    case "PHONE_LIST_SESSIONS":
      return { type: "PHONE_LIST_SESSIONS" };
    case "PHONE_VIEW_SESSION":
      return typeof m.id === "string" ? { type: "PHONE_VIEW_SESSION", id: m.id } : null;
    case "PHONE_PUSH_SUBSCRIBE":
      return { type: "PHONE_PUSH_SUBSCRIBE", subscription: m.subscription };
    case "PHONE_PUSH_UNSUBSCRIBE":
      return typeof m.endpoint === "string" ? { type: "PHONE_PUSH_UNSUBSCRIBE", endpoint: m.endpoint } : null;
    case "PHONE_PUSH_TEST":
      return { type: "PHONE_PUSH_TEST" };
    case "PHONE_ACK":
      return typeof m.streamId === "string" ? { type: "PHONE_ACK", streamId: m.streamId } : null;
    default:
      return null;
  }
}
