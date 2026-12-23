import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { allows, Authenticator, isRole, type Role } from "../../src/vaniops/node/auth.js";
import { isPublicBuild, settings, type Settings } from "../../src/vaniops/node/config.js";
import { securityHeaders } from "../../src/vaniops/node/gateway.js";
import { Metrics } from "../../src/vaniops/node/metrics.js";
import { clientIp, identityKey } from "../../src/vaniops/node/net.js";
import { CircuitBreaker, retry } from "../../src/vaniops/node/resilience.js";
import { FakeLive } from "../../src/vaniops/node/live.js";
import { log, redactUrl, setLogLevel } from "../../src/vaniops/node/util.js";
import { gateway, S1_TEXT, scenario, TOKEN } from "./gateway-harness.js";

const noFile = "tests/node/nonexistent.env";
const cfg = (env: NodeJS.ProcessEnv = {}): Settings => settings({ENV: "test", ...env}, noFile);

// ---- real client address behind a proxy
const connectSources = (csp: string | null) => csp?.split("; ").find((rule) => rule.startsWith("connect-src "));
const signInSources = "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com";

test("clientIp trusts only the entries the configured proxies appended", () => {
  assert.equal(clientIp("10.0.0.1", undefined, 0), "10.0.0.1");
  assert.equal(clientIp("10.0.0.1", "203.0.113.7", 0), "10.0.0.1"); // no proxy configured: the header is ignored
  assert.equal(clientIp("10.0.0.1", "203.0.113.7", 1), "203.0.113.7");
  assert.equal(clientIp("10.0.0.1", "198.51.100.9, 203.0.113.7", 1), "203.0.113.7"); // a forged left entry is never used
  assert.equal(clientIp("10.0.0.1", "203.0.113.7, 35.191.0.1", 2), "203.0.113.7");
  assert.equal(clientIp("10.0.0.1", "203.0.113.7", 2), "10.0.0.1"); // header shorter than the proxy chain: bypassed proxy
  assert.equal(clientIp("10.0.0.1", ["1.1.1.1", "203.0.113.7"], 1), "203.0.113.7");
  assert.equal(clientIp("10.0.0.1", "not-an-address", 1), "10.0.0.1");
  assert.equal(clientIp("10.0.0.1", "203.0.113.7:51234", 1), "203.0.113.7");
  assert.equal(clientIp("10.0.0.1", "[2001:db8::1]:443", 1), "2001:db8::1");
  assert.equal(clientIp("10.0.0.1", "::ffff:203.0.113.7", 1), "203.0.113.7");
  assert.equal(clientIp("::ffff:10.0.0.1", undefined, 0), "10.0.0.1");
  assert.equal(clientIp(undefined, undefined, 0), "unknown");
  assert.equal(clientIp("10.0.0.1", "", 1), "10.0.0.1");
});

test("identity keys are stable, fixed length and do not contain the address", () => {
  assert.equal(identityKey("ip:203.0.113.7"), identityKey("ip:203.0.113.7"));
  assert.notEqual(identityKey("ip:203.0.113.7"), identityKey("ip:203.0.113.8"));
  assert.match(identityKey("uid:abc"), /^[0-9a-f]{32}$/);
});

