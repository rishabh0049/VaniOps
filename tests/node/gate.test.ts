import assert from "node:assert/strict";
import test from "node:test";
import { gateState, permitPayload, safeId } from "../../src/vaniops/node/gate.js";
import { Challenge, Permit } from "../../src/vaniops/node/models.js";
import { World, kb } from "./world.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const broken = async () => { throw new Error("store down"); };
const data = (r: {data: Record<string, unknown>}) => r.data;

test("GT-01 request creates a challenge with a server-built hint", async () => {
  const w = new World();
  const ctx = await w.start();
  assert.equal((await w.confirm(ctx, "isolation_ack")).status, "affirmed");
  await w.issuePermit(ctx);
  const res = await w.gate(ctx).request("reserve_part", "six two zero five dash two R S");
  assert.equal(res.success, true);
  const hint = String(data(res).say_hint);
  assert.ok(hint.includes("D R V zero seven"));
  assert.ok(hint.includes("six two zero five"));
  assert.ok(hint.includes("25 by 52 by 15 millimetre"));
  const c = w.find(ctx, data(res).challenge_id)!;
  assert.equal(c.status, "CREATED");
  assert.equal(c.part_code, "6205-2RS");
  assert.ok(w.eventTypes("s1").includes("gate.challenge_created"));
});

test("isolation hint names the asset and has no part", async () => {
  const w = new World();
  const ctx = await w.start();
  const res = await w.gate(ctx).request("isolation_ack", null);
  assert.ok(String(data(res).say_hint).includes("D R V zero seven"));
  assert.equal(data(res).part_code, null);
});

test("GT-02 arms only after output and turn complete", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  g.onTurnComplete();
  assert.equal(w.find(ctx, cid)!.status, "CREATED");
  g.onOutputActivity("DRV-07 pe lock laga diya?");
  assert.equal(w.find(ctx, cid)!.status, "CREATED");
  g.onTurnComplete();
  const c = w.find(ctx, cid)!;
  assert.equal(c.status, "ARMED");
  assert.deepEqual(c.armed_at, w.clock.now());
  assert.deepEqual(c.expires_at, new Date(+w.clock.now() + 45_000));
});

test("GT-03 interrupt before arm is stale", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  g.onOutputActivity("kya");
  g.onInterruption();
  assert.equal(w.find(ctx, cid)!.status, "STALE");
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(cid)).status, "stale");
});

test("an interruption leaves an armed challenge alone", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  w.speakQuestion(ctx);
  g.onInterruption();
  assert.equal(w.find(ctx, cid)!.status, "ARMED");
});

test("GT-04 resolve before arm is not_armed", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  w.tx(ctx).say("haan");
  const res = await g.resolve(cid);
  assert.equal(res.success, true);
  assert.equal(data(res).status, "not_armed");
});

test("an unarmed challenge expires after 60 s", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  w.clock.advance(60);
  assert.equal(data(await g.resolve(cid)).status, "expired");
  assert.equal(w.find(ctx, cid)!.status, "EXPIRED");
});

test("GT-05 an utterance before arm is ignored", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  w.tx(ctx).say("haan");
  w.speakQuestion(ctx);
  assert.equal(data(await g.resolve(cid)).status, "no_reply");
  assert.equal(w.find(ctx, cid)!.status, "ARMED");
});

test("GT-06 affirm stores the ack with reply and time", async () => {
  const w = new World();
  const ctx = await w.start();
  const {cid, status} = await w.confirm(ctx, "isolation_ack", "ji haan lock laga diya");
  assert.equal(status, "affirmed");
  const ack = (await w.repo.getSession("s1"))!.isolation["DRV-07"];
  assert.equal(ack.reply_text, "ji haan lock laga diya");
  assert.deepEqual(ack.confirmed_at, w.clock.now());
  assert.equal(ack.challenge_id, cid);
  assert.ok(w.eventTypes("s1").includes("isolation.ack_recorded"));
});

test("TL-10 isolation resolve includes permit status", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  w.speakQuestion(ctx);
  w.tx(ctx).say("haan");
  assert.deepEqual(data(await g.resolve(cid)).permit, {active: false});
  await w.issuePermit(ctx);
  const again = data(await g.resolve(cid)).permit as Record<string, unknown>;
  assert.equal(again.active, true);
  assert.match(String(again.permit_no), /^PTW-/);
});

