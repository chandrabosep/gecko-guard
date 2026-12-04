import { describe, expect, it } from "vitest";
import { tokenFromSpeech } from "../src/alexa/slots.js";
import {
  speakable,
  spokenExact,
  spokenNumber,
  spokenTradeAmount,
  spokenUsd,
  tradeReadback,
  VOICE_WORD_LIMIT,
  voiceError,
  voiceNotFound,
  voiceTokenName,
  voiceVerdict,
  wordCount,
  type VoiceTrade,
} from "../src/alexa/voice.js";
import { CoinGeckoError } from "../src/coingecko/client.js";
import { TokenNotFoundError } from "../src/coingecko/tokenFacts.js";
import { assessRisk } from "../src/risk/engine.js";
import type { TokenFacts } from "../src/types.js";
import { healthyFacts } from "./helpers/facts.js";

/** What a speech engine can read without stumbling: ASCII letters, digits, spaces and light punctuation. */
const SPEAKABLE_RE = /^[A-Za-z0-9 .,:;!?'()-]*$/;
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const ADDRESS_RE = /[1-9A-HJ-NP-Za-km-z]{32,44}/;

function verdictFor(overrides: Partial<TokenFacts> = {}, query: string | null = "solid", sameNameCount = 1): string {
  const facts = healthyFacts(overrides);
  return voiceVerdict({ assessed: { facts, report: assessRisk(facts) }, query, sameNameCount });
}

function expectSpeakable(text: string) {
  expect(text).toMatch(SPEAKABLE_RE);
  expect(text).not.toMatch(EMOJI_RE);
  expect(text).not.toMatch(ADDRESS_RE);
  expect(text).not.toMatch(/[$%#*_<>&]/);
}

describe("spoken numbers", () => {
  it.each([
    [1_312_345, "1.3 million"],
    [13_400_000, "13 million"],
    [134_000_000, "130 million"],
    [2_500_000_000, "2.5 billion"],
    [1_000_000_000_000, "1 trillion"],
    [129_700, "130 thousand"],
    [24_630, "25 thousand"],
    [10_000, "10 thousand"],
    [8_432, "8400"],
    [1_000, "1000"],
    [843, "840"],
    [100, "100"],
    [84.82, "85"],
    [43, "43"],
    [9.96, "10"],
    [2.25, "2.3"],
    [1, "1"],
    [0.5, "0.5"],
    [0, "0"],
  ])("%d is said as %s", (value, expected) => {
    expect(spokenNumber(value)).toBe(expected);
  });

  it("rolls over to the next unit instead of saying 1000 thousand", () => {
    expect(spokenNumber(999_999)).toBe("1 million");
    expect(spokenNumber(999_600_000)).toBe("1 billion");
    expect(spokenNumber(9_960)).toBe("10 thousand");
  });

  it("never uses separators, symbols, K/M/B letters or exponent notation", () => {
    for (const value of [0.00000198, 0.04, 7, 1_234, 56_789, 1_234_567, 9_876_543_210, 4.2e15, 1e21]) {
      expect(spokenNumber(value)).toMatch(/^[0-9.]+( (thousand|million|billion|trillion))?$/);
    }
  });

  it("says so when a number is missing", () => {
    expect(spokenNumber(null)).toBe("an unknown number");
    expect(spokenNumber(Number.NaN)).toBe("an unknown number");
    expect(spokenUsd(null)).toBe("an unknown amount");
  });

  it("says dollars as a word", () => {
    expect(spokenUsd(129_700)).toBe("130 thousand dollars");
    expect(spokenUsd(1_312_345)).toBe("1.3 million dollars");
    expect(spokenUsd(84.82)).toBe("85 dollars");
    expect(spokenUsd(1)).toBe("1 dollar");
    expect(spokenUsd(0.0000198)).toBe("less than a dollar");
    expect(spokenUsd(0)).toBe("0 dollars");
  });

  it("reads back an amount the user gave without rounding it", () => {
    expect(spokenExact(500)).toBe("500");
    expect(spokenExact(1.5)).toBe("1.5");
    expect(spokenExact(0.25)).toBe("0.25");
    expect(spokenExact(1234)).toBe("1234");
    expect(spokenExact(1_000_000)).toBe("1 million");
    expect(spokenExact(2_500_000)).toBe("2.5 million");
    expect(spokenExact(1_234_567)).toBe("1234567");
  });
});

describe("speakable text", () => {
  it("drops emoji, symbols, links and markup", () => {
    expect(speakable("🟢 <b>Bonk</b> · Looks okay ✅")).toBe("b Bonk b Looks okay");
    expect(speakable("PEPE 🐸🚀 100x!!! https://t.me/scam")).toBe("PEPE 100x!!!");
    expect(speakable("  lots   of\n\nspace  ")).toBe("lots of space");
  });

  it("never lets a contract address through", () => {
    const mint = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
    expect(speakable(`Contract: ${mint}`)).toBe("Contract:");
  });

  it("names a token by its name when that is short and sayable, else by its ticker", () => {
    expect(voiceTokenName({ name: "Bonk", symbol: "BONK" })).toBe("Bonk");
    expect(voiceTokenName({ name: "Pepe on SOL", symbol: "PEPE" })).toBe("Pepe on SOL");
    expect(voiceTokenName({ name: "🐸🐸🐸", symbol: "PEPE" })).toBe("PEPE");
    expect(voiceTokenName({ name: "The Official Totally Real Pepe Token Of The People 100x", symbol: "PEPE" })).toBe("PEPE");
    expect(voiceTokenName({ name: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", symbol: null })).toBe("This token");
    expect(voiceTokenName({ name: null, symbol: null })).toBe("This token");
    expect(voiceTokenName({ name: "Tom & Jerry <script>", symbol: "TJ" })).toBe("Tom Jerry script");
  });
});

describe("voice verdict", () => {
  it("puts the verdict first", () => {
    expect(verdictFor()).toMatch(/^Solid Test Token looks low risk\. /);
    expect(verdictFor({ liquidityUsd: 60_000, holderCount: 700 })).toMatch(/^Solid Test Token looks medium risk\. /);
    expect(verdictFor({ liquidityUsd: 84.82 })).toMatch(/^Solid Test Token looks high risk\. /);
  });

  it("gives a clean token the numbers that matter, rounded and in words", () => {
    expect(verdictFor()).toBe(
      "Solid Test Token looks low risk. No major warning signs in the data I checked. " +
        "About 2.5 million dollars is available to trade, and about 42 thousand wallets hold it.",
    );
  });

  it("names the engine's top concerns for a risky token", () => {
    const text = verdictFor({ liquidityUsd: 84.82, holderCount: 43, top10HolderPct: 99.99 });
    expect(text).toContain("looks high risk.");
    expect(text).toMatch(/Main concerns: [a-z0-9 ]+, and [a-z0-9 ]+\./);
    expect(text).toContain("almost no money to sell into");
  });

  it("says it could not check enough when the verdict comes from missing data", () => {
    const text = verdictFor({ mintAuthority: "unknown", freezeAuthority: "unknown" });
    expect(text).toContain("looks medium risk. I couldn't check enough to be sure.");
  });

  it("for a shared name: says how many tokens use it and describes the most established one", () => {
    const text = verdictFor({ name: "Pepe on SOL", symbol: "PEPE", liquidityUsd: 60_000, holderCount: 700 }, "pepe", 14);
    expect(text).toMatch(/^14 Solana tokens are called pepe\. The most established one, Pepe on SOL, looks medium risk\. /);
  });

  it("does not claim a name is shared when the user gave an address", () => {
    expect(verdictFor({}, null, 0)).toMatch(/^Solid Test Token looks low risk\./);
  });

  const cases: Array<[string, Partial<TokenFacts>, string | null, number]> = [
    ["clean token", {}, "solid", 1],
    ["shared name", { name: "Pepe on SOL", symbol: "PEPE" }, "pepe", 27],
    ["everything wrong", { liquidityUsd: 12, holderCount: 9, top10HolderPct: 99.99, mintAuthority: "yes", freezeAuthority: "yes", coingeckoListed: false, marketCapRank: null }, "rug", 31],
    ["nothing known", { liquidityUsd: null, holderCount: null, top10HolderPct: null, mintAuthority: "unknown", freezeAuthority: "unknown", coingeckoListed: null, trades24h: null, oldestPoolCreatedAt: null }, "mystery", 1],
    ["emoji name", { name: "🚀🚀 MOON 🚀🚀 <b>100x</b> $$$", symbol: "MOON💎" }, "moon", 3],
    ["warning notice", { publicNotice: "The treasury was drained on 3 Dec 2026 — see https://example.com/post?id=1&x=<y>" }, "solid", 1],
    ["address input", {}, null, 0],
  ];

  it.each(cases)("%s: speakable, no emoji or address, within the word limit", (_name, overrides, query, count) => {
    const text = verdictFor(overrides, query, count);
    expectSpeakable(text);
    expect(wordCount(text)).toBeLessThanOrEqual(VOICE_WORD_LIMIT);
    expect(text).toMatch(/looks (low|medium|high) risk\./);
  });

  it("only speaks numbers that come from the token's facts", () => {
    const facts = healthyFacts({ liquidityUsd: 129_700, holderCount: 24_630 });
    const text = voiceVerdict({ assessed: { facts, report: assessRisk(facts) }, query: "solid", sameNameCount: 1 });
    expect(text.match(/\d[\d.]*/g)).toEqual(["130", "25"]);
  });
});

describe("other spoken lines", () => {
  it("not found repeats the cleaned-up name", () => {
    const text = voiceNotFound("zzz not a token 🚀");
    expect(text).toContain("I couldn't find a Solana token called zzz not a token.");
    expectSpeakable(text);
  });

  it("errors are plain and never technical", () => {
    const lines = [
      voiceError(new TokenNotFoundError("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263")),
      voiceError(new CoinGeckoError("401 invalid api key CG-secret", "auth", 401)),
      voiceError(new CoinGeckoError("429 too many requests", "rate_limit", 429)),
      voiceError(new CoinGeckoError("timed out", "timeout")),
      voiceError(new Error("ECONNRESET at socket.js:42")),
    ];
    for (const line of lines) {
      expectSpeakable(line);
      expect(line).not.toMatch(/401|429|CG-secret|ECONNRESET|socket/);
    }
    expect(lines[2]).toContain("try again in a minute");
  });
});

describe("trade read-back", () => {
  const base: VoiceTrade = { side: "buy", tokenSpoken: "bonk", tokenDisplay: "BONK", tokenQuery: "bonk", amount: 500, unit: "INR" };

  it("reads the order back and asks before sending anything", () => {
    expect(tradeReadback(base)).toBe("You want to buy 500 rupees of bonk. Should I send it to your phone for approval?");
  });

  it.each<[Partial<VoiceTrade>, string]>([
    [{ amount: 1, unit: "INR" }, "1 rupee of bonk"],
    [{ amount: 20, unit: "USD" }, "20 dollars of bonk"],
    [{ amount: 1, unit: "USD" }, "1 dollar of bonk"],
    [{ amount: 25, unit: "USDC" }, "25 U S D C of bonk"],
    [{ amount: 1.5, unit: "SOL" }, "1.5 SOL of bonk"],
    [{ amount: 1000, unit: "TOKEN" }, "1000 bonk"],
    [{ amount: 100, unit: "PERCENT" }, "all of your bonk"],
    [{ amount: 50, unit: "PERCENT" }, "half of your bonk"],
    [{ amount: 25, unit: "PERCENT" }, "25 percent of your bonk"],
  ])("%o -> %s", (overrides, expected) => {
    const text = spokenTradeAmount({ ...base, ...overrides });
    expect(text).toBe(expected);
    expectSpeakable(text);
  });
});

describe("token names Alexa heard but did not recognise", () => {
  it("joins spelled-out letters", () => {
    expect(tokenFromSpeech("b. o. n. k.")?.queries).toEqual(["bonk"]);
    expect(tokenFromSpeech("j t o")?.queries).toEqual(["jto"]);
  });

  it("drops filler words but keeps what was said", () => {
    expect(tokenFromSpeech("the giga coin")).toEqual({ queries: ["giga", "gigacoin"], spoken: "giga", display: "GIGA" });
    expect(tokenFromSpeech("moo deng")).toEqual({ queries: ["moo deng", "moodeng"], spoken: "moo deng", display: "moo deng" });
  });

  it("drops the word token or coin whether it comes after the name or before it", () => {
    expect(tokenFromSpeech("grass token")).toEqual({ queries: ["grass", "grasstoken"], spoken: "grass", display: "GRASS" });
    expect(tokenFromSpeech("pengu coin")?.spoken).toBe("pengu");
    expect(tokenFromSpeech("token grass")).toEqual({ queries: ["grass", "tokengrass"], spoken: "grass", display: "GRASS" });
    expect(tokenFromSpeech("the coin called bonk")).toEqual({ queries: ["bonk"], spoken: "bonk", display: "BONK" });
    // "coin base" may be one name: the stripped form goes first, the joined form is still tried.
    expect(tokenFromSpeech("coin base")?.queries).toEqual(["base", "coinbase"]);
    // A name that merely starts with those letters is left alone.
    expect(tokenFromSpeech("tokenfi")?.queries).toEqual(["tokenfi"]);
    expect(tokenFromSpeech("coinye")?.queries).toEqual(["coinye"]);
  });

  it("refuses empty or absurdly long input", () => {
    expect(tokenFromSpeech("   ")).toBeNull();
    expect(tokenFromSpeech("coin")).not.toBeNull();
    expect(tokenFromSpeech("the token")).not.toBeNull();
    expect(tokenFromSpeech("a".repeat(60))).toBeNull();
  });
});