// ---- authentication and roles
const PROJECT = "plant-test";
const pair = await generateKeyPair("RS256");
const stranger = await generateKeyPair("RS256");
const keys = createLocalJWKSet({keys: [{...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig"}]});
const now = () => Math.floor(Date.now() / 1000);

interface Options { key?: CryptoKey; aud?: string; iss?: string; exp?: string | number; alg?: string }
async function idToken(claims: Record<string, unknown>, {key = pair.privateKey, aud = PROJECT,
  iss = `https://securetoken.google.com/${PROJECT}`, exp = "1h"}: Options = {}) {
  return new SignJWT({auth_time: now() - 30, ...claims})
    .setProtectedHeader({alg: "RS256", kid: "k1"}).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(key);
}
const user = (role: unknown, sub = "u1", extra: Record<string, unknown> = {}) => idToken({sub, role, ...extra});
const authenticator = (env: NodeJS.ProcessEnv = {}) =>
  new Authenticator(cfg({FIREBASE_PROJECT_ID: PROJECT, ...env}), {keys});

test("a valid Firebase token gives the caller's id, name and role", async () => {
  const auth = authenticator();
  const result = await auth.authenticate(await user("supervisor", "u-42", {name: "Asha Rao", email: "asha@plant.example"}));
  assert.deepEqual(result, {ok: true, principal: {uid: "u-42", role: "supervisor", name: "Asha Rao", via: "firebase"}});
  const byEmail = await auth.authenticate(await user("worker", "u-43", {email: "ravi@plant.example"}));
  assert.equal(byEmail.ok && byEmail.principal.name, "ravi@plant.example");
  const byId = await auth.authenticate(await user("admin", "u-44"));
  assert.equal(byId.ok && byId.principal.name, "u-44");
  const long = await auth.authenticate(await user("worker", "u-45", {name: "x".repeat(200)}));
  assert.equal(long.ok && long.principal.name.length, 80);
  assert.ok(auth.firebase);
});

test("a token without a valid role is recognised but gets no access", async () => {
  const auth = authenticator();
  assert.deepEqual(await auth.authenticate(await user(undefined)), {ok: false, reason: "no_role"});
  assert.deepEqual(await auth.authenticate(await user("root")), {ok: false, reason: "no_role"});
  assert.deepEqual(await auth.authenticate(await user(["admin"])), {ok: false, reason: "no_role"});
});

test("forged, expired, mis-addressed and malformed tokens are rejected", async () => {
  const auth = authenticator();
  const invalid = {ok: false, reason: "invalid"};
  assert.deepEqual(await auth.authenticate(await idToken({sub: "u1", role: "admin"}, {key: stranger.privateKey})), invalid);
  assert.deepEqual(await auth.authenticate(await idToken({sub: "u1", role: "admin"}, {aud: "other-project"})), invalid);
  assert.deepEqual(await auth.authenticate(await idToken({sub: "u1", role: "admin"}, {iss: "https://securetoken.google.com/other"})), invalid);
  assert.deepEqual(await auth.authenticate(await idToken({sub: "u1", role: "admin"}, {exp: now() - 3600})), invalid);
  assert.deepEqual(await auth.authenticate(await idToken({role: "admin"})), invalid); // no subject
  assert.deepEqual(await auth.authenticate(await idToken({sub: "", role: "admin"})), invalid);
  assert.deepEqual(await auth.authenticate(await idToken({sub: "u1", role: "admin", auth_time: now() + 3600})), invalid);
  assert.deepEqual(await auth.authenticate(await idToken({sub: "u1", role: "admin", auth_time: "yesterday"})), invalid);
  const hs = await new SignJWT({sub: "u1", role: "admin", auth_time: now() - 5}).setProtectedHeader({alg: "HS256", kid: "k1"})
    .setIssuer(`https://securetoken.google.com/${PROJECT}`).setAudience(PROJECT).setExpirationTime("1h")
    .sign(new TextEncoder().encode("a-shared-secret-that-is-long-enough-for-hs256"));
  assert.deepEqual(await auth.authenticate(hs), invalid); // algorithm confusion
  assert.deepEqual(await auth.authenticate("aaaa.bbbb.cccc"), invalid);
  assert.deepEqual(await auth.authenticate("not-a-token"), invalid);
  assert.deepEqual(await auth.authenticate(""), {ok: false, reason: "missing"});
  assert.deepEqual(await auth.authenticate(undefined), {ok: false, reason: "missing"});
});

test("the shared token still works as an administrator and wrong ones do not", async () => {
  const auth = authenticator({SHARED_TOKEN: "shared-secret-token"});
  assert.deepEqual(await auth.authenticate("shared-secret-token"),
    {ok: true, principal: {uid: "shared-token", role: "admin", name: "shared-token", via: "token"}});
  assert.deepEqual(await auth.authenticate("shared-secret-tokeX"), {ok: false, reason: "invalid"});
  assert.deepEqual(await auth.authenticate(null), {ok: false, reason: "missing"});
});

test("an open dev server grants admin only when nothing is configured and it is not production", async () => {
  const open = new Authenticator(cfg());
  assert.deepEqual(await open.authenticate(null), {ok: true, principal: {uid: "dev", role: "admin", name: "dev", via: "dev"}});
  assert.equal((await new Authenticator({...cfg(), env: "prod"}).authenticate(null)).ok, false);
  // Configuring Firebase closes the dev shortcut even outside production.
  assert.deepEqual(await authenticator().authenticate(null), {ok: false, reason: "missing"});
});

test("role ranks", () => {
  const as = (role: Role) => ({uid: "x", role, name: "x", via: "firebase" as const});
  assert.ok(allows(as("worker"), "worker") && !allows(as("worker"), "supervisor") && !allows(as("worker"), "admin"));
  assert.ok(allows(as("supervisor"), "worker") && allows(as("supervisor"), "supervisor") && !allows(as("supervisor"), "admin"));
  assert.ok(allows(as("admin"), "worker") && allows(as("admin"), "supervisor") && allows(as("admin"), "admin"));
  assert.ok(isRole("admin") && !isRole("toString") && !isRole(undefined) && !isRole(3));
});

// ---- metrics
test("metrics render the Prometheus text format with escaped labels", () => {
  const m = new Metrics();
  m.inc("demo_total", "A counter.", {route: 'a"b\\c\nd'});
  m.inc("demo_total", "A counter.", {route: 'a"b\\c\nd'}, 2);
  m.inc("plain_total", "No labels.");
  m.gauge("demo_gauge", "A gauge.", () => 3);
  m.gauge("demo_series", "Labelled gauge.", () => [[{kind: "a"}, 1], [{kind: "b"}, Number.NaN]]);
  m.observe("demo_seconds", "A histogram.", 0.02, {route: "x"}, [0.01, 0.05]);
  m.observe("demo_seconds", "A histogram.", 0.2, {route: "x"}, [0.01, 0.05]);
  const text = m.render();
  assert.match(text, /# TYPE demo_total counter\ndemo_total\{route="a\\"b\\\\c\\nd"\} 3\n/);
  assert.match(text, /plain_total 1\n/);
  assert.match(text, /# TYPE demo_gauge gauge\ndemo_gauge 3\n/);
  assert.match(text, /demo_series\{kind="a"\} 1\ndemo_series\{kind="b"\} 0\n/);
  assert.match(text, /demo_seconds_bucket\{route="x",le="0.01"\} 0\n/);
  assert.match(text, /demo_seconds_bucket\{route="x",le="0.05"\} 1\n/);
  assert.match(text, /demo_seconds_bucket\{route="x",le="\+Inf"\} 2\n/);
  assert.match(text, /demo_seconds_sum\{route="x"\} 0.22\n/);
  assert.match(text, /demo_seconds_count\{route="x"\} 2\n/);
  assert.equal(m.value("demo_total", {route: 'a"b\\c\nd'}), 3);
  assert.equal(m.value("missing_total"), 0);
});

// ---- resilience
test("circuit breaker opens after repeated failures and tries again after the cooldown", () => {
  let clock = 0;
  const breaker = new CircuitBreaker(3, 1000, () => clock);
  assert.equal(breaker.state, "closed");
  breaker.failure(); breaker.failure();
  assert.equal(breaker.state, "closed");
  breaker.success();
  assert.equal(breaker.consecutiveFailures, 0);
  breaker.failure(); breaker.failure(); breaker.failure();
  assert.equal(breaker.state, "open");
  assert.ok(breaker.isOpen);
  clock = 999;
  assert.equal(breaker.state, "open");
  clock = 1000;
  assert.equal(breaker.state, "half_open");
  breaker.failure(); // the probe fails: open again for a full cooldown
  assert.equal(breaker.state, "open");
  clock = 1999;
  assert.equal(breaker.state, "open");
  clock = 2000;
  breaker.success();
  assert.equal(breaker.state, "closed");
});

test("retry backs off with jitter, gives up after the last attempt, and stops early on request", async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); };
  let calls = 0;
  assert.equal(await retry(async (n) => { calls++; if (n < 3) throw new Error("down"); return "ok"; },
    {attempts: 4, baseMs: 100, sleep, random: () => 0.5}), "ok");
  assert.equal(calls, 3);
  assert.deepEqual(waits, [50, 100]); // 0.5 * 100 * 2^0, then 0.5 * 100 * 2^1
  calls = 0;
  await assert.rejects(retry(async () => { calls++; throw new Error("still down"); }, {attempts: 3, baseMs: 10, sleep, random: () => 1}), /still down/);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(retry(async () => { calls++; throw new Error("gone"); }, {attempts: 5, baseMs: 10, sleep, stop: () => true}), /gone/);
  assert.equal(calls, 1);
  assert.equal(await retry(async () => 7, {attempts: 1, baseMs: 0}), 7);
});

// ---- logging
test("log lines are JSON with Cloud Logging fields, honour the level and redact URLs", (t) => {
  const written: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    if (text.includes("production-test-line")) written.push(text);
    return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
  });
  setLogLevel("INFO");
  log("DEBUG", "production-test-line debug");
  log("INFO", "production-test-line info", {request_id: "req-1", trace: "projects/p/traces/abc"});
  setLogLevel("nonsense"); // unknown names keep the current level
  log("DEBUG", "production-test-line still hidden");
  assert.equal(written.length, 1);
  const line = JSON.parse(written[0]) as Record<string, unknown>;
  assert.equal(line.severity, "INFO");
  assert.equal(line.message, "production-test-line info");
  assert.equal(line.msg, line.message);
  assert.equal(line["logging.googleapis.com/trace"], "projects/p/traces/abc");
  assert.deepEqual(line.ctx, {request_id: "req-1"});
  assert.match(String(line.time), /^\d{4}-\d\d-\d\dT/);
  setLogLevel(cfg().log_level);
  assert.equal(redactUrl("/api/sessions?token=abc&after_seq=3", ["token"]), "/api/sessions?token=%5Bredacted%5D&after_seq=3");
  assert.equal(redactUrl("/healthz", ["token"]), "/healthz");
});

test("security headers: HSTS only in production, identity origins only when sign-in is set up", () => {
  const prod = settings({ENV: "prod", SHARED_TOKEN: "x".repeat(24), DAILY_MAX_SPEND_USD: "2", DAILY_MAX_AUDIO_MINUTES: "60",
    ALLOWED_ORIGINS: "https://vaniops.example", REPO_BACKEND: "firestore", LIVE_BACKEND: "adk",
    PRICING_FILE: "data/config/pricing.yaml"}, noFile);
  assert.match(securityHeaders(prod)["Strict-Transport-Security"], /max-age=63072000/);
  assert.equal(securityHeaders(cfg())["Strict-Transport-Security"], undefined);
  assert.equal(connectSources(securityHeaders(cfg())["Content-Security-Policy"]), "connect-src 'self'");
  const csp = securityHeaders(cfg({FIREBASE_PROJECT_ID: PROJECT, FIREBASE_WEB_API_KEY: "AIzaTestWebKey"}))["Content-Security-Policy"];
  assert.equal(connectSources(csp), signInSources);
  assert.match(csp, /frame-ancestors 'none'/);
});

test("the public sandbox rules apply to production only, and only when asked for", () => {
  assert.equal(isPublicBuild(cfg()), false);
  assert.equal(isPublicBuild({...cfg(), env: "prod"}), true);
  assert.equal(isPublicBuild({...cfg(), env: "prod", public_demo: false}), false);
});

// ---- the gateway, end to end
const firebase = {FIREBASE_PROJECT_ID: PROJECT, FIREBASE_WEB_API_KEY: "AIzaTestWebKey"};
const withKeys = (c: Settings) => new Authenticator(c, {keys});
const secured = (extra: NodeJS.ProcessEnv = {}) => ({env: {...firebase, ...extra}, auth: withKeys});

test("roles decide who can read, approve and administer", async (t) => {
  const gw = await gateway(t, secured());
  const worker = await user("worker", "w1", {name: "Worker One"});
  const supervisor = await user("supervisor", "s1", {name: "Asha Rao"});
  const admin = await user("admin", "a1");
  const nobody = await user(undefined, "n1");

  assert.equal((await gw.http("/api/whoami", {token: worker})).json.role, "worker");
  assert.deepEqual((await gw.http("/api/whoami", {token: TOKEN})).json,
    {uid: "shared-token", role: "admin", name: "shared-token", via: "token", client_ip: "127.0.0.1"});
  assert.equal((await gw.http("/api/whoami", {token: null})).status, 401);
  assert.equal((await gw.http("/api/whoami", {token: nobody})).status, 403);
  assert.equal((await gw.http("/api/whoami", {token: null, query: {token: worker}})).status, 401); // never from the URL

  assert.equal((await gw.http("/api/sessions", {token: worker})).status, 403);
  assert.equal((await gw.http("/api/sessions", {token: supervisor})).status, 200);
  assert.equal((await gw.http("/api/spares", {token: worker})).status, 403);
  assert.equal((await gw.http("/api/usage/today", {token: supervisor})).status, 200);
  assert.equal((await gw.http("/metrics", {token: supervisor})).status, 403);
  assert.equal((await gw.http("/metrics", {token: admin})).status, 200);
  assert.equal((await gw.http("/api/admin/kill", {token: supervisor, body: {on: true}})).status, 403);
  assert.equal(gw.app.service.caps.kill, false);
  assert.equal((await gw.http("/api/admin/kill", {token: admin, body: {on: true}})).status, 200);
  assert.equal(gw.app.service.caps.kill, true);
  assert.equal((await gw.http("/api/admin/kill", {token: admin, body: {on: false}})).status, 200);
  assert.equal((await gw.http("/api/admin/reset-demo", {token: supervisor, body: {confirm: true}})).status, 403);
  const refused = await gw.http("/api/permits", {token: worker, body: {asset_id: "DRV-07", issued_by: "x", loto_key_no: "K", session_id: "S-x"}});
  assert.equal(refused.status, 403);
  assert.equal(refused.json.error.code, "FORBIDDEN");
  assert.match(refused.json.error.request_id, /^req-/);
  assert.equal((await gw.http("/api/flags/f-1/ack", {token: worker, method: "POST", body: {}})).status, 403);
});

test("a worker connects over the WebSocket, an account without a role does not", async (t) => {
  const gw = await gateway(t, secured());
  const c = await gw.connect();
  const ready = await c.start("DRV-07", await user("worker", "w1"));
  assert.equal(ready.type, "session.ready");
  const record = await gw.repo.getSession(String(ready.session_id));
  assert.equal(record?.owner_uid, "w1");
  const events = await gw.events(String(ready.session_id));
  const started = events.find((event) => event.type === "session.started")!;
  assert.equal(started.data.owner_uid, "w1");
  assert.equal(started.data.role, "worker");
  assert.equal(started.data.auth, "firebase");

  const denied = await gw.connect();
  const error = await denied.start("DRV-07", await user(undefined, "n1"));
  assert.equal(error.code, "FORBIDDEN");
  assert.equal(await denied.waitClosed(), 1008);

  const forged = await gw.connect();
  assert.equal((await forged.start("DRV-07", await idToken({sub: "x", role: "admin"}, {key: stranger.privateKey}))).code, "BAD_TOKEN");
  assert.equal(await forged.waitClosed(), 1008);
});

test("guesses from a shared address lock out the shared token but not a signed-in colleague", async (t) => {
  const gw = await gateway(t, secured({MAX_AUTH_FAILURES_PER_MINUTE: "2"}));
  for (let i = 0; i < 2; i++) assert.equal((await gw.http("/api/whoami", {token: "guess"})).status, 401);
  assert.equal((await gw.http("/api/whoami", {token: TOKEN})).status, 429);
  const worker = await user("worker", "w1");
  assert.equal((await gw.http("/api/whoami", {token: worker})).status, 200);
  assert.equal((await (await gw.connect()).start("DRV-07", worker)).type, "session.ready");
});

test("a supervisor approves by their own name, and never their own session", async (t) => {
  const gw = await gateway(t, secured());
  const worker = await gw.connect();
  const sid = String((await worker.start("DRV-07", await user("worker", "w1"))).session_id);
  const body = (extra: Record<string, unknown> = {}) => ({asset_id: "DRV-07", issued_by: "typed by someone", loto_key_no: "K-42", session_id: sid, ...extra});
  const asha = await user("supervisor", "s1", {name: "Asha Rao"});
  const permit = await gw.http("/api/permits", {token: asha, body: body()});
  assert.equal(permit.status, 200, permit.text);
  assert.equal(permit.json.issued_by, "Asha Rao"); // the signed-in name, not the typed one
  const issued = (await gw.events(sid)).find((event) => event.type === "permit.issued")!;
  assert.deepEqual([issued.data.by_uid, issued.data.by_role], ["s1", "supervisor"]);

  // A supervisor who opened this session cannot approve it.
  const own = await gw.connect();
  const ownSid = String((await own.start("DRV-07", await user("supervisor", "s2", {name: "Ben Iyer"}))).session_id);
  const denied = await gw.http("/api/permits", {token: await user("supervisor", "s2", {name: "Ben Iyer"}), body: body({session_id: ownSid})});
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error.code, "SELF_APPROVAL");
  assert.equal((await gw.http("/api/permits", {token: asha, body: body({session_id: ownSid})})).status, 200);
  assert.equal((await gw.http(`/api/permits/DRV-07/revoke`, {token: asha, body: {by: "typed", session_id: ownSid}})).status, 200);
  assert.equal((await gw.events(ownSid)).find((event) => event.type === "permit.revoked")!.data.by, "Asha Rao");

  // The shared token keeps working as before: the typed name is used.
  const legacy = await gw.http("/api/permits", {body: body({issued_by: "Sam"})});
  assert.equal(legacy.json.issued_by, "Sam");
});

