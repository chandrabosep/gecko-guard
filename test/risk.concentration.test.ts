import { describe, expect, it } from "vitest";
import { speakable, voiceVerdict } from "../src/alexa/voice.js";
import { verdictCard } from "../src/bot/messages.js";
import { templateExplanation } from "../src/llm/explain.js";
import { assessRisk } from "../src/risk/engine.js";
import { THRESHOLDS } from "../src/risk/thresholds.js";
import type { ReasonId, RiskReport } from "../src/risk/types.js";
import type { TokenFacts } from "../src/types.js";
import { healthyFacts } from "./helpers/facts.js";

/**
 * Holder concentration on synthetic facts: what the engine may relax and what
 * it may not. The JUP-shaped numbers are the live values of 4 Dec 2026.
 * (The same rules against recorded responses: risk.pro.fixtures.test.ts.)
 */

function find(report: RiskReport, id: ReasonId) {
  return report.reasons.find((r) => r.id === id);
}

function reasonOf(report: RiskReport, id: ReasonId) {
  const found = find(report, id);
  if (!found) throw new Error(`no reason with id ${id}`);
  return found;
}

/** JUP as the API showed it: rank 77, about 2.8 years of trading, deep liquidity, 825K holders, top 10 hold 64.65%. */
function jupLike(overrides: Partial<TokenFacts> = {}): TokenFacts {
  return healthyFacts({
    name: "Jupiter",
    symbol: "JUP",
    marketCapRank: 77,
    liquidityUsd: 3_153_022,
    volume24hUsd: 7_000_000,
    holderCount: 825_204,
    top10HolderPct: 64.6504,
    top10Source: "top_holders_ex_lp",
    oldestPoolCreatedAt: "2024-02-08T00:00:00Z",
    circulatingSupply: 3_319_369_204.37,
    totalSupply: 6_861_485_487.146523,
    ...overrides,
  });
}

const P = THRESHOLDS.top10Pct.points;

describe("concentration on an established token the API cannot explain", () => {
  it("stays a visible caution, worded as what we know and what we don't", () => {
    const r = reasonOf(assessRisk(jupLike()), "top10");
    expect(r).toMatchObject({ level: "caution", points: P.established, value: 64.6504, short: "big wallets hold a large share" });
    expect(r.text).toBe(
      "The 10 biggest wallets hold 64.7% of all tokens (trading-pool wallets are not counted). " +
        "On big, long-running projects these are often team, treasury or exchange wallets, but the data doesn't tell us whose they are. " +
        "Coingecko counts 51.6% of all tokens as not in circulation. " +
        "If large holders sell, the price can still fall.",
    );
  });

  it("never states that the wallets are team, treasury, locked or exchange wallets", () => {
    const { text } = reasonOf(assessRisk(jupLike()), "top10");
    expect(text).toContain("the data doesn't tell us whose they are");
    expect(text).not.toMatch(/\b(are|is) (locked|team|treasury|exchange|vesting)\b/i);
    expect(text).not.toMatch(/\bsafe\b/i);
  });

  it("counts toward the score but does not turn the token yellow by itself", () => {
    const report = assessRisk(jupLike());
    expect(report.score).toBe(P.established);
    expect(report.score).toBeLessThan(THRESHOLDS.verdict.yellow);
    expect(report.verdict).toBe("green");
  });

  it("still tips the verdict to yellow together with any other small warning", () => {
    const report = assessRisk(jupLike({ additionalNotices: ["Token migration in progress."] }));
    expect(report.score).toBe(P.established + THRESHOLDS.notices.additionalNoticePoints);
    expect(report.verdict).toBe("yellow");
  });

  it("is still red at 90% or more, established or not", () => {
    const report = assessRisk(jupLike({ top10HolderPct: 92 }));
    expect(reasonOf(report, "top10").level).toBe("critical");
    expect(report.verdict).toBe("red");
  });

  it("uses the same wording and points in the lower band (40% to 60%)", () => {
    // WIF: 45.1% on the day.
    const r = reasonOf(assessRisk(jupLike({ top10HolderPct: 45.1255 })), "top10");
    expect(r).toMatchObject({ level: "caution", points: P.established, short: "big wallets hold a large share" });
  });

  it("leaves a spread-out token alone", () => {
    expect(reasonOf(assessRisk(jupLike({ top10HolderPct: 33 })), "top10")).toMatchObject({ level: "good", points: 0 });
  });

  it("applies to the cruder token-info number too, with its own limits and wording", () => {
    const r = reasonOf(assessRisk(jupLike({ top10HolderPct: 72, top10Source: "token_info" })), "top10");
    expect(r).toMatchObject({ level: "caution", points: P.established });
    expect(r.text).toContain("this count includes exchange and trading-pool wallets");
  });

  it.each([
    ["Coingecko's supply numbers are missing", { circulatingSupply: null }],
    ["everything is in circulation", { circulatingSupply: 6_861_485_487.146523 }],
    ["the numbers contradict each other", { circulatingSupply: 9_000_000_000 }],
    ["total supply is zero", { totalSupply: 0 }],
  ] as const)("leaves out the circulation sentence when %s", (_why, overrides) => {
    const { text } = reasonOf(assessRisk(jupLike(overrides)), "top10");
    expect(text).not.toContain("not in circulation");
    expect(text).toContain("the data doesn't tell us whose they are");
  });
});

