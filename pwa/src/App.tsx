import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ChangeEvent } from "react";
import type { ChatMode, SessionBlock } from "../../src/server/protocol";
import { ACCEPT, MAX_ATTACHMENTS } from "../../src/server/uploadRules";
import { formatSize } from "./attach-core";
import { formatElapsed, groupTools, type RenderEntry } from "./chat-utils";
import { Md } from "./Md";
import { initialState, reduce, type AttachmentView, type ChatAction, type ChatState, type Item } from "./reducer";
import { useTheme, type ThemePref } from "./theme";
import { usePush } from "./usePush";
import { prepareFile, uploadFile } from "./upload";
import { useTypewriter } from "./useTypewriter";
import { loadToken, WsClient, type Status } from "./wsClient";

const MODES: ChatMode[] = ["agent", "ask", "plan"];
const chatReducer = (s: ChatState, a: ChatAction): ChatState => reduce(s, a);
const NEAR_BOTTOM_PX = 80;

const THEME_OPTIONS: { value: ThemePref; label: string; hint: string }[] = [
  { value: "auto", label: "Auto", hint: "Follow phone" },
  { value: "light", label: "Light", hint: "" },
  { value: "dark", label: "Dark", hint: "" },
];

function ThemeIcon({ pref }: { pref: ThemePref }) {
  const common = { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;
  if (pref === "light") {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
      </svg>
    );
  }
  if (pref === "dark") {
    return (
      <svg {...common}>
        <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 3v18" />
      <path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" />
    </svg>
  );
}

function AgentBubble({ text, animate }: { text: string; animate: boolean }) {
  const shown = useTypewriter(text, animate);
  return (
    <div className="bubble agent">
      <Md text={shown} />
    </div>
  );
}

function ToolLine({ text, isComplete }: { text: string; isComplete: boolean }) {
  return (
    <div className={`tool${isComplete ? "" : " running"}`}>
      {isComplete ? "✓" : "…"} {text}
    </div>
  );
}

function ToolGroup({ tools }: { tools: Extract<Item, { kind: "tool" }>[] }) {
  const last = tools[tools.length - 1]!;
  const running = tools.filter((t) => !t.isComplete).length;
  return (
    <details className="toolgroup">
      <summary>
        <span className={running ? "running" : ""}>{running ? "…" : "✓"}</span> {last.text}
        <span className="muted"> · {tools.length} steps</span>
      </summary>
      {tools.map((t) => (
        <ToolLine key={t.id} text={t.text} isComplete={t.isComplete} />
      ))}
    </details>
  );
}

function Typing({ since }: { since: number | null }) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, []);
  const seconds = since ? Math.max(0, Math.floor((Date.now() - since) / 1000)) : 0;
  return <div className="typing">Copilot is working… {formatElapsed(seconds)}</div>;
}

