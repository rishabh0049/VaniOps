import { once } from "node:events";
import { WebSocket, type RawData } from "ws";
import { allows, type Principal } from "./auth.js";
import { demoSession } from "./config.js";
import { gateState } from "./gate.js";
import { Latency } from "./latency.js";
import { emptyUsage, GREETING, rmsDbfs, type Live, type LiveEvent, type Usage } from "./live.js";
import { Flag, type SessionRecord } from "./models.js";
import { rateKey } from "./net.js";
import { ClientMessage, type SessionPrepare, type SessionStart } from "./protocol.js";
import type { ErrorCode } from "./result.js";
import type { Service } from "./service.js";
import { retry } from "./resilience.js";
import type { Runtime, ToolActivity } from "./session-runtime.js";
import { deadline, describeError, info, later, newId, round, Serial, warn } from "./util.js";

const prepTtl = 45;
const bytesPerSecond = 32_000; // 16 kHz, 16-bit, mono
const banner = "SAMPLE - fictional - not for real maintenance use";
const gates = new Set(["request_confirmation", "resolve_confirmation", "check_permit", "open_work_order"]);
const asBuffer = (data: RawData) => Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

export class Voice {
  private backend?: Live;
  private runtime?: Runtime;
  private record?: SessionRecord;
  private prepared?: {message: SessionPrepare; id: string; at: number; backend: Live};
  private readonly input = new Serial();
  private readonly output = new Serial();
  private readonly gateUpdates = new Serial();
  private readonly usageQueue = new Serial();
  private readonly timers = new Set<NodeJS.Timeout>();
  private meter?: Latency;
  private finished = false;
  private disconnected = false;
  private framesQueued = 0;
  private audioIn = 0;
  private billed = 0;
  private usage = {...emptyUsage(), cost_usd: 0};
  private turnUsage?: Usage;
  private turns = 0;
  private lastGate = "";
  private lastSpeech?: number;
  private quietFrames = 0;
  private speaking = false;
  private noiseFloor = -70;
  private lastUser = performance.now();
  private spoke = false;
  private principal?: Principal;
  private deadlineTimer?: NodeJS.Timeout;
  private warmups = 0;
  private clientMetrics = 0;
  private alive = true;
  private pinger?: NodeJS.Timeout;
  private audioCredit: number;
  private creditAt = performance.now();
  private throttled = false;

  constructor(private readonly ws: WebSocket, private readonly service: Service, private readonly ip: string,
    private readonly headerToken?: string) {
    this.audioCredit = service.cfg.audio_burst_s * bytesPerSecond;
    ws.on("message", (data, binary) => this.enqueue(data, binary));
    ws.on("error", () => {});
    ws.once("close", () => { void this.disconnect(); });
    // A phone that walks out of range never says goodbye; without this its session stays claimed until it times out.
    ws.on("pong", () => { this.alive = true; });
    this.pinger = setInterval(() => {
      if (!this.alive) { ws.terminate(); return; }
      this.alive = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, service.cfg.ws_ping_interval_s * 1000);
    this.pinger.unref();
    service.connections.add(this);
    // A socket that never signs in must not hold a place that real sessions need.
    this.expireIn(this.cfg.ws_auth_timeout_ms, () => {
      if (this.principal) return;
      this.error("BAD_TOKEN", "sign-in not received in time");
      this.ws.close(1008);
    });
  }

  /** The one timer that guards an idle socket: first the sign-in deadline, then the wait for a session to start. */
  private expireIn(ms: number, task: () => void) {
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = setTimeout(task, ms);
    this.deadlineTimer.unref();
  }

  get sessionId() { return this.record?.session_id; }
  /** What limits are counted against: the signed-in user, or the client address for the shared token. */
  get identity() { return this.principal?.via === "firebase" ? `uid:${this.principal.uid}` : `ip:${rateKey(this.ip)}`; }
  private get cfg() { return this.service.cfg; }
  private get turnId() { return `${this.sessionId}:${this.turns + 1}`; }

  private send(payload: Record<string, unknown> | Buffer) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    if (this.ws.bufferedAmount > 1024 * 1024) {
      this.ws.close(1013);
      return;
    }
    this.ws.send(Buffer.isBuffer(payload) ? payload : JSON.stringify(payload));
  }
  private error(code: ErrorCode, message: string) { this.send({type: "error", code, message}); }
  private emit(type: string, data: Record<string, unknown>) {
    if (this.sessionId) this.service.sessions.audit.emit(this.sessionId, type, data);
  }

