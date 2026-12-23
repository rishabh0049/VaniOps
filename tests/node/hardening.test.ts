import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { listenHost, settings } from "../../src/vaniops/node/config.js";
import { asksQuestion, digitsIn } from "../../src/vaniops/node/confirmation.js";
import { FakeLive } from "../../src/vaniops/node/live.js";
import { rateKey } from "../../src/vaniops/node/net.js";
import { WindowLimiter } from "../../src/vaniops/node/resilience.js";
import { gateway, S1_TEXT, scenario, sleep, TOKEN, type Harness } from "./gateway-harness.js";
import { World } from "./world.js";

const noFile = "tests/node/nonexistent.env";

test("with no sign-in configured the server listens on this machine only", () => {
  assert.equal(listenHost(settings({}, noFile)), "127.0.0.1");
  assert.equal(listenHost(settings({SHARED_TOKEN: "t"}, noFile)), "0.0.0.0");
  assert.equal(listenHost(settings({FIREBASE_PROJECT_ID: "plant"}, noFile)), "0.0.0.0");
  assert.equal(listenHost(settings({HOST: "0.0.0.0"}, noFile)), "0.0.0.0");
});

test("the failure limiter blocks after the limit and forgets after the window", () => {
  let now = 0;
  const limiter = new WindowLimiter(2, 1000, () => now);
  limiter.hit("a");
  assert.equal(limiter.blocked("a"), false);
  limiter.hit("a");
  assert.equal(limiter.blocked("a"), true);
  assert.equal(limiter.blocked("b"), false);
  now = 1000;
  assert.equal(limiter.blocked("a"), false);
});

test("repeated wrong tokens are throttled on HTTP and the voice socket", async (t) => {
  const gw = await gateway(t, {env: {MAX_AUTH_FAILURES_PER_MINUTE: "3"}});
  for (let i = 0; i < 3; i++) assert.equal((await gw.http("/api/whoami", {token: "guess"})).status, 401);
  assert.equal((await gw.http("/api/whoami", {token: TOKEN})).status, 429);
  const c = await gw.connect();
  assert.equal((await c.start()).code, "RATE_LIMITED");
});

test("ids that could reach other database documents are refused", async (t) => {
  const gw = await gateway(t);
  for (const path of ["/api/sessions/a%2Fevents%2F1", "/api/work-orders/a%2Fb%2Fc"]) {
    assert.equal((await gw.http(path)).status, 422, path);
  }
  const permit = await gw.http("/api/permits", {body: {asset_id: "DRV-07", issued_by: "Sam", loto_key_no: "K", session_id: "a/b/c"}});
  assert.equal(permit.status, 422);
  const c = await gw.connect();
  assert.equal((await c.start("DRV-07", TOKEN, {resume_session_id: "a/b/c"})).code, "BAD_MESSAGE");
});

test("a body that is not declared as JSON is refused", async (t) => {
  const gw = await gateway(t);
  const response = await fetch(new URL("/api/admin/kill", gw.base), {method: "POST",
    headers: {Authorization: `Bearer ${TOKEN}`, "Content-Type": "text/plain"}, body: JSON.stringify({on: true})});
  assert.equal(response.status, 415);
  assert.equal(gw.app.service.caps.kill, false);
});

test("no page needs inline script or style, which the content security policy refuses", () => {
  for (const name of readdirSync("src/vaniops/web").filter((file) => file.endsWith(".html"))) {
    const html = readFileSync(`src/vaniops/web/${name}`, "utf8");
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/, name);
    assert.doesNotMatch(html, /<style|\sstyle=|\son[a-z]+=/, name);
  }
});

test("the question check reads digits written as words or numerals", () => {
  assert.equal(digitsIn("D R V zero seven, six two zero five"), "076205");
  assert.equal(digitsIn("डी आर वी ज़ीरो सेवन ६२०५"), "076205");
  assert.equal(digitsIn("shunya saat"), "07");
});