test("session limits are counted per signed-in user", async (t) => {
  const gw = await gateway(t, secured({MAX_SESSIONS_PER_IP_PER_HOUR: "1"}));
  const first = await gw.connect();
  assert.equal((await first.start("DRV-07", await user("worker", "w1"))).type, "session.ready");
  const again = await gw.connect();
  assert.equal((await again.start("DRV-07", await user("worker", "w1"))).code, "RATE_LIMITED");
  assert.equal(await again.waitClosed(), 1013);
  const other = await gw.connect();
  assert.equal((await other.start("DRV-07", await user("worker", "w2"))).type, "session.ready");
  assert.equal(gw.app.service.metrics.value("vaniops_admission_refusals_total", {code: "RATE_LIMITED"}), 1);
});

test("behind a trusted proxy, limits follow the client address from X-Forwarded-For", async (t) => {
  const gw = await gateway(t, {env: {TRUSTED_PROXY_HOPS: "1", MAX_SESSIONS_PER_IP_PER_HOUR: "1"}});
  const from = async (forwarded: string) => (await (await gw.connect(undefined, {"X-Forwarded-For": forwarded})).start()).type;
  assert.equal(await from("203.0.113.1"), "session.ready");
  assert.equal(await from("203.0.113.2"), "session.ready"); // a different client behind the same proxy
  assert.equal(await from("203.0.113.1"), "error"); // the same client again
  assert.equal(await from("198.51.100.99, 203.0.113.1"), "error"); // a forged first entry changes nothing
});

