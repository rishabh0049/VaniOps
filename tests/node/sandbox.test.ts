import assert from "node:assert/strict";
import test from "node:test";
import { demoSession, listenHost, settings } from "../../src/vaniops/node/config.js";
import { createGateway } from "../../src/vaniops/node/gateway.js";
import { requestIp } from "../../src/vaniops/node/net.js";

const env = {ENV: "dev", OPEN_SANDBOX: "true", LIVE_BACKEND: "fake", REPO_BACKEND: "memory", LOG_LEVEL: "ERROR"};
const make = (extra: Record<string, string> = {}) => settings({...env, ...extra}, "tests/node/nonexistent.env");

test("the public sandbox refuses anything that could cost money, keep data or need a secret", () => {
  for (const unsafe of [{LIVE_BACKEND: "adk"}, {REPO_BACKEND: "firestore"}, {SHARED_TOKEN: "x".repeat(32)}, {FIREBASE_PROJECT_ID: "p"}] as Record<string, string>[]) {
    assert.throws(() => make(unsafe), /OPEN_SANDBOX/);
  }
  const cfg = make({RENDER_EXTERNAL_URL: "https://demo.example"});
  assert.equal(listenHost(cfg), "0.0.0.0");
  assert.equal(cfg.allowed_origins, "https://demo.example");
  assert.equal(demoSession(cfg, false), true);
});

test("a sandbox visitor can supervise their own session but cannot administer or see other visitors", async (t) => {
  const app = await createGateway(make());
  t.after(() => app.close());
  const base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  const record = await app.service.create("DRV-07", true, {});
  const get = async (path: string) => (await fetch(base + path)).json() as Promise<Record<string, unknown>>;
  const post = (path: string, data: object) => fetch(base + path,
    {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(data)});

  assert.equal((await fetch(base + "/", {redirect: "manual"})).headers.get("location"), "/demo");
  assert.equal((await get("/api/whoami")).role, "supervisor");
  assert.equal((await get("/api/demo/config")).sandbox, true);
  assert.deepEqual((await get("/api/sessions")).sessions, []);
  assert.deepEqual((await get("/api/flags")).flags, []);
  assert.deepEqual((await get("/api/latency")).turns, []);
  assert.equal((await get(`/api/sessions/${record.session_id}`)).session_id, record.session_id);

  const permit = {asset_id: "DRV-07", issued_by: "Visitor", loto_key_no: "K-1"};
  assert.equal((await post("/api/permits", {...permit, session_id: record.session_id})).status, 200);
  assert.equal((await post("/api/permits", {...permit, plant: true})).status, 403);
  assert.equal((await post("/api/admin/kill", {on: true})).status, 403);
  assert.equal((await post("/api/admin/reset-demo", {confirm: true})).status, 403);
  assert.equal((await fetch(base + "/metrics")).status, 403);
});

test("the edge's client address header is used only when configured and only when it is an address", () => {
  const req = {socket: {remoteAddress: "10.0.0.1"}, headers: {"cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.4"}};
  assert.equal(requestIp(req, {client_ip_header: "CF-Connecting-IP", trusted_proxy_hops: 0}), "203.0.113.9");
  assert.equal(requestIp(req, {client_ip_header: null, trusted_proxy_hops: 1}), "198.51.100.4");
  assert.equal(requestIp({...req, headers: {"cf-connecting-ip": "nonsense"}}, {client_ip_header: "cf-connecting-ip", trusted_proxy_hops: 0}), "10.0.0.1");
});

test("one address cannot flood the API, and reads and writes are counted apart", async (t) => {
  const app = await createGateway(make({MAX_API_READS_PER_MINUTE: "3", MAX_API_WRITES_PER_MINUTE: "2"}));
  t.after(() => app.close());
  const base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  const write = () => fetch(base + "/api/permits", {method: "POST", headers: {"Content-Type": "application/json"}, body: "{}"});
  const read = () => fetch(base + "/api/whoami");

  assert.deepEqual([(await write()).status, (await write()).status, (await write()).status], [422, 422, 429]);
  assert.deepEqual([(await read()).status, (await read()).status, (await read()).status, (await read()).status], [200, 200, 200, 429]);
  assert.equal((await fetch(base + "/healthz")).status, 200); // the platform's health check is never limited
});
