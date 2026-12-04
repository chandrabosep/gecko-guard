import { describe, expect, it } from "vitest";
import { advicePhrases, checkAnswer, correctionNote, numberClaims, sourceNumbers, unsupportedNumbers, unsupportedVerdicts } from "../src/agent/guard.js";

/** A tool result shaped like check_token's: numbers already formatted the way the cards show them. */
const TOOL_RESULT = JSON.stringify({
  token: "Pepe on SOL (PEPE)",
  verdict: "yellow",
  verdict_label: "🟡 Be careful",
  risk_score: "35 out of 100, higher is riskier",
  cautions: ["The 10 biggest wallets hold 40.7% of all tokens."],
  facts: {
    price: "$0.00001198",
    change_24h: "-6.2%",
    liquidity: "$129.7K",
    volume_24h: "$1.31M",
    holders: "24,630",
    top10_wallets_share: "40.7%",
    age: "at least 2 years",
    coingecko_market_cap_rank: "#3,547",
  },
  as_of: "2026-12-04T16:00:00.000Z",
});

const unsupported = (answer: string, user = "is pepe safe") => unsupportedNumbers(answer, [TOOL_RESULT, user]);

describe("reading numbers out of an answer", () => {
  it("applies K/M/B and scale words, and reads grouped digits", () => {
    const values = (text: string) => numberClaims(text).map((c) => c.value);
    expect(values("$129.7K in liquidity and $1.31M traded")).toEqual([129_700, 1_310_000]);
    expect(values("about 130 thousand dollars, 1.3 million, 2 billion")).toEqual([130_000, 1_300_000, 2_000_000_000]);
    expect(values("24,630 holders, down 6.2%, 12 percent")).toEqual([24_630, 6.2, 12]);
    expect(values("price is $0.00001198")).toEqual([0.00001198]);
  });

  it("ignores digits inside names, addresses and time windows", () => {
    expect(numberClaims("AI16Z and USD1 moved in the last 24h and 7d")).toEqual([]);
    expect(numberClaims("contract 6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN")).toEqual([]);
    expect(numberClaims("Web3 wallets, v1.2")).toEqual([]);
  });

  it("does not read list markers as data", () => {
    expect(numberClaims("1. Check the address\n2. Check liquidity\n11) Stay calm").map((c) => c.raw)).toEqual([]);
  });

  it("reads '5m' as five minutes unless a currency sign makes it five million", () => {
    expect(numberClaims("over the last 5m")).toEqual([]);
    expect(numberClaims("worth $5m").map((c) => c.value)).toEqual([5_000_000]);
    expect(numberClaims("worth 5M").map((c) => c.value)).toEqual([5_000_000]);
  });
});

describe("reading numbers out of tool results", () => {
  it("collects every figure, with and without its scale, including raw JSON numbers", () => {
    const { values, dateParts } = sourceNumbers([TOOL_RESULT, '{"close":0.21987987476265364,"volume":1464917.6556904998,"tiny":1.198e-7}']);
    for (const expected of [129_700, 1_310_000, 24_630, 40.7, 6.2, 0.00001198, 3_547, 35, 0.21987987476265364, 1464917.6556904998]) {
      expect(values, String(expected)).toContain(expected);
    }
    expect(values.some((n) => Math.abs(n - 1.198e-7) < 1e-15)).toBe(true);
    // The timestamp's parts are kept apart, so "2026-12-04" cannot vouch for "12%" or "$4".
    expect(dateParts.sort((a, b) => a - b)).toEqual([4, 12, 2026]);
    expect(values).not.toContain(2026);
  });
});

