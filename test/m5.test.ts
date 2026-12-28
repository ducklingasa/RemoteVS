import { describe, expect, it } from "vitest";
import { formatElapsed, groupTools, nextShown } from "../pwa/src/chat-utils";
import { initialState, reduce, type Item } from "../pwa/src/reducer";

const tool = (id: string, done = true): Item => ({ id, kind: "tool", text: id, toolId: id, isComplete: done });
const user = (id: string): Item => ({ id, kind: "user", text: id });

describe("groupTools", () => {
  it("groups runs of two or more tools and leaves single tools inline", () => {
    const out = groupTools([user("u1"), tool("a"), tool("b"), tool("c"), user("u2"), tool("d"), user("u3")]);
    expect(out.map((e) => (e.kind === "tools" ? `group:${e.tools.length}` : e.item.id))).toEqual(["u1", "group:3", "u2", "d", "u3"]);
  });

  it("handles empty input and a trailing group", () => {
    expect(groupTools([])).toEqual([]);
    expect(groupTools([tool("a"), tool("b")]).map((e) => e.kind)).toEqual(["tools"]);
  });
});

describe("nextShown", () => {
  it("always progresses and finishes, in roughly a second of frames", () => {
    let shown = 0;
    let frames = 0;
    while (shown < 2000 && frames < 1000) {
      const n = nextShown(shown, 2000);
      expect(n).toBeGreaterThan(shown);
      shown = n;
      frames++;
    }
    expect(shown).toBe(2000);
    expect(frames).toBeLessThan(100);
  });

  it("never overshoots and clamps when the text shrinks", () => {
    expect(nextShown(9, 10)).toBe(10);
    expect(nextShown(50, 10)).toBe(10);
    expect(nextShown(0, 0)).toBe(0);
  });
});

describe("formatElapsed", () => {
  it("formats seconds and minutes", () => {
    expect(formatElapsed(7)).toBe("7s");
    expect(formatElapsed(65)).toBe("1m 05s");
  });
});

describe("fresh agent items", () => {
  it("marks live streamed text fresh but replayed history not", () => {
    const live = reduce(initialState, { type: "AGENT_STREAM_SET", streamId: "s", text: "hi" });
    expect(live.items[0]).toMatchObject({ kind: "agent", fresh: true });

    const replayed = reduce(initialState, { type: "HISTORY_REPLAY", messages: [{ type: "AGENT_MESSAGE", text: "old" }] });
    expect(replayed.items[0]).toMatchObject({ kind: "agent", fresh: false });
  });
});
