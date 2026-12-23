import { FieldValue, type Firestore } from "@google-cloud/firestore";
import type { GoogleGenAI } from "@google/genai";
import type { Settings } from "./config.js";
import type { Hit, Knowledge, Retriever } from "./knowledge.js";
import { geminiClient } from "./live.js";

export const dimensions = 768;
type EmbeddingClient = {models: Pick<GoogleGenAI["models"], "embedContent">};

export async function embed(client: EmbeddingClient, model: string, texts: string[],
  taskType: "RETRIEVAL_QUERY" | "RETRIEVAL_DOCUMENT", abortSignal?: AbortSignal) {
  const response = await client.models.embedContent({model, contents: texts,
    config: {taskType, outputDimensionality: dimensions, abortSignal}});
  const rows = response.embeddings?.map((row) => row.values ?? []) ?? [];
  if (rows.length !== texts.length || rows.some((row) => row.length !== dimensions || row.some((n) => !Number.isFinite(n)))) {
    throw new Error("Unexpected embedding response");
  }
  return rows.map((row) => FieldValue.vector(row));
}

export class FirestoreVectorRetriever implements Retriever {
  private client?: EmbeddingClient;
  constructor(private readonly db: Firestore, private readonly cfg: Settings, private readonly kb: Knowledge,
    private readonly clientFor: () => EmbeddingClient = () => geminiClient(cfg)) {}
  async search(query: string, asset: string, limit: number) {
    const local = this.kb.searchBm25(query, asset, limit);
    if (!local.applicable) return local;
    const [vector] = await embed(this.client ??= this.clientFor(), this.cfg.embedding_model,
      [query], "RETRIEVAL_QUERY", AbortSignal.timeout(this.cfg.embed_timeout_ms));
    const candidates = await this.db.collection("kb_sentences").findNearest("embedding", vector, {
      distanceMeasure: "COSINE", limit: Math.max(limit, this.kb.corpus().length),
    }).get();
    const hits: Hit[] = [];
    for (const [rank, row] of candidates.docs.entries()) {
      const source = this.kb.sentence(row.id);
      if (source?.kind !== "sop") continue;
      hits.push({...source, score: 1 / (rank + 1)});
      if (hits.length === limit) break;
    }
    return {...local, hits, required: this.kb.required(hits.map((hit) => hit.sentence_id)),
      low_confidence: !hits.length, stage: "vector"};
  }
}
