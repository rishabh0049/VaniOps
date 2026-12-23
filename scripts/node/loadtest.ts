import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket, type RawData } from "ws";
import { percentile } from "../../src/vaniops/node/latency.js";
import { isMain, parseCli, runMain } from "./cli.js";

/**
 * Load test for the voice gateway. Each virtual worker repeats a journey: connect, start a session, wait for the
 * greeting, say a few lines, then hold the session open streaming 20 ms microphone frames (the steady load a real
 * session puts on the gateway), then end it. Reports connect and turn latency, refusals, failures, and the
 * server's own event loop delay and memory, so the numbers show where it saturates.
 */
export interface LoadOptions {
  url: URL; token: string; origin: string; asset: string;
  sessions: number; rampS: number; durationS: number; holdS: number; thinkMs: number;
  texts: string[]; turnTimeoutMs: number; rejectBackoffMs: number;
}

export interface LoadReport {
  options: {sessions: number; ramp_s: number; duration_s: number; hold_s: number};
  sessions: {attempted: number; completed: number; peak_concurrent: number; rejected: Record<string, number>; failed: Record<string, number>};
  turns: {total: number; per_second: number};
  audio: {frames_sent: number; frames_received: number};
  latency_ms: Record<"connect" | "ready" | "first_audio" | "turn", {n: number; p50: number | null; p95: number | null; p99: number | null; max: number | null}>;
  server: {event_loop_p99_ms_max: number | null; rss_mb_max: number | null; sessions_active_max: number | null; sampled: boolean};
  elapsed_s: number;
}

type Message = {type: string; code?: string; [key: string]: unknown};
const FRAME = Buffer.alloc(640); // 20 ms of silence at 16 kHz, 16-bit mono

class Stats {
  connect: number[] = []; ready: number[] = []; firstAudio: number[] = []; turn: number[] = [];
  attempted = 0; completed = 0; turns = 0; sent = 0; received = 0; active = 0; peak = 0;
  rejected = new Map<string, number>(); failed = new Map<string, number>();
  count(map: Map<string, number>, key: string) { map.set(key, (map.get(key) ?? 0) + 1); }
}

/** One WebSocket with an ordered message queue and the time the first audio frame arrived after `mark()`. */
class Connection {
  readonly ws: WebSocket;
  private readonly queue: Message[] = [];
  private readonly wakers = new Set<() => void>();
  private closed = false;
  closeCode?: number;
  firstAudio?: number;
  frames = 0;
  readonly opened: Promise<void>;

  constructor(url: URL, origin: string, token: string) {
    const target = new URL("/ws/voice", url);
    target.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    this.ws = new WebSocket(target, {origin, headers: token ? {Authorization: `Bearer ${token}`} : {}, handshakeTimeout: 10_000});
    this.opened = new Promise((resolve, reject) => { this.ws.once("open", () => resolve()); this.ws.once("error", reject); });
    this.opened.catch(() => {});
    this.ws.on("error", () => {});
    this.ws.on("message", (data: RawData, binary: boolean) => {
      if (binary) { this.frames++; this.firstAudio ??= performance.now(); }
      else this.queue.push(JSON.parse(data.toString()) as Message);
      this.wake();
    });
    this.ws.on("close", (code) => { this.closed = true; this.closeCode = code; this.wake(); });
  }

  private wake() { for (const wake of [...this.wakers]) wake(); }
  send(message: Message | Buffer) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(Buffer.isBuffer(message) ? message : JSON.stringify(message));
  }
  mark() { this.firstAudio = undefined; }
  get isClosed() { return this.closed; }

  next(matches: (message: Message) => boolean, ms: number): Promise<Message> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { done(); reject(new Error("timeout")); }, ms);
      const check = () => {
        const index = this.queue.findIndex(matches);
        if (index >= 0) { const [message] = this.queue.splice(index, 1); done(); resolve(message); }
        else if (this.closed) { done(); reject(new Error(`closed:${this.closeCode ?? "none"}`)); }
      };
      const done = () => { clearTimeout(timer); this.wakers.delete(check); };
      this.wakers.add(check);
      check();
    });
  }

  async close() {
    if (this.closed) return;
    this.send({type: "session.end"});
    await Promise.race([this.next(() => false, 3000).catch(() => {}), sleep(3000)]);
    if (!this.closed) this.ws.terminate();
  }
}

