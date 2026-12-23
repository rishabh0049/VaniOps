import assert from "node:assert/strict";
import test from "node:test";
import { Audit } from "../../src/vaniops/node/audit.js";
import { settings } from "../../src/vaniops/node/config.js";
import { Knowledge } from "../../src/vaniops/node/knowledge.js";
import { SessionRecord } from "../../src/vaniops/node/models.js";
import { MemoryPermits, MemoryRepository, type Repository } from "../../src/vaniops/node/repository.js";
import { Runtime, tools } from "../../src/vaniops/node/session-runtime.js";
import { WorkOrders } from "../../src/vaniops/node/work-orders.js";

const kb = Knowledge.load("data", "tests/fixtures");
const RESULT_KEYS = ["code", "data", "error", "hint", "success"];
const cfg = settings({ENV: "test", LIVE_BACKEND: "fake", REPLY_QUIET_MS: "5", REPLY_WAIT_MAX_MS: "20"}, "tests/node/nonexistent.env");

async function world(asset = "DRV-07", session = "s1", override: Partial<Record<keyof Repository, unknown>> = {}) {
  const base = new MemoryRepository(kb.spares);
  const repo = new Proxy(base, {get: (target, key: string) => key in override ? override[key as keyof Repository]
    : (target as never as Record<string, unknown>)[key] instanceof Function
      ? ((target as never as Record<string, (...a: unknown[]) => unknown>)[key]).bind(target) : (target as never as Record<string, unknown>)[key]}) as Repository;
  const permits = new MemoryPermits();
  const now = new Date();
  const ctx = {session_id: session, asset_id: asset, demo: true};
  await base.saveSession(SessionRecord.parse({...ctx, started_at: now, last_seen_at: now}));
  const audit = new Audit(repo, cfg.audit_queue_max);
  const orders = new WorkOrders(repo, permits, kb, audit, cfg);
  const rt = new Runtime(ctx, {cfg, kb, audit, repo, permits, orders});
  const call = (name: string, args: Record<string, unknown>) => rt.call(name, args, "call-1");
  return {rt, call, repo: base, permits, audit, ctx, types: () => audit.history.map((e) => e.type)};
}
const failing = () => { throw new Error("down"); };

test("RT-02 diagnose returns the composite result and records evidence", async () => {
  const {rt, call} = await world();
  const res = await call("diagnose", {query: "bearing grinding noise housing"});
  assert.deepEqual(Object.keys(res).sort(), RESULT_KEYS);
  assert.equal(res.success, true);
  const data = res.data as any;
  assert.equal(data.applicable, true);
  assert.deepEqual(data.doc, {id: "BRP-001", rev: "B"});
  assert.ok(data.hits.some((h: any) => h.sentence_id === "BRP-001:S3.2"));
  assert.ok(data.required.some((r: any) => r.sentence_id === "BRP-001:S3.1"));
  const tickets = data.tickets.map((t: any) => t.ticket_id);
  assert.equal(tickets[0], "T-104");
  assert.ok(!tickets.includes("T-121"));
  assert.ok(data.tickets[0].note.startsWith("Historical"));
  assert.equal(data.suggested_part.match.canonical, "6205-2RS");
  assert.equal(data.suggested_part.compatible_with_asset, true);
  assert.deepEqual(data.suggested_part.spare, {bin: "B-14", on_hand: 2, reserved: 0, available: 2});
  assert.ok(rt.evidence.sentenceIds.has("BRP-001:S3.1") && rt.evidence.sentenceIds.has("BRP-001:S3.2"));
  assert.ok(rt.evidence.source({kind: "ticket", value: "T-104"}));
  assert.ok(rt.evidence.source({kind: "bin", value: "B-14"}));
});

test("RT-04 diagnose on DRV-09 is not applicable", async () => {
  const {call} = await world("DRV-09", "s9");
  const res = await call("diagnose", {query: "bearing overheating"});
  assert.equal(res.success, true);
  assert.equal((res.data as any).applicable, false);
  assert.deepEqual((res.data as any).hits, []);
});

test("diagnose degrades when the stock read fails", async () => {
  const {call} = await world("DRV-07", "s1", {getSpare: failing});
  const res = await call("diagnose", {query: "bearing noise"});
  assert.equal(res.success, true);
  assert.ok((res.data as any).suggested_part.error);
});