function Card({ item, onConfirm }: { item: Item; onConfirm: (toolId: string, button: string) => void }) {
  if (item.kind === "confirm") {
    const done = item.resolved || item.answered;
    return (
      <div className={`confirm${done ? " resolved" : ""}`}>
        <strong>{item.title}</strong>
        {item.message && <pre>{item.message}</pre>}
        {done ? (
          <div className="muted">{item.answered ? `${item.answered} sent` : "Resolved"}</div>
        ) : (
          <div className="buttons">
            {item.buttons.map((b) => (
              <button key={b} onClick={() => onConfirm(item.toolId, b)}>
                {b}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }
  if (item.kind === "question") {
    return (
      <div className={`confirm${item.resolved ? " resolved" : ""}`}>
        <strong>{item.resolved ? "Question answered" : "Copilot is asking you a question"}</strong>
        {item.questions.map((q, i) => (
          <div key={i} className="question">
            <div>{q.title || q.message}</div>
            {q.title && q.message && <div className="muted">{q.message}</div>}
            {q.options.length > 0 && (
              <ul>
                {q.options.map((o) => (
                  <li key={o}>{o}</li>
                ))}
              </ul>
            )}
          </div>
        ))}
        {!item.resolved && <div className="muted">Answer it in VS Code.</div>}
      </div>
    );
  }
  return null;
}

function SessionBlocks({ blocks }: { blocks: SessionBlock[] }) {
  return (
    <>
      {blocks.map((b, i) =>
        b.type === "tool" ? (
          <ToolLine key={i} text={b.text} isComplete={b.isComplete} />
        ) : (
          <AgentBubble key={i} text={b.text} animate={false} />
        ),
      )}
    </>
  );
}

function Entry({ entry, onConfirm }: { entry: RenderEntry; onConfirm: (toolId: string, button: string) => void }) {
  if (entry.kind === "tools") return <ToolGroup tools={entry.tools} />;
  const it = entry.item;
  switch (it.kind) {
    case "tool":
      return <ToolLine text={it.text} isComplete={it.isComplete} />;
    case "confirm":
    case "question":
      return <Card item={it} onConfirm={onConfirm} />;
    case "agent":
      return <AgentBubble text={it.text} animate={it.fresh === true} />;
    default:
      if (it.kind === "user" && it.attachments?.length) {
        return (
          <div className="bubble user">
            <div className="bubble-attachments">
              {it.attachments.map((a, i) => (
                <AttachmentThumb key={i} a={a} />
              ))}
            </div>
            {it.text}
          </div>
        );
      }
      return <div className={`bubble ${it.kind}`}>{it.text}</div>;
  }
}

function AttachmentThumb({ a }: { a: AttachmentView }) {
  return a.thumb ? <img className="thumb" src={a.thumb} alt={a.name} /> : <span className="file-pill">{a.name}</span>;
}

interface PendingAttachment extends AttachmentView {
  key: string;
  size: number;
  status: "uploading" | "done" | "error";
  id?: string;
  error?: string;
}

function AttachIcon() {
  return (
    <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21.4 11.1l-9.2 9.2a5.5 5.5 0 0 1-7.8-7.8l9.2-9.2a3.7 3.7 0 0 1 5.2 5.2l-9.2 9.2a1.8 1.8 0 0 1-2.6-2.6l8.5-8.5" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="2" />
    </svg>
  );
}
function BellIcon({ on }: { on: boolean }) {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.7 21a2 2 0 0 1-3.4 0" />
    </svg>
  );
}


export default function App() {
  const token = useMemo(loadToken, []);
  const [state, dispatch] = useReducer(chatReducer, initialState);
  const [status, setStatus] = useState<Status>("connecting");
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [stopping, setStopping] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<ChatMode | null>(null);
  const [picker, setPicker] = useState(false);
  const [menu, setMenu] = useState<"theme" | "push" | null>(null);
  const { pref, setPref } = useTheme();
  const [atBottom, setAtBottom] = useState(true);
  const seenCount = useRef(0);
  const client = useRef<WsClient | null>(null);
  const scroller = useRef<HTMLElement>(null);
  const stream = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const push = usePush(client, state.vapidPublicKey, status === "connected");

  useEffect(() => {
    if (!token) return;
    const c = new WsClient(token, dispatch, setStatus);
    client.current = c;
    c.start();
    return () => c.stop();
  }, [token]);

  const viewing = state.view !== null;

  // Follow new content only while the reader is already at the bottom.
  useEffect(() => {
    const el = stream.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const s = scroller.current;
      if (s && stick.current) s.scrollTop = s.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [viewing]);

  const onScroll = () => {
    const s = scroller.current;
    if (!s) return;
    const near = s.scrollHeight - s.scrollTop - s.clientHeight < NEAR_BOTTOM_PX;
    stick.current = near;
    setAtBottom(near);
  };

  const entries = useMemo(() => groupTools(state.items), [state.items]);

  // Entries that arrived while the reader was scrolled up.
  if (atBottom) seenCount.current = entries.length;
  const unseen = atBottom ? 0 : Math.max(0, entries.length - seenCount.current);

  const jumpToLatest = () => {
    const s = scroller.current;
    if (!s) return;
    stick.current = true;
    s.scrollTo({ top: s.scrollHeight, behavior: "smooth" });
  };

  const uploading = attachments.some((a) => a.status === "uploading");
  const ready = attachments.filter((a) => a.status === "done");
  // Stop replaces Send only while Copilot is working and there is nothing to send.
  const showStop = state.busy && !text.trim() && attachments.length === 0;

  useEffect(() => {
    if (!state.busy) setStopping(false);
  }, [state.busy]);

  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = "";
    const room = MAX_ATTACHMENTS - attachments.length;
    for (const original of picked.slice(0, Math.max(0, room))) {
      const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      setAttachments((list) => [...list, { key, name: original.name, size: original.size, status: "uploading" }]);
      void (async () => {
        try {
          const file = await prepareFile(original);
          const thumb = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
          setAttachments((list) => list.map((a) => (a.key === key ? { ...a, name: file.name, size: file.size, thumb } : a)));
          const saved = await uploadFile(file, token ?? "");
          setAttachments((list) => list.map((a) => (a.key === key ? { ...a, status: "done", id: saved.id, name: saved.name } : a)));
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          setAttachments((list) => list.map((a) => (a.key === key ? { ...a, status: "error", error } : a)));
        }
      })();
    }
  };

  const removeAttachment = (key: string) => setAttachments((list) => list.filter((a) => a.key !== key));

  const stop = () => {
    client.current?.send({ type: "PHONE_STOP" });
    setStopping(true);
    window.setTimeout(() => setStopping(false), 10_000);
  };

  const send = useCallback(() => {
    const t = text.trim();
    if ((!t && ready.length === 0) || uploading) return;
    const body = t || (ready.length > 1 ? "See the attached files." : "See the attached file.");
    client.current?.send({
      type: "PHONE_MESSAGE",
      text: body,
      ...(mode ? { mode } : {}),
      ...(ready.length ? { attachments: ready.map((a) => a.id!) } : {}),
    });
    dispatch({ type: "LOCAL_USER_MESSAGE", text: body, attachments: ready.map((a) => ({ name: a.name, thumb: a.thumb })) });
    stick.current = true;
    setText("");
    setAttachments([]);
  }, [text, mode, ready, uploading]);

  const confirm = useCallback((toolId: string, button: string) => {
    client.current?.send({ type: "PHONE_CONFIRM", button, toolId });
    dispatch({ type: "CONFIRM_SENT", toolId, button });
  }, []);

  const openPicker = () => {
    client.current?.send({ type: "PHONE_LIST_SESSIONS" });
    setPicker((p) => !p);
  };

  const openSession = (id: string, isLive: boolean) => {
    setPicker(false);
    if (isLive) {
      dispatch({ type: "VIEW_CLOSE" });
      return;
    }
    dispatch({ type: "VIEW_OPEN", id });
    client.current?.send({ type: "PHONE_VIEW_SESSION", id });
  };

  if (!token) {
    return (
      <div className="center">
        <h1>Not paired</h1>
        <p>Scan the QR code shown in the VS Code sidebar to connect.</p>
      </div>
    );
  }

  return (
    <div className="app">
      <header>
        <span className="title">{state.workspace ?? "My Copilot Remote"}</span>
        <span className="header-right">
          <button className="link" onClick={openPicker}>
            History
          </button>
          <button
            className="icon-btn"
            aria-label="Notifications"
            aria-haspopup="menu"
            aria-expanded={menu === "push"}
            onClick={() => setMenu((m) => (m === "push" ? null : "push"))}
          >
            <BellIcon on={push.state === "on"} />
          </button>
          <button
            className="icon-btn"
            aria-label="Theme"
            aria-haspopup="menu"
            aria-expanded={menu === "theme"}
            onClick={() => setMenu((m) => (m === "theme" ? null : "theme"))}
          >
            <ThemeIcon pref={pref} />
          </button>
          <span className={`status ${status}`}>{status}</span>
        </span>
        {menu && <div className="menu-backdrop" onClick={() => setMenu(null)} />}
        {menu === "theme" && (
          <div className="menu" role="menu">
            {THEME_OPTIONS.map((o) => (
              <button
                key={o.value}
                role="menuitemradio"
                aria-checked={pref === o.value}
                onClick={() => {
                  setPref(o.value);
                  setMenu(null);
                }}
              >
                <span>{o.label}</span>
                <span className="hint">{pref === o.value ? "✓" : o.hint}</span>
              </button>
            ))}
          </div>
        )}
        {menu === "push" && (
          <div className="menu" role="menu">
            <div className="menu-note">
              {push.state === "unsupported" && "This browser can't show notifications. On iPhone, add the app to the Home Screen and open it from there."}
              {push.state === "denied" && "Notifications are blocked. Allow them for this app in the phone's settings."}
              {push.state === "default" && "Get notified when Copilot needs approval, asks a question, or finishes a long task."}
              {push.state === "on" && "Notifications are on. They only show when this app is not open."}
              {push.state === "checking" && "Checking…"}
              {push.error && <div className="menu-error">{push.error}</div>}
            </div>
            {push.state === "default" && <button onClick={() => void push.enable()}>Enable notifications</button>}
            {push.state === "on" && (
              <>
                <button onClick={push.test}>Send a test notification</button>
                <button onClick={() => void push.disable()}>Turn off</button>
              </>
            )}
          </div>
        )}
      </header>

      {picker && (
        <div className="picker">
          {state.sessions.length === 0 && <div className="muted">No sessions found.</div>}
          {state.sessions.map((s) => (
            <button key={s.id} className="session" onClick={() => openSession(s.id, s.isLive)}>
              <span>{s.title}</span>
              <span className="muted">
                {s.isLive ? "Live · " : ""}
                {new Date(s.lastActivity).toLocaleString()}
              </span>
            </button>
          ))}
        </div>
      )}

      <div className="scroll-wrap">
        <main ref={scroller} onScroll={onScroll}>
        <div className="stream" ref={stream}>
          {viewing ? (
            <>
              <div className="banner">
                Read-only past session
                <button className="link" onClick={() => dispatch({ type: "VIEW_CLOSE" })}>
                  Back to live
                </button>
              </div>
              {state.viewLoading && <div className="muted">Loading…</div>}
              {state.view?.error && <div className="bubble system">{state.view.error}</div>}
              {state.view?.turns?.map((t, i) =>
                t.role === "user" ? (
                  <div key={i} className="bubble user">
                    {t.text}
                  </div>
                ) : (
                  <SessionBlocks key={i} blocks={t.blocks} />
                ),
              )}
            </>
          ) : (
            <>
              {entries.map((e) => (
                <Entry key={e.kind === "tools" ? `g${e.id}` : e.item.id} entry={e} onConfirm={confirm} />
              ))}
              {state.typing && <Typing since={state.typingSince} />}
            </>
          )}
        </div>
        </main>
        {!atBottom && (
          <button className="jump" onClick={jumpToLatest} aria-label="Jump to latest">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 5v14M5 12l7 7 7-7" />
            </svg>
            {unseen > 0 ? `${unseen} new` : "Latest"}
          </button>
        )}
      </div>

      <footer>
        <div className="modes">
          {MODES.map((m) => (
            <button key={m} className={m === mode ? "active" : ""} onClick={() => setMode(m === mode ? null : m)}>
              {m}
            </button>
          ))}
          <span className="muted">{mode ? "tap again to follow VS Code" : "mode: follows VS Code"}</span>
        </div>
        {attachments.length > 0 && (
          <div className="attachments">
            {attachments.map((a) => (
              <div key={a.key} className={`chip ${a.status}`}>
                <AttachmentThumb a={a} />
                <span className="chip-meta">
                  {a.status === "uploading" && "Uploading…"}
                  {a.status === "done" && formatSize(a.size)}
                  {a.status === "error" && <span className="chip-error">{a.error}</span>}
                </span>
                <button className="chip-remove" aria-label={`Remove ${a.name}`} onClick={() => removeAttachment(a.key)}>
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="composer">
          <input ref={fileInput} type="file" hidden multiple accept={ACCEPT} onChange={onPick} />
          <button
            className="attach"
            aria-label="Attach a photo or file"
            disabled={viewing || attachments.length >= MAX_ATTACHMENTS}
            onClick={() => fileInput.current?.click()}
          >
            <AttachIcon />
          </button>
          <textarea
            rows={2}
            value={text}
            placeholder={viewing ? "Back to live to send a message" : "Message Copilot…"}
            disabled={viewing}
            onChange={(e) => setText(e.target.value)}
          />
          {showStop && !viewing ? (
            <button className="send stop" disabled={status !== "connected" || stopping} onClick={stop}>
              <StopIcon /> {stopping ? "Stopping…" : "Stop"}
            </button>
          ) : (
            <button
              className="send"
              disabled={viewing || status !== "connected" || uploading || (!text.trim() && ready.length === 0)}
              onClick={send}
            >
              Send
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}
