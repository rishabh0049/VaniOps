import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Audit } from "../../src/vaniops/node/audit.js";
import { classifyReply } from "../../src/vaniops/node/confirmation.js";
import { pricingRates, settings, splitCsv } from "../../src/vaniops/node/config.js";
import { Permit, effectivePermitStatus } from "../../src/vaniops/node/models.js";
import { normalizePart, resolvePart, spokenAsset, spokenDims, spokenPart } from "../../src/vaniops/node/part-codes.js";
import { dossier } from "../../src/vaniops/node/prompts.js";
import { ClientMessage } from "../../src/vaniops/node/protocol.js";
import { MemoryRepository } from "../../src/vaniops/node/repository.js";
import { fail, hints, ok } from "../../src/vaniops/node/result.js";
import { FakeClock, baselineSpares, kb } from "./world.js";

const noFile = "tests/node/nonexistent.env";
const prodBase = {ENV: "prod", SHARED_TOKEN: "x".repeat(24), DAILY_MAX_SPEND_USD: "2", DAILY_MAX_AUDIO_MINUTES: "60",
  ALLOWED_ORIGINS: "https://vaniops.example",
  REPO_BACKEND: "firestore", LIVE_BACKEND: "adk", PRICING_FILE: "data/config/pricing.yaml"};

test("defaults are dev safe", () => {
  const s = settings({}, noFile);
  assert.equal(s.env, "dev");
  assert.equal(s.isolation_policy, "both");
  assert.equal(s.challenge_ttl_s, 45);
  assert.ok(s.allowed_origins.includes("http://localhost:8080"));
  assert.deepEqual(splitCsv(s.log_redact_query_keys), ["token"]);
});

test("transcription language list", () => {
  assert.deepEqual(splitCsv(settings({TRANSCRIPTION_LANGUAGES: "hi-IN, en-IN"}, noFile).transcription_languages), ["hi-IN", "en-IN"]);
  assert.deepEqual(splitCsv(" , "), []);
  assert.deepEqual(splitCsv(null), []);
});

test("environment booleans and empty values", () => {
  assert.equal(settings({KILL_SWITCH: "yes", PUBLIC_DEMO: "off"}, noFile).kill_switch, true);
  assert.equal(settings({KILL_SWITCH: "0"}, noFile).kill_switch, false);
  assert.equal(settings({PORT: ""}, noFile).port, 8080);
  assert.throws(() => settings({KILL_SWITCH: "maybe"}, noFile));
});

test("prod refuses unsafe configs one at a time", () => {
  const prod = (patch: Record<string, string>) => () => settings({...prodBase, ...patch}, noFile);
  assert.throws(prod({SHARED_TOKEN: ""}), /SHARED_TOKEN/);
  assert.throws(prod({DAILY_MAX_SPEND_USD: ""}), /usage caps/);
  assert.throws(prod({DAILY_MAX_AUDIO_MINUTES: ""}), /usage caps/);
  assert.throws(prod({ISOLATION_POLICY: "spoken"}), /Production requires/);
  assert.throws(prod({REPO_BACKEND: "memory"}), /Production requires/);
  assert.throws(prod({LIVE_BACKEND: "fake"}), /Production requires/);
  assert.throws(prod({PRICING_FILE: join(tmpdir(), "definitely-missing.yaml")}), /pricing file/);
  assert.throws(prod({ALLOWED_ORIGINS: "http://vaniops.example"}), /https origins/);
  assert.throws(prod({ALLOWED_ORIGINS: "https://vaniops.example/"}), /https origins/);
  assert.throws(prod({ALLOWED_ORIGINS: "https://a.example,http://localhost:8080"}), /https origins/);
  assert.throws(prod({ALLOWED_ORIGINS: ","}), /https origins/);
  assert.throws(prod({SHARED_TOKEN: "short-token"}), /at least 24 characters/);
  assert.doesNotThrow(prod({SHARED_TOKEN: "x".repeat(24)}));
});

test("prod can authenticate with Firebase alone, but needs some way to authenticate", () => {
  const withFirebase = settings({...prodBase, SHARED_TOKEN: "", FIREBASE_PROJECT_ID: "plant-prod"}, noFile);
  assert.equal(withFirebase.shared_token, null);
  assert.equal(withFirebase.firebase_project_id, "plant-prod");
  assert.throws(() => settings({...prodBase, SHARED_TOKEN: ""}, noFile), /SHARED_TOKEN or FIREBASE_PROJECT_ID/);
});

test("deployment defaults: one trusted proxy hop is opt in, sandbox behaviour is the default", () => {
  const cfg = settings({}, noFile);
  assert.equal(cfg.trusted_proxy_hops, 0);
  assert.equal(cfg.public_demo, true);
  assert.equal(settings({TRUSTED_PROXY_HOPS: "1", PUBLIC_DEMO: "false"}, noFile).public_demo, false);
  assert.throws(() => settings({TRUSTED_PROXY_HOPS: "9"}, noFile));
  assert.equal(settings({ENV: "test"}, noFile).log_level, "WARNING");
  assert.equal(settings({ENV: "test", LOG_LEVEL: "DEBUG"}, noFile).log_level, "DEBUG");
  assert.equal(settings({}, noFile).log_level, "INFO");
});

