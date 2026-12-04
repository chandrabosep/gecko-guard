import { describe, expect, it } from "vitest";
import { CoinIndex } from "../src/coingecko/coinIndex.js";
import {
  buildTokenFacts,
  nonCirculatingWallets,
  num,
  poolFacts,
  stripHtml,
  summarizeTopHolders,
  sumTrades,
  tokensFromPoolSearch,
  top10ExcludingLp,
  tri,
} from "../src/coingecko/normalize.js";
import type {
  RawCoinListEntry,
  RawPool,
  RawPoolListResponse,
  RawSupplyBreakdown,
  RawTopHoldersResponse,
} from "../src/coingecko/types.js";
import type { PoolFacts } from "../src/types.js";
import { createReplayStack, manifest, proManifest, readFixture } from "./helpers/replay.js";

const MINT = "PEPEqnuuCDbBC89p1u9vpnP1KQ2oj1xTcQBsjt9X55m";

function fixtureFor(match: (request: string) => boolean): string {
  const entry = manifest.entries.find((e) => match(e.request));
  if (!entry) throw new Error("fixture not found");
  return `http/${entry.file}`;
}

describe("defensive number parsing", () => {
  it("parses long decimal strings, numbers and rejects junk", () => {
    expect(num("84.82363399911711961696464")).toBeCloseTo(84.8236, 4);
    expect(num("1312711.35686349689175653569403317468185675620864833264064222158768546667951603591566088398640539766736102256677688529329245849396059648534626828")).toBeCloseTo(1312711.3569, 3);
    expect(num(42)).toBe(42);
    expect(num("0.0")).toBe(0);
    expect(num(null)).toBeNull();
    expect(num(undefined)).toBeNull();
    expect(num("")).toBeNull();
    expect(num("abc")).toBeNull();
    expect(num(Number.NaN)).toBeNull();
  });

  it("maps yes/no/null authority values without guessing", () => {
    expect(tri("yes")).toBe("yes");
    expect(tri("no")).toBe("no");
    expect(tri(null)).toBe("unknown");
    expect(tri(undefined)).toBe("unknown");
    expect(tri("maybe")).toBe("unknown");
  });
});

describe("stripHtml", () => {
  it("keeps the words and the link target of a CoinGecko notice", () => {
    expect(
      stripHtml('Drained via a proposal. Please refer to <a href="https://x.com/bonk_inu/status/1" target="_blank" rel="noopener noreferrer">this post</a> for more details.'),
    ).toBe("Drained via a proposal. Please refer to this post (https://x.com/bonk_inu/status/1) for more details.");
    expect(stripHtml("a &amp; b<br/>c")).toBe("a & b c");
    expect(stripHtml("")).toBeNull();
    expect(stripHtml(null)).toBeNull();
  });
});

describe("pool facts", () => {
  const pool: RawPool = {
    id: "solana_pool1",
    type: "pool",
    attributes: {
      address: "pool1",
      name: "GROYPER / PEPE",
      pool_created_at: "2026-12-03T18:38:09Z",
      reserve_in_usd: "2331.5643",
      volume_usd: { h24: "5281.63" },
      price_change_percentage: { h24: "-12.5" },
      transactions: { h24: { buys: 78, sells: 70, buyers: 52, sellers: 51 } },
    },
    relationships: {
      base_token: { data: { id: "solana_GROYPERmint", type: "token" } },
      quote_token: { data: { id: `solana_${MINT}`, type: "token" } },
      dex: { data: { id: "raydium", type: "dex" } },
    },
  };

  it("reads buys and sells as given when our token is the base token", () => {
    expect(poolFacts(pool, "GROYPERmint")).toMatchObject({ buys24h: 78, sells24h: 70, buyers24h: 52, sellers24h: 51, priceChange24hPct: -12.5, dex: "raydium" });
  });

  it("swaps buys and sells when our token is the quote token", () => {
    // Someone buying GROYPER with PEPE is selling PEPE.
    expect(poolFacts(pool, MINT)).toMatchObject({ buys24h: 70, sells24h: 78, buyers24h: 51, sellers24h: 52, priceChange24hPct: null });
  });

  it("leaves missing transaction data as null", () => {
    const bare: RawPool = { id: "solana_p", type: "pool", attributes: { address: "p" } };
    expect(poolFacts(bare, MINT)).toMatchObject({ buys24h: null, sells24h: null, reserveUsd: null, createdAt: null, uniqueTraders24h: null });
  });

  it("copies the number of distinct wallets that traded, from either side of the pool", () => {
    const withTraders: RawPool = { ...pool, attributes: { ...pool.attributes, transactions: { h24: { buys: 78, sells: 70, buyers: 52, sellers: 51, unique_traders: 97 } } } };
    expect(poolFacts(withTraders, "GROYPERmint").uniqueTraders24h).toBe(97);
    expect(poolFacts(withTraders, MINT).uniqueTraders24h).toBe(97);
    // The pool above has no unique_traders field: unknown, not buyers + sellers.
    expect(poolFacts(pool, MINT).uniqueTraders24h).toBeNull();
  });
});

