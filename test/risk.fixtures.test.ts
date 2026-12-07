import { beforeAll, describe, expect, it } from "vitest";
import { CoinGeckoClient } from "../src/coingecko/client.js";
import { fetchTokenFacts, TokenNotFoundError } from "../src/coingecko/tokenFacts.js";
import { assessRisk } from "../src/risk/engine.js";
import type { ReasonId, RiskReport } from "../src/risk/types.js";
import type { TokenFacts } from "../src/types.js";
import { createReplayStack, MINTS, RECORDED_AT } from "./helpers/replay.js";

/**
 * Risk engine against real recorded API responses (test/fixtures/http).
 * Flow under test: recorded HTTP -> CoinGeckoClient -> normalizer -> risk engine.
 * The exact numbers below are what the API returned at recording time; they
 * need updating if the fixtures are re-recorded.
 */

const stack = createReplayStack();
const facts = {} as Record<keyof typeof MINTS, TokenFacts>;
const reports = {} as Record<keyof typeof MINTS, RiskReport>;

beforeAll(async () => {
  for (const key of Object.keys(MINTS) as Array<keyof typeof MINTS>) {
    facts[key] = await fetchTokenFacts(stack.client, MINTS[key], stack.now);
    reports[key] = assessRisk(facts[key]);
  }
});

function reasonOf(report: RiskReport, id: ReasonId) {
  const found = report.reasons.find((r) => r.id === id);
  if (!found) throw new Error(`no reason with id ${id}`);
  return found;
}

describe("recorded data loads completely", () => {
  it("every request had a recorded response and no call failed", () => {
    expect(stack.replay.misses).toEqual([]);
    for (const f of Object.values(facts)) expect(f.dataGaps).toEqual([]);
  });

  it("uses the recording time as 'now', so ages are reproducible", () => {
    for (const f of Object.values(facts)) expect(f.fetchedAt).toBe(RECORDED_AT.toISOString());
  });
});

describe("fake PEPE (FapHH…y8ir): big-looking pool, $84 on the token side", () => {
  it("normalizes the trap correctly: token-side liquidity, not the pool reserve", () => {
    const f = facts.pepeFake;
    expect(f.liquidityUsd).toBeCloseTo(84.82, 1);
    expect(f.pools[0]?.reserveUsd).toBeGreaterThan(3_000_000);
    expect(f.holderCount).toBe(43);
    expect(f.top10HolderPct).toBe(99.9997);
    expect(f.coingeckoListed).toBe(false);
    expect(f.trades24h).toMatchObject({ buys24h: 14, sells24h: 14, poolsCounted: 1 });
    // The API returns null authorities for this token: that is "unknown", not "no".
    expect(f.mintAuthority).toBe("unknown");
    expect(f.freezeAuthority).toBe("unknown");
  });

  it("comes out RED", () => {
    const report = reports.pepeFake;
    expect(report.verdict).toBe("red");
    expect(report.score).toBe(100);
    expect(reasonOf(report, "liquidity")).toMatchObject({ level: "critical", field: "onchain token: total_reserve_in_usd" });
    expect(reasonOf(report, "top10").level).toBe("critical");
    expect(reasonOf(report, "top10").text).toContain("99.99%");
    expect(reasonOf(report, "holders")).toMatchObject({ level: "danger", value: 43 });
    expect(reasonOf(report, "pool_mismatch").level).toBe("danger");
    expect(reasonOf(report, "fake_volume").level).toBe("danger");
    expect(reasonOf(report, "activity")).toMatchObject({ level: "danger", value: 28 });
    expect(reasonOf(report, "listed").level).toBe("caution");
  });

  it("is flagged twice over for fake-looking volume: 3 wallets, and 1,972 times the money in its pools", () => {
    const report = reports.pepeFake;
    expect(facts.pepeFake.trades24h).toMatchObject({ uniqueTraders24h: 3, poolsCounted: 1 });
    expect(reasonOf(report, "fake_volume").text).toContain("only 3 wallets did all of it (28 trades)");
    expect(reasonOf(report, "wash_trading")).toMatchObject({ level: "danger", field: "token: volume_usd.h24 vs total_reserve_in_usd" });
    expect(reasonOf(report, "wash_trading").text).toContain("$167.3K traded in 24 hours against about $84.82 available, roughly 1,972 times over");
  });

  it("states unknown authorities as unknown instead of guessing", () => {
    expect(reasonOf(reports.pepeFake, "mint_authority")).toMatchObject({ level: "unknown", value: null });
    expect(reasonOf(reports.pepeFake, "freeze_authority")).toMatchObject({ level: "unknown", value: null });
  });

  it("its GT Score (about 58, higher than BONK's) does not rescue it", () => {
    expect(facts.pepeFake.gtScore).toBeGreaterThan(facts.bonk.gtScore ?? 0);
    expect(reasonOf(reports.pepeFake, "gt_score").points).toBe(0);
  });
});

describe("real PEPE on Solana (pepe-sol, B5WT…2R6B)", () => {
  it("is Coingecko-listed with locked supply and thousands of holders", () => {
    const f = facts.pepeTop;
    expect(f.coingeckoCoinId).toBe("pepe-sol");
    expect(f.name).toBe("Pepe on SOL");
    expect(f.symbol).toBe("PEPE");
    expect(f.mintAuthority).toBe("no");
    expect(f.freezeAuthority).toBe("no");
    expect(f.holderCount).toBe(24630);
    expect(f.oldestPoolCreatedAt).toBe("2024-05-25T17:38:31Z");
    expect(f.priceChangeSource).toBe("coingecko_market_data");
  });

  it("is not red, and scores far below the fake", () => {
    expect(reports.pepeTop.verdict).toBe("yellow");
    expect(reports.pepeTop.score).toBeLessThan(reports.pepeFake.score);
    expect(reports.pepeTop.reasons.some((r) => r.level === "critical" || r.level === "danger")).toBe(false);
  });

  it("is yellow only because it is small: modest liquidity and a tiny market value", () => {
    const flagged = reports.pepeTop.reasons.filter((r) => r.level === "caution").map((r) => r.id);
    expect(flagged.sort()).toEqual(["liquidity", "small_cap"]);
  });

  it("passes Coingecko's additional notice through verbatim", () => {
    expect(reasonOf(reports.pepeTop, "additional_notice").text).toContain("Kindly be aware of");
  });
});

