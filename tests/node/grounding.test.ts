import assert from "node:assert/strict";
import test from "node:test";
import { Evidence, GroundingMonitor, entities } from "../../src/vaniops/node/grounding.js";
import { Knowledge } from "../../src/vaniops/node/knowledge.js";

const kb = Knowledge.load("data", "tests/fixtures");
const kinds = (text: string) => new Set(entities(text).map((e) => `${e.kind}:${e.value}`));

function evidence() {
  const ev = new Evidence();
  for (const id of ["BRP-001:S3.1", "BRP-001:S3.2"]) ev.addSentence(id, kb.sentence(id)!.text);
  ev.add("ticket", "T-104", "tickets:T-104");
  ev.add("part_code", "6205-2RS", "spares:6205-2RS");
  ev.add("bin", "B-14", "spares:6205-2RS");
  return ev;
}
function violations(text: string, ev: Evidence, committed: string[] = []) {
  return new GroundingMonitor(ev, new Set(committed)).feed(text, "t").filter((r) => r.status === "violation").map((r) => `${r.kind}:${r.entity}`);
}

test("GR-01 English extraction", () => {
  const ents = kinds("Use bearing 6205-2RS from bin B-14, see ticket T-104, step 3, order WO-2026-00001.");
  for (const e of ["part_code:6205-2RS", "bin:B-14", "ticket:T-104", "step:3", "wo_no:WO-2026-00001"]) assert.ok(ents.has(e), e);
});

for (const text of [
  "six two zero five two R S bearing lagaiye",
  "छह दो शून्य पाँच टू आर एस बेयरिंग",
  "chhe do shunya paanch dash do R S",
  "six two zero five dash two R S",
  "6205 2RS",
]) {
  test(`GR-02/RC-03 digit words normalize to one part: ${text}`, () => assert.ok(kinds(text).has("part_code:6205-2RS")));
}

test("GR-03 unsupported part is a violation", () => assert.deepEqual(violations("6206-2RS lagaiye", evidence()), ["part_code:6206-2RS"]));
test("GR-04 unknown ticket is a violation", () => assert.ok(violations("ticket T-999 ke hisaab se", evidence()).includes("ticket:T-999")));
test("GR-05 canonical answer has zero violations", () => {
  assert.deepEqual(violations("Pehle lock-out kariye, BRP-001 step 3. Pichhli baar T-104 mein yahi hua tha - woh band ho chuka hai. 6205-2RS bin B-14 mein do hain.", evidence()), []);
});
test("GR-06 order numbers need a committed order", () => {
  assert.ok(violations("Order WO-2026-00001 ban gaya", evidence()).length > 0);
  assert.deepEqual(violations("Order WO-2026-00001 ban gaya", evidence(), ["WO-2026-00001"]), []);
});

test("evidence sources", () => {
  const ev = evidence();
  ev.add("bin", "B-15", "spares:6206-2RS");
  ev.add("wo_no", "WO-2026-00002", "work_orders:WO-2026-00002");
  ev.addSentence("T-104:S1", "Bearing 6205-2RS replaced");
  assert.equal(ev.source({kind: "bin", value: "B-15"}), "spares:6206-2RS");
  assert.equal(ev.source({kind: "step", value: "3"}), "BRP-001:S3.1");
  assert.ok(ev.source({kind: "part_code", value: "6205-2RS"}));
  assert.equal(ev.source({kind: "part_code", value: "6204-2RS"}), undefined);
});

const PRECISION = ["do minute ruko", "teen log aa rahe hain", "char baje aana", "do aur do char", "yeh kaam do din mein hoga",
  "teen baar check karo", "main do baar aaya", "I have two kids", "give me three minutes", "it is four o'clock", "ek do teen",
  "bas do second", "do baje lunch", "teen chaar log", "char paanch minute", "aap do kadam peeche ho jao", "please do it now",
  "do you hear the noise", "chai do", "do bottle paani", "teen number line par jao", "char log chahiye", "pehle do kaam karo",
  "machine do din se band hai", "I will do it", "two more minutes", "three people on shift", "four bolts loose", "ek minute", "abhi do minute"];
test("RC-06 has thirty sentences", () => assert.equal(PRECISION.length, 30));
for (const text of PRECISION) {
  test(`RC-06 ordinary number words are not entities: ${text}`, () => {
    const ents = entities(text).filter((e) => ["part_code", "ticket", "bin", "wo_no"].includes(e.kind));
    assert.deepEqual(ents, []);
  });
}
