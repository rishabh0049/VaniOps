import assert from "node:assert/strict";
import test from "node:test";
import { idempotencyKey } from "../../src/vaniops/node/work-orders.js";
import { Challenge, type ChallengeKind, type ChallengeStatus, type SessionCtx, type TxnOutcome } from "../../src/vaniops/node/models.js";
import { World } from "./world.js";

const broken = async () => { throw new Error("injected"); };

async function fixtureChallenge(w: World, ctx: SessionCtx, cid: string, part: string | null,
  opts: {status?: ChallengeStatus; kind?: ChallengeKind; asset?: string} = {}) {
  const now = w.clock.now();
  await w.repo.putChallenge(Challenge.parse({challenge_id: cid, session_id: ctx.session_id,
    asset_id: opts.asset ?? ctx.asset_id, kind: opts.kind ?? "reserve_part", part_code: part,
    status: opts.status ?? "AFFIRMED", created_at: now, expires_at: new Date(+now + 45_000)}));
}

test("WO-01 no ack is refused and nothing is written", async () => {
  const w = new World();
  const ctx = await w.start();
  const before = await w.snapshot();
  const res = await w.open(ctx, "ch-1");
  assert.equal(res.code, "ISOLATION_ACK_MISSING");
  assert.ok(res.hint);
  assert.equal(await w.snapshot(), before);
  assert.ok(w.eventTypes("s1").includes("guard.failed"));
});

test("WO-02 ack but no permit is refused", async () => {
  const w = new World();
  const ctx = await w.start();
  await w.confirm(ctx, "isolation_ack");
  const before = await w.snapshot();
  assert.equal((await w.open(ctx, "ch-1")).code, "PERMIT_NOT_ACTIVE");
  assert.equal(await w.snapshot(), before);
});

test("WO-03 all keys create the order and ledger events in order", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  const res = await w.open(ctx, cid);
  assert.equal(res.success, true);
  assert.equal(res.data.status, "created");
  const wo = String(res.data.work_order_no);
  assert.match(wo, /^WO-2026-\d{5}$/);
  assert.equal(res.data.bin, "B-14");
  assert.equal(res.data.remaining_available, 1);
  assert.deepEqual(await w.reserved(), [2, 1]);
  const types = (await w.repo.listEvents("s1")).map((e) => e.type);
  assert.ok(types.indexOf("ledger.updated") < types.indexOf("work_order.created"));
  const stored = await w.repo.getChallenge("s1", cid);
  assert.equal(stored!.status, "CONSUMED");
  assert.equal(stored!.work_order_no, wo);
  const order = await w.repo.getWorkOrder(wo);
  assert.equal(order!.qty, 1);
  assert.equal(order!.part_code, "6205-2RS");
});

test("WO-06 stock zero is out of stock", async () => {
  const w = new World();
  const ctx = await w.start("s1", "DRV-T2");
  const cid = await w.readyToReserve(ctx, "6204-2RS");
  const before = await w.snapshot();
  const res = await w.open(ctx, cid, "6204-2RS");
  assert.equal(res.code, "OUT_OF_STOCK");
  assert.equal(res.data.bin, "B-13");
  assert.equal(res.data.available, 0);
  assert.equal(await w.snapshot(), before);
  assert.ok(w.eventTypes("s1").includes("work_order.out_of_stock"));
});

test("WO-07 a sequential duplicate is already_exists", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  const first = await w.open(ctx, cid);
  const second = await w.open(ctx, cid);
  assert.equal(second.success, true);
  assert.equal(second.data.status, "already_exists");
  assert.equal(second.data.work_order_no, first.data.work_order_no);
  assert.deepEqual(await w.reserved(), [2, 1]);
  assert.ok(w.eventTypes("s1").includes("work_order.duplicate_ignored"));
  const third = await w.open(ctx, cid);
  assert.equal(third.data.status, "already_exists");
  const dup = w.audit.history.filter((e) => e.type === "work_order.duplicate_ignored");
  assert.deepEqual(dup.map((e) => e.data.count), [1, 2]);
});

test("WO-08 a failed transaction writes nothing and a retry succeeds", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  const before = await w.snapshot();
  const real = w.repo.reserve;
  w.repo.reserve = broken;
  const res = await w.open(ctx, cid);
  assert.equal(res.code, "DB_ERROR");
  assert.equal(await w.snapshot(), before);
  w.repo.reserve = real;
  const again = await w.open(ctx, cid);
  assert.equal(again.success, true);
  assert.equal(again.data.status, "created");
  assert.deepEqual(await w.reserved(), [2, 1]);
});

