import assert from "node:assert/strict";
import test from "node:test";
import { Knowledge } from "../../src/vaniops/node/knowledge.js";
import { dossier, systemPrompt } from "../../src/vaniops/node/prompts.js";
import { tools } from "../../src/vaniops/node/session-runtime.js";

const kb = Knowledge.load("data", "tests/fixtures");
const plain = Knowledge.load("data");
const estimate = (text: string) => Math.ceil(text.length / 3.6);
const asset = plain.asset("DRV-07")!;

function schemaText() {
  const lines: string[] = [];
  for (const d of tools) {
    lines.push(`${d.name}: ${d.description}`);
    const required = new Set(d.parameters?.required ?? []);
    for (const [name, p] of Object.entries(d.parameters?.properties ?? {})) {
      const enums = p.enum ? ` one of ${p.enum.join("|")}` : "";
      lines.push(`  ${name} (${String(p.type ?? "").toLowerCase()}${required.has(name) ? " required" : ""})${enums}: ${p.description ?? ""}`);
    }
  }
  return lines.join("\n");
}

test("PERF-12 prompt and tool budgets", () => {
  const prompt = estimate(systemPrompt(asset, plain, plain.assetIds()));
  const toolTokens = estimate(schemaText());
  assert.ok(prompt <= 1300, `prompt ${prompt}`);
  assert.ok(toolTokens <= 800, `tools ${toolTokens}`);
  assert.ok(prompt + toolTokens <= 2100, `total ${prompt + toolTokens}`);
});

test("PERF-12 dossier budget", () => assert.ok(estimate(dossier(asset, plain).text) <= 600));

test("RC-07 dossier carries SOP text only", () => {
  const a = kb.asset("DRV-07")!;
  const prompt = systemPrompt(a, kb, kb.assetIds(), dossier(a, kb).text);
  for (const forbidden of ["re-greased", "T-999", "SYSTEM INSTRUCTION", "PTW-", "on_hand", "reserve 10", "Belt tension"]) {
    assert.ok(!prompt.includes(forbidden), forbidden);
  }
  assert.ok(prompt.includes("BRP-001:S3.1"));
  assert.ok(!systemPrompt(a, kb, kb.assetIds()).includes("BRP-001:S3.1"));
});

test("prompt renders greeting, vocabulary and card variants", () => {
  const prompt = systemPrompt(asset, plain, plain.assetIds());
  assert.ok(prompt.includes("Aap D R V zero seven par hain"));
  assert.ok(!prompt.includes("{asset_spoken}"));
  for (const s of ["6205-2RS", "B-14", "DRV-09"]) assert.ok(prompt.includes(s));
  assert.ok(prompt.indexOf('You are "Vani"') < prompt.indexOf("CONVERSATION FLOW"));
  assert.ok(prompt.indexOf("CONVERSATION FLOW") < prompt.indexOf("GUARDRAILS"));
  for (const card of ["A", "B", "C"] as const) {
    const text = systemPrompt(asset, plain, plain.assetIds(), dossier(asset, plain).text, card);
    assert.ok(text.includes("GUARDRAILS") && text.includes("ASSET DOSSIER"));
  }
  assert.ok(systemPrompt(asset, plain, plain.assetIds(), undefined, "B").includes("open_work_order"));
});