test("without a trusted proxy the header is ignored, so it cannot be used to dodge limits", async (t) => {
  const gw = await gateway(t, {env: {MAX_SESSIONS_PER_IP_PER_HOUR: "1"}});
  const from = async (forwarded: string) => (await (await gw.connect(undefined, {"X-Forwarded-For": forwarded})).start()).type;
  assert.equal(await from("203.0.113.1"), "session.ready");
  assert.equal(await from("203.0.113.2"), "error");
});

// ---- the voice model going away
class Flaky extends FakeLive {
  constructor(private readonly down: boolean) { super(scenario(), 0); }
  override async open() { if (this.down) throw new Error("upstream unavailable"); }
}

test("a failed model connection is retried and the worker never notices", async (t) => {
  let calls = 0;
  const gw = await gateway(t, {env: {LIVE_RETRY_BASE_MS: "0"}, factory: () => new Flaky(++calls === 1)});
  const ready = await (await gw.connect()).start();
  assert.equal(ready.type, "session.ready");
  assert.equal(calls, 2);
  const {metrics, breaker} = gw.app.service;
  assert.equal(metrics.value("vaniops_live_connect_total", {result: "error"}), 1);
  assert.equal(metrics.value("vaniops_live_connect_total", {result: "ok"}), 1);
  assert.equal(breaker.state, "closed");
});