test("search_procedure and check_spares", async () => {
  const {rt, call, repo} = await world();
  const res = await call("search_procedure", {query: "step 4", max_results: 2});
  assert.equal(res.success, true);
  assert.ok((res.data as any).hits.length <= 2);
  const exact = (await call("check_spares", {part_code: "six two zero five dash two R S"})).data as any;
  assert.equal(exact.match.kind, "EXACT");
  assert.equal(exact.spare.bin, "B-14");
  const amb = (await call("check_spares", {part_code: "6205"})).data as any;
  assert.equal(amb.match.kind, "AMBIGUOUS");
  assert.equal(amb.spare, null);
  assert.equal(((await call("check_spares", {part_code: "6206-2RS"})).data as any).compatible_with_asset, false);
  assert.equal((await call("check_spares", {part_code: ""})).code, "INVALID_ARGUMENT");
  assert.equal((await call("search_procedure", {query: ""})).code, "INVALID_ARGUMENT");
  assert.equal((await call("diagnose", {query: ""})).code, "INVALID_ARGUMENT");
  assert.ok(rt.evidence.source({kind: "part_code", value: "6205-ZZ"}));
  void repo;
  const broken = await world("DRV-07", "s1", {getSpare: failing});
  assert.equal((await broken.call("check_spares", {part_code: "6205-2RS"})).code, "DB_ERROR");
});

test("RT-08 cite_sources rejects non-evidence", async () => {
  const {rt, call, types} = await world();
  await call("diagnose", {query: "bearing grinding noise housing"});
  const res = await call("cite_sources", {sentence_ids: ["BRP-001:S3.1", "BRP-001:S9.9", "T-121:S1"]});
  assert.deepEqual((res.data as any).accepted, ["BRP-001:S3.1"]);
  assert.deepEqual((res.data as any).rejected, ["BRP-001:S9.9", "T-121:S1"]);
  assert.ok(types().includes("sources.cited"));
  assert.equal((await call("cite_sources", {sentence_ids: "x"})).code, "INVALID_ARGUMENT");
  rt.dossierIds.push("BRP-001:S9.1");
  assert.deepEqual(((await call("cite_sources", {sentence_ids: ["BRP-001:S9.1"]})).data as any).accepted, ["BRP-001:S9.1"]);
});

test("full flow through tools", async () => {
  const {rt, call, permits, ctx} = await world();
  const ask = async (name: string, args: Record<string, unknown>, reply: string) => {
    const req = await call("request_confirmation", args);
    rt.gate.onOutputActivity(String((req.data as any).say_hint));
    rt.gate.onTurnComplete();
    rt.transcripts.add(reply, true);
    return req;
  };
  await call("diagnose", {query: "bearing grinding noise housing"});
  const req = await ask("isolation", {kind: "isolation_ack"}, "haan lock laga diya");
  const res = await call("resolve_confirmation", {challenge_id: (req.data as any).challenge_id});
  assert.equal((res.data as any).status, "affirmed");
  assert.deepEqual((res.data as any).permit, {active: false});
  assert.deepEqual((await call("check_permit", {})).data, {active: false});
  await permits.issue(ctx.asset_id, "Sam", "K-42", 60_000, ctx.session_id);
  const permit = (await call("check_permit", {})).data as any;
  assert.equal(permit.active, true);
  assert.match(permit.permit_no, /^PTW-/);
  const req2 = await ask("reserve", {kind: "reserve_part", part_code: "6205-2RS"}, "haan");
  const cid = (req2.data as any).challenge_id;
  assert.equal(((await call("resolve_confirmation", {challenge_id: cid})).data as any).status, "affirmed");
  const wo = await call("open_work_order", {challenge_id: cid, part_code: "6205-2RS", fault_summary: "Grinding noise DE bearing"});
  assert.equal(wo.success, true);
  assert.equal((wo.data as any).status, "created");
  const no = (wo.data as any).work_order_no;
  assert.ok(rt.committed.has(no));
  assert.ok(rt.evidence.source({kind: "wo_no", value: no}));
  const again = await call("open_work_order", {challenge_id: cid, part_code: "6205-2RS", fault_summary: "Grinding noise DE bearing"});
  assert.equal((again.data as any).status, "already_exists");
  assert.equal((again.data as any).work_order_no, no);
  assert.equal((await call("open_work_order", {challenge_id: "bad id;", part_code: "6205-2RS", fault_summary: "x"})).code, "INVALID_ARGUMENT");
});

