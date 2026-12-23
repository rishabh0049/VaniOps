// VaniOps browser voice client. Vanilla ES module, no bundler.
// Audio goes out as binary 16 kHz PCM16 frames; agent audio comes back as binary 24 kHz PCM16.
// Everything else is JSON on the same WebSocket (protocol v1).

import { authToken, sharedToken } from "./auth.js";

const STATIC = "/static";
const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 16000];
const BARGE_RESUME_MS = 400;

/** Local energy VAD: onset at noise floor + 12 dB, 200 ms hangover (timestamps only). */
export class EnergyVad {
  constructor({ marginDb = 12, hangoverMs = 200, frameMs = 20 } = {}) {
    this.marginDb = marginDb;
    this.hangFrames = Math.max(1, Math.round(hangoverMs / frameMs));
    this.floorDb = -60;
    this.voiced = false;
    this.quiet = 0;
  }

  /** @returns {"onset"|"end"|null} */
  update(rms) {
    const db = 20 * Math.log10(Math.max(rms, 1e-6));
    const loud = db > this.floorDb + this.marginDb && db > -50;
    if (!loud) this.floorDb = this.floorDb * 0.95 + db * 0.05;
    if (loud) {
      this.quiet = 0;
      if (!this.voiced) {
        this.voiced = true;
        return "onset";
      }
      return null;
    }
    if (this.voiced && ++this.quiet >= this.hangFrames) {
      this.voiced = false;
      return "end";
    }
    return null;
  }
}

