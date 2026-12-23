import type { AuditEvent } from "./models.js";
import type { Repository } from "./repository.js";
import { Serial, systemClock, warn, type Clock } from "./util.js";

export class Audit {
  private readonly next = new Map<string, number>();
  private readonly writes = new Serial();
  private pending: AuditEvent[] = [];
  readonly history: AuditEvent[] = [];
  dropped = 0;
  private timer?: NodeJS.Timeout;

  constructor(private readonly repo: Repository, private readonly capacity: number,
    private readonly clock: Clock = systemClock) {}

  start(ms: number) {
    this.timer = setInterval(() => {
      void this.flush();
      if (this.history.length > 5000) this.history.splice(0, this.history.length - 5000);
    }, ms).unref();
  }

  async stop() {
    clearInterval(this.timer);
    await this.flush();
  }

  /**
   * Sequence numbers are wall-clock milliseconds, pushed forward when two events share one. They rise strictly for one
   * writer and stay in time order across instances, so a resumed session, a supervisor served by another instance or a
   * restarted process can append without first reading what someone else wrote. The create-only write in the store
   * turns a same-millisecond clash between two writers into an error, never an overwrite.
   */
  reserve(session: string, count: number) {
    const start = Math.max(this.next.get(session) ?? 0, this.clock.now().getTime());
    this.next.set(session, start + count);
    return Array.from({length:count}, (_,i) => start+i);
  }

  private event(session: string, type: string, data: Record<string, unknown>, seq: number): AuditEvent {
    return {session_id: session, type, data, seq, ts: this.clock.now()};
  }

  emit(session: string, type: string, data: Record<string, unknown>) {
    const [seq] = this.reserve(session,1);
    const row = this.event(session,type,data,seq);
    this.history.push(row);
    if (this.pending.length >= this.capacity) this.dropped++;
    else this.pending.push(row);
    return seq;
  }

  recordExternal(session: string, type: string, data: Record<string, unknown>, seq: number) {
    this.history.push(this.event(session,type,data,seq));
  }

  async critical(session: string, type: string, data: Record<string, unknown>) {
    const [seq] = this.reserve(session,1);
    const row = this.event(session,type,data,seq);
    this.history.push(row);
    await this.flush();
    await this.writes.run(() => this.repo.appendEvents(session,[row]));
    return seq;
  }

  flush() {
    const batch = this.pending;
    this.pending = [];
    return this.writes.run(async () => {
      const groups = Map.groupBy(batch, (row) => row.session_id);
      for (const [session, rows] of groups) {
        try { await this.repo.appendEvents(session, rows); }
        catch {
          this.dropped += rows.length;
          warn("[audit.flush] dropped best-effort events", {session_id:session, count:rows.length});
        }
      }
    });
  }

  get pendingCount() { return this.pending.length; }
}
