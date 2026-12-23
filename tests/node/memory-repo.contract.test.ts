import assert from "node:assert/strict";
import test from "node:test";
import { Knowledge } from "../../src/vaniops/node/knowledge.js";
import { MemoryRepository } from "../../src/vaniops/node/repository.js";
import { defineRepoContract, req } from "./repo-cases.js";

const kb = Knowledge.load("data", "tests/fixtures");
defineRepoContract("memory", kb.spares, async () => new MemoryRepository(kb.spares));

test("memory: returned records are copies, not live references", async () => {
  const repo = new MemoryRepository(kb.spares);
  const spare = (await repo.getSpare("6205-2RS"))!;
  spare.reserved = 99;
  assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 0);
  await repo.reserve(req());
  assert.equal(kb.spare("6205-2RS")?.reserved, 0);
});

test("memory: an aborted transaction leaves no trace", async () => {
  const repo = new MemoryRepository(kb.spares);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(repo.reserve(req(), controller.signal));
  assert.equal((await repo.getSpare("6205-2RS"))?.reserved, 0);
  assert.deepEqual(await repo.listEvents("s1"), []);
  assert.equal((await repo.reserve(req())).work_order_no, "WO-2026-00001");
});
