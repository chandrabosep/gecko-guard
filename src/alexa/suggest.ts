/**
 * Things to say, for the skill's hints and its opening card.
 *
 * A hint that always gives the same example ("is … safe, or what's trending
 * on Solana") is heard a dozen times in one sitting. The deck below holds one
 * of each kind of thing the skill can do, in an order that never puts two of
 * a kind side by side, and the skill deals from it in turn: every hint in a
 * session takes the next one, and each session starts somewhere else.
 *
 * The token names are the caller's (src/alexa/example.ts reads them from the
 * Coingecko API). None is written here.
 *
 * Two rules for what goes in:
 * - It fits the opening card. A line longer than about 28 characters is cut
 *   off there ("Which Solana coins moved the…"), so the phrases are short.
 * - It answers inside the voice deadline. "Who made the most on …" is left
 *   out for that reason: Coingecko's top-trader data takes up to five seconds
 *   the first time a token is asked about (measured 7 Dec 2026), and only
 *   exists for tokens created after September 2023.
 */

export type SuggestionKind = "SAFETY" | "WHALES" | "MARKET" | "NEWS" | "COMPARE" | "MOOD" | "WALLET" | "NEW" | "LEARN";

export interface Suggestion {
  /** Lower-case, no closing punctuation: "is Bonk safe". */
  say: string;
  kind: SuggestionKind;
}

export interface DeckOptions {
  /** Free-form questions are answered (an Anthropic key is set). Without it only token checks and the wallet are suggested. */
  questions: boolean;
}

export function suggestionDeck(tokens: readonly string[], options: DeckOptions): Suggestion[] {
  const t = (i: number): string | undefined => (tokens.length > 0 ? tokens[i % tokens.length] : undefined);
  const check = (i: number, phrase: (token: string) => string): Suggestion[] => {
    const token = t(i);
    return token ? [{ say: phrase(token), kind: "SAFETY" }] : [];
  };
  const a = t(0);
  const b = tokens.length > 1 ? t(1) : undefined;
  /** The whale question names another token than the check before it, when there is one. */
  const whale = b ?? a;
  const ask = (say: string, kind: SuggestionKind): Suggestion[] => (options.questions ? [{ say, kind }] : []);

  return [
    ...check(0, (token) => `is ${token} safe`),
    ...(whale ? ask(`are whales buying ${whale}`, "WHALES") : []),
    ...ask("what's trending on Solana", "MARKET"),
    ...check(2, (token) => `should I buy ${token}`),
    ...(a ? ask(`what's the news on ${a}`, "NEWS") : []),
    ...(a && b ? ask(`compare ${a} and ${b}`, "COMPARE") : []),
    ...ask("how's the market feeling", "MOOD"),
    { say: "what's in my wallet", kind: "WALLET" },
    ...check(3, (token) => `is ${token} a scam`),
    ...ask("what's new on Solana today", "NEW"),
    ...ask("what is a rug pull", "LEARN"),
    ...check(4, (token) => `tell me about ${token}`),
    ...(b ? ask(`how has ${b} done this week`, "MARKET") : []),
  ];
}
