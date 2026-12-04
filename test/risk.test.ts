import { describe, expect, it } from "vitest";
import { assessRisk } from "../src/risk/engine.js";
import { RISK_DISCLAIMER, THRESHOLDS } from "../src/risk/thresholds.js";
import type { ReasonId, RiskReport } from "../src/risk/types.js";
import { emptyFacts } from "../src/types.js";
import { FETCHED_AT, healthyFacts } from "./helpers/facts.js";

function reasonOf(report: RiskReport, id: ReasonId) {
  const found = report.reasons.find((r) => r.id === id);
  if (!found) throw new Error(`no reason with id ${id}`);
  return found;
}

describe("risk engine: baseline", () => {
  it("rates a token with no warning signs green, with score 0", () => {
    const report = assessRisk(healthyFacts());
    expect(report.verdict).toBe("green");
    expect(report.score).toBe(0);
    expect(report.reasons.every((r) => r.level === "good" || r.level === "info")).toBe(true);
  });

  it("is deterministic: same facts, same report", () => {
    expect(assessRisk(healthyFacts())).toEqual(assessRisk(healthyFacts()));
  });

  it("labels the rating as Gecko Guard's own, not CoinGecko's", () => {
    const report = assessRisk(healthyFacts());
    expect(report.ratedBy).toBe("Gecko Guard");
    expect(report.disclaimer).toBe(RISK_DISCLAIMER);
    expect(report.disclaimer).toContain("not a CoinGecko rating");
    expect(report.disclaimer).toContain("not financial advice");
  });

  it("gives every reason a plain-English line and the data field it came from", () => {
    for (const facts of [healthyFacts(), emptyFacts("x", FETCHED_AT)]) {
      for (const r of assessRisk(facts).reasons) {
        expect(r.text.length).toBeGreaterThan(10);
        expect(r.short.length).toBeGreaterThan(3);
        expect(r.field.length).toBeGreaterThan(3);
      }
    }
  });

  it("a green verdict never claims the token is safe", () => {
    const report = assessRisk(healthyFacts());
    expect(report.headline).toContain("can still lose value");
    expect(report.headline.toLowerCase()).not.toMatch(/\bsafe\b/);
  });
});

describe("risk engine: liquidity uses the token-side reserve", () => {
  it("is red when token-side liquidity is tiny, even if a pool shows millions", () => {
    const base = healthyFacts();
    const report = assessRisk(
      healthyFacts({ liquidityUsd: 84.82, pools: base.pools.map((p) => ({ ...p, reserveUsd: 3_903_467 })) }),
    );
    expect(report.verdict).toBe("red");
    expect(reasonOf(report, "liquidity")).toMatchObject({ level: "critical", value: 84.82, field: "onchain token: total_reserve_in_usd" });
    expect(reasonOf(report, "liquidity").text).toContain("$84.82");
    expect(reasonOf(report, "pool_mismatch")).toMatchObject({ level: "danger" });
    expect(reasonOf(report, "pool_mismatch").text).toContain("$3.9M");
  });

  it("does not let a big pool reserve stand in for missing token-side liquidity", () => {
    const report = assessRisk(healthyFacts({ liquidityUsd: null }));
    expect(reasonOf(report, "liquidity").level).toBe("unknown");
    expect(report.verdict).toBe("yellow");
  });

  it.each([
    [9_999, "critical", "red"],
    [10_000, "caution", "yellow"],
    [49_999, "caution", "yellow"],
    [50_000, "caution", "green"],
    [249_999, "caution", "green"],
    [250_000, "good", "green"],
  ] as const)("liquidity $%s -> %s", (liquidityUsd, level, verdict) => {
    // Volume is scaled with liquidity (same turnover as the healthy baseline), so only the liquidity rule is under test.
    const report = assessRisk(healthyFacts({ liquidityUsd, volume24hUsd: liquidityUsd * 0.36 }));
    expect(reasonOf(report, "liquidity").level).toBe(level);
    expect(report.verdict).toBe(verdict);
  });
});