async function journey(options: LoadOptions, stats: Stats, stopped: () => boolean) {
  stats.attempted++;
  const began = performance.now();
  const conn = new Connection(options.url, options.origin, options.token);
  let live = false;
  try {
    await conn.opened;
    stats.connect.push(performance.now() - began);
    conn.send({type: "session.start", asset_id: options.asset, token: options.token || null, turn_mode: "auto", demo: true});
    const first = await conn.next((m) => m.type === "session.ready" || m.type === "error", options.turnTimeoutMs);
    if (first.type === "error") {
      stats.count(stats.rejected, String(first.code ?? "ERROR"));
      conn.ws.terminate();
      await sleep(options.rejectBackoffMs);
      return;
    }
    stats.ready.push(performance.now() - began);
    live = true;
    stats.active++;
    stats.peak = Math.max(stats.peak, stats.active);
    await conn.next((m) => m.type === "turn.complete", options.turnTimeoutMs); // the greeting
    for (const text of options.texts) {
      if (stopped()) break;
      await sleep(options.thinkMs);
      conn.mark();
      const sentAt = performance.now();
      conn.send({type: "text.send", text});
      await conn.next((m) => m.type === "turn.complete", options.turnTimeoutMs);
      stats.turns++;
      stats.turn.push(performance.now() - sentAt);
      if (conn.firstAudio !== undefined) stats.firstAudio.push(conn.firstAudio - sentAt);
    }
    // Hold the session open, streaming microphone frames like a worker who is listening and working.
    const until = performance.now() + options.holdS * 1000;
    const timer = setInterval(() => { conn.send(FRAME); stats.sent++; }, 20);
    try {
      while (!stopped() && performance.now() < until && !conn.isClosed) await sleep(100);
    } finally { clearInterval(timer); }
    if (conn.isClosed) throw new Error(`closed:${conn.closeCode ?? "none"}`);
    await conn.close();
    stats.completed++;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "error";
    stats.count(stats.failed, reason.startsWith("closed:") ? reason : reason === "timeout" ? "timeout" : "connect_failed");
    conn.ws.terminate();
    if (!stopped()) await sleep(options.rejectBackoffMs); // a server that is down must not turn this into a busy loop
  } finally {
    if (live) stats.active--;
    stats.received += conn.frames;
  }
}

/** Best-effort read of the server's own gauges (needs an admin token). */
async function scrape(options: LoadOptions) {
  try {
    const response = await fetch(new URL("/metrics?format=prometheus", options.url),
      {headers: options.token ? {Authorization: `Bearer ${options.token}`} : {}, signal: AbortSignal.timeout(3000)});
    if (!response.ok) return undefined;
    const text = await response.text();
    const read = (name: string) => Number(new RegExp(`^${name} ([0-9.eE+-]+)$`, "m").exec(text)?.[1] ?? Number.NaN);
    return {loop: read("vaniops_event_loop_delay_p99_seconds") * 1000, rss: read("process_resident_memory_bytes") / 1_048_576,
      sessions: read("vaniops_sessions_active")};
  } catch { return undefined; }
}

const summary = (values: number[]) => ({n: values.length, p50: percentile(values, 50), p95: percentile(values, 95),
  p99: percentile(values, 99), max: values.length ? Math.round(Math.max(...values) * 10) / 10 : null});

export async function runLoad(options: LoadOptions): Promise<LoadReport> {
  const stats = new Stats();
  const started = performance.now();
  const endAt = started + (options.rampS + options.durationS) * 1000;
  const stopped = () => performance.now() >= endAt;
  const peaks = {loop: Number.NaN, rss: Number.NaN, sessions: Number.NaN};
  let sampled = false;
  const sampler = setInterval(() => {
    void scrape(options).then((sample) => {
      if (!sample) return;
      sampled = true;
      peaks.loop = Math.max(peaks.loop || 0, sample.loop || 0);
      peaks.rss = Math.max(peaks.rss || 0, sample.rss || 0);
      peaks.sessions = Math.max(peaks.sessions || 0, sample.sessions || 0);
    });
  }, 1000);
  const users = Array.from({length: options.sessions}, async (_, index) => {
    await sleep(Math.round(index * options.rampS * 1000 / Math.max(options.sessions, 1)));
    while (!stopped()) await journey(options, stats, stopped);
  });
  await Promise.all(users);
  clearInterval(sampler);
  const elapsed = (performance.now() - started) / 1000;
  const orNull = (value: number, digits = 1) => Number.isNaN(value) ? null : Math.round(value * 10 ** digits) / 10 ** digits;
  return {
    options: {sessions: options.sessions, ramp_s: options.rampS, duration_s: options.durationS, hold_s: options.holdS},
    sessions: {attempted: stats.attempted, completed: stats.completed, peak_concurrent: stats.peak,
      rejected: Object.fromEntries(stats.rejected), failed: Object.fromEntries(stats.failed)},
    turns: {total: stats.turns, per_second: Math.round(stats.turns / elapsed * 10) / 10},
    audio: {frames_sent: stats.sent, frames_received: stats.received},
    latency_ms: {connect: summary(stats.connect), ready: summary(stats.ready), first_audio: summary(stats.firstAudio), turn: summary(stats.turn)},
    server: {event_loop_p99_ms_max: orNull(peaks.loop, 2), rss_mb_max: orNull(peaks.rss), sessions_active_max: orNull(peaks.sessions, 0), sampled},
    elapsed_s: Math.round(elapsed * 10) / 10,
  };
}

