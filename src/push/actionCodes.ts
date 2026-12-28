import { randomBytes } from "node:crypto";

export type NotificationAction = "allow" | "skip";

export interface ActionCodes {
  allow: string;
  skip: string;
}

interface Entry {
  toolId: string;
  action: NotificationAction;
  expires: number;
}

const CODE_RE = /^[0-9a-f]{32}$/;
const MAX_ENTRIES = 40;

/**
 * Single-use capabilities carried inside an encrypted push payload, so a notification button can approve one
 * specific tool call without the phone's access token being stored in the service worker.
 */
export class ActionCodeStore {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 15 * 60_000,
  ) {}

  issue(toolId: string): ActionCodes {
    this.prune();
    this.revoke(toolId);
    const make = (action: NotificationAction): string => {
      const code = randomBytes(16).toString("hex");
      this.entries.set(code, { toolId, action, expires: this.now() + this.ttlMs });
      return code;
    };
    const codes = { allow: make("allow"), skip: make("skip") };
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value as string);
    return codes;
  }

  /** Returns what the code stands for and invalidates every code of that tool call, or null if it is unknown or stale. */
  redeem(code: unknown): { toolId: string; action: NotificationAction } | null {
    if (typeof code !== "string" || !CODE_RE.test(code)) return null;
    const entry = this.entries.get(code);
    if (!entry) return null;
    this.revoke(entry.toolId);
    return entry.expires >= this.now() ? { toolId: entry.toolId, action: entry.action } : null;
  }

  revoke(toolId: string): void {
    for (const [code, e] of this.entries) if (e.toolId === toolId) this.entries.delete(code);
  }

  clear(): void {
    this.entries.clear();
  }

  private prune(): void {
    const t = this.now();
    for (const [code, e] of this.entries) if (e.expires < t) this.entries.delete(code);
  }
}