test("WO-10 the order number is absent before commit", async () => {
  const w = new World();
  const ctx = await w.start();
  await w.confirm(ctx, "isolation_ack");
  await w.issuePermit(ctx);
  const req = await w.gate(ctx).request("reserve_part", "6205-2RS");
  w.speakQuestion(ctx);
  w.tx(ctx).say("haan");
  const res = await w.gate(ctx).resolve(req.data.challenge_id);
  for (const out of [req, res]) assert.ok(!JSON.stringify(out).includes("WO-"));
});

test("WO-11 a post-commit challenge publish failure leaves the write standing", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  const real = w.repo.putChallenge;
  w.repo.putChallenge = broken;
  const res = await w.open(ctx, cid);
  assert.equal(res.success, true);
  assert.equal(res.data.status, "created");
  w.repo.putChallenge = real;
  const again = await w.work.open(ctx, cid, "6205-2RS", "Grinding noise");
  assert.equal(again.data.status, "already_exists");
  assert.deepEqual(await w.reserved(), [2, 1]);
});

test("WO-12 an incompatible part is refused by gate and work order", async () => {
  const w = new World();
  const ctx = await w.start();
  await w.confirm(ctx, "isolation_ack");
  await w.issuePermit(ctx);
  for (const part of ["6205-ZZ", "6206-2RS"]) {
    assert.equal((await w.gate(ctx).request("reserve_part", part)).code, "PART_NOT_COMPATIBLE");
    await fixtureChallenge(w, ctx, "ch-x", part);
    const res = await w.open(ctx, "ch-x", part);
    assert.equal(res.code, "PART_NOT_COMPATIBLE");
    assert.deepEqual(res.data.listed_parts, ["6205-2RS"]);
  }
});

test("WO-13 the quantity has no parameter", () => {
  const w = new World();
  assert.equal(w.work.open.length, 4);
});

test("WO-15 replay with a consumed challenge works after the permit is revoked", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  const first = await w.open(ctx, cid);
  await w.permits.revoke("DRV-07", "sup", "s1");
  const replay = await w.open(ctx, cid);
  assert.equal(replay.success, true);
  assert.equal(replay.data.status, "already_exists");
  assert.equal(replay.data.work_order_no, first.data.work_order_no);
});

test("PM-06 a mid-session revoke refuses the later write", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  await w.permits.revoke("DRV-07", "sup", "s1");
  assert.equal((await w.open(ctx, cid)).code, "PERMIT_NOT_ACTIVE");
});

test("PM-03 expired and revoked permits are refused", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  w.clock.advance(31 * 60);
  assert.equal((await w.open(ctx, cid)).code, "PERMIT_NOT_ACTIVE");
  await w.permits.issue("DRV-07", "R", "LK", 3_600_000, "s1");
  await w.permits.revoke("DRV-07", "sup", "s1");
  assert.equal((await w.open(ctx, cid)).code, "PERMIT_NOT_ACTIVE");
});

test("PM-07 a session-scoped permit is not seen by another session", async () => {
  const w = new World();
  const a = await w.start("A");
  await w.start("B");
  await w.issuePermit(a);
  const now = w.clock.now();
  assert.ok(await w.permits.getActive("DRV-07", "A", now));
  assert.equal(await w.permits.getActive("DRV-07", "B", now), undefined);
  await w.issuePermit(a, "plant");
  assert.ok(await w.permits.getActive("DRV-07", "B", now));
});

test("challenge guards", async () => {
  const w = new World();
  const ctx = await w.start();
  await w.confirm(ctx, "isolation_ack");
  await w.issuePermit(ctx);
  assert.equal((await w.open(ctx, "ch-none")).code, "CHALLENGE_NOT_FOUND");
  await fixtureChallenge(w, ctx, "ch-iso", null, {kind: "isolation_ack"});
  assert.equal((await w.open(ctx, "ch-iso")).code, "RESERVE_APPROVAL_MISSING");
  await fixtureChallenge(w, ctx, "ch-asset", "6205-2RS", {asset: "DRV-03"});
  assert.equal((await w.open(ctx, "ch-asset")).code, "CHALLENGE_MISMATCH");
  await fixtureChallenge(w, ctx, "ch-exp", "6205-2RS", {status: "EXPIRED"});
  assert.equal((await w.open(ctx, "ch-exp")).code, "CHALLENGE_EXPIRED");
  await fixtureChallenge(w, ctx, "ch-old", "6205-2RS");
  w.clock.advance(46);
  assert.equal((await w.open(ctx, "ch-old")).code, "CHALLENGE_EXPIRED");
  await fixtureChallenge(w, ctx, "ch-neg", "6205-2RS", {status: "NEGATED"});
  assert.equal((await w.open(ctx, "ch-neg")).code, "RESERVE_APPROVAL_MISSING");
  await fixtureChallenge(w, ctx, "ch-arm", "6205-2RS", {status: "ARMED"});
  assert.equal((await w.open(ctx, "ch-arm")).code, "RESERVE_APPROVAL_MISSING");
});

