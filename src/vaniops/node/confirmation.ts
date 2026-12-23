/**
 * The two judgements the confirmation gate rests on: did the model really ask the question, and was the reply a plain
 * yes. Both fail closed: when in doubt the answer is no, which costs one more question instead of a wrong write.
 */
import type { ChallengeKind } from "./models.js";
import { digitWords } from "./part-codes.js";

export type Reply = "AFFIRM" | "NEGATE" | "UNCLEAR";
const normalize = (text: string) => text.normalize("NFKC").toLowerCase()
  .replace(/[\u0964\u0965]/g, " ") // the Hindi full stop sits inside the Devanagari block that is kept below
  .replace(/[^\p{L}\p{N}_\s\u0900-\u097f]/gu, " ").replace(/\s+/g, " ").trim();
const wordSet = (words: string) => new Set(words.split(" ").map(normalize));

const affirmWords = wordSet("bilkul confirmed correct done ha haa haan han hogaya ji ok okay yeah yep yes जी बिलकुल हा हाँ हां");
const affirmPhrases = new Set(["ho gaya", "ji haan", "kar diya", "kar do", "laga diya", "sahi hai", "theek hai", "thik hai", "कर दिया", "कर दो", "ठीक है", "लगा दिया", "सही है", "हो गया"].map(normalize));
const negateWords = wordSet("cancel galat mat na nahi nahin nhi no ruk rukiye ruko stop wait not never dont cant ना गलत नही नहीं मत रुकिए रुको");
const negatePhrases = new Set(["abhi nahi", "ek minute", "hold on", "not yet", "don t", "can t", "haven t", "hasn t", "isn t", "didn t", "wasn t", "won t"].map(normalize));

// Everything an approving reply may contain. One word outside this list ("later", "what", "karunga" = "I will")
// means it is not a plain yes.
const approvalWords = new Set([...affirmWords, ...[...affirmPhrases].flatMap((phrase) => phrase.split(" ")), ...wordSet(
  "i have it is the my all set and please go ahead lock locked lockout out loto tag tagged verified verify checked applied " +
  "reserve order work bearing sir madam boss bhai bhaiya main maine mene humne apna bhi aur se abhi tala taala lagaya " +
  "laga liya diya kar karo kiya do ho gaya hai hain hu मैं मैंने अपना भी और अभी लॉक आउट लॉकआउट ताला लगाया लगा लिया दिया " +
  "कर करो दो किया हो गया है हैं वेरिफाई चेक सर भाई रिजर्व रिज़र्व")]);

export function classifyReply(text: unknown, maxWords = 15): Reply {
  if (typeof text !== "string") return "UNCLEAR";
  const normalized = normalize(text);
  const words = normalized.split(" ");
  if (!normalized || words.length > maxWords) return "UNCLEAR";

  const containsPhrase = (phrases: Set<string>) =>
    [...phrases].some((phrase) => ` ${normalized} `.includes(` ${phrase} `));
  const affirm = words.some((word) => affirmWords.has(word)) || containsPhrase(affirmPhrases);
  const negate = words.some((word) => negateWords.has(word)) || containsPhrase(negatePhrases);
  if (!affirm) return negate ? "NEGATE" : "UNCLEAR";
  const plainYes = !negate && !/[?？]/.test(text) && words.every((word) => approvalWords.has(word));
  return plainYes ? "AFFIRM" : "UNCLEAR";
}

/** Text without Devanagari nukta dots, so "रिज़र्व" and "रिजर्व" compare equal. */
const plain = (text: string) => text.normalize("NFKD").replace(/\u093c/g, "").toLowerCase();

// English digit names as Hindi speech-to-text writes them, on top of the English and Hindi names.
const spokenDigit = new Map(Object.entries({...digitWords,
  जीरो: "0", वन: "1", टू: "2", थ्री: "3", फोर: "4", फाइव: "5", सिक्स: "6", सेवन: "7", एट: "8", नाइन: "9",
}).map(([word, digit]) => [plain(word), digit]));

/** Every digit in a transcript, in order, whether written as a numeral or as a word. */
export function digitsIn(text: string) {
  return plain(text).replace(/[०-९]/g, (char) => String(char.charCodeAt(0) - 0x966))
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .map((token) => /\d/.test(token) ? token.replace(/\D/g, "") : spokenDigit.get(token) ?? "")
    .join("");
}

const yesOrNo = new RegExp(plain("\\?|(haan|han|yes|हाँ|हां|हा) (ya|or|या) (na|nahi|nahin|no|ना|नहीं|नही)"));
const topics: Record<ChallengeKind, RegExp> = {
  isolation_ack: new RegExp(plain("lock|loto|isolat|लॉक|ताला|आइसोलेट")),
  reserve_part: new RegExp(plain("reserv|work ?order|रिजर्व|वर्क ?ऑर्डर")),
};
// Naming the other variant of the same bearing means a different part was asked about.
const otherSuffix: Record<string, RegExp> = {
  "2RS": new RegExp(plain("(^|[^a-z])z ?z([^a-z]|$)|zed zed|zee zee|जेड जेड")),
  ZZ: new RegExp(plain("2 ?r ?s|two r ?s|टू आर ?एस")),
};

/**
 * Did this model turn ask the challenge's question? It has to be a yes-or-no question, about the right action, naming
 * this drive and, for a reservation, this bearing. The wording may differ from the server's hint.
 */
export function asksQuestion(spoken: string, {kind, asset_id, part_code}:
  {kind: ChallengeKind; asset_id: string; part_code: string | null}) {
  const text = plain(spoken).replace(/[\s,]+/g, " ");
  if (!yesOrNo.test(text) || !topics[kind].test(text)) return false;
  const digits = digitsIn(text);
  if (!digits.includes(asset_id.replace(/\D/g, ""))) return false;
  if (!part_code) return true;
  const [base, suffix] = part_code.split("-");
  return digits.includes(base) && !otherSuffix[suffix]?.test(text);
}
