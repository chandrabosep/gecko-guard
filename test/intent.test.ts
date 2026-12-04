import { describe, expect, it } from "vitest";
import { parseIntent } from "../src/llm/intent.js";
import { parseIntentRegex, quickIntent } from "../src/llm/intentRegex.js";

const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

describe("regex intent fallback", () => {
  it.each([
    ["BONK", "BONK"],
    ["$wif", "wif"],
    ["is BONK safe?", "BONK"],
    ["what is pepe", "pepe"],
    ["tell me about $WIF", "WIF"],
    ["Is popcat a scam", "popcat"],
    ["check jup please", "jup"],
  ])("explain: %s", (text, token) => {
    expect(parseIntentRegex(text)).toMatchObject({ type: "explain", token, source: "regex" });
  });

  it("treats a pasted mint address as explain", () => {
    expect(parseIntentRegex(BONK_MINT)).toMatchObject({ type: "explain", token: BONK_MINT });
    expect(parseIntentRegex(`is this legit? ${BONK_MINT}`)).toMatchObject({ type: "explain", token: BONK_MINT });
  });

  it("treats 'should I buy X' as a question, not an order", () => {
    expect(parseIntentRegex("should I buy BONK?")).toMatchObject({ type: "explain", token: "BONK" });
    expect(parseIntentRegex("is it safe to buy wif")).toMatchObject({ type: "explain", token: "wif" });
  });

  it("parses buy orders with amount and currency", () => {
    expect(parseIntentRegex("buy 0.5 SOL of BONK")).toMatchObject({ type: "buy", token: "BONK", amount: 0.5, currency: "SOL" });
    expect(parseIntentRegex("buy $20 of wif")).toMatchObject({ type: "buy", token: "wif", amount: 20, currency: "USD" });
    expect(parseIntentRegex("buy 10 usdc worth of JUP")).toMatchObject({ type: "buy", token: "JUP", amount: 10, currency: "USDC" });
    expect(parseIntentRegex("buy 1000 bonk")).toMatchObject({ type: "buy", token: "bonk", amount: 1000, currency: "TOKEN" });
  });

  it("parses a buy with no amount without inventing one", () => {
    const intent = parseIntentRegex("buy BONK");
    expect(intent).toMatchObject({ type: "buy", token: "BONK" });
    expect(intent.amount).toBeUndefined();
    expect(intent.currency).toBeUndefined();
  });

  it("parses a buy by mint address", () => {
    expect(parseIntentRegex(`buy 1 SOL of ${BONK_MINT}`)).toMatchObject({ type: "buy", token: BONK_MINT, amount: 1, currency: "SOL" });
  });

  it("parses sell orders, including 'half' and 'all'", () => {
    expect(parseIntentRegex("sell half my WIF")).toMatchObject({ type: "sell", token: "WIF", amount: 50, currency: "PERCENT" });
    expect(parseIntentRegex("sell all my bonk")).toMatchObject({ type: "sell", token: "bonk", amount: 100, currency: "PERCENT" });
    expect(parseIntentRegex("sell 25% of my BONK")).toMatchObject({ type: "sell", token: "BONK", amount: 25, currency: "PERCENT" });
    expect(parseIntentRegex("dump WIF")).toMatchObject({ type: "sell", token: "WIF" });
  });

  it("reads swaps as a buy of the destination token, or a sale when swapping into SOL/USDC", () => {
    expect(parseIntentRegex("swap 1 sol to bonk")).toMatchObject({ type: "buy", token: "bonk", amount: 1, currency: "SOL" });
    expect(parseIntentRegex("swap my BONK to SOL")).toMatchObject({ type: "sell", token: "BONK" });
    expect(parseIntentRegex("swap 500 wif for usdc")).toMatchObject({ type: "sell", token: "wif", amount: 500, currency: "TOKEN" });
  });

  it("parses compare with two tokens", () => {
    expect(parseIntentRegex("compare BONK and WIF")).toMatchObject({ type: "compare", token: "BONK", otherToken: "WIF" });
    expect(parseIntentRegex("bonk vs wif")).toMatchObject({ type: "compare", token: "bonk", otherToken: "wif" });
  });

  it("recognises portfolio and help", () => {
    expect(parseIntentRegex("show my portfolio").type).toBe("portfolio");
    expect(parseIntentRegex("what do I own?").type).toBe("portfolio");
    expect(parseIntentRegex("help").type).toBe("help");
    expect(parseIntentRegex("hi").type).toBe("help");
    expect(parseIntentRegex("what can you do").type).toBe("help");
    expect(parseIntentRegex("who are you?").type).toBe("help");
  });

  it("returns unknown when there is nothing to work with", () => {
    expect(parseIntentRegex("").type).toBe("unknown");
    expect(parseIntentRegex("   ").type).toBe("unknown");
    expect(parseIntentRegex("is it safe?").type).toBe("unknown");
  });
});

describe("quickIntent", () => {
  it("answers single tickers and bare addresses without an LLM", () => {
    expect(quickIntent("BONK")).toMatchObject({ type: "explain", token: "BONK" });
    expect(quickIntent("$wif?")).toMatchObject({ type: "explain", token: "wif" });
    expect(quickIntent(BONK_MINT)).toMatchObject({ type: "explain", token: BONK_MINT });
    expect(quickIntent("help")).toMatchObject({ type: "help" });
  });

  it("defers sentences to the full parser", () => {
    expect(quickIntent("is BONK safe?")).toBeNull();
    expect(quickIntent("sell half my WIF")).toBeNull();
  });
});

describe("parseIntent without an Anthropic key", () => {
  it("uses the regex fallback and never calls an LLM", async () => {
    await expect(parseIntent("is BONK safe?", { llm: null })).resolves.toMatchObject({ type: "explain", token: "BONK", source: "regex" });
    await expect(parseIntent("sell half my WIF", { llm: null })).resolves.toMatchObject({ type: "sell", token: "WIF", amount: 50, currency: "PERCENT" });
  });
});
