import type { InlineKeyboard } from "grammy";
import { describe, expect, it } from "vitest";
import { byteLength, CALLBACK_DATA_MAX_BYTES, callbackData, parseCallbackData } from "../src/bot/callbacks.js";
import {
  alternativesMessage,
  ATTRIBUTION_HTML,
  chunkBlocks,
  comingSoonMessage,
  DATA_FOOTER,
  detailsMessages,
  errorMessage,
  esc,
  notFoundMessage,
  RATING_NOTE,
  startMessage,
  verdictCard,
} from "../src/bot/messages.js";
import { CoinGeckoError } from "../src/coingecko/client.js";
import { TokenNotFoundError } from "../src/coingecko/tokenFacts.js";
import { templateExplanation } from "../src/llm/explain.js";
import { rankScore, type Candidate } from "../src/resolve/rank.js";
import { assessRisk } from "../src/risk/engine.js";
import { tokenLabel, type TokenCheck } from "../src/service.js";
import type { TokenFacts } from "../src/types.js";
import { healthyFacts } from "./helpers/facts.js";

const LONGEST_MINT = "So11111111111111111111111111111111111111112"; // 43 chars
const MAX_LEN_MINT = "1".repeat(44);

function checkOf(facts: TokenFacts): TokenCheck {
  const report = assessRisk(facts);
  return { facts, report, explanation: { text: templateExplanation({ tokenLabel: tokenLabel(facts), report }), source: "template" } };
}

function candidateOf(facts: TokenFacts): Candidate {
  return { facts, match: "symbol", enriched: true, rankScore: rankScore(facts), risk: assessRisk(facts) };
}

function buttons(keyboard: InlineKeyboard | undefined) {
  return (keyboard?.inline_keyboard ?? []).flat();
}

function callbackDataOf(keyboard: InlineKeyboard | undefined): string[] {
  return buttons(keyboard).flatMap((b) => ("callback_data" in b && typeof b.callback_data === "string" ? [b.callback_data] : []));
}

describe("callback data stays within Telegram's 64-byte limit", () => {
  it("fits the longest possible Solana address under every prefix", () => {
    for (const make of [callbackData.check, callbackData.more, callbackData.buy]) {
      const data = make(MAX_LEN_MINT);
      expect(data).not.toBeNull();
      expect(byteLength(data!)).toBeLessThanOrEqual(CALLBACK_DATA_MAX_BYTES);
    }
  });

  it("returns null instead of an oversized payload (bytes, not characters)", () => {
    expect(callbackData.alternatives("pepe")).toBe("alt:pepe");
    expect(callbackData.alternatives("x".repeat(60))).not.toBeNull();
    expect(callbackData.alternatives("x".repeat(61))).toBeNull();
    // 20 four-byte emoji = 80 bytes but only 40 UTF-16 units.
    expect(callbackData.query("🦎".repeat(20))).toBeNull();
    expect(callbackData.query("")).toBeNull();
  });

  it("round-trips prefix and payload", () => {
    expect(parseCallbackData(callbackData.check(LONGEST_MINT)!)).toEqual({ prefix: "chk", payload: LONGEST_MINT });
    expect(parseCallbackData("alt:a:b")).toEqual({ prefix: "alt", payload: "a:b" });
    expect(parseCallbackData("nonsense")).toBeNull();
  });
});

describe("verdict card", () => {
  const facts = healthyFacts();
  const card = verdictCard(checkOf(facts), { query: "solid", alternativesCount: 3, otherChainCount: 2, notes: [] });

  it("shows verdict, key numbers and the contract address in monospace", () => {
    expect(card.text).toContain("🟢 <b>Solid Test Token (SOLID)</b>");
    expect(card.text).toContain("💵 Price: $1.25 (-2.1% in 24h)");
    expect(card.text).toContain("Liquidity (money available to trade): $2.5M");
    expect(card.text).toContain("👥 Holders: 42,000");
    expect(card.text).toContain("Top 10 wallets hold: 28.5%");
    expect(card.text).toContain("Age: at least 2 years");
    expect(card.text).toContain("Creator can make new tokens: No");
    expect(card.text).toContain("Creator can freeze your tokens: No");
    expect(card.text).toContain(`<code>${facts.mint}</code>`);
  });

  it("ends with the Coingecko attribution link and the own-rating note", () => {
    expect(card.text.endsWith(DATA_FOOTER)).toBe(true);
    expect(ATTRIBUTION_HTML).toBe('Data: Powered by <a href="https://www.coingecko.com/en/api/">Coingecko API</a>');
    expect(RATING_NOTE).toBe("Risk rating is Gecko Guard's own analysis, not financial advice.");
  });

  it("has Explain more, Show other tokens, and Buy buttons with valid callback data", () => {
    const labels = buttons(card.keyboard).map((b) => b.text);
    expect(labels).toEqual(["Explain more", "Show other tokens with this name", "Buy (coming soon)"]);
    const data = callbackDataOf(card.keyboard);
    expect(data).toEqual([`more:${facts.mint}`, "alt:solid", `buy:${facts.mint}`]);
    for (const d of data) expect(byteLength(d)).toBeLessThanOrEqual(CALLBACK_DATA_MAX_BYTES);
  });

  it("warns about look-alikes and other chains when the user typed a name", () => {
    expect(card.text).toContain('3 other Solana tokens also use the name "solid"');
    expect(card.text).toContain("2 coins with this ticker on other blockchains");
  });

  it("omits the alternatives button when there are none or the user sent an address", () => {
    const byAddress = verdictCard(checkOf(facts), { query: null, alternativesCount: 0, otherChainCount: 0, notes: [] });
    expect(buttons(byAddress.keyboard).map((b) => b.text)).toEqual(["Explain more", "Buy (coming soon)"]);
    expect(byAddress.text).not.toContain("other Solana token");
  });

  it("prints 'unknown' for missing values instead of a number", () => {
    const sparse = healthyFacts({
      priceUsd: null,
      liquidityUsd: null,
      holderCount: null,
      top10HolderPct: null,
      top10Source: null,
      oldestPoolCreatedAt: null,
      mintAuthority: "unknown",
      freezeAuthority: "unknown",
      coingeckoListed: null,
    });
    const text = verdictCard(checkOf(sparse), { query: null, alternativesCount: 0, otherChainCount: 0, notes: [] }).text;
    expect(text).toContain("💵 Price: unknown");
    expect(text).toContain("Liquidity (money available to trade): unknown");
    expect(text).toContain("👥 Holders: unknown");
    expect(text).toContain("Top 10 wallets hold: unknown");
    expect(text).toContain("🕒 Age: unknown");
    expect(text).toContain("Creator can make new tokens: Unknown");
    expect(text).toContain("Listed on Coingecko: unknown");
    expect(text).toContain("🟡");
  });

  it("escapes HTML in token names", () => {
    const text = verdictCard(checkOf(healthyFacts({ name: "<b>Evil</b> & Co", symbol: "EVIL" })), {
      query: null,
      alternativesCount: 0,
      otherChainCount: 0,
      notes: [],
    }).text;
    expect(text).toContain("&lt;b&gt;Evil&lt;/b&gt; &amp; Co (EVIL)");
    expect(esc("<a>&")).toBe("&lt;a&gt;&amp;");
  });

  it("stays under Telegram's message limit", () => {
    expect(card.text.length).toBeLessThan(4096);
  });
});