/** Why a run should be called a failure; an empty list means it passed. */
export function verdict(report: LoadReport, limits: {maxErrorRate: number; maxP95TurnMs: number | null; allowRejections: boolean}) {
  const reasons: string[] = [];
  const failed = Object.values(report.sessions.failed).reduce((sum, n) => sum + n, 0);
  const rejected = Object.values(report.sessions.rejected).reduce((sum, n) => sum + n, 0);
  const rate = report.sessions.attempted ? failed / report.sessions.attempted : 0;
  if (rate > limits.maxErrorRate) reasons.push(`failure rate ${(rate * 100).toFixed(2)}% is above ${(limits.maxErrorRate * 100).toFixed(2)}%`);
  if (!limits.allowRejections && rejected) reasons.push(`${rejected} session(s) were refused by limits; raise the limits for a capacity run`);
  const p95 = report.latency_ms.turn.p95;
  if (limits.maxP95TurnMs !== null && p95 !== null && p95 > limits.maxP95TurnMs) reasons.push(`p95 turn time ${p95} ms is above ${limits.maxP95TurnMs} ms`);
  if (!report.sessions.completed) reasons.push("no session completed");
  return reasons;
}

function print(report: LoadReport, reasons: string[]) {
  const row = (name: string, s: LoadReport["latency_ms"]["turn"]) =>
    `  ${name.padEnd(12)} n=${String(s.n).padEnd(6)} p50=${String(s.p50).padEnd(8)} p95=${String(s.p95).padEnd(8)} p99=${String(s.p99).padEnd(8)} max=${s.max}`;
  const {sessions, turns, audio, server} = report;
  process.stdout.write([
    `Load test: ${report.options.sessions} workers, ramp ${report.options.ramp_s}s, ${report.options.duration_s}s, hold ${report.options.hold_s}s (ran ${report.elapsed_s}s)`,
    `sessions   attempted ${sessions.attempted}, completed ${sessions.completed}, peak concurrent ${sessions.peak_concurrent}`,
    `           refused ${JSON.stringify(sessions.rejected)}, failed ${JSON.stringify(sessions.failed)}`,
    `turns      ${turns.total} (${turns.per_second}/s)   audio frames sent ${audio.frames_sent}, received ${audio.frames_received}`,
    "latency (ms)", row("connect", report.latency_ms.connect), row("ready", report.latency_ms.ready),
    row("first audio", report.latency_ms.first_audio), row("turn", report.latency_ms.turn),
    server.sampled ? `server     event loop p99 max ${server.event_loop_p99_ms_max} ms, memory max ${server.rss_mb_max} MB, sessions max ${server.sessions_active_max}`
      : "server     metrics not sampled (needs an admin token)",
    reasons.length ? `FAIL: ${reasons.join("; ")}` : "PASS",
  ].join("\n") + "\n");
}

if (isMain(import.meta.url)) {
  await runMain(async () => {
    const {values, error} = parseCli("loadtest", "Drive many concurrent voice sessions against a gateway and report latency and failures.", {
      url: {type: "string", default: "http://127.0.0.1:8080", help: "Gateway base URL"},
      token: {type: "string", help: "Access token (default: SHARED_TOKEN from the environment)"},
      origin: {type: "string", help: "Origin header to send (default: the URL's origin)"},
      asset: {type: "string", default: "DRV-07", help: "Asset id"},
      sessions: {type: "string", default: "50", help: "Concurrent virtual workers"},
      "ramp-s": {type: "string", default: "10", help: "Seconds over which workers start"},
      "duration-s": {type: "string", default: "30", help: "Seconds to keep running after the ramp"},
      "hold-s": {type: "string", default: "10", help: "Seconds each session stays open streaming audio after its turns"},
      "think-ms": {type: "string", default: "200", help: "Pause before each turn"},
      "max-error-rate": {type: "string", default: "0.01", help: "Fail above this fraction of failed sessions"},
      "max-p95-turn-ms": {type: "string", help: "Fail when the p95 turn time is above this"},
      "allow-rejections": {type: "boolean", help: "Do not fail when limits refuse sessions"},
      json: {type: "boolean", help: "Print the report as JSON"},
    });
    const number = (name: string) => {
      const value = Number(values[name]);
      if (!Number.isFinite(value) || value < 0) error(`--${name} must be a non-negative number`);
      return value;
    };
    const url = new URL(String(values.url));
    const sessions = Math.trunc(number("sessions"));
    if (sessions < 1 || sessions > 5000) error("--sessions must be between 1 and 5000");
    const options: LoadOptions = {url, token: String(values.token ?? process.env.SHARED_TOKEN ?? ""), origin: String(values.origin ?? url.origin),
      asset: String(values.asset), sessions, rampS: number("ramp-s"), durationS: number("duration-s"), holdS: number("hold-s"),
      thinkMs: number("think-ms"), turnTimeoutMs: 30_000, rejectBackoffMs: 1000,
      texts: ["Housing se grinding aa rahi hai, next step kya hai?", "haan", "6205-2RS reserve kar do"]};
    const report = await runLoad(options);
    const reasons = verdict(report, {maxErrorRate: number("max-error-rate"),
      maxP95TurnMs: values["max-p95-turn-ms"] === undefined ? null : number("max-p95-turn-ms"), allowRejections: Boolean(values["allow-rejections"])});
    if (values.json) process.stdout.write(JSON.stringify({...report, verdict: reasons.length ? "fail" : "pass", reasons}, null, 2) + "\n");
    else print(report, reasons);
    return reasons.length ? 1 : 0;
  });
}