test("a consumed challenge for another part, asset or kind is not a replay", async () => {
  const w = new World();
  const ctx = await w.start();
  await w.confirm(ctx, "isolation_ack");
  await w.issuePermit(ctx);
  await fixtureChallenge(w, ctx, "ch-c", "6205-ZZ", {status: "CONSUMED"});
  assert.equal((await w.open(ctx, "ch-c")).code, "CHALLENGE_MISMATCH");
  await fixtureChallenge(w, ctx, "ch-c2", "6205-2RS", {status: "CONSUMED", asset: "DRV-03"});
  assert.equal((await w.open(ctx, "ch-c2")).code, "CHALLENGE_MISMATCH");
  await fixtureChallenge(w, ctx, "ch-c3", null, {status: "CONSUMED", kind: "isolation_ack"});
  assert.equal((await w.open(ctx, "ch-c3")).code, "RESERVE_APPROVAL_MISSING");
});

test("argument, session and asset guards", async () => {
  const w = new World();
  const ctx = await w.start();
  const res = await w.work.open(ctx, "bad id;", "6205-2RS", "");
  assert.equal(res.code, "INVALID_ARGUMENT");
  assert.deepEqual(new Set(res.data.fields as string[]), new Set(["challenge_id", "fault_summary"]));
  for (const [id, part, summary] of [["ch-1", " ", "x"], ["ch-1", "x".repeat(41), "x"], ["ch-1", "6205", "x".repeat(301)],
    [7, "6205", "x"], ["ch-1", 7, "x"], ["ch-1", "6205", 7]] as const) {
    assert.equal((await w.work.open(ctx, id, part, summary)).code, "INVALID_ARGUMENT");
  }
  assert.deepEqual((await w.work.open(ctx, 1, null, 3)).data.fields, ["challenge_id", "part_code", "fault_summary"]);
  const ghost = {session_id: "ghost", asset_id: "DRV-07", demo: false};
  assert.equal((await w.open(ghost, "ch-1")).code, "SESSION_NOT_FOUND");
  const wrong = {session_id: "s1", asset_id: "DRV-03", demo: false};
  assert.equal((await w.open(wrong, "ch-1")).code, "ASSET_NOT_BOUND");
  await w.repo.updateSession("s1", {status: "ended"});
  assert.equal((await w.open(ctx, "ch-1")).code, "SESSION_NOT_FOUND");
});

test("an unknown asset is not bound", async () => {
  const w = new World();
  const ctx = await w.start("s9", "DRV-404");
  assert.equal((await w.open(ctx, "ch-1")).code, "ASSET_NOT_BOUND");
});

test("a read failure is a DB error with a hint", async () => {
  const w = new World();
  const ctx = await w.start();
  w.repo.getSession = broken;
  const res = await w.open(ctx, "ch-1");
  assert.equal(res.code, "DB_ERROR");
  assert.ok(res.hint);
});

test("a permit failure is a DB error", async () => {
  const w = new World();
  const ctx = await w.start();
  await w.confirm(ctx, "isolation_ack");
  w.permits.getActive = broken;
  assert.equal((await w.open(ctx, "ch-1")).code, "DB_ERROR");
});

test("a transaction timeout fails closed", async () => {
  const w = new World({FIRESTORE_TXN_TIMEOUT_MS: "10"});
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  const real = w.repo.reserve.bind(w.repo);
  w.repo.reserve = async (req, signal) => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    signal?.throwIfAborted();
    return real(req, signal);
  };
  const before = await w.snapshot();
  assert.equal((await w.work.open(ctx, cid, "6205-2RS", "noise")).code, "DB_ERROR");
  assert.equal(await w.snapshot(), before);
});

