import { round } from "./util.js";

const norm = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}_\s]/gu, " ").trim().replace(/\s+/g, " ");
export function percentile(values: number[], p: number) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const k = (sorted.length - 1) * p / 100;
  const lo = Math.floor(k);
  return round(sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (k - lo), 1);
}

interface Segment { text: string; audio?: number }
interface Turn {
  input?: number; vad?: number; received?: number; forwarded?: number;
  segments: Segment[]; tools: string[]; toolMs: number; interrupted: boolean;
}
const next = (): Turn => ({segments: [{text: ""}], tools: [], toolMs: 0, interrupted: false});

export class Latency {
  private turn = next();
  private index = 0;
  private readonly gateway: number[] = [];
  private readonly series: number[] = [];
  private readonly ack: Set<string>;
  constructor(private readonly id: string, ack: string[], private readonly backend: string,
    private readonly region: string, private readonly mode: string, private readonly dossier: boolean) {
    this.ack = new Set(ack.map(norm));
  }
  get turnId() { return `${this.id}:${this.index + 1}`; }
  in(ms: number) { this.gateway.push(ms); if (this.gateway.length > 500) this.gateway.shift(); }
  input(at: number) { if (this.turn.received === undefined) this.turn.input = at; }
  vad(at: number) { if (this.turn.received === undefined) this.turn.vad = at; }
  audio(received: number, forwarded: number) {
    this.turn.received ??= received;
    this.turn.forwarded ??= forwarded;
    this.turn.segments.at(-1)!.audio ??= received;
  }
  text(text: string) { this.turn.segments.at(-1)!.text += " " + text; }
  interrupt() { this.turn.interrupted = true; }
  tool(name: string, ms: number) {
    this.turn.tools.push(name);
    this.turn.toolMs += ms;
    const last = this.turn.segments.at(-1)!;
    if (last.text || last.audio !== undefined) this.turn.segments.push({text: ""});
  }

  finish() {
    const t = this.turn;
    this.turn = next();
    if (t.forwarded === undefined && !t.tools.length) return;
    const turnId = this.turnId;
    this.index++;
    const span = (a?: number, b?: number) => a !== undefined && b !== undefined ? round(b - a, 1) : null;
    const first = t.segments.find((part) => part.audio !== undefined && !this.ack.has(norm(part.text)))?.audio;
    const ttfa = span(t.input, t.forwarded);
    if (ttfa !== null) this.series.push(ttfa);
    const mean = this.gateway.length ? this.gateway.reduce((sum, value) => sum + value, 0) / this.gateway.length : 0;
    return {type: "latency.turn", turn_id: turnId, turn_index: this.index,
      turn_type: t.tools.includes("open_work_order") ? "write" : t.tools.length ? "tool" : this.dossier ? "dossier" : "no_tool",
      turn_mode: this.mode, ttfa_gateway_ms: ttfa, ttfa_substantive_ms: span(t.input, first),
      vad_wait_ms: span(t.input, t.vad), ovh_ms: round(mean + (span(t.received, t.forwarded) ?? 0) + t.toolMs, 2),
      tool_ms: round(t.toolMs, 2), tools: t.tools, interrupted: t.interrupted,
      region: this.region, backend: this.backend, session_p50_ms: percentile(this.series, 50),
      session_p95_ms: percentile(this.series, 95)};
  }
}

type TurnMetric = NonNullable<ReturnType<Latency["finish"]>>;
export class LatencyStore {
  private readonly rows: Array<TurnMetric & {session_id: string}> = [];
  add(id: string, payload: TurnMetric) {
    this.rows.push({...payload, session_id: id});
    if (this.rows.length > 5000) this.rows.shift();
  }
  summary(id: string | null) {
    const turns = this.rows.filter((row) => !id || row.session_id === id);
    const times = (rows: typeof turns) => rows.flatMap((row) => row.ttfa_gateway_ms ?? []);
    const ttfa = times(turns);
    const by_turn_type = Object.fromEntries([...Map.groupBy(turns, (row) => row.turn_type)].map(([key, rows]) => {
      const values = times(rows);
      return [key, {n: values.length, p50_ms: percentile(values, 50), p95_ms: percentile(values, 95)}];
    }));
    return {turns, p50_ms: percentile(ttfa, 50), p95_ms: percentile(ttfa, 95),
      ovh_p95_ms: percentile(turns.map((row) => row.ovh_ms), 95), by_turn_type};
  }
}
