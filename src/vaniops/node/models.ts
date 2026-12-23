import { z } from "zod";

const date = z.preprocess((value) => {
  if (typeof value === "string") return new Date(value);
  if (value && typeof value === "object" && "toDate" in value && typeof value.toDate === "function") {
    return value.toDate();
  }
  return value;
}, z.date());
 
export const Sentence = z.object({
  sentence_id: z.string(),
  doc_id: z.string(),
  doc_rev: z.string(),
  step_no: z.number().int().nullable().default(null),
  text: z.string(),
  is_safety_critical: z.boolean().default(false),
  requires: z.array(z.string()).default([]),
});
export type Sentence = z.infer<typeof Sentence>;

export const SopDocument = z.object({
  doc_id: z.string(),
  title: z.string(),
  rev: z.string(),
  applies_to: z.array(z.string()),
  sentences: z.array(Sentence),
});
export type SopDocument = z.infer<typeof SopDocument>;

export const TicketSentence = z.object({
  sentence_id: z.string(),
  text: z.string(),
});
export type TicketSentence = z.infer<typeof TicketSentence>;

export const Ticket = z.object({
  ticket_id: z.string(),
  asset_id: z.string(),
  opened: z.string(),
  closed: z.string().nullable().default(null),
  status: z.enum(["OPEN", "CLOSED"]),
  sentences: z.array(TicketSentence),
});
export type Ticket = z.infer<typeof Ticket>;

export const Asset = z.object({
  asset_id: z.string(),
  name: z.string(),
  line: z.string().default(""),
  primary_bearing: z.string(),
  compatible_parts: z.array(z.string()),
  sop_applies: z.boolean().default(true),
});
export type Asset = z.infer<typeof Asset>;

export const Spare = z.object({
  part_code: z.string(),
  description: z.string(),
  dims_mm: z.string(),
  bin: z.string(),
  on_hand: z.number().int(),
  reserved: z.number().int().default(0),
});
export type Spare = z.infer<typeof Spare>;

export const PermitStatus = z.enum(["NONE", "ACTIVE", "REVOKED", "EXPIRED"]);
export type PermitStatus = z.infer<typeof PermitStatus>;

export const Permit = z.object({
  asset_id: z.string(),
  scope: z.string().default("plant"),
  status: PermitStatus.default("NONE"),
  permit_no: z.string().nullable().default(null),
  loto_key_no: z.string().nullable().default(null),
  issued_by: z.string().nullable().default(null),
  issued_at: date.nullable().default(null),
  expires_at: date.nullable().default(null),
  watermark: z.string().default("MOCK"),
});
export type Permit = z.infer<typeof Permit>;

export const ChallengeKind = z.enum(["isolation_ack", "reserve_part"]);
export type ChallengeKind = z.infer<typeof ChallengeKind>;

export const ChallengeStatus = z.enum(["CREATED", "ARMED", "AFFIRMED", "NEGATED", "UNCLEAR", "EXPIRED", "STALE", "SUPERSEDED", "CONSUMED"]);
export type ChallengeStatus = z.infer<typeof ChallengeStatus>;

export const Challenge = z.object({
  challenge_id: z.string(),
  session_id: z.string(),
  asset_id: z.string(),
  kind: ChallengeKind,
  part_code: z.string().nullable().default(null),
  status: ChallengeStatus.default("CREATED"),
  created_at: date,
  armed_at: date.nullable().default(null),
  expires_at: date,
  reply_text: z.string().nullable().default(null),
  work_order_no: z.string().nullable().default(null),
  say_hint: z.string().default(""),
  marker: z.number().int().nullable().default(null),
  output_seen: z.boolean().default(false),
  output_text: z.string().default(""),
});
export type Challenge = z.infer<typeof Challenge>;

export const IsolationAck = z.object({
  asset_id: z.string(),
  challenge_id: z.string(),
  reply_text: z.string(),
  confirmed_at: date,
});
export type IsolationAck = z.infer<typeof IsolationAck>;

