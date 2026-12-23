/// <reference lib="dom" />
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { chromium, type BrowserContext, type Page } from "playwright";
import { Authenticator } from "../../src/vaniops/node/auth.js";
import { settings } from "../../src/vaniops/node/config.js";
import { createGateway } from "../../src/vaniops/node/gateway.js";
import { FakeLive, readScenario } from "../../src/vaniops/node/live.js";
import { Flag } from "../../src/vaniops/node/models.js";

type VaniWindow = Window & {vaniClient: {preparedId: unknown; playStarts: number; state: string}};
const token = "node-browser-test";
const scenario = readScenario("tests/fixtures/scenarios/guarded_flow.json");
const timeout = 16_000;

class ObservedFake extends FakeLive {
  frames = 0;
  readonly texts: string[] = [];
  readonly activities: boolean[] = [];
  override audio(pcm: Buffer) { this.frames++; super.audio(pcm); }
  override text(text: string) { this.texts.push(text); super.text(text); }
  override activity(start: boolean) { this.activities.push(start); super.activity(start); }
}

async function gateway(t: TestContext) {
  const cfg = settings({ENV: "test", LIVE_BACKEND: "fake", REPO_BACKEND: "memory", SHARED_TOKEN: token,
    RESET_MIN_INTERVAL_S: "0", AUDIT_FLUSH_MS: "30", POLL_INTERVAL_MS: "150",
    REPLY_QUIET_MS: "40"}, "tests/node/nonexistent.env");
  const backends: ObservedFake[] = [];
  const app = await createGateway(cfg, {liveFactory: () => {
    const live = new ObservedFake(scenario, 0.05);
    backends.push(live);
    return live;
  }});
  t.after(() => app.close());
  const base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  cfg.allowed_origins = base;
  return {app, base, backends};
}

function micWav(segments: Array<[seconds: number, amplitude: number]>) {
  const rate = 48_000;
  const length = segments.reduce((sum, [duration]) => sum + Math.trunc(duration * rate), 0);
  const wave = Buffer.alloc(44 + length * 2);
  wave.write("RIFF", 0); wave.writeUInt32LE(wave.length - 8, 4); wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(rate, 24); wave.writeUInt32LE(rate * 2, 28);
  wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34); wave.write("data", 36); wave.writeUInt32LE(length * 2, 40);
  let pos = 0;
  for (const [duration, amplitude] of segments) {
    const end = pos + Math.trunc(duration * rate);
    for (; pos < end; pos++) wave.writeInt16LE(Math.trunc(32767 * amplitude * Math.sin(2 * Math.PI * 220 * pos / rate)), 44 + pos * 2);
  }
  return wave;
}

async function browser(t: TestContext, segments: Array<[number, number]> = [[30, 0]]) {
  const dir = await mkdtemp(join(tmpdir(), "vaniops-mic-"));
  const path = join(dir, "mic.wav");
  await writeFile(path, micWav(segments));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const instance = await chromium.launch({executablePath: process.env.VANIOPS_CHROMIUM_EXECUTABLE, args: [
    "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${path}%noloop`, "--autoplay-policy=no-user-gesture-required",
  ]});
  t.after(() => instance.close());
  return instance;
}

const text = async (page: Page, selector: string, contains: string) =>
  page.waitForFunction(({selector, contains}) => document.querySelector(selector)?.textContent?.includes(contains), {selector, contains}, {timeout});
const attribute = async (page: Page, selector: string, name: string, value: string) =>
  page.waitForFunction(({selector, name, value}) => document.querySelector(selector)?.getAttribute(name) === value,
    {selector, name, value}, {timeout});

async function demo(t: TestContext, base: string, mode: string) {
  const page = await (await (await browser(t)).newContext()).newPage();
  await page.addInitScript("navigator.mediaDevices.getUserMedia = () => Promise.reject(Error('No microphone'))");
  await page.goto(`${base}/demo?mode=${mode}#token=${token}`);
  await attribute(page, "#conn", "data-conn", "open");
  await page.getByRole("button", {name: "Start", exact: true}).click();
  await text(page, "#log", "Namaste");
  return page;
}
const clip = (page: Page, id: string) => page.locator(`[data-clip="${id}"]`).click();

test("a visitor runs scripted auto audio with source links, receipts and latency", async (t) => {
  const {base, backends} = await gateway(t);
  const page = await demo(t, base, "auto");
  await clip(page, "s1_hi");
  await attribute(page, "#gate-a", "data-status", "pending");
  for (const id of ["BRP-001:S3.1", "BRP-001:S3.2", "T-104:S2"]) {
    await page.locator(`[data-sentence-id="${id}"]`).waitFor({state: "visible"});
  }
  await text(page, "#receipts", "✓ 6205-2RS");
  await text(page, "#latency", "Our overhead");
  await text(page, "#latency", "fake");
  assert.ok(backends.at(-1)!.frames > 100);
  assert.deepEqual(backends.at(-1)!.texts, ["session started"]);
});

