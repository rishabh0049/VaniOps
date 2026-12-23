import { monitorEventLoopDelay } from "node:perf_hooks";
import { Firestore } from "@google-cloud/firestore";
import { AdkLive } from "./adk-live.js";
import { Audit } from "./audit.js";
import { Authenticator } from "./auth.js";
import { Caps } from "./caps.js";
import { pricingRates, type Settings } from "./config.js";
import { Knowledge, type Retriever } from "./knowledge.js";
import { LatencyStore } from "./latency.js";
import { Metrics } from "./metrics.js";
import { CircuitBreaker, WindowLimiter } from "./resilience.js";
import { FakeLive, GeminiLive, readScenario, type Live, type Usage } from "./live.js";
import { SessionRecord } from "./models.js";
import type { TurnMode } from "./protocol.js";
import { FirestorePermits, FirestoreRepository, MemoryPermits, MemoryRepository, type Permits, type Repository } from "./repository.js";
import { promptFor, Runtime, type SessionServices } from "./session-runtime.js";
import { describeError, newId, round, Serial, warn } from "./util.js";
import { WorkOrders } from "./work-orders.js";
import { FirestoreVectorRetriever } from "./vector.js";

export type LiveFactory = (asset: string, mode: TurnMode, resume?: string) => Live;
export interface ServiceOptions {
  knowledge?: Knowledge; repo?: Repository; permits?: Permits; vector?: Retriever; liveFactory?: LiveFactory;
  auth?: Authenticator;
  audioHop?: (direction: "in" | "out", ms: number) => void;
}

export class Service {
  readonly sessions: SessionServices;
  readonly caps: Caps;
  readonly latency = new LatencyStore();
  readonly counters: Record<string, number> = Object.fromEntries(
    ["sessions_started", "sessions_ended", "turns", "tool_calls", "tool_errors", "receipts_verified",
      "receipts_violations", "spurious_turns", "interruptions", "bad_messages", "cost_usd"].map((name) => [name, 0]));
  readonly runtimes = new Map<string, Runtime>();
  readonly claimed = new Set<string>();
  readonly connections = new Set<{disconnect(): Promise<void>; shutdown(): Promise<void>; refreshGate(): Promise<void>; sessionId?: string}>();
  readonly prepared = new Set<object>();
  readonly admission = new Serial();
  readonly prices;
  readonly liveFactory: LiveFactory;
  readonly auth: Authenticator;
  readonly metrics = new Metrics();
  readonly breaker: CircuitBreaker;
  readonly authFailures: WindowLimiter;
  readonly apiReads: WindowLimiter;
  readonly apiWrites: WindowLimiter;
  /** Warming opens a billable model connection without counting a session, so it is rate limited on its own. */
  readonly warmups = new WindowLimiter(6);
  private readonly db?: Firestore;
  private readonly loop = monitorEventLoopDelay({resolution: 20});
  private health$?: {at: number; ok: Promise<boolean>};
  private started = false;
  private sweeping = false;
  private sweptAt = -Infinity;
  ready = false;
  draining = false;
  startupMs = 0;
  resetAt = -Infinity;

