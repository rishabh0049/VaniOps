import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { Asset, Sentence, SopDocument, Spare, Ticket } from "./models.js";
import { deadline } from "./util.js";

const stopWords = new Set("a an the and or of to in on for with is are be it this that by at from as do does what next step kya hai se aa rahi raha ka ki ke mein me ko par aur kaun sa karna pehle bolo dobara tha thi hain".split(" "));
const stepWords: Record<string, number> = {one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5, chhe: 6, saat: 7, aath: 8, nau: 9};

function stem(raw: string) {
  const word = raw.length > 4 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0,-1) : raw;
  const suffix = ["ing", "ed", "es"].find((end) => word.length > end.length + 3 && word.endsWith(end));
  return suffix ? word.slice(0, -suffix.length) : word;
}

class Analyzer {
  private readonly phrases: [string, string][] = [];
  private readonly words = new Map<string, string>();
  constructor(synonyms: Record<string, string[]>) {
    for (const [canonical, variants] of Object.entries(synonyms)) {
      for (const raw of [canonical, ...variants]) {
        const variant = raw.toLowerCase().trim();
        if (variant.includes(" ")) this.phrases.push([variant, canonical]);
        else this.words.set(stem(variant), canonical);
      }
    }
    this.phrases.sort((a,b) => b[0].length - a[0].length);
  }

  tokens(input: string) {
    let text = input.normalize("NFKC").toLowerCase();
    for (const [phrase, canonical] of this.phrases) {
      text = text.replaceAll(phrase, () => ` ${canonical} `);
    }
    return (text.match(/[a-z0-9]+(?:-[a-z0-9]+)*|[\u0900-\u097f]+/g) ?? [])
      .filter((word) => !stopWords.has(word)).map(stem).map((word) => this.words.get(word) ?? word);
  }
}

class Index {
  private readonly corpus: { key: string; len: number; counts: Map<string, number> }[] = [];
  private readonly frequencies = new Map<string, number>();
  constructor(private readonly analyzer: Analyzer) {}

  add(key: string, text: string) {
    const tokens = this.analyzer.tokens(text);
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    for (const token of counts.keys()) this.frequencies.set(token, (this.frequencies.get(token) ?? 0) + 1);
    this.corpus.push({ key, len: tokens.length, counts });
  }

  search(query: string): [string, number][] {
    const terms = this.analyzer.tokens(query);
    const n = this.corpus.length;
    if (!n || terms.length === 0) return [];
    const average = this.corpus.reduce((sum, entry) => sum + entry.len, 0) / n;
    const scores: [string, number][] = this.corpus.map(({ key, len, counts }) => {
      let score = 0;
      for (const term of terms) {
        const count = counts.get(term);
        if (!count) continue;
        const df = this.frequencies.get(term)!;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        score += idf * count * 2.2 / (count + 1.2 * (0.25 + 0.75 * len / average));
      }
      return [key, score];
    });
    return scores.filter(([, score]) => score > 0).sort((a,b) => b[1] - a[1]);
  }
}

export interface Snippet { sentence_id: string; text: string }
export interface Hit extends Snippet { score: number; is_safety_critical: boolean; kind: string }
export interface RetrievalResult {
  query: string; asset_id: string; applicable: boolean; doc: { id: string; rev: string };
  hits: Hit[]; required: Snippet[]; low_confidence: boolean; stage: string;
}
export interface Retriever {
  search(query: string, assetId: string, limit: number): Promise<RetrievalResult>;
}

export class Knowledge {
  readonly catalog: string[];
  private readonly assets: Map<string, Asset>;
  private readonly sentences: Map<string, Sentence>;
  private readonly ticketSentences = new Map<string, { ticket: Ticket; text: string }>();
  private readonly analyzer: Analyzer;
  private readonly index: Index;

  constructor(readonly sop: SopDocument, readonly tickets: Ticket[], assets: Asset[],
    readonly spares: Spare[], synonyms: Record<string, string[]>, readonly ackPhrases: string[],
    readonly vocab: string[]) {
    this.assets = new Map(assets.map((asset) => [asset.asset_id, asset]));
    this.sentences = new Map(sop.sentences.map((item) => [item.sentence_id, item]));
    this.catalog = this.spares.map((item) => item.part_code);
    this.analyzer = new Analyzer(synonyms);
    this.index = new Index(this.analyzer);
    for (const item of sop.sentences) this.index.add(item.sentence_id, item.text);
    for (const ticket of tickets) {
      for (const item of ticket.sentences) this.ticketSentences.set(item.sentence_id, {ticket, text: item.text});
    }
  }