  private enqueue(raw: RawData, binary: boolean) {
    if (this.framesQueued >= 256) { this.ws.close(1013); return; }
    this.framesQueued++;
    const bytes = asBuffer(raw);
    void this.input.run(async () => {
      if (this.finished || this.disconnected) return;
      if (binary) this.audio(bytes);
      else await this.message(bytes.toString("utf8"));
    }).catch((error: unknown) => {
      warn("[voice.input] failure", describeError(error));
      this.error("INTERNAL_ERROR", "voice stream failed");
      this.ws.close(1011);
    }).finally(() => { this.framesQueued--; });
  }

  private async message(raw: string) {
    let value: unknown;
    try { value = JSON.parse(raw); }
    catch { this.service.increment("bad_messages"); this.error("BAD_MESSAGE", "invalid JSON"); return; }
    const parsed = ClientMessage.safeParse(value);
    if (!parsed.success) { this.service.increment("bad_messages"); this.error("BAD_MESSAGE", "invalid client message"); return; }
    const message = parsed.data;
    if (message.type === "ping") { this.send({type: "pong", t: message.t}); return; }
    if (message.type === "session.prepare") return this.prepare(message);
    if (message.type === "session.start") return this.start(message);
    const backend = this.backend;
    if (!this.runtime || !backend) { this.error("BAD_MESSAGE", "session.start first"); return; }
    switch (message.type) {
      case "session.end": return this.end("user_end");
      case "turn.start": backend.activity(true); break;
      case "turn.end":
        this.lastUser = performance.now();
        this.meter?.input(this.lastUser);
        backend.activity(false);
        break;
      case "audio.stream_end": backend.streamEnd(); break;
      case "mic.state": if (message.muted) backend.streamEnd(); break;
      case "text.send":
        this.lastUser = performance.now();
        this.meter?.input(this.lastUser);
        this.runtime.transcripts.add(message.text, true);
        this.emit("transcript.user", {turn_id: this.turnId, text: message.text, final: true, source: "typed"});
        this.send({type: "transcript", role: "user", text: message.text, final: true, turn_id: this.turnId});
        backend.text(message.text);
        break;
      case "metric.client":
        if (++this.clientMetrics > 500) break; // each one is a database write
        this.emit("metrics.client", {name: message.name, value: message.value, turn_id: message.turn_id});
        break;
    }
  }

  private audio(bytes: Buffer) {
    if (!this.backend || !this.runtime) return;
    if (bytes.length > this.cfg.max_ws_frame_bytes) {
      this.error("BAD_MESSAGE", "audio frame too large"); this.ws.close(1009); return;
    }
    if (!bytes.length || bytes.length % 2) {
      this.error("BAD_MESSAGE", "audio frame must contain complete PCM16 samples"); return;
    }
    const start = performance.now();
    // Token bucket: a little faster than real time, with a burst for audio buffered during a network stall.
    this.audioCredit = Math.min(this.cfg.audio_burst_s * bytesPerSecond,
      this.audioCredit + (start - this.creditAt) / 1000 * bytesPerSecond * 1.25);
    this.creditAt = start;
    if (bytes.length > this.audioCredit) {
      this.service.increment("audio_frames_dropped");
      if (!this.throttled) this.error("RATE_LIMITED", "Audio is arriving faster than it can be spoken.");
      this.throttled = true;
      return;
    }
    this.audioCredit -= bytes.length;
    this.backend.audio(bytes);
    const hop = performance.now() - start;
    this.meter?.in(hop);
    this.service.options.audioHop?.("in", hop);
    this.audioIn += bytes.length / 32;
    const level = rmsDbfs(bytes);
    const voiced = level > this.noiseFloor + 12 && level > -55;
    if (voiced) {
      this.quietFrames = 0;
      this.lastSpeech = performance.now();
      if (!this.speaking) {
        this.speaking = true;
        this.lastUser = this.lastSpeech;
      }
    } else {
      if (level > -110) this.noiseFloor = 0.95 * this.noiseFloor + 0.05 * level;
      if (this.speaking && ++this.quietFrames >= Math.max(1, Math.floor(200 / this.cfg.audio_frame_ms))) {
        this.speaking = false;
        if (this.lastSpeech !== undefined) this.meter?.input(this.lastSpeech);
      }
    }
  }