test("when the model stays down the worker is told plainly, the breaker opens, and it recovers", async (t) => {
  const realNow = performance.now.bind(performance);
  let skew = 0;
  t.mock.method(performance, "now", () => realNow() + skew);
  let calls = 0;
  let down = true;
  const gw = await gateway(t, {env: {LIVE_RETRY_BASE_MS: "0", LIVE_BREAKER_THRESHOLD: "2", LIVE_BREAKER_COOLDOWN_MS: "30000",
    MAX_SESSIONS_PER_IP_PER_HOUR: "50", MAX_SESSIONS_PER_HOUR: "50"}, factory: () => { calls++; return new Flaky(down); }});
  const first = await (await gw.connect()).start();
  assert.equal(first.code, "MODEL_UNAVAILABLE");
  assert.match(String(first.message), /supervisor/);
  assert.equal(calls, 2); // two attempts
  assert.equal(gw.app.service.breaker.state, "open");
  assert.equal((await gw.repo.listSessions()).at(0)?.status, "ended"); // nothing left half open

  const blocked = await (await gw.connect()).start();
  assert.equal(blocked.code, "MODEL_UNAVAILABLE");
  assert.equal(calls, 2); // refused at the door: the model is not contacted
  assert.equal(gw.app.service.metrics.value("vaniops_admission_refusals_total", {code: "MODEL_UNAVAILABLE"}), 1);

  skew += 31_000;
  down = false;
  assert.equal(gw.app.service.breaker.state, "half_open");
  assert.equal((await (await gw.connect()).start()).type, "session.ready");
  assert.equal(gw.app.service.breaker.state, "closed");
});

// ---- operations
test("readiness follows the database and drain state; liveness does not", async (t) => {
  const gw = await gateway(t, {env: {HEALTH_CACHE_MS: "0"}});
  assert.deepEqual((await gw.http("/readyz", {token: null})).json, {status: "ok"});
  gw.repo.ping = async () => false;
  const down = await gw.http("/readyz", {token: null});
  assert.deepEqual([down.status, down.json.status], [503, "unavailable"]);
  assert.equal((await gw.http("/healthz", {token: null})).status, 200);
  gw.repo.ping = async () => true;
  assert.equal((await gw.http("/readyz", {token: null})).status, 200);
  gw.repo.ping = async () => { throw new Error("firestore unavailable"); };
  assert.equal((await gw.http("/readyz", {token: null})).status, 503);
  gw.app.service.draining = true;
  assert.equal((await gw.http("/readyz", {token: null})).json.status, "draining");
  await assert.rejects(gw.connect(), /503/); // a draining instance takes no new voice sessions
});

test("readiness is cached so probes do not hit the database each time", async (t) => {
  const gw = await gateway(t, {env: {HEALTH_CACHE_MS: "60000"}});
  let pings = 0;
  gw.repo.ping = async () => { pings++; return true; };
  await gw.http("/readyz", {token: null});
  await gw.http("/readyz", {token: null});
  await gw.http("/readyz", {token: null});
  assert.equal(pings, 1);
});

test("every response carries a request id, which is also in error bodies", async (t) => {
  const gw = await gateway(t);
  const plain = await gw.http("/healthz", {token: null});
  assert.match(plain.headers.get("x-request-id") ?? "", /^req-[0-9a-f]{12}$/);
  const url = new URL("/healthz", gw.base);
  const echoed = await fetch(url, {headers: {"X-Request-Id": "trace-abc.123_xyz"}});
  assert.equal(echoed.headers.get("x-request-id"), "trace-abc.123_xyz");
  const unsafe = await fetch(url, {headers: {"X-Request-Id": "bad id\twith spaces"}});
  assert.match(unsafe.headers.get("x-request-id") ?? "", /^req-/);
  const missing = await gw.http("/api/work-orders/WO-0", {});
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.request_id, missing.headers.get("x-request-id"));
});

