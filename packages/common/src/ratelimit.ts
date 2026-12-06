// In-memory sliding-window rate limiter. One process, no shared state, which is enough for these services.
export class RateLimiter {
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {
    if (max < 1 || windowMs < 1) throw new Error('rate limit needs max >= 1 and windowMs >= 1')
  }

  /** Records a hit. Returns `retryAfterMs` when the key is over its limit, otherwise null. */
  hit(key: string): { retryAfterMs: number } | null {
    const t = this.now()
    const recent = (this.hits.get(key) ?? []).filter((at) => t - at < this.windowMs)
    if (recent.length >= this.max) {
      this.hits.set(key, recent)
      return { retryAfterMs: Math.max(1, this.windowMs - (t - (recent[0] ?? t))) }
    }
    recent.push(t)
    this.hits.set(key, recent)
    return null
  }
}