describe("who counts as established: every condition, from API data", () => {
  it.each([
    ["not listed on Coingecko", { coingeckoListed: false, coingeckoCoinId: null, marketCapRank: null }],
    ["listing unknown", { coingeckoListed: null }],
    ["ranked 501", { marketCapRank: 501 }],
    ["no market-cap rank", { marketCapRank: null }],
    ["under a year of trading", { oldestPoolCreatedAt: "2025-12-10T00:00:00Z" }],
    ["age unknown", { oldestPoolCreatedAt: null }],
    ["liquidity under $250K", { liquidityUsd: 249_999, volume24hUsd: 100_000 }],
    ["liquidity unknown", { liquidityUsd: null }],
    ["under 5,000 holders", { holderCount: 4_999 }],
    ["holder count unknown", { holderCount: null }],
  ] as const)("%s -> the ordinary warning, 30 points", (_why, overrides) => {
    const r = reasonOf(assessRisk(jupLike(overrides)), "top10");
    expect(r).toMatchObject({ level: "danger", points: P.danger, short: "a few wallets hold most of it" });
    expect(r.text).not.toContain("often team, treasury or exchange wallets");
  });

  it("the boundaries themselves qualify", () => {
    const edge = jupLike({ marketCapRank: 500, oldestPoolCreatedAt: "2025-12-04T16:00:00.000Z", liquidityUsd: 250_000, volume24hUsd: 100_000, holderCount: 5_000 });
    expect(reasonOf(assessRisk(edge), "top10").points).toBe(P.established);
  });

  it("a young unlisted token with the same share gets no benefit of the doubt", () => {
    const report = assessRisk(
      healthyFacts({ coingeckoListed: false, coingeckoCoinId: null, marketCapRank: null, top10HolderPct: 64.6504, top10Source: "top_holders_ex_lp", oldestPoolCreatedAt: "2026-11-20T16:00:00Z" }),
    );
    expect(reasonOf(report, "top10").level).toBe("danger");
    expect(report.verdict).toBe("red");
  });
});

describe("wallets Coingecko lists as non-circulating", () => {
  // DRIFT on the day: three of the biggest wallets, labelled by Coingecko, hold 26.5% between them.
  const labelled = { count: 3, pct: 26.4898, labels: ["Foundation wallet", "Team"] };

  it("are left out of the top-10 count, and the reason says so", () => {
    const report = assessRisk(healthyFacts({ top10HolderPct: 32.9, top10Source: "top_holders_ex_lp", nonCirculatingHolders: labelled }));
    const r = reasonOf(report, "top10");
    expect(r.level).toBe("good");
    expect(r.text).toBe("The 10 biggest wallets hold 32.9% of all tokens (trading-pool wallets and 3 wallets Coingecko lists as not in circulation are not counted).");
    expect(r.field).toBe("top_holders: percentage (LP accounts and supply_breakdown non-circulating wallets removed)");
  });

  it("are always shown, with Coingecko's own labels and the caveat that they may be released", () => {
    const r = reasonOf(assessRisk(healthyFacts({ top10HolderPct: 32.9, top10Source: "top_holders_ex_lp", nonCirculatingHolders: labelled })), "non_circulating");
    expect(r).toMatchObject({ level: "info", points: 0, value: 26.4898 });
    expect(r.text).toBe(
      'Coingecko lists 3 of the biggest wallets, holding 26.5% of all tokens between them, as not in circulation, labelled "Foundation wallet" and "Team". ' +
        "We left them out of the biggest-wallets count. If those tokens are released later, they could be sold.",
    );
    expect(r.field).toContain("supply_breakdown");
  });

  it("one wallet with no label is described without inventing one", () => {
    // TRUMP on the day: one unlabelled wallet with 70.6%.
    const report = assessRisk(healthyFacts({ top10HolderPct: 17.7567, top10Source: "top_holders_ex_lp", nonCirculatingHolders: { count: 1, pct: 70.6133, labels: [] } }));
    const r = reasonOf(report, "non_circulating");
    expect(r.text).toBe(
      "Coingecko lists one of the biggest wallets, holding 70.6% of all tokens, as not in circulation. " +
        "We left it out of the biggest-wallets count. That is a large part of all tokens, and if they are released later they could be sold.",
    );
    expect(reasonOf(report, "top10").text).toContain("one wallet Coingecko lists as not in circulation");
  });

  it("holding over 40% of all tokens is a caution that cannot turn the token yellow by itself", () => {
    const N = THRESHOLDS.nonCirculating;
    const at = (pct: number) => assessRisk(healthyFacts({ top10HolderPct: 15, top10Source: "top_holders_ex_lp", nonCirculatingHolders: { count: 2, pct, labels: [] } }));
    expect(reasonOf(at(N.largePct), "non_circulating").level).toBe("info");
    const over = at(N.largePct + 0.1);
    expect(reasonOf(over, "non_circulating")).toMatchObject({ level: "caution", points: N.points, short: "a large share is not in circulation yet" });
    expect(over.verdict).toBe("green");
    expect(N.points).toBeLessThan(THRESHOLDS.verdict.yellow);
  });

  it("what is left is still judged: the remaining wallets can be concentrated too", () => {
    // TNSR on the day: two wallets excluded, the other ten still hold about 45%.
    const report = assessRisk(healthyFacts({ top10HolderPct: 45.2, top10Source: "top_holders_ex_lp", nonCirculatingHolders: { count: 2, pct: 32.7781, labels: ["Community"] } }));
    expect(reasonOf(report, "top10")).toMatchObject({ level: "caution", points: P.caution });
  });

  it("lists at most three labels", () => {
    const many = { count: 6, pct: 30, labels: ["Ecosystem", "Strategic Participants", "Contributors", "Reserve", "Investors"] };
    const { text } = reasonOf(assessRisk(healthyFacts({ top10HolderPct: 20, top10Source: "top_holders_ex_lp", nonCirculatingHolders: many })), "non_circulating");
    expect(text).toContain('labelled "Ecosystem", "Strategic Participants", "Contributors" and others.');
    expect(text).not.toContain("Reserve");
  });

  it("without any such wallet nothing is added", () => {
    expect(find(assessRisk(healthyFacts()), "non_circulating")).toBeUndefined();
    expect(find(assessRisk(jupLike()), "non_circulating")).toBeUndefined();
  });

  it("on an established token, Coingecko's circulation figure is not repeated once wallets were left out", () => {
    const { text } = reasonOf(assessRisk(jupLike({ top10HolderPct: 45.5124, nonCirculatingHolders: { count: 1, pct: 18.9345, labels: ["Orca Community Treasury Wallet"] } })), "top10");
    expect(text).toContain("one wallet Coingecko lists as not in circulation are not counted");
    expect(text).not.toContain("Coingecko counts");
  });
});

