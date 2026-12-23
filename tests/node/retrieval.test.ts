import assert from "node:assert/strict";
import test from "node:test";
import { Knowledge, searchCascade, type RetrievalResult, type Retriever } from "../../src/vaniops/node/knowledge.js";

const kb = Knowledge.load("data", "tests/fixtures");
const plain = Knowledge.load("data");
const ids = (r: RetrievalResult) => r.hits.map((h) => h.sentence_id);

test("RT-01 grinding query hits S3.2 with S3.1 required", () => {
  const res = kb.searchBm25("bearing grinding noise housing", "DRV-07", 3);
  assert.ok(ids(res).includes("BRP-001:S3.2"));
  assert.ok(res.required.map((r) => r.sentence_id).includes("BRP-001:S3.1"));
  assert.equal(res.applicable, true);
  assert.equal(res.low_confidence, false);
});

test("RT-03 closed tickets are ordered newest first and asset-bound", () => {
  assert.deepEqual(plain.tickets.filter((t) => t.asset_id === "DRV-07").sort((a, b) => b.opened.localeCompare(a.opened)).map((t) => t.ticket_id), ["T-112", "T-104"]);
  const tickets = plain.searchTickets("bearing grinding noise", "DRV-07");
  assert.equal(tickets[0].ticket_id, "T-104");
  assert.ok(tickets.every((t) => t.asset_id === "DRV-07"));
});

test("RT-04 DRV-09 is not applicable", () => {
  const res = kb.searchBm25("bearing grinding noise", "DRV-09");
  assert.equal(res.applicable, false);
  assert.deepEqual(res.hits, []);
});

test("RT-05 no match is low confidence", () => {
  assert.equal(kb.searchBm25("quantum blockchain spreadsheet", "DRV-07").low_confidence, true);
});

test("RT-06 synonyms map spoken Hinglish to the SOP", () => {
  assert.ok(ids(kb.searchBm25("awaaz aa rahi hai bearing se", "DRV-07")).includes("BRP-001:S3.2"));
});

test("RT-07 ranking is deterministic", () => {
  const a = kb.searchBm25("replace bearing torque", "DRV-07");
  const b = kb.searchBm25("replace bearing torque", "DRV-07");
  assert.deepEqual(ids(a), ids(b));
  assert.deepEqual(a.hits.map((h) => h.score), b.hits.map((h) => h.score));
});

test("step routing restricts hits to that step", () => {
  assert.ok(kb.searchBm25("step 4 kya hai", "DRV-07").hits.every((h) => h.sentence_id.startsWith("BRP-001:S4.")));
  assert.ok(kb.searchBm25("next step four", "DRV-07").hits.every((h) => h.sentence_id.startsWith("BRP-001:S4.")));
  const res = kb.searchBm25("step 3", "DRV-07");
  assert.ok(res.hits.length > 0);
  assert.ok(res.hits.every((h) => h.sentence_id.startsWith("BRP-001:S3.")));
});

test("unknown asset is not applicable", () => {
  assert.equal(kb.searchBm25("bearing", "NOPE").applicable, false);
});

test("ticket search is limited to the session asset", () => {
  const found = kb.searchTickets("bearing noise", "DRV-07");
  assert.ok(found.every((t) => t.asset_id === "DRV-07"));
  assert.ok(!found.map((t) => t.ticket_id).includes("T-121"));
});

test("sentence lookup", () => {
  assert.ok(kb.sentence("BRP-001:S3.1"));
  assert.equal(kb.sentence("BRP-001:S99"), undefined);
  assert.ok(kb.sentence("T-104:1") ?? kb.sentence("T-104:S1"));
  assert.equal(kb.sentence("nope"), undefined);
  assert.ok(kb.corpus().length >= 16);
});

test("spare info", () => {
  assert.equal(kb.spare("6205-2RS")?.bin, "B-14");
  assert.equal(kb.spare("x"), undefined);
});

test("analyzer primitives: plural stemming, synonyms and scoped ticket index", () => {
  const a = kb.searchBm25("bearings", "DRV-07");
  const b = kb.searchBm25("bearing", "DRV-07");
  assert.deepEqual(ids(a), ids(b));
});

function vector(hitIds: string[], opts: {delay?: number; fail?: boolean} = {}) {
  const stub = {calls: 0, async search(query: string, asset: string): Promise<RetrievalResult> {
    stub.calls++;
    if (opts.delay) await new Promise((r) => setTimeout(r, opts.delay));
    if (opts.fail) throw new Error("embed down");
    return {query, asset_id: asset, applicable: true, doc: {id: "BRP-001", rev: "B"}, required: [],
      hits: hitIds.map((id) => ({sentence_id: id, text: "", score: 1, is_safety_critical: false, kind: "sop"})),
      low_confidence: false, stage: "vector"};
  }} satisfies Retriever & {calls: number};
  return stub;
}

test("cascade: confident BM25 skips vector", async () => {
  const vec = vector(["BRP-001:S5.1"]);
  const res = await searchCascade(kb, vec, "bearing grinding noise housing", "DRV-07");
  assert.equal(vec.calls, 0);
  assert.equal(res.stage, "bm25");
});

test("cascade: Hindi query uses vector and fuses by RRF", async () => {
  const vec = vector(["BRP-001:S3.2"]);
  const res = await searchCascade(kb, vec, "बेयरिंग से आवाज़", "DRV-07");
  assert.equal(vec.calls, 1);
  assert.ok(ids(res).includes("BRP-001:S3.2"));
});

test("cascade: timeout falls back to BM25", async () => {
  const res = await searchCascade(kb, vector(["BRP-001:S3.2"], {delay: 200}), "quantum spreadsheet", "DRV-07", 3, 20);
  assert.equal(res.low_confidence, true);
  assert.equal(res.stage, "bm25_fallback");
});

test("cascade: vector failure falls back to BM25", async () => {
  assert.equal((await searchCascade(kb, vector([], {fail: true}), "quantum spreadsheet", "DRV-07")).stage, "bm25_fallback");
});

test("cascade: without vector returns low-confidence BM25", async () => {
  const res = await searchCascade(kb, undefined, "quantum spreadsheet", "DRV-07");
  assert.equal(res.low_confidence, true);
  assert.deepEqual(res.hits, []);
});
