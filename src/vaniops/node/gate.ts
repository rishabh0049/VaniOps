import type { Audit } from "./audit.js";
import type { Settings } from "./config.js";
import { asksQuestion, classifyReply } from "./confirmation.js";
import type { Knowledge } from "./knowledge.js";
import { Challenge, ChallengeKind, type ChallengeStatus, type Permit, type SessionCtx, effectivePermitStatus } from "./models.js";
import { resolvePart, spokenAsset, spokenDims, spokenPart } from "./part-codes.js";
import type { Permits, Repository } from "./repository.js";
import { fail, ok, type ToolResult } from "./result.js";
import type { Transcripts } from "./transcripts.js";
import { newId, systemClock, warn, type Clock } from "./util.js";

export const safeId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.:\-]{1,64}$/.test(value);

const pending = new Set<ChallengeStatus>(["CREATED","ARMED"]);
const resultByState: Record<ChallengeStatus,string> = {
  CREATED: "not_armed", ARMED: "no_reply", AFFIRMED: "affirmed", CONSUMED: "affirmed",
  NEGATED: "negated", UNCLEAR: "unclear", EXPIRED: "expired", STALE: "stale", SUPERSEDED: "stale",
};

export function permitPayload(permit: Permit | undefined, now: Date) {
  if (!permit || effectivePermitStatus(permit, now) !== "ACTIVE") return { active: false };
  return {active: true, permit_no: permit.permit_no, loto_key_no: permit.loto_key_no,
    issued_by: permit.issued_by, expires_at: permit.expires_at?.toISOString() ?? null};
}

export function gateState(challenges: Challenge[], permit: Permit | undefined, now: Date) {
  const iso = challenges.filter((c) => c.kind === "isolation_ack");
  const decided = iso.findLast((c) => ["AFFIRMED","CONSUMED","NEGATED"].includes(c.status));
  const affirmed = decided?.status === "NEGATED" ? undefined : decided;
  const ack = affirmed ? { status: "affirmed", reply_text: affirmed.reply_text,
    at: (affirmed.armed_at ?? affirmed.created_at).toISOString() } :
    { status: iso.some((c) => pending.has(c.status)) ? "pending" : "none" };
  const last = challenges.findLast((c) => c.kind === "reserve_part");
  const reserve = last ? { status: pending.has(last.status) ? "pending" :
    ["AFFIRMED","CONSUMED"].includes(last.status) ? last.status.toLowerCase() : "none",
    part_code: last.part_code, ...(last.work_order_no ? {wo_no: last.work_order_no} : {}) } : { status: "none" };
  const permitChip = permit ? { status: effectivePermitStatus(permit,now), permit_no: permit.permit_no,
    loto_key_no: permit.loto_key_no, issued_by:permit.issued_by,
    expires_at: permit.expires_at?.toISOString() ?? null, scope:permit.scope } : {status:"NONE"};
  return {ack, permit:permitChip, reserve};
}

export class ConfirmationGate {
  private readonly current = new Map<string, Challenge>();
  /** Challenges whose question the model has not managed to ask yet. */
  private readonly unasked = new Set<string>();
  /** Challenges being resolved right now; the end of the model turn must not expire them underneath. */
  private readonly resolving = new Set<string>();
  /** The model has said something since the last turn ended. */
  private spoke = false;
  constructor(private readonly repo: Repository, private readonly permits: Permits,
    readonly transcripts: Transcripts, private readonly kb: Knowledge, private readonly audit: Audit,
    private readonly cfg: Settings, private readonly ctx: SessionCtx,
    private readonly clock: Clock = systemClock, private readonly id = newId) {}

  challenges() { return [...this.current.values()]; }

  private async save(c: Challenge) {
    try { await this.repo.putChallenge({...c}); }
    catch { warn("[gate] challenge write-behind failed", {challenge_id: c.challenge_id}); }
  }

  async request(kind: unknown, part: unknown): Promise<ToolResult> {
    try { return await this.create(kind,part); }
    catch {
      warn("[gate.request] unexpected error");
      return fail("INTERNAL_ERROR", "confirmation request failed");
    }
  }

