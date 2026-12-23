import assert from "node:assert/strict";
import { Audit } from "../../src/vaniops/node/audit.js";
import { settings, type Settings } from "../../src/vaniops/node/config.js";
import { ConfirmationGate } from "../../src/vaniops/node/gate.js";
import { Knowledge } from "../../src/vaniops/node/knowledge.js";
import { SessionRecord, type SessionCtx } from "../../src/vaniops/node/models.js";
import { MemoryPermits, MemoryRepository } from "../../src/vaniops/node/repository.js";
import type { Transcripts } from "../../src/vaniops/node/transcripts.js";
import type { Clock } from "../../src/vaniops/node/util.js";
import { WorkOrders } from "../../src/vaniops/node/work-orders.js";

export class FakeClock implements Clock {
  private ms = Date.UTC(2026, 11, 1, 12, 0, 0);
  private mono = 1000;
  now() { return new Date(this.ms); }
  monotonic() { return this.mono; }
  advance(seconds: number) { this.ms += seconds * 1000; this.mono += seconds; }
}

/** Final-utterance source with instant settling, like the Python FakeTranscripts. */
export class FakeTranscripts {
  finals: string[] = [];
  settleCalls = 0;
  mark() { return this.finals.length; }
  textSince(marker: number) { return this.finals.slice(marker).join(" "); }
  async waitSettled(_marker: number, _quiet: number, _max: number) { this.settleCalls++; }
  say(text: string) { this.finals.push(text); }
}

export const kb = Knowledge.load("data", "tests/fixtures");

export const baselineSpares = () => kb.spares.map((spare) => ({...spare}));

export class World {
  readonly clock = new FakeClock();
  readonly repo = new MemoryRepository(baselineSpares());
  readonly permits = new MemoryPermits(this.clock);
  readonly audit = new Audit(this.repo, 2000, this.clock);
  readonly cfg: Settings;
  readonly gates = new Map<string, ConfirmationGate>();
  readonly transcripts = new Map<string, FakeTranscripts>();
  readonly work: WorkOrders;
  private counter = 0;
  readonly ids = (prefix: string) => `${prefix}-${++this.counter}`;

  constructor(env: Record<string, string> = {}, readonly knowledge: Knowledge = kb) {
    this.cfg = settings({ENV: "test", LIVE_BACKEND: "fake", ...env}, "tests/node/nonexistent.env");
    this.work = new WorkOrders(this.repo, this.permits, this.knowledge, this.audit, this.cfg, this.clock);
  }

  async start(session_id = "s1", asset_id = "DRV-07", demo = false): Promise<SessionCtx> {
    const ctx: SessionCtx = {session_id, asset_id, demo};
    const now = this.clock.now();
    await this.repo.saveSession(SessionRecord.parse({...ctx, started_at: now, last_seen_at: now}));
    this.gates.set(session_id, this.makeGate(ctx, this.cfg));
    return ctx;
  }

  makeGate(ctx: SessionCtx, cfg: Settings) {
    const tx = new FakeTranscripts();
    this.transcripts.set(ctx.session_id, tx);
    return new ConfirmationGate(this.repo, this.permits, tx as unknown as Transcripts, this.knowledge,
      this.audit, cfg, ctx, this.clock, this.ids);
  }

  gate(ctx: SessionCtx) { return this.gates.get(ctx.session_id)!; }
  tx(ctx: SessionCtx) { return this.transcripts.get(ctx.session_id)!; }
  find(ctx: SessionCtx, id: unknown) { return this.gate(ctx).challenges().find((c) => c.challenge_id === id); }
  eventTypes(session: string) { return this.audit.history.filter((e) => e.session_id === session).map((e) => e.type); }

  async snapshot() {
    return JSON.stringify({
      spares: (await this.repo.listSpares()).map((s) => [s.part_code, s.on_hand, s.reserved]),
      events: (await this.repo.listEvents("s1")).map((e) => e.type),
    });
  }

  async reserved(code = "6205-2RS") {
    const spare = await this.repo.getSpare(code);
    return [spare!.on_hand, spare!.reserved];
  }

  speakQuestion(ctx: SessionCtx, text?: string) {
    const asked = this.gate(ctx).challenges().findLast((c) => c.status === "CREATED")?.say_hint;
    this.gate(ctx).onOutputActivity(text ?? asked ?? "question");
    this.gate(ctx).onTurnComplete();
  }

  async confirm(ctx: SessionCtx, kind: string, reply = "haan", part?: string) {
    const gate = this.gate(ctx);
    const req = await gate.request(kind, part);
    assert.equal(req.success, true, JSON.stringify(req));
    const cid = req.data.challenge_id as string;
    this.speakQuestion(ctx, String(req.data.say_hint));
    this.tx(ctx).say(reply);
    const res = await gate.resolve(cid);
    assert.equal(res.success, true, JSON.stringify(res));
    return {cid, status: res.data.status as string};
  }

  async issuePermit(ctx: SessionCtx, scope?: string) {
    await this.permits.issue(ctx.asset_id, "Supervisor R", "LK-7", 30 * 60_000, scope ?? ctx.session_id);
  }

  async readyToReserve(ctx: SessionCtx, part = "6205-2RS") {
    assert.equal((await this.confirm(ctx, "isolation_ack")).status, "affirmed");
    await this.issuePermit(ctx);
    const {cid, status} = await this.confirm(ctx, "reserve_part", "haan", part);
    assert.equal(status, "affirmed");
    return cid;
  }

  async open(ctx: SessionCtx, cid: string, part = "6205-2RS") {
    const result = await this.work.open(ctx, cid, part, "Grinding noise from drive-end bearing");
    if (result.success && result.data.work_order_no) this.gate(ctx).markConsumed(cid, String(result.data.work_order_no));
    return result;
  }
}