test("the question check wants a yes-or-no question about this action, drive and bearing", () => {
  const isolation = {kind: "isolation_ack" as const, asset_id: "DRV-07", part_code: null};
  const reserve = {kind: "reserve_part" as const, asset_id: "DRV-07", part_code: "6205-2RS"};
  assert.equal(asksQuestion("DRV 07, have you applied your lock and verified? Yes or no.", isolation), true);
  assert.equal(asksQuestion("क्या DRV-07 पर आपने लॉक लगाया है, हाँ या नहीं बोलिए", isolation), true);
  assert.equal(asksQuestion("Shall I reserve one 6205, two R S for DRV-07 and open a work order?", reserve), true);
  // a statement, the wrong action, the wrong drive, the wrong bearing, the other variant
  assert.equal(asksQuestion("DRV-07 par pehle lock-out karo.", isolation), false);
  assert.equal(asksQuestion("DRV-07 ka bearing B-14 mein hai, chahiye?", reserve), false);
  assert.equal(asksQuestion("DRV-03 pe lock laga diya?", isolation), false);
  assert.equal(asksQuestion("DRV-07 ke liye 6305 reserve karun?", reserve), false);
  assert.equal(asksQuestion("DRV-07 ke liye 6205 Z Z reserve karun?", reserve), false);
  assert.equal(asksQuestion("DRV-07 ke liye 6205 two R S reserve karun?", {...reserve, part_code: "6205-ZZ"}), false);
});

// ---- resume, demo mode and limits on the voice socket
async function until(done: () => boolean, ms = 4000) {
  for (const end = Date.now() + ms; !done() && Date.now() < end;) await sleep(10);
  assert.ok(done(), "condition not reached");
}
/** A session with its lock-out acknowledged, then dropped without ending it. */
async function dropped(gw: Harness) {
  const c = await gw.connect();
  const sid = String((await c.start()).session_id);
  await c.say(S1_TEXT);
  await c.say("haan");
  c.ws.terminate();
  await until(() => !gw.app.service.claimed.has(sid));
  return sid;
}

test("a session resumed with no memory of it carries on from the store", async (t) => {
  const gw = await gateway(t);
  const sid = await dropped(gw);
  const before = await gw.events(sid);
  const stored = (await gw.repo.getSession(sid))!.evidence_ids;
  assert.ok(stored.length);
  gw.app.service.runtimes.delete(sid); // another instance has never seen it
  const c = await gw.connect();
  c.send({type: "session.start", asset_id: "DRV-07", token: TOKEN, resume_session_id: sid});
  assert.equal((await c.untilType("session.ready")).resumed, true);
  assert.equal((await c.untilType("gate.state")).ack.status, "affirmed");
  const runtime = gw.app.service.runtimes.get(sid)!;
  assert.deepEqual(runtime.gate.challenges().map((row) => row.status), ["AFFIRMED"]);
  for (const id of stored) assert.ok(runtime.evidence.sentenceIds.has(id), id);
  const after = await gw.events(sid);
  assert.ok(after.length >= before.length);
  assert.equal(new Set(after.map((event) => event.seq)).size, after.length);
  assert.equal(gw.app.service.sessions.audit.dropped, 0);
});

test("the kill switch applies to resumed sessions too", async (t) => {
  const gw = await gateway(t);
  const sid = await dropped(gw);
  gw.app.service.caps.kill = true;
  const c = await gw.connect();
  assert.equal((await c.start("DRV-07", TOKEN, {resume_session_id: sid})).code, "KILL_SWITCH");
});

test("resuming does not use up the hourly allowance", async (t) => {
  const gw = await gateway(t, {env: {MAX_SESSIONS_PER_IP_PER_HOUR: "1", MAX_SESSIONS_PER_HOUR: "1"}});
  const sid = await dropped(gw);
  const c = await gw.connect();
  c.send({type: "session.start", asset_id: "DRV-07", token: TOKEN, resume_session_id: sid});
  assert.equal((await c.until((m) => m.type === "session.ready" || m.type === "error")).type, "session.ready");
});

test("a resume that cannot reach the model leaves the session resumable", async (t) => {
  let down = false;
  class Flaky extends FakeLive {
    override async open() { if (down) throw new Error("upstream unavailable"); }
  }
  const gw = await gateway(t, {env: {LIVE_RETRY_BASE_MS: "0"}, factory: () => new Flaky(scenario(), 0)});
  const sid = await dropped(gw);
  down = true;
  const c = await gw.connect();
  assert.equal((await c.start("DRV-07", TOKEN, {resume_session_id: sid})).code, "MODEL_UNAVAILABLE");
  assert.equal(await c.waitClosed(), 1013);
  await until(() => !gw.app.service.claimed.has(sid));
  assert.equal((await gw.repo.getSession(sid))!.status, "disconnected");
});

test("losing the model connection asks the client to resume", async (t) => {
  const gw = await gateway(t, {scenario: () => ({...scenario(), drop_connection_at_ms: 100})});
  const c = await gw.connect();
  c.send({type: "session.start", asset_id: "DRV-07", token: TOKEN});
  assert.equal((await c.untilType("session.closing")).reason, "upstream_lost");
  assert.equal(await c.waitClosed(), 1011);
  await until(() => !gw.app.service.claimed.size);
  assert.equal((await gw.repo.listSessions())[0].status, "disconnected");
});

