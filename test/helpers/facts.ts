import { emptyFacts, type TokenFacts } from "../../src/types.js";

export const FETCHED_AT = "2026-12-04T16:00:00.000Z";

/**
 * Synthetic "nothing wrong" token for rule-by-rule tests: every check has
 * data and none of them trips. Tests override one field at a time.
 * (Tests against real recorded API data live in the *.fixtures.test.ts files.)
 */
export function healthyFacts(overrides: Partial<TokenFacts> = {}): TokenFacts {
  return {
    ...emptyFacts("So1idTestMint1111111111111111111111111111111", FETCHED_AT),
    name: "Solid Test Token",
    symbol: "SOLID",
    coingeckoListed: true,
    coingeckoCoinId: "solid-test-token",
    marketCapRank: 900,
    gtVerified: true,
    priceUsd: 1.25,
    priceChange24hPct: -2.1,
    priceChangeSource: "coingecko_market_data",
    fdvUsd: 80_000_000,
    marketCapUsd: 75_000_000,
    liquidityUsd: 2_500_000,
    volume24hUsd: 900_000,
    mintAuthority: "no",
    freezeAuthority: "no",
    holderCount: 42_000,
    top10HolderPct: 28.5,
    top10Source: "token_info",
    devHoldingPct: 0,
    gtScore: 72,
    pools: [
      {
        address: "Poo1TestAddress11111111111111111111111111111",
        name: "SOLID / SOL",
        dex: "raydium",
        createdAt: "2024-01-15T00:00:00Z",
        reserveUsd: 3_100_000,
        volume24hUsd: 700_000,
        priceChange24hPct: -2.0,
        buys24h: 1_800,
        sells24h: 1_700,
        buyers24h: 600,
        sellers24h: 580,
        uniqueTraders24h: 900,
      },
    ],
    oldestPoolCreatedAt: "2024-01-15T00:00:00Z",
    trades24h: { buys24h: 1_800, sells24h: 1_700, buyers24h: 600, sellers24h: 580, uniqueTraders24h: 900, volume24hUsd: 700_000, poolsCounted: 1 },
    ...overrides,
  };
}
