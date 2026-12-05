import { findMintAddress } from "../resolve/classify.js";
import type { Currency, Intent } from "./types.js";

/**
 * Cheap intent parser used when no Anthropic key is set, when Claude fails,
 * and as a fast path for obvious messages ("BONK", a pasted address).
 * It only reads what is in the message. It never makes up a token or amount.
 */

const STOPWORDS = new Set([
  "a", "an", "the", "is", "it", "its", "this", "that", "of", "on", "in", "at", "to", "for", "with", "about", "into",
  "me", "my", "i", "you", "we", "do", "does", "did", "can", "could", "should", "would", "will", "be", "am", "are",
  "what", "whats", "what's", "who", "how", "why", "which", "tell", "show", "give", "check", "explain", "look", "up",
  "safe", "safer", "legit", "scam", "rug", "risky", "risk", "good", "bad", "real", "fake", "ok", "okay", "worth",
  "token", "coin", "coins", "tokens", "crypto", "memecoin", "price", "info", "information", "please", "pls", "thanks",
  "buy", "buying", "purchase", "sell", "selling", "dump", "get", "grab", "ape", "invest", "investing", "swap",
  "some", "any", "all", "half", "everything", "now", "today", "right", "really", "think", "or", "and", "vs", "versus",
  "compare", "better", "than", "from", "out", "there", "here", "just", "also", "so", "if", "then", "want", "wanna",
  "like", "need", "more", "much", "many", "worth", "bit", "little", "hey", "hi", "hello", "yo", "gm", "bot",
  "using", "pay", "paying", "paid", "rupee", "rupees", "dollar", "dollars", "euro", "euros", "pound", "pounds",
]);

const UNIT_WORDS: Record<string, Currency> = {
  sol: "SOL", solana: "SOL", usdc: "USDC", usd: "USD", dollar: "USD", dollars: "USD", bucks: "USD",
  rupee: "INR", rupees: "INR", inr: "INR", rs: "INR", euro: "EUR", euros: "EUR", eur: "EUR", pound: "GBP", pounds: "GBP", gbp: "GBP",
};

const MONEY_SIGNS: Record<string, Currency> = { $: "USD", "₹": "INR", "€": "EUR", "£": "GBP" };

interface Amount {
  amount: number;
  currency: Currency;
}

/** Finds an amount and returns the text with that amount removed. */
function extractAmount(text: string, allowAll: boolean): { amount?: Amount; rest: string } {
  const patterns: Array<[RegExp, (m: RegExpExecArray) => Amount | null]> = [
    [/([$₹€£])\s?(\d+(?:\.\d+)?)/i, (m) => {
      const unit = MONEY_SIGNS[m[1] ?? ""];
      return unit ? { amount: Number(m[2]), currency: unit } : null;
    }],
    [/\b(?:rs\.?|inr)\s?(\d+(?:\.\d+)?)/i, (m) => ({ amount: Number(m[1]), currency: "INR" })],
    [/(\d+(?:\.\d+)?)\s*(%|percent\b)/i, (m) => ({ amount: Number(m[1]), currency: "PERCENT" })],
    [/(\d+(?:\.\d+)?)\s*(sol|solana|usdc|usd|dollars?|bucks|rupees?|inr|rs|euros?|eur|pounds?|gbp)\b/i, (m) => {
      const unit = UNIT_WORDS[(m[2] ?? "").toLowerCase()];
      return unit ? { amount: Number(m[1]), currency: unit } : null;
    }],
    [/\b(half)\b/i, () => ({ amount: 50, currency: "PERCENT" })],
    [/\b(a quarter)\b/i, () => ({ amount: 25, currency: "PERCENT" })],
  ];
  if (allowAll) patterns.push([/\b(all|everything)\b/i, () => ({ amount: 100, currency: "PERCENT" })]);
  // "buy 1000 bonk": a bare number counts units of the token.
  patterns.push([/(?<![\w.])(\d+(?:\.\d+)?)(?![\w.%])/, (m) => ({ amount: Number(m[1]), currency: "TOKEN" })]);

  for (const [re, make] of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const amount = make(m);
    if (!amount || !Number.isFinite(amount.amount) || amount.amount <= 0) continue;
    return { amount, rest: `${text.slice(0, m.index)} ${text.slice(m.index + m[0].length)}` };
  }
  return { rest: text };
}

function cleanWord(word: string): string {
  return word.replace(/^[^\w$]+|[^\w]+$/g, "");
}

