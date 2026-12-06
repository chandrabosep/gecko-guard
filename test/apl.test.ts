import type { HandlerInput } from "ask-sdk-core";
import { describe, expect, it } from "vitest";
import { cardDirective, hasContent, portfolioCard, supportsApl, trendingCard, verdictCard, type CardData } from "../src/alexa/apl.js";
import { assessRisk } from "../src/risk/engine.js";
import { healthyFacts } from "./helpers/facts.js";

function handlerInput(supportedInterfaces: Record<string, unknown>): HandlerInput {
  return {
    requestEnvelope: { context: { System: { device: { supportedInterfaces } } } },
  } as unknown as HandlerInput;
}

describe("supportsApl", () => {
  it("is true only when the device lists the APL interface", () => {
    expect(supportsApl(handlerInput({ "Alexa.Presentation.APL": {} }))).toBe(true);
    expect(supportsApl(handlerInput({}))).toBe(false);
  });

  it("is false with no device context at all (e.g. a SessionEndedRequest)", () => {
    expect(supportsApl({ requestEnvelope: {} } as unknown as HandlerInput)).toBe(false);
  });

  it("is false when context.Viewport is present but the interface was not declared (the developer console's Hub profile does this, and Alexa rejects a directive sent anyway)", () => {
    const input = {
      requestEnvelope: { context: { System: { device: { supportedInterfaces: {} } }, Viewport: { shape: "RECTANGLE" } } },
    } as unknown as HandlerInput;
    expect(supportsApl(input)).toBe(false);
  });
});

describe("hasContent", () => {
  it("is false for a card with no rows, true otherwise", () => {
    const empty: CardData = { title: "x", rows: [] };
    const filled: CardData = { title: "x", rows: [{ label: "a", value: "b" }] };
    expect(hasContent(empty)).toBe(false);
    expect(hasContent(filled)).toBe(true);
  });
});

describe("verdictCard", () => {
  it("shows the token name, a badge color for the verdict, and its key numbers", () => {
    const facts = healthyFacts();
    const card = verdictCard({ facts, report: assessRisk(facts) }, 1);
    expect(card.title).toBe("Solid Test Token (SOLID)");
    expect(card.badgeColor).toMatch(/^#[0-9a-f]{6}$/i);
    expect(card.rows.some((r) => r.label === "Price")).toBe(true);
    expect(card.rows.some((r) => r.label === "Liquidity")).toBe(true);
  });

  it("notes how many tokens share the name when there is more than one", () => {
    const facts = healthyFacts();
    const card = verdictCard({ facts, report: assessRisk(facts) }, 3);
    expect(card.subtitle).toContain("3 tokens");
  });

  it("skips a numeric row when the fact is unknown", () => {
    const facts = healthyFacts({ liquidityUsd: null });
    const card = verdictCard({ facts, report: assessRisk(facts) }, 1);
    expect(card.rows.some((r) => r.label === "Liquidity")).toBe(false);
  });
});

describe("portfolioCard", () => {
  it("summarizes the total and lists each holding's value", () => {
    const card = portfolioCard({
      totalUsd: 1_250,
      count: 2,
      top: [
        { name: "BONK", valueUsd: 900 },
        { name: "WIF", valueUsd: 350 },
      ],
    });
    expect(card.title).toBe("Your wallet");
    expect(card.subtitle).toContain("2 holdings");
    expect(card.rows).toEqual([
      { label: "BONK", value: "$900" },
      { label: "WIF", value: "$350" },
    ]);
  });

  it("says 'unknown' for a holding with no price", () => {
    const card = portfolioCard({ totalUsd: null, count: 1, top: [{ name: "MYSTERY", valueUsd: null }] });
    expect(card.rows[0]?.value).toBe("unknown");
  });
});

describe("trendingCard", () => {
  it("lists each token with its rank, price and 24h change", () => {
    const card = trendingCard([
      { rank: 1, token: "BONK", contract_address: "mint1", price: "$0.000012", change_24h: "+5%", volume_24h: "$1M", trades_24h: "900", pool_size: "$500K", pool_age: "2 years", listed_on_coingecko: "yes" },
    ]);
    expect(card.title).toBe("Trending on Solana");
    expect(card.rows).toEqual([{ label: "1. BONK", value: "$0.000012  +5%" }]);
  });

  it("produces an empty-rows card for an empty list, so callers can skip it with hasContent", () => {
    const card = trendingCard([]);
    expect(hasContent(card)).toBe(false);
  });
});

describe("cardDirective", () => {
  it("wraps the card data in an Alexa.Presentation.APL.RenderDocument directive", () => {
    const directive = cardDirective({ title: "Hi", rows: [] }) as { type: string; datasources?: { payload?: CardData } };
    expect(directive.type).toBe("Alexa.Presentation.APL.RenderDocument");
    expect(directive.datasources?.payload?.title).toBe("Hi");
  });
});