  private async authenticate(token: string | null) {
    const blocked = this.service.authFailures.blocked(rateKey(this.ip));
    const result = await this.service.auth.authenticate(token || this.headerToken);
    // A locked-out address learns nothing about the shared token, but a verified sign-in still gets in, so one person
    // guessing from behind a shared address cannot lock the others out.
    if (blocked && !(result.ok && result.principal.via === "firebase")) {
      this.error("RATE_LIMITED", "Too many failed sign-ins. Wait a minute and try again.");
      this.ws.close(1013);
      return false;
    }
    if (result.ok && allows(result.principal, "worker")) {
      this.principal = result.principal;
      this.expireIn(this.cfg.ws_idle_timeout_s * 1000, () => { if (!this.record) this.ws.close(1000, "no session started"); });
      return true;
    }
    const reason = result.ok ? "no_role" : result.reason;
    if (reason === "invalid") this.service.authFailures.hit(rateKey(this.ip));
    this.service.metrics.inc("vaniops_auth_failures_total", "Rejected sign-ins and tokens.", {reason, channel: "websocket"});
    if (reason === "no_role") this.error("FORBIDDEN", "This account has no access yet. Ask an administrator to assign a role.");
    else this.error("BAD_TOKEN", "bad or missing token");
    this.ws.close(1008);
    return false;
  }

  /** A new session is counted; warming a connection and resuming a session only check the limits. */
  private async admit(purpose: "start" | "warm" | "resume") {
    return this.service.admission.run(async () => {
      if (this.disconnected) return false;
      const {claimed, prepared, caps, breaker, metrics} = this.service;
      // Checked inside the admission queue, so parallel sockets cannot all pass it.
      if (purpose === "warm") {
        if (this.service.warmedBy(this.identity) >= 2 || this.service.warmups.blocked(this.identity)) return false;
        this.service.warmups.hit(this.identity);
      }
      const refusal: [ErrorCode, string] | undefined = breaker.isOpen
        ? ["MODEL_UNAVAILABLE", "The voice assistant is unavailable right now. Try again in a minute, or call your supervisor."]
        : await caps.admit(this.identity, claimed.size + prepared.size, {count: purpose === "start", resume: purpose === "resume"});
      if (refusal) {
        metrics.inc("vaniops_admission_refusals_total", "Sessions refused at admission.", {code: refusal[0]});
        info("[admission] refused", {code: refusal[0]}); // no address or user id: the code is what an alert needs
        this.error(...refusal);
        this.ws.close(1013);
        return false;
      }
      if (this.disconnected) return false;
      prepared.add(this);
      return true;
    });
  }

  private closePrepared() {
    this.prepared?.backend.close();
    this.prepared = undefined;
    this.service.prepared.delete(this);
  }

  private async prepare(message: SessionPrepare) {
    if (!await this.authenticate(message.token)) return;
    if (!this.cfg.prepare_session || this.runtime || this.prepared || !this.service.sessions.kb.asset(message.asset_id)) return;
    if (this.service.breaker.isOpen) return; // warming is only an optimisation; start reports the outage
    // Warming holds a model connection and a capacity slot, so it is bounded per socket and per person.
    if (this.warmups >= 3) return;
    this.warmups++;
    if (!await this.admit("warm")) return;
    const backend = this.service.liveFactory(message.asset_id, message.turn_mode);
    const id = newId("P");
    this.prepared = {message, backend, id, at: performance.now()};
    try {
      await deadline(backend.open(), this.cfg.live_connect_timeout_ms);
      this.liveConnected(true);
    } catch (error) {
      this.liveConnected(false, error);
      this.closePrepared();
      return;
    }
    if (this.disconnected) return;
    this.schedule(() => { if (this.prepared?.id === id) this.closePrepared(); }, prepTtl * 1000);
    this.send({type: "session.prepared", prepared_id: id, ttl_s: prepTtl});
  }

