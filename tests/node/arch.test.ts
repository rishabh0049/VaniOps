import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { FirestorePermits, FirestoreRepository, MemoryPermits, MemoryRepository } from "../../src/vaniops/node/repository.js";

const SRC = "src/vaniops/node";
/** Pure layer: domain, ports and protocol modules. Entry points and adapters are excluded. */
const ADAPTERS = new Set(["adk-live.ts", "live.ts", "vector.ts", "service.ts", "voice.ts", "gateway.ts", "main.ts", "session-runtime.ts", "repository.ts", "auth.ts"]);
const FORBIDDEN_PACKAGES = ["ws", "@google-cloud/firestore", "@google/genai", "@google/adk", "express", "fastify"];
const FORBIDDEN_LOCAL = ["adk-live", "live", "vector", "service", "voice", "gateway", "main", "session-runtime"];

function imports(file: string) {
  const text = readFileSync(`${SRC}/${file}`, "utf8");
  return [...text.matchAll(/^\s*(import|export)(\s+type)?\s[^;]*?from\s+"([^"]+)"/gms)]
    .map((m) => ({type: Boolean(m[2]), spec: m[3]}));
}
const pure = readdirSync(SRC).filter((f) => f.endsWith(".ts") && !ADAPTERS.has(f));

test("ARCH-01 pure modules import no infrastructure or entry points", () => {
  assert.ok(pure.length >= 10);
  const offenders: string[] = [];
  for (const file of pure) {
    for (const {spec} of imports(file)) {
      const local = /^\.\/(.+)\.js$/.exec(spec)?.[1];
      if (local ? FORBIDDEN_LOCAL.includes(local) : FORBIDDEN_PACKAGES.some((p) => spec === p || spec.startsWith(`${p}/`))) {
        offenders.push(`${file} imports ${spec}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("ARCH-01 pure modules reach the repository only through type imports", () => {
  const offenders = pure.flatMap((file) => imports(file)
    .filter(({spec, type}) => spec === "./repository.js" && !type).map(() => file));
  assert.deepEqual(offenders, []);
});

const REPOSITORY = ["ping", "getSpare", "listSpares", "getSession", "saveSession", "updateSession", "putIsolationAck", "listSessions",
  "listStaleDemoSessions", "putChallenge", "getChallenge", "listChallenges", "appendEvents", "listEvents", "reserve",
  "releaseReservations", "resetDemo", "getWorkOrder", "raiseFlag", "listFlags", "ackFlag", "usage", "addUsage", "admitIdentity"];
const PERMITS = ["getActive", "get", "issue", "revoke", "revokeAll"];

for (const [name, cls, methods] of [
  ["MemoryRepository", MemoryRepository, REPOSITORY], ["FirestoreRepository", FirestoreRepository, REPOSITORY],
  ["MemoryPermits", MemoryPermits, PERMITS], ["FirestorePermits", FirestorePermits, PERMITS],
] as const) {
  test(`ARCH-02 ${name} implements the full port`, () => {
    const proto = cls.prototype as unknown as Record<string, unknown>;
    for (const method of methods) assert.equal(typeof proto[method], "function", `${name}.${method} missing`);
  });
}

test("ARCH-02 adapters agree on port method arity", () => {
  const arity = (cls: { prototype: object }, names: string[]) => names.map((n) => (cls.prototype as Record<string, { length: number }>)[n].length);
  assert.deepEqual(arity(FirestoreRepository, REPOSITORY), arity(MemoryRepository, REPOSITORY));
  assert.deepEqual(arity(FirestorePermits, PERMITS), arity(MemoryPermits, PERMITS));
});

test("ARCH-02 every port method returns a promise on the memory adapter", async () => {
  const repo = new MemoryRepository([]);
  const permits = new MemoryPermits();
  for (const name of REPOSITORY) {
    const out = (repo as never as Record<string, (...a: unknown[]) => unknown>)[name]("x", "y");
    assert.ok(out instanceof Promise, name);
    await Promise.resolve(out).catch(() => undefined);
  }
  for (const name of PERMITS) {
    const out = (permits as never as Record<string, (...a: unknown[]) => unknown>)[name]("x", "y", new Date());
    assert.ok(out instanceof Promise, name);
    await Promise.resolve(out).catch(() => undefined);
  }
});
