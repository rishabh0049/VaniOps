import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { VoiceClient } from "../../scripts/node/client.js";
import { smoke } from "../../scripts/node/smoke.js";
import { settings } from "../../src/vaniops/node/config.js";
import { createGateway } from "../../src/vaniops/node/gateway.js";

const token = "local-test";
const defaultPort = Number(process.env.VANIOPS_TEST_PORT ?? 0);
async function gateway(t: TestContext, env: NodeJS.ProcessEnv = {}, port = defaultPort) {
  const sample = settings({ENV: "test", LIVE_BACKEND: "fake", REPO_BACKEND: "memory",
    SHARED_TOKEN: token, FAKE_TIME_SCALE: "0", AUDIT_FLUSH_MS: "20", REPLY_QUIET_MS: "10",
    RESET_MIN_INTERVAL_S: "0", ...env}, "tests/node/nonexistent.env");
  const cfg = {...sample, allowed_origins: sample.allowed_origins + (port ? `,http://127.0.0.1:${port}` : "")};
  const app = await createGateway(cfg);
  const bound = await app.listen(port, "127.0.0.1");
  t.after(() => app.close());
  return {app, base: new URL(`http://127.0.0.1:${bound}`),
    origin: port ? `http://127.0.0.1:${bound}` : "http://localhost:8080"};
}

test("scripted audio commits exactly one order, audits it before speaking, and releases the demo", async (t) => {
  const {app, base, origin} = await gateway(t);
  const result = await smoke(base.href, token, "fake", false, origin);
  assert.match(String(result.work_order_no), /^WO-\d{4}-\d{5}$/);
  const rows = await app.service.sessions.repo.listEvents(result.session_id);
  assert.equal(rows.filter((row) => row.type === "ledger.updated").length, 1);
  assert.equal(rows.filter((row) => row.type === "demo.released").length, 1);
  assert.equal((await app.service.sessions.repo.getWorkOrder(String(result.work_order_no)))?.status, "VOIDED");
  assert.equal((await app.service.sessions.repo.getSpare("6205-2RS"))?.reserved, 0);
});

test("HTTP and WebSocket authorization, origin, message validation and frame size", async (t) => {
  const {base, origin} = await gateway(t);
  assert.equal((await fetch(new URL("/api/spares", base))).status, 401);
  assert.equal((await fetch(new URL("/api/spares", base), {headers: {Authorization: `Bearer ${token}`}})).status, 200);
  await assert.rejects(VoiceClient.connect(base, token, "https://untrusted.example"), /403/);
  const unauthorized = await VoiceClient.connect(base, "", origin);
  unauthorized.send({type: "session.start", asset_id: "DRV-07"});
  assert.equal((await unauthorized.next("error", 1000, false)).code, "BAD_TOKEN");
  const client = await VoiceClient.connect(base, token, origin);
  client.send({type: "unknown"});
  assert.equal((await client.next("error", 1000, false)).code, "BAD_MESSAGE");
  client.send({type: "session.start", asset_id: "DRV-07"});
  await client.next("session.ready");
  await client.next("turn.complete");
  client.send(Buffer.alloc(4097));
  assert.equal((await client.next("error", 1000, false)).message, "audio frame too large");
});

test("warmup adoption and reconnect stale the outstanding challenge without approving it", async (t) => {
  const {app, base, origin} = await gateway(t);
  const first = await VoiceClient.connect(base, token, origin);
  first.send({type: "session.prepare", asset_id: "DRV-07"});
  const prepared = await first.next("session.prepared");
  first.send({type: "session.start", asset_id: "DRV-07", prepared_id: prepared.prepared_id});
  const ready = await first.next("session.ready");
  await first.next("turn.complete");
  first.send({type: "text.send", text: "Housing se grinding aa rahi hai, next step kya hai?"});
  await first.next("turn.complete");
  const sid = String(ready.session_id);
  const rt = app.service.runtimes.get(sid)!;
  assert.equal(rt.gate.challenges().at(-1)?.status, "ARMED");
  first.ws.terminate();
  for (let tries = 0; app.service.claimed.has(sid) && tries < 40; tries++) await sleep(10);
  const second = await VoiceClient.connect(base, token, origin);
  second.send({type: "session.start", asset_id: "DRV-07", resume_session_id: sid});
  const resumed = await second.next("session.ready");
  assert.equal(resumed.session_id, sid);
  assert.equal(resumed.resumed, true);
  assert.equal(rt.gate.challenges().at(-1)?.status, "STALE");
  assert.equal((await app.service.sessions.repo.getSession(sid))?.isolation["DRV-07"], undefined);
});

test("a typed approval cannot create an order without a bound, resolved challenge", async (t) => {
  const {app, base, origin} = await gateway(t);
  const client = await VoiceClient.connect(base, token, origin);
  client.send({type: "session.start", asset_id: "DRV-07", demo: true});
  const ready = await client.next("session.ready");
  await client.next("turn.complete");
  const sid = String(ready.session_id);
  client.send({type: "text.send", text: "haan"});
  await client.next("turn.complete");
  const rt = app.service.runtimes.get(sid)!;
  const result = await rt.call("open_work_order", {challenge_id: "invented", part_code: "6205-2RS",
    fault_summary: "An unapproved reservation"}, "test");
  assert.equal(result.code, "ISOLATION_ACK_MISSING");
  assert.equal((await app.service.sessions.repo.getSpare("6205-2RS"))?.reserved, 0);
});
