import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { FieldValue, Firestore } from "@google-cloud/firestore";
import { settings } from "../../src/vaniops/node/config.js";
import { Knowledge, searchCascade } from "../../src/vaniops/node/knowledge.js";
import { Challenge, SessionRecord, type ReserveRequest } from "../../src/vaniops/node/models.js";
import { FirestoreRepository, FirestorePermits } from "../../src/vaniops/node/repository.js";
import { defineRepoContract } from "./repo-cases.js";
import { dimensions, FirestoreVectorRetriever } from "../../src/vaniops/node/vector.js";

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
if (!emulator || !/^(127\.0\.0\.1|localhost|\[::1\]):[0-9]+$/.test(emulator)) {
  throw new Error("Firestore contracts require a loopback FIRESTORE_EMULATOR_HOST");
}

const kb = Knowledge.load("data");
const now = new Date("2026-11-27T04:01:02Z");
function request(values: Partial<ReserveRequest> = {}): ReserveRequest {
  return {key: "key", session_id: "s1", asset_id: "DRV-07", part_code: "6205-2RS",
    fault_summary_en: "Grinding noise", evidence: [], demo: true, now, ledger_seq: 1, order_seq: 2, ...values};
}
async function fixture(t: TestContext) {
  const db = new Firestore({projectId: `demo-vaniops-${randomUUID().slice(0, 10)}`.replace(/-$/, "")});
  t.after(() => db.terminate());
  const repo = new FirestoreRepository(db, 5000);
  const permits = new FirestorePermits(db, undefined, 5000);
  await repo.resetDemo(kb.spares);
  return {repo, permits, db};
}

defineRepoContract("firestore", kb.spares, async (t) => (await fixture(t)).repo);

test("Firestore conflicts roll back ledger, order, counter, and audit together", async (t) => {
  const {repo} = await fixture(t);
  await repo.appendEvents("s1", [{session_id: "s1", seq: 2, ts: now, type: "fixture", data: {}}]);
  await assert.rejects(repo.reserve(request()));
  assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 0);
  assert.equal(await repo.getWorkOrder("WO-2026-00001"), undefined);
  assert.deepEqual((await repo.listEvents("s1")).map((row) => row.type), ["fixture"]);
  const committed = await repo.reserve(request({ledger_seq: 3, order_seq: 4}));
  assert.equal(committed.work_order_no, "WO-2026-00001");
});

test("Firestore has one idempotent commit and only one winner for the final unit", async (t) => {
  const {repo} = await fixture(t);
  const repeats = await Promise.all(Array.from({length: 6}, () => repo.reserve(request())));
  assert.equal(repeats.filter((row) => row.status === "created").length, 1);
  assert.deepEqual(new Set(repeats.map((row) => row.work_order_no)), new Set(["WO-2026-00001"]));
  const contenders = await Promise.all([repo.reserve(request({key: "winner-a", session_id: "s2"})),
    repo.reserve(request({key: "winner-b", session_id: "s3"}))]);
  assert.deepEqual(new Set(contenders.map((row) => row.status)), new Set(["created", "out_of_stock"]));
  assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 2);
  assert.equal(await repo.releaseReservations("s1"), 1);
  assert.equal(await repo.releaseReservations("s1"), 0);
  assert.equal((await repo.getWorkOrder("WO-2026-00001"))?.status, "VOIDED");
  await repo.resetDemo(kb.spares);
  assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 0);
});

test("Firestore stores scoped permits, dates, flags and atomic usage", async (t) => {
  const {repo, permits} = await fixture(t);
  const record = SessionRecord.parse({session_id: "s1", asset_id: "DRV-07", started_at: now, last_seen_at: now});
  await repo.saveSession(record);
  await repo.putIsolationAck("s1", {asset_id: "DRV-07", challenge_id: "ch", reply_text: "haan", confirmed_at: now});
  assert.deepEqual((await repo.getSession("s1"))?.isolation["DRV-07"].confirmed_at, now);
  const permit = await permits.issue("DRV-07", "Sam", "K-42", 60_000, "s1");
  assert.equal(await permits.getActive("DRV-07", "s2", new Date()), undefined);
  assert.deepEqual(await permits.getActive("DRV-07", "s1", new Date()), permit);
  assert.equal(await permits.getActive("DRV-07", "s1", new Date(Date.now() + 120_000)), undefined);
  assert.equal(await permits.revokeAll(), 1);
  assert.equal((await permits.get("DRV-07", "s1", new Date()))?.status, "REVOKED");
  await repo.raiseFlag({flag_id: "warning", session_id: "s1", reason: "Fictional",
    status: "open", severity: "warning", created_at: now});
  assert.equal((await repo.ackFlag("warning"))?.status, "acked");
  await Promise.all(Array.from({length: 5}, () => repo.addUsage("2026-11-27", 1, 0.1, 1)));
  assert.deepEqual(await repo.usage("2026-11-27"), {date: "2026-11-27", audio_minutes: 5, spend_usd: 0.5, sessions_started: 5});
});