describe("how the softened warning reaches people", () => {
  const SPEAKABLE_RE = /^[A-Za-z0-9 .,:;!?'()-]*$/;

  it("Alexa: low risk, with the note about big wallets", () => {
    const facts = jupLike();
    const text = voiceVerdict({ assessed: { facts, report: assessRisk(facts) }, query: "jupiter", sameNameCount: 1 });
    expect(text).toBe(
      "Jupiter looks low risk. No major warning signs, but note: big wallets hold a large share. About 3.2 million dollars is available to trade, and about 830 thousand wallets hold it.",
    );
    expect(text).toMatch(SPEAKABLE_RE);
  });

  it("Alexa can say every short phrase these checks produce", () => {
    const cases = [
      jupLike(),
      healthyFacts({ top10HolderPct: 15, top10Source: "top_holders_ex_lp", nonCirculatingHolders: { count: 1, pct: 70.6, labels: [] } }),
      healthyFacts({ top10HolderPct: 15, top10Source: "top_holders_ex_lp", nonCirculatingHolders: { count: 2, pct: 12, labels: ["Team"] } }),
    ];
    for (const facts of cases) {
      for (const r of assessRisk(facts).reasons.filter((x) => x.id === "top10" || x.id === "non_circulating")) {
        expect(speakable(r.short)).toBe(r.short);
      }
    }
  });

  it("Telegram: a green card still carries the caution in its text", () => {
    const facts = jupLike();
    const report = assessRisk(facts);
    const explanation = { text: templateExplanation({ tokenLabel: "Jupiter (JUP)", report }), source: "template" as const };
    const card = verdictCard({ facts, report, explanation }, { query: "jup", alternativesCount: 0, otherChainCount: 0, notes: [] });
    expect(card.text).toContain("🟢");
    expect(card.text).toContain("The 10 biggest wallets hold 64.7% of all tokens");
    expect(card.text).toContain("the data doesn't tell us whose they are");
    expect(card.text).toContain("🐳 Top 10 wallets hold: 64.7% (trading pools excluded)");
  });

  it("Telegram: the card's top-10 line says when non-circulating wallets were left out", () => {
    const facts = healthyFacts({ top10HolderPct: 32.9, top10Source: "top_holders_ex_lp", nonCirculatingHolders: { count: 3, pct: 26.4898, labels: ["Team"] } });
    const report = assessRisk(facts);
    const explanation = { text: templateExplanation({ tokenLabel: "Solid", report }), source: "template" as const };
    const card = verdictCard({ facts, report, explanation }, { query: null, alternativesCount: 0, otherChainCount: 0, notes: [] });
    expect(card.text).toContain("🐳 Top 10 wallets hold: 32.9% (trading pools and wallets Coingecko lists as not in circulation excluded)");
  });
});
