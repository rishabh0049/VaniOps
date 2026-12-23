import { z } from "zod";

/** Every id a client can send. Ids become database document paths, so no slashes or dots. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const Id = z.string().regex(ID_PATTERN);
const AssetId = Id.max(32);

export const TurnMode = z.enum(["auto", "hybrid", "ptt"]);
export type TurnMode = z.infer<typeof TurnMode>;

export const SessionPrepare = z.object({
  type: z.literal("session.prepare"),
  asset_id: AssetId,
  token: z.string().nullable().default(null),
  turn_mode: TurnMode.default("auto"),
});
export type SessionPrepare = z.infer<typeof SessionPrepare>;

export const SessionStart = z.object({
  type: z.literal("session.start"),
  asset_id: AssetId,
  token: z.string().nullable().default(null),
  turn_mode: TurnMode.default("auto"),
  demo: z.boolean().default(false),
  resume_session_id: Id.nullable().default(null),
  prepared_id: Id.nullable().default(null),
});
export type SessionStart = z.infer<typeof SessionStart>;

export const SessionEnd = z.object({
  type: z.literal("session.end"),
});
export type SessionEnd = z.infer<typeof SessionEnd>;

export const TurnStart = z.object({
  type: z.literal("turn.start"),
  client_ts_ms: z.number().nullable().default(null),
});
export type TurnStart = z.infer<typeof TurnStart>;

export const TurnEnd = z.object({
  type: z.literal("turn.end"),
  client_ts_ms: z.number().nullable().default(null),
});
export type TurnEnd = z.infer<typeof TurnEnd>;

export const AudioStreamEnd = z.object({
  type: z.literal("audio.stream_end"),
});
export type AudioStreamEnd = z.infer<typeof AudioStreamEnd>;

export const MicState = z.object({
  type: z.literal("mic.state"),
  muted: z.boolean(),
});
export type MicState = z.infer<typeof MicState>;

export const TextSend = z.object({
  type: z.literal("text.send"),
  text: z.string().min(1).max(300),
});
export type TextSend = z.infer<typeof TextSend>;

export const MetricClient = z.object({
  type: z.literal("metric.client"),
  name: z.enum(["barge_in_stop_ms", "ttfa_client_ms", "playout_underruns"]),
  value: z.number(),
  turn_id: z.string().nullable().default(null),
});
export type MetricClient = z.infer<typeof MetricClient>;

export const Ping = z.object({
  type: z.literal("ping"),
  t: z.number().nullable().default(null),
});
export type Ping = z.infer<typeof Ping>;

export const GateState = z.object({
  ack: z.record(z.string(), z.unknown()),
  permit: z.record(z.string(), z.unknown()),
  reserve: z.record(z.string(), z.unknown()),
});
export type GateState = z.infer<typeof GateState>;

export const LatencyTurnMsg = z.object({
  type: z.literal("latency.turn").default("latency.turn"),
  turn_id: z.string(),
  turn_type: z.string(),
  ttfa_gateway_ms: z.number().nullable(),
  ttfa_substantive_ms: z.number().nullable(),
  vad_wait_ms: z.number().nullable(),
  ovh_ms: z.number(),
  tool_ms: z.number(),
  region: z.string(),
  backend: z.string(),
  session_p50_ms: z.number().nullable(),
  session_p95_ms: z.number().nullable(),
});
export type LatencyTurnMsg = z.infer<typeof LatencyTurnMsg>;

export const ReceiptMsg = z.object({
  type: z.literal("receipt").default("receipt"),
  turn_id: z.string(),
  entity: z.string(),
  kind: z.enum(["part_code", "ticket", "bin", "step", "wo_no"]),
  status: z.enum(["verified", "violation"]),
  source_id: z.string().nullable().default(null),
});
export type ReceiptMsg = z.infer<typeof ReceiptMsg>;

export const PermitIssueBody = z.object({
  asset_id: AssetId,
  issued_by: z.string().min(1).max(80),
  loto_key_no: z.string().min(1).max(40),
  session_id: Id.nullable().default(null),
  ttl_hours: z.number().gt(0).lte(24).default(8),
  plant: z.boolean().default(false),
});
export type PermitIssueBody = z.infer<typeof PermitIssueBody>;

export const PermitRevokeBody = z.object({
  by: z.string().min(1).max(80),
  session_id: Id.nullable().default(null),
});
export type PermitRevokeBody = z.infer<typeof PermitRevokeBody>;

export const KillBody = z.object({
  on: z.boolean(),
});
export type KillBody = z.infer<typeof KillBody>;

export const ResetDemoBody = z.object({
  confirm: z.boolean(),
  session_id: Id.nullable().default(null),
});
export type ResetDemoBody = z.infer<typeof ResetDemoBody>;

export const ClientMessage = z.discriminatedUnion("type", [
  SessionPrepare, SessionStart, SessionEnd, TurnStart, TurnEnd, AudioStreamEnd, MicState, TextSend, MetricClient, Ping,
]);
export type ClientMessage = z.infer<typeof ClientMessage>;
