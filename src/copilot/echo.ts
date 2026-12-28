/** Remembers prompts injected from the phone so the same text is not echoed back as a new user message. */
export class EchoGuard {
  private pending: Array<{ text: string; at: number }> = [];

  constructor(
    private readonly ttlMs = 15 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  note(text: string): void {
    this.pending.push({ text: text.trim(), at: this.now() });
    if (this.pending.length > 40) this.pending.shift();
  }

  /** True (once per note) if the text was injected recently. */
  consume(text: string): boolean {
    const t = text.trim();
    const cutoff = this.now() - this.ttlMs;
    this.pending = this.pending.filter((p) => p.at >= cutoff);
    const i = this.pending.findIndex((p) => p.text === t);
    if (i < 0) return false;
    this.pending.splice(i, 1);
    return true;
  }
}
