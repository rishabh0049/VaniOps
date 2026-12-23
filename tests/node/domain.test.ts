import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse as yaml } from "yaml";
import { classifyReply } from "../../src/vaniops/node/confirmation.js";
import { Audit } from "../../src/vaniops/node/audit.js";
import { settings } from "../../src/vaniops/node/config.js";
import { ConfirmationGate } from "../../src/vaniops/node/gate.js";
import { Evidence, GroundingMonitor, entities } from "../../src/vaniops/node/grounding.js";
import { Knowledge, searchCascade } from "../../src/vaniops/node/knowledge.js";
import { SessionRecord } from "../../src/vaniops/node/models.js";
import { normalizePart, resolvePart } from "../../src/vaniops/node/part-codes.js";
import { MemoryPermits, MemoryRepository } from "../../src/vaniops/node/repository.js";
import { Transcripts } from "../../src/vaniops/node/transcripts.js";
import { WorkOrders } from "../../src/vaniops/node/work-orders.js";

const kb = Knowledge.load("data", "tests/fixtures");
function fixture<T>(file: string) { return yaml(readFileSync(`tests/fixtures/${file}.yaml`, "utf8")) as T; }
for (const {text, expected} of fixture<Array<{text: string; expected: string}>>("confirmation_cases")) {
  test(`classifier reproduces the authored case ${JSON.stringify(text)}`, () => assert.equal(classifyReply(text), expected));
}
for (const {raw, kind, canonical, candidates} of fixture<Array<{raw: string; kind: string; canonical?: string; candidates?: string[]}>>("part_code_cases")) {
  test(`part normalization reproduces the authored case ${raw}`, () => {
    if (kind === "NULL") { assert.equal(normalizePart(raw), null); return; }
    const result = resolvePart(raw, kb.catalog, kb.asset("DRV-07"));
    assert.equal(result.kind, kind);
    assert.equal(result.canonical, canonical ?? null);
    if (candidates) assert.deepEqual(result.candidates, candidates);
  });
}

test("retrieval binds the asset and includes required isolation before bearing replacement", async () => {
  const result = kb.searchBm25("Repeat step four", "DRV-07");
  assert.equal(result.applicable, true);
  assert.equal(result.hits[0].sentence_id, "BRP-001:S4.1");
  assert.ok(result.required.some((row) => row.sentence_id === "BRP-001:S3.1"));
  assert.ok(kb.assetIds().some((id) => !kb.applicable(id)));
  assert.equal(kb.searchBm25("lockout", kb.assetIds().find((id) => !kb.applicable(id))!).applicable, false);
  const fallback = await searchCascade(kb, {search: async () => { throw new Error("simulated outage"); }},
    "बेयरिंग", "DRV-07");
  assert.equal(fallback.stage, "bm25_fallback");
  assert.equal(fallback.low_confidence, true);
});

test("grounding recognizes spoken digits, limits receipts to evidence, and checks committed orders", () => {
  assert.deepEqual(entities("step teen ticket one oh four; six two zero five two R S bin one four"), [
    {kind: "step", value: "3"}, {kind: "part_code", value: "6205-2RS"}, {kind: "bin", value: "B-14"},
  ]);
  const evidence = new Evidence();
  evidence.addSentence("BRP-001:S3.1", "Complete isolation first");
  evidence.add("bin", "B-14", "spares:6205-2RS");
  const monitor = new GroundingMonitor(evidence, new Set(["WO-2026-00001"]));
  assert.deepEqual(monitor.feed("Step three, bin B-14, WO-2026-00001, WO-2026-99999", "session:1")
    .map(({status, source_id}) => [status, source_id]), [
    ["verified", "BRP-001:S3.1"], ["verified", "spares:6205-2RS"], ["verified", "work_orders:WO-2026-00001"], ["violation", null],
  ]);
  monitor.reset();
  assert.deepEqual(monitor.feed("Bin B-14", "session:2"), []);
});

async function gateFixture() {
  const repo = new MemoryRepository(kb.spares);
  const permits = new MemoryPermits();
  const cfg = settings({ENV: "test", LIVE_BACKEND: "fake", REPLY_QUIET_MS: "5", REPLY_WAIT_MAX_MS: "20"},
    "tests/node/nonexistent.env");
  const now = new Date();
  const ctx = {session_id: "session-a", asset_id: "DRV-07", demo: true};
  await repo.saveSession(SessionRecord.parse({...ctx, started_at: now, last_seen_at: now}));
  const audit = new Audit(repo, cfg.audit_queue_max);
  const transcripts = new Transcripts();
  const gate = new ConfirmationGate(repo, permits, transcripts, kb, audit, cfg, ctx);
  const work = new WorkOrders(repo, permits, kb, audit, cfg);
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
  return {repo, permits, ctx, gate, transcripts, work, affirm};
}

test("a prior yes and a barge-in cannot arm a fresh challenge", async () => {
  const {gate, transcripts} = await gateFixture();
  transcripts.add("haan", true);
  const challenge = await gate.request("isolation_ack", null);
  const id = challenge.data.challenge_id;
  assert.equal((await gate.resolve(id)).data.status, "not_armed");
  gate.onOutputActivity(String(challenge.data.say_hint));
  gate.onTurnComplete();
  assert.equal((await gate.resolve(id)).data.status, "no_reply");
  const fresh = await gate.request("isolation_ack", null);
  gate.onOutputActivity("question");
  gate.onInterruption();
  gate.onTurnComplete();
  transcripts.add("haan", true);
  assert.equal((await gate.resolve(fresh.data.challenge_id)).data.status, "stale");
});

test("a permit revocation and a different requested part each block a write", async () => {
  const {gate, permits, repo, ctx, work, affirm} = await gateFixture();
  assert.equal((await gate.request("reserve_part", "6205-2RS")).code, "PREREQUISITE_MISSING");
  await affirm("isolation_ack");
  await permits.issue(ctx.asset_id, "Sam", "K-42", 60_000, ctx.session_id);
  const id = await affirm("reserve_part", "6205-2RS");
  assert.equal((await work.open(ctx, id, "6206-2RS", "Grinding")).code, "CHALLENGE_MISMATCH");
  await permits.revoke(ctx.asset_id, "Sam", ctx.session_id);
  assert.equal((await work.open(ctx, id, "6205-2RS", "Grinding")).code, "PERMIT_NOT_ACTIVE");
  assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 0);
});

test("twenty concurrent guarded calls reserve one unit and replay the same ID", async () => {
  const {permits, ctx, repo, work, affirm} = await gateFixture();
  await affirm("isolation_ack");
  await permits.issue(ctx.asset_id, "Sam", "K-42", 60_000, ctx.session_id);
  const id = await affirm("reserve_part", "6205-2RS");
  const outcomes = await Promise.all(Array.from({length: 20}, () => work.open(ctx, id, "6205-2RS", "Grinding noise")));
  assert.equal(outcomes.filter((result) => result.data.status === "created").length, 1);
  assert.equal(outcomes.filter((result) => result.data.status === "already_exists").length, 19);
  assert.equal(new Set(outcomes.map((result) => result.data.work_order_no)).size, 1);
  assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 1);
});
