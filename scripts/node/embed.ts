import { settings, type Settings } from "../../src/vaniops/node/config.js";
import { Knowledge } from "../../src/vaniops/node/knowledge.js";
import { geminiClient } from "../../src/vaniops/node/live.js";
import { dimensions, embed } from "../../src/vaniops/node/vector.js";
import { isMain, parseCli, runMain } from "./cli.js";
import { firestoreFor, requireSeedTarget } from "./seed.js";

export async function index(cfg: Settings, apply: boolean) {
  const rows = Knowledge.load(cfg.data_dir).corpus();
  process.stdout.write(`${rows.length} fictional sentences, ${dimensions} dimensions, ${cfg.embedding_model}\n`);
  if (!apply) return;
  requireSeedTarget(cfg);
  const db = firestoreFor(cfg);
  const collection = db.collection("kb_sentences");
  const client = geminiClient(cfg);
  try {
    for (let offset = 0; offset < rows.length; offset += 32) {
      const chunk = rows.slice(offset, offset + 32);
      const vectors = await embed(client, cfg.embedding_model, chunk.map((row) => row.text), "RETRIEVAL_DOCUMENT");
      const batch = db.batch();
      chunk.forEach((row, i) => batch.set(collection.doc(row.sentence_id),
        {...row, embedding: vectors[i], embedding_model: cfg.embedding_model}));
      await batch.commit();
    }
  } finally { await db.terminate(); }
}

if (isMain(import.meta.url)) {
  await runMain(async () => {
    const {values} = parseCli("embed_corpus", "Prepare or write the packaged sample corpus to the allow-listed Firestore vector index.", {
      apply: {type: "boolean", help: "Use the configured cloud services"},
    });
    await index(settings(), Boolean(values.apply));
  });
}
