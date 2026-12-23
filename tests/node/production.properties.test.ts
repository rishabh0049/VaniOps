import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { Metrics } from "../../src/vaniops/node/metrics.js";
import { clientIp } from "../../src/vaniops/node/net.js";
import { CircuitBreaker, retry } from "../../src/vaniops/node/resilience.js";
import { redactUrl } from "../../src/vaniops/node/util.js";

const addresses = fc.array(fc.ipV4(), {minLength: 1, maxLength: 6});

test("client address: the entry `hops` places from the right, or the peer when the chain is too short", () => {
  fc.assert(fc.property(addresses, fc.integer({min: 1, max: 4}), fc.ipV4(), (entries, hops, peer) => {
    const expected = entries.length >= hops ? entries[entries.length - hops] : peer;
    assert.equal(clientIp(peer, entries.join(", "), hops), expected);
  }), {numRuns: 300});
});

test("client address: whatever a client puts to the left of the trusted entries changes nothing", () => {
  fc.assert(fc.property(addresses, fc.array(fc.oneof(fc.ipV4(), fc.string()), {maxLength: 5}), fc.integer({min: 1, max: 3}), fc.ipV4(),
    (trusted, forged, hops, peer) => {
      fc.pre(trusted.length >= hops);
      const honest = clientIp(peer, trusted.join(","), hops);
      const attacked = clientIp(peer, [...forged.filter((item) => !item.includes(",")), ...trusted].join(","), hops);
      assert.equal(attacked, honest);
    }), {numRuns: 300});
});

test("client address: with no proxy configured the header is never believed", () => {
  fc.assert(fc.property(fc.string(), fc.ipV4(), (header, peer) => {
    assert.equal(clientIp(peer, header, 0), peer);
  }), {numRuns: 200});
});

test("client address: the result is always a valid address or 'unknown', whatever the header says", () => {
  fc.assert(fc.property(fc.string(), fc.oneof(fc.ipV4(), fc.constant(undefined)), fc.integer({min: 0, max: 3}), (header, peer, hops) => {
    const result = clientIp(peer, header, hops);
    assert.ok(result === "unknown" || /^[0-9a-f.:]+$/.test(result), result);
  }), {numRuns: 300});
});

test("metrics: no label value can break the output into extra lines", () => {
  fc.assert(fc.property(fc.string({maxLength: 40}), fc.string({maxLength: 40}), (route, other) => {
    const m = new Metrics();
    m.inc("demo_total", "A counter.", {route, other});
    m.observe("demo_seconds", "A histogram.", 0.1, {route}, [0.5]);
    const lines = m.render().split("\n").filter(Boolean);
    // counter: HELP + TYPE + 1 sample; histogram: HELP + TYPE + 1 bucket + +Inf + sum + count
    assert.equal(lines.length, 3 + 3 + 3, JSON.stringify([route, other]));
    for (const line of lines) assert.ok(line.startsWith("# ") || /^[a-z_]+(\{.*\})? [0-9.e+-]+$/.test(line), line);
  }), {numRuns: 300});
});

test("circuit breaker: it is open exactly when the latest run of failures has reached the threshold and the cooldown has not passed", () => {
  fc.assert(fc.property(fc.array(fc.boolean(), {maxLength: 40}), fc.integer({min: 1, max: 6}), (events, threshold) => {
    const breaker = new CircuitBreaker(threshold, 1000, () => 0);
    let run = 0;
    for (const ok of events) {
      if (ok) { breaker.success(); run = 0; } else { breaker.failure(); run++; }
      assert.equal(breaker.state, run >= threshold ? "open" : "closed");
    }
    assert.equal(breaker.consecutiveFailures, run);
  }), {numRuns: 300});
});

test("retry never calls more than the allowed attempts and returns the first success", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({min: 1, max: 6}), fc.integer({min: 1, max: 8}), async (attempts, succeedAt) => {
    let calls = 0;
    const run = retry(async (n) => { calls++; if (n < succeedAt) throw new Error("no"); return n; },
      {attempts, baseMs: 5, sleep: async () => {}, random: () => 0.5});
    if (succeedAt <= attempts) assert.equal(await run, succeedAt);
    else await assert.rejects(run);
    assert.equal(calls, Math.min(attempts, succeedAt));
  }), {numRuns: 200});
});

test("redacting a URL never leaves the secret value in the output", () => {
  fc.assert(fc.property(fc.stringMatching(/^[A-Za-z0-9_-]{8,30}$/), fc.stringMatching(/^[a-z]{1,8}$/), (secret, path) => {
    const out = redactUrl(`/${path}?a=1&token=${secret}&b=2`, ["token"]);
    assert.ok(!out.includes(secret));
    assert.ok(out.startsWith(`/${path}?`));
  }), {numRuns: 200});
});
