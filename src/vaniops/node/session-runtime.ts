import { Type, type FunctionDeclaration, type Schema } from "@google/genai";
import type { Audit } from "./audit.js";
import type { Settings } from "./config.js";
import { ConfirmationGate, permitPayload, safeId } from "./gate.js";
import { Evidence, GroundingMonitor } from "./grounding.js";
import { searchCascade, type Knowledge, type Retriever } from "./knowledge.js";
import { Flag, spareAvailable, type SessionCtx, type SessionRecord } from "./models.js";
import { resolvePart } from "./part-codes.js";
import { dossier, systemPrompt } from "./prompts.js";
import type { Permits, Repository } from "./repository.js";
import { fail, ok, type ToolResult } from "./result.js";
import { Transcripts } from "./transcripts.js";
import { deadline, newId, round, warn } from "./util.js";
import type { WorkOrders } from "./work-orders.js";

const string: Schema = {type: Type.STRING};
function declaration(name: string, description: string, properties: Record<string, Schema>, required = Object.keys(properties)): FunctionDeclaration {
  return {name, description, parameters: {type: Type.OBJECT, properties, required}};
}
export const tools = [
  declaration("diagnose", "Look up the procedure, past tickets and spare stock for this drive. Invoke this tool first, once for each new maintenance question the fitter describes, using his own words as the English query; never invoke it at the greeting or before he has described a problem.", {query: string}),
  declaration("search_procedure", "Search the procedure for one step. Invoke only for a follow-up about a step after diagnose has been called.", {query: string, max_results: {type: Type.INTEGER}}, ["query"]),
  declaration("check_spares", "Check one spare part's bin, stock and fit for this drive. Invoke only when he names a part code.", {part_code: string}),
  declaration("cite_sources", "Record the sentence ids you used. Invoke once per answer, after you have started speaking.", {sentence_ids: {type: Type.ARRAY, items: string}}),
  declaration("request_confirmation", "Ask the server for a confirmation question (kind isolation_ack or reserve_part). Invoke only after he accepts the offer, then speak the returned say_hint verbatim.", {kind: string, part_code: string}, ["kind"]),
  declaration("resolve_confirmation", "Get the server's verdict on his spoken reply to the last confirmation question. Invoke only after he has replied.", {challenge_id: string}),
  declaration("check_permit", "Check whether the plant permit for this drive is active. Invoke only after he says the supervisor issued it, or if he asks.", {}),
  declaration("open_work_order", "Open the work order and reserve one bearing. Invoke only after the reserve confirmation returned affirmed.", {challenge_id: string, part_code: string, fault_summary: string}),
  declaration("escalate_to_supervisor", "Flag the supervisor. Invoke for danger words, for a question you cannot answer, or when low_confidence is true.", {reason: string, severity: string}),
];
export type ToolActivity = (phase: "start" | "end", name: string, data: Record<string, unknown>) => void;

export interface SessionServices {
  cfg: Settings; kb: Knowledge; audit: Audit; repo: Repository; permits: Permits; orders: WorkOrders; vector?: Retriever;
}

export function promptFor(assetId: string, {cfg, kb}: SessionServices) {
  const asset = kb.asset(assetId)!;
  return systemPrompt(asset, kb, kb.assetIds(), cfg.dossier_preload ? dossier(asset, kb).text : undefined);
}

export class Runtime {
  readonly transcripts = new Transcripts();
  readonly evidence = new Evidence();
  readonly committed = new Set<string>();
  readonly grounding = new GroundingMonitor(this.evidence, this.committed);
  readonly gate: ConfirmationGate;
  readonly dossierIds: string[];
  activity?: ToolActivity;
  active = true;
  readonly createdAt = performance.now();
  resumeHandle?: string;

  constructor(readonly ctx: SessionCtx, readonly services: SessionServices) {
    const {repo, permits, kb, audit, cfg} = services;
    this.gate = new ConfirmationGate(repo, permits, this.transcripts, kb, audit, cfg, ctx);
    this.dossierIds = cfg.dossier_preload ? dossier(kb.asset(ctx.asset_id)!, kb).sentenceIds : [];
    for (const id of this.dossierIds) this.evidence.addSentence(id, kb.sentence(id)!.text);
  }

