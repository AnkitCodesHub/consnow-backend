// counts requests per user, so one user cannot flood an endpoint

/** One user's count inside the current window. */
interface Window {
  count: number;
  resetAt: number;
}

/**
 * A fixed-window limit per key (a user plus an endpoint), kept in this server's memory.
 * "20 per minute" means: the first 20 requests in a minute pass, the rest wait for the next minute.
 * Refused requests are not counted again, so hammering does not lock a user out for longer.
 *
 * The count lives in one process. With one backend instance (Railway today) that is exact;
 * with several instances each has its own count, so the real limit becomes limit x instances.
 */
export class UserRateLimiter {
  private readonly windows = new Map<string, Window>();
  private lastSweep = 0;

  /** `now` is a parameter so tests can move the clock. */
  constructor(private readonly now: () => number = Date.now) {}

  /** True if this request is allowed (and counts it), false if the user is over the limit. */
  allow(key: string, limit: number, windowMs: number): boolean {
    const now = this.now();
    this.sweep(now, windowMs);
    const current = this.windows.get(key);
    if (!current || now >= current.resetAt) {
      this.windows.set(key, { count: 1, resetAt: now + windowMs });
      return limit >= 1;
    }
    if (current.count >= limit) return false;
    current.count += 1;
    return true;
  }

  /** How many keys are remembered. For tests. */
  size(): number {
    return this.windows.size;
  }

  /** Forget windows that are over, at most once per window, so memory does not grow forever. */
  private sweep(now: number, windowMs: number): void {
    if (now - this.lastSweep < windowMs) return;
    this.lastSweep = now;
    for (const [key, window] of this.windows) {
      if (now >= window.resetAt) this.windows.delete(key);
    }
  }
}
