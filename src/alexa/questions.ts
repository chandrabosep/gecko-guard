import { parseIntentRegex } from "../llm/intentRegex.js";
import { GENERIC_REPORT_WORDS, tokenFromSpeech, type SpokenToken } from "./slots.js";
import { speakable, spokenNumber, wordCount } from "./voice.js";

/**
 * Free-form questions by voice.
 *
 * Alexa never hands a skill the raw sentence. It only passes text inside a
 * slot of an intent it matched, so "ask anything" is built from catch-all
 * intents: one AMAZON.SearchQuery slot behind the short phrases most questions
 * start with ("what {query}", "how {query}", "is {query}" ...).
 *
 * A SearchQuery slot holds what came AFTER the carrier phrase, and the request
 * does not say which sample matched. So each carrier that changes the meaning
 * of the sentence has an intent of its own, and the intent name tells us which
 * word to put back: QuestionWhyIntent + "did grass pump" -> "why did grass pump".
 *
 * Everything here is pure text handling. The skill decides what to do with it.
 */

/** Carriers with no meaning of their own ("question ...", "i want to know ..."): the query is the whole question. */
export const QUESTION_INTENT = "QuestionIntent";

/** Intent name -> the words Alexa consumed as the carrier phrase, to be put back in front of the query. */
export const QUESTION_CARRIERS: Readonly<Record<string, string>> = {
  [QUESTION_INTENT]: "",
  QuestionWhatIntent: "what",
  QuestionWhatsIntent: "what's",
  QuestionHowIntent: "how",
  QuestionHowsIntent: "how's",
  QuestionWhyIntent: "why",
  QuestionWhichIntent: "which",
  QuestionWhoIntent: "who",
  QuestionWhenIntent: "when",
  QuestionWhereIntent: "where",
  QuestionIsIntent: "is",
  QuestionAreIntent: "are",
  QuestionShouldIntent: "should",
  QuestionCanIntent: "can",
  QuestionCouldIntent: "could",
  QuestionDoIntent: "do",
  QuestionDoesIntent: "does",
  QuestionDidIntent: "did",
  QuestionWillIntent: "will",
  QuestionWouldIntent: "would",
  QuestionHasIntent: "has",
  QuestionTellMeIntent: "tell me",
  QuestionShowMeIntent: "show me",
  QuestionFindIntent: "find",
  QuestionCompareIntent: "compare",
  QuestionExplainIntent: "explain",
};

export const QUESTION_INTENT_NAMES: readonly string[] = Object.keys(QUESTION_CARRIERS);

/** The slot every question intent uses. */
export const QUERY_SLOT = "query";

const MAX_QUESTION_CHARS = 300;

/** Carrier + what the slot heard -> the sentence the user said, as closely as Alexa lets us know it. */
export function buildQuestion(intentName: string, query: string | undefined): string | null {
  const heard = (query ?? "").replace(/\s+/g, " ").trim();
  if (heard === "") return null;
  const carrier = QUESTION_CARRIERS[intentName] ?? "";
  return `${carrier} ${heard}`.trim().slice(0, MAX_QUESTION_CHARS);
}

/** Subjects that are ideas, not tokens: "is crypto safe" must not become a lookup of a token called "crypto". */
const CONCEPTS = new Set([
  "crypto", "cryptocurrency", "cryptocurrencies", "bitcoin", "investing", "trading", "defi", "nft", "nfts", "it", "this", "that", "them", "they",
  "liquidity", "slippage", "staking", "airdrop", "airdrops", "wallet", "wallets", "seed phrase", "private key", "blockchain", "market", "markets",
  "market cap", "memecoin", "memecoins", "meme coin", "meme coins", "rug pull", "rug pulls", "rugpull", "honeypot", "stablecoin", "stablecoins",
  "token", "tokens", "coin", "coins", "gas", "gas fees", "dex", "exchange", "exchanges", "phantom", "telegram", "alexa", "pump fun", "pump dot fun",
  "hardware wallet", "cold wallet", "hot wallet", "mint authority", "freeze authority", "smart contract", "smart contracts",
]);