  constructor(readonly cfg: Settings, readonly options: ServiceOptions) {
    const kb = options.knowledge ?? Knowledge.load(cfg.data_dir);
    this.db = cfg.repo_backend === "firestore" && !options.repo
      ? new Firestore({projectId: cfg.google_cloud_project ?? undefined, databaseId: cfg.firestore_database}) : undefined;
    const repo = options.repo ?? (this.db ? new FirestoreRepository(this.db, cfg.firestore_read_timeout_ms) : new MemoryRepository(kb.spares));
    const permits = options.permits ?? (this.db ? new FirestorePermits(this.db, undefined, cfg.firestore_read_timeout_ms) : new MemoryPermits());
    const audit = new Audit(repo, cfg.audit_queue_max);
    const orders = new WorkOrders(repo, permits, kb, audit, cfg);
    this.sessions = {cfg, kb, repo, permits, audit, orders, vector: options.vector ?? (this.db && cfg.retriever !== "bm25" && cfg.live_backend !== "fake"
      ? new FirestoreVectorRetriever(this.db, cfg, kb) : undefined)};
    this.caps = new Caps(cfg, repo);
    this.auth = options.auth ?? new Authenticator(cfg);
    this.breaker = new CircuitBreaker(cfg.live_breaker_threshold, cfg.live_breaker_cooldown_ms);
    this.authFailures = new WindowLimiter(cfg.max_auth_failures_per_minute);
    this.apiReads = new WindowLimiter(cfg.max_api_reads_per_minute);
    this.apiWrites = new WindowLimiter(cfg.max_api_writes_per_minute);
    this.prices = pricingRates(cfg);
    this.registerGauges();
    if (options.liveFactory) this.liveFactory = options.liveFactory;
    else if (cfg.live_backend === "fake") {
      const scenario = readScenario(cfg.fake_scenario);
      this.liveFactory = () => new FakeLive(scenario, cfg.fake_time_scale);
    } else if (cfg.live_backend === "genai") {
      this.liveFactory = (asset, mode, resume) => new GeminiLive(cfg, mode, promptFor(asset, this.sessions), kb.vocab, resume);
    } else {
      this.liveFactory = (asset, mode, resume) => new AdkLive(cfg, mode, promptFor(asset, this.sessions), kb.vocab, resume);
    }
  }

  private registerGauges() {
    const {metrics, loop} = this;
    metrics.gauge("vaniops_sessions_active", "Voice sessions currently held by this instance.", () => this.claimed.size);
    metrics.gauge("vaniops_sessions_prepared", "Warm model connections waiting for a session to start.", () => this.prepared.size);
    metrics.gauge("vaniops_kill_switch", "1 while the kill switch is on.", () => Number(this.caps.kill));
    metrics.gauge("vaniops_draining", "1 while this instance is shutting down.", () => Number(this.draining));
    metrics.gauge("vaniops_live_breaker_state", "Gemini Live circuit breaker: 0 closed, 1 half open, 2 open.",
      () => ({closed: 0, half_open: 1, open: 2})[this.breaker.state]);
    metrics.gauge("vaniops_audit_pending", "Audit events waiting to be written.", () => this.sessions.audit.pendingCount);
    metrics.gauge("vaniops_audit_dropped", "Best-effort audit events dropped since start.", () => this.sessions.audit.dropped);
    metrics.gauge("vaniops_event_loop_delay_p99_seconds", "99th percentile event loop delay.", () => loop.count ? loop.percentile(99) / 1e9 : 0);
    metrics.gauge("process_resident_memory_bytes", "Resident memory size.", () => process.memoryUsage.rss());
    metrics.gauge("process_uptime_seconds", "Seconds since the process started.", () => process.uptime());
  }

  /** Cached database ping for /readyz, so probes and uptime checks do not each hit the database. */
  /**
   * The database check behind /readyz. It is repeated (at most once per cache interval) until it first succeeds, so an
   * instance whose first call was slow (a cold connection) becomes ready on its own instead of never.
   */
  health(): Promise<boolean> {
    if (!this.started || this.draining) return Promise.resolve(false);
    const now = performance.now();
    if (!this.health$ || now - this.health$.at >= this.cfg.health_cache_ms) {
      this.health$ = {at: now, ok: this.sessions.repo.ping().then((ok) => {
        const healthy = ok && Boolean(this.sessions.kb.catalog.length);
        if (healthy) this.ready = true;
        return healthy;
      }, () => false)};
    }
    return this.health$.ok;
  }

  /** How many warmed-up model connections this identity holds right now. */
  warmedBy(identity: string) {
    return [...this.prepared].filter((holder) => (holder as {identity?: string}).identity === identity).length;
  }

  /** Voice sockets this instance accepts, signed in or not. */
  get maxConnections() { return this.cfg.max_connections || this.cfg.max_concurrent_sessions + 20; }

  async start() {
    this.loop.enable();
    const start = performance.now();
    this.sessions.audit.start(this.cfg.audit_flush_ms);
    this.ready = Boolean(this.sessions.kb.catalog.length) && await this.sessions.repo.ping().catch(() => false);
    this.started = true;
    this.startupMs = performance.now() - start;
  }