test("Prometheus metrics cover requests, sessions, turns and health", async (t) => {
  const gw = await gateway(t);
  const c = await gw.connect();
  await c.start();
  await c.say(S1_TEXT);
  await gw.http("/api/spares");
  const json = await gw.http("/metrics?format=prometheus");
  assert.equal(json.status, 200);
  assert.match(json.headers.get("content-type") ?? "", /^text\/plain; version=0\.0\.4/);
  const again = (await gw.http("/metrics", {query: {format: "prometheus"}})).text;
  for (const expected of [
    /^vaniops_sessions_active 1$/m, /^vaniops_sessions_started_total 1$/m, /^vaniops_turns_total [2-9]$/m,
    /^vaniops_live_breaker_state 0$/m, /^vaniops_draining 0$/m, /^vaniops_kill_switch 0$/m,
    /^vaniops_http_requests_total\{method="GET",route="api\/spares",status="200"\} 1$/m,
    /^vaniops_http_requests_total\{method="GET",route="metrics",status="200"\} 1$/m,
    /^vaniops_http_request_duration_seconds_count\{route="api\/spares"\} 1$/m,
    /^vaniops_turn_overhead_seconds_count \d+$/m, /^vaniops_ws_upgrades_total\{result="ok"\} 1$/m,
    /^process_resident_memory_bytes \d+$/m, /^vaniops_event_loop_delay_p99_seconds [\d.e-]+$/m,
    /^# TYPE vaniops_http_request_duration_seconds histogram$/m,
  ]) assert.match(again, expected);
  assert.ok(!again.includes(TOKEN));
  const accept = await fetch(new URL("/metrics", gw.base), {headers: {Authorization: `Bearer ${TOKEN}`, Accept: "text/plain"}});
  assert.match(await accept.text(), /^# HELP /);
  const summary = (await gw.http("/metrics")).json;
  assert.equal(summary.gauges.live_breaker, "closed");
  assert.equal(summary.gauges.draining, false);
});

test("the sign-in page learns its settings from /config.json, which holds no secrets", async (t) => {
  const open = await gateway(t);
  const plain = await open.http("/config.json", {token: null});
  assert.deepEqual(plain.json, {auth: {firebase: null, shared_token: true}});
  assert.ok(!plain.text.includes(TOKEN));
  assert.equal(connectSources(plain.headers.get("content-security-policy")), "connect-src 'self'");
  const gw = await gateway(t, secured());
  const config = await gw.http("/config.json", {token: null});
  assert.deepEqual(config.json, {auth: {firebase: {apiKey: "AIzaTestWebKey", projectId: PROJECT}, shared_token: true}});
  assert.ok(!config.text.includes(TOKEN));
  assert.equal(connectSources(config.headers.get("content-security-policy")), signInSources);
  const login = await fetch(new URL("/login", gw.base));
  assert.equal(login.status, 200);
  assert.match(await login.text(), /<title>[^<]*sign in/i);
});

test("access logs carry the request id and never the token", async (t) => {
  const lines: Record<string, any>[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const original = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    if (text.includes('"[http] request"')) lines.push(JSON.parse(text));
    return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
  });
  const gw = await gateway(t, {env: {LOG_LEVEL: "INFO"}});
  const response = await fetch(new URL(`/api/spares?token=${TOKEN}`, gw.base), {headers: {Authorization: `Bearer ${TOKEN}`}});
  await response.text();
  await new Promise((done) => setTimeout(done, 50)); // the line is written when the socket closes
  const line = lines.find((entry) => String(entry.ctx.path).startsWith("/api/spares"))!;
  assert.ok(line, "an access log line was written");
  assert.equal(line.ctx.request_id, response.headers.get("x-request-id"));
  assert.equal(line.ctx.status, 200);
  assert.equal(line.ctx.route, "api/spares");
  assert.equal(line.ctx.uid, "shared-token");
  assert.ok(!JSON.stringify(line).includes(TOKEN));
  assert.ok(String(line.ctx.path).includes("redacted"));
});

test("shutting down tells each client to reconnect and closes politely", async (t) => {
  const gw = await gateway(t);
  const c = await gw.connect();
  await c.start();
  const notice = c.until((m) => m.type === "session.closing");
  await gw.app.close();
  assert.equal((await notice).reason, "server_restart");
  assert.equal(await c.waitClosed(), 1001);
  // The session is left resumable, not ended, so another instance can pick it up.
  const record = (await gw.repo.listSessions())[0];
  assert.equal(record.status, "disconnected");
});

test("an unresponsive client cannot hold up shutdown", async (t) => {
  const gw = await gateway(t);
  const c = await gw.connect();
  await c.start();
  c.ws.pause(); // never reads the close frame
  const started = Date.now();
  await gw.app.close();
  assert.ok(Date.now() - started < 3000);
});

// ---- housekeeping that must not slow session start
test("abandoned sessions are released by a throttled background sweep, never by session start", async (t) => {
  const realNow = performance.now.bind(performance);
  let skew = 0;
  t.mock.method(performance, "now", () => realNow() + skew);
  const gw = await gateway(t, {env: {DEMO_SWEEP_STALE_S: "0", SWEEP_INTERVAL_S: "30", MAX_CONCURRENT_SESSIONS: "20",
    MAX_SESSIONS_PER_HOUR: "100", MAX_SESSIONS_PER_IP_PER_HOUR: "100"}});
  const statusOf = async (id: string) => (await gw.repo.getSession(id))?.status;
  const until = async (check: () => Promise<boolean>) => { for (let i = 0; i < 60 && !await check(); i++) await sleep(50); };

  await (await gw.connect()).start(); // the first start uses this instance's first sweep, which finds nothing
  const lost = await gw.connect();
  const lostId = String((await lost.start()).session_id);
  lost.ws.terminate(); // abandoned without session.end
  await until(async () => await statusOf(lostId) === "disconnected");
  await sleep(20);

  await (await gw.connect()).start();
  await sleep(300);
  assert.equal(await statusOf(lostId), "disconnected"); // starting a session within the interval does not sweep

  skew += 31_000;
  await (await gw.connect()).start();
  await until(async () => await statusOf(lostId) === "ended");
  assert.equal(await statusOf(lostId), "ended");
});

// ---- findings from the independent review: each of these failed before it was fixed
import net from "node:net";
import { requestUrl } from "../../src/vaniops/node/util.js";
import { Caps } from "../../src/vaniops/node/caps.js";
import { MemoryRepository } from "../../src/vaniops/node/repository.js";

const rawRequest = (port: number, text: string, {reset = false}: {reset?: boolean} = {}) => new Promise<string>((resolve) => {
  const socket = net.connect(port, "127.0.0.1", () => socket.write(text));
  let data = "";
  socket.on("data", (chunk) => { data += chunk; if (reset) socket.resetAndDestroy(); });
  socket.on("error", () => {});
  socket.on("close", () => resolve(data.split("\r\n")[0]));
  setTimeout(() => { socket.destroy(); resolve(data.split("\r\n")[0] || "(no response)"); }, 800);
});
const waitFor = async (check: () => boolean | Promise<boolean>, ms = 3000) => {
  for (let waited = 0; waited < ms && !await check(); waited += 25) await sleep(25);
};