test("Firestore vector fallback uses authored procedure and keeps required safety sentences", async (t) => {
  const {db} = await fixture(t);
  const cfg = settings({LIVE_BACKEND: "fake", ENV: "test"}, "tests/node/nonexistent.env");
  const values = (first: number, second: number) => [first, second, ...Array<number>(dimensions - 2).fill(0)];
  const index = db.collection("kb_sentences");
  for (const [id, point] of [
    ["T-104:S2", values(1, 0)], ["BRP-001:S3.2", values(0.99, 0.01)], ["BRP-001:S3.1", values(0.97, 0.03)],
  ] as const) {
    await index.doc(id).set({embedding: FieldValue.vector(point)});
  }
  const model = {models: {embedContent: async () => ({embeddings: [{values: values(1, 0)}]})}};
  const result = await searchCascade(kb, new FirestoreVectorRetriever(db, cfg, kb, () => model), "बेयरिंग", "DRV-07", 3, 5000);
  assert.equal(result.stage, "cascade");
  assert.ok(result.hits.some(({sentence_id}) => sentence_id === "BRP-001:S3.2"));
  assert.ok(result.required.some(({sentence_id}) => sentence_id === "BRP-001:S3.1"));
  assert.ok(result.hits.every(({sentence_id}) => !sentence_id.startsWith("T-")));
});

test("Firestore stale-session query is bounded, skips damaged documents, and every session carries an expiry", async (t) => {
  const {repo, db} = await fixture(t);
  const old = new Date("2026-12-01T00:00:00Z");
  const session = (id: string) => SessionRecord.parse({session_id: id, asset_id: "DRV-07", started_at: old, last_seen_at: old, demo: true});
  for (let i = 0; i < 105; i++) await repo.saveSession(session(`stale-${String(i).padStart(3, "0")}`));
  await db.collection("sessions").doc("broken").set({demo: true, status: "live", last_seen_at: old}); // missing required fields
  const stale = await repo.listStaleDemoSessions(new Date("2026-12-02T00:00:00Z"));
  assert.ok(stale.length >= 99 && stale.length <= 100, `returned ${stale.length}`); // one batch, never the whole history
  assert.ok(!stale.some((row) => row.session_id === "broken"));

  const expiry = async (path: string[]) => (await db.doc(path.join("/")).get()).get("expire_at") as {toDate(): Date} | undefined;
  assert.equal((await expiry(["sessions", "stale-000"]))?.toDate().toISOString(), "2026-12-31T00:00:00.000Z");
  const ended = new Date("2026-12-10T08:00:00Z");
  await repo.updateSession("stale-000", {status: "ended", ended_at: ended});
  assert.equal((await expiry(["sessions", "stale-000"]))?.toDate().toISOString(), "2027-01-09T08:00:00.000Z"); // 30 days after the end
  await repo.updateSession("stale-001", {status: "live", last_seen_at: new Date("2026-12-12T00:00:00Z")});
  assert.equal((await expiry(["sessions", "stale-001"]))?.toDate().toISOString(), "2027-01-11T00:00:00.000Z"); // a heartbeat extends it
  await repo.updateSession("stale-002", {stage: "PERMIT"});
  assert.equal((await expiry(["sessions", "stale-002"]))?.toDate().toISOString(), "2026-12-31T00:00:00.000Z"); // other updates leave it alone

  await repo.putChallenge(Challenge.parse({challenge_id: "c1", session_id: "stale-003", asset_id: "DRV-07", kind: "isolation_ack",
    created_at: old, expires_at: old}));
  assert.equal((await expiry(["sessions", "stale-003", "challenges", "c1"]))?.toDate().toISOString(), "2026-12-31T00:00:00.000Z");
  assert.equal((await repo.getChallenge("stale-003", "c1"))?.challenge_id, "c1"); // the extra field does not break reading it back
});

test("Firestore refuses a reservation whose permit is not active at commit time", async (t) => {
  const {repo, permits} = await fixture(t);
  const scopes = {permit_scopes: ["s1", "plant"], now: new Date()};
  assert.equal((await repo.reserve(request(scopes))).status, "permit_inactive");
  await permits.issue("DRV-07", "Sam", "K", 60_000, "s1");
  await permits.revoke("DRV-07", "Sam", "s1");
  assert.equal((await repo.reserve(request(scopes))).status, "permit_inactive");
  assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 0);
  await permits.issue("DRV-07", "Sam", "K", 60_000);
  assert.equal((await repo.reserve(request({...scopes, now: new Date()}))).status, "created");
});

test("the security rules refuse a browser that goes to the database directly", async () => {
  const base = `http://${emulator}/v1/projects/demo-vaniops/databases/(default)/documents`;
  assert.equal((await fetch(`${base}/spares`)).status, 403);
  assert.equal((await fetch(`${base}/flags?documentId=x`, {method: "POST", body: JSON.stringify({fields: {}})})).status, 403);
});
