import { randomBytes, timingSafeEqual } from "node:crypto";

export function generateToken(): string {
  return randomBytes(16).toString("hex");
}

export function tokensEqual(expected: string, actual: string | null | undefined): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Blocks an IP for a while after repeated failures. */
export class FailureLimiter {
  private readonly fails = new Map<string, { count: number; blockedUntil: number }>();

  constructor(
    private readonly maxFailures = 10,
    private readonly blockMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  isBlocked(ip: string): boolean {
    const e = this.fails.get(ip);
    if (!e) return false;
    if (e.blockedUntil > this.now()) return true;
    if (e.blockedUntil !== 0) this.fails.delete(ip);
    return false;
  }

  recordFailure(ip: string): void {
    const e = this.fails.get(ip) ?? { count: 0, blockedUntil: 0 };
    e.count++;
    if (e.count >= this.maxFailures) e.blockedUntil = this.now() + this.blockMs;
    this.fails.set(ip, e);
  }

  recordSuccess(ip: string): void {
    this.fails.delete(ip);
  }
}
