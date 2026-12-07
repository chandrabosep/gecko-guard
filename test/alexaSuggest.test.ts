import { describe, expect, it } from "vitest";
import { suggestionDeck } from "../src/alexa/suggest.js";

const TOKENS = ["Bonk", "Jupiter", "Popcat", "Comedian", "Pengu"];

describe("suggestionDeck", () => {
  it("holds one of each kind of thing to ask, with no two of a kind side by side", () => {
    const deck = suggestionDeck(TOKENS, { questions: true });
    expect(deck.map((s) => s.say)).toEqual([
      "is Bonk safe",
      "what's trending on Solana",
      "should I buy Popcat",
      "compare Bonk and Jupiter",
      "how has Jupiter done this week",
      "what's in my wallet",
      "is Comedian a scam",
      "what is a rug pull",
      "tell me about Pengu",
      "which Solana coins moved the most today",
    ]);
    expect(new Set(deck.map((s) => s.say)).size).toBe(deck.length);
    // Round the end as well: the deck is dealt in a loop.
    for (let i = 0; i < deck.length; i++) expect(deck[i]?.kind).not.toBe(deck[(i + 1) % deck.length]?.kind);
  });

  it("suggests only token checks and the wallet when questions are off", () => {
    const deck = suggestionDeck(TOKENS, { questions: false });
    expect(deck.map((s) => s.say)).toEqual(["is Bonk safe", "should I buy Popcat", "what's in my wallet", "is Comedian a scam", "tell me about Pengu"]);
  });

  it("names no token when the API has given none, and never comes up empty", () => {
    expect(suggestionDeck([], { questions: true }).map((s) => s.say)).toEqual(["what's trending on Solana", "what's in my wallet", "what is a rug pull", "which Solana coins moved the most today"]);
    expect(suggestionDeck([], { questions: false }).map((s) => s.say)).toEqual(["what's in my wallet"]);
  });

  it("goes round a short list of tokens, and does not compare a token with itself", () => {
    const deck = suggestionDeck(["Bonk"], { questions: true }).map((s) => s.say);
    expect(deck).toContain("is Bonk safe");
    expect(deck).toContain("tell me about Bonk");
    expect(deck.some((say) => say.startsWith("compare"))).toBe(false);
  });
});
