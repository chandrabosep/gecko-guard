import { beforeAll, describe, expect, it } from "vitest";
import { classifyInput, findMintAddress, isMintAddress, normalizeQuery } from "../src/resolve/classify.js";
import { rankScore } from "../src/resolve/rank.js";
import type { Candidate } from "../src/resolve/rank.js";
import type { Resolution } from "../src/resolve/resolver.js";
import { healthyFacts } from "./helpers/facts.js";
import { createReplayStack, MINTS } from "./helpers/replay.js";

describe("input classification", () => {
  it("recognises Solana mint addresses", () => {
    expect(isMintAddress(MINTS.bonk)).toBe(true);
    expect(isMintAddress("So11111111111111111111111111111111111111112")).toBe(true);
    expect(isMintAddress("BONK")).toBe(false);
    expect(isMintAddress("0x6982508145454ce325ddbe47a25d4ec3d2311933")).toBe(false); // Ethereum address
    expect(isMintAddress("O0Il".repeat(10))).toBe(false); // characters that are not base58
  });

  it("classifies and normalizes", () => {
    expect(classifyInput(`  ${MINTS.bonk} `)).toEqual({ kind: "mint", mint: MINTS.bonk });
    expect(classifyInput("$Bonk")).toEqual({ kind: "name", query: "bonk" });
    expect(classifyInput("  ")).toEqual({ kind: "empty" });
    expect(normalizeQuery(" $PEPE ")).toBe("pepe");
    expect(findMintAddress(`is ${MINTS.pepeFake} legit?`)).toBe(MINTS.pepeFake);
    expect(findMintAddress("is bonk legit?")).toBeNull();
  });
});

describe("resolver: mint address goes straight through", () => {
  it("makes no API call", async () => {
    const { resolver, replay } = createReplayStack();
    await expect(resolver.resolve(MINTS.bonk)).resolves.toEqual({ kind: "mint", mint: MINTS.bonk });
    expect(replay.calls).toEqual([]);
  });
});

describe('resolver: ambiguous ticker "PEPE" on recorded data', () => {
  const stack = createReplayStack();
  let resolution: Extract<Resolution, { kind: "candidates" }>;
  let all: Candidate[];
  const position = (mint: string) => all.findIndex((c) => c.facts.mint === mint);
  const byMint = (mint: string) => {
    const found = all.find((c) => c.facts.mint === mint);
    if (!found) throw new Error(`candidate ${mint} missing`);
    return found;
  };

  beforeAll(async () => {
    const result = await stack.resolver.resolve("$PEPE");
    if (result.kind !== "candidates") throw new Error(`expected candidates, got ${result.kind}`);
    resolution = result;
    all = [resolution.top, ...resolution.alternatives];
  });

  it("follows the research call sequence: coin list, pool search, one tokens/multi call, then token info for a few", () => {
    expect(stack.replay.misses).toEqual([]);
    const calls = stack.replay.calls;
    expect(calls[0]).toBe("/coins/list?include_platform=true");
    expect(calls[1]).toContain("/onchain/search/pools?");
    expect(calls[1]).toContain("network=solana");
    expect(calls[1]).toContain("query=pepe");
    expect(calls[2]).toContain("/onchain/networks/solana/tokens/multi/");
    expect(calls[2]).toContain("include=top_pools");
    expect(calls.filter((c) => c.includes("/tokens/multi/"))).toHaveLength(1);
    const infoCalls = calls.slice(3);
    expect(infoCalls.length).toBeGreaterThanOrEqual(1);
    expect(infoCalls.length).toBeLessThanOrEqual(8);
    for (const c of infoCalls) expect(c).toMatch(/\/tokens\/[1-9A-HJ-NP-Za-km-z]+\/info$/);
  });

  it("puts the CoinGecko-listed, liquid, widely-held PEPE first", () => {
    expect(resolution.query).toBe("pepe");
    expect(resolution.top.facts.mint).toBe(MINTS.pepeTop);
    expect(resolution.top.facts.coingeckoCoinId).toBe("pepe-sol");
    expect(resolution.top.enriched).toBe(true);
    expect(resolution.top.risk.verdict).not.toBe("red");
  });

  it("uses CoinGecko's reviewed names so listed look-alikes can be told apart", () => {
    expect(resolution.top.facts.name).toBe("Pepe on SOL");
    expect(all.filter((c) => c.facts.coingeckoListed).map((c) => c.facts.name)).toEqual(
      expect.arrayContaining(["PepeSol", "Pepe CTO", "PEPE GOLD"]),
    );
  });

  it("returns alternatives from both the coin list (listed) and the pool search (unlisted)", () => {
    expect(all.length).toBeGreaterThanOrEqual(10);
    expect(all.some((c) => c.facts.coingeckoListed === true && c.facts.mint !== MINTS.pepeTop)).toBe(true);
    expect(all.some((c) => c.facts.coingeckoListed === false)).toBe(true);
    expect(new Set(all.map((c) => c.facts.mint)).size).toBe(all.length);
  });

  it("only includes tokens whose symbol or name is exactly the query (search is fuzzy)", () => {
    for (const c of all) {
      const symbol = c.facts.symbol?.toLowerCase();
      const name = c.facts.name?.toLowerCase();
      // Listed coins show CoinGecko's name, so check the symbol for those.
      expect(symbol === "pepe" || name === "pepe").toBe(true);
    }
    const names = all.map((c) => c.facts.symbol?.toUpperCase());
    for (const fuzzy of ["PEPECAT", "PURPE", "TOAD", "DOPE"]) expect(names).not.toContain(fuzzy);
  });

  it("is sorted by rank score, best first", () => {
    const scores = all.map((c) => c.rankScore);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
  });

  it("ranks the fake PEPE ($84 token-side, pool showing $3.9M) below the real one, and flags it RED", () => {
    const fake = byMint(MINTS.pepeFake);
    expect(position(MINTS.pepeFake)).toBeGreaterThan(position(MINTS.pepeTop));
    expect(fake.rankScore).toBeLessThan(0);
    expect(fake.rankScore).toBeLessThan(resolution.top.rankScore - 50);
    expect(fake.risk.verdict).toBe("red");
    expect(fake.facts.liquidityUsd).toBeLessThan(100);
    // Its pool reserve and 24h volume are both far larger than the real token's
    // liquidity: ranking on those alone would have put it near the top.
    expect(fake.facts.pools[0]?.reserveUsd).toBeGreaterThan(resolution.top.facts.liquidityUsd ?? Infinity);
    expect(fake.facts.volume24hUsd).toBeGreaterThan(resolution.top.facts.volume24hUsd ?? Infinity);
  });

  it("ranks every clone with under $100 of token-side liquidity in the bottom of the list", () => {
    const clones = all.filter((c) => (c.facts.liquidityUsd ?? Infinity) < 100);
    expect(clones.length).toBeGreaterThanOrEqual(3);
    const worstRealPosition = all.length - clones.length;
    for (const clone of clones) {
      expect(position(clone.facts.mint)).toBeGreaterThanOrEqual(worstRealPosition);
      expect(clone.risk.verdict).toBe("red");
    }
  });

  it("demotes the unlisted PEPE with an active mint authority despite it having MORE liquidity and holders", () => {
    const mintable = byMint(MINTS.pepeMintable);
    expect(mintable.enriched).toBe(true);
    expect(mintable.facts.liquidityUsd).toBeGreaterThan(resolution.top.facts.liquidityUsd ?? Infinity);
    expect(mintable.facts.holderCount).toBeGreaterThan(resolution.top.facts.holderCount ?? Infinity);
    expect(mintable.facts.mintAuthority).toBe("yes");
    expect(position(MINTS.pepeMintable)).toBeGreaterThan(position(MINTS.pepeTop));
    expect(mintable.risk.verdict).toBe("red");
  });

  it("reports how many listed coins use the ticker on other chains", () => {
    expect(resolution.otherChainCount).toBe(9);
    expect(resolution.notes).toEqual([]);
  });

  it("serves a repeat lookup from cache without new API calls", async () => {
    const before = stack.replay.calls.length;
    const again = await stack.resolver.resolve("pepe");
    expect(again.kind).toBe("candidates");
    expect(stack.replay.calls.length).toBe(before);
  });
});

