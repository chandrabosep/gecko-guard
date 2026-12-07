import { TOOL_NAMES } from "./tools.js";

/**
 * Voice shortcuts.
 *
 * By voice an answer has about six seconds. A question the model answers with
 * one tool costs two model requests around the data fetch, and that alone can
 * use the six seconds up. Where one tool answers the whole question and its
 * result reads one way only, the tool writes the sentence itself (its
 * `summary`) and the model is not asked at all.
 *
 * A route is only a guess from the wording. If the tool gives no summary (the
 * token was not found, there is no data), the question goes to the model as
 * usual, and the data already fetched is cached for it.
 */
export interface QuickRoute {
  tool: string;
  input: Record<string, unknown>;
}

const WHALES = "(?:the )?(?:whales?|big (?:wallets|traders|players|holders|buyers|sellers|money)|large (?:wallets|traders|holders)|smart money)";
const WHALE_PATTERNS: readonly RegExp[] = [
  new RegExp(`^(?:are|is|were|have) ${WHALES} (?:been )?(?:buying or selling|selling or buying|buying|selling|dumping|accumulating|loading up on|getting into|getting out of) (.+)$`),
  new RegExp(`^what (?:are|is|were) ${WHALES} doing (?:with|on|in|to) (.+)$`),
];

/** "right now", "today": when, not which token. */
const WHEN_RE = /\s+(?:right now|now|today|lately|recently|at the moment|these days|this week|in the (?:last|past) (?:day|24 hours))$/;
/** Words that point at an earlier turn or at no token at all. The model has the conversation; this does not. */
const NOT_A_TOKEN = new Set(["it", "this", "that", "them", "these", "those", "one", "this one", "that one", "crypto", "anything", "something", "any", "more", "again", "in", "out", "up"]);
const MAX_TOKEN_WORDS = 4;

/** The token a sentence names, or null when it names none this can use. */
function tokenIn(subject: string): string | null {
  // The leading space lets "right now" alone, with no token before it, be removed whole.
  const name = ` ${subject}`
    .replace(WHEN_RE, "")
    .trim()
    .replace(/^(?:the|some|any) /, "")
    .replace(/ (?:token|coin)s?$/, "")
    .trim();
  if (name === "" || NOT_A_TOKEN.has(name) || /^(?:my|your|our) /.test(name)) return null;
  return name.split(" ").length <= MAX_TOKEN_WORDS ? name : null;
}

/** The tool call that answers `question` by itself, or null when the model should decide. */
export function quickRoute(question: string): QuickRoute | null {
  const text = question.toLowerCase().replace(/[?.!,]+$/g, "").replace(/\s+/g, " ").trim();
  for (const pattern of WHALE_PATTERNS) {
    const subject = pattern.exec(text)?.[1];
    if (subject === undefined) continue;
    const token = tokenIn(subject);
    // min_usd 0: the tool picks the trade size that suits the token.
    return token ? { tool: TOOL_NAMES.bigTrades, input: { query: token, min_usd: 0 } } : null;
  }
  return null;
}
