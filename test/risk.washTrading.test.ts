import { describe, expect, it } from "vitest";
import { speakable, voiceVerdict } from "../src/alexa/voice.js";
import { assessRisk } from "../src/risk/engine.js";
import { THRESHOLDS } from "../src/risk/thresholds.js";
import type { ReasonId, RiskReport } from "../src/risk/types.js";
import type { TokenFacts, TradeFacts } from "../src/types.js";
import { healthyFacts } from "./helpers/facts.js";

/**
 * Fake-volume signals, rule by rule, on synthetic facts. Where a case copies
 * numbers seen in live API data on 4 Dec 2026 the comment says which token.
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

function trades(overrides: Partial<TradeFacts>): TradeFacts {
  return { buys24h: 1_800, sells24h: 1_700, buyers24h: 600, sellers24h: 580, uniqueTraders24h: 900, volume24hUsd: 700_000, poolsCounted: 1, ...overrides };
}

/** A small unlisted token with nothing else wrong, so a single signal can be watched moving the verdict. */
function smallUnlisted(overrides: Partial<TokenFacts> = {}): TokenFacts {
  return healthyFacts({ coingeckoListed: false, coingeckoCoinId: null, marketCapRank: null, ...overrides });
}

const W = THRESHOLDS.washTrading;
const JARGON = /\b(liquidity|wash|turnover|reserve|volume bots?)\b/i;

describe("risk engine: trading that is too busy for the money in the pools", () => {
  it("says nothing when trading is in proportion", () => {
    expect(find(assessRisk(healthyFacts()), "wash_trading")).toBeUndefined();
  });

  it.each([
    [20, undefined, 0],
    [20.01, "caution", W.points.caution],
    [50, "caution", W.points.caution],
    [50.01, "danger", W.points.danger],
    [1972, "danger", W.points.danger],
  ] as const)("volume at %sx the pool money -> %s", (ratio, level, points) => {
    const report = assessRisk(healthyFacts({ liquidityUsd: 1_000_000, volume24hUsd: 1_000_000 * ratio }));
    expect(find(report, "wash_trading")?.level).toBe(level);
    expect(find(report, "wash_trading")?.points ?? 0).toBe(points);
  });

  it("measures against the token's own side of its pools, the same number the liquidity check uses", () => {
    const base = healthyFacts();
    // A pool that shows $3.9M does not make $167K of volume on $85 look normal.
    const report = assessRisk(healthyFacts({ liquidityUsd: 84.82, volume24hUsd: 167_284, pools: base.pools.map((p) => ({ ...p, reserveUsd: 3_903_467 })) }));
    expect(reasonOf(report, "wash_trading")).toMatchObject({ level: "danger", field: "token: volume_usd.h24 vs total_reserve_in_usd", value: 1972.22 });
  });

  it("explains it to a beginner with the two numbers and no jargon", () => {
    // Trending token on recording day: $4.16M traded against $10.1K.
    const danger = reasonOf(assessRisk(smallUnlisted({ liquidityUsd: 10_100, volume24hUsd: 4_160_000 })), "wash_trading");
    expect(danger.text).toBe(
      "Trading looks unnaturally busy for how little money is in its pools: $4.16M traded in 24 hours against about $10.1K available, roughly 412 times over. This can be faked to make a token look popular.",
    );
    expect(danger.short).toBe("trading looks unnaturally busy");

    const caution = reasonOf(assessRisk(healthyFacts({ liquidityUsd: 106_600, volume24hUsd: 4_110_000 })), "wash_trading");
    expect(caution.text).toBe(
      "$4.11M of it changed hands in the last 24 hours, roughly 39 times the $106.6K available in its trading pools. Trading that busy for so little money is unusual, and it can be faked to make a token look popular.",
    );
    for (const r of [danger, caution]) {
      expect(r.text).not.toMatch(JARGON);
      // It is a warning sign, never an accusation.
      expect(r.text).toContain("can be faked");
      expect(r.text).not.toMatch(/\bis fake\b|\bis faked\b|\bscam\b/i);
    }
  });

  it("ignores small amounts, where the ratio means little", () => {
    const report = assessRisk(healthyFacts({ liquidityUsd: 100, volume24hUsd: W.minVolumeUsd - 1 }));
    expect(find(report, "wash_trading")).toBeUndefined();
  });

  it("with volume and no money in the pools at all, flags it without inventing a ratio", () => {
    const r = reasonOf(assessRisk(healthyFacts({ liquidityUsd: 0, volume24hUsd: 50_000 })), "wash_trading");
    expect(r.level).toBe("danger");
    expect(r.text).not.toMatch(/times|Infinity|NaN/);
  });

  it.each([
    ["volume", { volume24hUsd: null }],
    ["pool money", { liquidityUsd: null }],
  ] as const)("says unknown when %s is missing, and adds no points", (_what, overrides) => {
    const r = reasonOf(assessRisk(healthyFacts(overrides)), "wash_trading");
    expect(r).toMatchObject({ level: "unknown", points: 0, value: null });
    expect(r.text).toMatch(/^Unknown:/);
  });

  it("missing volume alone does not block a green verdict", () => {
    expect(assessRisk(healthyFacts({ volume24hUsd: null })).verdict).toBe("green");
  });

  it.each([
    // token, volume, token-side liquidity (live, 4 Dec 2026)
    ["BONK", 612_000, 1_300_000],
    ["WIF", 580_000, 2_600_000],
    ["JUP", 7_000_000, 3_150_000],
    ["PYTH", 532_000, 649_000],
    ["wrapped SOL", 2_800_000_000, 16_100_000_000],
    ["USDC", 947_600_000, 302_100_000],
    ["cbBTC", 116_700_000, 8_200_000],
    ["WETH (Wormhole)", 25_900_000, 2_100_000],
    ["bridged ZEC", 69_100_000, 6_600_000],
  ] as const)("does not flag %s, a legitimate heavily traded token", (_name, volume24hUsd, liquidityUsd) => {
    expect(find(assessRisk(healthyFacts({ volume24hUsd, liquidityUsd })), "wash_trading")).toBeUndefined();
  });
});