  private async start(message: SessionStart) {
    if (this.runtime) { this.error("BAD_MESSAGE", "one session per socket"); return; }
    if (!await this.authenticate(message.token)) return;
    const {kb, repo} = this.service.sessions;
    const asset = kb.asset(message.asset_id);
    if (!asset) { this.error("BAD_MESSAGE", "unknown asset"); return; }
    const resumeId = message.resume_session_id;
    let recovered: SessionRecord | undefined;
    if (resumeId && this.service.claimed.has(resumeId)) {
      this.error("RATE_LIMITED", "The previous connection is still closing.");
      this.ws.close(1013);
      return;
    }
    if (resumeId) {
      const previous = await repo.getSession(resumeId);
      // Only the person who opened a session can pick it up again. Records from before owners were stored have none:
      // those can be resumed by anyone using the shared token, never by a signed-in user.
      const mine = previous && (previous.owner_uid === null ? this.principal?.via !== "firebase" : previous.owner_uid === this.principal?.uid);
      if (previous && mine && previous.asset_id === asset.asset_id && previous.status !== "ended" &&
        Date.now() - previous.started_at.getTime() < this.cfg.max_session_seconds * 1000) recovered = previous;
    }
    const pre = this.prepared;
    const matches = pre && !recovered && pre.message.asset_id === message.asset_id &&
      pre.message.turn_mode === message.turn_mode && pre.message.token === message.token &&
      performance.now() - pre.at <= prepTtl * 1000;
    if (!matches) this.closePrepared();
    // A warmed-up connection held a slot but counted nothing; the session is counted here, once.
    if (matches) this.service.prepared.delete(this);
    if (!await this.admit(recovered ? "resume" : "start")) {
      if (matches) { pre.backend.close(); this.prepared = undefined; }
      return;
    }
    if (this.disconnected) return;
    if (recovered && this.service.claimed.has(recovered.session_id)) {
      this.error("RATE_LIMITED", "The previous connection is still closing.");
      this.ws.close(1013);
      return;
    }
    if (recovered) this.service.claimed.add(recovered.session_id);
    const existing = recovered && this.service.runtimes.get(recovered.session_id);
    const make = () => this.service.liveFactory(asset.asset_id, message.turn_mode, existing ? existing.resumeHandle : undefined);
    let backend = matches ? pre.backend : make();
    this.prepared = undefined;
    this.backend = backend;
    let record: SessionRecord;
    if (recovered) {
      record = recovered;
      try {
        await repo.updateSession(record.session_id, {status: "live", last_seen_at: new Date()});
      } catch (error) {
        this.service.claimed.delete(record.session_id); // no record is attached yet, so cleanup() would not find it
        throw error;
      }
    } else {
      record = await this.service.create(asset.asset_id, demoSession(this.cfg, message.demo), {
        turn_mode: message.turn_mode, backend: backend.name, region: backend.region, model: backend.model,
        prepared: Boolean(matches), role: this.principal?.role, auth: this.principal?.via,
      }, this.principal?.uid ?? null);
      info("[session] started", {session_id: record.session_id, asset_id: asset.asset_id, uid: this.principal?.uid,
        role: this.principal?.role, backend: backend.name, prepared: Boolean(matches)});
      this.service.increment("sessions_started");
      this.service.claimed.add(record.session_id);
    }
    this.record = record;
    clearTimeout(this.deadlineTimer);
    this.service.prepared.delete(this);
    this.runtime = this.service.runtime(record);
    this.runtime.active = true;
    if (recovered) {
      await this.runtime.restore(record);
      this.runtime.gate.onInterruption(true);
    }
    if (matches) this.emit("session.prepared", {prepared_id: pre.id});
    this.runtime.activity = this.activity;
    this.meter = new Latency(record.session_id, kb.ackPhrases, backend.name, backend.region, message.turn_mode, this.cfg.dossier_preload);
    if (this.disconnected) { await this.cleanup(); return; }
    try {
      if (!matches) backend = await this.connect(backend, make);
      if (this.disconnected) return;
      backend.start(this.runtime, (event) => this.backendEvent(event));
    } catch (error: unknown) {
      if (this.disconnected) return;
      warn("[voice.connect] live backend failed", describeError(error));
      this.error("MODEL_UNAVAILABLE", "The voice assistant could not connect. Try again in a minute, or call your supervisor.");
      // A resumed session keeps its progress: close the socket and let the client try again.
      if (recovered) { this.ws.close(1013); return; }
      await this.end("backend_error");
      return;
    }
    this.send({type: "session.ready", session_id: record.session_id,
      asset: {asset_id: asset.asset_id, name: asset.name, primary_bearing: asset.primary_bearing},
      turn_mode: message.turn_mode, backend: backend.name, region: backend.region, model: backend.model,
      max_session_s: this.cfg.max_session_seconds, banner, resumed: Boolean(recovered),
      client: {frame_ms: this.cfg.audio_frame_ms, player_prebuffer_ms: this.cfg.player_prebuffer_ms,
        ptt_preroll_ms: this.cfg.ptt_preroll_ms, ptt_postroll_ms: this.cfg.ptt_postroll_ms,
        hybrid_end_ms: this.cfg.hybrid_end_ms, barge_local_pause: this.cfg.barge_local_pause}});
    await this.refreshGate();
    const remaining = Math.max(0, this.cfg.max_session_seconds * 1000 - Date.now() + record.started_at.getTime());
    this.schedule(() => this.send({type: "session.closing", reason: "max_duration_warning", seconds_left: round(Math.min(remaining, 30_000) / 1000, 1)}),
      Math.max(0, remaining - 30_000));
    this.schedule(() => { void this.input.run(() => this.end("max_duration")); }, remaining);
    this.heartbeat();
    if (!recovered) backend.text(GREETING);
  }