test("prod accepts a complete config", () => {
  assert.equal(settings(prodBase, noFile).env, "prod");
});

test("settings read a dotenv file and the environment wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "vaniops-"));
  const file = join(dir, ".env");
  writeFileSync(file, "PORT=9000\nLIVE_VOICE=Kore\n");
  const s = settings({PORT: "9100"}, file);
  assert.equal(s.port, 9100);
  assert.equal(s.live_voice, "Kore");
  assert.throws(() => settings({}, dir));
});

test("pricing loader", () => {
  const real = pricingRates(settings({}, noFile));
  assert.deepEqual(Object.keys(real).sort(), ["audio_in", "audio_out", "text_in", "text_out"]);
  assert.ok(Object.values(real).every((rate) => rate !== null));
  const dir = mkdtempSync(join(tmpdir(), "vaniops-"));
  const missing = pricingRates(settings({PRICING_FILE: join(dir, "missing.yaml")}, noFile));
  assert.equal(missing.audio_in, null);
  const partial = join(dir, "p.yaml");
  writeFileSync(partial, "per_million_tokens:\n  audio_in: 3.0\n");
  const rates = pricingRates(settings({PRICING_FILE: partial}, noFile));
  assert.equal(rates.audio_in, 3);
  assert.equal(rates.text_out, null);
  const empty = join(dir, "e.yaml");
  writeFileSync(empty, "");
  assert.equal(pricingRates(settings({PRICING_FILE: empty}, noFile)).audio_in, null);
  assert.throws(() => pricingRates(settings({PRICING_FILE: dir}, noFile)));
});