  /** Take over a resumed session from what is stored, whichever instance last served it. */
  async restore(record: SessionRecord) {
    await this.gate.restore();
    for (const id of record.evidence_ids) this.evidence.addSentence(id, this.services.kb.sentence(id)?.text ?? "");
    for (const challenge of this.gate.challenges()) if (challenge.work_order_no) this.committed.add(challenge.work_order_no);
  }

  async call(name: string, args: Record<string, unknown>, id: string): Promise<ToolResult> {
    if (!this.active) return fail("SESSION_NOT_FOUND", "no live session for this tool call");
    const {audit} = this.services;
    const sid = this.ctx.session_id;
    const recorded = name === "open_work_order" ? {challenge_id: args.challenge_id, part_code: args.part_code} : args;
    const start = performance.now();
    audit.emit(sid, "tool.called", {call_id: id, name, args: JSON.stringify(recorded).slice(0, 300)});
    this.activity?.("start", name, {args: recorded});
    let result: ToolResult;
    try { result = await this.execute(name, args); }
    catch {
      warn("[tools] unexpected error", {tool: name});
      result = fail("INTERNAL_ERROR", `${name} failed`);
    }
    const ms = round(performance.now() - start, 2);
    audit.emit(sid, "tool.result", {call_id: id, name, success: result.success, code: result.code, ms, args: recorded});
    this.activity?.("end", name, {code: result.code, success: result.success, ms});
    return result;
  }

  private async partInfo(raw: string) {
    const {kb, repo, cfg} = this.services;
    const asset = kb.asset(this.ctx.asset_id);
    const match = resolvePart(raw, kb.catalog, asset);
    for (const code of match.candidates) this.evidence.add("part_code", code, `spares:${code}`);
    const matchPayload = {kind: match.kind, canonical: match.canonical, candidates: match.candidates};
    if (match.kind !== "EXACT" || !match.canonical) return {match: matchPayload, spare: null, compatible_with_asset: false};
    const spare = await deadline(repo.getSpare(match.canonical), cfg.firestore_read_timeout_ms);
    if (spare) {
      this.evidence.add("part_code", spare.part_code, `spares:${spare.part_code}`);
      this.evidence.add("bin", spare.bin, `spares:${spare.part_code}`);
    }
    return {match: matchPayload, spare: spare ? {bin: spare.bin, on_hand: spare.on_hand, reserved: spare.reserved,
      available: spareAvailable(spare)} : null, compatible_with_asset: Boolean(asset?.compatible_parts.includes(match.canonical))};
  }

  private async search(query: unknown, max: number, diagnose: boolean) {
    if (typeof query !== "string" || !query.trim() || [...query].length > 300) {
      return fail("INVALID_ARGUMENT", "query must be 1..200 characters");
    }
    const {kb, cfg, vector} = this.services;
    const asset = kb.asset(this.ctx.asset_id);
    if (!asset) return fail("ASSET_NOT_BOUND", "asset not bound");
    const [result, part] = await Promise.all([
      searchCascade(kb, vector, query, asset.asset_id, max, cfg.embed_timeout_ms, cfg.retriever === "hybrid"),
      diagnose ? this.partInfo(asset.primary_bearing).catch(() => ({
        match: null, spare: null, compatible_with_asset: false, error: "stock unavailable",
      })) : undefined,
    ]);
    for (const hit of [...result.hits, ...result.required]) this.evidence.addSentence(hit.sentence_id, hit.text);
    const hits = result.hits.map(({sentence_id, text, score, is_safety_critical}) =>
      ({sentence_id, text, score: round(score, 3), is_safety_critical}));
    const common = {applicable: result.applicable, doc: result.doc, hits,
      required: result.required, low_confidence: result.low_confidence};
    if (!diagnose) return ok(common);
    const tickets = kb.searchTickets(query, asset.asset_id);
    for (const ticket of tickets) {
      this.evidence.add("ticket", ticket.ticket_id, ticket.ticket_id);
      for (const row of ticket.sentences) this.evidence.addSentence(row.sentence_id, row.text);
    }
    return ok({...common, tickets: tickets.map(({ticket_id, status, opened, closed, sentences}) => ({
      ticket_id, status, opened, closed, sentences, ...(status === "CLOSED" ? {note: "Historical ticket - not the current fault"} : {}),
    })), suggested_part: part});
  }

