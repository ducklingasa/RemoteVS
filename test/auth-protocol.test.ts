import { describe, expect, it } from "vitest";
import { FailureLimiter, generateToken, tokensEqual } from "../src/server/auth";
import { parsePhoneMessage } from "../src/server/protocol";

describe("tokens", () => {
  it("generates 128-bit hex tokens", () => {
    const t = generateToken();
    expect(t).toMatch(/^[0-9a-f]{32}$/);
    expect(generateToken()).not.toBe(t);
  });

  it("compares in a length-safe way", () => {
    expect(tokensEqual("abc", "abc")).toBe(true);
    expect(tokensEqual("abc", "abd")).toBe(false);
    expect(tokensEqual("abc", "abcd")).toBe(false);
    expect(tokensEqual("abc", null)).toBe(false);
    expect(tokensEqual("abc", "")).toBe(false);
  });
});

describe("FailureLimiter", () => {
  it("blocks after max failures and unblocks after the window", () => {
    let now = 1000;
    const l = new FailureLimiter(3, 500, () => now);
    l.recordFailure("1.1.1.1");
    l.recordFailure("1.1.1.1");
    expect(l.isBlocked("1.1.1.1")).toBe(false);
    l.recordFailure("1.1.1.1");
    expect(l.isBlocked("1.1.1.1")).toBe(true);
    expect(l.isBlocked("2.2.2.2")).toBe(false);
    now += 501;
    expect(l.isBlocked("1.1.1.1")).toBe(false);
  });

  it("resets on success", () => {
    const l = new FailureLimiter(2, 500);
    l.recordFailure("a");
    l.recordSuccess("a");
    l.recordFailure("a");
    expect(l.isBlocked("a")).toBe(false);
  });
});

describe("parsePhoneMessage", () => {
  it("accepts valid messages", () => {
    expect(parsePhoneMessage('{"type":"PHONE_CONNECT"}')).toEqual({ type: "PHONE_CONNECT" });
    expect(parsePhoneMessage('{"type":"PHONE_MESSAGE","text":"hi","mode":"ask"}')).toEqual({
      type: "PHONE_MESSAGE",
      text: "hi",
      mode: "ask",
    });
  });

  it("drops an unknown mode", () => {
    expect(parsePhoneMessage('{"type":"PHONE_MESSAGE","text":"hi","mode":"root"}')).toEqual({
      type: "PHONE_MESSAGE",
      text: "hi",
      mode: undefined,
    });
  });

  it("rejects malformed or oversized input", () => {
    expect(parsePhoneMessage("not json")).toBeNull();
    expect(parsePhoneMessage("null")).toBeNull();
    expect(parsePhoneMessage('{"type":"NOPE"}')).toBeNull();
    expect(parsePhoneMessage('{"type":"PHONE_MESSAGE","text":""}')).toBeNull();
    expect(parsePhoneMessage(JSON.stringify({ type: "PHONE_MESSAGE", text: "x".repeat(20001) }))).toBeNull();
    expect(parsePhoneMessage('{"type":"PHONE_CONFIRM"}')).toBeNull();
  });
});