/** Token-looking words in order: $TICKER first, then anything that is not a stopword. */
function tokenWords(text: string): string[] {
  const words = text.split(/\s+/).map(cleanWord).filter(Boolean);
  const dollar = words.filter((w) => /^\$[A-Za-z][\w]{0,19}$/.test(w)).map((w) => w.slice(1));
  const plain = words.filter(
    (w) => !w.startsWith("$") && /^[A-Za-z0-9][\w.-]{0,29}$/.test(w) && !/^\d+(\.\d+)?$/.test(w) && !STOPWORDS.has(w.toLowerCase()),
  );
  return [...dollar, ...plain];
}

function withToken(base: Omit<Intent, "source">, token: string | undefined): Intent {
  return token ? { ...base, token, source: "regex" } : { ...base, source: "regex" };
}

const HELP_RE = /^\/?(help|start)\b|^(hi|hello|hey|yo|gm)[\s!.]*$|\bwhat can you do\b|\b(who|what) are you\b|\bhow (do|does) (i|this|it|you) (use|work)\b/i;
const PORTFOLIO_RE = /\b(portfolio|my (holdings|bags?|wallet|balances?|tokens|coins|positions?)|what do i (own|hold|have))\b/i;
const COMPARE_RE = /\b(compare|vs\.?|versus|which (one )?is (safer|better|riskier))\b/i;
const ADVICE_RE = /^(should|shall|can|could|would|is it|do you think|is now)\b/i;
const SELL_RE = /\b(sell|selling|dump|cash out)\b/i;
const BUY_RE = /\b(buy|buying|purchase|ape|grab|get me|swap)\b/i;
/** Questions a verdict card does not answer: trends, history, how things work. */
const QUESTION_RE =
  /\b(trending|trend|gainers?|losers?|movers|popular|hot right now|rug ?pulls?|liquidity|slippage|seed phrase|private keys?|wallets?|how (do|does|to|can|did|has|have)|what (is|are|does) an?\b|what does .* mean|why\b|(this|last|past) (week|month|year)|today|history|chart)\b/i;
/** "swap BONK to SOL": swapping a token into SOL or a dollar coin is a sale of that token. */
const SWAP_OUT_RE = /\bswap\b.*\b(to|for|into)\s+\$?(sol|solana|usdc|usdt|usd|dollars?)\b/i;

export function parseIntentRegex(input: string): Intent {
  const text = input.trim();
  if (text === "") return { type: "unknown", source: "regex" };

  const mint = findMintAddress(text);
  const lower = text.toLowerCase();

  if (!mint && HELP_RE.test(lower)) return { type: "help", source: "regex" };
  if (PORTFOLIO_RE.test(lower) && !SELL_RE.test(lower) && !BUY_RE.test(lower)) return { type: "portfolio", source: "regex" };

  if (COMPARE_RE.test(lower)) {
    const words = tokenWords(text);
    const [first, second] = words;
    if (first && second) return { type: "compare", token: first, otherToken: second, source: "regex" };
    return withToken({ type: "compare" }, first);
  }

  // "should I buy BONK?" is a question about the token, not an order.
  const isQuestionAboutTrading = ADVICE_RE.test(lower);
  const wantsSell = SELL_RE.test(lower) || SWAP_OUT_RE.test(lower);
  const wantsBuy = BUY_RE.test(lower);

  if ((wantsSell || wantsBuy) && !isQuestionAboutTrading) {
    const type = wantsSell ? "sell" : "buy";
    const withoutMint = (mint ? text.replace(mint, " ") : text).replace(/\b(to|for|into)\s+\$?(sol|solana|usdc|usdt|usd|dollars?)\b/i, wantsSell ? " " : "$&");
    const { amount, rest } = extractAmount(withoutMint, wantsSell);
    const token = mint ?? tokenWords(rest)[0];
    const base: Omit<Intent, "source"> = amount ? { type, amount: amount.amount, currency: amount.currency } : { type };
    return withToken(base, token);
  }

  if (mint) return { type: "explain", token: mint, source: "regex" };

  if (QUESTION_RE.test(lower)) return { type: "question", source: "regex" };

  const words = tokenWords(text);
  const first = words[0];
  if (first) return { type: "explain", token: first, source: "regex" };
  return { type: "unknown", source: "regex" };
}

/**
 * Messages that need no LLM: a pasted mint address, or a single ticker-like
 * word such as "BONK" or "$wif". Returns null when the message needs real parsing.
 */
export function quickIntent(input: string): Intent | null {
  const text = input.trim();
  if (text === "") return { type: "unknown", source: "regex" };
  const mint = findMintAddress(text);
  if (mint && text.replace(mint, "").trim() === "") return { type: "explain", token: mint, source: "regex" };
  if (/^\$?[A-Za-z0-9]{2,12}\??$/.test(text)) return parseIntentRegex(text.replace(/\?$/, ""));
  return null;
}