  private async create(raw: unknown, rawPart: unknown): Promise<ToolResult> {
    const parsed = ChallengeKind.safeParse(raw);
    if (!parsed.success) return fail("INVALID_ARGUMENT", `unknown kind '${String(raw)}'`);
    const kind = parsed.data;
    const {session_id, asset_id} = this.ctx;
    const session = await this.repo.getSession(session_id);
    if (!session || session.status === "ended") return fail("SESSION_NOT_FOUND", "session not active");
    const asset = this.kb.asset(asset_id);
    if (!asset || session.asset_id !== asset_id) return fail("ASSET_NOT_BOUND", "asset not bound to this session");

    let part: string | null = null;
    let hint = `${spokenAsset(asset_id)} ko isolate aur lock-out kar diya hai - aapne apna lock lagaya aur verify kiya? Haan ya nahi bolein.`;
    if (kind === "reserve_part") {
      if (!rawPart) return fail("INVALID_ARGUMENT", "part_code is required for reserve_part");
      const match = resolvePart(rawPart,this.kb.catalog,asset);
      if (match.kind === "AMBIGUOUS") return fail("PART_AMBIGUOUS", "ambiguous part code", {candidates:match.candidates});
      if (match.kind !== "EXACT" || !match.canonical) return fail("PART_NOT_FOUND", "part code not found", {candidates:match.candidates});
      part = match.canonical;
      if (!asset.compatible_parts.includes(part)) return fail("PART_NOT_COMPATIBLE",
        "part not on this asset's data sheet", {listed_parts:asset.compatible_parts});
      const missing: string[] = [];
      if (this.cfg.isolation_policy !== "permit" && !session.isolation[asset_id]) missing.push("isolation_ack");
      if (this.cfg.isolation_policy !== "spoken" && !await this.permits.getActive(asset_id,session_id,this.clock.now())) missing.push("permit");
      if (missing.length) return fail("PREREQUISITE_MISSING", "earlier steps missing", {missing});
      const dims = this.kb.spare(part)?.dims_mm;
      hint = `${spokenAsset(asset_id)} ke liye ek ${spokenPart(part)} bearing${dims ? ` (${spokenDims(dims)})` : ""} reserve karke work order kholun? Haan ya nahi bolein.`;
    }

    const replaced = this.challenges().filter((c) => c.kind === kind &&
      (pending.has(c.status) || (kind === "reserve_part" && c.status === "AFFIRMED")));
    for (const c of replaced) {
      if (c.status === "AFFIRMED") await this.repo.putChallenge({...c,status:"SUPERSEDED"});
    }
    for (const c of replaced) {
      c.status = "SUPERSEDED";
      void this.save(c);
    }
    const now = this.clock.now();
    const challenge = Challenge.parse({challenge_id:this.id("ch"),session_id,asset_id,kind,
      part_code:part, created_at:now, expires_at:new Date(+now+60_000),say_hint:hint});
    this.current.set(challenge.challenge_id,challenge);
    await this.save(challenge);
    const result = {challenge_id:challenge.challenge_id, kind, part_code:part, say_hint:hint};
    this.audit.emit(session_id,"gate.challenge_created",result);
    return ok(result);
  }

  onOutputActivity(text = "") {
    this.spoke = true;
    for (const c of this.current.values()) {
      if (c.status !== "CREATED") continue;
      c.output_seen = true;
      c.output_text += text;
    }
  }

  /** A challenge arms only at the end of a model turn that asked its question, and lives for one model turn after. */
  onTurnComplete() {
    const now = this.clock.now();
    const spoke = this.spoke;
    this.spoke = false;
    for (const c of this.current.values()) {
      if (c.status === "ARMED" && spoke && !this.resolving.has(c.challenge_id)) {
        // The model moved on without reading the answer, so whatever is said next is not an answer to this question.
        c.status = "STALE";
        void this.save(c);
        continue;
      }
      if (c.status !== "CREATED" || !c.output_seen) continue;
      if (this.cfg.gate_require_question_check && !asksQuestion(c.output_text, c)) {
        this.unasked.add(c.challenge_id);
        this.audit.emit(c.session_id,"gate.question_not_verified",{challenge_id:c.challenge_id, heard:c.output_text.slice(0,300)});
        c.output_text = ""; // the whole question has to come in one turn
        continue;
      }
      this.unasked.delete(c.challenge_id);
      c.status = "ARMED";
      c.armed_at = now;
      c.expires_at = new Date(+now + this.cfg.challenge_ttl_s * 1000);
      c.marker = this.transcripts.mark();
      this.audit.emit(c.session_id,"gate.challenge_armed",{challenge_id:c.challenge_id});
      void this.save(c);
    }
  }

  /** A resumed session trusts the store over this instance's memory: another instance may have moved it on. */
  async restore() {
    const stored = await this.repo.listChallenges(this.ctx.session_id);
    this.current.clear();
    this.unasked.clear();
    this.spoke = false;
    for (const c of stored) this.current.set(c.challenge_id, c);
  }

