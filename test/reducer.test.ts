import { describe, expect, it } from "vitest";
import { initialState, reduce } from "../pwa/src/reducer";
import type { ServerMessage } from "../src/server/protocol";

const run = (msgs: ServerMessage[], now = 1_000_000) => msgs.reduce((s, m) => reduce(s, m, now), initialState);

describe("chat reducer", () => {
  it("builds a streamed reply from chunks and finalizes it", () => {
    const s = run([
      { type: "COPILOT_TYPING" },
      { type: "AGENT_STREAM_SET", streamId: "a", text: "Hel" },
      { type: "AGENT_STREAM_CHUNK", streamId: "a", text: "lo" },
      { type: "AGENT_STREAM_END", streamId: "a" },
      { type: "COPILOT_DONE" },
    ]);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ kind: "agent", text: "Hello", streaming: false });
    expect(s.typing).toBe(false);
  });

  it("ignores an immediate duplicate of the user's own message", () => {
    const s = run([
      { type: "USER_MESSAGE", text: "hi", timestamp: 1_000_000 },
      { type: "USER_MESSAGE", text: "hi", timestamp: 1_000_100 },
    ]);
    expect(s.items.filter((i) => i.kind === "user")).toHaveLength(1);
  });

  it("keeps a repeated user message that is old", () => {
    const s = run([
      { type: "USER_MESSAGE", text: "hi", timestamp: 1_000_000 },
      { type: "USER_MESSAGE", text: "hi", timestamp: 900_000 },
    ]);
    expect(s.items.filter((i) => i.kind === "user")).toHaveLength(2);
  });

  it("updates a tool call in place", () => {
    const s = run([
      { type: "TOOL_CALL", text: "Reading", toolId: "t1", isComplete: false },
      { type: "TOOL_CALL", text: "Read file", toolId: "t1", isComplete: true },
    ]);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ kind: "tool", isComplete: true, text: "Read file" });
  });

  it("replaces items on history replay", () => {
    const s = run([
      { type: "SYSTEM_MESSAGE", text: "old" },
      {
        type: "HISTORY_REPLAY",
        messages: [
          { type: "USER_MESSAGE", text: "q", timestamp: 1 },
          { type: "AGENT_MESSAGE", text: "a" },
        ],
      },
    ]);
    expect(s.items.map((i) => i.kind)).toEqual(["user", "agent"]);
  });
});