export function wavToPcm16k(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  let offset = 12;
  let rate = 16000;
  let channels = 1;
  let bits = 16;
  while (offset + 8 <= view.byteLength) {
    const id = String.fromCharCode(...new Uint8Array(arrayBuffer, offset, 4));
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt ") {
      channels = view.getUint16(offset + 10, true);
      rate = view.getUint32(offset + 12, true);
      bits = view.getUint16(offset + 22, true);
    } else if (id === "data") {
      if (bits !== 16) throw new Error("only PCM16 WAV supported");
      const frames = Math.floor(size / (2 * channels));
      const mono = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        mono[i] = view.getInt16(offset + 8 + i * 2 * channels, true) / 0x8000;
      }
      const ratio = rate / 16000;
      const out = new Int16Array(Math.floor(frames / ratio));
      for (let i = 0; i < out.length; i++) {
        const v = Math.max(-1, Math.min(1, mono[Math.floor(i * ratio)]));
        out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      return out;
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error("no data chunk in WAV");
}

export class VoiceClient extends EventTarget {
  constructor({ asset = "DRV-07", token = null, turnMode = "auto", demo = false,
                echoCancellation = true, noiseSuppression = false, wsPath = "/ws/voice" } = {}) {
    super();
    this.asset = asset;
    this.token = token;
    this.turnMode = turnMode;
    this.demo = demo;
    this.echoCancellation = echoCancellation;
    this.noiseSuppression = noiseSuppression;
    this.wsPath = wsPath;
    this.cfg = { frame_ms: 20, player_prebuffer_ms: 60, ptt_preroll_ms: 250,
                 ptt_postroll_ms: 150, hybrid_end_ms: 400, barge_local_pause: false };
    this.state = "idle";
    this.ws = null;
    this.sessionId = null;
    this.preparedId = null;
    this.muted = demo;
    this.wantSession = false;
    this.attempt = 0;
    this.vad = new EnergyVad();
    this.preroll = [];
    this.pttHeld = false;
    this.pttStreaming = false;
    this.clipPlaying = false;
    this.agentPlaying = false;
    this.turnDone = false;
    this.userEndAt = null;
    this.bargeAt = null;
    this.bargeTimer = null;
    this.silentSince = null;
    this.streamEndSent = true;
    this.underruns = 0;
    this.playStarts = 0;
    this.turnId = null;
  }

  // ---- events
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  setState(s) {
    if (this.state !== s) {
      this.state = s;
      this.emit("state", s);
    }
  }

  log(msg, extra) { console.debug(`[voice] ${msg}`, extra ?? ""); }

  /** The shared-link token if there is one, otherwise the signed-in user's token (renewed when needed). */
  async authToken() {
    return typeof this.token === "function" ? this.token() : this.token ?? authToken();
  }

  // ---- socket
  url() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}${this.wsPath}`;
  }

  open() {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.ws?.readyState === WebSocket.CONNECTING) return this.opening;
    this.opening = new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url());
      ws.binaryType = "arraybuffer";
      this.ws = ws;
      this.emit("connection", "connecting");
      ws.onopen = () => { this.emit("connection", "open"); resolve(); };
      ws.onerror = () => reject(new Error("websocket error"));
      ws.onmessage = (e) => this.onMessage(e.data);
      ws.onclose = (e) => { reject(new Error("websocket closed")); this.onClose(e); };
    });
    return this.opening;
  }

  send(obj) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }

  /** Called on page load: warm a backend connection so the first turn is fast. */
  async prepare() {
    try {
      await this.open();
      this.send({ type: "session.prepare", asset_id: this.asset, token: await this.authToken(),
                  turn_mode: this.turnMode });
    } catch (err) {
      this.log("prepare failed", err);
    }
  }

  async start() {
    this.wantSession = true;
    this.attempt = 0;
    this.setState("connecting");
    try {
      const playback = this.ensurePlayer();
      const capture = this.muted ? Promise.resolve() : this.ensureCapture();
      await Promise.all([playback, capture, this.open()]);
      if (!this.wantSession) return;
      this.send({ type: "session.start", asset_id: this.asset, token: await this.authToken(),
                  turn_mode: this.turnMode, demo: this.demo });
    } catch (err) {
      this.stop();
      throw err;
    }
  }

  stop() {
    this.wantSession = false;
    clearTimeout(this.reconnectTimer);
    this.send({ type: "session.end" });
    this.clearTurn();
    this.sessionId = null;
    this.releaseMic();
    this.flushPlayer();
    this.setState("idle");
  }

  clearTurn() {
    this.clipToken = null;
    clearTimeout(this.pttTimer);
    clearTimeout(this.bargeTimer);
    this.pttHeld = this.pttStreaming = this.clipPlaying = false;
    this.preroll = [];
    this.userEndAt = this.bargeAt = null;
    this.agentPlaying = false;
    this.flushPlayer();
  }

  onClose(e) {
    this.clearTurn();
    this.emit("connection", "closed");
    this.preparedId = null;
    if (!this.wantSession || !this.sessionId) {
      this.setState("idle");
      return;
    }
    if (this.attempt >= BACKOFF_MS.length) {
      this.emit("error", { code: "RECONNECT_FAILED", message: "Connection lost." });
      this.wantSession = false;
      this.sessionId = null;
      this.releaseMic();
      this.setState("idle");
      return;
    }
    const delay = BACKOFF_MS[this.attempt++];
    this.log(`reconnecting in ${delay} ms (close ${e.code})`);
    this.setState("connecting");
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.resume(), delay);
  }

  async resume() {
    if (!this.wantSession || !this.sessionId) return;
    try {
      await this.open();
      this.send({ type: "session.start", asset_id: this.asset, token: await this.authToken(),
                  turn_mode: this.turnMode, demo: this.demo, resume_session_id: this.sessionId });
    } catch (err) {
      this.log("resume failed", err);
    }
  }

  onMessage(data) {
    if (data instanceof ArrayBuffer) {
      this.playPcm(data);
      return;
    }
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    switch (msg.type) {
      case "session.prepared":
        this.preparedId = msg.prepared_id;
        break;
      case "session.ready":
        this.sessionId = msg.session_id;
        this.attempt = 0;
        this.turnId = null;
        this.underruns = 0;
        this.vad = new EnergyVad({ frameMs: msg.client?.frame_ms || this.cfg.frame_ms });
        Object.assign(this.cfg, msg.client || {});
        this.player?.port.postMessage({ cmd: "prebuffer", ms: this.cfg.player_prebuffer_ms });
        this.capture?.port.postMessage({ frameMs: this.cfg.frame_ms });
        this.send({ type: "mic.state", muted: this.muted });
        this.setState("listening");
        break;
      case "session.closing":
        // server_restart and upstream_lost: the socket closes right after, but the session is not over; keep it so
        // onClose reconnects and resumes it.
        if (!["max_duration_warning", "upstream_renewal", "server_restart", "upstream_lost"].includes(msg.reason)) {
          this.wantSession = false;
          this.sessionId = null;
          this.clearTurn();
          this.releaseMic();
          this.setState("idle");
        }
        break;
      case "transcript":
        if (msg.role === "user" && msg.final) this.turnId = msg.turn_id;
        break;
      case "agent.interrupted":
        this.onInterrupted();
        break;
      case "turn.complete":
        this.turnDone = true;
        this.player?.port.postMessage({ cmd: "end" });
        if (!this.agentPlaying && !this.clipPlaying) this.setState("listening");
        break;
      case "latency.turn":
        this.turnId = msg.turn_id;
        break;
      case "error":
        this.emit("error", msg);
        break;
      default:
        break;
    }
    this.emit("message", msg);
  }

  // ---- audio graph
  async ensurePlayer() {
    if (this.player) return this.playerCtx.resume();
    this.playerCtx = new AudioContext({ sampleRate: 24000, latencyHint: "interactive" });
    const resuming = this.playerCtx.resume();
    await this.playerCtx.audioWorklet.addModule(`${STATIC}/audio-player.worklet.js`);
    this.player = new AudioWorkletNode(this.playerCtx, "player-processor", {
      outputChannelCount: [1],
      processorOptions: { prebufferMs: this.cfg.player_prebuffer_ms },
    });
    this.player.port.onmessage = (e) => this.onPlayerEvent(e.data);
    this.player.connect(this.playerCtx.destination);
    await resuming;
  }

  async ensureCapture() {
    if (this.capture) return;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: this.echoCancellation,
               noiseSuppression: this.noiseSuppression, autoGainControl: false },
    });
    if (!this.wantSession) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.stream = stream;
    if (!this.captureCtx) {
      try {
        this.captureCtx = new AudioContext({ sampleRate: 16000, latencyHint: "interactive" });
      } catch {
        this.captureCtx = new AudioContext({ latencyHint: "interactive" });
      }
      await this.captureCtx.audioWorklet.addModule(`${STATIC}/audio-capture.worklet.js`);
    }
    if (this.stream !== stream) return;
    this.captureSource = this.captureCtx.createMediaStreamSource(stream);
    this.capture = new AudioWorkletNode(this.captureCtx, "capture-processor", {
      processorOptions: { frameMs: this.cfg.frame_ms },
    });
    this.capture.port.onmessage = (e) => this.onMicFrame(e.data.pcm, e.data.rms);
    this.captureSource.connect(this.capture);
    await this.captureCtx.resume();
  }

  releaseMic() {
    this.stream?.getTracks().forEach((track) => track.stop());
    this.captureSource?.disconnect();
    if (this.capture) this.capture.port.onmessage = null;
    this.capture = this.stream = this.captureSource = null;
  }

  playPcm(buf) {
    if (!this.player || !this.sessionId) return;
    this.turnDone = false;
    // A scripted model has no voice, only a placeholder tone: play silence and let the page speak the words.
    if (this.silentReplies) new Uint8Array(buf).fill(0);
    this.player.port.postMessage({ pcm: buf }, [buf]);
  }

  flushPlayer() { this.player?.port.postMessage({ cmd: "flush" }); }

  onPlayerEvent(ev) {
    if (ev.event === "started") {
      this.playStarts += 1;
      this.agentPlaying = true;
      this.setState("speaking");
      if (this.userEndAt !== null) {
        const observed = performance.now() - this.userEndAt;
        if (observed >= 0) this.metric("ttfa_client_ms", observed);
        this.userEndAt = null;
      }
    } else if (ev.event === "drained") {
      this.agentPlaying = false;
      if (!this.turnDone) {
        this.underruns += 1;
        this.metric("playout_underruns", this.underruns);
      } else {
        this.setState("listening");
      }
    } else if (ev.event === "paused" || ev.event === "flushed") {
      if (ev.event === "flushed") this.agentPlaying = false;
      if (this.bargeAt !== null) {
        this.metric("barge_in_stop_ms", performance.now() - this.bargeAt);
        this.bargeAt = null;
      }
    }
  }

  metric(name, value) {
    this.send({ type: "metric.client", name, value: Math.round(value * 10) / 10,
                turn_id: this.turnId });
    this.emit("metric", { name, value, turn_id: this.turnId });
  }

  onInterrupted() {
    clearTimeout(this.bargeTimer);
    this.flushPlayer();
    this.setState("listening");
  }

  // ---- mic path
  onMicFrame(pcm, rms) {
    if (this.muted || this.clipPlaying || !this.sessionId) return;
    this.emit("level", rms);
    const frameMs = this.cfg.frame_ms;
    const edge = this.vad.update(rms);
    if (edge === "onset") this.onLocalOnset();
    if (edge === "end") this.onLocalEnd();

    if (this.turnMode === "ptt") {
      this.preroll.push(pcm);
      const keep = Math.ceil(this.cfg.ptt_preroll_ms / frameMs);
      while (this.preroll.length > keep) this.preroll.shift();
      if (this.pttStreaming) this.sendFrame(pcm);
      return;
    }
    this.sendFrame(pcm);
    if (this.turnMode === "hybrid") this.hybridTick();
  }

  sendFrame(pcm) {
    if (this.ws && this.ws.readyState === 1 && this.sessionId) this.ws.send(pcm);
  }

  onLocalOnset() {
    if (this.agentPlaying && !this.muted) {
      this.bargeAt = performance.now();
      if (this.cfg.barge_local_pause && this.echoCancellation) {
        this.player?.port.postMessage({ cmd: "pause" });
        clearTimeout(this.bargeTimer);
        this.bargeTimer = setTimeout(() => {
          this.player?.port.postMessage({ cmd: "resume" });
          this.bargeAt = null;
        }, BARGE_RESUME_MS);
      }
    }
    this.streamEndSent = false;
    this.silentSince = null;
  }

  onLocalEnd() {
    if (this.turnMode !== "ptt" && !this.muted && this.sessionId) {
      this.userEndAt = performance.now() - this.vad.hangFrames * this.cfg.frame_ms;
      if (!this.agentPlaying) this.setState("thinking");
    }
    this.silentSince = performance.now();
  }

  hybridTick() {
    if (this.streamEndSent || this.silentSince === null) return;
    if (performance.now() - this.silentSince >= this.cfg.hybrid_end_ms) {
      this.send({ type: "audio.stream_end" });
      this.streamEndSent = true;
    }
  }

  async setMuted(muted) {
    if (!muted) await this.ensureCapture();
    if (muted && this.pttStreaming) {
      clearTimeout(this.pttTimer);
      this.pttHeld = this.pttStreaming = false;
      this.send({ type: "turn.end", client_ts_ms: Date.now() });
    }
    this.muted = muted;
    this.send({ type: "mic.state", muted });
    if (muted) {
      this.releaseMic();
      this.preroll = [];
      this.vad = new EnergyVad({ frameMs: this.cfg.frame_ms });
    }
  }

  pttDown() {
    if (this.turnMode !== "ptt" || this.pttHeld || !this.sessionId || this.muted || this.clipPlaying) return;
    this.pttHeld = true;
    clearTimeout(this.pttTimer);
    if (this.agentPlaying) {
      this.bargeAt = performance.now();
      this.flushPlayer();
    }
    this.send({ type: "turn.start", client_ts_ms: Date.now() });
    if (!this.pttStreaming) for (const f of this.preroll) this.sendFrame(f);
    this.preroll = [];
    this.pttStreaming = true;
    this.setState("listening");
  }

  pttUp() {
    if (!this.pttHeld) return;
    this.pttHeld = false;
    this.pttTimer = setTimeout(() => {
      this.pttStreaming = false;
      this.send({ type: "turn.end", client_ts_ms: Date.now() });
      this.userEndAt = performance.now();
      this.setState("thinking");
    }, this.cfg.ptt_postroll_ms);
  }

  sendText(text) {
    const t = (text || "").trim();
    if (!t || !this.sessionId) return;
    this.send({ type: "text.send", text: t.slice(0, 300) });
    this.userEndAt = performance.now();
    this.setState("thinking");
  }

  /** Stream the benchmark WAV through the same gateway audio path as the mic. */
  async playClipUrl(url) {
    if (!this.sessionId || this.clipPlaying || this.pttStreaming) return;
    const token = Symbol();
    const session = this.sessionId;
    this.clipToken = token;
    this.clipPlaying = true;
    const current = () => this.clipToken === token && this.sessionId === session;
    try {
      const [wav, sidecar] = await Promise.all([
        fetch(url), fetch(url.replace(/\.wav$/, ".json")),
      ]);
      if (!wav.ok || !sidecar.ok) throw new Error("Scripted audio is unavailable.");
      const [data, timing] = await Promise.all([wav.arrayBuffer(), sidecar.json()]);
      const pcm = wavToPcm16k(data);
      if (!current()) return;
      if (!Number.isFinite(timing.speech_end_ms) || timing.speech_end_ms < 0 ||
          timing.speech_end_ms > timing.duration_ms) throw new Error("Invalid clip timing.");
      const manual = this.turnMode === "ptt";
      const explicit = this.turnMode !== "auto";
      const speechEnd = Math.min(pcm.length, Math.round(16 * timing.speech_end_ms));
      const frameSamples = 16 * this.cfg.frame_ms;
      const voicedSamples = Math.ceil(speechEnd / frameSamples) * frameSamples;
      const total = speechEnd === 0 ? pcm.length : explicit ? speechEnd : voicedSamples + 16000;
      const sourceLength = speechEnd || pcm.length;
      this.turnDone = false;
      if (manual) this.send({ type: "turn.start", client_ts_ms: Date.now() });
      const start = performance.now();
      if (this.agentPlaying) this.bargeAt = start;
      if (speechEnd > 0) this.userEndAt = start + timing.speech_end_ms;
      for (let i = 0; i < total && current(); i += frameSamples) {
        const frame = new Int16Array(frameSamples);
        frame.set(pcm.subarray(i, Math.min(i + frameSamples, total, sourceLength)));
        this.sendFrame(frame.buffer);
        const wait = start + Math.min(i + frameSamples, total) / 16 - performance.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      }
      if (!current()) return;
      if (manual) this.send({ type: "turn.end", client_ts_ms: Date.now() });
      else if (explicit) this.send({ type: "audio.stream_end" });
      if (!this.agentPlaying && !this.turnDone && timing.speech_end_ms > 0) this.setState("thinking");
    } finally {
      if (this.clipToken === token) this.clipPlaying = false;
    }
  }
}

/** Wire the standard controls (ids: asset, mode, start, stop, mute, ptt, state, level, conn,
 * text, sendText, session, log, banner) to a client. Missing elements are skipped. */
export function bindVoiceUi(client, doc) {
  const $ = (id) => doc.getElementById(id);
  const on = (id, ev, fn) => $(id)?.addEventListener(ev, fn);
  const live = (enabled) => {
    for (const id of ["stop", "mute", "ptt", "sendText"]) if ($(id)) $(id).disabled = !enabled;
    if ($("start")) $("start").disabled = enabled;
  };
  const line = (cls, text) => {
    const log = $("log");
    if (!log) return;
    const p = doc.createElement("p");
    p.className = cls;
    p.textContent = text;
    log.appendChild(p);
    log.scrollTop = log.scrollHeight;
    return p;
  };
  let agentLine = null;
  if ($("asset")) $("asset").value = client.asset;
  if ($("mode")) $("mode").value = client.turnMode;
  const showPtt = () => { if ($("ptt")) $("ptt").hidden = client.turnMode !== "ptt"; };
  showPtt();

  on("start", "click", async () => {
    try { await client.start(); } catch (err) { line("sys", `Could not start: ${err.message}`); }
  });
  on("stop", "click", () => client.stop());
  const showMute = () => {
    if (!$("mute")) return;
    $("mute").setAttribute("aria-pressed", String(client.muted));
    $("mute").textContent = client.muted ? "Enable mic" : "Mute";
  };
  showMute();
  on("mute", "click", async () => {
    try { await client.setMuted(!client.muted); showMute(); }
    catch (err) { line("sys", `Microphone unavailable: ${err.message}`); }
  });
  const restart = () => {
    const wasLive = client.sessionId !== null;
    if (wasLive) client.stop();
    client.asset = $("asset")?.value || client.asset;
    client.turnMode = $("mode")?.value || client.turnMode;
    showPtt();
    if (wasLive) setTimeout(() => client.start(), 300);
    else client.prepare();
  };
  on("asset", "change", restart);
  on("mode", "change", restart);
  on("ptt", "pointerdown", () => client.pttDown());
  on("ptt", "pointerup", () => client.pttUp());
  on("ptt", "pointerleave", () => client.pttUp());
  on("ptt", "pointercancel", () => client.pttUp());
  doc.addEventListener("keydown", (e) => {
    if (e.code === "Space" && !e.repeat && e.target === doc.body) { e.preventDefault(); client.pttDown(); }
  });
  doc.addEventListener("keyup", (e) => {
    if (e.code === "Space" && e.target === doc.body) { e.preventDefault(); client.pttUp(); }
  });
  const sendTyped = () => {
    const box = $("text");
    if (!box || !box.value.trim()) return;
    client.sendText(box.value);
    box.value = "";
  };
  on("sendText", "click", sendTyped);
  on("text", "keydown", (e) => { if (e.key === "Enter") sendTyped(); });

  client.addEventListener("state", (e) => {
    const el = $("state");
    if (el) { el.dataset.state = e.detail; el.textContent = e.detail; }
    live(e.detail !== "idle");
  });
  client.addEventListener("connection", (e) => {
    const el = $("conn");
    if (el) { el.dataset.conn = e.detail; el.textContent = e.detail; }
  });
  client.addEventListener("level", (e) => { if ($("level")) $("level").value = Math.min(1, e.detail * 4); });
  client.addEventListener("error", (e) => line("sys", `⚠ ${e.detail.message || e.detail.code}`));
  client.addEventListener("message", (e) => {
    const m = e.detail;
    if (m.type === "session.ready") {
      if ($("banner")) $("banner").textContent = m.banner;
      if ($("session")) {
        $("session").textContent = `${m.session_id} · ${m.asset.name} · ${m.backend}/${m.region} · ${m.model}`;
      }
      line("sys", m.resumed ? "Session resumed." : "Session started.");
    } else if (m.type === "transcript") {
      if (m.role === "user") {
        if (m.final) line("user", m.text);
        agentLine = null;
      } else if (m.final) {
        if (agentLine) agentLine.textContent = m.text;
        else line("agent", m.text);
        agentLine = null;
      } else {
        if (!agentLine) agentLine = line("agent", "");
        if (agentLine) {
          const separate = /[.!?।]$/.test(agentLine.textContent) && /^\p{L}/u.test(m.text);
          agentLine.textContent += (separate ? " " : "") + m.text;
        }
      }
    } else if (m.type === "turn.complete" || m.type === "agent.interrupted") {
      agentLine = null;
      if (m.type === "agent.interrupted") line("sys", "(interrupted)");
    } else if (m.type === "session.closing") {
      if (m.reason === "max_duration_warning") line("sys", `Session ends in ${m.seconds_left}s.`);
      else if (m.reason === "upstream_renewal") line("sys", "The model connection is renewing.");
      else if (m.reason === "server_restart") line("sys", "The server is restarting. Reconnecting.");
      else line("sys", `Session closed (${m.reason}).`);
    }
  });
}

export function params() {
  const q = new URLSearchParams(location.search);
  return {
    asset: q.get("asset") || "DRV-07",
    token: sharedToken(),
    turnMode: q.get("mode") || "auto",
    echoCancellation: q.get("ec") !== "0",
    noiseSuppression: q.get("ns") === "1",
  };
}