describe("number guard", () => {
  it("passes figures copied exactly from the tool result", () => {
    expect(unsupported("PEPE has $129.7K of liquidity, 24,630 holders and its top 10 wallets hold 40.7%.")).toEqual([]);
    expect(unsupported("The price is $0.00001198, down 6.2% in 24 hours. Risk score 35 out of 100.")).toEqual([]);
  });

  it("allows other formats of the same figure", () => {
    expect(unsupported("Liquidity is $129,700 and volume is 1.31 million dollars.")).toEqual([]);
    expect(unsupported("It is ranked 3547 on CoinGecko.")).toEqual([]);
  });

  it("allows rounding to the precision the answer was written with", () => {
    expect(unsupported("About $130K is available to trade.")).toEqual([]);
    expect(unsupported("Roughly 25,000 wallets hold it, and the top 10 own about 41%.")).toEqual([]);
    expect(unsupported("About 130 thousand dollars of liquidity and 1.3 million dollars of volume.")).toEqual([]);
    expect(unsupported("The price is about $0.000012.")).toEqual([]);
    expect(unsupported("It is down around 6%.")).toEqual([]);
  });

  it("flags figures that are not in the tool results", () => {
    expect(unsupported("Liquidity is $250K.")).toEqual(["$250K"]);
    expect(unsupported("It has 50,000 holders and is up 12%.")).toEqual(["50,000", "12%"]);
    expect(unsupported("The price could reach $1 soon.")).toEqual(["$1"]);
    expect(unsupported("Its market cap is $4.2 billion.")).toEqual(["$4.2 billion"]);
  });

  it("reads cents as dollars, the way a sub-dollar price is spoken", () => {
    const history = JSON.stringify({ start_price: "$0.248", end_price: "$0.222" });
    expect(numberClaims("about 22 cents").map((c) => c.value)).toEqual([0.22]);
    expect(unsupportedNumbers("Jupiter fell from about 25 cents to 22 cents.", [history])).toEqual([]);
    expect(unsupportedNumbers("Jupiter is at 40 cents.", [history])).toEqual(["40 cents"]);
  });

  it("does not let rounding stretch to a different number", () => {
    // 129.7K is not "about $140K", and 24,630 is not "about 30,000".
    expect(unsupported("About $140K is available.")).toEqual(["$140K"]);
    expect(unsupported("About 30,000 wallets hold it.")).toEqual(["30,000"]);
    expect(unsupported("Down 7.5%.")).toEqual(["7.5%"]);
  });

  it("flags calculated figures the tools never returned", () => {
    expect(unsupported("That is 10.1x its liquidity, or $259.4K for two of them.")).toEqual(["10.1x", "$259.4K"]);
  });

  it("treats dates as dates: a day or year from a tool result may be named, but lends nothing to a price or a percentage", () => {
    const history = JSON.stringify({ best_day: "2026-12-01: +3.5%", worst_day: "2026-11-15: -8.9%", from: "2026-11-05", to: "2026-12-04" });
    expect(unsupportedNumbers("Its best day was December 1 (up 3.5%) and its worst was November 15, down 8.9%.", [history])).toEqual([]);
    expect(unsupportedNumbers("Between 2026-11-05 and 2026-12-04 it fell.", [history])).toEqual([]);
    expect(unsupportedNumbers("It rose 15% and now costs $12.", [history])).toEqual(["15%", "$12"]);
  });

  it("accepts numbers the user gave in their own message", () => {
    expect(unsupported("With $500 you would be a tiny part of the trading.", "should i put $500 into pepe")).toEqual([]);
    expect(unsupported("With $500 you would be a tiny part of the trading.", "should i buy pepe")).toEqual(["$500"]);
  });

  it("lets everyday numbers through: small counts, 24 hours, a 12-word phrase, 100%", () => {
    expect(unsupportedNumbers("Here are 3 things to check. A seed phrase is 12 or 24 words. Nothing is 100% safe. Watch it for 24 hours.", [])).toEqual([]);
  });

  it("with no tool results, any price or statistic is unsupported", () => {
    expect(unsupportedNumbers("BONK trades at $0.00002 with 900,000 holders.", ["what is bonk"])).toEqual(["$0.00002", "900,000"]);
  });

  it("reports each offending number once", () => {
    expect(unsupported("$250K here, $250K there.")).toEqual(["$250K"]);
  });
});

describe("verdict guard", () => {
  it("accepts a verdict emoji only when the engine reported that verdict this turn", () => {
    expect(unsupportedVerdicts("🟡 PEPE: be careful.", new Set(["yellow"]))).toEqual([]);
    expect(unsupportedVerdicts("🟢 PEPE looks okay.", new Set(["yellow"]))).toEqual(["🟢"]);
    expect(unsupportedVerdicts("🔴 High risk.", new Set())).toEqual(["🔴"]);
    expect(unsupportedVerdicts("No emoji here.", new Set())).toEqual([]);
  });
});

describe("advice guard", () => {
  it.each([
    "You should buy it before it runs.",
    "I recommend buying a small amount.",
    "This is guaranteed to recover.",
    "BONK is safe.",
    "It looks completely safe to me.",
    "Honestly it's a good investment.",
    "Buy now while it is cheap.",
    "It will definitely go up.",
  ])("flags: %s", (text) => {
    expect(advicePhrases(text).length).toBeGreaterThan(0);
  });

  it.each([
    "I can't tell you whether to buy it. That decision is yours.",
    "Nothing in crypto is guaranteed, and this is not financial advice.",
    "A green rating does not mean a token is safe.",
    "No token is safe from losing value.",
    "I can't say whether BONK is safe.",
    "To place an order, send: buy 1 SOL of BONK.",
    "It is safe to say that many people trade it.",
    "Should you buy it? I can't make that call for you.",
  ])("allows: %s", (text) => {
    expect(advicePhrases(text)).toEqual([]);
  });
});

describe("checkAnswer", () => {
  const input = { toolResults: [TOOL_RESULT], userText: "is pepe safe", verdicts: new Set(["yellow"] as const) };

  it("passes a clean answer", () => {
    const check = checkAnswer({ ...input, answer: "🟡 Be careful. PEPE has about $130K to trade and its 10 biggest wallets hold 40.7%. This is not financial advice." });
    expect(check).toEqual({ ok: true, numbers: [], verdicts: [], advice: [] });
  });

  it("collects every kind of problem, and the correction note names each one", () => {
    const check = checkAnswer({ ...input, answer: "🟢 PEPE is safe, with $900K of liquidity. You should buy some." });
    expect(check.ok).toBe(false);
    expect(check.numbers).toEqual(["$900K"]);
    expect(check.verdicts).toEqual(["🟢"]);
    expect(check.advice.length).toBeGreaterThanOrEqual(2);
    const note = correctionNote(check);
    expect(note).toContain("$900K");
    expect(note).toContain("🟢");
    expect(note).toContain("advice or a promise");
    expect(note).toContain("Do not mention this check");
  });
});