describe("trades summed across pools", () => {
  const base: PoolFacts = {
    address: "a", name: null, dex: null, createdAt: null, reserveUsd: 1_000, volume24hUsd: 300, priceChange24hPct: null,
    buys24h: 6, sells24h: 4, buyers24h: 3, sellers24h: 2, uniqueTraders24h: 4,
  };

  it("adds wallets and volume over the same pools as the trades", () => {
    const sum = sumTrades([base, { ...base, address: "b", volume24hUsd: 200, uniqueTraders24h: 3 }]);
    expect(sum).toMatchObject({ buys24h: 12, sells24h: 8, uniqueTraders24h: 7, volume24hUsd: 500, poolsCounted: 2 });
  });

  it("a pool with no trades at all adds no wallets (the API sends null there)", () => {
    // Shape seen live on 4 Dec 2026: {"buys":0,"sells":0,"buyers":0,"sellers":0,"unique_traders":null}
    const idle: PoolFacts = { ...base, address: "idle", volume24hUsd: 0, buys24h: 0, sells24h: 0, buyers24h: 0, sellers24h: 0, uniqueTraders24h: null };
    expect(sumTrades([base, idle])).toMatchObject({ uniqueTraders24h: 4, volume24hUsd: 300, poolsCounted: 2 });
  });

  it("a pool with trades but no wallet count leaves the total unknown instead of guessing", () => {
    expect(sumTrades([base, { ...base, address: "b", uniqueTraders24h: null }])?.uniqueTraders24h).toBeNull();
    expect(sumTrades([base, { ...base, address: "b", volume24hUsd: null }])?.volume24hUsd).toBeNull();
  });
});

describe("pool search -> tokens (recorded response)", () => {
  const search = readFixture<RawPoolListResponse>(fixtureFor((r) => r.startsWith("/onchain/search/pools")));
  const tokens = tokensFromPoolSearch(search);

  it("returns each token once, from both base and quote sides", () => {
    expect(new Set(tokens.map((t) => t.mint)).size).toBe(tokens.length);
    expect(tokens.length).toBeGreaterThan(10);
    // Quote-side tokens such as SOL and USDC are picked up too.
    expect(tokens.some((t) => t.mint === "So11111111111111111111111111111111111111112")).toBe(true);
  });

  it("carries coingecko_coin_id, null for unlisted tokens", () => {
    expect(tokens.find((t) => t.mint === "B5WTLaRwaUQpKk7ir1wniNB6m5o8GgMrimhKMYan2R6B")?.coingeckoCoinId).toBe("pepe-sol");
    expect(tokens.find((t) => t.mint === "FapHHLT2Log3nX1RQynuYbTWPx5kwxswaJuYLxiwy8ir")?.coingeckoCoinId).toBeNull();
  });

  it("shows why exact matching is needed: the search is fuzzy", () => {
    const symbols = tokens.map((t) => t.symbol?.toUpperCase());
    expect(symbols).toContain("PEPE");
    expect(symbols.some((s) => s !== undefined && s !== "PEPE" && s.includes("PEPE"))).toBe(true);
  });
});