describe("unlisted PEPE with an active mint authority (PEPEq…X55m)", () => {
  it("is RED even with healthy liquidity and many holders", () => {
    expect(facts.pepeMintable.liquidityUsd).toBeGreaterThan(300_000);
    expect(facts.pepeMintable.holderCount).toBeGreaterThan(20_000);
    expect(facts.pepeMintable.mintAuthority).toBe("yes");
    expect(reports.pepeMintable.verdict).toBe("red");
    expect(reasonOf(reports.pepeMintable, "mint_authority").level).toBe("critical");
    expect(reasonOf(reports.pepeMintable, "liquidity").level).toBe("good");
  });
});

describe("BONK", () => {
  it("normalizes listing, rank, holders and authorities", () => {
    const f = facts.bonk;
    expect(f).toMatchObject({ name: "Bonk", symbol: "BONK", coingeckoCoinId: "bonk", coingeckoListed: true, mintAuthority: "no", freezeAuthority: "no", gtVerified: true });
    expect(f.marketCapRank).toBe(161);
    expect(f.holderCount).toBeGreaterThan(1_000_000);
    expect(f.liquidityUsd).toBeGreaterThan(1_000_000);
    expect(f.description).toContain("dog-themed memecoin");
  });

  it("takes age from the OLDEST pool, not the top pool", () => {
    const f = facts.bonk;
    expect(f.pools).toHaveLength(20);
    // Top pool was created in 2026; the oldest visible pool dates from January 2023.
    expect(f.pools[0]?.createdAt).toBe("2026-05-01T01:08:20Z");
    expect(f.oldestPoolCreatedAt).toBe("2023-01-05T08:16:55Z");
    expect(reasonOf(reports.bonk, "age")).toMatchObject({ level: "good" });
    expect(reasonOf(reports.bonk, "age").text).toContain("at least 3 years");
  });

  it("sums trades across pools", () => {
    expect(facts.bonk.trades24h?.poolsCounted).toBe(20);
    expect((facts.bonk.trades24h?.buys24h ?? 0) + (facts.bonk.trades24h?.sells24h ?? 0)).toBeGreaterThan(10_000);
  });

  it("is YELLOW solely because of Coingecko's public notice, quoted with its link", () => {
    const report = reports.bonk;
    expect(report.verdict).toBe("yellow");
    expect(report.score).toBe(15);
    const flagged = report.reasons.filter((r) => r.points > 0);
    expect(flagged.map((r) => r.id)).toEqual(["public_notice"]);
    expect(flagged[0]?.text).toContain("BonkDAO treasury was drained");
    expect(flagged[0]?.text).toContain("https://x.com/bonk_inu/status/");
    expect(flagged[0]?.text).not.toMatch(/<a\b/);
  });

  it("would be GREEN without that notice (all other checks pass)", () => {
    expect(assessRisk({ ...facts.bonk, publicNotice: null }).verdict).toBe("green");
  });

  it("the real tokens in this set are not flagged for fake-looking volume", () => {
    for (const key of ["bonk", "pepeTop", "pepeMintable"] as const) {
      expect(reports[key].reasons.some((r) => r.id === "wash_trading" || r.id === "fake_volume")).toBe(false);
    }
    // BONK: about half a day's worth of its pool money changes hands in 24 hours.
    expect((facts.bonk.volume24hUsd ?? 0) / (facts.bonk.liquidityUsd ?? 1)).toBeLessThan(1);
  });

  it("GT Score under 60 does not count against it", () => {
    expect(facts.bonk.gtScore).toBeLessThan(60);
    expect(reasonOf(reports.bonk, "gt_score").points).toBe(0);
  });
});

describe("ordering by risk", () => {
  it("BONK < real PEPE < mintable PEPE < fake PEPE", () => {
    expect(reports.bonk.score).toBeLessThan(reports.pepeTop.score);
    expect(reports.pepeTop.score).toBeLessThan(reports.pepeMintable.score);
    expect(reports.pepeMintable.score).toBeLessThan(reports.pepeFake.score);
  });
});

describe("unknown mint", () => {
  it("raises TokenNotFoundError instead of producing an empty report", async () => {
    // The API answers 404 for an address it has no data for; the client maps that to null.
    const notFound: typeof fetch = async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl: notFound, maxRetries: 0 });
    await expect(fetchTokenFacts(client, "11111111111111111111111111111111", stack.now)).rejects.toBeInstanceOf(TokenNotFoundError);
  });

  it("reports a broken API key as an access problem, not as 'token not found'", async () => {
    const unauthorized: typeof fetch = async () => new Response(JSON.stringify({ error: "invalid key" }), { status: 401 });
    const client = new CoinGeckoClient({ plan: "demo", fetchImpl: unauthorized, maxRetries: 0 });
    await expect(fetchTokenFacts(client, MINTS.bonk, stack.now)).rejects.toMatchObject({ name: "CoinGeckoError", kind: "auth" });
  });
});
