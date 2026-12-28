import { describe, expect, it, vi } from "vitest";
import { sameKey, urlBase64ToUint8Array } from "../pwa/src/push-core";
import { Notifier } from "../src/push/notifier";
import {
  isAllowedEndpoint,
  parseSubscription,
  PushManager,
  type PushPayload,
  type PushSender,
  type PushStore,
  type PushSubscriptionData,
  type VapidKeys,
} from "../src/push/pushManager";
import { parsePhoneMessage, type ServerMessage } from "../src/server/protocol";
import { WsHub } from "../src/server/wsHub";

const FCM = "https://fcm.googleapis.com/fcm/send/abc";
const APPLE = "https://web.push.apple.com/QAbc";
const sub = (endpoint: string): PushSubscriptionData => ({ endpoint, keys: { p256dh: "p", auth: "a" } });

function memoryStore(initial: PushSubscriptionData[] = []) {
  let keys: VapidKeys | undefined;
  const saved: PushSubscriptionData[][] = [];
  const store: PushStore = {
    loadKeys: async () => keys,
    saveKeys: async (k) => void (keys = k),
    loadSubs: () => initial,
    saveSubs: async (s) => void saved.push([...s]),
  };
  return { store, saved, getKeys: () => keys };
}

function fakeSender(fail: (endpoint: string) => { statusCode?: number } | null = () => null) {
  const calls: Array<{ endpoint: string; body: string }> = [];
  const sender: PushSender = {
    generateVAPIDKeys: () => ({ publicKey: "PUB", privateKey: "PRIV" }),
    sendNotification: async (s, body) => {
      calls.push({ endpoint: s.endpoint, body });
      const f = fail(s.endpoint);
      if (f) throw Object.assign(new Error("push failed"), f);
      return {};
    },
  };
  return { sender, calls };
}

describe("endpoint allow list", () => {
  it("accepts only the browsers' push services over https", () => {
    expect(isAllowedEndpoint(FCM)).toBe(true);
    expect(isAllowedEndpoint(APPLE)).toBe(true);
    expect(isAllowedEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(true);
    expect(isAllowedEndpoint("https://wns2-par02p.notify.windows.com/?token=x")).toBe(true);
    for (const bad of [
      "http://fcm.googleapis.com/x",
      "https://evil.example/fcm.googleapis.com",
      "https://fcm.googleapis.com.evil.example/x",
      "https://user:pw@fcm.googleapis.com/x",
      "https://127.0.0.1:3000/x",
      "not a url",
      42,
    ]) {
      expect(isAllowedEndpoint(bad)).toBe(false);
    }
  });

  it("parses a subscription and rejects incomplete ones", () => {
    expect(parseSubscription({ endpoint: FCM, keys: { p256dh: "p", auth: "a" }, extra: 1 })).toEqual(sub(FCM));
    expect(parseSubscription({ endpoint: FCM, keys: { p256dh: "p" } })).toBeNull();
    expect(parseSubscription({ endpoint: "https://evil.example/", keys: { p256dh: "p", auth: "a" } })).toBeNull();
    expect(parseSubscription(null)).toBeNull();
  });
});

describe("PushManager", () => {
  it("creates and persists VAPID keys once", async () => {
    const m = memoryStore();
    const a = await PushManager.create(m.store, fakeSender().sender);
    expect(a.publicKey).toBe("PUB");
    expect(m.getKeys()).toEqual({ publicKey: "PUB", privateKey: "PRIV" });
    const second = fakeSender();
    second.sender.generateVAPIDKeys = () => {
      throw new Error("must not regenerate");
    };
    expect((await PushManager.create(m.store, second.sender)).publicKey).toBe("PUB");
  });

  it("keeps at most five subscriptions and dedupes by endpoint", async () => {
    const m = memoryStore();
    const p = await PushManager.create(m.store, fakeSender().sender);
    const errors: string[] = [];
    p.onError((e) => errors.push(e));
    for (let i = 0; i < 6; i++) expect(p.addSubscription(sub(`https://fcm.googleapis.com/fcm/send/${i}`))).toBe(true);
    expect(p.count).toBe(5);
    expect(errors).toHaveLength(1);
    p.addSubscription(sub("https://fcm.googleapis.com/fcm/send/5"));
    expect(p.count).toBe(5);
    expect(p.addSubscription({ endpoint: "https://evil.example/", keys: { p256dh: "p", auth: "a" } })).toBe(false);
    p.removeSubscription("https://fcm.googleapis.com/fcm/send/5");
    expect(p.count).toBe(4);
  });

  it("sends a trimmed payload to every device and drops expired subscriptions", async () => {
    const m = memoryStore([sub(FCM), sub(APPLE)]);
    const { sender, calls } = fakeSender((e) => (e === APPLE ? { statusCode: 410 } : null));
    const p = await PushManager.create(m.store, sender);
    const errors: string[] = [];
    p.onError((e) => errors.push(e));
    await p.notify({ title: "T", body: "x".repeat(500), tag: "done" });
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ title: "T", tag: "done" });
    expect(JSON.parse(calls[0]!.body).body).toHaveLength(180);
    expect(p.count).toBe(1);
    expect(errors[0]).toMatch(/removed 1/);
  });

  it("reports transient failures without dropping the subscription", async () => {
    const m = memoryStore([sub(FCM)]);
    const p = await PushManager.create(m.store, fakeSender(() => ({ statusCode: 500 })).sender);
    const errors: string[] = [];
    p.onError((e) => errors.push(e));
    await p.notify({ title: "T", body: "b" });
    expect(p.count).toBe(1);
    expect(errors[0]).toMatch(/failed for 1 device/);
  });

  it("does nothing without subscribers", async () => {
    const { sender, calls } = fakeSender();
    const p = await PushManager.create(memoryStore().store, sender);
    await p.notify({ title: "T", body: "b" });
    expect(calls).toEqual([]);
  });
});

