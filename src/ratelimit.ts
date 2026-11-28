/**
 * A small per-key sliding-window rate limiter, backed by an in-memory map.
 *
 * Keys are the client IP. Windows are fixed-length (per-minute, per-hour) and
 * we count requests that fall inside the last `windowMs`. Expired counters are
 * lazily dropped to keep memory bounded.
 */

export class RateLimiter {
  private readonly map = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly max: number;
  private now: () => number;

  /**
   * @param max   maximum number of requests allowed per window
   * @param windowMs  length of the window in ms
   */
  constructor(max: number, windowMs: number, now: () => number = () => Date.now()) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }

  /**
   * Record a request. Returns true if it is allowed (count was below max),
   * false if the limit is exceeded. The request is only recorded when allowed.
   */
  allow(key: string): boolean {
    const t = this.now();
    const cutoff = t - this.windowMs;
    let stamps = this.map.get(key);
    if (!stamps) {
      stamps = [];
      this.map.set(key, stamps);
    }
    // Evict stamps older than the window.
    while (stamps.length > 0 && stamps[0] <= cutoff) {
      stamps.shift();
    }
    if (stamps.length >= this.max) {
      return false;
    }
    stamps.push(t);
    return true;
  }

  /** Drop counters whose most recent stamp is older than the window. */
  prune(): void {
    const cutoff = this.now() - this.windowMs;
    for (const [key, stamps] of this.map) {
      if (stamps.length === 0 || stamps[stamps.length - 1] < cutoff) {
        this.map.delete(key);
      }
    }
  }

  get size(): number {
    return this.map.size;
  }
}