const SAFETY_WORDS = "safe|a scam|a rug|a rug pull|risky|legit|real|trustworthy|dangerous|okay|ok|good|a honeypot|a good buy|a good investment|worth buying";
const SIMPLE_CHECK_PATTERNS: readonly RegExp[] = [
  new RegExp(`^is (?:the )?(.+?) (?:token |coin )?(?:${SAFETY_WORDS})(?: to buy| to invest in| or a scam)?$`),
  /^is it safe to (?:buy|invest in|get) (.+)$/,
  /^should i (?:buy|invest in|get) (?:some )?(.+)$/,
  /^can i (?:trust|buy) (.+)$/,
  /^how (?:safe|risky) is (.+)$/,
];
const MAX_TOKEN_WORDS = 3;

export type QuestionRoute =
  /** The fixed "send the report" intent, said in a way Alexa filed as a question. */
  | { kind: "send_report" }
  | { kind: "link" }
  | { kind: "code" }
  /** "connect my wallet": the connect link goes to the phone. */
  | { kind: "wallet" }
  | { kind: "portfolio" }
  /** A buy or sell order. Trades stay on their own intents, with a spoken read-back. */
  | { kind: "trade"; side: "buy" | "sell" }
  | { kind: "repeat" }
  | { kind: "help" }
  /** "is BONK safe" and friends: the deterministic verdict answers this, and faster. */
  | { kind: "check"; token: SpokenToken }
  | { kind: "agent" };