test("GT-07 one haan cannot affirm two challenges", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const first = data(await g.request("isolation_ack", null)).challenge_id;
  w.speakQuestion(ctx);
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(first)).status, "affirmed");
  await w.issuePermit(ctx);
  const second = data(await g.request("reserve_part", "6205-2RS")).challenge_id;
  w.speakQuestion(ctx);
  assert.equal(data(await g.resolve(second)).status, "no_reply");
});

test("GT-08 a challenge for part X cannot authorise part Y", async () => {
  const w = new World();
  const ctx = await w.start("s1", "DRV-T1");
  const cid = await w.readyToReserve(ctx, "6305-2RS");
  assert.equal((await w.open(ctx, cid, "6205-2RS")).code, "CHALLENGE_MISMATCH");
});

test("GT-09 a foreign session id gets not-found", async () => {
  const w = new World();
  const a = await w.start("A");
  const b = await w.start("B");
  const cid = data(await w.gate(a).request("isolation_ack", null)).challenge_id;
  assert.equal((await w.gate(b).resolve(cid)).code, "CHALLENGE_NOT_FOUND");
});

test("GT-10 the 45 s ttl expires", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  w.speakQuestion(ctx);
  w.clock.advance(46);
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(cid)).status, "expired");
  assert.equal(data(await g.resolve(cid)).status, "expired");
});

test("GT-11 unclear and negated never open the gate", async () => {
  const w = new World();
  const ctx = await w.start();
  assert.equal((await w.confirm(ctx, "isolation_ack", "haan lekin ruko")).status, "unclear");
  assert.equal((await w.confirm(ctx, "isolation_ack", "nahi")).status, "negated");
  assert.deepEqual((await w.repo.getSession("s1"))!.isolation, {});
  await w.issuePermit(ctx);
  assert.equal((await w.gate(ctx).request("reserve_part", "6205-2RS")).code, "PREREQUISITE_MISSING");
});

test("GT-11 a terminal status is stable on resolve", async () => {
  const w = new World();
  const ctx = await w.start();
  const {cid} = await w.confirm(ctx, "isolation_ack", "nahi");
  w.tx(ctx).say("haan");
  assert.equal(data(await w.gate(ctx).resolve(cid)).status, "negated");
});

test("GT-12 a session for another asset has no ack", async () => {
  const w = new World();
  const a = await w.start("A", "DRV-07");
  assert.equal((await w.confirm(a, "isolation_ack")).status, "affirmed");
  const b = await w.start("B", "DRV-03");
  await w.issuePermit(b);
  const res = await w.gate(b).request("reserve_part", "6205-2RS");
  assert.equal(res.code, "PREREQUISITE_MISSING");
  assert.ok((res.data.missing as string[]).includes("isolation_ack"));
});

test("GT-14 reserve before ack or permit lists what is missing", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const res = await g.request("reserve_part", "6205-2RS");
  assert.equal(res.code, "PREREQUISITE_MISSING");
  assert.deepEqual(res.data.missing, ["isolation_ack", "permit"]);
  await w.confirm(ctx, "isolation_ack");
  assert.deepEqual((await g.request("reserve_part", "6205-2RS")).data.missing, ["permit"]);
});

test("GT-15 reconnect marks created and armed stale", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const armed = data(await g.request("isolation_ack", null)).challenge_id;
  w.speakQuestion(ctx);
  g.onInterruption(true);
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(armed)).status, "stale");
  const created = data(await g.request("isolation_ack", null)).challenge_id;
  g.onInterruption(true);
  assert.equal(w.find(ctx, created)!.status, "STALE");
});

test("reconnect keeps terminal states", async () => {
  const w = new World();
  const ctx = await w.start();
  const {cid} = await w.confirm(ctx, "isolation_ack");
  w.gate(ctx).onInterruption(true);
  assert.equal(w.find(ctx, cid)!.status, "AFFIRMED");
});

test("a new request supersedes the same kind", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const old = data(await g.request("isolation_ack", null)).challenge_id;
  w.speakQuestion(ctx);
  const fresh = data(await g.request("isolation_ack", null)).challenge_id;
  assert.equal(w.find(ctx, old)!.status, "SUPERSEDED");
  assert.equal(w.find(ctx, fresh)!.status, "CREATED");
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(old)).status, "stale");
});

