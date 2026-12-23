import type { Settings } from "./config.js";
import type { Repository } from "./repository.js";
import type { ErrorCode } from "./result.js";
import { deadline, describeError, round, warn } from "./util.js";

/**
 * Who may start a session right now.
 *
 * Shared by every instance (kept in the database): the per-identity hourly limit and the daily spend and minute caps.
 * Local to one instance: the concurrent-session cap and the hourly total. With N instances the global concurrent
 * ceiling is N x MAX_CONCURRENT_SESSIONS, so the deployment also caps the number of instances.
 */
export class Caps {
  kill: boolean;
  private hourly: number[] = [];
  constructor(private readonly cfg: Settings, private readonly repo: Repository) { this.kill = cfg.kill_switch; }
  day() { return new Date().toISOString().slice(0, 10); }
  hour(now = new Date()) { return now.toISOString().slice(0, 13); }

  /**
   * `identity` is the signed-in user id, or the client address for the shared token. With `count: false` this only
   * answers "could a session start right now?" (used when a model connection is warmed up ahead of time) and
   * counts nothing, so reloading a page cannot use up anyone's hourly allowance.
   */
  async admit(identity: string, active: number, {count = true, resume = false}: {count?: boolean; resume?: boolean} = {}):
    Promise<[ErrorCode, string] | undefined> {
    const now = performance.now();
    if (this.kill) return ["KILL_SWITCH", "The service is paused by the operator. Try again later."];
    if (active >= this.cfg.max_concurrent_sessions) return ["RATE_LIMITED", "Too many people are using the service right now."];
    this.hourly = this.hourly.filter((at) => now - at < 3_600_000);
    // A resumed session was counted when it started; the kill switch, capacity and budget still apply to it.
    if (!resume && this.hourly.length >= this.cfg.max_sessions_per_hour) {
      return ["RATE_LIMITED", "Session limit reached for this hour. Try again later."];
    }
    try {
      if (await this.exhausted()) return ["DAILY_LIMIT_REACHED", "Today's usage budget is used up. It resets at midnight UTC."];
      if (!count || resume) return undefined;
      // Bounded, because admissions run one at a time: one hung database call must not queue every later session behind it.
      const timeout = this.cfg.firestore_txn_timeout_ms;
      if (!await deadline(this.repo.admitIdentity(this.hour(), identity, this.cfg.max_sessions_per_ip_per_hour, new Date()), timeout)) {
        return ["RATE_LIMITED", "Session limit reached for this hour. Try again later."];
      }
      await deadline(this.repo.addUsage(this.day(), 0, 0, 1), timeout);
    } catch (error) {
      // Fail closed: without the shared counters the budget cannot be enforced.
      warn("[caps.admit] database failure", describeError(error));
      return ["DB_ERROR", "The service cannot check its limits right now. Try again in a minute."];
    }
    this.hourly.push(now);
  }

  async exhausted() {
    const {daily_max_audio_minutes: minutes, daily_max_spend_usd: spend} = this.cfg;
    if (minutes === null && spend === null) return false;
    const usage = await this.repo.usage(this.day());
    return (minutes !== null && usage.audio_minutes >= minutes) || (spend !== null && usage.spend_usd >= spend);
  }

  async today() {
    const usage = await this.repo.usage(this.day());
    const {daily_max_audio_minutes: minutes, daily_max_spend_usd: spend} = this.cfg;
    const remaining = (max: number | null, used: number) => max === null ? null : round(Math.max(max - used, 0), 4);
    return {...usage, audio_minutes: round(usage.audio_minutes, 4), spend_usd: round(usage.spend_usd, 6),
      caps: {audio_minutes: minutes, spend_usd: spend},
      remaining: {audio_minutes: remaining(minutes, usage.audio_minutes), spend_usd: remaining(spend, usage.spend_usd)}};
  }
}