test("where orders are kept, a client cannot ask for demo mode and the ledger cannot be reset", async (t) => {
  const gw = await gateway(t, {env: {PUBLIC_DEMO: "false"}});
  const c = await gw.connect();
  const sid = String((await c.start("DRV-07", TOKEN, {demo: true})).session_id);
  assert.equal((await gw.repo.getSession(sid))!.demo, false);
  assert.equal((await gw.http("/api/admin/reset-demo", {body: {confirm: true, session_id: sid}})).status, 403);
});

test("audio sent far faster than real time is dropped, not forwarded", async (t) => {
  const gw = await gateway(t, {env: {AUDIO_BURST_S: "1"}});
  const c = await gw.connect();
  await c.start();
  for (let i = 0; i < 100; i++) c.raw(Buffer.alloc(640)); // two seconds of audio at once
  assert.equal((await c.untilType("error")).code, "RATE_LIMITED");
  await until(() => (gw.app.service.counters.audio_frames_dropped ?? 0) > 0);
  assert.ok(gw.app.service.counters.audio_frames_dropped >= 40);
});

test("a client that stops answering pings is disconnected and frees its session", async (t) => {
  const gw = await gateway(t, {env: {WS_PING_INTERVAL_S: "1"}});
  const c = await gw.connect();
  await c.start();
  c.ws.pause(); // reads nothing, so it cannot answer
  await until(() => !gw.app.service.claimed.size, 4000);
});

test("a session whose stock release fails stays open for the sweep to retry", async (t) => {
  const gw = await gateway(t);
  const c = await gw.connect();
  const sid = String((await c.start()).session_id);
  gw.repo.releaseReservations = async () => { throw new Error("store down"); };
  c.send({type: "session.end"});
  await c.untilType("session.closing");
  assert.notEqual((await gw.repo.getSession(sid))!.status, "ended");
});

test("supervisor actions on a whole drive and on flags are audited", async (t) => {
  const gw = await gateway(t);
  const permit = await gw.http("/api/permits", {body: {asset_id: "DRV-07", issued_by: "Sam", loto_key_no: "K", plant: true}});
  assert.equal(permit.status, 200, permit.text);
  assert.equal((await gw.http("/api/permits/DRV-07/revoke", {body: {by: "Sam"}})).status, 200);
  await gw.repo.raiseFlag({flag_id: "f1", session_id: "s9", severity: "info", reason: "x", status: "open", created_at: new Date()});
  assert.equal((await gw.http("/api/flags/f1/ack", {body: {}})).status, 200);
  await gw.app.service.sessions.audit.flush();
  assert.deepEqual((await gw.repo.listEvents("admin")).map((event) => event.type), ["permit.issued", "permit.revoked"]);
  assert.deepEqual((await gw.repo.listEvents("s9")).map((event) => event.type), ["flag.acked"]);
});

test("a permit that cannot be audited is not left standing", async (t) => {
  const gw = await gateway(t);
  gw.repo.appendEvents = async () => { throw new Error("store down"); };
  const permit = await gw.http("/api/permits", {body: {asset_id: "DRV-07", issued_by: "Sam", loto_key_no: "K", plant: true}});
  assert.equal(permit.status, 500);
  assert.equal(await gw.app.service.sessions.permits.getActive("DRV-07", "plant", new Date()), undefined);
});

test("a permit revoked while the audit log is being written stops the order", async () => {
  const w = new World();
  const ctx = await w.start();
  const cid = await w.readyToReserve(ctx);
  const flush = w.audit.flush.bind(w.audit);
  w.audit.flush = async () => { await w.permits.revoke("DRV-07", "sup", "s1"); await flush(); };
  assert.equal((await w.open(ctx, cid)).code, "PERMIT_NOT_ACTIVE");
  assert.deepEqual(await w.reserved(), [2, 0]);
});

test("rate limits count an IPv6 /64 as one caller", () => {
  assert.equal(rateKey("203.0.113.9"), "203.0.113.9");
  assert.equal(rateKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
  assert.equal(rateKey("2001:0db8:0001:0002::1"), "2001:db8:1:2::/64");
  assert.equal(rateKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(rateKey("::1"), "0:0:0:0::/64");
  assert.equal(rateKey("unknown"), "unknown");
});
