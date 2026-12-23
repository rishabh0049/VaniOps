import type { Asset } from "./models.js";

export const digitWords: Readonly<Record<string, string>> = {
  "zero": "0",
  "oh": "0",
  "one": "1",
  "two": "2",
  "three": "3",
  "four": "4",
  "five": "5",
  "six": "6",
  "seven": "7",
  "eight": "8",
  "nine": "9",
  "shunya": "0",
  "sifar": "0",
  "ek": "1",
  "do": "2",
  "teen": "3",
  "char": "4",
  "chaar": "4",
  "paanch": "5",
  "panch": "5",
  "chhe": "6",
  "chhah": "6",
  "che": "6",
  "saat": "7",
  "aath": "8",
  "nau": "9",
  "शून्य": "0",
  "एक": "1",
  "दो": "2",
  "तीन": "3",
  "चार": "4",
  "पाँच": "5",
  "पांच": "5",
  "छह": "6",
  "छः": "6",
  "सात": "7",
  "आठ": "8",
  "नौ": "9"
};

const english = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const separators = new Set(["dash", "hyphen", "minus", "space", "-"]);
const repeaters: Readonly<Record<string, number>> = { double: 2, triple: 3 };
const two = new Set(["2", "two", "do", "टू", "दो"]);
const r = new Set(["r", "आर"]);
const s = new Set(["s", "एस"]);
const z = new Set(["z", "zed", "zee", "ज़ेड", "जेड"]);
const digit = (value: string) => /^\d+$/.test(value) ? value : digitWords[value];

function readSuffix(tokens: string[], index: number): [string | null, number] {
  const [a, b, c] = tokens.slice(index);
  if (a === "2rs" || a === "zz") return [a.toUpperCase(), index + 1];
  if (two.has(a) && b === "rs") return ["2RS", index + 2];
  if (two.has(a) && r.has(b) && s.has(c)) return ["2RS", index + 3];
  if (z.has(a) && z.has(b)) return ["ZZ", index + 2];
  return [null, index];
}

export function normalizePart(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.normalize("NFKC").toLowerCase()
    .replace(/[०-९]/g, (char) => String(char.charCodeAt(0) - 0x966)).trim();
  if (!text || [...text].length > 80 || !/^[a-z0-9\s,.\u0900-\u097f-]*$/u.test(text)) return null;
  const compact = /^(\d{4})(2rs|zz)$/.exec(text);
  if (compact) return `${compact[1]}-${compact[2].toUpperCase()}`;
  const tokens = text.replace(/-/g, " - ").replace(/[,.]/g, " ").trim().split(/\s+/);
  let digits = "";
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    const count = Object.hasOwn(repeaters, token) ? repeaters[token] : undefined;
    const repeated = tokens[index + 1] ? digit(tokens[index + 1]) : undefined;
    if (count && repeated) {
      digits += repeated.repeat(count);
      index += 2;
      continue;
    }
    const value = Object.hasOwn(digitWords, token) || /^\d+$/.test(token) ? digit(token) : undefined;
    if (!value) break;
    digits += value;
    index++;
  }
  if (digits.length < 3) return null;
  while (separators.has(tokens[index])) index++;
  const [suffix, next] = readSuffix(tokens, index);
  if (digits.length === 5 && digits[4] === "2" && suffix === null &&
    (tokens[index] === "rs" || (r.has(tokens[index]) && s.has(tokens[index + 1])))) {
    return `${digits.slice(0, 4)}-2RS`;
  }
  if (suffix && next === tokens.length && digits.length === 4) return `${digits}-${suffix}`;
  const leftover = tokens.slice(index).filter((token) => !separators.has(token)).join("");
  if (!leftover) return digits;
  const cleaned = leftover.replace(/[^0-9a-z]/g, "").toUpperCase();
  return cleaned ? `${digits}-${cleaned}` : null;
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  [...a].forEach((char, i) => {
    const next = [i + 1];
    [...b].forEach((other, j) => next.push(Math.min(
      row[j + 1] + 1, next[j] + 1, row[j] + Number(char !== other),
    )));
    row = next;
  });
  return row[b.length];
}

export interface PartMatch {
  kind: "EXACT" | "AMBIGUOUS" | "NEAR" | "NONE";
  canonical: string | null;
  heard: string | null;
  candidates: string[];
}

export function resolvePart(raw: unknown, catalog: Iterable<string>, asset?: Asset): PartMatch {
  const heard = normalizePart(raw);
  if (!heard) return { kind: "NONE", canonical: null, heard, candidates: [] };
  const codes = [...catalog];
  if (codes.includes(heard)) return {kind: "EXACT", canonical: heard, heard, candidates: [heard]};
  const compatible = new Set(asset?.compatible_parts);
  const result = (kind: PartMatch["kind"], parts: string[]): PartMatch => ({
    kind, canonical: null, heard,
    candidates: [...new Set(parts)].sort((a, b) => Number(compatible.has(b)) - Number(compatible.has(a)) ||
      (a < b ? -1 : Number(a !== b))).slice(0, 3),
  });
  const family = /^\d{4}/.test(heard) ? codes.filter((code) => code.slice(0, 4) === heard.slice(0, 4)) : [];
  if (/^\d{4}$/.test(heard) && family.length) return result(family.length >= 2 ? "AMBIGUOUS" : "NEAR", family);
  if (!/^\d{4}(-(2RS|ZZ))?$/.test(heard) && family.length && /^\d{4}-/.test(heard)) return result("NEAR", family);
  const edits = codes.map((code) => [code, distance(heard, code)] as const);
  const near = edits.filter(([, diff]) => diff <= 1).map(([code]) => code);
  return near.length ? result("NEAR", near) : result("NONE", edits.filter(([, diff]) => diff <= 2).map(([code]) => code));
}

export function spokenPart(code: string) {
  const [base, suffix] = code.split("-");
  const head = [...base].map((char) => /^\d$/.test(char) ? english[Number(char)] : char).join(" ");
  return head + (suffix === "2RS" ? ", two R S" : suffix === "ZZ" ? ", Z Z" : "");
}
export const spokenDims = (dims: string) => dims.split("x").join(" by ") + " millimetre";
export const spokenAsset = (asset: string) => [...asset].flatMap((char) =>
  /^\d$/.test(char) ? english[Number(char)] : /\p{L}/u.test(char) ? char.toUpperCase() : []).join(" ");