/** "send the report to my telegram", wherever in a sentence it was said. */
export const SEND_REPORT_RE = /\bsend\b.*\b(report|telegram|phone)\b/;
const LINK_RE = /\b(link|connect|pair)\b.*\b(telegram|phone|account)\b|\bpairing code\b/;
const CODE_RE = /^(what(?:'s| is| was)|repeat|say|tell me|read|give me) (?:me )?(?:the|my) (?:pairing )?code(?: again)?$/;
const WALLET_RE = /\b(link|connect|add|set up|setup|change)\b.*\bwallet\b/;
const PORTFOLIO_RE = /\bmy (portfolio|holdings|bags?|balance)\b|\bin my wallet\b|\bwhat do i (own|hold|have)\b/;
const REPEAT_RE = /^(what did you say|(can|could) you (repeat|say) that(?: again)?|tell me again|say that again)$/;
const HELP_RE = /^((can|could) you help(?: me)?|what can (you|i) (do|say|ask)(?: here)?|how (do|does) (this|it|you) work)$/;

/**
 * Where a question should go. The fixed intents win: if Alexa filed "can you
 * send the report to my telegram" or "could you buy 500 rupees of bonk" under
 * a catch-all, it is sent back to the handler that owns it.
 */
export function routeQuestion(question: string): QuestionRoute {
  const text = question.toLowerCase().replace(/[?.!]+$/g, "").replace(/\s+/g, " ").trim();
  if (SEND_REPORT_RE.test(text)) return { kind: "send_report" };
  // Before "link": asking what the code was must read the live code out, not issue a new one.
  if (CODE_RE.test(text)) return { kind: "code" };
  if (LINK_RE.test(text)) return { kind: "link" };
  if (WALLET_RE.test(text)) return { kind: "wallet" };
  if (PORTFOLIO_RE.test(text)) return { kind: "portfolio" };
  if (REPEAT_RE.test(text)) return { kind: "repeat" };
  if (HELP_RE.test(text)) return { kind: "help" };

  for (const pattern of SIMPLE_CHECK_PATTERNS) {
    const subject = pattern.exec(text)?.[1];
    if (!subject) continue;
    const token = tokenFromSpeech(subject);
    if (token && wordCount(token.spoken) <= MAX_TOKEN_WORDS && !CONCEPTS.has(token.spoken)) return { kind: "check", token };
    return { kind: "agent" };
  }

  // "could you buy 500 rupees of bonk": an order, not a question about buying.
  const withoutPolite = text.replace(/^(can|could|would|will) you (please )?/, "").replace(/^please /, "");
  if (withoutPolite !== text || /^(buy|sell)\b/.test(text)) {
    const intent = parseIntentRegex(withoutPolite);
    if (intent.type === "buy" || intent.type === "sell") return { kind: "trade", side: intent.type };
  }
  return { kind: "agent" };
}

/**
 * The token named in a whole "send the report" sentence, if one was:
 * "send the grass report to my telegram" and "send the report for grass" -> grass.
 * "send the report", "send that to my phone", "send me the full list" -> null:
 * they point at what was just said, and are never looked up as a token.
 */
export function reportTokenFromSpeech(heard: string): SpokenToken | null {
  const text = heard.toLowerCase().replace(/[?.!,]+/g, " ").replace(/\s+/g, " ").trim();
  const named = (words: string): SpokenToken | null => {
    const kept = words.split(" ").filter((word) => word !== "" && !GENERIC_REPORT_WORDS.has(word));
    return kept.length > 0 ? tokenFromSpeech(kept.join(" ")) : null;
  };
  const before = /\bsend (.*?)\breports?\b/.exec(text)?.[1];
  const after = /\breports? (?:for|on|about|of) (.+?)(?: (?:to|on|in) (?:my |the )?(?:telegram|phone))?$/.exec(text)?.[1];
  return named(before ?? "") ?? named(after ?? "");
}

const QUESTION_WORD_RE =
  /\b(what|what's|why|how|how's|which|who|when|where|is|are|does|do|did|should|can|could|will|would|has|have|trending|trend|price|prices|compare|versus|difference|between|mean|means|work|works|happening|today|week|month|year|market|safe|scam|legit|buy|sell|gainers|losers|explain)\b/;

/**
 * True when what Alexa put in AskTokenIntent's {token} slot reads like a whole
 * question ("trending on solana today", "a rug pull") and not a token name.
 * Only meaningful for a slot value that matched none of our TOKEN values.
 */
export function slotLooksLikeQuestion(heard: string): boolean {
  const text = heard.toLowerCase().replace(/\s+/g, " ").trim();
  if (text === "") return false;
  const token = tokenFromSpeech(text);
  if (!token) return true; // too long to be a name
  if (CONCEPTS.has(token.spoken)) return true;
  const words = token.spoken.split(" ");
  // "b o n k": a ticker spelled out, however many letters.
  if (words.every((word) => word.length === 1)) return false;
  if (words.length >= 4) return true;
  return QUESTION_WORD_RE.test(token.spoken);
}

// ------------------------------------------------------------------- speech

/** The agent is asked for 40 words. Past this many, whole sentences are dropped from the end. */
export const SPOKEN_ANSWER_MAX_WORDS = 50;

const UNIT_SCALE: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 };

function spokenDollars(value: number): string {
  if (value >= 1) {
    const text = spokenNumber(value);
    return text === "1" ? "1 dollar" : `${text} dollars`;
  }
  if (value >= 0.01) {
    const cents = Math.round(value * 100);
    return cents === 1 ? "1 cent" : `${cents} cents`;
  }
  return value === 0 ? "0 dollars" : "a fraction of a cent";
}

/**
 * Makes the agent's text safe to speak: "$1.3M" -> "1.3 million dollars",
 * "12%" -> "12 percent", then everything that is not plain words is dropped
 * (emoji, symbols, addresses, links), and an over-long answer is cut back to
 * whole sentences.
 */
export function toSpeech(text: string, maxWords = SPOKEN_ANSWER_MAX_WORDS): string {
  const worded = text
    .replace(/\$\s?(\d[\d,]*(?:\.\d+)?)\s(thousand|million|billion|trillion)\b/gi, "$1 $2 dollars")
    .replace(/\$\s?(\d[\d,]*(?:\.\d+)?)\s?([KkMmBbTt])?(?![A-Za-z0-9])/g, (_match, digits: string, unit?: string) => {
      const value = Number(digits.replace(/,/g, "")) * (unit ? (UNIT_SCALE[unit.toLowerCase()] ?? 1) : 1);
      return Number.isFinite(value) ? spokenDollars(value) : " ";
    })
    .replace(/(\d)\s?%/g, "$1 percent")
    .replace(/(\d(?:\.\d+)?)([KMBT])(?![A-Za-z0-9])/g, (_match, digits: string, unit: string) => `${digits} ${{ K: "thousand", M: "million", B: "billion", T: "trillion" }[unit] ?? ""}`)
    .replace(/[+]\s?(?=\d)/g, "up ")
    .replace(/&/g, " and ")
    .replace(/[•*_#`]/g, " ")
    .replace(/\n+/g, ". ");
  const clean = speakable(worded).replace(/\.\s*\./g, ".").replace(/([!?])\s*\./g, "$1").trim();
  if (wordCount(clean) <= maxWords) return clean;

  const sentences = clean.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [clean];
  const kept: string[] = [];
  for (const sentence of sentences) {
    if (wordCount([...kept, sentence].join(" ")) > maxWords) break;
    kept.push(sentence.trim());
  }
  if (kept.length > 0) return kept.join(" ");
  return `${clean.split(/\s+/).slice(0, maxWords).join(" ")}.`;
}
