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
 */

export type SuggestionKind = "SAFETY" | "MARKET" | "COMPARE" | "WALLET" | "LEARN";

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
  const ask = (say: string, kind: SuggestionKind): Suggestion[] => (options.questions ? [{ say, kind }] : []);

  return [
    ...check(0, (token) => `is ${token} safe`),
    ...ask("what's trending on Solana", "MARKET"),
    ...check(2, (token) => `should I buy ${token}`),
    ...(a && b ? ask(`compare ${a} and ${b}`, "COMPARE") : []),
    ...(b ? ask(`how has ${b} done this week`, "MARKET") : []),
    { say: "what's in my wallet", kind: "WALLET" },
    ...check(3, (token) => `is ${token} a scam`),
    ...ask("what is a rug pull", "LEARN"),
    ...check(4, (token) => `tell me about ${token}`),
    ...ask("which Solana coins moved the most today", "MARKET"),
  ];
}
