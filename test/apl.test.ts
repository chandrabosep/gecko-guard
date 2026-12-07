import type { HandlerInput } from "ask-sdk-core";
import { describe, expect, it } from "vitest";
import { answerCard, cardDirective, displayCard, hasContent, pairCard, textCard, portfolioCard, supportsApl, THEME, trendingCard, verdictCard, welcomeCard } from "../src/alexa/apl.js";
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
  it("is false for a card with neither rows nor numbers, true otherwise", () => {
    expect(hasContent({ title: "x", rows: [] })).toBe(false);
    expect(hasContent({ title: "x", rows: [{ label: "a", value: "b" }] })).toBe(true);
    expect(hasContent({ title: "x", stats: [{ label: "PRICE", value: "$1" }], rows: [] })).toBe(true);
    expect(hasContent({ title: "x", rows: [], pair: { command: "/link", digits: ["1"], note: "" } })).toBe(true);
  });
});

describe("verdictCard", () => {
  it("shows the token name, a verdict badge, its key numbers, and the reasons as rows", () => {
    const facts = healthyFacts();
    const report = assessRisk(facts);
    const card = verdictCard({ facts, report }, 1);
    expect(card.title).toBe("Solid Test Token (SOLID)");
    expect(card.badge?.text).toBe("Looks okay");
    expect(card.badge?.color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(card.badge?.background).toMatch(/^#[0-9a-f]{8}$/i);
    expect(card.stats?.map((s) => s.label)).toEqual(["PRICE", "LIQUIDITY", "24H VOLUME"]);
    expect(card.rows).toHaveLength(Math.min(3, report.reasons.length));
    expect(card.rows.every((r) => r.tag !== undefined)).toBe(true);
  });

  it("notes how many tokens share the name when there is more than one", () => {
    const facts = healthyFacts();
    const card = verdictCard({ facts, report: assessRisk(facts) }, 3);
    expect(card.subtitle).toContain("3 tokens");
  });

  it("skips a number when the fact is unknown", () => {
    const facts = healthyFacts({ liquidityUsd: null });
    const card = verdictCard({ facts, report: assessRisk(facts) }, 1);
    expect(card.stats?.some((s) => s.label === "LIQUIDITY")).toBe(false);
  });

  it("colours the 24h change beside the price: green up, red down", () => {
    const up = verdictCard({ facts: healthyFacts({ priceChange24hPct: 4.2 }), report: assessRisk(healthyFacts()) }, 1).stats?.[0];
    const down = verdictCard({ facts: healthyFacts({ priceChange24hPct: -4.2 }), report: assessRisk(healthyFacts()) }, 1).stats?.[0];
    expect(up).toMatchObject({ delta: "+4.2%", deltaColor: THEME.green });
    expect(down).toMatchObject({ delta: "-4.2%", deltaColor: THEME.red });
  });

  it("uses the token's picture only when it is an https URL, and always gives a letter to fall back on", () => {
    const report = assessRisk(healthyFacts());
    const withImage = verdictCard({ facts: healthyFacts({ imageUrl: "https://coin-images.coingecko.com/coins/images/1/large/x.png" }), report }, 1);
    expect(withImage.icon).toBe("https://coin-images.coingecko.com/coins/images/1/large/x.png");
    // Coingecko answers "missing.png" for a token with no image.
    const missing = verdictCard({ facts: healthyFacts({ imageUrl: "missing.png" }), report }, 1);
    expect(missing.icon).toBeUndefined();
    expect(missing.initial).toBe("S");
  });
});

describe("portfolioCard", () => {
  it("shows the total and the count as numbers, and each holding's value as a row", () => {
    const card = portfolioCard({
      totalUsd: 1_250,
      count: 2,
      top: [
        { name: "BONK", valueUsd: 900, imageUrl: "https://coin-images.coingecko.com/bonk.png" },
        { name: "WIF", valueUsd: 350 },
      ],
    });
    expect(card.title).toBe("Your wallet");
    expect(card.stats).toEqual([
      { label: "TOTAL VALUE", value: "$1.3K" },
      { label: "HOLDINGS", value: "2" },
    ]);
    expect(card.rows).toEqual([
      { label: "BONK", value: "$900", icon: "https://coin-images.coingecko.com/bonk.png", initial: "B" },
      { label: "WIF", value: "$350", initial: "W" },
    ]);
  });

  it("says 'unknown' for a holding with no price, and leaves the total out when nothing could be valued", () => {
    const card = portfolioCard({ totalUsd: null, count: 1, top: [{ name: "MYSTERY", valueUsd: null }] });
    expect(card.rows[0]?.value).toBe("unknown");
    expect(card.stats).toEqual([{ label: "HOLDINGS", value: "1" }]);
  });
});

describe("trendingCard", () => {
  const row = (rank: number, token: string, mint: string, change: string) => ({ rank, token, contract_address: mint, price: "$0.000012", change_24h: change, volume_24h: "$1M", trades_24h: "900", pool_size: "$500K", pool_age: "2 years", listed_on_coingecko: "yes" });

  it("lists each token with its rank, price, and a 24h change coloured by direction", () => {
    const card = trendingCard([row(1, "BONK", "mint1", "+5%"), row(2, "WIF", "mint2", "-3%"), row(3, "NEW", "mint3", "unknown")]);
    expect(card.title).toBe("Trending on Solana");
    expect(card.rows.map((r) => [r.lead, r.label, r.value, r.tag?.text, r.tag?.color])).toEqual([
      ["1", "BONK", "$0.000012", "+5%", THEME.green],
      ["2", "WIF", "$0.000012", "-3%", THEME.red],
      ["3", "NEW", "$0.000012", "unknown", THEME.neutral],
    ]);
  });

  it("takes each token's picture from the caller, by mint", () => {
    const card = trendingCard([row(1, "BONK", "mint1", "+5%"), row(2, "WIF", "mint2", "-3%")], (mint) => (mint === "mint1" ? "https://assets.geckoterminal.com/abc" : null));
    expect(card.rows[0]?.icon).toBe("https://assets.geckoterminal.com/abc");
    expect(card.rows[1]?.icon).toBeUndefined();
    expect(card.rows[1]?.initial).toBe("W");
  });

  it("produces an empty-rows card for an empty list, so callers can skip it with hasContent", () => {
    const card = trendingCard([]);
    expect(hasContent(card)).toBe(false);
  });
});

describe("welcomeCard", () => {
  const examples = [
    { say: "is Bonk safe", kind: "SAFETY" },
    { say: "what's trending on Solana", kind: "MARKET" },
    { say: "compare Bonk and Jupiter", kind: "COMPARE" },
    { say: "tell me about Popcat", kind: "SAFETY" },
    { say: "a fifth that does not fit", kind: "LEARN" },
  ];

  it("shows the things to say it is given, as sentences, and suggests linking Telegram only until the account is linked", () => {
    const unlinked = welcomeCard({ linked: false, examples: examples.slice(0, 3) });
    const linked = welcomeCard({ linked: true, examples });
    expect(unlinked.rows.map((r) => r.label)).toEqual(["“Is Bonk safe?”", "“What's trending on Solana?”", "“Compare Bonk and Jupiter”", "“Link my Telegram”"]);
    expect(unlinked.rows.map((r) => r.tag?.text)).toEqual(["SAFETY", "MARKET", "COMPARE", "PHONE"]);
    expect(linked.rows.map((r) => r.label)).toEqual(["“Is Bonk safe?”", "“What's trending on Solana?”", "“Compare Bonk and Jupiter”", "“Tell me about Popcat”"]);
    expect(hasContent(linked)).toBe(true);
  });

  it("names no token when it has no example from the API", () => {
    for (const linked of [true, false]) {
      const card = welcomeCard({ linked });
      expect(card.rows.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(card)).not.toMatch(/bonk|safe\?/i);
    }
  });

  it("shows this server's own pictures when it knows its public address, and a letter otherwise", () => {
    const withPictures = welcomeCard({ linked: true, assetBaseUrl: "https://gecko-guard.example/" });
    expect(withPictures.icon).toBe("https://gecko-guard.example/assets/alexa/gecko.png");
    expect(withPictures.art).toBe("https://gecko-guard.example/assets/alexa/hero.jpg");

    const without = welcomeCard({ linked: true });
    expect(without.icon).toBeUndefined();
    expect(without.art).toBeUndefined();
    expect(without.initial).toBe("G");
  });
});

describe("pairCard", () => {
  it("credits the data with one of Coingecko's approved attribution lines", () => {
    const directive = cardDirective(pairCard({ code: "481516", expires: "in 10 minutes" }));
    expect(JSON.stringify(directive)).toContain("Data provided by Coingecko");
  });

  it("shows the command, the code one digit per tile, and how long it lasts", () => {
    const card = pairCard({ code: "481516", botUsername: "gecko_guard_bot", expires: "in 10 minutes", assetBaseUrl: "https://gecko-guard.example/" });
    expect(card.title).toBe("Link your Telegram");
    expect(card.subtitle).toBe("Send this message to @gecko_guard_bot");
    expect(card.icon).toBe("https://gecko-guard.example/assets/alexa/gecko.png");
    expect(card.pair?.command).toBe("/link");
    expect(card.pair?.digits).toEqual(["4", "8", "1", "5", "1", "6"]);
    expect(card.pair?.note).toBe("Works once. Expires in 10 minutes.");
    expect(hasContent(card)).toBe(true);
  });

  it("puts the QR code into the document itself, as a vector graphic", () => {
    const card = pairCard({ code: "481516", botUsername: "gecko_guard_bot", expires: "in 10 minutes" });
    const size = card.pair?.qr?.size ?? 0;
    expect(size).toBeGreaterThan(20);
    const directive = cardDirective(card) as unknown as { document: { graphics?: Record<string, { type: string; width: number; height: number; items: Array<{ pathData: string }> }> } };
    const graphic = directive.document.graphics?.["pairQr"];
    expect(graphic).toMatchObject({ type: "AVG", width: size, height: size });
    expect(graphic?.items[0]?.pathData).toBe(card.pair?.qr?.path);
    expect(JSON.stringify(directive.document)).toContain('"source":"pairQr"');
  });

  it("has no QR code when the bot's username is unknown, and other cards carry no graphic", () => {
    const card = pairCard({ code: "481516", expires: "in about 3 minutes" });
    expect(card.subtitle).toBe("Send this message to the Gecko Guard bot");
    expect(card.pair?.qr).toBeUndefined();
    expect((cardDirective(card) as unknown as { document: { graphics?: unknown } }).document.graphics).toBeUndefined();
    expect((cardDirective({ title: "Hi", rows: [] }) as unknown as { document: { graphics?: unknown } }).document.graphics).toBeUndefined();
  });
});

describe("displayCard", () => {
  it("turns a tool's list into rows: rank, picture or letter, value, and the change coloured by its sign", () => {
    const card = displayCard({
      title: "Top Solana AI coins",
      subtitle: "By market cap. Size is not safety",
      rows: [
        { rank: 1, label: "Render", value: "$605M", change: "+4.9%", imageUrl: "https://coin-images.coingecko.com/r.png" },
        { rank: 2, label: "Grass", value: "$202M", change: "-3%", imageUrl: null },
      ],
    });
    expect(card.title).toBe("Top Solana AI coins");
    expect(card.rows[0]).toMatchObject({ lead: "1", label: "Render", value: "$605M", icon: "https://coin-images.coingecko.com/r.png", tag: { text: "+4.9%", color: THEME.green } });
    expect(card.rows[1]).toMatchObject({ lead: "2", initial: "G", tag: { text: "-3%", color: THEME.red } });
    expect(card.rows[1]?.icon).toBeUndefined();
  });

  it("shows headline numbers as tiles, fact rows without an icon, and at most eight rows", () => {
    const card = displayCard({
      title: "Jupiter (JUP)",
      imageUrl: "https://coin-images.coingecko.com/jup.png",
      stats: [{ label: "NOW", value: "$0.41", change: "-6.2%" }, { label: "HIGH", value: "$0.45" }],
      rows: Array.from({ length: 12 }, (_, i) => ({ label: `Fact ${i}`, value: "x" })),
    });
    expect(card.icon).toBe("https://coin-images.coingecko.com/jup.png");
    expect(card.stats).toEqual([{ label: "NOW", value: "$0.41", delta: "-6.2%", deltaColor: THEME.red }, { label: "HIGH", value: "$0.45" }]);
    expect(card.rows).toHaveLength(8);
    expect(card.rows[0]).toEqual({ label: "Fact 0", value: "x" });
  });
});

describe("answerCard", () => {
  const display = { title: "Tokens named SBT", rows: [{ rank: 1, label: "SBT", value: "$1M to trade", imageUrl: null }] };

  it("falls back to the answer as text, which counts as content and reaches the document", () => {
    const card = answerCard({ question: "what is a rug pull", spoken: " It is a scam. ", checked: [] });
    expect(card).toEqual(textCard("what is a rug pull", "It is a scam."));
    expect(card.body).toBe("It is a scam.");
    expect(hasContent(card)).toBe(true);
    expect(JSON.stringify((cardDirective(card) as unknown as { document: unknown }).document)).toContain("${payload.card.body}");
  });

  it("prefers a tool's list over text, and an empty list is not a card", () => {
    expect(answerCard({ question: "q", spoken: "a", checked: [], display }).title).toBe("Tokens named SBT");
    expect(answerCard({ question: "q", spoken: "a", checked: [], display: { title: "Empty", rows: [] } }).body).toBe("a");
  });

  it("prefers the trending list over everything else", () => {
    const trendingTokens = [{ rank: 1, token: "Blip", contract_address: "m", price: "$1", change_24h: "+2%", volume_24h: "", trades_24h: "", pool_size: "", pool_age: "", listed_on_coingecko: "no" }];
    expect(answerCard({ question: "q", spoken: "a", checked: [], display, trendingTokens }).title).toBe("Trending on Solana");
  });
});

describe("cardDirective", () => {
  it("wraps the card data in an Alexa.Presentation.APL.RenderDocument directive", () => {
    const directive = cardDirective({ title: "Hi", rows: [] }) as { type: string; datasources?: { card?: { title?: string } } };
    expect(directive.type).toBe("Alexa.Presentation.APL.RenderDocument");
    expect(directive.datasources?.card?.title).toBe("Hi");
  });

  // `payload` is the whole datasources object. A binding that skips the data
  // source's name resolves to nothing and the screen stays black.
  it("reads every binding through the data source's own name", () => {
    const directive = cardDirective({ title: "Hi", rows: [] }) as unknown as { document: unknown; datasources: Record<string, unknown> };
    const keys = Object.keys(directive.datasources);
    const bindings = JSON.stringify(directive.document).match(/\$\{payload\.[A-Za-z]+/g) ?? [];
    expect(bindings.length).toBeGreaterThan(0);
    for (const binding of bindings) expect(keys).toContain(binding.slice("${payload.".length));
  });

  // Padding in percent is ignored on a device, which leaves text against the screen edge.
  it("gives no padding in percent", () => {
    const directive = cardDirective({ title: "Hi", rows: [] }) as unknown as { document: unknown };
    expect(JSON.stringify(directive.document)).not.toMatch(/"padding[A-Za-z]*":"[^"]*%"/);
  });

  // A Container has no backgroundColor; only a Frame paints one.
  it("paints the background with a Frame at the root", () => {
    const directive = cardDirective({ title: "Hi", rows: [] }) as unknown as { document: { mainTemplate: { item: { type: string; backgroundColor?: string } } } };
    expect(directive.document.mainTemplate.item.type).toBe("Frame");
    expect(directive.document.mainTemplate.item.backgroundColor).toBeTruthy();
  });
});
