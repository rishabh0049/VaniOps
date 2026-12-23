import assert from "node:assert/strict";
import test from "node:test";
import { Audit } from "../../src/vaniops/node/audit.js";
import { settings } from "../../src/vaniops/node/config.js";
import { ConfirmationGate } from "../../src/vaniops/node/gate.js";
import { Knowledge } from "../../src/vaniops/node/knowledge.js";
import { SessionRecord, type SessionCtx } from "../../src/vaniops/node/models.js";
import { MemoryPermits, MemoryRepository } from "../../src/vaniops/node/repository.js";
import { Transcripts } from "../../src/vaniops/node/transcripts.js";
import { WorkOrders } from "../../src/vaniops/node/work-orders.js";

const kb = Knowledge.load("data", "tests/fixtures");
const cfg = settings({ENV: "test", LIVE_BACKEND: "fake", REPLY_QUIET_MS: "1", REPLY_WAIT_MAX_MS: "10"}, "tests/node/nonexistent.env");
const LOOPS = 20;

function world() {
  const repo = new MemoryRepository(kb.spares);
  const permits = new MemoryPermits();
  const audit = new Audit(repo, cfg.audit_queue_max);
  const work = new WorkOrders(repo, permits, kb, audit, cfg);
  async function start(session: string, asset = "DRV-07") {
    const ctx: SessionCtx = {session_id: session, asset_id: asset, demo: true};
    const now = new Date();
    await repo.saveSession(SessionRecord.parse({...ctx, started_at: now, last_seen_at: now}));
    const transcripts = new Transcripts();
    const gate = new ConfirmationGate(repo, permits, transcripts, kb, audit, cfg, ctx);
    async function affirm(kind: "isolation_ack" | "reserve_part", part?: string) {
      const challenge = await gate.request(kind, part);
      assert.equal(challenge.success, true);
      const id = String(challenge.data.challenge_id);
      gate.onOutputActivity(String(challenge.data.say_hint));
      gate.onTurnComplete();
      transcripts.add("haan", true);
      assert.equal((await gate.resolve(id)).data.status, "affirmed");
      return id;
    }
    async function ready(part = "6205-2RS") {
      await affirm("isolation_ack");
      await permits.issue(asset, "Sam", "K-42", 60_000, session);
      return affirm("reserve_part", part);
    }
    return {ctx, ready};
  }
  return {repo, work, start};
}
const reserved = async (repo: MemoryRepository, part: string) => {
  const spare = (await repo.getSpare(part))!;
  return [spare.on_hand, spare.reserved];
};

for (let round = 0; round < LOOPS; round++) {
  test(`WO-04 round ${round}: twenty parallel identical calls make one order`, async () => {
    const {repo, work, start} = world();
    const {ctx, ready} = await start("s1");
    const cid = await ready();
    const results = await Promise.all(Array.from({length: 20}, () => work.open(ctx, cid, "6205-2RS", "noise")));
    assert.ok(results.every((r) => r.success));
    assert.equal(new Set(results.map((r) => r.data.work_order_no)).size, 1);
    assert.equal(results.filter((r) => r.data.status === "created").length, 1);
    assert.deepEqual(await reserved(repo, "6205-2RS"), [2, 1]);
  });

  test(`WO-05 round ${round}: stock of one, two sessions race`, async () => {
    const {repo, work, start} = world();
    const a = await start("A", "DRV-T1");
    const b = await start("B", "DRV-T1");
    const [ca, cb] = [await a.ready("6305-2RS"), await b.ready("6305-2RS")];
    const [ra, rb] = await Promise.all([work.open(a.ctx, ca, "6305-2RS", "noise"), work.open(b.ctx, cb, "6305-2RS", "noise")]);
    assert.deepEqual([ra.code, rb.code].sort(), ["OK", "OUT_OF_STOCK"]);
    assert.deepEqual(await reserved(repo, "6305-2RS"), [1, 1]);
  });

  test(`WO-09 round ${round}: order numbers are unique and monotonic`, async () => {
    const {repo, work, start} = world();
    const sessions = await Promise.all([0, 1, 2, 3, 4].map((i) => start(`s${i}`, "DRV-03")));
    const ids: string[] = [];
    for (const s of sessions) ids.push(await s.ready("6205-2RS"));
    const results = await Promise.all(sessions.map((s, i) => work.open(s.ctx, ids[i], "6205-2RS", "noise")));
    const created = results.filter((r) => r.success);
    assert.equal(created.length, 2);
    const numbers = created.map((r) => Number(String(r.data.work_order_no).split("-")[2])).sort((x, y) => x - y);
    assert.deepEqual(numbers, [1, 2]);
    assert.deepEqual(await reserved(repo, "6205-2RS"), [2, 2]);
  });
}