  onInterruption(reconnect = false) {
    for (const c of this.current.values()) {
      if (c.status !== "CREATED" && !(reconnect && c.status === "ARMED")) continue;
      c.status = "STALE";
      void this.save(c);
    }
  }

  markConsumed(id: string, order: string) {
    const c = this.current.get(id);
    if (c?.status === "AFFIRMED") {
      c.status = "CONSUMED";
      c.work_order_no = order;
    }
  }

  async resolve(id: unknown): Promise<ToolResult> {
    const key = String(id);
    this.resolving.add(key);
    const result = await this.resolveInternal(id).catch(() => {
      warn("[gate.resolve] unexpected error", {session_id: this.ctx.session_id});
      return fail("INTERNAL_ERROR","confirmation resolve failed");
    });
    this.resolving.delete(key);
    return result;
  }

  private async resolveInternal(id: unknown): Promise<ToolResult> {
    if (typeof id !== "string" || !safeId(id.trim())) return fail("INVALID_ARGUMENT", "bad challenge_id");
    const c = this.current.get(id);
    if (!c) return fail("CHALLENGE_NOT_FOUND","no such confirmation in this session");
    const now = this.clock.now();
    if ((c.status === "CREATED" && now >= c.expires_at) || (c.status === "ARMED" && now > c.expires_at)) {
      c.status = "EXPIRED";
      void this.save(c);
      return this.result(c,"expired");
    }
    if (c.status === "CREATED" && this.unasked.has(id)) return this.result(c,"question_not_verified");
    if (c.status !== "ARMED") return this.result(c,resultByState[c.status]);
    const marker = c.marker ?? this.transcripts.mark();
    await this.transcripts.waitSettled(marker,this.cfg.reply_quiet_ms,this.cfg.reply_wait_max_ms);
    if ((c.status as ChallengeStatus) !== "ARMED") return this.result(c,resultByState[c.status]);
    const reply = this.transcripts.textSince(marker).trim();
    if (!reply) return this.result(c,"no_reply");
    const verdict = classifyReply(reply,this.cfg.reply_max_words);
    c.reply_text = reply;
    c.status = verdict === "AFFIRM" ? "AFFIRMED" : verdict === "NEGATE" ? "NEGATED" : "UNCLEAR";
    try { await this.record(c, reply, now); }
    catch {
      this.audit.emit(c.session_id,"gate.not_recorded",{challenge_id:id, status:c.status});
      c.status = "UNCLEAR";
      await this.save(c);
      return fail("DB_ERROR","could not record the answer");
    }
    await this.save(c);
    return this.result(c,resultByState[c.status]);
  }

  /** Permission is taken away first and granted last, and nothing is granted unless the answer is in the audit log. */
  private async record(c: Challenge, reply: string, at: Date) {
    const isolation = c.kind === "isolation_ack";
    if (isolation && c.status === "NEGATED") await this.withdrawAck(c);
    await this.audit.critical(c.session_id,"gate.resolved",{challenge_id:c.challenge_id,status:c.status,reply_text:reply});
    if (!isolation || c.status !== "AFFIRMED") return;
    const ack = {asset_id:c.asset_id, challenge_id:c.challenge_id, reply_text:reply, confirmed_at:at};
    await this.repo.putIsolationAck(c.session_id,ack);
    await this.audit.critical(c.session_id,"isolation.ack_recorded",{...ack, confirmed_at: at.toISOString()})
      .catch(() => warn("[gate] ack event not written", {challenge_id: c.challenge_id}));
  }

  private async withdrawAck(c: Challenge) {
    const isolation = (await this.repo.getSession(c.session_id))?.isolation;
    if (!isolation?.[c.asset_id]) return;
    const {[c.asset_id]: _withdrawn, ...rest} = isolation;
    await this.repo.updateSession(c.session_id,{isolation: rest});
    this.audit.emit(c.session_id,"isolation.ack_withdrawn",{asset_id:c.asset_id, challenge_id:c.challenge_id});
  }

  private async result(c: Challenge,status: string) {
    const data: Record<string, unknown> = {status,reply_text:c.reply_text,kind:c.kind};
    if (c.kind === "isolation_ack") {
      try {
        data.permit = permitPayload(await this.permits.getActive(c.asset_id,c.session_id,this.clock.now()),this.clock.now());
      } catch {
        data.permit = {active:false,error:"permit system unavailable"};
      }
    }
    return ok(data);
  }
}
