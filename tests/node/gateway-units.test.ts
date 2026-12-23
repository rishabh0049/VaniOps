import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { bearer, tokenOk } from "../../src/vaniops/node/auth.js";
import { Caps } from "../../src/vaniops/node/caps.js";
import { settings } from "../../src/vaniops/node/config.js";
import { Evidence, GroundingMonitor } from "../../src/vaniops/node/grounding.js";
import { Latency, LatencyStore, percentile } from "../../src/vaniops/node/latency.js";
import { FakeLive, rmsDbfs, type LiveEvent, type Scenario } from "../../src/vaniops/node/live.js";
import { MemoryRepository } from "../../src/vaniops/node/repository.js";
import { Runtime } from "../../src/vaniops/node/session-runtime.js";
import { Transcripts } from "../../src/vaniops/node/transcripts.js";
import { gateway, sleep } from "./gateway-harness.js";

const ACK = ["ek second", "ledger check kar raha hoon", "ji"];
const cfg = (env: NodeJS.ProcessEnv = {}) => settings({ENV: "test", ...env}, "tests/node/nonexistent.env");
const near = (actual: number | null | undefined, expected: number, tolerance = 1e-6) =>
  assert.ok(actual !== null && actual !== undefined && Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);

// ---- GW-13: latency from synthetic timestamps (all times in ms here; Python used seconds)
test("GW-13 TTFA from synthetic timestamps", () => {
  const rec = new Latency("S-1", ACK, "fake", "local", "auto", false);
  rec.in(0.2);
  rec.in(0.4);
  rec.input(10_000);
  rec.vad(10_300);
  rec.text("Ek second.");
  rec.audio(10_900, 10_901);
  rec.tool("diagnose", 12.5);
  rec.text("Pehle lock-out karo.");
  rec.audio(11_400, 11_401);
  const out = rec.finish()!;
  assert.ok(out);
  near(out.ttfa_gateway_ms, 901);
  near(out.ttfa_substantive_ms, 1400); // ack phrase skipped
  near(out.vad_wait_ms, 300);
  near(out.ovh_ms, 0.3 + 1.0 + 12.5, 0.05);
  assert.equal(out.turn_type, "tool");
  assert.deepEqual(out.tools, ["diagnose"]);
  near(out.session_p50_ms, 901);
});

test("latency turn types and percentiles", () => {
  const rec = new Latency("S-1", ACK, "fake", "local", "auto", true);
  assert.equal(rec.finish(), undefined); // agent never spoke
  [[], ["open_work_order"]].forEach((tools, i) => {
    rec.input(i * 1000);
    rec.audio(i * 1000 + 500, i * 1000 + 500);
    for (const name of tools) rec.tool(name, 1.0);
    rec.interrupt();
    const out = rec.finish()!;
    assert.ok(out);
    assert.equal(out.interrupted, true);
    assert.equal(out.turn_type, tools.length ? "write" : "dossier");
  });
  const plain = new Latency("S-2", ACK, "fake", "local", "auto", false);
  plain.input(0);
  plain.audio(200, 200);
  const first = plain.finish()!;
  assert.equal(first.turn_type, "no_tool");
  near(first.ttfa_substantive_ms, 200);
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5.0], 95), 5.0);
  assert.equal(percentile([1.0, 2.0, 3.0, 4.0], 50), 2.5);
});

test("latency store summary", () => {
  const store = new LatencyStore();
  const row = (ttfa: number | null, ovh: number, turn_type: string) => ({ttfa_gateway_ms: ttfa, ovh_ms: ovh, turn_type}) as never;
  store.add("A", row(100, 2, "tool"));
  store.add("B", row(300, 4, "no_tool"));
  store.add("B", row(null, 1, "no_tool"));
  const all = store.summary(null);
  assert.equal(all.p50_ms, 200);
  assert.equal(all.by_turn_type.no_tool.n, 1);
  const onlyB = store.summary("B");
  assert.equal(onlyB.turns.length, 2);
  assert.equal(onlyB.p95_ms, 300);
});

test("only ack audio has no substantive TTFA", () => {
  const rec = new Latency("S-1", ACK, "fake", "local", "auto", false);
  rec.input(1000);
  rec.text("ji");
  rec.audio(1200, 1200);
  const out = rec.finish()!;
  assert.ok(out);
  assert.equal(out.ttfa_substantive_ms, null);
});

