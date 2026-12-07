import { describe, expect, it } from "vitest";
import { routeQuestion } from "../src/alexa/questions.js";
import { suggestionDeck } from "../src/alexa/suggest.js";

const TOKENS = ["Bonk", "Jupiter", "Popcat", "Comedian", "Pengu"];

describe("suggestionDeck", () => {
  it("holds one of each kind of thing to ask, with no two of a kind side by side", () => {
    const deck = suggestionDeck(TOKENS, { questions: true });
    expect(deck.map((s) => s.say)).toEqual([
      "is Bonk safe",
      "are whales buying Jupiter",
      "what's trending on Solana",
      "should I buy Popcat",
      "what's the news on Bonk",
      "compare Bonk and Jupiter",
      "how's the market feeling",
      "what's in my wallet",
      "is Comedian a scam",
      "what's new on Solana today",
      "what is a rug pull",
      "tell me about Pengu",
      "how has Jupiter done this week",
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
    const bare = suggestionDeck([], { questions: true });
    expect(bare.map((s) => s.say)).toEqual(["what's trending on Solana", "how's the market feeling", "what's in my wallet", "what's new on Solana today", "what is a rug pull"]);
    for (let i = 0; i < bare.length; i++) expect(bare[i]?.kind).not.toBe(bare[(i + 1) % bare.length]?.kind);
    expect(suggestionDeck([], { questions: false }).map((s) => s.say)).toEqual(["what's in my wallet"]);
  });

  it("every suggestion is one Alexa can hear as a question and that fits the opening card", () => {
    // Free-form questions reach the skill only behind a carrier word (src/alexa/questions.ts); the rest have intents of their own.
    const openers = /^(is|are|what's|what|how's|how|should|compare|tell me)\b/;
    for (const { say } of suggestionDeck(TOKENS, { questions: true })) expect(say, say).toMatch(openers);
    // The card cuts a line off at about 28 characters. Names vary in length, so only the fixed phrases are held to it.
    for (const { say } of suggestionDeck([], { questions: true })) expect(say.length, say).toBeLessThanOrEqual(27);
  });

  it("sends the new kinds of question to the agent, not to a token lookup", () => {
    for (const say of ["are whales buying Jupiter", "what's the news on Bonk", "how's the market feeling", "what's new on Solana today"]) {
      expect(routeQuestion(say), say).toEqual({ kind: "agent" });
    }
  });

  it("goes round a short list of tokens, and does not compare a token with itself", () => {
    const deck = suggestionDeck(["Bonk"], { questions: true }).map((s) => s.say);
    expect(deck).toContain("is Bonk safe");
    expect(deck).toContain("tell me about Bonk");
    expect(deck.some((say) => say.startsWith("compare"))).toBe(false);
  });
});
