import { findMintAddress } from "../resolve/classify.js";

/**
 * Decides whether a free-text message about a token is a plain safety check
 * ("is BONK safe?", "should i buy wif", "tell me about jup"), which gets the
 * verdict card, or something the card does not answer ("how has jup done this
 * week", "why is bonk down"), which goes to the agent.
 *
 * The rule is deliberately dumb: take the token out of the message, and if
 * every word that is left belongs to the small vocabulary people use to ask
 * for a check, it is a check.
 */

const CHECK_WORDS = new Set([
  "a", "an", "the", "this", "that", "it", "its", "is", "are", "be", "i", "me", "my", "you", "we", "do", "does", "can", "could", "should", "would",
  "what", "whats", "what's", "how", "about", "of", "on", "in", "to", "for", "at", "up", "out", "or", "and", "so",
  "safe", "safer", "legit", "scam", "rug", "rugpull", "pull", "honeypot", "risky", "risk", "ok", "okay", "good", "bad", "real", "fake", "trust", "trustworthy",
  "dangerous", "worth", "check", "look", "tell", "show", "explain", "rate", "review", "analyze", "info", "information", "report", "think", "thoughts", "take",
  "token", "coin", "crypto", "memecoin", "price", "doing", "buy", "buying", "invest", "investing", "get", "some", "any", "now", "right", "really",
  "please", "pls", "thanks", "hey", "hi", "hello", "yo", "gm", "bot",
]);

const MAX_CHECK_WORDS = 10;

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/^[^\w$']+|[^\w']+$/g, "").replace(/^\$/, ""))
    .filter(Boolean);
}

export function isSimpleTokenCheck(text: string, token: string | undefined): boolean {
  if (!token) return false;
  // An address with a few words around it is always a check of that address.
  const mint = findMintAddress(text);
  const subject = mint ?? token;
  const index = text.toLowerCase().indexOf(subject.toLowerCase());
  const rest = index === -1 ? text : `${text.slice(0, index)} ${text.slice(index + subject.length)}`;
  const words = wordsOf(rest);
  return words.length <= MAX_CHECK_WORDS && words.every((word) => CHECK_WORDS.has(word));
}
