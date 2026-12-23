import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { runLoad, verdict, type LoadOptions, type LoadReport } from "../../scripts/node/loadtest.js";
import { gateway, ORIGIN, S1_TEXT, TOKEN } from "./gateway-harness.js";

const roomy = {MAX_CONCURRENT_SESSIONS: "50", MAX_SESSIONS_PER_HOUR: "1000", MAX_SESSIONS_PER_IP_PER_HOUR: "1000"};
const options = (base: string, extra: Partial<LoadOptions> = {}): LoadOptions => ({url: new URL(base), token: TOKEN, origin: new URL(base).origin,
  asset: "DRV-07", sessions: 6, rampS: 0.2, durationS: 1.2, holdS: 0.3, thinkMs: 0, texts: [S1_TEXT, "haan"],
  turnTimeoutMs: 10_000, rejectBackoffMs: 50, ...extra});

test("the load driver runs concurrent sessions end to end and reports the server's health", async (t) => {
  const gw = await gateway(t, {env: roomy});
  const report = await runLoad(options(gw.base));
  assert.ok(report.sessions.completed >= 6, JSON.stringify(report.sessions));
  assert.deepEqual(report.sessions.failed, {});
  assert.deepEqual(report.sessions.rejected, {});
  assert.ok(report.sessions.peak_concurrent >= 2);
  assert.ok(report.turns.total >= 12, JSON.stringify(report));
  assert.equal(report.latency_ms.turn.n, report.turns.total);
  assert.ok(report.latency_ms.ready.p50 !== null && report.latency_ms.turn.p95 !== null);
  assert.ok(report.audio.frames_sent > 0 && report.audio.frames_received > 0);
  assert.equal(report.server.sampled, true);
  assert.ok((report.server.rss_mb_max ?? 0) > 10);
  assert.deepEqual(verdict(report, {maxErrorRate: 0.01, maxP95TurnMs: 10_000, allowRejections: false}), []);
  for (let i = 0; i < 40 && gw.app.service.claimed.size; i++) await sleep(50); // the server finishes cleanup just after the socket closes
  assert.equal(gw.app.service.claimed.size, 0); // every session was ended cleanly
  assert.equal(gw.app.service.connections.size, 0);
});

test("sessions refused by the limits are counted separately from failures", async (t) => {
  const gw = await gateway(t, {env: {...roomy, MAX_CONCURRENT_SESSIONS: "1"}});
  const report = await runLoad(options(gw.base, {sessions: 3, holdS: 0.5, durationS: 1}));
  assert.ok((report.sessions.rejected.RATE_LIMITED ?? 0) > 0, JSON.stringify(report.sessions));
  assert.ok(report.sessions.completed >= 1);
  assert.deepEqual(report.sessions.failed, {});
  assert.equal(verdict(report, {maxErrorRate: 0.5, maxP95TurnMs: null, allowRejections: false}).length, 1);
  assert.deepEqual(verdict(report, {maxErrorRate: 0.5, maxP95TurnMs: null, allowRejections: true}), []);
});

test("a gateway that is not there produces failures, not a hang or a busy loop", async () => {
  const report = await runLoad(options("http://127.0.0.1:9", {sessions: 2, rampS: 0, durationS: 0.6, holdS: 0, rejectBackoffMs: 200}));
  assert.equal(report.sessions.completed, 0);
  assert.ok(report.sessions.attempted <= 8, `attempted ${report.sessions.attempted}`); // backed off between tries
  assert.ok((report.sessions.failed.connect_failed ?? 0) > 0);
  assert.equal(report.server.sampled, false);
  assert.ok(verdict(report, {maxErrorRate: 0.01, maxP95TurnMs: null, allowRejections: false}).some((reason) => /no session completed/.test(reason)));
});

test("the verdict names each reason a run fails", () => {
  const empty = {n: 0, p50: null, p95: null, p99: null, max: null};
  const report: LoadReport = {options: {sessions: 1, ramp_s: 0, duration_s: 1, hold_s: 0},
    sessions: {attempted: 10, completed: 5, peak_concurrent: 5, rejected: {RATE_LIMITED: 2}, failed: {timeout: 3}},
    turns: {total: 0, per_second: 0}, audio: {frames_sent: 0, frames_received: 0},
    latency_ms: {connect: empty, ready: empty, first_audio: empty, turn: {...empty, p95: 4000}},
    server: {event_loop_p99_ms_max: null, rss_mb_max: null, sessions_active_max: null, sampled: false}, elapsed_s: 1};
  const reasons = verdict(report, {maxErrorRate: 0.1, maxP95TurnMs: 2500, allowRejections: false});
  assert.equal(reasons.length, 3);
  assert.match(reasons[0], /failure rate 30\.00%/);
  assert.match(reasons[1], /2 session\(s\) were refused/);
  assert.match(reasons[2], /p95 turn time 4000 ms is above 2500 ms/);
  assert.ok(ORIGIN);
});