// ---- transcripts
test("transcripts: final, interim and settle", async () => {
  const src = new Transcripts();
  const marker = src.mark();
  src.add("haan", false);
  src.add("lock", false);
  const t0 = performance.now();
  await src.waitSettled(marker, 50, 1000);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed >= 40 && elapsed < 500, String(elapsed));
  assert.equal(src.textSince(marker), "haan lock"); // interim promoted after quiet
  const m2 = src.mark();
  src.add("", true); // empty final, nothing pending
  src.add("nahi", true);
  src.add("ruko", true); // typed input is recorded as a final
  assert.equal(src.textSince(m2), "nahi ruko");
  const m3 = src.mark();
  src.add("abc", false);
  src.add("", true); // empty final closes the interim utterance
  assert.equal(src.textSince(m3), "abc");
});

test("transcripts wait until the max when nothing is heard", async () => {
  const src = new Transcripts();
  const t0 = performance.now();
  await src.waitSettled(src.mark(), 20, 120);
  assert.ok(performance.now() - t0 >= 110);
});

test("transcripts: a late arrival is waited for", async () => {
  const src = new Transcripts();
  const marker = src.mark();
  const late = sleep(100).then(() => src.add("haan", true));
  await src.waitSettled(marker, 30, 2000);
  await late;
  assert.equal(src.textSince(marker), "haan");
});

test("transcripts: the max cap promotes interim text", async () => {
  const src = new Transcripts();
  const marker = src.mark();
  const chatter = (async () => { for (let i = 0; i < 10; i++) { src.add("bla", false); await sleep(20); } })();
  await src.waitSettled(marker, 500, 100);
  await chatter;
  assert.ok(src.textSince(marker).startsWith("bla"));
});

// ---- receipts (GroundingMonitor)
test("receipts: verified, violation and dedupe", () => {
  const ev = new Evidence();
  ev.add("part_code", "6205-2RS", "spares:6205-2RS");
  ev.add("bin", "B-14", "spares:6205-2RS");
  const committed = new Set<string>();
  const mon = new GroundingMonitor(ev, committed);
  const out = mon.feed("6205-2RS bin B-14 mein hai", "S:1");
  assert.deepEqual(new Set(out.map((r) => `${r.entity}:${r.status}`)), new Set(["6205-2RS:verified", "B-14:verified"]));
  assert.deepEqual(mon.feed("phir se 6205-2RS", "S:1"), []); // seen once only
  const bad = mon.feed("WO-2026-00009 khul gaya", "S:2");
  assert.equal(bad[0].kind, "wo_no");
  assert.equal(bad[0].status, "violation");
  committed.add("WO-2026-00010");
  const good = mon.feed("WO-2026-00010", "S:2");
  assert.equal(good[0].status, "verified");
  assert.equal(good[0].source_id, "work_orders:WO-2026-00010");
  mon.reset();
});

test("receipts: split across chunks with spoken digit words (RC-03)", () => {
  const ev = new Evidence();
  ev.add("part_code", "6205-2RS", "spares:6205-2RS");
  const mon = new GroundingMonitor(ev, new Set());
  assert.deepEqual(mon.feed("six two zero five", "t"), []);
  const out = mon.feed("dash two R S", "t");
  assert.ok(out.length);
  assert.equal(out[0].entity, "6205-2RS");
  assert.equal(out[0].status, "verified");
});

// ---- caps and limits: concurrent and hourly-total limits are per instance; the per-identity limit and budgets are shared
test("caps: order of refusals and usage", async (t) => {
  t.mock.timers.enable({apis: ["Date"], now: Date.parse("2026-12-01T10:05:00Z")});
  let now = 1_000_000;
  t.mock.method(performance, "now", () => now);
  const repo = new MemoryRepository([]);
  const caps = new Caps(cfg({MAX_CONCURRENT_SESSIONS: "2", MAX_SESSIONS_PER_HOUR: "3", MAX_SESSIONS_PER_IP_PER_HOUR: "1",
    DAILY_MAX_SPEND_USD: "1.0", DAILY_MAX_AUDIO_MINUTES: "10"}), repo);
  assert.equal(await caps.admit("1.1.1.1", 0), undefined);
  assert.equal((await caps.admit("1.1.1.1", 0))?.[0], "RATE_LIMITED"); // same identity again this hour
  assert.equal((await caps.admit("2.2.2.2", 2))?.[0], "RATE_LIMITED"); // concurrent
  assert.equal(await caps.admit("2.2.2.2", 0), undefined);
  assert.equal(await caps.admit("3.3.3.3", 0), undefined);
  assert.equal((await caps.admit("4.4.4.4", 0))?.[0], "RATE_LIMITED"); // hourly total on this instance
  now += 3_600_001; // the local window slides open again
  t.mock.timers.setTime(Date.parse("2026-12-01T11:05:01Z")); // and the next UTC hour starts a new per-identity window
  assert.equal(await caps.admit("1.1.1.1", 0), undefined);
  await repo.addUsage(caps.day(), 10.0, 0.0);
  assert.equal((await caps.admit("5.5.5.5", 0))?.[0], "DAILY_LIMIT_REACHED");
  const usage = await caps.today();
  assert.deepEqual(usage.remaining, {audio_minutes: 0, spend_usd: 1});
  assert.equal(usage.sessions_started, 4);
  caps.kill = true;
  assert.equal((await caps.admit("6.6.6.6", 0))?.[0], "KILL_SWITCH");
});