test("check_permit reports DB_ERROR on failure", async () => {
  const {call, permits} = await world();
  permits.getActive = async () => { throw new Error("down"); };
  assert.equal((await call("check_permit", {})).code, "DB_ERROR");
});

test("escalate_to_supervisor", async () => {
  const {call, repo} = await world();
  const res = await call("escalate_to_supervisor", {reason: "smoke from motor", severity: "emergency"});
  assert.equal(res.success, true);
  assert.ok((res.data as any).flag_id);
  assert.equal((await repo.listFlags()).length, 1);
  assert.equal((await call("escalate_to_supervisor", {reason: "", severity: "panic"})).code, "INVALID_ARGUMENT");
  const broken = await world("DRV-07", "s1", {raiseFlag: async () => { throw new Error("down"); }});
  const bad = await broken.call("escalate_to_supervisor", {reason: "smoke", severity: "emergency"});
  assert.equal(bad.code, "DB_ERROR");
  assert.match(bad.hint ?? "", /supervisor/);
});

test("TL-03 an inactive session fails safe", async () => {
  const {rt, call} = await world();
  rt.active = false;
  assert.equal((await call("check_permit", {})).code, "SESSION_NOT_FOUND");
});

test("TL-02 fuzzed args never raise and always return the result shape", async () => {
  const {call} = await world();
  const junk: unknown[] = [null, undefined, 1, -5, 3.3, [], {}, "", "x".repeat(500), "'; DROP", "\u0000",
    "~!@#$%^&*()_+{}|:<>?", Array(50).fill("a")];
  for (const value of junk) {
    for (const [name, args] of [
      ["diagnose", {query: value}], ["search_procedure", {query: value, max_results: 99}], ["check_spares", {part_code: value}],
      ["cite_sources", {sentence_ids: value}], ["request_confirmation", {kind: value, part_code: value}],
      ["resolve_confirmation", {challenge_id: value}], ["check_permit", {}],
      ["open_work_order", {challenge_id: value, part_code: value, fault_summary: value}],
      ["escalate_to_supervisor", {reason: value, severity: value}], ["no_such_tool", {}],
    ] as const) {
      const res = await call(name, args);
      assert.deepEqual(Object.keys(res).sort(), RESULT_KEYS, name);
    }
  }
});

test("tool activity listener errors and internal errors", async () => {
  const {rt, call} = await world();
  const seen: string[] = [];
  rt.activity = (phase, name) => { seen.push(`${phase}:${name}`); };
  await call("check_permit", {});
  assert.deepEqual(seen, ["start:check_permit", "end:check_permit"]);
  rt.gate.request = async () => { throw new Error("x"); };
  assert.equal((await call("request_confirmation", {kind: "isolation_ack"})).code, "INTERNAL_ERROR");
});

test("GT-13/PM-04 tool schemas have no forbidden args or privileged tools", () => {
  const forbidden = ["transcript", "confirmation", "confirmed", "session_id", "asset_id", "user_said", "qty", "quantity", "permit_no"];
  for (const decl of tools) {
    const props = Object.keys(decl.parameters?.properties ?? {});
    assert.deepEqual(props.filter((p) => forbidden.includes(p)), [], decl.name);
  }
  assert.ok(!tools.some((d) => /issue|revoke|switch/.test(d.name ?? "")));
});

test("TL-04/05/07 declaration shape, invocation conditions and tool count", () => {
  assert.equal(tools.length, 9);
  for (const d of tools) {
    assert.ok(d.name && d.description, d.name);
    assert.ok(d.description!.includes("Invoke"), d.name);
    if (d.parameters?.properties) {
      for (const prop of Object.values(d.parameters.properties)) assert.ok(prop.type);
      assert.ok((d.parameters.required ?? []).every((r) => r in d.parameters!.properties!));
    }
  }
});