test("a new reserve supersedes an affirmed reserve and persists it first", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  const g = w.gate(ctx);
  const fresh = await g.request("reserve_part", "6205-2RS");
  assert.equal(w.find(ctx, cid)!.status, "SUPERSEDED");
  assert.equal((await w.repo.getChallenge("s1", cid))!.status, "SUPERSEDED");
  assert.equal(g.challenges().findLast((c) => c.kind === "reserve_part")!.challenge_id, fresh.data.challenge_id);
  assert.equal((await w.open(ctx, cid)).code, "RESERVE_APPROVAL_MISSING");
});

test("a supersede write failure aborts the new request", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  w.repo.putChallenge = broken;
  const res = await w.gate(ctx).request("reserve_part", "6205-2RS");
  assert.equal(res.success, false);
  assert.equal(res.code, "INTERNAL_ERROR");
  assert.equal(w.gate(ctx).challenges().length, 2);
  assert.equal(w.find(ctx, cid)!.status, "AFFIRMED");
});

test("an affirmed isolation is not superseded", async () => {
  const w = new World();
  const ctx = await w.start();
  const {cid} = await w.confirm(ctx, "isolation_ack");
  await w.gate(ctx).request("isolation_ack", null);
  assert.equal(w.find(ctx, cid)!.status, "AFFIRMED");
});

test("request validation errors", async () => {
  const w = new World();
  const ctx = await w.start("s1", "DRV-07");
  const g = w.gate(ctx);
  assert.equal((await g.request("approve_everything", null)).code, "INVALID_ARGUMENT");
  assert.equal((await g.request("reserve_part", null)).code, "INVALID_ARGUMENT");
  const amb = await g.request("reserve_part", "6205");
  assert.equal(amb.code, "PART_AMBIGUOUS");
  assert.deepEqual(new Set(amb.data.candidates as string[]), new Set(["6205-2RS", "6205-ZZ"]));
  assert.equal((await g.request("reserve_part", "6299-2RS")).code, "PART_NOT_FOUND");
  assert.equal((await g.request("reserve_part", "6205 to RS")).code, "PART_NOT_FOUND");
  const inc = await g.request("reserve_part", "6206-2RS");
  assert.equal(inc.code, "PART_NOT_COMPATIBLE");
  assert.deepEqual(inc.data.listed_parts, ["6205-2RS"]);
});

test("request session and asset guards", async () => {
  const w = new World();
  const ctx = await w.start("s1", "DRV-07");
  const ghost = w.makeGate({session_id: "nope", asset_id: "DRV-07", demo: false}, w.cfg);
  assert.equal((await ghost.request("isolation_ack", null)).code, "SESSION_NOT_FOUND");
  const wrong = w.makeGate({session_id: "s1", asset_id: "DRV-03", demo: false}, w.cfg);
  assert.equal((await wrong.request("isolation_ack", null)).code, "ASSET_NOT_BOUND");
  await w.repo.updateSession("s1", {status: "ended"});
  assert.equal((await w.gate(ctx).request("isolation_ack", null)).code, "SESSION_NOT_FOUND");
});

test("request with an unknown asset", async () => {
  const w = new World();
  const ctx = await w.start("s1", "DRV-404");
  assert.equal((await w.gate(ctx).request("isolation_ack", null)).code, "ASSET_NOT_BOUND");
});

test("a repo failure on request is an internal error", async () => {
  const w = new World();
  const ctx = await w.start();
  w.repo.getSession = broken;
  const res = await w.gate(ctx).request("isolation_ack", null);
  assert.equal(res.success, false);
  assert.equal(res.code, "INTERNAL_ERROR");
});

test("resolve rejects a bad id", async () => {
  const w = new World();
  const ctx = await w.start();
  assert.equal((await w.gate(ctx).resolve("bad id; drop")).code, "INVALID_ARGUMENT");
  assert.equal((await w.gate(ctx).resolve(42)).code, "INVALID_ARGUMENT");
});

test("an unexpected resolve error is internal", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  w.speakQuestion(ctx);
  w.tx(ctx).waitSettled = broken;
  assert.equal((await g.resolve(cid)).code, "INTERNAL_ERROR");
});

test("an ack write failure fails closed", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  w.speakQuestion(ctx);
  w.tx(ctx).say("haan");
  w.repo.putIsolationAck = broken;
  const res = await g.resolve(cid);
  assert.equal(res.code, "DB_ERROR");
  assert.equal(w.find(ctx, cid)!.status, "UNCLEAR");
});

