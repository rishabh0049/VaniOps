import { Firestore } from "@google-cloud/firestore";
import { settings, splitCsv, type Settings } from "../../src/vaniops/node/config.js";
import { Knowledge } from "../../src/vaniops/node/knowledge.js";
import { FirestorePermits, FirestoreRepository } from "../../src/vaniops/node/repository.js";
import { CliExit, isMain, parseCli, runMain } from "./cli.js";

export function requireSeedTarget(cfg: Settings, env: NodeJS.ProcessEnv = process.env) {
  const allowed = new Set(splitCsv(cfg.seed_allowed_projects));
  if (!env.FIRESTORE_EMULATOR_HOST && !(cfg.google_cloud_project && allowed.has(cfg.google_cloud_project))) {
    throw new CliExit(1, "Use an emulator or explicitly allow-list this dev project.");
  }
}

export function firestoreFor(cfg: Settings) {
  return new Firestore({projectId: cfg.google_cloud_project ?? undefined, databaseId: cfg.firestore_database});
}

export async function seed(cfg: Settings, reset = false) {
  requireSeedTarget(cfg);
  const kb = Knowledge.load(cfg.data_dir);
  const db = firestoreFor(cfg);
  try {
    if (reset) {
      await new FirestoreRepository(db, cfg.firestore_read_timeout_ms).resetDemo(kb.spares);
      await new FirestorePermits(db).revokeAll();
    } else {
      for (const spare of kb.spares) {
        // create() prevents seed retries from overwriting an active stock entry.
        try { await db.collection("spares").doc(spare.part_code).create({...spare}); }
        catch (error) { if ((error as {code?: number}).code !== 6) throw error; }
      }
    }
  } finally { await db.terminate(); }
  return kb.spares.length;
}

if (isMain(import.meta.url)) {
  await runMain(async () => {
    const {values, error} = parseCli("seed_data", "Seed fictional Firestore ledger data on an emulator or an explicitly allow-listed project.", {
      reset: {type: "boolean", help: "Reset the demo ledger"},
      memory: {type: "boolean", help: "Verify the packaged baseline only"},
    });
    const cfg = settings();
    if (values.memory || (cfg.repo_backend === "memory" && !values.reset)) {
      process.stdout.write(`${Knowledge.load(cfg.data_dir).spares.length} sample spare rows load into the in-memory gateway at startup.\n`);
      return;
    }
    if (values.reset && cfg.repo_backend !== "firestore") error("--reset requires REPO_BACKEND=firestore");
    process.stdout.write(`Seeded or verified ${await seed(cfg, Boolean(values.reset))} sample spare rows.\n`);
  });
}