test("worker and supervisor verify denial, commit, duplicate, revocation, flag and reset", async (t) => {
  const {app, base} = await gateway(t);
  const page = await demo(t, base, "ptt");
  await clip(page, "s1_hi");
  await attribute(page, "#gate-a", "data-status", "pending");
  await clip(page, "haan");
  await attribute(page, "#gate-a", "data-status", "affirmed");
  await clip(page, "part_6205_2rs");
  await text(page, "#log", "Pehle supervisor se permit chahiye");
  await text(page, "#work-order", "No work order");
  const repo = app.service.sessions.repo;
  assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 0);
  await page.getByRole("button", {name: "Issue mock permit"}).click();
  await attribute(page, "#gate-b", "data-status", "ACTIVE");
  await text(page, "#gate-b", "K-42");
  await clip(page, "permit_issued");
  await attribute(page, "#gate-c", "data-status", "pending");
  await clip(page, "haan");
  await text(page, "#ledger", "Ledger updated");
  await page.waitForFunction(() => document.querySelector("#work-order")?.getAttribute("data-number")?.startsWith("WO-"), undefined, {timeout});
  const order = (await page.locator("#work-order").getAttribute("data-number"))!;
  await clip(page, "duplicate_haan");
  await text(page, "#duplicate", "Duplicate request ignored ×1");
  assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 1);
  const sid = (await page.locator("#session").textContent())!.split(" · ")[0];
  const supervisor = await page.context().newPage();
  await supervisor.goto(`${base}/supervisor?session=${sid}#token=${token}`);
  await text(supervisor, "#duplicate", "×1");
  await supervisor.locator("#issuer").fill("Supervisor");
  await supervisor.getByRole("button", {name: "Revoke"}).click();
  await attribute(page, "#gate-b", "data-status", "REVOKED");
  await repo.raiseFlag(Flag.parse({flag_id: "sample", session_id: sid, severity: "warning", reason: "Sample flag", created_at: new Date()}));
  await supervisor.getByRole("button", {name: "Acknowledge", exact: true}).click();
  const acknowledged = supervisor.getByRole("button", {name: "Acknowledged"});
  await acknowledged.waitFor();
  assert.ok(await acknowledged.isDisabled());
  await page.getByRole("button", {name: "Reset demo data"}).click();
  await text(page, "#demo-status", "Demo reset");
  await text(page, "#work-order", "No work order");
  assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 0);
  assert.equal((await repo.getWorkOrder(order))?.status, "VOIDED");
});

test("voice page warms the connection and runs real capture and playout worklets", async (t) => {
  const {app, base, backends} = await gateway(t);
  const page = await (await browser(t, [[4, 0], [2, 0.3], [6, 0]])).newPage();
  await page.goto(`${base}/voice?asset=DRV-07#token=${token}`);
  await attribute(page, "#conn", "data-conn", "open");
  await page.waitForFunction(() => (window as unknown as VaniWindow).vaniClient.preparedId !== null);
  await page.locator("#start").click();
  await text(page, "#log", "Namaste, main Vani hoon");
  await page.waitForFunction(() => (window as unknown as VaniWindow).vaniClient.playStarts >= 1);
  await text(page, "#log", "T-104");
  await text(page, "#log", "Haan");
  assert.equal(backends.length, 1);
  assert.ok(backends[0].frames > 100);
  await page.locator("#text").fill("haan");
  await page.locator("#text").press("Enter");
  await text(page, "#log", "note kar liya");
  await page.waitForFunction(() => (window as unknown as VaniWindow).vaniClient.state === "listening");
  const sid: string = await page.evaluate("window.vaniClient.sessionId");
  await app.service.sessions.audit.flush();
  const rows = await app.service.sessions.repo.listEvents(sid);
  assert.ok(rows.some(({type, data}) => type === "metrics.client" && data.name === "ttfa_client_ms"));
  assert.ok(rows.some(({type, data}) => type === "transcript.user" && data.source === "typed"));
  await page.locator("#stop").click();
  await attribute(page, "#state", "data-state", "idle");
});

test("voice page streams PTT pre-roll and activity signals", async (t) => {
  const {base, backends} = await gateway(t);
  const page = await (await browser(t, [[30, 0.2]])).newPage();
  await page.goto(`${base}/voice?mode=ptt#token=${token}`);
  const ptt = page.locator("#ptt");
  await ptt.waitFor({state: "visible"});
  await page.locator("#start").click();
  await text(page, "#log", "Namaste");
  assert.equal(backends.at(-1)!.frames, 0);
  await ptt.dispatchEvent("pointerdown");
  await sleep(600);
  await ptt.dispatchEvent("pointerup");
  await text(page, "#log", "T-104");
  assert.deepEqual(backends.at(-1)!.activities, [true, false]);
  assert.ok(backends.at(-1)!.frames >= 37);
});