test("a permit read failure degrades the resolve payload", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  w.speakQuestion(ctx);
  w.tx(ctx).say("haan");
  w.permits.getActive = broken;
  const res = await g.resolve(cid);
  assert.equal(res.success, true);
  assert.equal(data(res).status, "affirmed");
  assert.equal((data(res).permit as {active: boolean}).active, false);
});

test("a challenge write-behind failure is logged only", async () => {
  const w = new World();
  const ctx = await w.start();
  w.repo.putChallenge = broken;
  const g = w.gate(ctx);
  const res = await g.request("isolation_ack", null);
  assert.equal(res.success, true);
  w.speakQuestion(ctx);
  await tick();
  assert.equal(w.find(ctx, data(res).challenge_id)!.status, "ARMED");
});

test("a missing marker falls back to the current mark", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  w.speakQuestion(ctx);
  w.find(ctx, cid)!.marker = null;
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(cid)).status, "no_reply");
});

test("a status change while waiting for the reply is reported", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  w.speakQuestion(ctx);
  w.tx(ctx).waitSettled = async () => { g.onInterruption(true); };
  assert.equal(data(await g.resolve(cid)).status, "stale");
});

test("markConsumed only moves an affirmed challenge", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  g.markConsumed("missing", "WO-1");
  const cid = data(await g.request("isolation_ack", null)).challenge_id as string;
  g.markConsumed(cid, "WO-1");
  assert.equal(w.find(ctx, cid)!.status, "CREATED");
  const rid = await w.readyToReserve(ctx);
  g.markConsumed(rid, "WO-2026-00001");
  const c = w.find(ctx, rid)!;
  assert.equal(c.status, "CONSUMED");
  assert.equal(c.work_order_no, "WO-2026-00001");
  assert.equal(data(await g.resolve(rid)).status, "affirmed");
});

test("challenges lists every challenge", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  assert.equal(g.challenges().length, 0);
  await g.request("isolation_ack", null);
  assert.equal(g.challenges().length, 1);
});

test("output activity without text keeps the text empty", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const cid = data(await g.request("isolation_ack", null)).challenge_id;
  g.onOutputActivity();
  const c = w.find(ctx, cid)!;
  assert.equal(c.output_seen, true);
  assert.equal(c.output_text, "");
});

async function questionWorld() {
  const w = new World({GATE_REQUIRE_QUESTION_CHECK: "true"});
  const ctx = await w.start();
  return {w, ctx, g: w.gate(ctx)};
}

test("the question check passes when the question was spoken", async () => {
  const {w, ctx, g} = await questionWorld();
  const req = await g.request("isolation_ack", null);
  w.speakQuestion(ctx, String(req.data.say_hint));
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(req.data.challenge_id)).status, "affirmed");
});

test("the question check accepts the asset digits and part digits", async () => {
  const {w, ctx, g} = await questionWorld();
  await w.confirm(ctx, "isolation_ack");
  await w.issuePermit(ctx);
  const req = await g.request("reserve_part", "6205-2RS");
  w.speakQuestion(ctx, "DRV-07 ke liye 6205 bearing reserve karun?");
  assert.equal(w.find(ctx, req.data.challenge_id)!.status, "ARMED");
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(req.data.challenge_id)).status, "affirmed");
});

test("the question check fails on a wrong question", async () => {
  const {w, ctx, g} = await questionWorld();
  const req = await g.request("isolation_ack", null);
  w.speakQuestion(ctx, "aap kaise hain?");
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(req.data.challenge_id)).status, "question_not_verified");
  assert.equal(w.find(ctx, req.data.challenge_id)!.status, "CREATED");
  assert.ok(w.eventTypes("s1").includes("gate.question_not_verified"));
});

test("the question check fails when the part is missing", async () => {
  const {w, ctx, g} = await questionWorld();
  await w.confirm(ctx, "isolation_ack");
  await w.issuePermit(ctx);
  const req = await g.request("reserve_part", "6205-2RS");
  w.speakQuestion(ctx, "D R V zero seven ke liye 6305 reserve karun?");
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(req.data.challenge_id)).status, "question_not_verified");
});

