import { digitWords } from "./part-codes.js";
import type { ReceiptMsg } from "./protocol.js";

type Kind = ReceiptMsg["kind"];
interface Entity { kind: Kind; value: string }
const prefixes = new Set(["t", "b", "bin", "ticket", "step", "kadam", "wo", "number", "no"]);
const devanagari: Record<string, string> = {आर: "r", एस: "s", टू: "two", बी: "b", टी: "t"};

function digitize(text: string) {
  const low = text.normalize("NFKC").toLowerCase()
    .replace(/[०-९]/g, (digit) => String(digit.codePointAt(0)! - 0x966))
    .replace(/\bw\s*o\b/g, "wo");
  const tokens = (low.match(/[a-z]+|\d+|[\u0900-\u097f]+|[^\sa-z\d\u0900-\u097f]/gu) ?? [])
    .map((token) => devanagari[token] ?? token);
  const output: string[] = [];
  for (let i = 0; i < tokens.length;) {
    let end = i, digits = "", count = 0;
    for (; end < tokens.length; end++) {
      const word = tokens[end];
      if (["double", "triple"].includes(word) && digitWords[tokens[end + 1]] !== undefined) {
        digits += digitWords[tokens[end + 1]].repeat(word === "double" ? 2 : 3);
        count += 2;
        end++;
      } else if (word !== "oh" && digitWords[word] !== undefined) {
        digits += digitWords[word];
        count++;
      } else if (count && /^\d+$/.test(word)) {
        digits += word;
        count++;
      } else break;
    }
    const suffix = count === 1 && ["2", "two", "do"].includes(tokens[i])
      && tokens[end] === "r" && tokens[end + 1] === "s";
    if (count >= 3 || (count >= 1 && prefixes.has(output.at(-1) ?? "") && !suffix)) {
      output.push(digits);
      i = end;
    } else output.push(tokens[i++]);
  }
  return output.join(" ");
}

const between = String.raw`(?:[\s,\-]|\b(?:dash|hyphen|minus)\b)*`;
const part = new RegExp(String.raw`\b(\d{4})${between}(2\s*r\s*s|z\s*z|zed\s+zed)\b`, "g");
const spokenPart = new RegExp(String.raw`\b(\d{4})${between}\b(?:two|do)\s+r\s+s\b`, "g");

export function entities(text: string): Entity[] {
  const normalized = digitize(text);
  const found: Array<Entity & { position: number }> = [];
  function scan(kind: Kind, pattern: RegExp, value: (match: RegExpMatchArray) => string) {
    for (const match of normalized.matchAll(pattern)) found.push({kind, value: value(match), position: match.index!});
  }
  scan("part_code", part, (m) => `${m[1]}-${m[2].includes("z") ? "ZZ" : "2RS"}`);
  scan("part_code", spokenPart, (m) => `${m[1]}-2RS`);
  scan("ticket", /\b(?:t|ticket)\s*-?\s*(\d{3})\b/g, (m) => `T-${m[1]}`);
  scan("bin", /\b(?:b|bin)\s*-?\s*(\d{2})\b/g, (m) => `B-${m[1]}`);
  scan("step", /\b(?:step|kadam)\s+(\d{1,2})\b/g, (m) => String(Number(m[1])));
  scan("wo_no", /\bwo\s*-?\s*(\d{4})\s*-?\s*(\d{5})\b/g, (m) => `WO-${m[1]}-${m[2]}`);
  return [...new Map(found.sort((a, b) => a.position - b.position)
    .map(({kind, value}) => [`${kind}:${value}`, {kind, value}])).values()];
}

export class Evidence {
  readonly sentenceIds = new Set<string>();
  private readonly sources = new Map<string, string>();
  add(kind: Kind, value: string, source: string) {
    const key = `${kind}:${value}`;
    if (!this.sources.has(key)) this.sources.set(key, source);
  }
  addSentence(id: string, text: string) {
    this.sentenceIds.add(id);
    const step = /^BRP-\d+:S(\d+)\.\d+$/.exec(id);
    const ticket = /^(T-\d{3}):S\d+$/.exec(id);
    if (step) this.add("step", step[1], id);
    if (ticket) this.add("ticket", ticket[1], id);
    for (const item of entities(text)) if (item.kind === "part_code") this.add(item.kind, item.value, id);
  }
  source(item: Entity) { return this.sources.get(`${item.kind}:${item.value}`); }
}

export class GroundingMonitor {
  private text = "";
  private readonly emitted = new Set<string>();
  constructor(private readonly evidence: Evidence, private readonly committed: Set<string>) {}
  reset() { this.text = ""; }
  feed(text: string, turn: string): ReceiptMsg[] {
    this.text = (this.text + " " + text).slice(-400);
    const receipts: ReceiptMsg[] = [];
    for (const item of entities(this.text)) {
      const key = `${item.kind}:${item.value}`;
      if (this.emitted.has(key)) continue;
      this.emitted.add(key);
      const source = item.kind === "wo_no" ? `work_orders:${item.value}` : this.evidence.source(item);
      const supported = item.kind === "wo_no" ? this.committed.has(item.value) : Boolean(source);
      receipts.push({type: "receipt", turn_id: turn, entity: item.value, kind: item.kind,
        status: supported ? "verified" : "violation", source_id: supported ? source ?? null : null});
    }
    return receipts;
  }
}
