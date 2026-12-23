import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { classifyReply } from "../../src/vaniops/node/confirmation.js";
import { Knowledge } from "../../src/vaniops/node/knowledge.js";
import { normalizePart, resolvePart } from "../../src/vaniops/node/part-codes.js";
import { MemoryRepository } from "../../src/vaniops/node/repository.js";

const kb = Knowledge.load("data", "tests/fixtures");
const CHARSET = /^[0-9A-Z-]+$/;
const TOKENS = ["six", "two", "zero", "five", "do", "teen", "dash", "r", "s", "z", "6205", "2rs", "६", "२", "०", "५",
  "टू", "आर", "एस", "-", " ", "zz", "chhe", "shunya", "paanch"];

test("PC-11/PC-12 normalize is idempotent and stays in the charset", () => {
  fc.assert(fc.property(fc.string({maxLength: 40}), (raw) => {
    const out = normalizePart(raw);
    if (out !== null) {
      assert.match(out, CHARSET);
      assert.equal(normalizePart(out), out);
    }
  }), {numRuns: 300, seed: 11});
});

test("PC-11 spoken token soup normalizes safely", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom(...TOKENS), {minLength: 1, maxLength: 10}), (tokens) => {
    const out = normalizePart(tokens.join(" "));
    if (out !== null) {
      assert.match(out, CHARSET);
      assert.equal(normalizePart(out), out);
    }
  }), {numRuns: 300, seed: 12});
});

test("PC-13 a near miss is never EXACT unless it is a catalog code", () => {
  fc.assert(fc.property(
    fc.constantFrom("6205-2RS", "6205-ZZ", "6206-2RS", "6305-2RS", "6204-2RS"),
    fc.integer({min: 0, max: 7}),
    fc.constantFrom(..."0123456789AZ"),
    (code, at, ch) => {
      const pos = at % code.length;
      const mutated = code.slice(0, pos) + ch + code.slice(pos + 1);
      const match = resolvePart(mutated, kb.catalog);
      if (match.kind === "EXACT") {
        assert.equal(match.canonical, normalizePart(mutated));
        assert.ok(kb.catalog.includes(match.canonical!));
      }
    }), {numRuns: 200, seed: 13});
});

test("CF-41 adding a negate token never yields AFFIRM", () => {
  const negate = ["nahi", "ruko", "mat", "no", "stop", "नहीं", "galat", "cancel"];
  const words = ["haan", "ji", "theek", "hai", "ok", "lock", "laga", "diya", "bhai", "yes", "done"];
  fc.assert(fc.property(fc.array(fc.constantFrom(...words), {maxLength: 8}), fc.constantFrom(...negate), fc.integer({min: 0, max: 8}),
    (list, neg, at) => {
      const index = Math.min(at, list.length);
      const text = [...list.slice(0, index), neg, ...list.slice(index)].join(" ");
      assert.notEqual(classifyReply(text), "AFFIRM", text);
    }), {numRuns: 300, seed: 14});
});

test("WO-14 ledger invariants hold under random operations", async () => {
  const ops = fc.array(fc.tuple(fc.constantFrom("reserve", "release", "reset"), fc.constantFrom("s1", "s2", "s3"),
    fc.constantFrom("6205-2RS", "6205-ZZ", "6305-2RS", "6204-2RS", "9999-ZZ")), {maxLength: 25});
  await fc.assert(fc.asyncProperty(ops, async (list) => {
    const repo = new MemoryRepository(kb.spares);
    const created = new Map<string, {part: string; session: string; released: boolean}>();
    let seq = 0;
    for (const [op, session, part] of list) {
      if (op === "reserve") {
        seq += 2;
        const key = `${session}|${part}`;
        const out = await repo.reserve({key, session_id: session, asset_id: "DRV-07", part_code: part, fault_summary_en: "x",
          evidence: [], now: new Date("2026-12-01T00:00:00Z"), demo: true, ledger_seq: seq - 1, order_seq: seq});
        if (out.status === "created") created.set(out.work_order_no!, {part, session, released: false});
      } else if (op === "release") {
        await repo.releaseReservations(session);
        for (const row of created.values()) if (row.session === session) row.released = true;
      } else {
        await repo.resetDemo(kb.spares);
        for (const row of created.values()) row.released = true;
      }
      for (const spare of await repo.listSpares()) {
        assert.ok(spare.reserved >= 0 && spare.reserved <= spare.on_hand);
        const active = [...created.values()].filter((r) => r.part === spare.part_code && !r.released).length;
        assert.equal(spare.reserved, active);
      }
    }
  }), {numRuns: 150, seed: 15});
});