describe("alternatives list", () => {
  const real = candidateOf(healthyFacts());
  const fake = candidateOf(
    healthyFacts({ mint: MAX_LEN_MINT, name: "Solid", coingeckoListed: false, coingeckoCoinId: null, marketCapRank: null, liquidityUsd: 84.82, holderCount: 43, top10HolderPct: 99.9997 }),
  );
  const message = alternativesMessage("solid", [real, fake], 0);

  it("lists each candidate with listing status, liquidity, flags and full address", () => {
    expect(message.text).toContain("1. Solid Test Token (SOLID)</b> · ✅ listed on Coingecko");
    expect(message.text).toContain("2. Solid</b> · not listed on Coingecko");
    expect(message.text).toContain("💧 $84.82 to trade · 👥 43 holders");
    expect(message.text).toContain("🚩 almost no money to sell into; 10 wallets hold almost everything");
    expect(message.text).toContain(`<code>${MAX_LEN_MINT}</code>`);
    expect(message.text.endsWith(DATA_FOOTER)).toBe(true);
  });

  it("has one check button per candidate within the byte limit", () => {
    const data = callbackDataOf(message.keyboard);
    expect(data).toEqual([`chk:${real.facts.mint}`, `chk:${MAX_LEN_MINT}`]);
    for (const d of data) expect(byteLength(d)).toBeLessThanOrEqual(CALLBACK_DATA_MAX_BYTES);
  });
});

describe("explain more", () => {
  it("lists every reason with its data field and keeps the footer", () => {
    const check = checkOf(healthyFacts({ mintAuthority: "unknown", publicNotice: "A notice." }));
    const chunks = detailsMessages(check);
    const all = chunks.join("\n\n");
    for (const r of check.report.reasons) expect(all).toContain(`[${esc(r.field)}]`);
    expect(all).toContain("❓ Could not check");
    expect(all).toContain("risk score");
    expect(chunks.at(-1)!.endsWith(DATA_FOOTER)).toBe(true);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4096);
  });

  it("splits long content into chunks under the limit without losing blocks", () => {
    const blocks = Array.from({ length: 30 }, (_, i) => `block ${i} ${"x".repeat(300)}`);
    const chunks = chunkBlocks(blocks, 1000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(1000);
    expect(chunks.join("\n\n")).toBe(blocks.join("\n\n"));
  });
});

describe("other messages", () => {
  it("/start is friendly and gives examples", () => {
    const text = startMessage("Ada").text;
    expect(text).toContain("Hi Ada!");
    expect(text).toContain("BONK");
    expect(text).toContain("/check PEPE");
  });

  it("buy / sell / portfolio say they arrive in the next phase and that nothing was traded", () => {
    const buy = comingSoonMessage({ type: "buy", token: "BONK", amount: 1, currency: "SOL", source: "regex" });
    expect(buy.text).toContain("Buying arrives in the next phase");
    expect(buy.text).toContain("Nothing was bought or sold");
    expect(callbackDataOf(buy.keyboard)).toEqual(["q:bonk"]);
    expect(comingSoonMessage({ type: "sell", source: "regex" }).text).toContain("Selling arrives in the next phase");
    expect(comingSoonMessage({ type: "portfolio", source: "regex" }).text).toContain("portfolio arrives in the next phase");
  });

  it("not-found mentions other chains only when Coingecko lists some", () => {
    expect(notFoundMessage("pepe", 9).text).toContain("9 coins with that ticker on other blockchains");
    expect(notFoundMessage("zzzz", 0).text).not.toContain("other blockchains");
  });

  it("error messages are honest and non-technical", () => {
    expect(errorMessage(new TokenNotFoundError("abc"))).toContain("couldn't find any trading data");
    expect(errorMessage(new CoinGeckoError("x", "rate_limit", 429))).toContain("try again in a minute");
    expect(errorMessage(new CoinGeckoError("x", "auth", 401))).toContain("setup problem on my side");
    expect(errorMessage(new Error("boom"))).toContain("Something went wrong");
    expect(errorMessage(new Error("boom"))).not.toContain("boom");
  });
});
