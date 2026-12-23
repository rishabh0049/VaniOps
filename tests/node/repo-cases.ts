import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Challenge, Flag, SessionRecord, type ReserveRequest, type Spare } from "../../src/vaniops/node/models.js";
import type { Repository } from "../../src/vaniops/node/repository.js";

export const NOW = new Date("2026-12-01T12:00:00Z");
export function req(values: Partial<ReserveRequest> = {}): ReserveRequest {
  return {key: "k1", session_id: "s1", asset_id: "DRV-07", part_code: "6205-2RS", fault_summary_en: "noise",
    evidence: ["BRP-001:S3.2"], now: NOW, demo: false, ledger_seq: 1, order_seq: 2, ...values};
}

/** Repository contract (CT-01..08 and friends), shared by the memory and Firestore adapters. */
export function defineRepoContract(label: string, baseline: Spare[], make: (t: TestContext) => Promise<Repository>,
  opts: {rollback?: boolean} = {}) {
  const name = (title: string) => `${label}: ${title}`;

  test(name("CT-01 get and list spares"), async (t) => {
    const repo = await make(t);
    const spare = await repo.getSpare("6205-2RS");
    assert.equal(spare?.bin, "B-14");
    assert.equal(spare!.on_hand - spare!.reserved, 2);
    assert.equal(await repo.getSpare("nope"), undefined);
    assert.equal((await repo.listSpares()).length, 5);
    assert.equal(await repo.ping(), true);
  });

  test(name("CT-02 reserve success"), async (t) => {
    const repo = await make(t);
    const out = await repo.reserve(req());
    assert.equal(out.status, "created");
    assert.equal(out.work_order_no, "WO-2026-00001");
    assert.deepEqual([out.reserved_before, out.reserved_after, out.remaining_available], [0, 1, 1]);
    assert.deepEqual((await repo.listEvents("s1")).map((e) => e.type), ["ledger.updated", "work_order.created"]);
  });

  test(name("CT-03 idempotent replay"), async (t) => {
    const repo = await make(t);
    const first = await repo.reserve(req());
    const again = await repo.reserve(req({ledger_seq: 5}));
    assert.equal(again.status, "already_exists");
    assert.equal(again.work_order_no, first.work_order_no);
    assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 1);
  });

  if (opts.rollback !== false) {
    test(name("CT-04 rollback when an audit event already exists"), async (t) => {
      const repo = await make(t);
      await repo.appendEvents("s1", [{session_id: "s1", seq: 2, ts: NOW, type: "fixture", data: {}}]);
      await assert.rejects(repo.reserve(req()));
      assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 0);
      assert.equal(await repo.getWorkOrder("WO-2026-00001"), undefined);
      assert.deepEqual((await repo.listEvents("s1")).map((e) => e.type), ["fixture"]);
      assert.equal((await repo.reserve(req({ledger_seq: 3, order_seq: 4}))).work_order_no, "WO-2026-00001");
    });
  }

  test(name("out of stock and not found"), async (t) => {
    const repo = await make(t);
    const oos = await repo.reserve(req({part_code: "6204-2RS"}));
    assert.equal(oos.status, "out_of_stock");
    assert.equal(oos.bin, "B-13");
    assert.equal((await repo.reserve(req({key: "k2", part_code: "9999-ZZ"}))).status, "not_found");
  });

  test(name("CT-06 append-only ordered events"), async (t) => {
    const repo = await make(t);
    const event = (seq: number) => ({session_id: "s1", seq, ts: NOW, type: `t${seq}`, data: {}});
    await repo.appendEvents("s1", [3, 1, 2].map(event));
    assert.deepEqual((await repo.listEvents("s1")).map((e) => e.seq), [1, 2, 3]);
    assert.deepEqual((await repo.listEvents("s1", 1)).map((e) => e.seq), [2, 3]);
    assert.equal((await repo.listEvents("s1", 0, 1)).length, 1);
    await assert.rejects(repo.appendEvents("s1", [event(2)]));
  });

  test(name("CT-10 only live demo sessions can be stale, never ended or non-demo ones"), async (t) => {
    const repo = await make(t);
    const session = (id: string, values: Partial<SessionRecord>) =>
      SessionRecord.parse({session_id: id, asset_id: "DRV-07", started_at: NOW, last_seen_at: NOW, demo: true, ...values});
    await repo.saveSession(session("live-demo", {}));
    await repo.saveSession(session("gone-demo", {status: "disconnected"}));
    await repo.saveSession(session("ended-demo", {status: "ended", ended_at: NOW}));
    await repo.saveSession(session("live-real", {demo: false}));
    const later = new Date(+NOW + 3_600_000);
    assert.deepEqual((await repo.listStaleDemoSessions(later)).map((row) => row.session_id).sort(), ["gone-demo", "live-demo"]);
    assert.deepEqual(await repo.listStaleDemoSessions(NOW), []); // not stale yet
  });

  test(name("CT-09 identity admission is limited per identity and hour, and exact under concurrency"), async (t) => {
    const repo = await make(t);
    const now = new Date("2026-12-01T10:30:00Z");
    assert.equal(await repo.admitIdentity("2026-12-01T10", "uid:a", 2, now), true);
    assert.equal(await repo.admitIdentity("2026-12-01T10", "uid:a", 2, now), true);
    assert.equal(await repo.admitIdentity("2026-12-01T10", "uid:a", 2, now), false);
    assert.equal(await repo.admitIdentity("2026-12-01T10", "uid:a", 2, now), false); // refused tries are not counted
    assert.equal(await repo.admitIdentity("2026-12-01T10", "uid:b", 2, now), true); // another identity
    assert.equal(await repo.admitIdentity("2026-12-01T11", "uid:a", 2, now), true); // the next hour starts fresh
    const racing = await Promise.all(Array.from({length: 6}, () => repo.admitIdentity("2026-12-01T10", "ip:203.0.113.9", 3, now)));
    assert.equal(racing.filter(Boolean).length, 3);
  });

  test(name("CT-07 daily usage is atomic"), async (t) => {
    const repo = await make(t);
    await Promise.all(Array.from({length: 20}, () => repo.addUsage("2026-12-01", 0.5, 0.01, 1)));
    const usage = await repo.usage("2026-12-01");
    assert.equal(usage.sessions_started, 20);
    assert.ok(Math.abs(usage.audio_minutes - 10) < 1e-9);
    assert.ok(Math.abs(usage.spend_usd - 0.2) < 1e-9);
    assert.equal((await repo.usage("2026-12-02")).sessions_started, 0);
  });

  test(name("CT-08 release and reset restore the baseline"), async (t) => {
    const repo = await make(t);
    await repo.reserve(req({demo: true}));
    await repo.reserve(req({key: "k2", part_code: "6206-2RS", session_id: "s2", ledger_seq: 10, order_seq: 11}));
    assert.equal(await repo.releaseReservations("s1"), 1);
    assert.equal(await repo.releaseReservations("s1"), 0);
    assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 0);
    assert.equal((await repo.getWorkOrder("WO-2026-00001"))?.status, "VOIDED");
    assert.equal((await repo.resetDemo(baseline)).spares, 5);
    for (const spare of await repo.listSpares()) {
      assert.equal(spare.reserved, spare.part_code === "6206-2RS" ? 1 : 0);
    }
    assert.equal((await repo.getWorkOrder("WO-2026-00002"))?.status, "OPEN");
  });

  test(name("reset voids open demo orders"), async (t) => {
    const repo = await make(t);
    await repo.reserve(req({demo: true}));
    assert.equal((await repo.resetDemo(baseline)).work_orders_voided, 1);
  });

  test(name("sessions, challenges and flags"), async (t) => {
    const repo = await make(t);
    await repo.saveSession(SessionRecord.parse({session_id: "s1", asset_id: "DRV-07", started_at: NOW, last_seen_at: NOW, demo: true}));
    await repo.updateSession("s1", {status: "disconnected"});
    assert.equal((await repo.getSession("s1"))?.status, "disconnected");
    await assert.rejects(repo.updateSession("nope", {status: "ended"}));
    const ack = {asset_id: "DRV-07", challenge_id: "c1", reply_text: "haan", confirmed_at: NOW};
    await repo.putIsolationAck("s1", ack);
    assert.deepEqual((await repo.getSession("s1"))?.isolation["DRV-07"], ack);
    await assert.rejects(repo.putIsolationAck("nope", ack));
    assert.equal((await repo.listSessions()).length, 1);
    assert.deepEqual((await repo.listStaleDemoSessions(new Date(+NOW + 1000))).map((s) => s.session_id), ["s1"]);
    assert.deepEqual(await repo.listStaleDemoSessions(NOW), []);

    const challenge = Challenge.parse({challenge_id: "c1", session_id: "s1", asset_id: "DRV-07", kind: "isolation_ack",
      created_at: NOW, expires_at: NOW});
    await repo.putChallenge(challenge);
    assert.deepEqual(await repo.getChallenge("s1", "c1"), challenge);
    assert.equal(await repo.getChallenge("s2", "c1"), undefined);
    assert.equal((await repo.listChallenges("s1")).length, 1);

    await repo.raiseFlag(Flag.parse({flag_id: "f1", session_id: "s1", severity: "warning", reason: "x", created_at: NOW}));
    assert.equal((await repo.listFlags()).length, 1);
    assert.equal((await repo.ackFlag("f1"))?.status, "acked");
    assert.equal(await repo.ackFlag("nope"), undefined);
    assert.equal(await repo.getWorkOrder("WO-x"), undefined);
  });
}