test("the question check accepts an asset without digits", async () => {
  const original = kb.asset.bind(kb);
  const pump = {...kb.asset("DRV-07")!, asset_id: "PUMP"};
  const patched = Object.create(kb) as typeof kb;
  patched.asset = (id: string) => id === "PUMP" ? pump : original(id);
  const world = new World({GATE_REQUIRE_QUESTION_CHECK: "true"}, patched);
  const ctx = await world.start("s1", "PUMP");
  const req = await world.gate(ctx).request("isolation_ack", null);
  world.speakQuestion(ctx, "Lock-out kar diya? Haan ya nahi.");
  assert.equal(world.find(ctx, req.data.challenge_id)!.status, "ARMED");
});

test("permit-only policy skips the ack prerequisite", async () => {
  const w = new World({ISOLATION_POLICY: "permit"});
  const ctx = await w.start();
  assert.deepEqual((await w.gate(ctx).request("reserve_part", "6205-2RS")).data.missing, ["permit"]);
});

test("spoken-only policy skips the permit prerequisite", async () => {
  const w = new World({ISOLATION_POLICY: "spoken"});
  const ctx = await w.start();
  await w.confirm(ctx, "isolation_ack");
  assert.equal((await w.gate(ctx).request("reserve_part", "6205-2RS")).success, true);
});

test("safeId accepts safe ids and rejects the rest", () => {
  assert.equal(safeId("DRV-07"), true);
  assert.equal(safeId("a:b_c.d"), true);
  assert.equal(safeId("DRV 07"), false);
  assert.equal(safeId(""), false);
  assert.equal(safeId("x".repeat(65)), false);
  assert.equal(safeId(7), false);
});

function challenge(kind: "isolation_ack" | "reserve_part", status: Challenge["status"], extra: Partial<Challenge> = {}) {
  const now = new Date("2026-12-01T12:00:00Z");
  return Challenge.parse({challenge_id: "c", session_id: "s1", asset_id: "DRV-07", kind, status,
    created_at: now, expires_at: now, ...extra});
}

test("gateState summarises ack, permit and reserve chips", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const later = new Date(+now + 6 * 60_000);
  const active = Permit.parse({asset_id: "DRV-07", status: "ACTIVE", permit_no: "PTW-1", loto_key_no: "LK",
    issued_by: "R", expires_at: new Date(+now + 5 * 60_000), scope: "s1"});
  const bare = Permit.parse({asset_id: "DRV-07", status: "ACTIVE"});

  assert.deepEqual(gateState([], undefined, now), {ack: {status: "none"}, permit: {status: "NONE"}, reserve: {status: "none"}});
  assert.equal(gateState([challenge("isolation_ack", "CREATED")], undefined, now).ack.status, "pending");
  assert.equal(gateState([challenge("isolation_ack", "NEGATED")], undefined, now).ack.status, "none");

  const armed = new Date("2026-12-01T12:00:05Z");
  const ack = gateState([challenge("isolation_ack", "AFFIRMED", {reply_text: "haan", armed_at: armed}),
    challenge("isolation_ack", "ARMED")], active, now).ack;
  assert.deepEqual(ack, {status: "affirmed", reply_text: "haan", at: armed.toISOString()});
  assert.equal((gateState([challenge("isolation_ack", "CONSUMED", {reply_text: "ji"})], undefined, now).ack as {at: string}).at,
    now.toISOString());

  assert.equal(gateState([challenge("reserve_part", "ARMED", {part_code: "6205-2RS"})], undefined, now).reserve.status, "pending");
  assert.deepEqual(gateState([challenge("reserve_part", "AFFIRMED", {part_code: "6205-2RS"})], undefined, now).reserve,
    {status: "affirmed", part_code: "6205-2RS"});
  assert.deepEqual(gateState([challenge("reserve_part", "CONSUMED", {part_code: "6205-2RS", work_order_no: "WO-1"})], undefined, now).reserve,
    {status: "consumed", part_code: "6205-2RS", wo_no: "WO-1"});
  assert.equal(gateState([challenge("reserve_part", "STALE")], undefined, now).reserve.status, "none");

  assert.equal(gateState([], active, now).permit.status, "ACTIVE");
  assert.equal(gateState([], active, later).permit.status, "EXPIRED");
  assert.equal(gateState([], bare, now).permit.expires_at, null);
});