test("client messages parse and reject", () => {
  const msg = ClientMessage.parse({type: "session.start", asset_id: "DRV-07", extra: 1});
  assert.equal(msg.type, "session.start");
  assert.equal(msg.type === "session.start" && msg.turn_mode, "auto");
  assert.equal(ClientMessage.parse({type: "text.send", text: "haan"}).type, "text.send");
  for (const bad of [{type: "nope"}, {x: 1}, {type: "text.send", text: ""}, {type: "text.send", text: "x".repeat(301)},
    {type: "metric.client", name: "evil", value: 1}, "not a dict", null]) {
    assert.equal(ClientMessage.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.equal(ClientMessage.safeParse({type: "audio.stream_end"}).success, true);
});

test("TL-06 every error code has a hint", () => {
  for (const [code, hint] of Object.entries(hints)) assert.ok(hint.length > 0, code);
});

test("result helpers", () => {
  const r = ok({a: 1});
  assert.deepEqual([r.success, r.code, r.data, r.hint, r.error], [true, "OK", {a: 1}, null, null]);
  assert.equal(ok().success, true);
  const f = fail("PERMIT_NOT_ACTIVE", "no permit");
  assert.equal(f.success, false);
  assert.equal(f.hint, hints.PERMIT_NOT_ACTIVE);
  assert.equal(f.error, "no permit");
  assert.deepEqual(fail("DB_ERROR", "x", {k: 1}).data, {k: 1});
});

test("fake clock and ids", () => {
  const clock = new FakeClock();
  const t0 = clock.now();
  const m0 = clock.monotonic();
  clock.advance(2.5);
  assert.equal((+clock.now() - +t0) / 1000, 2.5);
  assert.equal(clock.monotonic() - m0, 2.5);
});

test("dossier for an applicable asset", () => {
  const d = dossier(kb.asset("DRV-07")!, kb);
  assert.ok(d.text.split("\n")[0].includes("[BRP-001 rev B - applies to DRV-07]"));
  assert.ok(d.text.includes("BRP-001:S3.1 ⚠"));
  assert.ok(!d.text.includes("T-104") && !d.text.includes("B-14"));
  assert.deepEqual(new Set(d.sentenceIds), new Set(kb.sop.sentences.map((s) => s.sentence_id)));
});

test("dossier for a not-applicable asset", () => {
  const d = dossier(kb.asset("DRV-09")!, kb);
  assert.ok(d.text.includes("no SOP"));
  assert.deepEqual(d.sentenceIds, []);
});

test("permit status expires and keeps other states", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const p = Permit.parse({asset_id: "DRV-07", status: "ACTIVE", expires_at: new Date(+now + 5 * 60_000)});
  assert.equal(effectivePermitStatus(p, now), "ACTIVE");
  assert.equal(effectivePermitStatus(p, new Date(+now + 5 * 60_000)), "EXPIRED");
  assert.equal(effectivePermitStatus({...p, status: "REVOKED"}, new Date(+now + 9e6)), "REVOKED");
  assert.equal(effectivePermitStatus(Permit.parse({asset_id: "DRV-07", status: "ACTIVE"}), now), "ACTIVE");
});

test("audit sequencing and overflow", async () => {
  const repo = new MemoryRepository(baselineSpares());
  const clock = new FakeClock();
  const audit = new Audit(repo, 2, clock);
  const t = clock.now().getTime();
  assert.equal(audit.emit("s1", "a", {}), t);
  assert.equal(audit.emit("s1", "b", {}), t + 1);
  audit.emit("s1", "c", {});
  assert.equal(audit.dropped, 1);
  assert.equal(audit.pendingCount, 2);
  assert.equal(await audit.critical("s1", "crit", {}), t + 3);
  assert.equal(audit.pendingCount, 0);
  assert.deepEqual((await repo.listEvents("s1")).map((e) => e.seq), [t, t + 1, t + 3]);
  assert.deepEqual(audit.reserve("s2", 2), [t, t + 1]);
  clock.advance(1);
  assert.deepEqual(audit.reserve("s2", 1), [t + 1000]); // follows the clock, never goes back
  audit.recordExternal("s2", "x", {}, t);
  assert.ok(audit.history.some((e) => e.type === "x" && e.session_id === "s2"));
});

test("a second writer appends after the first without reading it", async () => {
  const repo = new MemoryRepository(baselineSpares());
  const clock = new FakeClock();
  const first = new Audit(repo, 10, clock);
  await first.critical("s1", "a", {});
  clock.advance(1);
  await new Audit(repo, 10, clock).critical("s1", "b", {}); // another instance, or this one after a restart
  clock.advance(1);
  await first.critical("s1", "c", {});
  assert.deepEqual((await repo.listEvents("s1")).map((e) => e.type), ["a", "b", "c"]);
});

test("audit flush failure counts drops", async () => {
  const repo = new MemoryRepository(baselineSpares());
  const audit = new Audit(repo, 10, new FakeClock());
  audit.emit("s1", "a", {});
  repo.appendEvents = async () => { throw new Error("down"); };
  await audit.flush();
  assert.equal(audit.dropped, 1);
});

test("audit start flushes on a timer and stop flushes the rest", async () => {
  const repo = new MemoryRepository(baselineSpares());
  const audit = new Audit(repo, 10, new FakeClock());
  audit.start(5);
  audit.emit("s1", "a", {});
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal((await repo.listEvents("s1")).length, 1);
  audit.emit("s1", "b", {});
  await audit.stop();
  assert.equal((await repo.listEvents("s1")).length, 2);
});

test("CF-42 empty or noise is unclear", () => {
  for (const text of ["", "   ", "...", "hmm", "\n"]) assert.equal(classifyReply(text), "UNCLEAR", JSON.stringify(text));
});

test("classifier edge cases", () => {
  assert.equal(classifyReply(null), "UNCLEAR");
  assert.equal(classifyReply(5), "UNCLEAR");
  assert.equal(classifyReply("haan haan haan", 2), "UNCLEAR");
  assert.equal(classifyReply("haan haan haan", 3), "AFFIRM");
  assert.equal(classifyReply("nahi"), "NEGATE");
  assert.equal(classifyReply("abhi nahi"), "NEGATE");
  assert.equal(classifyReply("ji haan"), "AFFIRM");
  assert.equal(classifyReply("haan lekin"), "UNCLEAR");
  assert.equal(classifyReply("haan nahi"), "UNCLEAR");
});

test("part-code spoken helpers and variants", () => {
  assert.equal(spokenPart("6205-2RS"), "six two zero five, two R S");
  assert.equal(spokenAsset("DRV-07"), "D R V zero seven");
  assert.equal(spokenDims("25x52x15"), "25 by 52 by 15 millimetre");
  for (const [raw, expected] of [["six two zero five zed zed", "6205-ZZ"], ["6205 z z", "6205-ZZ"],
    ["double six zero five", "6605"], ["six two zero five two r s", "6205-2RS"],
    ["छह दो शून्य पाँच", "6205"], ["chhah do shunya panch", "6205"]]) {
    assert.equal(normalizePart(raw), expected, raw);
  }
  assert.equal(normalizePart(null), null);
});

test("PC-07/09/13 resolution kinds", () => {
  assert.equal(resolvePart("6206-2RS", kb.catalog).canonical, "6206-2RS");
  const far = resolvePart("6299-2RS", kb.catalog);
  assert.equal(far.kind, "NONE");
  assert.equal(far.canonical, null);
  const near = resolvePart("6207-2RS", kb.catalog);
  assert.equal(near.kind, "NEAR");
  assert.equal(near.canonical, null);
  assert.ok(near.candidates.includes("6206-2RS") || near.candidates.includes("6205-2RS"));
  const single = resolvePart("6305", kb.catalog);
  assert.equal(single.kind, "NEAR");
  assert.deepEqual(single.candidates, ["6305-2RS"]);
});

test("near candidates prefer compatible parts", () => {
  const match = resolvePart("6205 to RS", kb.catalog, kb.asset("DRV-07"));
  assert.equal(match.candidates[0], "6205-2RS");
  assert.ok(match.candidates.length <= 3);
});

test("garbage never resolves", () => {
  for (const raw of ["", "   ", "x".repeat(200), "drop table", "62", "abc 2rs"]) {
    const match = resolvePart(raw, kb.catalog);
    assert.ok(["NONE", "NEAR"].includes(match.kind), raw);
    assert.equal(match.canonical, null);
  }
});
