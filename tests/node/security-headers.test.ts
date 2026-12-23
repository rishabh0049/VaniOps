import assert from "node:assert/strict";
import test from "node:test";
import { settings } from "../../src/vaniops/node/config.js";
import { createGateway } from "../../src/vaniops/node/gateway.js";

test("every response carries hardening headers and the CSP forbids framing and external origins", async (t) => {
  const cfg = settings({ENV: "test", LIVE_BACKEND: "fake", REPO_BACKEND: "memory"}, "tests/node/nonexistent.env");
  const app = await createGateway(cfg);
  t.after(() => app.close());
  const base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  for (const path of ["/healthz", "/voice", "/static/voice.js"]) {
    const response = await fetch(new URL(path, base));
    await response.arrayBuffer();
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", path);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer", path);
    assert.equal(response.headers.get("x-frame-options"), "DENY", path);
    const csp = response.headers.get("content-security-policy") ?? "";
    for (const directive of ["default-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'"]) {
      assert.ok(csp.includes(directive), `${path}: ${directive}`);
    }
    assert.ok(!csp.includes("*"), `${path}: no wildcard sources`);
    assert.ok(!csp.includes("unsafe-"), `${path}: no inline or eval`);
    assert.equal(response.headers.get("cross-origin-opener-policy"), "same-origin", path);
  }
});