describe("risk engine: authorities", () => {
  it("unlisted token whose creator can mint is red", () => {
    const report = assessRisk(healthyFacts({ mintAuthority: "yes", coingeckoListed: false, coingeckoCoinId: null, marketCapRank: null }));
    expect(report.verdict).toBe("red");
    expect(reasonOf(report, "mint_authority")).toMatchObject({ level: "critical", field: "token info: mint_authority", value: "yes" });
  });

  it("unlisted token whose creator can freeze is red", () => {
    const report = assessRisk(healthyFacts({ freezeAuthority: "yes", coingeckoListed: false, coingeckoCoinId: null, marketCapRank: null }));
    expect(report.verdict).toBe("red");
    expect(reasonOf(report, "freeze_authority").level).toBe("critical");
  });

  it("listed token with mint authority is at least yellow", () => {
    const report = assessRisk(healthyFacts({ mintAuthority: "yes", marketCapRank: 2500 }));
    expect(reasonOf(report, "mint_authority")).toMatchObject({ level: "danger", points: THRESHOLDS.authority.points.listed });
    expect(report.verdict).toBe("yellow");
  });

  it("top-ranked issuer-run token with both authorities is yellow, not red", () => {
    const report = assessRisk(healthyFacts({ mintAuthority: "yes", freezeAuthority: "yes", marketCapRank: 7 }));
    expect(reasonOf(report, "mint_authority").level).toBe("caution");
    expect(reasonOf(report, "freeze_authority").level).toBe("caution");
    expect(report.verdict).not.toBe("red");
  });

  it("null authority is reported as unknown and blocks green", () => {
    const report = assessRisk(healthyFacts({ mintAuthority: "unknown" }));
    expect(reasonOf(report, "mint_authority")).toMatchObject({ level: "unknown", value: null, points: 0 });
    expect(reasonOf(report, "mint_authority").text).toMatch(/^Unknown:/);
    expect(report.verdict).toBe("yellow");
  });
});

describe("risk engine: holders and concentration", () => {
  it("flags a double-digit holder count", () => {
    const report = assessRisk(healthyFacts({ holderCount: 43 }));
    expect(reasonOf(report, "holders")).toMatchObject({ level: "danger", value: 43 });
    expect(report.verdict).not.toBe("green");
  });

  it("top 10 holding 99.9997% is red and is not displayed as 100%", () => {
    const report = assessRisk(healthyFacts({ top10HolderPct: 99.9997 }));
    expect(report.verdict).toBe("red");
    const r = reasonOf(report, "top10");
    expect(r.level).toBe("critical");
    expect(r.text).toContain("99.99%");
    expect(r.text).not.toContain("100%");
  });

  it("uses a stricter limit when LP wallets are excluded (Analyst plan data)", () => {
    const inclusive = assessRisk(healthyFacts({ top10HolderPct: 45, top10Source: "token_info" }));
    const exLp = assessRisk(healthyFacts({ top10HolderPct: 45, top10Source: "top_holders_ex_lp" }));
    expect(reasonOf(inclusive, "top10").level).toBe("good");
    expect(reasonOf(exLp, "top10").level).toBe("caution");
    expect(reasonOf(exLp, "top10").field).toContain("top_holders");
  });

  it("flags a creator wallet holding more than 20%", () => {
    expect(reasonOf(assessRisk(healthyFacts({ devHoldingPct: 35 })), "dev_holding").level).toBe("danger");
  });
});

describe("risk engine: age from the oldest pool", () => {
  it("uses the oldest pool date and measures against fetchedAt, not the wall clock", () => {
    const report = assessRisk(healthyFacts({ oldestPoolCreatedAt: "2026-12-04T04:00:00Z" }));
    const r = reasonOf(report, "age");
    expect(r).toMatchObject({ level: "danger", field: "pools: oldest pool_created_at", value: "2026-12-04T04:00:00Z" });
    expect(r.text).toContain("12 hours");
  });

  it.each([
    ["2026-12-01T16:00:00Z", "caution"],
    ["2026-11-20T16:00:00Z", "caution"],
    ["2026-10-01T16:00:00Z", "info"],
    ["2023-01-05T08:16:55Z", "good"],
  ] as const)("pool created %s -> %s", (oldestPoolCreatedAt, level) => {
    expect(reasonOf(assessRisk(healthyFacts({ oldestPoolCreatedAt })), "age").level).toBe(level);
  });

  it("falls back to the launchpad completion time when no pool date is known", () => {
    const report = assessRisk(
      healthyFacts({ oldestPoolCreatedAt: null, launchpad: { completed: true, graduationPct: 100, completedAt: "2026-12-03T20:12:33.000Z" } }),
    );
    expect(reasonOf(report, "age")).toMatchObject({ level: "danger", field: "launchpad_details.completed_at" });
  });

  it("flags a token still on its bonding curve", () => {
    const report = assessRisk(healthyFacts({ launchpad: { completed: false, graduationPct: 62.5, completedAt: null } }));
    expect(reasonOf(report, "launchpad").level).toBe("caution");
    expect(reasonOf(report, "launchpad").text).toContain("62.5%");
  });
});

