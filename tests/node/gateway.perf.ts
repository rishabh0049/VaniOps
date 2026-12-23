import assert from "node:assert/strict";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { VoiceClient } from "../../scripts/node/client.js";
import { settings } from "../../src/vaniops/node/config.js";
import { createGateway } from "../../src/vaniops/node/gateway.js";
import { FakeLive, type Scenario } from "../../src/vaniops/node/live.js";

const pcm = Buffer.alloc(640);
for (let n = 0; n < 320; n++) pcm.writeInt16LE(Math.trunc(6000 * Math.sin(n / 3)), n * 2);
const origin = "http://localhost:8080";
const percentile = (series: number[], p: number) =>
  series.toSorted((a, b) => a - b)[Math.min(series.length - 1, Math.floor(series.length * p / 100))];

async function run(t: TestContext, sessions: number, frames: number, paced: boolean) {
  const cfg = settings({ENV: "test", LIVE_BACKEND: "fake", MAX_CONCURRENT_SESSIONS: "25", AUDIO_BURST_S: "3600", // sends audio unpaced
    MAX_SESSIONS_PER_HOUR: "100", MAX_SESSIONS_PER_IP_PER_HOUR: "100"}, "tests/node/nonexistent.env");
  const scenario: Scenario = {turns: [
    {user: {text: "session started"}, agent: {events: [{type: "turn_complete"}]}},
    {user: {text: "bolo"}, agent: {events: [{type: "output_transcript", text: "Theek hai."},
      {type: "audio_out", ms: frames * 20}, {type: "turn_complete"}]}},
  ]};
  const inbound: number[] = [], outbound: number[] = [];
  const app = await createGateway(cfg, {liveFactory: () => new FakeLive(scenario, 0),
    audioHop: (direction, ms) => (direction === "in" ? inbound : outbound).push(ms)});
  const port = await app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  const lag = monitorEventLoopDelay({resolution: 5});
  lag.enable();
  await Promise.all(Array.from({length: sessions}, async () => {
    const client = await VoiceClient.connect(new URL(`http://127.0.0.1:${port}`), "", origin);
    try {
      client.send({type: "session.start", asset_id: "DRV-07"});
      await client.next("session.ready");
      await client.next("turn.complete");
      client.send({type: "ping", t: -1});
      await client.next("pong");
      const start = performance.now();
      for (let i = 0; i < frames; i++) {
        client.send(pcm);
        if (paced) await sleep(Math.max(start + (i + 1) * 20 - performance.now(), 0));
        else if (i % 50 === 49) {
          client.send({type: "ping", t: i});
          await client.next("pong");
        }
      }
      await setImmediate();
      client.send({type: "text.send", text: "bolo"});
      await client.next("turn.complete", 30_000);
      assert.equal(client.audioFrames, frames);
    } finally {
      client.ws.close();
    }
  }));
  lag.disable();
  assert.equal(inbound.length, sessions * frames);
  assert.equal(outbound.length, sessions * frames);
  const result = {sessions, framesPerDirectionPerSession: frames, inP99Ms: percentile(inbound, 99),
    outP99Ms: percentile(outbound, 99), eventLoopDelayP99Ms: lag.percentile(99) / 1_000_000};
  t.diagnostic(JSON.stringify(result));
  assert.ok(result.inP99Ms <= (sessions === 1 ? 5 : 20));
  assert.ok(result.outP99Ms <= (sessions === 1 ? 5 : 20));
  if (paced) assert.ok(result.eventLoopDelayP99Ms <= 50);
}

test("PERF-06 audio forwarding at 3,000 PCM frames each way", (t) => run(t, 1, 3000, false));
test("PERF-07 audio forwarding at 20 concurrent sessions", (t) => run(t, 20, 300, true));