describe("top holders (Analyst plan) with LP wallets removed", () => {
  const sample = readFixture<RawTopHoldersResponse>("top_holders_sample.json");

  it("drops rows labelled LP before summing", () => {
    // Rows: 13.2234% (no label) and 2.7731% (label "LP").
    expect(top10ExcludingLp(sample)).toBe(13.2234);
  });

  it("returns null for empty or missing lists instead of 0", () => {
    expect(top10ExcludingLp(null)).toBeNull();
    expect(top10ExcludingLp({ data: { attributes: { holders: [] } } })).toBeNull();
  });

  it("replaces the cruder token-info number and records the source", () => {
    const facts = buildTokenFacts({
      mint: MINT,
      info: { data: { id: `solana_${MINT}`, type: "token", attributes: { holders: { count: 100, distribution_percentage: { top_10: "42.3" } } } } },
      topHolders: sample,
      fetchedAt: new Date("2026-12-04T16:00:00Z"),
    });
    expect(facts.top10HolderPct).toBe(13.2234);
    expect(facts.top10Source).toBe("top_holders_ex_lp");
    const withoutHolders = buildTokenFacts({
      mint: MINT,
      info: { data: { id: `solana_${MINT}`, type: "token", attributes: { holders: { count: 100, distribution_percentage: { top_10: "42.3" } } } } },
    });
    expect(withoutHolders.top10HolderPct).toBe(42.3);
    expect(withoutHolders.top10Source).toBe("token_info");
  });
});

describe("top holders with wallets CoinGecko lists as non-circulating removed", () => {
  // Shapes follow the live responses of 4 Dec 2026 (top_holders and coins/{id}/supply_breakdown).
  const holders: RawTopHoldersResponse = {
    data: {
      type: "top_holder",
      attributes: {
        holders: [
          { rank: 1, address: "FoundationWallet", label: null, percentage: "21.6945" },
          { rank: 2, address: "Whale", label: null, percentage: "12.4285" },
          { rank: 3, address: "PoolVault", label: "LP", percentage: "5.5" },
          { rank: 4, address: "ExchangeMaybe", label: "Wallet 3", percentage: "3.2863" },
          { rank: 5, address: "TeamWallet", label: null, percentage: "2.5695" },
          { rank: 6, address: "UnreliableRow", label: null, percentage: "0.4201" },
        ],
      },
    },
  };
  const breakdown: RawSupplyBreakdown = {
    id: "some-coin",
    supply_data: { total_supply: 1_000_000_000, circulating_supply: 734_094_012.5, non_circulating_supply: 265_905_987.5 },
    non_circulating_wallets: [
      { address: "FoundationWallet", label: "Foundation wallet", percentage_of_total_supply: 21.695, anomaly: false },
      { address: "TeamWallet", label: "Team ", percentage_of_total_supply: 2.57, anomaly: false },
      { address: "NotInTheTopList", label: "Team", percentage_of_total_supply: 0.1, anomaly: false },
      { address: "UnreliableRow", label: "Contributors", percentage_of_total_supply: 7.277, anomaly: true },
    ],
  };

  it("leaves a wallet out only when its address is on CoinGecko's list", () => {
    const summary = summarizeTopHolders(holders, breakdown);
    // Counted: Whale 12.4285 + "Wallet 3" 3.2863 + UnreliableRow 0.4201. Left out: the pool, the foundation and the team wallet.
    expect(summary?.pct).toBe(16.1349);
    expect(summary?.nonCirculating).toEqual({ count: 2, pct: 24.264, labels: ["Foundation wallet", "Team"] });
  });

  it("keeps counting a wallet whose label says nothing about its owner", () => {
    // "Wallet 3" is what the API returns for one large wallet on many tokens. It is not an exclusion reason.
    const without = { data: { attributes: { holders: holders.data!.attributes!.holders!.filter((h) => h.address !== "ExchangeMaybe") } } };
    expect(summarizeTopHolders(holders)!.pct).toBeGreaterThan(summarizeTopHolders(without)!.pct);
  });

  it("does not lean on rows CoinGecko flags as unreliable (anomaly)", () => {
    expect(nonCirculatingWallets(breakdown).has("UnreliableRow")).toBe(false);
    expect([...nonCirculatingWallets(breakdown).keys()]).toEqual(["FoundationWallet", "TeamWallet", "NotInTheTopList"]);
  });

  it("with no breakdown, or an empty one, only pool accounts are removed", () => {
    const empty: RawSupplyBreakdown = { id: "x", supply_data: { total_supply: null, circulating_supply: null }, non_circulating_wallets: [] };
    for (const b of [undefined, null, empty]) {
      expect(summarizeTopHolders(holders, b)).toEqual({ pct: 40.3989, nonCirculating: null });
    }
    expect(top10ExcludingLp(holders)).toBe(40.3989);
  });

  it("records the excluded wallets on the token's facts", () => {
    const facts = buildTokenFacts({ mint: MINT, topHolders: holders, supplyBreakdown: breakdown, fetchedAt: new Date("2026-12-04T16:00:00Z") });
    expect(facts.top10HolderPct).toBe(16.1349);
    expect(facts.top10Source).toBe("top_holders_ex_lp");
    expect(facts.nonCirculatingHolders).toEqual({ count: 2, pct: 24.264, labels: ["Foundation wallet", "Team"] });
  });

  it("a breakdown without the holder list changes nothing (the Demo plan has neither)", () => {
    const facts = buildTokenFacts({
      mint: MINT,
      info: { data: { id: `solana_${MINT}`, type: "token", attributes: { holders: { count: 100, distribution_percentage: { top_10: "42.3" } } } } },
      supplyBreakdown: breakdown,
    });
    expect(facts).toMatchObject({ top10HolderPct: 42.3, top10Source: "token_info", nonCirculatingHolders: null });
  });
});

