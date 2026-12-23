import assert from "node:assert/strict";
import { connect } from "node:net";
import test from "node:test";
import { settings } from "../../src/vaniops/node/config.js";
import { createGateway } from "../../src/vaniops/node/gateway.js";

test("close() finishes promptly even when a client holds a silent connection open", async () => {
  const cfg = settings({ENV: "test", LIVE_BACKEND: "fake", REPO_BACKEND: "memory"}, "tests/node/nonexistent.env");
  const app = await createGateway(cfg);
  const port = await app.listen(0, "127.0.0.1");
  // A speculative browser connection: connected, but it never sends a request.
  const idle = connect(port, "127.0.0.1");
  await new Promise<void>((accept) => idle.once("connect", () => accept()));
  idle.on("error", () => {});
  const started = performance.now();
  await app.close();
  const elapsed = performance.now() - started;
  idle.destroy();
  assert.ok(elapsed < 2000, `close() took ${Math.round(elapsed)} ms`);
});
