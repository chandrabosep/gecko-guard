import { CoinGeckoError } from "../coingecko/client.js";
import { TokenNotFoundError } from "../coingecko/tokenFacts.js";
import type { RiskReport, Verdict } from "../risk/types.js";
import type { Assessed } from "../service.js";
import type { TokenFacts } from "../types.js";

/**
 * Everything Alexa says about a token. Pure functions, no I/O.
 *
 * Rules for speech:
 * - the verdict comes first
 * - plain ASCII words only: no emoji, no symbols, no contract addresses, no markup
 * - numbers are rounded to two significant digits and written the way people
 *   say them ("130 thousand dollars", never "$129.7K")
 * - every number comes from the token's facts and every warning from the risk
 *   engine's own wording. No model writes or rewrites this text.
 */

export const VOICE_WORD_LIMIT = 40;

export function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

// ------------------------------------------------------------------ numbers

function roundSig(value: number, digits: number): number {
  if (value === 0) return 0;
  const magnitude = Math.floor(Math.log10(Math.abs(value)));
  const factor = 10 ** (digits - 1 - magnitude);
  return Math.round(value * factor) / factor;
}

function trimNumber(value: number, decimals: number): string {
  const text = value.toFixed(decimals);
  return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
}

const SCALES: ReadonlyArray<readonly [number, string]> = [
  [1e12, "trillion"],
  [1e9, "billion"],
  [1e6, "million"],
];

/**
 * A rounded number the way a person would say it:
 * 1,312,345 -> "1.3 million", 129,700 -> "130 thousand", 24,630 -> "25 thousand",
 * 8,432 -> "8400", 84.82 -> "85". Never digits with separators, letters or symbols.
 */
export function spokenNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "an unknown number";
  const sign = value < 0 ? "minus " : "";
  const abs = roundSig(Math.abs(value), 2);
  for (const [size, word] of SCALES) {
    if (abs >= size) return `${sign}${trimNumber(abs / size, 1)} ${word}`;
  }
  if (abs >= 10_000) return `${sign}${trimNumber(abs / 1_000, 0)} thousand`;
  if (abs >= 1) return `${sign}${trimNumber(abs, abs < 10 ? 1 : 0)}`;
  if (abs === 0) return "0";
  return `${sign}${trimNumber(abs, 2)}`;
}

/** "130 thousand dollars", "1 dollar", "less than a dollar". */
export function spokenUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "an unknown amount";
  if (value >= 0 && value < 1) return value === 0 ? "0 dollars" : "less than a dollar";
  const text = spokenNumber(value);
  return text === "1" ? "1 dollar" : `${text} dollars`;
}

/**
 * An amount the user gave, read back exactly (no rounding beyond six decimals):
 * 500 -> "500", 1.5 -> "1.5", 1000000 -> "1 million".
 */
export function spokenExact(value: number): string {
  if (!Number.isFinite(value)) return "an unknown number";
  for (const [size, word] of SCALES) {
    if (value >= size && Number.isInteger(value / (size / 1000))) return `${trimNumber(value / size, 3)} ${word}`;
  }
  return trimNumber(value, 6);
}

// -------------------------------------------------------------------- names

const ADDRESS_RE = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;

/** Text safe to hand to a speech engine: ASCII letters, digits and light punctuation only. */
export function speakable(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(ADDRESS_RE, " ")
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9 .,:;!?'()-]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,:;!?])/g, "$1")
    .trim();
}

function speakableName(text: string | null | undefined, maxWords: number): string | null {
  if (!text) return null;
  const clean = speakable(text).replace(/[.,:;!?()]/g, " ").replace(/\s+/g, " ").trim();
  if (clean === "" || !/[A-Za-z]/.test(clean)) return null;
  const words = clean.split(" ");
  return words.length > maxWords || clean.length > 32 ? null : clean;
}

/** What to call a token out loud: its name when that is short and sayable, else its ticker. */
export function voiceTokenName(facts: Pick<TokenFacts, "name" | "symbol">, fallback = "This token"): string {
  return speakableName(facts.name, 4) ?? speakableName(facts.symbol, 2) ?? fallback;
}

/** A name or ticker the user said, cleaned for repeating back. */
export function voiceQuery(query: string): string {
  return speakableName(query, 5) ?? "that name";
}

// ------------------------------------------------------------------ verdict

export const RISK_LEVEL: Record<Verdict, string> = {
  green: "low risk",
  yellow: "medium risk",
  red: "high risk",
};

function concernSentence(report: RiskReport): string {
  const flagged = report.reasons
    .filter((r) => r.level === "critical" || r.level === "danger" || r.level === "caution")
    .map((r) => speakable(r.short))
    .filter((s) => s !== "")
    .slice(0, 2);
  const [first, second] = flagged;
  if (report.verdict === "green") {
    return first ? `No major warning signs, but note: ${first}.` : "No major warning signs in the data I checked.";
  }
  if (first && second) return `Main concerns: ${first}, and ${second}.`;
  if (first) return `Main concern: ${first}.`;
  return "I couldn't check enough to be sure.";
}

function factsSentence(facts: TokenFacts): string | null {
  const money = facts.liquidityUsd === null ? null : `About ${spokenUsd(facts.liquidityUsd)} is available to trade`;
  const holders = facts.holderCount === null ? null : `about ${spokenNumber(facts.holderCount)} wallets hold it`;
  if (money && holders) return `${money}, and ${holders}.`;
  if (money) return `${money}.`;
  if (holders) return `${holders.charAt(0).toUpperCase()}${holders.slice(1)}.`;
  return null;
}