describe("risk engine: volume made by a handful of wallets", () => {
  it("flags a day's volume that two wallets produced", () => {
    // Look-alike "SOL-USDT / USDC" pool: $179.2K, 14 trades, 2 wallets.
    const report = assessRisk(
      smallUnlisted({ volume24hUsd: 179_206, trades24h: trades({ buys24h: 7, sells24h: 7, buyers24h: 2, sellers24h: 2, uniqueTraders24h: 2, volume24hUsd: 179_206 }) }),
    );
    const r = reasonOf(report, "fake_volume");
    expect(r).toMatchObject({ level: "danger", points: THRESHOLDS.fakeVolume.points, field: "pools: volume_usd.h24 vs transactions.h24.unique_traders" });
    expect(r.text).toBe(
      "It shows $179.2K of trading in 24 hours, but only 2 wallets did all of it (14 trades). A few wallets trading back and forth is a common way to fake activity.",
    );
  });

  it("catches many trades between few wallets, which the trade-count rule alone misses", () => {
    // Recorded token "bluai": 799 trades, 8 wallets, $43.2K.
    const facts = smallUnlisted({ volume24hUsd: 43_178, trades24h: trades({ buys24h: 401, sells24h: 398, buyers24h: 5, sellers24h: 5, uniqueTraders24h: 8, volume24hUsd: 43_178 }) });
    const report = assessRisk(facts);
    expect(reasonOf(report, "activity").level).toBe("good");
    expect(reasonOf(report, "fake_volume").text).toContain("only 8 wallets did all of it (799 trades)");
    expect(assessRisk({ ...facts, trades24h: trades({ buys24h: 401, sells24h: 398, uniqueTraders24h: null, volume24hUsd: 43_178 }) }).reasons.some((r) => r.id === "fake_volume")).toBe(false);
  });

  it("reports one staged-volume reason, not two, when few trades and few wallets both apply", () => {
    const report = assessRisk(
      smallUnlisted({ volume24hUsd: 167_284, trades24h: trades({ buys24h: 14, sells24h: 14, buyers24h: 3, sellers24h: 3, uniqueTraders24h: 3, volume24hUsd: 167_284 }) }),
    );
    expect(report.reasons.filter((r) => r.id === "fake_volume")).toHaveLength(1);
    expect(reasonOf(report, "fake_volume").text).toContain("only 3 wallets");
  });

  it.each([
    ["11 wallets", 11, 110_000],
    ["10 wallets moving under $5K each", 10, 49_990],
    ["a quiet token: few wallets, little money", 4, 9_000],
    // cbBTC/USDC pool, the highest volume per wallet seen on a real pool: $33.1M across 1,501 wallets.
    ["many wallets moving a lot each", 1_501, 33_100_000],
  ] as const)("does not flag %s", (_what, uniqueTraders24h, volume) => {
    const report = assessRisk(healthyFacts({ liquidityUsd: 50_000_000, volume24hUsd: volume, trades24h: trades({ uniqueTraders24h, volume24hUsd: volume }) }));
    expect(find(report, "fake_volume")).toBeUndefined();
  });

  it("stays silent when the number of wallets is unknown, and the trade-count rule still works", () => {
    const unknownWallets = trades({ buys24h: 14, sells24h: 14, uniqueTraders24h: null, volume24hUsd: null });
    const r = reasonOf(assessRisk(healthyFacts({ volume24hUsd: 167_284, trades24h: unknownWallets })), "fake_volume");
    expect(r.field).toBe("token: volume_usd.h24 vs pools: transactions.h24");
    expect(r.text).toContain("from only 28 trades");
    expect(r.text).not.toContain("wallets");
  });
});