  /** Record how a connection to the voice model went, for the circuit breaker, the metrics and the logs. */
  private liveConnected(ok: boolean, error?: unknown) {
    // A client that leaves mid-connect aborts the attempt; that says nothing about the model and must not trip the breaker.
    if (this.disconnected) return;
    const {breaker, metrics} = this.service;
    if (ok) breaker.success(); else breaker.failure();
    metrics.inc("vaniops_live_connect_total", "Attempts to connect to the voice model.", {result: ok ? "ok" : "error"});
    if (!ok) warn("[live.connect] failed", {...describeError(error), breaker: breaker.state});
  }

  /** Open the model connection, retrying with backoff. `first` is already built; later attempts build a new one. */
  private async connect(first: Live, make: () => Live) {
    let backend = first;
    const timeout = this.cfg.live_connect_timeout_ms;
    try {
      await retry(async (attempt) => {
        if (attempt > 1) { backend.close(); backend = make(); this.backend = backend; }
        try { await deadline(backend.open(), timeout); }
        catch (error) { this.liveConnected(false, error); throw error; }
      }, {attempts: this.cfg.live_connect_attempts, baseMs: this.cfg.live_retry_base_ms, stop: () => this.disconnected});
    } catch (error) {
      backend.close();
      throw error;
    }
    this.liveConnected(true);
    return backend;
  }

  private schedule(task: () => void, ms: number) {
    if (this.disconnected || this.finished) return;
    const timer = setTimeout(() => { this.timers.delete(timer); task(); }, ms).unref();
    this.timers.add(timer);
  }
  private heartbeat() {
    this.schedule(() => {
      if (!this.sessionId) return;
      void this.service.sessions.repo.updateSession(this.sessionId, {last_seen_at: new Date()}).catch(() => {});
      void this.account().catch(() => {});
      this.heartbeat();
    }, 20_000);
  }

  private activity: ToolActivity = (phase, name, data) => {
    if (phase === "end" && typeof data.ms === "number") this.meter?.tool(name, data.ms);
    this.send({type: "tool.activity", phase, tool: name, ...data});
  };

  private firstOutput() {
    if (this.spoke) return;
    this.spoke = true;
    if (performance.now() - this.lastUser > 8000) this.service.increment("spurious_turns");
  }

  private backendEvent(event: LiveEvent) {
    void this.output.run(() => this.handleEvent(event)).catch((error: unknown) => {
      warn("[voice.output] failure", {error: error instanceof Error ? error.name : "unknown"});
      this.error("INTERNAL_ERROR", "voice stream failed"); this.ws.close(1011);
    });
  }