describe("recorded Pro-plan responses (test/fixtures/http-pro)", () => {
  function recorded<T>(match: (request: string) => boolean): T {
    const entry = proManifest.entries.find((e) => match(e.request));
    if (!entry) throw new Error("fixture not found");
    return readFixture<T>(`http-pro/${entry.file}`);
  }

  it("top_holders labels never say team, treasury, locked or exchange", () => {
    const labels = new Set<string>();
    for (const entry of proManifest.entries.filter((e) => e.request.includes("/top_holders"))) {
      const res = readFixture<RawTopHoldersResponse>(`http-pro/${entry.file}`);
      for (const h of res.data?.attributes?.holders ?? []) if (h.label) labels.add(h.label);
    }
    expect([...labels].sort()).toEqual(["1", "LP", "Wallet 3"]);
  });

  it("JUP: the supply breakdown is empty, so nothing identifies its two biggest wallets", () => {
    const breakdown = recorded<RawSupplyBreakdown>((r) => r === "/coins/jupiter-exchange-solana/supply_breakdown");
    expect(breakdown.non_circulating_wallets).toEqual([]);
    expect(breakdown.supply_data?.non_circulating_supply).toBeNull();
    const holders = recorded<RawTopHoldersResponse>((r) => r.includes(`${proManifest.mints.jup}/top_holders`));
    const [first, second] = holders.data?.attributes?.holders ?? [];
    expect(first).toMatchObject({ label: null, percentage: "24.776" });
    expect(second).toMatchObject({ label: null, percentage: "24.5238" });
    expect(summarizeTopHolders(holders, breakdown)).toEqual({ pct: 64.6504, nonCirculating: null });
  });

  it("ORCA: CoinGecko names the biggest wallet as a treasury, and its address matches the holder list", () => {
    const breakdown = recorded<RawSupplyBreakdown>((r) => r === "/coins/orca/supply_breakdown");
    const holders = recorded<RawTopHoldersResponse>((r) => r.includes(`${proManifest.mints.orca}/top_holders`));
    const wallet = breakdown.non_circulating_wallets?.[0];
    expect(wallet).toMatchObject({ label: "Orca Community Treasury Wallet ", anomaly: false });
    expect(holders.data?.attributes?.holders?.[0]).toMatchObject({ address: wallet?.address, label: null, percentage: "18.9345" });
    expect(top10ExcludingLp(holders)).toBe(62.3308);
    expect(summarizeTopHolders(holders, breakdown)).toEqual({
      pct: 45.5124,
      nonCirculating: { count: 1, pct: 18.9345, labels: ["Orca Community Treasury Wallet"] },
    });
  });
});