  static load(dir: string, extra?: string) {
    const json = (root: string, file: string): unknown => JSON.parse(readFileSync(join(root,file), "utf8"));
    const yaml = (file: string): unknown => parse(readFileSync(join(dir,file), "utf8"));
    const raw = z.object({ doc_id: z.string(), rev: z.string(), title: z.string(),
      applies_to: z.array(z.string()), sentences: z.array(z.record(z.string(), z.unknown())) })
      .parse(json(dir, "sop_brp001_revB.json"));
    const sop = SopDocument.parse({ ...raw, sentences: raw.sentences.map((s) => ({
      doc_id: raw.doc_id, doc_rev: raw.rev, ...s,
    })) });
    const tickets = z.object({tickets: z.array(Ticket)});
    const assets = z.object({assets: z.array(Asset)});
    return new Knowledge(
      sop,
      [...tickets.parse(json(dir,"tickets.json")).tickets,
        ...(extra ? tickets.parse(json(extra,"extra_tickets.json")).tickets : [])],
      [...assets.parse(json(dir,"assets.json")).assets,
        ...(extra ? assets.parse(json(extra,"extra_assets.json")).assets : [])],
      z.object({spares: z.array(Spare)}).parse(json(dir,"spares_seed.json")).spares,
      z.record(z.string(), z.array(z.string())).parse(yaml("synonyms.yaml") ?? {}),
      z.array(z.string()).parse(yaml("ack_phrases.yaml") ?? []),
      z.array(z.string()).parse(yaml("vocab.yaml") ?? []),
    );
  }

  assetIds() { return [...this.assets.keys()]; }
  asset(id: string) { return this.assets.get(id); }
  spare(code: string) { return this.spares.find((spare) => spare.part_code === code); }
  applicable(id: string) { return this.asset(id)?.sop_applies ?? false; }

  sentence(id: string) {
    const item = this.sentences.get(id);
    if (item) return { sentence_id: id, text: item.text, is_safety_critical: item.is_safety_critical, kind: "sop" };
    const ticket = this.ticketSentences.get(id);
    if (ticket) return { sentence_id: id, text: ticket.text, is_safety_critical: false,
      kind: "ticket", ticket_id: ticket.ticket.ticket_id, status: ticket.ticket.status };
    return undefined;
  }

  required(ids: string[]): Snippet[] {
    const found = new Set<string>();
    const pending = [...ids];
    for (const id of pending) {
      for (const requirement of this.sentences.get(id)?.requires ?? []) {
        if (!found.has(requirement)) {
          found.add(requirement);
          pending.push(requirement);
        }
      }
    }
    return [...found].map((id) => ({sentence_id: id, text: this.sentences.get(id)!.text}));
  }

  searchTickets(query: string, asset: string, max = 2) {
    const tickets = this.tickets.filter((item) => item.asset_id === asset)
      .sort((a,b) => b.opened.localeCompare(a.opened));
    const index = new Index(this.analyzer);
    for (const ticket of tickets) index.add(ticket.ticket_id, ticket.sentences.map((row) => row.text).join(" "));
    const ordered = new Set(index.search(query).map(([id]) => id));
    for (const ticket of tickets) ordered.add(ticket.ticket_id);
    return [...ordered].slice(0,max).map((id) => tickets.find((item) => item.ticket_id === id)!);
  }

  searchBm25(query: string, asset: string, max = 3): RetrievalResult {
    const applicable = this.applicable(asset);
    const result = { query, asset_id: asset, applicable, doc: {id: this.sop.doc_id, rev: this.sop.rev}, stage: "bm25" };
    if (!applicable) return {...result, hits: [], required: [], low_confidence: true};
    const word = /\bstep\s+(\d{1,2}|[a-z]+)\b/.exec(query.toLowerCase())?.[1];
    const step = word && (/^\d+$/.test(word) ? Number(word) : stepWords[word]);
    const ranked: [string, number][] = step === undefined ? this.index.search(query)
      : this.sop.sentences.filter((item) => item.step_no === step).map((item) => [item.sentence_id, 10]);
    const hits = ranked.slice(0,max).map(([id, score]) => ({ ...this.sentence(id)!, score }));
    return {...result, hits, required: this.required(hits.map((hit) => hit.sentence_id)),
      low_confidence: !hits.length || hits[0].score < 1 };
  }

  corpus() {
    return [
      ...this.sop.sentences.map((item) => ({sentence_id: item.sentence_id, doc_id: item.doc_id,
        doc_rev: item.doc_rev, kind: "sop", asset_id: null, text: item.text})),
      ...this.tickets.flatMap((ticket) => ticket.sentences.map((item) => ({ sentence_id: item.sentence_id,
        doc_id: ticket.ticket_id, doc_rev: "1", asset_id: ticket.asset_id, kind: "ticket", text: item.text }))),
    ];
  }
}

export async function searchCascade(kb: Knowledge, vector: Retriever | undefined, query: string,
  asset: string, max = 3, timeoutMs = 400, force = false): Promise<RetrievalResult> {
  const first = kb.searchBm25(query, asset, max);
  if (!vector || !first.applicable || (!force && !first.low_confidence && !/[\u0900-\u097f]/.test(query))) return first;
  try {
    const second = await deadline(vector.search(query, asset, max), timeoutMs);
    const hits = new Map<string, Hit>();
    const scores = new Map<string, number>();
    for (const list of [first.hits, second.hits]) {
      list.forEach((hit, index) => {
        if (!hits.has(hit.sentence_id)) hits.set(hit.sentence_id, hit);
        scores.set(hit.sentence_id, (scores.get(hit.sentence_id) ?? 0) + 1 / (61 + index));
      });
    }
    const ranked = [...scores].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0])).slice(0,max);
    const fused = ranked.map(([id,score]) => ({...hits.get(id)!, score: Number(score.toFixed(6))}));
    return {...first, hits: fused, required: kb.required(ranked.map(([id]) => id)),
      low_confidence: !fused.length, stage: "cascade"};
  } catch {
    return {...first, low_confidence: true, stage: "bm25_fallback"};
  }
}
