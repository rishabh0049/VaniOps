// Mic capture: context-rate Float32 -> 16 kHz PCM16 frames of `frameMs` (default 20 ms).
// Box-filter decimation (averages the input samples that fall in each output slot), which is an
// adequate anti-alias for speech at 48k/44.1k -> 16k. Posts {pcm: ArrayBuffer, rms: number}.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.outRate = 16000;
    this.ratio = sampleRate / this.outRate;
    this.frameLen = Math.round((this.outRate * (opts.frameMs || 20)) / 1000);
    this.frame = new Int16Array(this.frameLen);
    this.fill = 0;
    this.acc = 0;
    this.accN = 0;
    this.pos = 0;
    this.sumSq = 0;
    this.port.onmessage = ({ data }) => {
      const length = Math.round(this.outRate * data.frameMs / 1000);
      if (length > 0 && length !== this.frameLen) {
        this.frameLen = length;
        this.frame = new Int16Array(length);
        this.fill = this.sumSq = 0;
      }
    };
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.accN += 1;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const v = Math.max(-1, Math.min(1, this.acc / this.accN));
        this.acc = 0;
        this.accN = 0;
        this.sumSq += v * v;
        this.frame[this.fill++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        if (this.fill === this.frameLen) {
          const out = this.frame.buffer;
          this.port.postMessage({ pcm: out, rms: Math.sqrt(this.sumSq / this.frameLen) }, [out]);
          this.frame = new Int16Array(this.frameLen);
          this.fill = 0;
          this.sumSq = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("capture-processor", CaptureProcessor);