export const WorkOrder = z.object({
  wo_no: z.string(),
  idempotency_key: z.string(),
  session_id: z.string(),
  asset_id: z.string(),
  part_code: z.string(),
  qty: z.number().int().default(1),
  status: z.enum(["OPEN", "VOIDED"]).default("OPEN"),
  demo: z.boolean().default(false),
  fault_summary_en: z.string(),
  evidence: z.array(z.string()).default([]),
  created_at: date,
});
export type WorkOrder = z.infer<typeof WorkOrder>;

export const Reservation = z.object({
  key: z.string(),
  part_code: z.string(),
  qty: z.number().int().default(1),
  status: z.enum(["ACTIVE", "RELEASED"]).default("ACTIVE"),
  wo_no: z.string(),
  session_id: z.string(),
  created_at: date.nullable().default(null),
});
export type Reservation = z.infer<typeof Reservation>;

export const AuditEvent = z.object({
  seq: z.number().int(),
  ts: date,
  session_id: z.string(),
  type: z.string(),
  data: z.record(z.string(), z.unknown()).default({}),
});
export type AuditEvent = z.infer<typeof AuditEvent>;

export const Flag = z.object({
  flag_id: z.string(),
  session_id: z.string(),
  severity: z.enum(["info", "warning", "emergency"]),
  reason: z.string(),
  status: z.enum(["open", "acked"]).default("open"),
  created_at: date,
});
export type Flag = z.infer<typeof Flag>;

export const SessionRecord = z.object({
  session_id: z.string(),
  asset_id: z.string(),
  started_at: date,
  ended_at: date.nullable().default(null),
  status: z.enum(["prepared", "live", "disconnected", "ended"]).default("live"),
  stage: z.string().default("DIAGNOSE"),
  demo: z.boolean().default(false),
  /** Who opened the session: the signed-in user id, or "shared-token". Null for older records. */
  owner_uid: z.string().nullable().default(null),
  last_seen_at: date,
  isolation: z.record(z.string(), IsolationAck).default({}),
  evidence_ids: z.array(z.string()).default([]),
  usage: z.record(z.string(), z.unknown()).default({}),
  metrics: z.record(z.string(), z.unknown()).default({}),
});
export type SessionRecord = z.infer<typeof SessionRecord>;

export const DailyUsage = z.object({
  date: z.string(),
  audio_minutes: z.number().default(0.0),
  spend_usd: z.number().default(0.0),
  sessions_started: z.number().int().default(0),
});
export type DailyUsage = z.infer<typeof DailyUsage>;

export const ReserveRequest = z.object({
  key: z.string(),
  session_id: z.string(),
  asset_id: z.string(),
  part_code: z.string(),
  fault_summary_en: z.string(),
  evidence: z.array(z.string()),
  now: date,
  demo: z.boolean(),
  ledger_seq: z.number().int(),
  order_seq: z.number().int(),
  /** Permit scopes of which one must be active when the write commits. Empty when the policy needs no permit. */
  permit_scopes: z.array(z.string()).optional(),
});
export type ReserveRequest = z.infer<typeof ReserveRequest>;

export const TxnOutcome = z.object({
  status: z.enum(["created", "already_exists", "out_of_stock", "not_found", "permit_inactive"]),
  work_order_no: z.string().nullable().default(null),
  bin: z.string().nullable().default(null),
  remaining_available: z.number().int().nullable().default(null),
  on_hand: z.number().int().nullable().default(null),
  reserved_before: z.number().int().nullable().default(null),
  reserved_after: z.number().int().nullable().default(null),
});
export type TxnOutcome = z.infer<typeof TxnOutcome>;

export const ResetOutcome = z.object({
  spares: z.number().int(),
  permits_revoked: z.number().int(),
  work_orders_voided: z.number().int(),
});
export type ResetOutcome = z.infer<typeof ResetOutcome>;

export interface SessionCtx {
  session_id: string;
  asset_id: string;
  demo: boolean;
}
export const spareAvailable = (spare: Spare): number => spare.on_hand - spare.reserved;
export const publicSpare = (spare: Spare) => ({ ...spare, available: spareAvailable(spare) });
export function effectivePermitStatus(permit: Permit, now: Date): PermitStatus {
  return permit.status === "ACTIVE" && permit.expires_at && now >= permit.expires_at
    ? "EXPIRED" : permit.status;
}