  private async execute(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const {audit, repo, permits, cfg, orders} = this.services;
    const {session_id, asset_id} = this.ctx;
    switch (name) {
      case "diagnose": return this.search(args.query, 3, true);
      case "search_procedure": {
        const max = Number(args.max_results ?? 3);
        if (!Number.isFinite(max)) return fail("INVALID_ARGUMENT", "max_results must be an integer");
        return this.search(args.query, Math.max(1, Math.min(Math.trunc(max), 5)), false);
      }
      case "check_spares":
        if (typeof args.part_code !== "string" || !args.part_code.trim() || args.part_code.length > 80) {
          return fail("INVALID_ARGUMENT", "part_code is required");
        }
        try { return ok(await this.partInfo(args.part_code)); }
        catch { return fail("DB_ERROR", "spares ledger unavailable"); }
      case "cite_sources": {
        const ids: unknown = args.sentence_ids;
        if (!Array.isArray(ids) || ids.length > 20 || !ids.every((id) => typeof id === "string" && safeId(id.trim()))) {
          return fail("INVALID_ARGUMENT", "sentence_ids must be up to 20 ids");
        }
        const allowed = (id: string) => this.evidence.sentenceIds.has(id) || this.dossierIds.includes(id);
        const result = {accepted: ids.filter(allowed), rejected: ids.filter((id) => !allowed(id))};
        audit.emit(session_id, "sources.cited", result);
        return ok(result);
      }
      case "request_confirmation": return this.gate.request(args.kind, args.part_code);
      case "resolve_confirmation": return this.gate.resolve(args.challenge_id);
      case "check_permit": {
        const now = new Date();
        try {
          return ok(permitPayload(await deadline(permits.getActive(asset_id, session_id, now), cfg.firestore_read_timeout_ms), now));
        } catch { return fail("DB_ERROR", "permit system unavailable"); }
      }
      case "open_work_order": {
        if (typeof args.challenge_id !== "string" || !safeId(args.challenge_id.trim())) return fail("INVALID_ARGUMENT", "bad challenge_id");
        const result = await orders.open(this.ctx, args.challenge_id, args.part_code, args.fault_summary);
        const order = result.data.work_order_no;
        if (result.success && typeof order === "string") {
          this.gate.markConsumed(args.challenge_id, order);
          this.committed.add(order);
          this.evidence.add("wo_no", order, `work_orders:${order}`);
          for (const [kind, value] of [["bin", result.data.bin], ["part_code", result.data.part_code]] as const) {
            if (typeof value === "string") this.evidence.add(kind, value, `work_orders:${order}`);
          }
        }
        return result;
      }
      case "escalate_to_supervisor": {
        const flag = Flag.safeParse({flag_id: newId("flag"), session_id, severity: args.severity,
          reason: args.reason, created_at: new Date()});
        if (!flag.success || !flag.data.reason.trim() || flag.data.reason.length > 300) {
          return fail("INVALID_ARGUMENT", "reason 1..300 chars; severity info|warning|emergency");
        }
        try { await deadline(repo.raiseFlag(flag.data), cfg.firestore_read_timeout_ms); }
        catch { return {...fail("DB_ERROR", "could not flag the supervisor"), hint: "Tell him to stop and call the supervisor directly."}; }
        const {flag_id, severity, reason} = flag.data;
        audit.emit(session_id, "flag.raised", {flag_id, severity, reason});
        return ok({flag_id});
      }
      default: return fail("INVALID_ARGUMENT", `unknown tool ${name}`);
    }
  }
}
