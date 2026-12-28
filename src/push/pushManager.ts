export interface PushSubscriptionData {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

export interface PushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  /** Show even when the app is open (used for the test button). */
  force?: boolean;
  /** Buttons under the notification; `codes[action]` is the single-use code the service worker sends back. */
  actions?: Array<{ action: string; title: string }>;
  codes?: Record<string, string>;
}

/** The slice of the `web-push` module that is used. */
export interface PushSender {
  generateVAPIDKeys(): VapidKeys;
  sendNotification(
    sub: PushSubscriptionData,
    payload: string,
    options: { TTL: number; urgency: "high"; vapidDetails: { subject: string; publicKey: string; privateKey: string } },
  ): Promise<unknown>;
}

export interface PushStore {
  loadKeys(): Promise<VapidKeys | undefined>;
  saveKeys(keys: VapidKeys): Promise<void>;
  loadSubs(): PushSubscriptionData[];
  saveSubs(subs: PushSubscriptionData[]): Promise<void>;
}

const MAX_SUBSCRIPTIONS = 5;
const SUBJECT = "mailto:noreply@my-copilot-remote.example";

// The phone supplies the endpoint, so only the browsers' own push services are allowed to be contacted.
const ALLOWED_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

export function isAllowedEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string" || endpoint.length > 2048) return false;
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && !u.username && !u.password && ALLOWED_HOSTS.test(u.hostname);
  } catch {
    return false;
  }
}

export function parseSubscription(v: unknown): PushSubscriptionData | null {
  if (typeof v !== "object" || v === null) return null;
  const s = v as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (!isAllowedEndpoint(s.endpoint)) return null;
  const { p256dh, auth } = s.keys ?? {};
  if (typeof p256dh !== "string" || typeof auth !== "string" || !p256dh || !auth) return null;
  return { endpoint: s.endpoint, keys: { p256dh, auth } };
}

export class PushManager {
  private subs: PushSubscriptionData[];
  private readonly errorHandlers: Array<(msg: string) => void> = [];

  private constructor(
    private readonly store: PushStore,
    private readonly sender: PushSender,
    private readonly keys: VapidKeys,
  ) {
    this.subs = store.loadSubs();
  }

  static async create(store: PushStore, sender: PushSender): Promise<PushManager> {
    let keys = await store.loadKeys();
    if (!keys?.publicKey || !keys.privateKey) {
      keys = sender.generateVAPIDKeys();
      await store.saveKeys(keys);
    }
    return new PushManager(store, sender, keys);
  }

  get publicKey(): string {
    return this.keys.publicKey;
  }

  get count(): number {
    return this.subs.length;
  }

  onError(h: (msg: string) => void): void {
    this.errorHandlers.push(h);
  }

  addSubscription(raw: unknown): boolean {
    const sub = parseSubscription(raw);
    if (!sub) return false;
    this.subs = this.subs.filter((s) => s.endpoint !== sub.endpoint);
    this.subs.push(sub);
    if (this.subs.length > MAX_SUBSCRIPTIONS) {
      this.subs.shift();
      this.report("Push: more than 5 devices registered; the oldest was dropped.");
    }
    void this.store.saveSubs(this.subs);
    return true;
  }

  removeSubscription(endpoint: unknown): void {
    if (typeof endpoint !== "string") return;
    const before = this.subs.length;
    this.subs = this.subs.filter((s) => s.endpoint !== endpoint);
    if (this.subs.length !== before) void this.store.saveSubs(this.subs);
  }

  async notify(payload: PushPayload): Promise<void> {
    if (this.subs.length === 0) return;
    const body = JSON.stringify({ ...payload, body: payload.body.slice(0, 180) });
    const gone = new Set<string>();
    let failed = 0;
    let lastError = "";

    await Promise.allSettled(
      this.subs.map(async (sub) => {
        try {
          await this.sender.sendNotification(sub, body, {
            TTL: 3600,
            urgency: "high",
            vapidDetails: { subject: SUBJECT, ...this.keys },
          });
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410 || status === 401 || status === 403) gone.add(sub.endpoint);
          else {
            failed++;
            lastError = e instanceof Error ? e.message : String(e);
          }
        }
      }),
    );

    if (gone.size > 0) {
      this.subs = this.subs.filter((s) => !gone.has(s.endpoint));
      void this.store.saveSubs(this.subs);
      this.report(`Push: removed ${gone.size} expired or rejected subscription(s).`);
    }
    if (failed > 0) this.report(`Push: notification failed for ${failed} device(s): ${lastError}`);
  }

  private report(msg: string): void {
    for (const h of this.errorHandlers) h(msg);
  }
}