describe("risk engine: what fake-volume signals do to the verdict", () => {
  const busy = { liquidityUsd: 300_000, volume24hUsd: 30_000_000 }; // 100x
  const fewWallets = trades({ buys24h: 400, sells24h: 400, uniqueTraders24h: 6, volume24hUsd: 30_000_000 });

  it("unnaturally busy trading alone turns an otherwise clean token yellow", () => {
    const report = assessRisk(healthyFacts(busy));
    expect(report.verdict).toBe("yellow");
    expect(report.headline).toBe("Be careful: trading looks unnaturally busy.");
  });

  it("the milder band adds points without changing the verdict on its own", () => {
    const report = assessRisk(healthyFacts({ liquidityUsd: 1_000_000, volume24hUsd: 30_000_000 }));
    expect(report.score).toBe(W.points.caution);
    expect(report.verdict).toBe("green");
  });

  it("both signals together still cannot make a token red on their own", () => {
    const report = assessRisk(healthyFacts({ ...busy, trades24h: fewWallets }));
    expect(report.reasons.filter((r) => r.points > 0).map((r) => r.id).sort()).toEqual(["fake_volume", "wash_trading"]);
    expect(report.score).toBe(W.points.danger + THRESHOLDS.fakeVolume.points);
    expect(report.score).toBeLessThan(THRESHOLDS.verdict.red);
    expect(report.verdict).toBe("yellow");
  });

  it("an established Coingecko top-500 token is never made red by them alone", () => {
    for (const marketCapRank of [3, 77, 500]) {
      const report = assessRisk(healthyFacts({ marketCapRank, ...busy, trades24h: fewWallets }));
      expect(report.verdict).toBe("yellow");
    }
  });

  it("together with other warning signs they do push a small unlisted token to red", () => {
    const quiet = smallUnlisted({ fdvUsd: 400_000, marketCapUsd: 400_000 });
    expect(assessRisk(quiet).verdict).toBe("yellow");
    const report = assessRisk({ ...quiet, ...busy, trades24h: fewWallets });
    expect(report.verdict).toBe("red");
    expect(report.headline).toBe("Serious warning signs: trading volume looks staged, and trading looks unnaturally busy.");
  });
});

describe("Alexa reads the new warnings", () => {
  const SPEAKABLE_RE = /^[A-Za-z0-9 .,:;!?'()-]*$/;

  function spoken(facts: TokenFacts): string {
    return voiceVerdict({ assessed: { facts, report: assessRisk(facts) }, query: "solid", sameNameCount: 1 });
  }

  it("names them in plain words", () => {
    const text = spoken(healthyFacts({ liquidityUsd: 300_000, volume24hUsd: 30_000_000, trades24h: trades({ uniqueTraders24h: 6, volume24hUsd: 30_000_000 }) }));
    expect(text).toBe(
      "Solid Test Token looks medium risk. Main concerns: trading volume looks staged, and trading looks unnaturally busy. About 300 thousand dollars is available to trade, and about 42 thousand wallets hold it.",
    );
    expect(text).toMatch(SPEAKABLE_RE);
  });

  it("every short phrase the new checks can produce is speakable as written", () => {
    const cases = [
      healthyFacts({ liquidityUsd: 1_000_000, volume24hUsd: 30_000_000 }),
      healthyFacts({ liquidityUsd: 300_000, volume24hUsd: 30_000_000 }),
      healthyFacts({ liquidityUsd: 0, volume24hUsd: 50_000 }),
      healthyFacts({ volume24hUsd: null }),
      healthyFacts({ trades24h: trades({ uniqueTraders24h: 2, volume24hUsd: 179_206 }) }),
    ];
    for (const facts of cases) {
      for (const r of assessRisk(facts).reasons.filter((x) => x.id === "wash_trading" || x.id === "fake_volume")) {
        expect(speakable(r.short)).toBe(r.short);
      }
    }
  });
});