test("permitPayload reports only active permits", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const p = Permit.parse({asset_id: "DRV-07", status: "ACTIVE", permit_no: "PTW-1", loto_key_no: "LK",
    issued_by: "R", expires_at: new Date(+now + 5 * 60_000)});
  assert.deepEqual(permitPayload(undefined, now), {active: false});
  assert.equal((permitPayload(p, now) as {permit_no: string}).permit_no, "PTW-1");
  assert.deepEqual(permitPayload(p, new Date(+now + 6 * 60_000)), {active: false});
  assert.equal((permitPayload(Permit.parse({asset_id: "DRV-07", status: "ACTIVE"}), now) as {expires_at: null}).expires_at, null);
});

test("GT-16 a filler turn does not arm; the question in a later turn does", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const req = await g.request("isolation_ack", null);
  w.speakQuestion(ctx, "Ek second.");
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(req.data.challenge_id)).status, "question_not_verified");
  assert.deepEqual((await w.repo.getSession("s1"))!.isolation, {});
  w.speakQuestion(ctx, String(req.data.say_hint));
  assert.equal(data(await g.resolve(req.data.challenge_id)).status, "no_reply"); // the earlier haan does not count
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(req.data.challenge_id)).status, "affirmed");
});

test("GT-17 a different model turn expires an armed question", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const req = await g.request("isolation_ack", null);
  w.speakQuestion(ctx);
  g.onOutputActivity("Chai loge?");
  g.onTurnComplete();
  w.tx(ctx).say("haan");
  assert.equal(data(await g.resolve(req.data.challenge_id)).status, "stale");
});

test("GT-18 a turn that ends while the answer is being read does not expire it", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const req = await g.request("isolation_ack", null);
  w.speakQuestion(ctx);
  w.tx(ctx).say("haan");
  w.tx(ctx).waitSettled = async () => { g.onOutputActivity("Ek second."); g.onTurnComplete(); };
  assert.equal(data(await g.resolve(req.data.challenge_id)).status, "affirmed");
});

test("GT-19 a later no withdraws the lock-out acknowledgement", async () => {
  const w = new World();
  const ctx = await w.start();
  await w.confirm(ctx, "isolation_ack");
  await w.issuePermit(ctx);
  assert.equal((await w.confirm(ctx, "isolation_ack", "nahi")).status, "negated");
  assert.deepEqual((await w.repo.getSession("s1"))!.isolation, {});
  assert.equal(gateState(w.gate(ctx).challenges(), undefined, w.clock.now()).ack.status, "none");
  assert.equal((await w.gate(ctx).request("reserve_part", "6205-2RS")).code, "PREREQUISITE_MISSING");
  assert.ok(w.eventTypes("s1").includes("isolation.ack_withdrawn"));
});

test("GT-20 an approval that cannot be audited does not happen", async () => {
  for (const kind of ["isolation_ack", "reserve_part"] as const) {
    const w = new World();
    const ctx = await w.start();
    if (kind === "reserve_part") { await w.confirm(ctx, "isolation_ack"); await w.issuePermit(ctx); }
    const g = w.gate(ctx);
    const req = await g.request(kind, "6205-2RS");
    w.speakQuestion(ctx);
    w.tx(ctx).say("haan");
    w.repo.appendEvents = broken;
    assert.equal((await g.resolve(req.data.challenge_id)).code, "DB_ERROR");
    assert.equal(w.find(ctx, req.data.challenge_id)!.status, "UNCLEAR");
    assert.equal((await w.repo.getChallenge("s1", String(req.data.challenge_id)))!.status, "UNCLEAR");
  }
});

test("GT-21 a restored gate reads the stored challenges", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  const elsewhere = w.makeGate(ctx, w.cfg);
  await elsewhere.restore();
  assert.equal(elsewhere.challenges().length, 2);
  assert.equal(elsewhere.challenges().find((c) => c.challenge_id === cid)!.status, "AFFIRMED");
});

test("the acknowledgement stands when only its follow-up event cannot be written", async () => {
  const w = new World();
  const ctx = await w.start();
  const g = w.gate(ctx);
  const req = await g.request("isolation_ack", null);
  w.speakQuestion(ctx);
  w.tx(ctx).say("haan");
  const append = w.repo.appendEvents.bind(w.repo);
  w.repo.appendEvents = async (session, events) => {
    if (events.some((event) => event.type === "isolation.ack_recorded")) throw new Error("store down");
    return append(session, events);
  };
  assert.equal(data(await g.resolve(req.data.challenge_id)).status, "affirmed");
  assert.ok((await w.repo.getSession("s1"))!.isolation["DRV-07"]);
});