export interface VoiceVerdictInput {
  assessed: Assessed;
  /** Name or ticker the user said; null when they gave an address. */
  query: string | null;
  /** How many Solana tokens use that name, including the one assessed. */
  sameNameCount: number;
}

/**
 * The spoken answer for one token, verdict first, at most VOICE_WORD_LIMIT words.
 * When several tokens share the name it says how many and describes the most
 * established one.
 */
export function voiceVerdict(input: VoiceVerdictInput): string {
  const { facts, report } = input.assessed;
  const level = RISK_LEVEL[report.verdict];
  const sentences: string[] = [];

  if (input.query !== null && input.sameNameCount > 1) {
    sentences.push(`${spokenNumber(input.sameNameCount)} Solana tokens are called ${voiceQuery(input.query)}.`);
    sentences.push(`The most established one, ${voiceTokenName(facts, "the one I picked")}, looks ${level}.`);
  } else {
    sentences.push(`${voiceTokenName(facts)} looks ${level}.`);
  }
  sentences.push(concernSentence(report));

  const extra = factsSentence(facts);
  if (extra && wordCount([...sentences, extra].join(" ")) <= VOICE_WORD_LIMIT) sentences.push(extra);
  return sentences.join(" ");
}

export function voiceNotFound(query: string): string {
  return `I couldn't find a Solana token called ${voiceQuery(query)}. Try its ticker, or paste its contract address into the Telegram bot.`;
}

/** Honest, non-technical error line. Never fills the gap with made-up data. */
export function voiceError(err: unknown): string {
  if (err instanceof TokenNotFoundError) return "I couldn't find any trading data for that token on Solana.";
  if (err instanceof CoinGeckoError) {
    switch (err.kind) {
      case "auth":
      case "plan":
        return "I can't reach my data source right now because of a setup problem on my side. Please try again later.";
      case "rate_limit":
        return "I'm getting a lot of requests right now. Please try again in a minute.";
      case "timeout":
      case "network":
      case "server":
        return "My data source isn't answering right now. Please try again in a moment.";
      default:
        return "I couldn't get data for that token. Please try again.";
    }
  }
  return "Sorry, something went wrong on my side. Please try again.";
}

// ------------------------------------------------------------------- trades

/** Units a voice trade can be stated in. PERCENT = share of a holding; TOKEN = units of the token itself. */
export type TradeUnit = "INR" | "USD" | "USDC" | "SOL" | "TOKEN" | "PERCENT";

export interface VoiceTrade {
  side: "buy" | "sell";
  /** How to say the token, e.g. "bonk". */
  tokenSpoken: string;
  /** How to write it, e.g. "BONK". */
  tokenDisplay: string;
  /** What to look it up by. */
  tokenQuery: string;
  amount: number;
  unit: TradeUnit;
}

/** "500 rupees of bonk", "1.5 SOL of bonk", "1000 bonk", "half of your bonk". */
export function spokenTradeAmount(trade: Pick<VoiceTrade, "amount" | "unit" | "tokenSpoken">): string {
  const n = spokenExact(trade.amount);
  const one = trade.amount === 1;
  switch (trade.unit) {
    case "INR":
      return `${n} ${one ? "rupee" : "rupees"} of ${trade.tokenSpoken}`;
    case "USD":
      return `${n} ${one ? "dollar" : "dollars"} of ${trade.tokenSpoken}`;
    case "USDC":
      return `${n} U S D C of ${trade.tokenSpoken}`;
    case "SOL":
      return `${n} SOL of ${trade.tokenSpoken}`;
    case "TOKEN":
      return `${n} ${trade.tokenSpoken}`;
    case "PERCENT":
      if (trade.amount === 100) return `all of your ${trade.tokenSpoken}`;
      if (trade.amount === 50) return `half of your ${trade.tokenSpoken}`;
      return `${n} percent of your ${trade.tokenSpoken}`;
  }
}

/**
 * A portfolio in one breath: the total, then the three biggest holdings.
 * Numbers are CoinGecko's values, rounded the way they are said.
 */
export function voicePortfolio(summary: { totalUsd: number | null; count: number; top: ReadonlyArray<{ name: string; valueUsd: number | null }> }): string {
  const total =
    summary.totalUsd === null
      ? "I couldn't put a total value on your wallet."
      : `Your wallet holds ${summary.totalUsd >= 1 ? "about " : ""}${spokenUsd(summary.totalUsd)}.`;
  const named = summary.top
    .map((h) => {
      const name = speakableName(h.name, 3);
      if (!name) return null;
      return h.valueUsd === null ? name : `${name}, ${spokenUsd(h.valueUsd)}`;
    })
    .filter((text): text is string => text !== null);
  if (named.length === 0) return total;
  const list = named.length === 1 ? named[0] : `${named.slice(0, -1).join("; ")}; and ${named.at(-1)}`;
  return `${total} ${named.length === 1 ? "Biggest holding" : "Biggest holdings"}: ${list}.`;
}

export function tradeReadback(trade: VoiceTrade): string {
  return `You want to ${trade.side} ${spokenTradeAmount(trade)}. Should I send it to your phone for approval?`;
}
