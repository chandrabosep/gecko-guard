/**
 * Normalized token facts. This is the only shape the risk engine, the
 * resolver ranking and the message formatter see. Every value here comes
 * straight from a Coingecko API response; `null` (or "unknown") means the
 * API did not give us the value. Nothing is guessed or filled in.
 */

/** "unknown" = the API returned null / the call failed. Never assumed. */
export type TriState = "yes" | "no" | "unknown";

export interface PoolFacts {
  address: string;
  name: string | null;
  dex: string | null;
  /** ISO timestamp of pool creation (`pool_created_at`). */
  createdAt: string | null;
  /** Whole-pool reserve (both sides). NOT the token-side liquidity. */
  reserveUsd: number | null;
  volume24hUsd: number | null;
  priceChange24hPct: number | null;
  /** 24h buys/sells of OUR token (swapped when the token is the pool's quote token). */
  buys24h: number | null;
  sells24h: number | null;
  buyers24h: number | null;
  sellers24h: number | null;
  /** Distinct wallets that traded in the pool in 24h (`transactions.h24.unique_traders`). */
  uniqueTraders24h: number | null;
}

export interface TradeFacts {
  /** Sum over the pools listed in `scope`. */
  buys24h: number;
  sells24h: number;
  /** Summed per pool, so a wallet active in two pools is counted twice. */
  buyers24h: number | null;
  sellers24h: number | null;
  /**
   * `unique_traders` summed over the same pools. A wallet active in two pools
   * is counted twice, so this can only overstate the number of traders. Null
   * unless every counted pool reports it.
   */
  uniqueTraders24h: number | null;
  /** 24h volume summed over the same pools, so it can be compared with the trader count. Null unless every counted pool reports it. */
  volume24hUsd: number | null;
  /** How many pools the sums cover. */
  poolsCounted: number;
}

/**
 * Big holders that Coingecko itself lists as "non-circulating" (team, treasury,
 * vesting and similar wallets) in `/coins/{id}/supply_breakdown`. Only set when
 * the wallet's address appears both there and in `top_holders`.
 */
export interface NonCirculatingHolders {
  /** How many `top_holders` rows matched a non-circulating wallet by address. */
  count: number;
  /** Their combined share of supply, summed from `top_holders` `percentage`. */
  pct: number;
  /** Coingecko's labels for them, as written, without duplicates. Can be empty: some wallets have no label. */
  labels: string[];
}

/**
 * How the number of holders moved lately, from the daily holder chart
 * (`tokens/{mint}/holders_chart`, Analyst plan). A change is null when the
 * chart has no point about that far back, as for a token a few days old.
 */
export interface HolderTrend {
  /** The newest count on the chart, and the day it is for. */
  latestCount: number;
  latestAt: string;
  /** Change over the last 7 days, in percent. */
  change7dPct: number | null;
  /** Change over the last 30 days, in percent. */
  change30dPct: number | null;
}

export interface LaunchpadFacts {
  completed: boolean | null;
  graduationPct: number | null;
  completedAt: string | null;
}

export interface TokenFacts {
  mint: string;
  name: string | null;
  symbol: string | null;
  /** The token's picture, for screens. Coingecko's own for a listed coin, else the one on the onchain record. */
  imageUrl?: string | null;

  // --- Coingecko listing (coins/{id}, coingecko_coin_id) ---
  /** true/false from `coingecko_coin_id`; null if no onchain call succeeded. */
  coingeckoListed: boolean | null;
  coingeckoCoinId: string | null;
  marketCapRank: number | null;
  /** `public_notice` with HTML stripped. */
  publicNotice: string | null;
  additionalNotices: string[];
  categories: string[];
  /** Coingecko-reviewed description (listed coins only). */
  description: string | null;
  gtVerified: boolean | null;
  /** `market_data.circulating_supply` and `total_supply` from coins/{id} (listed coins only). */
  circulatingSupply: number | null;
  totalSupply: number | null;

  // --- market (onchain token data) ---
  priceUsd: number | null;
  priceChange24hPct: number | null;
  /** Where priceChange24hPct came from. */
  priceChangeSource: "coingecko_market_data" | "top_pool" | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  /** Token-side liquidity: `total_reserve_in_usd` of the token, not a pool's reserve. */
  liquidityUsd: number | null;
  volume24hUsd: number | null;

  // --- security (onchain token info) ---
  mintAuthority: TriState;
  freezeAuthority: TriState;
  holderCount: number | null;
  /** Whether holders are joining or leaving. Absent or null without the Analyst plan or when the chart is too short. */
  holderTrend?: HolderTrend | null;
  top10HolderPct: number | null;
  /**
   * token_info includes LP/exchange wallets; top_holders_ex_lp excludes rows
   * labelled LP and the wallets counted in `nonCirculatingHolders`.
   */
  top10Source: "token_info" | "top_holders_ex_lp" | null;
  /** Wallets left out of `top10HolderPct` because Coingecko lists them as non-circulating. Null when there are none or no data. */
  nonCirculatingHolders: NonCirculatingHolders | null;
  devHoldingPct: number | null;
  /** GeckoTerminal score, 0-100. Minor input only. */
  gtScore: number | null;
  launchpad: LaunchpadFacts | null;

  // --- pools ---
  pools: PoolFacts[];
  /** Oldest `pool_created_at` among the pools we could see. A lower bound on token age. */
  oldestPoolCreatedAt: string | null;
  trades24h: TradeFacts | null;

  // --- bookkeeping ---
  /** ISO time the facts were assembled. */
  fetchedAt: string;
  /** Human-readable notes about data we could not get (failed or plan-gated calls). */
  dataGaps: string[];
}

export function emptyFacts(mint: string, fetchedAt: string): TokenFacts {
  return {
    mint,
    name: null,
    symbol: null,
    coingeckoListed: null,
    coingeckoCoinId: null,
    marketCapRank: null,
    publicNotice: null,
    additionalNotices: [],
    categories: [],
    description: null,
    gtVerified: null,
    circulatingSupply: null,
    totalSupply: null,
    priceUsd: null,
    priceChange24hPct: null,
    priceChangeSource: null,
    fdvUsd: null,
    marketCapUsd: null,
    liquidityUsd: null,
    volume24hUsd: null,
    mintAuthority: "unknown",
    freezeAuthority: "unknown",
    holderCount: null,
    top10HolderPct: null,
    top10Source: null,
    nonCirculatingHolders: null,
    devHoldingPct: null,
    gtScore: null,
    launchpad: null,
    pools: [],
    oldestPoolCreatedAt: null,
    trades24h: null,
    fetchedAt,
    dataGaps: [],
  };
}