  async stop() {
    this.draining = true;
    // Tell each client, close politely (code 1001) so it reconnects and resumes on another instance, then clean up.
    await Promise.allSettled([...this.connections].map((connection) => connection.shutdown()));
    await this.sessions.audit.stop();
    this.loop.disable();
    await this.db?.terminate();
  }

  increment(name: string, value = 1) {
    this.counters[name] = (this.counters[name] ?? 0) + value;
    this.metrics.inc(`vaniops_${name}_total`, `Count of ${name.replaceAll("_", " ")}.`, {}, value);
  }
  lookup(id: string) { return [...this.connections].find((connection) => connection.sessionId === id); }

  async create(asset: string, demo: boolean, extra: Record<string, unknown>, ownerUid: string | null = null) {
    const {repo, audit} = this.sessions;
    this.maybeSweep();
    const now = new Date();
    const record = SessionRecord.parse({session_id: newId("S"), asset_id: asset,
      started_at: now, last_seen_at: now, demo, owner_uid: ownerUid});
    await repo.saveSession(record);
    audit.emit(record.session_id, "session.started", {asset_id: asset, demo, owner_uid: ownerUid, ...extra});
    return record;
  }

  private async release(record: SessionRecord, reason: string) {
    const {audit, permits, repo} = this.sessions;
    const released = await repo.releaseReservations(record.session_id);
    await permits.revoke(record.asset_id, "system", record.session_id);
    if (released) await audit.critical(record.session_id, "demo.released", {reservations: released, reason});
  }

  async end(record: SessionRecord, reason: string, info: Record<string, unknown>) {
    const {repo, audit} = this.sessions;
    // Stock first: a session whose release failed stays open, so the sweep finds it and tries again.
    if (record.demo && this.cfg.demo_auto_release) await this.release(record, reason);
    await repo.updateSession(record.session_id, {status: "ended", ended_at: new Date()});
    await audit.critical(record.session_id, "session.ended", {reason, ...info});
    this.runtimes.delete(record.session_id);
  }

  /** Release abandoned sessions in the background, at most once per interval, so starting a session never waits for it. */
  private maybeSweep() {
    const now = performance.now();
    if (this.sweeping || now - this.sweptAt < this.cfg.sweep_interval_s * 1000) return;
    this.sweeping = true;
    this.sweptAt = now;
    this.evictRuntimes();
    void this.sweep().catch((error: unknown) => warn("[session.sweep] failed", describeError(error)))
      .finally(() => { this.sweeping = false; });
  }

  /** A session past its maximum length cannot be resumed, so its in-memory state can go. */
  private evictRuntimes() {
    const cutoff = performance.now() - this.cfg.max_session_seconds * 1000;
    for (const [id, runtime] of this.runtimes) if (runtime.createdAt < cutoff && !this.claimed.has(id)) this.runtimes.delete(id);
  }

  async sweep() {
    const {repo} = this.sessions;
    const cutoff = new Date(Date.now() - this.cfg.demo_sweep_stale_s * 1000);
    const stale = await repo.listStaleDemoSessions(cutoff).catch((error: unknown) => {
      warn("[session.sweep] could not list stale sessions", describeError(error));
      return [];
    });
    for (const record of stale) {
      if (this.claimed.has(record.session_id)) continue;
      try {
        await this.release(record, "sweep");
        await repo.updateSession(record.session_id, {status: "ended", ended_at: new Date()});
        this.runtimes.delete(record.session_id);
      } catch { warn("[session.sweep] release failed", {session_id: record.session_id}); }
    }
  }

  runtime(record: SessionRecord) {
    let runtime = this.runtimes.get(record.session_id);
    if (!runtime) {
      runtime = new Runtime({asset_id: record.asset_id, demo: record.demo, session_id: record.session_id}, this.sessions);
      this.runtimes.set(record.session_id, runtime);
    }
    return runtime;
  }

  cost(usage: Usage) {
    const {audio_in, audio_out, text_in, text_out} = this.prices;
    if ([audio_in, audio_out, text_in, text_out].some((rate) => rate === null)) return null;
    return round((usage.prompt_audio * audio_in! + usage.response_audio * audio_out! +
      usage.prompt_text * text_in! + usage.response_text * text_out!) / 1_000_000, 6);
  }
}
