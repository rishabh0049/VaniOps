import { createHash } from "node:crypto";
import type { Audit } from "./audit.js";
import type { Settings } from "./config.js";
import { safeId } from "./gate.js";
import type { Knowledge } from "./knowledge.js";
import type { SessionCtx, TxnOutcome } from "./models.js";
import { normalizePart,resolvePart } from "./part-codes.js";
import type { Permits, Repository } from "./repository.js";
import { fail, ok, type ErrorCode, type ToolResult } from "./result.js";
import { deadline, systemClock, warn, type Clock } from "./util.js";

export const idempotencyKey = (session: string, asset: string, part: string) =>
  createHash("sha256").update(`${session}|${asset}|${part}`).digest("hex").slice(0,32);

export class WorkOrders {
  private readonly duplicates = new Map<string,number>();
  constructor(private readonly repo: Repository, private readonly permits: Permits,
    private readonly kb: Knowledge, private readonly audit: Audit, private readonly cfg: Settings,
    private readonly clock: Clock = systemClock) {}

  async open(ctx: SessionCtx, id: unknown, part: unknown, summary: unknown): Promise<ToolResult> {
    try { return await this.create(ctx,id,part,summary); }
    catch {
      warn("[work_orders.open] unexpected error",{session_id:ctx.session_id});
      return fail("INTERNAL_ERROR","work order failed; nothing was written");
    }
  }

  private async create(ctx: SessionCtx, id: unknown, part: unknown, summary: unknown): Promise<ToolResult> {
    const {session_id, asset_id} = ctx;
    const refuse = (guard: string, code: ErrorCode, message: string, data?: Record<string, unknown>) => {
      this.audit.emit(session_id,"guard.failed",{guard,code});
      return fail(code,message,data);
    };
    const fields: string[] = [];
    if (typeof id !== "string" || !safeId(id.trim())) fields.push("challenge_id");
    if (typeof part !== "string" || !part.trim() || part.length > 40) fields.push("part_code");
    if (typeof summary !== "string" || !summary.trim() || summary.trim().length > 300) fields.push("fault_summary");
    if (fields.length || typeof id !== "string" || typeof part !== "string" || typeof summary !== "string") {
      return refuse("args","INVALID_ARGUMENT",`bad arguments: ${fields.join(", ")}`,{fields});
    }
    const now = this.clock.now();
    let record;
    let challenge;
    try {
      record = await this.repo.getSession(session_id);
      challenge = await this.repo.getChallenge(session_id,id);
    } catch {
      return refuse("session","DB_ERROR","store unavailable");
    }
    if (!record || record.status === "ended") return refuse("session","SESSION_NOT_FOUND","session not active");
    const asset = this.kb.asset(asset_id);
    if (!asset || record.asset_id !== asset_id) return refuse("asset","ASSET_NOT_BOUND","asset not bound");
    if (this.cfg.isolation_policy !== "permit" && !record.isolation[asset_id]) {
      return refuse("ack","ISOLATION_ACK_MISSING","isolation not acknowledged");
    }
    const wanted = normalizePart(part);
    const replay = challenge?.status === "CONSUMED" && challenge.kind === "reserve_part" &&
      challenge.asset_id === asset_id && challenge.part_code === wanted;
    // Flushed before the permit is read, so nothing slow sits between that check and the write.
    await this.audit.flush();
    if (!replay) {
      if (this.cfg.isolation_policy !== "spoken") {
        try {
          if (!await this.permits.getActive(asset_id,session_id,now)) return refuse("permit","PERMIT_NOT_ACTIVE","no active permit");
        } catch { return refuse("permit","DB_ERROR","permit system unavailable"); }
      }
      if (!challenge) return refuse("challenge","CHALLENGE_NOT_FOUND","no such confirmation");
      if (challenge.kind !== "reserve_part") return refuse("challenge","RESERVE_APPROVAL_MISSING","not a reserve confirmation");
      if (challenge.asset_id !== asset_id || challenge.part_code !== wanted) {
        return refuse("challenge","CHALLENGE_MISMATCH","confirmation was for a different asset or part");
      }
      if (challenge.status === "EXPIRED" || now > challenge.expires_at) return refuse("challenge","CHALLENGE_EXPIRED","confirmation expired");
      if (challenge.status !== "AFFIRMED") return refuse("challenge","RESERVE_APPROVAL_MISSING","user has not said yes");
    }
    const match = resolvePart(part,this.kb.catalog,asset);
    if (match.kind === "AMBIGUOUS") return refuse("part","PART_AMBIGUOUS","ambiguous part",{candidates:match.candidates});
    if (match.kind !== "EXACT" || !match.canonical) return refuse("part","PART_NOT_FOUND","part not found",{candidates:match.candidates});
    const canonical = match.canonical;
    if (!asset.compatible_parts.includes(canonical)) return refuse("part","PART_NOT_COMPATIBLE",
      "part not on this asset's data sheet",{listed_parts:asset.compatible_parts});
    const key = idempotencyKey(session_id,asset_id,canonical);
    const [ledger_seq,order_seq] = this.audit.reserve(session_id,2);
    const permit_scopes = !replay && this.cfg.isolation_policy !== "spoken" ? [session_id,"plant"] : [];
    let outcome: TxnOutcome;
    const timeout = this.cfg.firestore_txn_timeout_ms;
    try {
      outcome = await deadline(this.repo.reserve({key,session_id,asset_id,part_code:canonical,
        fault_summary_en:summary, evidence:record.evidence_ids, now,demo:ctx.demo,ledger_seq,order_seq,permit_scopes},
      AbortSignal.timeout(timeout)),timeout);
    } catch {
      warn("[work_orders.open] transaction failed",{session_id,part_code:canonical});
      // A commit can land after the deadline, so do not claim that nothing happened.
      return fail("DB_ERROR","could not confirm the work order; calling open_work_order again with the same challenge is safe and never reserves twice");
    }
    if (outcome.status === "out_of_stock") {
      this.audit.emit(session_id,"work_order.out_of_stock",{part_code:canonical});
      return fail("OUT_OF_STOCK","no stock available",{part_code:canonical,bin:outcome.bin,available:0});
    }
    if (outcome.status === "not_found") return fail("PART_NOT_FOUND","part not in the ledger");
    if (outcome.status === "permit_inactive") return refuse("permit","PERMIT_NOT_ACTIVE","no active permit");
    const wo_no = outcome.work_order_no!;
    if (outcome.status === "already_exists") {
      const count = (this.duplicates.get(wo_no) ?? 0) + 1;
      this.duplicates.set(wo_no,count);
      this.audit.emit(session_id,"work_order.duplicate_ignored",{wo_no,count});
    } else {
      this.audit.recordExternal(session_id,"ledger.updated",{part_code:canonical,on_hand:outcome.on_hand,
        reserved_before:outcome.reserved_before,reserved_after:outcome.reserved_after,key},ledger_seq);
      this.audit.recordExternal(session_id,"work_order.created",{wo_no,part_code:canonical,bin:outcome.bin,key},order_seq);
      if (challenge) {
        try { await this.repo.putChallenge({...challenge,status:"CONSUMED",work_order_no:wo_no}); }
        catch { warn("[work_orders] could not mark challenge consumed",{challenge_id:id}); }
      }
    }
    return ok({status:outcome.status,work_order_no:wo_no,part_code:canonical,bin:outcome.bin,
      remaining_available:outcome.remaining_available});
  }
}