test("voice page stops sending audio while muted and can rebind the asset", async (t) => {
  const {base, backends} = await gateway(t);
  const page = await (await browser(t)).newPage();
  await page.goto(`${base}/voice?asset=DRV-03#token=${token}`);
  // The page finishes setting itself up after it has asked the server how sign-in is configured.
  await page.waitForFunction(() => (document.getElementById("asset") as HTMLSelectElement | null)?.value === "DRV-03");
  assert.equal(await page.locator("#asset").inputValue(), "DRV-03");
  await page.locator("#start").click();
  await text(page, "#session", "Line 1 conveyor drive 03");
  await page.waitForFunction(() => (window as unknown as VaniWindow).vaniClient.state === "listening");
  await sleep(300);
  assert.ok(backends.at(-1)!.frames > 0);
  await page.locator("#mute").click();
  await attribute(page, "#mute", "aria-pressed", "true");
  await sleep(100);
  const muted = backends.at(-1)!.frames;
  await sleep(400);
  assert.equal(backends.at(-1)!.frames, muted);
  await page.locator("#asset").selectOption("DRV-09");
  await text(page, "#session", "Line 3 pump drive 09");
});

// ---- sign-in
const PROJECT = "plant-e2e";
const pair = await generateKeyPair("RS256");
const keys = createLocalJWKSet({keys: [{...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig"}]});
const idToken = (claims: Record<string, unknown>) => new SignJWT({auth_time: Math.floor(Date.now() / 1000) - 5, ...claims})
  .setProtectedHeader({alg: "RS256", kid: "k1"}).setIssuer(`https://securetoken.google.com/${PROJECT}`).setAudience(PROJECT)
  .setIssuedAt().setExpirationTime("1h").sign(pair.privateKey);

async function securedGateway(t: TestContext) {
  const cfg = settings({ENV: "test", LIVE_BACKEND: "fake", REPO_BACKEND: "memory", SHARED_TOKEN: token, FIREBASE_PROJECT_ID: PROJECT,
    FIREBASE_WEB_API_KEY: "AIzaE2eWebKey", AUDIT_FLUSH_MS: "30", POLL_INTERVAL_MS: "150", REPLY_QUIET_MS: "40"}, "tests/node/nonexistent.env");
  const backends: ObservedFake[] = [];
  const app = await createGateway(cfg, {auth: new Authenticator(cfg, {keys}), liveFactory: () => {
    const live = new ObservedFake(scenario, 0.05);
    backends.push(live);
    return live;
  }});
  t.after(() => app.close());
  const base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  cfg.allowed_origins = base;
  return {app, base, backends};
}

/** Stand-in for Google's sign-in endpoint: accepts one password and returns a signed token. */
async function fakeGoogleSignIn(context: BrowserContext, grant: string | undefined, calls: string[] = []) {
  const cors = {"access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST"};
  await context.route("https://identitytoolkit.googleapis.com/**", async (route) => {
    if (route.request().method() === "OPTIONS") { await route.fulfill({status: 204, headers: cors}); return; }
    const body = JSON.parse(route.request().postData() ?? "{}") as {email: string; password: string};
    calls.push(`${body.email}:${body.password}`);
    if (grant && body.password === "correct horse") {
      await route.fulfill({status: 200, headers: cors, contentType: "application/json",
        body: JSON.stringify({idToken: grant, refreshToken: "refresh-1", expiresIn: "3600", email: body.email})});
    } else {
      await route.fulfill({status: 400, headers: cors, contentType: "application/json",
        body: JSON.stringify({error: {code: 400, message: "INVALID_LOGIN_CREDENTIALS"}})});
    }
  });
}

test("a worker is sent to sign in, then lands on the voice page and talks with their own token", async (t) => {
  const {app, base, backends} = await securedGateway(t);
  const context = await (await browser(t, [[4, 0], [2, 0.3], [6, 0]])).newContext();
  const calls: string[] = [];
  await fakeGoogleSignIn(context, await idToken({sub: "w1", role: "worker", email: "ravi@plant.example"}), calls);
  const page = await context.newPage();
  await page.goto(`${base}/voice?asset=DRV-07`);
  await page.waitForURL(`${base}/login?next=%2Fvoice%3Fasset%3DDRV-07`);

  await page.locator("#email").fill("ravi@plant.example");
  await page.locator("#password").fill("wrong");
  await page.locator("#signin-button").click();
  await text(page, "#signin-error", "Wrong email or password.");
  assert.equal(await page.locator("#signin-button").isDisabled(), false);

  await page.locator("#password").fill("correct horse");
  await page.locator("#signin-button").click();
  await page.waitForURL(`${base}/voice?asset=DRV-07`);
  assert.deepEqual(calls, ["ravi@plant.example:wrong", "ravi@plant.example:correct horse"]);
  await attribute(page, "#conn", "data-conn", "open");
  await page.waitForFunction(() => (window as unknown as VaniWindow).vaniClient.preparedId !== null);
  await page.locator("#start").click();
  await text(page, "#log", "Namaste, main Vani hoon");
  const sid: string = await page.evaluate("window.vaniClient.sessionId");
  assert.equal((await app.service.sessions.repo.getSession(sid))?.owner_uid, "w1");
  assert.equal(backends.length, 1);

  // The tab holds the session, so a reload does not ask again; signing out does.
  await page.reload();
  await attribute(page, "#conn", "data-conn", "open");
  await page.locator('a[href="/login?signout=1"]').click();
  await page.waitForURL(`${base}/login?signout=1`);
  await page.goto(`${base}/voice`);
  await page.waitForURL(/\/login\?next=/);
});

test("a supervisor signs in and sees their own name on the permit form", async (t) => {
  const {base} = await securedGateway(t);
  const context = await (await browser(t)).newContext();
  await fakeGoogleSignIn(context, await idToken({sub: "s1", role: "supervisor", name: "Asha Rao"}));
  const page = await context.newPage();
  await page.goto(`${base}/supervisor`);
  await page.waitForURL(/\/login\?next=%2Fsupervisor/);
  await page.locator("#email").fill("asha@plant.example");
  await page.locator("#password").fill("correct horse");
  await page.locator("#signin-button").click();
  await page.waitForURL(`${base}/supervisor`);
  await page.waitForFunction(() => (document.getElementById("issuer") as HTMLInputElement).value === "Asha Rao");
  assert.equal(await page.locator("#issuer").evaluate((input) => (input as HTMLInputElement).readOnly), true);
});

test("the shared link still opens the voice page without signing in, and bad return addresses are ignored", async (t) => {
  const {base} = await securedGateway(t);
  const page = await (await (await browser(t)).newContext()).newPage();
  await page.goto(`${base}/voice?asset=DRV-07#token=${token}`);
  await attribute(page, "#conn", "data-conn", "open");
  await page.waitForFunction(() => (window as unknown as VaniWindow).vaniClient.preparedId !== null);
  assert.ok(page.url().includes("/voice"));
  const safe = await page.evaluate(`import("/static/auth.js").then(({safeNext}) => [safeNext("/supervisor?x=1"),
    safeNext("//evil.example"), safeNext("/\\\\evil.example"), safeNext("https://evil.example"), safeNext("/login"), safeNext(null),
    safeNext("/\\t/evil.example"), safeNext("/\\r\\n/evil.example"), safeNext("javascript:alert(1)"), safeNext("/voice?asset=DRV-03#x"),
    safeNext("/.//evil.example"), safeNext("/a/..//evil.example")])`);
  assert.deepEqual(safe, ["/supervisor?x=1", "/voice", "/voice", "/voice", "/voice", "/voice", "/voice", "/voice", "/voice", "/voice?asset=DRV-03",
    "/voice", "/voice"]);

  // A generated token is base64: the link must hand it over unchanged, "+" included.
  const other = await (await (await browser(t)).newContext()).newPage();
  await other.goto(`${base}/login#token=ab+cd/ef=`);
  const read = await other.evaluate(`import("/static/auth.js").then(({sharedToken}) => [sharedToken(), location.hash])`);
  assert.deepEqual(read, ["ab+cd/ef=", ""]);
});

test("when the server says it is restarting, the voice page reconnects and resumes the same session", async (t) => {
  const {app, base, backends} = await gateway(t);
  const page = await (await browser(t)).newPage();
  await page.goto(`${base}/voice?asset=DRV-07#token=${token}`);
  await attribute(page, "#conn", "data-conn", "open");
  await page.locator("#start").click();
  await text(page, "#log", "Namaste, main Vani hoon");
  const sid: string = await page.evaluate("window.vaniClient.sessionId");
  assert.equal(backends.length, 1);

  // What an instance does when it is told to stop: notify each client, then close with 1001.
  await Promise.all([...app.service.connections].map((connection) => connection.shutdown()));
  await text(page, "#log", "The server is restarting");
  await page.waitForFunction(() => (window as unknown as VaniWindow).vaniClient.state === "listening");
  assert.equal(await page.evaluate("window.vaniClient.sessionId"), sid); // the same session, not a new one
  assert.equal(backends.length, 2); // a new model connection was opened for it
  await attribute(page, "#conn", "data-conn", "open");
});