describe("buildTokenFacts with nothing to go on", () => {
  it("leaves everything null/unknown", () => {
    const facts = buildTokenFacts({ mint: MINT, fetchedAt: new Date("2026-12-04T16:00:00Z") });
    expect(facts).toMatchObject({
      coingeckoListed: null,
      priceUsd: null,
      liquidityUsd: null,
      holderCount: null,
      top10HolderPct: null,
      mintAuthority: "unknown",
      freezeAuthority: "unknown",
      oldestPoolCreatedAt: null,
      trades24h: null,
      pools: [],
      circulatingSupply: null,
      totalSupply: null,
      nonCirculatingHolders: null,
    });
  });
});

describe("CoinIndex over the recorded coins/list", () => {
  const list = readFixture<RawCoinListEntry[]>(fixtureFor((r) => r.startsWith("/coins/list")));

  it("finds CoinGecko-listed Solana coins by ticker and counts other chains", () => {
    const index = new CoinIndex(async () => list);
    index.load(list);
    const pepe = index.find("PEPE");
    expect(pepe.solana).toHaveLength(10);
    expect(pepe.solana.map((c) => c.id)).toContain("pepe-sol");
    expect(pepe.otherChainCount).toBe(9);
    expect(index.find("bonk").solana.map((c) => c.mint)).toEqual(["DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"]);
    expect(index.find("Pepe on SOL").solana.map((c) => c.id)).toEqual(["pepe-sol"]);
    expect(index.getByMint("B5WTLaRwaUQpKk7ir1wniNB6m5o8GgMrimhKMYan2R6B")?.id).toBe("pepe-sol");
    expect(index.find("nope")).toEqual({ solana: [], otherChainCount: 0 });
  });

  it("loads once and refreshes only after a day", async () => {
    let now = 0;
    let fetches = 0;
    const index = new CoinIndex(async () => (fetches++, list), { now: () => now });
    await expect(index.ensureFresh()).resolves.toBe(true);
    await index.ensureFresh();
    expect(fetches).toBe(1);
    now += 24 * 60 * 60 * 1000 + 1;
    await index.ensureFresh();
    expect(fetches).toBe(2);
  });

  it("keeps the old index and does not throw when a refresh fails", async () => {
    let now = 0;
    let fail = false;
    const index = new CoinIndex(async () => {
      if (fail) throw new Error("network down");
      return list;
    }, { now: () => now });
    await index.ensureFresh();
    fail = true;
    now += 25 * 60 * 60 * 1000;
    await expect(index.ensureFresh()).resolves.toBe(false);
    expect(index.find("pepe").solana).toHaveLength(10);
  });

  it("the resolver still works from pool search alone when the coin list cannot be loaded", async () => {
    const { client } = createReplayStack();
    const { TokenResolver } = await import("../src/resolve/resolver.js");
    const broken = new CoinIndex(async () => {
      throw new Error("coins/list unavailable");
    });
    const search = await client.searchPools("pepe");
    const mints: string[] = [];
    const stub = {
      multiTokenLimit: 30,
      searchPools: async () => search,
      getTokensMulti: async (requested: string[]) => {
        mints.push(...requested);
        return { data: [], included: [] };
      },
      getTokenInfo: async () => null,
    };
    const result = await new TokenResolver(stub, broken).resolve("pepe");
    // Unlisted PEPE tokens were still found via search and sent to tokens/multi.
    expect(mints).toContain("FapHHLT2Log3nX1RQynuYbTWPx5kwxswaJuYLxiwy8ir");
    expect(result.kind).toBe("not_found"); // the stub returned no market data
    expect(result.kind === "not_found" && result.notes[0]).toContain("coin list could not be loaded");
  });
});