  private async handleEvent(event: LiveEvent) {
    const rt = this.runtime;
    if (!rt || this.finished || this.disconnected) return;
    const {type} = event;
    switch (type) {
      case "audio": {
        const received = performance.now();
        this.send(event.bytes);
        const forwarded = performance.now();
        this.meter?.audio(received, forwarded);
        this.service.options.audioHop?.("out", forwarded - received);
        this.firstOutput();
        rt.gate.onOutputActivity();
        break;
      }
      case "input":
        this.lastUser = performance.now();
        rt.transcripts.add(event.text, event.final);
        this.send({type: "transcript", role: "user", text: event.text, final: event.final, turn_id: this.turnId});
        if (event.final) this.emit("transcript.user", {text: event.text, turn_id: this.turnId, final: true, source: "voice"});
        break;
      case "output":
        this.send({type: "transcript", role: "agent", text: event.text, final: event.final, turn_id: this.turnId});
        if (event.final) break;
        rt.gate.onOutputActivity(event.text);
        this.meter?.text(event.text);
        this.emit("transcript.agent", {text: event.text, turn_id: this.turnId});
        if (this.cfg.grounding_monitor) for (const receipt of rt.grounding.feed(event.text, this.turnId)) {
          const verified = receipt.status === "verified";
          this.service.increment(verified ? "receipts_verified" : "receipts_violations");
          const {turn_id, entity, kind, source_id} = receipt;
          this.emit(verified ? "grounding.verified" : "grounding.violation", {turn_id, entity, kind, source_id});
          if (!verified) void this.flag(entity, kind).catch(() => {});
          this.send(receipt);
        }
        break;
      case "tool_call":
        this.firstOutput();
        this.service.increment("tool_calls");
        break;
      case "tool_result":
        if (!event.result.success) this.service.increment("tool_errors");
        if (gates.has(event.name)) await this.refreshGate();
        break;
      case "tool_cancelled": this.emit("tool.cancelled", {ids: event.ids}); break;
      case "vad_end": this.meter?.vad(performance.now()); break;
      case "interrupted":
        rt.gate.onInterruption();
        this.meter?.interrupt();
        this.service.increment("interruptions");
        this.send({type: "agent.interrupted"});
        break;
      case "turn_complete": await this.turnComplete(rt); break;
      case "usage": {
        this.turnUsage = event.usage;
        for (const key of ["prompt_audio", "prompt_text", "response_audio", "response_text"] as const) this.usage[key] += event.usage[key];
        const cost = this.service.cost(event.usage);
        if (cost !== null) { this.usage.cost_usd += cost; this.service.increment("cost_usd", cost); }
        void this.account(cost ?? 0).catch(() => {});
        break;
      }
      case "resume": rt.resumeHandle = event.handle; break;
      case "go_away": this.send({type: "session.closing", reason: "upstream_renewal", seconds_left: event.seconds}); break;
      case "closed":
        this.service.increment("live_upstream_closed");
        // The session is not over: the client reconnects and resumes it on a fresh model connection.
        this.send({type: "session.closing", reason: "upstream_lost"});
        this.ws.close(1011);
        break;
    }
  }

  private async flag(entity: string, kind: string) {
    const flag = Flag.parse({flag_id: newId("flag"), session_id: this.sessionId, severity: "warning",
      reason: `Grounding violation: ${kind} ${entity}`, created_at: new Date()});
    await this.service.sessions.repo.raiseFlag(flag);
    this.emit("flag.raised", {flag_id: flag.flag_id, severity: flag.severity, reason: flag.reason});
  }

  private async turnComplete(rt: Runtime) {
    rt.gate.onTurnComplete();
    rt.grounding.reset();
    this.turns++;
    this.spoke = false;
    this.service.increment("turns");
    const metric = this.meter?.finish();
    if (metric && this.sessionId) {
      const cost = this.turnUsage ? this.service.cost(this.turnUsage) : null;
      const fx = this.cfg.fx_date ? this.cfg.fx_inr_per_usd : null;
      const payload = {...metric, usage: this.turnUsage ?? null, cost_usd: cost,
        cost_inr: cost !== null && fx ? round(cost * fx, 6) : null};
      const {type: _type, ...data} = payload;
      this.service.latency.add(this.sessionId, payload);
      this.emit("metrics.turn", data);
      this.send(payload);
      const ttfa = metric.ttfa_substantive_ms ?? metric.ttfa_gateway_ms;
      const {metrics} = this.service;
      if (ttfa !== null) metrics.observe("vaniops_turn_ttfa_seconds", "Time from the worker finishing speaking to the first audio.",
        ttfa / 1000, {turn_type: metric.turn_type});
      metrics.observe("vaniops_turn_overhead_seconds", "Time the gateway itself added to a turn.", metric.ovh_ms / 1000);
      info("[turn] complete", {session_id: this.sessionId, turn_type: metric.turn_type, ttfa_ms: ttfa === null ? null : round(ttfa, 1),
        overhead_ms: round(metric.ovh_ms, 2), interrupted: metric.interrupted, cost_usd: cost});
    }
    this.turnUsage = undefined;
    this.send({type: "turn.complete"});
    await this.refreshGate();
    if (this.sessionId) await this.service.sessions.repo.updateSession(this.sessionId, {
      evidence_ids: [...rt.evidence.sentenceIds].sort(),
    }).catch(() => {});
  }

