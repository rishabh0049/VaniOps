import assert from "node:assert/strict";
import test from "node:test";
import { CliExit, parseCli } from "../../scripts/node/cli.js";
import { validateProd } from "../../scripts/node/deploy-check.js";
import { requireSeedTarget } from "../../scripts/node/seed.js";
import { settings } from "../../src/vaniops/node/config.js";

test("deploy check validation", () => {
  const rates = {audio_in: 1, audio_out: 1, text_in: 1, text_out: 1};
  const caps = {daily_max_spend_usd: 5, daily_max_audio_minutes: 60};
  assert.equal(validateProd(caps, rates, {}), undefined);
  assert.match(validateProd({...caps, daily_max_spend_usd: 0}, rates, {})!, /DAILY_MAX_SPEND_USD/);
  assert.match(validateProd({...caps, daily_max_audio_minutes: null}, rates, {})!, /DAILY_MAX_AUDIO_MINUTES/);
  assert.match(validateProd(caps, {...rates, text_out: null}, {})!, /positive rates/);
  assert.match(validateProd(caps, rates, {FIRESTORE_EMULATOR_HOST: "x"})!, /Unset FIRESTORE_EMULATOR_HOST/);
});

test("seed target guard requires an emulator or an allow-listed project", () => {
  const base = {ENV: "test", GOOGLE_CLOUD_PROJECT: "dev-a", SEED_ALLOWED_PROJECTS: "dev-a, dev-b"};
  const cfg = settings(base, "tests/node/nonexistent.env");
  assert.doesNotThrow(() => requireSeedTarget(cfg, {}));
  assert.doesNotThrow(() => requireSeedTarget(settings({ENV: "test", GOOGLE_CLOUD_PROJECT: "x"}, "tests/node/nonexistent.env"), {FIRESTORE_EMULATOR_HOST: "h:1"}));
  assert.throws(() => requireSeedTarget(settings({ENV: "test", GOOGLE_CLOUD_PROJECT: "prod-x", SEED_ALLOWED_PROJECTS: "dev-a"}, "tests/node/nonexistent.env"), {}), CliExit);
});

test("cli parsing reports usage errors and help with usage and help", () => {
  const spec = {n: {type: "string", default: "5", help: "count"}, mode: {type: "string", multiple: true, choices: ["a", "b"], help: "mode"},
    go: {type: "boolean", help: "go"}, need: {type: "string", required: true, help: "need"}} as const;
  assert.throws(() => parseCli("p", "d", spec, ["--mode", "c", "--need", "x"]), /invalid choice/);
  assert.throws(() => parseCli("p", "d", spec, []), /required: --need/);
  assert.throws(() => parseCli("p", "d", spec, ["--nope"]), (e) => e instanceof CliExit && e.code === 2);
  assert.throws(() => parseCli("p", "d", spec, ["--help"]), (e) => e instanceof CliExit && e.code === 0 && /usage: p/.test(e.message));
  const {values} = parseCli("p", "d", spec, ["--need", "x", "--mode", "a", "--mode", "b", "--go"]);
  assert.deepEqual([values.n, values.mode, values.go], ["5", ["a", "b"], true]);
});
