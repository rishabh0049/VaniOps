import { later } from "./util.js";

export class Transcripts {
  private readonly finals: string[] = [];
  private interim: string[] = [];
  private last = 0;

  add(text: string, final: boolean) {
    const clean = text.trim();
    this.last = performance.now();
    if (!final) {
      if (clean) this.interim.push(clean);
      return;
    }
    const phrase = clean || this.interim.join(" ");
    if (phrase) this.finals.push(phrase);
    this.interim = [];
  }

  /** Everything heard so far belongs before the marker, including a phrase that has not been finalised yet. */
  mark() {
    if (this.interim.length) this.add("", true);
    return this.finals.length;
  }

  textSince(marker: number) { return this.finals.slice(marker).join(" "); }

  async waitSettled(marker: number, quietMs: number, maxMs: number) {
    const end = performance.now() + maxMs;
    for (;;) {
      const now = performance.now();
      const heard = this.finals.length > marker || this.interim.length > 0;
      if (now >= end || (heard && now - this.last >= quietMs)) {
        if (this.interim.length) this.add("", true);
        return;
      }
      await later(Math.max(1, Math.min(20, end - now, heard ? quietMs - now + this.last : Infinity)));
    }
  }
}