describe("Notifier", () => {
  function setup(opts: { enabled?: boolean } = {}) {
    let now = 1_000_000;
    const sent: PushPayload[] = [];
    const n = new Notifier({
      push: { notify: async (p) => void sent.push(p) },
      now: () => now,
      enabled: () => opts.enabled ?? true,
      minTurnMs: () => 8000,
    });
    return { n, sent, advance: (ms: number) => void (now += ms) };
  }

  it("notifies about approvals and questions immediately", () => {
    const { n, sent } = setup();
    n.consider({ type: "AGENT_CONFIRM", toolId: "t1", title: "Run command?", message: "npm test", buttons: ["Allow", "Skip"] });
    n.consider({ type: "AGENT_QUESTION", id: "q1", questions: [{ title: "Pick one", message: "", options: [] }] });
    expect(sent).toEqual([
      { title: "Run command?", body: "npm test", tag: "confirm:t1" },
      { title: "Copilot has a question", body: "Pick one", tag: "question:q1" },
    ]);
  });

  it("notifies when a long turn finishes, using the final answer as the body", () => {
    const { n, sent, advance } = setup();
    n.consider({ type: "COPILOT_TYPING" });
    advance(20_000);
    n.consider({ type: "AGENT_MESSAGE", text: "All done and tested." });
    n.consider({ type: "COPILOT_DONE" });
    expect(sent).toEqual([{ title: "Copilot finished", body: "All done and tested.", tag: "done" }]);
  });

  it("stays quiet for short turns, unseen turns and when disabled", () => {
    const a = setup();
    a.n.consider({ type: "COPILOT_TYPING" });
    a.advance(2000);
    a.n.consider({ type: "COPILOT_DONE" });
    a.n.consider({ type: "COPILOT_DONE" });
    expect(a.sent).toEqual([]);

    const b = setup({ enabled: false });
    b.n.consider({ type: "AGENT_CONFIRM", toolId: "t", title: "x", message: "y", buttons: [] });
    expect(b.sent).toEqual([]);
  });

  it("does not repeat an identical notification within a minute", () => {
    const { n, sent, advance } = setup();
    const confirm: ServerMessage = { type: "AGENT_CONFIRM", toolId: "t1", title: "Run?", message: "ls", buttons: [] };
    n.consider(confirm);
    n.consider(confirm);
    advance(61_000);
    n.consider(confirm);
    expect(sent).toHaveLength(2);
  });
});

describe("hub outgoing observers", () => {
  it("sees sent messages and finished streamed answers", () => {
    const hub = new WsHub();
    const seen: string[] = [];
    hub.onOutgoing((m) => seen.push(m.type === "AGENT_MESSAGE" ? `agent:${m.text}` : m.type));
    hub.sendToPhone({ type: "COPILOT_TYPING" });
    hub.streamSet("s", "Hel");
    hub.streamChunk("s", "lo");
    hub.streamEnd("s");
    expect(seen).toEqual(["COPILOT_TYPING", "agent:Hello"]);
  });
});

describe("protocol and push helpers", () => {
  it("parses the push messages", () => {
    expect(parsePhoneMessage('{"type":"PHONE_PUSH_TEST"}')).toEqual({ type: "PHONE_PUSH_TEST" });
    expect(parsePhoneMessage('{"type":"PHONE_PUSH_UNSUBSCRIBE","endpoint":"https://x"}')).toEqual({ type: "PHONE_PUSH_UNSUBSCRIBE", endpoint: "https://x" });
    expect(parsePhoneMessage('{"type":"PHONE_PUSH_UNSUBSCRIBE"}')).toBeNull();
  });

  it("decodes URL-safe base64 keys and compares them", () => {
    const bytes = urlBase64ToUint8Array("AQID-_8");
    expect([...bytes]).toEqual([1, 2, 3, 251, 255]);
    expect(sameKey(bytes.buffer, bytes)).toBe(true);
    expect(sameKey(bytes.buffer, new Uint8Array([1, 2]))).toBe(false);
    expect(sameKey(null, bytes)).toBe(false);
  });
});

vi.setConfig({ testTimeout: 30_000 });