describe("resolver: nothing matches", () => {
  it("returns not_found (the fuzzy search results for 'pepe' do not match 'pep')", async () => {
    const { resolver, client } = createReplayStack();
    // Reuse the recorded pepe search for a different query by pre-warming is not possible,
    // so stub searchPools to return the recorded fuzzy results for an unrelated query.
    const recorded = await client.searchPools("pepe");
    client.searchPools = async () => recorded;
    const result = await resolver.resolve("pep");
    expect(result).toMatchObject({ kind: "not_found", query: "pep", otherChainCount: 0 });
  });
});

describe("rank score rules (synthetic facts)", () => {
  const base = healthyFacts();

  it("listed beats unlisted, all else equal", () => {
    expect(rankScore(base)).toBeGreaterThan(rankScore({ ...base, coingeckoListed: false }));
  });

  it("more token-side liquidity ranks higher; pool reserve is ignored", () => {
    expect(rankScore({ ...base, liquidityUsd: 5_000_000 })).toBeGreaterThan(rankScore({ ...base, liquidityUsd: 50_000 }));
    const bigPool = { ...base, pools: base.pools.map((p) => ({ ...p, reserveUsd: 900_000_000 })) };
    expect(rankScore(bigPool)).toBe(rankScore(base));
  });

  it("more holders and more trades rank higher", () => {
    expect(rankScore({ ...base, holderCount: 500_000 })).toBeGreaterThan(rankScore({ ...base, holderCount: 500 }));
    const quiet = { ...base, trades24h: { buys24h: 3, sells24h: 2, buyers24h: 2, sellers24h: 2, uniqueTraders24h: 3, volume24hUsd: 40, poolsCounted: 1 } };
    expect(rankScore(base)).toBeGreaterThan(rankScore(quiet));
  });

  it("demotes active authorities, extreme concentration and near-zero liquidity", () => {
    const score = rankScore(base);
    expect(rankScore({ ...base, mintAuthority: "yes" })).toBeLessThan(score);
    expect(rankScore({ ...base, freezeAuthority: "yes" })).toBeLessThan(score);
    expect(rankScore({ ...base, top10HolderPct: 99.9 })).toBeLessThan(score);
    expect(rankScore({ ...base, liquidityUsd: 84 })).toBeLessThan(score - 40);
  });

  it("an exact symbol match outranks a name-only match", () => {
    expect(rankScore(base, "symbol")).toBeGreaterThan(rankScore(base, "name"));
  });

  it("missing data earns nothing rather than a default", () => {
    const sparse = { ...base, liquidityUsd: null, holderCount: null, volume24hUsd: null, trades24h: null, oldestPoolCreatedAt: null };
    expect(rankScore(sparse)).toBe(25 + 10);
  });
});
