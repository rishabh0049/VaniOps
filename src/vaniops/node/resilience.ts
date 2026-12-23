import { later } from "./util.js";

export type BreakerState = "closed" | "open" | "half_open";

/**
 * Stops hammering a dependency that is down. After `threshold` failures in a row the breaker opens and refuses
 * work for `cooldownMs`; then it lets attempts through again (half open). One success closes it, one failure
 * opens it again.
 */
export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  constructor(private readonly threshold: number, private readonly cooldownMs: number,
    private readonly now: () => number = () => performance.now()) {}

  get state(): BreakerState {
    if (this.failures < this.threshold) return "closed";
    return this.now() - this.openedAt >= this.cooldownMs ? "half_open" : "open";
  }
  get isOpen() { return this.state === "open"; }
  get consecutiveFailures() { return this.failures; }

  success() { this.failures = 0; }
  failure() {
    this.failures++;
    if (this.failures >= this.threshold) this.openedAt = this.now();
  }
}

export interface RetryOptions {
  attempts: number;
  baseMs: number;
  /** Stop retrying early, for example when the caller has gone away. */
  stop?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** Run `attempt` up to `attempts` times. Waits a random time up to baseMs * 2^(n-1) between tries (full jitter). */
export async function retry<T>(attempt: (number: number) => Promise<T>, options: RetryOptions): Promise<T> {
  const sleep = options.sleep ?? later;
  const random = options.random ?? Math.random;
  let last: unknown;
  for (let number = 1; number <= options.attempts; number++) {
    try {
      return await attempt(number);
    } catch (error) {
      last = error;
      if (number === options.attempts || options.stop?.()) break;
      await sleep(Math.floor(random() * options.baseMs * 2 ** (number - 1)));
    }
  }
  throw last;
}

/** Counts events per key in a fixed window: failed sign-ins, so a token cannot be guessed quickly, and warm-ups. */
export class WindowLimiter {
  private readonly rows = new Map<string, {count: number; since: number}>();
  constructor(private readonly limit: number, private readonly windowMs = 60_000,
    private readonly now: () => number = () => performance.now()) {}

  blocked(key: string) {
    const row = this.rows.get(key);
    return Boolean(row && this.now() - row.since < this.windowMs && row.count >= this.limit);
  }
  hit(key: string) {
    const now = this.now();
    const row = this.rows.get(key);
    if (row && now - row.since < this.windowMs) { row.count++; return; }
    // Bounded: drop the oldest entry rather than grow with every address seen.
    this.rows.delete(key);
    if (this.rows.size >= 10_000) this.rows.delete(this.rows.keys().next().value!);
    this.rows.set(key, {count: 1, since: now});
  }
}