test("caps: a refused session does not use up the identity's hourly allowance", async (t) => {
  t.mock.timers.enable({apis: ["Date"], now: Date.parse("2026-12-01T10:05:00Z")});
  const repo = new MemoryRepository([]);
  const caps = new Caps(cfg({MAX_SESSIONS_PER_IP_PER_HOUR: "1", MAX_CONCURRENT_SESSIONS: "1"}), repo);
  assert.equal((await caps.admit("uid:a", 1))?.[0], "RATE_LIMITED"); // concurrent limit first, nothing counted
  assert.equal(await caps.admit("uid:a", 0), undefined);
});

test("caps: warming a connection checks the limits but counts nothing", async (t) => {
  t.mock.timers.enable({apis: ["Date"], now: Date.parse("2026-12-01T10:05:00Z")});
  const repo = new MemoryRepository([]);
  const caps = new Caps(cfg({MAX_SESSIONS_PER_IP_PER_HOUR: "1", MAX_SESSIONS_PER_HOUR: "1", DAILY_MAX_SPEND_USD: "1"}), repo);
  for (let reload = 0; reload < 5; reload++) assert.equal(await caps.admit("uid:a", 0, {count: false}), undefined);
  assert.equal((await caps.today()).sessions_started, 0);
  assert.equal(await caps.admit("uid:a", 0), undefined); // the real session still has its full allowance
  assert.equal((await caps.admit("uid:a", 0, {count: false}))?.[0], "RATE_LIMITED"); // warming obeys the local hourly total
  caps.kill = true;
  assert.equal((await caps.admit("uid:b", 0, {count: false}))?.[0], "KILL_SWITCH");
  caps.kill = false;
  await repo.addUsage(caps.day(), 0, 1);
  assert.equal((await caps.admit("uid:b", 0, {count: false}))?.[0], "RATE_LIMITED");
});

test("caps: a database failure refuses the session instead of skipping the limits", async () => {
  const repo = new MemoryRepository([]);
  repo.usage = async () => { throw new Error("firestore unavailable"); };
  const caps = new Caps(cfg({DAILY_MAX_SPEND_USD: "1"}), repo);
  assert.equal((await caps.admit("1.1.1.1", 0))?.[0], "DB_ERROR");
  const broken = new MemoryRepository([]);
  broken.admitIdentity = async () => { throw new Error("firestore unavailable"); };
  assert.equal((await new Caps(cfg(), broken).admit("1.1.1.1", 0))?.[0], "DB_ERROR");
});

test("caps without daily limits are never exhausted", async () => {
  const caps = new Caps(cfg(), new MemoryRepository([]));
  assert.equal(await caps.exhausted(), false);
  assert.deepEqual((await caps.today()).remaining, {audio_minutes: null, spend_usd: null});
  const repo = new MemoryRepository([]);
  const spendOnly = new Caps(cfg({DAILY_MAX_SPEND_USD: "0.5"}), repo);
  await repo.addUsage(spendOnly.day(), 0, 0.6);
  assert.equal(await spendOnly.exhausted(), true);
});

// ---- auth
test("token and bearer rules", () => {
  const s = cfg({SHARED_TOKEN: "abc", ALLOWED_ORIGINS: "https://a.example"});
  assert.ok(tokenOk("abc", s));
  assert.ok(!tokenOk("abd", s));
  assert.ok(!tokenOk(null, s));
  assert.ok(tokenOk(null, cfg())); // localhost dev, no token configured
  assert.ok(!tokenOk(null, {...cfg(), env: "prod"}));
  assert.equal(bearer("Bearer xyz"), "xyz");
  assert.equal(bearer("Basic x"), undefined);
  assert.equal(bearer(undefined), undefined);
  assert.equal(bearer("Bearer   "), undefined);
});