  refreshGate() {
    return this.gateUpdates.run(async () => {
      const rt = this.runtime;
      const sid = this.sessionId;
      if (!rt || !sid) return;
      const {permits, repo} = this.service.sessions;
      const now = new Date();
      const permit = await deadline(permits.get(rt.ctx.asset_id, sid, now), this.cfg.firestore_read_timeout_ms).catch(() => undefined);
      const challenges = rt.gate.challenges();
      const state = gateState(challenges, permit, now);
      const serialized = JSON.stringify(state);
      if (serialized !== this.lastGate) {
        this.lastGate = serialized;
        this.send({type: "gate.state", ...state});
      }
      const record = await repo.getSession(sid).catch(() => undefined);
      if (!record) return;
      const reserve = challenges.filter((c) => c.kind === "reserve_part");
      const stage = rt.committed.size ? "DONE" :
        reserve.some((c) => c.status === "AFFIRMED" || c.status === "CONSUMED") ? "COMMIT" :
          state.permit.status === "ACTIVE" && reserve.length ? "RESERVE" :
            record.isolation[record.asset_id] ? "PERMIT" :
              challenges.some((c) => c.kind === "isolation_ack") ? "ACK" : "DIAGNOSE";
      if (stage !== record.stage) {
        this.emit("stage.changed", {from: record.stage, to: stage});
        await repo.updateSession(sid, {stage}).catch(() => {});
      }
    });
  }

  private account(cost = 0, final = false) {
    return this.usageQueue.run(async () => {
      const minutes = (this.audioIn - this.billed) / 60_000;
      const {repo} = this.service.sessions;
      const {caps} = this.service;
      if (!minutes && !cost) return;
      await repo.addUsage(caps.day(), minutes, cost);
      this.billed += minutes * 60_000;
      if (!final && !this.finished && await caps.exhausted()) {
        this.error("DAILY_LIMIT_REACHED", "Today's usage budget is used up.");
        void this.input.run(() => this.end("daily_limit"));
      }
    });
  }

  private async end(reason: string) {
    if (this.finished || this.disconnected) return;
    this.finished = true;
    if (this.runtime) this.runtime.active = false;
    this.backend?.close();
    if (this.record) {
      await this.account(0, true).catch(() => {});
      try { await this.service.end(this.record, reason, {duration_s: round((Date.now() - this.record.started_at.getTime()) / 1000, 1),
        turns: this.turns, usage: this.usage}); }
      catch { warn("[session.end] failed", {session_id: this.sessionId}); }
      this.service.increment("sessions_ended");
    }
    this.send({type: "session.closing", reason});
    this.ws.close();
  }

  /** Server is stopping: tell the client, close politely so it reconnects and resumes elsewhere, then clean up. */
  async shutdown() {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.send({type: "session.closing", reason: "server_restart", seconds_left: 0});
      const closed = once(this.ws, "close").catch(() => {});
      this.ws.close(1001, "server restart");
      await Promise.race([closed, later(200)]);
    }
    await this.disconnect();
  }

  async disconnect() {
    if (this.disconnected) return;
    this.disconnected = true;
    clearTimeout(this.deadlineTimer);
    clearInterval(this.pinger);
    this.closePrepared();
    this.backend?.close();
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CLOSING) this.ws.terminate();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    await this.input.run(() => this.cleanup());
  }

  private async cleanup() {
    if (this.runtime) {
      this.runtime.active = false;
      this.runtime.activity = undefined;
      this.runtime.gate.onInterruption(true);
    }
    if (this.sessionId) {
      if (!this.finished) {
        await this.service.sessions.repo.updateSession(this.sessionId, {
          status: "disconnected", last_seen_at: new Date(),
        }).catch(() => {});
        await this.account(0, true).catch(() => {});
      }
      this.service.claimed.delete(this.sessionId);
    }
    this.service.connections.delete(this);
  }
}