describe("risk engine: trading activity", () => {
  it("flags large volume from a handful of trades", () => {
    const report = assessRisk(
      healthyFacts({ volume24hUsd: 167_284, trades24h: { buys24h: 14, sells24h: 14, buyers24h: 3, sellers24h: 3, uniqueTraders24h: null, volume24hUsd: null, poolsCounted: 1 } }),
    );
    expect(reasonOf(report, "activity")).toMatchObject({ level: "danger", value: 28 });
    expect(reasonOf(report, "fake_volume").level).toBe("danger");
    expect(reasonOf(report, "fake_volume").text).toContain("$167.3K");
  });

  it("flags heavy sell pressure", () => {
    const report = assessRisk(healthyFacts({ trades24h: { buys24h: 200, sells24h: 800, buyers24h: 90, sellers24h: 400, uniqueTraders24h: 450, volume24hUsd: 700_000, poolsCounted: 2 } }));
    expect(reasonOf(report, "sell_pressure").level).toBe("caution");
    expect(reasonOf(report, "sell_pressure").text).toContain("800 sells against 200 buys");
  });

  it("flags a 24h price collapse", () => {
    expect(reasonOf(assessRisk(healthyFacts({ priceChange24hPct: -63 })), "price_move").level).toBe("danger");
  });
});

describe("risk engine: CoinGecko listing, notices, GT Score", () => {
  it("not listed on CoinGecko adds caution", () => {
    const report = assessRisk(healthyFacts({ coingeckoListed: false, coingeckoCoinId: null, marketCapRank: null }));
    expect(reasonOf(report, "listed")).toMatchObject({ level: "caution", field: "onchain token: coingecko_coin_id" });
  });

  it("a CoinGecko public_notice is quoted verbatim and blocks green", () => {
    const notice = "Treasury was drained via a malicious governance proposal.";
    const report = assessRisk(healthyFacts({ publicNotice: notice }));
    expect(report.verdict).toBe("yellow");
    expect(reasonOf(report, "public_notice").text).toContain(notice);
    expect(reasonOf(report, "public_notice").field).toBe("coins/{id}: public_notice");
  });

  it("GT Score is only a minor input: a low score alone cannot change the verdict", () => {
    const low = assessRisk(healthyFacts({ gtScore: 12 }));
    expect(reasonOf(low, "gt_score").points).toBeLessThanOrEqual(5);
    expect(low.verdict).toBe("green");
    const high = assessRisk(healthyFacts({ gtScore: 95, liquidityUsd: 500 }));
    expect(high.verdict).toBe("red");
  });
});

describe("risk engine: missing data is stated, never guessed", () => {
  it("with no data at all: every key check is 'unknown', score 0, verdict yellow (never green)", () => {
    const report = assessRisk(emptyFacts("SomeMint", FETCHED_AT));
    expect(report.verdict).toBe("yellow");
    expect(report.score).toBe(0);
    const unknownIds = report.reasons.filter((r) => r.level === "unknown").map((r) => r.id);
    expect(unknownIds).toEqual(
      expect.arrayContaining(["liquidity", "holders", "top10", "mint_authority", "freeze_authority", "age", "activity", "listed"]),
    );
    expect(report.unknownCount).toBe(unknownIds.length);
    expect(report.reasons.some((r) => r.level === "good")).toBe(false);
    for (const r of report.reasons) {
      expect(r.value).toBeNull();
      expect(r.text).toMatch(/^Unknown:/);
    }
    expect(report.headline).toContain("couldn't check enough");
  });

  it("one missing secondary check does not block green, two do", () => {
    expect(assessRisk(healthyFacts({ holderCount: null })).verdict).toBe("green");
    expect(assessRisk(healthyFacts({ holderCount: null, top10HolderPct: null, top10Source: null })).verdict).toBe("yellow");
  });

  it("sorts reasons most serious first", () => {
    const report = assessRisk(healthyFacts({ liquidityUsd: 500, holderCount: 43, mintAuthority: "unknown" }));
    const levels = report.reasons.map((r) => r.level);
    expect(levels[0]).toBe("critical");
    expect(levels.indexOf("danger")).toBeLessThan(levels.indexOf("unknown"));
    expect(levels.indexOf("unknown")).toBeLessThan(levels.indexOf("good"));
  });

  it("caps the score at 100", () => {
    const report = assessRisk(
      healthyFacts({ liquidityUsd: 10, holderCount: 5, top10HolderPct: 99.9, mintAuthority: "yes", freezeAuthority: "yes", coingeckoListed: false }),
    );
    expect(report.score).toBe(100);
  });
});