// ---- cost and counters (Service.cost / Service.increment replace turn_cost_usd / Metrics)
test("turn cost and unknown rates; counters", async (t) => {
  const gw = await gateway(t);
  const usage = {prompt_audio: 1_000_000, response_audio: 500_000, prompt_text: 0, response_text: 0, cached: 0, total: 0};
  near(gw.app.service.cost(usage), 9.0);
  const {service} = gw.app;
  service.increment("turns");
  service.increment("new_counter", 2);
  assert.equal(service.counters.turns, 1);
  assert.equal(service.counters.new_counter, 2);
  const metrics = (await gw.http("/metrics")).json;
  assert.equal(metrics.counters.new_counter, 2);
  (service.prices as {audio_in: number | null}).audio_in = null;
  assert.equal(service.cost(usage), null);
});

// ---- audio level
test("rmsDbfs floors silence and empty input at -120 dBFS", () => {
  const tone = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) tone.writeInt16LE(Math.trunc(8000 * Math.sin(i / 3)), 2 * i);
  assert.equal(rmsDbfs(Buffer.alloc(0)), -120);
  assert.equal(rmsDbfs(Buffer.alloc(640)), -120);
  const level = rmsDbfs(tone);
  assert.ok(level > -20 && level < -10, String(level));
});

// ---- FakeLive scripting
async function fakeRuntime(t: Parameters<typeof gateway>[0], id: string) {
  const gw = await gateway(t);
  return new Runtime({asset_id: "DRV-07", demo: true, session_id: id}, gw.app.service.sessions);
}
const tone = (n = 320) => {
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.trunc(8000 * Math.sin(i / 3)), 2 * i);
  return b;
};

test("FakeLive placeholders, cancel and connection drop", async (t) => {
  const sc: Scenario = {drop_connection_at_ms: 200_000, turns: [{user: {text: "hello", speech_end_ms: 400}, agent: {events: [
    {type: "tool_call", name: "nope", args: {x: "$last.missing"}, cancel: true},
    {type: "tool_cancelled", ids: ["call-1"]},
    {type: "audio_out", ms: 40},
    {type: "go_away", seconds: 5},
    {type: "output_transcript", text: "x={$last.code}"},
    {type: "turn_complete"},
  ]}}]};
  const fake = new FakeLive(sc, 0);
  const runtime = await fakeRuntime(t, "S-x");
  const got: LiveEvent[] = [];
  const closed = Promise.withResolvers<void>();
  await fake.open();
  fake.start(runtime, (event) => { got.push(event); if (event.type === "closed") closed.resolve(); });
  t.after(() => fake.close());
  fake.audio(tone(320));
  fake.streamEnd(); // speech heard -> plays turn 0
  await Promise.race([closed.promise, sleep(2000).then(() => { throw new Error("no closed event"); })]);
  assert.equal(got[0].type, "vad_end");
  assert.ok(got.some((e) => e.type === "input" && e.text === "hello"));
  assert.equal(got.filter((e) => e.type === "tool_cancelled").length, 2);
  assert.equal(got.filter((e) => e.type === "audio").length, 2);
  assert.ok(got.some((e) => e.type === "output" && e.text === "x=INVALID_ARGUMENT"));
  assert.ok(got.some((e) => e.type === "usage" && e.usage.prompt_audio === 10));
  assert.ok(got.some((e) => e.type === "go_away" && e.seconds === 5));
  assert.equal(got.at(-1)?.type, "closed");
  fake.close();
  fake.close();
});

test("FakeLive text matching and greeting", async (t) => {
  const done = {agent: {events: [{type: "turn_complete"}]}};
  const sc: Scenario = {turns: [{user: {text: "session started"}, ...done}, {user: {text: "a"}, ...done}, {user: {text: "b"}, ...done}]};
  const fake = new FakeLive(sc, 0);
  const runtime = await fakeRuntime(t, "S-y");
  let completed = 0;
  fake.start(runtime, (event) => { if (event.type === "turn_complete") completed++; });
  fake.text("b");
  fake.text("unmatched"); // -> next unplayed non-greeting turn ("a")
  fake.text("unmatched again"); // nothing left
  fake.activity(true);
  fake.activity(false);
  await sleep(100);
  assert.equal(completed, 2);
  fake.text("session started"); // greeting is only matched by exact text
  await sleep(50);
  assert.equal(completed, 3);
  fake.close();
  fake.close();
});

test("scenario file shapes", () => {
  const data = JSON.parse(readFileSync("tests/fixtures/scenarios/guarded_flow.json", "utf8")) as {
    watermark: string; turns: Array<{user: Record<string, unknown>; agent: {events: Array<{type: string}>}}>;
  };
  assert.ok(data.watermark.startsWith("SAMPLE"));
  const allowed = new Set(["tool_call", "output_transcript", "audio_out", "turn_complete", "interrupted", "go_away", "tool_cancelled"]);
  for (const turn of data.turns) {
    assert.ok("text" in turn.user);
    for (const event of turn.agent.events) assert.ok(allowed.has(event.type), event.type);
  }
});