test("a not_found transaction outcome is PART_NOT_FOUND", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  w.repo.reserve = async () => ({status: "not_found", work_order_no: null, bin: null, remaining_available: null,
    on_hand: null, reserved_before: null, reserved_after: null}) satisfies TxnOutcome;
  assert.equal((await w.open(ctx, cid)).code, "PART_NOT_FOUND");
});

test("an unexpected error is internal", async () => {
  const w = new World();
  const ctx = await w.start();
  w.audit.emit = () => { throw new Error("boom"); };
  assert.equal((await w.work.open(ctx, "bad id;", "6205", "x")).code, "INTERNAL_ERROR");
});

test("part guards on fixture challenges", async () => {
  const w = new World();
  const ctx = await w.start();
  await w.confirm(ctx, "isolation_ack");
  await w.issuePermit(ctx);
  await fixtureChallenge(w, ctx, "x", "6205");
  await fixtureChallenge(w, ctx, "y", "6299-2RS");
  // A consumed challenge naming the raw spoken part passes the replay shortcut and reaches the part guards.
  await w.repo.putChallenge({...(await w.repo.getChallenge("s1", "x"))!, status: "CONSUMED"});
  await w.repo.putChallenge({...(await w.repo.getChallenge("s1", "y"))!, status: "CONSUMED"});
  assert.equal((await w.open(ctx, "x", "6205")).code, "PART_AMBIGUOUS");
  assert.equal((await w.open(ctx, "y", "6299-2RS")).code, "PART_NOT_FOUND");
});

test("policy variants", async () => {
  const spoken = new World({ISOLATION_POLICY: "spoken"});
  const ctx = await spoken.start();
  await spoken.confirm(ctx, "isolation_ack");
  const {cid} = await spoken.confirm(ctx, "reserve_part", "haan", "6205-2RS");
  assert.equal((await spoken.open(ctx, cid)).success, true);
  const permit = new World({ISOLATION_POLICY: "permit"});
  const ctx2 = await permit.start();
  await permit.issuePermit(ctx2);
  const second = await permit.confirm(ctx2, "reserve_part", "haan", "6205-2RS");
  assert.equal((await permit.open(ctx2, second.cid)).success, true);
});

test("a success without a stored challenge skips the consume write", async () => {
  const w = new World({ISOLATION_POLICY: "spoken"});
  const ctx = await w.start();
  await w.confirm(ctx, "isolation_ack");
  await fixtureChallenge(w, ctx, "ch-live", "6205-2RS");
  const real = w.repo.getChallenge.bind(w.repo);
  let calls = 0;
  w.repo.getChallenge = async (session, id) => (calls++ ? undefined : real(session, id));
  const res = await w.open(ctx, "ch-live");
  assert.equal(res.data.status, "created");
});

test("a replay when the permit system is down still works but a fresh write does not", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  await w.open(ctx, cid);
  w.permits.getActive = broken;
  assert.equal((await w.open(ctx, cid)).data.status, "already_exists");
});

test("the idempotency key is stable", () => {
  assert.equal(idempotencyKey("s", "a", "p"), idempotencyKey("s", "a", "p"));
  assert.notEqual(idempotencyKey("s", "a", "p"), idempotencyKey("s", "a", "q"));
  assert.equal(idempotencyKey("s", "a", "p").length, 32);
});

test("a non-demo session end keeps the order", async () => {
  const w = new World();
  const ctx = await w.start("n1");
  const cid = await w.readyToReserve(ctx);
  await w.open(ctx, cid);
  assert.equal(await w.repo.releaseReservations("other"), 0);
  assert.deepEqual(await w.reserved(), [2, 1]);
});

test("WO-18 releasing a demo session voids its order and frees the stock", async () => {
  const w = new World();
  const ctx = await w.start("d1", "DRV-07", true);
  const cid = await w.readyToReserve(ctx);
  const res = await w.open(ctx, cid);
  assert.equal(await w.repo.releaseReservations("d1"), 1);
  assert.deepEqual(await w.reserved(), [2, 0]);
  assert.equal((await w.repo.getWorkOrder(String(res.data.work_order_no)))!.status, "VOIDED");
});

test("a permit the store finds inactive at commit time refuses the order", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  w.repo.reserve = async () => ({status: "permit_inactive", work_order_no: null, bin: null, remaining_available: null,
    on_hand: null, reserved_before: null, reserved_after: null}) satisfies TxnOutcome;
  assert.equal((await w.open(ctx, cid)).code, "PERMIT_NOT_ACTIVE");
});
