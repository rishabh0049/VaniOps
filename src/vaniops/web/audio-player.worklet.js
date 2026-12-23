// Playback: 24 kHz PCM16 chunks -> ring buffer with a small jitter prebuffer.
// Commands: {cmd:"flush"} drops everything (agent.interrupted); {cmd:"pause"} / {cmd:"resume"}
// hold playback without discarding (local barge-in pause).
// Events posted: {event:"started"} on first sample after idle, {event:"drained"} when the buffer
// empties after a turn, {event:"flushed"}, {event:"underrun", count}.
class PlayerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.cap = sampleRate * 2;
    this.pending = [];
    this.pendingOffset = 0;
    this.ended = false;
    this.started = false;
    this.buf = new Float32Array(this.cap);
    this.read = 0;
    this.write = 0;
    this.size = 0;
    this.prebuffer = Math.round((sampleRate * (opts.prebufferMs || 60)) / 1000);
    this.playing = false;
    this.paused = false;
    this.underruns = 0;
    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  onMessage(msg) {
    if (msg.pcm) {
      this.ended = false;
      this.pending.push(new Int16Array(msg.pcm));
      this.refill();
    } else if (msg.cmd === "end") {
      this.ended = true;
    } else if (msg.cmd === "flush") {
      this.read = this.write;
      this.size = 0;
      this.playing = this.started = this.ended = false;
      this.pending = [];
      this.pendingOffset = 0;
      this.paused = false;
      this.port.postMessage({ event: "flushed" });
    } else if (msg.cmd === "pause") {
      this.paused = true;
      this.port.postMessage({ event: "paused" });
    } else if (msg.cmd === "resume") {
      this.paused = false;
    } else if (msg.cmd === "prebuffer") {
      this.prebuffer = Math.round((sampleRate * msg.ms) / 1000);
    }
  }

  refill() {
    while (this.pending.length && this.size < this.cap) {
      const pcm = this.pending[0];
      while (this.pendingOffset < pcm.length && this.size < this.cap) {
        this.buf[this.write] = pcm[this.pendingOffset++] / 0x8000;
        this.write = (this.write + 1) % this.cap;
        this.size++;
      }
      if (this.pendingOffset === pcm.length) {
        this.pending.shift();
        this.pendingOffset = 0;
      }
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0][0];
    if (!out) return true;
    if (this.paused) {
      out.fill(0);
      return true;
    }
    if (!this.playing) {
      if ((!this.ended && this.size < this.prebuffer) || this.size === 0) {
        out.fill(0);
        return true;
      }
      this.playing = true;

    }
    let i = 0;
    for (; i < out.length && this.size > 0; i++) {
      out[i] = this.buf[this.read];
      if (out[i] !== 0 && !this.started) {
        this.started = true;
        this.port.postMessage({ event: "started" });
      }
      this.read = (this.read + 1) % this.cap;
      this.size -= 1;
    }
    this.refill();
    if (i < out.length || (this.ended && this.size === 0)) {
      out.fill(0, i);
      this.playing = false;
      if (this.ended) this.started = false;
      else this.underruns += 1;
      this.port.postMessage({ event: "drained", underruns: this.underruns, ended: this.ended });
    }
    return true;
  }
}

registerProcessor("player-processor", PlayerProcessor);