test("request targets that look odd are answered, never allowed to crash the process", async (t) => {
  const gw = await gateway(t);
  for (const target of ["//[", "//a%20b", "//:80", "//", "/%zz", "http://elsewhere.example/x", "/a/../../b"]) {
    const reply = await rawRequest(gw.port, `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    assert.match(reply, /^HTTP\/1\.1 (400|404) /, `${target} -> ${reply}`);
  }
  assert.equal((await gw.http("/healthz", {token: null})).status, 200); // still serving
  assert.equal(requestUrl("//host/x")?.pathname, "//host/x"); // a path here, never a host
  assert.equal(requestUrl("http://elsewhere.example/x")?.pathname, "/");
  assert.equal(requestUrl(undefined)?.pathname, "/");
  assert.equal(redactUrl("//[", ["token"]), "//[");
  assert.equal(redactUrl("/x?token=secret", ["token"]), "/x?token=%5Bredacted%5D");
});

test("a connection reset after a refused WebSocket upgrade does not crash the process", async (t) => {
  const gw = await gateway(t);
  const upgrade = (path: string) => `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`; // gitleaks:allow (public sample key from RFC 6455)
  for (let i = 0; i < 10; i++) await rawRequest(gw.port, upgrade("/nope"), {reset: true});
  gw.app.service.draining = true;
  for (let i = 0; i < 5; i++) await rawRequest(gw.port, upgrade("/ws/voice"), {reset: true});
  gw.app.service.draining = false;
  await sleep(100);
  assert.equal((await (await gw.connect()).start()).type, "session.ready");
});

class Hanging extends FakeLive {
  private fail?: (error: Error) => void;
  constructor() { super(scenario(), 0); }
  override open() { return new Promise<void>((_, reject) => { this.fail = reject; }); }
  override close() { this.fail?.(new Error("setup was cancelled")); super.close(); }
}

test("clients that leave while the model connection is warming up cannot trip the circuit breaker", async (t) => {
  let hanging = true;
  const gw = await gateway(t, {env: {LIVE_BREAKER_THRESHOLD: "2", MAX_SESSIONS_PER_IP_PER_HOUR: "50", MAX_SESSIONS_PER_HOUR: "50"},
    factory: () => hanging ? new Hanging() : new Flaky(false)});
  for (let i = 0; i < 6; i++) {
    const c = await gw.connect();
    c.send({type: "session.prepare", asset_id: "DRV-07", token: TOKEN});
    await waitFor(() => gw.app.service.prepared.size === 1);
    c.ws.terminate();
    await waitFor(() => gw.app.service.prepared.size === 0 && gw.app.service.connections.size === 0);
  }
  const {breaker, metrics} = gw.app.service;
  assert.equal(breaker.consecutiveFailures, 0);
  assert.equal(breaker.state, "closed");
  assert.equal(metrics.value("vaniops_live_connect_total", {result: "error"}), 0);
  hanging = false;
  assert.equal((await (await gw.connect()).start()).type, "session.ready"); // everyone else is unaffected
});

/** Start a session that asks to resume `sid`; a resumed session sends no greeting, so wait for session.ready only. */
async function resumeAs(gw: Awaited<ReturnType<typeof gateway>>, token: string, sid: string) {
  const c = await gw.connect();
  c.send({type: "session.start", asset_id: "DRV-07", token, demo: true, resume_session_id: sid});
  return {c, ready: await c.until((m) => m.type === "session.ready" || m.type === "error")};
}

test("only the person who opened a session can resume it", async (t) => {
  const gw = await gateway(t, secured({MAX_SESSIONS_PER_IP_PER_HOUR: "50", MAX_SESSIONS_PER_HOUR: "50"}));
  const worker = await user("worker", "w1");
  const supervisor = await user("supervisor", "s1", {name: "Asha Rao"});
  const first = await gw.connect();
  const sid = String((await first.start("DRV-07", worker)).session_id);
  first.ws.terminate();
  await waitFor(async () => (await gw.repo.getSession(sid))?.status === "disconnected");

  // Someone else asks to resume it: they get a session of their own, not this one.
  const {ready: intruder} = await resumeAs(gw, supervisor, sid);
  assert.equal(intruder.type, "session.ready");
  assert.notEqual(intruder.session_id, sid);
  assert.equal(intruder.resumed, false);
  assert.equal((await gw.repo.getSession(sid))?.owner_uid, "w1");
  // ...and the two-person rule still holds for that new session.
  const denied = await gw.http("/api/permits", {token: supervisor, body: {asset_id: "DRV-07", issued_by: "x", loto_key_no: "K", session_id: String(intruder.session_id)}});
  assert.equal(denied.json.error?.code, "SELF_APPROVAL");

  // The owner can.
  const {ready: owner} = await resumeAs(gw, worker, sid);
  assert.deepEqual([owner.session_id, owner.resumed], [sid, true]);
});

test("a resume that fails does not leave the session claimed forever", async (t) => {
  const gw = await gateway(t);
  const first = await gw.connect();
  const sid = String((await first.start()).session_id);
  first.ws.terminate();
  await waitFor(async () => (await gw.repo.getSession(sid))?.status === "disconnected");
  const original = gw.repo.updateSession.bind(gw.repo);
  gw.repo.updateSession = async (id, fields) => { if (fields.status === "live") throw new Error("firestore unavailable"); return original(id, fields); };
  const failing = await gw.connect();
  failing.send({type: "session.start", asset_id: "DRV-07", token: TOKEN, resume_session_id: sid});
  await failing.waitClosed(5000);
  await waitFor(() => gw.app.service.connections.size === 0);
  assert.equal(gw.app.service.claimed.size, 0);
  gw.repo.updateSession = original;
  const {ready: again} = await resumeAs(gw, TOKEN, sid);
  assert.deepEqual([again.type, again.resumed], ["session.ready", true]);
});

test("a plant-wide permit cannot be used to approve your own session", async (t) => {
  const gw = await gateway(t, secured({MAX_SESSIONS_PER_IP_PER_HOUR: "50", MAX_SESSIONS_PER_HOUR: "50"}));
  const supervisor = await user("supervisor", "s1", {name: "Asha Rao"});
  const admin = await user("admin", "a1", {name: "Ben Iyer"});
  const body = (extra: Record<string, unknown> = {}) => ({asset_id: "DRV-07", issued_by: "x", loto_key_no: "K-1", plant: true, ...extra});

  const mine = await gw.connect();
  const ownSession = String((await mine.start("DRV-07", supervisor)).session_id);
  const viaPlant = await gw.http("/api/permits", {token: supervisor, body: body()});
  assert.equal(viaPlant.status, 403); // plant scope needs an administrator
  assert.equal(viaPlant.json.error.code, "FORBIDDEN");

  const adminSession = await gw.connect();
  await adminSession.start("DRV-07", admin);
  const adminOwn = await gw.http("/api/permits", {token: admin, body: body()});
  assert.equal(adminOwn.json.error?.code, "SELF_APPROVAL"); // not while the administrator has a session of their own on the asset

  adminSession.ws.terminate();
  await waitFor(async () => (await gw.repo.listSessions()).filter((row) => row.owner_uid === "a1" && row.status === "live").length === 0);
  await gw.http(`/api/permits/DRV-07/revoke`, {token: TOKEN, body: {by: "x", session_id: ownSession}}); // tidy any session permit
  // With no session of their own open on the asset, an administrator may issue it.
  for (const row of await gw.repo.listSessions()) if (row.owner_uid === "a1") await gw.repo.updateSession(row.session_id, {status: "ended"});
  assert.equal((await gw.http("/api/permits", {token: admin, body: body()})).status, 200);

  // An unknown session id is refused instead of writing events under an id nobody owns.
  assert.equal((await gw.http("/api/permits", {token: admin, body: body({session_id: "S-doesnotexist"})})).status, 404);
  assert.equal((await gw.http("/api/permits/DRV-07/revoke", {token: admin, body: {by: "x", session_id: "S-doesnotexist"}})).status, 404);
  // The shared token (an administrator by design) keeps its old behaviour.
  assert.equal((await gw.http("/api/permits", {body: body()})).status, 200);
});

test("voice sockets are capped, so idle ones cannot use up the room real sessions need", async (t) => {
  const gw = await gateway(t, {env: {MAX_CONNECTIONS: "3"}});
  assert.equal(gw.app.service.maxConnections, 3);
  const open = [await gw.connect(), await gw.connect(), await gw.connect()];
  await assert.rejects(gw.connect(), /503/);
  assert.equal(gw.app.service.metrics.value("vaniops_ws_upgrades_total", {result: "at_capacity"}), 1);
  open[0].ws.terminate();
  await waitFor(() => gw.app.service.connections.size === 2);
  assert.equal((await gw.connect()).ws.readyState, 1);
  const derived = await gateway(t, {env: {MAX_CONCURRENT_SESSIONS: "7"}});
  assert.equal(derived.app.service.maxConnections, 27); // sessions plus the 20 Cloud Run leaves for ordinary requests
});

test("a socket that never signs in is closed, one that signed in but never started is closed later, a live session is left alone", async (t) => {
  const gw = await gateway(t, {env: {WS_AUTH_TIMEOUT_MS: "1000", WS_IDLE_TIMEOUT_S: "2"}});
  const silent = await gw.connect();
  silent.send({type: "ping", t: 1}); // pinging does not count as signing in
  assert.equal(await silent.waitClosed(3000), 1008);
  assert.equal(silent.of("error").at(-1)?.code, "BAD_TOKEN");

  const waiting = await gw.connect();
  waiting.send({type: "session.prepare", asset_id: "DRV-07", token: TOKEN});
  await waiting.untilType("session.prepared");
  await sleep(1300); // past the sign-in deadline: signing in cancelled it
  assert.equal(waiting.ws.readyState, 1);
  assert.equal(await waiting.waitClosed(3000), 1000); // but nobody started a session

  const live = await gw.connect();
  await live.start();
  await sleep(2500); // past the idle deadline: a started session cancelled it
  assert.equal(live.ws.readyState, 1);
});

test("warming up is limited per person", async (t) => {
  const gw = await gateway(t);
  const warm = async () => {
    const c = await gw.connect();
    c.send({type: "session.prepare", asset_id: "DRV-07", token: TOKEN});
    await sleep(150);
    return c;
  };
  const [a, b, c] = [await warm(), await warm(), await warm()];
  assert.equal(a.of("session.prepared").length, 1);
  assert.equal(b.of("session.prepared").length, 1);
  assert.equal(c.of("session.prepared").length, 0); // a third warm connection for the same person is not made
  assert.equal(gw.app.service.warmedBy(a.of("session.prepared").length ? "ip:127.0.0.1" : "none"), 2);
});

test("a hung database call refuses the session instead of queueing everyone behind it", async () => {
  const repo = new MemoryRepository([]);
  repo.admitIdentity = () => new Promise<boolean>(() => {});
  const caps = new Caps(cfg({FIRESTORE_TXN_TIMEOUT_MS: "50"}), repo);
  const started = performance.now();
  assert.equal((await caps.admit("ip:1.1.1.1", 0))?.[0], "DB_ERROR");
  assert.ok(performance.now() - started < 1000);
  const slowUsage = new MemoryRepository([]);
  slowUsage.addUsage = () => new Promise(() => {});
  assert.equal((await new Caps(cfg({FIRESTORE_TXN_TIMEOUT_MS: "50"}), slowUsage).admit("ip:1.1.1.1", 0))?.[0], "DB_ERROR");
});

test("an instance whose first database check was slow becomes ready on its own", async (t) => {
  const gw = await gateway(t, {env: {HEALTH_CACHE_MS: "0"}});
  (gw.app.service as unknown as {ready: boolean}).ready = false; // as if the startup check had missed its deadline
  assert.equal((await gw.http("/readyz", {token: null})).status, 200);
  assert.equal(gw.app.service.ready, true);
  (gw.app.service as unknown as {ready: boolean}).ready = false;
  gw.repo.ping = async () => false;
  const down = await gw.http("/readyz", {token: null});
  assert.deepEqual([down.status, down.json.status], [503, "starting"]);
});
